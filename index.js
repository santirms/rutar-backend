const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');

const { MercadoPagoConfig, PreApproval, Payment } = require('mercadopago');

require('dotenv').config();

// 👇 IMPORTACIONES LOCALES
// Ajusta las rutas según tu estructura real.
// Si index.js está en la raíz, esto busca en carpeta src/
const userController = require('./src/controllers/userController');
const User = require('./src/models/User'); 
const Stop = require('./src/models/Stop');
const deviceLock = require('./src/utils/deviceLock');
const { verificarUsuario, verificarOptimize } = require('./src/middleware/auth');

const app = express();
app.use(express.json());
app.use(cors());

// CONEXIÓN A MONGODB
mongoose.connect(process.env.MONGO_URI)
  .then(() => console.log('🍃 MongoDB Conectado'))
  .catch(err => console.error('Error Mongo:', err));

// CONFIG MERCADO PAGO
const client = new MercadoPagoConfig({ accessToken: process.env.MP_ACCESS_TOKEN });

// ==========================================
//              RUTAS (ENDPOINTS)
// ==========================================

// ---------------------------------------------------------
// RUTA 1: SINCRONIZAR USUARIO (Login / Inicio)
// ---------------------------------------------------------
app.post('/sync_user', verificarUsuario, async (req, res) => {
  const { uid, email, displayName, photoURL } = req.body;
  
  try {
    let user = await User.findOne({ email });

    if (!user) {
      // CASO A: USUARIO NUEVO (Nunca pagó, nunca entró)
      // Creamos uno desde cero
      user = new User({ 
          uid, 
          email, 
          displayName: displayName || 'Usuario App', // Por si Google no manda nombre
          photoURL: photoURL || '',
          isPro: false,
          planType: 'free', // <--- AGREGADO: Importante definirlo explícitamente
          stats: { delivered: 0, failed: 0 }
      });
      if (req.body.claim === true) deviceLock.reclamar(user, deviceLock.leerDeviceId(req));
      await user.save();
      console.log(`🆕 Nuevo usuario creado: ${email}`);

    } else {
      // CASO B: USUARIO EXISTENTE (O el "Fantasma" que pagó por Web)
      
      // 1. LA FUSIÓN: Si existe el email pero no tenía UID (era del Webhook), se lo ponemos.
      if (!user.uid) {
          console.log(`🔗 Vinculando pago web a cuenta App: ${email}`);
          user.uid = uid;
      }
      
      // 2. Actualizamos datos estéticos (si vienen nuevos)
      if (displayName) user.displayName = displayName;
      if (photoURL) user.photoURL = photoURL;
      
      user.lastLogin = new Date();
      if (req.body.claim === true) deviceLock.reclamar(user, deviceLock.leerDeviceId(req));
      await user.save(); // Al guardar, MANTIENE el isPro que tenía (sea true o false)
    }
    
    // Devolvemos todo al frontend
    res.json({ 
        success: true, 
        isPro: user.isPro, 
        planType: user.planType || 'free', // Protección anti-null
        homeAddress: user.homeAddress,
        stats: user.stats || { delivered: 0, failed: 0 }
    });

  } catch (error) {
    // Dos sync_user simultáneos de un usuario nuevo: el otro lo creó primero.
    if (error.code === 11000) {
      try {
        const existente = await User.findOne({ email });
        if (existente) {
          if (req.body.claim === true) {
            deviceLock.reclamar(existente, deviceLock.leerDeviceId(req));
            await existente.save();
          }
          return res.json({
            success: true,
            isPro: existente.isPro,
            planType: existente.planType || 'free',
            homeAddress: existente.homeAddress,
            stats: existente.stats || { delivered: 0, failed: 0 }
          });
        }
      } catch (e2) {
        console.error("Error Mongo Sync (reintento):", e2);
      }
    }
    console.error("Error Mongo Sync:", error);
    res.status(500).json({ error: "Error de base de datos" });
  }
});

// ---------------------------------------------------------
// RUTA 2: GUARDAR ENTREGA
// ---------------------------------------------------------
// Conectamos la ruta con la función del archivo userController.js
app.post('/save_stop', verificarUsuario, userController.saveStop);


// ---------------------------------------------------------
// RUTA 3: CONTROL DE LÍMITES (Optimización)
// ---------------------------------------------------------
app.post('/check_optimization', verificarUsuario, async (req, res) => {
    const { email } = req.body;

    try {
        const user = await User.findOne({ email });
        if (!user) return res.status(404).json({ error: "Usuario no encontrado" });

        // 0. Un dispositivo por cuenta
        const dev = deviceLock.validar(user, deviceLock.leerDeviceId(req), '/check_optimization');
        if (dev.adopted) await user.save();
        if (!dev.ok) {
            return res.status(409).json({ error: 'DEVICE_CONFLICT', msg: 'Cuenta abierta en otro dispositivo' });
        }

        // 1. Lógica de reseteo diario (Para TODOS)
        const hoy = new Date();
        const ultimoUso = user.lastOptimizationDate ? new Date(user.lastOptimizationDate) : null;
        
        const esMismoDia = ultimoUso && 
                           hoy.getDate() === ultimoUso.getDate() && 
                           hoy.getMonth() === ultimoUso.getMonth() && 
                           hoy.getFullYear() === ultimoUso.getFullYear();

        let nuevoContador = esMismoDia ? user.dailyOptimizations : 0;

        // 2. Definimos el límite según el tipo de cuenta 👈 (NUEVA LÓGICA)
        const esEnterprise = user.planType === 'enterprise' || user.planType === 'black';
        const limiteDiario = esEnterprise ? 30 : (user.isPro ? 10 : 3);

        // 3. Chequeo de límite para CUALQUIERA
        if (nuevoContador >= limiteDiario) {
            return res.json({ 
                allowed: false, 
                msg: `Límite diario de ${limiteDiario} optimizaciones alcanzado` 
            });
        }

        // 4. Si pasa, sumamos el uso y guardamos
        user.dailyOptimizations = nuevoContador + 1;
        user.lastOptimizationDate = new Date();
        await user.save();

        console.log(`📉 Optimizando: ${email} | Uso de hoy: ${user.dailyOptimizations}/${limiteDiario} | PRO: ${user.isPro}`);
        res.json({ allowed: true, usage: user.dailyOptimizations, limit: limiteDiario });

    } catch (error) {
        console.error("Error check_optimization:", error);
        res.status(500).json({ error: "Error de servidor" });
    }
});

// ---------------------------------------------------------
// RUTA 4: WEBHOOK (Versión "Cazador de Pagos" 🏹)
// ---------------------------------------------------------
app.post('/webhook', async (req, res) => {
    // A veces MP manda 'data.id', a veces manda el ID en 'data' directo, o por query.
    // Normalizamos para encontrar el ID y el Tipo.
    const body = req.body;
    const query = req.query;
    
    // Prioridad 1: Tipo en el body (JSON). Prioridad 2: Topic en la URL.
    const type = body.type || query.topic; 
    const dataId = body.data?.id || body.id || query.id;

    console.log(`📨 Webhook recibido: ${type} | ID: ${dataId}`);

    try {
        // CASO 1: ES UN PAGO REAL (Sea suscripción o pago único)
        if (type === 'payment') {
            const paymentClient = new Payment(client);
            const payment = await paymentClient.get({ id: dataId });
            
            // AQUI ESTÁ LA MAGIA: Buscamos external_reference (lo que pusimos en el modal)
            const emailReferencia = payment.external_reference;
            const emailPagador = payment.payer.email;
            const status = payment.status;
            
            // El email definitivo es: La referencia (prioridad) O el email de la tarjeta
            const emailFinal = emailReferencia || emailPagador;

            console.log(`💰 Pago Detectado (${status}) | Ref: ${emailReferencia} | Payer: ${emailPagador}`);

            if (status === 'approved' && emailFinal) {
                // Lógica de activación
                let user = await User.findOne({ email: emailFinal });

                if (user) {
                    user.isPro = true;
                    user.planType = 'pro'; // O 'black' según el monto payment.transaction_amount
                    user.updatedAt = new Date();
                    await user.save();
                    console.log(`✅ USUARIO ACTIVADO: ${emailFinal}`);
                } else {
                    // Crear usuario "fantasma" esperando que se registre
                    const newUser = new User({
                        uid: null, 
                        email: emailFinal, 
                        displayName: 'Usuario Web', 
                        photoURL: "",
                        isPro: true, 
                        planType: 'pro', 
                        createdAt: new Date(), 
                        stats: { delivered: 0, failed: 0 }
                    });
                    await newUser.save();
                    console.log(`🆕 USUARIO CREADO (Pago Web): ${emailFinal}`);
                }
            }
        }

       // CASO 2: BAJAS DE SUSCRIPCIÓN
        if (type === 'subscription_preapproval') {
            const preapproval = new PreApproval(client);
            const sub = await preapproval.get({ id: dataId });
            
            if (sub.status === 'cancelled' || sub.status === 'paused') {
                // Buscamos el email en todas las guaridas posibles de Mercado Pago
                const email = sub.external_reference || sub.payer_email || (sub.payer && sub.payer.email);
                
                console.log(`📉 Baja detectada para: ${email}`);
                
                if (email) {
                    const user = await User.findOne({ email: email });
                    if (user) {
                        user.isPro = false;
                        user.planType = 'free';
                        await user.save();
                        console.log(`❌ Usuario ${email} pasado a FREE.`);
                    } else {
                        console.log(`⚠️ Se dio de baja en MP, pero no encontré el usuario ${email} en Mongo.`);
                    }
                } else {
                    // Si Mercado Pago no mandó el email, imprimimos la data cruda para investigar
                    console.log("⚠️ Webhook de baja recibido sin email. Datos crudos de MP:", JSON.stringify(sub, null, 2));
                }
            }
        }

        res.sendStatus(200);
    } catch (error) {
        console.error("❌ Error Webhook:", error.message);
        // Respondemos 200 igual para que MP no se enoje
        res.sendStatus(200);
    }
});

// ---------------------------------------------------------
// RUTA 5: UPDATE PROFILE (Dirección de casa)
// ---------------------------------------------------------
app.post('/update_profile', verificarUsuario, async (req, res) => {
  const { email, homeAddress } = req.body;
  try {
    await User.findOneAndUpdate({ email }, { homeAddress });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// RUTA 5B: ELIMINAR CUENTA (requisito de Google Play)
app.post('/delete_account', verificarUsuario, async (req, res) => {
  // Acá el token es obligatorio, aunque el resto esté en modo permisivo
  if (!req.authUser) return res.status(401).json({ error: 'No autenticado' });
  try {
    // Primero el historial: si algo falla, el usuario puede reintentar
    const { deletedCount } = await Stop.deleteMany({ driverUid: req.authUser.uid });
    console.log(`🗑️ Historial eliminado: ${deletedCount} paradas`);
    const user = await User.findOneAndDelete({ email: req.authUser.email });
    if (user?.isPro) {
      console.warn(`⚠️ [delete] ${req.authUser.email} tenía plan activo: revisar la suscripción en Mercado Pago`);
    }
    console.log(`🗑️ Cuenta eliminada: ${req.authUser.email}`);
    res.json({ success: true });
  } catch (e) {
    console.error('Error delete_account:', e);
    res.status(500).json({ error: 'Error de servidor' });
  }
});

// RUTA 6: OPTIMIZAR RUTA (Route Optimization API)
const { GoogleAuth } = require('google-auth-library');

// Rutas ya calculadas: si piden lo mismo dentro de los 15 min, no se le paga de nuevo a Google
const cacheRutas = new Map();
const CACHE_RUTAS_MS = 15 * 60 * 1000;

app.post('/api/optimize', verificarOptimize, async (req, res) => {
  try {
    const { paradas, origin, conDetalle, destination } = req.body;

    if (!paradas || !paradas.length) {
      return res.status(400).json({ error: 'paradas requeridas' });
    }

    const ua = req.headers['user-agent'] || '';
    const origen = ua.startsWith('axios') ? 'ZUPPLY' : (ua.startsWith('Dart') ? 'APP' : 'OTRO');

    const claveRuta = JSON.stringify([origin, destination || null, !!conDetalle, paradas.map((p) => [p.lat, p.lng])]);
    const guardada = cacheRutas.get(claveRuta);
    if (guardada && Date.now() - guardada.t < CACHE_RUTAS_MS) {
      console.log(`♻️ [optimize] ${origen} | ruta repetida, ${paradas.length} paradas sin costo`);
      return res.json(guardada.respuesta);
    }

    console.log(`💵 [optimize] ${origen} | ${paradas.length} paradas | ~USD ${(paradas.length * 0.01).toFixed(2)} | ${req.authUser?.email || (req.headers['x-api-key'] ? 'con clave' : 'SIN IDENTIFICAR')}`);

    const auth = new GoogleAuth({
      credentials: JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON),
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    });

    const client = await auth.getClient();
    const token = await client.getAccessToken();

    const shipments = paradas.map((p) => ({
      deliveries: [{ arrivalLocation: { latitude: p.lat, longitude: p.lng } }]
    }));

    const vehicle = {
      startLocation: { latitude: origin.lat, longitude: origin.lng },
      costPerKilometer: 1.0,
    };

    // Si el cliente mandó un destino explícito (Vuelta a Casa / Vuelta
    // al Inicio), se lo pasamos a Route Optimization para que arme la
    // ruta terminando ahí. Sin esto, Google elige el final que le
    // convenga (típicamente la última parada) ignorando la preferencia
    // del usuario.
    if (destination && destination.lat != null && destination.lng != null) {
      vehicle.endLocation = { latitude: destination.lat, longitude: destination.lng };
    }

    const body = {
      model: {
        shipments,
        vehicles: [vehicle]
      }
    };

    // Solo pedimos polylines/detalle si el caller lo pide explícitamente.
    // La app Flutter no manda `conDetalle`, así que su request a Google
    // queda idéntica a hoy — cero cambio de latencia, payload o costo
    // para los usuarios de producción.
    if (conDetalle) {
      body.populatePolylines = true;
      body.populateTransitionPolylines = true;
      body.considerRoadTraffic = true;

      // considerRoadTraffic exige que el modelo tenga una ventana horaria
      // (si no, Google devuelve INVALID_ARGUMENT). Usamos "ahora" como inicio
      // y +12hs como fin, para cubrir una jornada de reparto completa sin
      // tener que saber de antemano cuánto va a durar la ruta.
      // Google exige el timestamp sin fracción de segundo (nanos) acá —
      // toISOString() de JS siempre agrega milisegundos, así que los recortamos.
      const aTimestampSinNanos = (fecha) => fecha.toISOString().split('.')[0] + 'Z';
      const ahora = new Date();
      const finVentana = new Date(ahora.getTime() + 12 * 60 * 60 * 1000);
      body.model.globalStartTime = aTimestampSinNanos(ahora);
      body.model.globalEndTime = aTimestampSinNanos(finVentana);
    }

    const PROJECT_ID = process.env.GOOGLE_PROJECT_ID;
    const url = `https://routeoptimization.googleapis.com/v1/projects/${PROJECT_ID}:optimizeTours`;

    const response = await require('axios').post(url, body, {
      headers: { Authorization: `Bearer ${token.token}`, 'Content-Type': 'application/json' }
    });

    const ruta = response.data.routes?.[0] || {};
    const visits = ruta.visits || [];
    const orden = visits.map((v) => v.shipmentIndex ?? 0);

    // Agregar índices faltantes
    for (let i = 0; i < paradas.length; i++) {
      if (!orden.includes(i)) orden.push(i);
    }

    const respuesta = { orden };

    // Mismo motivo: si nadie pidió detalle, la respuesta queda { orden },
    // igual que hoy — la app Flutter no ve ningún campo que no esperaba.
    if (conDetalle) {
      respuesta.routePolyline = ruta.routePolyline?.points || null;
      respuesta.transitions = (ruta.transitions || []).map(t => ({
        travelDurationSeconds: t.travelDuration ? parseInt(t.travelDuration) : null,
        travelDistanceMeters: t.travelDistanceMeters ?? null,
        routePolyline: t.routePolyline?.points || null,
      }));
      // Las métricas de la ruta vienen en routes[0].metrics (travelDuration,
      // travelDistanceMeters). Si no están, sumamos los tramos.
      const agg = ruta.metrics || {};
      const sumaTramos = (ruta.transitions || []).reduce(
        (acc, t) => acc + (t.travelDuration ? parseInt(t.travelDuration) : 0), 0);
      const sumaDist = (ruta.transitions || []).reduce(
        (acc, t) => acc + (t.travelDistanceMeters || 0), 0);
      respuesta.metrics = {
        totalDurationSeconds: agg.travelDuration ? parseInt(agg.travelDuration) : (sumaTramos || null),
        totalDistanceMeters: agg.travelDistanceMeters ?? (sumaDist || null),
      };
    }

    if (visits.length) cacheRutas.set(claveRuta, { t: Date.now(), respuesta });
    if (cacheRutas.size > 200) cacheRutas.delete(cacheRutas.keys().next().value);

    res.json(respuesta);

  } catch (error) {
    console.error('[Optimize] Error:', error.response?.data || error.message);
    res.status(500).json({ error: 'Error optimizando ruta' });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`🚀 Server RutAR corriendo en puerto ${port}`));

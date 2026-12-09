const express = require('express');
const cors = require('cors');
require('dotenv').config();

const apiKeyAuth = require('./middleware/apiKey');
const hubspotRoutes = require('./routes/hubspot.routes');
const academicoRoutes = require('./routes/academico.routes');
const expedienteRoutes = require('./routes/expediente.routes');
const finanzasRoutes = require('./routes/finanzas.routes');
const alianzasRoutes = require('./routes/alianzas.routes');
const archivosRoutes = require('./routes/archivos.routes');
const clasesRoutes = require('./routes/clases.routes');
const registroAlumnoRoutes = require('./routes/registroAlumno.routes');
const alianzasWebhookRoutes = require('./services/alianzasWebhooks.routes');
const hubspotRegistroRoutes = require('./routes/hubspotregistro.routes');
const evaluacionRoutes = require('./routes/evaluacion.routes');

const app = express();
const PORT = process.env.PORT || 4001;

app.use(cors());
app.use(express.json({ limit: '5mb' }));

// Healthcheck público del servicio independiente
app.get('/health', (req, res) => {
  res.json({ ok: true, servicio: 'api-escuela-negocios-rvoe', estado: 'activo' });
});

// Protección por API Key para las rutas operativas
app.use('/api', apiKeyAuth);

app.use('/api/hubspot', hubspotRoutes);
app.use('/api/academico', academicoRoutes);
app.use('/api/expediente', expedienteRoutes);
app.use('/api/finanzas', finanzasRoutes);
app.use('/api/alianzas', alianzasRoutes);
app.use('/api/archivos', archivosRoutes);
app.use('/api/clases', clasesRoutes);
app.use('/api/registro-alumno', registroAlumnoRoutes);
app.use('/api/alianzas/webhooks', alianzasWebhookRoutes);
app.use('/api/hubspot/registro', hubspotRegistroRoutes);
app.use('/api/evaluacion', evaluacionRoutes);
app.listen(PORT, () => {
  console.log(`API independiente de Escuela de Negocios corriendo en http://localhost:${PORT}`);
});
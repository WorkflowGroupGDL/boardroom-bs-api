const express = require('express');
const cors = require('cors');
require('dotenv').config();

const pool = require('./db'); // ajusta la ruta a tu módulo de conexión PostgreSQL
const apiKeyAuth = require('./middleware/apiKey');

const createHubspotRouter = require('./routes/hubspot.routes');
const createAcademicoRouter = require('./routes/academico.routes');
const createExpedienteRouter = require('./routes/expediente.routes');
const createFinanzasRouter = require('./routes/finanzas.routes');
const createAlianzasRouter = require('./routes/alianzas.routes');
const createArchivosRouter = require('./routes/archivos.routes');
const createClasesRouter = require('./routes/clases.routes');
const createRegistroAlumnoRouter = require('./routes/registroAlumno.routes');
const createAlianzasWebhookRouter = require('./services/alianzasWebhooks.routes');
const createHubspotRegistroRouter = require('./routes/hubspotregistro.routes');
const createEvaluacionRouter = require('./routes/evaluacion.routes');
const createCierreRouter = require('./routes/cierre.routes');
const createConstanciasRouter = require('./routes/constancias.routes');
const createPersonasRouter = require('./routes/personas.routes');
const createOperacionCeRouter = require('./routes/operacion_ce.routes');
const createUsuariosRouter = require('./routes/usuarios.routes');
const createTitulacionRouter = require('./routes/titulacion.routes');
const createAvisosRouter = require('./routes/avisos.routes');

const app = express();
const PORT = process.env.PORT || 4001;

app.set('trust proxy', 1);
app.use(cors());
app.use(express.json({ limit: '5mb' }));

// Healthcheck público del servicio independiente
app.get('/health', (_req, res) => {
  res.json({ ok: true, servicio: 'api-escuela-negocios-rvoe', estado: 'activo' });
});

// Protección por API Key para las rutas operativas
app.use('/api', apiKeyAuth);

// Subrutas específicas antes de prefijos generales
app.use('/api/alianzas/webhooks', createAlianzasWebhookRouter(pool));
app.use('/api/hubspot/registro', createHubspotRegistroRouter(pool));

app.use('/api/hubspot', createHubspotRouter(pool));
app.use('/api/academico', createAcademicoRouter(pool));
app.use('/api/expediente', createExpedienteRouter(pool));
app.use('/api/finanzas', createFinanzasRouter(pool));
app.use('/api/alianzas', createAlianzasRouter(pool));
app.use('/api/archivos', createArchivosRouter(pool));
app.use('/api/clases', createClasesRouter(pool));
app.use('/api/registro-alumno', createRegistroAlumnoRouter(pool));
app.use('/api/evaluacion', createEvaluacionRouter(pool));
app.use('/api/cierre', createCierreRouter(pool));
app.use('/api/constancias', createConstanciasRouter(pool));
app.use('/api/personas', createPersonasRouter(pool));
app.use('/api/operacion-ce', createOperacionCeRouter(pool));
app.use('/api/usuarios', createUsuariosRouter(pool));
app.use('/api/titulacion', createTitulacionRouter(pool));
app.use('/api/avisos', createAvisosRouter(pool));

// Manejo centralizado de errores JSON o inesperados
app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'JSON inválido en el cuerpo de la petición' });
  }
  console.error('Error no controlado en app:', err);
  return res.status(500).json({ ok: false, error: err?.message || 'Error interno del servidor' });
});

app.listen(PORT, () => {
  console.log(`API independiente de Escuela de Negocios corriendo en http://localhost:${PORT}`);
});
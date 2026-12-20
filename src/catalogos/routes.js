const express = require('express');
const router = express.Router();

// Ajusta esta ruta al archivo donde exportas tu Pool de PostgreSQL,
// o usa req.app.get('pool') si lo guardaste con app.set('pool', pool).
let pool;
try {
  const db = require('./db');
  pool = db.pool || db;
} catch (_) {
  pool = null;
}

function getPool(req) {
  return req.app.get('pool') || pool;
}

router.get('/roles', async (req, res) => {
  try {
    const dbPool = getPool(req);
    if (!dbPool) {
      return res.status(500).json({ ok: false, error: 'Pool de base de datos no disponible' });
    }

    const { rows } = await dbPool.query(
      `SELECT codigo, nombre, es_matriculable, es_alumno_base, orden
       FROM catalogo_roles
       WHERE activo = TRUE
       ORDER BY orden ASC, nombre ASC`
    );

    return res.json({ ok: true, data: rows });
  } catch (err) {
    console.error('[GET /api/catalogos/roles]', err);
    return res.status(500).json({ ok: false, error: 'Error al consultar catálogo de roles' });
  }
});

module.exports = router;

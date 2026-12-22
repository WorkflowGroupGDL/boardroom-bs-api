// src/routes/rlsProtectedRoutes.example.js
const express = require('express');
const { requireTenantOrMaster, assertValidUuid } = require('../middleware/tenantContext');

function createRlsProtectedRouter() {
  const router = express.Router();

  // Lectura de alumnos (bloquea modo public)
  router.get('/alumnos', requireTenantOrMaster, async (req, res, next) => {
    try {
      const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
      const rows = await req.db.runInTenantTx(async (client) => {
        const result = await client.query(
          `SELECT alumno_id, persona_id, matricula, estatus_general, franquicia_id, created_at
           FROM public.alumnos
           ORDER BY created_at DESC
           LIMIT $1`,
          [limit]
        );
        return result.rows;
      });
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return next(err);
    }
  });

  // Alta de alumno acotada por RLS (WITH CHECK valida franquicia_id)
  router.post('/alumnos', requireTenantOrMaster, async (req, res, next) => {
    try {
      const { persona_id, matricula, estatus_general = 'activo' } = req.body || {};
      if (!persona_id || !matricula) {
        return res.status(400).json({ ok: false, error: 'persona_id y matricula son obligatorios' });
      }

      const targetFranquiciaId = req.db.isMatrixAdmin
        ? assertValidUuid(req.body.franquicia_id, 'franquicia_id')
        : req.db.tenantId;

      const created = await req.db.runInTenantTx(async (client) => {
        const result = await client.query(
          `INSERT INTO public.alumnos (persona_id, matricula, estatus_general, franquicia_id)
           VALUES ($1, $2, $3, $4)
           RETURNING alumno_id, persona_id, matricula, estatus_general, franquicia_id`,
          [persona_id, String(matricula).trim(), estatus_general, targetFranquiciaId]
        );
        return result.rows[0];
      });

      return res.status(201).json({ ok: true, data: created });
    } catch (err) {
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS' });
      }
      return next(err);
    }
  });

  // Vista con security_invoker = true: SIEMPRE dentro de runInTenantTx
  router.get('/inscripciones/resumen', requireTenantOrMaster, async (req, res, next) => {
    try {
      const rows = await req.db.runInTenantTx(async (client) => {
        const result = await client.query(
          `SELECT *
           FROM public.vw_inscripciones_por_franquicia
           ORDER BY 1`
        );
        return result.rows;
      });
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return next(err);
    }
  });

  // Pagos de cursos/diplomados (política EXISTS hacia inscripciones_cursos_diplomados)
  router.get('/pagos-cursos-diplomados', requireTenantOrMaster, async (req, res, next) => {
    try {
      const rows = await req.db.runInTenantTx(async (client) => {
        const result = await client.query(
          `SELECT pago_cd_id, inscripcion_cd_id, monto, estatus, created_at
           FROM public.pagos_cursos_diplomados
           ORDER BY created_at DESC
           LIMIT 200`
        );
        return result.rows;
      });
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = createRlsProtectedRouter;

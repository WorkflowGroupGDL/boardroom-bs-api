const express = require('express');
const { withTenantTransaction, assertValidUuid } = require('../middleware/tenantContext');

function resolverTxContext(req, explicitFranquiciaId = null, { allowPublicRead = false } = {}) {
  if (explicitFranquiciaId) {
    return {
      tenantId: assertValidUuid(String(explicitFranquiciaId), 'franquicia_id'),
      isMatrixAdmin: false,
      failClosed: false
    };
  }
  if (req?.db && typeof req.db.runInTenantTx === 'function') {
    if (req.db.isMatrixAdmin) return { tenantId: null, isMatrixAdmin: true, failClosed: false };
    if (req.db.tenantId) {
      return {
        tenantId: assertValidUuid(String(req.db.tenantId), 'franquicia_id'),
        isMatrixAdmin: false,
        failClosed: false
      };
    }
  }
  if (req?.tenantAuthMode === 'api_key' && req?.tenant?.franquicia_id) {
    const scopes = Array.isArray(req.tenant.scopes) ? req.tenant.scopes : [];
    if (scopes.includes('*')) return { tenantId: null, isMatrixAdmin: true, failClosed: false };
    return {
      tenantId: assertValidUuid(String(req.tenant.franquicia_id), 'franquicia_id'),
      isMatrixAdmin: false,
      failClosed: false
    };
  }
  return { tenantId: null, isMatrixAdmin: allowPublicRead, failClosed: !allowPublicRead };
}

function handleTxError(res, err, routeLabel) {
  console.error(`Error en ${routeLabel}:`, err);
  if (err.code === '42501') {
    return res.status(403).json({
      ok: false,
      error: 'Operación bloqueada por política RLS multi-tenant'
    });
  }
  return res.status(err.statusCode || 500).json({
    ok: false,
    error: err.message,
    code: err.code || null
  });
}

module.exports = function createEvaluacionRouter(pool) {
  const router = express.Router();

  function calcularPromedio(d, w, p, r) {
    const nums = [d, w, p, r].map((n) => Number(n)).filter((n) => !Number.isNaN(n));
    if (!nums.length) return 5.0;
    const avg = nums.reduce((acc, val) => acc + val, 0) / nums.length;
    return Number(avg.toFixed(2));
  }

  // GET /api/evaluacion/docentes?q=&docente_id=&grupo_id=
  router.get('/docentes', async (req, res) => {
    const { q = '', docente_id = '', grupo_id = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(docente_id).trim()) {
      valores.push(String(docente_id).trim());
      condiciones.push(`ed.docente_id = $${valores.length}::uuid`);
    }

    if (String(grupo_id).trim()) {
      valores.push(String(grupo_id).trim());
      condiciones.push(`ed.grupo_id = $${valores.length}::uuid`);
    }

    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        COALESCE(p.nombre, '') ILIKE $${idx}
        OR COALESCE(p.apellido_paterno, '') ILIKE $${idx}
        OR COALESCE(gc.clave_grupo, '') ILIKE $${idx}
        OR COALESCE(m.nombre_materia, '') ILIKE $${idx}
        OR COALESCE(ed.comentarios, '') ILIKE $${idx}
      )`);
    }

    const whereClause = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT ed.*,
                  gc.clave_grupo,
                  m.nombre_materia,
                  p.nombre AS docente_nombre,
                  p.apellido_paterno AS docente_apellido_paterno
           FROM public.evaluacion_docente ed
           JOIN public.grupos_clase gc ON gc.grupo_id = ed.grupo_id
           JOIN public.materias m ON m.materia_id = gc.materia_id
           JOIN public.docentes d ON d.docente_id = ed.docente_id
           JOIN public.personas p ON p.persona_id = d.persona_id
           ${whereClause}
           ORDER BY ed.fecha_evaluacion DESC NULLS LAST`,
          valores
        );
        return r;
      });
      res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/evaluacion/docentes');
    }
  });

  // POST /api/evaluacion/docentes
  router.post('/docentes', async (req, res) => {
    const {
      grupo_id,
      docente_id,
      inscripcion_grupo_id = null,
      puntaje_dominio = 5,
      puntaje_didactica = 5,
      puntaje_puntualidad = 5,
      puntaje_retro = 5,
      comentarios = null
    } = req.body;

    if (!grupo_id || !docente_id) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos obligatorios: grupo_id, docente_id'
      });
    }

    const promedio = calcularPromedio(puntaje_dominio, puntaje_didactica, puntaje_puntualidad, puntaje_retro);

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `INSERT INTO public.evaluacion_docente
             (grupo_id, docente_id, inscripcion_grupo_id, puntaje_dominio, puntaje_didactica,
              puntaje_puntualidad, puntaje_retro, puntaje_promedio, comentarios)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::numeric, $5::numeric, $6::numeric, $7::numeric, $8::numeric, $9)
           RETURNING *`,
          [
            grupo_id,
            docente_id,
            inscripcion_grupo_id && String(inscripcion_grupo_id).trim() !== '' ? String(inscripcion_grupo_id).trim() : null,
            Number(puntaje_dominio),
            Number(puntaje_didactica),
            Number(puntaje_puntualidad),
            Number(puntaje_retro),
            promedio,
            comentarios || null
          ]
        );
        return rows[0];
      });
      res.status(201).json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/evaluacion/docentes');
    }
  });

  // PATCH /api/evaluacion/docentes/:evaluacionId
  router.patch('/docentes/:evaluacionId', async (req, res) => {
    const { evaluacionId } = req.params;
    const {
      puntaje_dominio,
      puntaje_didactica,
      puntaje_puntualidad,
      puntaje_retro,
      comentarios
    } = req.body;

    try {
      const out = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const actualRes = await client.query(
          `SELECT * FROM public.evaluacion_docente WHERE evaluacion_id = $1::uuid`,
          [evaluacionId]
        );
        if (!actualRes.rows.length) {
          return { notFound: true };
        }
        const act = actualRes.rows[0];

        const d = puntaje_dominio !== undefined && puntaje_dominio !== '' ? Number(puntaje_dominio) : Number(act.puntaje_dominio);
        const w = puntaje_didactica !== undefined && puntaje_didactica !== '' ? Number(puntaje_didactica) : Number(act.puntaje_didactica);
        const p = puntaje_puntualidad !== undefined && puntaje_puntualidad !== '' ? Number(puntaje_puntualidad) : Number(act.puntaje_puntualidad);
        const r = puntaje_retro !== undefined && puntaje_retro !== '' ? Number(puntaje_retro) : Number(act.puntaje_retro);
        const promedio = calcularPromedio(d, w, p, r);

        const { rows } = await client.query(
          `UPDATE public.evaluacion_docente
           SET puntaje_dominio = $1::numeric,
               puntaje_didactica = $2::numeric,
               puntaje_puntualidad = $3::numeric,
               puntaje_retro = $4::numeric,
               puntaje_promedio = $5::numeric,
               comentarios = COALESCE($6, comentarios),
               updated_at = NOW()
           WHERE evaluacion_id = $7::uuid
           RETURNING *`,
          [d, w, p, r, promedio, comentarios ?? null, evaluacionId]
        );

        return { data: rows[0] };
      });

      if (out.notFound) {
        return res.status(404).json({ ok: false, error: 'Evaluación docente no encontrada' });
      }

      res.json({ ok: true, data: out.data });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/evaluacion/docentes/:evaluacionId');
    }
  });

  return router;
};

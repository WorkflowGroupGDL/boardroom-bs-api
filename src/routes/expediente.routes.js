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

module.exports = function createExpedienteRouter(pool) {
  const router = express.Router();

  async function obtenerExpedientePorInscripcion(client, inscripcionId) {
    const { rows } = await client.query(
      `SELECT ea.*, cd.codigo, cd.nombre_documento, cd.requiere_original_fisico, cd.obligatorio
       FROM public.expediente_alumno ea
       JOIN public.catalogo_documentos_sep cd ON cd.tipo_documento_id = ea.tipo_documento_id
       WHERE ea.inscripcion_id = $1::uuid
       ORDER BY cd.tipo_documento_id`,
      [inscripcionId]
    );
    return rows;
  }

  // GET /api/expediente/inscripcion/:inscripcionId
  router.get('/inscripcion/:inscripcionId', async (req, res) => {
    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        return obtenerExpedientePorInscripcion(client, req.params.inscripcionId);
      });
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/expediente/inscripcion/:inscripcionId');
    }
  });

  // POST /api/expediente/:inscripcionId/inicializar
  router.post('/:inscripcionId/inicializar', async (req, res) => {
    try {
      const out = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const insc = await client.query(
          `SELECT inscripcion_id FROM public.inscripciones_programa WHERE inscripcion_id = $1::uuid`,
          [req.params.inscripcionId]
        );
        if (!insc.rows.length) {
          return { notFound: true };
        }

        await client.query(
          `INSERT INTO public.expediente_alumno (inscripcion_id, tipo_documento_id, estatus)
           SELECT $1::uuid, cd.tipo_documento_id, 'pendiente'
           FROM public.catalogo_documentos_sep cd
           WHERE COALESCE(cd.obligatorio, TRUE) = TRUE
           ON CONFLICT (inscripcion_id, tipo_documento_id) DO NOTHING`,
          [req.params.inscripcionId]
        );

        const rows = await obtenerExpedientePorInscripcion(client, req.params.inscripcionId);
        return { data: rows };
      });

      if (out.notFound) {
        return res.status(404).json({ ok: false, error: 'Inscripción no encontrada' });
      }
      return res.json({ ok: true, data: out.data });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/expediente/:inscripcionId/inicializar');
    }
  });

  // PATCH /api/expediente/:expedienteId
  router.patch('/:expedienteId', async (req, res) => {
    const {
      estatus,
      archivo_digital_url = null,
      cotejado_fisicamente = null,
      validado_por = null,
      comentarios_rechazo = null,
    } = req.body || {};

    const estatusLimpio = estatus && String(estatus).trim() ? String(estatus).trim() : null;
    const urlLimpia = archivo_digital_url && String(archivo_digital_url).trim()
      ? String(archivo_digital_url).trim()
      : null;

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `UPDATE public.expediente_alumno
           SET
             estatus = COALESCE($1, estatus),
             archivo_digital_url = COALESCE($2, archivo_digital_url),
             cotejado_fisicamente = COALESCE($3::boolean, cotejado_fisicamente),
             fecha_recepcion = CASE
               WHEN fecha_recepcion IS NOT NULL THEN fecha_recepcion
               WHEN $2 IS NOT NULL OR $1 IN ('recibido', 'en_revision', 'validado') THEN CURRENT_DATE
               ELSE fecha_recepcion
             END,
             fecha_validacion = CASE
               WHEN $1 = 'validado' THEN COALESCE(fecha_validacion, CURRENT_DATE)
               ELSE fecha_validacion
             END,
             validado_por = COALESCE($4, validado_por),
             comentarios_rechazo = COALESCE($5, comentarios_rechazo),
             updated_at = NOW()
           WHERE expediente_id = $6::uuid
           RETURNING *`,
          [
            estatusLimpio,
            urlLimpia,
            typeof cotejado_fisicamente === 'boolean' ? cotejado_fisicamente : null,
            validado_por || null,
            comentarios_rechazo !== undefined ? comentarios_rechazo : null,
            req.params.expedienteId
          ]
        );
        return rows[0] || null;
      });

      if (!row) {
        return res.status(404).json({ ok: false, error: 'Documento de expediente no encontrado' });
      }
      return res.json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/expediente/:expedienteId');
    }
  });

  return router;
};

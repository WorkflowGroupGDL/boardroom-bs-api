const express = require('express');
const path = require('path');
const fs = require('fs');
const { withTenantTransaction, assertValidUuid } = require('../middleware/tenantContext');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

module.exports = function createArchivosRouter(pool) {
  const router = express.Router();
  const UPLOADS_BASE_DIR = path.resolve(__dirname, '../../uploads');

  function resolverRutaSegura(rutaRelativa) {
    const limpia = String(rutaRelativa || '').replace(/^\/+/, '');
    const rutaFinal = path.resolve(UPLOADS_BASE_DIR, limpia);
    if (!rutaFinal.startsWith(UPLOADS_BASE_DIR + path.sep)) {
      throw new Error('Ruta de archivo no permitida');
    }
    return rutaFinal;
  }

  async function servirUbicacion(ubicacion, res) {
    if (/^https?:\/\//i.test(ubicacion)) {
      return res.redirect(ubicacion);
    }

    let rutaAbsoluta;
    try {
      rutaAbsoluta = resolverRutaSegura(ubicacion);
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }

    if (!fs.existsSync(rutaAbsoluta)) {
      return res.status(404).json({ ok: false, error: 'Archivo físico no encontrado en servidor' });
    }

    return res.sendFile(rutaAbsoluta);
  }

  // Descargar/ver archivo de expediente SEP validando contra la BD
  router.get('/expediente/:expedienteId', async (req, res) => {
    const { expedienteId } = req.params;
    if (!UUID_REGEX.test(String(expedienteId).trim())) {
      return res.status(400).json({ ok: false, error: 'expedienteId inválido' });
    }

    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT archivo_digital_url
           FROM public.expediente_alumno
           WHERE expediente_id = $1::uuid`,
          [String(expedienteId).trim()]
        );
        return r;
      });

      if (!rows.length || !rows[0].archivo_digital_url) {
        return res.status(404).json({ ok: false, error: 'Documento no encontrado en expediente' });
      }

      return servirUbicacion(rows[0].archivo_digital_url, res);
    } catch (err) {
      return handleTxError(res, err, 'GET /api/archivos/expediente/:expedienteId');
    }
  });

  // Descargar/ver acuerdo RVOE validando contra la BD
  router.get('/rvoe/:rvoeId', async (req, res) => {
    const rvoeIdNum = Number(req.params.rvoeId);
    if (!Number.isInteger(rvoeIdNum) || rvoeIdNum <= 0) {
      return res.status(400).json({ ok: false, error: 'rvoeId inválido' });
    }

    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT archivo_acuerdo_url
           FROM public.rvoes
           WHERE rvoe_id = $1::int`,
          [rvoeIdNum]
        );
        return r;
      });

      if (!rows.length || !rows[0].archivo_acuerdo_url) {
        return res.status(404).json({ ok: false, error: 'Acuerdo RVOE sin archivo registrado' });
      }

      return servirUbicacion(rows[0].archivo_acuerdo_url, res);
    } catch (err) {
      return handleTxError(res, err, 'GET /api/archivos/rvoe/:rvoeId');
    }
  });

  return router;
};

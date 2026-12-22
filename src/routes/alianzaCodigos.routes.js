const express = require('express');
const { withTenantTransaction, assertValidUuid } = require('../middleware/tenantContext');
const { createAlianzaCodigosService } = require('../services/alianzaCodigos.service');

const TIPOS_PERMITIDOS = new Set([
  'codigo.canjeado',
  'inscripcion.registrada',
  'pago.cobrado',
  'pago.reembolsado',
  'inscripcion.cancelada',
  'cohorte.confirmada'
]);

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

module.exports = function createAlianzaCodigosRouter(pool) {
  const router = express.Router();
  const service = createAlianzaCodigosService(pool);

  router.post('/validar', async (req, res) => {
    const { codigo } = req.body || {};
    try {
      const resultado = await withTenantTransaction(pool, resolverTxContext(req), async () => {
        return service.validarCodigo(codigo);
      });
      if (!resultado.ok) {
        return res.status(resultado.status || 400).json({
          ok: false,
          error: resultado.error,
          data: resultado.data || null
        });
      }
      return res.status(200).json({
        ok: true,
        respaldo: resultado.respaldo,
        data: resultado.data
      });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/alianza-codigos/validar');
    }
  });

  router.post('/eventos', async (req, res) => {
    const { id_evento, tipo, codigo, ocurrido_en, datos } = req.body || {};
    if (!tipo || !TIPOS_PERMITIDOS.has(tipo) || !codigo) {
      return res.status(400).json({
        ok: false,
        error: 'Se requieren tipo válido y codigo.'
      });
    }

    try {
      const out = await withTenantTransaction(pool, resolverTxContext(req), async () => {
        const fila = await service.encolarEvento({
          idEvento: id_evento,
          tipo,
          codigo,
          ocurridoEn: ocurrido_en,
          datos
        });
        await service.procesarColaPendientes(10);
        return fila;
      });
      return res.status(202).json({ ok: true, id_evento: out.id_evento, data: out });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/alianza-codigos/eventos');
    }
  });

  router.post('/procesar-cola', async (req, res) => {
    const limit = Math.min(Math.max(1, Number(req.body?.limit) || 25), 100);
    try {
      const resultados = await withTenantTransaction(pool, resolverTxContext(req), async () => {
        return service.procesarColaPendientes(limit);
      });
      return res.json({ ok: true, procesados: resultados.length, resultados });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/alianza-codigos/procesar-cola');
    }
  });

  return router;
};

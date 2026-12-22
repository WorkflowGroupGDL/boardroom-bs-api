const express = require('express');
const { withTenantTransaction, assertValidUuid } = require('../middleware/tenantContext');
const {
  createAlianzaCodigosService,
  normalizarCodigoAlianza
} = require('../services/alianzaCodigos.service');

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

function limpiarTexto(val, maxLen = 160) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!s) return null;
  return s.slice(0, maxLen);
}

function normalizarFechaIso(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  const match = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (!match) return null;
  const d = new Date(`${match[1]}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? null : match[1];
}

function normalizarListaCodigos(body = {}) {
  const candidatos = [];
  if (Array.isArray(body.codigos)) {
    candidatos.push(...body.codigos);
  }
  if (body.codigo) {
    candidatos.push(body.codigo);
  }
  if (body.codigo_alianza) {
    candidatos.push(body.codigo_alianza);
  }
  const normalizados = candidatos
    .map((c) => normalizarCodigoAlianza(String(c || '').trim()))
    .filter(Boolean);

  return [...new Set(normalizados)];
}

module.exports = function createCohortesRouter(pool) {
  const router = express.Router();
  const alianzaService = createAlianzaCodigosService(pool);

  // POST /api/cohortes/confirmar
  router.post('/confirmar', async (req, res) => {
    const body = req.body || {};
    const cohorte = limpiarTexto(body.cohorte || body.generacion || body.cohorte_codigo, 100);
    const fechaInicio = normalizarFechaIso(body.fecha_inicio);
    const programa = limpiarTexto(body.programa || body.programa_codigo || body.clave_plan, 100);
    const codigosExplicitos = normalizarListaCodigos(body);

    if (!cohorte || !fechaInicio) {
      return res.status(400).json({
        ok: false,
        error: 'Se requieren cohorte y fecha_inicio válida (YYYY-MM-DD)'
      });
    }

    try {
      const codigosRes = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        if (codigosExplicitos.length > 0) {
          await client.query(
            `UPDATE public.alianza_codigos
             SET cohorte_codigo = COALESCE(cohorte_codigo, $1),
                 programa_codigo = COALESCE(programa_codigo, $2),
                 updated_at = NOW()
             WHERE UPPER(codigo) = ANY($3::text[])`,
            [cohorte, programa, codigosExplicitos.map((c) => c.toUpperCase())]
          );
        }

        if (codigosExplicitos.length > 0) {
          return client.query(
            `SELECT DISTINCT codigo, programa_codigo, cohorte_codigo
             FROM public.alianza_codigos
             WHERE UPPER(codigo) = ANY($1::text[])
             ORDER BY codigo ASC`,
            [codigosExplicitos.map((c) => c.toUpperCase())]
          );
        }
        if (programa) {
          return client.query(
            `SELECT DISTINCT codigo, programa_codigo, cohorte_codigo
             FROM public.alianza_codigos
             WHERE (
               (cohorte_codigo IS NOT NULL AND UPPER(cohorte_codigo) = UPPER($1))
               OR (programa_codigo IS NOT NULL AND UPPER(programa_codigo) = UPPER($2))
             )
             ORDER BY codigo ASC`,
            [cohorte, programa]
          );
        }
        return client.query(
          `SELECT DISTINCT codigo, programa_codigo, cohorte_codigo
           FROM public.alianza_codigos
           WHERE cohorte_codigo IS NOT NULL AND UPPER(cohorte_codigo) = UPPER($1)
           ORDER BY codigo ASC`,
          [cohorte]
        );
      });

      const codigosAfectados = codigosRes.rows.length
        ? codigosRes.rows.map((r) => normalizarCodigoAlianza(r.codigo)).filter(Boolean)
        : codigosExplicitos;

      const codigosUnicos = [...new Set(codigosAfectados)];
      let eventosEncolados = 0;

      for (const cod of codigosUnicos) {
        try {
          await alianzaService.encolarEvento({
            idEvento: `cohorte-confirmada-${cohorte}-${fechaInicio}-${cod}`,
            tipo: 'cohorte.confirmada',
            codigo: cod,
            datos: {
              cohorte,
              fecha_inicio: fechaInicio
            }
          });
          eventosEncolados += 1;
        } catch (err) {
          console.warn(`Error encolando cohorte.confirmada para ${cod}:`, err.message);
        }
      }

      if (eventosEncolados > 0) {
        try {
          await alianzaService.procesarColaPendientes(Math.max(10, eventosEncolados));
        } catch (procErr) {
          console.warn('Evento cohorte.confirmada pendiente de reintento:', procErr.message);
        }
      }

      return res.status(200).json({
        ok: true,
        cohorte,
        fecha_inicio: fechaInicio,
        programa: programa || null,
        codigos_notificados: codigosUnicos,
        eventos_encolados: eventosEncolados
      });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/cohortes/confirmar');
    }
  });

  return router;
};

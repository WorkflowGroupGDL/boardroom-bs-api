const jwt = require('jsonwebtoken');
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

function limpiarTexto(val, maxLen = 120) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s ? s.slice(0, maxLen) : null;
}

function createResolverFranquiciaService(options = {}) {
  const jwtSecret = options.jwtSecret || process.env.JWT_SECRET || 'boardroom_secret_key_2026';

  async function resolverConCliente(client, req, { codigoRaw, slugRaw } = {}) {
    if (req?.tenantAuthMode === 'api_key' && req?.tenant?.franquicia_id) {
      return req.tenant.franquicia_id;
    }

    const body = req?.body || {};
    const rawToken = limpiarTexto(body.ref_token, 2000);

    if (rawToken) {
      try {
        const decoded = jwt.verify(rawToken, jwtSecret);
        if (decoded && decoded.purpose === 'referral_attribution' && decoded.franquicia_id) {
          const { rows } = await client.query(
            `SELECT id
             FROM public.franquicias
             WHERE id = $1
               AND estatus = 'activa'
             LIMIT 1`,
            [decoded.franquicia_id]
          );
          if (rows[0]?.id) return rows[0].id;
        }
      } catch {
        // Token vencido o inválido: no atribuir por token
      }
    }

    const cleanCodigo = limpiarTexto(codigoRaw ?? body.codigo_referido, 120);
    if (cleanCodigo) {
      const { rows } = await client.query(
        `SELECT id
         FROM public.franquicias
         WHERE estatus = 'activa'
           AND UPPER(codigo_referido) = UPPER($1)
         LIMIT 1`,
        [cleanCodigo]
      );
      if (rows[0]?.id) return rows[0].id;
    }

    const cleanSlug = limpiarTexto(slugRaw ?? body.franquicia_slug ?? body.slug_franquicia, 120);
    if (cleanSlug) {
      const { rows } = await client.query(
        `SELECT id
         FROM public.franquicias
         WHERE estatus = 'activa'
           AND LOWER(slug) = LOWER($1)
         LIMIT 1`,
        [cleanSlug]
      );
      if (rows[0]?.id) return rows[0].id;
    }

    return null;
  }

  async function resolverFranquiciaDesdeRequest(clientOrPool, req, { codigoRaw, slugRaw } = {}) {
    if (req?.tenantAuthMode === 'api_key' && req?.tenant?.franquicia_id) {
      return req.tenant.franquicia_id;
    }

    // Si ya se pasó un client transaccional (tiene release), úsalo directamente
    if (clientOrPool && typeof clientOrPool.release === 'function') {
      return resolverConCliente(clientOrPool, req, { codigoRaw, slugRaw });
    }

    const txContext = resolverTxContext(req, null, { allowPublicRead: true });
    return withTenantTransaction(clientOrPool, txContext, async (client) =>
      resolverConCliente(client, req, { codigoRaw, slugRaw })
    );
  }

  return {
    resolverFranquiciaDesdeRequest,
    resolverFranquiciaConCliente: resolverConCliente
  };
}

module.exports = {
  createResolverFranquiciaService,
  resolverTxContext,
  handleTxError
};

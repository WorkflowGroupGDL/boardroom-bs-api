const jwt = require('jsonwebtoken');

function limpiarTexto(val, maxLen = 120) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s ? s.slice(0, maxLen) : null;
}

function createResolverFranquiciaService(options = {}) {
  const jwtSecret = options.jwtSecret || process.env.JWT_SECRET || 'boardroom_secret_key_2026';

  async function resolverFranquiciaDesdeRequest(clientOrPool, req, { codigoRaw, slugRaw } = {}) {
    if (req?.tenantAuthMode === 'api_key' && req?.tenant?.franquicia_id) {
      return req.tenant.franquicia_id;
    }

    const body = req?.body || {};
    const rawToken = limpiarTexto(body.ref_token, 2000);

    if (rawToken) {
      try {
        const decoded = jwt.verify(rawToken, jwtSecret);
        if (decoded && decoded.purpose === 'referral_attribution' && decoded.franquicia_id) {
          const { rows } = await clientOrPool.query(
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
      const { rows } = await clientOrPool.query(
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
      const { rows } = await clientOrPool.query(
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

  return { resolverFranquiciaDesdeRequest };
}

module.exports = { createResolverFranquiciaService };

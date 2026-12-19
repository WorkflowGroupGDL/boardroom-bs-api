const crypto = require('crypto');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function esUuid(val) {
  return UUID_REGEX.test(String(val || '').trim());
}

function hashApiKey(rawKey) {
  return crypto
    .createHash('sha256')
    .update(String(rawKey || '').trim())
    .digest('hex');
}

function extraerApiKey(req) {
  const headerKey =
    req.headers['x-api-key'] ||
    req.headers['x-franquicia-api-key'] ||
    req.headers['x-tenant-key'];

  if (typeof headerKey === 'string' && headerKey.trim()) {
    return headerKey.trim();
  }

  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    const token = auth.slice(7).trim();
    if (token.startsWith('bbs_fk_') || token.startsWith('bbs_live_')) {
      return token;
    }
  }

  return null;
}

function normalizarScopes(scopesRaw) {
  if (Array.isArray(scopesRaw)) {
    return scopesRaw.map((s) => String(s).trim()).filter(Boolean);
  }
  if (typeof scopesRaw === 'string') {
    try {
      const parsed = JSON.parse(scopesRaw);
      if (Array.isArray(parsed)) {
        return parsed.map((s) => String(s).trim()).filter(Boolean);
      }
    } catch {
      return scopesRaw.split(',').map((s) => s.trim()).filter(Boolean);
    }
  }
  return [];
}

function createTenantAuthMiddleware(pool, options = {}) {
  const {
    allowUnauthenticated = true,
    adminHeaderName = 'x-admin-token',
    adminEnvVar = 'ADMIN_API_TOKEN'
  } = options;

  return async function tenantAuthMiddleware(req, res, next) {
    req.tenant = null;
    req.tenantAuthMode = 'anonymous';

    const rawApiKey = extraerApiKey(req);

    // 1. Autenticación por API Key de franquicia (tenant restringido)
    if (rawApiKey) {
      try {
        const keyHash = hashApiKey(rawApiKey);
        const prefix = rawApiKey.slice(0, 16);

        const { rows } = await pool.query(
          `SELECT
             id AS franquicia_id,
             nombre,
             slug,
             codigo_referido,
             estatus,
             scopes,
             metadata
           FROM public.franquicias
           WHERE api_key_hash = $1
             AND (api_key_prefix IS NULL OR api_key_prefix = $2)
           LIMIT 1`,
          [keyHash, prefix]
        );

        if (!rows.length) {
          return res.status(401).json({
            ok: false,
            error: 'API Key de franquicia inválida'
          });
        }

        const franq = rows[0];
        if (franq.estatus !== 'activa') {
          return res.status(403).json({
            ok: false,
            error: `La franquicia se encuentra en estatus '${franq.estatus}'`
          });
        }

        const scopes = normalizarScopes(franq.scopes);
        req.tenant = {
          franquicia_id: franq.franquicia_id,
          nombre: franq.nombre,
          slug: franq.slug,
          codigo_referido: franq.codigo_referido,
          estatus: franq.estatus,
          scopes,
          metadata: franq.metadata || {}
        };
        req.tenantAuthMode = 'api_key';
        return next();
      } catch (err) {
        console.error('Error en tenantAuthMiddleware (api_key):', err);
        return res.status(500).json({
          ok: false,
          error: 'Error verificando credenciales de franquicia'
        });
      }
    }

    // 2. Autenticación administrativa / matriz (sin restricción de tenant)
    const adminTokenEnv = String(process.env[adminEnvVar] || '').trim();
    const adminTokenReq = String(req.headers[adminHeaderName] || '').trim();
    if (adminTokenEnv && adminTokenReq && adminTokenReq === adminTokenEnv) {
      req.tenant = {
        franquicia_id: null,
        nombre: 'Boardroom Matriz',
        slug: 'matriz',
        codigo_referido: null,
        estatus: 'activa',
        scopes: ['*'],
        metadata: {}
      };
      req.tenantAuthMode = 'admin';
      return next();
    }

    // 3. Sesión de usuario verificada si un middleware previo pobló req.user
    if (req.user && typeof req.user === 'object') {
      const rol = String(req.user.rol || req.user.role || '').toLowerCase();
      const userFranquiciaId = esUuid(req.user.franquicia_id) ? req.user.franquicia_id : null;

      if (['admin', 'superadmin', 'matriz', 'direccion_general'].includes(rol)) {
        req.tenant = {
          franquicia_id: userFranquiciaId,
          nombre: 'Boardroom Matriz',
          slug: 'matriz',
          codigo_referido: null,
          estatus: 'activa',
          scopes: ['*'],
          metadata: {}
        };
        req.tenantAuthMode = 'session_admin';
        return next();
      }

      if (userFranquiciaId) {
        req.tenant = {
          franquicia_id: userFranquiciaId,
          scopes: normalizarScopes(req.user.scopes)
        };
        req.tenantAuthMode = 'session_tenant';
        return next();
      }
    }

    if (!allowUnauthenticated) {
      return res.status(401).json({
        ok: false,
        error: 'Credenciales de tenant o sesión requeridas'
      });
    }

    return next();
  };
}

function requireTenantScope(requiredScope) {
  return function checkScope(req, res, next) {
    if (req.tenantAuthMode === 'admin' || req.tenantAuthMode === 'session_admin') {
      return next();
    }

    const scopes = Array.isArray(req.tenant?.scopes) ? req.tenant.scopes : [];
    if (scopes.includes('*') || scopes.includes(requiredScope)) {
      return next();
    }

    return res.status(403).json({
      ok: false,
      error: `Permiso insuficiente para el alcance requerido: ${requiredScope}`
    });
  };
}

module.exports = {
  createTenantAuthMiddleware,
  requireTenantScope,
  hashApiKey,
  extraerApiKey
};

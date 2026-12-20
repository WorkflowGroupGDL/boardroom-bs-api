const crypto = require('crypto');
const jwt = require('jsonwebtoken');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ADMIN_ROLES = new Set([
  'admin',
  'superadmin',
  'matriz',
  'direccion_general',
  'usuario_global',
  'global_admin',
]);

function esUuid(val) {
  return UUID_REGEX.test(String(val || '').trim());
}

function hashApiKey(rawKey) {
  return crypto
    .createHash('sha256')
    .update(String(rawKey || '').trim())
    .digest('hex');
}

function extraerBearerToken(req) {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return null;
  if (!auth.toLowerCase().startsWith('bearer ')) return null;
  const token = auth.slice(7).trim();
  if (!token || token.startsWith('bbs_fk_') || token.startsWith('bbs_live_')) {
    return null;
  }
  return token;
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

function verificarJwtSesion(req, jwtSecret) {
  if (req.user && typeof req.user === 'object') {
    return req.user;
  }
  const bearerToken = extraerBearerToken(req);
  if (!bearerToken) return null;

  try {
    const decoded = jwt.verify(bearerToken, jwtSecret);
    if (decoded && typeof decoded === 'object' && decoded.purpose === 'session') {
      req.user = decoded;
      return decoded;
    }
  } catch {
    // JWT inválido o expirado
  }
  return null;
}

function createTenantAuthMiddleware(pool, options = {}) {
  const {
    allowUnauthenticated = true,
    adminHeaderName = 'x-admin-token',
    adminEnvVar = 'ADMIN_API_TOKEN',
    masterKeyEnvVar = 'API_KEY',
    allowMasterKeyFallback = false,
    jwtSecret = process.env.JWT_SECRET || 'boardroom_secret_key_2026',
  } = options;

  return async function tenantAuthMiddleware(req, res, next) {
    req.tenant = null;
    req.tenantAuthMode = 'anonymous';

    // 0. Token administrativo por cabecera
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
        metadata: {},
      };
      req.tenantAuthMode = 'admin';
      return next();
    }

    // 1. Sesión JWT (prioritaria sobre API Key de franquicia para usuarios autenticados)
    const sessionUser = verificarJwtSesion(req, jwtSecret);
    if (sessionUser) {
      const rol = String(sessionUser.rol || sessionUser.role || sessionUser.user_role || '')
        .trim()
        .toLowerCase();
      const userFranquiciaId = esUuid(sessionUser.franquicia_id)
        ? sessionUser.franquicia_id
        : null;
      const esGlobal = Boolean(sessionUser.es_alcance_global);
      const esStaff = Boolean(sessionUser.is_staff);

      if (esGlobal || ADMIN_ROLES.has(rol)) {
        req.tenant = {
          franquicia_id: userFranquiciaId,
          nombre: 'Boardroom Matriz',
          slug: 'matriz',
          codigo_referido: null,
          estatus: 'activa',
          scopes: ['*'],
          metadata: { es_alcance_global: true },
        };
        req.tenantAuthMode = 'session_admin';
        return next();
      }

      if (esStaff && userFranquiciaId) {
        req.tenant = {
          franquicia_id: userFranquiciaId,
          scopes: normalizarScopes(sessionUser.scopes),
        };
        req.tenantAuthMode = 'session_tenant';
        return next();
      }

      if (userFranquiciaId) {
        req.tenant = {
          franquicia_id: userFranquiciaId,
          scopes: normalizarScopes(sessionUser.scopes),
        };
        req.tenantAuthMode = 'session_tenant';
        return next();
      }
    }

    // 2. API Key de franquicia en public.franquicia_api_keys
    const rawApiKey = extraerApiKey(req);
    if (rawApiKey) {
      try {
        const keyHash = hashApiKey(rawApiKey);
        const prefix = rawApiKey.slice(0, 24);

        const { rows } = await pool.query(
          `SELECT
             k.id AS key_id,
             k.key_prefix,
             k.scopes AS key_scopes,
             f.id AS franquicia_id,
             f.nombre,
             f.slug,
             f.codigo_referido,
             f.estatus,
             f.comision_pct,
             f.config_json,
             f.metadata
           FROM public.franquicia_api_keys k
           JOIN public.franquicias f ON f.id = k.franquicia_id
           WHERE k.key_hash = $1
             AND k.activa = TRUE
           LIMIT 1`,
          [keyHash]
        );

        if (!rows.length) {
          const masterKey = String(process.env[masterKeyEnvVar] || '').trim();
          if (allowMasterKeyFallback && masterKey && rawApiKey === masterKey) {
            req.tenant = null;
            req.tenantAuthMode = 'master_key';
            return next();
          }

          return res.status(401).json({
            ok: false,
            error: 'API Key de franquicia inválida o inactiva',
          });
        }

        const franq = rows[0];
        if (franq.estatus !== 'activa') {
          return res.status(403).json({
            ok: false,
            error: `La franquicia se encuentra en estatus '${franq.estatus}'`,
          });
        }

        const scopes = normalizarScopes(franq.key_scopes);
        req.tenant = {
          key_id: franq.key_id,
          key_prefix: franq.key_prefix || prefix,
          franquicia_id: franq.franquicia_id,
          franquicia_nombre: franq.nombre,
          nombre: franq.nombre,
          slug: franq.slug,
          codigo_referido: franq.codigo_referido,
          estatus: franq.estatus,
          comision_pct: franq.comision_pct,
          config_json: franq.config_json || {},
          scopes,
          metadata: franq.metadata || {},
        };
        req.tenantAuthMode = 'api_key';

        pool
          .query('UPDATE public.franquicia_api_keys SET last_used_at = NOW() WHERE id = $1', [
            franq.key_id,
          ])
          .catch(() => {});

        return next();
      } catch (err) {
        console.error('Error en tenantAuthMiddleware (franquicia_api_keys):', err);
        return res.status(500).json({
          ok: false,
          error: 'Error verificando credenciales de franquicia',
        });
      }
    }

    if (!allowUnauthenticated) {
      return res.status(401).json({
        ok: false,
        error: 'Credenciales de tenant o sesión requeridas',
      });
    }

    return next();
  };
}

function requireTenantApiKey(req, res, next) {
  if (req.tenantAuthMode !== 'api_key' || !req.tenant) {
    return res.status(401).json({ ok: false, error: 'Se requiere x-api-key de franquicia' });
  }
  return next();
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
      error: `Permiso insuficiente para el alcance requerido: ${requiredScope}`,
    });
  };
}

module.exports = {
  createTenantAuthMiddleware,
  requireTenantApiKey,
  requireTenantScope,
  requireScope: requireTenantScope,
  hashApiKey,
  extraerApiKey,
};

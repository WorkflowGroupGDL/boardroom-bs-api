const crypto = require('crypto');

module.exports = function apiKeyAuth(req, res, next) {
  if (req.method === 'OPTIONS') {
    return next();
  }

  // 1. Alcance global o admin explícito
  if (
    req.tenantAuthMode === 'session_admin' ||
    req.tenantAuthMode === 'admin' ||
    req.user?.es_alcance_global === true
  ) {
    return next();
  }

  // 2. Franquiciatario autenticado por JWT con franquicia_id válida
  const franquiciaId = req.user?.franquicia_id || req.tenant?.franquicia_id || null;
  if (req.tenantAuthMode === 'session_tenant' && req.user?.is_staff && franquiciaId) {
    const requestedTenant =
      req.headers['x-franquicia-id'] ||
      req.headers['x-tenant-id'] ||
      req.body?.franquicia_id ||
      req.query?.franquicia_id ||
      null;

    if (requestedTenant && String(requestedTenant) !== String(franquiciaId)) {
      return res.status(403).json({
        ok: false,
        error: 'No tienes permiso para operar sobre otra franquicia.',
      });
    }

    return next();
  }

  // 3. API Key de franquicia ya validada por tenantAuthMiddleware
  if (req.tenantAuthMode === 'api_key' && req.tenant?.franquicia_id) {
    return next();
  }

  // 4. Fallback clásico de llave maestra (solo integraciones / scripts)
  const configuredKey = String(process.env.API_KEY || '').trim();
  if (!configuredKey) {
    return res.status(500).json({
      ok: false,
      error: 'Configuración incompleta: API_KEY no definida en el servidor',
    });
  }

  const providedKey = String(req.header('x-api-key') || '').trim();
  const a = Buffer.from(providedKey, 'utf8');
  const b = Buffer.from(configuredKey, 'utf8');

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    console.warn('[apiKeyAuth] 401', {
      path: req.originalUrl,
      hasHeader: Boolean(providedKey),
      providedLen: a.length,
      expectedLen: b.length,
      origin: req.get('origin') || null,
    });
    res.setHeader('WWW-Authenticate', 'ApiKey realm="EscuelaNegociosAPI"');
    return res.status(401).json({
      ok: false,
      error: 'No autorizado: x-api-key inválida o faltante',
    });
  }

  return next();
};

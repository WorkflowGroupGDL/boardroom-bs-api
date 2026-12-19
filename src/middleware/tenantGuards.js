// middleware/tenantGuards.js
function requireTenantApiKey(req, res, next) {
  if (req.tenantAuthMode !== 'api_key' || !req.tenant) {
    return res.status(401).json({ error: 'Se requiere x-api-key de franquicia' });
  }
  return next();
}

function requireScope(scope) {
  return (req, res, next) => {
    const scopes = Array.isArray(req.tenant?.scopes) ? req.tenant.scopes : [];
    if (!scopes.includes('*') && !scopes.includes(scope)) {
      return res.status(403).json({ error: `Permiso insuficiente: ${scope}` });
    }
    return next();
  };
}

module.exports = { requireTenantApiKey, requireScope };
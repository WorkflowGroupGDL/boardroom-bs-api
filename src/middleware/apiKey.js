const crypto = require('crypto');

module.exports = function apiKeyAuth(req, res, next) {
  if (req.method === 'OPTIONS') {
    return next();
  }

  const configuredKey = process.env.API_KEY;
  if (!configuredKey) {
    return res.status(500).json({
      ok: false,
      error: 'Configuración incompleta: API_KEY no definida en el servidor',
    });
  }

  const providedKey = req.header('x-api-key') || '';
  const a = Buffer.from(providedKey, 'utf8');
  const b = Buffer.from(configuredKey, 'utf8');

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    res.setHeader('WWW-Authenticate', 'ApiKey realm="EscuelaNegociosAPI"');
    return res.status(401).json({
      ok: false,
      error: 'No autorizado: x-api-key inválida o faltante',
    });
  }

  return next();
};
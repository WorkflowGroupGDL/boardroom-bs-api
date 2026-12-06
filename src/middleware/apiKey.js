module.exports = function apiKeyAuth(req, res, next) {
    const configuredKey = process.env.HUBSPOT_TOKEN;
    if (!configuredKey) {
      return next();
    }
  
    const providedKey = req.header('x-api-key');
    if (!providedKey || providedKey !== configuredKey) {
      return res.status(401).json({
        ok: false,
        error: 'No autorizado: x-api-key inválida o faltante',
      });
    }
  
    return next();
  };
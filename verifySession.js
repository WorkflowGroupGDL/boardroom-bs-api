// verifySession.js
const jwt = require('jsonwebtoken');

function verifySession(req, res, next) {
  const jwtSecret = String(process.env.JWT_SECRET || '').trim();
  if (!jwtSecret) {
    return res.status(500).json({
      success: false,
      message: 'Configuración incompleta: JWT_SECRET no definida en el servidor.',
    });
  }

  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="BoardroomSession"');
    return res.status(401).json({
      success: false,
      message: 'Acceso no autorizado. Token de sesión no proporcionado.',
    });
  }

  const token = authHeader.slice(7).trim();

  try {
    const decoded = jwt.verify(token, jwtSecret);

    if (!decoded || typeof decoded !== 'object' || !decoded.contactId) {
      return res.status(403).json({
        success: false,
        message: 'Token de sesión inválido.',
      });
    }

    if (decoded.purpose === 'password_reset') {
      return res.status(403).json({
        success: false,
        message: 'Token no válido para esta operación.',
      });
    }

    req.user = {
      contactId: String(decoded.contactId).trim(),
      email: decoded.email ? String(decoded.email).trim().toLowerCase() : null,
      role: decoded.user_role ? String(decoded.user_role).trim().toLowerCase() : null,
    };

    return next();
  } catch (_error) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="BoardroomSession", error="invalid_token"');
    return res.status(401).json({
      success: false,
      message: 'Tu sesión ha expirado o es inválida. Inicia sesión nuevamente.',
    });
  }
}

module.exports = verifySession;
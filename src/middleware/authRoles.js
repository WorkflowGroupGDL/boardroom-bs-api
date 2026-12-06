const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'boardroom_secret_key_2026';

function authorizeRoles(...allowedRoles) {
  const normalizados = allowedRoles.map((r) => String(r).toLowerCase());

  return (req, res, next) => {
    if (req.method === 'OPTIONS') {
      return next();
    }

    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="EscuelaNegociosAPI"');
      return res.status(401).json({
        ok: false,
        error: 'No autorizado: falta token Bearer JWT',
      });
    }

    const token = authHeader.slice(7).trim();
    if (!token) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="EscuelaNegociosAPI", error="invalid_request"');
      return res.status(401).json({
        ok: false,
        error: 'No autorizado: token vacío',
      });
    }

    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      const rolUsuario = String(decoded.user_role || decoded.role || '').toLowerCase();

      if (!rolUsuario) {
        return res.status(403).json({
          ok: false,
          error: 'Acceso denegado: el token no incluye rol de usuario',
        });
      }

      if (normalizados.length > 0 && !normalizados.includes(rolUsuario)) {
        return res.status(403).json({
          ok: false,
          error: `Acceso denegado: se requiere rol [${normalizados.join(', ')}], tu rol es '${rolUsuario}'`,
        });
      }

      req.user = { ...decoded, role: rolUsuario };
      return next();
    } catch (err) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="EscuelaNegociosAPI", error="invalid_token"');
      return res.status(401).json({
        ok: false,
        error: 'Sesión expirada o token JWT inválido',
      });
    }
  };
}

module.exports = { authorizeRoles };
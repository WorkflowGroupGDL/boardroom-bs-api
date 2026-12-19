// src/middleware/tenantContext.js
const crypto = require('crypto');

function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey)).digest('hex');
}

function createTenantMiddleware(pool) {
  return async function resolveTenant(req, res, next) {
    const rawKey = (req.header('x-api-key') || '').trim();

    if (!rawKey) {
      req.tenant = null;
      req.tenantAuthMode = 'public';
      return next();
    }

    try {
      const keyHash = hashApiKey(rawKey);
      const { rows } = await pool.query(
        `SELECT
           k.id AS key_id,
           k.scopes,
           f.id AS franquicia_id,
           f.codigo_referido,
           f.nombre AS franquicia_nombre,
           f.estatus,
           f.comision_pct,
           f.config_json
         FROM public.franquicia_api_keys k
         JOIN public.franquicias f ON f.id = k.franquicia_id
         WHERE k.key_hash = $1
           AND k.activa = TRUE
           AND f.estatus = 'activa'
         LIMIT 1`,
        [keyHash]
      );

      if (!rows.length) {
        // Deja pasar a apiKeyAuth si usas una clave maestra global de admin;
        // si no, corta con 401.
        const masterKey = (process.env.API_KEY || '').trim();
        if (masterKey && rawKey === masterKey) {
          req.tenant = null;
          req.tenantAuthMode = 'master_key';
          return next();
        }
        return res.status(401).json({
          ok: false,
          error: 'API key de franquicia inválida o inactiva'
        });
      }

      req.tenant = rows[0];
      req.tenantAuthMode = 'api_key';

      pool
        .query('UPDATE public.franquicia_api_keys SET last_used_at = NOW() WHERE id = $1', [
          rows[0].key_id
        ])
        .catch(() => {});

      return next();
    } catch (err) {
      console.error('Error en resolveTenant:', err.message);
      return res.status(500).json({ ok: false, error: 'Error validando API key de franquicia' });
    }
  };
}

module.exports = { createTenantMiddleware, hashApiKey };

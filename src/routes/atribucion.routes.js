const express = require('express');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');

function normalizeCode(raw = '') {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, '');
}

function createAtribucionRouter(pool, options = {}) {
  const router = express.Router();
  const jwtSecret = options.jwtSecret || process.env.JWT_SECRET || 'boardroom_secret_key_2026';
  const defaultFrontendUrl = process.env.FRONTEND_URL || 'https://boardroom-business.school';

  const redirectLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false,
  });

  async function buscarFranquiciaActiva(codigo) {
    const { rows } = await pool.query(
      `SELECT id, nombre, slug, codigo_referido, estatus
       FROM public.franquicias
       WHERE UPPER(codigo_referido) = $1
         AND estatus = 'activa'
       LIMIT 1`,
      [codigo]
    );
    return rows[0] || null;
  }

  // Enlace corto seguro: GET /r/:codigo -> 302 a la misma página canónica con token opaco
  router.get('/r/:codigo', redirectLimiter, async (req, res) => {
    const codigo = normalizeCode(req.params.codigo);
    const rawDest = typeof req.query.to === 'string' ? req.query.to : '/cursos-detalles.html';
    const safeDest = rawDest.startsWith('/') && !rawDest.startsWith('//')
      ? rawDest
      : '/cursos-detalles.html';

    try {
      const targetUrl = new URL(safeDest, defaultFrontendUrl);

      if (!codigo) {
        return res.redirect(302, targetUrl.toString());
      }

      const franquicia = await buscarFranquiciaActiva(codigo);
      if (!franquicia) {
        targetUrl.searchParams.set('ref_status', 'invalid');
        return res.redirect(302, targetUrl.toString());
      }

      const refToken = jwt.sign(
        {
          purpose: 'referral_attribution',
          franquicia_id: franquicia.id,
          slug: franquicia.slug,
          codigo_referido: franquicia.codigo_referido,
        },
        jwtSecret,
        { expiresIn: '24h' }
      );

      // Cookie HttpOnly opcional (útil si el enlace se sirve bajo el mismo dominio)
      res.cookie('bbs_ref_token', refToken, {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        maxAge: 24 * 60 * 60 * 1000,
        path: '/',
      });

      targetUrl.searchParams.set('ref_token', refToken);
      return res.redirect(302, targetUrl.toString());
    } catch (err) {
      console.error('Error en redirección /r/:codigo:', err.message);
      return res.redirect(302, defaultFrontendUrl);
    }
  });

  // Resolver metadata pública mínima a partir del ref_token (para prellenar badge/aviso en UI)
  router.post('/api/atribucion/resolver', async (req, res) => {
    const { ref_token: refToken } = req.body || {};
    if (typeof refToken !== 'string' || !refToken.trim()) {
      return res.status(400).json({ ok: false, valid: false, error: 'ref_token requerido' });
    }

    try {
      const decoded = jwt.verify(refToken.trim(), jwtSecret);
      if (!decoded || decoded.purpose !== 'referral_attribution' || !decoded.codigo_referido) {
        return res.status(401).json({ ok: false, valid: false, error: 'Token de atribución inválido' });
      }

      const franquicia = await buscarFranquiciaActiva(normalizeCode(decoded.codigo_referido));
      if (!franquicia) {
        return res.status(404).json({ ok: false, valid: false, error: 'Franquicia inactiva o no encontrada' });
      }

      return res.status(200).json({
        ok: true,
        valid: true,
        data: {
          nombre: franquicia.nombre,
          slug: franquicia.slug,
          codigo_referido: franquicia.codigo_referido,
        },
      });
    } catch {
      return res.status(401).json({ ok: false, valid: false, error: 'Token expirado o inválido' });
    }
  });

  return router;
}

module.exports = createAtribucionRouter;

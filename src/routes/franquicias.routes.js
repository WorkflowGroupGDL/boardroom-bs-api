const express = require('express');
const crypto = require('crypto');
const { requireTenantScope, hashApiKey } = require('../middleware/tenantAuth');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ESTATUS_VALIDOS = ['activa', 'suspendida', 'inactiva'];

function esUuid(val) {
  return UUID_REGEX.test(String(val || '').trim());
}

function limpiarTexto(val, maxLen = 160) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s ? s.slice(0, maxLen) : null;
}

function generarSlug(texto) {
  return String(texto || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function generarApiKeyFranquicia() {
  const randomPart = crypto.randomBytes(24).toString('hex');
  return `bbs_fk_${randomPart}`;
}

function normalizarScopes(scopesRaw) {
  const defaultScopes = ['read:inscripciones', 'write:inscripciones'];
  if (!scopesRaw) return defaultScopes;
  if (Array.isArray(scopesRaw)) {
    const limpios = scopesRaw.map((s) => String(s).trim()).filter(Boolean);
    return limpios.length ? limpios : defaultScopes;
  }
  if (typeof scopesRaw === 'string') {
    try {
      const parsed = JSON.parse(scopesRaw);
      if (Array.isArray(parsed)) {
        const limpios = parsed.map((s) => String(s).trim()).filter(Boolean);
        return limpios.length ? limpios : defaultScopes;
      }
    } catch {
      const limpios = scopesRaw.split(',').map((s) => String(s).trim()).filter(Boolean);
      return limpios.length ? limpios : defaultScopes;
    }
  }
  return defaultScopes;
}

function esAdminMatriz(req) {
  return req?.tenantAuthMode === 'admin' || req?.tenantAuthMode === 'session_admin';
}

function createFranquiciasRouter(pool) {
  const router = express.Router();

  // Resolver metadata pública de sede por slug (para rutas limpias /f/<slug>)
  router.get('/publica/:slug', async (req, res) => {
    const slug = generarSlug(req.params.slug);
    if (!slug) {
      return res.status(400).json({ ok: false, error: 'Slug inválido' });
    }

    try {
      const { rows } = await pool.query(
        `SELECT
           id AS franquicia_id,
           nombre,
           slug,
           codigo_referido,
           estatus,
           metadata
         FROM public.franquicias
         WHERE LOWER(slug) = LOWER($1)
           AND estatus = 'activa'
         LIMIT 1`,
        [slug]
      );

      if (!rows.length) {
        return res.status(404).json({ ok: false, error: 'Franquicia no encontrada o inactiva' });
      }

      return res.json({ ok: true, data: rows[0] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Listar franquicias (si es API Key de franquicia, solo devuelve la propia)
  router.get('/', async (req, res) => {
    try {
      if (req.tenantAuthMode === 'api_key' && req.tenant?.franquicia_id) {
        const { rows } = await pool.query(
          `SELECT
             f.id AS franquicia_id,
             f.nombre,
             f.slug,
             f.codigo_referido,
             f.estatus,
             f.api_key_prefix,
             f.scopes,
             f.metadata,
             f.created_at,
             f.updated_at,
             COALESCE(v.inscripciones_activas, 0)::int AS inscripciones_activas,
             COALESCE(v.inscripciones_baja, 0)::int AS inscripciones_baja,
             COALESCE(v.monto_neto_total, 0)::numeric(12,2) AS monto_neto_total
           FROM public.franquicias f
           LEFT JOIN public.vw_inscripciones_por_franquicia v
             ON v.franquicia_id = f.id
           WHERE f.id = $1::uuid`,
          [req.tenant.franquicia_id]
        );
        return res.json({ ok: true, data: rows });
      }

      if (!esAdminMatriz(req)) {
        return res.status(403).json({
          ok: false,
          error: 'Se requieren credenciales de matriz/administrador para listar todas las franquicias'
        });
      }

      const { rows } = await pool.query(
        `SELECT
           f.id AS franquicia_id,
           f.nombre,
           f.slug,
           f.codigo_referido,
           f.estatus,
           f.api_key_prefix,
           f.scopes,
           f.metadata,
           f.created_at,
           f.updated_at,
           COALESCE(v.inscripciones_activas, 0)::int AS inscripciones_activas,
           COALESCE(v.inscripciones_baja, 0)::int AS inscripciones_baja,
           COALESCE(v.monto_neto_total, 0)::numeric(12,2) AS monto_neto_total
         FROM public.franquicias f
         LEFT JOIN public.vw_inscripciones_por_franquicia v
           ON v.franquicia_id = f.id
         ORDER BY f.nombre ASC`
      );

      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Crear franquicia y emitir API Key inicial (solo matriz/admin)
  router.post('/', requireTenantScope('admin:franquicias'), async (req, res) => {
    if (!esAdminMatriz(req)) {
      return res.status(403).json({ ok: false, error: 'Solo matriz puede crear franquicias' });
    }

    const body = req.body || {};
    const nombre = limpiarTexto(body.nombre, 160);
    const codigoReferido = limpiarTexto(body.codigo_referido, 120)?.toUpperCase();
    const slug = generarSlug(body.slug || nombre);

    if (!nombre || !codigoReferido || !slug) {
      return res.status(400).json({
        ok: false,
        error: 'nombre, codigo_referido y slug (o nombre válido) son obligatorios'
      });
    }

    const estatus = ESTATUS_VALIDOS.includes(body.estatus) ? body.estatus : 'activa';
    const scopes = normalizarScopes(body.scopes);
    const metadata = body.metadata && typeof body.metadata === 'object' ? body.metadata : {};

    const apiKeyPlana = generarApiKeyFranquicia();
    const apiKeyHash = hashApiKey(apiKeyPlana);
    const apiKeyPrefix = apiKeyPlana.slice(0, 16);

    try {
      const { rows } = await pool.query(
        `INSERT INTO public.franquicias (
           nombre, slug, codigo_referido, estatus,
           api_key_hash, api_key_prefix, scopes, metadata
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)
         RETURNING
           id AS franquicia_id, nombre, slug, codigo_referido,
           estatus, api_key_prefix, scopes, metadata, created_at, updated_at`,
        [
          nombre,
          slug,
          codigoReferido,
          estatus,
          apiKeyHash,
          apiKeyPrefix,
          JSON.stringify(scopes),
          JSON.stringify(metadata)
        ]
      );

      return res.status(201).json({
        ok: true,
        data: rows[0],
        api_key: apiKeyPlana,
        nota: 'Guarda esta API Key ahora; solo se muestra una vez.'
      });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({
          ok: false,
          error: 'Ya existe una franquicia con ese slug o codigo_referido'
        });
      }
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Rotar API Key de franquicia (solo matriz/admin)
  router.post('/:franquiciaId/rotar-key', requireTenantScope('admin:franquicias'), async (req, res) => {
    if (!esAdminMatriz(req)) {
      return res.status(403).json({ ok: false, error: 'Solo matriz puede rotar API Keys' });
    }

    const { franquiciaId } = req.params;
    if (!esUuid(franquiciaId)) {
      return res.status(400).json({ ok: false, error: 'franquiciaId inválido' });
    }

    const apiKeyPlana = generarApiKeyFranquicia();
    const apiKeyHash = hashApiKey(apiKeyPlana);
    const apiKeyPrefix = apiKeyPlana.slice(0, 16);

    try {
      const { rows } = await pool.query(
        `UPDATE public.franquicias
         SET api_key_hash = $1,
             api_key_prefix = $2,
             updated_at = NOW()
         WHERE id = $3::uuid
         RETURNING
           id AS franquicia_id, nombre, slug, codigo_referido,
           estatus, api_key_prefix, scopes, updated_at`,
        [apiKeyHash, apiKeyPrefix, franquiciaId.trim()]
      );

      if (!rows.length) {
        return res.status(404).json({ ok: false, error: 'Franquicia no encontrada' });
      }

      return res.json({
        ok: true,
        data: rows[0],
        api_key: apiKeyPlana,
        nota: 'API Key rotada; la clave anterior quedó invalidada.'
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Actualizar estatus, scopes o metadata (solo matriz/admin)
  router.patch('/:franquiciaId', requireTenantScope('admin:franquicias'), async (req, res) => {
    if (!esAdminMatriz(req)) {
      return res.status(403).json({ ok: false, error: 'Solo matriz puede actualizar franquicias' });
    }

    const { franquiciaId } = req.params;
    if (!esUuid(franquiciaId)) {
      return res.status(400).json({ ok: false, error: 'franquiciaId inválido' });
    }

    const body = req.body || {};
    if (body.estatus && !ESTATUS_VALIDOS.includes(body.estatus)) {
      return res.status(400).json({
        ok: false,
        error: `Estatus inválido. Opciones: ${ESTATUS_VALIDOS.join(', ')}`
      });
    }

    try {
      const { rows } = await pool.query(
        `UPDATE public.franquicias
         SET nombre = COALESCE($1, nombre),
             estatus = COALESCE($2, estatus),
             scopes = COALESCE($3::jsonb, scopes),
             metadata = COALESCE($4::jsonb, metadata),
             updated_at = NOW()
         WHERE id = $5::uuid
         RETURNING
           id AS franquicia_id, nombre, slug, codigo_referido,
           estatus, api_key_prefix, scopes, metadata, updated_at`,
        [
          body.nombre !== undefined ? limpiarTexto(body.nombre, 160) : null,
          body.estatus || null,
          body.scopes !== undefined ? JSON.stringify(normalizarScopes(body.scopes)) : null,
          body.metadata !== undefined && typeof body.metadata === 'object'
            ? JSON.stringify(body.metadata)
            : null,
          franquiciaId.trim()
        ]
      );

      if (!rows.length) {
        return res.status(404).json({ ok: false, error: 'Franquicia no encontrada' });
      }

      return res.json({ ok: true, data: rows[0] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Resumen aislado de la franquicia activa o de todas si es matriz
  router.get('/resumen', async (req, res) => {
    try {
      if (req.tenantAuthMode === 'api_key' && req.tenant?.franquicia_id) {
        const { rows } = await pool.query(
          `SELECT *
           FROM public.vw_inscripciones_por_franquicia
           WHERE franquicia_id = $1::uuid`,
          [req.tenant.franquicia_id]
        );
        return res.json({ ok: true, data: rows[0] || null });
      }

      if (!esAdminMatriz(req)) {
        return res.status(403).json({ ok: false, error: 'Acceso no autorizado' });
      }

      const { rows } = await pool.query(
        `SELECT *
         FROM public.vw_inscripciones_por_franquicia
         ORDER BY monto_neto_total DESC, franquicia_nombre ASC`
      );
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
}

module.exports = createFranquiciasRouter;

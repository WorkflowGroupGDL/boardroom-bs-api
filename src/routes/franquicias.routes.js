const express = require('express');
const crypto = require('crypto');
const { requireTenantScope, hashApiKey } = require('../middleware/tenantAuth');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ESTATUS_VALIDOS = ['activa', 'suspendida', 'inactiva'];
const DEFAULT_SCOPES = ['read:inscripciones', 'write:inscripciones'];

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
  if (!scopesRaw) return DEFAULT_SCOPES;
  if (Array.isArray(scopesRaw)) {
    const limpios = [...new Set(scopesRaw.map((s) => String(s).trim()).filter(Boolean))];
    return limpios.length ? limpios : DEFAULT_SCOPES;
  }
  if (typeof scopesRaw === 'string') {
    try {
      const parsed = JSON.parse(scopesRaw);
      if (Array.isArray(parsed)) {
        const limpios = [...new Set(parsed.map((s) => String(s).trim()).filter(Boolean))];
        return limpios.length ? limpios : DEFAULT_SCOPES;
      }
    } catch {
      const limpios = [...new Set(scopesRaw.split(',').map((s) => String(s).trim()).filter(Boolean))];
      return limpios.length ? limpios : DEFAULT_SCOPES;
    }
  }
  return DEFAULT_SCOPES;
}

function esAdminMatriz(req) {
  return req?.tenantAuthMode === 'admin' || req?.tenantAuthMode === 'session_admin';
}

async function insertarApiKeyEnTabla(clientOrPool, { franquiciaId, scopes, activa = true }) {
  const apiKeyPlana = generarApiKeyFranquicia();
  const apiKeyHash = hashApiKey(apiKeyPlana);
  const apiKeyPrefix = apiKeyPlana.slice(0, 16);
  const scopesArray = normalizarScopes(scopes);

  const { rows } = await clientOrPool.query(
    `INSERT INTO public.franquicia_api_keys (
       franquicia_id, key_prefix, key_hash, scopes, activa
     )
     VALUES ($1::uuid, $2, $3, $4::text[], $5)
     RETURNING id, franquicia_id, key_prefix, scopes, activa, last_used_at, created_at`,
    [franquiciaId, apiKeyPrefix, apiKeyHash, scopesArray, activa]
  );

  return {
    apiKeyPlana,
    apiKeyPrefix,
    keyRecord: rows[0]
  };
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
             COALESCE(
               (
                 SELECT k.key_prefix
                 FROM public.franquicia_api_keys k
                 WHERE k.franquicia_id = f.id AND k.activa = TRUE
                 ORDER BY k.created_at DESC
                 LIMIT 1
               ),
               f.api_key_prefix
             ) AS api_key_prefix,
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
           COALESCE(
             (
               SELECT k.key_prefix
               FROM public.franquicia_api_keys k
               WHERE k.franquicia_id = f.id AND k.activa = TRUE
               ORDER BY k.created_at DESC
               LIMIT 1
             ),
             f.api_key_prefix
           ) AS api_key_prefix,
           f.scopes,
           f.metadata,
           f.created_at,
           f.updated_at,
           COALESCE(v.inscripciones_activas, 0)::int AS inscripciones_activas,
           COALESCE(v.inscripciones_baja, 0)::int AS inscripciones_baja,
           COALESCE(v.monto_neto_total, 0)::numeric(12,2) AS monto_neto_total,
           COALESCE(
             (
               SELECT COUNT(*)::int
               FROM public.franquicia_api_keys k
               WHERE k.franquicia_id = f.id AND k.activa = TRUE
             ),
             0
           ) AS api_keys_activas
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

  // Crear franquicia y emitir API Key inicial en public.franquicia_api_keys (solo matriz/admin)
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

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows } = await client.query(
        `INSERT INTO public.franquicias (
           nombre, slug, codigo_referido, estatus, scopes, metadata
         )
         VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)
         RETURNING
           id AS franquicia_id, nombre, slug, codigo_referido,
           estatus, scopes, metadata, created_at, updated_at`,
        [nombre, slug, codigoReferido, estatus, JSON.stringify(scopes), JSON.stringify(metadata)]
      );

      const franquicia = rows[0];
      const { apiKeyPlana, apiKeyPrefix, keyRecord } = await insertarApiKeyEnTabla(client, {
        franquiciaId: franquicia.franquicia_id,
        scopes,
        activa: true
      });

      await client.query('COMMIT');

      return res.status(201).json({
        ok: true,
        data: {
          ...franquicia,
          api_key_prefix: apiKeyPrefix
        },
        api_key: apiKeyPlana,
        key: keyRecord,
        nota: 'Guarda esta API Key ahora; solo se muestra una vez.'
      });
    } catch (err) {
      await client.query('ROLLBACK');
      if (err.code === '23505') {
        return res.status(409).json({
          ok: false,
          error: 'Ya existe una franquicia con ese slug o codigo_referido'
        });
      }
      return res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  // Listar API Keys de una franquicia (solo matriz/admin; nunca devuelve hash ni secreto)
  router.get('/:franquiciaId/api-keys', requireTenantScope('admin:franquicias'), async (req, res) => {
    if (!esAdminMatriz(req)) {
      return res.status(403).json({ ok: false, error: 'Solo matriz puede consultar API Keys' });
    }

    const { franquiciaId } = req.params;
    if (!esUuid(franquiciaId)) {
      return res.status(400).json({ ok: false, error: 'franquiciaId inválido' });
    }

    try {
      const { rows } = await pool.query(
        `SELECT id, franquicia_id, key_prefix, scopes, activa, last_used_at, created_at
         FROM public.franquicia_api_keys
         WHERE franquicia_id = $1::uuid
         ORDER BY created_at DESC`,
        [franquiciaId.trim()]
      );

      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Emitir una API Key adicional sin revocar anteriores (solo matriz/admin)
  router.post('/:franquiciaId/api-keys', requireTenantScope('admin:franquicias'), async (req, res) => {
    if (!esAdminMatriz(req)) {
      return res.status(403).json({ ok: false, error: 'Solo matriz puede emitir API Keys' });
    }

    const { franquiciaId } = req.params;
    if (!esUuid(franquiciaId)) {
      return res.status(400).json({ ok: false, error: 'franquiciaId inválido' });
    }

    const body = req.body || {};
    const revocarAnteriores = Boolean(body.revocar_anteriores);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const franqRes = await client.query(
        `SELECT id, nombre, slug, codigo_referido, estatus, scopes
         FROM public.franquicias
         WHERE id = $1::uuid
         LIMIT 1`,
        [franquiciaId.trim()]
      );

      if (!franqRes.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, error: 'Franquicia no encontrada' });
      }

      const franq = franqRes.rows[0];
      const scopes = normalizarScopes(body.scopes ?? franq.scopes);

      if (revocarAnteriores) {
        await client.query(
          `UPDATE public.franquicia_api_keys
           SET activa = FALSE
           WHERE franquicia_id = $1::uuid AND activa = TRUE`,
          [franq.id]
        );
      }

      const { apiKeyPlana, keyRecord } = await insertarApiKeyEnTabla(client, {
        franquiciaId: franq.id,
        scopes,
        activa: true
      });

      await client.query('COMMIT');

      return res.status(201).json({
        ok: true,
        data: keyRecord,
        api_key: apiKeyPlana,
        nota: 'Guarda esta API Key ahora; solo se muestra una vez.'
      });
    } catch (err) {
      await client.query('ROLLBACK');
      return res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  // Revocar una API Key específica de una franquicia (solo matriz/admin)
  router.patch('/:franquiciaId/api-keys/:keyId/revocar', requireTenantScope('admin:franquicias'), async (req, res) => {
    if (!esAdminMatriz(req)) {
      return res.status(403).json({ ok: false, error: 'Solo matriz puede revocar API Keys' });
    }

    const { franquiciaId, keyId } = req.params;
    if (!esUuid(franquiciaId) || !esUuid(keyId)) {
      return res.status(400).json({ ok: false, error: 'franquiciaId o keyId inválido' });
    }

    try {
      const { rows } = await pool.query(
        `UPDATE public.franquicia_api_keys
         SET activa = FALSE
         WHERE id = $1::uuid AND franquicia_id = $2::uuid
         RETURNING id, franquicia_id, key_prefix, scopes, activa, last_used_at, created_at`,
        [keyId.trim(), franquiciaId.trim()]
      );

      if (!rows.length) {
        return res.status(404).json({ ok: false, error: 'API Key no encontrada para esta franquicia' });
      }

      return res.json({ ok: true, data: rows[0] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Rotar API Key de franquicia en public.franquicia_api_keys (solo matriz/admin)
  router.post('/:franquiciaId/rotar-key', requireTenantScope('admin:franquicias'), async (req, res) => {
    if (!esAdminMatriz(req)) {
      return res.status(403).json({ ok: false, error: 'Solo matriz puede rotar API Keys' });
    }

    const { franquiciaId } = req.params;
    if (!esUuid(franquiciaId)) {
      return res.status(400).json({ ok: false, error: 'franquiciaId inválido' });
    }

    const body = req.body || {};
    const revocarAnteriores = body.revocar_anteriores !== false;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const franqRes = await client.query(
        `SELECT id, nombre, slug, codigo_referido, estatus, scopes, updated_at
         FROM public.franquicias
         WHERE id = $1::uuid
         LIMIT 1`,
        [franquiciaId.trim()]
      );

      if (!franqRes.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, error: 'Franquicia no encontrada' });
      }

      const franq = franqRes.rows[0];
      const scopes = normalizarScopes(body.scopes ?? franq.scopes);

      if (revocarAnteriores) {
        await client.query(
          `UPDATE public.franquicia_api_keys
           SET activa = FALSE
           WHERE franquicia_id = $1::uuid AND activa = TRUE`,
          [franq.id]
        );
      }

      const { apiKeyPlana, apiKeyPrefix, keyRecord } = await insertarApiKeyEnTabla(client, {
        franquiciaId: franq.id,
        scopes,
        activa: true
      });

      await client.query(
        `UPDATE public.franquicias
         SET updated_at = NOW()
         WHERE id = $1::uuid`,
        [franq.id]
      );

      await client.query('COMMIT');

      return res.json({
        ok: true,
        data: {
          franquicia_id: franq.id,
          nombre: franq.nombre,
          slug: franq.slug,
          codigo_referido: franq.codigo_referido,
          estatus: franq.estatus,
          api_key_prefix: apiKeyPrefix,
          scopes,
          key: keyRecord
        },
        api_key: apiKeyPlana,
        nota: revocarAnteriores
          ? 'API Key rotada; las claves anteriores quedaron desactivadas.'
          : 'Nueva API Key emitida; las claves anteriores siguen activas.'
      });
    } catch (err) {
      await client.query('ROLLBACK');
      return res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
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
           estatus, scopes, metadata, created_at, updated_at`,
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

  return router;
}

module.exports = createFranquiciasRouter;

// src/routes/publicAndWebhooks.example.js
const express = require('express');
const { withTenantTransaction, assertValidUuid } = require('../middleware/tenantContext');

/**
 * Resuelve franquicia_id desde codigo_referido o slug (fuera de contexto de alumno).
 */
async function resolveFranquiciaIdByReferral(pool, { codigoReferido, slug }) {
  const code = codigoReferido ? String(codigoReferido).trim() : '';
  const cleanSlug = slug ? String(slug).trim().toLowerCase() : '';

  if (!code && !cleanSlug) {
    return null;
  }

  const { rows } = await pool.query(
    `SELECT id
     FROM public.franquicias
     WHERE estatus = 'activa'
       AND (
         ($1 <> '' AND LOWER(codigo_referido) = LOWER($1))
         OR ($2 <> '' AND LOWER(slug) = $2)
       )
     LIMIT 1`,
    [code, cleanSlug]
  );

  return rows[0] ? assertValidUuid(rows[0].id, 'franquicia_id') : null;
}

function createPublicAndWebhooksRouter(pool) {
  const router = express.Router();

  // Alta pública por código de referido / franquicia
  router.post('/public/inscripciones-referido', async (req, res, next) => {
    try {
      const { codigo_referido, slug, persona_id, matricula } = req.body || {};
      const tenantId = await resolveFranquiciaIdByReferral(pool, {
        codigoReferido: codigo_referido,
        slug,
      });

      if (!tenantId) {
        return res.status(400).json({ ok: false, error: 'Referido o franquicia no válida' });
      }

      const alumno = await withTenantTransaction(
        pool,
        { tenantId, isMatrixAdmin: false },
        async (client) => {
          const result = await client.query(
            `INSERT INTO public.alumnos (persona_id, matricula, estatus_general, franquicia_id)
             VALUES ($1, $2, 'activo', $3)
             RETURNING alumno_id, matricula, franquicia_id`,
            [persona_id, String(matricula).trim(), tenantId]
          );
          return result.rows[0];
        }
      );

      return res.status(201).json({ ok: true, data: alumno });
    } catch (err) {
      return next(err);
    }
  });

  // Webhook de pagos / HubSpot: resuelve franquicia_id del payload antes de abrir TX RLS
  router.post('/webhooks/pagos-tenant', async (req, res, next) => {
    try {
      const payload = req.body || {};
      const tenantId = payload.franquicia_id
        ? assertValidUuid(payload.franquicia_id, 'franquicia_id')
        : await resolveFranquiciaIdByReferral(pool, {
            codigoReferido: payload.codigo_referido,
            slug: payload.franquicia_slug,
          });

      if (!tenantId) {
        return res.status(422).json({ ok: false, error: 'Payload sin franquicia_id resoluble' });
      }

      await withTenantTransaction(pool, { tenantId, isMatrixAdmin: false }, async (client) => {
        await client.query(
          `UPDATE public.pagos_cursos_diplomados
           SET estatus = $1, updated_at = NOW()
           WHERE pago_cd_id = $2`,
          [payload.estatus || 'pagado', payload.pago_cd_id]
        );
      });

      return res.json({ ok: true });
    } catch (err) {
      return next(err);
    }
  });

  return router;
}

module.exports = createPublicAndWebhooksRouter;

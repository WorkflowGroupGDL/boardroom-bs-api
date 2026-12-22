const express = require('express');
const {
  withTenantTransaction,
  assertValidUuid,
} = require('../middleware/tenantContext');

module.exports = function createHubspotRouter(pool) {
  const router = express.Router();

  async function registrarSyncLog(
    executor,
    {
      entidad,
      registroLocalId = null,
      hubspotObjectId = 'sin_id',
      direccion = 'hubspot_a_db',
      evento,
      payloadJson = {},
      estatusSync = 'exitoso',
      mensajeError = null,
    }
  ) {
    try {
      await executor.query(
        `INSERT INTO public.hubspot_sync_logs (
           entidad, registro_local_id, hubspot_object_id, direccion,
           evento, payload_json, estatus_sync, mensaje_error
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
        [
          entidad,
          registroLocalId ? String(registroLocalId) : null,
          String(hubspotObjectId || 'sin_id'),
          direccion,
          evento,
          JSON.stringify(payloadJson || {}),
          estatusSync,
          mensajeError,
        ]
      );
    } catch (_) {
      // No bloquea la respuesta principal si falta o cambia el log
    }
  }

  function resolveTxContext(req, explicitFranquiciaId = null) {
    if (explicitFranquiciaId) {
      return {
        tenantId: assertValidUuid(String(explicitFranquiciaId), 'franquicia_id'),
        isMatrixAdmin: false,
        failClosed: false,
      };
    }

    if (req.db && typeof req.db.runInTenantTx === 'function') {
      if (req.db.isMatrixAdmin) {
        return {
          tenantId: null,
          isMatrixAdmin: true,
          failClosed: false,
        };
      }
      if (req.db.tenantId) {
        return {
          tenantId: assertValidUuid(String(req.db.tenantId), 'franquicia_id'),
          isMatrixAdmin: false,
          failClosed: false,
        };
      }
    }

    return {
      tenantId: null,
      isMatrixAdmin: false,
      failClosed: true,
    };
  }

  async function resolveFranquiciaIdFromPayload(poolRef, { franquicia_id, codigo_referido }) {
    if (franquicia_id) {
      return assertValidUuid(String(franquicia_id), 'franquicia_id');
    }
    if (typeof codigo_referido === 'string' && codigo_referido.trim()) {
      const { rows } = await poolRef.query(
        `SELECT id
         FROM public.franquicias
         WHERE estatus = 'activa'
           AND UPPER(codigo_referido) = UPPER($1)
         LIMIT 1`,
        [codigo_referido.trim()]
      );
      if (rows[0]?.id) {
        return assertValidUuid(String(rows[0].id), 'franquicia_id');
      }
    }
    return null;
  }

  // POST /api/hubspot/sync-lead
  router.post('/sync-lead', async (req, res) => {
    const {
      hubspot_contact_id,
      hubspot_owner_id = null,
      nombre,
      apellido_paterno,
      apellido_materno = null,
      email_personal,
      telefono_movil = null,
      curp = null,
      fuente_origen = 'HubSpot',
      codigo_referido = null,
      franquicia_id = null,
      hubspot_deal_id = null,
      hubspot_pipeline_stage = null,
      plan_id = null,
      ciclo_ingreso_id = null,
      matricula = null,
      generacion = null,
      estatus = 'prospecto',
    } = req.body || {};

    if (!hubspot_contact_id || !nombre || !apellido_paterno || !email_personal) {
      return res.status(400).json({
        ok: false,
        error:
          'Faltan campos obligatorios: hubspot_contact_id, nombre, apellido_paterno, email_personal',
      });
    }

    const cleanHsId = String(hubspot_contact_id).trim();
    const cleanEmail = String(email_personal).trim().toLowerCase();

    let resolvedTenantId = null;
    try {
      resolvedTenantId = await resolveFranquiciaIdFromPayload(pool, {
        franquicia_id,
        codigo_referido,
      });
    } catch {
      return res.status(400).json({
        ok: false,
        error: 'franquicia_id inválido en el payload',
      });
    }

    const txCtx = resolveTxContext(req, resolvedTenantId);
    const effectiveFranquiciaId = txCtx.tenantId || resolvedTenantId || null;

    try {
      const data = await withTenantTransaction(pool, txCtx, async (client) => {
        // 1. Localizar o upsert en public.personas por hubspot_contact_id o email_personal
        const perRes = await client.query(
          `SELECT persona_id, franquicia_id
           FROM public.personas
           WHERE hubspot_contact_id = $1 OR LOWER(email_personal) = $2
           ORDER BY CASE WHEN hubspot_contact_id = $1 THEN 0 ELSE 1 END
           LIMIT 1`,
          [cleanHsId, cleanEmail]
        );

        let personaId;
        let personaFranquiciaId = effectiveFranquiciaId;

        if (perRes.rows.length > 0) {
          personaId = perRes.rows[0].persona_id;
          personaFranquiciaId = perRes.rows[0].franquicia_id || effectiveFranquiciaId;

          await client.query(
            `UPDATE public.personas
             SET hubspot_contact_id = COALESCE(NULLIF($1, ''), hubspot_contact_id),
                 hubspot_owner_id = COALESCE($2, hubspot_owner_id),
                 nombre = COALESCE(NULLIF($3, ''), nombre),
                 apellido_paterno = COALESCE(NULLIF($4, ''), apellido_paterno),
                 apellido_materno = COALESCE($5, apellido_materno),
                 email_personal = COALESCE(NULLIF($6, ''), email_personal),
                 telefono_movil = COALESCE($7, telefono_movil),
                 curp = COALESCE($8, curp),
                 fuente_origen = COALESCE(NULLIF($9, ''), fuente_origen),
                 codigo_referido = COALESCE($10, codigo_referido),
                 franquicia_id = COALESCE(franquicia_id, $11::uuid),
                 hubspot_last_synced_at = NOW(),
                 updated_at = NOW()
             WHERE persona_id = $12::uuid`,
            [
              cleanHsId,
              hubspot_owner_id || null,
              String(nombre).trim(),
              String(apellido_paterno).trim(),
              apellido_materno ? String(apellido_materno).trim() : null,
              cleanEmail,
              telefono_movil ? String(telefono_movil).trim() : null,
              curp ? String(curp).trim().toUpperCase() : null,
              fuente_origen || 'HubSpot',
              codigo_referido || null,
              personaFranquiciaId,
              personaId,
            ]
          );
        } else {
          const insPer = await client.query(
            `INSERT INTO public.personas (
               hubspot_contact_id, hubspot_owner_id, nombre, apellido_paterno, apellido_materno,
               email_personal, telefono_movil, curp, fuente_origen, codigo_referido,
               franquicia_id, hubspot_last_synced_at
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::uuid, NOW())
             RETURNING persona_id`,
            [
              cleanHsId,
              hubspot_owner_id || null,
              String(nombre).trim(),
              String(apellido_paterno).trim(),
              apellido_materno ? String(apellido_materno).trim() : null,
              cleanEmail,
              telefono_movil ? String(telefono_movil).trim() : null,
              curp ? String(curp).trim().toUpperCase() : null,
              fuente_origen || 'HubSpot',
              codigo_referido || null,
              personaFranquiciaId,
            ]
          );
          personaId = insPer.rows[0].persona_id;
        }

        // 2. Si viene matrícula o inscripción con plan_id/ciclo_ingreso_id, asegurar registro en public.alumnos
        const planIdNum = plan_id !== null && plan_id !== '' ? Number(plan_id) : null;
        const cicloIdNum =
          ciclo_ingreso_id !== null && ciclo_ingreso_id !== '' ? Number(ciclo_ingreso_id) : null;

        if (matricula || (planIdNum && cicloIdNum)) {
          if (!personaFranquiciaId) {
            const err = new Error(
              'No se puede crear/actualizar alumno o inscripción sin franquicia_id resuelto'
            );
            err.statusCode = 403;
            throw err;
          }

          const matriculaFinal =
            matricula && String(matricula).trim()
              ? String(matricula).trim().toUpperCase()
              : `BBS-${Date.now().toString().slice(-6)}`;

          const estatusAlumno =
            estatus === 'inscrito' || estatus === 'activo' ? 'activo' : 'prospecto';

          const alumRes = await client.query(
            `INSERT INTO public.alumnos (persona_id, matricula, estatus_general, franquicia_id)
             VALUES ($1::uuid, $2, $3, $4::uuid)
             ON CONFLICT (persona_id) DO UPDATE
             SET matricula = COALESCE(NULLIF(EXCLUDED.matricula, ''), public.alumnos.matricula),
                 estatus_general = COALESCE(NULLIF(EXCLUDED.estatus_general, ''), public.alumnos.estatus_general),
                 franquicia_id = COALESCE(public.alumnos.franquicia_id, EXCLUDED.franquicia_id),
                 updated_at = NOW()
             RETURNING alumno_id`,
            [personaId, matriculaFinal, estatusAlumno, personaFranquiciaId]
          );
          const alumnoId = alumRes.rows[0].alumno_id;

          if (planIdNum && cicloIdNum) {
            const estatusInsc = [
              'prospecto',
              'inscrito',
              'activo',
              'baja',
              'egresado',
              'titulado',
            ].includes(String(estatus))
              ? String(estatus)
              : 'prospecto';

            await client.query(
              `INSERT INTO public.inscripciones_programa (
                 alumno_id, plan_id, ciclo_ingreso_id, generacion, estatus,
                 hubspot_deal_id, hubspot_pipeline_stage, fecha_inscripcion, franquicia_id
               )
               VALUES ($1::uuid, $2::int, $3::int, $4, $5, $6, $7, CURRENT_DATE, $8::uuid)
               ON CONFLICT (alumno_id, plan_id) DO UPDATE
               SET ciclo_ingreso_id = COALESCE(EXCLUDED.ciclo_ingreso_id, public.inscripciones_programa.ciclo_ingreso_id),
                   generacion = COALESCE(NULLIF(EXCLUDED.generacion, ''), public.inscripciones_programa.generacion),
                   estatus = COALESCE(NULLIF(EXCLUDED.estatus, ''), public.inscripciones_programa.estatus),
                   hubspot_deal_id = COALESCE(EXCLUDED.hubspot_deal_id, public.inscripciones_programa.hubspot_deal_id),
                   hubspot_pipeline_stage = COALESCE(EXCLUDED.hubspot_pipeline_stage, public.inscripciones_programa.hubspot_pipeline_stage),
                   franquicia_id = COALESCE(public.inscripciones_programa.franquicia_id, EXCLUDED.franquicia_id),
                   updated_at = NOW()`,
              [
                alumnoId,
                planIdNum,
                cicloIdNum,
                generacion ? String(generacion).trim() : null,
                estatusInsc,
                hubspot_deal_id || null,
                hubspot_pipeline_stage || null,
                personaFranquiciaId,
              ]
            );
          }
        }

        await registrarSyncLog(client, {
          entidad: 'personas',
          registroLocalId: personaId,
          hubspotObjectId: cleanHsId,
          direccion: 'hubspot_a_db',
          evento: 'sync_lead',
          payloadJson: {
            hubspot_contact_id: cleanHsId,
            email_personal: cleanEmail,
            hubspot_deal_id,
            plan_id: planIdNum,
            ciclo_ingreso_id: cicloIdNum,
            estatus,
            franquicia_id: personaFranquiciaId,
          },
          estatusSync: 'exitoso',
        });

        const { rows } = await client.query(
          `SELECT p.persona_id, p.hubspot_contact_id, p.email_personal,
                  a.alumno_id, a.matricula,
                  ip.inscripcion_id, ip.hubspot_deal_id, ip.estatus AS estatus_inscripcion
           FROM public.personas p
           LEFT JOIN public.alumnos a ON a.persona_id = p.persona_id
           LEFT JOIN public.inscripciones_programa ip ON ip.alumno_id = a.alumno_id
           WHERE p.persona_id = $1::uuid
           ORDER BY ip.created_at DESC NULLS LAST
           LIMIT 1`,
          [personaId]
        );

        return rows[0] || null;
      });

      return res.status(200).json({
        ok: true,
        mensaje: 'Lead e inscripción sincronizados correctamente',
        data,
      });
    } catch (err) {
      if (err.code === '42501') {
        return res.status(403).json({
          ok: false,
          error: 'Operación bloqueada por política RLS multi-tenant',
        });
      }

      console.error('Error en /api/hubspot/sync-lead:', err);

      await withTenantTransaction(
        pool,
        txCtx.isMatrixAdmin || txCtx.tenantId
          ? txCtx
          : { isMatrixAdmin: false, failClosed: true },
        async (client) => {
          await registrarSyncLog(client, {
            entidad: 'personas',
            registroLocalId: null,
            hubspotObjectId: cleanHsId,
            direccion: 'hubspot_a_db',
            evento: 'sync_lead',
            payloadJson: {
              hubspot_contact_id: cleanHsId,
              email_personal: cleanEmail,
              hubspot_deal_id,
              franquicia_id: effectiveFranquiciaId,
            },
            estatusSync: 'error',
            mensajeError: err.message,
          });
        }
      ).catch(() => {});

      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  // GET /api/hubspot/logs?limit=50
  router.get('/logs', async (req, res) => {
    const limit = Math.min(Math.max(1, Number(req.query.limit) || 50), 200);
    const txCtx = resolveTxContext(req);
    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `SELECT * FROM public.hubspot_sync_logs ORDER BY created_at DESC LIMIT $1::int`,
          [limit]
        );
        return result.rows;
      });
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
};

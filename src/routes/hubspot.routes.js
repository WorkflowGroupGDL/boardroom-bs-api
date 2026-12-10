const express = require('express');

module.exports = function createHubspotRouter(pool) {
  const router = express.Router();

  async function registrarSyncLog(clientOrPool, {
    entidad,
    registroLocalId = null,
    hubspotObjectId = 'sin_id',
    direccion = 'hubspot_a_db',
    evento,
    payloadJson = {},
    estatusSync = 'exitoso',
    mensajeError = null
  }) {
    try {
      await clientOrPool.query(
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
          mensajeError
        ]
      );
    } catch (_) {
      // No bloquea la respuesta principal si falta o cambia el log
    }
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
        error: 'Faltan campos obligatorios: hubspot_contact_id, nombre, apellido_paterno, email_personal',
      });
    }

    const cleanHsId = String(hubspot_contact_id).trim();
    const cleanEmail = String(email_personal).trim().toLowerCase();
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      // 1. Localizar o upsert en public.personas por hubspot_contact_id o email_personal
      const perRes = await client.query(
        `SELECT persona_id
         FROM public.personas
         WHERE hubspot_contact_id = $1 OR LOWER(email_personal) = $2
         ORDER BY CASE WHEN hubspot_contact_id = $1 THEN 0 ELSE 1 END
         LIMIT 1`,
        [cleanHsId, cleanEmail]
      );

      let personaId;
      if (perRes.rows.length > 0) {
        personaId = perRes.rows[0].persona_id;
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
               hubspot_last_synced_at = NOW(),
               updated_at = NOW()
           WHERE persona_id = $11::uuid`,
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
            personaId
          ]
        );
      } else {
        const insPer = await client.query(
          `INSERT INTO public.personas (
             hubspot_contact_id, hubspot_owner_id, nombre, apellido_paterno, apellido_materno,
             email_personal, telefono_movil, curp, fuente_origen, codigo_referido,
             hubspot_last_synced_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW())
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
            codigo_referido || null
          ]
        );
        personaId = insPer.rows[0].persona_id;
      }

      // 2. Si viene matrícula o inscripción con plan_id/ciclo_ingreso_id, asegurar registro en public.alumnos
      let alumnoId = null;
      const planIdNum = plan_id !== null && plan_id !== '' ? Number(plan_id) : null;
      const cicloIdNum = ciclo_ingreso_id !== null && ciclo_ingreso_id !== '' ? Number(ciclo_ingreso_id) : null;

      if (matricula || (planIdNum && cicloIdNum)) {
        const matriculaFinal = matricula && String(matricula).trim()
          ? String(matricula).trim().toUpperCase()
          : `BBS-${Date.now().toString().slice(-6)}`;

        const estatusAlumno = estatus === 'inscrito' || estatus === 'activo' ? 'activo' : 'prospecto';
        const alumRes = await client.query(
          `INSERT INTO public.alumnos (persona_id, matricula, estatus_general)
           VALUES ($1::uuid, $2, $3)
           ON CONFLICT (persona_id) DO UPDATE
           SET matricula = COALESCE(NULLIF(EXCLUDED.matricula, ''), public.alumnos.matricula),
               estatus_general = COALESCE(NULLIF(EXCLUDED.estatus_general, ''), public.alumnos.estatus_general),
               updated_at = NOW()
           RETURNING alumno_id`,
          [personaId, matriculaFinal, estatusAlumno]
        );
        alumnoId = alumRes.rows[0].alumno_id;

        if (planIdNum && cicloIdNum) {
          const estatusInsc = ['prospecto', 'inscrito', 'activo', 'baja', 'egresado', 'titulado'].includes(String(estatus))
            ? String(estatus)
            : 'prospecto';

          await client.query(
            `INSERT INTO public.inscripciones_programa (
               alumno_id, plan_id, ciclo_ingreso_id, generacion, estatus,
               hubspot_deal_id, hubspot_pipeline_stage, fecha_inscripcion
             )
             VALUES ($1::uuid, $2::int, $3::int, $4, $5, $6, $7, CURRENT_DATE)
             ON CONFLICT (alumno_id, plan_id) DO UPDATE
             SET ciclo_ingreso_id = COALESCE(EXCLUDED.ciclo_ingreso_id, public.inscripciones_programa.ciclo_ingreso_id),
                 generacion = COALESCE(NULLIF(EXCLUDED.generacion, ''), public.inscripciones_programa.generacion),
                 estatus = COALESCE(NULLIF(EXCLUDED.estatus, ''), public.inscripciones_programa.estatus),
                 hubspot_deal_id = COALESCE(EXCLUDED.hubspot_deal_id, public.inscripciones_programa.hubspot_deal_id),
                 hubspot_pipeline_stage = COALESCE(EXCLUDED.hubspot_pipeline_stage, public.inscripciones_programa.hubspot_pipeline_stage),
                 updated_at = NOW()`,
            [
              alumnoId,
              planIdNum,
              cicloIdNum,
              generacion ? String(generacion).trim() : null,
              estatusInsc,
              hubspot_deal_id || null,
              hubspot_pipeline_stage || null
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
          estatus
        },
        estatusSync: 'exitoso'
      });

      await client.query('COMMIT');

      const { rows } = await pool.query(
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

      return res.status(200).json({
        ok: true,
        mensaje: 'Lead e inscripción sincronizados correctamente',
        data: rows[0] || null,
      });
    } catch (err) {
      await client.query('ROLLBACK');
      console.error('Error en /api/hubspot/sync-lead:', err);

      await registrarSyncLog(pool, {
        entidad: 'personas',
        registroLocalId: null,
        hubspotObjectId: cleanHsId,
        direccion: 'hubspot_a_db',
        evento: 'sync_lead',
        payloadJson: { hubspot_contact_id: cleanHsId, email_personal: cleanEmail, hubspot_deal_id },
        estatusSync: 'error',
        mensajeError: err.message
      });

      return res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  // GET /api/hubspot/logs?limit=50
  router.get('/logs', async (req, res) => {
    const limit = Math.min(Math.max(1, Number(req.query.limit) || 50), 200);
    try {
      const { rows } = await pool.query(
        `SELECT * FROM public.hubspot_sync_logs ORDER BY created_at DESC LIMIT $1::int`,
        [limit]
      );
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
};
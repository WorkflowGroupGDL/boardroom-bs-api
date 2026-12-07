const express = require('express');
const router = express.Router();

// --- FUNCIÓN AUXILIAR PARA ENVIAR A HUBSPOT ---
async function enviarAHubSpot({ email, nombre, apellido, telefono, matricula, planId, generacion, inscripcionId }) {
  const token = process.env.HUBSPOT_ACCESS_TOKEN || process.env.HUBSPOT_TOKEN;
  if (!token) {
    throw new Error('Falta HUBSPOT_ACCESS_TOKEN en las variables de entorno');
  }

  const contactRes = await fetch('https://api.hubapi.com/crm/v3/objects/contacts', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      properties: {
        email: email.trim().toLowerCase(),
        firstname: nombre || '',
        lastname: apellido || '',
        phone: telefono || ''
      }
    })
  });

  let contactId;
  const contactData = await contactRes.json();

  if (contactRes.ok) {
    contactId = contactData.id;
  } else if (contactRes.status === 409) {
    const searchRes = await fetch('https://api.hubapi.com/crm/v3/objects/contacts/search', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        filterGroups: [
          {
            filters: [{ propertyName: 'email', operator: 'EQ', value: email.trim().toLowerCase() }]
          }
        ]
      })
    });
    const searchData = await searchRes.json();
    contactId = searchData?.results?.[0]?.id || 'sin_contacto';
  } else {
    throw new Error(`Error contacto HubSpot: ${JSON.stringify(contactData)}`);
  }

  const dealRes = await fetch('https://api.hubapi.com/crm/v3/objects/deals', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      properties: {
        dealname: `${nombre || email} - Plan ${planId}${generacion ? ` (${generacion})` : ''}`,
        ...(process.env.HUBSPOT_PIPELINE_ID ? { pipeline: process.env.HUBSPOT_PIPELINE_ID } : {}),
        ...(process.env.HUBSPOT_STAGE_INSCRITO ? { dealstage: process.env.HUBSPOT_STAGE_INSCRITO } : {})
      },
      associations: contactId !== 'sin_contacto'
        ? [
            {
              to: { id: contactId },
              types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 3 }]
            }
          ]
        : []
    })
  });

  const dealData = await dealRes.json();
  if (!dealRes.ok) {
    throw new Error(`Error deal HubSpot: ${JSON.stringify(dealData)}`);
  }

  return {
    contactId,
    dealId: dealData.id,
    stage: dealData.properties?.dealstage || null,
    inscripcionId
  };
}

module.exports = (pool) => {
  router.post('/registro-alumno-db', async (req, res) => {
    const {
      nombre,
      apellido_paterno,
      apellido_materno,
      email,
      telefono,
      ciudad,
      estado,
      pais,
      plan_id,
      ciclo_ingreso_id,
      generacion,
      grado_academico_previo,
      institucion_procedencia,
      empresa_actual,
      puesto_actual
    } = req.body;

    const cicloIdNum = Number(ciclo_ingreso_id);
    if (!email || !plan_id || !Number.isInteger(cicloIdNum) || cicloIdNum <= 0) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan email, plan_id o ciclo_ingreso_id válido'
      });
    }

    const cleanEmail = email.trim().toLowerCase();
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      // 1. Persona
      const personaBuscada = await client.query(
        `SELECT persona_id FROM public.personas WHERE LOWER(email_personal) = LOWER($1) LIMIT 1`,
        [cleanEmail]
      );

      let personaId;
      if (personaBuscada.rows.length > 0) {
        personaId = personaBuscada.rows[0].persona_id;
        await client.query(
          `UPDATE public.personas
           SET nombre = COALESCE(NULLIF($1, ''), nombre),
               apellido_paterno = COALESCE(NULLIF($2, ''), apellido_paterno),
               apellido_materno = COALESCE(NULLIF($3, ''), apellido_materno),
               telefono_movil = COALESCE(NULLIF($4, ''), telefono_movil),
               pais_residencia = COALESCE(NULLIF($5, ''), pais_residencia),
               estado_residencia = COALESCE(NULLIF($6, ''), estado_residencia),
               ciudad_residencia = COALESCE(NULLIF($7, ''), ciudad_residencia),
               updated_at = NOW()
           WHERE persona_id = $8`,
          [
            nombre || '',
            apellido_paterno || '',
            apellido_materno || '',
            telefono || '',
            pais || '',
            estado || '',
            ciudad || '',
            personaId
          ]
        );
      } else {
        const personaNueva = await client.query(
          `INSERT INTO public.personas (
             nombre, apellido_paterno, apellido_materno, email_personal, telefono_movil,
             pais_residencia, estado_residencia, ciudad_residencia
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
           RETURNING persona_id`,
          [
            nombre || '',
            apellido_paterno || '',
            apellido_materno || '',
            cleanEmail,
            telefono || null,
            pais || null,
            estado || null,
            ciudad || null
          ]
        );
        personaId = personaNueva.rows[0].persona_id;
      }

      // 2. Alumno
      const alumnoBuscado = await client.query(
        `SELECT alumno_id, matricula FROM public.alumnos WHERE persona_id = $1 LIMIT 1`,
        [personaId]
      );

      let alumnoId;
      let matricula;
      if (alumnoBuscado.rows.length > 0) {
        alumnoId = alumnoBuscado.rows[0].alumno_id;
        matricula = alumnoBuscado.rows[0].matricula;
      } else {
        matricula = `BBS-${Date.now().toString().slice(-6)}`;
        const alumnoNuevo = await client.query(
          `INSERT INTO public.alumnos (
             persona_id, matricula, grado_academico_previo,
             institucion_procedencia, empresa_actual, puesto_actual, estatus_general
           )
           VALUES ($1, $2, $3, $4, $5, $6, 'activo')
           RETURNING alumno_id, matricula`,
          [
            personaId,
            matricula,
            grado_academico_previo || null,
            institucion_procedencia || null,
            empresa_actual || null,
            puesto_actual || null
          ]
        );
        alumnoId = alumnoNuevo.rows[0].alumno_id;
        matricula = alumnoNuevo.rows[0].matricula;
      }

      // 3. Inscripción al programa
      const inscripcionNueva = await client.query(
        `INSERT INTO public.inscripciones_programa (
           alumno_id, plan_id, ciclo_ingreso_id, generacion, fecha_inscripcion
         )
         VALUES ($1, $2, $3, $4, CURRENT_DATE)
         RETURNING *`,
        [
          alumnoId,
          Number(plan_id),
          cicloIdNum,
          generacion || null
        ]
      );

      await client.query('COMMIT');

      const inscripcionCreada = inscripcionNueva.rows[0];
      const apellidoCompleto = [apellido_paterno, apellido_materno].filter(Boolean).join(' ');

      try {
        const hsResult = await enviarAHubSpot({
          email: cleanEmail,
          nombre,
          apellido: apellidoCompleto,
          telefono,
          matricula,
          planId: plan_id,
          generacion,
          inscripcionId: inscripcionCreada.inscripcion_id
        });

        await pool.query(
          `UPDATE public.personas
           SET hubspot_contact_id = $1,
               hubspot_last_synced_at = NOW(),
               updated_at = NOW()
           WHERE persona_id = $2`,
          [String(hsResult.contactId), personaId]
        );

        await pool.query(
          `UPDATE public.inscripciones_programa
           SET hubspot_deal_id = $1,
               hubspot_pipeline_stage = $2,
               updated_at = NOW()
           WHERE inscripcion_id = $3`,
          [String(hsResult.dealId), hsResult.stage, inscripcionCreada.inscripcion_id]
        );

        await pool.query(
          `INSERT INTO public.hubspot_sync_logs (
             entidad, registro_local_id, hubspot_object_id, direccion, evento, payload_json, estatus_sync
           )
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
          [
            'inscripciones_programa',
            inscripcionCreada.inscripcion_id,
            String(hsResult.dealId),
            'db_a_hubspot',
            'crear_inscripcion_deal',
            JSON.stringify(hsResult),
            'exitoso'
          ]
        );

        return res.status(201).json({
          ok: true,
          persona_id: personaId,
          alumno_id: alumnoId,
          matricula,
          inscripcion: {
            ...inscripcionCreada,
            hubspot_deal_id: hsResult.dealId,
            hubspot_pipeline_stage: hsResult.stage
          }
        });
      } catch (hsError) {
        await pool.query(
          `INSERT INTO public.hubspot_sync_logs (
             entidad, registro_local_id, hubspot_object_id, direccion, evento, payload_json, estatus_sync, mensaje_error
           )
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
          [
            'inscripciones_programa',
            inscripcionCreada.inscripcion_id,
            'sin_id',
            'db_a_hubspot',
            'crear_inscripcion_deal',
            JSON.stringify({ email: cleanEmail, plan_id, generacion }),
            'error',
            hsError.message
          ]
        );

        return res.status(201).json({
          ok: true,
          warning: 'Guardado en PostgreSQL; pendiente sincronizar con HubSpot',
          persona_id: personaId,
          alumno_id: alumnoId,
          matricula,
          inscripcion: inscripcionCreada
        });
      }
    } catch (error) {
      await client.query('ROLLBACK');
      console.error('Error guardando en PostgreSQL:', error);
      return res.status(500).json({ ok: false, error: error.message });
    } finally {
      client.release();
    }
  });

  return router;
};
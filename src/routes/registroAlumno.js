const express = require('express');
const bcrypt = require('bcrypt');
const router = express.Router();

// --- FUNCIÓN AUXILIAR PARA ENVIAR A HUBSPOT ---
async function enviarAHubSpot({
  email,
  nombre,
  apellido,
  telefono,
  passwordHash,
  matricula,
  planId,
  generacion,
  inscripcionId
}) {
  const token = process.env.HUBSPOT_ACCESS_TOKEN || process.env.HUBSPOT_TOKEN;
  if (!token) {
    throw new Error('Falta HUBSPOT_ACCESS_TOKEN en las variables de entorno');
  }

  const cleanEmail = email.trim().toLowerCase();
  const crearDeals = process.env.HUBSPOT_CREAR_DEALS === 'true';

  const contactProperties = {
    email: cleanEmail,
    firstname: nombre || '',
    lastname: apellido || '',
    phone: telefono || '',
    ...(passwordHash ? { password_hash: passwordHash, military_status: 'Activo' } : {})
  };

  // 1. Crear o localizar/actualizar contacto en HubSpot
  const contactRes = await fetch('https://api.hubapi.com/crm/v3/objects/contacts', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ properties: contactProperties })
  });

  let contactId = null;
  const contactData = await contactRes.json();

  if (contactRes.ok) {
    contactId = String(contactData.id);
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
            filters: [{ propertyName: 'email', operator: 'EQ', value: cleanEmail }]
          }
        ],
        limit: 1
      })
    });
    const searchData = await searchRes.json();
    contactId = searchData?.results?.[0]?.id ? String(searchData.results[0].id) : null;

    if (contactId) {
      const updateRes = await fetch(
        `https://api.hubapi.com/crm/v3/objects/contacts/${encodeURIComponent(contactId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ properties: contactProperties })
        }
      );

      if (!updateRes.ok) {
        const updateErr = await updateRes.text();
        throw new Error(`Error actualizando contacto HubSpot (${updateRes.status}): ${updateErr}`);
      }
    }
  } else {
    throw new Error(`Error contacto HubSpot (${contactRes.status}): ${JSON.stringify(contactData)}`);
  }

  // 2. Crear deal solo si está habilitado explícitamente
  let dealId = 'omitido_sin_scope_deals';
  let stage = null;

  if (crearDeals) {
    const dealProperties = {
      dealname: `${nombre || cleanEmail} - Plan ${planId}${generacion ? ` (${generacion})` : ''}`
    };
    if (process.env.HUBSPOT_PIPELINE_ID) {
      dealProperties.pipeline = process.env.HUBSPOT_PIPELINE_ID;
    }
    if (process.env.HUBSPOT_STAGE_INSCRITO) {
      dealProperties.dealstage = process.env.HUBSPOT_STAGE_INSCRITO;
    }

    const dealRes = await fetch('https://api.hubapi.com/crm/v3/objects/deals', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ properties: dealProperties })
    });

    const dealData = await dealRes.json();
    if (!dealRes.ok) {
      throw new Error(`Error deal HubSpot (${dealRes.status}): ${JSON.stringify(dealData)}`);
    }

    dealId = String(dealData.id);
    stage = dealData.properties?.dealstage || null;

    if (contactId) {
      const assocRes = await fetch(
        `https://api.hubapi.com/crm/v3/objects/deals/${encodeURIComponent(dealId)}/associations/contacts/${encodeURIComponent(contactId)}/3`,
        {
          method: 'PUT',
          headers: { Authorization: `Bearer ${token}` }
        }
      );
      if (!assocRes.ok) {
        const assocErr = await assocRes.text();
        console.warn('No se pudo asociar deal con contacto en HubSpot:', assocRes.status, assocErr);
      }
    }
  }

  return {
    contactId: contactId || null,
    dealId,
    stage,
    inscripcionId,
    matricula,
    planId,
    generacion
  };
}

module.exports = (pool) => {
  router.post('/registro-alumno-db', async (req, res) => {
    const {
      nombre,
      apellido_paterno,
      apellido_materno,
      email,
      password,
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
    } = req.body || {};

    const planIdNum = Number(plan_id);
    const cicloIdNum = Number(ciclo_ingreso_id);

    if (
      !email ||
      !Number.isInteger(planIdNum) ||
      planIdNum <= 0 ||
      !Number.isInteger(cicloIdNum) ||
      cicloIdNum <= 0
    ) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan email, plan_id o ciclo_ingreso_id válido'
      });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const passwordHash =
      typeof password === 'string' && password.length > 0
        ? await bcrypt.hash(password, 10)
        : null;

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const [planCheck, cicloCheck] = await Promise.all([
        client.query('SELECT plan_id FROM public.planes_estudio WHERE plan_id = $1::int', [planIdNum]),
        client.query('SELECT ciclo_id FROM public.ciclos_escolares WHERE ciclo_id = $1::int', [cicloIdNum])
      ]);

      if (planCheck.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ ok: false, error: `El plan_id ${planIdNum} no existe.` });
      }

      if (cicloCheck.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ ok: false, error: `El ciclo_ingreso_id ${cicloIdNum} no existe.` });
      }

      // 1. Persona
      const personaBuscada = await client.query(
        `SELECT persona_id FROM public.personas WHERE LOWER(email_personal) = $1 LIMIT 1`,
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
           WHERE persona_id = $8::uuid`,
          [
            nombre ? String(nombre).trim() : '',
            apellido_paterno ? String(apellido_paterno).trim() : '',
            apellido_materno ? String(apellido_materno).trim() : '',
            telefono ? String(telefono).trim() : '',
            pais ? String(pais).trim() : '',
            estado ? String(estado).trim() : '',
            ciudad ? String(ciudad).trim() : '',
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
            nombre ? String(nombre).trim() : '',
            apellido_paterno ? String(apellido_paterno).trim() : '',
            apellido_materno ? String(apellido_materno).trim() : null,
            cleanEmail,
            telefono ? String(telefono).trim() : null,
            pais ? String(pais).trim() : null,
            estado ? String(estado).trim() : null,
            ciudad ? String(ciudad).trim() : null
          ]
        );
        personaId = personaNueva.rows[0].persona_id;
      }

      // 2. Alumno
      const alumnoBuscado = await client.query(
        `SELECT alumno_id, matricula FROM public.alumnos WHERE persona_id = $1::uuid LIMIT 1`,
        [personaId]
      );

      let alumnoId;
      let matricula;
      if (alumnoBuscado.rows.length > 0) {
        alumnoId = alumnoBuscado.rows[0].alumno_id;
        matricula = alumnoBuscado.rows[0].matricula;
        await client.query(
          `UPDATE public.alumnos
           SET grado_academico_previo = COALESCE(NULLIF($1, ''), grado_academico_previo),
               institucion_procedencia = COALESCE(NULLIF($2, ''), institucion_procedencia),
               empresa_actual = COALESCE(NULLIF($3, ''), empresa_actual),
               puesto_actual = COALESCE(NULLIF($4, ''), puesto_actual),
               updated_at = NOW()
           WHERE alumno_id = $5::uuid`,
          [
            grado_academico_previo ? String(grado_academico_previo).trim() : '',
            institucion_procedencia ? String(institucion_procedencia).trim() : '',
            empresa_actual ? String(empresa_actual).trim() : '',
            puesto_actual ? String(puesto_actual).trim() : '',
            alumnoId
          ]
        );
      } else {
        matricula = `BBS-${Date.now().toString().slice(-6)}`;
        const alumnoNuevo = await client.query(
          `INSERT INTO public.alumnos (
             persona_id, matricula, grado_academico_previo,
             institucion_procedencia, empresa_actual, puesto_actual, estatus_general
           )
           VALUES ($1::uuid, $2, $3, $4, $5, $6, 'activo')
           RETURNING alumno_id, matricula`,
          [
            personaId,
            matricula,
            grado_academico_previo ? String(grado_academico_previo).trim() : null,
            institucion_procedencia ? String(institucion_procedencia).trim() : null,
            empresa_actual ? String(empresa_actual).trim() : null,
            puesto_actual ? String(puesto_actual).trim() : null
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
         VALUES ($1::uuid, $2::int, $3::int, $4, CURRENT_DATE)
         ON CONFLICT (alumno_id, plan_id) DO UPDATE
         SET ciclo_ingreso_id = EXCLUDED.ciclo_ingreso_id,
             generacion = COALESCE(NULLIF(EXCLUDED.generacion, ''), public.inscripciones_programa.generacion),
             fecha_inscripcion = CURRENT_DATE,
             updated_at = NOW()
         RETURNING *`,
        [
          alumnoId,
          planIdNum,
          cicloIdNum,
          generacion ? String(generacion).trim() : null
        ]
      );

      await client.query('COMMIT');

      const inscripcionCreada = inscripcionNueva.rows[0];
      const apellidoCompleto = [apellido_paterno, apellido_materno].filter(Boolean).join(' ').trim();

      try {
        const hsResult = await enviarAHubSpot({
          email: cleanEmail,
          nombre: nombre ? String(nombre).trim() : '',
          apellido: apellidoCompleto,
          telefono: telefono ? String(telefono).trim() : '',
          passwordHash,
          matricula,
          planId: planIdNum,
          generacion: generacion ? String(generacion).trim() : null,
          inscripcionId: inscripcionCreada.inscripcion_id
        });

        if (hsResult.contactId) {
          await pool.query(
            `UPDATE public.personas
             SET hubspot_contact_id = $1,
                 hubspot_last_synced_at = NOW(),
                 updated_at = NOW()
             WHERE persona_id = $2::uuid`,
            [String(hsResult.contactId), personaId]
          );
        }

        if (hsResult.dealId && hsResult.dealId !== 'omitido_sin_scope_deals') {
          await pool.query(
            `UPDATE public.inscripciones_programa
             SET hubspot_deal_id = $1,
                 hubspot_pipeline_stage = $2,
                 updated_at = NOW()
             WHERE inscripcion_id = $3::uuid`,
            [String(hsResult.dealId), hsResult.stage, inscripcionCreada.inscripcion_id]
          );
        }

        await pool.query(
          `INSERT INTO public.hubspot_sync_logs (
             entidad, registro_local_id, hubspot_object_id, direccion, evento, payload_json, estatus_sync
           )
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
          [
            'inscripciones_programa',
            String(inscripcionCreada.inscripcion_id),
            String(hsResult.contactId || hsResult.dealId || 'sin_id'),
            'db_a_hubspot',
            'crear_inscripcion_contacto',
            JSON.stringify({
              ...hsResult,
              password_hash_enviado: Boolean(passwordHash)
            }),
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
            hubspot_contact_id: hsResult.contactId || 'sin_contacto',
            hubspot_deal_id: hsResult.dealId,
            hubspot_pipeline_stage: hsResult.stage
          }
        });
      } catch (hsError) {
        console.error('Error sincronizando con HubSpot:', hsError);

        await pool.query(
          `INSERT INTO public.hubspot_sync_logs (
             entidad, registro_local_id, hubspot_object_id, direccion, evento, payload_json, estatus_sync, mensaje_error
           )
           VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
          [
            'inscripciones_programa',
            String(inscripcionCreada.inscripcion_id),
            'sin_id',
            'db_a_hubspot',
            'crear_inscripcion_contacto',
            JSON.stringify({ email: cleanEmail, plan_id: planIdNum, generacion }),
            'error',
            hsError.message
          ]
        );

        return res.status(201).json({
          ok: true,
          warning: 'Guardado en PostgreSQL; pendiente sincronizar con HubSpot',
          hubspot_error: hsError.message,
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
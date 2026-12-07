const express = require('express');

module.exports = function createHubspotRouter(pool) {
  const router = express.Router();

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
      matricula,
      generacion = null,
      estatus = 'prospecto',
    } = req.body;

    if (!hubspot_contact_id || !nombre || !apellido_paterno || !email_personal || !matricula) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos obligatorios: hubspot_contact_id, nombre, apellido_paterno, email_personal, matricula',
      });
    }

    try {
      await pool.query(
        `CALL sp_upsert_hubspot_lead(
          $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17
        )`,
        [
          hubspot_contact_id,
          hubspot_owner_id,
          nombre,
          apellido_paterno,
          apellido_materno,
          email_personal,
          telefono_movil,
          curp,
          fuente_origen,
          codigo_referido,
          hubspot_deal_id,
          hubspot_pipeline_stage,
          plan_id,
          ciclo_ingreso_id,
          matricula,
          generacion,
          estatus,
        ]
      );

      const { rows } = await pool.query(
        `SELECT p.persona_id, p.hubspot_contact_id, p.email_personal,
                a.alumno_id, a.matricula,
                ip.inscripcion_id, ip.hubspot_deal_id, ip.estatus AS estatus_inscripcion
         FROM personas p
         LEFT JOIN alumnos a ON a.persona_id = p.persona_id
         LEFT JOIN inscripciones_programa ip ON ip.alumno_id = a.alumno_id
         WHERE p.hubspot_contact_id = $1
         ORDER BY ip.created_at DESC NULLS LAST
         LIMIT 1`,
        [hubspot_contact_id]
      );

      return res.status(200).json({
        ok: true,
        mensaje: 'Lead e inscripción sincronizados correctamente',
        data: rows[0] || null,
      });
    } catch (err) {
      console.error('Error en /api/hubspot/sync-lead:', err);
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.get('/logs', async (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    try {
      const { rows } = await pool.query(
        `SELECT * FROM hubspot_sync_logs ORDER BY created_at DESC LIMIT $1`,
        [limit]
      );
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  async function enviarAHubSpot({ email, nombre, apellido, telefono, matricula, planId, generacion, inscripcionId }) {
    const token = process.env.HUBSPOT_ACCESS_TOKEN;
    if (!token) {
      throw new Error('Falta HUBSPOT_ACCESS_TOKEN en las variables de entorno');
    }
  
    // 1. Crear o actualizar contacto en HubSpot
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
    } else if (contactRes.status === 409 && contactData?.message) {
      // Si el contacto ya existe por email, HubSpot suele indicar el ID existente o podemos buscarlo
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
  
    // 2. Crear negocio (Deal) y asociarlo al contacto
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

  return router;
};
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

  return router;
};
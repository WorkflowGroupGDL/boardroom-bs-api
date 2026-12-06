const express = require('express');

module.exports = function createAlianzasRouter(pool) {
  const router = express.Router();

  router.get('/', async (req, res) => {
    try {
      const { rows } = await pool.query(`SELECT * FROM aliados_comerciales ORDER BY created_at DESC`);
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/', async (req, res) => {
    const {
      nombre_aliado,
      codigo_referido,
      email_contacto = null,
      tipo_comision = 'porcentaje',
      valor_comision,
      base_calculo = 'monto_neto',
      dias_garantia = 15,
    } = req.body;

    try {
      const { rows } = await pool.query(
        `INSERT INTO aliados_comerciales (
          nombre_aliado, codigo_referido, email_contacto, tipo_comision,
          valor_comision, base_calculo, dias_garantia
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        RETURNING *`,
        [nombre_aliado, codigo_referido, email_contacto, tipo_comision, valor_comision, base_calculo, dias_garantia]
      );
      return res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.get('/comisiones', async (req, res) => {
    const { aliado_id, estatus } = req.query;
    const condiciones = [];
    const valores = [];

    if (aliado_id) {
      valores.push(aliado_id);
      condiciones.push(`ca.aliado_id = $${valores.length}`);
    }
    if (estatus) {
      valores.push(estatus);
      condiciones.push(`ca.estatus = $${valores.length}::estatus_comision`);
    }

    const whereClause = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const { rows } = await pool.query(
        `SELECT
           ca.*,
           ac.nombre_aliado,
           ac.codigo_referido,
           p.nombre,
           p.apellido_paterno,
           a.matricula,
           pg.referencia_transaccion_externa
         FROM comisiones_aliados ca
         JOIN aliados_comerciales ac ON ac.aliado_id = ca.aliado_id
         JOIN inscripciones_programa ip ON ip.inscripcion_id = ca.inscripcion_id
         JOIN alumnos a ON a.alumno_id = ip.alumno_id
         JOIN personas p ON p.persona_id = a.persona_id
         JOIN pagos pg ON pg.pago_id = ca.pago_id
         ${whereClause}
         ORDER BY ca.created_at DESC`,
        valores
      );
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/comisiones/aprobar-disponibles', async (req, res) => {
    const { fecha_corte = null } = req.body || {};
    try {
      await pool.query(
        `CALL sp_aprobar_comisiones_disponibles(COALESCE($1::date, CURRENT_DATE))`,
        [fecha_corte]
      );
      return res.json({ ok: true, mensaje: 'Comisiones elegibles aprobadas' });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/comisiones/liquidar', async (req, res) => {
    const { aliado_id, referencia_liquidacion, fecha_liquidacion = null } = req.body;
    if (!aliado_id || !referencia_liquidacion) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos obligatorios: aliado_id, referencia_liquidacion',
      });
    }

    try {
      await pool.query(
        `CALL sp_liquidar_comisiones_aliado($1, $2, COALESCE($3::date, CURRENT_DATE))`,
        [aliado_id, referencia_liquidacion, fecha_liquidacion]
      );
      return res.json({ ok: true, mensaje: 'Comisiones aprobadas liquidadas' });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
};
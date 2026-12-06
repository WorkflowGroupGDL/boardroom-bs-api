const express = require('express');

module.exports = function createFinanzasRouter(pool) {
  const router = express.Router();

  router.post('/generar-cargos', async (req, res) => {
    const {
      inscripcion_id,
      ciclo_id,
      monto_inscripcion = 0,
      monto_colegiatura_mensual,
      num_mensualidades,
      fecha_base = null,
    } = req.body;

    try {
      await pool.query(
        `CALL sp_generar_cargos_periodo($1, $2, $3, $4, $5, COALESCE($6::date, CURRENT_DATE))`,
        [inscripcion_id, ciclo_id, monto_inscripcion, monto_colegiatura_mensual, num_mensualidades, fecha_base]
      );

      const { rows } = await pool.query(
        `SELECT * FROM cargos_alumno
         WHERE inscripcion_id = $1 AND ciclo_id = $2
         ORDER BY fecha_vencimiento ASC, created_at ASC`,
        [inscripcion_id, ciclo_id]
      );

      return res.status(201).json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.get('/cargos/:inscripcionId', async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT * FROM cargos_alumno WHERE inscripcion_id = $1 ORDER BY fecha_vencimiento ASC`,
        [req.params.inscripcionId]
      );
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/pagos', async (req, res) => {
    const {
      cargo_id,
      inscripcion_id,
      referencia_transaccion_externa,
      monto,
      moneda = 'MXN',
      metodo,
      requiere_factura = false,
      uuid_cfdi = null,
    } = req.body;

    if (!cargo_id || !inscripcion_id || !referencia_transaccion_externa || !monto || !metodo) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos obligatorios: cargo_id, inscripcion_id, referencia_transaccion_externa, monto, metodo',
      });
    }

    try {
      await pool.query(
        `CALL sp_registrar_pago_y_comision($1, $2, $3, $4, $5, $6::metodo_pago, $7, $8)`,
        [
          cargo_id,
          inscripcion_id,
          referencia_transaccion_externa,
          monto,
          moneda,
          metodo,
          requiere_factura,
          uuid_cfdi,
        ]
      );

      const { rows } = await pool.query(
        `SELECT * FROM pagos WHERE referencia_transaccion_externa = $1`,
        [referencia_transaccion_externa]
      );

      return res.status(201).json({
        ok: true,
        mensaje: 'Pago procesado y comisión evaluada',
        data: rows[0],
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
};
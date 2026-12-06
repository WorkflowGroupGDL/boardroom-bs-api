const express = require('express');

module.exports = function createExpedienteRouter(pool) {
  const router = express.Router();

  router.post('/:inscripcionId/inicializar', async (req, res) => {
    try {
      await pool.query(`CALL sp_inicializar_expediente_sep($1)`, [req.params.inscripcionId]);
      const { rows } = await pool.query(
        `SELECT ea.*, cd.codigo, cd.nombre_documento, cd.requiere_original_fisico
         FROM expediente_alumno ea
         JOIN catalogo_documentos_sep cd ON cd.tipo_documento_id = ea.tipo_documento_id
         WHERE ea.inscripcion_id = $1
         ORDER BY cd.tipo_documento_id`,
        [req.params.inscripcionId]
      );
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.patch('/:expedienteId', async (req, res) => {
    const {
      estatus,
      archivo_digital_url = null,
      cotejado_fisicamente = null,
      validado_por = null,
      comentarios_rechazo = null,
    } = req.body;

    try {
      const { rows } = await pool.query(
        `UPDATE expediente_alumno
         SET
           estatus = COALESCE($1::estatus_documento, estatus),
           archivo_digital_url = COALESCE($2, archivo_digital_url),
           cotejado_fisicamente = COALESCE($3, cotejado_fisicamente),
           fecha_recepcion = COALESCE(fecha_recepcion, CURRENT_DATE),
           fecha_validacion = CASE WHEN $1::estatus_documento = 'validado' THEN CURRENT_DATE ELSE fecha_validacion END,
           validado_por = COALESCE($4, validado_por),
           comentarios_rechazo = $5
         WHERE expediente_id = $6
         RETURNING *`,
        [estatus, archivo_digital_url, cotejado_fisicamente, validado_por, comentarios_rechazo, req.params.expedienteId]
      );

      if (!rows.length) {
        return res.status(404).json({ ok: false, error: 'Documento de expediente no encontrado' });
      }
      return res.json({ ok: true, data: rows[0] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
};
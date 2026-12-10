const express = require('express');

module.exports = function createExpedienteRouter(pool) {
  const router = express.Router();

  async function obtenerExpedientePorInscripcion(inscripcionId) {
    const { rows } = await pool.query(
      `SELECT ea.*, cd.codigo, cd.nombre_documento, cd.requiere_original_fisico, cd.obligatorio
       FROM public.expediente_alumno ea
       JOIN public.catalogo_documentos_sep cd ON cd.tipo_documento_id = ea.tipo_documento_id
       WHERE ea.inscripcion_id = $1::uuid
       ORDER BY cd.tipo_documento_id`,
      [inscripcionId]
    );
    return rows;
  }

  // GET /api/expediente/inscripcion/:inscripcionId
  router.get('/inscripcion/:inscripcionId', async (req, res) => {
    try {
      const rows = await obtenerExpedientePorInscripcion(req.params.inscripcionId);
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/expediente/:inscripcionId/inicializar
  router.post('/:inscripcionId/inicializar', async (req, res) => {
    try {
      const insc = await pool.query(
        `SELECT inscripcion_id FROM public.inscripciones_programa WHERE inscripcion_id = $1::uuid`,
        [req.params.inscripcionId]
      );
      if (!insc.rows.length) {
        return res.status(404).json({ ok: false, error: 'Inscripción no encontrada' });
      }

      await pool.query(
        `INSERT INTO public.expediente_alumno (inscripcion_id, tipo_documento_id, estatus)
         SELECT $1::uuid, cd.tipo_documento_id, 'pendiente'
         FROM public.catalogo_documentos_sep cd
         WHERE COALESCE(cd.obligatorio, TRUE) = TRUE
         ON CONFLICT (inscripcion_id, tipo_documento_id) DO NOTHING`,
        [req.params.inscripcionId]
      );

      const rows = await obtenerExpedientePorInscripcion(req.params.inscripcionId);
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // PATCH /api/expediente/:expedienteId
  router.patch('/:expedienteId', async (req, res) => {
    const {
      estatus,
      archivo_digital_url = null,
      cotejado_fisicamente = null,
      validado_por = null,
      comentarios_rechazo = null,
    } = req.body || {};

    const estatusLimpio = estatus && String(estatus).trim() ? String(estatus).trim() : null;
    const urlLimpia = archivo_digital_url && String(archivo_digital_url).trim()
      ? String(archivo_digital_url).trim()
      : null;

    try {
      const { rows } = await pool.query(
        `UPDATE public.expediente_alumno
         SET
           estatus = COALESCE($1, estatus),
           archivo_digital_url = COALESCE($2, archivo_digital_url),
           cotejado_fisicamente = COALESCE($3::boolean, cotejado_fisicamente),
           fecha_recepcion = CASE
             WHEN fecha_recepcion IS NOT NULL THEN fecha_recepcion
             WHEN $2 IS NOT NULL OR $1 IN ('recibido', 'en_revision', 'validado') THEN CURRENT_DATE
             ELSE fecha_recepcion
           END,
           fecha_validacion = CASE
             WHEN $1 = 'validado' THEN COALESCE(fecha_validacion, CURRENT_DATE)
             ELSE fecha_validacion
           END,
           validado_por = COALESCE($4, validado_por),
           comentarios_rechazo = COALESCE($5, comentarios_rechazo),
           updated_at = NOW()
         WHERE expediente_id = $6::uuid
         RETURNING *`,
        [
          estatusLimpio,
          urlLimpia,
          typeof cotejado_fisicamente === 'boolean' ? cotejado_fisicamente : null,
          validado_por || null,
          comentarios_rechazo !== undefined ? comentarios_rechazo : null,
          req.params.expedienteId
        ]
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
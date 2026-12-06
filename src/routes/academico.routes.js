const express = require('express');

module.exports = function createAcademicoRouter(pool) {
  const router = express.Router();

  router.get('/programas-rvoe', async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT
          pa.programa_id, pa.clave_interna, pa.nombre_programa, pa.nivel_educativo,
          r.rvoe_id, r.numero_acuerdo_rvoe, r.modalidad, r.campus_sede, r.estatus AS estatus_rvoe,
          pe.plan_id, pe.clave_plan, pe.nombre_plan, pe.total_creditos_requeridos, pe.total_periodos, pe.tipo_periodo
        FROM programas_academicos pa
        LEFT JOIN rvoes r ON r.programa_id = pa.programa_id
        LEFT JOIN planes_estudio pe ON pe.rvoe_id = r.rvoe_id
        ORDER BY pa.programa_id, r.rvoe_id, pe.plan_id
      `);
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/programas', async (req, res) => {
    const { clave_interna, nombre_programa, nivel_educativo = 'Maestría', area_conocimiento, descripcion } = req.body;
    try {
      const { rows } = await pool.query(
        `INSERT INTO programas_academicos (clave_interna, nombre_programa, nivel_educativo, area_conocimiento, descripcion)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [clave_interna, nombre_programa, nivel_educativo, area_conocimiento, descripcion]
      );
      return res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/rvoes', async (req, res) => {
    const {
      programa_id,
      numero_acuerdo_rvoe,
      fecha_otorgamiento,
      fecha_vigencia_fin = null,
      autoridad_otorgante = 'SEP Federal',
      modalidad,
      campus_sede = 'Campus Principal / Virtual',
      clave_dgp = null,
      estatus = 'vigente',
      archivo_acuerdo_url = null,
    } = req.body;

    try {
      const { rows } = await pool.query(
        `INSERT INTO rvoes (
          programa_id, numero_acuerdo_rvoe, fecha_otorgamiento, fecha_vigencia_fin,
          autoridad_otorgante, modalidad, campus_sede, clave_dgp, estatus, archivo_acuerdo_url
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING *`,
        [
          programa_id,
          numero_acuerdo_rvoe,
          fecha_otorgamiento,
          fecha_vigencia_fin,
          autoridad_otorgante,
          modalidad,
          campus_sede,
          clave_dgp,
          estatus,
          archivo_acuerdo_url,
        ]
      );
      return res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/planes-estudio', async (req, res) => {
    const {
      rvoe_id,
      clave_plan,
      nombre_plan,
      total_creditos_requeridos,
      total_periodos,
      tipo_periodo,
      calificacion_minima_aprobatoria = 8.0,
      porcentaje_asistencia_minimo = 80.0,
    } = req.body;

    try {
      const { rows } = await pool.query(
        `INSERT INTO planes_estudio (
          rvoe_id, clave_plan, nombre_plan, total_creditos_requeridos,
          total_periodos, tipo_periodo, calificacion_minima_aprobatoria, porcentaje_asistencia_minimo
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        RETURNING *`,
        [
          rvoe_id,
          clave_plan,
          nombre_plan,
          total_creditos_requeridos,
          total_periodos,
          tipo_periodo,
          calificacion_minima_aprobatoria,
          porcentaje_asistencia_minimo,
        ]
      );
      return res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/materias', async (req, res) => {
    const {
      plan_id,
      clave_materia_sep,
      nombre_materia,
      numero_periodo,
      creditos,
      horas_docente = 0,
      horas_independientes = 0,
      es_optativa = false,
      materia_seriacion_id = null,
    } = req.body;

    try {
      const { rows } = await pool.query(
        `INSERT INTO materias (
          plan_id, clave_materia_sep, nombre_materia, numero_periodo,
          creditos, horas_docente, horas_independientes, es_optativa, materia_seriacion_id
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        RETURNING *`,
        [
          plan_id,
          clave_materia_sep,
          nombre_materia,
          numero_periodo,
          creditos,
          horas_docente,
          horas_independientes,
          es_optativa,
          materia_seriacion_id,
        ]
      );
      return res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/calificaciones', async (req, res) => {
    const {
      inscripcion_id,
      grupo_id,
      materia_id,
      calificacion_final,
      porcentaje_asistencia,
      tipo_acreditacion = 'Ordinario',
      folio_acta_sep = null,
    } = req.body;

    try {
      await pool.query(
        `CALL sp_asentar_calificacion($1, $2, $3, $4, $5, $6, $7)`,
        [
          inscripcion_id,
          grupo_id,
          materia_id,
          calificacion_final,
          porcentaje_asistencia,
          tipo_acreditacion,
          folio_acta_sep,
        ]
      );

      const { rows } = await pool.query(
        `SELECT * FROM kardex_calificaciones
         WHERE inscripcion_id = $1 AND grupo_id = $2 AND materia_id = $3`,
        [inscripcion_id, grupo_id, materia_id]
      );

      return res.json({ ok: true, data: rows[0] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.get('/kardex/:inscripcionId', async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT kc.*, m.clave_materia_sep, m.nombre_materia, m.creditos, m.numero_periodo
         FROM kardex_calificaciones kc
         JOIN materias m ON m.materia_id = kc.materia_id
         WHERE kc.inscripcion_id = $1
         ORDER BY m.numero_periodo, m.clave_materia_sep`,
        [req.params.inscripcionId]
      );
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
};
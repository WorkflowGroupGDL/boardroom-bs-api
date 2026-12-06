const express = require('express');

module.exports = function createClasesRouter(pool) {
  const router = express.Router();

  // Listar docentes activos
  router.get('/docentes', async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT d.docente_id, d.numero_empleado, d.grado_academico, d.especialidad, d.estatus,
               p.nombre, p.apellido_paterno, p.apellido_materno, p.email_personal
        FROM docentes d
        JOIN personas p ON p.persona_id = d.persona_id
        ORDER BY p.apellido_paterno, p.nombre
      `);
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Crear grupo de clase y asignar docente titular
  router.post('/grupos', async (req, res) => {
    const {
      ciclo_id,
      materia_id,
      docente_id,
      clave_grupo,
      horario_descripcion = null,
      aula_o_enlace = null,
      cupo_maximo = 30,
      horas_asignadas = 0,
    } = req.body;

    if (!ciclo_id || !materia_id || !docente_id || !clave_grupo) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos: ciclo_id, materia_id, docente_id, clave_grupo',
      });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO grupos_clase
          (ciclo_id, materia_id, docente_id, clave_grupo, horario_descripcion, aula_o_enlace, cupo_maximo)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [ciclo_id, materia_id, docente_id, clave_grupo, horario_descripcion, aula_o_enlace, cupo_maximo]
      );

      const grupo = rows[0];
      await client.query(
        `INSERT INTO asignaciones_docente_grupo (grupo_id, docente_id, rol, horas_asignadas, activa)
         VALUES ($1, $2, 'titular', $3, TRUE)`,
        [grupo.grupo_id, docente_id, horas_asignadas]
      );

      await client.query('COMMIT');
      res.status(201).json({ ok: true, data: grupo });
    } catch (err) {
      await client.query('ROLLBACK');
      res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  // Listar grupos con su docente, materia y ciclo
  router.get('/grupos', async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT gc.*, m.nombre_materia, m.clave_materia_sep, ce.codigo_ciclo,
               p.nombre || ' ' || p.apellido_paterno AS nombre_docente
        FROM grupos_clase gc
        JOIN materias m ON m.materia_id = gc.materia_id
        JOIN ciclos_escolares ce ON ce.ciclo_id = gc.ciclo_id
        JOIN docentes d ON d.docente_id = gc.docente_id
        JOIN personas p ON p.persona_id = d.persona_id
        ORDER BY gc.grupo_id DESC
      `);
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Reasignar / agregar docente a un grupo (suplente, cotitular o nuevo titular)
  router.post('/grupos/:grupoId/asignar-docente', async (req, res) => {
    const grupoId = Number(req.params.grupoId);
    const { docente_id, rol = 'suplente', horas_asignadas = 0, notas = null } = req.body;

    if (!docente_id) {
      return res.status(400).json({ ok: false, error: 'Falta docente_id' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (rol === 'titular') {
        await client.query(
          `UPDATE asignaciones_docente_grupo SET activa = FALSE, fecha_fin = CURRENT_DATE
           WHERE grupo_id = $1 AND rol = 'titular' AND activa = TRUE`,
          [grupoId]
        );
        await client.query(
          `UPDATE grupos_clase SET docente_id = $1 WHERE grupo_id = $2`,
          [docente_id, grupoId]
        );
      }

      const { rows } = await client.query(
        `INSERT INTO asignaciones_docente_grupo (grupo_id, docente_id, rol, horas_asignadas, activa, notas)
         VALUES ($1, $2, $3::rol_asignacion_docente, $4, TRUE, $5)
         RETURNING *`,
        [grupoId, docente_id, rol, horas_asignadas, notas]
      );

      await client.query('COMMIT');
      res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      await client.query('ROLLBACK');
      res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  // Inscribir alumno a un grupo
  router.post('/grupos/:grupoId/alumnos', async (req, res) => {
    const grupoId = Number(req.params.grupoId);
    const { inscripcion_id } = req.body;

    if (!inscripcion_id) {
      return res.status(400).json({ ok: false, error: 'Falta inscripcion_id' });
    }

    try {
      const { rows } = await pool.query(
        `INSERT INTO inscripciones_grupo (grupo_id, inscripcion_id, estatus)
         VALUES ($1, $2, 'inscrito')
         ON CONFLICT (grupo_id, inscripcion_id) DO UPDATE
         SET estatus = 'inscrito', fecha_baja = NULL
         RETURNING *`,
        [grupoId, inscripcion_id]
      );
      res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Registrar voto de estudiante hacia el docente
  router.post('/votaciones-docente', async (req, res) => {
    const {
      grupo_id,
      inscripcion_id,
      puntaje_dominio,
      puntaje_didactica,
      puntaje_puntualidad,
      puntaje_retroalimentacion,
      nps_recomendacion = null,
      comentario = null,
      anonimo = true,
    } = req.body;

    if (
      !grupo_id ||
      !inscripcion_id ||
      puntaje_dominio == null ||
      puntaje_didactica == null ||
      puntaje_puntualidad == null ||
      puntaje_retroalimentacion == null
    ) {
      return res.status(400).json({ ok: false, error: 'Faltan campos obligatorios de votación' });
    }

    try {
      const grupoRes = await pool.query(
        `SELECT docente_id FROM grupos_clase WHERE grupo_id = $1`,
        [Number(grupo_id)]
      );
      if (!grupoRes.rows.length) {
        return res.status(404).json({ ok: false, error: 'Grupo no encontrado' });
      }
      const docenteId = grupoRes.rows[0].docente_id;

      const { rows } = await pool.query(
        `INSERT INTO votaciones_docente (
          grupo_id, docente_id, inscripcion_id,
          puntaje_dominio, puntaje_didactica, puntaje_puntualidad, puntaje_retroalimentacion,
          nps_recomendacion, comentario, anonimo
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (grupo_id, inscripcion_id) DO UPDATE SET
          puntaje_dominio = EXCLUDED.puntaje_dominio,
          puntaje_didactica = EXCLUDED.puntaje_didactica,
          puntaje_puntualidad = EXCLUDED.puntaje_puntualidad,
          puntaje_retroalimentacion = EXCLUDED.puntaje_retroalimentacion,
          nps_recomendacion = EXCLUDED.nps_recomendacion,
          comentario = EXCLUDED.comentario,
          anonimo = EXCLUDED.anonimo
        RETURNING *`,
        [
          Number(grupo_id),
          docenteId,
          inscripcion_id,
          Number(puntaje_dominio),
          Number(puntaje_didactica),
          Number(puntaje_puntualidad),
          Number(puntaje_retroalimentacion),
          nps_recomendacion != null ? Number(nps_recomendacion) : null,
          comentario,
          Boolean(anonimo),
        ]
      );

      res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // Resumen de votación por docente
  router.get('/votaciones-docente/resumen', async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT * FROM vw_evaluacion_docentes_resumen
        ORDER BY promedio_general DESC NULLS LAST
      `);
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
};
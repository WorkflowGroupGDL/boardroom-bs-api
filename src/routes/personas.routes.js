const express = require('express');

module.exports = function createPersonasRouter(pool) {
  const router = express.Router();

  function generarMatricula(prefijo = 'BBS') {
    const anio = String(new Date().getFullYear()).slice(-2);
    const aleatorio = Math.floor(10000 + Math.random() * 90000);
    return `${prefijo}${anio}${aleatorio}`;
  }

  async function inicializarExpedienteAlumno(client, inscripcionId) {
    await client.query(
      `INSERT INTO public.expediente_alumno (inscripcion_id, tipo_documento_id, estatus)
       SELECT $1::uuid, cat.tipo_documento_id, 'pendiente'
       FROM public.catalogo_documentos_sep cat
       ON CONFLICT (inscripcion_id, tipo_documento_id) DO NOTHING`,
      [inscripcionId]
    );
  }

  // ==========================================================================
  // 1. DIRECTORIO GENERAL DE PERSONAS (BÚSQUEDA, ALTA Y EDICIÓN)
  // ==========================================================================

  // GET /api/personas?q=&rol=
  router.get('/', async (req, res) => {
    const { q = '', rol = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        p.nombre ILIKE $${idx}
        OR p.apellido_paterno ILIKE $${idx}
        OR COALESCE(p.apellido_materno, '') ILIKE $${idx}
        OR p.email_personal ILIKE $${idx}
        OR COALESCE(p.telefono_movil, '') ILIKE $${idx}
        OR COALESCE(a.empresa_actual, '') ILIKE $${idx}
        OR COALESCE(a.matricula, '') ILIKE $${idx}
      )`);
    }

    if (String(rol).trim() === 'alumno') {
      condiciones.push(`a.alumno_id IS NOT NULL`);
    } else if (String(rol).trim() === 'docente') {
      condiciones.push(`d.docente_id IS NOT NULL`);
    } else if (String(rol).trim() === 'prospecto') {
      condiciones.push(`a.alumno_id IS NULL AND d.docente_id IS NULL`);
    }

    const whereClause = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const { rows } = await pool.query(
        `SELECT p.persona_id, p.nombre, p.apellido_paterno, p.apellido_materno,
                p.email_personal, p.telefono_movil, p.curp,
                p.pais_residencia, p.estado_residencia, p.ciudad_residencia,
                p.fuente_origen, p.hubspot_contact_id,
                p.created_at, p.updated_at,
                a.alumno_id, a.matricula, a.estatus_general AS estatus_alumno,
                a.grado_academico_previo, a.institucion_procedencia,
                a.empresa_actual, a.puesto_actual,
                d.docente_id, d.numero_empleado, d.estatus AS estatus_docente
         FROM public.personas p
         LEFT JOIN public.alumnos a ON a.persona_id = p.persona_id
         LEFT JOIN public.docentes d ON d.persona_id = p.persona_id
         ${whereClause}
         ORDER BY p.created_at DESC NULLS LAST, p.apellido_paterno ASC, p.nombre ASC`,
        valores
      );
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/personas (Alta o actualización por correo)
  router.post('/', async (req, res) => {
    const {
      nombre,
      apellido_paterno,
      apellido_materno = null,
      email_personal,
      telefono_movil = null,
      curp = null,
      pais_residencia = null,
      estado_residencia = null,
      ciudad_residencia = null,
      grado_academico_previo = null,
      institucion_procedencia = null,
      empresa_actual = null,
      puesto_actual = null,
      fuente_origen = 'Administracion Escolar'
    } = req.body || {};

    if (!nombre || !apellido_paterno || !email_personal) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos obligatorios: nombre, apellido_paterno, email_personal'
      });
    }

    const cleanEmail = String(email_personal).trim().toLowerCase();

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const existente = await client.query(
        `SELECT persona_id FROM public.personas WHERE LOWER(email_personal) = $1 LIMIT 1`,
        [cleanEmail]
      );

      let personaRow;
      let actualizada = false;

      if (existente.rows.length) {
        actualizada = true;
        const personaId = existente.rows[0].persona_id;
        const { rows } = await client.query(
          `UPDATE public.personas
           SET nombre = COALESCE(NULLIF($1, ''), nombre),
               apellido_paterno = COALESCE(NULLIF($2, ''), apellido_paterno),
               apellido_materno = COALESCE($3, apellido_materno),
               telefono_movil = COALESCE($4, telefono_movil),
               curp = COALESCE($5, curp),
               pais_residencia = COALESCE($6, pais_residencia),
               estado_residencia = COALESCE($7, estado_residencia),
               ciudad_residencia = COALESCE($8, ciudad_residencia),
               fuente_origen = COALESCE($9, fuente_origen),
               updated_at = NOW()
           WHERE persona_id = $10::uuid
           RETURNING *`,
          [
            String(nombre).trim(),
            String(apellido_paterno).trim(),
            apellido_materno || null,
            telefono_movil || null,
            curp ? String(curp).trim().toUpperCase() : null,
            pais_residencia || null,
            estado_residencia || null,
            ciudad_residencia || null,
            fuente_origen || null,
            personaId
          ]
        );
        personaRow = rows[0];
      } else {
        const { rows } = await client.query(
          `INSERT INTO public.personas
             (nombre, apellido_paterno, apellido_materno, email_personal, telefono_movil,
              curp, pais_residencia, estado_residencia, ciudad_residencia, fuente_origen)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           RETURNING *`,
          [
            String(nombre).trim(),
            String(apellido_paterno).trim(),
            apellido_materno || null,
            cleanEmail,
            telefono_movil || null,
            curp ? String(curp).trim().toUpperCase() : null,
            pais_residencia || null,
            estado_residencia || null,
            ciudad_residencia || null,
            fuente_origen || 'Administracion Escolar'
          ]
        );
        personaRow = rows[0];
      }

      if (
        grado_academico_previo !== null ||
        institucion_procedencia !== null ||
        empresa_actual !== null ||
        puesto_actual !== null
      ) {
        await client.query(
          `UPDATE public.alumnos
           SET grado_academico_previo = COALESCE($1, grado_academico_previo),
               institucion_procedencia = COALESCE($2, institucion_procedencia),
               empresa_actual = COALESCE($3, empresa_actual),
               puesto_actual = COALESCE($4, puesto_actual),
               updated_at = NOW()
           WHERE persona_id = $5::uuid`,
          [
            grado_academico_previo || null,
            institucion_procedencia || null,
            empresa_actual || null,
            puesto_actual || null,
            personaRow.persona_id
          ]
        );
      }

      await client.query('COMMIT');
      return res.status(actualizada ? 200 : 201).json({
        ok: true,
        actualizada,
        creada: !actualizada,
        data: personaRow
      });
    } catch (err) {
      await client.query('ROLLBACK');
      return res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  // PATCH /api/personas/:personaId
  router.patch('/:personaId', async (req, res) => {
    const { personaId } = req.params;
    const {
      nombre,
      apellido_paterno,
      apellido_materno,
      email_personal,
      telefono_movil,
      curp,
      pais_residencia,
      estado_residencia,
      ciudad_residencia,
      grado_academico_previo,
      institucion_procedencia,
      empresa_actual,
      puesto_actual,
      fuente_origen
    } = req.body || {};

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows } = await client.query(
        `UPDATE public.personas
         SET nombre = COALESCE(NULLIF($1, ''), nombre),
             apellido_paterno = COALESCE(NULLIF($2, ''), apellido_paterno),
             apellido_materno = COALESCE($3, apellido_materno),
             email_personal = COALESCE(NULLIF($4, ''), email_personal),
             telefono_movil = COALESCE($5, telefono_movil),
             curp = COALESCE($6, curp),
             pais_residencia = COALESCE($7, pais_residencia),
             estado_residencia = COALESCE($8, estado_residencia),
             ciudad_residencia = COALESCE($9, ciudad_residencia),
             fuente_origen = COALESCE($10, fuente_origen),
             updated_at = NOW()
         WHERE persona_id = $11::uuid
         RETURNING *`,
        [
          nombre != null ? String(nombre).trim() : null,
          apellido_paterno != null ? String(apellido_paterno).trim() : null,
          apellido_materno ?? null,
          email_personal ? String(email_personal).trim().toLowerCase() : null,
          telefono_movil ?? null,
          curp !== undefined ? (curp ? String(curp).trim().toUpperCase() : null) : null,
          pais_residencia ?? null,
          estado_residencia ?? null,
          ciudad_residencia ?? null,
          fuente_origen ?? null,
          personaId
        ]
      );

      if (!rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, error: 'Persona no encontrada' });
      }

      if (
        grado_academico_previo !== undefined ||
        institucion_procedencia !== undefined ||
        empresa_actual !== undefined ||
        puesto_actual !== undefined
      ) {
        await client.query(
          `UPDATE public.alumnos
           SET grado_academico_previo = COALESCE($1, grado_academico_previo),
               institucion_procedencia = COALESCE($2, institucion_procedencia),
               empresa_actual = COALESCE($3, empresa_actual),
               puesto_actual = COALESCE($4, puesto_actual),
               updated_at = NOW()
           WHERE persona_id = $5::uuid`,
          [
            grado_academico_previo ?? null,
            institucion_procedencia ?? null,
            empresa_actual ?? null,
            puesto_actual ?? null,
            personaId
          ]
        );
      }

      await client.query('COMMIT');
      return res.json({ ok: true, data: rows[0] });
    } catch (err) {
      await client.query('ROLLBACK');
      return res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  // ==========================================================================
  // 2. ADMISIONES Y MATRICULACIÓN DE ALUMNOS
  // ==========================================================================

  // POST /api/personas/matricular
  router.post('/matricular', async (req, res) => {
    const {
      persona_id = null,
      nombre = null,
      apellido_paterno = null,
      apellido_materno = null,
      email_personal = null,
      telefono_movil = null,
      curp = null,
      grado_academico_previo = null,
      institucion_procedencia = null,
      empresa_actual = null,
      puesto_actual = null,
      matricula = null,
      estatus_general = 'activo',
      plan_id = null,
      ciclo_ingreso_id = null,
      generacion = null,
      estatus_inscripcion = 'activo',
      inicializar_expediente = true
    } = req.body || {};

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      let resolvedPersonaId = persona_id ? String(persona_id).trim() : null;

      if (!resolvedPersonaId) {
        if (!email_personal || !nombre || !apellido_paterno) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            ok: false,
            error: 'Indica persona_id o proporciona nombre, apellido_paterno y email_personal'
          });
        }

        const cleanEmail = String(email_personal).trim().toLowerCase();
        const perRes = await client.query(
          `SELECT persona_id FROM public.personas WHERE LOWER(email_personal) = $1 LIMIT 1`,
          [cleanEmail]
        );

        if (perRes.rows.length) {
          resolvedPersonaId = perRes.rows[0].persona_id;
          await client.query(
            `UPDATE public.personas
             SET nombre = COALESCE(NULLIF($1, ''), nombre),
                 apellido_paterno = COALESCE(NULLIF($2, ''), apellido_paterno),
                 apellido_materno = COALESCE($3, apellido_materno),
                 telefono_movil = COALESCE($4, telefono_movil),
                 curp = COALESCE($5, curp),
                 updated_at = NOW()
             WHERE persona_id = $6::uuid`,
            [
              String(nombre).trim(),
              String(apellido_paterno).trim(),
              apellido_materno || null,
              telefono_movil || null,
              curp ? String(curp).trim().toUpperCase() : null,
              resolvedPersonaId
            ]
          );
        } else {
          const nuevaPer = await client.query(
            `INSERT INTO public.personas
               (nombre, apellido_paterno, apellido_materno, email_personal, telefono_movil,
                curp, fuente_origen)
             VALUES ($1, $2, $3, $4, $5, $6, 'Admisiones')
             RETURNING persona_id`,
            [
              String(nombre).trim(),
              String(apellido_paterno).trim(),
              apellido_materno || null,
              cleanEmail,
              telefono_movil || null,
              curp ? String(curp).trim().toUpperCase() : null
            ]
          );
          resolvedPersonaId = nuevaPer.rows[0].persona_id;
        }
      }

      const matriculaFinal = matricula && String(matricula).trim()
        ? String(matricula).trim().toUpperCase()
        : generarMatricula('BBS');

      const alumnoRes = await client.query(
        `INSERT INTO public.alumnos
           (persona_id, matricula, grado_academico_previo, institucion_procedencia,
            empresa_actual, puesto_actual, estatus_general)
         VALUES ($1::uuid, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (persona_id) DO UPDATE
         SET matricula = COALESCE(NULLIF(EXCLUDED.matricula, ''), public.alumnos.matricula),
             grado_academico_previo = COALESCE(EXCLUDED.grado_academico_previo, public.alumnos.grado_academico_previo),
             institucion_procedencia = COALESCE(EXCLUDED.institucion_procedencia, public.alumnos.institucion_procedencia),
             empresa_actual = COALESCE(EXCLUDED.empresa_actual, public.alumnos.empresa_actual),
             puesto_actual = COALESCE(EXCLUDED.puesto_actual, public.alumnos.puesto_actual),
             estatus_general = COALESCE(NULLIF(EXCLUDED.estatus_general, ''), public.alumnos.estatus_general),
             updated_at = NOW()
         RETURNING *`,
        [
          resolvedPersonaId,
          matriculaFinal,
          grado_academico_previo || null,
          institucion_procedencia || null,
          empresa_actual || null,
          puesto_actual || null,
          estatus_general || 'activo'
        ]
      );

      const alumno = alumnoRes.rows[0];
      let inscripcion = null;

      if (plan_id && Number(plan_id) > 0) {
        const inscRes = await client.query(
          `INSERT INTO public.inscripciones_programa
             (alumno_id, plan_id, ciclo_ingreso_id, generacion, estatus)
           VALUES ($1::uuid, $2::int, $3::int, $4, $5)
           ON CONFLICT (alumno_id, plan_id) DO UPDATE
           SET ciclo_ingreso_id = COALESCE(EXCLUDED.ciclo_ingreso_id, public.inscripciones_programa.ciclo_ingreso_id),
               generacion = COALESCE(EXCLUDED.generacion, public.inscripciones_programa.generacion),
               estatus = COALESCE(NULLIF(EXCLUDED.estatus, ''), public.inscripciones_programa.estatus),
               updated_at = NOW()
           RETURNING *`,
          [
            alumno.alumno_id,
            Number(plan_id),
            ciclo_ingreso_id ? Number(ciclo_ingreso_id) : null,
            generacion || null,
            estatus_inscripcion || 'activo'
          ]
        );
        inscripcion = inscRes.rows[0];

        if (inicializar_expediente) {
          await inicializarExpedienteAlumno(client, inscripcion.inscripcion_id);
        }
      }

      await client.query('COMMIT');
      return res.status(201).json({
        ok: true,
        data: {
          persona_id: resolvedPersonaId,
          alumno,
          inscripcion
        }
      });
    } catch (err) {
      await client.query('ROLLBACK');
      return res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  // ==========================================================================
  // 3. INSCRIPCIONES A PLAN DE ESTUDIOS
  // ==========================================================================

  // POST /api/personas/inscripciones
  router.post('/inscripciones', async (req, res) => {
    const {
      alumno_id,
      plan_id,
      ciclo_ingreso_id = null,
      generacion = null,
      estatus = 'activo',
      inicializar_expediente = true
    } = req.body || {};

    if (!alumno_id || !plan_id) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos obligatorios: alumno_id, plan_id'
      });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const { rows } = await client.query(
        `INSERT INTO public.inscripciones_programa
           (alumno_id, plan_id, ciclo_ingreso_id, generacion, estatus)
         VALUES ($1::uuid, $2::int, $3::int, $4, $5)
         ON CONFLICT (alumno_id, plan_id) DO UPDATE
         SET ciclo_ingreso_id = COALESCE(EXCLUDED.ciclo_ingreso_id, public.inscripciones_programa.ciclo_ingreso_id),
             generacion = COALESCE(EXCLUDED.generacion, public.inscripciones_programa.generacion),
             estatus = COALESCE(NULLIF(EXCLUDED.estatus, ''), public.inscripciones_programa.estatus),
             updated_at = NOW()
         RETURNING *`,
        [
          alumno_id,
          Number(plan_id),
          ciclo_ingreso_id ? Number(ciclo_ingreso_id) : null,
          generacion || null,
          estatus || 'activo'
        ]
      );

      const inscripcion = rows[0];

      if (inicializar_expediente) {
        await inicializarExpedienteAlumno(client, inscripcion.inscripcion_id);
      }

      await client.query('COMMIT');
      return res.status(201).json({ ok: true, data: inscripcion });
    } catch (err) {
      await client.query('ROLLBACK');
      return res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  return router;
};
const express = require('express');

module.exports = function createPersonasRouter(pool) {
  const router = express.Router();

  function generarMatricula(prefijo = 'BBS') {
    const anio = String(new Date().getFullYear()).slice(-2);
    const aleatorio = Math.floor(10000 + Math.random() * 90000);
    return `${prefijo}${anio}${aleatorio}`;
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
        OR COALESCE(p.empresa_actual, '') ILIKE $${idx}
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
                p.email_personal, p.telefono_movil, p.curp, p.rfc,
                p.grado_academico_previo, p.institucion_procedencia,
                p.empresa_actual, p.puesto_actual, p.fuente_origen,
                p.created_at, p.updated_at,
                a.alumno_id, a.matricula, a.estatus_general AS estatus_alumno,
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
      rfc = null,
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

    try {
      const existente = await pool.query(
        `SELECT persona_id FROM public.personas WHERE LOWER(email_personal) = $1 LIMIT 1`,
        [cleanEmail]
      );

      if (existente.rows.length) {
        const personaId = existente.rows[0].persona_id;
        const { rows } = await pool.query(
          `UPDATE public.personas
           SET nombre = COALESCE(NULLIF($1, ''), nombre),
               apellido_paterno = COALESCE(NULLIF($2, ''), apellido_paterno),
               apellido_materno = COALESCE($3, apellido_materno),
               telefono_movil = COALESCE($4, telefono_movil),
               curp = COALESCE($5, curp),
               rfc = COALESCE($6, rfc),
               grado_academico_previo = COALESCE($7, grado_academico_previo),
               institucion_procedencia = COALESCE($8, institucion_procedencia),
               empresa_actual = COALESCE($9, empresa_actual),
               puesto_actual = COALESCE($10, puesto_actual),
               fuente_origen = COALESCE($11, fuente_origen),
               updated_at = NOW()
           WHERE persona_id = $12::uuid
           RETURNING *`,
          [
            String(nombre).trim(),
            String(apellido_paterno).trim(),
            apellido_materno || null,
            telefono_movil || null,
            curp ? String(curp).trim().toUpperCase() : null,
            rfc ? String(rfc).trim().toUpperCase() : null,
            grado_academico_previo || null,
            institucion_procedencia || null,
            empresa_actual || null,
            puesto_actual || null,
            fuente_origen || null,
            personaId
          ]
        );
        return res.status(200).json({ ok: true, actualizada: true, data: rows[0] });
      }

      const { rows } = await pool.query(
        `INSERT INTO public.personas
           (nombre, apellido_paterno, apellido_materno, email_personal, telefono_movil,
            curp, rfc, grado_academico_previo, institucion_procedencia,
            empresa_actual, puesto_actual, fuente_origen)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         RETURNING *`,
        [
          String(nombre).trim(),
          String(apellido_paterno).trim(),
          apellido_materno || null,
          cleanEmail,
          telefono_movil || null,
          curp ? String(curp).trim().toUpperCase() : null,
          rfc ? String(rfc).trim().toUpperCase() : null,
          grado_academico_previo || null,
          institucion_procedencia || null,
          empresa_actual || null,
          puesto_actual || null,
          fuente_origen || 'Administracion Escolar'
        ]
      );

      res.status(201).json({ ok: true, creada: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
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
      rfc,
      grado_academico_previo,
      institucion_procedencia,
      empresa_actual,
      puesto_actual,
      fuente_origen
    } = req.body || {};

    try {
      const { rows } = await pool.query(
        `UPDATE public.personas
         SET nombre = COALESCE(NULLIF($1, ''), nombre),
             apellido_paterno = COALESCE(NULLIF($2, ''), apellido_paterno),
             apellido_materno = COALESCE($3, apellido_materno),
             email_personal = COALESCE(NULLIF($4, ''), email_personal),
             telefono_movil = COALESCE($5, telefono_movil),
             curp = COALESCE($6, curp),
             rfc = COALESCE($7, rfc),
             grado_academico_previo = COALESCE($8, grado_academico_previo),
             institucion_procedencia = COALESCE($9, institucion_procedencia),
             empresa_actual = COALESCE($10, empresa_actual),
             puesto_actual = COALESCE($11, puesto_actual),
             fuente_origen = COALESCE($12, fuente_origen),
             updated_at = NOW()
         WHERE persona_id = $13::uuid
         RETURNING *`,
        [
          nombre != null ? String(nombre).trim() : null,
          apellido_paterno != null ? String(apellido_paterno).trim() : null,
          apellido_materno ?? null,
          email_personal ? String(email_personal).trim().toLowerCase() : null,
          telefono_movil ?? null,
          curp !== undefined ? (curp ? String(curp).trim().toUpperCase() : null) : null,
          rfc !== undefined ? (rfc ? String(rfc).trim().toUpperCase() : null) : null,
          grado_academico_previo ?? null,
          institucion_procedencia ?? null,
          empresa_actual ?? null,
          puesto_actual ?? null,
          fuente_origen ?? null,
          personaId
        ]
      );

      if (!rows.length) {
        return res.status(404).json({ ok: false, error: 'Persona no encontrada' });
      }

      res.json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ==========================================================================
  // 2. ADMISIONES Y MATRICULACIÓN DE ALUMNOS
  // ==========================================================================

  // POST /api/personas/matricular
  // Convierte una persona existente (o crea una nueva) en alumno y opcionalmente
  // la inscribe a un plan de estudios e inicializa su expediente documental SEP.
  router.post('/matricular', async (req, res) => {
    const {
      persona_id = null,
      nombre = null,
      apellido_paterno = null,
      apellido_materno = null,
      email_personal = null,
      telefono_movil = null,
      curp = null,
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
                 empresa_actual = COALESCE($6, empresa_actual),
                 puesto_actual = COALESCE($7, puesto_actual),
                 updated_at = NOW()
             WHERE persona_id = $8::uuid`,
            [
              String(nombre).trim(),
              String(apellido_paterno).trim(),
              apellido_materno || null,
              telefono_movil || null,
              curp ? String(curp).trim().toUpperCase() : null,
              empresa_actual || null,
              puesto_actual || null,
              resolvedPersonaId
            ]
          );
        } else {
          const nuevaPer = await client.query(
            `INSERT INTO public.personas
               (nombre, apellido_paterno, apellido_materno, email_personal, telefono_movil,
                curp, empresa_actual, puesto_actual, fuente_origen)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Admisiones')
             RETURNING persona_id`,
            [
              String(nombre).trim(),
              String(apellido_paterno).trim(),
              apellido_materno || null,
              cleanEmail,
              telefono_movil || null,
              curp ? String(curp).trim().toUpperCase() : null,
              empresa_actual || null,
              puesto_actual || null
            ]
          );
          resolvedPersonaId = nuevaPer.rows[0].persona_id;
        }
      }

      const matriculaFinal = matricula && String(matricula).trim()
        ? String(matricula).trim().toUpperCase()
        : generarMatricula('BBS');

      const alumnoRes = await client.query(
        `INSERT INTO public.alumnos (persona_id, matricula, estatus_general)
         VALUES ($1::uuid, $2, $3)
         ON CONFLICT (persona_id) DO UPDATE
         SET matricula = COALESCE(NULLIF(EXCLUDED.matricula, ''), public.alumnos.matricula),
             estatus_general = COALESCE(NULLIF(EXCLUDED.estatus_general, ''), public.alumnos.estatus_general),
             updated_at = NOW()
         RETURNING *`,
        [resolvedPersonaId, matriculaFinal, estatus_general || 'activo']
      );

      const alumno = alumnoRes.rows[0];
      let inscripcion = null;

      if (plan_id && Number(plan_id) > 0) {
        const inscRes = await client.query(
          `INSERT INTO public.inscripciones_programa
             (alumno_id, plan_id, ciclo_ingreso_id, generacion, estatus)
           VALUES ($1::uuid, $2::int, $3::int, $4, $5)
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
          try {
            await client.query(
              `INSERT INTO public.expediente_documental_sep (inscripcion_id, documento_id, estatus)
               SELECT $1::uuid, cat.documento_id, 'pendiente'
               FROM public.catalogo_documentos_sep cat
               WHERE COALESCE(cat.activo, TRUE) = TRUE
               ON CONFLICT (inscripcion_id, documento_id) DO NOTHING`,
              [inscripcion.inscripcion_id]
            );
          } catch (_) {
            // Si el catálogo aún no tiene registros o el nombre de tabla difiere, no interrumpe la matrícula
          }
        }
      }

      await client.query('COMMIT');
      res.status(201).json({
        ok: true,
        data: {
          persona_id: resolvedPersonaId,
          alumno,
          inscripcion
        }
      });
    } catch (err) {
      await client.query('ROLLBACK');
      res.status(500).json({ ok: false, error: err.message });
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
        try {
          await client.query(
            `INSERT INTO public.expediente_documental_sep (inscripcion_id, documento_id, estatus)
             SELECT $1::uuid, cat.documento_id, 'pendiente'
             FROM public.catalogo_documentos_sep cat
             WHERE COALESCE(cat.activo, TRUE) = TRUE
             ON CONFLICT (inscripcion_id, documento_id) DO NOTHING`,
            [inscripcion.inscripcion_id]
          );
        } catch (_) {}
      }

      await client.query('COMMIT');
      res.status(201).json({ ok: true, data: inscripcion });
    } catch (err) {
      await client.query('ROLLBACK');
      res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  return router;
};
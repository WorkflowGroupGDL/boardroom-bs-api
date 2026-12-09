const express = require('express');

module.exports = function createClasesRouter(pool) {
  const router = express.Router();

  // ==========================================================================
  // 1. DOCENTES (ALTA, BÚSQUEDA Y EDICIÓN)
  // ==========================================================================

  // GET /api/clases/docentes?q=
  router.get('/docentes', async (req, res) => {
    const { q = '' } = req.query;
    const valores = [];
    let whereClause = '';

    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      whereClause = `WHERE (
        COALESCE(d.numero_empleado, '') ILIKE $1
        OR COALESCE(d.grado_academico, '') ILIKE $1
        OR COALESCE(d.especialidad, '') ILIKE $1
        OR p.nombre ILIKE $1
        OR p.apellido_paterno ILIKE $1
        OR COALESCE(p.apellido_materno, '') ILIKE $1
        OR p.email_personal ILIKE $1
      )`;
    }

    try {
      const { rows } = await pool.query(
        `SELECT d.docente_id, d.persona_id, d.numero_empleado, d.grado_academico,
                d.especialidad, d.estatus,
                p.nombre, p.apellido_paterno, p.apellido_materno,
                p.email_personal, p.telefono_movil
         FROM public.docentes d
         JOIN public.personas p ON p.persona_id = d.persona_id
         ${whereClause}
         ORDER BY p.apellido_paterno, p.nombre`,
        valores
      );
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/clases/docentes
  router.post('/docentes', async (req, res) => {
    const {
      nombre,
      apellido_paterno,
      apellido_materno = null,
      email_personal,
      telefono_movil = null,
      numero_empleado = null,
      grado_academico = null,
      especialidad = null,
      estatus = 'activo'
    } = req.body;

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

      const personaBuscada = await client.query(
        `SELECT persona_id FROM public.personas WHERE LOWER(email_personal) = $1 LIMIT 1`,
        [cleanEmail]
      );

      let personaId;
      if (personaBuscada.rows.length) {
        personaId = personaBuscada.rows[0].persona_id;
        await client.query(
          `UPDATE public.personas
           SET nombre = COALESCE(NULLIF($1, ''), nombre),
               apellido_paterno = COALESCE(NULLIF($2, ''), apellido_paterno),
               apellido_materno = COALESCE($3, apellido_materno),
               telefono_movil = COALESCE($4, telefono_movil),
               updated_at = NOW()
           WHERE persona_id = $5::uuid`,
          [String(nombre).trim(), String(apellido_paterno).trim(), apellido_materno, telefono_movil, personaId]
        );
      } else {
        const personaNueva = await client.query(
          `INSERT INTO public.personas (nombre, apellido_paterno, apellido_materno, email_personal, telefono_movil, fuente_origen)
           VALUES ($1, $2, $3, $4, $5, 'Control Escolar')
           RETURNING persona_id`,
          [String(nombre).trim(), String(apellido_paterno).trim(), apellido_materno, cleanEmail, telefono_movil]
        );
        personaId = personaNueva.rows[0].persona_id;
      }

      const empCode = numero_empleado && String(numero_empleado).trim()
        ? String(numero_empleado).trim()
        : `DOC-${Date.now().toString().slice(-6)}`;

      const { rows } = await client.query(
        `INSERT INTO public.docentes (persona_id, numero_empleado, grado_academico, especialidad, estatus)
         VALUES ($1::uuid, $2, $3, $4, $5)
         ON CONFLICT (persona_id) DO UPDATE
         SET numero_empleado = COALESCE(NULLIF(EXCLUDED.numero_empleado, ''), public.docentes.numero_empleado),
             grado_academico = COALESCE(EXCLUDED.grado_academico, public.docentes.grado_academico),
             especialidad = COALESCE(EXCLUDED.especialidad, public.docentes.especialidad),
             estatus = COALESCE(EXCLUDED.estatus, public.docentes.estatus),
             updated_at = NOW()
         RETURNING *`,
        [personaId, empCode, grado_academico, especialidad, estatus]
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

  // PATCH /api/clases/docentes/:docenteId
  router.patch('/docentes/:docenteId', async (req, res) => {
    const { docenteId } = req.params;
    const {
      nombre,
      apellido_paterno,
      apellido_materno,
      telefono_movil,
      numero_empleado,
      grado_academico,
      especialidad,
      estatus
    } = req.body;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const docRes = await client.query(
        `UPDATE public.docentes
         SET numero_empleado = COALESCE(NULLIF($1, ''), numero_empleado),
             grado_academico = COALESCE($2, grado_academico),
             especialidad = COALESCE($3, especialidad),
             estatus = COALESCE(NULLIF($4, ''), estatus),
             updated_at = NOW()
         WHERE docente_id = $5::uuid
         RETURNING *`,
        [
          numero_empleado != null ? String(numero_empleado).trim() : null,
          grado_academico ?? null,
          especialidad ?? null,
          estatus || null,
          docenteId
        ]
      );

      if (!docRes.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, error: 'Docente no encontrado' });
      }

      const personaId = docRes.rows[0].persona_id;
      await client.query(
        `UPDATE public.personas
         SET nombre = COALESCE(NULLIF($1, ''), nombre),
             apellido_paterno = COALESCE(NULLIF($2, ''), apellido_paterno),
             apellido_materno = COALESCE($3, apellido_materno),
             telefono_movil = COALESCE($4, telefono_movil),
             updated_at = NOW()
         WHERE persona_id = $5::uuid`,
        [
          nombre != null ? String(nombre).trim() : null,
          apellido_paterno != null ? String(apellido_paterno).trim() : null,
          apellido_materno ?? null,
          telefono_movil ?? null,
          personaId
        ]
      );

      await client.query('COMMIT');
      res.json({ ok: true, data: docRes.rows[0] });
    } catch (err) {
      await client.query('ROLLBACK');
      res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  // ==========================================================================
  // 2. GRUPOS DE CLASE (ALTA, BÚSQUEDA Y EDICIÓN)
  // ==========================================================================

  // GET /api/clases/grupos?ciclo_id=&q=
  router.get('/grupos', async (req, res) => {
    const { ciclo_id, q = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (ciclo_id && String(ciclo_id).trim() !== '') {
      valores.push(Number(ciclo_id));
      condiciones.push(`gc.ciclo_id = $${valores.length}::int`);
    }

    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        gc.clave_grupo ILIKE $${idx}
        OR m.nombre_materia ILIKE $${idx}
        OR m.clave_materia_sep ILIKE $${idx}
        OR COALESCE(p.nombre, '') ILIKE $${idx}
        OR COALESCE(p.apellido_paterno, '') ILIKE $${idx}
        OR COALESCE(gc.horario_resumen, '') ILIKE $${idx}
      )`);
    }

    const whereClause = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const { rows } = await pool.query(
        `SELECT gc.*,
                ce.codigo_ciclo, ce.nombre_ciclo,
                m.clave_materia_sep, m.nombre_materia, m.plan_id,
                d.docente_id, d.numero_empleado,
                p.nombre AS docente_nombre, p.apellido_paterno AS docente_apellido_paterno,
                (SELECT COUNT(*)::int FROM public.inscripciones_grupo ig WHERE ig.grupo_id = gc.grupo_id AND ig.estatus <> 'baja') AS total_inscritos
         FROM public.grupos_clase gc
         JOIN public.ciclos_escolares ce ON ce.ciclo_id = gc.ciclo_id
         JOIN public.materias m ON m.materia_id = gc.materia_id
         LEFT JOIN public.docentes d ON d.docente_id = gc.docente_id
         LEFT JOIN public.personas p ON p.persona_id = d.persona_id
         ${whereClause}
         ORDER BY gc.created_at DESC NULLS LAST, gc.clave_grupo ASC`,
        valores
      );
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/clases/grupos
  router.post('/grupos', async (req, res) => {
    const {
      ciclo_id,
      materia_id,
      docente_id = null,
      clave_grupo,
      modalidad_grupo = 'mixta',
      cupo_maximo = 35,
      aula_o_enlace = null,
      horario_resumen = null,
      estatus = 'abierto'
    } = req.body;

    if (!ciclo_id || !materia_id || !clave_grupo) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos obligatorios: ciclo_id, materia_id, clave_grupo'
      });
    }

    try {
      const { rows } = await pool.query(
        `INSERT INTO public.grupos_clase
           (ciclo_id, materia_id, docente_id, clave_grupo, modalidad_grupo, cupo_maximo, aula_o_enlace, horario_resumen, estatus)
         VALUES ($1::int, $2::int, $3::uuid, $4, $5, $6::int, $7, $8, $9)
         RETURNING *`,
        [
          Number(ciclo_id),
          Number(materia_id),
          docente_id && String(docente_id).trim() !== '' ? String(docente_id).trim() : null,
          String(clave_grupo).trim(),
          modalidad_grupo,
          Number(cupo_maximo || 35),
          aula_o_enlace || null,
          horario_resumen || null,
          estatus
        ]
      );
      res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // PATCH /api/clases/grupos/:grupoId
  router.patch('/grupos/:grupoId', async (req, res) => {
    const { grupoId } = req.params;
    const {
      docente_id,
      clave_grupo,
      modalidad_grupo,
      cupo_maximo,
      aula_o_enlace,
      horario_resumen,
      estatus
    } = req.body;

    try {
      const { rows } = await pool.query(
        `UPDATE public.grupos_clase
         SET docente_id = CASE WHEN $1 = '' THEN NULL ELSE COALESCE($1::uuid, docente_id) END,
             clave_grupo = COALESCE(NULLIF($2, ''), clave_grupo),
             modalidad_grupo = COALESCE(NULLIF($3, ''), modalidad_grupo),
             cupo_maximo = COALESCE($4::int, cupo_maximo),
             aula_o_enlace = COALESCE($5, aula_o_enlace),
             horario_resumen = COALESCE($6, horario_resumen),
             estatus = COALESCE(NULLIF($7, ''), estatus),
             updated_at = NOW()
         WHERE grupo_id = $8::uuid
         RETURNING *`,
        [
          docente_id !== undefined ? String(docente_id).trim() : null,
          clave_grupo != null ? String(clave_grupo).trim() : null,
          modalidad_grupo || null,
          cupo_maximo !== undefined && cupo_maximo !== '' ? Number(cupo_maximo) : null,
          aula_o_enlace ?? null,
          horario_resumen ?? null,
          estatus || null,
          grupoId
        ]
      );

      if (!rows.length) {
        return res.status(404).json({ ok: false, error: 'Grupo no encontrado' });
      }
      res.json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ==========================================================================
  // 3. INSCRIPCIÓN A GRUPO Y KÁRDEX / CALIFICACIONES
  // ==========================================================================

  // GET /api/clases/validar-inscripcion?grupo_id=&inscripcion_id=
  router.get('/validar-inscripcion', async (req, res) => {
    const { grupo_id = '', inscripcion_id = '' } = req.query;
    if (!String(grupo_id).trim() || !String(inscripcion_id).trim()) {
      return res.status(400).json({
        ok: false,
        error: 'Se requieren grupo_id e inscripcion_id'
      });
    }

    try {
      const grupoRes = await pool.query(
        `SELECT gc.grupo_id, gc.clave_grupo, gc.materia_id, gc.cupo_maximo,
                m.nombre_materia, m.materia_seriacion_id,
                ms.clave_materia_sep AS clave_seriacion,
                ms.nombre_materia AS nombre_seriacion,
                (SELECT COUNT(*)::int FROM public.inscripciones_grupo ig
                 WHERE ig.grupo_id = gc.grupo_id AND ig.estatus <> 'baja') AS total_inscritos
         FROM public.grupos_clase gc
         JOIN public.materias m ON m.materia_id = gc.materia_id
         LEFT JOIN public.materias ms ON ms.materia_id = m.materia_seriacion_id
         WHERE gc.grupo_id = $1::uuid`,
        [grupo_id]
      );

      if (!grupoRes.rows.length) {
        return res.status(404).json({ ok: false, error: 'Grupo no encontrado' });
      }

      const g = grupoRes.rows[0];
      const cupoDisponible = g.total_inscritos < Number(g.cupo_maximo);

      let seriacionCumplida = true;
      if (g.materia_seriacion_id) {
        const serRes = await pool.query(
          `SELECT 1 FROM public.calificaciones_kardex
           WHERE inscripcion_id = $1::uuid
             AND materia_id = $2::int
             AND (estado_academico = 'aprobado' OR es_aprobatoria = TRUE)
           LIMIT 1`,
          [inscripcion_id, g.materia_seriacion_id]
        );
        seriacionCumplida = serRes.rows.length > 0;
      }

      res.json({
        ok: true,
        data: {
          puede_inscribir: cupoDisponible && seriacionCumplida,
          cupo_disponible: cupoDisponible,
          total_inscritos: g.total_inscritos,
          cupo_maximo: Number(g.cupo_maximo),
          seriacion_cumplida: seriacionCumplida,
          materia_seriacion_id: g.materia_seriacion_id,
          clave_seriacion: g.clave_seriacion,
          nombre_seriacion: g.nombre_seriacion
        }
      });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/clases/inscripciones-grupo
  router.post('/inscripciones-grupo', async (req, res) => {
    const {
      grupo_id,
      inscripcion_id,
      tipo_cursamiento = 'ordinario',
      forzar_excepcion = false
    } = req.body;

    if (!grupo_id || !inscripcion_id) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos obligatorios: grupo_id, inscripcion_id'
      });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Obtener datos del grupo y de la materia (incluyendo seriación)
      const grupoRes = await client.query(
        `SELECT gc.grupo_id, gc.clave_grupo, gc.materia_id, gc.ciclo_id,
                gc.cupo_maximo, gc.estatus AS estatus_grupo,
                m.clave_materia_sep, m.nombre_materia, m.materia_seriacion_id,
                ms.clave_materia_sep AS clave_seriacion,
                ms.nombre_materia AS nombre_seriacion
         FROM public.grupos_clase gc
         JOIN public.materias m ON m.materia_id = gc.materia_id
         LEFT JOIN public.materias ms ON ms.materia_id = m.materia_seriacion_id
         WHERE gc.grupo_id = $1::uuid`,
        [grupo_id]
      );

      if (!grupoRes.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, error: 'Grupo no encontrado' });
      }

      const grupo = grupoRes.rows[0];

      // 2. Verificar inscripción de programa
      const inscRes = await client.query(
        `SELECT inscripcion_id, estatus
         FROM public.inscripciones_programa
         WHERE inscripcion_id = $1::uuid`,
        [inscripcion_id]
      );

      if (!inscRes.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          ok: false,
          error: 'Inscripción de programa no encontrada'
        });
      }

      // 3. Revisar si el alumno ya está registrado en este grupo
      const existenteRes = await client.query(
        `SELECT inscripcion_grupo_id, estatus
         FROM public.inscripciones_grupo
         WHERE grupo_id = $1::uuid AND inscripcion_id = $2::uuid`,
        [grupo_id, inscripcion_id]
      );

      const yaInscritoActivo =
        existenteRes.rows.length > 0 && existenteRes.rows[0].estatus !== 'baja';

      // 4. Validación de cupo máximo
      const cupoRes = await client.query(
        `SELECT COUNT(*)::int AS total_inscritos
         FROM public.inscripciones_grupo
         WHERE grupo_id = $1::uuid AND estatus <> 'baja'`,
        [grupo_id]
      );
      const totalInscritos = cupoRes.rows[0]?.total_inscritos ?? 0;

      if (!yaInscritoActivo && totalInscritos >= Number(grupo.cupo_maximo) && !forzar_excepcion) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          ok: false,
          codigo_validacion: 'CUPO_COMPLETO',
          error: `El grupo ${grupo.clave_grupo} alcanzó su cupo máximo (${totalInscritos}/${grupo.cupo_maximo}).`,
          detalle: {
            total_inscritos: totalInscritos,
            cupo_maximo: Number(grupo.cupo_maximo)
          }
        });
      }

      // 5. Validación de seriación de materia
      if (grupo.materia_seriacion_id && !forzar_excepcion) {
        const seriadaRes = await client.query(
          `SELECT kardex_id, calificacion_final, estado_academico, es_aprobatoria
           FROM public.calificaciones_kardex
           WHERE inscripcion_id = $1::uuid
             AND materia_id = $2::int
             AND (estado_academico = 'aprobado' OR es_aprobatoria = TRUE)
           LIMIT 1`,
          [inscripcion_id, grupo.materia_seriacion_id]
        );

        if (!seriadaRes.rows.length) {
          await client.query('ROLLBACK');
          const reqLabel = grupo.clave_seriacion
            ? `${grupo.clave_seriacion} — ${grupo.nombre_seriacion}`
            : `ID ${grupo.materia_seriacion_id}`;
          return res.status(409).json({
            ok: false,
            codigo_validacion: 'SERIACION_PENDIENTE',
            error: `No cumple seriación para ${grupo.nombre_materia}. Requiere aprobar previamente: ${reqLabel}.`,
            detalle: {
              materia_id: grupo.materia_id,
              materia_seriacion_id: grupo.materia_seriacion_id,
              clave_seriacion: grupo.clave_seriacion,
              nombre_seriacion: grupo.nombre_seriacion
            }
          });
        }
      }

      // 6. Registrar o reactivar inscripción al grupo
      const igRes = await client.query(
        `INSERT INTO public.inscripciones_grupo (grupo_id, inscripcion_id, tipo_cursamiento, estatus)
         VALUES ($1::uuid, $2::uuid, $3, 'inscrito')
         ON CONFLICT (grupo_id, inscripcion_id) DO UPDATE
         SET tipo_cursamiento = EXCLUDED.tipo_cursamiento,
             estatus = 'inscrito',
             updated_at = NOW()
         RETURNING *`,
        [grupo_id, inscripcion_id, tipo_cursamiento]
      );

      const igRow = igRes.rows[0];

      // 7. Crear registro inicial en kárdex si no existe
      await client.query(
        `INSERT INTO public.calificaciones_kardex
           (inscripcion_grupo_id, inscripcion_id, materia_id, ciclo_id, estado_academico, es_aprobatoria)
         VALUES ($1::uuid, $2::uuid, $3::int, $4::int, 'cursando', FALSE)
         ON CONFLICT (inscripcion_grupo_id) DO NOTHING`,
        [igRow.inscripcion_grupo_id, inscripcion_id, grupo.materia_id, grupo.ciclo_id]
      );

      await client.query('COMMIT');
      res.status(201).json({
        ok: true,
        excepcion_aplicada: Boolean(forzar_excepcion),
        data: igRow
      });
    } catch (err) {
      await client.query('ROLLBACK');
      res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  // GET /api/clases/kardex?q=&estado=&grupo_id=&inscripcion_id=
  router.get('/kardex', async (req, res) => {
    const { q = '', estado = '', grupo_id = '', inscripcion_id = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(grupo_id).trim()) {
      valores.push(String(grupo_id).trim());
      condiciones.push(`ig.grupo_id = $${valores.length}::uuid`);
    }

    if (String(inscripcion_id).trim()) {
      valores.push(String(inscripcion_id).trim());
      condiciones.push(`ck.inscripcion_id = $${valores.length}::uuid`);
    }

    if (String(estado).trim()) {
      valores.push(String(estado).trim());
      condiciones.push(`ck.estado_academico = $${valores.length}`);
    }

    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        a.matricula ILIKE $${idx}
        OR p.nombre ILIKE $${idx}
        OR p.apellido_paterno ILIKE $${idx}
        OR m.nombre_materia ILIKE $${idx}
        OR m.clave_materia_sep ILIKE $${idx}
        OR gc.clave_grupo ILIKE $${idx}
      )`);
    }

    const whereClause = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const { rows } = await pool.query(
        `SELECT ck.*,
                ig.grupo_id, ig.tipo_cursamiento,
                gc.clave_grupo,
                m.clave_materia_sep, m.nombre_materia, m.creditos,
                ce.codigo_ciclo,
                a.matricula,
                p.nombre, p.apellido_paterno, p.apellido_materno
         FROM public.calificaciones_kardex ck
         JOIN public.inscripciones_grupo ig ON ig.inscripcion_grupo_id = ck.inscripcion_grupo_id
         JOIN public.grupos_clase gc ON gc.grupo_id = ig.grupo_id
         JOIN public.materias m ON m.materia_id = ck.materia_id
         JOIN public.ciclos_escolares ce ON ce.ciclo_id = ck.ciclo_id
         JOIN public.inscripciones_programa ip ON ip.inscripcion_id = ck.inscripcion_id
         JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
         JOIN public.personas p ON p.persona_id = a.persona_id
         ${whereClause}
         ORDER BY ck.updated_at DESC NULLS LAST, a.matricula ASC`,
        valores
      );
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // PATCH /api/clases/kardex/:kardexId
  router.patch('/kardex/:kardexId', async (req, res) => {
    const { kardexId } = req.params;
    const {
      calificacion_final,
      porcentaje_asistencia,
      estado_academico,
      observaciones
    } = req.body;

    try {
      const actualRes = await pool.query(
        `SELECT ck.*, pe.calificacion_minima_aprobatoria
         FROM public.calificaciones_kardex ck
         JOIN public.materias m ON m.materia_id = ck.materia_id
         JOIN public.planes_estudio pe ON pe.plan_id = m.plan_id
         WHERE ck.kardex_id = $1::uuid`,
        [kardexId]
      );

      if (!actualRes.rows.length) {
        return res.status(404).json({ ok: false, error: 'Registro de kárdex no encontrado' });
      }

      const actual = actualRes.rows[0];
      const calif = (calificacion_final !== undefined && calificacion_final !== '')
        ? Number(calificacion_final)
        : (actual.calificacion_final !== null ? Number(actual.calificacion_final) : null);
      const asis = (porcentaje_asistencia !== undefined && porcentaje_asistencia !== '')
        ? Number(porcentaje_asistencia)
        : (actual.porcentaje_asistencia !== null ? Number(actual.porcentaje_asistencia) : null);

      const minima = Number(actual.calificacion_minima_aprobatoria || 8);
      const aprobada = calif !== null && !Number.isNaN(calif) && calif >= minima;

      let estadoFinal = estado_academico && String(estado_academico).trim()
        ? String(estado_academico).trim()
        : actual.estado_academico;

      if (!estado_academico && calif !== null && !Number.isNaN(calif)) {
        estadoFinal = aprobada ? 'aprobado' : 'reprobado';
      }

      const { rows } = await pool.query(
        `UPDATE public.calificaciones_kardex
         SET calificacion_final = $1,
             porcentaje_asistencia = $2,
             estado_academico = $3,
             es_aprobatoria = $4,
             fecha_cierre_acta = CASE WHEN $3 IN ('aprobado', 'reprobado') THEN COALESCE(fecha_cierre_acta, CURRENT_DATE) ELSE fecha_cierre_acta END,
             observaciones = COALESCE($5, observaciones),
             updated_at = NOW()
         WHERE kardex_id = $6::uuid
         RETURNING *`,
        [calif, asis, estadoFinal, aprobada, observaciones ?? null, kardexId]
      );

      res.json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ==========================================================================
  // 3. INSCRIPCIÓN A GRUPO (CON VALIDACIÓN DE CUPO Y SERIACIÓN) Y KÁRDEX
  // ==========================================================================



  return router;
};
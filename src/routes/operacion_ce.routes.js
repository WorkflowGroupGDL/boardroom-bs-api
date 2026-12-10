const express = require('express');

module.exports = function createOperacionCeRouter(pool) {
  const router = express.Router();

  async function registrarBitacora(client, { modulo, accion, entidad, registroId = null, usuarioActor = null, detalle = null }) {
    try {
      await client.query(
        `INSERT INTO public.bitacora_auditoria_ce
           (modulo, accion, entidad, registro_id, usuario_actor, detalle_json)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [
          modulo,
          accion,
          entidad,
          registroId ? String(registroId) : null,
          usuarioActor || 'administracion_escolar',
          detalle ? JSON.stringify(detalle) : null
        ]
      );
    } catch (_) {
      // No interrumpe la operación principal si se omite la tabla
    }
  }

  async function recalcularPorcentajeAsistencia(client, inscripcionId, grupoId) {
    const statsRes = await client.query(
      `SELECT
         COUNT(*)::int AS total_sesiones,
         COUNT(*) FILTER (WHERE aa.estado_asistencia IN ('presente', 'justificada'))::int AS asistencias_computables,
         COUNT(*) FILTER (WHERE aa.estado_asistencia = 'retardo')::int AS retardos
       FROM public.asistencia_alumnos aa
       JOIN public.sesiones_asistencia sa ON sa.sesion_id = aa.sesion_id
       WHERE aa.inscripcion_id = $1::uuid AND sa.grupo_id = $2::uuid`,
      [inscripcionId, grupoId]
    );

    const s = statsRes.rows[0] || { total_sesiones: 0, asistencias_computables: 0, retardos: 0 };
    if (s.total_sesiones <= 0) return null;

    // Cada 3 retardos equivalen a 1 asistencia computable si aplica, o se cuentan presentes/justificadas
    const efectivos = Math.min(
      s.total_sesiones,
      s.asistencias_computables + Math.floor(s.retardos / 3)
    );
    const porcentaje = Number(((efectivos / s.total_sesiones) * 100).toFixed(2));

    await client.query(
      `UPDATE public.calificaciones_kardex ck
       SET porcentaje_asistencia = $1::numeric, updated_at = NOW()
       FROM public.inscripciones_grupo ig
       WHERE ck.inscripcion_grupo_id = ig.inscripcion_grupo_id
         AND ig.inscripcion_id = $2::uuid
         AND ig.grupo_id = $3::uuid`,
      [porcentaje, inscripcionId, grupoId]
    );

    return porcentaje;
  }

  // ==========================================================================
  // 1. ASISTENCIA POR SESIÓN
  // ==========================================================================

  // GET /api/operacion-ce/sesiones?grupo_id=&q=
  router.get('/sesiones', async (req, res) => {
    const { grupo_id = '', q = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(grupo_id).trim()) {
      valores.push(String(grupo_id).trim());
      condiciones.push(`sa.grupo_id = $${valores.length}::uuid`);
    }
    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        sa.tema_sesion ILIKE $${idx}
        OR gc.clave_grupo ILIKE $${idx}
        OR m.nombre_materia ILIKE $${idx}
      )`);
    }

    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
    try {
      const { rows } = await pool.query(
        `SELECT sa.*,
                gc.clave_grupo,
                m.nombre_materia,
                pd.nombre AS docente_nombre,
                pd.apellido_paterno AS docente_apellido_paterno,
                (SELECT COUNT(*)::int FROM public.asistencia_alumnos aa WHERE aa.sesion_id = sa.sesion_id) AS total_pase_lista
         FROM public.sesiones_asistencia sa
         JOIN public.grupos_clase gc ON gc.grupo_id = sa.grupo_id
         JOIN public.materias m ON m.materia_id = gc.materia_id
         LEFT JOIN public.docentes d ON d.docente_id = sa.docente_id
         LEFT JOIN public.personas pd ON pd.persona_id = d.persona_id
         ${where}
         ORDER BY sa.fecha_sesion DESC, sa.created_at DESC`,
        valores
      );
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/operacion-ce/sesiones (Crea sesión y precarga pase de lista de inscritos al grupo)
  router.post('/sesiones', async (req, res) => {
    const {
      grupo_id,
      docente_id = null,
      fecha_sesion = null,
      tema_sesion,
      horas_sesion = 2,
      estatus = 'registrada',
      observaciones = null,
      usuario_actor = null
    } = req.body || {};

    if (!grupo_id || !tema_sesion) {
      return res.status(400).json({ ok: false, error: 'Faltan grupo_id y tema_sesion' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const grupoRes = await client.query(
        `SELECT grupo_id, docente_id FROM public.grupos_clase WHERE grupo_id = $1::uuid`,
        [grupo_id]
      );
      if (!grupoRes.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, error: 'Grupo no encontrado' });
      }

      const docFinal = docente_id || grupoRes.rows[0].docente_id || null;

      const sesRes = await client.query(
        `INSERT INTO public.sesiones_asistencia
           (grupo_id, docente_id, fecha_sesion, tema_sesion, horas_sesion, estatus, observaciones)
         VALUES ($1::uuid, $2::uuid, COALESCE($3::date, CURRENT_DATE), $4, $5::numeric, $6, $7)
         RETURNING *`,
        [
          grupo_id,
          docFinal,
          fecha_sesion || null,
          String(tema_sesion).trim(),
          Number(horas_sesion || 2),
          estatus,
          observaciones || null
        ]
      );

      const sesion = sesRes.rows[0];

      // Precargar pase de lista para todos los alumnos activos del grupo
      await client.query(
        `INSERT INTO public.asistencia_alumnos
           (sesion_id, inscripcion_grupo_id, inscripcion_id, estado_asistencia)
         SELECT $1::uuid, ig.inscripcion_grupo_id, ig.inscripcion_id, 'presente'
         FROM public.inscripciones_grupo ig
         WHERE ig.grupo_id = $2::uuid AND ig.estatus <> 'baja'
         ON CONFLICT (sesion_id, inscripcion_grupo_id) DO NOTHING`,
        [sesion.sesion_id, grupo_id]
      );

      await registrarBitacora(client, {
        modulo: 'asistencia',
        accion: 'crear_sesion',
        entidad: 'sesiones_asistencia',
        registroId: sesion.sesion_id,
        usuarioActor: usuario_actor,
        detalle: { grupo_id, tema_sesion: sesion.tema_sesion }
      });

      await client.query('COMMIT');
      res.status(201).json({ ok: true, data: sesion });
    } catch (err) {
      await client.query('ROLLBACK');
      res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  // GET /api/operacion-ce/sesiones/:sesionId/lista
  router.get('/sesiones/:sesionId/lista', async (req, res) => {
    const { sesionId } = req.params;
    try {
      const { rows } = await pool.query(
        `SELECT aa.*,
                a.matricula,
                p.nombre, p.apellido_paterno, p.apellido_materno
         FROM public.asistencia_alumnos aa
         JOIN public.inscripciones_programa ip ON ip.inscripcion_id = aa.inscripcion_id
         JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
         JOIN public.personas p ON p.persona_id = a.persona_id
         WHERE aa.sesion_id = $1::uuid
         ORDER BY p.apellido_paterno ASC, p.nombre ASC`,
        [sesionId]
      );
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // PUT /api/operacion-ce/sesiones/:sesionId/lista
  // Recibe { registros: [{ asistencia_id, estado_asistencia, minutos_retardo, justificante }] }
  router.put('/sesiones/:sesionId/lista', async (req, res) => {
    const { sesionId } = req.params;
    const { registros = [], usuario_actor = null } = req.body || {};

    if (!Array.isArray(registros) || !registros.length) {
      return res.status(400).json({ ok: false, error: 'Se requiere un arreglo registros' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const sesRes = await client.query(
        `SELECT sesion_id, grupo_id FROM public.sesiones_asistencia WHERE sesion_id = $1::uuid`,
        [sesionId]
      );
      if (!sesRes.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, error: 'Sesión no encontrada' });
      }
      const grupoId = sesRes.rows[0].grupo_id;
      const inscripcionesAfectadas = new Set();

      for (const r of registros) {
        if (!r.asistencia_id) continue;
        const upd = await client.query(
          `UPDATE public.asistencia_alumnos
           SET estado_asistencia = COALESCE(NULLIF($1, ''), estado_asistencia),
               minutos_retardo = COALESCE($2::int, minutos_retardo),
               justificante = COALESCE($3, justificante),
               updated_at = NOW()
           WHERE asistencia_id = $4::uuid AND sesion_id = $5::uuid
           RETURNING inscripcion_id`,
          [
            r.estado_asistencia || null,
            r.minutos_retardo !== undefined && r.minutos_retardo !== '' ? Number(r.minutos_retardo) : 0,
            r.justificante ?? null,
            r.asistencia_id,
            sesionId
          ]
        );
        if (upd.rows.length) {
          inscripcionesAfectadas.add(upd.rows[0].inscripcion_id);
        }
      }

      for (const inscId of inscripcionesAfectadas) {
        await recalcularPorcentajeAsistencia(client, inscId, grupoId);
      }

      await registrarBitacora(client, {
        modulo: 'asistencia',
        accion: 'actualizar_pase_lista',
        entidad: 'asistencia_alumnos',
        registroId: sesionId,
        usuarioActor: usuario_actor,
        detalle: { total_actualizados: inscripcionesAfectadas.size }
      });

      await client.query('COMMIT');
      res.json({ ok: true, actualizados: inscripcionesAfectadas.size });
    } catch (err) {
      await client.query('ROLLBACK');
      res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  // ==========================================================================
  // 2. CONVENIOS DE PAGO / PARCIALIDADES
  // ==========================================================================

  // GET /api/operacion-ce/convenios?q=&inscripcion_id=
  router.get('/convenios', async (req, res) => {
    const { q = '', inscripcion_id = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(inscripcion_id).trim()) {
      valores.push(String(inscripcion_id).trim());
      condiciones.push(`cv.inscripcion_id = $${valores.length}::uuid`);
    }
    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        cv.folio_convenio ILIKE $${idx}
        OR a.matricula ILIKE $${idx}
        OR p.nombre ILIKE $${idx}
        OR p.apellido_paterno ILIKE $${idx}
      )`);
    }
    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const { rows } = await pool.query(
        `SELECT cv.*,
                a.matricula,
                p.nombre, p.apellido_paterno, p.apellido_materno
         FROM public.convenios_pago_alumno cv
         JOIN public.inscripciones_programa ip ON ip.inscripcion_id = cv.inscripcion_id
         JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
         JOIN public.personas p ON p.persona_id = a.persona_id
         ${where}
         ORDER BY cv.created_at DESC`,
        valores
      );
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/operacion-ce/convenios
  router.post('/convenios', async (req, res) => {
    const {
      inscripcion_id,
      folio_convenio = null,
      numero_parcialidades = 3,
      monto_total_convenio,
      fecha_inicio = null,
      estatus = 'vigente',
      autorizado_por = null,
      terminos_acuerdo = null,
      usuario_actor = null
    } = req.body || {};

    if (!inscripcion_id || !monto_total_convenio || Number(monto_total_convenio) <= 0) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan inscripcion_id y monto_total_convenio mayor a 0'
      });
    }

    const folioFinal = folio_convenio && String(folio_convenio).trim()
      ? String(folio_convenio).trim()
      : `CONV-BBS-${new Date().getFullYear()}-${Math.floor(100000 + Math.random() * 900000)}`;

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO public.convenios_pago_alumno
           (inscripcion_id, folio_convenio, numero_parcialidades, monto_total_convenio,
            fecha_inicio, estatus, autorizado_por, terminos_acuerdo)
         VALUES ($1::uuid, $2, $3::int, $4::numeric, COALESCE($5::date, CURRENT_DATE), $6, $7, $8)
         RETURNING *`,
        [
          inscripcion_id,
          folioFinal,
          Number(numero_parcialidades || 3),
          Number(monto_total_convenio),
          fecha_inicio || null,
          estatus,
          autorizado_por || null,
          terminos_acuerdo || null
        ]
      );

      await registrarBitacora(client, {
        modulo: 'finanzas',
        accion: 'crear_convenio',
        entidad: 'convenios_pago_alumno',
        registroId: rows[0].convenio_id,
        usuarioActor: usuario_actor,
        detalle: { folio_convenio: folioFinal, monto_total_convenio: rows[0].monto_total_convenio }
      });

      await client.query('COMMIT');
      res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      await client.query('ROLLBACK');
      res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  // PATCH /api/operacion-ce/convenios/:convenioId
  router.patch('/convenios/:convenioId', async (req, res) => {
    const { convenioId } = req.params;
    const { estatus, numero_parcialidades, autorizado_por, terminos_acuerdo } = req.body || {};
    try {
      const { rows } = await pool.query(
        `UPDATE public.convenios_pago_alumno
         SET estatus = COALESCE(NULLIF($1, ''), estatus),
             numero_parcialidades = COALESCE($2::int, numero_parcialidades),
             autorizado_por = COALESCE($3, autorizado_por),
             terminos_acuerdo = COALESCE($4, terminos_acuerdo),
             updated_at = NOW()
         WHERE convenio_id = $5::uuid
         RETURNING *`,
        [
          estatus || null,
          numero_parcialidades ? Number(numero_parcialidades) : null,
          autorizado_por ?? null,
          terminos_acuerdo ?? null,
          convenioId
        ]
      );
      if (!rows.length) return res.status(404).json({ ok: false, error: 'Convenio no encontrado' });
      res.json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ==========================================================================
  // 3. BITÁCORA DE AUDITORÍA
  // ==========================================================================

  // GET /api/operacion-ce/auditoria?modulo=&q=&limit=100
  router.get('/auditoria', async (req, res) => {
    const { modulo = '', q = '', limit = '100' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(modulo).trim()) {
      valores.push(String(modulo).trim());
      condiciones.push(`modulo = $${valores.length}`);
    }
    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        accion ILIKE $${idx}
        OR entidad ILIKE $${idx}
        OR COALESCE(registro_id, '') ILIKE $${idx}
        OR COALESCE(usuario_actor, '') ILIKE $${idx}
      )`);
    }

    const lim = Math.min(500, Math.max(1, Number(limit) || 100));
    valores.push(lim);
    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const { rows } = await pool.query(
        `SELECT * FROM public.bitacora_auditoria_ce
         ${where}
         ORDER BY created_at DESC
         LIMIT $${valores.length}`,
        valores
      );
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
};
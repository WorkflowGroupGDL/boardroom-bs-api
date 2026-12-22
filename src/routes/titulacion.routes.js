const express = require('express');
const { withTenantTransaction, assertValidUuid } = require('../middleware/tenantContext');

function resolverTxContext(req, explicitFranquiciaId = null, { allowPublicRead = false } = {}) {
  if (explicitFranquiciaId) {
    return {
      tenantId: assertValidUuid(String(explicitFranquiciaId), 'franquicia_id'),
      isMatrixAdmin: false,
      failClosed: false
    };
  }
  if (req?.db && typeof req.db.runInTenantTx === 'function') {
    if (req.db.isMatrixAdmin) return { tenantId: null, isMatrixAdmin: true, failClosed: false };
    if (req.db.tenantId) {
      return {
        tenantId: assertValidUuid(String(req.db.tenantId), 'franquicia_id'),
        isMatrixAdmin: false,
        failClosed: false
      };
    }
  }
  if (req?.tenantAuthMode === 'api_key' && req?.tenant?.franquicia_id) {
    const scopes = Array.isArray(req.tenant.scopes) ? req.tenant.scopes : [];
    if (scopes.includes('*')) return { tenantId: null, isMatrixAdmin: true, failClosed: false };
    return {
      tenantId: assertValidUuid(String(req.tenant.franquicia_id), 'franquicia_id'),
      isMatrixAdmin: false,
      failClosed: false
    };
  }
  return { tenantId: null, isMatrixAdmin: allowPublicRead, failClosed: !allowPublicRead };
}

function handleTxError(res, err, routeLabel) {
  console.error(`Error en ${routeLabel}:`, err);
  if (err.code === '42501') {
    return res.status(403).json({
      ok: false,
      error: 'Operación bloqueada por política RLS multi-tenant'
    });
  }
  return res.status(err.statusCode || 500).json({
    ok: false,
    error: err.message,
    code: err.code || null
  });
}

module.exports = function createTitulacionRouter(pool) {
  const router = express.Router();

  // ==========================================================================
  // 1. SERVICIO SOCIAL Y PRÁCTICAS PROFESIONALES
  // ==========================================================================

  // GET /api/titulacion/servicio-practicas?q=&inscripcion_id=&estatus=
  router.get('/servicio-practicas', async (req, res) => {
    const { q = '', inscripcion_id = '', estatus = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(inscripcion_id).trim()) {
      valores.push(String(inscripcion_id).trim());
      condiciones.push(`sp.inscripcion_id = $${valores.length}::uuid`);
    }
    if (String(estatus).trim()) {
      valores.push(String(estatus).trim());
      condiciones.push(`sp.estatus = $${valores.length}`);
    }
    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        sp.institucion_receptora ILIKE $${idx}
        OR COALESCE(sp.proyecto_area, '') ILIKE $${idx}
        OR a.matricula ILIKE $${idx}
        OR p.nombre ILIKE $${idx}
        OR p.apellido_paterno ILIKE $${idx}
      )`);
    }

    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT sp.*, a.matricula, p.nombre, p.apellido_paterno, p.apellido_materno
           FROM public.servicio_practicas_alumno sp
           JOIN public.inscripciones_programa ip ON ip.inscripcion_id = sp.inscripcion_id
           JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
           JOIN public.personas p ON p.persona_id = a.persona_id
           ${where}
           ORDER BY sp.created_at DESC`,
          valores
        );
        return r;
      });
      res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/titulacion/servicio-practicas');
    }
  });

  // POST /api/titulacion/servicio-practicas
  router.post('/servicio-practicas', async (req, res) => {
    const {
      inscripcion_id,
      tipo_actividad = 'servicio_social',
      institucion_receptora,
      proyecto_area = null,
      horas_requeridas = 480,
      horas_acreditadas = 0,
      fecha_inicio = null,
      fecha_fin = null,
      estatus = 'en_proceso',
      carta_liberacion_url = null,
      observaciones = null
    } = req.body || {};

    if (!inscripcion_id || !institucion_receptora) {
      return res.status(400).json({ ok: false, error: 'Faltan inscripcion_id e institucion_receptora' });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `INSERT INTO public.servicio_practicas_alumno
             (inscripcion_id, tipo_actividad, institucion_receptora, proyecto_area,
              horas_requeridas, horas_acreditadas, fecha_inicio, fecha_fin,
              estatus, carta_liberacion_url, observaciones)
           VALUES ($1::uuid, $2, $3, $4, $5::int, $6::int, $7::date, $8::date, $9, $10, $11)
           RETURNING *`,
          [
            inscripcion_id,
            tipo_actividad,
            String(institucion_receptora).trim(),
            proyecto_area || null,
            Number(horas_requeridas || 480),
            Number(horas_acreditadas || 0),
            fecha_inicio || null,
            fecha_fin || null,
            estatus,
            carta_liberacion_url || null,
            observaciones || null
          ]
        );
        return rows[0];
      });
      res.status(201).json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/titulacion/servicio-practicas');
    }
  });

  // PATCH /api/titulacion/servicio-practicas/:registroSpId
  router.patch('/servicio-practicas/:registroSpId', async (req, res) => {
    const { registroSpId } = req.params;
    const {
      horas_acreditadas,
      fecha_fin,
      estatus,
      carta_liberacion_url,
      observaciones
    } = req.body || {};

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `UPDATE public.servicio_practicas_alumno
           SET horas_acreditadas = COALESCE($1::int, horas_acreditadas),
               fecha_fin = COALESCE($2::date, fecha_fin),
               estatus = COALESCE(NULLIF($3, ''), estatus),
               carta_liberacion_url = COALESCE($4, carta_liberacion_url),
               observaciones = COALESCE($5, observaciones),
               updated_at = NOW()
           WHERE registro_sp_id = $6::uuid
           RETURNING *`,
          [
            horas_acreditadas !== undefined && horas_acreditadas !== '' ? Number(horas_acreditadas) : null,
            fecha_fin || null,
            estatus || null,
            carta_liberacion_url ?? null,
            observaciones ?? null,
            registroSpId
          ]
        );
        return rows[0] || null;
      });
      if (!row) return res.status(404).json({ ok: false, error: 'Registro no encontrado' });
      res.json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/titulacion/servicio-practicas/:registroSpId');
    }
  });

  // ==========================================================================
  // 2. PROCESOS DE TITULACIÓN Y ACTAS DE GRADO
  // ==========================================================================

  // GET /api/titulacion/procesos?q=&estatus=
  router.get('/procesos', async (req, res) => {
    const { q = '', estatus = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(estatus).trim()) {
      valores.push(String(estatus).trim());
      condiciones.push(`pt.estatus = $${valores.length}`);
    }
    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        a.matricula ILIKE $${idx}
        OR p.nombre ILIKE $${idx}
        OR p.apellido_paterno ILIKE $${idx}
        OR COALESCE(pt.folio_acta_examen, '') ILIKE $${idx}
        OR COALESCE(pt.folio_titulo_sep, '') ILIKE $${idx}
        OR COALESCE(pt.titulo_trabajo, '') ILIKE $${idx}
      )`);
    }

    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT pt.*,
                  a.matricula,
                  p.nombre, p.apellido_paterno, p.apellido_materno,
                  prog.nombre_programa,
                  pd.nombre AS director_nombre,
                  pd.apellido_paterno AS director_apellido_paterno
           FROM public.procesos_titulacion pt
           JOIN public.inscripciones_programa ip ON ip.inscripcion_id = pt.inscripcion_id
           JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
           JOIN public.personas p ON p.persona_id = a.persona_id
           LEFT JOIN public.planes_estudio pe ON pe.plan_id = ip.plan_id
           LEFT JOIN public.rvoes r ON r.rvoe_id = pe.rvoe_id
           LEFT JOIN public.programas_academicos prog ON prog.programa_id = r.programa_id
           LEFT JOIN public.docentes d ON d.docente_id = pt.director_tesis_id
           LEFT JOIN public.personas pd ON pd.persona_id = d.persona_id
           ${where}
           ORDER BY pt.updated_at DESC`,
          valores
        );
        return r;
      });
      res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/titulacion/procesos');
    }
  });

  // POST /api/titulacion/procesos
  router.post('/procesos', async (req, res) => {
    const {
      inscripcion_id,
      modalidad_titulacion = 'promedio_general',
      titulo_trabajo = null,
      director_tesis_id = null,
      fecha_examen_grado = null,
      calificacion_examen = null,
      folio_acta_examen = null,
      folio_titulo_sep = null,
      estatus = 'en_integracion',
      observaciones = null
    } = req.body || {};

    if (!inscripcion_id) {
      return res.status(400).json({ ok: false, error: 'Falta inscripcion_id' });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `INSERT INTO public.procesos_titulacion
             (inscripcion_id, modalidad_titulacion, titulo_trabajo, director_tesis_id,
              fecha_examen_grado, calificacion_examen, folio_acta_examen, folio_titulo_sep,
              estatus, observaciones)
           VALUES ($1::uuid, $2, $3, $4::uuid, $5::date, $6::numeric, $7, $8, $9, $10)
           ON CONFLICT (inscripcion_id) DO UPDATE
           SET modalidad_titulacion = EXCLUDED.modalidad_titulacion,
               titulo_trabajo = COALESCE(EXCLUDED.titulo_trabajo, public.procesos_titulacion.titulo_trabajo),
               director_tesis_id = COALESCE(EXCLUDED.director_tesis_id, public.procesos_titulacion.director_tesis_id),
               fecha_examen_grado = COALESCE(EXCLUDED.fecha_examen_grado, public.procesos_titulacion.fecha_examen_grado),
               calificacion_examen = COALESCE(EXCLUDED.calificacion_examen, public.procesos_titulacion.calificacion_examen),
               folio_acta_examen = COALESCE(EXCLUDED.folio_acta_examen, public.procesos_titulacion.folio_acta_examen),
               folio_titulo_sep = COALESCE(EXCLUDED.folio_titulo_sep, public.procesos_titulacion.folio_titulo_sep),
               estatus = EXCLUDED.estatus,
               observaciones = COALESCE(EXCLUDED.observaciones, public.procesos_titulacion.observaciones),
               updated_at = NOW()
           RETURNING *`,
          [
            inscripcion_id,
            modalidad_titulacion,
            titulo_trabajo || null,
            director_tesis_id || null,
            fecha_examen_grado || null,
            calificacion_examen !== null && calificacion_examen !== '' ? Number(calificacion_examen) : null,
            folio_acta_examen || null,
            folio_titulo_sep || null,
            estatus,
            observaciones || null
          ]
        );

        if (estatus === 'titulado') {
          await client.query(
            `UPDATE public.inscripciones_programa SET estatus = 'titulado', updated_at = NOW()
             WHERE inscripcion_id = $1::uuid`,
            [inscripcion_id]
          );
        }

        return rows[0];
      });
      res.status(201).json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/titulacion/procesos');
    }
  });

  // PATCH /api/titulacion/procesos/:titulacionId
  router.patch('/procesos/:titulacionId', async (req, res) => {
    const { titulacionId } = req.params;
    const {
      modalidad_titulacion,
      titulo_trabajo,
      fecha_examen_grado,
      calificacion_examen,
      folio_acta_examen,
      folio_titulo_sep,
      estatus,
      observaciones
    } = req.body || {};

    try {
      const out = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `UPDATE public.procesos_titulacion
           SET modalidad_titulacion = COALESCE(NULLIF($1, ''), modalidad_titulacion),
               titulo_trabajo = COALESCE($2, titulo_trabajo),
               fecha_examen_grado = COALESCE($3::date, fecha_examen_grado),
               calificacion_examen = COALESCE($4::numeric, calificacion_examen),
               folio_acta_examen = COALESCE($5, folio_acta_examen),
               folio_titulo_sep = COALESCE($6, folio_titulo_sep),
               estatus = COALESCE(NULLIF($7, ''), estatus),
               observaciones = COALESCE($8, observaciones),
               updated_at = NOW()
           WHERE titulacion_id = $9::uuid
           RETURNING *`,
          [
            modalidad_titulacion || null,
            titulo_trabajo ?? null,
            fecha_examen_grado || null,
            calificacion_examen !== undefined && calificacion_examen !== '' ? Number(calificacion_examen) : null,
            folio_acta_examen ?? null,
            folio_titulo_sep ?? null,
            estatus || null,
            observaciones ?? null,
            titulacionId
          ]
        );
        if (!rows.length) {
          return { notFound: true };
        }

        if (estatus === 'titulado') {
          await client.query(
            `UPDATE public.inscripciones_programa SET estatus = 'titulado', updated_at = NOW()
             WHERE inscripcion_id = $1::uuid`,
            [rows[0].inscripcion_id]
          );
        }

        return { data: rows[0] };
      });

      if (out.notFound) {
        return res.status(404).json({ ok: false, error: 'Proceso no encontrado' });
      }
      res.json({ ok: true, data: out.data });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/titulacion/procesos/:titulacionId');
    }
  });

  return router;
};

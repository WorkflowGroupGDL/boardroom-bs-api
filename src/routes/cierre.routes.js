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

module.exports = function createCierreRouter(pool) {
  const router = express.Router();

  async function calcularResumenInscripcion(client, inscripcionId) {
    const inscRes = await client.query(
      `SELECT ip.inscripcion_id, ip.alumno_id, ip.plan_id, ip.ciclo_ingreso_id,
              ip.generacion, ip.estatus AS estatus_inscripcion,
              a.matricula, a.estatus_general,
              p.nombre, p.apellido_paterno, p.apellido_materno, p.email_personal,
              pe.clave_plan, pe.nombre_plan, pe.total_creditos_requeridos,
              pe.calificacion_minima_aprobatoria,
              prog.nombre_programa, prog.nivel_educativo
       FROM public.inscripciones_programa ip
       JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
       JOIN public.personas p ON p.persona_id = a.persona_id
       LEFT JOIN public.planes_estudio pe ON pe.plan_id = ip.plan_id
       LEFT JOIN public.rvoes r ON r.rvoe_id = pe.rvoe_id
       LEFT JOIN public.programas_academicos prog ON prog.programa_id = r.programa_id
       WHERE ip.inscripcion_id = $1::uuid`,
      [inscripcionId]
    );

    if (!inscRes.rows.length) {
      return null;
    }

    const base = inscRes.rows[0];

    const kardexRes = await client.query(
      `SELECT ck.kardex_id, ck.materia_id, ck.ciclo_id, ck.calificacion_final,
              ck.porcentaje_asistencia, ck.estado_academico, ck.es_aprobatoria,
              m.clave_materia_sep, m.nombre_materia, m.creditos, m.numero_periodo, m.es_optativa,
              ce.codigo_ciclo
       FROM public.calificaciones_kardex ck
       JOIN public.materias m ON m.materia_id = ck.materia_id
       JOIN public.ciclos_escolares ce ON ce.ciclo_id = ck.ciclo_id
       WHERE ck.inscripcion_id = $1::uuid
       ORDER BY m.numero_periodo ASC, m.clave_materia_sep ASC`,
      [inscripcionId]
    );

    const registros = kardexRes.rows;
    const aprobadasRows = registros.filter(
      (r) => r.estado_academico === 'aprobado' || Boolean(r.es_aprobatoria)
    );
    const reprobadasRows = registros.filter(
      (r) => r.estado_academico === 'reprobado'
    );
    const cursandoRows = registros.filter(
      (r) => r.estado_academico === 'cursando'
    );

    const creditosAcumulados = Number(
      aprobadasRows
        .reduce((acc, r) => acc + Number(r.creditos || 0), 0)
        .toFixed(2)
    );
    const creditosRequeridos = Number(Number(base.total_creditos_requeridos || 0).toFixed(2));
    const porcentajeAvance = creditosRequeridos > 0
      ? Number(Math.min(100, (creditosAcumulados / creditosRequeridos) * 100).toFixed(2))
      : 0;

    const conCalif = registros.filter(
      (r) => r.calificacion_final !== null && r.calificacion_final !== undefined && !Number.isNaN(Number(r.calificacion_final))
    );
    const promedioGeneral = conCalif.length
      ? Number(
          (
            conCalif.reduce((acc, r) => acc + Number(r.calificacion_final), 0) / conCalif.length
          ).toFixed(2)
        )
      : 0;

    let expedienteSepCompleto = false;
    let totalDocs = 0;
    let docsValidados = 0;
    try {
      const expRes = await client.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE estatus IN ('validado', 'no_aplica'))::int AS validados
         FROM public.expediente_documental_sep
         WHERE inscripcion_id = $1::uuid`,
        [inscripcionId]
      );
      totalDocs = expRes.rows[0]?.total || 0;
      docsValidados = expRes.rows[0]?.validados || 0;
      expedienteSepCompleto = totalDocs > 0 && docsValidados === totalDocs;
    } catch (_) {
      expedienteSepCompleto = false;
    }

    const cumpleCreditos = creditosRequeridos > 0 && creditosAcumulados >= creditosRequeridos;
    const sinReprobadas = reprobadasRows.length === 0;
    const sinCursando = cursandoRows.length === 0;

    let estatusEgresoSugerido = 'en_curso';
    if (base.estatus_inscripcion === 'titulado') {
      estatusEgresoSugerido = 'titulado';
    } else if (cumpleCreditos && sinReprobadas && sinCursando) {
      estatusEgresoSugerido = 'egresado';
    } else if (cumpleCreditos && sinReprobadas) {
      estatusEgresoSugerido = 'creditos_cubiertos';
    }

    const cierreGuardadoRes = await client.query(
      `SELECT * FROM public.cierres_academicos_alumno WHERE inscripcion_id = $1::uuid`,
      [inscripcionId]
    );

    return {
      alumno: {
        alumno_id: base.alumno_id,
        inscripcion_id: base.inscripcion_id,
        matricula: base.matricula,
        nombre_completo: [base.nombre, base.apellido_paterno, base.apellido_materno].filter(Boolean).join(' '),
        email_personal: base.email_personal,
        estatus_general: base.estatus_general,
        estatus_inscripcion: base.estatus_inscripcion,
        generacion: base.generacion
      },
      programa: {
        nombre_programa: base.nombre_programa,
        nivel_educativo: base.nivel_educativo,
        plan_id: base.plan_id,
        clave_plan: base.clave_plan,
        nombre_plan: base.nombre_plan,
        calificacion_minima_aprobatoria: Number(base.calificacion_minima_aprobatoria || 8)
      },
      resumen: {
        promedio_general: promedioGeneral,
        creditos_acumulados: creditosAcumulados,
        creditos_requeridos: creditosRequeridos,
        porcentaje_avance: porcentajeAvance,
        materias_aprobadas: aprobadasRows.length,
        materias_reprobadas: reprobadasRows.length,
        materias_cursando: cursandoRows.length,
        total_materias_kardex: registros.length,
        expediente_sep_completo: expedienteSepCompleto,
        documentos_validados: docsValidados,
        documentos_totales: totalDocs,
        estatus_egreso_sugerido: estatusEgresoSugerido
      },
      cierre_guardado: cierreGuardadoRes.rows[0] || null,
      kardex: registros
    };
  }

  // GET /api/cierre/resumen?q=&estatus_egreso=
  router.get('/resumen', async (req, res) => {
    const { q = '', estatus_egreso = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(estatus_egreso).trim()) {
      valores.push(String(estatus_egreso).trim());
      condiciones.push(`COALESCE(ca.estatus_egreso, 'en_curso') = $${valores.length}`);
    }

    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        a.matricula ILIKE $${idx}
        OR p.nombre ILIKE $${idx}
        OR p.apellido_paterno ILIKE $${idx}
        OR COALESCE(p.apellido_materno, '') ILIKE $${idx}
        OR COALESCE(pe.nombre_plan, '') ILIKE $${idx}
        OR COALESCE(prog.nombre_programa, '') ILIKE $${idx}
      )`);
    }

    const whereClause = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT ip.inscripcion_id, ip.alumno_id, ip.plan_id, ip.generacion,
                  ip.estatus AS estatus_inscripcion,
                  a.matricula,
                  p.nombre, p.apellido_paterno, p.apellido_materno, p.email_personal,
                  pe.clave_plan, pe.nombre_plan, pe.total_creditos_requeridos,
                  prog.nombre_programa,
                  ca.cierre_id,
                  COALESCE(ca.promedio_general, 0) AS promedio_general,
                  COALESCE(ca.creditos_acumulados, 0) AS creditos_acumulados,
                  COALESCE(ca.creditos_requeridos, pe.total_creditos_requeridos) AS creditos_requeridos,
                  COALESCE(ca.porcentaje_avance, 0) AS porcentaje_avance,
                  COALESCE(ca.materias_aprobadas, 0) AS materias_aprobadas,
                  COALESCE(ca.materias_reprobadas, 0) AS materias_reprobadas,
                  COALESCE(ca.materias_cursando, 0) AS materias_cursando,
                  COALESCE(ca.expediente_sep_completo, FALSE) AS expediente_sep_completo,
                  COALESCE(ca.estatus_egreso, 'en_curso') AS estatus_egreso,
                  ca.fecha_egreso, ca.fecha_titulacion, ca.observaciones, ca.calculado_en
           FROM public.inscripciones_programa ip
           JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
           JOIN public.personas p ON p.persona_id = a.persona_id
           LEFT JOIN public.planes_estudio pe ON pe.plan_id = ip.plan_id
           LEFT JOIN public.rvoes r ON r.rvoe_id = pe.rvoe_id
           LEFT JOIN public.programas_academicos prog ON prog.programa_id = r.programa_id
           LEFT JOIN public.cierres_academicos_alumno ca ON ca.inscripcion_id = ip.inscripcion_id
           ${whereClause}
           ORDER BY a.matricula ASC`,
          valores
        );
        return r;
      });
      res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/cierre/resumen');
    }
  });

  // GET /api/cierre/inscripcion/:inscripcionId
  router.get('/inscripcion/:inscripcionId', async (req, res) => {
    const { inscripcionId } = req.params;
    try {
      const detalle = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        return calcularResumenInscripcion(client, inscripcionId);
      });
      if (!detalle) {
        return res.status(404).json({ ok: false, error: 'Inscripción no encontrada' });
      }
      res.json({ ok: true, data: detalle });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/cierre/inscripcion/:inscripcionId');
    }
  });

  // POST /api/cierre/inscripcion/:inscripcionId/calcular
  router.post('/inscripcion/:inscripcionId/calcular', async (req, res) => {
    const { inscripcionId } = req.params;
    const {
      estatus_egreso = null,
      fecha_egreso = null,
      fecha_titulacion = null,
      observaciones = null,
      sincronizar_inscripcion = true
    } = req.body || {};

    try {
      const out = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const detalle = await calcularResumenInscripcion(client, inscripcionId);
        if (!detalle) {
          return { notFound: true };
        }

        const r = detalle.resumen;
        const estatusFinal = estatus_egreso && String(estatus_egreso).trim()
          ? String(estatus_egreso).trim()
          : r.estatus_egreso_sugerido;

        const fechaEgresoFinal = fecha_egreso ||
          (estatusFinal === 'egresado' || estatusFinal === 'titulado'
            ? (detalle.cierre_guardado?.fecha_egreso || new Date().toISOString().slice(0, 10))
            : null);

        const fechaTitulacionFinal = fecha_titulacion ||
          (estatusFinal === 'titulado'
            ? (detalle.cierre_guardado?.fecha_titulacion || new Date().toISOString().slice(0, 10))
            : null);

        const { rows } = await client.query(
          `INSERT INTO public.cierres_academicos_alumno
             (inscripcion_id, promedio_general, creditos_acumulados, creditos_requeridos,
              porcentaje_avance, materias_aprobadas, materias_reprobadas, materias_cursando,
              expediente_sep_completo, estatus_egreso, fecha_egreso, fecha_titulacion,
              observaciones, calculado_en)
           VALUES ($1::uuid, $2::numeric, $3::numeric, $4::numeric, $5::numeric,
                   $6::int, $7::int, $8::int, $9::boolean, $10, $11::date, $12::date, $13, NOW())
           ON CONFLICT (inscripcion_id) DO UPDATE
           SET promedio_general = EXCLUDED.promedio_general,
               creditos_acumulados = EXCLUDED.creditos_acumulados,
               creditos_requeridos = EXCLUDED.creditos_requeridos,
               porcentaje_avance = EXCLUDED.porcentaje_avance,
               materias_aprobadas = EXCLUDED.materias_aprobadas,
               materias_reprobadas = EXCLUDED.materias_reprobadas,
               materias_cursando = EXCLUDED.materias_cursando,
               expediente_sep_completo = EXCLUDED.expediente_sep_completo,
               estatus_egreso = EXCLUDED.estatus_egreso,
               fecha_egreso = COALESCE(EXCLUDED.fecha_egreso, public.cierres_academicos_alumno.fecha_egreso),
               fecha_titulacion = COALESCE(EXCLUDED.fecha_titulacion, public.cierres_academicos_alumno.fecha_titulacion),
               observaciones = COALESCE(EXCLUDED.observaciones, public.cierres_academicos_alumno.observaciones),
               calculado_en = NOW(),
               updated_at = NOW()
           RETURNING *`,
          [
            inscripcionId,
            r.promedio_general,
            r.creditos_acumulados,
            r.creditos_requeridos,
            r.porcentaje_avance,
            r.materias_aprobadas,
            r.materias_reprobadas,
            r.materias_cursando,
            r.expediente_sep_completo,
            estatusFinal,
            fechaEgresoFinal,
            fechaTitulacionFinal,
            observaciones
          ]
        );

        if (sincronizar_inscripcion && (estatusFinal === 'egresado' || estatusFinal === 'titulado')) {
          await client.query(
            `UPDATE public.inscripciones_programa
             SET estatus = $1, updated_at = NOW()
             WHERE inscripcion_id = $2::uuid`,
            [estatusFinal, inscripcionId]
          );
        }

        const actualizado = await calcularResumenInscripcion(client, inscripcionId);
        return { cierre: rows[0], data: actualizado };
      });

      if (out.notFound) {
        return res.status(404).json({ ok: false, error: 'Inscripción no encontrada' });
      }
      res.json({ ok: true, cierre: out.cierre, data: out.data });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/cierre/inscripcion/:inscripcionId/calcular');
    }
  });

  // PATCH /api/cierre/:cierreId
  router.patch('/:cierreId', async (req, res) => {
    const { cierreId } = req.params;
    const {
      estatus_egreso,
      fecha_egreso,
      fecha_titulacion,
      observaciones
    } = req.body || {};

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `UPDATE public.cierres_academicos_alumno
           SET estatus_egreso = COALESCE(NULLIF($1, ''), estatus_egreso),
               fecha_egreso = COALESCE($2::date, fecha_egreso),
               fecha_titulacion = COALESCE($3::date, fecha_titulacion),
               observaciones = COALESCE($4, observaciones),
               updated_at = NOW()
           WHERE cierre_id = $5::uuid
           RETURNING *`,
          [
            estatus_egreso || null,
            fecha_egreso || null,
            fecha_titulacion || null,
            observaciones ?? null,
            cierreId
          ]
        );
        return rows[0] || null;
      });

      if (!row) {
        return res.status(404).json({ ok: false, error: 'Cierre académico no encontrado' });
      }

      res.json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/cierre/:cierreId');
    }
  });

  return router;
};

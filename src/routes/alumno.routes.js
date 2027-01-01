// src/routes/alumno.routes.js
const crypto = require('crypto');
const express = require('express');
const verifySession = require('../../verifySession');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function timingSafeEqualStr(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

module.exports = function createAlumnoRouter(pool) {
  const router = express.Router();

  const isProduction = process.env.NODE_ENV === 'production';
  const testAuthEnabled =
    !isProduction &&
    process.env.ALLOW_TEST_AUTH_HEADERS === 'true' &&
    Boolean(process.env.TEST_AUTH_SECRET);

  const authMiddleware = (req, res, next) => {
    const rawTestPersonaId = req.header('x-test-persona-id');
    const rawTestEmail = req.header('x-test-email');
    const hasTestHeaders = Boolean(rawTestPersonaId || rawTestEmail);

    if (hasTestHeaders) {
      if (!testAuthEnabled) {
        return res.status(403).json({
          ok: false,
          error: 'Autenticación de prueba deshabilitada',
        });
      }

      const providedSecret = req.header('x-test-secret') || '';
      if (!timingSafeEqualStr(providedSecret, process.env.TEST_AUTH_SECRET)) {
        return res.status(401).json({
          ok: false,
          error: 'Credencial de prueba inválida',
        });
      }

      const cleanId = rawTestPersonaId ? String(rawTestPersonaId).trim() : null;
      const cleanEmail = rawTestEmail ? String(rawTestEmail).trim().toLowerCase() : null;

      req.user = {
        persona_id: cleanId && UUID_RE.test(cleanId) ? cleanId : null,
        email: cleanEmail || null,
        _isTestAuth: true,
      };
      return next();
    }

    return verifySession(req, res, next);
  };

  router.get('/sesion', authMiddleware, async (req, res, next) => {
    res.set({
      'Cache-Control': 'private, no-store, no-cache, must-revalidate',
      Pragma: 'no-cache',
      Expires: '0',
    });

    if (req.user?._isTestAuth) {
      console.warn('[AUDIT] /api/alumno/sesion en modo prueba', { ip: req.ip });
    }

    const email = req.user?.email ? String(req.user.email).trim().toLowerCase() : null;
    const rawPersonaId = req.user?.persona_id ? String(req.user.persona_id).trim() : null;
    const personaId = rawPersonaId && UUID_RE.test(rawPersonaId) ? rawPersonaId : null;

    if (!personaId && !email) {
      return res.status(401).json({ ok: false, error: 'Sesión no válida' });
    }

    const client = await pool.connect();
    try {
      // 1. Persona + alumno + franquicia (prioriza persona_id del token/sesión)
      const perfilRes = await client.query(
        `SELECT
           p.persona_id, p.nombre, p.apellido_paterno, p.apellido_materno,
           p.email_personal, p.telefono_movil, p.curp, p.rfc,
           p.pais_residencia, p.estado_residencia, p.ciudad_residencia,
           p.rol_principal, p.franquicia_id AS persona_franquicia_id,
           a.alumno_id, a.matricula, a.grado_academico_previo,
           a.institucion_procedencia, a.empresa_actual, a.puesto_actual,
           a.estatus_general, a.franquicia_id AS alumno_franquicia_id,
           f.nombre AS franquicia_nombre, f.slug AS franquicia_slug
         FROM public.personas p
         LEFT JOIN public.alumnos a ON a.persona_id = p.persona_id
         LEFT JOIN public.franquicias f ON f.id = COALESCE(a.franquicia_id, p.franquicia_id)
         WHERE ($1::uuid IS NOT NULL AND p.persona_id = $1::uuid)
            OR ($1::uuid IS NULL AND $2::text IS NOT NULL AND LOWER(TRIM(p.email_personal)) = $2)
         LIMIT 1`,
        [personaId, email]
      );

      if (perfilRes.rowCount === 0) {
        return res.status(404).json({ ok: false, error: 'Persona no encontrada' });
      }

      const perfil = perfilRes.rows[0];
      const targetPersonaId = perfil.persona_id;
      const alumnoId = perfil.alumno_id;

      const rolesRes = await client.query(
        `SELECT rol, activo, created_at
         FROM public.persona_roles
         WHERE persona_id = $1 AND activo = true
         ORDER BY rol`,
        [targetPersonaId]
      );

      if (!alumnoId) {
        const cursosSoloPersona = await client.query(
          `SELECT icd.inscripcion_cd_id, icd.folio_inscripcion, icd.fecha_inscripcion,
                  icd.estatus, icd.porcentaje_asistencia, icd.calificacion_final,
                  icd.costo_pactado, icd.descuento_aplicado, icd.monto_neto, icd.moneda,
                  icd.folio_constancia, icd.fecha_constancia,
                  cd.curso_id, cd.tipo, cd.clave, cd.titulo, cd.slug, cd.modalidad, cd.nivel
           FROM public.inscripciones_cursos_diplomados icd
           JOIN public.cursos_diplomados cd ON cd.curso_id = icd.curso_id
           WHERE icd.persona_id = $1
           ORDER BY icd.fecha_inscripcion DESC`,
          [targetPersonaId]
        );

        return res.json({
          ok: true,
          persona: perfil,
          es_alumno: false,
          roles: rolesRes.rows,
          inscripciones_programa: [],
          inscripciones_cursos_diplomados: cursosSoloPersona.rows,
          grupos_y_materias: [],
          kardex: [],
          asistencias_recientes: [],
          finanzas: { cargos: [], pagos: [], convenios: [], becas: [] },
          expediente: [],
          documentos_emitidos: [],
          servicio_practicas: [],
          titulacion: [],
          avisos: [],
          atribuciones_referido: [],
        });
      }

      const [
        programasRes,
        cursosRes,
        gruposRes,
        kardexRes,
        asistenciasRes,
        cargosRes,
        pagosRes,
        conveniosRes,
        becasRes,
        expedienteRes,
        documentosRes,
        practicasRes,
        titulacionRes,
        avisosRes,
        referidosRes,
      ] = await Promise.all([
        client.query(
          `SELECT
             ip.inscripcion_id, ip.plan_id, ip.ciclo_ingreso_id, ip.generacion,
             ip.estatus, ip.fecha_inscripcion, ip.hubspot_deal_id, ip.hubspot_pipeline_stage,
             pe.clave_plan, pe.nombre_plan, pe.total_creditos_requeridos, pe.total_periodos,
             pe.tipo_periodo, pe.calificacion_minima_aprobatoria, pe.porcentaje_asistencia_minimo,
             r.numero_acuerdo_rvoe, r.estatus AS estatus_rvoe, r.modalidad AS modalidad_rvoe,
             pa.programa_id, pa.clave_interna, pa.nombre_programa, pa.nivel_educativo, pa.area_conocimiento,
             ce.codigo_ciclo AS ciclo_ingreso_codigo, ce.nombre_ciclo AS ciclo_ingreso_nombre,
             cierre.promedio_general, cierre.creditos_acumulados, cierre.porcentaje_avance,
             cierre.materias_aprobadas, cierre.materias_reprobadas, cierre.materias_cursando,
             cierre.expediente_sep_completo, cierre.estatus_egreso
           FROM public.inscripciones_programa ip
           JOIN public.planes_estudio pe ON pe.plan_id = ip.plan_id
           LEFT JOIN public.rvoes r ON r.rvoe_id = pe.rvoe_id
           LEFT JOIN public.programas_academicos pa ON pa.programa_id = r.programa_id
           LEFT JOIN public.ciclos_escolares ce ON ce.ciclo_id = ip.ciclo_ingreso_id
           LEFT JOIN public.cierres_academicos_alumno cierre ON cierre.inscripcion_id = ip.inscripcion_id
           WHERE ip.alumno_id = $1
           ORDER BY ip.fecha_inscripcion DESC`,
          [alumnoId]
        ),
        client.query(
          `SELECT
             icd.inscripcion_cd_id, icd.folio_inscripcion, icd.fecha_inscripcion,
             icd.estatus, icd.porcentaje_asistencia, icd.calificacion_final,
             icd.costo_pactado, icd.descuento_aplicado, icd.monto_neto, icd.moneda,
             icd.folio_constancia, icd.fecha_constancia,
             cd.curso_id, cd.tipo, cd.clave, cd.titulo, cd.slug, cd.modalidad, cd.nivel,
             cd.fecha_inicio, cd.fecha_fin, cd.docente
           FROM public.inscripciones_cursos_diplomados icd
           JOIN public.cursos_diplomados cd ON cd.curso_id = icd.curso_id
           WHERE icd.alumno_id = $1 OR icd.persona_id = $2
           ORDER BY icd.fecha_inscripcion DESC`,
          [alumnoId, targetPersonaId]
        ),
        client.query(
          `SELECT
             ig.inscripcion_grupo_id, ig.inscripcion_id, ig.tipo_cursamiento, ig.estatus AS estatus_inscripcion_grupo,
             g.grupo_id, g.clave_grupo, g.modalidad_grupo, g.aula_o_enlace, g.horario_resumen, g.estatus AS estatus_grupo,
             m.materia_id, m.clave_materia_sep, m.nombre_materia, m.numero_periodo, m.creditos,
             ce.ciclo_id, ce.codigo_ciclo, ce.nombre_ciclo,
             d.docente_id, d.grado_academico, d.especialidad
           FROM public.inscripciones_grupo ig
           JOIN public.inscripciones_programa ip ON ip.inscripcion_id = ig.inscripcion_id
           JOIN public.grupos_clase g ON g.grupo_id = ig.grupo_id
           JOIN public.materias m ON m.materia_id = g.materia_id
           JOIN public.ciclos_escolares ce ON ce.ciclo_id = g.ciclo_id
           LEFT JOIN public.docentes d ON d.docente_id = g.docente_id
           WHERE ip.alumno_id = $1
           ORDER BY ce.fecha_inicio DESC, m.numero_periodo ASC`,
          [alumnoId]
        ),
        client.query(
          `SELECT
             ck.kardex_id, ck.inscripcion_id, ck.materia_id, m.clave_materia_sep, m.nombre_materia,
             ck.ciclo_id, ce.codigo_ciclo, ck.calificacion_final, ck.porcentaje_asistencia,
             ck.estado_academico, ck.es_aprobatoria, ck.fecha_cierre_acta
           FROM public.calificaciones_kardex ck
           JOIN public.inscripciones_programa ip ON ip.inscripcion_id = ck.inscripcion_id
           JOIN public.materias m ON m.materia_id = ck.materia_id
           JOIN public.ciclos_escolares ce ON ce.ciclo_id = ck.ciclo_id
           WHERE ip.alumno_id = $1
           ORDER BY ce.fecha_inicio DESC, m.numero_periodo ASC`,
          [alumnoId]
        ),
        client.query(
          `SELECT
             aa.asistencia_id, aa.inscripcion_id, aa.estado_asistencia, aa.minutos_retardo, aa.justificante,
             sa.sesion_id, sa.fecha_sesion, sa.tema_sesion, sa.horas_sesion,
             g.clave_grupo, m.nombre_materia
           FROM public.asistencia_alumnos aa
           JOIN public.inscripciones_programa ip ON ip.inscripcion_id = aa.inscripcion_id
           JOIN public.sesiones_asistencia sa ON sa.sesion_id = aa.sesion_id
           JOIN public.grupos_clase g ON g.grupo_id = sa.grupo_id
           JOIN public.materias m ON m.materia_id = g.materia_id
           WHERE ip.alumno_id = $1
           ORDER BY sa.fecha_sesion DESC
           LIMIT 50`,
          [alumnoId]
        ),
        client.query(
          `SELECT
             ca.cargo_id, ca.inscripcion_id, ca.concepto_id, cc.clave_concepto, cc.nombre_concepto,
             ca.ciclo_id, ca.descripcion_cargo, ca.periodo_referencia,
             ca.monto_bruto, ca.descuento_beca, ca.recargos, ca.monto_neto, ca.monto_pagado, ca.saldo_pendiente,
             ca.fecha_vencimiento, ca.estatus
           FROM public.cargos_alumno ca
           JOIN public.inscripciones_programa ip ON ip.inscripcion_id = ca.inscripcion_id
           LEFT JOIN public.conceptos_cobro cc ON cc.concepto_id = ca.concepto_id
           WHERE ip.alumno_id = $1
           ORDER BY ca.fecha_vencimiento ASC NULLS LAST, ca.created_at DESC`,
          [alumnoId]
        ),
        client.query(
          `SELECT
             pa.pago_id, pa.cargo_id, pa.inscripcion_id, pa.folio_recibo, pa.monto_pagado,
             pa.metodo_pago, pa.referencia_pago, pa.fecha_pago, pa.estatus
           FROM public.pagos_alumno pa
           JOIN public.inscripciones_programa ip ON ip.inscripcion_id = pa.inscripcion_id
           WHERE ip.alumno_id = $1
           ORDER BY pa.fecha_pago DESC`,
          [alumnoId]
        ),
        client.query(
          `SELECT
             cp.convenio_id, cp.inscripcion_id, cp.folio_convenio, cp.numero_parcialidades,
             cp.monto_total_convenio, cp.saldo_pendiente, cp.fecha_inicio, cp.estatus
           FROM public.convenios_pago_alumno cp
           JOIN public.inscripciones_programa ip ON ip.inscripcion_id = cp.inscripcion_id
           WHERE ip.alumno_id = $1
           ORDER BY cp.fecha_inicio DESC`,
          [alumnoId]
        ),
        client.query(
          `SELECT
             ba.beca_alumno_id, ba.inscripcion_id, ba.beca_id, b.clave_beca, b.nombre_beca,
             ba.porcentaje_autorizado, ba.monto_autorizado, ba.estatus, ba.fecha_asignacion
           FROM public.becas_alumno ba
           JOIN public.inscripciones_programa ip ON ip.inscripcion_id = ba.inscripcion_id
           LEFT JOIN public.becas b ON b.beca_id = ba.beca_id
           WHERE ip.alumno_id = $1
           ORDER BY ba.fecha_asignacion DESC`,
          [alumnoId]
        ),
        client.query(
          `SELECT
             ea.expediente_id, ea.inscripcion_id, ea.tipo_documento_id,
             cd.codigo, cd.nombre_documento, cd.obligatorio, cd.requiere_original_fisico,
             ea.estatus, ea.archivo_digital_url, ea.cotejado_fisicamente,
             ea.fecha_recepcion, ea.fecha_validacion, ea.comentarios_rechazo
           FROM public.expediente_alumno ea
           JOIN public.inscripciones_programa ip ON ip.inscripcion_id = ea.inscripcion_id
           LEFT JOIN public.catalogo_documentos_sep cd ON cd.tipo_documento_id = ea.tipo_documento_id
           WHERE ip.alumno_id = $1
           ORDER BY cd.obligatorio DESC, cd.nombre_documento ASC`,
          [alumnoId]
        ),
        client.query(
          `SELECT
             cc.documento_id, cc.inscripcion_id, cc.tipo_documento, cc.folio_documento,
             cc.promedio_emitido, cc.creditos_emitidos, cc.fecha_emision, cc.estatus
           FROM public.constancias_certificados cc
           JOIN public.inscripciones_programa ip ON ip.inscripcion_id = cc.inscripcion_id
           WHERE ip.alumno_id = $1
           ORDER BY cc.fecha_emision DESC`,
          [alumnoId]
        ),
        client.query(
          `SELECT
             sp.registro_sp_id, sp.inscripcion_id, sp.tipo_actividad, sp.institucion_receptora,
             sp.proyecto_area, sp.horas_requeridas, sp.horas_acreditadas,
             sp.fecha_inicio, sp.fecha_fin, sp.estatus, sp.carta_liberacion_url
           FROM public.servicio_practicas_alumno sp
           JOIN public.inscripciones_programa ip ON ip.inscripcion_id = sp.inscripcion_id
           WHERE ip.alumno_id = $1
           ORDER BY sp.created_at DESC`,
          [alumnoId]
        ),
        client.query(
          `SELECT
             pt.titulacion_id, pt.inscripcion_id, pt.modalidad_titulacion, pt.titulo_trabajo,
             pt.fecha_examen_grado, pt.calificacion_examen, pt.folio_acta_examen,
             pt.folio_titulo_sep, pt.estatus
           FROM public.procesos_titulacion pt
           JOIN public.inscripciones_programa ip ON ip.inscripcion_id = pt.inscripcion_id
           WHERE ip.alumno_id = $1
           ORDER BY pt.created_at DESC`,
          [alumnoId]
        ),
        client.query(
          `SELECT
             av.aviso_id, av.titulo, av.contenido, av.alcance, av.prioridad,
             av.fecha_publicacion, av.fecha_expiracion
           FROM public.avisos_control_escolar av
           WHERE av.activo = true
             AND (av.fecha_expiracion IS NULL OR av.fecha_expiracion >= CURRENT_DATE)
             AND (
               av.alcance = 'general'
               OR av.grupo_id IN (
                 SELECT ig.grupo_id
                 FROM public.inscripciones_grupo ig
                 JOIN public.inscripciones_programa ip ON ip.inscripcion_id = ig.inscripcion_id
                 WHERE ip.alumno_id = $1
               )
               OR av.plan_id IN (
                 SELECT plan_id FROM public.inscripciones_programa WHERE alumno_id = $1
               )
             )
           ORDER BY av.fecha_publicacion DESC, av.created_at DESC
           LIMIT 25`,
          [alumnoId]
        ),
        client.query(
          `SELECT
             ar.atribucion_id, ar.aliado_id, ac.nombre_aliado, ar.codigo_referido,
             ar.programa_codigo, ar.estatus_atribucion, ar.atribuido_at, ar.convertido_at
           FROM public.atribuciones_referido ar
           LEFT JOIN public.aliados_comerciales ac ON ac.aliado_id = ar.aliado_id
           WHERE ar.alumno_id = $1 OR ar.persona_id = $2
           ORDER BY ar.atribuido_at DESC`,
          [alumnoId, targetPersonaId]
        ),
      ]);

      const cargos = cargosRes.rows;
      const saldoPendienteTotal = Number(
        cargos.reduce((sum, c) => sum + Number(c.saldo_pendiente || 0), 0).toFixed(2)
      );

      return res.json({
        ok: true,
        persona: perfil,
        es_alumno: true,
        roles: rolesRes.rows,
        resumen: {
          programas_activos: programasRes.rows.filter((p) => p.estatus !== 'baja').length,
          cursos_diplomados: cursosRes.rows.length,
          materias_inscritas: gruposRes.rows.length,
          saldo_pendiente_total: saldoPendienteTotal,
          documentos_expediente_pendientes: expedienteRes.rows.filter((d) => d.estatus !== 'validado').length,
          avisos_vigentes: avisosRes.rows.length,
        },
        inscripciones_programa: programasRes.rows,
        inscripciones_cursos_diplomados: cursosRes.rows,
        grupos_y_materias: gruposRes.rows,
        kardex: kardexRes.rows,
        asistencias_recientes: asistenciasRes.rows,
        finanzas: {
          cargos,
          pagos: pagosRes.rows,
          convenios: conveniosRes.rows,
          becas: becasRes.rows,
        },
        expediente: expedienteRes.rows,
        documentos_emitidos: documentosRes.rows,
        servicio_practicas: practicasRes.rows,
        titulacion: titulacionRes.rows,
        avisos: avisosRes.rows,
        atribuciones_referido: referidosRes.rows,
      });
    } catch (err) {
      return next(err);
    } finally {
      client.release();
    }
  });

  return router;
};

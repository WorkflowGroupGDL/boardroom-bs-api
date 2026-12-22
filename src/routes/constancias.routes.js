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

module.exports = function createConstanciasRouter(pool) {
  const router = express.Router();

  function generarFolio(tipoDocumento) {
    const prefijos = {
      historial_academico: 'HIST',
      constancia_estudios: 'CONS',
      certificado_parcial: 'CPAR',
      certificado_total: 'CTOT',
      acta_titulacion: 'TITU'
    };
    const pref = prefijos[tipoDocumento] || 'DOC';
    const anio = new Date().getFullYear();
    const rand = Math.floor(100000 + Math.random() * 900000);
    return `BBS-${pref}-${anio}-${rand}`;
  }

  // GET /api/constancias/historial/:inscripcionId
  router.get('/historial/:inscripcionId', async (req, res) => {
    const { inscripcionId } = req.params;

    try {
      const out = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const alumnoRes = await client.query(
          `SELECT ip.inscripcion_id, ip.generacion, ip.estatus AS estatus_inscripcion,
                  a.matricula,
                  p.curp, p.nombre, p.apellido_paterno, p.apellido_materno, p.email_personal,
                  pe.clave_plan, pe.nombre_plan, pe.total_creditos_requeridos,
                  prog.nombre_programa, prog.nivel_educativo,
                  rvoe.numero_acuerdo_rvoe, rvoe.fecha_otorgamiento, rvoe.modalidad,
                  ca.promedio_general, ca.creditos_acumulados, ca.porcentaje_avance, ca.estatus_egreso
           FROM public.inscripciones_programa ip
           JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
           JOIN public.personas p ON p.persona_id = a.persona_id
           LEFT JOIN public.planes_estudio pe ON pe.plan_id = ip.plan_id
           LEFT JOIN public.rvoes rvoe ON rvoe.rvoe_id = pe.rvoe_id
           LEFT JOIN public.programas_academicos prog ON prog.programa_id = rvoe.programa_id
           LEFT JOIN public.cierres_academicos_alumno ca ON ca.inscripcion_id = ip.inscripcion_id
           WHERE ip.inscripcion_id = $1::uuid`,
          [inscripcionId]
        );

        if (!alumnoRes.rows.length) {
          return { notFound: true };
        }

        const materiasRes = await client.query(
          `SELECT ck.kardex_id, ck.calificacion_final, ck.porcentaje_asistencia,
                  ck.estado_academico, ck.es_aprobatoria, ck.fecha_cierre_acta,
                  m.clave_materia_sep, m.nombre_materia, m.creditos, m.numero_periodo,
                  ce.codigo_ciclo, ce.nombre_ciclo,
                  gc.clave_grupo
           FROM public.calificaciones_kardex ck
           JOIN public.materias m ON m.materia_id = ck.materia_id
           JOIN public.ciclos_escolares ce ON ce.ciclo_id = ck.ciclo_id
           LEFT JOIN public.inscripciones_grupo ig ON ig.inscripcion_grupo_id = ck.inscripcion_grupo_id
           LEFT JOIN public.grupos_clase gc ON gc.grupo_id = ig.grupo_id
           WHERE ck.inscripcion_id = $1::uuid
           ORDER BY m.numero_periodo ASC, m.clave_materia_sep ASC`,
          [inscripcionId]
        );

        const docsRes = await client.query(
          `SELECT *
           FROM public.constancias_certificados
           WHERE inscripcion_id = $1::uuid
           ORDER BY fecha_emision DESC, created_at DESC`,
          [inscripcionId]
        );

        return {
          data: {
            alumno: alumnoRes.rows[0],
            materias: materiasRes.rows,
            documentos_emitidos: docsRes.rows
          }
        };
      });

      if (out.notFound) {
        return res.status(404).json({ ok: false, error: 'Inscripción no encontrada' });
      }

      res.json({ ok: true, data: out.data });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/constancias/historial/:inscripcionId');
    }
  });

  // GET /api/constancias?q=&tipo=&inscripcion_id=
  router.get('/', async (req, res) => {
    const { q = '', tipo = '', inscripcion_id = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(inscripcion_id).trim()) {
      valores.push(String(inscripcion_id).trim());
      condiciones.push(`cc.inscripcion_id = $${valores.length}::uuid`);
    }

    if (String(tipo).trim()) {
      valores.push(String(tipo).trim());
      condiciones.push(`cc.tipo_documento = $${valores.length}`);
    }

    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        cc.folio_documento ILIKE $${idx}
        OR a.matricula ILIKE $${idx}
        OR p.nombre ILIKE $${idx}
        OR p.apellido_paterno ILIKE $${idx}
      )`);
    }

    const whereClause = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT cc.*,
                  a.matricula,
                  p.nombre, p.apellido_paterno, p.apellido_materno,
                  prog.nombre_programa
           FROM public.constancias_certificados cc
           JOIN public.inscripciones_programa ip ON ip.inscripcion_id = cc.inscripcion_id
           JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
           JOIN public.personas p ON p.persona_id = a.persona_id
           LEFT JOIN public.planes_estudio pe ON pe.plan_id = ip.plan_id
           LEFT JOIN public.rvoes r ON r.rvoe_id = pe.rvoe_id
           LEFT JOIN public.programas_academicos prog ON prog.programa_id = r.programa_id
           ${whereClause}
           ORDER BY cc.fecha_emision DESC, cc.created_at DESC`,
          valores
        );
        return r;
      });
      res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/constancias');
    }
  });

  // POST /api/constancias
  router.post('/', async (req, res) => {
    const {
      inscripcion_id,
      tipo_documento = 'constancia_estudios',
      folio_documento = null,
      fecha_emision = null,
      estatus = 'emitido',
      emitido_por = null,
      observaciones = null
    } = req.body || {};

    if (!inscripcion_id) {
      return res.status(400).json({ ok: false, error: 'Falta inscripcion_id' });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const cierreRes = await client.query(
          `SELECT promedio_general, creditos_acumulados
           FROM public.cierres_academicos_alumno
           WHERE inscripcion_id = $1::uuid`,
          [inscripcion_id]
        );

        const cierre = cierreRes.rows[0] || null;
        const folioFinal = folio_documento && String(folio_documento).trim()
          ? String(folio_documento).trim()
          : generarFolio(tipo_documento);

        const { rows } = await client.query(
          `INSERT INTO public.constancias_certificados
             (inscripcion_id, tipo_documento, folio_documento, promedio_emitido, creditos_emitidos,
              fecha_emision, estatus, emitido_por, observaciones)
           VALUES ($1::uuid, $2, $3, $4::numeric, $5::numeric, COALESCE($6::date, CURRENT_DATE), $7, $8, $9)
           RETURNING *`,
          [
            inscripcion_id,
            tipo_documento,
            folioFinal,
            cierre ? cierre.promedio_general : null,
            cierre ? cierre.creditos_acumulados : null,
            fecha_emision,
            estatus,
            emitido_por,
            observaciones
          ]
        );

        return rows[0];
      });

      res.status(201).json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/constancias');
    }
  });

  // PATCH /api/constancias/:documentoId
  router.patch('/:documentoId', async (req, res) => {
    const { documentoId } = req.params;
    const { estatus, emitido_por, observaciones } = req.body || {};

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `UPDATE public.constancias_certificados
           SET estatus = COALESCE(NULLIF($1, ''), estatus),
               emitido_por = COALESCE($2, emitido_por),
               observaciones = COALESCE($3, observaciones),
               updated_at = NOW()
           WHERE documento_id = $4::uuid
           RETURNING *`,
          [estatus || null, emitido_por ?? null, observaciones ?? null, documentoId]
        );
        return rows[0] || null;
      });

      if (!row) {
        return res.status(404).json({ ok: false, error: 'Documento no encontrado' });
      }

      res.json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/constancias/:documentoId');
    }
  });

  return router;
};

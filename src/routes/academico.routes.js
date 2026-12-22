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

module.exports = function createAcademicoRouter(pool) {
  const router = express.Router();

  // ==========================================================================
  // 1. CICLOS ESCOLARES / COHORTES
  // ==========================================================================

  // GET /api/academico/ciclos?q=&activo=
  router.get('/ciclos', async (req, res) => {
    const { q = '', activo = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(codigo_ciclo ILIKE $${idx} OR nombre_ciclo ILIKE $${idx})`);
    }

    if (activo === 'true' || activo === 'false') {
      valores.push(activo === 'true');
      condiciones.push(`activo = $${valores.length}`);
    }

    const whereClause = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT * FROM public.ciclos_escolares
           ${whereClause}
           ORDER BY fecha_inicio DESC, ciclo_id DESC`,
          valores
        );
        return r;
      });
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/academico/ciclos');
    }
  });

  // POST /api/academico/ciclos
  router.post('/ciclos', async (req, res) => {
    const { codigo_ciclo, nombre_ciclo, fecha_inicio, fecha_fin, activo = true } = req.body;

    if (!codigo_ciclo || !nombre_ciclo || !fecha_inicio || !fecha_fin) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos obligatorios: codigo_ciclo, nombre_ciclo, fecha_inicio, fecha_fin'
      });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `INSERT INTO public.ciclos_escolares (codigo_ciclo, nombre_ciclo, fecha_inicio, fecha_fin, activo)
           VALUES ($1, $2, $3, $4, $5)
           RETURNING *`,
          [String(codigo_ciclo).trim(), String(nombre_ciclo).trim(), fecha_inicio, fecha_fin, Boolean(activo)]
        );
        return rows[0];
      });
      return res.status(201).json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/academico/ciclos');
    }
  });

  // PATCH /api/academico/ciclos/:cicloId
  router.patch('/ciclos/:cicloId', async (req, res) => {
    const cicloId = Number(req.params.cicloId);
    const { codigo_ciclo, nombre_ciclo, fecha_inicio, fecha_fin, activo } = req.body;

    if (!Number.isInteger(cicloId) || cicloId <= 0) {
      return res.status(400).json({ ok: false, error: 'cicloId inválido' });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `UPDATE public.ciclos_escolares
           SET codigo_ciclo = COALESCE(NULLIF($1, ''), codigo_ciclo),
               nombre_ciclo = COALESCE(NULLIF($2, ''), nombre_ciclo),
               fecha_inicio = COALESCE($3::date, fecha_inicio),
               fecha_fin = COALESCE($4::date, fecha_fin),
               activo = COALESCE($5::boolean, activo)
           WHERE ciclo_id = $6
           RETURNING *`,
          [
            codigo_ciclo != null ? String(codigo_ciclo).trim() : null,
            nombre_ciclo != null ? String(nombre_ciclo).trim() : null,
            fecha_inicio || null,
            fecha_fin || null,
            typeof activo === 'boolean' ? activo : null,
            cicloId
          ]
        );
        return rows[0] || null;
      });

      if (!row) {
        return res.status(404).json({ ok: false, error: 'Ciclo escolar no encontrado' });
      }
      return res.json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/academico/ciclos/:cicloId');
    }
  });

  // ==========================================================================
  // 2. PROGRAMAS ACADÉMICOS, RVOE Y PLANES DE ESTUDIO
  // ==========================================================================

  // GET /api/academico/programas-rvoe?q=
  router.get('/programas-rvoe', async (req, res) => {
    const { q = '' } = req.query;
    const valores = [];
    let whereClause = '';

    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      whereClause = `WHERE (
        pa.clave_interna ILIKE $1
        OR pa.nombre_programa ILIKE $1
        OR COALESCE(r.numero_acuerdo_rvoe, '') ILIKE $1
        OR COALESCE(pe.clave_plan, '') ILIKE $1
        OR COALESCE(pe.nombre_plan, '') ILIKE $1
      )`;
    }

    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT
            pa.programa_id, pa.clave_interna, pa.nombre_programa, pa.nivel_educativo,
            pa.area_conocimiento, pa.descripcion, pa.activo AS programa_activo,
            r.rvoe_id, r.numero_acuerdo_rvoe, r.fecha_otorgamiento, r.fecha_vigencia_fin,
            r.autoridad_otorgante, r.modalidad, r.campus_sede, r.clave_dgp,
            r.estatus AS estatus_rvoe, r.archivo_acuerdo_url,
            pe.plan_id, pe.clave_plan, pe.nombre_plan, pe.total_creditos_requeridos,
            pe.total_periodos, pe.tipo_periodo, pe.calificacion_minima_aprobatoria,
            pe.porcentaje_asistencia_minimo, pe.activo AS plan_activo
          FROM public.programas_academicos pa
          LEFT JOIN public.rvoes r ON r.programa_id = pa.programa_id
          LEFT JOIN public.planes_estudio pe ON pe.rvoe_id = r.rvoe_id
          ${whereClause}
          ORDER BY pa.programa_id, r.rvoe_id, pe.plan_id`,
          valores
        );
        return r;
      });
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/academico/programas-rvoe');
    }
  });

  // POST /api/academico/programas
  router.post('/programas', async (req, res) => {
    const {
      clave_interna,
      nombre_programa,
      nivel_educativo = 'Maestría',
      area_conocimiento = null,
      descripcion = null,
      activo = true
    } = req.body;

    if (!clave_interna || !nombre_programa) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos obligatorios: clave_interna, nombre_programa'
      });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `INSERT INTO public.programas_academicos (
             clave_interna, nombre_programa, nivel_educativo, area_conocimiento, descripcion, activo
           )
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING *`,
          [
            String(clave_interna).trim(),
            String(nombre_programa).trim(),
            nivel_educativo,
            area_conocimiento,
            descripcion,
            Boolean(activo)
          ]
        );
        return rows[0];
      });
      return res.status(201).json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/academico/programas');
    }
  });

  // PATCH /api/academico/programas/:programaId
  router.patch('/programas/:programaId', async (req, res) => {
    const programaId = Number(req.params.programaId);
    const { clave_interna, nombre_programa, nivel_educativo, area_conocimiento, descripcion, activo } = req.body;

    if (!Number.isInteger(programaId) || programaId <= 0) {
      return res.status(400).json({ ok: false, error: 'programaId inválido' });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `UPDATE public.programas_academicos
           SET clave_interna = COALESCE(NULLIF($1, ''), clave_interna),
               nombre_programa = COALESCE(NULLIF($2, ''), nombre_programa),
               nivel_educativo = COALESCE(NULLIF($3, ''), nivel_educativo),
               area_conocimiento = COALESCE($4, area_conocimiento),
               descripcion = COALESCE($5, descripcion),
               activo = COALESCE($6::boolean, activo),
               updated_at = NOW()
           WHERE programa_id = $7
           RETURNING *`,
          [
            clave_interna != null ? String(clave_interna).trim() : null,
            nombre_programa != null ? String(nombre_programa).trim() : null,
            nivel_educativo || null,
            area_conocimiento ?? null,
            descripcion ?? null,
            typeof activo === 'boolean' ? activo : null,
            programaId
          ]
        );
        return rows[0] || null;
      });

      if (!row) {
        return res.status(404).json({ ok: false, error: 'Programa académico no encontrado' });
      }
      return res.json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/academico/programas/:programaId');
    }
  });

  // POST /api/academico/rvoes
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

    if (!programa_id || !numero_acuerdo_rvoe || !fecha_otorgamiento || !modalidad) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos obligatorios: programa_id, numero_acuerdo_rvoe, fecha_otorgamiento, modalidad'
      });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `INSERT INTO public.rvoes (
            programa_id, numero_acuerdo_rvoe, fecha_otorgamiento, fecha_vigencia_fin,
            autoridad_otorgante, modalidad, campus_sede, clave_dgp, estatus, archivo_acuerdo_url
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
          RETURNING *`,
          [
            Number(programa_id),
            String(numero_acuerdo_rvoe).trim(),
            fecha_otorgamiento,
            fecha_vigencia_fin || null,
            autoridad_otorgante,
            modalidad,
            campus_sede,
            clave_dgp || null,
            estatus,
            archivo_acuerdo_url || null,
          ]
        );
        return rows[0];
      });
      return res.status(201).json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/academico/rvoes');
    }
  });

  // PATCH /api/academico/rvoes/:rvoeId
  router.patch('/rvoes/:rvoeId', async (req, res) => {
    const rvoeId = Number(req.params.rvoeId);
    const {
      numero_acuerdo_rvoe,
      fecha_otorgamiento,
      fecha_vigencia_fin,
      autoridad_otorgante,
      modalidad,
      campus_sede,
      clave_dgp,
      estatus,
      archivo_acuerdo_url
    } = req.body;

    if (!Number.isInteger(rvoeId) || rvoeId <= 0) {
      return res.status(400).json({ ok: false, error: 'rvoeId inválido' });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `UPDATE public.rvoes
           SET numero_acuerdo_rvoe = COALESCE(NULLIF($1, ''), numero_acuerdo_rvoe),
               fecha_otorgamiento = COALESCE($2::date, fecha_otorgamiento),
               fecha_vigencia_fin = COALESCE($3::date, fecha_vigencia_fin),
               autoridad_otorgante = COALESCE(NULLIF($4, ''), autoridad_otorgante),
               modalidad = COALESCE(NULLIF($5, ''), modalidad),
               campus_sede = COALESCE(NULLIF($6, ''), campus_sede),
               clave_dgp = COALESCE($7, clave_dgp),
               estatus = COALESCE(NULLIF($8, ''), estatus),
               archivo_acuerdo_url = COALESCE($9, archivo_acuerdo_url),
               updated_at = NOW()
           WHERE rvoe_id = $10
           RETURNING *`,
          [
            numero_acuerdo_rvoe != null ? String(numero_acuerdo_rvoe).trim() : null,
            fecha_otorgamiento || null,
            fecha_vigencia_fin || null,
            autoridad_otorgante || null,
            modalidad || null,
            campus_sede || null,
            clave_dgp ?? null,
            estatus || null,
            archivo_acuerdo_url ?? null,
            rvoeId
          ]
        );
        return rows[0] || null;
      });

      if (!row) {
        return res.status(404).json({ ok: false, error: 'Acuerdo RVOE no encontrado' });
      }
      return res.json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/academico/rvoes/:rvoeId');
    }
  });

  // POST /api/academico/planes-estudio
  router.post('/planes-estudio', async (req, res) => {
    const {
      rvoe_id = null,
      clave_plan,
      nombre_plan,
      total_creditos_requeridos,
      total_periodos,
      tipo_periodo,
      calificacion_minima_aprobatoria = 8.0,
      porcentaje_asistencia_minimo = 80.0,
      activo = true
    } = req.body;

    if (!clave_plan || !nombre_plan || total_creditos_requeridos == null || !total_periodos || !tipo_periodo) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos obligatorios del plan de estudio'
      });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `INSERT INTO public.planes_estudio (
            rvoe_id, clave_plan, nombre_plan, total_creditos_requeridos,
            total_periodos, tipo_periodo, calificacion_minima_aprobatoria,
            porcentaje_asistencia_minimo, activo
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          RETURNING *`,
          [
            rvoe_id ? Number(rvoe_id) : null,
            String(clave_plan).trim(),
            String(nombre_plan).trim(),
            Number(total_creditos_requeridos),
            Number(total_periodos),
            tipo_periodo,
            Number(calificacion_minima_aprobatoria),
            Number(porcentaje_asistencia_minimo),
            Boolean(activo)
          ]
        );
        return rows[0];
      });
      return res.status(201).json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/academico/planes-estudio');
    }
  });

  // PATCH /api/academico/planes-estudio/:planId
  router.patch('/planes-estudio/:planId', async (req, res) => {
    const planId = Number(req.params.planId);
    const {
      rvoe_id,
      clave_plan,
      nombre_plan,
      total_creditos_requeridos,
      total_periodos,
      tipo_periodo,
      calificacion_minima_aprobatoria,
      porcentaje_asistencia_minimo,
      activo
    } = req.body;

    if (!Number.isInteger(planId) || planId <= 0) {
      return res.status(400).json({ ok: false, error: 'planId inválido' });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `UPDATE public.planes_estudio
           SET rvoe_id = COALESCE($1::int, rvoe_id),
               clave_plan = COALESCE(NULLIF($2, ''), clave_plan),
               nombre_plan = COALESCE(NULLIF($3, ''), nombre_plan),
               total_creditos_requeridos = COALESCE($4::numeric, total_creditos_requeridos),
               total_periodos = COALESCE($5::int, total_periodos),
               tipo_periodo = COALESCE(NULLIF($6, ''), tipo_periodo),
               calificacion_minima_aprobatoria = COALESCE($7::numeric, calificacion_minima_aprobatoria),
               porcentaje_asistencia_minimo = COALESCE($8::numeric, porcentaje_asistencia_minimo),
               activo = COALESCE($9::boolean, activo),
               updated_at = NOW()
           WHERE plan_id = $10
           RETURNING *`,
          [
            rvoe_id !== undefined && rvoe_id !== '' ? Number(rvoe_id) : null,
            clave_plan != null ? String(clave_plan).trim() : null,
            nombre_plan != null ? String(nombre_plan).trim() : null,
            total_creditos_requeridos !== undefined && total_creditos_requeridos !== '' ? Number(total_creditos_requeridos) : null,
            total_periodos !== undefined && total_periodos !== '' ? Number(total_periodos) : null,
            tipo_periodo || null,
            calificacion_minima_aprobatoria !== undefined && calificacion_minima_aprobatoria !== '' ? Number(calificacion_minima_aprobatoria) : null,
            porcentaje_asistencia_minimo !== undefined && porcentaje_asistencia_minimo !== '' ? Number(porcentaje_asistencia_minimo) : null,
            typeof activo === 'boolean' ? activo : null,
            planId
          ]
        );
        return rows[0] || null;
      });

      if (!row) {
        return res.status(404).json({ ok: false, error: 'Plan de estudio no encontrado' });
      }
      return res.json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/academico/planes-estudio/:planId');
    }
  });

  // ==========================================================================
  // 3. MATERIAS
  // ==========================================================================

  // GET /api/academico/materias?plan_id=&q=
  router.get('/materias', async (req, res) => {
    const { plan_id = '', q = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(plan_id).trim()) {
      valores.push(Number(plan_id));
      condiciones.push(`m.plan_id = $${valores.length}`);
    }

    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(m.clave_materia_sep ILIKE $${idx} OR m.nombre_materia ILIKE $${idx})`);
    }

    const whereClause = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT m.*, pe.nombre_plan, pe.clave_plan
           FROM public.materias m
           LEFT JOIN public.planes_estudio pe ON pe.plan_id = m.plan_id
           ${whereClause}
           ORDER BY m.plan_id, m.numero_periodo, m.clave_materia_sep`,
          valores
        );
        return r;
      });
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/academico/materias');
    }
  });

  // POST /api/academico/materias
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

    if (!plan_id || !clave_materia_sep || !nombre_materia || !numero_periodo || creditos == null) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos obligatorios: plan_id, clave_materia_sep, nombre_materia, numero_periodo, creditos'
      });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `INSERT INTO public.materias (
            plan_id, clave_materia_sep, nombre_materia, numero_periodo,
            creditos, horas_docente, horas_independientes, es_optativa, materia_seriacion_id
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          RETURNING *`,
          [
            Number(plan_id),
            String(clave_materia_sep).trim(),
            String(nombre_materia).trim(),
            Number(numero_periodo),
            Number(creditos),
            Number(horas_docente || 0),
            Number(horas_independientes || 0),
            Boolean(es_optativa),
            materia_seriacion_id ? Number(materia_seriacion_id) : null,
          ]
        );
        return rows[0];
      });
      return res.status(201).json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/academico/materias');
    }
  });

  // PATCH /api/academico/materias/:materiaId
  router.patch('/materias/:materiaId', async (req, res) => {
    const materiaId = Number(req.params.materiaId);
    const {
      clave_materia_sep,
      nombre_materia,
      numero_periodo,
      creditos,
      horas_docente,
      horas_independientes,
      es_optativa,
      materia_seriacion_id
    } = req.body;

    if (!Number.isInteger(materiaId) || materiaId <= 0) {
      return res.status(400).json({ ok: false, error: 'materiaId inválido' });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `UPDATE public.materias
           SET clave_materia_sep = COALESCE(NULLIF($1, ''), clave_materia_sep),
               nombre_materia = COALESCE(NULLIF($2, ''), nombre_materia),
               numero_periodo = COALESCE($3::int, numero_periodo),
               creditos = COALESCE($4::numeric, creditos),
               horas_docente = COALESCE($5::numeric, horas_docente),
               horas_independientes = COALESCE($6::numeric, horas_independientes),
               es_optativa = COALESCE($7::boolean, es_optativa),
               materia_seriacion_id = COALESCE($8::int, materia_seriacion_id),
               updated_at = NOW()
           WHERE materia_id = $9
           RETURNING *`,
          [
            clave_materia_sep != null ? String(clave_materia_sep).trim() : null,
            nombre_materia != null ? String(nombre_materia).trim() : null,
            numero_periodo !== undefined && numero_periodo !== '' ? Number(numero_periodo) : null,
            creditos !== undefined && creditos !== '' ? Number(creditos) : null,
            horas_docente !== undefined && horas_docente !== '' ? Number(horas_docente) : null,
            horas_independientes !== undefined && horas_independientes !== '' ? Number(horas_independientes) : null,
            typeof es_optativa === 'boolean' ? es_optativa : null,
            materia_seriacion_id !== undefined && materia_seriacion_id !== '' ? Number(materia_seriacion_id) : null,
            materiaId
          ]
        );
        return rows[0] || null;
      });

      if (!row) {
        return res.status(404).json({ ok: false, error: 'Materia no encontrada' });
      }
      return res.json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/academico/materias/:materiaId');
    }
  });

  // ==========================================================================
  // 4. KÁRDEX Y CALIFICACIONES (alineado a public.calificaciones_kardex)
  // ==========================================================================

  router.post('/calificaciones', async (req, res) => {
    const {
      inscripcion_id,
      inscripcion_grupo_id = null,
      grupo_id = null,
      materia_id,
      ciclo_id = null,
      calificacion_final = null,
      porcentaje_asistencia = null,
      estado_academico = null,
      es_aprobatoria = null,
      fecha_cierre_acta = null,
      observaciones = null,
    } = req.body;

    if (!inscripcion_id || !materia_id) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos obligatorios: inscripcion_id, materia_id'
      });
    }

    try {
      const out = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        let resolvedInscripcionGrupoId = inscripcion_grupo_id;
        let resolvedCicloId = ciclo_id ? Number(ciclo_id) : null;

        if (!resolvedInscripcionGrupoId && grupo_id) {
          const igRes = await client.query(
            `SELECT inscripcion_grupo_id
             FROM public.inscripciones_grupo
             WHERE inscripcion_id = $1::uuid AND grupo_id = $2::uuid
             LIMIT 1`,
            [inscripcion_id, grupo_id]
          );
          resolvedInscripcionGrupoId = igRes.rows[0]?.inscripcion_grupo_id || null;
        }

        if (!resolvedCicloId && grupo_id) {
          const gcRes = await client.query(
            `SELECT ciclo_id FROM public.grupos_clase WHERE grupo_id = $1::uuid LIMIT 1`,
            [grupo_id]
          );
          resolvedCicloId = gcRes.rows[0]?.ciclo_id ?? null;
        }

        if (!resolvedCicloId) {
          const ipRes = await client.query(
            `SELECT ciclo_ingreso_id FROM public.inscripciones_programa WHERE inscripcion_id = $1::uuid LIMIT 1`,
            [inscripcion_id]
          );
          resolvedCicloId = ipRes.rows[0]?.ciclo_ingreso_id ?? null;
        }

        if (!resolvedInscripcionGrupoId || !resolvedCicloId) {
          return {
            status: 400,
            body: {
              ok: false,
              error: 'Se requiere inscripcion_grupo_id (o grupo_id válido) y ciclo_id para registrar en calificaciones_kardex'
            }
          };
        }

        const calNum = calificacion_final !== null && calificacion_final !== '' ? Number(calificacion_final) : null;
        const astNum = porcentaje_asistencia !== null && porcentaje_asistencia !== '' ? Number(porcentaje_asistencia) : null;
        const aprobadaBool = typeof es_aprobatoria === 'boolean'
          ? es_aprobatoria
          : (calNum != null ? calNum >= 8 : false);
        const estadoCalc = estado_academico || (calNum == null ? 'cursando' : (aprobadaBool ? 'aprobado' : 'reprobado'));

        const existing = await client.query(
          `SELECT kardex_id FROM public.calificaciones_kardex
           WHERE inscripcion_grupo_id = $1::uuid`,
          [resolvedInscripcionGrupoId]
        );

        let savedRow;
        if (existing.rows.length) {
          const upd = await client.query(
            `UPDATE public.calificaciones_kardex
             SET inscripcion_id = $1::uuid,
                 materia_id = $2::int,
                 ciclo_id = $3::int,
                 calificacion_final = COALESCE($4::numeric, calificacion_final),
                 porcentaje_asistencia = COALESCE($5::numeric, porcentaje_asistencia),
                 estado_academico = $6,
                 es_aprobatoria = $7,
                 fecha_cierre_acta = COALESCE($8::date, fecha_cierre_acta),
                 observaciones = COALESCE($9, observaciones),
                 updated_at = NOW()
             WHERE kardex_id = $10::uuid
             RETURNING *`,
            [
              inscripcion_id,
              Number(materia_id),
              Number(resolvedCicloId),
              calNum,
              astNum,
              estadoCalc,
              aprobadaBool,
              fecha_cierre_acta || null,
              observaciones,
              existing.rows[0].kardex_id
            ]
          );
          savedRow = upd.rows[0];
        } else {
          const ins = await client.query(
            `INSERT INTO public.calificaciones_kardex (
               inscripcion_grupo_id, inscripcion_id, materia_id, ciclo_id,
               calificacion_final, porcentaje_asistencia, estado_academico,
               es_aprobatoria, fecha_cierre_acta, observaciones
             )
             VALUES ($1::uuid, $2::uuid, $3::int, $4::int, $5::numeric, $6::numeric, $7, $8, $9::date, $10)
             RETURNING *`,
            [
              resolvedInscripcionGrupoId,
              inscripcion_id,
              Number(materia_id),
              Number(resolvedCicloId),
              calNum,
              astNum,
              estadoCalc,
              aprobadaBool,
              fecha_cierre_acta || null,
              observaciones
            ]
          );
          savedRow = ins.rows[0];
        }

        return { status: 200, body: { ok: true, data: savedRow } };
      });

      return res.status(out.status).json(out.body);
    } catch (err) {
      return handleTxError(res, err, 'POST /api/academico/calificaciones');
    }
  });

  router.get('/kardex/:inscripcionId', async (req, res) => {
    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT ck.*, m.clave_materia_sep, m.nombre_materia, m.creditos, m.numero_periodo
           FROM public.calificaciones_kardex ck
           JOIN public.materias m ON m.materia_id = ck.materia_id
           WHERE ck.inscripcion_id = $1::uuid
           ORDER BY m.numero_periodo, m.clave_materia_sep`,
          [req.params.inscripcionId]
        );
        return r;
      });
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/academico/kardex/:inscripcionId');
    }
  });

  // ==========================================================================
  // 5. ALUMNOS E INSCRIPCIONES (BÚSQUEDA Y EDICIÓN)
  // ==========================================================================

  // GET /api/academico/alumnos?q=&estatus=
  router.get('/alumnos', async (req, res) => {
    const { q = '', estatus = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        a.matricula ILIKE $${idx}
        OR p.nombre ILIKE $${idx}
        OR p.apellido_paterno ILIKE $${idx}
        OR COALESCE(p.apellido_materno, '') ILIKE $${idx}
        OR p.email_personal ILIKE $${idx}
        OR COALESCE(a.empresa_actual, '') ILIKE $${idx}
      )`);
    }

    if (String(estatus).trim()) {
      valores.push(String(estatus).trim());
      const idx = valores.length;
      condiciones.push(`(a.estatus_general::text = $${idx} OR ip.estatus::text = $${idx})`);
    }

    const whereClause = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT
             a.alumno_id,
             a.persona_id,
             a.matricula,
             a.estatus_general,
             a.grado_academico_previo,
             a.institucion_procedencia,
             a.empresa_actual,
             a.puesto_actual,
             p.nombre,
             p.apellido_paterno,
             p.apellido_materno,
             p.email_personal,
             p.telefono_movil,
             p.curp,
             p.hubspot_contact_id,
             ip.inscripcion_id,
             ip.plan_id,
             ip.ciclo_ingreso_id,
             ip.generacion,
             ip.estatus AS estatus_inscripcion,
             ip.fecha_inscripcion,
             pe.nombre_plan,
             pe.clave_plan,
             ce.nombre_ciclo,
             ce.codigo_ciclo
           FROM public.alumnos a
           JOIN public.personas p ON p.persona_id = a.persona_id
           LEFT JOIN LATERAL (
             SELECT *
             FROM public.inscripciones_programa ip2
             WHERE ip2.alumno_id = a.alumno_id
             ORDER BY ip2.created_at DESC NULLS LAST, ip2.inscripcion_id DESC
             LIMIT 1
           ) ip ON TRUE
           LEFT JOIN public.planes_estudio pe ON pe.plan_id = ip.plan_id
           LEFT JOIN public.ciclos_escolares ce ON ce.ciclo_id = ip.ciclo_ingreso_id
           ${whereClause}
           ORDER BY a.created_at DESC NULLS LAST, a.matricula DESC
           LIMIT 100`,
          valores
        );
        return r;
      });
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/academico/alumnos');
    }
  });

  // PATCH /api/academico/alumnos/:alumnoId
  router.patch('/alumnos/:alumnoId', async (req, res) => {
    const { alumnoId } = req.params;
    const {
      nombre,
      apellido_paterno,
      apellido_materno,
      telefono_movil,
      curp,
      matricula,
      estatus_general,
      grado_academico_previo,
      institucion_procedencia,
      empresa_actual,
      puesto_actual
    } = req.body;

    try {
      const out = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const alumnoRes = await client.query(
          `UPDATE public.alumnos
           SET matricula = COALESCE(NULLIF($1, ''), matricula),
               estatus_general = COALESCE(NULLIF($2, ''), estatus_general),
               grado_academico_previo = COALESCE($3, grado_academico_previo),
               institucion_procedencia = COALESCE($4, institucion_procedencia),
               empresa_actual = COALESCE($5, empresa_actual),
               puesto_actual = COALESCE($6, puesto_actual),
               updated_at = NOW()
           WHERE alumno_id = $7::uuid
           RETURNING *`,
          [
            matricula != null ? String(matricula).trim() : null,
            estatus_general || null,
            grado_academico_previo ?? null,
            institucion_procedencia ?? null,
            empresa_actual ?? null,
            puesto_actual ?? null,
            alumnoId
          ]
        );

        if (!alumnoRes.rows.length) {
          return { notFound: true };
        }

        const personaId = alumnoRes.rows[0].persona_id;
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
            nombre != null ? String(nombre).trim() : null,
            apellido_paterno != null ? String(apellido_paterno).trim() : null,
            apellido_materno ?? null,
            telefono_movil ?? null,
            curp ?? null,
            personaId
          ]
        );

        return { data: alumnoRes.rows[0] };
      });

      if (out.notFound) {
        return res.status(404).json({ ok: false, error: 'Alumno no encontrado' });
      }
      return res.json({ ok: true, data: out.data });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/academico/alumnos/:alumnoId');
    }
  });

  // PATCH /api/academico/inscripciones/:inscripcionId
  router.patch('/inscripciones/:inscripcionId', async (req, res) => {
    const { inscripcionId } = req.params;
    const { plan_id, ciclo_ingreso_id, generacion, estatus } = req.body;

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `UPDATE public.inscripciones_programa
           SET plan_id = COALESCE($1::int, plan_id),
               ciclo_ingreso_id = COALESCE($2::int, ciclo_ingreso_id),
               generacion = COALESCE($3, generacion),
               estatus = COALESCE(NULLIF($4, ''), estatus),
               updated_at = NOW()
           WHERE inscripcion_id = $5::uuid
           RETURNING *`,
          [
            plan_id !== undefined && plan_id !== '' ? Number(plan_id) : null,
            ciclo_ingreso_id !== undefined && ciclo_ingreso_id !== '' ? Number(ciclo_ingreso_id) : null,
            generacion ?? null,
            estatus || null,
            inscripcionId
          ]
        );
        return rows[0] || null;
      });

      if (!row) {
        return res.status(404).json({ ok: false, error: 'Inscripción no encontrada' });
      }
      return res.json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/academico/inscripciones/:inscripcionId');
    }
  });

  return router;
};

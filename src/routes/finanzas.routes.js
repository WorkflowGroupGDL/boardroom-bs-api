const express = require('express');
const {
  withTenantTransaction,
  assertValidUuid,
} = require('../middleware/tenantContext');
const {
  createAlianzaCodigosService,
  normalizarCodigoAlianza
} = require('../services/alianzaCodigos.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parseEnteroPositivo(val) {
  if (val === null || val === undefined || String(val).trim() === '') return null;
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function esUuid(val) {
  return UUID_REGEX.test(String(val || '').trim());
}

function limpiarTexto(val, maxLen = 255) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!s) return null;
  return s.slice(0, maxLen);
}

function normalizarNumero(val, fallback = 0) {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  const num = Number(val);
  return Number.isFinite(num) ? num : fallback;
}

function normalizarBooleano(val, fallback = true) {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val === 1;
  const s = String(val).trim().toLowerCase();
  if (['true', '1', 'si', 'sí', 'yes'].includes(s)) return true;
  if (['false', '0', 'no'].includes(s)) return false;
  return fallback;
}

function esTenantRestringido(req) {
  if (req?.tenantAuthMode !== 'api_key' || !req?.tenant?.franquicia_id) {
    return false;
  }
  const scopes = Array.isArray(req.tenant.scopes) ? req.tenant.scopes : [];
  return !scopes.includes('*');
}

function resolverTxContext(req, explicitFranquiciaId = null, { allowPublicRead = false } = {}) {
  if (explicitFranquiciaId) {
    return {
      tenantId: assertValidUuid(String(explicitFranquiciaId), 'franquicia_id'),
      isMatrixAdmin: false,
      failClosed: false
    };
  }

  if (req?.db && typeof req.db.runInTenantTx === 'function') {
    if (req.db.isMatrixAdmin) {
      return { tenantId: null, isMatrixAdmin: true, failClosed: false };
    }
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
    if (scopes.includes('*')) {
      return { tenantId: null, isMatrixAdmin: true, failClosed: false };
    }
    return {
      tenantId: assertValidUuid(String(req.tenant.franquicia_id), 'franquicia_id'),
      isMatrixAdmin: false,
      failClosed: false
    };
  }

  return {
    tenantId: null,
    isMatrixAdmin: allowPublicRead,
    failClosed: !allowPublicRead
  };
}

function calcularDescuentoBeca({ montoBruto, tipoDescuento, valorDescuento }) {
  const bruto = Math.max(0, Number(montoBruto || 0));
  const valor = Math.max(0, Number(valorDescuento || 0));
  if (tipoDescuento === 'monto_fijo') {
    return Number(Math.min(bruto, valor).toFixed(2));
  }
  const pct = Math.min(100, valor);
  return Number(((bruto * pct) / 100).toFixed(2));
}

function generarFolioRecibo() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const rnd = Math.floor(1000 + Math.random() * 9000);
  return `REC-BBS-${y}${m}${d}-${rnd}`;
}

function generarFolioConvenio() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const rnd = Math.floor(1000 + Math.random() * 9000);
  return `CONV-BBS-${y}${m}${d}-${rnd}`;
}

module.exports = function createFinanzasRouter(pool) {
  const router = express.Router();
  const alianzaService = createAlianzaCodigosService(pool);

  async function registrarBitacora(client, { accion, entidad, registroId, usuarioActor, detalle }) {
    try {
      await client.query(
        `INSERT INTO public.bitacora_auditoria_ce (
           modulo, accion, entidad, registro_id, usuario_actor, detalle_json
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [
          'finanzas',
          accion,
          entidad,
          registroId ? String(registroId) : null,
          limpiarTexto(usuarioActor, 140) || 'control_escolar',
          JSON.stringify(detalle || {})
        ]
      );
    } catch (_err) {
      // No bloquear la operación financiera si la bitácora no está disponible
    }
  }

  async function resolverAtribucionReferido(client, {
    inscripcionId = null,
    alumnoId = null,
    personaId = null,
    correoProspecto = null,
    codigoReferido = null
  }) {
    const res = await client.query(
      `SELECT ar.*,
              al.aliado_id AS cat_aliado_id,
              al.nombre_aliado,
              al.codigo_referido AS cat_codigo,
              al.tipo_comision,
              al.valor_comision,
              al.base_calculo,
              al.dias_garantia,
              al.moneda AS moneda_aliado
       FROM public.atribuciones_referido ar
       LEFT JOIN public.aliados_comerciales al ON al.aliado_id = ar.aliado_id
       WHERE (
         ($1::uuid IS NOT NULL AND ar.inscripcion_id = $1::uuid)
         OR ($2::uuid IS NOT NULL AND ar.alumno_id = $2::uuid)
         OR ($3::uuid IS NOT NULL AND (ar.persona_id = $3::uuid OR ar.prospecto_id = $3::uuid))
         OR ($4::text IS NOT NULL AND LOWER(ar.correo_prospecto) = LOWER($4))
         OR ($5::text IS NOT NULL AND UPPER(ar.codigo_referido) = UPPER($5))
       )
       ORDER BY ar.es_ultima_atribucion DESC, ar.atribuido_at DESC NULLS LAST, ar.created_at DESC
       LIMIT 1`,
      [inscripcionId, alumnoId, personaId, correoProspecto, codigoReferido]
    );

    if (res.rows.length) {
      return res.rows[0];
    }

    if (codigoReferido) {
      const aliRes = await client.query(
        `SELECT aliado_id, nombre_aliado, codigo_referido, tipo_comision, valor_comision, base_calculo, dias_garantia, moneda
         FROM public.aliados_comerciales
         WHERE UPPER(codigo_referido) = UPPER($1)
            OR (LOWER($1) = 'trantiaxbbs' AND UPPER(codigo_referido) = 'TRANTIA-BBS')
         LIMIT 1`,
        [codigoReferido]
      );
      if (aliRes.rows.length) {
        const ali = aliRes.rows[0];
        return {
          atribucion_id: null,
          aliado_id: ali.aliado_id,
          cat_aliado_id: ali.aliado_id,
          nombre_aliado: ali.nombre_aliado,
          codigo_referido: ali.codigo_referido,
          cat_codigo: ali.codigo_referido,
          tipo_comision: ali.tipo_comision,
          valor_comision: ali.valor_comision,
          base_calculo: ali.base_calculo,
          dias_garantia: ali.dias_garantia,
          moneda_aliado: ali.moneda,
          alumno_id: alumnoId,
          inscripcion_id: inscripcionId
        };
      }
    }

    return null;
  }

  async function devengarComisionPorPago(client, {
    pagoId,
    cargoId = null,
    inscripcionId = null,
    alumnoId = null,
    personaId = null,
    correoProspecto = null,
    codigoReferido = null,
    montoBruto = 0,
    montoNeto = 0,
    montoPagado = 0,
    moneda = 'MXN',
    tipoPago = 'colegiatura',
    notas = null
  }) {
    const atr = await resolverAtribucionReferido(client, {
      inscripcionId,
      alumnoId,
      personaId,
      correoProspecto,
      codigoReferido
    });

    if (!atr) return null;

    const aliadoId = atr.cat_aliado_id || atr.aliado_id;
    if (!aliadoId) return null;

    const baseCalculo = atr.base_calculo || 'monto_neto';
    const bruto = Number(montoBruto ?? montoNeto ?? montoPagado ?? 0);
    const neto = Number(montoNeto ?? bruto ?? 0);
    const pagado = Number(montoPagado ?? neto ?? 0);

    const montoBase = baseCalculo === 'monto_bruto'
      ? bruto
      : baseCalculo === 'monto_pagado'
        ? pagado
        : neto;

    const tipoComision = atr.tipo_comision || 'porcentaje';
    const valorComision = Number(atr.valor_comision || 0);
    const montoComision = tipoComision === 'monto_fijo'
      ? Number(Math.min(Math.max(0, montoBase), Math.max(0, valorComision)).toFixed(2))
      : Number(((Math.max(0, montoBase) * Math.max(0, valorComision)) / 100).toFixed(2));

    const diasGarantia = Math.max(0, Number(atr.dias_garantia || 0));
    const disponibleDesde = new Date(Date.now() + diasGarantia * 24 * 60 * 60 * 1000).toISOString();

    const { rows } = await client.query(
      `INSERT INTO public.comisiones_aliado (
         aliado_id, atribucion_id, alumno_id, inscripcion_id, cargo_id, pago_id,
         codigo_referido, tipo_pago, base_calculo,
         monto_bruto, monto_neto, monto_pagado, monto_base,
         tipo_comision, valor_comision, monto_comision,
         moneda, estatus, disponible_desde, notas
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid,
         $7, $8, $9,
         $10::numeric, $11::numeric, $12::numeric, $13::numeric,
         $14, $15::numeric, $16::numeric,
         $17, 'pendiente', $18::timestamptz, $19
       )
       RETURNING *`,
      [
        aliadoId,
        atr.atribucion_id || null,
        atr.alumno_id || alumnoId || null,
        atr.inscripcion_id || inscripcionId || null,
        cargoId || null,
        pagoId || null,
        atr.cat_codigo || atr.codigo_referido || codigoReferido,
        tipoPago,
        baseCalculo,
        bruto,
        neto,
        pagado,
        montoBase,
        tipoComision,
        valorComision,
        montoComision,
        atr.moneda_aliado || moneda || 'MXN',
        disponibleDesde,
        notas
      ]
    );

    if (atr.atribucion_id) {
      await client.query(
        `UPDATE public.atribuciones_referido
         SET estatus_atribucion = 'convertido',
             convertido_at = COALESCE(convertido_at, NOW()),
             updated_at = NOW()
         WHERE atribucion_id = $1::uuid`,
        [atr.atribucion_id]
      );
    }

    return {
      comision: rows[0],
      codigo_canonico: atr.cat_codigo || atr.codigo_referido || codigoReferido,
      programa_codigo: atr.programa_codigo || null
    };
  }

  // ==========================================================================
  // 1. RESUMEN / TABLERO FINANCIERO
  // ==========================================================================

  router.get('/resumen', async (req, res) => {
    const txCtx = resolverTxContext(req);
    try {
      const data = await withTenantTransaction(pool, txCtx, async (client) => {
        const [cargosRes, pagosRes, becasRes, conveniosRes, morososRes] = await Promise.all([
          client.query(`
            SELECT
              COUNT(*)::int AS total_cargos,
              COALESCE(SUM(monto_bruto), 0)::numeric(12,2) AS total_bruto,
              COALESCE(SUM(descuento_beca), 0)::numeric(12,2) AS total_becas,
              COALESCE(SUM(recargos), 0)::numeric(12,2) AS total_recargos,
              COALESCE(SUM(monto_neto), 0)::numeric(12,2) AS total_neto,
              COALESCE(SUM(saldo_pendiente) FILTER (WHERE estatus <> 'cancelado'), 0)::numeric(12,2) AS cartera_por_cobrar,
              COALESCE(SUM(saldo_pendiente) FILTER (WHERE estatus = 'vencido'), 0)::numeric(12,2) AS cartera_vencida
            FROM public.cargos_alumno
          `),
          client.query(`
            SELECT
              COUNT(*) FILTER (WHERE estatus = 'aplicado')::int AS total_pagos_aplicados,
              COALESCE(SUM(monto_pagado) FILTER (WHERE estatus = 'aplicado'), 0)::numeric(12,2) AS total_recaudado
            FROM public.pagos_alumno
          `),
          client.query(`
            SELECT
              COUNT(*)::int AS total_becas_catalogo,
              COUNT(*) FILTER (WHERE activo = TRUE)::int AS becas_activas
            FROM public.becas_apoyos
          `),
          client.query(`
            SELECT
              COUNT(*)::int AS total_convenios,
              COUNT(*) FILTER (WHERE estatus = 'activo')::int AS convenios_activos,
              COALESCE(SUM(saldo_pendiente) FILTER (WHERE estatus = 'activo'), 0)::numeric(12,2) AS saldo_en_convenio
            FROM public.convenios_pago_alumno
          `),
          client.query(`
            SELECT COUNT(DISTINCT inscripcion_id)::int AS alumnos_en_adeudo
            FROM public.cargos_alumno
            WHERE saldo_pendiente > 0 AND estatus <> 'cancelado'
          `)
        ]);

        return {
          ...cargosRes.rows[0],
          ...pagosRes.rows[0],
          ...becasRes.rows[0],
          ...conveniosRes.rows[0],
          ...morososRes.rows[0]
        };
      });

      return res.json({ ok: true, data });
    } catch (err) {
      console.error('Error en GET /api/finanzas/resumen:', err);
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS multi-tenant' });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  // ==========================================================================
  // 2. CONCEPTOS DE COBRO
  // ==========================================================================

  router.get('/conceptos', async (req, res) => {
    const txCtx = resolverTxContext(req, null, { allowPublicRead: true });
    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `SELECT * FROM public.conceptos_cobro ORDER BY activo DESC, nombre_concepto ASC`
        );
        return result.rows;
      });
      return res.json({ ok: true, data: rows });
    } catch (err) {
      console.error('Error en GET /api/finanzas/conceptos:', err);
      return res.status(500).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  router.post('/conceptos', async (req, res) => {
    const body = req.body || {};
    const claveConcepto = limpiarTexto(body.clave_concepto, 50);
    const nombreConcepto = limpiarTexto(body.nombre_concepto, 160);

    if (!claveConcepto || !nombreConcepto) {
      return res.status(400).json({
        ok: false,
        error: 'clave_concepto y nombre_concepto son obligatorios'
      });
    }

    const tipoConcepto = limpiarTexto(body.tipo_concepto, 40) || 'colegiatura';
    const montoBase = Math.max(0, normalizarNumero(body.monto_base, 0));
    const moneda = (limpiarTexto(body.moneda, 10) || 'MXN').toUpperCase();
    const aplicaBeca = normalizarBooleano(body.aplica_beca, true);
    const activo = normalizarBooleano(body.activo, true);
    const txCtx = resolverTxContext(req);

    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `INSERT INTO public.conceptos_cobro (
             clave_concepto, nombre_concepto, tipo_concepto, monto_base, moneda, aplica_beca, activo
           )
           VALUES ($1, $2, $3, $4::numeric, $5, $6, $7)
           RETURNING *`,
          [claveConcepto.toUpperCase(), nombreConcepto, tipoConcepto, montoBase, moneda, aplicaBeca, activo]
        );
        return result.rows;
      });
      return res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ ok: false, error: 'Ya existe un concepto con esa clave_concepto' });
      }
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS multi-tenant' });
      }
      console.error('Error en POST /api/finanzas/conceptos:', err);
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  // ==========================================================================
  // 3. BECAS Y APOYOS
  // ==========================================================================

  router.get('/becas', async (req, res) => {
    const txCtx = resolverTxContext(req, null, { allowPublicRead: true });
    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `SELECT b.*,
                  COALESCE(a.total_asignaciones, 0)::int AS total_asignaciones
           FROM public.becas_apoyos b
           LEFT JOIN (
             SELECT beca_id, COUNT(*) AS total_asignaciones
             FROM public.becas_alumno
             GROUP BY beca_id
           ) a ON a.beca_id = b.beca_id
           ORDER BY b.activo DESC NULLS LAST, b.nombre_beca ASC`
        );
        return result.rows;
      });
      return res.json({ ok: true, data: rows });
    } catch (err) {
      console.error('Error en GET /api/finanzas/becas:', err);
      return res.status(500).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  router.post('/becas', async (req, res) => {
    const body = req.body || {};
    const claveBeca = limpiarTexto(body.clave_beca, 50);
    const nombreBeca = limpiarTexto(body.nombre_beca, 160);

    if (!claveBeca || !nombreBeca) {
      return res.status(400).json({
        ok: false,
        error: 'clave_beca y nombre_beca son obligatorios'
      });
    }

    const tipoDescuento = body.tipo_descuento === 'monto_fijo' ? 'monto_fijo' : 'porcentaje';
    const valorDescuento = Math.max(0, normalizarNumero(body.valor_descuento, 0));
    const promedioMinimo = body.promedio_minimo !== undefined && String(body.promedio_minimo).trim() !== ''
      ? normalizarNumero(body.promedio_minimo, null)
      : null;
    const activo = normalizarBooleano(body.activo ?? body.activa, true);
    const txCtx = resolverTxContext(req);

    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `INSERT INTO public.becas_apoyos (
             clave_beca, nombre_beca, tipo_descuento, valor_descuento, promedio_minimo, activo
           )
           VALUES ($1, $2, $3, $4::numeric, $5::numeric, $6)
           RETURNING *`,
          [claveBeca.toUpperCase(), nombreBeca, tipoDescuento, valorDescuento, promedioMinimo, activo]
        );
        return result.rows;
      });
      return res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ ok: false, error: 'Ya existe una beca con esa clave_beca' });
      }
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS multi-tenant' });
      }
      console.error('Error en POST /api/finanzas/becas:', err);
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  router.post('/becas/asignar', async (req, res) => {
    const body = req.body || {};
    const inscripcionId = esUuid(body.inscripcion_id) ? String(body.inscripcion_id).trim() : null;
    const becaId = esUuid(body.beca_id) ? String(body.beca_id).trim() : null;
    const cicloId = esUuid(body.ciclo_id) ? String(body.ciclo_id).trim() : null;
    const recalcularCargos = normalizarBooleano(body.recalcular_cargos, true);

    if (!inscripcionId || !becaId) {
      return res.status(400).json({
        ok: false,
        error: 'inscripcion_id y beca_id válidos son obligatorios'
      });
    }

    const txCtx = resolverTxContext(req);

    try {
      const resultado = await withTenantTransaction(pool, txCtx, async (client) => {
        const insRes = await client.query(
          `SELECT inscripcion_id FROM public.inscripciones_programa WHERE inscripcion_id = $1::uuid`,
          [inscripcionId]
        );
        if (!insRes.rows.length) {
          const err = new Error('Inscripción no encontrada');
          err.statusCode = 404;
          throw err;
        }

        const becaRes = await client.query(
          `SELECT * FROM public.becas_apoyos WHERE beca_id = $1::uuid`,
          [becaId]
        );
        if (!becaRes.rows.length) {
          const err = new Error('Beca no encontrada');
          err.statusCode = 404;
          throw err;
        }
        const beca = becaRes.rows[0];

        const porcentajeAutorizado = body.porcentaje_autorizado !== undefined && String(body.porcentaje_autorizado).trim() !== ''
          ? Math.max(0, Math.min(100, normalizarNumero(body.porcentaje_autorizado, 0)))
          : (beca.tipo_descuento === 'porcentaje' ? Number(beca.valor_descuento || 0) : 0);

        const montoAutorizado = body.monto_autorizado !== undefined && String(body.monto_autorizado).trim() !== ''
          ? Math.max(0, normalizarNumero(body.monto_autorizado, 0))
          : (beca.tipo_descuento === 'monto_fijo' ? Number(beca.valor_descuento || 0) : 0);

        const { rows } = await client.query(
          `INSERT INTO public.becas_alumno (
             inscripcion_id, beca_id, ciclo_id, porcentaje_autorizado, monto_autorizado,
             estatus, fecha_asignacion, observaciones
           )
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4::numeric, $5::numeric, 'activa', CURRENT_DATE, $6)
           RETURNING *`,
          [
            inscripcionId,
            becaId,
            cicloId,
            porcentajeAutorizado,
            montoAutorizado,
            limpiarTexto(body.observaciones, 500)
          ]
        );

        let cargosActualizados = 0;
        if (recalcularCargos) {
          const cargosRes = await client.query(
            `SELECT c.cargo_id, c.monto_bruto, c.recargos, c.monto_pagado,
                    COALESCE(cc.aplica_beca, TRUE) AS aplica_beca
             FROM public.cargos_alumno c
             LEFT JOIN public.conceptos_cobro cc ON cc.concepto_id = c.concepto_id
             WHERE c.inscripcion_id = $1::uuid
               AND c.estatus <> 'cancelado'`,
            [inscripcionId]
          );

          for (const cargo of cargosRes.rows) {
            if (!cargo.aplica_beca) continue;
            const bruto = Number(cargo.monto_bruto || 0);
            const recargos = Number(cargo.recargos || 0);
            const pagado = Number(cargo.monto_pagado || 0);

            const desc = beca.tipo_descuento === 'monto_fijo'
              ? calcularDescuentoBeca({ montoBruto: bruto, tipoDescuento: 'monto_fijo', valorDescuento: montoAutorizado || beca.valor_descuento })
              : calcularDescuentoBeca({ montoBruto: bruto, tipoDescuento: 'porcentaje', valorDescuento: porcentajeAutorizado || beca.valor_descuento });

            const neto = Number(Math.max(0, bruto - desc + recargos).toFixed(2));
            const saldo = Number(Math.max(0, neto - pagado).toFixed(2));
            const nuevoEstatus = saldo <= 0 ? 'pagado' : (pagado > 0 ? 'parcial' : 'pendiente');

            await client.query(
              `UPDATE public.cargos_alumno
               SET descuento_beca = $1::numeric,
                   monto_neto = $2::numeric,
                   saldo_pendiente = $3::numeric,
                   estatus = $4,
                   updated_at = NOW()
               WHERE cargo_id = $5::uuid`,
              [desc, neto, saldo, nuevoEstatus, cargo.cargo_id]
            );
            cargosActualizados += 1;
          }
        }

        await registrarBitacora(client, {
          accion: 'asignar_beca',
          entidad: 'becas_alumno',
          registroId: rows[0].beca_alumno_id,
          usuarioActor: body.usuario_actor,
          detalle: { inscripcion_id: inscripcionId, beca_id: becaId, cargos_actualizados: cargosActualizados }
        });

        return { data: rows[0], cargos_actualizados: cargosActualizados };
      });

      return res.status(201).json({
        ok: true,
        data: resultado.data,
        cargos_actualizados: resultado.cargos_actualizados
      });
    } catch (err) {
      console.error('Error en POST /api/finanzas/becas/asignar:', err);
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS multi-tenant' });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  // ==========================================================================
  // 4. CARGOS / COLEGIATURAS Y ESTADO DE CUENTA
  // ==========================================================================

  router.get('/cargos', async (req, res) => {
    const { inscripcion_id = '', estatus = '', solo_adeudo = '', q = '' } = req.query || {};
    const condiciones = [];
    const valores = [];

    if (esTenantRestringido(req)) {
      valores.push(req.tenant.franquicia_id);
      condiciones.push(`p.franquicia_id = $${valores.length}::uuid`);
    }

    if (esUuid(inscripcion_id)) {
      valores.push(String(inscripcion_id).trim());
      condiciones.push(`c.inscripcion_id = $${valores.length}::uuid`);
    }

    if (limpiarTexto(estatus, 40)) {
      valores.push(limpiarTexto(estatus, 40));
      condiciones.push(`c.estatus = $${valores.length}`);
    }

    if (String(solo_adeudo).toLowerCase() === 'true' || String(solo_adeudo) === '1') {
      condiciones.push(`c.saldo_pendiente > 0 AND c.estatus <> 'cancelado'`);
    }

    if (limpiarTexto(q, 120)) {
      valores.push(`%${limpiarTexto(q, 120)}%`);
      const idx = valores.length;
      condiciones.push(`(
        COALESCE(c.descripcion_cargo, '') ILIKE $${idx}
        OR COALESCE(c.periodo_referencia, '') ILIKE $${idx}
        OR COALESCE(p.nombre, '') ILIKE $${idx}
        OR COALESCE(p.apellido_paterno, '') ILIKE $${idx}
        OR COALESCE(p.email_personal, '') ILIKE $${idx}
        OR COALESCE(a.matricula, '') ILIKE $${idx}
      )`);
    }

    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
    const txCtx = resolverTxContext(req);

    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `SELECT
             c.*,
             cc.clave_concepto,
             cc.nombre_concepto,
             cc.moneda,
             a.alumno_id,
             a.matricula,
             p.persona_id,
             p.nombre,
             p.apellido_paterno,
             p.apellido_materno,
             p.email_personal,
             pe.nombre_plan
           FROM public.cargos_alumno c
           LEFT JOIN public.conceptos_cobro cc ON cc.concepto_id = c.concepto_id
           LEFT JOIN public.inscripciones_programa ip ON ip.inscripcion_id = c.inscripcion_id
           LEFT JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
           LEFT JOIN public.personas p ON p.persona_id = a.persona_id
           LEFT JOIN public.planes_estudio pe ON pe.plan_id = ip.plan_id
           ${where}
           ORDER BY c.fecha_vencimiento ASC NULLS LAST, c.created_at DESC`,
          valores
        );
        return result.rows;
      });

      return res.json({ ok: true, data: rows });
    } catch (err) {
      console.error('Error en GET /api/finanzas/cargos:', err);
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS multi-tenant' });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  router.post('/cargos', async (req, res) => {
    const body = req.body || {};
    const inscripcionId = esUuid(body.inscripcion_id) ? String(body.inscripcion_id).trim() : null;
    const conceptoId = parseEnteroPositivo(body.concepto_id);
    const cicloId = parseEnteroPositivo(body.ciclo_id ?? body.ciclo_ingreso_id);

    if (!inscripcionId) {
      return res.status(400).json({ ok: false, error: 'inscripcion_id válido es obligatorio' });
    }

    const txCtx = resolverTxContext(req);

    try {
      const cargoCreado = await withTenantTransaction(pool, txCtx, async (client) => {
        const insRes = await client.query(
          `SELECT inscripcion_id FROM public.inscripciones_programa WHERE inscripcion_id = $1::uuid`,
          [inscripcionId]
        );
        if (!insRes.rows.length) {
          const err = new Error('Inscripción no encontrada');
          err.statusCode = 404;
          throw err;
        }

        let concepto = null;
        if (conceptoId !== null) {
          const cRes = await client.query(
            `SELECT * FROM public.conceptos_cobro WHERE concepto_id = $1::int`,
            [conceptoId]
          );
          if (!cRes.rows.length) {
            const err = new Error('Concepto de cobro no encontrado');
            err.statusCode = 404;
            throw err;
          }
          concepto = cRes.rows[0];
        }

        const montoBruto = body.monto_bruto !== undefined && String(body.monto_bruto).trim() !== ''
          ? Math.max(0, normalizarNumero(body.monto_bruto, 0))
          : Number(concepto?.monto_base || 0);

        const recargos = Math.max(0, normalizarNumero(body.recargos, 0));

        let descuentoBeca = body.descuento_beca !== undefined && String(body.descuento_beca).trim() !== ''
          ? Math.max(0, normalizarNumero(body.descuento_beca, 0))
          : 0;

        if (descuentoBeca === 0 && (concepto ? concepto.aplica_beca !== false : true)) {
          const becaActivaRes = await client.query(
            `SELECT ba.*, b.tipo_descuento, b.valor_descuento
             FROM public.becas_alumno ba
             JOIN public.becas_apoyos b ON b.beca_id = ba.beca_id
             WHERE ba.inscripcion_id = $1::uuid
               AND ba.estatus = 'activa'
             ORDER BY ba.created_at DESC
             LIMIT 1`,
            [inscripcionId]
          );

          if (becaActivaRes.rows.length) {
            const ba = becaActivaRes.rows[0];
            descuentoBeca = ba.tipo_descuento === 'monto_fijo'
              ? calcularDescuentoBeca({
                  montoBruto,
                  tipoDescuento: 'monto_fijo',
                  valorDescuento: ba.monto_autorizado || ba.valor_descuento
                })
              : calcularDescuentoBeca({
                  montoBruto,
                  tipoDescuento: 'porcentaje',
                  valorDescuento: ba.porcentaje_autorizado || ba.valor_descuento
                });
          }
        }

        const montoNeto = Number(Math.max(0, montoBruto - descuentoBeca + recargos).toFixed(2));
        const saldoPendiente = montoNeto;
        const descripcionCargo = limpiarTexto(body.descripcion_cargo, 220)
          || concepto?.nombre_concepto
          || 'Cargo académico';
        const periodoReferencia = limpiarTexto(body.periodo_referencia, 80);
        const fechaVencimiento = limpiarTexto(body.fecha_vencimiento, 30);

        const { rows } = await client.query(
          `INSERT INTO public.cargos_alumno (
             inscripcion_id, concepto_id, ciclo_id, descripcion_cargo, periodo_referencia,
             monto_bruto, descuento_beca, recargos, monto_neto, monto_pagado, saldo_pendiente,
             fecha_vencimiento, estatus
           )
           VALUES (
             $1::uuid, $2::int, $3::int, $4, $5,
             $6::numeric, $7::numeric, $8::numeric, $9::numeric, 0, $10::numeric,
             COALESCE($11::date, CURRENT_DATE + INTERVAL '15 days'),
             CASE WHEN $10::numeric <= 0 THEN 'pagado' ELSE 'pendiente' END
           )
           RETURNING *`,
          [
            inscripcionId,
            conceptoId,
            cicloId,
            descripcionCargo,
            periodoReferencia,
            montoBruto,
            descuentoBeca,
            recargos,
            montoNeto,
            saldoPendiente,
            fechaVencimiento
          ]
        );

        await registrarBitacora(client, {
          accion: 'crear_cargo',
          entidad: 'cargos_alumno',
          registroId: rows[0].cargo_id,
          usuarioActor: body.usuario_actor,
          detalle: { inscripcion_id: inscripcionId, monto_neto: montoNeto }
        });

        return rows[0];
      });

      return res.status(201).json({ ok: true, data: cargoCreado });
    } catch (err) {
      console.error('Error en POST /api/finanzas/cargos:', err);
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS multi-tenant' });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  router.get('/estado-cuenta/:inscripcionId', async (req, res) => {
    const { inscripcionId } = req.params;
    if (!esUuid(inscripcionId)) {
      return res.status(400).json({ ok: false, error: 'inscripcionId inválido' });
    }

    const txCtx = resolverTxContext(req);
    const idLimpio = String(inscripcionId).trim();

    try {
      const payload = await withTenantTransaction(pool, txCtx, async (client) => {
        const insRes = await client.query(
          `SELECT ip.*,
                  a.matricula,
                  p.persona_id,
                  p.nombre,
                  p.apellido_paterno,
                  p.apellido_materno,
                  p.email_personal,
                  pe.nombre_plan,
                  pe.clave_plan
           FROM public.inscripciones_programa ip
           LEFT JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
           LEFT JOIN public.personas p ON p.persona_id = a.persona_id
           LEFT JOIN public.planes_estudio pe ON pe.plan_id = ip.plan_id
           WHERE ip.inscripcion_id = $1::uuid`,
          [idLimpio]
        );

        if (!insRes.rows.length) {
          return null;
        }

        const [cargosRes, pagosRes, becasRes, conveniosRes] = await Promise.all([
          client.query(
            `SELECT c.*, cc.clave_concepto, cc.nombre_concepto
             FROM public.cargos_alumno c
             LEFT JOIN public.conceptos_cobro cc ON cc.concepto_id = c.concepto_id
             WHERE c.inscripcion_id = $1::uuid
             ORDER BY c.fecha_vencimiento ASC NULLS LAST, c.created_at ASC`,
            [idLimpio]
          ),
          client.query(
            `SELECT p.*, c.descripcion_cargo
             FROM public.pagos_alumno p
             LEFT JOIN public.cargos_alumno c ON c.cargo_id = p.cargo_id
             WHERE p.inscripcion_id = $1::uuid
             ORDER BY p.fecha_pago DESC, p.created_at DESC`,
            [idLimpio]
          ),
          client.query(
            `SELECT ba.*, b.clave_beca, b.nombre_beca, b.tipo_descuento, b.valor_descuento
             FROM public.becas_alumno ba
             LEFT JOIN public.becas_apoyos b ON b.beca_id = ba.beca_id
             WHERE ba.inscripcion_id = $1::uuid
             ORDER BY ba.created_at DESC`,
            [idLimpio]
          ),
          client.query(
            `SELECT *
             FROM public.convenios_pago_alumno
             WHERE inscripcion_id = $1::uuid
             ORDER BY created_at DESC`,
            [idLimpio]
          )
        ]);

        const cargos = cargosRes.rows;
        const pagos = pagosRes.rows.filter((p) => p.estatus === 'aplicado');

        const totalBruto = Number(cargos.reduce((acc, c) => acc + Number(c.monto_bruto || 0), 0).toFixed(2));
        const totalDescuentos = Number(cargos.reduce((acc, c) => acc + Number(c.descuento_beca || 0), 0).toFixed(2));
        const totalRecargos = Number(cargos.reduce((acc, c) => acc + Number(c.recargos || 0), 0).toFixed(2));
        const totalNeto = Number(cargos.reduce((acc, c) => acc + Number(c.monto_neto || 0), 0).toFixed(2));
        const totalPagado = Number(pagos.reduce((acc, p) => acc + Number(p.monto_pagado || 0), 0).toFixed(2));
        const saldoPendiente = Number(
          cargos
            .filter((c) => c.estatus !== 'cancelado')
            .reduce((acc, c) => acc + Number(c.saldo_pendiente || 0), 0)
            .toFixed(2)
        );

        return {
          inscripcion: insRes.rows[0],
          resumen: {
            total_bruto: totalBruto,
            total_descuentos: totalDescuentos,
            total_recargos: totalRecargos,
            total_neto: totalNeto,
            total_pagado: totalPagado,
            saldo_pendiente: saldoPendiente
          },
          cargos,
          pagos: pagosRes.rows,
          becas: becasRes.rows,
          convenios: conveniosRes.rows
        };
      });

      if (!payload) {
        return res.status(404).json({ ok: false, error: 'Inscripción no encontrada' });
      }

      return res.json({ ok: true, data: payload });
    } catch (err) {
      console.error('Error en GET /api/finanzas/estado-cuenta/:inscripcionId:', err);
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS multi-tenant' });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  // ==========================================================================
  // 5. REGISTRO DE PAGOS Y DEVENGAMIENTO DE COMISIONES DE ALIADOS
  // ==========================================================================

  router.get('/pagos', async (req, res) => {
    const { inscripcion_id = '', metodo_pago = '', q = '' } = req.query || {};
    const condiciones = [];
    const valores = [];

    if (esTenantRestringido(req)) {
      valores.push(req.tenant.franquicia_id);
      condiciones.push(`p.franquicia_id = $${valores.length}::uuid`);
    }

    if (esUuid(inscripcion_id)) {
      valores.push(String(inscripcion_id).trim());
      condiciones.push(`pg.inscripcion_id = $${valores.length}::uuid`);
    }

    if (limpiarTexto(metodo_pago, 40)) {
      valores.push(limpiarTexto(metodo_pago, 40));
      condiciones.push(`pg.metodo_pago = $${valores.length}`);
    }

    if (limpiarTexto(q, 120)) {
      valores.push(`%${limpiarTexto(q, 120)}%`);
      const idx = valores.length;
      condiciones.push(`(
        COALESCE(pg.folio_recibo, '') ILIKE $${idx}
        OR COALESCE(pg.referencia_pago, '') ILIKE $${idx}
        OR COALESCE(p.nombre, '') ILIKE $${idx}
        OR COALESCE(p.apellido_paterno, '') ILIKE $${idx}
        OR COALESCE(p.email_personal, '') ILIKE $${idx}
        OR COALESCE(a.matricula, '') ILIKE $${idx}
      )`);
    }

    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
    const txCtx = resolverTxContext(req);

    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `SELECT
             pg.*,
             c.descripcion_cargo,
             a.alumno_id,
             a.matricula,
             p.persona_id,
             p.nombre,
             p.apellido_paterno,
             p.apellido_materno,
             p.email_personal,
             pe.nombre_plan
           FROM public.pagos_alumno pg
           LEFT JOIN public.cargos_alumno c ON c.cargo_id = pg.cargo_id
           LEFT JOIN public.inscripciones_programa ip ON ip.inscripcion_id = pg.inscripcion_id
           LEFT JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
           LEFT JOIN public.personas p ON p.persona_id = a.persona_id
           LEFT JOIN public.planes_estudio pe ON pe.plan_id = ip.plan_id
           ${where}
           ORDER BY pg.fecha_pago DESC, pg.created_at DESC`,
          valores
        );
        return result.rows;
      });

      return res.json({ ok: true, data: rows });
    } catch (err) {
      console.error('Error en GET /api/finanzas/pagos:', err);
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS multi-tenant' });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  router.post('/pagos', async (req, res) => {
    const body = req.body || {};
    const inscripcionId = esUuid(body.inscripcion_id) ? String(body.inscripcion_id).trim() : null;
    const cargoId = esUuid(body.cargo_id) ? String(body.cargo_id).trim() : null;
    const montoPagado = normalizarNumero(body.monto_pagado, 0);

    if (!inscripcionId || montoPagado <= 0) {
      return res.status(400).json({
        ok: false,
        error: 'inscripcion_id válido y monto_pagado mayor a 0 son obligatorios'
      });
    }

    const metodoPago = limpiarTexto(body.metodo_pago, 50) || 'transferencia';
    const referenciaPago = limpiarTexto(body.referencia_pago, 140);
    const fechaPago = limpiarTexto(body.fecha_pago, 30);
    const registradoPor = limpiarTexto(body.registrado_por || body.usuario_actor, 140) || 'control_escolar';
    const observaciones = limpiarTexto(body.observaciones, 600);
    const codigoReferido = limpiarTexto(body.codigo_referido || body.utm_source, 100);
    const emitirEventoAlianza = normalizarBooleano(body.emitir_evento_alianza, true);
    const txCtx = resolverTxContext(req);

    let resultadoComision = null;
    let pagoCreado = null;
    let datosInscripcion = null;

    try {
      const txOut = await withTenantTransaction(pool, txCtx, async (client) => {
        const insRes = await client.query(
          `SELECT ip.inscripcion_id, ip.alumno_id, ip.utm_source,
                  a.persona_id, p.email_personal, pe.clave_plan
           FROM public.inscripciones_programa ip
           LEFT JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
           LEFT JOIN public.personas p ON p.persona_id = a.persona_id
           LEFT JOIN public.planes_estudio pe ON pe.plan_id = ip.plan_id
           WHERE ip.inscripcion_id = $1::uuid`,
          [inscripcionId]
        );

        if (!insRes.rows.length) {
          const err = new Error('Inscripción no encontrada');
          err.statusCode = 404;
          throw err;
        }
        const insData = insRes.rows[0];

        let cargoObj = null;
        if (cargoId) {
          const cRes = await client.query(
            `SELECT * FROM public.cargos_alumno WHERE cargo_id = $1::uuid AND inscripcion_id = $2::uuid FOR UPDATE`,
            [cargoId, inscripcionId]
          );
          if (!cRes.rows.length) {
            const err = new Error('Cargo no encontrado para esa inscripción');
            err.statusCode = 404;
            throw err;
          }
          cargoObj = cRes.rows[0];
        }

        const folioRecibo = limpiarTexto(body.folio_recibo, 80) || generarFolioRecibo();

        const pagoRes = await client.query(
          `INSERT INTO public.pagos_alumno (
             cargo_id, inscripcion_id, folio_recibo, monto_pagado, metodo_pago,
             referencia_pago, fecha_pago, estatus, registrado_por, observaciones
           )
           VALUES (
             $1::uuid, $2::uuid, $3, $4::numeric, $5,
             $6, COALESCE($7::date, CURRENT_DATE), 'aplicado', $8, $9
           )
           RETURNING *`,
          [
            cargoId,
            inscripcionId,
            folioRecibo,
            montoPagado,
            metodoPago,
            referenciaPago,
            fechaPago,
            registradoPor,
            observaciones
          ]
        );

        const pagoRow = pagoRes.rows[0];

        if (cargoObj) {
          const nuevoPagado = Number((Number(cargoObj.monto_pagado || 0) + montoPagado).toFixed(2));
          const neto = Number(cargoObj.monto_neto || 0);
          const nuevoSaldo = Number(Math.max(0, neto - nuevoPagado).toFixed(2));
          const nuevoEstatus = nuevoSaldo <= 0 ? 'pagado' : 'parcial';

          await client.query(
            `UPDATE public.cargos_alumno
             SET monto_pagado = $1::numeric,
                 saldo_pendiente = $2::numeric,
                 estatus = $3,
                 updated_at = NOW()
             WHERE cargo_id = $4::uuid`,
            [nuevoPagado, nuevoSaldo, nuevoEstatus, cargoObj.cargo_id]
          );
        } else {
          let restante = montoPagado;
          const pendientesRes = await client.query(
            `SELECT *
             FROM public.cargos_alumno
             WHERE inscripcion_id = $1::uuid
               AND saldo_pendiente > 0
               AND estatus <> 'cancelado'
             ORDER BY fecha_vencimiento ASC NULLS LAST, created_at ASC
             FOR UPDATE`,
            [inscripcionId]
          );

          for (const c of pendientesRes.rows) {
            if (restante <= 0) break;
            const saldoActual = Number(c.saldo_pendiente || 0);
            const aplicar = Math.min(restante, saldoActual);
            const nuevoPagado = Number((Number(c.monto_pagado || 0) + aplicar).toFixed(2));
            const nuevoSaldo = Number(Math.max(0, saldoActual - aplicar).toFixed(2));
            const nuevoEstatus = nuevoSaldo <= 0 ? 'pagado' : 'parcial';

            await client.query(
              `UPDATE public.cargos_alumno
               SET monto_pagado = $1::numeric,
                   saldo_pendiente = $2::numeric,
                   estatus = $3,
                   updated_at = NOW()
               WHERE cargo_id = $4::uuid`,
              [nuevoPagado, nuevoSaldo, nuevoEstatus, c.cargo_id]
            );

            restante = Number((restante - aplicar).toFixed(2));
          }
        }

        const comisionRes = await devengarComisionPorPago(client, {
          pagoId: pagoRow.pago_id,
          cargoId: cargoObj?.cargo_id || null,
          inscripcionId,
          alumnoId: insData.alumno_id,
          personaId: insData.persona_id,
          correoProspecto: insData.email_personal,
          codigoReferido: codigoReferido || insData.utm_source || null,
          montoBruto: cargoObj ? Number(cargoObj.monto_bruto || montoPagado) : montoPagado,
          montoNeto: cargoObj ? Number(cargoObj.monto_neto || montoPagado) : montoPagado,
          montoPagado,
          moneda: (limpiarTexto(body.moneda, 10) || 'MXN').toUpperCase(),
          tipoPago: limpiarTexto(body.tipo_pago, 40) || 'colegiatura',
          notas: `Pago ${folioRecibo}`
        });

        await registrarBitacora(client, {
          accion: 'registrar_pago',
          entidad: 'pagos_alumno',
          registroId: pagoRow.pago_id,
          usuarioActor: registradoPor,
          detalle: {
            inscripcion_id: inscripcionId,
            cargo_id: cargoObj?.cargo_id || null,
            monto_pagado: montoPagado,
            folio_recibo: folioRecibo,
            comision_id: comisionRes?.comision?.comision_id || null
          }
        });

        return { pagoRow, insData, comisionRes };
      });

      pagoCreado = txOut.pagoRow;
      datosInscripcion = txOut.insData;
      resultadoComision = txOut.comisionRes;
    } catch (err) {
      console.error('Error en POST /api/finanzas/pagos:', err);
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS multi-tenant' });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message, code: err.code || null });
    }

    let alianzaEventoEncolado = false;
    const codigoAlianzaNorm = normalizarCodigoAlianza(
      resultadoComision?.codigo_canonico || codigoReferido || datosInscripcion?.utm_source || ''
    );

    if (emitirEventoAlianza && codigoAlianzaNorm && pagoCreado?.pago_id) {
      try {
        await alianzaService.encolarEvento({
          idEvento: resultadoComision?.comision?.comision_id
            ? `comision-pago-${resultadoComision.comision.comision_id}`
            : `pago-alumno-${pagoCreado.pago_id}`,
          tipo: 'pago.cobrado',
          codigo: codigoAlianzaNorm,
          datos: {
            id_pago: String(pagoCreado.pago_id),
            numero_de_pago: Number(body.numero_de_pago) > 0 ? Number(body.numero_de_pago) : 1,
            plan: body.plan === 'mensualidades' ? 'mensualidades' : 'contado',
            programa: resultadoComision?.programa_codigo || datosInscripcion?.clave_plan || null,
            cohorte: body.cohorte ? String(body.cohorte).trim() : null,
            moneda: String(limpiarTexto(body.moneda, 10) || 'MXN').toUpperCase(),
            importe: Number(montoPagado || 0),
            tipo_de_cambio: Number(body.tipo_de_cambio) > 0 ? Number(body.tipo_de_cambio) : 1,
            importe_mxn: Number(montoPagado || 0),
            iva_mxn: Number(body.iva_mxn || 0),
            retenciones_mxn: Number(body.retenciones_mxn || 0),
            pasarela_mxn: Number(body.pasarela_mxn || 0)
          }
        });
        await alianzaService.procesarColaPendientes(10);
        alianzaEventoEncolado = true;
      } catch (alianzaErr) {
        console.warn('Evento pago.cobrado pendiente de reintento:', alianzaErr.message);
      }
    }

    return res.status(201).json({
      ok: true,
      data: pagoCreado,
      comision_aliado: resultadoComision?.comision || null,
      alianza_evento_encolado: alianzaEventoEncolado
    });
  });

  // ==========================================================================
  // 6. CONVENIOS DE PAGO
  // ==========================================================================

  router.get('/convenios', async (req, res) => {
    const txCtx = resolverTxContext(req);
    const condiciones = [];
    const valores = [];

    if (esTenantRestringido(req)) {
      valores.push(req.tenant.franquicia_id);
      condiciones.push(`p.franquicia_id = $${valores.length}::uuid`);
    }
    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `SELECT cv.*,
                  a.matricula,
                  p.nombre,
                  p.apellido_paterno,
                  p.apellido_materno,
                  p.email_personal,
                  pe.nombre_plan
           FROM public.convenios_pago_alumno cv
           LEFT JOIN public.inscripciones_programa ip ON ip.inscripcion_id = cv.inscripcion_id
           LEFT JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
           LEFT JOIN public.personas p ON p.persona_id = a.persona_id
           LEFT JOIN public.planes_estudio pe ON pe.plan_id = ip.plan_id
           ${where}
           ORDER BY cv.created_at DESC`,
          valores
        );
        return result.rows;
      });
      return res.json({ ok: true, data: rows });
    } catch (err) {
      console.error('Error en GET /api/finanzas/convenios:', err);
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS multi-tenant' });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  router.post('/convenios', async (req, res) => {
    const body = req.body || {};
    const inscripcionId = esUuid(body.inscripcion_id) ? String(body.inscripcion_id).trim() : null;
    const numeroParcialidades = Math.max(1, Math.min(60, Math.round(normalizarNumero(body.numero_parcialidades, 3))));

    if (!inscripcionId) {
      return res.status(400).json({ ok: false, error: 'inscripcion_id válido es obligatorio' });
    }

    const txCtx = resolverTxContext(req);

    try {
      const convenioCreado = await withTenantTransaction(pool, txCtx, async (client) => {
        const insRes = await client.query(
          `SELECT inscripcion_id FROM public.inscripciones_programa WHERE inscripcion_id = $1::uuid`,
          [inscripcionId]
        );
        if (!insRes.rows.length) {
          const err = new Error('Inscripción no encontrada');
          err.statusCode = 404;
          throw err;
        }

        let montoTotal = body.monto_total_convenio !== undefined && String(body.monto_total_convenio).trim() !== ''
          ? Math.max(0, normalizarNumero(body.monto_total_convenio, 0))
          : 0;

        if (montoTotal <= 0) {
          const saldoRes = await client.query(
            `SELECT COALESCE(SUM(saldo_pendiente), 0)::numeric(12,2) AS saldo
             FROM public.cargos_alumno
             WHERE inscripcion_id = $1::uuid AND estatus <> 'cancelado'`,
            [inscripcionId]
          );
          montoTotal = Number(saldoRes.rows[0]?.saldo || 0);
        }

        const folioConvenio = limpiarTexto(body.folio_convenio, 80) || generarFolioConvenio();
        const fechaInicio = limpiarTexto(body.fecha_inicio, 30);
        const autorizadoPor = limpiarTexto(body.autorizado_por || body.usuario_actor, 140) || 'direccion_finanzas';
        const terminosAcuerdo = limpiarTexto(body.terminos_acuerdo, 1000);

        const { rows } = await client.query(
          `INSERT INTO public.convenios_pago_alumno (
             inscripcion_id, folio_convenio, numero_parcialidades, monto_total_convenio,
             saldo_pendiente, fecha_inicio, estatus, autorizado_por, terminos_acuerdo
           )
           VALUES (
             $1::uuid, $2, $3::int, $4::numeric,
             $4::numeric, COALESCE($5::date, CURRENT_DATE), 'activo', $6, $7
           )
           RETURNING *`,
          [
            inscripcionId,
            folioConvenio,
            numeroParcialidades,
            montoTotal,
            fechaInicio,
            autorizadoPor,
            terminosAcuerdo
          ]
        );

        await registrarBitacora(client, {
          accion: 'crear_convenio_pago',
          entidad: 'convenios_pago_alumno',
          registroId: rows[0].convenio_id,
          usuarioActor: autorizadoPor,
          detalle: { inscripcion_id: inscripcionId, folio_convenio: folioConvenio, monto_total_convenio: montoTotal }
        });

        return rows[0];
      });

      return res.status(201).json({ ok: true, data: convenioCreado });
    } catch (err) {
      console.error('Error en POST /api/finanzas/convenios:', err);
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS multi-tenant' });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  // ==========================================================================
  // 7. MOROSIDAD Y ADEUDOS
  // ==========================================================================

  router.get('/morosidad', async (req, res) => {
    const txCtx = resolverTxContext(req);
    const condiciones = [
      `c.saldo_pendiente > 0`,
      `c.estatus <> 'cancelado'`
    ];
    const valores = [];

    if (esTenantRestringido(req)) {
      valores.push(req.tenant.franquicia_id);
      condiciones.push(`p.franquicia_id = $${valores.length}::uuid`);
    }

    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `SELECT
             ip.inscripcion_id,
             ip.estatus AS estatus_inscripcion,
             a.alumno_id,
             a.matricula,
             p.persona_id,
             p.nombre,
             p.apellido_paterno,
             p.apellido_materno,
             p.email_personal,
             p.telefono_movil,
             pe.nombre_plan,
             COUNT(c.cargo_id)::int AS cargos_pendientes,
             COALESCE(SUM(c.saldo_pendiente), 0)::numeric(12,2) AS saldo_adeudado,
             MIN(c.fecha_vencimiento) AS vencimiento_mas_antiguo,
             MAX(GREATEST(0, (CURRENT_DATE - c.fecha_vencimiento::date)))::int AS dias_atraso_maximo
           FROM public.cargos_alumno c
           JOIN public.inscripciones_programa ip ON ip.inscripcion_id = c.inscripcion_id
           LEFT JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
           LEFT JOIN public.personas p ON p.persona_id = a.persona_id
           LEFT JOIN public.planes_estudio pe ON pe.plan_id = ip.plan_id
           WHERE ${condiciones.join(' AND ')}
           GROUP BY ip.inscripcion_id, ip.estatus, a.alumno_id, a.matricula,
                    p.persona_id, p.nombre, p.apellido_paterno, p.apellido_materno,
                    p.email_personal, p.telefono_movil, pe.nombre_plan
           ORDER BY saldo_adeudado DESC, dias_atraso_maximo DESC`,
          valores
        );
        return result.rows;
      });

      return res.json({ ok: true, data: rows });
    } catch (err) {
      console.error('Error en GET /api/finanzas/morosidad:', err);
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS multi-tenant' });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  return router;
};

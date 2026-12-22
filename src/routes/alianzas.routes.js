const express = require('express');
const { withTenantTransaction, assertValidUuid } = require('../middleware/tenantContext');
const {
  createAlianzaCodigosService,
  normalizarCodigoAlianza
} = require('../services/alianzaCodigos.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

function normalizarBooleano(val, fallback = false) {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val === 1;
  const s = String(val).trim().toLowerCase();
  if (['true', '1', 'si', 'sí', 'yes'].includes(s)) return true;
  if (['false', '0', 'no'].includes(s)) return false;
  return fallback;
}

function extraerDominio(urlStr) {
  if (!urlStr) return null;
  try {
    const parsed = new URL(urlStr);
    return parsed.hostname.replace(/^www\./i, '').slice(0, 160);
  } catch {
    return null;
  }
}

function obtenerIpCliente(req) {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim().slice(0, 64);
  }
  return String(req.ip || req.socket?.remoteAddress || '').slice(0, 64) || null;
}

function construirUrlReferido(baseUrl, codigoReferido, extraParams = {}) {
  const limpio = String(baseUrl || '').trim();
  if (!limpio) return null;
  try {
    const url = new URL(limpio);
    url.searchParams.set('utm_source', codigoReferido);
    url.searchParams.set('ref', codigoReferido);
    for (const [k, v] of Object.entries(extraParams)) {
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        url.searchParams.set(k, String(v).trim());
      }
    }
    return url.toString();
  } catch {
    const sep = limpio.includes('?') ? '&' : '?';
    const extras = Object.entries(extraParams)
      .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v).trim())}`)
      .join('&');
    return `${limpio}${sep}utm_source=${encodeURIComponent(codigoReferido)}&ref=${encodeURIComponent(codigoReferido)}${extras ? `&${extras}` : ''}`;
  }
}

function calcularComisionMonto({ baseMonto, tipoComision, valorComision }) {
  const base = Math.max(0, Number(baseMonto || 0));
  const valor = Math.max(0, Number(valorComision || 0));
  if (tipoComision === 'monto_fijo') {
    return Number(Math.min(base, valor).toFixed(2));
  }
  return Number(((base * valor) / 100).toFixed(2));
}

function generarFolioLiquidacion() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const rnd = Math.floor(1000 + Math.random() * 9000);
  return `LIQ-BBS-${y}${m}${d}-${rnd}`;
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

module.exports = function createAlianzasRouter(pool) {
  const router = express.Router();
  const alianzaService = createAlianzaCodigosService(pool);

  // ==========================================================================
  // 1. CATÁLOGO DE ALIADOS COMERCIALES
  // ==========================================================================

  router.get('/', async (req, res) => {
    const { q = '', estatus = '', tipo_comision = '' } = req.query || {};
    const condiciones = [];
    const valores = [];

    if (limpiarTexto(estatus, 40)) {
      valores.push(limpiarTexto(estatus, 40));
      condiciones.push(`a.estatus = $${valores.length}`);
    }

    if (limpiarTexto(tipo_comision, 40)) {
      valores.push(limpiarTexto(tipo_comision, 40));
      condiciones.push(`a.tipo_comision = $${valores.length}`);
    }

    if (limpiarTexto(q, 120)) {
      valores.push(`%${limpiarTexto(q, 120)}%`);
      const idx = valores.length;
      condiciones.push(`(
        a.nombre_aliado ILIKE $${idx}
        OR COALESCE(a.razon_social, '') ILIKE $${idx}
        OR a.codigo_referido ILIKE $${idx}
        OR COALESCE(a.contacto_nombre, '') ILIKE $${idx}
        OR COALESCE(a.contacto_email, a.email_contacto, '') ILIKE $${idx}
      )`);
    }

    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT
             a.*,
             COALESCE(cl.total_clics, 0)::int AS total_clics,
             COALESCE(at.total_referidos, 0)::int AS total_referidos,
             COALESCE(at.total_inscritos, 0)::int AS total_inscritos,
             COALESCE(cm.comisiones_pendientes, 0)::numeric(12,2) AS comisiones_pendientes,
             COALESCE(cm.comisiones_aprobadas, 0)::numeric(12,2) AS comisiones_aprobadas,
             COALESCE(cm.comisiones_pagadas, 0)::numeric(12,2) AS comisiones_pagadas
           FROM public.aliados_comerciales a
           LEFT JOIN (
             SELECT aliado_id, COUNT(*) AS total_clics
             FROM public.clic_referidos
             GROUP BY aliado_id
           ) cl ON cl.aliado_id = a.aliado_id
           LEFT JOIN (
             SELECT
               aliado_id,
               COUNT(*) AS total_referidos,
               COUNT(*) FILTER (WHERE estatus_atribucion IN ('inscrito', 'convertido')) AS total_inscritos
             FROM public.atribuciones_referido
             GROUP BY aliado_id
           ) at ON at.aliado_id = a.aliado_id
           LEFT JOIN (
             SELECT
               aliado_id,
               SUM(monto_comision) FILTER (WHERE estatus = 'pendiente') AS comisiones_pendientes,
               SUM(monto_comision) FILTER (WHERE estatus = 'aprobada') AS comisiones_aprobadas,
               SUM(monto_comision) FILTER (WHERE estatus = 'pagada') AS comisiones_pagadas
             FROM public.comisiones_aliado
             GROUP BY aliado_id
           ) cm ON cm.aliado_id = a.aliado_id
           ${where}
           ORDER BY a.created_at DESC`,
          valores
        );
        return r;
      });

      return res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/alianzas');
    }
  });

  router.post('/', async (req, res) => {
    const body = req.body || {};
    const nombreAliado = limpiarTexto(body.nombre_aliado, 180);
    const codigoReferido = limpiarTexto(body.codigo_referido, 80);

    if (!nombreAliado || !codigoReferido) {
      return res.status(400).json({
        ok: false,
        error: 'nombre_aliado y codigo_referido son obligatorios'
      });
    }

    const tipoComision = body.tipo_comision === 'monto_fijo' ? 'monto_fijo' : 'porcentaje';
    const baseCalculo = ['monto_neto', 'monto_bruto', 'monto_pagado'].includes(body.base_calculo)
      ? body.base_calculo
      : 'monto_neto';
    const valorComision = normalizarNumero(body.valor_comision, 0);
    const diasGarantia = Math.max(0, Math.round(normalizarNumero(body.dias_garantia, 15)));
    const estatus = ['activo', 'pausado', 'inactivo'].includes(body.estatus) ? body.estatus : 'activo';

    const codigoNormalizado = codigoReferido.toUpperCase().replace(/\s+/g, '-');
    const urlDestino = limpiarTexto(body.url_destino, 500) || process.env.FRONTEND_URL || 'https://boardroom-business.school';
    const urlReferidoGenerada = limpiarTexto(body.url_referido, 500) || construirUrlReferido(urlDestino, codigoNormalizado);
    const emailContacto = limpiarTexto(body.contacto_email || body.email_contacto, 160);

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `INSERT INTO public.aliados_comerciales (
             nombre_aliado, razon_social, rfc, codigo_referido,
             email_contacto, contacto_nombre, contacto_email, contacto_telefono,
             tipo_comision, valor_comision, base_calculo, dias_garantia,
             moneda, url_destino, url_referido,
             banco, clabe_interbancaria, titular_cuenta,
             estatus, notas
           )
           VALUES (
             $1, $2, $3, $4,
             $5, $6, $7, $8,
             $9, $10::numeric, $11, $12::int,
             $13, $14, $15,
             $16, $17, $18,
             $19, $20
           )
           RETURNING *`,
          [
            nombreAliado,
            limpiarTexto(body.razon_social, 180),
            limpiarTexto(body.rfc, 20),
            codigoNormalizado,
            emailContacto,
            limpiarTexto(body.contacto_nombre, 160),
            emailContacto,
            limpiarTexto(body.contacto_telefono, 40),
            tipoComision,
            valorComision,
            baseCalculo,
            diasGarantia,
            (limpiarTexto(body.moneda, 10) || 'MXN').toUpperCase(),
            urlDestino,
            urlReferidoGenerada,
            limpiarTexto(body.banco, 120),
            limpiarTexto(body.clabe_interbancaria, 30),
            limpiarTexto(body.titular_cuenta, 180),
            estatus,
            limpiarTexto(body.notas, 1000)
          ]
        );
        return rows[0];
      });

      return res.status(201).json({ ok: true, data: row });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({
          ok: false,
          error: 'Ya existe un aliado registrado con ese codigo_referido'
        });
      }
      return handleTxError(res, err, 'POST /api/alianzas');
    }
  });

  router.get('/resumen/tablero', async (req, res) => {
    try {
      const data = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const [aliadosRes, clicsRes, atribRes, comRes, liqRes] = await Promise.all([
          client.query(`
            SELECT
              COUNT(*)::int AS total_aliados,
              COUNT(*) FILTER (WHERE estatus = 'activo')::int AS aliados_activos
            FROM public.aliados_comerciales
          `),
          client.query(`SELECT COUNT(*)::int AS total_clics FROM public.clic_referidos`),
          client.query(`
            SELECT
              COUNT(*)::int AS total_atribuciones,
              COUNT(*) FILTER (WHERE estatus_atribucion = 'activa')::int AS atribuciones_activas,
              COUNT(*) FILTER (WHERE estatus_atribucion IN ('inscrito', 'convertido'))::int AS atribuciones_convertidas
            FROM public.atribuciones_referido
          `),
          client.query(`
            SELECT
              COALESCE(SUM(monto_base), 0)::numeric(12,2) AS venta_atribuida,
              COALESCE(SUM(monto_comision) FILTER (WHERE estatus = 'pendiente'), 0)::numeric(12,2) AS comision_pendiente,
              COALESCE(SUM(monto_comision) FILTER (WHERE estatus = 'aprobada'), 0)::numeric(12,2) AS comision_aprobada,
              COALESCE(SUM(monto_comision) FILTER (WHERE estatus = 'pagada'), 0)::numeric(12,2) AS comision_pagada
            FROM public.comisiones_aliado
          `),
          client.query(`
            SELECT
              COUNT(*)::int AS total_liquidaciones,
              COALESCE(SUM(monto_total), 0)::numeric(12,2) AS monto_liquidado
            FROM public.liquidaciones_aliado
          `)
        ]);

        return {
          ...aliadosRes.rows[0],
          ...clicsRes.rows[0],
          ...atribRes.rows[0],
          ...comRes.rows[0],
          ...liqRes.rows[0]
        };
      });

      return res.json({ ok: true, data });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/alianzas/resumen/tablero');
    }
  });

  // ==========================================================================
  // 2. CLICS Y ATRIBUCIÓN DE REFERIDOS
  // ==========================================================================

  router.post('/clics', async (req, res) => {
    const body = req.body || {};
    const codigoRaw = limpiarTexto(body.codigo_referido || body.utm_source || body.ref, 120);
    if (!codigoRaw) {
      return res.status(400).json({ ok: false, error: 'codigo_referido es obligatorio' });
    }

    const urlLanding = limpiarTexto(body.url_landing || body.landing_url, 1000);
    const referrerUrl = limpiarTexto(body.referrer_url || req.headers.referer, 1000);
    const dominioOrigen = limpiarTexto(body.dominio_origen, 160) || extraerDominio(referrerUrl);
    const utmSource = limpiarTexto(body.utm_source, 120) || codigoRaw;
    const utmMedium = limpiarTexto(body.utm_medium, 120);
    const utmCampaign = limpiarTexto(body.utm_campaign, 160);
    const utmContent = limpiarTexto(body.utm_content, 160);
    const utmTerm = limpiarTexto(body.utm_term, 160);
    const visitorToken = limpiarTexto(body.visitor_token, 120);
    const ipCliente = obtenerIpCliente(req);
    const userAgent = limpiarTexto(body.user_agent || req.headers['user-agent'], 500);

    try {
      const out = await withTenantTransaction(pool, resolverTxContext(req, null, { allowPublicRead: true }), async (client) => {
        const aliadoRes = await client.query(
          `SELECT aliado_id, codigo_referido, url_destino, estatus
           FROM public.aliados_comerciales
           WHERE UPPER(codigo_referido) = UPPER($1)
              OR (LOWER($1) = 'trantiaxbbs' AND UPPER(codigo_referido) = 'TRANTIA-BBS')
           LIMIT 1`,
          [codigoRaw]
        );

        const aliado = aliadoRes.rows[0] || null;
        const codigoCanonico = aliado ? aliado.codigo_referido : codigoRaw;

        const { rows } = await client.query(
          `INSERT INTO public.clic_referidos (
             aliado_id, codigo_referido, codigo_capturado, visitor_token,
             url_landing, referrer_url, dominio_origen,
             utm_source, utm_medium, utm_campaign, utm_content, utm_term,
             ip_cliente, user_agent
           )
           VALUES (
             $1::uuid, $2, $3, $4,
             $5, $6, $7,
             $8, $9, $10, $11, $12,
             $13, $14
           )
           RETURNING *`,
          [
            aliado ? aliado.aliado_id : null,
            codigoCanonico,
            codigoRaw,
            visitorToken,
            urlLanding,
            referrerUrl,
            dominioOrigen,
            utmSource,
            utmMedium,
            utmCampaign,
            utmContent,
            utmTerm,
            ipCliente,
            userAgent
          ]
        );

        const destinoBase = urlLanding || aliado?.url_destino || process.env.FRONTEND_URL || 'https://boardroom-business.school';
        const urlConAtribucion = construirUrlReferido(destinoBase, codigoCanonico, {
          utm_medium: utmMedium,
          utm_campaign: utmCampaign
        });

        return {
          data: rows[0],
          aliado_encontrado: Boolean(aliado),
          codigo_canonico: codigoCanonico,
          url_redireccion: urlConAtribucion
        };
      });

      return res.status(201).json({ ok: true, ...out });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/alianzas/clics');
    }
  });

  router.post('/atribuciones', async (req, res) => {
    const body = req.body || {};
    const codigoRaw = limpiarTexto(body.codigo_referido || body.utm_source || body.ref, 120);
    if (!codigoRaw) {
      return res.status(400).json({ ok: false, error: 'codigo_referido es obligatorio' });
    }

    const personaId = esUuid(body.persona_id) ? String(body.persona_id).trim() : null;
    const prospectoId = esUuid(body.prospecto_id) ? String(body.prospecto_id).trim() : personaId;
    const alumnoId = esUuid(body.alumno_id) ? String(body.alumno_id).trim() : null;
    const inscripcionId = esUuid(body.inscripcion_id) ? String(body.inscripcion_id).trim() : null;
    const clicId = esUuid(body.clic_id) ? String(body.clic_id).trim() : null;
    const correoProspecto = limpiarTexto(body.correo_prospecto || body.email, 180)?.toLowerCase() || null;
    const nombreProspecto = limpiarTexto(body.nombre_prospecto || body.nombre, 180);
    const programaCodigo = limpiarTexto(body.programa_codigo || body.programa, 80);
    const origenCanal = ['enlace', 'codigo_manual', 'asesor', 'organico', 'importacion'].includes(body.origen_canal)
      ? body.origen_canal
      : 'enlace';
    const utmSource = limpiarTexto(body.utm_source, 120) || codigoRaw;
    const utmMedium = limpiarTexto(body.utm_medium, 120);
    const utmCampaign = limpiarTexto(body.utm_campaign, 160);
    const vigenciaDias = Math.max(1, Math.min(365, Math.round(normalizarNumero(body.vigencia_dias, 8))));
    const metadata = body.metadata && typeof body.metadata === 'object' ? body.metadata : {};

    try {
      const out = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const aliadoRes = await client.query(
          `SELECT aliado_id, codigo_referido, nombre_aliado, estatus
           FROM public.aliados_comerciales
           WHERE UPPER(codigo_referido) = UPPER($1)
              OR (LOWER($1) = 'trantiaxbbs' AND UPPER(codigo_referido) = 'TRANTIA-BBS')
           LIMIT 1`,
          [codigoRaw]
        );

        const aliado = aliadoRes.rows[0] || null;
        const codigoCanonico = aliado ? aliado.codigo_referido : codigoRaw;

        if (personaId || correoProspecto) {
          await client.query(
            `UPDATE public.atribuciones_referido
             SET es_ultima_atribucion = FALSE,
                 updated_at = NOW()
             WHERE es_ultima_atribucion = TRUE
               AND (
                 ($1::uuid IS NOT NULL AND (persona_id = $1::uuid OR prospecto_id = $1::uuid))
                 OR ($2::text IS NOT NULL AND LOWER(correo_prospecto) = LOWER($2))
               )`,
            [personaId, correoProspecto]
          );
        }

        const { rows } = await client.query(
          `INSERT INTO public.atribuciones_referido (
             aliado_id, clic_id, persona_id, prospecto_id, alumno_id, inscripcion_id,
             codigo_referido, codigo_capturado, correo_prospecto, nombre_prospecto,
             programa_codigo, origen_canal, utm_source, utm_medium, utm_campaign,
             estatus_atribucion, fecha_registro, atribuido_at, expira_at,
             es_ultima_atribucion, metadata
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid,
             $7, $8, $9, $10,
             $11, $12, $13, $14, $15,
             'activa', NOW(), NOW(), NOW() + ($16::int || ' days')::interval,
             TRUE, $17::jsonb
           )
           RETURNING *`,
          [
            aliado ? aliado.aliado_id : null,
            clicId,
            personaId,
            prospectoId,
            alumnoId,
            inscripcionId,
            codigoCanonico,
            codigoRaw,
            correoProspecto,
            nombreProspecto,
            programaCodigo,
            origenCanal,
            utmSource,
            utmMedium,
            utmCampaign,
            vigenciaDias,
            JSON.stringify(metadata)
          ]
        );

        return {
          data: rows[0],
          aliado_encontrado: Boolean(aliado),
          aliado: aliado ? { aliado_id: aliado.aliado_id, nombre_aliado: aliado.nombre_aliado, codigo_referido: aliado.codigo_referido } : null
        };
      });

      return res.status(201).json({ ok: true, ...out });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/alianzas/atribuciones');
    }
  });

  router.get('/atribuciones', async (req, res) => {
    const { aliado_id = '', codigo = '', estatus = '', q = '' } = req.query || {};
    const condiciones = [];
    const valores = [];

    if (esUuid(aliado_id)) {
      valores.push(String(aliado_id).trim());
      condiciones.push(`ar.aliado_id = $${valores.length}::uuid`);
    }

    if (limpiarTexto(codigo, 100)) {
      valores.push(limpiarTexto(codigo, 100));
      condiciones.push(`UPPER(ar.codigo_referido) = UPPER($${valores.length})`);
    }

    if (limpiarTexto(estatus, 40)) {
      valores.push(limpiarTexto(estatus, 40));
      condiciones.push(`ar.estatus_atribucion = $${valores.length}`);
    }

    if (limpiarTexto(q, 120)) {
      valores.push(`%${limpiarTexto(q, 120)}%`);
      const idx = valores.length;
      condiciones.push(`(
        COALESCE(ar.correo_prospecto, '') ILIKE $${idx}
        OR COALESCE(ar.nombre_prospecto, '') ILIKE $${idx}
        OR COALESCE(ar.codigo_referido, '') ILIKE $${idx}
        OR COALESCE(al.nombre_aliado, '') ILIKE $${idx}
        OR COALESCE(ar.programa_codigo, '') ILIKE $${idx}
      )`);
    }

    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT
             ar.*,
             al.nombre_aliado,
             al.tipo_comision,
             al.valor_comision,
             al.base_calculo
           FROM public.atribuciones_referido ar
           LEFT JOIN public.aliados_comerciales al ON al.aliado_id = ar.aliado_id
           ${where}
           ORDER BY ar.atribuido_at DESC NULLS LAST, ar.created_at DESC`,
          valores
        );
        return r;
      });

      return res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/alianzas/atribuciones');
    }
  });

  // ==========================================================================
  // 3. COMISIONES Y CORTES / LIQUIDACIONES
  // ==========================================================================

  router.post('/comisiones/calcular-pago', async (req, res) => {
    const body = req.body || {};
    const atribucionId = esUuid(body.atribucion_id) ? String(body.atribucion_id).trim() : null;
    const alumnoId = esUuid(body.alumno_id) ? String(body.alumno_id).trim() : null;
    const personaId = esUuid(body.persona_id) ? String(body.persona_id).trim() : null;
    const inscripcionId = esUuid(body.inscripcion_id) ? String(body.inscripcion_id).trim() : null;
    const codigoReferido = limpiarTexto(body.codigo_referido || body.utm_source, 100);
    const correoProspecto = limpiarTexto(body.correo_prospecto || body.email, 180)?.toLowerCase() || null;
    const cargoId = esUuid(body.cargo_id) ? String(body.cargo_id).trim() : null;
    const pagoId = esUuid(body.pago_id) ? String(body.pago_id).trim() : null;
    const emitirEventoAlianza = normalizarBooleano(body.emitir_evento_alianza, Boolean(pagoId));

    const montoBruto = normalizarNumero(body.monto_bruto, null);
    const montoNeto = normalizarNumero(body.monto_neto, null);
    const montoPagado = normalizarNumero(body.monto_pagado, null);
    const tipoPago = ['inscripcion', 'colegiatura', 'mensualidad', 'curso_diplomado', 'otro'].includes(body.tipo_pago)
      ? body.tipo_pago
      : 'colegiatura';

    let txOut;
    try {
      txOut = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        let atrRes;
        if (atribucionId) {
          atrRes = await client.query(
            `SELECT ar.*, al.aliado_id AS cat_aliado_id, al.nombre_aliado, al.codigo_referido AS cat_codigo,
                    al.tipo_comision, al.valor_comision, al.base_calculo, al.dias_garantia, al.moneda
             FROM public.atribuciones_referido ar
             LEFT JOIN public.aliados_comerciales al ON al.aliado_id = ar.aliado_id
             WHERE ar.atribucion_id = $1::uuid
             LIMIT 1`,
            [atribucionId]
          );
        } else {
          atrRes = await client.query(
            `SELECT ar.*, al.aliado_id AS cat_aliado_id, al.nombre_aliado, al.codigo_referido AS cat_codigo,
                    al.tipo_comision, al.valor_comision, al.base_calculo, al.dias_garantia, al.moneda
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
        }

        if (!atrRes.rows.length) {
          return {
            status: 404,
            body: { ok: false, error: 'No se encontró atribución de referido para el pago indicado' }
          };
        }

        const atr = atrRes.rows[0];
        const aliadoId = atr.cat_aliado_id || atr.aliado_id;
        if (!aliadoId) {
          return {
            status: 400,
            body: { ok: false, error: 'La atribución no tiene un aliado comercial vinculado' }
          };
        }

        let bruto = montoBruto;
        let neto = montoNeto;
        let pagado = montoPagado;
        let alumnoResuelto = atr.alumno_id || alumnoId;
        let inscripcionResuelta = atr.inscripcion_id || inscripcionId;

        if (pagoId) {
          const pagoRes = await client.query(
            `SELECT pa.pago_id, pa.cargo_id, pa.inscripcion_id, pa.monto_pagado,
                    ca.monto_bruto, ca.monto_neto, ip.alumno_id
             FROM public.pagos_alumno pa
             LEFT JOIN public.cargos_alumno ca ON ca.cargo_id = pa.cargo_id
             LEFT JOIN public.inscripciones_programa ip ON ip.inscripcion_id = pa.inscripcion_id
             WHERE pa.pago_id = $1::uuid
             LIMIT 1`,
            [pagoId]
          );
          if (pagoRes.rows.length) {
            const p = pagoRes.rows[0];
            pagado = pagado ?? Number(p.monto_pagado || 0);
            neto = neto ?? Number(p.monto_neto ?? p.monto_pagado ?? 0);
            bruto = bruto ?? Number(p.monto_bruto ?? p.monto_neto ?? p.monto_pagado ?? 0);
            inscripcionResuelta = inscripcionResuelta || p.inscripcion_id || null;
            alumnoResuelto = alumnoResuelto || p.alumno_id || null;
          }
        }

        const baseCalculo = atr.base_calculo || 'monto_neto';
        const brutoFinal = bruto ?? neto ?? pagado ?? 0;
        const netoFinal = neto ?? brutoFinal;
        const pagadoFinal = pagado ?? netoFinal;

        const montoBase = baseCalculo === 'monto_bruto'
          ? brutoFinal
          : baseCalculo === 'monto_pagado'
            ? pagadoFinal
            : netoFinal;

        const tipoComision = atr.tipo_comision || 'porcentaje';
        const valorComision = Number(atr.valor_comision || 0);
        const montoComision = calcularComisionMonto({
          baseMonto: montoBase,
          tipoComision,
          valorComision
        });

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
            atr.atribucion_id,
            alumnoResuelto,
            inscripcionResuelta,
            cargoId,
            pagoId,
            atr.cat_codigo || atr.codigo_referido,
            tipoPago,
            baseCalculo,
            brutoFinal,
            netoFinal,
            pagadoFinal,
            montoBase,
            tipoComision,
            valorComision,
            montoComision,
            atr.moneda || 'MXN',
            disponibleDesde,
            limpiarTexto(body.notas, 500)
          ]
        );

        await client.query(
          `UPDATE public.atribuciones_referido
           SET estatus_atribucion = 'convertido',
               convertido_at = COALESCE(convertido_at, NOW()),
               updated_at = NOW()
           WHERE atribucion_id = $1::uuid`,
          [atr.atribucion_id]
        );

        return { status: 201, comisionCreada: rows[0], atr, aliadoId, pagadoFinal };
      });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/alianzas/comisiones/calcular-pago');
    }

    if (txOut.status !== 201) {
      return res.status(txOut.status).json(txOut.body);
    }

    const { comisionCreada, atr, aliadoId, pagadoFinal } = txOut;
    let alianzaEventoEncolado = false;
    const codigoAlianzaNorm = normalizarCodigoAlianza(atr.cat_codigo || atr.codigo_referido);

    if (emitirEventoAlianza && codigoAlianzaNorm && pagoId) {
      try {
        await alianzaService.encolarEvento({
          idEvento: `comision-pago-${comisionCreada.comision_id}`,
          tipo: 'pago.cobrado',
          codigo: codigoAlianzaNorm,
          datos: {
            id_pago: String(pagoId),
            numero_de_pago: Number(body.numero_de_pago) > 0 ? Number(body.numero_de_pago) : 1,
            plan: body.plan === 'mensualidades' ? 'mensualidades' : 'contado',
            programa: atr.programa_codigo || null,
            cohorte: body.cohorte ? String(body.cohorte).trim() : null,
            moneda: String(atr.moneda || 'MXN').toUpperCase(),
            importe: Number(pagadoFinal || 0),
            tipo_de_cambio: Number(body.tipo_de_cambio) > 0 ? Number(body.tipo_de_cambio) : 1,
            importe_mxn: Number(pagadoFinal || 0),
            iva_mxn: Number(body.iva_mxn || 0),
            retenciones_mxn: Number(body.retenciones_mxn || 0),
            pasarela_mxn: Number(body.pasarela_mxn || 0)
          }
        });
        await alianzaService.procesarColaPendientes(10);
        alianzaEventoEncolado = true;
      } catch (alianzaErr) {
        console.warn('Evento pago.cobrado en calcular-pago pendiente de reintento:', alianzaErr.message);
      }
    }

    return res.status(201).json({
      ok: true,
      data: comisionCreada,
      aliado: {
        aliado_id: aliadoId,
        nombre_aliado: atr.nombre_aliado,
        codigo_referido: atr.cat_codigo || atr.codigo_referido
      },
      alianza_evento_encolado: alianzaEventoEncolado
    });
  });

  router.get('/comisiones', async (req, res) => {
    const { aliado_id = '', estatus = '', q = '' } = req.query || {};
    const condiciones = [];
    const valores = [];

    if (esUuid(aliado_id)) {
      valores.push(String(aliado_id).trim());
      condiciones.push(`c.aliado_id = $${valores.length}::uuid`);
    }

    if (limpiarTexto(estatus, 40)) {
      valores.push(limpiarTexto(estatus, 40));
      condiciones.push(`c.estatus = $${valores.length}`);
    }

    if (limpiarTexto(q, 120)) {
      valores.push(`%${limpiarTexto(q, 120)}%`);
      const idx = valores.length;
      condiciones.push(`(
        COALESCE(al.nombre_aliado, '') ILIKE $${idx}
        OR COALESCE(c.codigo_referido, '') ILIKE $${idx}
        OR COALESCE(ar.correo_prospecto, '') ILIKE $${idx}
        OR COALESCE(ar.nombre_prospecto, '') ILIKE $${idx}
      )`);
    }

    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT
             c.*,
             al.nombre_aliado,
             al.banco,
             al.clabe_interbancaria,
             ar.correo_prospecto,
             ar.nombre_prospecto,
             ar.programa_codigo
           FROM public.comisiones_aliado c
           LEFT JOIN public.aliados_comerciales al ON al.aliado_id = c.aliado_id
           LEFT JOIN public.atribuciones_referido ar ON ar.atribucion_id = c.atribucion_id
           ${where}
           ORDER BY c.created_at DESC`,
          valores
        );
        return r;
      });

      return res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/alianzas/comisiones');
    }
  });

  router.post('/comisiones/aprobar-disponibles', async (req, res) => {
    const body = req.body || {};
    const aliadoId = esUuid(body.aliado_id) ? String(body.aliado_id).trim() : null;
    const incluirNoVencidas = normalizarBooleano(body.forzar_todas, false);

    const condiciones = [`estatus = 'pendiente'`];
    const valores = [];

    if (!incluirNoVencidas) {
      condiciones.push(`(disponible_desde IS NULL OR disponible_desde <= NOW())`);
    }

    if (aliadoId) {
      valores.push(aliadoId);
      condiciones.push(`aliado_id = $${valores.length}::uuid`);
    }

    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `UPDATE public.comisiones_aliado
           SET estatus = 'aprobada',
               aprobada_at = COALESCE(aprobada_at, NOW()),
               updated_at = NOW()
           WHERE ${condiciones.join(' AND ')}
           RETURNING *`,
          valores
        );
        return r;
      });

      const montoAprobado = Number(
        rows.reduce((acc, row) => acc + Number(row.monto_comision || 0), 0).toFixed(2)
      );

      return res.json({
        ok: true,
        aprobadas_count: rows.length,
        monto_aprobado: montoAprobado,
        data: rows
      });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/alianzas/comisiones/aprobar-disponibles');
    }
  });

  router.patch('/comisiones/:comisionId', async (req, res) => {
    const { comisionId } = req.params;
    if (!esUuid(comisionId)) {
      return res.status(400).json({ ok: false, error: 'comisionId inválido' });
    }

    const body = req.body || {};
    const estatusValido = ['pendiente', 'aprobada', 'pagada', 'cancelada'].includes(body.estatus)
      ? body.estatus
      : null;

    if (!estatusValido && body.notas === undefined) {
      return res.status(400).json({ ok: false, error: 'No hay cambios válidos para actualizar' });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `UPDATE public.comisiones_aliado
           SET estatus = COALESCE($1, estatus),
               aprobada_at = CASE WHEN $1 = 'aprobada' THEN COALESCE(aprobada_at, NOW()) ELSE aprobada_at END,
               pagada_at = CASE WHEN $1 = 'pagada' THEN COALESCE(pagada_at, NOW()) ELSE pagada_at END,
               notas = COALESCE($2, notas),
               updated_at = NOW()
           WHERE comision_id = $3::uuid
           RETURNING *`,
          [
            estatusValido,
            body.notas !== undefined ? limpiarTexto(body.notas, 500) : null,
            String(comisionId).trim()
          ]
        );
        return rows[0] || null;
      });

      if (!row) {
        return res.status(404).json({ ok: false, error: 'Comisión no encontrada' });
      }

      return res.json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/alianzas/comisiones/:comisionId');
    }
  });

  router.post('/liquidaciones', async (req, res) => {
    const body = req.body || {};
    const aliadoId = esUuid(body.aliado_id) ? String(body.aliado_id).trim() : null;
    if (!aliadoId) {
      return res.status(400).json({ ok: false, error: 'aliado_id válido es obligatorio' });
    }

    const idsSolicitados = Array.isArray(body.comision_ids)
      ? body.comision_ids.filter(esUuid).map((id) => String(id).trim())
      : [];

    const metodoPago = limpiarTexto(body.metodo_pago, 60) || 'transferencia';
    const referenciaPago = limpiarTexto(body.referencia_pago, 140);
    const fechaCorte = limpiarTexto(body.fecha_corte, 30);
    const fechaPago = limpiarTexto(body.fecha_pago, 30);
    const notas = limpiarTexto(body.notas, 1000);

    try {
      const out = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const aliadoRes = await client.query(
          `SELECT * FROM public.aliados_comerciales WHERE aliado_id = $1::uuid FOR UPDATE`,
          [aliadoId]
        );
        if (!aliadoRes.rows.length) {
          return { status: 404, body: { ok: false, error: 'Aliado no encontrado' } };
        }
        const aliado = aliadoRes.rows[0];

        let comRes;
        if (idsSolicitados.length > 0) {
          comRes = await client.query(
            `SELECT *
             FROM public.comisiones_aliado
             WHERE aliado_id = $1::uuid
               AND estatus IN ('pendiente', 'aprobada')
               AND liquidacion_id IS NULL
               AND comision_id = ANY($2::uuid[])
             FOR UPDATE`,
            [aliadoId, idsSolicitados]
          );
        } else {
          comRes = await client.query(
            `SELECT *
             FROM public.comisiones_aliado
             WHERE aliado_id = $1::uuid
               AND estatus IN ('pendiente', 'aprobada')
               AND liquidacion_id IS NULL
             FOR UPDATE`,
            [aliadoId]
          );
        }

        if (!comRes.rows.length) {
          return {
            status: 400,
            body: { ok: false, error: 'No hay comisiones elegibles pendientes o aprobadas para liquidar' }
          };
        }

        const comisiones = comRes.rows;
        const montoTotal = Number(
          comisiones.reduce((acc, row) => acc + Number(row.monto_comision || 0), 0).toFixed(2)
        );
        const folio = generarFolioLiquidacion();

        const liqRes = await client.query(
          `INSERT INTO public.liquidaciones_aliado (
             aliado_id, folio_liquidacion, fecha_corte, fecha_pago,
             total_comisiones, monto_total, moneda,
             metodo_pago, referencia_pago, estatus, notas
           )
           VALUES (
             $1::uuid, $2, COALESCE($3::date, CURRENT_DATE), COALESCE($4::date, CURRENT_DATE),
             $5::int, $6::numeric, $7,
             $8, $9, 'pagada', $10
           )
           RETURNING *`,
          [
            aliadoId,
            folio,
            fechaCorte,
            fechaPago,
            comisiones.length,
            montoTotal,
            aliado.moneda || 'MXN',
            metodoPago,
            referenciaPago,
            notas
          ]
        );

        const liquidacion = liqRes.rows[0];
        const comisionIds = comisiones.map((c) => c.comision_id);

        await client.query(
          `UPDATE public.comisiones_aliado
           SET liquidacion_id = $1::uuid,
               estatus = 'pagada',
               pagada_at = COALESCE(pagada_at, NOW()),
               updated_at = NOW()
           WHERE comision_id = ANY($2::uuid[])`,
          [liquidacion.liquidacion_id, comisionIds]
        );

        return {
          status: 201,
          body: { ok: true, data: liquidacion, comisiones_liquidadas: comisiones.length }
        };
      });

      return res.status(out.status).json(out.body);
    } catch (err) {
      return handleTxError(res, err, 'POST /api/alianzas/liquidaciones');
    }
  });

  router.get('/liquidaciones', async (req, res) => {
    const { aliado_id = '' } = req.query || {};
    const valores = [];
    let where = '';

    if (esUuid(aliado_id)) {
      valores.push(String(aliado_id).trim());
      where = `WHERE l.aliado_id = $1::uuid`;
    }

    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT
             l.*,
             al.nombre_aliado,
             al.codigo_referido,
             al.banco,
             al.clabe_interbancaria
           FROM public.liquidaciones_aliado l
           LEFT JOIN public.aliados_comerciales al ON al.aliado_id = l.aliado_id
           ${where}
           ORDER BY l.created_at DESC`,
          valores
        );
        return r;
      });

      return res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/alianzas/liquidaciones');
    }
  });

  // ==========================================================================
  // 4. RECONCILIACIÓN Y SINCRONIZACIÓN DE REFERIDOS CON HUBSPOT
  // ==========================================================================

  async function buscarContactoHubSpotPorEmail(email, token) {
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!cleanEmail) return null;

    const searchRes = await fetch('https://api.hubapi.com/crm/v3/objects/contacts/search', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        filterGroups: [
          {
            filters: [{ propertyName: 'email', operator: 'EQ', value: cleanEmail }]
          }
        ],
        properties: [
          'email',
          'firstname',
          'lastname',
          'utm_source',
          'utm_medium',
          'utm_campaign',
          'hs_analytics_source',
          'hs_analytics_source_data_1',
          'hs_analytics_source_data_2'
        ],
        limit: 1
      })
    });

    if (!searchRes.ok) {
      const txt = await searchRes.text();
      throw new Error(`Error buscando contacto en HubSpot (${searchRes.status}): ${txt}`);
    }

    const searchData = await searchRes.json();
    return searchData?.results?.[0] || null;
  }

  async function actualizarContactoHubSpotReferido(contactId, codigoReferido, token) {
    const patchRes = await fetch(
      `https://api.hubapi.com/crm/v3/objects/contacts/${encodeURIComponent(contactId)}`,
      {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          properties: {
            utm_source: codigoReferido
          }
        })
      }
    );

    if (!patchRes.ok) {
      const txt = await patchRes.text();
      throw new Error(`Error actualizando contacto en HubSpot (${patchRes.status}): ${txt}`);
    }

    return patchRes.json();
  }

  router.post('/hubspot/reconciliar', async (req, res) => {
    const body = req.body || {};
    const token = process.env.HUBSPOT_ACCESS_TOKEN || process.env.HUBSPOT_TOKEN;
    if (!token) {
      return res.status(400).json({
        ok: false,
        error: 'Falta HUBSPOT_ACCESS_TOKEN en las variables de entorno'
      });
    }

    const codigoFiltro = limpiarTexto(body.codigo_referido || body.utm_source, 100);
    const limite = Math.max(1, Math.min(200, Math.round(normalizarNumero(body.limite, 50))));

    try {
      const txContext = resolverTxContext(req);
      const atribuciones = await withTenantTransaction(pool, txContext, async (client) => {
        const valores = [limite];
        let whereExtra = '';
        if (codigoFiltro) {
          valores.push(codigoFiltro);
          whereExtra = `AND (UPPER(ar.codigo_referido) = UPPER($2) OR UPPER(COALESCE(ar.utm_source, '')) = UPPER($2))`;
        }

        const { rows } = await client.query(
          `SELECT ar.*, al.aliado_id AS cat_aliado_id, al.codigo_referido AS cat_codigo, al.nombre_aliado
           FROM public.atribuciones_referido ar
           LEFT JOIN public.aliados_comerciales al ON al.aliado_id = ar.aliado_id
           WHERE ar.correo_prospecto IS NOT NULL
             AND TRIM(ar.correo_prospecto) <> ''
             ${whereExtra}
           ORDER BY ar.atribuido_at DESC NULLS LAST, ar.created_at DESC
           LIMIT $1`,
          valores
        );
        return rows;
      });

      const resultados = [];
      let actualizadosEnHubSpot = 0;
      let yaSincronizados = 0;
      let noEncontradosEnHubSpot = 0;
      let errores = 0;

      for (const atr of atribuciones) {
        const email = String(atr.correo_prospecto).trim().toLowerCase();
        const codigoCanonico = atr.cat_codigo || atr.codigo_referido;

        try {
          const contacto = await buscarContactoHubSpotPorEmail(email, token);
          if (!contacto) {
            noEncontradosEnHubSpot += 1;
            resultados.push({
              atribucion_id: atr.atribucion_id,
              email,
              codigo_referido: codigoCanonico,
              estado: 'no_encontrado_en_hubspot'
            });
            continue;
          }

          const hsUtmSource = contacto.properties?.utm_source || null;
          if (hsUtmSource && String(hsUtmSource).trim().toUpperCase() === String(codigoCanonico).trim().toUpperCase()) {
            yaSincronizados += 1;
            resultados.push({
              atribucion_id: atr.atribucion_id,
              email,
              hubspot_contact_id: String(contacto.id),
              codigo_referido: codigoCanonico,
              estado: 'ya_sincronizado'
            });
            continue;
          }

          await actualizarContactoHubSpotReferido(contacto.id, codigoCanonico, token);
          actualizadosEnHubSpot += 1;

          await withTenantTransaction(pool, txContext, async (client) => {
            await client.query(
              `INSERT INTO public.hubspot_sync_logs (
                 entidad, registro_local_id, hubspot_object_id, direccion, evento, payload_json, estatus_sync
               )
               VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
              [
                'atribuciones_referido',
                String(atr.atribucion_id),
                String(contacto.id),
                'db_a_hubspot',
                'reconciliar_utm_source_aliado',
                JSON.stringify({
                  email,
                  codigo_referido: codigoCanonico,
                  aliado_id: atr.cat_aliado_id || atr.aliado_id,
                  utm_source_anterior: hsUtmSource
                }),
                'exitoso'
              ]
            );
          });

          resultados.push({
            atribucion_id: atr.atribucion_id,
            email,
            hubspot_contact_id: String(contacto.id),
            codigo_referido: codigoCanonico,
            utm_source_anterior: hsUtmSource,
            estado: 'actualizado_en_hubspot'
          });
        } catch (itemErr) {
          errores += 1;
          resultados.push({
            atribucion_id: atr.atribucion_id,
            email,
            codigo_referido: codigoCanonico,
            estado: 'error',
            error: itemErr.message
          });
        }
      }

      return res.json({
        ok: true,
        resumen: {
          total_revisados: atribuciones.length,
          actualizados_en_hubspot: actualizadosEnHubSpot,
          ya_sincronizados: yaSincronizados,
          no_encontrados_en_hubspot: noEncontradosEnHubSpot,
          errores
        },
        data: resultados
      });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/alianzas/hubspot/reconciliar');
    }
  });

  // ==========================================================================
  // 5. DETALLE POR ALIADO
  // ==========================================================================

  router.get('/:aliadoId', async (req, res) => {
    const { aliadoId } = req.params;
    if (!esUuid(aliadoId)) {
      return res.status(400).json({ ok: false, error: 'aliadoId inválido' });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `SELECT * FROM public.aliados_comerciales WHERE aliado_id = $1::uuid`,
          [String(aliadoId).trim()]
        );
        return rows[0] || null;
      });
      if (!row) {
        return res.status(404).json({ ok: false, error: 'Aliado no encontrado' });
      }
      return res.json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/alianzas/:aliadoId');
    }
  });

  router.patch('/:aliadoId', async (req, res) => {
    const { aliadoId } = req.params;
    if (!esUuid(aliadoId)) {
      return res.status(400).json({ ok: false, error: 'aliadoId inválido' });
    }

    const body = req.body || {};
    const tipoComision = ['porcentaje', 'monto_fijo'].includes(body.tipo_comision) ? body.tipo_comision : null;
    const baseCalculo = ['monto_neto', 'monto_bruto', 'monto_pagado'].includes(body.base_calculo)
      ? body.base_calculo
      : null;
    const estatus = ['activo', 'pausado', 'inactivo'].includes(body.estatus) ? body.estatus : null;

    try {
      const out = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const actualRes = await client.query(
          `SELECT * FROM public.aliados_comerciales WHERE aliado_id = $1::uuid`,
          [String(aliadoId).trim()]
        );
        if (!actualRes.rows.length) {
          return { notFound: true };
        }
        const actual = actualRes.rows[0];
        const codigoFinal = body.codigo_referido !== undefined && limpiarTexto(body.codigo_referido, 80)
          ? limpiarTexto(body.codigo_referido, 80).toUpperCase().replace(/\s+/g, '-')
          : actual.codigo_referido;

        const urlDestinoFinal = body.url_destino !== undefined
          ? (limpiarTexto(body.url_destino, 500) || actual.url_destino || process.env.FRONTEND_URL || 'https://boardroom-business.school')
          : actual.url_destino;

        const urlReferidoFinal = body.url_referido !== undefined
          ? limpiarTexto(body.url_referido, 500)
          : (actual.url_referido || construirUrlReferido(urlDestinoFinal, codigoFinal));

        const emailContactoFinal = body.contacto_email !== undefined || body.email_contacto !== undefined
          ? limpiarTexto(body.contacto_email ?? body.email_contacto, 160)
          : actual.email_contacto;

        const { rows } = await client.query(
          `UPDATE public.aliados_comerciales
           SET nombre_aliado = COALESCE($1, nombre_aliado),
               razon_social = COALESCE($2, razon_social),
               rfc = COALESCE($3, rfc),
               codigo_referido = $4,
               email_contacto = $5,
               contacto_nombre = COALESCE($6, contacto_nombre),
               contacto_email = $7,
               contacto_telefono = COALESCE($8, contacto_telefono),
               tipo_comision = COALESCE($9, tipo_comision),
               valor_comision = COALESCE($10::numeric, valor_comision),
               base_calculo = COALESCE($11, base_calculo),
               dias_garantia = COALESCE($12::int, dias_garantia),
               url_destino = $13,
               url_referido = $14,
               banco = COALESCE($15, banco),
               clabe_interbancaria = COALESCE($16, clabe_interbancaria),
               titular_cuenta = COALESCE($17, titular_cuenta),
               estatus = COALESCE($18, estatus),
               notas = COALESCE($19, notas),
               updated_at = NOW()
           WHERE aliado_id = $20::uuid
           RETURNING *`,
          [
            body.nombre_aliado !== undefined ? limpiarTexto(body.nombre_aliado, 180) : null,
            body.razon_social !== undefined ? limpiarTexto(body.razon_social, 180) : null,
            body.rfc !== undefined ? limpiarTexto(body.rfc, 20) : null,
            codigoFinal,
            emailContactoFinal,
            body.contacto_nombre !== undefined ? limpiarTexto(body.contacto_nombre, 160) : null,
            emailContactoFinal,
            body.contacto_telefono !== undefined ? limpiarTexto(body.contacto_telefono, 40) : null,
            tipoComision,
            body.valor_comision !== undefined ? normalizarNumero(body.valor_comision, actual.valor_comision) : null,
            baseCalculo,
            body.dias_garantia !== undefined ? Math.max(0, Math.round(normalizarNumero(body.dias_garantia, actual.dias_garantia))) : null,
            urlDestinoFinal,
            urlReferidoFinal,
            body.banco !== undefined ? limpiarTexto(body.banco, 120) : null,
            body.clabe_interbancaria !== undefined ? limpiarTexto(body.clabe_interbancaria, 30) : null,
            body.titular_cuenta !== undefined ? limpiarTexto(body.titular_cuenta, 180) : null,
            estatus,
            body.notas !== undefined ? limpiarTexto(body.notas, 1000) : null,
            String(aliadoId).trim()
          ]
        );
        return { data: rows[0] };
      });

      if (out.notFound) {
        return res.status(404).json({ ok: false, error: 'Aliado no encontrado' });
      }

      return res.json({ ok: true, data: out.data });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ ok: false, error: 'Ya existe otro aliado con ese codigo_referido' });
      }
      return handleTxError(res, err, 'PATCH /api/alianzas/:aliadoId');
    }
  });

  router.get('/:aliadoId/referidos', async (req, res) => {
    const { aliadoId } = req.params;
    if (!esUuid(aliadoId)) {
      return res.status(400).json({ ok: false, error: 'aliadoId inválido' });
    }

    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT
             ar.*,
             al.nombre_aliado,
             al.tipo_comision,
             al.valor_comision,
             al.base_calculo,
             COALESCE(pg.monto_pagado_acumulado, 0)::numeric(12,2) AS monto_pagado_acumulado,
             COALESCE(cm.comision_generada, 0)::numeric(12,2) AS comision_generada
           FROM public.atribuciones_referido ar
           LEFT JOIN public.aliados_comerciales al ON al.aliado_id = ar.aliado_id
           LEFT JOIN (
             SELECT inscripcion_id, SUM(monto_pagado) AS monto_pagado_acumulado
             FROM public.pagos_alumno
             WHERE estatus = 'aplicado'
             GROUP BY inscripcion_id
           ) pg ON pg.inscripcion_id = ar.inscripcion_id
           LEFT JOIN (
             SELECT atribucion_id, SUM(monto_comision) AS comision_generada
             FROM public.comisiones_aliado
             GROUP BY atribucion_id
           ) cm ON cm.atribucion_id = ar.atribucion_id
           WHERE ar.aliado_id = $1::uuid
           ORDER BY ar.atribuido_at DESC NULLS LAST, ar.created_at DESC`,
          [String(aliadoId).trim()]
        );
        return r;
      });

      return res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/alianzas/:aliadoId/referidos');
    }
  });

  return router;
};

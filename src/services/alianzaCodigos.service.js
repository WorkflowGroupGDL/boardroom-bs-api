const crypto = require('crypto');
const { withTenantTransaction, assertValidUuid } = require('../middleware/tenantContext');

const RETRY_DELAYS_MINUTES = [1, 5, 30, 120, 360, 1440]; // hasta 72h en ciclos posteriores
const MAX_RETRY_WINDOW_MS = 72 * 60 * 60 * 1000;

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

function normalizarCodigoAlianza(rawCodigo) {
  if (!rawCodigo || typeof rawCodigo !== 'string') return '';
  const limpio = rawCodigo.trim().toUpperCase();
  if (!limpio) return '';
  const compact = limpio.replace(/[^A-Z0-9]/g, '');
  if (compact.startsWith('TRB') && compact.length >= 11) {
    const cuerpo = compact.slice(3);
    return `TRB-${cuerpo.slice(0, 4)}-${cuerpo.slice(4, 8)}`;
  }
  return limpio;
}

function firmarPayloadAlianza(rawBodyString, secret, timestampSec = Math.floor(Date.now() / 1000)) {
  const baseToSign = `${timestampSec}.${rawBodyString}`;
  const digest = crypto.createHmac('sha256', secret).update(baseToSign).digest('hex');
  return `t=${timestampSec}, v1=${digest}`;
}

function sanitizarDatosEvento(tipo, datos = {}) {
  switch (tipo) {
    case 'codigo.canjeado':
      return {
        programa: datos.programa ?? null,
        id_inscripcion: datos.id_inscripcion ?? null
      };
    case 'inscripcion.registrada':
      return {
        programa: datos.programa ?? null,
        cohorte: datos.cohorte ?? null,
        escalon_aplicado: datos.escalon_aplicado ?? null,
        numero_personas_grupo: datos.numero_personas_grupo ?? 1
      };
    case 'pago.cobrado':
      return {
        id_pago: datos.id_pago ?? null,
        numero_de_pago: datos.numero_de_pago ?? 1,
        plan: datos.plan ?? 'contado',
        programa: datos.programa ?? null,
        cohorte: datos.cohorte ?? null,
        moneda: datos.moneda ?? 'MXN',
        importe: datos.importe ?? 0,
        tipo_de_cambio: datos.tipo_de_cambio ?? 1,
        importe_mxn: datos.importe_mxn ?? 0,
        iva_mxn: datos.iva_mxn ?? 0,
        retenciones_mxn: datos.retenciones_mxn ?? 0,
        pasarela_mxn: datos.pasarela_mxn ?? 0
      };
    case 'pago.reembolsado':
      return {
        id_pago: datos.id_pago ?? null,
        importe_reembolsado_mxn: datos.importe_reembolsado_mxn ?? 0,
        motivo: datos.motivo ?? null
      };
    case 'inscripcion.cancelada':
      return {
        motivo: datos.motivo ?? null
      };
    case 'cohorte.confirmada':
      return {
        cohorte: datos.cohorte ?? null,
        fecha_inicio: datos.fecha_inicio ?? null
      };
    default:
      return {};
  }
}

function createAlianzaCodigosService(pool) {
  const baseUrl = (process.env.ALIANZA_API_BASE_URL || '').trim().replace(/\/+$/, '');
  const apiKey = (process.env.ALIANZA_API_KEY || '').trim();
  const signingSecret = (process.env.ALIANZA_WEBHOOK_SECRET || '').trim();
  const timeoutMs = Number(process.env.ALIANZA_REQUEST_TIMEOUT_MS || 4000);

  async function runDb(txContext, fn) {
    if (txContext && typeof txContext.query === 'function') {
      return fn(txContext);
    }
    const ctx = txContext || { tenantId: null, isMatrixAdmin: false, failClosed: true };
    return withTenantTransaction(pool, ctx, fn);
  }

  async function validarCodigo(rawCodigo, txContext = null) {
    const codigo = normalizarCodigoAlianza(rawCodigo);
    if (!codigo) {
      return { ok: false, status: 400, error: 'Código requerido.' };
    }

    if (!baseUrl || !apiKey) {
      await runDb(txContext, (client) =>
        client.query(
          `INSERT INTO public.alianza_codigos (codigo, estado, modo_respaldo, validado_en, updated_at)
           VALUES ($1, 'respaldo_pendiente', TRUE, NOW(), NOW())
           ON CONFLICT (codigo) DO UPDATE
           SET modo_respaldo = TRUE,
               validado_en = NOW(),
               updated_at = NOW()`,
          [codigo]
        )
      );

      return {
        ok: true,
        respaldo: true,
        data: {
          codigo,
          estado: 'respaldo_pendiente',
          mensaje: 'Validación en modo respaldo; se conciliará posteriormente.'
        }
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const resp = await fetch(`${baseUrl}/codigos/validar`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ codigo }),
        signal: controller.signal
      });

      const payload = await resp.json().catch(() => ({}));

      if (!resp.ok) {
        return {
          ok: false,
          status: resp.status,
          error: payload?.error || 'El código no pudo ser validado.',
          data: payload
        };
      }

      await runDb(txContext, (client) =>
        client.query(
          `INSERT INTO public.alianza_codigos (
             codigo, estado, vence_en, reserva_hasta, escalon_individual, modo_respaldo, validado_en, updated_at
           )
           VALUES ($1, $2, $3::date, $4::date, $5::numeric, FALSE, NOW(), NOW())
           ON CONFLICT (codigo) DO UPDATE
           SET estado = EXCLUDED.estado,
               vence_en = COALESCE(EXCLUDED.vence_en, public.alianza_codigos.vence_en),
               reserva_hasta = COALESCE(EXCLUDED.reserva_hasta, public.alianza_codigos.reserva_hasta),
               escalon_individual = COALESCE(EXCLUDED.escalon_individual, public.alianza_codigos.escalon_individual),
               modo_respaldo = FALSE,
               validado_en = NOW(),
               updated_at = NOW()`,
          [
            codigo,
            payload.estado || 'valido',
            payload.vence || null,
            payload.reserva_hasta || null,
            payload.escalon_individual ?? null
          ]
        )
      );

      return { ok: true, status: 200, respaldo: false, data: payload };
    } catch (_) {
      await runDb(txContext, (client) =>
        client.query(
          `INSERT INTO public.alianza_codigos (codigo, estado, modo_respaldo, validado_en, updated_at)
           VALUES ($1, 'respaldo_pendiente', TRUE, NOW(), NOW())
           ON CONFLICT (codigo) DO UPDATE
           SET modo_respaldo = TRUE,
               validado_en = NOW(),
               updated_at = NOW()`,
          [codigo]
        )
      );

      return {
        ok: true,
        respaldo: true,
        data: {
          codigo,
          estado: 'respaldo_pendiente',
          mensaje: 'Servicio externo sin respuesta; se aplicó modo respaldo.'
        }
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function encolarEvento({ idEvento, tipo, codigo, ocurridoEn, datos }, txContext = null) {
    const codigoLimpio = normalizarCodigoAlianza(codigo);
    const eventoId = idEvento || crypto.randomUUID();
    const datosLimpios = sanitizarDatosEvento(tipo, datos);
    const fechaEvento = ocurridoEn ? new Date(ocurridoEn) : new Date();

    return runDb(txContext, async (client) => {
      const { rows } = await client.query(
        `INSERT INTO public.alianza_eventos_cola (
           id_evento, version, tipo, codigo, ocurrido_en, datos_json, estatus, proximo_intento_at
         )
         VALUES ($1, '1', $2, $3, $4::timestamptz, $5::jsonb, 'pendiente', NOW())
         ON CONFLICT (id_evento) DO UPDATE
         SET updated_at = NOW()
         RETURNING *`,
        [eventoId, tipo, codigoLimpio, fechaEvento.toISOString(), JSON.stringify(datosLimpios)]
      );

      return rows[0];
    });
  }

  async function entregarEventoFila(row, txContext = null) {
    if (!baseUrl || !signingSecret) {
      return { entregado: false, httpStatus: null, error: 'Falta ALIANZA_API_BASE_URL o ALIANZA_WEBHOOK_SECRET' };
    }

    const bodyObj = {
      id_evento: row.id_evento,
      version: row.version || '1',
      tipo: row.tipo,
      ocurrido_en: new Date(row.ocurrido_en).toISOString(),
      codigo: row.codigo,
      datos: row.datos_json || {}
    };

    const rawBody = JSON.stringify(bodyObj);
    const headers = {
      'Content-Type': 'application/json',
      'X-TRB-Firma': firmarPayloadAlianza(rawBody, signingSecret)
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 9500);

    try {
      const resp = await fetch(`${baseUrl}/eventos`, {
        method: 'POST',
        headers,
        body: rawBody,
        signal: controller.signal
      });

      if (resp.status >= 200 && resp.status < 300) {
        await runDb(txContext, (client) =>
          client.query(
            `UPDATE public.alianza_eventos_cola
             SET estatus = 'enviado',
                 intentos = intentos + 1,
                 ultimo_http_status = $1,
                 ultimo_error = NULL,
                 enviado_en = NOW(),
                 updated_at = NOW()
             WHERE evento_cola_id = $2::uuid`,
            [resp.status, row.evento_cola_id]
          )
        );
        return { entregado: true, httpStatus: resp.status };
      }

      const errText = await resp.text().catch(() => '');
      throw new Error(`HTTP ${resp.status}: ${errText.slice(0, 300)}`);
    } catch (err) {
      const nuevosIntentos = Number(row.intentos || 0) + 1;
      const creadoMs = new Date(row.created_at).getTime();
      const expirado72h = Date.now() - creadoMs >= MAX_RETRY_WINDOW_MS;

      if (expirado72h) {
        await runDb(txContext, (client) =>
          client.query(
            `UPDATE public.alianza_eventos_cola
             SET estatus = 'agotado',
                 intentos = $1,
                 ultimo_error = $2,
                 updated_at = NOW()
             WHERE evento_cola_id = $3::uuid`,
            [nuevosIntentos, err.message, row.evento_cola_id]
          )
        );
      } else {
        const delayMin = RETRY_DELAYS_MINUTES[Math.min(nuevosIntentos - 1, RETRY_DELAYS_MINUTES.length - 1)];
        await runDb(txContext, (client) =>
          client.query(
            `UPDATE public.alianza_eventos_cola
             SET estatus = 'error',
                 intentos = $1,
                 ultimo_error = $2,
                 proximo_intento_at = NOW() + ($3::int || ' minutes')::interval,
                 updated_at = NOW()
             WHERE evento_cola_id = $4::uuid`,
            [nuevosIntentos, err.message, delayMin, row.evento_cola_id]
          )
        );
      }

      return { entregado: false, httpStatus: null, error: err.message };
    } finally {
      clearTimeout(timer);
    }
  }

  async function procesarColaPendientes(limit = 25, txContext = null) {
    const rows = await runDb(txContext, async (client) => {
      const { rows: r } = await client.query(
        `SELECT *
         FROM public.alianza_eventos_cola
         WHERE estatus IN ('pendiente', 'error')
           AND proximo_intento_at <= NOW()
         ORDER BY created_at ASC
         LIMIT $1::int`,
        [limit]
      );
      return r;
    });

    const resultados = [];
    for (const row of rows) {
      const res = await entregarEventoFila(row, txContext);
      resultados.push({ id_evento: row.id_evento, tipo: row.tipo, ...res });
    }
    return resultados;
  }

  return {
    normalizarCodigoAlianza,
    validarCodigo,
    encolarEvento,
    procesarColaPendientes
  };
}

module.exports = {
  createAlianzaCodigosService,
  normalizarCodigoAlianza,
  firmarPayloadAlianza,
  sanitizarDatosEvento,
  resolverTxContext,
  handleTxError
};
const crypto = require('crypto');

function firmarPayload(secret, rawBody) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

async function encolarEventoAliado(pool, { aliadoId, evento, payload }) {
  const { rows: aliados } = await pool.query(
    `SELECT aliado_id, webhook_url, webhook_secret, webhook_activo
     FROM public.aliados_comerciales
     WHERE aliado_id = $1::uuid`,
    [aliadoId]
  );

  const aliado = aliados[0];
  if (!aliado || !aliado.webhook_activo || !aliado.webhook_url || !aliado.webhook_secret) {
    return null;
  }

  const idEvento = crypto.randomUUID();
  const { rows } = await pool.query(
    `INSERT INTO public.webhook_entregas_alianzas (aliado_id, evento, id_evento, payload_json)
     VALUES ($1::uuid, $2, $3::uuid, $4::jsonb)
     RETURNING *`,
    [aliadoId, evento, idEvento, JSON.stringify(payload)]
  );

  return { entrega: rows[0], aliado };
}

async function intentarEntrega(pool, entrega, aliado) {
  const rawBody = JSON.stringify({
    id: entrega.id_evento,
    evento: entrega.evento,
    timestamp: new Date().toISOString(),
    data: entrega.payload_json,
  });

  const signature = firmarPayload(aliado.webhook_secret, rawBody);
  const nuevoIntento = Number(entrega.intentos || 0) + 1;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    const resp = await fetch(aliado.webhook_url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-BBS-Event': entrega.evento,
        'X-BBS-Delivery-Id': String(entrega.id_evento),
        'X-BBS-Signature-256': signature,
      },
      body: rawBody,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (resp.ok) {
      await pool.query(
        `UPDATE public.webhook_entregas_alianzas
         SET intentos = $1::int,
             ultimo_codigo_http = $2::int,
             ultimo_error = NULL,
             estatus_entrega = 'entregado',
             entregado_at = NOW()
         WHERE entrega_id = $3::uuid`,
        [nuevoIntento, resp.status, entrega.entrega_id]
      );
      return true;
    }

    const textoErr = await resp.text().catch(() => '');
    const esperaMin = Math.min(60, 2 ** nuevoIntento);
    await pool.query(
      `UPDATE public.webhook_entregas_alianzas
       SET intentos = $1::int,
           ultimo_codigo_http = $2::int,
           ultimo_error = $3,
           estatus_entrega = CASE WHEN $1::int >= 5 THEN 'fallido' ELSE 'pendiente' END,
           proximo_intento_at = NOW() + ($4::int || ' minutes')::INTERVAL
       WHERE entrega_id = $5::uuid`,
      [nuevoIntento, resp.status, textoErr.slice(0, 500) || `HTTP ${resp.status}`, esperaMin, entrega.entrega_id]
    );
    return false;
  } catch (err) {
    const esperaMin = Math.min(60, 2 ** nuevoIntento);
    await pool.query(
      `UPDATE public.webhook_entregas_alianzas
       SET intentos = $1::int,
           ultimo_error = $2,
           estatus_entrega = CASE WHEN $1::int >= 5 THEN 'fallido' ELSE 'pendiente' END,
           proximo_intento_at = NOW() + ($3::int || ' minutes')::INTERVAL
       WHERE entrega_id = $4::uuid`,
      [nuevoIntento, String(err?.message || err).slice(0, 500), esperaMin, entrega.entrega_id]
    );
    return false;
  }
}

async function notificarAliado(pool, params) {
  const encolado = await encolarEventoAliado(pool, params);
  if (!encolado) return null;
  await intentarEntrega(pool, encolado.entrega, encolado.aliado);
  return encolado.entrega;
}

async function procesarReintentosWebhooks(pool, limite = 20) {
  const { rows } = await pool.query(
    `SELECT w.*, a.webhook_url, a.webhook_secret, a.webhook_activo
     FROM public.webhook_entregas_alianzas w
     JOIN public.aliados_comerciales a ON a.aliado_id = w.aliado_id
     WHERE w.estatus_entrega = 'pendiente'
       AND a.webhook_activo = TRUE
       AND (w.proximo_intento_at IS NULL OR w.proximo_intento_at <= NOW())
     ORDER BY w.proximo_intento_at ASC NULLS FIRST, w.created_at ASC
     LIMIT $1::int`,
    [limite]
  );

  let entregados = 0;
  for (const row of rows) {
    const ok = await intentarEntrega(pool, row, {
      webhook_url: row.webhook_url,
      webhook_secret: row.webhook_secret,
      webhook_activo: row.webhook_activo,
    });
    if (ok) entregados += 1;
  }

  return { procesados: rows.length, entregados };
}

module.exports = {
  firmarPayload,
  encolarEventoAliado,
  intentarEntrega,
  notificarAliado,
  procesarReintentosWebhooks,
};
const crypto = require('crypto');

function firmarPayload(secret, rawBody) {
  return 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
}

async function encolarEventoAliado(pool, { aliadoId, evento, payload }) {
  const { rows: aliados } = await pool.query(
    `SELECT aliado_id, webhook_url, webhook_secret, webhook_activo
     FROM aliados_comerciales
     WHERE aliado_id = $1`,
    [aliadoId]
  );

  const aliado = aliados[0];
  if (!aliado || !aliado.webhook_activo || !aliado.webhook_url || !aliado.webhook_secret) {
    return null;
  }

  const { rows } = await pool.query(
    `INSERT INTO webhook_entregas_alianzas (aliado_id, evento, id_evento, payload_json)
     VALUES ($1, $2, uuid_generate_v4(), $3::jsonb)
     RETURNING *`,
    [aliadoId, evento, JSON.stringify(payload)]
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
  const nuevoIntento = entrega.intentos + 1;

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    const resp = await fetch(aliado.webhook_url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-BBS-Event': entrega.evento,
        'X-BBS-Delivery-Id': entrega.id_evento,
        'X-BBS-Signature-256': signature,
      },
      body: rawBody,
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (resp.ok) {
      await pool.query(
        `UPDATE webhook_entregas_alianzas
         SET intentos = $1,
             ultimo_codigo_http = $2,
             ultimo_error = NULL,
             estatus_entrega = 'entregado',
             entregado_at = NOW()
         WHERE entrega_id = $3`,
        [nuevoIntento, resp.status, entrega.entrega_id]
      );
      return true;
    }

    const textoErr = await resp.text().catch(() => '');
    const esperaMin = Math.min(60, 2 ** nuevoIntento);
    await pool.query(
      `UPDATE webhook_entregas_alianzas
       SET intentos = $1,
           ultimo_codigo_http = $2,
           ultimo_error = $3,
           estatus_entrega = CASE WHEN $1 >= 5 THEN 'fallido' ELSE 'pendiente' END,
           proximo_intento_at = NOW() + ($4 || ' minutes')::INTERVAL
       WHERE entrega_id = $5`,
      [nuevoIntento, resp.status, textoErr.slice(0, 500) || `HTTP ${resp.status}`, esperaMin, entrega.entrega_id]
    );
    return false;
  } catch (err) {
    const esperaMin = Math.min(60, 2 ** nuevoIntento);
    await pool.query(
      `UPDATE webhook_entregas_alianzas
       SET intentos = $1,
           ultimo_error = $2,
           estatus_entrega = CASE WHEN $1 >= 5 THEN 'fallido' ELSE 'pendiente' END,
           proximo_intento_at = NOW() + ($3 || ' minutes')::INTERVAL
       WHERE entrega_id = $4`,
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

module.exports = {
  firmarPayload,
  encolarEventoAliado,
  intentarEntrega,
  notificarAliado,
};
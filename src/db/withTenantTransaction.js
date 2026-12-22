import crypto from 'node:crypto';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Valida estrictamente un UUID de tenant.
 * @param {unknown} value
 * @returns {string}
 */
export function assertValidUuid(value, fieldName = 'tenantId') {
  if (typeof value !== 'string' || !UUID_REGEX.test(value.trim())) {
    const err = new Error(`Invalid ${fieldName} UUID`);
    err.statusCode = 400;
    err.code = 'INVALID_TENANT_ID';
    throw err;
  }
  return value.trim().toLowerCase();
}

/**
 * Ejecuta una función dentro de una transacción PostgreSQL con contexto RLS local.
 *
 * - Si isMatrixAdmin === true: activa app.is_matrix_admin = 'true' y limpia app.current_tenant_id.
 * - Si isMatrixAdmin === false: exige tenantId UUID válido y fija app.current_tenant_id.
 * - Siempre usa set_config(..., true) (alcance LOCAL a la transacción).
 * - Hace ROLLBACK ante cualquier error y libera el cliente en finally.
 *
 * @param {import('pg').Pool} pool
 * @param {{ tenantId?: string | null, isMatrixAdmin?: boolean, statementTimeoutMs?: number }} ctx
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 * @template T
 */
export async function withTenantTransaction(pool, ctx, fn) {
  const isMatrixAdmin = Boolean(ctx?.isMatrixAdmin);
  const tenantId = isMatrixAdmin
    ? null
    : assertValidUuid(ctx?.tenantId, 'tenantId');

  const client = await pool.connect();
  const txId = crypto.randomUUID().slice(0, 8);

  try {
    await client.query('BEGIN');

    if (
      Number.isInteger(ctx?.statementTimeoutMs) &&
      ctx.statementTimeoutMs > 0
    ) {
      await client.query(`SELECT set_config('statement_timeout', $1, true)`, [
        String(ctx.statementTimeoutMs),
      ]);
    }

    await client.query(`SELECT set_config('app.is_matrix_admin', $1, true)`, [
      isMatrixAdmin ? 'true' : 'false',
    ]);

    await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [
      tenantId ?? '',
    ]);

    const result = await fn(client);

    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      console.error(`[rls-tx:${txId}] ROLLBACK failed:`, rollbackErr);
    }
    throw err;
  } finally {
    client.release();
  }
}

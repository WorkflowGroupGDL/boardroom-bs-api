// src/middleware/tenantContext.js
const crypto = require('crypto');

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function hashApiKey(rawKey) {
  return crypto.createHash('sha256').update(String(rawKey)).digest('hex');
}

function safeEqualSecret(a, b) {
  const digestA = crypto.createHash('sha256').update(String(a)).digest();
  const digestB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function assertValidUuid(value, fieldName = 'tenantId') {
  if (typeof value !== 'string' || !UUID_REGEX.test(value.trim())) {
    const err = new Error(`UUID inválido para ${fieldName}`);
    err.statusCode = 400;
    err.code = 'INVALID_TENANT_ID';
    throw err;
  }
  return value.trim().toLowerCase();
}

/**
 * Ejecuta `fn(client)` dentro de una transacción PostgreSQL con contexto RLS local.
 *
 * Modos soportados:
 * - isMatrixAdmin === true: app.is_matrix_admin = 'true', app.current_tenant_id = ''
 * - tenantId válido:        app.is_matrix_admin = 'false', app.current_tenant_id = tenantId
 * - failClosed === true:    app.is_matrix_admin = 'false', app.current_tenant_id = ''
 *
 * @param {import('pg').Pool} pool
 * @param {{
 *   tenantId?: string | null,
 *   isMatrixAdmin?: boolean,
 *   failClosed?: boolean,
 *   statementTimeoutMs?: number
 * }} ctx
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 * @template T
 */
async function withTenantTransaction(pool, ctx, fn) {
  const isMatrixAdmin = Boolean(ctx && ctx.isMatrixAdmin);
  const failClosed = Boolean(ctx && ctx.failClosed);

  let tenantId = '';
  if (!isMatrixAdmin) {
    if (ctx && ctx.tenantId) {
      tenantId = assertValidUuid(ctx.tenantId, 'franquicia_id');
    } else if (!failClosed) {
      const err = new Error('Se requiere tenantId o isMatrixAdmin para ejecutar la transacción');
      err.statusCode = 403;
      err.code = 'MISSING_TENANT_CONTEXT';
      throw err;
    }
  }

  const client = await pool.connect();
  let releaseErr;

  try {
    await client.query('BEGIN');

    if (
      ctx &&
      Number.isInteger(ctx.statementTimeoutMs) &&
      ctx.statementTimeoutMs > 0
    ) {
      await client.query(`SELECT set_config('statement_timeout', $1, true)`, [
        String(ctx.statementTimeoutMs)
      ]);
    }

    await client.query(`SELECT set_config('app.is_matrix_admin', $1, true)`, [
      isMatrixAdmin ? 'true' : 'false'
    ]);

    await client.query(`SELECT set_config('app.current_tenant_id', $1, true)`, [
      tenantId
    ]);

    const result = await fn(client);

    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      releaseErr = rollbackErr;
      console.error('Error en ROLLBACK de withTenantTransaction:', rollbackErr.message);
    }
    throw err;
  } finally {
    client.release(releaseErr);
  }
}

function attachDbHelper(req, pool, { tenantId = null, isMatrixAdmin = false, failClosed = false }) {
  req.db = {
    tenantId,
    isMatrixAdmin,
    runInTenantTx(fn, options = {}) {
      return withTenantTransaction(
        pool,
        {
          tenantId,
          isMatrixAdmin,
          failClosed,
          statementTimeoutMs: options.statementTimeoutMs ?? 15000
        },
        fn
      );
    }
  };
}

function createTenantMiddleware(pool) {
  return async function resolveTenant(req, res, next) {
    const rawKey = (req.header('x-api-key') || '').trim();

    if (!rawKey) {
      req.tenant = null;
      req.tenantAuthMode = 'public';
      attachDbHelper(req, pool, {
        tenantId: null,
        isMatrixAdmin: false,
        failClosed: true
      });
      return next();
    }

    // 1. Verificar clave maestra global antes de consultar BD
    const masterKey = (process.env.API_KEY || '').trim();
    if (masterKey && safeEqualSecret(rawKey, masterKey)) {
      const impersonatedHeader = (req.header('x-tenant-id') || '').trim();

      if (impersonatedHeader) {
        try {
          const scopedTenantId = assertValidUuid(impersonatedHeader, 'x-tenant-id');
          req.tenant = { franquicia_id: scopedTenantId };
          req.tenantAuthMode = 'master_key';
          attachDbHelper(req, pool, {
            tenantId: scopedTenantId,
            isMatrixAdmin: false
          });
          return next();
        } catch {
          return res.status(400).json({
            ok: false,
            error: 'Header x-tenant-id inválido'
          });
        }
      }

      req.tenant = null;
      req.tenantAuthMode = 'master_key';
      attachDbHelper(req, pool, {
        tenantId: null,
        isMatrixAdmin: true
      });
      return next();
    }

    // 2. Validar API key de franquicia
    try {
      const keyHash = hashApiKey(rawKey);
      const { rows } = await pool.query(
        `SELECT
           k.id AS key_id,
           k.scopes,
           f.id AS franquicia_id,
           f.codigo_referido,
           f.nombre AS franquicia_nombre,
           f.estatus,
           f.comision_pct,
           f.config_json
         FROM public.franquicia_api_keys k
         JOIN public.franquicias f ON f.id = k.franquicia_id
         WHERE k.key_hash = $1
           AND k.activa = TRUE
           AND f.estatus = 'activa'
         LIMIT 1`,
        [keyHash]
      );

      if (!rows.length) {
        return res.status(401).json({
          ok: false,
          error: 'API key de franquicia inválida o inactiva'
        });
      }

      const tenant = rows[0];
      const franquiciaId = assertValidUuid(tenant.franquicia_id, 'franquicia_id');

      req.tenant = tenant;
      req.tenantAuthMode = 'api_key';
      attachDbHelper(req, pool, {
        tenantId: franquiciaId,
        isMatrixAdmin: false
      });

      pool
        .query('UPDATE public.franquicia_api_keys SET last_used_at = NOW() WHERE id = $1', [
          tenant.key_id
        ])
        .catch(() => {});

      return next();
    } catch (err) {
      console.error('Error en resolveTenant:', err.message);
      return res.status(500).json({
        ok: false,
        error: 'Error validando API key de franquicia'
      });
    }
  };
}

/**
 * Middleware opcional para rutas privadas que no deben operar en modo `public`.
 */
function requireTenantOrMaster(req, res, next) {
  if (req.tenantAuthMode === 'api_key' || req.tenantAuthMode === 'master_key') {
    return next();
  }
  return res.status(401).json({
    ok: false,
    error: 'Se requiere API key válida'
  });
}

module.exports = {
  createTenantMiddleware,
  requireTenantOrMaster,
  withTenantTransaction,
  assertValidUuid,
  hashApiKey
};

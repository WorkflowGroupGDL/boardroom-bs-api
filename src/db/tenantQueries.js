// src/db/tenantQueries.js
const { withTenantTransaction, assertValidUuid } = require('../middleware/tenantContext');

/**
 * Ejecuta una operación de sistema/webhook/cron acotada a una franquicia específica.
 */
async function runForTenant(pool, franquiciaId, fn, options = {}) {
  const validId = assertValidUuid(franquiciaId, 'franquicia_id');
  return withTenantTransaction(
    pool,
    {
      tenantId: validId,
      isMatrixAdmin: false,
      statementTimeoutMs: options.statementTimeoutMs ?? 15000
    },
    fn
  );
}

/**
 * Ejecuta una operación global de consola matriz / conciliación.
 */
async function runAsMatrixAdmin(pool, fn, options = {}) {
  return withTenantTransaction(
    pool,
    {
      isMatrixAdmin: true,
      statementTimeoutMs: options.statementTimeoutMs ?? 30000
    },
    fn
  );
}

/**
 * Wrapper estándar para handlers Express que ya pasaron por createTenantMiddleware.
 */
function runFromRequest(req, fn, options = {}) {
  if (!req.db || typeof req.db.runInTenantTx !== 'function') {
    const err = new Error('Contexto de base de datos tenant no inicializado');
    err.statusCode = 500;
    throw err;
  }
  return req.db.runInTenantTx(fn, options);
}

module.exports = {
  runForTenant,
  runAsMatrixAdmin,
  runFromRequest
};

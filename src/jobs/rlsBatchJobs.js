// src/jobs/rlsBatchJobs.js
const { withTenantTransaction, assertValidUuid } = require('../middleware/tenantContext');

/**
 * Consolidación global para consola matriz (requiere rol sin BYPASSRLS o política admin).
 */
async function consolidarMetricasMatriz(pool) {
  return withTenantTransaction(
    pool,
    { isMatrixAdmin: true, statementTimeoutMs: 60000 },
    async (client) => {
      const { rows } = await client.query(
        `SELECT franquicia_id, count(*)::int AS total_alumnos
         FROM public.alumnos
         GROUP BY franquicia_id
         ORDER BY franquicia_id`
      );
      return rows;
    }
  );
}

/**
 * Ejecuta una tarea por franquicia de forma aislada (evita queries globales accidentales).
 */
async function ejecutarPorCadaFranquicia(pool, handlerPerTenant) {
  const { rows: franquicias } = await pool.query(
    `SELECT id FROM public.franquicias WHERE estatus = 'activa' ORDER BY id`
  );

  const resultados = [];
  for (const row of franquicias) {
    const tenantId = assertValidUuid(row.id, 'franquicia_id');
    const data = await withTenantTransaction(
      pool,
      { tenantId, isMatrixAdmin: false, statementTimeoutMs: 30000 },
      (client) => handlerPerTenant(client, tenantId)
    );
    resultados.push({ franquicia_id: tenantId, data });
  }
  return resultados;
}

module.exports = {
  consolidarMetricasMatriz,
  ejecutarPorCadaFranquicia,
};

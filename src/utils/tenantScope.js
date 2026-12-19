const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function esUuid(val) {
  return UUID_REGEX.test(String(val || '').trim());
}

function esTenantRestringido(req) {
  if (req?.tenantAuthMode !== 'api_key' || !req?.tenant?.franquicia_id) {
    return false;
  }
  const scopes = Array.isArray(req.tenant.scopes) ? req.tenant.scopes : [];
  return !scopes.includes('*');
}

function esAdminMatriz(req) {
  return req?.tenantAuthMode === 'admin' || req?.tenantAuthMode === 'session_admin';
}

function aplicarFiltroTenant(req, columnasAlias, condiciones, valores) {
  if (!esTenantRestringido(req)) return false;

  const franqId = req.tenant.franquicia_id;
  if (!esUuid(franqId)) {
    condiciones.push('1 = 0');
    return true;
  }

  const lista = Array.isArray(columnasAlias) ? columnasAlias : [columnasAlias];
  const validas = lista.filter(Boolean);
  if (!validas.length) {
    condiciones.push('1 = 0');
    return true;
  }

  valores.push(franqId);
  const idx = valores.length;
  if (validas.length === 1) {
    condiciones.push(`${validas[0]} = $${idx}::uuid`);
  } else {
    condiciones.push(`(${validas.map((col) => `${col} = $${idx}::uuid`).join(' OR ')})`);
  }
  return true;
}

function validarAccesoTenantRegistro(req, registroFranquiciaId) {
  if (!esTenantRestringido(req)) {
    return { ok: true };
  }
  if (!registroFranquiciaId || String(registroFranquiciaId) !== String(req.tenant.franquicia_id)) {
    return { ok: false, status: 404, error: 'Registro no encontrado' };
  }
  return { ok: true };
}

module.exports = {
  esTenantRestringido,
  esAdminMatriz,
  aplicarFiltroTenant,
  validarAccesoTenantRegistro
};

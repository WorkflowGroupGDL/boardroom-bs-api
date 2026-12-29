// src/services/rbacSession.service.js

const VALID_MODES = new Set(['none', 'read', 'scoped', 'write', 'admin']);

const SESSION_RBAC_SQL = `
  WITH rol_base AS (
    SELECT
      codigo,
      nombre,
      es_alumno_base,
      es_matriculable,
      activo,
      COALESCE(menu_scope, 'operativo') AS menu_scope,
      COALESCE(es_admin_panel, false)   AS es_admin_panel,
      COALESCE(menu_context, 'portal')  AS menu_context
    FROM public.catalogo_roles
    WHERE LOWER(TRIM(codigo)) = LOWER(TRIM($1))
      AND activo = true
  ),
  menus_visibles AS (
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_object(
          'menu_key',     m.menu_key,
          'contexto_key', m.contexto_key,
          'tipo',         m.tipo,
          'etiqueta',     m.etiqueta,
          'destino',      COALESCE(NULLIF(TRIM(rm.ruta), ''), m.destino),
          'url',          COALESCE(NULLIF(TRIM(rm.ruta), ''), m.destino),
          'titulo',       m.etiqueta,
          'icono',        m.icono,
          'es_externo',   m.es_externo,
          'orden',        COALESCE(rm.orden, m.orden)
        )
        ORDER BY COALESCE(rm.orden, m.orden), m.menu_key
      ),
      '[]'::jsonb
    ) AS menus
    FROM rol_base r
    JOIN public.catalogo_rol_menus rm
      ON rm.rol_codigo = r.codigo
     AND rm.visible = true
    JOIN public.catalogo_menus m
      ON m.menu_key = rm.menu_key
     AND m.activo = true
  ),
  modulos_rol AS (
    SELECT COALESCE(
      jsonb_object_agg(
        rmod.modulo_key,
        jsonb_build_object(
          'puede_acceder', rmod.puede_acceder,
          'can_access',    rmod.puede_acceder,
          'modo',          rmod.modo,
          'mode',          rmod.modo,
          'tabs',          COALESCE(rmod.tabs_json, '{}'::jsonb),
          'acciones',      COALESCE(rmod.acciones_json, '{}'::jsonb)
        )
      ),
      '{}'::jsonb
    ) AS modules
    FROM rol_base r
    JOIN public.catalogo_rol_modulos rmod
      ON rmod.rol_codigo = r.codigo
     AND rmod.puede_acceder = true
     AND rmod.modo <> 'none'
  )
  SELECT
    r.codigo AS rol_codigo,
    r.nombre AS rol_nombre,
    r.es_alumno_base,
    r.menu_scope,
    r.es_admin_panel,
    r.menu_context,
    mn.menus,
    md.modules
  FROM rol_base r
  CROSS JOIN menus_visibles mn
  CROSS JOIN modulos_rol md
`;

const USER_MODULE_OVERRIDES_SQL = `
  SELECT modulo, can_access, modo
  FROM public.usuario_modulos
  WHERE usuario_id = $1
`;

function normalizeMode(rawMode) {
  const mode = String(rawMode || 'none').trim().toLowerCase();
  return VALID_MODES.has(mode) ? mode : 'none';
}

function normalizeModuleEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const modo = normalizeMode(entry.modo ?? entry.mode);
  const allowed = Boolean(entry.puede_acceder ?? entry.can_access) && modo !== 'none';
  if (!allowed) return null;

  const acciones = entry.acciones && typeof entry.acciones === 'object' ? entry.acciones : {};
  return {
    puede_acceder: true,
    can_access: true,
    modo,
    mode: modo,
    tabs: entry.tabs && typeof entry.tabs === 'object' ? entry.tabs : {},
    acciones,
    tab_actions: entry.tab_actions && typeof entry.tab_actions === 'object' ? entry.tab_actions : {},
    actions: acciones,
  };
}

/**
 * @param {import('pg').Pool} pool
 * @param {{ rolCodigo?: string, usuarioId?: string|number|null, isStaff?: boolean, esAlcanceGlobal?: boolean }} [options]
 */
async function buildRbacPayload(
  pool,
  { rolCodigo = '', usuarioId = null, isStaff = false, esAlcanceGlobal = false } = {}
) {
  const normalizedCode = String(rolCodigo || '').trim();
  const empty = {
    rol_codigo: normalizedCode || null,
    rol_nombre: null,
    es_alumno_base: false,
    menu_scope: 'operativo',
    es_admin_panel: false,
    menu_context: 'portal',
    menus: [],
    modules: {},
  };

  if (!normalizedCode) {
    return empty;
  }

  const { rows } = await pool.query(SESSION_RBAC_SQL, [normalizedCode]);
  if (!rows.length) {
    return empty;
  }

  const row = rows[0];
  const modulesMap = {};

  const rawModules = row.modules && typeof row.modules === 'object' ? row.modules : {};
  for (const [modKey, modVal] of Object.entries(rawModules)) {
    const normalized = normalizeModuleEntry(modVal);
    if (normalized) {
      modulesMap[modKey] = normalized;
    }
  }

  if (isStaff && usuarioId) {
    const ovRes = await pool.query(USER_MODULE_OVERRIDES_SQL, [usuarioId]);
    for (const ov of ovRes.rows) {
      const modKey = String(ov.modulo || '').trim();
      if (!modKey) continue;

      const ovMode = normalizeMode(ov.modo);
      if (ov.can_access === true && ovMode !== 'none') {
        const prev = modulesMap[modKey] || { tabs: {}, acciones: {}, tab_actions: {}, actions: {} };
        modulesMap[modKey] = {
          ...prev,
          puede_acceder: true,
          can_access: true,
          modo: ovMode,
          mode: ovMode,
        };
      } else {
        delete modulesMap[modKey];
      }
    }
  }

  return {
    rol_codigo: row.rol_codigo,
    rol_nombre: row.rol_nombre,
    es_alumno_base: Boolean(row.es_alumno_base),
    menu_scope: row.menu_scope,
    es_admin_panel: Boolean(row.es_admin_panel),
    menu_context: row.menu_context,
    menus: Array.isArray(row.menus) ? row.menus : [],
    modules: isStaff || esAlcanceGlobal ? modulesMap : {},
  };
}

module.exports = {
  buildRbacPayload,
  normalizeModuleEntry,
  SESSION_RBAC_SQL,
};

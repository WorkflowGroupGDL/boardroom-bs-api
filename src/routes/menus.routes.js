const { Router } = require('express');
const fs = require('fs').promises;
const path = require('path');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'boardroom_secret_key_2026';
const MENUS_FILE = path.join(__dirname, '../config/menus.json');

const ROLES_CATALOGO = [
  'Admision',
  'Cliente',
  'Alumno',
  'Alumni',
  'Admin',
  'Editor',
  'Director',
  'SuperAdmin',
  'Docente',
  'Admin_Franquicia',
];

const ROLES_STAFF = new Set([
  'admin',
  'editor',
  'superadmin',
  'super_admin',
  'administrador',
  'admin_franquicia',
]);

const ROLES_NO_STAFF = new Set([
  'admision',
  'cliente',
  'alumno',
  'alumni',
  'director',
  'docente',
]);

function normalizarClaveRol(rol = '') {
  const limpio = String(rol || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  const alias = {
    super_admin: 'superadmin',
    administrador: 'admin',
    adminfranquicia: 'admin_franquicia',
    admisión: 'admision',
  };
  return alias[limpio] || limpio;
}

function defaultParseAdminModules(
  rawAcciones,
  { esAlcanceGlobal = false, isStaff = false, userRole = '' } = {}
) {
  let parsed = rawAcciones;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      parsed = null;
    }
  }
  if (parsed?.modules && typeof parsed.modules === 'object') {
    return parsed.modules;
  }
  const rolNorm = normalizarClaveRol(userRole);
  const isSuper = Boolean(esAlcanceGlobal && isStaff) || rolNorm === 'superadmin';
  if (!isSuper) return null;
  return {
    admin_usuarios: { can_access: true, mode: 'admin' },
    admin_catalogos: { can_access: true, mode: 'admin' },
    admin_cursos: { can_access: true, mode: 'admin' },
    admin_franquicias: { can_access: true, mode: 'admin' },
    noticias: { can_access: true, mode: 'admin' },
    newsletters: { can_access: true, mode: 'admin' },
  };
}

function normalizarMenuItem(item = {}) {
  const tipoRaw = String(item.tipo || 'link').trim().toLowerCase();
  const tipo = ['section', 'anchor', 'link', 'divider'].includes(tipoRaw) ? tipoRaw : 'link';
  const titulo = String(item.titulo || item.etiqueta || item.label || '').trim();
  const etiqueta = String(item.etiqueta || item.titulo || item.label || '').trim();
  const destinoRaw = item.destino ?? item.url ?? item.href ?? null;
  const destino = tipo === 'section' || tipo === 'divider' ? null : (destinoRaw || null);

  return {
    menu_key: item.menu_key || '',
    tipo,
    titulo,
    etiqueta,
    url: destino,
    destino,
    icono: tipo === 'section' || tipo === 'divider' ? null : (item.icono || item.icon || null),
    orden: Number.isFinite(Number(item.orden)) ? Number(item.orden) : 999,
    es_externo: Boolean(item.es_externo || item.external),
    contexto_key: item.contexto_key || 'portal',
  };
}

async function obtenerMenuDesdeBD(dbPool, rolClave) {
  if (!dbPool || !rolClave) return null;

  try {
    const { rows } = await dbPool.query(
      `SELECT
         m.menu_key,
         COALESCE(m.tipo, 'link') AS tipo,
         COALESCE(m.etiqueta, m.menu_key) AS etiqueta,
         COALESCE(m.etiqueta, m.menu_key) AS titulo,
         COALESCE(NULLIF(TRIM(rm.ruta), ''), m.destino) AS destino,
         COALESCE(NULLIF(TRIM(rm.ruta), ''), m.destino) AS url,
         m.icono,
         COALESCE(rm.orden, m.orden, 999) AS orden,
         COALESCE(m.es_externo, FALSE) AS es_externo,
         COALESCE(m.contexto_key, 'portal') AS contexto_key
       FROM public.catalogo_rol_menus rm
       INNER JOIN public.catalogo_menus m
         ON LOWER(TRIM(m.menu_key)) = LOWER(TRIM(rm.menu_key))
       WHERE LOWER(REPLACE(TRIM(rm.rol_codigo), '-', '_')) = $1
         AND COALESCE(rm.visible, TRUE) = TRUE
         AND COALESCE(m.activo, TRUE) = TRUE
       ORDER BY COALESCE(rm.orden, m.orden, 999) ASC, rm.id ASC`,
      [rolClave]
    );

    if (!rows || rows.length === 0) return null;
    return rows.map(normalizarMenuItem);
  } catch (err) {
    console.error('[menus.routes] Falló consulta BD para menú:', {
      rolClave,
      code: err?.code,
      message: err?.message,
      detail: err?.detail,
    });
    return null;
  }
}

async function obtenerMenuDesdeArchivo(rolCandidatoNorm) {
  const rawData = await fs.readFile(MENUS_FILE, 'utf8');
  const catalogoMenus = JSON.parse(rawData);

  const claveRol =
    Object.keys(catalogoMenus).find(
      (key) => normalizarClaveRol(key) === rolCandidatoNorm
    ) ||
    ROLES_CATALOGO.find((key) => normalizarClaveRol(key) === rolCandidatoNorm);

  if (!claveRol || !Array.isArray(catalogoMenus[claveRol])) {
    return null;
  }

  return {
    claveRol,
    menus: catalogoMenus[claveRol].map(normalizarMenuItem),
  };
}

const verificarToken = (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      success: false,
      message: 'Token no provisto.',
    });
  }

  const token = authHeader.slice(7).trim();

  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    return res.status(401).json({
      success: false,
      message: 'Sesión expirada o inválida.',
    });
  }
};

function createMenusRouter(pool, options = {}) {
  const router = Router();
  const parseModulesFn =
    typeof options.parseAdminModules === 'function'
      ? options.parseAdminModules
      : defaultParseAdminModules;

  router.get('/mi-menu', verificarToken, async (req, res) => {
    try {
      const tokenUser = req.user || {};
      const contactId = String(tokenUser.contactId || tokenUser.id || '').trim();
      const cleanEmail = String(tokenUser.email || '').trim().toLowerCase();

      const rolTokenNorm = normalizarClaveRol(tokenUser.user_role || tokenUser.rol || '');
      const forzarNoStaff = ROLES_NO_STAFF.has(rolTokenNorm);

      let adminRow = null;
      const dbPool = pool || req.app?.get('pool') || null;

      if (!forzarNoStaff && dbPool && (contactId || cleanEmail || tokenUser.usuario_id)) {
        const { rows } = await dbPool.query(
          `SELECT
             ua.usuario_id,
             ua.persona_id,
             ua.rol_id,
             ua.franquicia_id,
             ua.acciones,
             ua.nombre_mostrar,
             ua.departamento,
             COALESCE(ua.es_alcance_global, FALSE) AS es_alcance_global,
             ra.clave_rol AS rol_codigo,
             ra.nombre_rol AS rol_nombre
           FROM public.usuarios_administrativos ua
           LEFT JOIN public.roles_administrativos ra
             ON ra.rol_id = ua.rol_id
           WHERE LOWER(TRIM(ua.estatus)) = 'activo'
             AND (
               ($1::uuid IS NOT NULL AND ua.usuario_id = $1::uuid)
               OR ($2 <> '' AND ua.hubspot_contact_id IS NOT NULL AND ua.hubspot_contact_id::text = $2)
               OR ($3 <> '' AND LOWER(TRIM(ua.email_acceso)) = $3)
             )
           ORDER BY
             CASE
               WHEN $1::uuid IS NOT NULL AND ua.usuario_id = $1::uuid THEN 0
               WHEN $2 <> '' AND ua.hubspot_contact_id::text = $2 THEN 1
               ELSE 2
             END
           LIMIT 1`,
          [tokenUser.usuario_id || null, contactId, cleanEmail]
        );
        adminRow = rows[0] || null;
      }

      const rolCandidato =
        adminRow?.rol_codigo ||
        adminRow?.rol_nombre ||
        tokenUser.user_role ||
        tokenUser.rol ||
        'Cliente';
      const rolCandidatoNorm = normalizarClaveRol(rolCandidato);

      const isStaff =
        !ROLES_NO_STAFF.has(rolCandidatoNorm) &&
        Boolean(adminRow || (tokenUser.is_staff && ROLES_STAFF.has(rolCandidatoNorm)));

      const esAlcanceGlobal = isStaff
        ? Boolean(adminRow?.es_alcance_global ?? tokenUser.es_alcance_global)
        : false;
      const franquiciaId = !isStaff || esAlcanceGlobal
        ? null
        : (adminRow?.franquicia_id ?? tokenUser.franquicia_id ?? null);
      const rolId = isStaff ? (adminRow?.rol_id ?? tokenUser.rol_id ?? null) : null;

      const modules = isStaff
        ? (adminRow
            ? parseModulesFn(adminRow.acciones, {
                esAlcanceGlobal,
                isStaff: true,
                userRole: rolCandidato,
              })
            : (tokenUser.modules || null))
        : null;

      const menusBD = await obtenerMenuDesdeBD(dbPool, rolCandidatoNorm);
      let menus = menusBD;
      let claveRol =
        ROLES_CATALOGO.find((key) => normalizarClaveRol(key) === rolCandidatoNorm) ||
        String(rolCandidato).trim();

      if (!menus) {
        const fallbackArchivo = await obtenerMenuDesdeArchivo(rolCandidatoNorm);
        if (!fallbackArchivo) {
          return res.status(404).json({
            success: false,
            message: `No hay menú configurado para el rol: ${rolCandidato}`,
          });
        }
        claveRol = fallbackArchivo.claveRol;
        menus = fallbackArchivo.menus;
      }

      const items = menus.filter((m) => m.tipo !== 'section' && m.tipo !== 'divider');

      const userPayload = {
        id: contactId || null,
        email: cleanEmail,
        usuario_id: isStaff ? (adminRow?.usuario_id || tokenUser.usuario_id || null) : null,
        persona_id: adminRow?.persona_id || tokenUser.persona_id || null,
        rol: claveRol,
        user_role: claveRol,
        rol_id: rolId,
        franquicia_id: franquiciaId,
        es_alcance_global: esAlcanceGlobal,
        is_staff: isStaff,
        nombre_mostrar: isStaff ? (adminRow?.nombre_mostrar || '') : '',
        departamento: isStaff ? (adminRow?.departamento || '') : '',
        modules,
        menus,
      };

      return res.status(200).json({
        success: true,
        rol: claveRol,
        menus,
        items,
        modules,
        user: userPayload,
      });
    } catch (error) {
      console.error('Error al cargar menú dinámico:', error);
      return res.status(500).json({
        success: false,
        message: 'Error interno al obtener el menú.',
      });
    }
  });

  return router;
}

const defaultRouter = createMenusRouter(null);
defaultRouter.createMenusRouter = createMenusRouter;
defaultRouter.ROLES_CATALOGO = ROLES_CATALOGO;

module.exports = defaultRouter;
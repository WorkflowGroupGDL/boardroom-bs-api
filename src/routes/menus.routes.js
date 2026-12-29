const { Router } = require('express');
const fs = require('fs').promises;
const path = require('path');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'boardroom_secret_key_2026';
const MENUS_FILE = path.join(__dirname, '../config/menus.json');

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
  const isSuper =
    Boolean(esAlcanceGlobal && isStaff) ||
    String(userRole).toLowerCase() === 'superadmin';
  if (!isSuper) return null;
  return {
    admin_usuarios: { can_access: true, mode: 'admin' },
    admin_catalogos: { can_access: true, mode: 'admin' },
    admin_cursos: { can_access: true, mode: 'admin' },
    admin_franquicias: { can_access: true, mode: 'admin' },
    noticias: { can_access: true, mode: 'admin' },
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

      let adminRow = null;
      const dbPool = pool || req.app?.get('pool') || null;

      if (dbPool && (contactId || cleanEmail || tokenUser.usuario_id)) {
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

      const isStaff = Boolean(adminRow || tokenUser.is_staff);
      const esAlcanceGlobal = Boolean(
        adminRow?.es_alcance_global ?? tokenUser.es_alcance_global
      );
      const franquiciaId = esAlcanceGlobal
        ? null
        : (adminRow?.franquicia_id ?? tokenUser.franquicia_id ?? null);
      const rolId = adminRow?.rol_id ?? tokenUser.rol_id ?? null;

      const rolUsuario =
        adminRow?.rol_codigo ||
        adminRow?.rol_nombre ||
        tokenUser.user_role ||
        tokenUser.rol ||
        'Cliente';

      const modules = isStaff
        ? (adminRow
            ? parseModulesFn(adminRow.acciones, {
                esAlcanceGlobal,
                isStaff: true,
                userRole: rolUsuario,
              })
            : (tokenUser.modules || null))
        : null;

      const rawData = await fs.readFile(MENUS_FILE, 'utf8');
      const catalogoMenus = JSON.parse(rawData);

      const claveRol = Object.keys(catalogoMenus).find(
        (key) => key.toLowerCase() === String(rolUsuario).trim().toLowerCase()
      );

      if (!claveRol) {
        return res.status(404).json({
          success: false,
          message: `No hay menú configurado para el rol: ${rolUsuario}`,
        });
      }

      const userPayload = {
        id: contactId || null,
        email: cleanEmail,
        usuario_id: adminRow?.usuario_id || tokenUser.usuario_id || null,
        persona_id: adminRow?.persona_id || tokenUser.persona_id || null,
        rol: claveRol,
        user_role: rolUsuario,
        rol_id: rolId,
        franquicia_id: franquiciaId,
        es_alcance_global: esAlcanceGlobal,
        is_staff: isStaff,
        nombre_mostrar: adminRow?.nombre_mostrar || '',
        departamento: adminRow?.departamento || '',
        modules,
      };

      return res.status(200).json({
        success: true,
        rol: claveRol,
        items: catalogoMenus[claveRol],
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

module.exports = defaultRouter;

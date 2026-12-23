const express = require('express');
const { withTenantTransaction, assertValidUuid } = require('../middleware/tenantContext');

const ACL_PERMITIDOS = {
  modulos: new Set([
    'admin_usuarios',
    'admin_franquicias',
    'admin_catalogos',
    'admin_cursos',
    'noticias',
    'control_escolar'
  ]),
  tabs: new Set([
    'academico', 'materias', 'personas', 'alumnos', 'expediente',
    'docentes', 'grupos', 'asistencia', 'kardex', 'evaluacion',
    'cierre', 'finanzas', 'alianzas', 'titulacion', 'sistema'
  ]),
  botones: new Set([
    'ver', 'crear', 'editar', 'aprobar', 'liquidar', 'exportar', 'eliminar'
  ])
};

function normalizarPermisos(raw) {
  const src = raw && typeof raw === 'object'
    ? (raw.permisos_json || raw.permisos || raw)
    : {};
  const filtrar = (arr, set) =>
    Array.isArray(arr)
      ? [...new Set(arr.map((x) => String(x).trim()).filter((k) => set.has(k)))]
      : [];

  return {
    modulos: filtrar(src.modulos, ACL_PERMITIDOS.modulos),
    tabs: filtrar(src.tabs, ACL_PERMITIDOS.tabs),
    botones: filtrar(src.botones, ACL_PERMITIDOS.botones)
  };
}

function normalizarReglasJson(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw;
}

function normalizarAcciones(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((x) => String(x).trim()).filter(Boolean))];
  }
  if (raw && typeof raw === 'object') return raw;
  return [];
}

function limpiarTexto(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s === '' ? null : s;
}

function assertPositiveInt(val, fieldName) {
  const num = Number(val);
  if (!Number.isInteger(num) || num <= 0) {
    const err = new Error(`${fieldName} debe ser un entero positivo válido`);
    err.statusCode = 400;
    throw err;
  }
  return num;
}

function hidratarUsuarioAcl(row) {
  if (!row) return row;
  const reglas = normalizarReglasJson(row.reglas_json);
  const permisos = normalizarPermisos(reglas.permisos || row.permisos_json || {});
  return {
    ...row,
    reglas_json: reglas,
    permisos_json: permisos
  };
}

function resolverTxContext(req, explicitFranquiciaId = null, { allowPublicRead = false } = {}) {
  if (explicitFranquiciaId) {
    return {
      tenantId: assertValidUuid(String(explicitFranquiciaId), 'franquicia_id'),
      isMatrixAdmin: false,
      failClosed: false
    };
  }
  if (req?.db && typeof req.db.runInTenantTx === 'function') {
    if (req.db.isMatrixAdmin) return { tenantId: null, isMatrixAdmin: true, failClosed: false };
    if (req.db.tenantId) {
      return {
        tenantId: assertValidUuid(String(req.db.tenantId), 'franquicia_id'),
        isMatrixAdmin: false,
        failClosed: false
      };
    }
  }
  if (req?.tenantAuthMode === 'api_key' && req?.tenant?.franquicia_id) {
    const scopes = Array.isArray(req.tenant.scopes) ? req.tenant.scopes : [];
    if (scopes.includes('*')) return { tenantId: null, isMatrixAdmin: true, failClosed: false };
    return {
      tenantId: assertValidUuid(String(req.tenant.franquicia_id), 'franquicia_id'),
      isMatrixAdmin: false,
      failClosed: false
    };
  }
  return { tenantId: null, isMatrixAdmin: allowPublicRead, failClosed: !allowPublicRead };
}

function handleTxError(res, err, routeLabel) {
  console.error(`Error en ${routeLabel}:`, err);
  if (err.code === '42501') {
    return res.status(403).json({
      ok: false,
      error: 'Operación bloqueada por política RLS multi-tenant'
    });
  }
  if (err.code === '23505') {
    return res.status(409).json({
      ok: false,
      error: 'Ya existe un registro con ese identificador o correo',
      code: err.code
    });
  }
  if (err.code === '22P02' || err.code === '23503') {
    return res.status(400).json({
      ok: false,
      error: 'Referencia o formato inválido en los datos enviados',
      code: err.code
    });
  }
  return res.status(err.statusCode || 500).json({
    ok: false,
    error: err.message,
    code: err.code || null
  });
}

module.exports = function createUsuariosRouter(pool) {
  const router = express.Router();

  // ==========================================================================
  // 1. ROLES ADMINISTRATIVOS
  // ==========================================================================

  // GET /api/usuarios/roles
  router.get('/roles', async (req, res) => {
    try {
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT * FROM public.roles_administrativos ORDER BY rol_id ASC`
        );
        return r;
      });
      res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/usuarios/roles');
    }
  });

  // POST /api/usuarios/roles
  router.post('/roles', async (req, res) => {
    const {
      clave_rol,
      nombre_rol,
      descripcion = null,
      permisos_json = {},
      activo = true
    } = req.body || {};

    if (!clave_rol || !nombre_rol) {
      return res.status(400).json({ ok: false, error: 'Faltan clave_rol y nombre_rol' });
    }

    try {
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `INSERT INTO public.roles_administrativos
             (clave_rol, nombre_rol, descripcion, permisos_json, activo)
           VALUES ($1, $2, $3, $4::jsonb, $5::boolean)
           RETURNING *`,
          [
            String(clave_rol).trim().toLowerCase(),
            String(nombre_rol).trim(),
            limpiarTexto(descripcion),
            JSON.stringify(normalizarReglasJson(permisos_json)),
            Boolean(activo)
          ]
        );
        return rows[0];
      });
      res.status(201).json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/usuarios/roles');
    }
  });

  // PATCH /api/usuarios/roles/:rolId
  router.patch('/roles/:rolId', async (req, res) => {
    const { nombre_rol, descripcion, permisos_json, activo } = req.body || {};
    try {
      const rolIdNum = assertPositiveInt(req.params.rolId, 'rol_id');
      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows } = await client.query(
          `UPDATE public.roles_administrativos
           SET nombre_rol = COALESCE(NULLIF($1, ''), nombre_rol),
               descripcion = COALESCE($2, descripcion),
               permisos_json = COALESCE($3::jsonb, permisos_json),
               activo = COALESCE($4::boolean, activo),
               updated_at = NOW()
           WHERE rol_id = $5::int
           RETURNING *`,
          [
            nombre_rol ?? null,
            descripcion ?? null,
            permisos_json ? JSON.stringify(normalizarReglasJson(permisos_json)) : null,
            typeof activo === 'boolean' ? activo : null,
            rolIdNum
          ]
        );
        return rows[0] || null;
      });
      if (!row) return res.status(404).json({ ok: false, error: 'Rol no encontrado' });
      res.json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/usuarios/roles/:rolId');
    }
  });

  // ==========================================================================
  // 2. USUARIOS INTERNOS / STAFF
  // ==========================================================================

  // GET /api/usuarios?q=&rol_id=&estatus=&franquicia_id=
  router.get('/', async (req, res) => {
    const { q = '', rol_id = '', estatus = '', franquicia_id = '' } = req.query;
    const condiciones = [];
    const valores = [];

    try {
      if (String(rol_id).trim()) {
        valores.push(assertPositiveInt(String(rol_id).trim(), 'rol_id'));
        condiciones.push(`u.rol_id = $${valores.length}::int`);
      }
      if (String(estatus).trim()) {
        valores.push(String(estatus).trim());
        condiciones.push(`u.estatus = $${valores.length}`);
      }
      if (String(franquicia_id).trim()) {
        valores.push(assertValidUuid(String(franquicia_id).trim(), 'franquicia_id'));
        condiciones.push(`u.franquicia_id = $${valores.length}::uuid`);
      }
      if (String(q).trim()) {
        valores.push(`%${String(q).trim()}%`);
        const idx = valores.length;
        condiciones.push(`(
          u.nombre_usuario ILIKE $${idx}
          OR u.email_acceso ILIKE $${idx}
          OR u.nombre_mostrar ILIKE $${idx}
          OR COALESCE(u.departamento, '') ILIKE $${idx}
          OR COALESCE(u.hubspot_contact_id, '') ILIKE $${idx}
        )`);
      }

      const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
      const rows = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: r } = await client.query(
          `SELECT u.usuario_id,
                  u.persona_id,
                  u.rol_id,
                  u.nombre_usuario,
                  u.email_acceso,
                  u.nombre_mostrar,
                  u.departamento,
                  u.estatus,
                  u.ultimo_acceso,
                  u.created_at,
                  u.updated_at,
                  u.franquicia_id,
                  u.hubspot_contact_id,
                  u.es_alcance_global,
                  u.acciones,
                  u.reglas_json,
                  r.clave_rol,
                  r.nombre_rol,
                  r.permisos_json AS rol_permisos_json
           FROM public.usuarios_administrativos u
           JOIN public.roles_administrativos r ON r.rol_id = u.rol_id
           ${where}
           ORDER BY u.created_at DESC`,
          valores
        );
        return r.map(hidratarUsuarioAcl);
      });
      res.json({ ok: true, data: rows });
    } catch (err) {
      return handleTxError(res, err, 'GET /api/usuarios');
    }
  });

  // POST /api/usuarios
  router.post('/', async (req, res) => {
    const body = req.body || {};
    const {
      persona_id = null,
      rol_id,
      nombre_usuario,
      email_acceso,
      nombre_mostrar,
      departamento = null,
      estatus = 'activo',
      franquicia_id = null,
      hubspot_contact_id = null,
      es_alcance_global = false,
      acciones = [],
      reglas_json = {}
    } = body;

    if (!rol_id || !nombre_usuario || !email_acceso || !nombre_mostrar) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan rol_id, nombre_usuario, email_acceso y nombre_mostrar'
      });
    }

    const esGlobal = Boolean(es_alcance_global);
    const franquiciaLimpia = esGlobal ? null : limpiarTexto(franquicia_id);
    const personaLimpia = limpiarTexto(persona_id);

    try {
      const rolIdNum = assertPositiveInt(rol_id, 'rol_id');
      const personaUuid = personaLimpia ? assertValidUuid(personaLimpia, 'persona_id') : null;
      const franquiciaUuid = franquiciaLimpia ? assertValidUuid(franquiciaLimpia, 'franquicia_id') : null;

      const tienePermisos =
        Object.prototype.hasOwnProperty.call(body, 'permisos_json') ||
        Object.prototype.hasOwnProperty.call(body, 'permisos');

      const reglasFinales = {
        ...normalizarReglasJson(reglas_json)
      };
      if (tienePermisos) {
        reglasFinales.permisos = normalizarPermisos(body);
      }

      const accionesFinales = normalizarAcciones(acciones);

      const row = await withTenantTransaction(pool, resolverTxContext(req, franquiciaUuid), async (client) => {
        const { rows } = await client.query(
          `INSERT INTO public.usuarios_administrativos
             (persona_id, rol_id, nombre_usuario, email_acceso, nombre_mostrar,
              departamento, estatus, franquicia_id, hubspot_contact_id,
              es_alcance_global, acciones, reglas_json)
           VALUES ($1::uuid, $2::int, $3, $4, $5, $6, $7, $8::uuid, $9, $10::boolean, $11::jsonb, $12::jsonb)
           RETURNING *`,
          [
            personaUuid,
            rolIdNum,
            String(nombre_usuario).trim().toLowerCase(),
            String(email_acceso).trim().toLowerCase(),
            String(nombre_mostrar).trim(),
            limpiarTexto(departamento),
            String(estatus || 'activo').trim(),
            franquiciaUuid,
            limpiarTexto(hubspot_contact_id),
            esGlobal,
            JSON.stringify(accionesFinales),
            JSON.stringify(reglasFinales)
          ]
        );
        return hidratarUsuarioAcl(rows[0]);
      });
      res.status(201).json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'POST /api/usuarios');
    }
  });

  // PATCH /api/usuarios/:usuarioId
  router.patch('/:usuarioId', async (req, res) => {
    const { usuarioId } = req.params;
    const body = req.body || {};
    const tiene = (campo) => Object.prototype.hasOwnProperty.call(body, campo);

    try {
      const usuarioUuid = assertValidUuid(String(usuarioId), 'usuario_id');

      const row = await withTenantTransaction(pool, resolverTxContext(req), async (client) => {
        const { rows: currentRows } = await client.query(
          `SELECT * FROM public.usuarios_administrativos WHERE usuario_id = $1::uuid`,
          [usuarioUuid]
        );
        const actual = currentRows[0];
        if (!actual) return null;

        const sets = [];
        const vals = [];
        const push = (sqlCol, value, cast = '') => {
          vals.push(value);
          sets.push(`${sqlCol} = $${vals.length}${cast}`);
        };

        if (tiene('persona_id')) {
          const pClean = limpiarTexto(body.persona_id);
          push('persona_id', pClean ? assertValidUuid(pClean, 'persona_id') : null, '::uuid');
        }
        if (tiene('rol_id') && body.rol_id !== null && body.rol_id !== '') {
          push('rol_id', assertPositiveInt(body.rol_id, 'rol_id'), '::int');
        }
        if (tiene('nombre_usuario') && limpiarTexto(body.nombre_usuario)) {
          push('nombre_usuario', String(body.nombre_usuario).trim().toLowerCase());
        }
        if (tiene('email_acceso') && limpiarTexto(body.email_acceso)) {
          push('email_acceso', String(body.email_acceso).trim().toLowerCase());
        }
        if (tiene('nombre_mostrar') && limpiarTexto(body.nombre_mostrar)) {
          push('nombre_mostrar', String(body.nombre_mostrar).trim());
        }
        if (tiene('departamento')) {
          push('departamento', limpiarTexto(body.departamento));
        }
        if (tiene('estatus') && limpiarTexto(body.estatus)) {
          push('estatus', String(body.estatus).trim());
        }
        if (tiene('hubspot_contact_id')) {
          push('hubspot_contact_id', limpiarTexto(body.hubspot_contact_id));
        }

        if (tiene('es_alcance_global')) {
          const esGlobal = Boolean(body.es_alcance_global);
          push('es_alcance_global', esGlobal, '::boolean');
          if (esGlobal) {
            push('franquicia_id', null, '::uuid');
          } else if (tiene('franquicia_id')) {
            const fClean = limpiarTexto(body.franquicia_id);
            push('franquicia_id', fClean ? assertValidUuid(fClean, 'franquicia_id') : null, '::uuid');
          }
        } else if (tiene('franquicia_id')) {
          const fClean = limpiarTexto(body.franquicia_id);
          push('franquicia_id', fClean ? assertValidUuid(fClean, 'franquicia_id') : null, '::uuid');
        }

        if (tiene('acciones')) {
          push('acciones', JSON.stringify(normalizarAcciones(body.acciones)), '::jsonb');
        }

        const tieneReglas = tiene('reglas_json');
        const tienePermisos = tiene('permisos_json') || tiene('permisos');
        if (tieneReglas || tienePermisos) {
          const baseReglas = tieneReglas
            ? normalizarReglasJson(body.reglas_json)
            : normalizarReglasJson(actual.reglas_json);
          const reglasFinales = { ...baseReglas };
          if (tienePermisos) {
            reglasFinales.permisos = normalizarPermisos(body);
          }
          push('reglas_json', JSON.stringify(reglasFinales), '::jsonb');
        }

        if (!sets.length) {
          return { _sinCambios: true };
        }

        vals.push(usuarioUuid);
        const { rows } = await client.query(
          `UPDATE public.usuarios_administrativos
           SET ${sets.join(', ')},
               updated_at = NOW()
           WHERE usuario_id = $${vals.length}::uuid
           RETURNING *`,
          vals
        );
        return rows[0] ? hidratarUsuarioAcl(rows[0]) : null;
      });

      if (row?._sinCambios) {
        return res.status(400).json({ ok: false, error: 'Sin campos para actualizar' });
      }
      if (!row) {
        return res.status(404).json({ ok: false, error: 'Usuario no encontrado' });
      }
      res.json({ ok: true, data: row });
    } catch (err) {
      return handleTxError(res, err, 'PATCH /api/usuarios/:usuarioId');
    }
  });

  return router;
};

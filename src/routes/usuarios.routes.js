const express = require('express');

module.exports = function createUsuariosRouter(pool) {
  const router = express.Router();

  // ==========================================================================
  // 1. ROLES ADMINISTRATIVOS
  // ==========================================================================

  // GET /api/usuarios/roles
  router.get('/roles', async (_req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT * FROM public.roles_administrativos ORDER BY rol_id ASC`
      );
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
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
      const { rows } = await pool.query(
        `INSERT INTO public.roles_administrativos
           (clave_rol, nombre_rol, descripcion, permisos_json, activo)
         VALUES ($1, $2, $3, $4::jsonb, $5::boolean)
         RETURNING *`,
        [
          String(clave_rol).trim().toLowerCase(),
          String(nombre_rol).trim(),
          descripcion || null,
          JSON.stringify(permisos_json || {}),
          Boolean(activo)
        ]
      );
      res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // PATCH /api/usuarios/roles/:rolId
  router.patch('/roles/:rolId', async (req, res) => {
    const { rolId } = req.params;
    const { nombre_rol, descripcion, permisos_json, activo } = req.body || {};
    try {
      const { rows } = await pool.query(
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
          permisos_json ? JSON.stringify(permisos_json) : null,
          typeof activo === 'boolean' ? activo : null,
          Number(rolId)
        ]
      );
      if (!rows.length) return res.status(404).json({ ok: false, error: 'Rol no encontrado' });
      res.json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ==========================================================================
  // 2. USUARIOS INTERNOS / STAFF
  // ==========================================================================

  // GET /api/usuarios?q=&rol_id=&estatus=
  router.get('/', async (req, res) => {
    const { q = '', rol_id = '', estatus = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(rol_id).trim()) {
      valores.push(Number(rol_id));
      condiciones.push(`u.rol_id = $${valores.length}::int`);
    }
    if (String(estatus).trim()) {
      valores.push(String(estatus).trim());
      condiciones.push(`u.estatus = $${valores.length}`);
    }
    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        u.nombre_usuario ILIKE $${idx}
        OR u.email_acceso ILIKE $${idx}
        OR u.nombre_mostrar ILIKE $${idx}
        OR COALESCE(u.departamento, '') ILIKE $${idx}
      )`);
    }

    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
    try {
      const { rows } = await pool.query(
        `SELECT u.*, r.clave_rol, r.nombre_rol, r.permisos_json
         FROM public.usuarios_administrativos u
         JOIN public.roles_administrativos r ON r.rol_id = u.rol_id
         ${where}
         ORDER BY u.created_at DESC`,
        valores
      );
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/usuarios
  router.post('/', async (req, res) => {
    const {
      persona_id = null,
      rol_id,
      nombre_usuario,
      email_acceso,
      nombre_mostrar,
      departamento = null,
      estatus = 'activo'
    } = req.body || {};

    if (!rol_id || !nombre_usuario || !email_acceso || !nombre_mostrar) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan rol_id, nombre_usuario, email_acceso y nombre_mostrar'
      });
    }

    try {
      const { rows } = await pool.query(
        `INSERT INTO public.usuarios_administrativos
           (persona_id, rol_id, nombre_usuario, email_acceso, nombre_mostrar, departamento, estatus)
         VALUES ($1::uuid, $2::int, $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          persona_id || null,
          Number(rol_id),
          String(nombre_usuario).trim().toLowerCase(),
          String(email_acceso).trim().toLowerCase(),
          String(nombre_mostrar).trim(),
          departamento || null,
          estatus
        ]
      );
      res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // PATCH /api/usuarios/:usuarioId
  router.patch('/:usuarioId', async (req, res) => {
    const { usuarioId } = req.params;
    const { rol_id, nombre_mostrar, departamento, estatus } = req.body || {};
    try {
      const { rows } = await pool.query(
        `UPDATE public.usuarios_administrativos
         SET rol_id = COALESCE($1::int, rol_id),
             nombre_mostrar = COALESCE(NULLIF($2, ''), nombre_mostrar),
             departamento = COALESCE($3, departamento),
             estatus = COALESCE(NULLIF($4, ''), estatus),
             updated_at = NOW()
         WHERE usuario_id = $5::uuid
         RETURNING *`,
        [
          rol_id ? Number(rol_id) : null,
          nombre_mostrar ?? null,
          departamento ?? null,
          estatus || null,
          usuarioId
        ]
      );
      if (!rows.length) return res.status(404).json({ ok: false, error: 'Usuario no encontrado' });
      res.json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
};
const express = require('express');
const router = express.Router();

function getPool(req) {
  return req?.app?.get ? req.app.get('pool') : null;
}

const TABLAS_CATALOGO = {
  modalidades: 'public.catalogo_modalidades',
  'estatus-inscripcion': 'public.catalogo_estatus_inscripcion',
  'estatus-rvoe': 'public.catalogo_estatus_rvoe',
  'tipos-persona': 'public.catalogo_tipos_persona',
  'estados-asistencia': 'public.catalogo_estados_asistencia',
};

const CATALOGOS_ESTATICOS = {
  modalidades: [
    { codigo: 'escolarizada', nombre: 'Escolarizada', orden: 1, activo: true },
    { codigo: 'no_escolarizada', nombre: 'No escolarizada', orden: 2, activo: true },
    { codigo: 'mixta', nombre: 'Mixta', orden: 3, activo: true },
  ],
  'estatus-inscripcion': [
    { codigo: 'prospecto', nombre: 'Prospecto', orden: 1, activo: true },
    { codigo: 'admitido', nombre: 'Admitido', orden: 2, activo: true },
    { codigo: 'activo', nombre: 'Activo', orden: 3, activo: true },
    { codigo: 'baja_temporal', nombre: 'Baja temporal', orden: 4, activo: true },
    { codigo: 'baja_definitiva', nombre: 'Baja definitiva', orden: 5, activo: true },
    { codigo: 'egresado', nombre: 'Egresado', orden: 6, activo: true },
    { codigo: 'titulado', nombre: 'Titulado', orden: 7, activo: true },
  ],
  'estatus-rvoe': [
    { codigo: 'vigente', nombre: 'Vigente', orden: 1, activo: true },
    { codigo: 'en_tramite', nombre: 'En trámite', orden: 2, activo: true },
    { codigo: 'liquidacion', nombre: 'Liquidación', orden: 3, activo: true },
    { codigo: 'revocado', nombre: 'Revocado', orden: 4, activo: true },
  ],
  'tipos-persona': [
    { codigo: 'persona_fisica', nombre: 'Persona física', orden: 1, activo: true },
    { codigo: 'persona_moral', nombre: 'Persona moral', orden: 2, activo: true },
  ],
  'estados-asistencia': [
    { codigo: 'presente', nombre: 'Presente', orden: 1, activo: true },
    { codigo: 'falta', nombre: 'Falta', orden: 2, activo: true },
    { codigo: 'retardo', nombre: 'Retardo', orden: 3, activo: true },
    { codigo: 'justificada', nombre: 'Justificada', orden: 4, activo: true },
  ],
};

function normalizarCodigo(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_-]/g, '');
}

function esErrorTablaInexistente(err) {
  return Boolean(err && err.code === '42P01');
}

function parseBooleanQuery(val) {
  return val === '1' || val === 'true' || val === 'all';
}

// Resumen de catálogos disponibles
router.get('/', (_req, res) => {
  return res.json({
    ok: true,
    data: [
      { clave: 'roles', tabla: 'public.catalogo_roles', editable: true },
      ...Object.entries(TABLAS_CATALOGO).map(([clave, tabla]) => ({
        clave,
        tabla,
        editable: true,
      })),
    ],
  });
});

// Roles (PostgreSQL)
router.get('/roles', async (req, res) => {
  const incluirInactivos =
    parseBooleanQuery(req.query.incluir_inactivos) || parseBooleanQuery(req.query.all);

  try {
    const pool = getPool(req);
    if (!pool) {
      return res.status(500).json({ ok: false, error: 'Pool no disponible' });
    }

    const sql = incluirInactivos
      ? `SELECT codigo, nombre, es_matriculable, es_alumno_base, orden, activo
         FROM public.catalogo_roles
         ORDER BY orden ASC, nombre ASC`
      : `SELECT codigo, nombre, es_matriculable, es_alumno_base, orden, activo
         FROM public.catalogo_roles
         WHERE activo = TRUE
         ORDER BY orden ASC, nombre ASC`;

    const { rows } = await pool.query(sql);
    return res.json({ ok: true, data: rows });
  } catch (err) {
    console.error('[GET /api/catalogos/roles]', err);
    return res.status(500).json({ ok: false, error: 'Error al consultar catálogo de roles' });
  }
});

router.post('/roles', async (req, res) => {
  try {
    const pool = getPool(req);
    if (!pool) {
      return res.status(500).json({ ok: false, error: 'Pool no disponible' });
    }

    const codigo = normalizarCodigo(req.body?.codigo);
    const nombre = String(req.body?.nombre || '').trim();
    if (!codigo || !nombre) {
      return res.status(400).json({ ok: false, error: 'codigo y nombre son obligatorios' });
    }

    const esMatriculable = Boolean(req.body?.es_matriculable);
    const esAlumnoBase = Boolean(req.body?.es_alumno_base);
    const orden = Number.isFinite(Number(req.body?.orden)) ? Number(req.body.orden) : 100;
    const activo = req.body?.activo !== false;

    const { rows } = await pool.query(
      `INSERT INTO public.catalogo_roles
         (codigo, nombre, es_matriculable, es_alumno_base, orden, activo, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (codigo) DO UPDATE SET
         nombre = EXCLUDED.nombre,
         es_matriculable = EXCLUDED.es_matriculable,
         es_alumno_base = EXCLUDED.es_alumno_base,
         orden = EXCLUDED.orden,
         activo = EXCLUDED.activo,
         updated_at = NOW()
       RETURNING codigo, nombre, es_matriculable, es_alumno_base, orden, activo`,
      [codigo, nombre, esMatriculable, esAlumnoBase, orden, activo]
    );

    return res.status(201).json({ ok: true, data: rows[0] });
  } catch (err) {
    console.error('[POST /api/catalogos/roles]', err);
    return res.status(500).json({ ok: false, error: 'Error al guardar rol en catálogo' });
  }
});

async function actualizarRolHandler(req, res) {
  try {
    const pool = getPool(req);
    if (!pool) {
      return res.status(500).json({ ok: false, error: 'Pool no disponible' });
    }

    const codigo = normalizarCodigo(req.params.codigo);
    if (!codigo) {
      return res.status(400).json({ ok: false, error: 'codigo inválido' });
    }

    const { rows: currentRows } = await pool.query(
      `SELECT codigo, nombre, es_matriculable, es_alumno_base, orden, activo
       FROM public.catalogo_roles
       WHERE codigo = $1`,
      [codigo]
    );
    if (!currentRows.length) {
      return res.status(404).json({ ok: false, error: 'Rol no encontrado' });
    }
    const curr = currentRows[0];

    const nombre = req.body?.nombre !== undefined ? String(req.body.nombre).trim() : curr.nombre;
    if (!nombre) {
      return res.status(400).json({ ok: false, error: 'nombre no puede estar vacío' });
    }

    const esMatriculable =
      req.body?.es_matriculable !== undefined ? Boolean(req.body.es_matriculable) : curr.es_matriculable;
    const esAlumnoBase =
      req.body?.es_alumno_base !== undefined ? Boolean(req.body.es_alumno_base) : curr.es_alumno_base;
    const orden =
      req.body?.orden !== undefined && Number.isFinite(Number(req.body.orden))
        ? Number(req.body.orden)
        : curr.orden;
    const activo = req.body?.activo !== undefined ? Boolean(req.body.activo) : curr.activo;

    const { rows } = await pool.query(
      `UPDATE public.catalogo_roles
       SET nombre = $2,
           es_matriculable = $3,
           es_alumno_base = $4,
           orden = $5,
           activo = $6,
           updated_at = NOW()
       WHERE codigo = $1
       RETURNING codigo, nombre, es_matriculable, es_alumno_base, orden, activo`,
      [codigo, nombre, esMatriculable, esAlumnoBase, orden, activo]
    );

    return res.json({ ok: true, data: rows[0] });
  } catch (err) {
    console.error('[PATCH/PUT /api/catalogos/roles/:codigo]', err);
    return res.status(500).json({ ok: false, error: 'Error al actualizar rol' });
  }
}

router.patch('/roles/:codigo', actualizarRolHandler);
router.put('/roles/:codigo', actualizarRolHandler);

// Catálogos operativos (PostgreSQL con fallback estático si la tabla aún no existe)
router.get('/:clave', async (req, res) => {
  const clave = String(req.params.clave || '').trim().toLowerCase();
  const tabla = TABLAS_CATALOGO[clave];
  if (!tabla) {
    return res.status(404).json({ ok: false, error: `Catálogo no encontrado: ${clave}` });
  }

  const q = String(req.query.q || '').trim().toLowerCase();
  const incluirInactivos =
    parseBooleanQuery(req.query.incluir_inactivos) || parseBooleanQuery(req.query.all);

  try {
    const pool = getPool(req);
    if (!pool) throw new Error('Pool no disponible');

    const params = [];
    const where = [];
    if (!incluirInactivos) {
      where.push('activo = TRUE');
    }
    if (q) {
      params.push(`%${q}%`);
      where.push(`(LOWER(codigo) LIKE $${params.length} OR LOWER(nombre) LIKE $${params.length})`);
    }

    const sql = `
      SELECT codigo, nombre, orden, activo
      FROM ${tabla}
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY orden ASC, nombre ASC
    `;
    const { rows } = await pool.query(sql, params);
    return res.json({ ok: true, source: 'db', data: rows });
  } catch (err) {
    if (esErrorTablaInexistente(err) || err?.message === 'Pool no disponible') {
      const base = CATALOGOS_ESTATICOS[clave] || [];
      const data = base.filter((item) => {
        if (!incluirInactivos && item.activo === false) return false;
        if (!q) return true;
        return `${item.codigo} ${item.nombre}`.toLowerCase().includes(q);
      });
      return res.json({ ok: true, source: 'fallback', data });
    }
    console.error(`[GET /api/catalogos/${clave}]`, err);
    return res.status(500).json({ ok: false, error: 'Error al consultar catálogo' });
  }
});

router.post('/:clave', async (req, res) => {
  const clave = String(req.params.clave || '').trim().toLowerCase();
  const tabla = TABLAS_CATALOGO[clave];
  if (!tabla) {
    return res.status(404).json({ ok: false, error: `Catálogo no encontrado: ${clave}` });
  }

  try {
    const pool = getPool(req);
    if (!pool) {
      return res.status(500).json({ ok: false, error: 'Pool no disponible' });
    }

    const codigo = normalizarCodigo(req.body?.codigo);
    const nombre = String(req.body?.nombre || '').trim();
    if (!codigo || !nombre) {
      return res.status(400).json({ ok: false, error: 'codigo y nombre son obligatorios' });
    }

    const orden = Number.isFinite(Number(req.body?.orden)) ? Number(req.body.orden) : 100;
    const activo = req.body?.activo !== false;

    const { rows } = await pool.query(
      `INSERT INTO ${tabla} (codigo, nombre, orden, activo, updated_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (codigo) DO UPDATE SET
         nombre = EXCLUDED.nombre,
         orden = EXCLUDED.orden,
         activo = EXCLUDED.activo,
         updated_at = NOW()
       RETURNING codigo, nombre, orden, activo`,
      [codigo, nombre, orden, activo]
    );

    return res.status(201).json({ ok: true, data: rows[0] });
  } catch (err) {
    if (esErrorTablaInexistente(err)) {
      return res.status(409).json({
        ok: false,
        error: `La tabla ${tabla} aún no existe; ejecuta el SQL del Paso 1.`,
      });
    }
    console.error(`[POST /api/catalogos/${clave}]`, err);
    return res.status(500).json({ ok: false, error: 'Error al guardar elemento en catálogo' });
  }
});

async function actualizarElementoHandler(req, res) {
  const clave = String(req.params.clave || '').trim().toLowerCase();
  const tabla = TABLAS_CATALOGO[clave];
  if (!tabla) {
    return res.status(404).json({ ok: false, error: `Catálogo no encontrado: ${clave}` });
  }

  try {
    const pool = getPool(req);
    if (!pool) {
      return res.status(500).json({ ok: false, error: 'Pool no disponible' });
    }

    const codigo = normalizarCodigo(req.params.codigo);
    if (!codigo) {
      return res.status(400).json({ ok: false, error: 'codigo inválido' });
    }

    const { rows: currentRows } = await pool.query(
      `SELECT codigo, nombre, orden, activo FROM ${tabla} WHERE codigo = $1`,
      [codigo]
    );
    if (!currentRows.length) {
      return res.status(404).json({ ok: false, error: 'Elemento no encontrado' });
    }
    const curr = currentRows[0];

    const nombre = req.body?.nombre !== undefined ? String(req.body.nombre).trim() : curr.nombre;
    if (!nombre) {
      return res.status(400).json({ ok: false, error: 'nombre no puede estar vacío' });
    }
    const orden =
      req.body?.orden !== undefined && Number.isFinite(Number(req.body.orden))
        ? Number(req.body.orden)
        : curr.orden;
    const activo = req.body?.activo !== undefined ? Boolean(req.body.activo) : curr.activo;

    const { rows } = await pool.query(
      `UPDATE ${tabla}
       SET nombre = $2, orden = $3, activo = $4, updated_at = NOW()
       WHERE codigo = $1
       RETURNING codigo, nombre, orden, activo`,
      [codigo, nombre, orden, activo]
    );

    return res.json({ ok: true, data: rows[0] });
  } catch (err) {
    if (esErrorTablaInexistente(err)) {
      return res.status(409).json({
        ok: false,
        error: `La tabla ${tabla} aún no existe; ejecuta el SQL del Paso 1.`,
      });
    }
    console.error(`[PATCH/PUT /api/catalogos/${clave}/${req.params.codigo}]`, err);
    return res.status(500).json({ ok: false, error: 'Error al actualizar elemento' });
  }
}

router.patch('/:clave/:codigo', actualizarElementoHandler);
router.put('/:clave/:codigo', actualizarElementoHandler);

module.exports = router;

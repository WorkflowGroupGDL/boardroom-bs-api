// src/routes/noticias.js
const express = require('express');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET || 'boardroom_secret_key_2026';

const CAMPOS_TEXTO = {
  categoria: 150,
  titulo: 255,
  slug: 255,
  subtitulo: 300,
  imagen_portada: 255,
  imagen_secundaria: 255,
  alt_imagen: 255,
  autor: 150,
  foto_autor: 255,
  url_autor: 255,
  cargo_autor: 255,
  meta_title: 255,
};

const CAMPOS_LARGOS = [
  'resumen',
  'contenido_principal',
  'meta_description',
  'meta_keywords',
];

const CAMPOS_PERMITIDOS = new Set([
  ...Object.keys(CAMPOS_TEXTO),
  ...CAMPOS_LARGOS,
  'activo',
  'destacada',
  'fecha_publicacion',
  'tiempo_lectura_min',
]);

const CAMPOS_REQUERIDOS = [
  'categoria',
  'titulo',
  'contenido_principal',
];

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function generarSlug(texto) {
  return String(texto || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 255);
}

function normalizarBooleano(valor, campo) {
  if (typeof valor === 'boolean') return valor;
  if (typeof valor === 'number' && [0, 1].includes(valor)) return valor === 1;
  if (typeof valor === 'string') {
    const limpio = valor.trim().toLowerCase();
    if (['1', 'true', 'si', 'sí'].includes(limpio)) return true;
    if (['0', 'false', 'no'].includes(limpio)) return false;
  }
  throw new ApiError(400, `${campo} debe ser booleano (true/false o 1/0).`);
}

function normalizarDatos(body, crear = false) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ApiError(400, 'El cuerpo de la petición debe ser un objeto JSON.');
  }

  const desconocidos = Object.keys(body).filter(
    (campo) => !CAMPOS_PERMITIDOS.has(campo)
  );

  if (desconocidos.length) {
    throw new ApiError(400, `Campos no permitidos: ${desconocidos.join(', ')}`);
  }

  const datos = {};

  for (const [campo, maximo] of Object.entries(CAMPOS_TEXTO)) {
    if (!Object.hasOwn(body, campo)) continue;

    const valor = body[campo];

    if (valor == null || valor === '') {
      datos[campo] = null;
      continue;
    }

    if (typeof valor !== 'string') {
      throw new ApiError(400, `${campo} debe ser texto.`);
    }

    const texto = campo === 'slug' ? generarSlug(valor) : valor.trim();

    if (texto.length > maximo) {
      throw new ApiError(400, `${campo} supera el máximo de ${maximo} caracteres.`);
    }

    datos[campo] = texto || null;
  }

  for (const campo of CAMPOS_LARGOS) {
    if (!Object.hasOwn(body, campo)) continue;

    const valor = body[campo];

    if (valor != null && typeof valor !== 'string') {
      throw new ApiError(400, `${campo} debe ser texto.`);
    }

    datos[campo] = valor?.trim() || null;
  }

  for (const campo of ['activo', 'destacada']) {
    if (!Object.hasOwn(body, campo)) continue;
    datos[campo] = normalizarBooleano(body[campo], campo);
  }

  if (Object.hasOwn(body, 'tiempo_lectura_min')) {
    const valor = body.tiempo_lectura_min;

    if (valor === null || valor === '') {
      datos.tiempo_lectura_min = null;
    } else {
      const minutos = Number(valor);
      if (!Number.isInteger(minutos) || minutos < 0) {
        throw new ApiError(400, 'tiempo_lectura_min debe ser un entero positivo o cero.');
      }
      datos.tiempo_lectura_min = minutos;
    }
  }

  if (Object.hasOwn(body, 'fecha_publicacion')) {
    const fecha = body.fecha_publicacion;

    if (fecha === null || fecha === '') {
      datos.fecha_publicacion = null;
    } else {
      const fechaValida = new Date(fecha);
      if (Number.isNaN(fechaValida.getTime())) {
        throw new ApiError(400, 'fecha_publicacion no tiene un formato de fecha válido.');
      }
      datos.fecha_publicacion = fechaValida.toISOString();
    }
  }

  if (crear) {
    if (!datos.slug && typeof datos.titulo === 'string' && datos.titulo) {
      datos.slug = generarSlug(datos.titulo);
    }
    if (!Object.hasOwn(datos, 'autor') || !datos.autor) {
      datos.autor = 'Sala de Prensa Boardroom';
    }
    if (!Object.hasOwn(datos, 'activo')) datos.activo = true;
    if (!Object.hasOwn(datos, 'destacada')) datos.destacada = false;
    if (!Object.hasOwn(datos, 'fecha_publicacion')) {
      datos.fecha_publicacion = new Date().toISOString();
    }
  }

  for (const campo of CAMPOS_REQUERIDOS) {
    if (crear || Object.hasOwn(body, campo)) {
      if (typeof datos[campo] !== 'string' || !datos[campo]) {
        throw new ApiError(400, `El campo "${campo}" es obligatorio.`);
      }
    }
  }

  if (crear && (!datos.slug || typeof datos.slug !== 'string')) {
    throw new ApiError(400, 'No se pudo generar un slug válido para la noticia.');
  }

  if (!crear && Object.keys(datos).length === 0) {
    throw new ApiError(400, 'No se recibieron campos válidos para actualizar.');
  }

  return datos;
}

function validarId(id) {
  const numero = Number(id);
  if (!Number.isInteger(numero) || numero < 1) {
    throw new ApiError(400, 'El id de la noticia no es válido.');
  }
  return numero;
}

function responderError(res, error) {
  if (error.code === '23505') {
    return res.status(409).json({
      ok: false,
      message: 'Ya existe una noticia oficial con ese slug.',
    });
  }

  if (error instanceof ApiError) {
    return res.status(error.status).json({
      ok: false,
      message: error.message,
    });
  }

  console.error('Error en API de noticias:', error);
  return res.status(500).json({
    ok: false,
    message: 'Error interno del servidor en noticias.',
  });
}

function requireAdmin(req, res, next) {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({
      ok: false,
      message: 'Debes iniciar sesión.',
    });
  }

  try {
    req.user = jwt.verify(authHeader.slice(7).trim(), JWT_SECRET);
  } catch {
    return res.status(401).json({
      ok: false,
      message: 'Sesión expirada o inválida.',
    });
  }

  const role = String(req.user.user_role || '').trim().toLowerCase();
  if (!['admin', 'superadmin'].includes(role)) {
    return res.status(403).json({
      ok: false,
      message: 'Acceso denegado. Se requiere rol administrativo.',
    });
  }

  return next();
}

module.exports = function createNoticiasRouter(pool) {
  if (!pool || typeof pool.query !== 'function') {
    throw new TypeError('Se requiere un pool válido de PostgreSQL para las noticias.');
  }

  const router = express.Router();

  // =======================================================
  // 1. RUTAS PÚBLICAS (SALA DE PRENSA / COMUNICADOS OFICIALES)
  // =======================================================

  // GET /api/noticias?categoria=&destacada=&q=&limit=
  router.get('/', async (req, res) => {
    try {
      const { categoria, destacada, q, limit } = req.query || {};
      const condiciones = ['activo = TRUE'];
      const valores = [];

      if (categoria && String(categoria).trim()) {
        valores.push(String(categoria).trim());
        condiciones.push(`LOWER(categoria) = LOWER($${valores.length})`);
      }

      if (destacada === 'true' || destacada === '1') {
        condiciones.push('destacada = TRUE');
      }

      if (q && String(q).trim()) {
        valores.push(`%${String(q).trim()}%`);
        const idx = valores.length;
        condiciones.push(`(
          titulo ILIKE $${idx}
          OR COALESCE(subtitulo, '') ILIKE $${idx}
          OR COALESCE(resumen, '') ILIKE $${idx}
          OR contenido_principal ILIKE $${idx}
        )`);
      }

      let limitClause = '';
      if (limit !== undefined && String(limit).trim() !== '') {
        const limitNum = Math.min(Math.max(1, Number(limit) || 20), 100);
        valores.push(limitNum);
        limitClause = `LIMIT $${valores.length}::int`;
      }

      const resultado = await pool.query(
        `SELECT
           id, categoria, titulo, slug, subtitulo, resumen,
           imagen_portada, imagen_secundaria, alt_imagen,
           autor, foto_autor, url_autor, cargo_autor,
           meta_title, meta_description, meta_keywords,
           activo, destacada, tiempo_lectura_min,
           fecha_publicacion, fecha_creacion, fecha_actualizacion
         FROM public.noticias
         WHERE ${condiciones.join(' AND ')}
         ORDER BY destacada DESC, fecha_publicacion DESC NULLS LAST, id DESC
         ${limitClause}`,
        valores
      );

      return res.json(resultado.rows);
    } catch (error) {
      return responderError(res, error);
    }
  });

  // GET /api/noticias/categorias - Categorías activas disponibles
  router.get('/categorias', async (_req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT categoria, COUNT(*)::int AS total
        FROM public.noticias
        WHERE activo = TRUE
        GROUP BY categoria
        ORDER BY categoria ASC
      `);
      return res.json({ ok: true, data: rows });
    } catch (error) {
      return responderError(res, error);
    }
  });

  // =======================================================
  // 2. RUTAS ADMINISTRATIVAS (JWT ADMIN / SUPERADMIN)
  // =======================================================

  // GET /api/noticias/admin/todas - Lista todas (activas e inactivas)
  router.get('/admin/todas', requireAdmin, async (_req, res) => {
    try {
      const resultado = await pool.query(`
        SELECT *
        FROM public.noticias
        ORDER BY fecha_publicacion DESC NULLS LAST, id DESC
      `);
      return res.json(resultado.rows);
    } catch (error) {
      return responderError(res, error);
    }
  });

  // GET /api/noticias/admin/:id - Obtener cualquier noticia por ID (incluso borrador)
  router.get('/admin/:id', requireAdmin, async (req, res) => {
    try {
      const id = validarId(req.params.id);
      const resultado = await pool.query(
        'SELECT * FROM public.noticias WHERE id = $1::int LIMIT 1',
        [id]
      );

      if (!resultado.rowCount) {
        return res.status(404).json({ ok: false, message: 'Noticia oficial no encontrada.' });
      }

      return res.json(resultado.rows[0]);
    } catch (error) {
      return responderError(res, error);
    }
  });

  // GET /api/noticias/:identificador - Público por ID numérico o SLUG
  router.get('/:identificador', async (req, res) => {
    try {
      const raw = String(req.params.identificador || '').trim();
      const esNumerico = /^\d+$/.test(raw);

      const resultado = esNumerico
        ? await pool.query(
            'SELECT * FROM public.noticias WHERE id = $1::int AND activo = TRUE LIMIT 1',
            [Number(raw)]
          )
        : await pool.query(
            'SELECT * FROM public.noticias WHERE slug = $1 AND activo = TRUE LIMIT 1',
            [raw]
          );

      if (!resultado.rowCount) {
        return res.status(404).json({ ok: false, message: 'Noticia oficial no encontrada.' });
      }

      return res.json(resultado.rows[0]);
    } catch (error) {
      return responderError(res, error);
    }
  });

  // POST /api/noticias - Crear comunicado / noticia oficial
  router.post('/', requireAdmin, async (req, res) => {
    try {
      const datos = normalizarDatos(req.body, true);
      const columnas = Object.keys(datos);
      const valores = Object.values(datos);
      const parametros = columnas.map((_, i) => `$${i + 1}`);

      const resultado = await pool.query(
        `INSERT INTO public.noticias (${columnas.join(', ')})
         VALUES (${parametros.join(', ')})
         RETURNING *`,
        valores
      );

      return res.status(201).json(resultado.rows[0]);
    } catch (error) {
      return responderError(res, error);
    }
  });

  // PUT & PATCH /api/noticias/:id - Actualizar noticia oficial
  async function actualizarNoticia(req, res) {
    try {
      const id = validarId(req.params.id);
      const datos = normalizarDatos(req.body, false);
      const columnas = Object.keys(datos);

      const asignaciones = columnas.map(
        (columna, i) => `${columna} = $${i + 1}`
      );
      asignaciones.push('fecha_actualizacion = NOW()');

      const resultado = await pool.query(
        `UPDATE public.noticias
         SET ${asignaciones.join(', ')}
         WHERE id = $${columnas.length + 1}::int
         RETURNING *`,
        [...Object.values(datos), id]
      );

      if (!resultado.rowCount) {
        return res.status(404).json({ ok: false, message: 'Noticia oficial no encontrada.' });
      }

      return res.json(resultado.rows[0]);
    } catch (error) {
      return responderError(res, error);
    }
  }

  router.put('/:id', requireAdmin, actualizarNoticia);
  router.patch('/:id', requireAdmin, actualizarNoticia);

  // DELETE /api/noticias/:id - Eliminar noticia oficial
  router.delete('/:id', requireAdmin, async (req, res) => {
    try {
      const id = validarId(req.params.id);
      const resultado = await pool.query(
        'DELETE FROM public.noticias WHERE id = $1::int RETURNING id',
        [id]
      );

      if (!resultado.rowCount) {
        return res.status(404).json({ ok: false, message: 'Noticia oficial no encontrada.' });
      }

      return res.status(204).end();
    } catch (error) {
      return responderError(res, error);
    }
  });

  return router;
};
// src/routes/noticias.js
const express = require('express');
const jwt = require('jsonwebtoken');
const { withTenantTransaction, assertValidUuid } = require('../middleware/tenantContext');

const JWT_SECRET = process.env.JWT_SECRET || 'boardroom_secret_key_2026';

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
      message: 'Operación bloqueada por política RLS multi-tenant',
      error: 'Operación bloqueada por política RLS multi-tenant'
    });
  }
  return res.status(err.statusCode || 500).json({
    ok: false,
    message: err.message,
    error: err.message,
    code: err.code || null
  });
}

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
  'edicion',
  'contenido',
  'contenido_html',
  'contenido_texto',
  'imagen_destacada_url',
  'autor_nombre',
  'status',
];

const CAMPOS_BOOLEANOS = ['activo', 'destacada', 'es_exclusivo'];

const CAMPOS_ENTEROS = ['tiempo_lectura_min', 'total_vistas_web'];

const CAMPOS_FECHAS = ['fecha_publicacion', 'published_at'];

const CAMPOS_PERMITIDOS = new Set([
  ...Object.keys(CAMPOS_TEXTO),
  ...CAMPOS_LARGOS,
  ...CAMPOS_BOOLEANOS,
  ...CAMPOS_ENTEROS,
  ...CAMPOS_FECHAS,
]);

const CAMPOS_REQUERIDOS = ['titulo'];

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

function htmlATextoPlano(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<\/(p|div|h[1-6]|li|tr|br)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function textoPlanoAHtml(texto) {
  const limpio = String(texto || '').trim();
  if (!limpio) return null;
  if (/<[a-z][\s\S]*>/i.test(limpio)) {
    return limpio;
  }
  return limpio
    .split(/\n\s*\n/)
    .map((bloque) => bloque.trim())
    .filter(Boolean)
    .map((bloque) => `<p>${bloque.replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

function normalizarBooleano(valor, campo) {
  if (typeof valor === 'boolean') return valor;
  if (typeof valor === 'number' && [0, 1].includes(valor)) return valor === 1;
  if (typeof valor === 'string') {
    const limpio = valor.trim().toLowerCase();
    if (['1', 'true', 'si', 'sí', 'yes'].includes(limpio)) return true;
    if (['0', 'false', 'no'].includes(limpio)) return false;
  }
  throw new ApiError(400, `${campo} debe ser booleano (true/false o 1/0).`);
}

function normalizarEntero(valor, campo) {
  if (valor === null || valor === '') return null;
  const numero = Number(valor);
  if (!Number.isInteger(numero) || numero < 0) {
    throw new ApiError(400, `${campo} debe ser un entero positivo o cero.`);
  }
  return numero;
}

function normalizarFecha(valor, campo) {
  if (valor === null || valor === '') return null;
  const fechaValida = new Date(valor);
  if (Number.isNaN(fechaValida.getTime())) {
    throw new ApiError(400, `${campo} no tiene un formato de fecha válido.`);
  }
  return fechaValida.toISOString();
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

    const limpio = valor?.trim() || null;
    if (campo === 'status' && limpio) {
      datos[campo] = limpio.toLowerCase();
    } else {
      datos[campo] = limpio;
    }
  }

  for (const campo of CAMPOS_BOOLEANOS) {
    if (!Object.hasOwn(body, campo)) continue;
    datos[campo] = normalizarBooleano(body[campo], campo);
  }

  for (const campo of CAMPOS_ENTEROS) {
    if (!Object.hasOwn(body, campo)) continue;
    datos[campo] = normalizarEntero(body[campo], campo);
  }

  for (const campo of CAMPOS_FECHAS) {
    if (!Object.hasOwn(body, campo)) continue;
    datos[campo] = normalizarFecha(body[campo], campo);
  }

  // Sincronización de campos complementarios y alias del esquema de noticias
  if (Object.hasOwn(body, 'autor') && !Object.hasOwn(body, 'autor_nombre')) {
    datos.autor_nombre = datos.autor;
  } else if (Object.hasOwn(body, 'autor_nombre') && !Object.hasOwn(body, 'autor')) {
    datos.autor = datos.autor_nombre ? datos.autor_nombre.slice(0, CAMPOS_TEXTO.autor) : null;
  }

  if (Object.hasOwn(body, 'imagen_portada') && !Object.hasOwn(body, 'imagen_destacada_url')) {
    datos.imagen_destacada_url = datos.imagen_portada;
  } else if (Object.hasOwn(body, 'imagen_destacada_url') && !Object.hasOwn(body, 'imagen_portada')) {
    datos.imagen_portada = datos.imagen_destacada_url
      ? datos.imagen_destacada_url.slice(0, CAMPOS_TEXTO.imagen_portada)
      : null;
  }

  if (Object.hasOwn(body, 'destacada') && !Object.hasOwn(body, 'es_exclusivo')) {
    datos.es_exclusivo = datos.destacada;
  } else if (Object.hasOwn(body, 'es_exclusivo') && !Object.hasOwn(body, 'destacada')) {
    datos.destacada = datos.es_exclusivo;
  }

  if (Object.hasOwn(body, 'fecha_publicacion') && !Object.hasOwn(body, 'published_at')) {
    datos.published_at = datos.fecha_publicacion;
  } else if (Object.hasOwn(body, 'published_at') && !Object.hasOwn(body, 'fecha_publicacion')) {
    datos.fecha_publicacion = datos.published_at;
  }

  // Sincronización de contenido / contenido_principal / contenido_html / contenido_texto
  const tieneCampoContenido =
    Object.hasOwn(body, 'contenido_principal') ||
    Object.hasOwn(body, 'contenido') ||
    Object.hasOwn(body, 'contenido_html') ||
    Object.hasOwn(body, 'contenido_texto');

  if (tieneCampoContenido) {
    const baseContenido =
      datos.contenido_html ??
      datos.contenido_principal ??
      datos.contenido ??
      datos.contenido_texto ??
      null;

    if (!datos.contenido_html && baseContenido) {
      datos.contenido_html = textoPlanoAHtml(baseContenido);
    }

    if (!datos.contenido_texto && (datos.contenido_html || baseContenido)) {
      const textoExtraido = htmlATextoPlano(datos.contenido_html || baseContenido);
      datos.contenido_texto = textoExtraido || null;
    }

    if (!datos.contenido_principal && (datos.contenido_texto || datos.contenido || datos.contenido_html)) {
      datos.contenido_principal =
        datos.contenido_texto || datos.contenido || htmlATextoPlano(datos.contenido_html) || null;
    }

    if (!datos.contenido && (datos.contenido_html || datos.contenido_principal)) {
      datos.contenido = datos.contenido_html || datos.contenido_principal;
    }
  }

  if (Object.hasOwn(body, 'status') && !Object.hasOwn(body, 'activo')) {
    if (datos.status === 'publicado') {
      datos.activo = true;
    } else if (['borrador', 'archivado', 'inactivo'].includes(datos.status)) {
      datos.activo = false;
    }
  } else if (Object.hasOwn(body, 'activo') && !Object.hasOwn(body, 'status')) {
    datos.status = datos.activo ? 'publicado' : 'borrador';
  }

  if (crear) {
    if (!datos.slug && typeof datos.titulo === 'string' && datos.titulo) {
      datos.slug = generarSlug(datos.titulo);
    }
    if (!Object.hasOwn(body, 'autor') && !Object.hasOwn(body, 'autor_nombre')) {
      datos.autor = 'Sala de Prensa Boardroom';
      datos.autor_nombre = 'Sala de Prensa Boardroom';
    }
    if (!Object.hasOwn(body, 'activo') && !Object.hasOwn(body, 'status')) {
      datos.activo = true;
      datos.status = 'borrador';
    } else if (!Object.hasOwn(datos, 'activo')) {
      datos.activo = datos.status === 'publicado';
    } else if (!Object.hasOwn(datos, 'status')) {
      datos.status = datos.activo ? 'publicado' : 'borrador';
    }
    if (!Object.hasOwn(body, 'destacada') && !Object.hasOwn(body, 'es_exclusivo')) {
      datos.destacada = false;
      datos.es_exclusivo = false;
    }
    if (!Object.hasOwn(body, 'total_vistas_web')) {
      datos.total_vistas_web = 0;
    }
    if (!Object.hasOwn(body, 'fecha_publicacion') && !Object.hasOwn(body, 'published_at')) {
      const ahora = new Date().toISOString();
      datos.fecha_publicacion = ahora;
      datos.published_at = datos.status === 'publicado' ? ahora : null;
    }
  }

  for (const campo of CAMPOS_REQUERIDOS) {
    if (crear || Object.hasOwn(body, campo)) {
      if (typeof datos[campo] !== 'string' || !datos[campo]) {
        throw new ApiError(400, `El campo "${campo}" es obligatorio.`);
      }
    }
  }

  const cuerpoFinal =
    datos.contenido_principal ||
    datos.contenido ||
    datos.contenido_html ||
    datos.contenido_texto;

  if (crear && !cuerpoFinal) {
    throw new ApiError(400, 'El contenido de la noticia es obligatorio.');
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

function responderError(res, error, routeLabel = 'noticias') {
  if (error.code === '42501') {
    return handleTxError(res, error, routeLabel);
  }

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
        condiciones.push(`LOWER(COALESCE(categoria, '')) = LOWER($${valores.length})`);
      }

      if (destacada === 'true' || destacada === '1') {
        condiciones.push('(destacada = TRUE OR es_exclusivo = TRUE)');
      }

      if (q && String(q).trim()) {
        valores.push(`%${String(q).trim()}%`);
        const idx = valores.length;
        condiciones.push(`(
          titulo ILIKE $${idx}
          OR COALESCE(subtitulo, '') ILIKE $${idx}
          OR COALESCE(resumen, '') ILIKE $${idx}
          OR COALESCE(contenido_principal, '') ILIKE $${idx}
          OR COALESCE(contenido_texto, '') ILIKE $${idx}
        )`);
      }

      let limitClause = '';
      if (limit !== undefined && String(limit).trim() !== '') {
        const limitNum = Math.min(Math.max(1, Number(limit) || 20), 100);
        valores.push(limitNum);
        limitClause = `LIMIT $${valores.length}::int`;
      }

      const resultado = await withTenantTransaction(
        pool,
        resolverTxContext(req, null, { allowPublicRead: true }),
        async (client) => client.query(
          `SELECT
             id, categoria, titulo, slug, subtitulo, resumen,
             contenido_principal, imagen_portada, imagen_secundaria, alt_imagen,
             autor, foto_autor, url_autor, cargo_autor,
             meta_title, meta_description, meta_keywords,
             activo, destacada, tiempo_lectura_min,
             fecha_publicacion, fecha_creacion, fecha_actualizacion,
             edicion, contenido, contenido_html, contenido_texto,
             imagen_destacada_url, autor_nombre, es_exclusivo,
             status, published_at, total_vistas_web, updated_at
           FROM public.noticias
           WHERE ${condiciones.join(' AND ')}
           ORDER BY destacada DESC, fecha_publicacion DESC NULLS LAST, id DESC
           ${limitClause}`,
          valores
        )
      );

      return res.json(resultado.rows);
    } catch (error) {
      return responderError(res, error, 'GET /api/noticias');
    }
  });

  // GET /api/noticias/categorias - Categorías activas disponibles
  router.get('/categorias', async (req, res) => {
    try {
      const { rows } = await withTenantTransaction(
        pool,
        resolverTxContext(req, null, { allowPublicRead: true }),
        async (client) => client.query(`
          SELECT categoria, COUNT(*)::int AS total
          FROM public.noticias
          WHERE activo = TRUE AND categoria IS NOT NULL AND BTRIM(categoria) <> ''
          GROUP BY categoria
          ORDER BY categoria ASC
        `)
      );
      return res.json({ ok: true, data: rows });
    } catch (error) {
      return responderError(res, error, 'GET /api/noticias/categorias');
    }
  });

  // =======================================================
  // 2. RUTAS ADMINISTRATIVAS (JWT ADMIN / SUPERADMIN)
  // =======================================================

  // GET /api/noticias/admin/todas - Lista todas (activas e inactivas)
  router.get('/admin/todas', requireAdmin, async (req, res) => {
    try {
      const resultado = await withTenantTransaction(
        pool,
        resolverTxContext(req),
        async (client) => client.query(`
          SELECT *
          FROM public.noticias
          ORDER BY fecha_publicacion DESC NULLS LAST, id DESC
        `)
      );
      return res.json(resultado.rows);
    } catch (error) {
      return responderError(res, error, 'GET /api/noticias/admin/todas');
    }
  });

  // GET /api/noticias/admin/:id - Obtener cualquier noticia por ID (incluso borrador)
  router.get('/admin/:id', requireAdmin, async (req, res) => {
    try {
      const id = validarId(req.params.id);
      const resultado = await withTenantTransaction(
        pool,
        resolverTxContext(req),
        async (client) => client.query(
          'SELECT * FROM public.noticias WHERE id = $1::int LIMIT 1',
          [id]
        )
      );

      if (!resultado.rowCount) {
        return res.status(404).json({ ok: false, message: 'Noticia oficial no encontrada.' });
      }

      return res.json(resultado.rows[0]);
    } catch (error) {
      return responderError(res, error, 'GET /api/noticias/admin/:id');
    }
  });

  // GET /api/noticias/:identificador - Público por ID numérico o SLUG
  router.get('/:identificador', async (req, res) => {
    try {
      const raw = String(req.params.identificador || '').trim();
      const esNumerico = /^\d+$/.test(raw);

      const resultado = await withTenantTransaction(
        pool,
        resolverTxContext(req, null, { allowPublicRead: true }),
        async (client) => (
          esNumerico
            ? client.query(
                `UPDATE public.noticias
                 SET total_vistas_web = COALESCE(total_vistas_web, 0) + 1
                 WHERE id = $1::int AND activo = TRUE
                 RETURNING *`,
                [Number(raw)]
              )
            : client.query(
                `UPDATE public.noticias
                 SET total_vistas_web = COALESCE(total_vistas_web, 0) + 1
                 WHERE slug = $1 AND activo = TRUE
                 RETURNING *`,
                [raw]
              )
        )
      );

      if (!resultado.rowCount) {
        return res.status(404).json({ ok: false, message: 'Noticia oficial no encontrada.' });
      }

      return res.json(resultado.rows[0]);
    } catch (error) {
      return responderError(res, error, 'GET /api/noticias/:identificador');
    }
  });

  // POST /api/noticias - Crear comunicado / noticia oficial
  router.post('/', requireAdmin, async (req, res) => {
    try {
      const datos = normalizarDatos(req.body, true);
      const columnas = Object.keys(datos);
      const valores = Object.values(datos);
      const parametros = columnas.map((_, i) => `$${i + 1}`);

      const resultado = await withTenantTransaction(
        pool,
        resolverTxContext(req),
        async (client) => client.query(
          `INSERT INTO public.noticias (${columnas.join(', ')})
           VALUES (${parametros.join(', ')})
           RETURNING *`,
          valores
        )
      );

      return res.status(201).json(resultado.rows[0]);
    } catch (error) {
      return responderError(res, error, 'POST /api/noticias');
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
      asignaciones.push('updated_at = NOW()');

      const resultado = await withTenantTransaction(
        pool,
        resolverTxContext(req),
        async (client) => client.query(
          `UPDATE public.noticias
           SET ${asignaciones.join(', ')}
           WHERE id = $${columnas.length + 1}::int
           RETURNING *`,
          [...Object.values(datos), id]
        )
      );

      if (!resultado.rowCount) {
        return res.status(404).json({ ok: false, message: 'Noticia oficial no encontrada.' });
      }

      return res.json(resultado.rows[0]);
    } catch (error) {
      return responderError(res, error, 'PUT/PATCH /api/noticias/:id');
    }
  }

  router.put('/:id', requireAdmin, actualizarNoticia);
  router.patch('/:id', requireAdmin, actualizarNoticia);

  // DELETE /api/noticias/:id - Eliminar noticia oficial
  router.delete('/:id', requireAdmin, async (req, res) => {
    try {
      const id = validarId(req.params.id);
      const resultado = await withTenantTransaction(
        pool,
        resolverTxContext(req),
        async (client) => client.query(
          'DELETE FROM public.noticias WHERE id = $1::int RETURNING id',
          [id]
        )
      );

      if (!resultado.rowCount) {
        return res.status(404).json({ ok: false, message: 'Noticia oficial no encontrada.' });
      }

      return res.status(204).end();
    } catch (error) {
      return responderError(res, error, 'DELETE /api/noticias/:id');
    }
  });

  return router;
};

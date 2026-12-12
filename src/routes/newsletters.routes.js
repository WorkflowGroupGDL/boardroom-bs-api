const express = require('express');

const generarSlug = (texto) =>
  String(texto || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\w\-]+/g, '')
    .replace(/\-\-+/g, '-')
    .replace(/^-+|-+$/g, '');

module.exports = function createNewslettersRouter(pool) {
  const router = express.Router();

  // GET /api/newsletters (acepta ?todos=1 o ?estado= para el panel admin)
  router.get('/', async (req, res) => {
    try {
      const incluirTodos = String(req.query.todos || req.query.all || '').toLowerCase() === '1' ||
        String(req.query.todos || req.query.all || '').toLowerCase() === 'true';
      const estadoFiltro = String(req.query.status || req.query.estado || '').trim().toLowerCase();

      let queryText = `
        SELECT id, slug, titulo, subtitulo, edicion, categoria, contenido_html, contenido_texto,
               imagen_destacada_url, autor_nombre, es_exclusivo, status, published_at, total_vistas_web
        FROM public.newsletters
      `;
      const params = [];

      if (estadoFiltro && estadoFiltro !== 'todos') {
        queryText += ' WHERE LOWER(status) = $1';
        params.push(estadoFiltro);
      } else if (!incluirTodos) {
        queryText += ' WHERE status = $1';
        params.push('publicado');
      }

      queryText += ' ORDER BY published_at DESC NULLS LAST, id DESC';

      const { rows } = await pool.query(queryText, params);
      return res.json(rows);
    } catch (err) {
      console.error('Error al leer newsletters de PostgreSQL:', err);
      return res.status(500).json({ error: 'Error interno al leer los datos del servidor' });
    }
  });

  // GET /api/newsletters/search?q=
  router.get('/search', async (req, res) => {
    const query = String(req.query.q || '').trim();

    if (!query) {
      return res.status(400).json({ error: 'Debes proporcionar un término de búsqueda en el parámetro ?q=' });
    }

    try {
      const sqlMatch = `%${query}%`;
      const queryText = `
        SELECT id, slug, titulo, subtitulo, edicion, categoria, status, published_at
        FROM public.newsletters
        WHERE (titulo ILIKE $1 OR subtitulo ILIKE $1 OR edicion ILIKE $1 OR categoria ILIKE $1 OR contenido_html ILIKE $1 OR contenido_texto ILIKE $1)
          AND status = 'publicado'
        ORDER BY published_at DESC NULLS LAST, id DESC
      `;
      const { rows } = await pool.query(queryText, [sqlMatch]);

      return res.json({
        busqueda: query,
        totalResultados: rows.length,
        resultados: rows,
      });
    } catch (err) {
      console.error('Error en la búsqueda de newsletters en PostgreSQL:', err);
      return res.status(500).json({ error: 'Error interno al realizar la búsqueda' });
    }
  });

  // GET /api/newsletters/:idOrSlug
  router.get('/:idOrSlug', async (req, res) => {
    const param = String(req.params.idOrSlug || '').trim();
    const esIdNumerico = /^\d+$/.test(param);

    try {
      const queryText = esIdNumerico
        ? 'SELECT * FROM public.newsletters WHERE id = $1 LIMIT 1'
        : 'SELECT * FROM public.newsletters WHERE slug = $1 LIMIT 1';
      const { rows } = await pool.query(queryText, [esIdNumerico ? Number(param) : param]);

      if (rows.length === 0) {
        return res.status(404).json({ error: 'Newsletter no encontrado' });
      }

      if (!esIdNumerico) {
        pool
          .query(
            'UPDATE public.newsletters SET total_vistas_web = COALESCE(total_vistas_web, 0) + 1 WHERE slug = $1',
            [param]
          )
          .catch((err) => console.error('Error actualizando vistas de newsletter:', err));
      }

      return res.json(rows[0]);
    } catch (err) {
      console.error('Error al obtener el newsletter de PostgreSQL:', err);
      return res.status(500).json({ error: 'Error interno al buscar la publicación' });
    }
  });

  // POST /api/newsletters
  router.post('/', async (req, res) => {
    const {
      titulo,
      subtitulo,
      resumen,
      edicion,
      categoria,
      contenido_html,
      contenido_texto,
      imagen_destacada_url,
      imagen_url,
      autor_nombre,
      autor,
      es_exclusivo,
      status,
      estado,
      published_at,
      fecha_publicacion,
      slug: slugBody,
    } = req.body || {};

    if (!titulo || !contenido_html || !contenido_texto) {
      return res.status(400).json({ error: 'El título, contenido_html y contenido_texto son obligatorios.' });
    }

    try {
      const slug = generarSlug(slugBody || titulo);
      const estadoFinal = String(status || estado || 'publicado').trim().toLowerCase();
      const fechaRaw = published_at || fecha_publicacion;
      const publishedAtFinal = fechaRaw ? new Date(fechaRaw) : (estadoFinal === 'publicado' ? new Date() : null);

      const queryText = `
        INSERT INTO public.newsletters
          (slug, titulo, subtitulo, edicion, categoria, contenido_html, contenido_texto, imagen_destacada_url, autor_nombre, es_exclusivo, status, published_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
        RETURNING *
      `;

      const values = [
        slug,
        String(titulo).trim(),
        (subtitulo ?? resumen) ? String(subtitulo ?? resumen).trim() : null,
        edicion ? String(edicion).trim() : null,
        categoria ? String(categoria).trim() : null,
        contenido_html,
        contenido_texto,
        (imagen_destacada_url ?? imagen_url) ? String(imagen_destacada_url ?? imagen_url).trim() : null,
        (autor_nombre ?? autor) ? String(autor_nombre ?? autor).trim() : 'Equipo Boardroom',
        Boolean(es_exclusivo),
        estadoFinal,
        publishedAtFinal,
      ];

      const { rows } = await pool.query(queryText, values);
      return res.status(201).json(rows[0]);
    } catch (err) {
      console.error('Error al guardar newsletter en PostgreSQL:', err);
      if (err.code === '23505') {
        return res.status(400).json({ error: 'Ya existe una publicación con un título idéntico o muy similar.' });
      }
      return res.status(500).json({ error: 'Error interno al intentar guardar la publicación.' });
    }
  });

  // PUT /api/newsletters/:idOrSlug
  router.put('/:idOrSlug', async (req, res) => {
    const param = String(req.params.idOrSlug || '').trim();
    const esIdNumerico = /^\d+$/.test(param);

    const {
      titulo,
      subtitulo,
      resumen,
      edicion,
      categoria,
      contenido_html,
      contenido_texto,
      imagen_destacada_url,
      imagen_url,
      autor_nombre,
      autor,
      es_exclusivo,
      status,
      estado,
      published_at,
      fecha_publicacion,
      slug: slugBody,
    } = req.body || {};

    if (!titulo || !contenido_html || !contenido_texto) {
      return res.status(400).json({ error: 'El título, contenido_html y contenido_texto son obligatorios.' });
    }

    try {
      const slug = generarSlug(slugBody || titulo);
      const estadoFinal = String(status || estado || 'publicado').trim().toLowerCase();
      const fechaRaw = published_at || fecha_publicacion;
      const publishedAtFinal = fechaRaw ? new Date(fechaRaw) : null;

      const whereClause = esIdNumerico ? 'id = $13' : 'slug = $13';
      const targetVal = esIdNumerico ? Number(param) : param;

      const queryText = `
        UPDATE public.newsletters
        SET slug = $1,
            titulo = $2,
            subtitulo = $3,
            edicion = $4,
            categoria = $5,
            contenido_html = $6,
            contenido_texto = $7,
            imagen_destacada_url = $8,
            autor_nombre = $9,
            es_exclusivo = $10,
            status = $11,
            published_at = COALESCE($12, published_at)
        WHERE ${whereClause}
        RETURNING *
      `;

      const values = [
        slug,
        String(titulo).trim(),
        (subtitulo ?? resumen) ? String(subtitulo ?? resumen).trim() : null,
        edicion ? String(edicion).trim() : null,
        categoria ? String(categoria).trim() : null,
        contenido_html,
        contenido_texto,
        (imagen_destacada_url ?? imagen_url) ? String(imagen_destacada_url ?? imagen_url).trim() : null,
        (autor_nombre ?? autor) ? String(autor_nombre ?? autor).trim() : 'Equipo Boardroom',
        Boolean(es_exclusivo),
        estadoFinal,
        publishedAtFinal,
        targetVal,
      ];

      const { rows } = await pool.query(queryText, values);
      if (rows.length === 0) {
        return res.status(404).json({ error: 'Newsletter no encontrado para actualizar' });
      }

      return res.json(rows[0]);
    } catch (err) {
      console.error('Error al actualizar newsletter en PostgreSQL:', err);
      if (err.code === '23505') {
        return res.status(400).json({ error: 'Ya existe una publicación con ese slug o título.' });
      }
      return res.status(500).json({ error: 'Error interno al actualizar la publicación.' });
    }
  });

  // DELETE /api/newsletters/:idOrSlug
  router.delete('/:idOrSlug', async (req, res) => {
    const param = String(req.params.idOrSlug || '').trim();
    const esIdNumerico = /^\d+$/.test(param);

    try {
      const queryText = esIdNumerico
        ? 'DELETE FROM public.newsletters WHERE id = $1 RETURNING id'
        : 'DELETE FROM public.newsletters WHERE slug = $1 RETURNING id';
      const { rows } = await pool.query(queryText, [esIdNumerico ? Number(param) : param]);

      if (rows.length === 0) {
        return res.status(404).json({ error: 'Newsletter no encontrado para eliminar' });
      }

      return res.json({ ok: true, deletedId: rows[0].id });
    } catch (err) {
      console.error('Error al eliminar newsletter en PostgreSQL:', err);
      return res.status(500).json({ error: 'Error interno al eliminar la publicación.' });
    }
  });

  return router;
};
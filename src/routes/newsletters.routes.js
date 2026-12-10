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

  // GET /api/newsletters
  router.get('/', async (_req, res) => {
    try {
      const queryText = `
        SELECT id, slug, titulo, subtitulo, imagen_destacada_url, autor_nombre, es_exclusivo, status, published_at
        FROM public.newsletters
        WHERE status = $1
        ORDER BY published_at DESC NULLS LAST, id DESC
      `;
      const { rows } = await pool.query(queryText, ['publicado']);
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
        SELECT id, slug, titulo, subtitulo, status, published_at
        FROM public.newsletters
        WHERE (titulo ILIKE $1 OR contenido_html ILIKE $1 OR contenido_texto ILIKE $1)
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

  // GET /api/newsletters/:slug
  router.get('/:slug', async (req, res) => {
    const blogSlug = String(req.params.slug || '').trim();

    try {
      const queryText = 'SELECT * FROM public.newsletters WHERE slug = $1 LIMIT 1';
      const { rows } = await pool.query(queryText, [blogSlug]);

      if (rows.length === 0) {
        return res.status(404).json({ error: 'Newsletter no encontrado' });
      }

      pool
        .query(
          'UPDATE public.newsletters SET total_vistas_web = COALESCE(total_vistas_web, 0) + 1 WHERE slug = $1',
          [blogSlug]
        )
        .catch((err) => console.error('Error actualizando vistas de newsletter:', err));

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
      contenido_html,
      contenido_texto,
      imagen_destacada_url,
      autor_nombre,
      es_exclusivo,
    } = req.body || {};

    if (!titulo || !contenido_html || !contenido_texto) {
      return res.status(400).json({ error: 'El título, contenido_html y contenido_texto son obligatorios.' });
    }

    try {
      const slug = generarSlug(titulo);
      const status = 'publicado';
      const published_at = new Date();

      const queryText = `
        INSERT INTO public.newsletters
          (slug, titulo, subtitulo, contenido_html, contenido_texto, imagen_destacada_url, autor_nombre, es_exclusivo, status, published_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING *
      `;

      const values = [
        slug,
        String(titulo).trim(),
        subtitulo ? String(subtitulo).trim() : null,
        contenido_html,
        contenido_texto,
        imagen_destacada_url ? String(imagen_destacada_url).trim() : null,
        autor_nombre ? String(autor_nombre).trim() : 'Equipo Boardroom',
        Boolean(es_exclusivo),
        status,
        published_at,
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

  return router;
};
const express = require('express');

module.exports = function createAvisosRouter(pool) {
  const router = express.Router();

  // GET /api/avisos?q=&alcance=&solo_activos=
  router.get('/', async (req, res) => {
    const { q = '', alcance = '', solo_activos = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(alcance).trim()) {
      valores.push(String(alcance).trim());
      condiciones.push(`av.alcance = $${valores.length}`);
    }
    if (String(solo_activos) === 'true') {
      condiciones.push(`av.activo = TRUE AND (av.fecha_expiracion IS NULL OR av.fecha_expiracion >= CURRENT_DATE)`);
    }
    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(av.titulo ILIKE $${idx} OR av.contenido ILIKE $${idx})`);
    }

    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
    try {
      const { rows } = await pool.query(
        `SELECT av.*,
                ce.codigo_ciclo,
                pe.clave_plan,
                gc.clave_grupo
         FROM public.avisos_control_escolar av
         LEFT JOIN public.ciclos_escolares ce ON ce.ciclo_id = av.ciclo_id
         LEFT JOIN public.planes_estudio pe ON pe.plan_id = av.plan_id
         LEFT JOIN public.grupos_clase gc ON gc.grupo_id = av.grupo_id
         ${where}
         ORDER BY av.fecha_publicacion DESC, av.created_at DESC`,
        valores
      );
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/avisos
  router.post('/', async (req, res) => {
    const {
      titulo,
      contenido,
      alcance = 'general',
      ciclo_id = null,
      plan_id = null,
      grupo_id = null,
      prioridad = 'normal',
      fecha_publicacion = null,
      fecha_expiracion = null,
      activo = true,
      publicado_por = null
    } = req.body || {};

    if (!titulo || !contenido) {
      return res.status(400).json({ ok: false, error: 'Faltan titulo y contenido' });
    }

    try {
      const { rows } = await pool.query(
        `INSERT INTO public.avisos_control_escolar
           (titulo, contenido, alcance, ciclo_id, plan_id, grupo_id, prioridad,
            fecha_publicacion, fecha_expiracion, activo, publicado_por)
         VALUES ($1, $2, $3, $4::int, $5::int, $6::uuid, $7,
                 COALESCE($8::date, CURRENT_DATE), $9::date, $10::boolean, $11)
         RETURNING *`,
        [
          String(titulo).trim(),
          String(contenido).trim(),
          alcance,
          ciclo_id ? Number(ciclo_id) : null,
          plan_id ? Number(plan_id) : null,
          grupo_id || null,
          prioridad,
          fecha_publicacion || null,
          fecha_expiracion || null,
          Boolean(activo),
          publicado_por || null
        ]
      );
      res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // PATCH /api/avisos/:avisoId
  router.patch('/:avisoId', async (req, res) => {
    const { avisoId } = req.params;
    const { titulo, contenido, prioridad, fecha_expiracion, activo } = req.body || {};
    try {
      const { rows } = await pool.query(
        `UPDATE public.avisos_control_escolar
         SET titulo = COALESCE(NULLIF($1, ''), titulo),
             contenido = COALESCE(NULLIF($2, ''), contenido),
             prioridad = COALESCE(NULLIF($3, ''), prioridad),
             fecha_expiracion = COALESCE($4::date, fecha_expiracion),
             activo = COALESCE($5::boolean, activo),
             updated_at = NOW()
         WHERE aviso_id = $6::uuid
         RETURNING *`,
        [
          titulo ?? null,
          contenido ?? null,
          prioridad || null,
          fecha_expiracion || null,
          typeof activo === 'boolean' ? activo : null,
          avisoId
        ]
      );
      if (!rows.length) return res.status(404).json({ ok: false, error: 'Aviso no encontrado' });
      res.json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
};
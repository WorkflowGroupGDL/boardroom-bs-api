const express = require('express');
const { notificarAliado } = require('../services/alianzasWebhook');

module.exports = function createAlianzasRouter(pool) {
  const router = express.Router();

  // GET /api/alianzas
  router.get('/', async (req, res) => {
    try {
      const { rows } = await pool.query(`SELECT * FROM public.aliados_comerciales ORDER BY created_at DESC`);
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/alianzas
  router.post('/', async (req, res) => {
    const {
      nombre_aliado,
      codigo_referido,
      email_contacto = null,
      tipo_comision = 'porcentaje',
      valor_comision,
      base_calculo = 'monto_neto',
      dias_garantia = 15,
      webhook_url = null,
      webhook_secret = null,
      webhook_activo = false,
    } = req.body;

    try {
      const { rows } = await pool.query(
        `INSERT INTO public.aliados_comerciales (
          nombre_aliado, codigo_referido, email_contacto, tipo_comision,
          valor_comision, base_calculo, dias_garantia,
          webhook_url, webhook_secret, webhook_activo
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING *`,
        [
          nombre_aliado,
          codigo_referido,
          email_contacto,
          tipo_comision,
          valor_comision,
          base_calculo,
          dias_garantia,
          webhook_url,
          webhook_secret,
          Boolean(webhook_activo),
        ]
      );
      return res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // PATCH /api/alianzas/:aliadoId/webhook
  router.patch('/:aliadoId/webhook', async (req, res) => {
    const { aliadoId } = req.params;
    const { webhook_url, webhook_secret, webhook_activo = true } = req.body;

    if (webhook_activo && (!webhook_url || !/^https:\/\//i.test(String(webhook_url).trim()))) {
      return res.status(400).json({
        ok: false,
        error: 'Cuando webhook_activo es true se requiere un webhook_url con https://',
      });
    }

    try {
      const { rows } = await pool.query(
        `UPDATE public.aliados_comerciales
         SET webhook_url = $1,
             webhook_secret = COALESCE($2, webhook_secret),
             webhook_activo = $3
         WHERE aliado_id = $4
         RETURNING aliado_id, nombre_aliado, codigo_referido, webhook_url, webhook_activo`,
        [webhook_url ? webhook_url.trim() : null, webhook_secret || null, Boolean(webhook_activo), aliadoId]
      );

      if (!rows.length) {
        return res.status(404).json({ ok: false, error: 'Aliado no encontrado' });
      }

      return res.json({ ok: true, data: rows[0] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /api/alianzas/:aliadoId/referidos
  router.get('/:aliadoId/referidos', async (req, res) => {
    const { aliadoId } = req.params;
    const { estatus_inscripcion, estatus_comision } = req.query;

    const condiciones = ['ar.aliado_id = $1'];
    const valores = [aliadoId];

    if (estatus_inscripcion) {
      valores.push(estatus_inscripcion);
      condiciones.push(`ip.estatus = $${valores.length}`);
    }

    if (estatus_comision) {
      valores.push(estatus_comision);
      condiciones.push(`ca.estatus_comision = $${valores.length}`);
    }

    const whereClause = `WHERE ${condiciones.join(' AND ')}`;

    try {
      const { rows } = await pool.query(
        `SELECT
           ar.atribucion_id,
           ar.aliado_id,
           ac.nombre_aliado,
           ac.codigo_referido,
           ar.prospecto_id,
           ar.alumno_id,
           ar.correo_prospecto,
           ar.nombre_prospecto,
           ar.programa_codigo,
           ar.estatus_atribucion,
           ar.atribuido_at,
           ar.created_at,
           a.matricula,
           a.estatus_general,
           p.persona_id,
           p.nombre,
           p.apellido_paterno,
           p.apellido_materno,
           p.email_personal,
           ip.inscripcion_id,
           ip.estatus AS estatus_inscripcion,
           ip.generacion,
           ip.fecha_inscripcion,
           COALESCE(SUM(pg.monto_pagado) FILTER (WHERE pg.estatus = 'aplicado'), 0)::NUMERIC(12,2) AS total_pagado_aplicado,
           COUNT(pg.pago_id) FILTER (WHERE pg.estatus = 'aplicado')::INT AS pagos_aplicados,
           ca.comision_id,
           ca.estatus_comision,
           ca.monto_base,
           ca.porcentaje_comision,
           ca.monto_comision,
           ca.fecha_disponible,
           ca.fecha_aprobacion,
           ca.fecha_liquidacion,
           ca.liquidacion_id
         FROM public.atribuciones_referido ar
         JOIN public.aliados_comerciales ac ON ac.aliado_id = ar.aliado_id
         LEFT JOIN public.alumnos a ON a.alumno_id = ar.alumno_id
         LEFT JOIN public.personas p ON p.persona_id = a.persona_id
         LEFT JOIN public.inscripciones_programa ip
           ON ip.inscripcion_id = (
             SELECT ip2.inscripcion_id
             FROM public.inscripciones_programa ip2
             WHERE ip2.alumno_id = ar.alumno_id
             ORDER BY ip2.created_at DESC
             LIMIT 1
           )
         LEFT JOIN public.pagos_alumnos pg ON pg.inscripcion_id = ip.inscripcion_id
         LEFT JOIN public.comisiones_aliados ca ON ca.atribucion_id = ar.atribucion_id
         ${whereClause}
         GROUP BY
           ar.atribucion_id, ar.aliado_id, ac.nombre_aliado, ac.codigo_referido,
           ar.prospecto_id, ar.alumno_id, ar.correo_prospecto, ar.nombre_prospecto,
           ar.programa_codigo, ar.estatus_atribucion, ar.atribuido_at, ar.created_at,
           a.matricula, a.estatus_general,
           p.persona_id, p.nombre, p.apellido_paterno, p.apellido_materno, p.email_personal,
           ip.inscripcion_id, ip.estatus, ip.generacion, ip.fecha_inscripcion,
           ca.comision_id, ca.estatus_comision, ca.monto_base, ca.porcentaje_comision,
           ca.monto_comision, ca.fecha_disponible, ca.fecha_aprobacion,
           ca.fecha_liquidacion, ca.liquidacion_id
         ORDER BY ar.created_at DESC`,
        valores
      );

      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /api/alianzas/comisiones
  router.get('/comisiones', async (req, res) => {
    const { aliado_id, estatus } = req.query;
    const condiciones = [];
    const valores = [];

    if (aliado_id) {
      valores.push(aliado_id);
      condiciones.push(`ca.aliado_id = $${valores.length}`);
    }
    if (estatus) {
      valores.push(estatus);
      condiciones.push(`ca.estatus_comision = $${valores.length}`);
    }

    const whereClause = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const { rows } = await pool.query(
        `SELECT
           ca.*,
           ac.nombre_aliado,
           ac.codigo_referido,
           ar.alumno_id,
           ar.prospecto_id,
           ar.correo_prospecto,
           ar.nombre_prospecto,
           p.nombre,
           p.apellido_paterno,
           p.apellido_materno,
           a.matricula
         FROM public.comisiones_aliados ca
         JOIN public.aliados_comerciales ac ON ac.aliado_id = ca.aliado_id
         LEFT JOIN public.atribuciones_referido ar ON ar.atribucion_id = ca.atribucion_id
         LEFT JOIN public.alumnos a ON a.alumno_id = ar.alumno_id
         LEFT JOIN public.personas p ON p.persona_id = a.persona_id
         ${whereClause}
         ORDER BY ca.created_at DESC`,
        valores
      );
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/alianzas/comisiones/aprobar-disponibles
  router.post('/comisiones/aprobar-disponibles', async (req, res) => {
    const { fecha_corte = null } = req.body || {};
    try {
      await pool.query(
        `CALL public.sp_aprobar_comisiones_disponibles(COALESCE($1::date, CURRENT_DATE))`,
        [fecha_corte]
      );

      const { rows: aprobadas } = await pool.query(
        `SELECT comision_id, aliado_id, atribucion_id, referencia_operacion, monto_comision, estatus_comision
         FROM public.comisiones_aliados
         WHERE estatus_comision = 'aprobada'`
      );

      for (const c of aprobadas) {
        await notificarAliado(pool, {
          aliadoId: c.aliado_id,
          evento: 'comision.aprobada',
          payload: c,
        }).catch(() => {});
      }

      return res.json({ ok: true, mensaje: 'Comisiones elegibles aprobadas' });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/alianzas/comisiones/liquidar
  router.post('/comisiones/liquidar', async (req, res) => {
    const { aliado_id, referencia_liquidacion, fecha_liquidacion = null } = req.body;
    if (!aliado_id || !referencia_liquidacion) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan campos obligatorios: aliado_id, referencia_liquidacion',
      });
    }

    try {
      await pool.query(
        `CALL public.sp_liquidar_comisiones_aliado($1, $2, COALESCE($3::date, CURRENT_DATE))`,
        [aliado_id, referencia_liquidacion, fecha_liquidacion]
      );

      await notificarAliado(pool, {
        aliadoId: aliado_id,
        evento: 'comision.liquidada',
        payload: {
          aliado_id,
          referencia_liquidacion,
          fecha_liquidacion: fecha_liquidacion || new Date().toISOString().slice(0, 10),
        },
      }).catch(() => {});

      return res.json({ ok: true, mensaje: 'Comisiones aprobadas liquidadas' });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
};
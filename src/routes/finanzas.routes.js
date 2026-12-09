const express = require('express');

module.exports = function createFinanzasRouter(pool) {
  const router = express.Router();

  function generarFolioRecibo() {
    const anio = new Date().getFullYear();
    const rand = Math.floor(100000 + Math.random() * 900000);
    return `REC-BBS-${anio}-${rand}`;
  }

  // ==========================================================================
  // 1. CONCEPTOS DE COBRO
  // ==========================================================================

  // GET /api/finanzas/conceptos?q=
  router.get('/conceptos', async (req, res) => {
    const { q = '' } = req.query;
    const valores = [];
    let where = '';
    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      where = `WHERE clave_concepto ILIKE $1 OR nombre_concepto ILIKE $1 OR tipo_concepto ILIKE $1`;
    }
    try {
      const { rows } = await pool.query(
        `SELECT * FROM public.conceptos_cobro ${where} ORDER BY concepto_id ASC`,
        valores
      );
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/finanzas/conceptos
  router.post('/conceptos', async (req, res) => {
    const {
      clave_concepto,
      nombre_concepto,
      tipo_concepto = 'colegiatura',
      monto_base = 0,
      moneda = 'MXN',
      aplica_beca = true,
      activo = true
    } = req.body || {};

    if (!clave_concepto || !nombre_concepto) {
      return res.status(400).json({ ok: false, error: 'Faltan clave_concepto y nombre_concepto' });
    }

    try {
      const { rows } = await pool.query(
        `INSERT INTO public.conceptos_cobro
           (clave_concepto, nombre_concepto, tipo_concepto, monto_base, moneda, aplica_beca, activo)
         VALUES ($1, $2, $3, $4::numeric, $5, $6::boolean, $7::boolean)
         RETURNING *`,
        [
          String(clave_concepto).trim(),
          String(nombre_concepto).trim(),
          tipo_concepto,
          Number(monto_base || 0),
          moneda,
          Boolean(aplica_beca),
          Boolean(activo)
        ]
      );
      res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // PATCH /api/finanzas/conceptos/:conceptoId
  router.patch('/conceptos/:conceptoId', async (req, res) => {
    const { conceptoId } = req.params;
    const { clave_concepto, nombre_concepto, tipo_concepto, monto_base, aplica_beca, activo } = req.body || {};
    try {
      const { rows } = await pool.query(
        `UPDATE public.conceptos_cobro
         SET clave_concepto = COALESCE(NULLIF($1, ''), clave_concepto),
             nombre_concepto = COALESCE(NULLIF($2, ''), nombre_concepto),
             tipo_concepto = COALESCE(NULLIF($3, ''), tipo_concepto),
             monto_base = COALESCE($4::numeric, monto_base),
             aplica_beca = COALESCE($5::boolean, aplica_beca),
             activo = COALESCE($6::boolean, activo),
             updated_at = NOW()
         WHERE concepto_id = $7::int
         RETURNING *`,
        [
          clave_concepto ?? null,
          nombre_concepto ?? null,
          tipo_concepto ?? null,
          monto_base !== undefined && monto_base !== '' ? Number(monto_base) : null,
          typeof aplica_beca === 'boolean' ? aplica_beca : null,
          typeof activo === 'boolean' ? activo : null,
          Number(conceptoId)
        ]
      );
      if (!rows.length) return res.status(404).json({ ok: false, error: 'Concepto no encontrado' });
      res.json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ==========================================================================
  // 2. BECAS Y APOYOS (CATÁLOGO Y ASIGNACIÓN A ALUMNO)
  // ==========================================================================

  // GET /api/finanzas/becas
  router.get('/becas', async (_req, res) => {
    try {
      const { rows } = await pool.query(`SELECT * FROM public.becas_apoyos ORDER BY beca_id ASC`);
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/finanzas/becas
  router.post('/becas', async (req, res) => {
    const {
      clave_beca,
      nombre_beca,
      tipo_descuento = 'porcentaje',
      valor_descuento = 0,
      promedio_minimo = 8.5,
      activo = true
    } = req.body || {};

    if (!clave_beca || !nombre_beca) {
      return res.status(400).json({ ok: false, error: 'Faltan clave_beca y nombre_beca' });
    }

    try {
      const { rows } = await pool.query(
        `INSERT INTO public.becas_apoyos
           (clave_beca, nombre_beca, tipo_descuento, valor_descuento, promedio_minimo, activo)
         VALUES ($1, $2, $3, $4::numeric, $5::numeric, $6::boolean)
         RETURNING *`,
        [
          String(clave_beca).trim(),
          String(nombre_beca).trim(),
          tipo_descuento,
          Number(valor_descuento || 0),
          promedio_minimo !== '' && promedio_minimo !== null ? Number(promedio_minimo) : null,
          Boolean(activo)
        ]
      );
      res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /api/finanzas/becas-alumno?inscripcion_id=
  router.get('/becas-alumno', async (req, res) => {
    const { inscripcion_id = '' } = req.query;
    const valores = [];
    let where = '';
    if (String(inscripcion_id).trim()) {
      valores.push(String(inscripcion_id).trim());
      where = `WHERE ba.inscripcion_id = $1::uuid`;
    }
    try {
      const { rows } = await pool.query(
        `SELECT ba.*, b.clave_beca, b.nombre_beca, b.tipo_descuento, b.valor_descuento,
                a.matricula, p.nombre, p.apellido_paterno
         FROM public.becas_alumno ba
         JOIN public.becas_apoyos b ON b.beca_id = ba.beca_id
         JOIN public.inscripciones_programa ip ON ip.inscripcion_id = ba.inscripcion_id
         JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
         JOIN public.personas p ON p.persona_id = a.persona_id
         ${where}
         ORDER BY ba.created_at DESC`,
        valores
      );
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/finanzas/becas-alumno
  router.post('/becas-alumno', async (req, res) => {
    const {
      inscripcion_id,
      beca_id,
      ciclo_id = null,
      porcentaje_autorizado = null,
      monto_autorizado = null,
      estatus = 'vigente',
      observaciones = null
    } = req.body || {};

    if (!inscripcion_id || !beca_id) {
      return res.status(400).json({ ok: false, error: 'Faltan inscripcion_id y beca_id' });
    }

    try {
      const { rows } = await pool.query(
        `INSERT INTO public.becas_alumno
           (inscripcion_id, beca_id, ciclo_id, porcentaje_autorizado, monto_autorizado, estatus, observaciones)
         VALUES ($1::uuid, $2::int, $3::int, $4::numeric, $5::numeric, $6, $7)
         RETURNING *`,
        [
          inscripcion_id,
          Number(beca_id),
          ciclo_id ? Number(ciclo_id) : null,
          porcentaje_autorizado !== null && porcentaje_autorizado !== '' ? Number(porcentaje_autorizado) : null,
          monto_autorizado !== null && monto_autorizado !== '' ? Number(monto_autorizado) : null,
          estatus,
          observaciones
        ]
      );
      res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // ==========================================================================
  // 3. CARGOS / ESTADO DE CUENTA Y PAGOS
  // ==========================================================================

  // GET /api/finanzas/cargos?q=&estatus=&inscripcion_id=
  router.get('/cargos', async (req, res) => {
    const { q = '', estatus = '', inscripcion_id = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(inscripcion_id).trim()) {
      valores.push(String(inscripcion_id).trim());
      condiciones.push(`ca.inscripcion_id = $${valores.length}::uuid`);
    }
    if (String(estatus).trim()) {
      valores.push(String(estatus).trim());
      condiciones.push(`ca.estatus = $${valores.length}`);
    }
    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        a.matricula ILIKE $${idx}
        OR p.nombre ILIKE $${idx}
        OR p.apellido_paterno ILIKE $${idx}
        OR ca.descripcion_cargo ILIKE $${idx}
        OR COALESCE(ca.periodo_referencia, '') ILIKE $${idx}
      )`);
    }

    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const { rows } = await pool.query(
        `SELECT ca.*,
                cc.clave_concepto, cc.nombre_concepto,
                a.matricula,
                p.nombre, p.apellido_paterno, p.apellido_materno, p.email_personal
         FROM public.cargos_alumno ca
         JOIN public.conceptos_cobro cc ON cc.concepto_id = ca.concepto_id
         JOIN public.inscripciones_programa ip ON ip.inscripcion_id = ca.inscripcion_id
         JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
         JOIN public.personas p ON p.persona_id = a.persona_id
         ${where}
         ORDER BY ca.fecha_vencimiento ASC NULLS LAST, ca.created_at DESC`,
        valores
      );
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/finanzas/cargos (Calcula descuento automático si el alumno tiene beca vigente)
  router.post('/cargos', async (req, res) => {
    const {
      inscripcion_id,
      concepto_id,
      ciclo_id = null,
      descripcion_cargo = null,
      periodo_referencia = null,
      monto_bruto = null,
      descuento_beca = null,
      recargos = 0,
      fecha_vencimiento = null
    } = req.body || {};

    if (!inscripcion_id || !concepto_id) {
      return res.status(400).json({ ok: false, error: 'Faltan inscripcion_id y concepto_id' });
    }

    try {
      const concRes = await pool.query(
        `SELECT * FROM public.conceptos_cobro WHERE concepto_id = $1::int`,
        [Number(concepto_id)]
      );
      if (!concRes.rows.length) {
        return res.status(404).json({ ok: false, error: 'Concepto de cobro no encontrado' });
      }
      const conc = concRes.rows[0];

      const bruto = monto_bruto !== null && monto_bruto !== ''
        ? Number(monto_bruto)
        : Number(conc.monto_base || 0);

      let descuento = 0;
      if (descuento_beca !== null && descuento_beca !== '') {
        descuento = Number(descuento_beca);
      } else if (conc.aplica_beca) {
        const becaRes = await pool.query(
          `SELECT ba.porcentaje_autorizado, ba.monto_autorizado, b.tipo_descuento, b.valor_descuento
           FROM public.becas_alumno ba
           JOIN public.becas_apoyos b ON b.beca_id = ba.beca_id
           WHERE ba.inscripcion_id = $1::uuid AND ba.estatus = 'vigente'
           ORDER BY ba.created_at DESC LIMIT 1`,
          [inscripcion_id]
        );
        if (becaRes.rows.length) {
          const b = becaRes.rows[0];
          if (b.monto_autorizado !== null) {
            descuento = Number(b.monto_autorizado);
          } else {
            const pct = b.porcentaje_autorizado !== null
              ? Number(b.porcentaje_autorizado)
              : (b.tipo_descuento === 'porcentaje' ? Number(b.valor_descuento) : 0);
            descuento = b.tipo_descuento === 'monto_fijo' && b.porcentaje_autorizado === null
              ? Number(b.valor_descuento)
              : Number(((bruto * pct) / 100).toFixed(2));
          }
        }
      }

      const rec = Number(recargos || 0);
      const neto = Number(Math.max(0, bruto - descuento + rec).toFixed(2));
      const descFinal = (descripcion_cargo && String(descripcion_cargo).trim())
        ? String(descripcion_cargo).trim()
        : `${conc.nombre_concepto}${periodo_referencia ? ` (${periodo_referencia})` : ''}`;

      const { rows } = await pool.query(
        `INSERT INTO public.cargos_alumno
           (inscripcion_id, concepto_id, ciclo_id, descripcion_cargo, periodo_referencia,
            monto_bruto, descuento_beca, recargos, monto_neto, monto_pagado, saldo_pendiente,
            fecha_vencimiento, estatus)
         VALUES ($1::uuid, $2::int, $3::int, $4, $5, $6::numeric, $7::numeric, $8::numeric,
                 $9::numeric, 0, $9::numeric, $10::date, CASE WHEN $9 = 0 THEN 'pagado' ELSE 'pendiente' END)
         RETURNING *`,
        [
          inscripcion_id,
          Number(concepto_id),
          ciclo_id ? Number(ciclo_id) : null,
          descFinal,
          periodo_referencia || null,
          bruto,
          descuento,
          rec,
          neto,
          fecha_vencimiento || null
        ]
      );

      res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // GET /api/finanzas/pagos?q=&inscripcion_id=
  router.get('/pagos', async (req, res) => {
    const { q = '', inscripcion_id = '' } = req.query;
    const condiciones = [];
    const valores = [];

    if (String(inscripcion_id).trim()) {
      valores.push(String(inscripcion_id).trim());
      condiciones.push(`pa.inscripcion_id = $${valores.length}::uuid`);
    }
    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        pa.folio_recibo ILIKE $${idx}
        OR COALESCE(pa.referencia_pago, '') ILIKE $${idx}
        OR a.matricula ILIKE $${idx}
        OR p.nombre ILIKE $${idx}
        OR p.apellido_paterno ILIKE $${idx}
      )`);
    }
    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';

    try {
      const { rows } = await pool.query(
        `SELECT pa.*,
                ca.descripcion_cargo,
                a.matricula,
                p.nombre, p.apellido_paterno
         FROM public.pagos_alumno pa
         JOIN public.cargos_alumno ca ON ca.cargo_id = pa.cargo_id
         JOIN public.inscripciones_programa ip ON ip.inscripcion_id = pa.inscripcion_id
         JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
         JOIN public.personas p ON p.persona_id = a.persona_id
         ${where}
         ORDER BY pa.fecha_pago DESC, pa.created_at DESC`,
        valores
      );
      res.json({ ok: true, data: rows });
    } catch (err) {
      res.status(500).json({ ok: false, error: err.message });
    }
  });

  // POST /api/finanzas/pagos (Registra pago y actualiza saldo y estatus del cargo)
  router.post('/pagos', async (req, res) => {
    const {
      cargo_id,
      monto_pagado,
      metodo_pago = 'transferencia',
      referencia_pago = null,
      fecha_pago = null,
      registrado_por = null,
      observaciones = null
    } = req.body || {};

    if (!cargo_id || !monto_pagado || Number(monto_pagado) <= 0) {
      return res.status(400).json({ ok: false, error: 'Se requiere cargo_id y monto_pagado mayor a 0' });
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const cargoRes = await client.query(
        `SELECT * FROM public.cargos_alumno WHERE cargo_id = $1::uuid FOR UPDATE`,
        [cargo_id]
      );
      if (!cargoRes.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ ok: false, error: 'Cargo no encontrado' });
      }
      const cargo = cargoRes.rows[0];
      const abono = Number(Number(monto_pagado).toFixed(2));
      const nuevoPagado = Number((Number(cargo.monto_pagado) + abono).toFixed(2));
      const nuevoSaldo = Number(Math.max(0, Number(cargo.monto_neto) - nuevoPagado).toFixed(2));
      const nuevoEstatus = nuevoSaldo <= 0 ? 'pagado' : 'parcial';

      const folio = generarFolioRecibo();
      const pagoRes = await client.query(
        `INSERT INTO public.pagos_alumno
           (cargo_id, inscripcion_id, folio_recibo, monto_pagado, metodo_pago,
            referencia_pago, fecha_pago, estatus, registrado_por, observaciones)
         VALUES ($1::uuid, $2::uuid, $3, $4::numeric, $5, $6, COALESCE($7::date, CURRENT_DATE), 'aplicado', $8, $9)
         RETURNING *`,
        [
          cargo_id,
          cargo.inscripcion_id,
          folio,
          abono,
          metodo_pago,
          referencia_pago || null,
          fecha_pago || null,
          registrado_por || null,
          observaciones || null
        ]
      );

      await client.query(
        `UPDATE public.cargos_alumno
         SET monto_pagado = $1::numeric,
             saldo_pendiente = $2::numeric,
             estatus = $3,
             updated_at = NOW()
         WHERE cargo_id = $4::uuid`,
        [nuevoPagado, nuevoSaldo, nuevoEstatus, cargo_id]
      );

      await client.query('COMMIT');
      res.status(201).json({
        ok: true,
        data: pagoRes.rows[0],
        saldo_restante: nuevoSaldo,
        estatus_cargo: nuevoEstatus
      });
    } catch (err) {
      await client.query('ROLLBACK');
      res.status(500).json({ ok: false, error: err.message });
    } finally {
      client.release();
    }
  });

  return router;
};

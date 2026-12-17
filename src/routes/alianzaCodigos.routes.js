const express = require('express');
const { createAlianzaCodigosService } = require('../services/alianzaCodigos.service');

const TIPOS_PERMITIDOS = new Set([
  'codigo.canjeado',
  'inscripcion.registrada',
  'pago.cobrado',
  'pago.reembolsado',
  'inscripcion.cancelada',
  'cohorte.confirmada'
]);

module.exports = function createAlianzaCodigosRouter(pool) {
  const router = express.Router();
  const service = createAlianzaCodigosService(pool);

  router.post('/validar', async (req, res) => {
    const { codigo } = req.body || {};
    const resultado = await service.validarCodigo(codigo);
    if (!resultado.ok) {
      return res.status(resultado.status || 400).json({
        ok: false,
        error: resultado.error,
        data: resultado.data || null
      });
    }
    return res.status(200).json({
      ok: true,
      respaldo: resultado.respaldo,
      data: resultado.data
    });
  });

  router.post('/eventos', async (req, res) => {
    const { id_evento, tipo, codigo, ocurrido_en, datos } = req.body || {};
    if (!tipo || !TIPOS_PERMITIDOS.has(tipo) || !codigo) {
      return res.status(400).json({
        ok: false,
        error: 'Se requieren tipo válido y codigo.'
      });
    }

    try {
      const fila = await service.encolarEvento({
        idEvento: id_evento,
        tipo,
        codigo,
        ocurridoEn: ocurrido_en,
        datos
      });
      await service.procesarColaPendientes(10);
      return res.status(202).json({ ok: true, id_evento: fila.id_evento, data: fila });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/procesar-cola', async (req, res) => {
    const limit = Math.min(Math.max(1, Number(req.body?.limit) || 25), 100);
    try {
      const resultados = await service.procesarColaPendientes(limit);
      return res.json({ ok: true, procesados: resultados.length, resultados });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  return router;
};

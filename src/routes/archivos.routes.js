const express = require('express');
const path = require('path');
const fs = require('fs');

module.exports = function createArchivosRouter(pool) {
  const router = express.Router();
  const UPLOADS_BASE_DIR = path.resolve(__dirname, '../../uploads');

  function resolverRutaSegura(rutaRelativa) {
    const limpia = String(rutaRelativa || '').replace(/^\/+/, '');
    const rutaFinal = path.resolve(UPLOADS_BASE_DIR, limpia);
    if (!rutaFinal.startsWith(UPLOADS_BASE_DIR + path.sep)) {
      throw new Error('Ruta de archivo no permitida');
    }
    return rutaFinal;
  }

  // Descargar/ver archivo de expediente SEP validando contra la BD
  router.get('/expediente/:expedienteId', async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT archivo_digital_url
         FROM expediente_alumno
         WHERE expediente_id = $1`,
        [req.params.expedienteId]
      );

      if (!rows.length || !rows[0].archivo_digital_url) {
        return res.status(404).json({ ok: false, error: 'Documento no encontrado en expediente' });
      }

      const ubicacion = rows[0].archivo_digital_url;
      if (/^https?:\/\//i.test(ubicacion)) {
        return res.redirect(ubicacion);
      }

      const rutaAbsoluta = resolverRutaSegura(ubicacion);
      if (!fs.existsSync(rutaAbsoluta)) {
        return res.status(404).json({ ok: false, error: 'Archivo físico no encontrado en servidor' });
      }

      return res.sendFile(rutaAbsoluta);
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }
  });

  // Descargar/ver acuerdo RVOE validando contra la BD
  router.get('/rvoe/:rvoeId', async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT archivo_acuerdo_url
         FROM rvoes
         WHERE rvoe_id = $1`,
        [req.params.rvoeId]
      );

      if (!rows.length || !rows[0].archivo_acuerdo_url) {
        return res.status(404).json({ ok: false, error: 'Acuerdo RVOE sin archivo registrado' });
      }

      const ubicacion = rows[0].archivo_acuerdo_url;
      if (/^https?:\/\//i.test(ubicacion)) {
        return res.redirect(ubicacion);
      }

      const rutaAbsoluta = resolverRutaSegura(ubicacion);
      if (!fs.existsSync(rutaAbsoluta)) {
        return res.status(404).json({ ok: false, error: 'Archivo físico no encontrado en servidor' });
      }

      return res.sendFile(rutaAbsoluta);
    } catch (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }
  });

  return router;
};
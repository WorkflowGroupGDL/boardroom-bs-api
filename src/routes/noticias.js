const express = require("express");
const jwt = require("jsonwebtoken");

const JWT_SECRET = process.env.JWT_SECRET || "boardroom_secret_key_2026";
let pool;
const router = express.Router();

router.use((req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return res.status(401).json({ message: "Debes iniciar sesión." });
  }

  try {
    req.user = jwt.verify(authHeader.slice(7).trim(), JWT_SECRET);
  } catch (_error) {
    return res.status(401).json({ message: "Sesión expirada o inválida." });
  }

  const role = String(req.user.user_role || "").trim().toLowerCase();

  if (!["admin", "superadmin"].includes(role)) {
    return res.status(403).json({ message: "Acceso denegado." });
  }

  return next();
});

const camposTexto = {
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
  meta_title: 255
};

const camposPermitidos = new Set([
  ...Object.keys(camposTexto),
  "resumen",
  "contenido_principal",
  "meta_description",
  "meta_keywords",
  "activo",
  "destacada",
  "fecha_publicacion",
  "tiempo_lectura_min"
]);

const camposRequeridos = [
  "categoria",
  "titulo",
  "slug",
  "contenido_principal"
];

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function normalizarBooleano(valor, campo) {
  if (typeof valor === "boolean") return valor;
  if (typeof valor === "number" && [0, 1].includes(valor)) return valor === 1;
  if (typeof valor === "string") {
    const limpio = valor.trim().toLowerCase();
    if (["1", "true"].includes(limpio)) return true;
    if (["0", "false"].includes(limpio)) return false;
  }
  throw new ApiError(400, `${campo} debe ser booleano o 0/1.`);
}

function normalizarDatos(body, crear = false) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ApiError(400, "El cuerpo debe ser un objeto JSON.");
  }

  const desconocidos = Object.keys(body).filter(
    (campo) => !camposPermitidos.has(campo)
  );

  if (desconocidos.length) {
    throw new ApiError(
      400,
      `Campos no permitidos: ${desconocidos.join(", ")}`
    );
  }

  const datos = {};

  for (const [campo, maximo] of Object.entries(camposTexto)) {
    if (!Object.hasOwn(body, campo)) continue;

    const valor = body[campo];

    if (valor == null || valor === "") {
      datos[campo] = null;
      continue;
    }

    if (typeof valor !== "string") {
      throw new ApiError(400, `${campo} debe ser texto.`);
    }

    const texto = valor.trim();

    if (texto.length > maximo) {
      throw new ApiError(400, `${campo} supera ${maximo} caracteres.`);
    }

    datos[campo] = texto;
  }

  for (const campo of [
    "resumen",
    "contenido_principal",
    "meta_description",
    "meta_keywords"
  ]) {
    if (!Object.hasOwn(body, campo)) continue;

    const valor = body[campo];

    if (valor != null && typeof valor !== "string") {
      throw new ApiError(400, `${campo} debe ser texto.`);
    }

    datos[campo] = valor?.trim() || null;
  }

  for (const campo of ["activo", "destacada"]) {
    if (!Object.hasOwn(body, campo)) continue;
    datos[campo] = normalizarBooleano(body[campo], campo);
  }

  if (crear) {
    if (!Object.hasOwn(datos, "activo")) datos.activo = true;
    if (!Object.hasOwn(datos, "destacada")) datos.destacada = false;
  }

  if (Object.hasOwn(body, "tiempo_lectura_min")) {
    const valor = body.tiempo_lectura_min;

    if (valor === null || valor === "") {
      datos.tiempo_lectura_min = null;
    } else {
      const minutos = Number(valor);

      if (!Number.isInteger(minutos) || minutos < 0) {
        throw new ApiError(
          400,
          "tiempo_lectura_min debe ser un entero positivo o cero."
        );
      }

      datos.tiempo_lectura_min = minutos;
    }
  }

  if (Object.hasOwn(body, "fecha_publicacion")) {
    const fecha = body.fecha_publicacion;

    if (fecha === null || fecha === "") {
      datos.fecha_publicacion = null;
    } else {
      const fechaValida = new Date(fecha);

      if (Number.isNaN(fechaValida.getTime())) {
        throw new ApiError(400, "fecha_publicacion no es válida.");
      }

      datos.fecha_publicacion = fechaValida.toISOString();
    }
  }

  for (const campo of camposRequeridos) {
    if (crear || Object.hasOwn(body, campo)) {
      if (typeof datos[campo] !== "string" || !datos[campo]) {
        throw new ApiError(400, `${campo} es obligatorio.`);
      }
    }
  }

  if (!crear && Object.keys(datos).length === 0) {
    throw new ApiError(400, "No se recibieron campos para actualizar.");
  }

  return datos;
}

function responderError(res, error) {
  if (error.code === "23505") {
    return res.status(409).json({
      message: "Ya existe una noticia con ese slug."
    });
  }

  if (error instanceof ApiError) {
    return res.status(error.status).json({ message: error.message });
  }

  console.error("Error en API de noticias:", error);
  return res.status(500).json({ message: "Error interno del servidor." });
}

function validarId(id) {
  const numero = Number(id);

  if (!Number.isInteger(numero) || numero < 1) {
    throw new ApiError(400, "El id no es válido.");
  }

  return numero;
}

// Listar noticias
router.get("/", async (_req, res) => {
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

// Obtener una noticia
router.get("/:id", async (req, res) => {
  try {
    const id = validarId(req.params.id);
    const resultado = await pool.query(
      "SELECT * FROM public.noticias WHERE id = $1::int",
      [id]
    );

    if (!resultado.rowCount) {
      return res.status(404).json({ message: "Noticia no encontrada." });
    }

    return res.json(resultado.rows[0]);
  } catch (error) {
    return responderError(res, error);
  }
});

// Crear noticia
router.post("/", async (req, res) => {
  try {
    const datos = normalizarDatos(req.body, true);
    const columnas = Object.keys(datos);
    const valores = Object.values(datos);
    const parametros = columnas.map((_, i) => `$${i + 1}`);

    const resultado = await pool.query(
      `INSERT INTO public.noticias (${columnas.join(", ")})
       VALUES (${parametros.join(", ")})
       RETURNING *`,
      valores
    );

    return res.status(201).json(resultado.rows[0]);
  } catch (error) {
    return responderError(res, error);
  }
});

// Actualizar noticia
router.put("/:id", async (req, res) => {
  try {
    const id = validarId(req.params.id);
    const datos = normalizarDatos(req.body);
    const columnas = Object.keys(datos);

    const asignaciones = columnas.map(
      (columna, i) => `${columna} = $${i + 1}`
    );

    asignaciones.push("fecha_actualizacion = CURRENT_TIMESTAMP");

    const resultado = await pool.query(
      `UPDATE public.noticias
       SET ${asignaciones.join(", ")}
       WHERE id = $${columnas.length + 1}::int
       RETURNING *`,
      [...Object.values(datos), id]
    );

    if (!resultado.rowCount) {
      return res.status(404).json({ message: "Noticia no encontrada." });
    }

    return res.json(resultado.rows[0]);
  } catch (error) {
    return responderError(res, error);
  }
});

// Eliminar noticia
router.delete("/:id", async (req, res) => {
  try {
    const id = validarId(req.params.id);
    const resultado = await pool.query(
      "DELETE FROM public.noticias WHERE id = $1::int RETURNING id",
      [id]
    );

    if (!resultado.rowCount) {
      return res.status(404).json({ message: "Noticia no encontrada." });
    }

    return res.status(204).end();
  } catch (error) {
    return responderError(res, error);
  }
});

module.exports = (databasePool) => {
  if (!databasePool || typeof databasePool.query !== "function") {
    throw new TypeError("Se requiere un pool de PostgreSQL para las noticias.");
  }

  pool = databasePool;
  return router;
};
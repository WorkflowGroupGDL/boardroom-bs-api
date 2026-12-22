const express = require('express');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const {
  withTenantTransaction,
  assertValidUuid,
} = require('../middleware/tenantContext');
const {
  createAlianzaCodigosService,
  normalizarCodigoAlianza
} = require('../services/alianzaCodigos.service');
const { createResolverFranquiciaService } = require('../services/resolverFranquicia.service');

const TIPOS_VALIDOS = ['Curso', 'Diplomado', 'Mini Curso'];
const NIVELES_VALIDOS = ['Foundation', 'Intermediate', 'Advanced', 'Expert'];
const ESTATUS_INSCRIPCION_VALIDOS = [
  'inscrito',
  'cursando',
  'aprobado',
  'reprobado',
  'baja',
  'constancia_emitida'
];
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_CURSOS_IMG_BYTES = 100 * 1024; // 100 KB exactos

const uploadCursoImg = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_CURSOS_IMG_BYTES }
});

function normalizarTipo(tipo) {
  if (typeof tipo !== 'string') return null;
  const limpio = tipo.trim().toLowerCase();
  if (limpio === 'curso') return 'Curso';
  if (limpio === 'diplomado') return 'Diplomado';
  if (
    limpio === 'mini curso' ||
    limpio === 'minicurso' ||
    limpio === 'mini_curso' ||
    limpio === 'micro curso' ||
    limpio === 'microcurso'
  ) {
    return 'Mini Curso';
  }
  return null;
}

function normalizarNivel(nivel, fallback = 'Foundation') {
  if (nivel === undefined || nivel === null || String(nivel).trim() === '') return fallback;
  const limpio = String(nivel).trim().toLowerCase();
  return NIVELES_VALIDOS.find((n) => n.toLowerCase() === limpio) || null;
}

function generarSlug(texto) {
  return String(texto || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function limpiarTextoJson(val) {
  if (val === undefined || val === null) return null;
  if (typeof val !== 'string') return String(val);
  const limpio = val.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  return limpio === '' ? null : limpio;
}

function textoOpcional(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s === '' ? null : s;
}

function normalizarBooleano(val, fallback = null) {
  if (val === undefined || val === null || val === '') return fallback;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val === 1;
  const s = String(val).trim().toLowerCase();
  if (['true', '1', 'si', 'sí', 'activo'].includes(s)) return true;
  if (['false', '0', 'no', 'inactivo'].includes(s)) return false;
  return fallback;
}

function normalizarNumero(val, fallback = null) {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  if (typeof val === 'number') return Number.isFinite(val) ? val : fallback;
  const limpio = String(val).replace(/[^0-9.-]+/g, '');
  if (!limpio) return fallback;
  const num = Number(limpio);
  return Number.isFinite(num) ? num : fallback;
}

function extraerHoras(val) {
  if (val === undefined || val === null || String(val).trim() === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  const match = String(val).match(/[\d.]+/);
  return match ? normalizarNumero(match[0], null) : null;
}

function normalizarFecha(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!s) return null;
  const isoMatch = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return isoMatch ? isoMatch[1] : null;
}

function normalizarTimestamp(val) {
  if (val === undefined || val === null || String(val).trim() === '') return null;
  const d = new Date(val);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function normalizarUuid(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return UUID_REGEX.test(s) ? s : null;
}

function normalizarMeta(meta) {
  if (!meta) return {};
  if (typeof meta === 'object' && !Array.isArray(meta)) return meta;
  if (typeof meta === 'string') {
    const trimmed = meta.trim();
    if (!trimmed) return {};
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function resolverMatrizPrecios(body = {}, existente = null) {
  const baseExistente = existente
    ? (normalizarNumero(existente.precio_autodidacta, null) ?? normalizarNumero(existente.precio, 0) ?? 0)
    : 0;
  const unoExistente = existente
    ? (normalizarNumero(existente.precio_1x1, null) ?? baseExistente)
    : 0;
  const grupalExistente = existente
    ? (normalizarNumero(existente.precio_grupal, null) ?? baseExistente)
    : 0;

  const precioInput = normalizarNumero(body.precio, null);
  const autoInput = normalizarNumero(body.precio_autodidacta, null);
  const unoInput = normalizarNumero(body.precio_1x1, null);
  const grupalInput = normalizarNumero(body.precio_grupal, null);

  const precioAutodidacta = autoInput ?? precioInput ?? (existente ? baseExistente : 0);
  const precio1x1 = unoInput ?? (existente ? unoExistente : precioAutodidacta);
  const precioGrupal = grupalInput ?? (existente ? grupalExistente : precioAutodidacta);
  const precio =
    precioInput ??
    autoInput ??
    (existente ? (normalizarNumero(existente.precio, null) ?? precioAutodidacta) : precioAutodidacta);

  return {
    precio,
    precio_autodidacta: precioAutodidacta,
    precio_1x1: precio1x1,
    precio_grupal: precioGrupal
  };
}

function generarFolio(prefijo = 'CD') {
  const fecha = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `${prefijo}-${fecha}-${rand}`;
}

function sanitizarNombreArchivo(nombre) {
  const base = path.basename(String(nombre || 'imagen.webp'))
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || `curso-${Date.now()}.webp`;
}

function obtenerConfigGitHubFrontend() {
  const token = String(process.env.GITHUB_TOKEN || '').trim();
  const fullRepo = String(process.env.FRONTEND_REPO || '').trim();
  const branch = String(process.env.FRONTEND_BRANCH || 'main').trim() || 'main';
  const carpeta = String(process.env.FRONTEND_CURSOS_PATH || 'cursos')
    .trim()
    .replace(/^\/+|\/+$/g, '') || 'cursos';

  if (!token || !fullRepo || !fullRepo.includes('/')) {
    throw new Error('Configura GITHUB_TOKEN y FRONTEND_REPO (formato propietario/repositorio) en el backend.');
  }

  const [owner, repo] = fullRepo.split('/');
  return { token, owner, repo, branch, carpeta };
}

async function obtenerShaArchivoGitHub({ owner, repo, branch, filePath, token }) {
  const encodedPath = encodeURIComponent(filePath).replace(/%2F/g, '/');
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`;
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28'
    }
  });

  if (res.status === 404) return null;
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Error consultando archivo en GitHub (${res.status}): ${errText}`);
  }

  const data = await res.json();
  return data?.sha || null;
}

async function subirArchivoAGitHub({ filePath, buffer, message }) {
  const { token, owner, repo, branch } = obtenerConfigGitHubFrontend();
  const shaExistente = await obtenerShaArchivoGitHub({ owner, repo, branch, filePath, token });

  const encodedPath = encodeURIComponent(filePath).replace(/%2F/g, '/');
  const url = `https://api.github.com/repos/${owner}/${repo}/contents/${encodedPath}`;
  const body = {
    message,
    content: buffer.toString('base64'),
    branch
  };
  if (shaExistente) {
    body.sha = shaExistente;
  }

  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    body: JSON.stringify(body)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Error subiendo archivo a GitHub (${res.status}): ${errText}`);
  }

  return res.json();
}

function mapearRegistroAJsonStrict(row) {
  const numOrNull = (v, dec = null) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return dec !== null ? Number(n.toFixed(dec)) : n;
  };

  return {
    curso_id: row.curso_id ?? null,
    tipo: row.tipo ?? null,
    clave: row.clave ?? null,
    titulo: row.titulo ?? null,
    slug: row.slug ?? null,
    modalidad: row.modalidad ?? 'Mixta',
    duracion_horas: numOrNull(row.duracion_horas, 1),
    duracion_texto: row.duracion_texto ?? null,
    precio: numOrNull(row.precio, 2) ?? 0,
    moneda: row.moneda ?? 'MXN',
    imagen_url: row.imagen_url ?? null,
    instructor_nombre: row.instructor_nombre ?? null,
    cupo_maximo: numOrNull(row.cupo_maximo, null),
    fecha_inicio: normalizarFecha(row.fecha_inicio),
    fecha_fin: normalizarFecha(row.fecha_fin),
    destacado: Boolean(row.destacado),
    activo: row.activo === undefined || row.activo === null ? true : Boolean(row.activo),
    created_at: normalizarTimestamp(row.created_at),
    updated_at: normalizarTimestamp(row.updated_at),
    nivel: row.nivel ?? 'Foundation',
    precio_autodidacta: numOrNull(row.precio_autodidacta, 2) ?? 0,
    precio_1x1: numOrNull(row.precio_1x1, 2) ?? 0,
    precio_grupal: numOrNull(row.precio_grupal, 2) ?? 0,
    json_id: numOrNull(row.json_id, null),
    catalogo: row.catalogo ?? null,
    main_content: row.main_content ?? null,
    introduccion: row.introduccion ?? null,
    estructura: row.estructura ?? null,
    aprendizajes: row.aprendizajes ?? null,
    metodologia: row.metodologia ?? null,
    perfil_participante: row.perfil_participante ?? null,
    faq: row.faq ?? null,
    fecha_texto: row.fecha_texto ?? null,
    meses_texto: row.meses_texto ?? null,
    horas_texto: row.horas_texto ?? null,
    clases_texto: row.clases_texto ?? null,
    certificado: row.certificado ?? null,
    dc3: row.dc3 ?? null,
    docente: row.docente ?? null,
    foto_docente: row.foto_docente ?? null,
    url_docente: row.url_docente ?? null,
    descripcion_docente: row.descripcion_docente ?? null,
    imagen: row.imagen ?? null,
    imagen2: row.imagen2 ?? null,
    url: row.url ?? null,
    descripcion_larga: row.descripcion_larga ?? null,
    meta: normalizarMeta(row.meta)
  };
}

function limpiarCodigoReferido(val) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  return s ? s.slice(0, 120) : null;
}

function extraerCodigoAlianzaCurso({ codigo_alianza, codigo, codigo_referido, utm_source }) {
  const candidatoDirecto =
    (typeof codigo_alianza === 'string' && codigo_alianza.trim() ? codigo_alianza.trim() : null) ||
    (typeof codigo === 'string' && codigo.trim() ? codigo.trim() : null) ||
    (typeof codigo_referido === 'string' && codigo_referido.trim() ? codigo_referido.trim() : null);

  if (candidatoDirecto) {
    const norm = normalizarCodigoAlianza(candidatoDirecto);
    return norm || null;
  }

  if (typeof utm_source === 'string' && /^TRB-/i.test(utm_source.trim())) {
    const norm = normalizarCodigoAlianza(utm_source.trim());
    return norm || null;
  }

  return null;
}

function esTenantRestringido(req) {
  if (req?.tenantAuthMode !== 'api_key' || !req?.tenant?.franquicia_id) {
    return false;
  }
  const scopes = Array.isArray(req.tenant.scopes) ? req.tenant.scopes : [];
  return !scopes.includes('*');
}

function resolverTxContext(req, explicitFranquiciaId = null, { allowPublicRead = false } = {}) {
  if (explicitFranquiciaId) {
    return {
      tenantId: assertValidUuid(String(explicitFranquiciaId), 'franquicia_id'),
      isMatrixAdmin: false,
      failClosed: false
    };
  }

  if (req?.db && typeof req.db.runInTenantTx === 'function') {
    if (req.db.isMatrixAdmin) {
      return { tenantId: null, isMatrixAdmin: true, failClosed: false };
    }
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
    if (scopes.includes('*')) {
      return { tenantId: null, isMatrixAdmin: true, failClosed: false };
    }
    return {
      tenantId: assertValidUuid(String(req.tenant.franquicia_id), 'franquicia_id'),
      isMatrixAdmin: false,
      failClosed: false
    };
  }

  return {
    tenantId: null,
    isMatrixAdmin: allowPublicRead,
    failClosed: !allowPublicRead
  };
}

async function registrarAtribucionAlianzaEnInscripcion(client, {
  codigoReferido,
  codigoAlianza = null,
  personaId,
  alumnoId,
  inscripcionCdId,
  correoProspecto,
  nombreProspecto,
  programaCodigo,
  utmSource,
  utmMedium,
  utmCampaign,
  vigenciaDias = 30,
  metadata = {}
}) {
  const codigoLimpio = limpiarCodigoReferido(codigoReferido || codigoAlianza || utmSource);
  if (!codigoLimpio) return null;

  const codigoAlianzaNorm = codigoAlianza ? limpiarCodigoReferido(codigoAlianza) : null;

  const aliadoRes = await client.query(
    `SELECT aliado_id, codigo_referido, nombre_aliado, tipo_comision, valor_comision, base_calculo, dias_garantia
     FROM public.aliados_comerciales
     WHERE UPPER(codigo_referido) = UPPER($1)
        OR ($2::text IS NOT NULL AND UPPER(codigo_referido) = UPPER($2))
        OR (LOWER($1) = 'trantiaxbbs' AND UPPER(codigo_referido) = 'TRANTIA-BBS')
     LIMIT 1`,
    [codigoLimpio, codigoAlianzaNorm]
  );

  const aliado = aliadoRes.rows[0] || null;
  if (!aliado?.aliado_id) {
    return {
      aliado_encontrado: false,
      codigo_capturado: codigoLimpio,
      codigo_alianza: codigoAlianzaNorm || null,
      atribucion: null,
      motivo_omitido: 'aliado_no_encontrado'
    };
  }

  const codigoCanonico = codigoAlianzaNorm || aliado.codigo_referido || codigoLimpio;
  const diasVigencia = Math.max(1, Math.min(365, Number(aliado.dias_garantia || vigenciaDias || 30)));
  const emailNorm = correoProspecto ? String(correoProspecto).trim().toLowerCase() : null;

  if (personaId || emailNorm) {
    await client.query(
      `UPDATE public.atribuciones_referido
       SET es_ultima_atribucion = FALSE,
           updated_at = NOW()
       WHERE es_ultima_atribucion = TRUE
         AND (
           ($1::uuid IS NOT NULL AND (persona_id = $1::uuid OR prospecto_id = $1::uuid))
           OR ($2::text IS NOT NULL AND LOWER(correo_prospecto) = LOWER($2))
         )`,
      [personaId || null, emailNorm]
    );
  }

  const atribRes = await client.query(
    `INSERT INTO public.atribuciones_referido (
       aliado_id,
       persona_id,
       prospecto_id,
       alumno_id,
       inscripcion_id,
       codigo_referido,
       codigo_capturado,
       correo_prospecto,
       nombre_prospecto,
       programa_codigo,
       origen_canal,
       utm_source,
       utm_medium,
       utm_campaign,
       metadata,
       estatus_atribucion,
       fecha_registro,
       atribuido_at,
       expira_at,
       es_ultima_atribucion
     )
     VALUES (
       $1::uuid,
       $2::uuid,
       $2::uuid,
       $3::uuid,
       $4::uuid,
       $5,
       $6,
       $7,
       $8,
       $9,
       $10,
       $11,
       $12,
       $13,
       $14::jsonb,
       'inscrito',
       NOW(),
       NOW(),
       NOW() + ($15::int || ' days')::interval,
       TRUE
     )
     RETURNING *`,
    [
      aliado.aliado_id,
      personaId || null,
      alumnoId || null,
      inscripcionCdId || null,
      codigoCanonico,
      codigoLimpio,
      emailNorm,
      nombreProspecto || null,
      programaCodigo || null,
      codigoAlianzaNorm ? 'codigo_referido' : 'enlace',
      utmSource || codigoCanonico,
      utmMedium || null,
      utmCampaign || null,
      JSON.stringify({
        ...metadata,
        canal: 'cursos_diplomados_inscripcion',
        inscripcion_cd_id: inscripcionCdId,
        codigo_alianza: codigoAlianzaNorm || null
      }),
      diasVigencia
    ]
  );

  return {
    aliado_encontrado: true,
    aliado,
    atribucion: atribRes.rows[0]
  };
}

module.exports = function createCursosDiplomadosRouter(pool) {
  const router = express.Router();
  const alianzaService = createAlianzaCodigosService(pool);
  const { resolverFranquiciaDesdeRequest } = createResolverFranquiciaService();

  async function buscarCodigoAlianzaPorInscripcionCd(clientOrPool, inscripcionCdId) {
    if (!inscripcionCdId) return null;
    const idStr = String(inscripcionCdId);

    const codRes = await clientOrPool.query(
      `SELECT codigo, programa_codigo, cohorte_codigo
       FROM public.alianza_codigos
       WHERE inscripcion_ref_opaco = $1::text
       ORDER BY updated_at DESC NULLS LAST, created_at DESC
       LIMIT 1`,
      [idStr]
    );
    if (codRes.rows.length) {
      return {
        codigo: codRes.rows[0].codigo,
        programa: codRes.rows[0].programa_codigo || null,
        cohorte: codRes.rows[0].cohorte_codigo || null
      };
    }

    const atrRes = await clientOrPool.query(
      `SELECT ar.codigo_referido, ar.utm_source, ar.programa_codigo
       FROM public.atribuciones_referido ar
       WHERE (ar.inscripcion_id = $1::uuid OR ar.metadata->>'inscripcion_cd_id' = $2::text)
         AND (
           COALESCE(ar.codigo_referido, '') ILIKE 'TRB-%'
           OR COALESCE(ar.utm_source, '') ILIKE 'TRB-%'
         )
       ORDER BY ar.created_at DESC
       LIMIT 1`,
      [inscripcionCdId, idStr]
    );
    if (atrRes.rows.length) {
      const rawCod = atrRes.rows[0].codigo_referido || atrRes.rows[0].utm_source;
      return {
        codigo: normalizarCodigoAlianza(rawCod) || null,
        programa: atrRes.rows[0].programa_codigo || null,
        cohorte: null
      };
    }

    return null;
  }

  // 1. CATÁLOGO
  async function listarCursos(req, res) {
    const { tipo = '', nivel = '', q = '', activo = '' } = req.query || {};
    const condiciones = [];
    const valores = [];

    if (String(tipo).trim()) {
      const tipoNorm = normalizarTipo(String(tipo));
      if (!tipoNorm) {
        return res.status(400).json({
          ok: false,
          error: `Tipo inválido. Opciones permitidas: ${TIPOS_VALIDOS.join(', ')}`
        });
      }
      valores.push(tipoNorm);
      condiciones.push(`c.tipo = $${valores.length}`);
    }

    if (String(nivel).trim()) {
      const nivelNorm = normalizarNivel(String(nivel), null);
      if (!nivelNorm) {
        return res.status(400).json({
          ok: false,
          error: `Nivel inválido. Opciones permitidas: ${NIVELES_VALIDOS.join(', ')}`
        });
      }
      valores.push(nivelNorm);
      condiciones.push(`c.nivel = $${valores.length}`);
    }

    const activoBool = normalizarBooleano(activo, null);
    if (activoBool !== null) {
      valores.push(activoBool);
      condiciones.push(`c.activo = $${valores.length}::boolean`);
    }

    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        c.titulo ILIKE $${idx}
        OR COALESCE(c.clave, '') ILIKE $${idx}
        OR COALESCE(c.nivel, '') ILIKE $${idx}
        OR COALESCE(c.instructor_nombre, '') ILIKE $${idx}
        OR COALESCE(c.docente, '') ILIKE $${idx}
        OR COALESCE(c.catalogo, '') ILIKE $${idx}
        OR COALESCE(c.descripcion_larga, '') ILIKE $${idx}
      )`);
    }

    const whereClause = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
    const txCtx = resolverTxContext(req, null, { allowPublicRead: true });

    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `SELECT
             c.*,
             COALESCE(ins.total_inscritos, 0)::int AS total_inscritos
           FROM public.cursos_diplomados c
           LEFT JOIN (
             SELECT curso_id, COUNT(*) AS total_inscritos
             FROM public.inscripciones_cursos_diplomados
             WHERE estatus <> 'baja'
             GROUP BY curso_id
           ) ins ON ins.curso_id = c.curso_id
           ${whereClause}
           ORDER BY c.destacado DESC, c.json_id ASC NULLS LAST, c.fecha_inicio ASC NULLS LAST, c.created_at DESC`,
          valores
        );
        return result.rows;
      });
      return res.json({
        ok: true,
        tipos_disponibles: TIPOS_VALIDOS,
        niveles_disponibles: NIVELES_VALIDOS,
        data: rows
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }

  router.get('/', listarCursos);
  router.get('/list', listarCursos);

  // 1B. IMPORTAR DESDE JSON (FORMATO ESTRICTO DE BASE DE DATOS)
  async function importarCursosDesdeJson(req, res) {
    const body = req.body || {};
    let cursos = Array.isArray(body)
      ? body
      : Array.isArray(body.cursos)
        ? body.cursos
        : null;

    if (!cursos) {
      const rutasPosibles = [
        path.resolve(__dirname, '../../cursos.json'),
        path.resolve(__dirname, '../cursos.json'),
        path.resolve(process.cwd(), 'cursos.json')
      ];
      const rutaEncontrada = rutasPosibles.find((p) => fs.existsSync(p));
      if (!rutaEncontrada) {
        return res.status(400).json({
          ok: false,
          error: 'No se envió un arreglo de cursos en el body ni se encontró cursos.json en el servidor'
        });
      }
      cursos = JSON.parse(fs.readFileSync(rutaEncontrada, 'utf8'));
    }

    if (!Array.isArray(cursos)) {
      return res.status(400).json({ ok: false, error: 'El JSON debe contener un arreglo de cursos' });
    }

    const txCtx = resolverTxContext(req);

    try {
      const procesados = await withTenantTransaction(pool, txCtx, async (client) => {
        const out = [];

        for (const item of cursos) {
          const titulo = limpiarTextoJson(item.titulo);
          if (!titulo) continue;

          const cursoId = normalizarUuid(item.curso_id);
          const tipoNorm = normalizarTipo(item.tipo) || 'Curso';
          const clave = limpiarTextoJson(item.clave);
          const slugBase = item.slug ? generarSlug(item.slug) : generarSlug(titulo);
          const jsonId = normalizarNumero(item.json_id, null);
          const slugFinal = slugBase || (jsonId ? `${generarSlug(titulo)}-${jsonId}` : `${generarSlug(titulo)}-${Date.now().toString().slice(-4)}`);
          const modalidad = limpiarTextoJson(item.modalidad) || 'Mixta';
          const horasNum = normalizarNumero(item.duracion_horas, null) ?? extraerHoras(item.horas_texto);
          const duracionTexto = limpiarTextoJson(item.duracion_texto);
          const precios = resolverMatrizPrecios(item, null);
          const moneda = limpiarTextoJson(item.moneda)?.toUpperCase() || 'MXN';
          const imagenUrl = limpiarTextoJson(item.imagen_url);
          const instructorNombre = limpiarTextoJson(item.instructor_nombre);
          const cupoMaximo = normalizarNumero(item.cupo_maximo, null);
          const fechaInicio = normalizarFecha(item.fecha_inicio);
          const fechaFin = normalizarFecha(item.fecha_fin);
          const destacado = normalizarBooleano(item.destacado, false);
          const activo = normalizarBooleano(item.activo, true);
          const createdAt = normalizarTimestamp(item.created_at);
          const updatedAt = normalizarTimestamp(item.updated_at);
          const nivelNorm = normalizarNivel(item.nivel, 'Foundation') || 'Foundation';
          const metaObj = normalizarMeta(item.meta);

          let rows = [];
          if (cursoId) {
            const resUpsertUuid = await client.query(
              `INSERT INTO public.cursos_diplomados (
                 curso_id, tipo, clave, titulo, slug, modalidad, duracion_horas, duracion_texto,
                 precio, moneda, imagen_url, instructor_nombre, cupo_maximo, fecha_inicio, fecha_fin,
                 destacado, activo, created_at, updated_at, nivel,
                 precio_autodidacta, precio_1x1, precio_grupal, json_id,
                 catalogo, main_content, introduccion, estructura, aprendizajes, metodologia,
                 perfil_participante, faq, fecha_texto, meses_texto, horas_texto, clases_texto,
                 certificado, dc3, docente, foto_docente, url_docente, descripcion_docente,
                 imagen, imagen2, url, descripcion_larga, meta
               )
               VALUES (
                 $1::uuid, $2, $3, $4, $5, $6, $7::numeric, $8,
                 $9::numeric, $10, $11, $12, $13::int, $14::date, $15::date,
                 $16::boolean, $17::boolean, COALESCE($18::timestamptz, NOW()), COALESCE($19::timestamptz, NOW()), $20,
                 $21::numeric, $22::numeric, $23::numeric, $24::int,
                 $25, $26, $27, $28, $29, $30,
                 $31, $32, $33, $34, $35, $36,
                 $37, $38, $39, $40, $41, $42,
                 $43, $44, $45, $46, $47::jsonb
               )
               ON CONFLICT (curso_id)
               DO UPDATE SET
                 tipo = EXCLUDED.tipo,
                 clave = EXCLUDED.clave,
                 titulo = EXCLUDED.titulo,
                 slug = EXCLUDED.slug,
                 modalidad = EXCLUDED.modalidad,
                 duracion_horas = EXCLUDED.duracion_horas,
                 duracion_texto = EXCLUDED.duracion_texto,
                 precio = EXCLUDED.precio,
                 moneda = EXCLUDED.moneda,
                 imagen_url = EXCLUDED.imagen_url,
                 instructor_nombre = EXCLUDED.instructor_nombre,
                 cupo_maximo = EXCLUDED.cupo_maximo,
                 fecha_inicio = EXCLUDED.fecha_inicio,
                 fecha_fin = EXCLUDED.fecha_fin,
                 destacado = EXCLUDED.destacado,
                 activo = EXCLUDED.activo,
                 updated_at = COALESCE(EXCLUDED.updated_at, NOW()),
                 nivel = EXCLUDED.nivel,
                 precio_autodidacta = EXCLUDED.precio_autodidacta,
                 precio_1x1 = EXCLUDED.precio_1x1,
                 precio_grupal = EXCLUDED.precio_grupal,
                 json_id = EXCLUDED.json_id,
                 catalogo = EXCLUDED.catalogo,
                 main_content = EXCLUDED.main_content,
                 introduccion = EXCLUDED.introduccion,
                 estructura = EXCLUDED.estructura,
                 aprendizajes = EXCLUDED.aprendizajes,
                 metodologia = EXCLUDED.metodologia,
                 perfil_participante = EXCLUDED.perfil_participante,
                 faq = EXCLUDED.faq,
                 fecha_texto = EXCLUDED.fecha_texto,
                 meses_texto = EXCLUDED.meses_texto,
                 horas_texto = EXCLUDED.horas_texto,
                 clases_texto = EXCLUDED.clases_texto,
                 certificado = EXCLUDED.certificado,
                 dc3 = EXCLUDED.dc3,
                 docente = EXCLUDED.docente,
                 foto_docente = EXCLUDED.foto_docente,
                 url_docente = EXCLUDED.url_docente,
                 descripcion_docente = EXCLUDED.descripcion_docente,
                 imagen = EXCLUDED.imagen,
                 imagen2 = EXCLUDED.imagen2,
                 url = EXCLUDED.url,
                 descripcion_larga = EXCLUDED.descripcion_larga,
                 meta = EXCLUDED.meta
               RETURNING *`,
              [
                cursoId, tipoNorm, clave, titulo, slugFinal, modalidad, horasNum, duracionTexto,
                precios.precio, moneda, imagenUrl, instructorNombre, cupoMaximo, fechaInicio, fechaFin,
                destacado, activo, createdAt, updatedAt, nivelNorm,
                precios.precio_autodidacta, precios.precio_1x1, precios.precio_grupal, jsonId,
                limpiarTextoJson(item.catalogo),
                limpiarTextoJson(item.main_content),
                limpiarTextoJson(item.introduccion),
                limpiarTextoJson(item.estructura),
                limpiarTextoJson(item.aprendizajes),
                limpiarTextoJson(item.metodologia),
                limpiarTextoJson(item.perfil_participante),
                limpiarTextoJson(item.faq),
                limpiarTextoJson(item.fecha_texto),
                limpiarTextoJson(item.meses_texto),
                limpiarTextoJson(item.horas_texto),
                limpiarTextoJson(item.clases_texto),
                limpiarTextoJson(item.certificado),
                limpiarTextoJson(item.dc3),
                limpiarTextoJson(item.docente),
                limpiarTextoJson(item.foto_docente),
                limpiarTextoJson(item.url_docente),
                limpiarTextoJson(item.descripcion_docente),
                limpiarTextoJson(item.imagen),
                limpiarTextoJson(item.imagen2),
                limpiarTextoJson(item.url),
                limpiarTextoJson(item.descripcion_larga),
                JSON.stringify(metaObj)
              ]
            );
            rows = resUpsertUuid.rows;
          } else {
            const resInsert = await client.query(
              `INSERT INTO public.cursos_diplomados (
                 tipo, clave, titulo, slug, modalidad, duracion_horas, duracion_texto,
                 precio, moneda, imagen_url, instructor_nombre, cupo_maximo, fecha_inicio, fecha_fin,
                 destacado, activo, created_at, updated_at, nivel,
                 precio_autodidacta, precio_1x1, precio_grupal, json_id,
                 catalogo, main_content, introduccion, estructura, aprendizajes, metodologia,
                 perfil_participante, faq, fecha_texto, meses_texto, horas_texto, clases_texto,
                 certificado, dc3, docente, foto_docente, url_docente, descripcion_docente,
                 imagen, imagen2, url, descripcion_larga, meta
               )
               VALUES (
                 $1, $2, $3, $4, $5, $6::numeric, $7,
                 $8::numeric, $9, $10, $11, $12::int, $13::date, $14::date,
                 $15::boolean, $16::boolean, COALESCE($17::timestamptz, NOW()), COALESCE($18::timestamptz, NOW()), $19,
                 $20::numeric, $21::numeric, $22::numeric, $23::int,
                 $24, $25, $26, $27, $28, $29,
                 $30, $31, $32, $33, $34, $35,
                 $36, $37, $38, $39, $40, $41,
                 $42, $43, $44, $45, $46::jsonb
               )
               RETURNING *`,
              [
                tipoNorm, clave, titulo, slugFinal, modalidad, horasNum, duracionTexto,
                precios.precio, moneda, imagenUrl, instructorNombre, cupoMaximo, fechaInicio, fechaFin,
                destacado, activo, createdAt, updatedAt, nivelNorm,
                precios.precio_autodidacta, precios.precio_1x1, precios.precio_grupal, jsonId,
                limpiarTextoJson(item.catalogo),
                limpiarTextoJson(item.main_content),
                limpiarTextoJson(item.introduccion),
                limpiarTextoJson(item.estructura),
                limpiarTextoJson(item.aprendizajes),
                limpiarTextoJson(item.metodologia),
                limpiarTextoJson(item.perfil_participante),
                limpiarTextoJson(item.faq),
                limpiarTextoJson(item.fecha_texto),
                limpiarTextoJson(item.meses_texto),
                limpiarTextoJson(item.horas_texto),
                limpiarTextoJson(item.clases_texto),
                limpiarTextoJson(item.certificado),
                limpiarTextoJson(item.dc3),
                limpiarTextoJson(item.docente),
                limpiarTextoJson(item.foto_docente),
                limpiarTextoJson(item.url_docente),
                limpiarTextoJson(item.descripcion_docente),
                limpiarTextoJson(item.imagen),
                limpiarTextoJson(item.imagen2),
                limpiarTextoJson(item.url),
                limpiarTextoJson(item.descripcion_larga),
                JSON.stringify(metaObj)
              ]
            );
            rows = resInsert.rows;
          }

          if (rows.length) {
            out.push(mapearRegistroAJsonStrict(rows[0]));
          }
        }
        return out;
      });

      return res.json({
        ok: true,
        total_procesados: procesados.length,
        data: procesados
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  }

  router.post('/importar-json', importarCursosDesdeJson);

  // 1B-2. EXPORTAR SQL A DOS JSON SEPARADOS (FORMATO ESTRICTO DE BASE DE DATOS)
  async function generarArchivosJsonSeparados(req, res) {
    const txCtx = resolverTxContext(req);
    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `SELECT *
           FROM public.cursos_diplomados
           ORDER BY json_id ASC NULLS LAST, created_at ASC`
        );
        return result.rows;
      });

      const diplomadosRows = rows.filter((r) => normalizarTipo(r.tipo) === 'Diplomado');
      const cursosRows = rows.filter((r) => {
        const t = normalizarTipo(r.tipo);
        return t === 'Curso' || t === 'Mini Curso';
      });

      const diplomadosJson = diplomadosRows.map(mapearRegistroAJsonStrict);
      const cursosJson = cursosRows.map(mapearRegistroAJsonStrict);

      const contenidoCursos = JSON.stringify(cursosJson, null, 2);
      const contenidoDiplomados = JSON.stringify(diplomadosJson, null, 2);

      const baseDir = process.cwd();
      const rutaCursosLocal = path.resolve(baseDir, 'cursos/cursos.json');
      const rutaDiplomadosLocal = path.resolve(baseDir, 'diplomados/diplomados.json');

      fs.mkdirSync(path.dirname(rutaCursosLocal), { recursive: true });
      fs.mkdirSync(path.dirname(rutaDiplomadosLocal), { recursive: true });

      fs.writeFileSync(rutaCursosLocal, contenidoCursos, { encoding: 'utf8', flag: 'w' });
      fs.writeFileSync(rutaDiplomadosLocal, contenidoDiplomados, { encoding: 'utf8', flag: 'w' });

      let githubSincronizado = false;
      if (process.env.GITHUB_TOKEN && process.env.FRONTEND_REPO) {
        await subirArchivoAGitHub({
          filePath: 'cursos/cursos.json',
          buffer: Buffer.from(contenidoCursos, 'utf8'),
          message: 'chore(cursos): regenerar cursos/cursos.json en formato estricto de BD'
        });
        await subirArchivoAGitHub({
          filePath: 'diplomados/diplomados.json',
          buffer: Buffer.from(contenidoDiplomados, 'utf8'),
          message: 'chore(diplomados): regenerar diplomados/diplomados.json en formato estricto de BD'
        });
        githubSincronizado = true;
      }

      return res.json({
        ok: true,
        mensaje: 'Archivos JSON regenerados en formato estricto de base de datos.',
        github_sincronizado: githubSincronizado,
        archivos: {
          cursos: {
            ruta: 'cursos/cursos.json',
            total: cursosJson.length,
            data: cursosJson
          },
          diplomados: {
            ruta: 'diplomados/diplomados.json',
            total: diplomadosJson.length,
            data: diplomadosJson
          }
        }
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  }

  router.post('/exportar-json', generarArchivosJsonSeparados);
  router.get('/exportar-json', generarArchivosJsonSeparados);

  // 1C. IMÁGENES DE CARPETA "cursos" EN REPOSITORIO FRONTEND (GITHUB)
  router.get('/imagenes-cursos', async (req, res) => {
    try {
      const { token, owner, repo, branch, carpeta } = obtenerConfigGitHubFrontend();
      const encodedCarpeta = encodeURIComponent(carpeta).replace(/%2F/g, '/');
      const url = `https://api.github.com/repos/${owner}/${repo}/contents/${encodedCarpeta}?ref=${encodeURIComponent(branch)}`;

      const ghRes = await fetch(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28'
        }
      });

      if (ghRes.status === 404) {
        return res.json({ ok: true, carpeta, data: [] });
      }
      if (!ghRes.ok) {
        const txt = await ghRes.text();
        throw new Error(`GitHub API (${ghRes.status}): ${txt}`);
      }

      const items = await ghRes.json();
      const extPermitidas = new Set(['.webp', '.jpg', '.jpeg', '.png', '.gif', '.avif']);

      const archivos = (Array.isArray(items) ? items : [])
        .filter((item) => item.type === 'file' && extPermitidas.has(path.extname(item.name).toLowerCase()))
        .map((item) => `${carpeta}/${item.name}`)
        .sort((a, b) => a.localeCompare(b));

      return res.json({ ok: true, carpeta, data: archivos });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.post('/subir-imagen-curso', (req, res, next) => {
    uploadCursoImg.single('imagen')(req, res, (err) => {
      if (err && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          ok: false,
          error: 'La imagen supera el tamaño máximo permitido de 100 KB.'
        });
      }
      if (err) {
        return res.status(400).json({ ok: false, error: err.message });
      }
      next();
    });
  }, async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ ok: false, error: 'No se recibió ningún archivo de imagen.' });
      }
      if (req.file.size > MAX_CURSOS_IMG_BYTES) {
        return res.status(413).json({
          ok: false,
          error: 'La imagen supera el tamaño máximo permitido de 100 KB.'
        });
      }

      const { carpeta } = obtenerConfigGitHubFrontend();
      const extOriginal = path.extname(sanitizarNombreArchivo(req.file.originalname)) || '.webp';
      const nombreSolicitado = req.body?.nombre_archivo
        ? sanitizarNombreArchivo(req.body.nombre_archivo)
        : sanitizarNombreArchivo(req.file.originalname);

      const nombreFinal = path.extname(nombreSolicitado)
        ? nombreSolicitado
        : `${nombreSolicitado}${extOriginal}`;

      const rutaRepo = `${carpeta}/${nombreFinal}`;

      await subirArchivoAGitHub({
        filePath: rutaRepo,
        buffer: req.file.buffer,
        message: `chore(cursos): subir imagen ${rutaRepo} desde panel admin`
      });

      return res.status(201).json({
        ok: true,
        ruta: rutaRepo,
        size_kb: Number((req.file.size / 1024).toFixed(2)),
        nota: 'Subida al repositorio del frontend; Render publicará el archivo en el próximo deploy.'
      });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  // 2. INSCRIPCIONES
  router.get('/inscripciones', async (req, res) => {
    const { curso_id = '', persona_id = '', estatus = '', q = '' } = req.query || {};
    const condiciones = [];
    const valores = [];

    if (esTenantRestringido(req)) {
      valores.push(req.tenant.franquicia_id);
      condiciones.push(`p.franquicia_id = $${valores.length}::uuid`);
    }

    if (String(curso_id).trim()) {
      if (!UUID_REGEX.test(String(curso_id).trim())) {
        return res.status(400).json({ ok: false, error: 'curso_id inválido' });
      }
      valores.push(String(curso_id).trim());
      condiciones.push(`i.curso_id = $${valores.length}::uuid`);
    }

    if (String(persona_id).trim()) {
      if (!UUID_REGEX.test(String(persona_id).trim())) {
        return res.status(400).json({ ok: false, error: 'persona_id inválido' });
      }
      valores.push(String(persona_id).trim());
      condiciones.push(`i.persona_id = $${valores.length}::uuid`);
    }

    if (String(estatus).trim()) {
      valores.push(String(estatus).trim());
      condiciones.push(`i.estatus = $${valores.length}`);
    }

    if (String(q).trim()) {
      valores.push(`%${String(q).trim()}%`);
      const idx = valores.length;
      condiciones.push(`(
        i.folio_inscripcion ILIKE $${idx}
        OR COALESCE(i.folio_constancia, '') ILIKE $${idx}
        OR c.titulo ILIKE $${idx}
        OR COALESCE(c.clave, '') ILIKE $${idx}
        OR p.nombre ILIKE $${idx}
        OR p.apellido_paterno ILIKE $${idx}
        OR COALESCE(p.apellido_materno, '') ILIKE $${idx}
        OR p.email_personal ILIKE $${idx}
        OR COALESCE(al.matricula, '') ILIKE $${idx}
      )`);
    }

    const whereClause = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
    const txCtx = resolverTxContext(req);

    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `SELECT
             i.*,
             c.tipo AS tipo_programa,
             c.clave AS clave_programa,
             c.titulo AS titulo_programa,
             c.modalidad AS modalidad_programa,
             c.nivel AS nivel_programa,
             c.duracion_horas,
             c.precio_autodidacta,
             c.precio_1x1,
             c.precio_grupal,
             p.nombre,
             p.apellido_paterno,
             p.apellido_materno,
             p.email_personal,
             p.telefono_movil,
             p.franquicia_id,
             al.matricula,
             COALESCE(pg.total_pagado, 0)::numeric(12,2) AS total_pagado,
             GREATEST(i.monto_neto - COALESCE(pg.total_pagado, 0), 0)::numeric(12,2) AS saldo_pendiente,
             CASE
               WHEN i.monto_neto <= 0 OR COALESCE(pg.total_pagado, 0) >= i.monto_neto THEN 'pagado'
               WHEN COALESCE(pg.total_pagado, 0) > 0 THEN 'parcial'
               ELSE 'pendiente'
             END AS estatus_pago
           FROM public.inscripciones_cursos_diplomados i
           JOIN public.cursos_diplomados c ON c.curso_id = i.curso_id
           JOIN public.personas p ON p.persona_id = i.persona_id
           LEFT JOIN LATERAL (
             SELECT alumno_id, matricula
             FROM public.alumnos
             WHERE persona_id = i.persona_id
             ORDER BY created_at DESC
             LIMIT 1
           ) al ON TRUE
           LEFT JOIN (
             SELECT inscripcion_cd_id, SUM(monto_pagado) AS total_pagado
             FROM public.pagos_cursos_diplomados
             GROUP BY inscripcion_cd_id
           ) pg ON pg.inscripcion_cd_id = i.inscripcion_cd_id
           ${whereClause}
           ORDER BY i.created_at DESC`,
          valores
        );
        return result.rows;
      });

      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  router.post('/inscripciones', async (req, res) => {
    const body = req.body || {};
    const cursoId = String(body.curso_id || '').trim();
    if (!UUID_REGEX.test(cursoId)) {
      return res.status(400).json({ ok: false, error: 'curso_id válido es obligatorio' });
    }

    const utmSourceCapturado = limpiarCodigoReferido(
      body.utm_source || body.codigo_referido || req.headers['x-referral-source']
    );
    const utmMediumCapturado = limpiarCodigoReferido(body.utm_medium);
    const utmCampaignCapturado = limpiarCodigoReferido(body.utm_campaign);
    const codigoAlianzaLimpio = extraerCodigoAlianzaCurso({
      codigo_alianza: body.codigo_alianza,
      codigo: body.codigo,
      codigo_referido: body.codigo_referido,
      utm_source: utmSourceCapturado
    });
    const slugFranquicia = textoOpcional(body.franquicia_slug || body.slug_franquicia);

    let franquiciaIdResuelto = null;
    try {
      franquiciaIdResuelto = await withTenantTransaction(
        pool,
        resolverTxContext(req, null, { allowPublicRead: true }),
        (client) =>
          resolverFranquiciaDesdeRequest(client, req, {
            codigoRaw: utmSourceCapturado || codigoAlianzaLimpio,
            slugRaw: slugFranquicia
          })
      );
    } catch {
      franquiciaIdResuelto = null;
    }

    const txCtx = resolverTxContext(req, franquiciaIdResuelto);

    try {
      const txResult = await withTenantTransaction(pool, txCtx, async (client) => {
        const cursoRes = await client.query(
          `SELECT * FROM public.cursos_diplomados WHERE curso_id = $1::uuid FOR UPDATE`,
          [cursoId]
        );
        if (!cursoRes.rows.length) {
          const err = new Error('Curso o diplomado no encontrado');
          err.statusCode = 404;
          throw err;
        }
        const curso = cursoRes.rows[0];
        if (!curso.activo) {
          const err = new Error('El programa está inactivo y no admite inscripciones');
          err.statusCode = 400;
          throw err;
        }

        const cupoMax = normalizarNumero(curso.cupo_maximo, null);
        if (cupoMax !== null && cupoMax > 0) {
          const countRes = await client.query(
            `SELECT COUNT(*)::int AS total
             FROM public.inscripciones_cursos_diplomados
             WHERE curso_id = $1::uuid AND estatus <> 'baja'`,
            [cursoId]
          );
          if (countRes.rows[0].total >= cupoMax) {
            const err = new Error(`Cupo máximo alcanzado (${cupoMax})`);
            err.statusCode = 409;
            throw err;
          }
        }

        const empresaActual = body.empresa_actual ? String(body.empresa_actual).trim() : null;
        let personaId = String(body.persona_id || '').trim();
        let personaDatos = {
          nombre: body.nombre ? String(body.nombre).trim() : null,
          apellido_paterno: body.apellido_paterno ? String(body.apellido_paterno).trim() : null,
          apellido_materno: body.apellido_materno ? String(body.apellido_materno).trim() : null,
          email_personal: body.email_personal ? String(body.email_personal).trim().toLowerCase() : null
        };

        if (!personaId) {
          const nombre = String(body.nombre || '').trim();
          const apellidoPaterno = String(body.apellido_paterno || '').trim();
          const apellidoMaterno = body.apellido_materno ? String(body.apellido_materno).trim() : null;
          const emailPersonal = String(body.email_personal || '').trim().toLowerCase();
          const telefonoMovil = body.telefono_movil ? String(body.telefono_movil).trim() : null;

          if (!nombre || !apellidoPaterno || !emailPersonal) {
            const err = new Error('Selecciona una persona existente o captura nombre, apellido_paterno y email_personal');
            err.statusCode = 400;
            throw err;
          }

          const existingPer = await client.query(
            `SELECT persona_id, nombre, apellido_paterno, apellido_materno, email_personal, utm_source
             FROM public.personas
             WHERE LOWER(email_personal) = $1
             LIMIT 1`,
            [emailPersonal]
          );

          if (existingPer.rows.length) {
            const perRow = existingPer.rows[0];
            personaId = perRow.persona_id;
            personaDatos = {
              nombre: perRow.nombre || nombre,
              apellido_paterno: perRow.apellido_paterno || apellidoPaterno,
              apellido_materno: perRow.apellido_materno || apellidoMaterno,
              email_personal: perRow.email_personal || emailPersonal
            };
            if (utmSourceCapturado || franquiciaIdResuelto) {
              await client.query(
                `UPDATE public.personas
                 SET utm_source = COALESCE(utm_source, $1),
                     franquicia_id = COALESCE(franquicia_id, $2::uuid)
                 WHERE persona_id = $3::uuid`,
                [utmSourceCapturado, franquiciaIdResuelto, personaId]
              );
            }
          } else {
            const newPer = await client.query(
              `INSERT INTO public.personas (
                 nombre, apellido_paterno, apellido_materno, email_personal, telefono_movil, utm_source, franquicia_id
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7::uuid)
               RETURNING persona_id, nombre, apellido_paterno, apellido_materno, email_personal`,
              [nombre, apellidoPaterno, apellidoMaterno, emailPersonal, telefonoMovil, utmSourceCapturado, franquiciaIdResuelto]
            );
            const perRow = newPer.rows[0];
            personaId = perRow.persona_id;
            personaDatos = {
              nombre: perRow.nombre,
              apellido_paterno: perRow.apellido_paterno,
              apellido_materno: perRow.apellido_materno,
              email_personal: perRow.email_personal
            };
          }
        } else if (!UUID_REGEX.test(personaId)) {
          const err = new Error('persona_id inválido');
          err.statusCode = 400;
          throw err;
        } else {
          const perById = await client.query(
            `SELECT persona_id, nombre, apellido_paterno, apellido_materno, email_personal
             FROM public.personas
             WHERE persona_id = $1::uuid
             LIMIT 1`,
            [personaId]
          );
          if (!perById.rows.length) {
            const err = new Error('Persona no encontrada');
            err.statusCode = 404;
            throw err;
          }
          const perRow = perById.rows[0];
          personaDatos = {
            nombre: perRow.nombre,
            apellido_paterno: perRow.apellido_paterno,
            apellido_materno: perRow.apellido_materno,
            email_personal: perRow.email_personal
          };
          if (utmSourceCapturado || franquiciaIdResuelto) {
            await client.query(
              `UPDATE public.personas
               SET utm_source = COALESCE(utm_source, $1),
                   franquicia_id = COALESCE(franquicia_id, $2::uuid)
               WHERE persona_id = $3::uuid`,
              [utmSourceCapturado, franquiciaIdResuelto, personaId]
            );
          }
        }

        const alumRes = await client.query(
          `SELECT alumno_id FROM public.alumnos WHERE persona_id = $1::uuid ORDER BY created_at DESC LIMIT 1`,
          [personaId]
        );
        let alumnoId = alumRes.rows.length ? alumRes.rows[0].alumno_id : null;
        if (alumnoId && empresaActual) {
          await client.query(
            `UPDATE public.alumnos
             SET empresa_actual = COALESCE(empresa_actual, $1),
                 updated_at = NOW()
             WHERE alumno_id = $2::uuid`,
            [empresaActual, alumnoId]
          );
        }

        const modalidadPrecio = String(body.modalidad_precio || body.tipo_precio || '').trim().toLowerCase();
        let precioPorModalidad = Number(curso.precio || 0);
        if (modalidadPrecio === 'autodidacta') {
          precioPorModalidad = Number(curso.precio_autodidacta ?? curso.precio ?? 0);
        } else if (modalidadPrecio === '1x1' || modalidadPrecio === 'uno_a_uno' || modalidadPrecio === '1_a_1') {
          precioPorModalidad = Number(curso.precio_1x1 ?? curso.precio_autodidacta ?? curso.precio ?? 0);
        } else if (modalidadPrecio === 'grupal') {
          precioPorModalidad = Number(curso.precio_grupal ?? curso.precio_autodidacta ?? curso.precio ?? 0);
        }

        const costoPactado = normalizarNumero(body.costo_pactado, precioPorModalidad) ?? 0;
        const descuentoAplicado = normalizarNumero(body.descuento_aplicado, 0) ?? 0;
        const fechaInscripcion = normalizarFecha(body.fecha_inscripcion);
        const folioInscripcion = generarFolio(
          curso.tipo === 'Diplomado' ? 'DIP' : (curso.tipo === 'Mini Curso' ? 'MC' : 'CUR')
        );

        const inscRes = await client.query(
          `INSERT INTO public.inscripciones_cursos_diplomados (
             curso_id, persona_id, alumno_id, folio_inscripcion, fecha_inscripcion,
             estatus, costo_pactado, descuento_aplicado, moneda, observaciones, utm_source
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, $4, COALESCE($5::date, CURRENT_DATE),
             'inscrito', $6::numeric, $7::numeric, $8, $9, $10
           )
           RETURNING *`,
          [
            cursoId,
            personaId,
            alumnoId,
            folioInscripcion,
            fechaInscripcion,
            costoPactado,
            descuentoAplicado,
            curso.moneda || 'MXN',
            (body.observaciones ?? body.notas) ? String(body.observaciones ?? body.notas).trim() : null,
            utmSourceCapturado || codigoAlianzaLimpio
          ]
        );

        const inscripcion = inscRes.rows[0];
        let pagoInicial = null;

        const montoInicial = normalizarNumero(body.pago_inicial, 0) ?? 0;
        if (montoInicial > 0) {
          if (montoInicial > Number(inscripcion.monto_neto)) {
            const err = new Error(`El pago inicial ($${montoInicial}) no puede superar el monto neto ($${inscripcion.monto_neto})`);
            err.statusCode = 400;
            throw err;
          }

          const pagoRes = await client.query(
            `INSERT INTO public.pagos_cursos_diplomados (
               inscripcion_cd_id, monto_pagado, metodo_pago, referencia_pago, notas
             )
             VALUES ($1::uuid, $2::numeric, $3, $4, $5)
             RETURNING *`,
            [
              inscripcion.inscripcion_cd_id,
              montoInicial,
              body.metodo_pago ? String(body.metodo_pago).trim() : 'transferencia',
              body.referencia_pago ? String(body.referencia_pago).trim() : null,
              'Pago inicial al inscribir'
            ]
          );
          pagoInicial = pagoRes.rows[0];
        }

        const nombreCompleto = [
          personaDatos.nombre,
          personaDatos.apellido_paterno,
          personaDatos.apellido_materno
        ]
          .filter(Boolean)
          .join(' ');

        const programaCodigo = curso.clave || curso.slug || String(curso.curso_id);
        const referenciaParaAtribucion = utmSourceCapturado || codigoAlianzaLimpio;

        const atribucionAlianza = await registrarAtribucionAlianzaEnInscripcion(client, {
          codigoReferido: referenciaParaAtribucion,
          codigoAlianza: codigoAlianzaLimpio,
          personaId,
          alumnoId,
          inscripcionCdId: inscripcion.inscripcion_cd_id,
          correoProspecto: personaDatos.email_personal,
          nombreProspecto: nombreCompleto || null,
          programaCodigo,
          utmSource: utmSourceCapturado || codigoAlianzaLimpio,
          utmMedium: utmMediumCapturado,
          utmCampaign: utmCampaignCapturado,
          metadata: {
            curso_id: curso.curso_id,
            titulo_programa: curso.titulo,
            tipo_programa: curso.tipo,
            modalidad_precio: modalidadPrecio || 'base',
            folio_inscripcion: folioInscripcion,
            codigo_alianza: codigoAlianzaLimpio || null,
            franquicia_id: franquiciaIdResuelto
          }
        });

        return {
          curso,
          inscripcion,
          pagoInicial,
          programaCodigo,
          atribucionAlianza
        };
      });

      const { inscripcion, pagoInicial, programaCodigo, atribucionAlianza } = txResult;
      let alianzaEventosEncolados = false;

      if (codigoAlianzaLimpio) {
        try {
          const idInscripcionOpaco = String(inscripcion.inscripcion_cd_id);
          const numGrupo = Number(body.numero_personas_grupo) > 0 ? Number(body.numero_personas_grupo) : 1;
          const escalonNum = body.escalon_aplicado != null && body.escalon_aplicado !== ''
            ? Number(body.escalon_aplicado)
            : null;
          const cohorteValor = body.cohorte ? String(body.cohorte).trim() : null;

          await withTenantTransaction(pool, txCtx, async (client) => {
            await client.query(
              `INSERT INTO public.alianza_codigos (
                 codigo, estado, escalon_aplicado, grupo_tamano, programa_codigo,
                 cohorte_codigo, inscripcion_ref_opaco, canjeado_en, updated_at
               )
               VALUES ($1, 'canjeado', $2::numeric, $3::int, $4, $5, $6, NOW(), NOW())
               ON CONFLICT (codigo) DO UPDATE
               SET estado = 'canjeado',
                   escalon_aplicado = COALESCE(EXCLUDED.escalon_aplicado, public.alianza_codigos.escalon_aplicado),
                   grupo_tamano = COALESCE(EXCLUDED.grupo_tamano, public.alianza_codigos.grupo_tamano),
                   programa_codigo = COALESCE(EXCLUDED.programa_codigo, public.alianza_codigos.programa_codigo),
                   cohorte_codigo = COALESCE(EXCLUDED.cohorte_codigo, public.alianza_codigos.cohorte_codigo),
                   inscripcion_ref_opaco = EXCLUDED.inscripcion_ref_opaco,
                   canjeado_en = COALESCE(public.alianza_codigos.canjeado_en, NOW()),
                   updated_at = NOW()`,
              [
                codigoAlianzaLimpio,
                escalonNum,
                numGrupo,
                programaCodigo,
                cohorteValor,
                idInscripcionOpaco
              ]
            );
          });

          await alianzaService.encolarEvento({
            idEvento: `canje-${idInscripcionOpaco}-${codigoAlianzaLimpio}`,
            tipo: 'codigo.canjeado',
            codigo: codigoAlianzaLimpio,
            datos: {
              programa: programaCodigo,
              id_inscripcion: idInscripcionOpaco
            }
          });

          await alianzaService.encolarEvento({
            idEvento: `insc-${idInscripcionOpaco}-${codigoAlianzaLimpio}`,
            tipo: 'inscripcion.registrada',
            codigo: codigoAlianzaLimpio,
            datos: {
              programa: programaCodigo,
              cohorte: cohorteValor,
              escalon_aplicado: escalonNum,
              numero_personas_grupo: numGrupo
            }
          });

          await alianzaService.procesarColaPendientes(10);
          alianzaEventosEncolados = true;
        } catch (alianzaErr) {
          console.warn('Evento de alianza pendiente de reintento:', alianzaErr.message);
        }
      }

      return res.status(201).json({
        ok: true,
        data: inscripcion,
        pago_inicial: pagoInicial,
        franquicia_id: franquiciaIdResuelto,
        alianza: atribucionAlianza,
        alianza_eventos_encolados: alianzaEventosEncolados
      });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({
          ok: false,
          error: 'Esta persona ya se encuentra inscrita en este curso o diplomado'
        });
      }
      if (err.code === '42501') {
        return res.status(403).json({
          ok: false,
          error: 'Operación bloqueada por política RLS multi-tenant'
        });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  router.patch('/inscripciones/:inscripcionCdId', async (req, res) => {
    const { inscripcionCdId } = req.params;
    const idLimpio = String(inscripcionCdId).trim();
    if (!UUID_REGEX.test(idLimpio)) {
      return res.status(400).json({ ok: false, error: 'inscripcion_cd_id inválido' });
    }

    const body = req.body || {};
    if (body.estatus && !ESTATUS_INSCRIPCION_VALIDOS.includes(body.estatus)) {
      return res.status(400).json({
        ok: false,
        error: `Estatus inválido. Valores permitidos: ${ESTATUS_INSCRIPCION_VALIDOS.join(', ')}`
      });
    }

    const emitirConstancia =
      normalizarBooleano(body.emitir_constancia, false) || body.estatus === 'constancia_emitida';

    const txCtx = resolverTxContext(req);

    try {
      const { actualizada, codigoInfo } = await withTenantTransaction(pool, txCtx, async (client) => {
        const { rows } = await client.query(
          `UPDATE public.inscripciones_cursos_diplomados
           SET estatus = COALESCE($1, estatus),
               porcentaje_asistencia = COALESCE($2::numeric, porcentaje_asistencia),
               calificacion_final = COALESCE($3::numeric, calificacion_final),
               descuento_aplicado = COALESCE($4::numeric, descuento_aplicado),
               observaciones = COALESCE($5, observaciones),
               folio_constancia = CASE
                 WHEN $6::boolean AND folio_constancia IS NULL THEN $7
                 ELSE folio_constancia
               END,
               fecha_constancia = CASE
                 WHEN $6::boolean AND fecha_constancia IS NULL THEN CURRENT_DATE
                 ELSE fecha_constancia
               END,
               updated_at = NOW()
           WHERE inscripcion_cd_id = $8::uuid
           RETURNING *`,
          [
            body.estatus || null,
            normalizarNumero(body.porcentaje_asistencia, null),
            normalizarNumero(body.calificacion_final, null),
            normalizarNumero(body.descuento_aplicado, null),
            body.observaciones !== undefined ? String(body.observaciones) : null,
            emitirConstancia,
            generarFolio('CONST'),
            idLimpio
          ]
        );

        if (!rows.length) {
          const err = new Error('Inscripción no encontrada');
          err.statusCode = 404;
          throw err;
        }

        const codInfo = body.estatus === 'baja'
          ? await buscarCodigoAlianzaPorInscripcionCd(client, idLimpio)
          : null;

        return { actualizada: rows[0], codigoInfo: codInfo };
      });

      let alianzaEventoEncolado = false;

      if (body.estatus === 'baja' && codigoInfo?.codigo) {
        try {
          const motivoCancelacion = textoOpcional(body.motivo) ||
            textoOpcional(body.observaciones) ||
            'baja_inscripcion';

          await alianzaService.encolarEvento({
            idEvento: `cancel-cd-${idLimpio}`,
            tipo: 'inscripcion.cancelada',
            codigo: codigoInfo.codigo,
            datos: {
              motivo: motivoCancelacion
            }
          });
          await alianzaService.procesarColaPendientes(10);
          alianzaEventoEncolado = true;
        } catch (alianzaErr) {
          console.warn('Evento inscripcion.cancelada pendiente de reintento:', alianzaErr.message);
        }
      }

      return res.json({
        ok: true,
        data: actualizada,
        alianza_evento_encolado: alianzaEventoEncolado
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  // 3. PAGOS
  router.get('/inscripciones/:inscripcionCdId/pagos', async (req, res) => {
    const { inscripcionCdId } = req.params;
    if (!UUID_REGEX.test(String(inscripcionCdId).trim())) {
      return res.status(400).json({ ok: false, error: 'inscripcion_cd_id inválido' });
    }

    const txCtx = resolverTxContext(req);

    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `SELECT *
           FROM public.pagos_cursos_diplomados
           WHERE inscripcion_cd_id = $1::uuid
           ORDER BY fecha_pago DESC, created_at DESC`,
          [String(inscripcionCdId).trim()]
        );
        return result.rows;
      });
      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  router.post('/inscripciones/:inscripcionCdId/pagos', async (req, res) => {
    const { inscripcionCdId } = req.params;
    if (!UUID_REGEX.test(String(inscripcionCdId).trim())) {
      return res.status(400).json({ ok: false, error: 'inscripcion_cd_id inválido' });
    }

    const body = req.body || {};
    const montoPagado = normalizarNumero(body.monto_pagado, 0) ?? 0;
    if (montoPagado <= 0) {
      return res.status(400).json({ ok: false, error: 'El monto_pagado debe ser mayor a 0' });
    }

    const txCtx = resolverTxContext(req);

    try {
      const result = await withTenantTransaction(pool, txCtx, async (client) => {
        const inscRes = await client.query(
          `SELECT
             i.*,
             COALESCE(pg.total_pagado, 0)::numeric(12,2) AS total_pagado
           FROM public.inscripciones_cursos_diplomados i
           LEFT JOIN (
             SELECT inscripcion_cd_id, SUM(monto_pagado) AS total_pagado
             FROM public.pagos_cursos_diplomados
             GROUP BY inscripcion_cd_id
           ) pg ON pg.inscripcion_cd_id = i.inscripcion_cd_id
           WHERE i.inscripcion_cd_id = $1::uuid
           FOR UPDATE OF i`,
          [String(inscripcionCdId).trim()]
        );

        if (!inscRes.rows.length) {
          const err = new Error('Inscripción no encontrada');
          err.statusCode = 404;
          throw err;
        }

        const insc = inscRes.rows[0];
        const saldoPendiente = Math.max(Number(insc.monto_neto) - Number(insc.total_pagado), 0);

        if (montoPagado > saldoPendiente + 0.009) {
          const err = new Error(`El abono ($${montoPagado}) supera el saldo pendiente ($${saldoPendiente.toFixed(2)})`);
          err.statusCode = 400;
          throw err;
        }

        const pagoRes = await client.query(
          `INSERT INTO public.pagos_cursos_diplomados (
             inscripcion_cd_id, monto_pagado, metodo_pago, referencia_pago, fecha_pago, notas
           )
           VALUES (
             $1::uuid, $2::numeric, $3, $4, COALESCE($5::date, CURRENT_DATE), $6
           )
           RETURNING *`,
          [
            String(inscripcionCdId).trim(),
            montoPagado,
            body.metodo_pago ? String(body.metodo_pago).trim() : 'transferencia',
            body.referencia_pago ? String(body.referencia_pago).trim() : null,
            normalizarFecha(body.fecha_pago),
            body.notas ? String(body.notas).trim() : null
          ]
        );

        return {
          pago: pagoRes.rows[0],
          saldo_restante: Math.max(saldoPendiente - montoPagado, 0)
        };
      });

      return res.status(201).json({
        ok: true,
        data: result.pago,
        saldo_restante: result.saldo_restante
      });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  // 4. CRUD PROGRAMA
  router.get('/:id', async (req, res) => {
    const { id } = req.params;
    if (!UUID_REGEX.test(String(id).trim())) {
      return res.status(400).json({ ok: false, error: 'ID inválido' });
    }

    const txCtx = resolverTxContext(req, null, { allowPublicRead: true });

    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `SELECT * FROM public.cursos_diplomados WHERE curso_id = $1::uuid`,
          [String(id).trim()]
        );
        return result.rows;
      });
      if (!rows.length) {
        return res.status(404).json({ ok: false, error: 'Registro no encontrado' });
      }
      return res.json({ ok: true, data: rows[0] });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  async function crearCurso(req, res) {
    const body = req.body || {};
    const tipoNorm = normalizarTipo(body.tipo);
    const nivelNorm = normalizarNivel(body.nivel, 'Foundation');
    const titulo = body.titulo ? String(body.titulo).trim() : '';

    if (!tipoNorm) {
      return res.status(400).json({
        ok: false,
        error: `El campo "tipo" es obligatorio y debe ser uno de: ${TIPOS_VALIDOS.join(', ')}`
      });
    }

    if (!nivelNorm) {
      return res.status(400).json({
        ok: false,
        error: `El campo "nivel" debe ser uno de: ${NIVELES_VALIDOS.join(', ')}`
      });
    }

    if (!titulo) {
      return res.status(400).json({
        ok: false,
        error: 'El campo "titulo" es obligatorio'
      });
    }

    const slugFinal = body.slug && String(body.slug).trim()
      ? generarSlug(body.slug)
      : `${generarSlug(titulo)}-${Date.now().toString().slice(-4)}`;

    const activoFinal = normalizarBooleano(body.activo, true);
    const destacadoFinal = normalizarBooleano(body.destacado, false);
    const precios = resolverMatrizPrecios(body, null);

    const docenteFinal = textoOpcional(body.docente) ?? textoOpcional(body.instructor_nombre);
    const instructorNombreFinal = textoOpcional(body.instructor_nombre) ?? docenteFinal;
    const imagenFinal = textoOpcional(body.imagen) ?? textoOpcional(body.imagen_url);
    const imagenUrlFinal = textoOpcional(body.imagen_url) ?? imagenFinal;
    const imagen2Final = textoOpcional(body.imagen2);
    const fotoDocenteFinal = textoOpcional(body.foto_docente);
    const urlDocenteFinal = textoOpcional(body.url_docente);
    const descripcionDocenteFinal = textoOpcional(body.descripcion_docente);
    const urlFinal = textoOpcional(body.url);
    const catalogoFinal = textoOpcional(body.catalogo);
    const mainContentFinal = textoOpcional(body.main_content ?? body.mainContent);
    const introduccionFinal = textoOpcional(body.introduccion ?? body['introducción']);
    const estructuraFinal = textoOpcional(body.estructura);
    const aprendizajesFinal = textoOpcional(body.aprendizajes);
    const metodologiaFinal = textoOpcional(body.metodologia ?? body['metodología']);
    const perfilParticipanteFinal = textoOpcional(body.perfil_participante);
    const faqFinal = textoOpcional(body.faq);
    const fechaTextoFinal = textoOpcional(body.fecha_texto ?? body.fecha);
    const mesesTextoFinal = textoOpcional(body.meses_texto ?? body.meses);
    const horasTextoFinal = textoOpcional(body.horas_texto ?? body.horas);
    const clasesTextoFinal = textoOpcional(body.clases_texto ?? body.clases);
    const certificadoFinal = textoOpcional(body.certificado);
    const dc3Final = textoOpcional(body.dc3);
    const descripcionLargaFinal = textoOpcional(body.descripcion_larga);
    const metaFinal = normalizarMeta(body.meta);

    const txCtx = resolverTxContext(req);

    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `INSERT INTO public.cursos_diplomados (
             tipo, clave, titulo, slug,
             modalidad, nivel, duracion_horas, duracion_texto,
             precio, precio_autodidacta, precio_1x1, precio_grupal, moneda,
             imagen_url, imagen, imagen2, url,
             instructor_nombre, docente, foto_docente, url_docente, descripcion_docente,
             catalogo, main_content, introduccion, estructura, aprendizajes,
             metodologia, perfil_participante, faq,
             fecha_texto, meses_texto, horas_texto, clases_texto,
             certificado, dc3, descripcion_larga, meta,
             json_id, cupo_maximo, fecha_inicio, fecha_fin,
             destacado, activo
           )
           VALUES (
             $1, $2, $3, $4,
             $5, $6, $7::numeric, $8,
             $9::numeric, $10::numeric, $11::numeric, $12::numeric, $13,
             $14, $15, $16, $17,
             $18, $19, $20, $21, $22,
             $23, $24, $25, $26, $27,
             $28, $29, $30,
             $31, $32, $33, $34,
             $35, $36, $37, $38::jsonb,
             $39::int, $40::int, $41::date, $42::date,
             $43::boolean, $44::boolean
           )
           RETURNING *`,
          [
            tipoNorm,
            textoOpcional(body.clave),
            titulo,
            slugFinal,
            textoOpcional(body.modalidad) || 'Mixta',
            nivelNorm,
            normalizarNumero(body.duracion_horas, null),
            textoOpcional(body.duracion_texto),
            precios.precio,
            precios.precio_autodidacta,
            precios.precio_1x1,
            precios.precio_grupal,
            textoOpcional(body.moneda)?.toUpperCase() || 'MXN',
            imagenUrlFinal,
            imagenFinal,
            imagen2Final,
            urlFinal,
            instructorNombreFinal,
            docenteFinal,
            fotoDocenteFinal,
            urlDocenteFinal,
            descripcionDocenteFinal,
            catalogoFinal,
            mainContentFinal,
            introduccionFinal,
            estructuraFinal,
            aprendizajesFinal,
            metodologiaFinal,
            perfilParticipanteFinal,
            faqFinal,
            fechaTextoFinal,
            mesesTextoFinal,
            horasTextoFinal,
            clasesTextoFinal,
            certificadoFinal,
            dc3Final,
            descripcionLargaFinal,
            JSON.stringify(metaFinal),
            normalizarNumero(body.json_id, null),
            normalizarNumero(body.cupo_maximo, null),
            normalizarFecha(body.fecha_inicio),
            normalizarFecha(body.fecha_fin),
            destacadoFinal,
            activoFinal
          ]
        );
        return result.rows;
      });

      return res.status(201).json({ ok: true, data: rows[0] });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ ok: false, error: 'Ya existe un registro con esa clave o slug' });
      }
      if (err.code === '23514') {
        return res.status(400).json({ ok: false, error: 'Valor fuera de restricción en base de datos' });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  }

  router.post('/', crearCurso);
  router.post('/create', crearCurso);

  async function editarCurso(req, res) {
    const { id } = req.params;
    if (!UUID_REGEX.test(String(id).trim())) {
      return res.status(400).json({ ok: false, error: 'ID inválido' });
    }

    const body = req.body || {};
    let tipoNorm = null;
    if (body.tipo !== undefined && body.tipo !== null && String(body.tipo).trim() !== '') {
      tipoNorm = normalizarTipo(String(body.tipo));
      if (!tipoNorm) {
        return res.status(400).json({
          ok: false,
          error: `Tipo inválido. Opciones permitidas: ${TIPOS_VALIDOS.join(', ')}`
        });
      }
    }

    let nivelNorm = null;
    if (body.nivel !== undefined && body.nivel !== null && String(body.nivel).trim() !== '') {
      nivelNorm = normalizarNivel(String(body.nivel), null);
      if (!nivelNorm) {
        return res.status(400).json({
          ok: false,
          error: `Nivel inválido. Opciones permitidas: ${NIVELES_VALIDOS.join(', ')}`
        });
      }
    }

    const activoNorm = normalizarBooleano(body.activo, null);
    const destacadoNorm = normalizarBooleano(body.destacado, null);
    const txCtx = resolverTxContext(req);

    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const actualRes = await client.query(
          `SELECT * FROM public.cursos_diplomados WHERE curso_id = $1::uuid`,
          [String(id).trim()]
        );
        if (!actualRes.rows.length) {
          const err = new Error('Registro no encontrado');
          err.statusCode = 404;
          throw err;
        }

        const existente = actualRes.rows[0];
        const precios = resolverMatrizPrecios(body, existente);

        const resolverCampoTexto = (claves, fallbackExistente) => {
          const encontrada = claves.find((k) => body[k] !== undefined);
          if (!encontrada) return fallbackExistente ?? null;
          return textoOpcional(body[encontrada]);
        };

        const imagenFinal = resolverCampoTexto(['imagen', 'imagen_url'], existente.imagen ?? existente.imagen_url);
        const imagenUrlFinal = resolverCampoTexto(['imagen_url', 'imagen'], existente.imagen_url ?? existente.imagen);
        const imagen2Final = resolverCampoTexto(['imagen2'], existente.imagen2);
        const urlFinal = resolverCampoTexto(['url'], existente.url);

        const docenteFinal = resolverCampoTexto(['docente', 'instructor_nombre'], existente.docente ?? existente.instructor_nombre);
        const instructorNombreFinal = resolverCampoTexto(['instructor_nombre', 'docente'], existente.instructor_nombre ?? existente.docente);
        const fotoDocenteFinal = resolverCampoTexto(['foto_docente'], existente.foto_docente);
        const urlDocenteFinal = resolverCampoTexto(['url_docente'], existente.url_docente);
        const descripcionDocenteFinal = resolverCampoTexto(['descripcion_docente'], existente.descripcion_docente);

        const catalogoFinal = resolverCampoTexto(['catalogo'], existente.catalogo);
        const mainContentFinal = resolverCampoTexto(['main_content', 'mainContent'], existente.main_content);
        const introduccionFinal = resolverCampoTexto(['introduccion', 'introducción'], existente.introduccion);
        const estructuraFinal = resolverCampoTexto(['estructura'], existente.estructura);
        const aprendizajesFinal = resolverCampoTexto(['aprendizajes'], existente.aprendizajes);
        const metodologiaFinal = resolverCampoTexto(['metodologia', 'metodología'], existente.metodologia);
        const perfilParticipanteFinal = resolverCampoTexto(['perfil_participante'], existente.perfil_participante);
        const faqFinal = resolverCampoTexto(['faq'], existente.faq);
        const fechaTextoFinal = resolverCampoTexto(['fecha_texto', 'fecha'], existente.fecha_texto);
        const mesesTextoFinal = resolverCampoTexto(['meses_texto', 'meses'], existente.meses_texto);
        const horasTextoFinal = resolverCampoTexto(['horas_texto', 'horas'], existente.horas_texto);
        const clasesTextoFinal = resolverCampoTexto(['clases_texto', 'clases'], existente.clases_texto);
        const certificadoFinal = resolverCampoTexto(['certificado'], existente.certificado);
        const dc3Final = resolverCampoTexto(['dc3'], existente.dc3);
        const descripcionLargaFinal = resolverCampoTexto(['descripcion_larga'], existente.descripcion_larga);

        const metaFinal = body.meta !== undefined
          ? normalizarMeta(body.meta)
          : normalizarMeta(existente.meta);

        const jsonIdFinal = (body.json_id !== undefined || body.id !== undefined)
          ? normalizarNumero(body.json_id ?? body.id, null)
          : (existente.json_id ?? null);

        const result = await client.query(
          `UPDATE public.cursos_diplomados
           SET tipo = COALESCE($1, tipo),
               clave = COALESCE($2, clave),
               titulo = COALESCE(NULLIF($3, ''), titulo),
               slug = COALESCE(NULLIF($4, ''), slug),
               modalidad = COALESCE(NULLIF($5, ''), modalidad),
               nivel = COALESCE($6, nivel),
               duracion_horas = COALESCE($7::numeric, duracion_horas),
               duracion_texto = COALESCE($8, duracion_texto),
               precio = $9::numeric,
               precio_autodidacta = $10::numeric,
               precio_1x1 = $11::numeric,
               precio_grupal = $12::numeric,
               moneda = COALESCE(NULLIF($13, ''), moneda),
               imagen_url = $14,
               imagen = $15,
               imagen2 = $16,
               url = $17,
               instructor_nombre = $18,
               docente = $19,
               foto_docente = $20,
               url_docente = $21,
               descripcion_docente = $22,
               catalogo = $23,
               main_content = $24,
               introduccion = $25,
               estructura = $26,
               aprendizajes = $27,
               metodologia = $28,
               perfil_participante = $29,
               faq = $30,
               fecha_texto = $31,
               meses_texto = $32,
               horas_texto = $33,
               clases_texto = $34,
               certificado = $35,
               dc3 = $36,
               descripcion_larga = $37,
               meta = $38::jsonb,
               json_id = $39::int,
               cupo_maximo = COALESCE($40::int, cupo_maximo),
               fecha_inicio = COALESCE($41::date, fecha_inicio),
               fecha_fin = COALESCE($42::date, fecha_fin),
               destacado = COALESCE($43::boolean, destacado),
               activo = COALESCE($44::boolean, activo),
               updated_at = NOW()
           WHERE curso_id = $45::uuid
           RETURNING *`,
          [
            tipoNorm,
            body.clave !== undefined ? textoOpcional(body.clave) : null,
            body.titulo !== undefined && body.titulo !== null ? String(body.titulo).trim() : null,
            body.slug !== undefined && body.slug !== null ? generarSlug(body.slug) : null,
            body.modalidad !== undefined && body.modalidad !== null ? String(body.modalidad).trim() : null,
            nivelNorm,
            normalizarNumero(body.duracion_horas, null),
            body.duracion_texto !== undefined ? textoOpcional(body.duracion_texto) : null,
            precios.precio,
            precios.precio_autodidacta,
            precios.precio_1x1,
            precios.precio_grupal,
            body.moneda !== undefined && body.moneda !== null ? String(body.moneda).trim().toUpperCase() : null,
            imagenUrlFinal,
            imagenFinal,
            imagen2Final,
            urlFinal,
            instructorNombreFinal,
            docenteFinal,
            fotoDocenteFinal,
            urlDocenteFinal,
            descripcionDocenteFinal,
            catalogoFinal,
            mainContentFinal,
            introduccionFinal,
            estructuraFinal,
            aprendizajesFinal,
            metodologiaFinal,
            perfilParticipanteFinal,
            faqFinal,
            fechaTextoFinal,
            mesesTextoFinal,
            horasTextoFinal,
            clasesTextoFinal,
            certificadoFinal,
            dc3Final,
            descripcionLargaFinal,
            JSON.stringify(metaFinal),
            jsonIdFinal,
            normalizarNumero(body.cupo_maximo, null),
            normalizarFecha(body.fecha_inicio),
            normalizarFecha(body.fecha_fin),
            destacadoNorm,
            activoNorm,
            String(id).trim()
          ]
        );
        return result.rows;
      });

      if (!rows.length) {
        return res.status(404).json({ ok: false, error: 'Registro no encontrado' });
      }
      return res.json({ ok: true, data: rows[0] });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ ok: false, error: 'Ya existe un registro con esa clave o slug' });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  }

  router.put('/:id', editarCurso);
  router.patch('/:id', editarCurso);
  router.put('/edit/:id', editarCurso);
  router.patch('/edit/:id', editarCurso);

  async function eliminarCurso(req, res) {
    const { id } = req.params;
    if (!UUID_REGEX.test(String(id).trim())) {
      return res.status(400).json({ ok: false, error: 'ID inválido' });
    }

    const txCtx = resolverTxContext(req);

    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `DELETE FROM public.cursos_diplomados
           WHERE curso_id = $1::uuid
           RETURNING curso_id, titulo, tipo`,
          [String(id).trim()]
        );
        return result.rows;
      });

      if (!rows.length) {
        return res.status(404).json({ ok: false, error: 'Registro no encontrado' });
      }
      return res.json({ ok: true, deleted: rows[0] });
    } catch (err) {
      if (err.code === '23503') {
        return res.status(409).json({
          ok: false,
          error: 'No se puede eliminar porque ya tiene alumnos inscritos. Desactívalo en su lugar.'
        });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  }

  router.delete('/:id', eliminarCurso);
  router.delete('/delete/:id', eliminarCurso);

  return router;
};

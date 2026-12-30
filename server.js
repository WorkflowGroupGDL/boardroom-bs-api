require('dotenv').config();
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const hubspot = require('@hubspot/api-client');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { Resend } = require('resend');
const verifySession = require('./verifySession');
const { createAlianzaCodigosService } = require('./src/services/alianzaCodigos.service');
const {
  createTenantMiddleware,
  withTenantTransaction,
  assertValidUuid,
} = require('./src/middleware/tenantContext');
import githubUploadsRouter from './routes/githubUploads.routes.js';

const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

const app = express();
app.set('trust proxy', 1);

const DBUser = process.env.DBUser;
const DBHost = process.env.DBHost;
const DBB = process.env.DBB;
const DBPass = process.env.DBPass;
const DBPort = Number(process.env.DBPort) || 5432;
const DB_SSL = process.env.DB_SSL === 'true';

const pool = new Pool({
  user: DBUser,
  host: DBHost,
  database: DBB,
  password: DBPass,
  port: DBPort,
  ssl: DB_SSL ? { rejectUnauthorized: false } : false,
});

async function verifyPoolRoleCapabilities() {
  try {
    const { rows } = await pool.query(
      `SELECT current_user AS role_name, rolsuper, rolbypassrls
       FROM pg_roles
       WHERE rolname = current_user`
    );
    const info = rows[0];
    if (!info) return;

    if (info.rolsuper || info.rolbypassrls) {
      console.warn(
        `[rls-seguridad] El rol de BD "${info.role_name}" tiene rolsuper=${info.rolsuper} / rolbypassrls=${info.rolbypassrls}. En producción usa un rol de aplicación sin BYPASSRLS.`
      );
    } else {
      console.log(`[rls-seguridad] Rol de BD "${info.role_name}" verificado sin BYPASSRLS.`);
    }
  } catch (err) {
    console.warn('[rls-seguridad] No se pudieron verificar capacidades del rol:', err.message);
  }
}

const allowedOrigins = new Set([
  'https://boardroom-business.school',
  'https://www.boardroom-business.school',
  'http://localhost:3000',
  'http://localhost:4434',
  'http://127.0.0.1:5500',
]);

const corsOptions = {
  origin(origin, callback) {
    if (!origin || allowedOrigins.has(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Origen no permitido por CORS'));
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'x-api-key',
    'x-admin-token',
    'x-tenant-id',
    'x-franquicia-id',
    'X-Referral-Source',
  ],
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

app.use(express.json({ limit: '5mb' }));
app.use('/', githubUploadsRouter);

const publicAdmissionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    ok: false,
    error: 'Demasiadas solicitudes de registro. Intenta de nuevo en unos minutos.',
  },
});

const JWT_SECRET = process.env.JWT_SECRET || 'boardroom_secret_key_2026';
if (!process.env.JWT_SECRET) {
  console.warn('[seguridad] JWT_SECRET no definido en env; usando fallback temporal.');
}

const hubspotClient = new hubspot.Client({
  accessToken: process.env.HUBSPOT_ACCESS_TOKEN || process.env.HUBSPOT_TOKEN,
});
const alianzaService = createAlianzaCodigosService(pool);

function tryRequire(relPath) {
  const fullPath = path.join(__dirname, relPath);
  if (!fs.existsSync(fullPath) && !fs.existsSync(`${fullPath}.js`)) {
    console.warn(`[opcional omitido] No existe: ${relPath}`);
    return null;
  }
  return require(fullPath);
}

// =======================================================
// HELPERS DE AISLAMIENTO MULTI-TENANT (ESTRICTO)
// =======================================================
function extractRequestedFranquiciaId(req) {
  return (
    req.body?.franquicia_id ??
    req.query?.franquicia_id ??
    req.params?.franquicia_id ??
    req.header('x-franquicia-id') ??
    req.header('x-tenant-id') ??
    null
  );
}

function auditCrossTenantAccess(req, targetFranquiciaId, actorId) {
  withTenantTransaction(pool, { isMatrixAdmin: true, statementTimeoutMs: 5000 }, async (client) => {
    await client.query(
      `INSERT INTO public.bitacora_auditoria_ce
         (modulo, accion, entidad, registro_id, usuario_actor, detalle_json)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        'tenant_isolation',
        'cross_tenant_override',
        'franquicias',
        String(targetFranquiciaId || 'global'),
        actorId ? String(actorId) : null,
        JSON.stringify({
          method: req.method,
          path: req.originalUrl,
        }),
      ]
    );
  }).catch(() => {});
}

function resolveTenantScopeFromRequest(req) {
  const user = req.user || null;
  const tenantCtx = req.tenant || null;

  // 1) API key / tenant middleware ya resuelto
  if (tenantCtx?.franquicia_id || tenantCtx?.franquiciaId) {
    const resolvedId = String(tenantCtx.franquicia_id || tenantCtx.franquiciaId);
    return {
      source: 'api_key',
      global: false,
      franquicia_id: resolvedId,
      scopes: Array.isArray(tenantCtx.scopes) ? tenantCtx.scopes : [],
      actorId: tenantCtx.key_id || tenantCtx.actorId || null,
    };
  }

  // 2) Usuario autenticado vía JWT / sesión
  if (user?.is_staff) {
    if (user.es_alcance_global === true || req.tenantAuthMode === 'master_key') {
      return {
        source: 'session_global',
        global: true,
        franquicia_id: null,
        scopes: ['*'],
        actorId: user.usuario_id || user.contactId || null,
      };
    }
    if (user.franquicia_id) {
      return {
        source: 'session_tenant',
        global: false,
        franquicia_id: String(user.franquicia_id),
        scopes: ['*'],
        actorId: user.usuario_id || user.contactId || null,
      };
    }
  }

  return null;
}

function enforceTenantIsolation(req, res, next) {
  const baseScope = resolveTenantScopeFromRequest(req);
  if (!baseScope) {
    return res.status(403).json({
      ok: false,
      error: 'Contexto de franquicia no resuelto o sin permisos.',
    });
  }

  const requestedTenantId = extractRequestedFranquiciaId(req);

  if (requestedTenantId) {
    let requestedStr;
    try {
      requestedStr = assertValidUuid(String(requestedTenantId), 'franquicia_id');
    } catch {
      return res.status(400).json({
        ok: false,
        error: 'Identificador de franquicia inválido.',
      });
    }

    if (!baseScope.global) {
      if (requestedStr !== baseScope.franquicia_id.toLowerCase()) {
        return res.status(403).json({
          ok: false,
          error: 'Acceso denegado: no puedes operar sobre otra franquicia.',
        });
      }
    } else {
      req.tenantScope = {
        ...baseScope,
        global: false,
        franquicia_id: requestedStr,
        crossTenantOverride: true,
      };
      auditCrossTenantAccess(req, requestedStr, baseScope.actorId);
      if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'franquicia_id')) {
        req.body.franquicia_id = requestedStr;
      }
      return next();
    }
  }

  if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'franquicia_id')) {
    if (!baseScope.global) {
      req.body.franquicia_id = baseScope.franquicia_id;
    }
  }

  req.tenantScope = {
    ...baseScope,
    crossTenantOverride: false,
  };
  return next();
}

function requireAdminTenantScope(req, res, next) {
  const user = req.user;
  if (!user || !user.is_staff) {
    return res.status(403).json({ ok: false, error: 'Acceso administrativo requerido' });
  }
  return enforceTenantIsolation(req, res, next);
}

// Healthcheck y wakeup
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', message: 'API de Boardroom Business School activa' });
});

app.get('/api/wakeup', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.status(200).json({ status: 'awake', timestamp: Date.now() });
  } catch (error) {
    console.warn('Despertando PostgreSQL...', error.message);
    res.status(503).json({ status: 'waking_up' });
  }
});

// =======================================================
// MULTI TENANT SESSIONS & GUARDS (ANTES DE RUTAS /api)
// =======================================================
const tenantGuardsMiddleware = tryRequire('./src/middleware/tenantGuards');
const { createTenantAuthMiddleware } = require('./src/middleware/tenantAuth');
const createCursosDiplomadosRouter = require('./src/routes/cursos_diplomados.routes');

// 1) Resuelve API key / master_key e inyecta req.db.runInTenantTx(fn) con RLS LOCAL
app.use('/api', createTenantMiddleware(pool));

// 2) Guards adicionales opcionales
if (typeof tenantGuardsMiddleware === 'function') {
  app.use('/api', tenantGuardsMiddleware);
}

// 3) Auth/sesión de tenant
if (typeof createTenantAuthMiddleware === 'function') {
  app.use(
    '/api',
    createTenantAuthMiddleware(pool, {
      allowUnauthenticated: true,
      allowMasterKeyFallback: false,
    })
  );
}

// =======================================================
// VALIDACIÓN DE UTM_SOURCE (ALIANZA TRANTIA X BBS)
// =======================================================
const EXPECTED_UTM_SOURCE = 'trantiaxbbs';

app.get('/api/utm/validate', (req, res) => {
  const rawSource = req.query.utm_source;
  const authHeader = req.headers.authorization;

  if (typeof rawSource === 'string') {
    const normalized = rawSource.trim().toLowerCase();

    if (normalized === EXPECTED_UTM_SOURCE) {
      const utmToken = jwt.sign(
        {
          utm_source: EXPECTED_UTM_SOURCE,
          purpose: 'utm_session',
        },
        JWT_SECRET,
        { expiresIn: '8h' }
      );

      return res.status(200).json({
        valid: true,
        utm_source: EXPECTED_UTM_SOURCE,
        utmToken,
      });
    }

    return res.status(200).json({
      valid: false,
      utm_source: null,
      utmToken: null,
    });
  }

  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      if (
        decoded &&
        typeof decoded === 'object' &&
        decoded.purpose === 'utm_session' &&
        decoded.utm_source === EXPECTED_UTM_SOURCE
      ) {
        return res.status(200).json({
          valid: true,
          utm_source: EXPECTED_UTM_SOURCE,
          utmToken: token,
        });
      }
    } catch {
      // Token expirado o inválido
    }
  }

  return res.status(200).json({
    valid: false,
    utm_source: null,
    utmToken: null,
  });
});

app.post('/api/utm/clear', (_req, res) => {
  return res.status(200).json({
    valid: false,
    utm_source: null,
    utmToken: null,
  });
});

// =======================================================
// API DE USUARIOS DE LA PÁGINA WEB (HUBSPOT)
// =======================================================
async function registrarContactoWeb(req, res) {
  const {
    email,
    password,
    firstname,
    lastname,
    phone,
    city,
    state,
    country,
    message,
    jobtitle,
    company,
    field_of_study,
    asunto,
    hs_linkedin_url,
  } = req.body || {};

  if (
    typeof email !== 'string' ||
    !email.trim() ||
    typeof password !== 'string' ||
    !password
  ) {
    return res.status(400).json({
      success: false,
      message: 'Email y contraseña requeridos.',
    });
  }

  try {
    const cleanEmail = email.trim().toLowerCase();

    const searchRequest = {
      filterGroups: [
        {
          filters: [
            {
              propertyName: 'email',
              operator: 'EQ',
              value: cleanEmail,
            },
          ],
        },
      ],
      properties: ['email', 'password_hash'],
      limit: 1,
    };

    const searchApiResponse = await hubspotClient.apiRequest({
      method: 'POST',
      path: '/crm/objects/2026-03/contacts/search',
      body: searchRequest,
    });

    const searchResponse = await searchApiResponse.json();
    const existingContact = searchResponse.results?.[0];

    if (existingContact?.properties?.password_hash) {
      return res.status(409).json({
        success: false,
        message: 'Este correo ya tiene acceso activado.',
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const optionalProperties = {
      ...(firstname && { firstname }),
      ...(lastname && { lastname }),
      ...(phone && { phone }),
      ...(city && { city }),
      ...(state && { state }),
      ...(country && { country }),
      ...(message && { message }),
      ...(asunto && { asunto }),
      ...(jobtitle && { jobtitle }),
      ...(company && { company }),
      ...(field_of_study && { field_of_study }),
      ...(hs_linkedin_url && { hs_linkedin_url }),
    };

    if (existingContact) {
      await hubspotClient.apiRequest({
        method: 'PATCH',
        path: '/crm/objects/2026-03/contacts/' + encodeURIComponent(existingContact.id),
        body: {
          properties: {
            password_hash: hashedPassword,
            military_status: 'Activo',
            ...optionalProperties,
          },
        },
      });

      return res.status(200).json({
        success: true,
        message: 'Acceso activado correctamente.',
      });
    }

    const properties = {
      email: cleanEmail,
      firstname: firstname || '',
      lastname: lastname || '',
      password_hash: hashedPassword,
      military_status: 'Activo',
      ...optionalProperties,
    };

    const createApiResponse = await hubspotClient.apiRequest({
      method: 'POST',
      path: '/crm/objects/2026-03/contacts',
      body: {
        properties,
        associations: [],
      },
    });

    const createdContact = await createApiResponse.json();

    return res.status(201).json({
      success: true,
      message: 'Usuario registrado con éxito.',
      id: createdContact.id,
    });
  } catch (error) {
    console.error('Error en registro de contacto en HubSpot:', {
      status: error.statusCode ?? error.code ?? 'UNKNOWN',
    });

    return res.status(500).json({
      success: false,
      message: 'No se pudo completar el registro. Intenta nuevamente.',
    });
  }
}

app.post('/api/register', publicAdmissionLimiter, registrarContactoWeb);
app.post('/api/reginhouse', publicAdmissionLimiter, registrarContactoWeb);



// ==========================================
// ENDPOINT: GET /api/catalogos-registro
// ==========================================
app.get('/api/catalogos-registro', async (req, res) => {
  try {
    const runCatalogTx = req.db?.runInTenantTx
      ? (fn) => req.db.runInTenantTx(fn)
      : (fn) => withTenantTransaction(pool, { isMatrixAdmin: false, failClosed: true }, fn);

    const { planesRes, ciclosRes } = await runCatalogTx(async (client) => {
      const planesQuery = `
        SELECT *
        FROM public.planes_estudio
        ORDER BY plan_id ASC
      `;

      const ciclosQuery = `
        SELECT ciclo_id, codigo_ciclo, nombre_ciclo, fecha_inicio, fecha_fin
        FROM public.ciclos_escolares
        ORDER BY fecha_inicio ASC, ciclo_id ASC
      `;

      const [pRes, cRes] = await Promise.all([
        client.query(planesQuery),
        client.query(ciclosQuery),
      ]);
      return { planesRes: pRes, ciclosRes: cRes };
    });

    const planes = planesRes.rows.map((p) => ({
      plan_id: p.plan_id,
      clave_plan: p.clave_plan ?? p.codigo_plan ?? p.clave ?? '',
      nombre_plan: p.nombre_plan ?? p.nombre ?? p.titulo ?? `Plan #${p.plan_id}`,
    }));

    return res.status(200).json({
      ok: true,
      planes,
      ciclos: ciclosRes.rows,
    });
  } catch (error) {
    console.error('Error en GET /api/catalogos-registro:', error);
    return res.status(500).json({
      ok: false,
      error: 'Error al obtener los catálogos de planes y ciclos escolares.',
    });
  }
});

// ==========================================
// ENDPOINT: CONTRASEÑAS
// ==========================================

// --- API RECUPERACIÓN DE CONTRASEÑA - PASO 1 ---
app.post('/api/forgot-password', async (req, res) => {
  const { email } = req.body || {};

  if (typeof email !== 'string' || !email.trim()) {
    return res.status(400).json({
      success: false,
      message: 'El correo electrónico es obligatorio.',
    });
  }

  const genericResponse = {
    success: true,
    message:
      'Si existe una cuenta asociada a este correo, recibirás instrucciones para restablecer tu contraseña.',
  };

  try {
    const cleanEmail = email.trim().toLowerCase();

    const searchRequest = {
      filterGroups: [
        {
          filters: [
            {
              propertyName: 'email',
              operator: 'EQ',
              value: cleanEmail,
            },
          ],
        },
      ],
      properties: ['email', 'firstname'],
      limit: 1,
    };

    const searchApiResponse = await hubspotClient.apiRequest({
      method: 'POST',
      path: '/crm/objects/2026-03/contacts/search',
      body: searchRequest,
    });

    const searchResponse = await searchApiResponse.json();
    const contact = searchResponse.results?.[0];

    if (!contact) {
      return res.status(200).json(genericResponse);
    }

    const resetToken = jwt.sign(
      {
        contactId: String(contact.id),
        email: cleanEmail,
        purpose: 'password_reset',
      },
      JWT_SECRET,
      { expiresIn: '15m' }
    );

    if (!process.env.FRONTEND_URL) {
      throw new Error('FRONTEND_URL no está configurada.');
    }

    const resetUrl = new URL('/restablecer-password.html', process.env.FRONTEND_URL);
    if (resetUrl.protocol !== 'https:') {
      throw new Error('FRONTEND_URL debe utilizar HTTPS.');
    }
    resetUrl.searchParams.set('token', resetToken);

    const escapeHtml = (value) =>
      String(value).replace(/[&<>"']/g, (character) => {
        const entities = {
          '&': '&amp;',
          '<': '&lt;',
          '>': '&gt;',
          '"': '&quot;',
          "'": '&#39;',
        };
        return entities[character];
      });

    const nombre = escapeHtml(contact.properties?.firstname || 'Ejecutivo');
    const resetLink = escapeHtml(resetUrl.toString());

    if (!resend) {
      throw new Error('RESEND_API_KEY no está configurada.');
    }

    const { data, error: sendError } = await resend.emails.send({
      from: 'Boardroom Business School <soporte@boardroom-business.school>',
      to: cleanEmail,
      subject: 'Restablece tu contraseña - Boardroom Business School',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 20px;">
          <h2>Hola, ${nombre}</h2>
          <p>Recibimos una solicitud para restablecer la contraseña de tu cuenta en Boardroom Business School.</p>
          <p>Haz clic en el siguiente botón para crear una nueva contraseña. Este enlace expira en 15 minutos.</p>
          <a href="${resetLink}" style="display: inline-block; padding: 12px 24px; background-color: #000; color: #fff; text-decoration: none; border-radius: 5px; margin: 16px 0;">
            Restablecer contraseña
          </a>
          <p style="font-size: 12px; color: #666;">Si no solicitaste este cambio, puedes ignorar este correo.</p>
        </div>
      `,
    });

    if (sendError || !data?.id) {
      console.error('Fallo en el envío del correo de recuperación.');
      return res.status(200).json(genericResponse);
    }

    return res.status(200).json(genericResponse);
  } catch (error) {
    console.error('Error en forgot-password:', {
      status: error.statusCode ?? error.code ?? 'UNKNOWN',
    });

    return res.status(500).json({
      success: false,
      message: 'No se pudo procesar la solicitud de recuperación.',
    });
  }
});

// --- API RECUPERACIÓN DE CONTRASEÑA - PASO 2 ---
app.post('/api/reset-password', async (req, res) => {
  const { resetToken, newPassword } = req.body || {};

  if (
    typeof resetToken !== 'string' ||
    !resetToken.trim() ||
    typeof newPassword !== 'string' ||
    !newPassword
  ) {
    return res.status(400).json({
      success: false,
      message: 'El token de recuperación y la nueva contraseña son requeridos.',
    });
  }

  try {
    const decoded = jwt.verify(resetToken.trim(), JWT_SECRET);

    if (!decoded || typeof decoded !== 'object' || decoded.purpose !== 'password_reset') {
      return res.status(403).json({
        success: false,
        message: 'Token inválido para esta operación.',
      });
    }

    if (
      typeof decoded.contactId !== 'string' ||
      !decoded.contactId.trim() ||
      typeof decoded.exp !== 'number'
    ) {
      return res.status(403).json({
        success: false,
        message: 'Token de recuperación incompleto o inválido.',
      });
    }

    const hashedNewPassword = await bcrypt.hash(newPassword, 10);

    await hubspotClient.apiRequest({
      method: 'PATCH',
      path: '/crm/objects/2026-03/contacts/' + encodeURIComponent(decoded.contactId.trim()),
      body: {
        properties: {
          password_hash: hashedNewPassword,
        },
      },
    });

    return res.status(200).json({
      success: true,
      message: 'Tu contraseña ha sido restablecida con éxito. Ya puedes iniciar sesión.',
    });
  } catch (error) {
    if (
      error.name === 'TokenExpiredError' ||
      error.name === 'JsonWebTokenError' ||
      error.name === 'NotBeforeError'
    ) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="BoardroomReset", error="invalid_token"');
      return res.status(401).json({
        success: false,
        message: 'El enlace o token de recuperación ha expirado o es inválido.',
      });
    }

    console.error('Error en reset-password:', {
      status: error.statusCode ?? error.code ?? 'UNKNOWN',
    });

    return res.status(500).json({
      success: false,
      message: 'Error interno al actualizar la contraseña en HubSpot.',
    });
  }
});

// --- API CAMBIO DE CONTRASEÑA (USUARIO AUTENTICADO) ---
app.post('/api/change-password', verifySession, async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};

  if (
    typeof currentPassword !== 'string' ||
    !currentPassword ||
    typeof newPassword !== 'string' ||
    !newPassword
  ) {
    return res.status(400).json({
      success: false,
      message: 'La contraseña actual y la nueva contraseña son requeridas.',
    });
  }

  if (newPassword.length < 8) {
    return res.status(400).json({
      success: false,
      message: 'La nueva contraseña debe tener al menos 8 caracteres.',
    });
  }

  if (currentPassword === newPassword) {
    return res.status(400).json({
      success: false,
      message: 'La nueva contraseña debe ser diferente a la contraseña actual.',
    });
  }

  try {
    const contactId = req.user.contactId;

    const getContactResponse = await hubspotClient.apiRequest({
      method: 'GET',
      path: `/crm/objects/2026-03/contacts/${encodeURIComponent(contactId)}?properties=password_hash,email`,
    });

    const contactData = await getContactResponse.json();
    const storedHash = contactData.properties?.password_hash;

    if (!storedHash || typeof storedHash !== 'string') {
      return res.status(400).json({
        success: false,
        message: 'La cuenta no tiene una contraseña configurada.',
      });
    }

    const isCurrentValid = await bcrypt.compare(currentPassword, storedHash);
    if (!isCurrentValid) {
      return res.status(401).json({
        success: false,
        message: 'La contraseña actual es incorrecta.',
      });
    }

    const hashedNewPassword = await bcrypt.hash(newPassword, 10);

    await hubspotClient.apiRequest({
      method: 'PATCH',
      path: `/crm/objects/2026-03/contacts/${encodeURIComponent(contactId)}`,
      body: {
        properties: {
          password_hash: hashedNewPassword,
        },
      },
    });

    return res.status(200).json({
      success: true,
      message: 'Tu contraseña ha sido actualizada con éxito.',
    });
  } catch (error) {
    console.error('Error en change-password:', {
      status: error.statusCode ?? error.code ?? 'UNKNOWN',
    });

    return res.status(500).json({
      success: false,
      message: 'Error interno al actualizar la contraseña en HubSpot.',
    });
  }
});

function parseAdminModules(rawAcciones, { esAlcanceGlobal = false, isStaff = false, userRole = '' } = {}) {
  let parsed = rawAcciones;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { parsed = null; }
  }
  if (parsed?.modules && typeof parsed.modules === 'object') {
    return parsed.modules;
  }
  const isSuper = Boolean(esAlcanceGlobal && isStaff) || String(userRole).toLowerCase() === 'superadmin';
  if (!isSuper) return null;
  return {
    admin_usuarios:    { can_access: true, mode: 'admin' },
    admin_catalogos:   { can_access: true, mode: 'admin' },
    admin_cursos:      { can_access: true, mode: 'admin' },
    admin_franquicias: { can_access: true, mode: 'admin' },
    noticias:          { can_access: true, mode: 'admin' },
  };
}

// ==========================================
// ENDPOINT: SESIONES
// ==========================================
const { buildRbacPayload } = require('./src/services/rbacSession.service');

// --- API INICIO DE SESIÓN (HUBSPOT + PUENTE usuarios_administrativos) ---
app.post('/api/login', async (req, res) => {
  const { email, password } = req.body || {};

  if (
    typeof email !== 'string' ||
    !email.trim() ||
    typeof password !== 'string' ||
    !password
  ) {
    return res.status(400).json({
      success: false,
      message: 'El correo electrónico y la contraseña son obligatorios.',
    });
  }

  try {
    const cleanEmail = email.trim().toLowerCase();

    const searchRequest = {
      filterGroups: [
        {
          filters: [
            {
              propertyName: 'email',
              operator: 'EQ',
              value: cleanEmail,
            },
          ],
        },
      ],
      properties: ['email', 'firstname', 'lastname', 'password_hash', 'user_role'],
      limit: 1,
    };

    const searchApiResponse = await hubspotClient.apiRequest({
      method: 'POST',
      path: '/crm/objects/2026-03/contacts/search',
      body: searchRequest,
    });

    const searchResponse = await searchApiResponse.json();
    const contact = searchResponse.results?.[0];
    const storedHash = contact?.properties?.password_hash;

    if (!contact || !storedHash || typeof storedHash !== 'string') {
      return res.status(401).json({
        success: false,
        message: 'Correo electrónico o contraseña incorrectos.',
      });
    }

    const isPasswordValid = await bcrypt.compare(password, storedHash);
    if (!isPasswordValid) {
      return res.status(401).json({
        success: false,
        message: 'Correo electrónico o contraseña incorrectos.',
      });
    }

    const contactId = String(contact.id);

    const adminQuery = `
      SELECT
        ua.usuario_id,
        ua.persona_id,
        ua.rol_id,
        ua.nombre_usuario,
        ua.email_acceso,
        ua.nombre_mostrar,
        ua.departamento,
        ua.estatus,
        ua.franquicia_id,
        ua.acciones,
        COALESCE(ua.es_alcance_global, FALSE) AS es_alcance_global,
        ra.clave_rol AS rol_codigo,
        ra.nombre_rol AS rol_nombre
      FROM public.usuarios_administrativos ua
      LEFT JOIN public.roles_administrativos ra
        ON ra.rol_id = ua.rol_id
      WHERE ua.estatus = 'activo'
        AND (
          (ua.hubspot_contact_id IS NOT NULL AND ua.hubspot_contact_id::text = $1)
          OR LOWER(TRIM(ua.email_acceso)) = $2
        )
      ORDER BY CASE WHEN ua.hubspot_contact_id::text = $1 THEN 0 ELSE 1 END
      LIMIT 1
    `;

    let adminRow = null;
    try {
      const { rows } = await pool.query(adminQuery, [contactId, cleanEmail]);
      adminRow = rows[0] || null;
    } catch (dbErr) {
      console.error('Error consultando usuarios_administrativos en login:', {
        email: cleanEmail,
        contactId,
        code: dbErr.code,
        message: dbErr.message,
        detail: dbErr.detail,
      });
      return res.status(500).json({
        success: false,
        message: 'Error interno al verificar permisos administrativos.',
      });
    }

    const isStaff = Boolean(adminRow);
    const esAlcanceGlobal = Boolean(adminRow?.es_alcance_global);
    const franquiciaId = esAlcanceGlobal ? null : (adminRow?.franquicia_id || null);
    const rolId = adminRow?.rol_id ?? null;
    const userRole =
      adminRow?.rol_codigo ||
      adminRow?.rol_nombre ||
      contact.properties?.user_role ||
      'Cliente';

    if (adminRow) {
      pool
        .query(
          `UPDATE public.usuarios_administrativos
           SET hubspot_contact_id = COALESCE(hubspot_contact_id, $2),
               ultimo_acceso = NOW(),
               updated_at = NOW()
           WHERE usuario_id = $1`,
          [adminRow.usuario_id, contactId]
        )
        .catch((updErr) => {
          console.warn('No se pudo actualizar ultimo_acceso:', updErr.message);
        });
    }

    const token = jwt.sign(
      {
        contactId,
        id: contactId,
        email: cleanEmail,
        user_role: userRole,
        is_staff: isStaff,
        usuario_id: adminRow?.usuario_id || null,
        persona_id: adminRow?.persona_id || null,
        rol_id: rolId,
        franquicia_id: franquiciaId,
        es_alcance_global: esAlcanceGlobal,
        purpose: 'session',
      },
      JWT_SECRET,
      { expiresIn: '24h' }
    );

    const rbac = await buildRbacPayload(pool, {
      rolCodigo: userRole,
      usuarioId: adminRow?.usuario_id || null,
      isStaff,
      esAlcanceGlobal,
    });

    const fallbackModules = isStaff
      ? parseAdminModules(adminRow?.acciones, {
          esAlcanceGlobal,
          isStaff,
          userRole,
        })
      : {};

    const modules = isStaff
      ? (Object.keys(rbac.modules || {}).length ? rbac.modules : (fallbackModules || {}))
      : {};
    const menus = Array.isArray(rbac.menus) ? rbac.menus : [];

    return res.status(200).json({
      success: true,
      message: 'Inicio de sesión exitoso.',
      token,
      menus,
      modules,
      user: {
        id: contactId,
        email: cleanEmail,
        firstname: contact.properties?.firstname || '',
        lastname: contact.properties?.lastname || '',
        user_role: rbac.rol_codigo || userRole,
        rol_nombre: rbac.rol_nombre || adminRow?.rol_nombre || userRole,
        es_alumno_base: rbac.es_alumno_base,
        menu_context: rbac.menu_context,
        menu_scope: rbac.menu_scope,
        es_admin_panel: rbac.es_admin_panel,
        is_staff: isStaff,
        usuario_id: adminRow?.usuario_id || null,
        persona_id: adminRow?.persona_id || null,
        rol_id: rolId,
        franquicia_id: franquiciaId,
        es_alcance_global: esAlcanceGlobal,
        nombre_mostrar: adminRow?.nombre_mostrar || '',
        departamento: adminRow?.departamento || '',
        modules,
        menus,
      },
    });
  } catch (error) {
    console.error('Error en login:', {
      status: error.statusCode ?? error.code ?? 'UNKNOWN',
    });

    return res.status(500).json({
      success: false,
      message: 'Error interno al iniciar sesión.',
    });
  }
});


// --- API PERFIL (AUTENTICADO) ---
app.get('/api/profile', verifySession, async (req, res) => {
  try {
    const properties = [
      'email',
      'firstname',
      'lastname',
      'phone',
      'matricula_escolar',
      'jobtitle',
      'empresa',
      'field_of_study',
      'military_status',
      'user_role',
    ].join(',');

    const getContactResponse = await hubspotClient.apiRequest({
      method: 'GET',
      path: `/crm/objects/2026-03/contacts/${encodeURIComponent(req.user.contactId)}?properties=${encodeURIComponent(properties)}`,
    });

    const contactData = await getContactResponse.json();
    const props = contactData.properties || {};

    let adminState = {
      is_staff: Boolean(req.user.is_staff),
      usuario_id: req.user.usuario_id || null,
      persona_id: req.user.persona_id || null,
      rol_id: req.user.rol_id ?? null,
      franquicia_id: req.user.franquicia_id || null,
      es_alcance_global: Boolean(req.user.es_alcance_global),
      user_role: req.user.user_role || props.user_role || '',
      acciones: null,
      rol_nombre: null,
      modules: req.user.modules || null,
    };

    const cleanEmail = String(props.email || req.user.email || '').trim().toLowerCase();
    const { rows } = await pool.query(
      `SELECT
         ua.usuario_id,
         ua.persona_id,
         ua.rol_id,
         ua.franquicia_id,
         ua.acciones,
         COALESCE(ua.es_alcance_global, FALSE) AS es_alcance_global,
         ra.clave_rol AS rol_codigo,
         ra.nombre_rol AS rol_nombre
       FROM public.usuarios_administrativos ua
       LEFT JOIN public.roles_administrativos ra
         ON ra.rol_id = ua.rol_id
       WHERE LOWER(TRIM(ua.estatus)) = 'activo'
         AND (
           (ua.hubspot_contact_id IS NOT NULL AND ua.hubspot_contact_id::text = $1)
           OR LOWER(TRIM(ua.email_acceso)) = $2
         )
       ORDER BY CASE WHEN ua.hubspot_contact_id::text = $1 THEN 0 ELSE 1 END
       LIMIT 1`,
      [String(contactData.id), cleanEmail]
    );

    if (rows[0]) {
      const row = rows[0];
      const esGlobal = Boolean(row.es_alcance_global);
      const rolCod = row.rol_codigo || row.rol_nombre || adminState.user_role;
      adminState = {
        is_staff: true,
        usuario_id: row.usuario_id,
        persona_id: row.persona_id,
        rol_id: row.rol_id ?? null,
        franquicia_id: esGlobal ? null : (row.franquicia_id || null),
        es_alcance_global: esGlobal,
        user_role: rolCod,
        acciones: row.acciones,
        rol_nombre: row.rol_nombre || null,
        modules: parseAdminModules(row.acciones, {
          esAlcanceGlobal: esGlobal,
          isStaff: true,
          userRole: rolCod,
        }),
      };
    }

    const rbac = await buildRbacPayload(pool, {
      rolCodigo: adminState.user_role,
      usuarioId: adminState.usuario_id || null,
      isStaff: adminState.is_staff,
      esAlcanceGlobal: adminState.es_alcance_global,
    });

    const fallbackModules = adminState.is_staff
      ? (adminState.modules ||
          parseAdminModules(adminState.acciones, {
            esAlcanceGlobal: adminState.es_alcance_global,
            isStaff: adminState.is_staff,
            userRole: adminState.user_role,
          }) ||
          {})
      : {};

    const modulesFinal = adminState.is_staff
      ? (Object.keys(rbac.modules || {}).length ? rbac.modules : fallbackModules)
      : {};
    const menusFinal = Array.isArray(rbac.menus) ? rbac.menus : [];
    const franquiciaFinal = adminState.es_alcance_global ? null : adminState.franquicia_id;

    return res.status(200).json({
      success: true,
      menus: menusFinal,
      modules: modulesFinal,
      user: {
        id: String(contactData.id),
        email: props.email || req.user.email || '',
        firstname: props.firstname || '',
        lastname: props.lastname || '',
        phone: props.phone || '',
        matricula_escolar: props.matricula_escolar || '',
        jobtitle: props.jobtitle || '',
        empresa: props.empresa || props.company || '',
        field_of_study: props.field_of_study || '',
        military_status: props.military_status || '',
        user_role: rbac.rol_codigo || adminState.user_role,
        rol_nombre: rbac.rol_nombre || adminState.rol_nombre || adminState.user_role,
        es_alumno_base: rbac.es_alumno_base,
        menu_context: rbac.menu_context,
        menu_scope: rbac.menu_scope,
        es_admin_panel: rbac.es_admin_panel,
        is_staff: adminState.is_staff,
        usuario_id: adminState.usuario_id,
        persona_id: adminState.persona_id,
        rol_id: adminState.rol_id,
        franquicia_id: franquiciaFinal,
        es_alcance_global: adminState.es_alcance_global,
        modules: modulesFinal,
        menus: menusFinal,
      },
    });
  } catch (error) {
    console.error('Error en GET /api/profile:', {
      status: error.statusCode ?? error.code ?? 'UNKNOWN',
    });

    return res.status(500).json({
      success: false,
      message: 'No se pudo obtener el perfil del usuario.',
    });
  }
});


// --- EMPRESAS (AISLADO POR SESIÓN ADMIN / FRANQUICIA) ---
app.post('/api/companies', verifySession, requireAdminTenantScope, async (req, res) => {
  const { name, domain } = req.body || {};

  try {
    const apiResponse = await hubspotClient.apiRequest({
      method: 'POST',
      path: '/crm/objects/2026-03/companies',
      body: {
        properties: {
          name,
          domain,
          ...(req.tenantScope?.franquicia_id && { franquicia_id: req.tenantScope.franquicia_id }),
        },
        associations: [],
      },
    });

    const company = await apiResponse.json();
    return res.status(201).json({
      success: true,
      company,
    });
  } catch (error) {
    console.error('Error creando empresa:', error.body || error);
    return res.status(500).json({
      success: false,
      message: 'Error creando empresa en HubSpot.',
    });
  }
});

// ==========================================
// ENDPOINT: HUBSPOT TICKETS & DEALS
// ==========================================

// --- NEGOCIOS (DEALS) ---
app.post('/api/deals', verifySession, requireAdminTenantScope, async (req, res) => {
  const { dealname, amount, pipeline, dealstage, contactId } = req.body || {};

  try {
    const dealResponse = await hubspotClient.crm.deals.basicApi.create({
      properties: {
        dealname,
        amount: amount || '0',
        pipeline: pipeline || 'default',
        dealstage: dealstage || 'appointmentscheduled',
      },
    });

    if (contactId) {
      await hubspotClient.apiRequest({
        method: 'PUT',
        path:
          `/crm/objects/2026-03/deal/${encodeURIComponent(dealResponse.id)}` +
          `/associations/default/contact/${encodeURIComponent(contactId)}`,
      });
    }

    return res.status(201).json({ success: true, deal: dealResponse });
  } catch (error) {
    console.error('Error creando negocio:', error.body || error);
    return res.status(500).json({ success: false, message: 'Error creando oportunidad en HubSpot.' });
  }
});

// --- TICKETS ---
app.post('/api/tickets', verifySession, requireAdminTenantScope, async (req, res) => {
  const { subject, content, hs_ticket_priority, contactId } = req.body || {};

  try {
    const ticketResponse = await hubspotClient.crm.tickets.basicApi.create({
      properties: {
        hs_pipeline: '0',
        hs_pipeline_stage: '1',
        subject,
        content,
        hs_ticket_priority: hs_ticket_priority || 'HIGH',
      },
    });

    if (contactId) {
      await hubspotClient.apiRequest({
        method: 'PUT',
        path:
          `/crm/objects/2026-03/ticket/${encodeURIComponent(ticketResponse.id)}` +
          `/associations/default/contact/${encodeURIComponent(contactId)}`,
      });
    }

    return res.status(201).json({ success: true, ticket: ticketResponse });
  } catch (error) {
    console.error('Error creando ticket:', error.body || error);
    return res.status(500).json({ success: false, message: 'Error creando ticket en HubSpot.' });
  }
});

// ==========================================
// ENDPOINT: CURSOS
// ==========================================

// --- CURSOS: Cursos inscritos ---
app.get('/api/my-courses', verifySession, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  try {
    const contactId = req.user.contactId;
    const courseIds = new Set();
    let after;

    do {
      const query = new URLSearchParams({ limit: '100' });
      if (after !== undefined) {
        query.set('after', after);
      }

      const associationResponse = await hubspotClient.apiRequest({
        method: 'GET',
        path:
          `/crm/objects/2026-03/0-1/` +
          `${encodeURIComponent(contactId)}/associations/0-410` +
          `?${query.toString()}`,
      });

      const associationData = await associationResponse.json();
      if (!Array.isArray(associationData.results)) {
        throw new Error('Respuesta de asociaciones inválida.');
      }

      for (const association of associationData.results) {
        if (association.toObjectId == null) {
          throw new Error('Asociación sin identificador de curso.');
        }
        courseIds.add(String(association.toObjectId));
      }

      const nextAfter = associationData.paging?.next?.after;
      after = nextAfter === undefined || nextAfter === null ? undefined : String(nextAfter);
    } while (after !== undefined);

    if (courseIds.size === 0) {
      return res.status(200).json({
        success: true,
        courses: [],
      });
    }

    const ids = [...courseIds];
    const courses = [];

    for (let index = 0; index < ids.length; index += 100) {
      const batch = ids.slice(index, index + 100);

      const courseResponse = await hubspotClient.apiRequest({
        method: 'POST',
        path: '/crm/objects/2026-03/courses/batch/read',
        body: {
          properties: [
            'hs_course_name',
            'hs_course_id',
            'hs_course_description',
          ],
          inputs: batch.map((id) => ({ id })),
        },
      });

      const courseData = await courseResponse.json();

      if (
        !Array.isArray(courseData.results) ||
        courseData.errors?.length ||
        (courseData.status && courseData.status !== 'COMPLETE') ||
        courseData.results.length !== batch.length
      ) {
        throw new Error('No se pudieron recuperar todos los cursos.');
      }

      for (const course of courseData.results) {
        courses.push({
          id: String(course.id),
          name: course.properties?.hs_course_name || '',
          code: course.properties?.hs_course_id || '',
          description: course.properties?.hs_course_description || '',
        });
      }
    }

    return res.status(200).json({
      success: true,
      courses,
    });
  } catch (error) {
    console.error('Error consultando cursos del alumno:', {
      status: error.statusCode ?? error.code ?? 'UNKNOWN',
    });

    return res.status(502).json({
      success: false,
      message: 'No se pudieron consultar tus cursos.',
    });
  }
});
// ==========================================
// ENDPOINT: WEBHOOKS
// ==========================================

// --- WEBHOOKS: Recibir actualizaciones desde HubSpot ---
app.post('/api/webhooks/hubspot', (req, res) => {
  const hubspotSecret = process.env.HUBSPOT_WEBHOOK_SECRET;
  const signature = req.header('x-hubspot-signature-v3') || req.header('x-hubspot-signature');

  if (hubspotSecret && signature) {
    const rawBody = JSON.stringify(req.body || {});
    const expected = crypto
      .createHmac('sha256', hubspotSecret)
      .update(rawBody)
      .digest('hex');
    const sigBuf = Buffer.from(signature, 'utf8');
    const expBuf = Buffer.from(expected, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return res.status(401).send('INVALID_SIGNATURE');
    }
  }

  const events = Array.isArray(req.body) ? req.body : [];
  events.forEach((event) => {
    console.log(`Evento de HubSpot recibido [${event.subscriptionType}]:`, event);
  });

  res.status(200).send('EVENT_RECEIVED');
});

// =======================================================
// NEWSLETTERS & NOTICIAS RSS
// =======================================================
function escapeXml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function stripHtml(html = '') {
  return String(html).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function buildRssXml({ title, link, description, rows, detailPage, idField }) {
  const itemsXml = rows
    .filter((row) => {
      const est = String(row.estado || row.status || (row.publicado === false ? 'borrador' : 'publicado')).toLowerCase();
      return est !== 'borrador' && est !== 'archivado';
    })
    .map((row) => {
      const slugOrId = encodeURIComponent(row.slug || row[idField] || row.id || '');
      const itemLink = `https://boardroom-business.school/${detailPage}?slug=${slugOrId}`;
      const rawDate = row.fecha_publicacion || row.created_at;
      const pubDate = rawDate && !Number.isNaN(new Date(rawDate).getTime())
        ? new Date(rawDate).toUTCString()
        : new Date().toUTCString();
      const summary = row.resumen || row.subtitulo || stripHtml(row.contenido || row.cuerpo || '').slice(0, 240);

      return `
    <item>
      <title>${escapeXml(row.titulo || 'Sin título')}</title>
      <link>${escapeXml(itemLink)}</link>
      <guid isPermaLink="false">${escapeXml(String(row[idField] || row.id || itemLink))}</guid>
      <pubDate>${escapeXml(pubDate)}</pubDate>
      ${row.categoria ? `<category>${escapeXml(row.categoria)}</category>` : ''}
      <description><![CDATA[${summary}]]></description>
    </item>`;
    })
    .join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${escapeXml(title)}</title>
    <link>${escapeXml(link)}</link>
    <description>${escapeXml(description)}</description>
    <language>es-mx</language>
    ${itemsXml}
  </channel>
</rss>`;
}

app.get('/api/noticias/rss', async (_req, res) => {
  try {
    const { rows } = await withTenantTransaction(
      pool,
      { isMatrixAdmin: false, failClosed: true },
      async (client) =>
        client.query(`
          SELECT *
          FROM public.noticias
          WHERE status = 'published'
          ORDER BY published_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
          LIMIT 50
        `)
    );

    const xml = buildRssXml({
      title: 'Noticias — Boardroom Business School',
      link: 'https://boardroom-business.school/noticias.html',
      description: 'Noticias, anuncios y actualidad directiva de Boardroom Business School.',
      rows,
      detailPage: 'noticia-detalle.html',
      idField: 'id',
    });

    res.set('Content-Type', 'application/rss+xml; charset=utf-8');
    res.send(xml);
  } catch (err) {
    console.error('Error generando RSS de noticias:', err);
    res.status(500).send('Error generando RSS de noticias');
  }
});

app.get('/api/newsletters/rss', async (_req, res) => {
  try {
    const { rows } = await withTenantTransaction(
      pool,
      { isMatrixAdmin: false, failClosed: true },
      async (client) =>
        client.query(`
          SELECT *
          FROM public.newsletters
          WHERE status = 'published'
          ORDER BY published_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
          LIMIT 50
        `)
    );

    const xml = buildRssXml({
      title: 'Newsletters — Boardroom Business School',
      link: 'https://boardroom-business.school/newsletters.html',
      description: 'Ediciones editoriales, insights directivos y newsletters de Boardroom Business School.',
      rows,
      detailPage: 'newsletter-detalle.html',
      idField: 'id',
    });

    res.set('Content-Type', 'application/rss+xml; charset=utf-8');
    res.send(xml);
  } catch (err) {
    console.error('Error generando RSS de newsletters:', err);
    res.status(500).send('Error generando RSS de newsletters');
  }
});

const createFranquiciasRouter = tryRequire('./src/routes/franquicias.routes');
if (typeof createFranquiciasRouter === 'function') {
  app.use('/api/franquicias', createFranquiciasRouter(pool));
}

const createAtribucionRouter = tryRequire('./src/routes/atribucion.routes');
if (typeof createAtribucionRouter === 'function') {
  app.use('/', createAtribucionRouter(pool, { jwtSecret: JWT_SECRET }));
}

// ==========================================
// ENDPOINT: ADD CONTACTO MANUAL DESDE ADMINISTRACION
// ==========================================

async function upsertContactoHubSpotDesdePersona(persona) {
  const cleanEmail = String(persona.email || '').trim().toLowerCase();
  if (!cleanEmail) return { synced: false, reason: 'missing_email' };

  const searchRes = await hubspotClient.apiRequest({
    method: 'POST',
    path: '/crm/objects/2026-03/contacts/search',
    body: {
      filterGroups: [
        {
          filters: [{ propertyName: 'email', operator: 'EQ', value: cleanEmail }],
        },
      ],
      properties: ['email', 'password_hash'],
      limit: 1,
    },
  });

  const searchJson = await searchRes.json();
  const existing = searchJson.results?.[0];

  const properties = {
    email: cleanEmail,
    ...(persona.firstname && { firstname: persona.firstname.trim() }),
    ...(persona.lastname && { lastname: persona.lastname.trim() }),
    ...(persona.phone && { phone: persona.phone.trim() }),
    ...(persona.jobtitle && { jobtitle: persona.jobtitle.trim() }),
    ...(persona.company && { company: persona.company.trim() }),
    ...(persona.user_role && { user_role: persona.user_role.trim() }),
  };

  if (existing) {
    await hubspotClient.apiRequest({
      method: 'PATCH',
      path: `/crm/objects/2026-03/contacts/${encodeURIComponent(existing.id)}`,
      body: { properties },
    });
    return { synced: true, hubspotContactId: String(existing.id), mode: 'updated' };
  }

  const createRes = await hubspotClient.apiRequest({
    method: 'POST',
    path: '/crm/objects/2026-03/contacts',
    body: { properties, associations: [] },
  });
  const createdJson = await createRes.json();
  return { synced: true, hubspotContactId: String(createdJson.id), mode: 'created' };
}

function requireAdminUsuariosModule(req, res, next) {
  const u = req.user || {};
  const rol = String(u.user_role || u.rol || '').toLowerCase();
  const canMod = Boolean(u.modules?.admin_usuarios?.can_access);
  const esGlobalAdmin = u.es_alcance_global === true && u.is_staff === true;

  if (!esGlobalAdmin && !canMod && !['superadmin', 'admin'].includes(rol)) {
    return res.status(403).json({ ok: false, error: 'Sin permiso en admin_usuarios.' });
  }
  return next();
}

app.post(
  '/api/admin/personas',
  verifySession,
  requireAdminTenantScope,
  requireAdminUsuariosModule,
  async (req, res) => {
    const {
      email,
      firstname,
      lastname,
      phone,
      jobtitle,
      company,
      user_role = 'Cliente',
      franquicia_id,
    } = req.body || {};

    if (!email || !String(email).trim()) {
      return res.status(400).json({ ok: false, error: 'El correo es obligatorio.' });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const targetFranquiciaId = req.tenantScope?.global
      ? (franquicia_id || null)
      : req.tenantScope?.franquicia_id;

    try {
      const persona = await withTenantTransaction(
        pool,
        {
          isMatrixAdmin: Boolean(req.tenantScope?.global),
          franquiciaId: targetFranquiciaId,
          failClosed: true,
        },
        async (client) => {
          const { rows } = await client.query(
            `INSERT INTO public.personas
               (email, nombres, apellidos, telefono, puesto, empresa, franquicia_id, estatus)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'activo')
             RETURNING *`,
            [
              cleanEmail,
              firstname || '',
              lastname || '',
              phone || null,
              jobtitle || null,
              company || null,
              targetFranquiciaId,
            ]
          );
          return rows[0];
        }
      );

      let hsResult = { synced: false, hubspotContactId: null };
      try {
        hsResult = await upsertContactoHubSpotDesdePersona({
          email: cleanEmail,
          firstname,
          lastname,
          phone,
          jobtitle,
          company,
          user_role,
        });

        if (hsResult.hubspotContactId) {
          await pool.query(
            `UPDATE public.personas
             SET hubspot_contact_id = $1, updated_at = NOW()
             WHERE persona_id = $2`,
            [hsResult.hubspotContactId, persona.persona_id]
          );
          persona.hubspot_contact_id = hsResult.hubspotContactId;
        }
      } catch (hsErr) {
        console.warn('Persona guardada en BD pero falló sync HubSpot:', hsErr.message);
      }

      return res.status(201).json({
        ok: true,
        persona,
        hubspot: hsResult,
      });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ ok: false, error: 'Ya existe una persona con ese correo.' });
      }
      console.error('Error en POST /api/admin/personas:', err);
      return res.status(500).json({ ok: false, error: 'No se pudo registrar la persona.' });
    }
  }
);



// =======================================================
// RUTAS DE GESTIÓN ESCOLAR (POSTGRESQL + X-API-KEY + GUARD)
// =======================================================
const apiKeyAuth = require('./src/middleware/apiKey');

const menusRoutesModule = require('./src/routes/menus.routes');
const menusRoutes =
  typeof menusRoutesModule.createMenusRouter === 'function'
    ? menusRoutesModule.createMenusRouter(pool, { parseAdminModules })
    : menusRoutesModule;
app.use('/api/menus', menusRoutes);

const noticiasRoutes = require('./src/routes/noticias.routes')(pool);
app.use('/api/noticias', noticiasRoutes);

const academicoRoutes = require('./src/routes/academico.routes')(pool);
app.use('/api/academico', apiKeyAuth, enforceTenantIsolation, academicoRoutes);

const alianzasRoutes = require('./src/routes/alianzas.routes')(pool);
app.use('/api/alianzas', apiKeyAuth, enforceTenantIsolation, alianzasRoutes);

const expedienteRoutes = require('./src/routes/expediente.routes')(pool);
app.use('/api/expediente', apiKeyAuth, enforceTenantIsolation, expedienteRoutes);

const finanzasRoutes = require('./src/routes/finanzas.routes')(pool);
app.use('/api/finanzas', apiKeyAuth, enforceTenantIsolation, finanzasRoutes);

const hubspotRoutes = require('./src/routes/hubspot.routes')(pool);
app.use('/api/hubspot', apiKeyAuth, enforceTenantIsolation, hubspotRoutes);

const clasesRoutes = require('./src/routes/clases.routes')(pool);
app.use('/api/clases', apiKeyAuth, enforceTenantIsolation, clasesRoutes);

const archivosRoutes = require('./src/routes/archivos.routes')(pool);
app.use('/api/archivos', apiKeyAuth, enforceTenantIsolation, archivosRoutes);

const evaluacionRoutes = require('./src/routes/evaluacion.routes')(pool);
app.use('/api/evaluacion', apiKeyAuth, enforceTenantIsolation, evaluacionRoutes);

const cierreRoutes = require('./src/routes/cierre.routes')(pool);
app.use('/api/cierre', apiKeyAuth, enforceTenantIsolation, cierreRoutes);

const constanciasRoutes = require('./src/routes/constancias.routes')(pool);
app.use('/api/constancias', apiKeyAuth, enforceTenantIsolation, constanciasRoutes);

const personasRoutes = require('./src/routes/personas.routes')(pool);

const publicPersonasRouter = express.Router();
publicPersonasRouter.get('/catalogo-inscripcion', (req, res, next) => {
  req.url = '/catalogo-inscripcion';
  return personasRoutes(req, res, next);
});
publicPersonasRouter.post('/registro-alumno-db', publicAdmissionLimiter, (req, res, next) => {
  req.url = '/registro-alumno-db';
  return personasRoutes(req, res, next);
});
app.use('/api/personas', publicPersonasRouter);
app.use('/api/personas', apiKeyAuth, enforceTenantIsolation, personasRoutes);

const operacionCeRoutes = require('./src/routes/operacion_ce.routes')(pool);
app.use('/api/operacion-ce', apiKeyAuth, enforceTenantIsolation, operacionCeRoutes);

const usuariosCeRoutes = require('./src/routes/usuarios.routes')(pool);
app.use('/api/usuarios', apiKeyAuth, enforceTenantIsolation, usuariosCeRoutes);

const avisosRoutes = require('./src/routes/avisos.routes')(pool);
app.use('/api/avisos', apiKeyAuth, enforceTenantIsolation, avisosRoutes);

const titulacionRoutes = require('./src/routes/titulacion.routes')(pool);
app.use('/api/titulacion', apiKeyAuth, enforceTenantIsolation, titulacionRoutes);

const cursosDiplomadosRoutes = createCursosDiplomadosRouter(pool);

const publicCursosDiplomadosRouter = express.Router();
publicCursosDiplomadosRouter.post('/inscripciones', publicAdmissionLimiter, (req, res, next) => {
  req.url = '/inscripciones';
  return cursosDiplomadosRoutes(req, res, next);
});
app.use('/api/cursos-diplomados', publicCursosDiplomadosRouter);
app.use('/api/cursos-diplomados', apiKeyAuth, enforceTenantIsolation, cursosDiplomadosRoutes);

const cohortesRoutes = require('./src/routes/cohortes.routes')(pool);
app.use('/api/cohortes', apiKeyAuth, enforceTenantIsolation, cohortesRoutes);

const newslettersRoutes = require('./src/routes/newsletters.routes')(pool);
app.use('/api/newsletters', newslettersRoutes);

const registroAlumnoRoutes = require('./src/routes/registroAlumno')(pool);
app.use('/api', publicAdmissionLimiter, registroAlumnoRoutes);

const alianzaCodigosRoutes = require('./src/routes/alianzaCodigos.routes')(pool);
app.use('/api/alianza-codigos', apiKeyAuth, enforceTenantIsolation, alianzaCodigosRoutes);

const alumnoRoutes = require('./src/routes/alumno.routes')(pool);
app.use('/api/alumno', alumnoRoutes);

const catalogosRouter = require('./src/catalogos/routes');
app.set('pool', pool);

app.use('/api/catalogos', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    return res.status(405).json({
      ok: false,
      error: 'Usa /api/admin/catalogos para operaciones de escritura.',
    });
  }
  return catalogosRouter(req, res, next);
});

function requireCatalogosAdmin(req, res, next) {
  const user = req.user || {};
  const role = String(user.user_role || user.rol || user.role || '').toLowerCase();
  const mod = user.modules?.admin_catalogos;
  const hasModuleAccess = Boolean(mod && mod.can_access === true && mod.mode && mod.mode !== 'none');

  const autorizado =
    (user.es_alcance_global === true && user.is_staff === true) ||
    ['superadmin', 'admin', 'matriz', 'direccion_general'].includes(role) ||
    hasModuleAccess;

  if (!autorizado) {
    return res.status(403).json({
      ok: false,
      error: 'Acceso denegado: se requiere rol Admin/SuperAdmin, alcance global o permiso en admin_catalogos.',
    });
  }
  return next();
}

app.use(
  '/api/admin/catalogos',
  verifySession,
  requireCatalogosAdmin,
  catalogosRouter
);

app.locals.requireAdminTenantScope = requireAdminTenantScope;

// REGLA DE ORO DE RENDER: Las rutas estáticas SIEMPRE van al final para evitar el error 405
app.use(express.static(path.join(__dirname, 'public')));

// Manejo centralizado de errores CORS, JSON o inesperados
app.use((err, _req, res, _next) => {
  if (err && err.message === 'Origen no permitido por CORS') {
    return res.status(403).json({ ok: false, error: err.message });
  }
  if (err?.type === 'entity.parse.failed') {
    return res.status(400).json({ ok: false, error: 'JSON inválido en el cuerpo de la petición' });
  }
  console.error('Error no controlado en server:', err);
  return res.status(500).json({ ok: false, error: 'Error interno del servidor' });
});

setInterval(() => {
  alianzaService.procesarColaPendientes(20).catch((err) => {
    console.warn('Reintento periódico de cola de alianza:', err.message);
  });
}, 60 * 1000).unref();

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Backend API escuchando en puerto ${PORT}`);
  verifyPoolRoleCapabilities();
});

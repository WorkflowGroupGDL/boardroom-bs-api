require('dotenv').config();
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const hubspot = require('@hubspot/api-client');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { Resend } = require('resend');
const verifySession = require('./verifySession');
const { createAlianzaCodigosService } = require('./src/services/alianzaCodigos.service');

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

const allowedOrigins = new Set([
  'https://boardroom-business.school',
  'https://www.boardroom-business.school',
  'http://localhost:3000',
  'http://localhost:5500',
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
app.get('/api/catalogos-registro', async (_req, res) => {
  try {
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

    const [planesRes, ciclosRes] = await Promise.all([
      pool.query(planesQuery),
      pool.query(ciclosQuery),
    ]);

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

    return res.status(200).json({
      success: true,
      message: 'Inicio de sesión exitoso.',
      token,
      user: {
        id: contactId,
        email: cleanEmail,
        firstname: contact.properties?.firstname || '',
        lastname: contact.properties?.lastname || '',
        user_role: userRole,
        is_staff: isStaff,
        usuario_id: adminRow?.usuario_id || null,
        persona_id: adminRow?.persona_id || null,
        rol_id: rolId,
        franquicia_id: franquiciaId,
        es_alcance_global: esAlcanceGlobal,
        nombre_mostrar: adminRow?.nombre_mostrar || '',
        departamento: adminRow?.departamento || '',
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
    };

    if (!adminState.usuario_id) {
      const cleanEmail = String(props.email || req.user.email || '').trim().toLowerCase();
      const { rows } = await pool.query(
        `SELECT
           ua.usuario_id,
           ua.persona_id,
           ua.rol_id,
           ua.franquicia_id,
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
        adminState = {
          is_staff: true,
          usuario_id: row.usuario_id,
          persona_id: row.persona_id,
          rol_id: row.rol_id ?? null,
          franquicia_id: esGlobal ? null : (row.franquicia_id || null),
          es_alcance_global: esGlobal,
          user_role: row.rol_codigo || row.rol_nombre || adminState.user_role,
        };
      }
    }

    const franquiciaFinal = adminState.es_alcance_global ? null : adminState.franquicia_id;

    return res.status(200).json({
      success: true,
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
        user_role: adminState.user_role,
        is_staff: adminState.is_staff,
        usuario_id: adminState.usuario_id,
        persona_id: adminState.persona_id,
        rol_id: adminState.rol_id,
        franquicia_id: franquiciaFinal,
        es_alcance_global: adminState.es_alcance_global,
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


// --- EMPRESAS ---
app.post('/api/companies', async (req, res) => {
  const { name, domain } = req.body || {};

  try {
    const apiResponse = await hubspotClient.apiRequest({
      method: 'POST',
      path: '/crm/objects/2026-03/companies',
      body: {
        properties: { name, domain },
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

// --- NEGOCIOS (DEALS) ---
app.post('/api/deals', async (req, res) => {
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
app.post('/api/tickets', async (req, res) => {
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

// --- WEBHOOKS: Recibir actualizaciones desde HubSpot ---
app.post('/api/webhooks/hubspot', (req, res) => {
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
    const { rows } = await pool.query(`
      SELECT *
      FROM public.noticias
      WHERE status = 'published'
      ORDER BY published_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
      LIMIT 50
    `);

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
    const { rows } = await pool.query(`
      SELECT *
      FROM public.newsletters
      WHERE status = 'published'
      ORDER BY published_at DESC NULLS LAST, created_at DESC NULLS LAST, id DESC
      LIMIT 50
    `);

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

// =======================================================
// MULTI TENANT SESSIONS & GUARDS
// =======================================================
tryRequire('./src/middleware/tenantContext');
tryRequire('./src/middleware/tenantGuards');
const { createTenantAuthMiddleware } = require('./src/middleware/tenantAuth');
const createCursosDiplomadosRouter = require('./src/routes/cursos_diplomados.routes');

if (typeof createTenantAuthMiddleware === 'function') {
  app.use(
    '/api',
    createTenantAuthMiddleware(pool, {
      allowUnauthenticated: true,
      allowMasterKeyFallback: false,
    })
  );
}

function requireAdminTenantScope(req, res, next) {
  const user = req.user;
  if (!user || !user.is_staff) {
    return res.status(403).json({ ok: false, error: 'Acceso administrativo requerido' });
  }
  if (user.es_alcance_global) {
    req.tenantScope = { global: true, franquicia_id: null };
    return next();
  }
  if (!user.franquicia_id) {
    return res.status(403).json({ ok: false, error: 'Usuario sin franquicia asignada' });
  }
  req.tenantScope = { global: false, franquicia_id: user.franquicia_id };
  return next();
}

const createFranquiciasRouter = tryRequire('./src/routes/franquicias.routes');
if (typeof createFranquiciasRouter === 'function') {
  app.use('/api/franquicias', createFranquiciasRouter(pool));
}

const createAtribucionRouter = tryRequire('./src/routes/atribucion.routes');
if (typeof createAtribucionRouter === 'function') {
  app.use('/', createAtribucionRouter(pool, { jwtSecret: JWT_SECRET }));
}

// =======================================================
// RUTAS DE GESTIÓN ESCOLAR (POSTGRESQL + X-API-KEY)
// =======================================================
const apiKeyAuth = require('./src/middleware/apiKey');

const menusRoutes = require('./src/routes/menus.routes');
app.use('/api/menus', menusRoutes);

const noticiasRoutes = require('./src/routes/noticias.routes')(pool);
app.use('/api/noticias', noticiasRoutes);

const academicoRoutes = require('./src/routes/academico.routes')(pool);
app.use('/api/academico', apiKeyAuth, academicoRoutes);

const alianzasRoutes = require('./src/routes/alianzas.routes')(pool);
app.use('/api/alianzas', apiKeyAuth, alianzasRoutes);

const expedienteRoutes = require('./src/routes/expediente.routes')(pool);
app.use('/api/expediente', apiKeyAuth, expedienteRoutes);

const finanzasRoutes = require('./src/routes/finanzas.routes')(pool);
app.use('/api/finanzas', apiKeyAuth, finanzasRoutes);

const hubspotRoutes = require('./src/routes/hubspot.routes')(pool);
app.use('/api/hubspot', apiKeyAuth, hubspotRoutes);

const clasesRoutes = require('./src/routes/clases.routes')(pool);
app.use('/api/clases', apiKeyAuth, clasesRoutes);

const archivosRoutes = require('./src/routes/archivos.routes')(pool);
app.use('/api/archivos', apiKeyAuth, archivosRoutes);

const evaluacionRoutes = require('./src/routes/evaluacion.routes')(pool);
app.use('/api/evaluacion', apiKeyAuth, evaluacionRoutes);

const cierreRoutes = require('./src/routes/cierre.routes')(pool);
app.use('/api/cierre', apiKeyAuth, cierreRoutes);

const constanciasRoutes = require('./src/routes/constancias.routes')(pool);
app.use('/api/constancias', apiKeyAuth, constanciasRoutes);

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
app.use('/api/personas', apiKeyAuth, personasRoutes);

const operacionCeRoutes = require('./src/routes/operacion_ce.routes')(pool);
app.use('/api/operacion-ce', apiKeyAuth, operacionCeRoutes);

const usuariosCeRoutes = require('./src/routes/usuarios.routes')(pool);
app.use('/api/usuarios', apiKeyAuth, usuariosCeRoutes);

const avisosRoutes = require('./src/routes/avisos.routes')(pool);
app.use('/api/avisos', apiKeyAuth, avisosRoutes);

const titulacionRoutes = require('./src/routes/titulacion.routes')(pool);
app.use('/api/titulacion', apiKeyAuth, titulacionRoutes);

const cursosDiplomadosRoutes = createCursosDiplomadosRouter(pool);

const publicCursosDiplomadosRouter = express.Router();
publicCursosDiplomadosRouter.post('/inscripciones', publicAdmissionLimiter, (req, res, next) => {
  req.url = '/inscripciones';
  return cursosDiplomadosRoutes(req, res, next);
});
app.use('/api/cursos-diplomados', publicCursosDiplomadosRouter);
app.use('/api/cursos-diplomados', apiKeyAuth, cursosDiplomadosRoutes);

const cohortesRoutes = require('./src/routes/cohortes.routes')(pool);
app.use('/api/cohortes', apiKeyAuth, cohortesRoutes);

const newslettersRoutes = require('./src/routes/newsletters.routes')(pool);
app.use('/api/newsletters', newslettersRoutes);

const registroAlumnoRoutes = require('./src/routes/registroAlumno')(pool);
app.use('/api', publicAdmissionLimiter, registroAlumnoRoutes);

const alianzaCodigosRoutes = require('./src/routes/alianzaCodigos.routes')(pool);
app.use('/api/alianza-codigos', apiKeyAuth, alianzaCodigosRoutes);

const catalogosRouter = require('./src/catalogos/routes');

app.set('pool', pool);

function authCatalogosEscritura(req, res, next) {
  let user = req.user || null;

  if (!user) {
    const authHeader = String(req.headers.authorization || '');
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match) {
      try {
        const decoded = jwt.verify(match[1].trim(), JWT_SECRET);
        if (decoded && typeof decoded === 'object' && (!decoded.purpose || decoded.purpose === 'session')) {
          user = decoded;
          req.user = decoded;
        }
      } catch (err) {
        console.warn('[catalogos-auth] JWT inválido o expirado:', err.message);
      }
    }
  }

  const role = String(
    user?.user_role ||
    user?.rol ||
    user?.role ||
    ''
  ).toLowerCase();

  if (user && (user.es_alcance_global === true || ['superadmin', 'admin'].includes(role))) {
    return next();
  }

  return apiKeyAuth(req, res, next);
}


  const role = String(
    user?.user_role ||
    user?.rol ||
    user?.role ||
    ''
  ).toLowerCase();

  if (user && ['superadmin', 'admin'].includes(role)) {
    return next();
  }

  return apiKeyAuth(req, res, next);
}

app.use(
  '/api/catalogos',
  (req, res, next) => {
    console.log('[catalogos-hit]', req.method, req.originalUrl);
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      return next();
    }
    return authCatalogosEscritura(req, res, next);
  },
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
app.listen(PORT, () => console.log(`Backend API escuchando en puerto ${PORT}`));

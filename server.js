require('dotenv').config();
const express = require('express');
const cors = require('cors');
const hubspot = require('@hubspot/api-client');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const path = require('path');
const { Pool } = require('pg');
const { Resend } = require('resend');
const verifySession = require('./verifySession');

const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

const app = express();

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

// Habilitar CORS incluyendo x-api-key para peticiones cross-origin
app.use(cors({
  origin: '*', // O especifica ['http://localhost:3000', 'https://tu-frontend.com']
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'x-api-key'],
}));

app.use(express.json());

const JWT_SECRET = process.env.JWT_SECRET || 'boardroom_secret_key_2026';
const hubspotClient = new hubspot.Client({
  accessToken: process.env.HUBSPOT_ACCESS_TOKEN || process.env.HUBSPOT_TOKEN,
});

// Endpoint de prueba / healthcheck
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', message: 'API de Boardroom Business School activa' });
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

app.post('/api/utm/clear', (req, res) => {
  return res.status(200).json({
    valid: false,
    utm_source: null,
    utmToken: null,
  });
});

// =======================================================
// API DE USUARIOS DE LA PÁGINA WEB (HUBSPOT)
// =======================================================

// --- API REGISTRO ---
app.post('/api/register', async (req, res) => {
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
  } = req.body;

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
    const existingContact = searchResponse.results[0];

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
});

// ==========================================
// ENDPOINT: GET /api/catalogos-registro
// Devuelve planes de estudio y ciclos escolares desde PostgreSQL
// ==========================================
app.get('/api/catalogos-registro', async (req, res) => {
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
      pool.query(ciclosQuery)
    ]);

    const planes = planesRes.rows.map((p) => ({
      plan_id: p.plan_id,
      clave_plan: p.clave_plan || p.codigo_plan || p.clave || '',
      nombre_plan: p.nombre_plan || p.nombre || p.titulo || `Plan #${p.plan_id}`
    }));

    return res.status(200).json({
      ok: true,
      planes,
      ciclos: ciclosRes.rows
    });
  } catch (error) {
    console.error('Error en GET /api/catalogos-registro:', error);
    return res.status(500).json({
      ok: false,
      error: 'Error al obtener los catálogos de planes y ciclos escolares.'
    });
  }
});

// ==========================================
// VALIDACIÓN DENTRO DE: POST /api/registro-alumno-db
// Coloca este bloque antes de tu INSERT en inscripciones_programa
// ==========================================
const planId = Number(req.body.plan_id);
const cicloIngresoId = Number(req.body.ciclo_ingreso_id);

if (
  !Number.isInteger(planId) ||
  planId <= 0 ||
  !Number.isInteger(cicloIngresoId) ||
  cicloIngresoId <= 0
) {
  return res.status(400).json({
    ok: false,
    error: 'Debes seleccionar un programa y un ciclo de ingreso válidos.'
  });
}

const [planExiste, cicloExiste] = await Promise.all([
  pool.query('SELECT plan_id FROM public.planes_estudio WHERE plan_id = $1', [planId]),
  pool.query('SELECT ciclo_id FROM public.ciclos_escolares WHERE ciclo_id = $1', [cicloIngresoId])
]);

if (planExiste.rowCount === 0) {
  return res.status(400).json({
    ok: false,
    error: `El plan_id ${planId} no existe en planes_estudio.`
  });
}

if (cicloExiste.rowCount === 0) {
  return res.status(400).json({
    ok: false,
    error: `El ciclo_ingreso_id ${cicloIngresoId} no existe en ciclos_escolares.`
  });
}

// --- API RECUPERACIÓN DE CONTRASEÑA - PASO 1 ---
app.post('/api/forgot-password', async (req, res) => {
  const { email } = req.body;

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
    const contact = searchResponse.results[0];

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
  const { resetToken, newPassword } = req.body;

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
app.post('/api/change-password', async (req, res) => {
  const { currentPassword, newPassword, email } = req.body;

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
    let contactId = null;
    let cleanEmail = null;

    // 1. Intentar obtener identidad desde el token de sesión (Bearer)
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const sessionToken = authHeader.slice(7).trim();
      const decoded = jwt.verify(sessionToken, JWT_SECRET);

      if (decoded && typeof decoded === 'object') {
        if (typeof decoded.contactId === 'string' && decoded.contactId.trim()) {
          contactId = decoded.contactId.trim();
        }
        if (typeof decoded.email === 'string' && decoded.email.trim()) {
          cleanEmail = decoded.email.trim().toLowerCase();
        }
      }
    }

    // 2. Respaldo por correo si no hay token de sesión (recomendable exigir siempre token)
    if (!contactId && typeof email === 'string' && email.trim()) {
      cleanEmail = email.trim().toLowerCase();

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
      const contact = searchResponse.results?.[0];

      if (!contact) {
        return res.status(404).json({
          success: false,
          message: 'No se encontró una cuenta asociada.',
        });
      }

      contactId = String(contact.id);
    }

    if (!contactId) {
      return res.status(401).json({
        success: false,
        message: 'Sesión no válida o correo no proporcionado.',
      });
    }

    // 3. Obtener password_hash actual del contacto en HubSpot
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

    // 4. Verificar contraseña actual
    const isCurrentValid = await bcrypt.compare(currentPassword, storedHash);
    if (!isCurrentValid) {
      return res.status(401).json({
        success: false,
        message: 'La contraseña actual es incorrecta.',
      });
    }

    // 5. Hashear y guardar la nueva contraseña en HubSpot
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
    if (
      error.name === 'TokenExpiredError' ||
      error.name === 'JsonWebTokenError' ||
      error.name === 'NotBeforeError'
    ) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="BoardroomSession", error="invalid_token"');
      return res.status(401).json({
        success: false,
        message: 'Tu sesión ha expirado o el token es inválido. Inicia sesión nuevamente.',
      });
    }

    console.error('Error en change-password:', {
      status: error.statusCode ?? error.code ?? 'UNKNOWN',
    });

    return res.status(500).json({
      success: false,
      message: 'Error interno al actualizar la contraseña en HubSpot.',
    });
  }
});

// --- API LOGIN ---
// --- API INICIO DE SESIÓN ---
app.post('/api/login', async (req, res) => {
  const { email, password } = req.body;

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

    // 1. Buscar contacto en HubSpot por correo incluyendo password_hash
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

    // Mensaje genérico para no revelar si el correo existe o no
    if (!contact || !storedHash || typeof storedHash !== 'string') {
      return res.status(401).json({
        success: false,
        message: 'Correo electrónico o contraseña incorrectos.',
      });
    }

    // 2. Verificar contraseña con bcrypt
    const isPasswordValid = await bcrypt.compare(password, storedHash);
    if (!isPasswordValid) {
      return res.status(401).json({
        success: false,
        message: 'Correo electrónico o contraseña incorrectos.',
      });
    }

    // 3. Generar JWT de sesión compatible con verifySession
    const userRole = contact.properties?.user_role || 'Cliente';

    const token = jwt.sign(
      {
        contactId: String(contact.id),
        id: String(contact.id),
        email: cleanEmail,
        user_role: userRole,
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
        id: String(contact.id),
        email: cleanEmail,
        firstname: contact.properties?.firstname || '',
        lastname: contact.properties?.lastname || '',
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
        user_role: props.user_role || '',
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

// --- API REGISTRO IN-HOUSE ---
app.post('/api/reginhouse', async (req, res) => {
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
  } = req.body;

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
    const existingContact = searchResponse.results[0];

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
});

// --- EMPRESAS ---
app.post('/api/companies', async (req, res) => {
  const { name, domain } = req.body;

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
  const { dealname, amount, pipeline, dealstage, contactId } = req.body;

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
  const { subject, content, hs_ticket_priority, contactId } = req.body;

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
// RUTAS DE GESTIÓN ESCOLAR (POSTGRESQL + X-API-KEY)
// =======================================================
const apiKeyAuth = require('./src/middleware/apiKey');

const menusRoutes = require('./src/routes/menus.routes');
app.use('/api/menus', menusRoutes);

const noticiasRoutes = require('./src/routes/noticias')(pool);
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

const registroAlumnoRoutes = require('./src/routes/registroAlumno')(pool);
app.use('/api', registroAlumnoRoutes);

// =======================================================
// API DE NEWSLETTERS PARA BOARDROOM (POSTGRESQL)
// =======================================================
const generarSlug = (texto) =>
  texto
    .toString()
    .toLowerCase()
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^\w\-]+/g, '')
    .replace(/\-\-+/g, '-');

app.get('/api/newsletters', async (req, res) => {
  try {
    const queryText =
      'SELECT id, slug, titulo, subtitulo, imagen_destacada_url, autor_nombre, es_exclusivo, status, published_at FROM newsletters WHERE status = $1 ORDER BY published_at DESC';
    const { rows } = await pool.query(queryText, ['publicado']);
    res.json(rows);
  } catch (err) {
    console.error('Error al leer de PostgreSQL:', err);
    res.status(500).json({ error: 'Error interno al leer los datos del servidor' });
  }
});

app.get('/api/newsletters/search', async (req, res) => {
  const query = req.query.q;

  if (!query) {
    return res.status(400).json({ error: 'Debes proporcionar un término de búsqueda en el parámetro ?q=' });
  }

  try {
    const sqlMatch = `%${query}%`;
    const queryText = `
      SELECT id, slug, titulo, subtitulo, status, published_at 
      FROM newsletters 
      WHERE (titulo ILIKE $1 OR contenido_html ILIKE $1 OR contenido_texto ILIKE $1)
      AND status = 'publicado'
    `;
    const { rows } = await pool.query(queryText, [sqlMatch]);

    res.json({
      busqueda: query,
      totalResultados: rows.length,
      resultados: rows,
    });
  } catch (err) {
    console.error('Error en la búsqueda de PostgreSQL:', err);
    res.status(500).json({ error: 'Error interno al realizar la búsqueda' });
  }
});

app.get('/api/newsletters/:slug', async (req, res) => {
  const blogSlug = req.params.slug;

  try {
    const queryText = 'SELECT * FROM newsletters WHERE slug = $1';
    const { rows } = await pool.query(queryText, [blogSlug]);

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Newsletter no encontrado' });
    }

    pool
      .query('UPDATE newsletters SET total_vistas_web = total_vistas_web + 1 WHERE slug = $1', [blogSlug])
      .catch((err) => console.error(err));

    res.json(rows[0]);
  } catch (err) {
    console.error('Error al obtener el newsletter de PostgreSQL:', err);
    res.status(500).json({ error: 'Error interno al buscar la publicación' });
  }
});

app.post('/api/newsletters', async (req, res) => {
  const { titulo, subtitulo, contenido_html, contenido_texto, imagen_destacada_url, autor_nombre, es_exclusivo } = req.body;

  if (!titulo || !contenido_html || !contenido_texto) {
    return res.status(400).json({ error: 'El título, contenido_html y contenido_texto son obligatorios.' });
  }

  try {
    const slug = generarSlug(titulo);
    const status = 'publicado';
    const published_at = new Date();

    const queryText = `
      INSERT INTO newsletters 
      (slug, titulo, subtitulo, contenido_html, contenido_texto, imagen_destacada_url, autor_nombre, es_exclusivo, status, published_at) 
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) 
      RETURNING *
    `;

    const values = [
      slug,
      titulo,
      subtitulo || null,
      contenido_html,
      contenido_texto,
      imagen_destacada_url || null,
      autor_nombre || 'Equipo Boardroom',
      es_exclusivo || false,
      status,
      published_at,
    ];

    const { rows } = await pool.query(queryText, values);
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error('Error al guardar en PostgreSQL:', err);
    if (err.code === '23505') {
      return res.status(400).json({ error: 'Ya existe una publicación con un título idéntico o muy similar.' });
    }
    res.status(500).json({ error: 'Error interno al intentar guardar la publicación.' });
  }
});

// REGLA DE ORO DE RENDER: Las rutas estáticas SIEMPRE van al final para evitar el error 405
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Backend API escuchando en puerto ${PORT}`));
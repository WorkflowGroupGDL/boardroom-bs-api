const express = require('express');
const bcrypt = require('bcrypt');
const {
  withTenantTransaction,
  assertValidUuid,
} = require('../middleware/tenantContext');
const { createResolverFranquiciaService } = require('../services/resolverFranquicia.service');
const {
  createAlianzaCodigosService,
  normalizarCodigoAlianza
} = require('../services/alianzaCodigos.service');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROLES_MATRICULABLES = new Set(['prospecto', 'aspirante', 'alumno', 'docente', 'administrativo', 'trabajador', 'asistente']);

function esUuid(val) {
  return UUID_REGEX.test(String(val || '').trim());
}

function parseEnteroPositivo(val) {
  if (val === null || val === undefined || String(val).trim() === '') return null;
  const n = Number(val);
  return Number.isInteger(n) && n > 0 ? n : null;
}

function limpiarTexto(val, maxLen = 255) {
  if (val === undefined || val === null) return null;
  const s = String(val).trim();
  if (!s) return null;
  return s.slice(0, maxLen);
}

function normalizarNumero(val, fallback = 0) {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  const num = Number(val);
  return Number.isFinite(num) ? num : fallback;
}

function normalizarBooleano(val, fallback = false) {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val === 1;
  const s = String(val).trim().toLowerCase();
  if (['true', '1', 'si', 'sí', 'yes'].includes(s)) return true;
  if (['false', '0', 'no'].includes(s)) return false;
  return fallback;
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

function generarMatricula(prefijo = 'BBS') {
  const anio = new Date().getFullYear();
  const rnd = Math.floor(10000 + Math.random() * 90000);
  return `${prefijo}-${anio}-${rnd}`;
}

async function obtenerCatalogoRoles(client) {
  const { rows } = await client.query(
    `SELECT codigo, es_matriculable, es_alumno_base
       FROM public.catalogo_roles
      WHERE activo = true`
  );
  return new Map(rows.map((r) => [String(r.codigo).toLowerCase(), r]));
}

function generarNumeroEmpleado(prefijo = 'DOC') {
  const anio = new Date().getFullYear();
  const rnd = Math.floor(1000 + Math.random() * 9000);
  return `${prefijo}-${anio}-${rnd}`;
}

function normalizarTipoPersona(valor) {
  if (valor === undefined || valor === null) return { ok: true, value: null };
  const limpio = String(valor).trim().toLowerCase();
  if (!limpio) return { ok: true, value: null };

  if (limpio === 'persona_fisica' || limpio === 'fisica' || limpio === 'física') {
    return { ok: true, value: 'persona_fisica' };
  }
  if (limpio === 'persona_moral' || limpio === 'moral') {
    return { ok: true, value: 'persona_moral' };
  }

  return {
    ok: false,
    error: "El campo tipo_persona debe ser 'persona_fisica' o 'persona_moral'."
  };
}

function validarRFC(rfc, tipoPersona) {
  const limpio = String(rfc || '').trim().toUpperCase();
  if (!limpio) return { ok: true, value: null };

  const regexMoral = /^[A-ZÑ&]{3}\d{6}[A-Z0-9]{3}$/;
  const regexFisica = /^[A-ZÑ&]{4}\d{6}[A-Z0-9]{3}$/;

  if (tipoPersona === 'persona_moral' && !regexMoral.test(limpio)) {
    return { ok: false, error: 'El RFC de persona moral debe tener 12 caracteres válidos.' };
  }
  if (tipoPersona === 'persona_fisica' && !regexFisica.test(limpio)) {
    return { ok: false, error: 'El RFC de persona física debe tener 13 caracteres válidos.' };
  }
  if (!tipoPersona && !regexMoral.test(limpio) && !regexFisica.test(limpio)) {
    return { ok: false, error: 'El RFC no tiene un formato válido (12 o 13 caracteres).' };
  }

  return { ok: true, value: limpio };
}

function extraerCodigoUnicoAlianza(body = {}) {
  const meta = body && typeof body.metadata === 'object' && body.metadata !== null
    ? body.metadata
    : {};

  const candidato =
    limpiarTexto(body.codigo_unico, 120) ||
    limpiarTexto(body.codigo_canje, 120) ||
    limpiarTexto(body.codigo_alianza, 120) ||
    limpiarTexto(body.codigo, 120) ||
    limpiarTexto(meta.codigo_unico, 120) ||
    limpiarTexto(meta.codigo_canje, 120) ||
    limpiarTexto(meta.codigo_alianza, 120) ||
    limpiarTexto(meta.codigo, 120);

  if (!candidato) return null;

  const norm = normalizarCodigoAlianza(candidato);
  return (norm || candidato).toUpperCase();
}

async function hsRequest(url, token, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });

  const rawText = await res.text();
  let data = null;
  try {
    data = rawText ? JSON.parse(rawText) : null;
  } catch {
    data = { raw: rawText };
  }

  return { ok: res.ok, status: res.status, data };
}

async function enviarAHubSpot({
  email,
  nombre,
  apellido,
  telefono,
  passwordHash,
  matricula,
  planId,
  generacion,
  inscripcionId,
  utmSource,
  codigoReferido,
  rfc,
  tipoPersona,
  curp,
  overwritePassword = false,
}) {
  const token = process.env.HUBSPOT_ACCESS_TOKEN || process.env.HUBSPOT_TOKEN;
  if (!token) {
    throw new Error('Falta HUBSPOT_ACCESS_TOKEN o HUBSPOT_TOKEN en variables de entorno');
  }

  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) {
    throw new Error('Email requerido para sincronizar con HubSpot');
  }

  const baseProperties = {
    email: cleanEmail,
    firstname: nombre || '',
    lastname: apellido || '',
    phone: telefono || '',
  };

  const extendedProperties = {
    ...(matricula ? { matricula_escolar: String(matricula) } : {}),
    ...(utmSource ? { utm_source: String(utmSource) } : {}),
    ...(codigoReferido ? { codigo_referido: String(codigoReferido) } : {}),
    ...(rfc ? { rfc: String(rfc).toUpperCase() } : {}),
    ...(tipoPersona ? { tipo_persona: String(tipoPersona) } : {}),
    ...(curp ? { curp: String(curp).toUpperCase() } : {}),
    ...(passwordHash ? { password_hash: String(passwordHash), military_status: 'Activo' } : {}),
  };

  const createRes = await hsRequest(
    'https://api.hubapi.com/crm/v3/objects/contacts',
    token,
    {
      method: 'POST',
      body: JSON.stringify({
        properties: { ...baseProperties, ...extendedProperties },
      }),
    }
  );

  if (createRes.ok) {
    return {
      contactId: String(createRes.data.id),
      dealId: null,
      stage: null,
      action: 'created',
      inscripcionId,
      planId,
      generacion,
    };
  }

  if (createRes.status === 409) {
    const searchRes = await hsRequest(
      'https://api.hubapi.com/crm/v3/objects/contacts/search',
      token,
      {
        method: 'POST',
        body: JSON.stringify({
          filterGroups: [
            {
              filters: [{ propertyName: 'email', operator: 'EQ', value: cleanEmail }],
            },
          ],
          properties: ['email', 'password_hash'],
          limit: 1,
        }),
      }
    );

    const existing = searchRes.data?.results?.[0];
    if (!existing?.id) {
      throw new Error(`HubSpot 409 sin contacto en search: ${JSON.stringify(searchRes.data)}`);
    }

    const contactId = String(existing.id);
    const patchProperties = { ...baseProperties, ...extendedProperties };

    if (passwordHash && existing.properties?.password_hash && !overwritePassword) {
      delete patchProperties.password_hash;
    }

    const patchRes = await hsRequest(
      `https://api.hubapi.com/crm/v3/objects/contacts/${encodeURIComponent(contactId)}`,
      token,
      {
        method: 'PATCH',
        body: JSON.stringify({ properties: patchProperties }),
      }
    );

    if (!patchRes.ok) {
      console.error('HubSpot PATCH falló con propiedades extendidas, reintentando base:', patchRes.status, patchRes.data);
      const patchBaseRes = await hsRequest(
        `https://api.hubapi.com/crm/v3/objects/contacts/${encodeURIComponent(contactId)}`,
        token,
        {
          method: 'PATCH',
          body: JSON.stringify({ properties: baseProperties }),
        }
      );
      if (!patchBaseRes.ok) {
        throw new Error(`HubSpot PATCH base falló: ${JSON.stringify(patchBaseRes.data)}`);
      }
    }

    return {
      contactId,
      dealId: null,
      stage: null,
      action: 'updated',
      inscripcionId,
      planId,
      generacion,
    };
  }

  if (createRes.status === 400) {
    console.error('HubSpot POST 400 con propiedades extendidas, reintentando con password_hash:', createRes.data);

    if (passwordHash) {
      const retryHashRes = await hsRequest(
        'https://api.hubapi.com/crm/v3/objects/contacts',
        token,
        {
          method: 'POST',
          body: JSON.stringify({
            properties: {
              ...baseProperties,
              password_hash: String(passwordHash),
              military_status: 'Activo',
            },
          }),
        }
      );

      if (retryHashRes.ok) {
        return {
          contactId: String(retryHashRes.data.id),
          dealId: null,
          stage: null,
          action: 'created_with_password_only',
          inscripcionId,
          planId,
          generacion,
        };
      }
    }

    const retryBaseRes = await hsRequest(
      'https://api.hubapi.com/crm/v3/objects/contacts',
      token,
      {
        method: 'POST',
        body: JSON.stringify({ properties: baseProperties }),
      }
    );

    if (retryBaseRes.ok) {
      return {
        contactId: String(retryBaseRes.data.id),
        dealId: null,
        stage: null,
        action: 'created_base_only',
        inscripcionId,
        planId,
        generacion,
      };
    }

    throw new Error(`HubSpot POST 400 fallback falló: ${JSON.stringify(retryBaseRes.data)}`);
  }

  throw new Error(`HubSpot POST ${createRes.status}: ${JSON.stringify(createRes.data)}`);
}

function createPersonasRouter(pool) {
  const router = express.Router();
  const alianzaService = createAlianzaCodigosService(pool);
  const { resolverFranquiciaDesdeRequest } = createResolverFranquiciaService();

  async function registrarBitacora(client, { accion, entidad, registroId, usuarioActor, detalle }) {
    try {
      await client.query(
        `INSERT INTO public.bitacora_auditoria_ce (
           modulo, accion, entidad, registro_id, usuario_actor, detalle_json
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [
          'personas',
          accion,
          entidad,
          registroId ? String(registroId) : null,
          limpiarTexto(usuarioActor, 140) || 'control_escolar',
          JSON.stringify(detalle || {})
        ]
      );
    } catch (_err) {
      // No bloquear la operación principal si la bitácora no está disponible
    }
  }

  async function resolverAliadoPorCodigo(client, codigoRaw) {
    const clean = limpiarTexto(codigoRaw, 120);
    if (!clean) return null;

    const norm = normalizarCodigoAlianza(clean) || clean;

    const res = await client.query(
      `SELECT aliado_id, nombre_aliado, codigo_referido, estatus
       FROM public.aliados_comerciales
       WHERE UPPER(codigo_referido) = UPPER($1)
          OR UPPER(codigo_referido) = UPPER($2)
       LIMIT 1`,
      [clean, norm]
    );

    if (res.rows.length) {
      const ali = res.rows[0];
      return {
        aliado_id: ali.aliado_id,
        nombre_aliado: ali.nombre_aliado,
        codigo_canonico: clean || ali.codigo_referido || norm,
        codigo_capturado: clean
      };
    }

    return {
      aliado_id: null,
      nombre_aliado: null,
      codigo_canonico: clean,
      codigo_capturado: clean
    };
  }

  async function upsertAlianzaCodigo(client, {
    codigo,
    estado = 'canjeado',
    escalonAplicado = null,
    grupoTamano = 1,
    programaCodigo = null,
    cohorteCodigo = null,
    inscripcionRefOpaco = null
  }) {
    const cod = limpiarTexto(codigo, 120);
    if (!cod) return null;

    const { rows } = await client.query(
      `INSERT INTO public.alianza_codigos (
         codigo, estado, escalon_aplicado, grupo_tamano, programa_codigo,
         cohorte_codigo, inscripcion_ref_opaco, canjeado_en, updated_at
       )
       VALUES ($1, $2, $3::numeric, $4::int, $5, $6, $7, NOW(), NOW())
       ON CONFLICT (codigo) DO UPDATE
       SET estado = COALESCE(EXCLUDED.estado, public.alianza_codigos.estado),
           escalon_aplicado = COALESCE(EXCLUDED.escalon_aplicado, public.alianza_codigos.escalon_aplicado),
           grupo_tamano = COALESCE(EXCLUDED.grupo_tamano, public.alianza_codigos.grupo_tamano),
           programa_codigo = COALESCE(EXCLUDED.programa_codigo, public.alianza_codigos.programa_codigo),
           cohorte_codigo = COALESCE(EXCLUDED.cohorte_codigo, public.alianza_codigos.cohorte_codigo),
           inscripcion_ref_opaco = COALESCE(EXCLUDED.inscripcion_ref_opaco, public.alianza_codigos.inscripcion_ref_opaco),
           canjeado_en = COALESCE(public.alianza_codigos.canjeado_en, NOW()),
           updated_at = NOW()
       RETURNING *`,
      [
        cod,
        estado,
        escalonAplicado,
        Math.max(1, Math.round(normalizarNumero(grupoTamano, 1))),
        limpiarTexto(programaCodigo, 80),
        limpiarTexto(cohorteCodigo, 80),
        inscripcionRefOpaco ? String(inscripcionRefOpaco) : null
      ]
    );

    return rows[0] || null;
  }

  async function registrarAtribucionSiAplica(client, {
    codigoReferido,
    codigoAlianza = null,
    personaId = null,
    prospectoId = null,
    alumnoId = null,
    inscripcionId = null,
    correoProspecto = null,
    nombreProspecto = null,
    programaCodigo = null,
    origenCanal = 'enlace',
    utmSource = null,
    utmMedium = null,
    utmCampaign = null,
    vigenciaDias = 30,
    metadata = {}
  }) {
    const cleanCodigo = limpiarTexto(codigoReferido || utmSource, 120);
    if (!cleanCodigo) return null;

    const cleanCodigoAlianza = limpiarTexto(codigoAlianza, 80);
    const ali = await resolverAliadoPorCodigo(client, cleanCodigo);
    if (!ali || !ali.aliado_id) {
      return null;
    }

    const pId = esUuid(personaId) ? String(personaId).trim() : null;
    const prId = esUuid(prospectoId) ? String(prospectoId).trim() : pId;
    const aId = esUuid(alumnoId) ? String(alumnoId).trim() : null;
    const iId = esUuid(inscripcionId) ? String(inscripcionId).trim() : null;
    const email = limpiarTexto(correoProspecto, 180)?.toLowerCase() || null;

    if (pId || email) {
      await client.query(
        `UPDATE public.atribuciones_referido
         SET es_ultima_atribucion = FALSE,
             updated_at = NOW()
         WHERE es_ultima_atribucion = TRUE
           AND (
             ($1::uuid IS NOT NULL AND (persona_id = $1::uuid OR prospecto_id = $1::uuid))
             OR ($2::text IS NOT NULL AND LOWER(correo_prospecto) = LOWER($2))
           )`,
        [pId, email]
      );
    }

    const { rows } = await client.query(
      `INSERT INTO public.atribuciones_referido (
         aliado_id, persona_id, prospecto_id, alumno_id, inscripcion_id,
         codigo_referido, codigo_capturado, correo_prospecto, nombre_prospecto,
         programa_codigo, origen_canal, utm_source, utm_medium, utm_campaign,
         estatus_atribucion, fecha_registro, atribuido_at, expira_at,
         es_ultima_atribucion, metadata
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid,
         $6, $7, $8, $9,
         $10, $11, $12, $13, $14,
         'activa', NOW(), NOW(), NOW() + ($15::int || ' days')::interval,
         TRUE, $16::jsonb
       )
       RETURNING *`,
      [
        ali.aliado_id,
        pId,
        prId,
        aId,
        iId,
        cleanCodigoAlianza || ali.codigo_canonico,
        cleanCodigoAlianza || ali.codigo_capturado,
        email,
        limpiarTexto(nombreProspecto, 180),
        limpiarTexto(programaCodigo, 80),
        origenCanal,
        limpiarTexto(utmSource, 120) || ali.codigo_canonico,
        limpiarTexto(utmMedium, 120),
        limpiarTexto(utmCampaign, 150),
        Math.max(1, Math.min(365, Math.round(normalizarNumero(vigenciaDias, 30)))),
        JSON.stringify(metadata || {})
      ]
    );

    return rows[0];
  }

  async function inicializarExpedienteSeguro(client, inscripcionId) {
    if (!esUuid(inscripcionId)) return;
    try {
      await client.query(
        `INSERT INTO public.expediente_documental_sep (inscripcion_id, codigo, nombre_documento, estatus)
         SELECT $1::uuid, doc.codigo, doc.nombre_documento, 'pendiente'
         FROM (
           VALUES
             ('ACTA_NAC', 'Acta de Nacimiento'),
             ('CURP', 'CURP'),
             ('CERT_EST', 'Certificado de Estudios / Título'),
             ('IDENT', 'Identificación Oficial')
         ) AS doc(codigo, nombre_documento)
         ON CONFLICT DO NOTHING`,
        [String(inscripcionId).trim()]
      );
    } catch (_err) {
      // No bloquear si la tabla/restricciones difieren en algún entorno
    }
  }

  async function ejecutarMatriculaPersona(personaIdRaw, body = {}, req, res) {
    const personaId = String(personaIdRaw || '').trim();
    if (!esUuid(personaId)) {
      return res.status(400).json({ ok: false, error: 'persona_id inválido' });
    }

    const planId = parseEnteroPositivo(body.plan_id);
    const cicloId = parseEnteroPositivo(body.ciclo_id ?? body.ciclo_ingreso_id);
    const inicializarExpediente = normalizarBooleano(body.inicializar_expediente, false);
    const txCtx = resolverTxContext(req);

    try {
      const result = await withTenantTransaction(pool, txCtx, async (client) => {
        const pRes = await client.query(
          `SELECT * FROM public.personas WHERE persona_id = $1::uuid`,
          [personaId]
        );
        if (!pRes.rows.length) {
          const err = new Error('Persona no encontrada');
          err.statusCode = 404;
          throw err;
        }

        const persona = pRes.rows[0];
        const rolPersona = String(persona.rol_principal || 'prospecto').trim().toLowerCase();
        const esMatriculable =
          ROLES_MATRICULABLES.has(rolPersona) || rolPersona.startsWith('alumno_');

        if (!esMatriculable) {
          const err = new Error('El rol de la persona no está autorizado para matricularse.');
          err.statusCode = 409;
          throw err;
        }

        if (planId) {
          const planCheck = await client.query(
            `SELECT plan_id FROM public.planes_estudio WHERE plan_id = $1::int`,
            [planId]
          );
          if (!planCheck.rowCount) {
            const err = new Error(`El plan_id ${planId} no existe.`);
            err.statusCode = 400;
            throw err;
          }
        }

        if (cicloId) {
          const cicloCheck = await client.query(
            `SELECT ciclo_id FROM public.ciclos_escolares WHERE ciclo_id = $1::int`,
            [cicloId]
          );
          if (!cicloCheck.rowCount) {
            const err = new Error(`El ciclo_ingreso_id ${cicloId} no existe.`);
            err.statusCode = 400;
            throw err;
          }
        }

        const franquiciaAlumno = persona.franquicia_id || txCtx.tenantId || null;

        let alumno;
        const aRes = await client.query(
          `SELECT * FROM public.alumnos WHERE persona_id = $1::uuid LIMIT 1`,
          [personaId]
        );

        if (aRes.rows.length) {
          alumno = aRes.rows[0];
        } else {
          const matricula = limpiarTexto(body.matricula, 40) || generarMatricula('BBS');
          const insA = await client.query(
            `INSERT INTO public.alumnos (
               persona_id, matricula, grado_academico_previo, institucion_procedencia,
               empresa_actual, puesto_actual, estatus_general, franquicia_id
             )
             VALUES ($1::uuid, $2, $3, $4, $5, $6, 'activo', $7::uuid)
             RETURNING *`,
            [
              personaId,
              matricula,
              limpiarTexto(body.grado_academico_previo, 120),
              limpiarTexto(body.institucion_procedencia, 180),
              limpiarTexto(body.empresa_actual, 180),
              limpiarTexto(body.puesto_actual, 160),
              franquiciaAlumno
            ]
          );
          alumno = insA.rows[0];
        }

        await client.query(
          `UPDATE public.personas
           SET rol_principal = CASE WHEN rol_principal = 'docente' THEN 'alumno_docente' ELSE 'alumno' END,
               updated_at = NOW()
           WHERE persona_id = $1::uuid`,
          [personaId]
        );

        let inscripcion = null;
        if (planId) {
          const generacion = limpiarTexto(body.generacion || body.cohorte, 60) || `${new Date().getFullYear()}-1`;
          const estatusInsc = limpiarTexto(body.estatus_inscripcion || body.estatus, 30) || 'activo';
          const insP = await client.query(
            `INSERT INTO public.inscripciones_programa (
               alumno_id, plan_id, ciclo_ingreso_id, generacion, estatus, fecha_inscripcion, utm_source, franquicia_id
             )
             VALUES ($1::uuid, $2::int, $3::int, $4, $5, CURRENT_DATE, $6, $7::uuid)
             ON CONFLICT (alumno_id, plan_id)
             DO UPDATE SET
               ciclo_ingreso_id = COALESCE(EXCLUDED.ciclo_ingreso_id, public.inscripciones_programa.ciclo_ingreso_id),
               generacion = COALESCE(EXCLUDED.generacion, public.inscripciones_programa.generacion),
               estatus = EXCLUDED.estatus,
               utm_source = COALESCE(EXCLUDED.utm_source, public.inscripciones_programa.utm_source),
               franquicia_id = COALESCE(public.inscripciones_programa.franquicia_id, EXCLUDED.franquicia_id),
               updated_at = NOW()
             RETURNING *`,
            [
              alumno.alumno_id,
              planId,
              cicloId,
              generacion,
              estatusInsc,
              limpiarTexto(body.utm_source || body.codigo_referido, 120),
              franquiciaAlumno
            ]
          );
          inscripcion = insP.rows[0];

          if (inicializarExpediente && inscripcion?.inscripcion_id) {
            await inicializarExpedienteSeguro(client, inscripcion.inscripcion_id);
          }
        }

        await registrarBitacora(client, {
          accion: 'matricular_persona',
          entidad: 'alumnos',
          registroId: alumno.alumno_id,
          usuarioActor: body.usuario_actor,
          detalle: { persona_id: personaId, plan_id: planId, ciclo_id: cicloId, inscripcion_id: inscripcion?.inscripcion_id || null }
        });

        return { alumno, inscripcion };
      });

      return res.status(201).json({
        ok: true,
        data: result
      });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ ok: false, error: 'Ya existe un registro duplicado de matrícula o inscripción' });
      }
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS multi-tenant' });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  }

  router.get('/resumen', async (req, res) => {
    const txCtx = resolverTxContext(req);
    try {
      const data = await withTenantTransaction(pool, txCtx, async (client) => {
        const [personasRes, alumnosRes, docentesRes, insRes] = await Promise.all([
          client.query(`
            SELECT
              COUNT(*)::int AS total_personas,
              COUNT(*) FILTER (WHERE COALESCE(rol_principal, 'prospecto') = 'prospecto')::int AS total_prospectos
            FROM public.personas
          `),
          client.query(`
            SELECT
              COUNT(*)::int AS total_alumnos,
              COUNT(*) FILTER (WHERE estatus_general = 'activo')::int AS alumnos_activos
            FROM public.alumnos
          `),
          client.query(`
            SELECT
              COUNT(*)::int AS total_docentes,
              COUNT(*) FILTER (WHERE estatus = 'activo')::int AS docentes_activos
            FROM public.docentes
          `),
          client.query(`
            SELECT
              COUNT(*)::int AS total_inscripciones_programa,
              COUNT(*) FILTER (WHERE estatus = 'activo')::int AS inscripciones_activas
            FROM public.inscripciones_programa
          `)
        ]);

        return {
          ...personasRes.rows[0],
          ...alumnosRes.rows[0],
          ...docentesRes.rows[0],
          ...insRes.rows[0]
        };
      });

      return res.json({ ok: true, data });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  router.get('/catalogo-inscripcion', async (req, res) => {
    const txCtx = resolverTxContext(req, null, { allowPublicRead: true });
    try {
      const data = await withTenantTransaction(pool, txCtx, async (client) => {
        const [planesRes, ciclosRes] = await Promise.all([
          client.query(`
            SELECT
              pe.plan_id,
              pe.rvoe_id,
              pe.clave_plan,
              pe.nombre_plan,
              pe.total_creditos_requeridos,
              pe.total_periodos,
              pe.tipo_periodo,
              pe.activo,
              r.numero_acuerdo_rvoe,
              r.modalidad,
              pa.nombre_programa,
              pa.nivel_educativo
            FROM public.planes_estudio pe
            LEFT JOIN public.rvoes r ON r.rvoe_id = pe.rvoe_id
            LEFT JOIN public.programas_academicos pa ON pa.programa_id = r.programa_id
            WHERE pe.activo = TRUE
            ORDER BY pe.nombre_plan ASC
          `),
          client.query(`
            SELECT
              ciclo_id,
              codigo_ciclo,
              nombre_ciclo,
              fecha_inicio,
              fecha_fin,
              activo
            FROM public.ciclos_escolares
            ORDER BY activo DESC, fecha_inicio DESC NULLS LAST, nombre_ciclo ASC
          `)
        ]);

        return {
          planes: planesRes.rows,
          ciclos: ciclosRes.rows
        };
      });

      return res.json({ ok: true, data });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  });

  router.get('/', async (req, res) => {
    const { rol = '', q = '', estatus = '' } = req.query || {};
    const condiciones = [];
    const valores = [];

    if (esTenantRestringido(req)) {
      valores.push(req.tenant.franquicia_id);
      condiciones.push(`p.franquicia_id = $${valores.length}::uuid`);
    }

    const rolFiltro = String(rol || '').trim().toLowerCase();
    if (rolFiltro && !['todos', 'all'].includes(rolFiltro)) {
      if (rolFiltro === 'prospecto') {
        condiciones.push(`(
          (a.alumno_id IS NULL AND d.docente_id IS NULL)
          OR LOWER(COALESCE(p.rol_principal, 'prospecto')) = 'prospecto'
        )`);
      } else {
        valores.push(`%${rolFiltro}%`);
        const idx = valores.length;
        condiciones.push(`(
          LOWER(COALESCE(p.rol_principal, '')) LIKE $${idx}
          OR ($${idx} LIKE '%alumno%' AND a.alumno_id IS NOT NULL)
          OR ($${idx} LIKE '%docente%' AND d.docente_id IS NOT NULL)
        )`);
      }
    }

    const estatusLimpio = limpiarTexto(estatus, 40);
    if (estatusLimpio) {
      valores.push(estatusLimpio);
      const idx = valores.length;
      condiciones.push(`(
        COALESCE(a.estatus_general, '') = $${idx}
        OR COALESCE(d.estatus, '') = $${idx}
        OR COALESCE(ip.estatus, '') = $${idx}
      )`);
    }

    const qLimpio = limpiarTexto(q, 120);
    if (qLimpio) {
      valores.push(`%${qLimpio}%`);
      const idx = valores.length;
      condiciones.push(`(
        COALESCE(p.nombre, '') ILIKE $${idx}
        OR COALESCE(p.apellido_paterno, '') ILIKE $${idx}
        OR COALESCE(p.apellido_materno, '') ILIKE $${idx}
        OR COALESCE(p.email_personal, '') ILIKE $${idx}
        OR COALESCE(p.telefono_movil, '') ILIKE $${idx}
        OR COALESCE(p.curp, '') ILIKE $${idx}
        OR COALESCE(p.rfc, '') ILIKE $${idx}
        OR COALESCE(p.pais_residencia, '') ILIKE $${idx}
        OR COALESCE(p.estado_residencia, '') ILIKE $${idx}
        OR COALESCE(p.ciudad_residencia, '') ILIKE $${idx}
        OR COALESCE(p.fuente_origen, '') ILIKE $${idx}
        OR COALESCE(p.utm_source, '') ILIKE $${idx}
        OR COALESCE(p.hubspot_contact_id, '') ILIKE $${idx}
        OR COALESCE(p.notas, '') ILIKE $${idx}
        OR COALESCE(a.matricula, '') ILIKE $${idx}
        OR COALESCE(a.empresa_actual, '') ILIKE $${idx}
        OR COALESCE(d.numero_empleado, '') ILIKE $${idx}
        OR COALESCE(d.especialidad, '') ILIKE $${idx}
      )`);
    }

    const where = condiciones.length ? `WHERE ${condiciones.join(' AND ')}` : '';
    const txCtx = resolverTxContext(req);

    try {
      const rows = await withTenantTransaction(pool, txCtx, async (client) => {
        const result = await client.query(
          `SELECT DISTINCT ON (p.persona_id)
             p.persona_id,
             p.nombre,
             p.apellido_paterno,
             p.apellido_materno,
             p.email_personal,
             p.telefono_movil,
             p.curp,
             p.rfc,
             p.tipo_persona,
             p.pais_residencia,
             p.estado_residencia,
             p.ciudad_residencia,
             p.fuente_origen,
             p.utm_source,
             p.franquicia_id,
             p.hubspot_contact_id,
             COALESCE(p.rol_principal, CASE
               WHEN a.alumno_id IS NOT NULL AND d.docente_id IS NOT NULL THEN 'alumno_docente'
               WHEN a.alumno_id IS NOT NULL THEN 'alumno'
               WHEN d.docente_id IS NOT NULL THEN 'docente'
               ELSE 'prospecto'
             END) AS rol_principal,
             p.notas,
             p.created_at,
             p.updated_at,
             a.alumno_id,
             a.matricula,
             a.grado_academico_previo,
             a.institucion_procedencia,
             a.empresa_actual,
             a.puesto_actual,
             a.estatus_general AS estatus_alumno,
             d.docente_id,
             d.numero_empleado,
             d.grado_academico AS grado_academico_docente,
             d.especialidad,
             d.tipo_contratacion,
             d.estatus AS estatus_docente,
             ip.inscripcion_id,
             ip.estatus AS estatus_inscripcion,
             pe.nombre_plan
           FROM public.personas p
           LEFT JOIN public.alumnos a ON a.persona_id = p.persona_id
           LEFT JOIN public.docentes d ON d.persona_id = p.persona_id
           LEFT JOIN public.inscripciones_programa ip ON ip.alumno_id = a.alumno_id
           LEFT JOIN public.planes_estudio pe ON pe.plan_id = ip.plan_id
           ${where}
           ORDER BY p.persona_id, ip.fecha_inscripcion DESC NULLS LAST, p.created_at DESC`,
          valores
        );
        return result.rows;
      });

      return res.json({ ok: true, data: rows });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  router.post('/', async (req, res) => {
    const body = req.body || {};
    const nombre = limpiarTexto(body.nombre, 120);
    const apellidoPaterno = limpiarTexto(body.apellido_paterno, 120);

    if (!nombre || !apellidoPaterno) {
      return res.status(400).json({
        ok: false,
        error: 'nombre y apellido_paterno son obligatorios'
      });
    }

    const tipoPersonaCheck = normalizarTipoPersona(body.tipo_persona);
    if (!tipoPersonaCheck.ok) {
      return res.status(400).json({ ok: false, error: tipoPersonaCheck.error });
    }
    const tipoPersonaLimpio = tipoPersonaCheck.value || 'persona_fisica';

    const rfcCheck = validarRFC(body.rfc, tipoPersonaCheck.value);
    if (!rfcCheck.ok) {
      return res.status(400).json({ ok: false, error: rfcCheck.error });
    }
    const rfcLimpio = rfcCheck.value;

    const rolSolicitado = String(body.rol_principal || body.rol || 'prospecto').trim().toLowerCase();
    const crearAlumno = normalizarBooleano(body.crear_alumno, rolSolicitado === 'alumno');
    const crearDocente = normalizarBooleano(body.crear_docente, rolSolicitado === 'docente');

    const rolFinal = crearDocente && crearAlumno
      ? 'alumno_docente'
      : crearDocente
        ? 'docente'
        : crearAlumno
          ? 'alumno'
          : (['prospecto', 'alumno', 'docente', 'administrativo', 'aliado'].includes(rolSolicitado)
            ? rolSolicitado
            : 'prospecto');

    const emailPersonal = limpiarTexto(body.email_personal || body.email, 180)?.toLowerCase() || null;
    const utmSourceLimpio = limpiarTexto(body.utm_source, 120);
    const codigoReferidoLimpio = limpiarTexto(body.codigo_referido, 120);
    const codigoUnicoAlianza = extraerCodigoUnicoAlianza(body);
    const slugFranquicia = limpiarTexto(body.franquicia_slug || body.slug_franquicia, 120);
    const codigoReferidoParaDb = codigoReferidoLimpio || utmSourceLimpio || null;
    const utmSourceParaDb = utmSourceLimpio || null;

    let franquiciaIdResuelto = null;
    try {
      franquiciaIdResuelto = await withTenantTransaction(
        pool,
        resolverTxContext(req, null, { allowPublicRead: true }),
        (client) =>
          resolverFranquiciaDesdeRequest(client, req, {
            codigoRaw: codigoReferidoParaDb || codigoUnicoAlianza,
            slugRaw: slugFranquicia
          })
      );
    } catch {
      franquiciaIdResuelto = null;
    }

    if (!franquiciaIdResuelto && esUuid(process.env.DEFAULT_FRANQUICIA_ID)) {
      franquiciaIdResuelto = String(process.env.DEFAULT_FRANQUICIA_ID).trim();
    }

    const txCtx = resolverTxContext(req, franquiciaIdResuelto);

    try {
      const txResult = await withTenantTransaction(pool, txCtx, async (client) => {
        const personaRes = await client.query(
          `INSERT INTO public.personas (
             nombre, apellido_paterno, apellido_materno, email_personal, telefono_movil,
             curp, rfc, tipo_persona, pais_residencia, estado_residencia, ciudad_residencia,
             fuente_origen, utm_source, rol_principal, notas, franquicia_id
           )
           VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8, $9, $10, $11,
             $12, $13, $14, $15, $16::uuid
           )
           RETURNING *`,
          [
            nombre,
            apellidoPaterno,
            limpiarTexto(body.apellido_materno, 120),
            emailPersonal,
            limpiarTexto(body.telefono_movil || body.telefono, 40),
            limpiarTexto(body.curp, 25)?.toUpperCase() || null,
            rfcLimpio,
            tipoPersonaLimpio,
            limpiarTexto(body.pais_residencia, 80) || 'México',
            limpiarTexto(body.estado_residencia, 100),
            limpiarTexto(body.ciudad_residencia, 100),
            limpiarTexto(body.fuente_origen, 80) || 'control_escolar',
            utmSourceParaDb,
            rolFinal,
            limpiarTexto(body.notas, 1000),
            franquiciaIdResuelto
          ]
        );

        const persona = personaRes.rows[0];
        let alumno = null;
        let docente = null;

        if (crearAlumno) {
          const matricula = limpiarTexto(body.matricula, 40) || generarMatricula('BBS');
          const alumnoRes = await client.query(
            `INSERT INTO public.alumnos (
               persona_id, matricula, grado_academico_previo, institucion_procedencia,
               empresa_actual, puesto_actual, estatus_general, franquicia_id
             )
             VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::uuid)
             RETURNING *`,
            [
              persona.persona_id,
              matricula,
              limpiarTexto(body.grado_academico_previo, 120),
              limpiarTexto(body.institucion_procedencia, 180),
              limpiarTexto(body.empresa_actual, 180),
              limpiarTexto(body.puesto_actual, 160),
              limpiarTexto(body.estatus_alumno || body.estatus_general, 30) || 'activo',
              franquiciaIdResuelto
            ]
          );
          alumno = alumnoRes.rows[0];
        }

        if (crearDocente) {
          const numeroEmpleado = limpiarTexto(body.numero_empleado, 40) || generarNumeroEmpleado('DOC');
          const docenteRes = await client.query(
            `INSERT INTO public.docentes (
               persona_id, numero_empleado, grado_academico, especialidad, tipo_contratacion, estatus
             )
             VALUES ($1::uuid, $2, $3, $4, $5, $6)
             RETURNING *`,
            [
              persona.persona_id,
              numeroEmpleado,
              limpiarTexto(body.grado_academico || body.grado_academico_docente, 120),
              limpiarTexto(body.especialidad, 180),
              limpiarTexto(body.tipo_contratacion, 60) || 'asignatura',
              limpiarTexto(body.estatus_docente || body.estatus, 30) || 'activo'
            ]
          );
          docente = docenteRes.rows[0];
        }

        let atribucion = null;
        if (codigoReferidoParaDb || utmSourceParaDb) {
          atribucion = await registrarAtribucionSiAplica(client, {
            codigoReferido: codigoReferidoParaDb,
            codigoAlianza: codigoUnicoAlianza,
            personaId: persona.persona_id,
            prospectoId: persona.persona_id,
            alumnoId: alumno?.alumno_id || null,
            correoProspecto: emailPersonal,
            nombreProspecto: `${nombre} ${apellidoPaterno}`,
            origenCanal: codigoReferidoLimpio ? 'codigo_referido' : 'enlace',
            utmSource: utmSourceParaDb,
            utmMedium: body.utm_medium || 'control_escolar',
            utmCampaign: body.utm_campaign || 'alta_persona'
          });
        }

        let alianzaCodigoRow = null;
        if (codigoUnicoAlianza) {
          alianzaCodigoRow = await upsertAlianzaCodigo(client, {
            codigo: codigoUnicoAlianza,
            estado: 'canjeado',
            grupoTamano: body.numero_personas_grupo || 1,
            inscripcionRefOpaco: persona.persona_id
          });
        }

        await registrarBitacora(client, {
          accion: 'crear_persona',
          entidad: 'personas',
          registroId: persona.persona_id,
          usuarioActor: body.usuario_actor,
          detalle: {
            rol_principal: rolFinal,
            franquicia_id: franquiciaIdResuelto,
            alumno_id: alumno?.alumno_id || null,
            docente_id: docente?.docente_id || null,
            atribucion_id: atribucion?.atribucion_id || null,
            codigo_alianza: codigoUnicoAlianza || null,
            codigo_referido: codigoReferidoParaDb || null,
            utm_source: utmSourceParaDb || null
          }
        });

        return { persona, alumno, docente, atribucion, alianzaCodigoRow };
      });

      const { persona, alumno, docente, atribucion, alianzaCodigoRow } = txResult;
      let alianzaEventoEncolado = false;

      if (codigoUnicoAlianza) {
        try {
          await alianzaService.encolarEvento({
            idEvento: `persona-alta-${persona.persona_id}-${codigoUnicoAlianza}`,
            tipo: 'codigo.canjeado',
            codigo: codigoUnicoAlianza,
            datos: {
              id_persona: String(persona.persona_id),
              programa: null
            }
          });
          await alianzaService.procesarColaPendientes(10);
          alianzaEventoEncolado = true;
        } catch (alianzaErr) {
          console.warn('Evento de alianza pendiente en POST /:', alianzaErr.message);
        }
      }

      return res.status(201).json({
        ok: true,
        data: {
          ...persona,
          alumno_id: alumno?.alumno_id || null,
          matricula: alumno?.matricula || null,
          empresa_actual: alumno?.empresa_actual || null,
          puesto_actual: alumno?.puesto_actual || null,
          docente_id: docente?.docente_id || null,
          numero_empleado: docente?.numero_empleado || null,
          atribucion_id: atribucion?.atribucion_id || null,
          atribucion,
          codigo_alianza: codigoUnicoAlianza || null,
          alianza_codigo: alianzaCodigoRow,
          alianza_evento_encolado: alianzaEventoEncolado
        }
      });
    } catch (err) {
      console.error('Error en POST /api/personas:', err);
      if (err.code === '23505') {
        return res.status(409).json({
          ok: false,
          error: 'Ya existe un registro con ese correo, CURP, RFC, matrícula o número de empleado'
        });
      }
      if (err.code === '42501') {
        return res.status(403).json({
          ok: false,
          error: 'Operación bloqueada por política RLS multi-tenant'
        });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  router.post('/inscripciones', async (req, res) => {
    const body = req.body || {};
    const nombre = limpiarTexto(body.nombre, 120);
    const apellidoPaterno = limpiarTexto(body.apellido_paterno, 120);
    const planId = parseEnteroPositivo(body.plan_id);
    const cicloId = parseEnteroPositivo(body.ciclo_id ?? body.ciclo_ingreso_id);

    if (!nombre || !apellidoPaterno || !planId) {
      return res.status(400).json({
        ok: false,
        error: 'nombre, apellido_paterno y plan_id válido son obligatorios'
      });
    }

    const tipoPersonaCheck = normalizarTipoPersona(body.tipo_persona);
    if (!tipoPersonaCheck.ok) {
      return res.status(400).json({ ok: false, error: tipoPersonaCheck.error });
    }
    const tipoPersonaLimpio = tipoPersonaCheck.value;

    const rfcCheck = validarRFC(body.rfc, tipoPersonaLimpio);
    if (!rfcCheck.ok) {
      return res.status(400).json({ ok: false, error: rfcCheck.error });
    }
    const rfcLimpio = rfcCheck.value;

    const emailPersonal = limpiarTexto(body.email_personal || body.email, 180)?.toLowerCase() || null;
    const utmSourceLimpio = limpiarTexto(body.utm_source, 120);
    const codigoReferidoLimpio = limpiarTexto(body.codigo_referido, 120);
    const codigoUnicoAlianza = extraerCodigoUnicoAlianza(body);
    const slugFranquicia = limpiarTexto(body.franquicia_slug || body.slug_franquicia, 120);
    const codigoReferidoParaDb = codigoReferidoLimpio || utmSourceLimpio || null;
    const utmSourceParaDb = utmSourceLimpio || null;

    let franquiciaIdResuelto = null;
    try {
      franquiciaIdResuelto = await withTenantTransaction(
        pool,
        resolverTxContext(req, null, { allowPublicRead: true }),
        (client) =>
          resolverFranquiciaDesdeRequest(client, req, {
            codigoRaw: codigoReferidoParaDb || codigoUnicoAlianza,
            slugRaw: slugFranquicia
          })
      );
    } catch {
      franquiciaIdResuelto = null;
    }

    if (!franquiciaIdResuelto && esUuid(process.env.DEFAULT_FRANQUICIA_ID)) {
      franquiciaIdResuelto = String(process.env.DEFAULT_FRANQUICIA_ID).trim();
    }

    const txCtx = resolverTxContext(req, franquiciaIdResuelto);

    try {
      const txResult = await withTenantTransaction(pool, txCtx, async (client) => {
        const planRes = await client.query(
          `SELECT plan_id, clave_plan, nombre_plan
           FROM public.planes_estudio
           WHERE plan_id = $1::int`,
          [planId]
        );

        if (!planRes.rows.length) {
          const err = new Error('Plan de estudios no encontrado');
          err.statusCode = 404;
          throw err;
        }

        const plan = planRes.rows[0];

        if (cicloId) {
          const cicloCheck = await client.query(
            `SELECT ciclo_id FROM public.ciclos_escolares WHERE ciclo_id = $1::int`,
            [cicloId]
          );
          if (!cicloCheck.rowCount) {
            const err = new Error(`El ciclo_ingreso_id ${cicloId} no existe.`);
            err.statusCode = 400;
            throw err;
          }
        }

        let personaId = esUuid(body.persona_id) ? String(body.persona_id).trim() : null;
        if (!personaId && emailPersonal) {
          const existenteRes = await client.query(
            `SELECT persona_id
             FROM public.personas
             WHERE LOWER(email_personal) = LOWER($1)
             LIMIT 1`,
            [emailPersonal]
          );
          if (existenteRes.rows.length) {
            personaId = existenteRes.rows[0].persona_id;
          }
        }

        let persona;
        if (personaId) {
          const updPersona = await client.query(
            `UPDATE public.personas
             SET nombre = COALESCE($1, nombre),
                 apellido_paterno = COALESCE($2, apellido_paterno),
                 apellido_materno = COALESCE($3, apellido_materno),
                 telefono_movil = COALESCE($4, telefono_movil),
                 curp = COALESCE($5, curp),
                 rfc = COALESCE($6, rfc),
                 tipo_persona = COALESCE($7, tipo_persona),
                 pais_residencia = COALESCE($8, pais_residencia),
                 estado_residencia = COALESCE($9, estado_residencia),
                 ciudad_residencia = COALESCE($10, ciudad_residencia),
                 fuente_origen = COALESCE($11, fuente_origen),
                 utm_source = COALESCE($12, utm_source),
                 franquicia_id = COALESCE(franquicia_id, $13::uuid),
                 rol_principal = 'alumno',
                 notas = COALESCE($14, notas),
                 updated_at = NOW()
             WHERE persona_id = $15::uuid
             RETURNING *`,
            [
              nombre,
              apellidoPaterno,
              limpiarTexto(body.apellido_materno, 120),
              limpiarTexto(body.telefono_movil || body.telefono, 40),
              limpiarTexto(body.curp, 25)?.toUpperCase() || null,
              rfcLimpio,
              tipoPersonaLimpio,
              limpiarTexto(body.pais_residencia, 80) || 'México',
              limpiarTexto(body.estado_residencia, 100),
              limpiarTexto(body.ciudad_residencia, 100),
              limpiarTexto(body.fuente_origen, 80),
              utmSourceParaDb,
              franquiciaIdResuelto,
              limpiarTexto(body.notas, 1000),
              personaId
            ]
          );
          persona = updPersona.rows[0];
        } else {
          const insPersona = await client.query(
            `INSERT INTO public.personas (
               nombre, apellido_paterno, apellido_materno, email_personal, telefono_movil,
               curp, rfc, tipo_persona, pais_residencia, estado_residencia, ciudad_residencia,
               fuente_origen, utm_source, rol_principal, notas, franquicia_id
             )
             VALUES (
               $1, $2, $3, $4, $5,
               $6, $7, $8, $9, $10, $11,
               $12, $13, 'alumno', $14, $15::uuid
             )
             RETURNING *`,
            [
              nombre,
              apellidoPaterno,
              limpiarTexto(body.apellido_materno, 120),
              emailPersonal,
              limpiarTexto(body.telefono_movil || body.telefono, 40),
              limpiarTexto(body.curp, 25)?.toUpperCase() || null,
              rfcLimpio,
              tipoPersonaLimpio || 'persona_fisica',
              limpiarTexto(body.pais_residencia, 80) || 'México',
              limpiarTexto(body.estado_residencia, 100),
              limpiarTexto(body.ciudad_residencia, 100),
              limpiarTexto(body.fuente_origen, 80) || 'inscripcion_control_escolar',
              utmSourceParaDb,
              limpiarTexto(body.notas, 1000),
              franquiciaIdResuelto
            ]
          );
          persona = insPersona.rows[0];
        }

        const franqEfectiva = persona.franquicia_id || franquiciaIdResuelto || null;

        let alumno;
        const alumnoExistente = await client.query(
          `SELECT *
           FROM public.alumnos
           WHERE persona_id = $1::uuid
           LIMIT 1`,
          [persona.persona_id]
        );

        if (alumnoExistente.rows.length) {
          const updAlumno = await client.query(
            `UPDATE public.alumnos
             SET grado_academico_previo = COALESCE($1, grado_academico_previo),
                 institucion_procedencia = COALESCE($2, institucion_procedencia),
                 empresa_actual = COALESCE($3, empresa_actual),
                 puesto_actual = COALESCE($4, puesto_actual),
                 estatus_general = COALESCE($5, estatus_general),
                 franquicia_id = COALESCE(franquicia_id, $6::uuid),
                 updated_at = NOW()
             WHERE alumno_id = $7::uuid
             RETURNING *`,
            [
              limpiarTexto(body.grado_academico_previo, 120),
              limpiarTexto(body.institucion_procedencia, 180),
              limpiarTexto(body.empresa_actual, 180),
              limpiarTexto(body.puesto_actual, 160),
              limpiarTexto(body.estatus_alumno || body.estatus_general, 30) || 'activo',
              franqEfectiva,
              alumnoExistente.rows[0].alumno_id
            ]
          );
          alumno = updAlumno.rows[0];
        } else {
          const matricula = limpiarTexto(body.matricula, 40) || generarMatricula('BBS');
          const insAlumno = await client.query(
            `INSERT INTO public.alumnos (
               persona_id, matricula, grado_academico_previo, institucion_procedencia,
               empresa_actual, puesto_actual, estatus_general, franquicia_id
             )
             VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::uuid)
             RETURNING *`,
            [
              persona.persona_id,
              matricula,
              limpiarTexto(body.grado_academico_previo, 120),
              limpiarTexto(body.institucion_procedencia, 180),
              limpiarTexto(body.empresa_actual, 180),
              limpiarTexto(body.puesto_actual, 160),
              limpiarTexto(body.estatus_alumno || body.estatus_general, 30) || 'activo',
              franqEfectiva
            ]
          );
          alumno = insAlumno.rows[0];
        }

        const generacion = limpiarTexto(body.generacion || body.cohorte, 60) || `${new Date().getFullYear()}-1`;
        const estatusInscripcion =
          limpiarTexto(body.estatus_inscripcion || body.estatus, 30) || 'activo';

        const insProgRes = await client.query(
          `INSERT INTO public.inscripciones_programa (
             alumno_id, plan_id, ciclo_ingreso_id, generacion, estatus, fecha_inscripcion, utm_source, franquicia_id
           )
           VALUES ($1::uuid, $2::int, $3::int, $4, $5, CURRENT_DATE, $6, $7::uuid)
           ON CONFLICT (alumno_id, plan_id)
           DO UPDATE SET
             ciclo_ingreso_id = COALESCE(EXCLUDED.ciclo_ingreso_id, public.inscripciones_programa.ciclo_ingreso_id),
             generacion = COALESCE(EXCLUDED.generacion, public.inscripciones_programa.generacion),
             estatus = EXCLUDED.estatus,
             utm_source = COALESCE(EXCLUDED.utm_source, public.inscripciones_programa.utm_source),
             franquicia_id = COALESCE(public.inscripciones_programa.franquicia_id, EXCLUDED.franquicia_id),
             updated_at = NOW()
           RETURNING *`,
          [
            alumno.alumno_id,
            planId,
            cicloId,
            generacion,
            estatusInscripcion,
            utmSourceParaDb,
            franqEfectiva
          ]
        );

        const inscripcion = insProgRes.rows[0];

        const atribucion = await registrarAtribucionSiAplica(client, {
          codigoReferido: codigoReferidoParaDb,
          codigoAlianza: codigoUnicoAlianza,
          personaId: persona.persona_id,
          prospectoId: persona.persona_id,
          alumnoId: alumno.alumno_id,
          inscripcionId: inscripcion.inscripcion_id,
          correoProspecto: emailPersonal,
          nombreProspecto: `${nombre} ${apellidoPaterno}`,
          programaCodigo: plan.clave_plan,
          origenCanal: codigoReferidoLimpio ? 'codigo_referido' : 'enlace',
          utmSource: utmSourceParaDb,
          utmMedium: body.utm_medium || 'inscripcion',
          utmCampaign: body.utm_campaign || plan.clave_plan,
          metadata: {
            plan_id: planId,
            ciclo_id: cicloId,
            codigo_alianza: codigoUnicoAlianza || null,
            franquicia_id: franqEfectiva
          }
        });

        if (atribucion) {
          await client.query(
            `UPDATE public.atribuciones_referido
             SET estatus_atribucion = CASE WHEN estatus_atribucion = 'activa' THEN 'inscrito' ELSE estatus_atribucion END,
                 alumno_id = COALESCE(alumno_id, $1::uuid),
                 inscripcion_id = COALESCE(inscripcion_id, $2::uuid),
                 updated_at = NOW()
             WHERE atribucion_id = $3::uuid`,
            [alumno.alumno_id, inscripcion.inscripcion_id, atribucion.atribucion_id]
          );
        }

        let alianzaCodigoRow = null;
        if (codigoUnicoAlianza) {
          alianzaCodigoRow = await upsertAlianzaCodigo(client, {
            codigo: codigoUnicoAlianza,
            estado: 'canjeado',
            escalonAplicado: body.escalon_aplicado != null && body.escalon_aplicado !== '' ? Number(body.escalon_aplicado) : null,
            grupoTamano: body.numero_personas_grupo || 1,
            programaCodigo: plan.clave_plan,
            cohorteCodigo: generacion,
            inscripcionRefOpaco: inscripcion.inscripcion_id
          });
        }

        await registrarBitacora(client, {
          accion: 'inscribir_alumno_programa',
          entidad: 'inscripciones_programa',
          registroId: inscripcion.inscripcion_id,
          usuarioActor: body.usuario_actor,
          detalle: {
            persona_id: persona.persona_id,
            alumno_id: alumno.alumno_id,
            franquicia_id: franqEfectiva,
            plan_id: planId,
            ciclo_id: cicloId,
            atribucion_id: atribucion?.atribucion_id || null,
            codigo_alianza: codigoUnicoAlianza || null,
            codigo_referido: codigoReferidoParaDb || null,
            utm_source: utmSourceParaDb || null
          }
        });

        return { plan, persona, alumno, inscripcion, atribucion, alianzaCodigoRow, franqEfectiva };
      });

      const { plan, persona, alumno, inscripcion, atribucion, alianzaCodigoRow, franqEfectiva } = txResult;
      let alianzaEventoEncolado = false;

      if (codigoUnicoAlianza) {
        try {
          await alianzaService.encolarEvento({
            idEvento: `inscripcion-programa-${inscripcion.inscripcion_id}-${codigoUnicoAlianza}`,
            tipo: 'alumno.inscrito',
            codigo: codigoUnicoAlianza,
            datos: {
              id_inscripcion: String(inscripcion.inscripcion_id),
              id_alumno: String(alumno.alumno_id),
              programa: plan.clave_plan || null,
              cohorte: inscripcion.generacion || null,
              correo_prospecto: emailPersonal || null
            }
          });
          await alianzaService.procesarColaPendientes(10);
          alianzaEventoEncolado = true;
        } catch (alianzaErr) {
          console.warn('Evento alumno.inscrito pendiente de reintento:', alianzaErr.message);
        }
      }

      let hubspotSync = null;
      if (emailPersonal && normalizarBooleano(body.sincronizar_hubspot, true)) {
        const apellidoCompleto = [apellidoPaterno, limpiarTexto(body.apellido_materno, 120)].filter(Boolean).join(' ');
        try {
          const hsResult = await enviarAHubSpot({
            email: emailPersonal,
            nombre,
            apellido: apellidoCompleto,
            telefono: limpiarTexto(body.telefono_movil || body.telefono, 40) || '',
            matricula: alumno.matricula,
            planId,
            generacion: inscripcion.generacion,
            inscripcionId: inscripcion.inscripcion_id,
            utmSource: utmSourceParaDb,
            codigoReferido: codigoReferidoParaDb,
            rfc: rfcLimpio,
            tipoPersona: tipoPersonaLimpio,
            curp: limpiarTexto(body.curp, 25)?.toUpperCase() || null
          });

          await withTenantTransaction(pool, txCtx, async (client) => {
            if (hsResult.contactId) {
              await client.query(
                `UPDATE public.personas
                 SET hubspot_contact_id = $1,
                     hubspot_last_synced_at = NOW(),
                     updated_at = NOW()
                 WHERE persona_id = $2::uuid`,
                [String(hsResult.contactId), persona.persona_id]
              );
            }

            await client.query(
              `INSERT INTO public.hubspot_sync_logs (
                 entidad, registro_local_id, hubspot_object_id, direccion, evento, payload_json, estatus_sync
               )
               VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
              [
                'inscripciones_programa',
                String(inscripcion.inscripcion_id),
                String(hsResult.contactId || 'sin_id'),
                'db_a_hubspot',
                'inscripcion_directa',
                JSON.stringify({ ...hsResult, codigo_alianza: codigoUnicoAlianza || null }),
                'exitoso'
              ]
            );
          }).catch(() => {});

          hubspotSync = { ok: true, contact_id: hsResult.contactId || null };
        } catch (hsError) {
          console.warn('HubSpot pendiente en POST /inscripciones:', hsError.message);
          hubspotSync = { ok: false, error: hsError.message };
        }
      }

      return res.status(201).json({
        ok: true,
        ...(hubspotSync && !hubspotSync.ok ? { warning: 'Guardado en PostgreSQL; pendiente sincronizar con HubSpot', hubspot_error: hubspotSync.error } : {}),
        data: {
          persona_id: persona.persona_id,
          alumno_id: alumno.alumno_id,
          matricula: alumno.matricula,
          inscripcion_id: inscripcion.inscripcion_id,
          plan_id: planId,
          nombre_plan: plan.nombre_plan,
          ciclo_id: cicloId,
          estatus: inscripcion.estatus,
          franquicia_id: franqEfectiva,
          atribucion_id: atribucion?.atribucion_id || null,
          atribucion,
          codigo_alianza: codigoUnicoAlianza || null,
          alianza_codigo: alianzaCodigoRow,
          hubspot_contact_id: hubspotSync?.contact_id || persona.hubspot_contact_id || null
        },
        alianza_evento_encolado: alianzaEventoEncolado
      });
    } catch (err) {
      console.error('Error en POST /inscripciones:', err);

      if (err.code === '23505') {
        return res.status(409).json({
          ok: false,
          error: 'Ya existe un registro duplicado de persona, matrícula o inscripción'
        });
      }
      if (err.code === '22P02') {
        return res.status(400).json({
          ok: false,
          error: `Formato inválido en parámetro o campo: ${err.message}`
        });
      }
      if (err.code === '42501') {
        return res.status(403).json({
          ok: false,
          error: 'Operación bloqueada por política RLS multi-tenant'
        });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message, code: err.code || null });
    }
  });

  router.post('/matricular', async (req, res) => {
    const body = req.body || {};
    const personaId = body.persona_id || body.personaId;
    return ejecutarMatriculaPersona(personaId, body, req, res);
  });

  router.post('/registro-alumno-db', async (req, res) => {
    const body = req.body || {};
    const {
      nombre,
      apellido_paterno,
      apellido_materno,
      email,
      password,
      telefono,
      ciudad,
      estado,
      pais,
      curp,
      rfc,
      tipo_persona,
      fuente_origen,
      rol_principal,
      notas,
      plan_id,
      ciclo_ingreso_id,
      generacion,
      cohorte,
      grado_academico_previo,
      institucion_procedencia,
      empresa_actual,
      puesto_actual,
      utm_source,
      codigo_referido,
      utm_medium,
      utm_campaign,
      escalon_aplicado,
      numero_personas_grupo
    } = body;

    const utmSourceLimpio =
      limpiarTexto(utm_source, 120) ||
      limpiarTexto(req.headers['x-referral-source'], 120) ||
      null;

    const codigoReferidoLimpio = limpiarTexto(codigo_referido, 80);
    const slugFranquicia = limpiarTexto(body.franquicia_slug || body.slug_franquicia, 120);
    const codigoUnicoAlianza = extraerCodigoUnicoAlianza(body);

    const planIdNum = parseEnteroPositivo(plan_id);
    const cicloIdNum = parseEnteroPositivo(ciclo_ingreso_id);

    if (!email || !planIdNum || !cicloIdNum) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan email, plan_id o ciclo_ingreso_id válido'
      });
    }

    const tipoPersonaCheck = normalizarTipoPersona(tipo_persona);
    if (!tipoPersonaCheck.ok) {
      return res.status(400).json({ ok: false, error: tipoPersonaCheck.error });
    }
    const tipoPersonaLimpio = tipoPersonaCheck.value;

    const rfcCheck = validarRFC(rfc, tipoPersonaLimpio);
    if (!rfcCheck.ok) {
      return res.status(400).json({ ok: false, error: rfcCheck.error });
    }
    const rfcLimpio = rfcCheck.value;

    const curpLimpia = typeof curp === 'string' && curp.trim() ? curp.trim().toUpperCase() : null;
    const fuenteOrigenLimpia =
      typeof fuente_origen === 'string' && fuente_origen.trim()
        ? fuente_origen.trim()
        : 'registro_alumno_db';
    const rolPrincipalLimpio =
      typeof rol_principal === 'string' && rol_principal.trim()
        ? rol_principal.trim()
        : 'alumno';
    const notasLimpias = typeof notas === 'string' && notas.trim() ? notas.trim() : null;

    const cleanEmail = String(email).trim().toLowerCase();
    const passwordHash =
      typeof password === 'string' && password.length > 0
        ? await bcrypt.hash(password, 10)
        : null;

    const codigoReferidoParaDb = codigoReferidoLimpio || utmSourceLimpio || null;
    const utmSourceParaDb = utmSourceLimpio || null;

    let franquiciaIdResuelto = null;
    try {
      franquiciaIdResuelto = await withTenantTransaction(
        pool,
        resolverTxContext(req, null, { allowPublicRead: true }),
        (client) =>
          resolverFranquiciaDesdeRequest(client, req, {
            codigoRaw: codigoReferidoParaDb || codigoUnicoAlianza,
            slugRaw: slugFranquicia
          })
      );
    } catch {
      franquiciaIdResuelto = null;
    }

    if (!franquiciaIdResuelto && esUuid(process.env.DEFAULT_FRANQUICIA_ID)) {
      franquiciaIdResuelto = String(process.env.DEFAULT_FRANQUICIA_ID).trim();
    }

    const txCtx = resolverTxContext(req, franquiciaIdResuelto);

    try {
      const txResult = await withTenantTransaction(pool, txCtx, async (client) => {
        const [planCheck, cicloCheck] = await Promise.all([
          client.query('SELECT plan_id, clave_plan, nombre_plan FROM public.planes_estudio WHERE plan_id = $1::int', [planIdNum]),
          client.query('SELECT ciclo_id FROM public.ciclos_escolares WHERE ciclo_id = $1::int', [cicloIdNum])
        ]);

        if (planCheck.rowCount === 0) {
          const err = new Error(`El plan_id ${planIdNum} no existe.`);
          err.statusCode = 400;
          throw err;
        }

        if (cicloCheck.rowCount === 0) {
          const err = new Error(`El ciclo_ingreso_id ${cicloIdNum} no existe.`);
          err.statusCode = 400;
          throw err;
        }

        const planRow = planCheck.rows[0];
        const programaCodigo = planRow.clave_plan || String(planIdNum);
        const cohorteValor =
          (cohorte && String(cohorte).trim()) ||
          (generacion && String(generacion).trim()) ||
          null;

        const personaBuscada = await client.query(
          `SELECT persona_id, franquicia_id FROM public.personas WHERE LOWER(email_personal) = $1 LIMIT 1`,
          [cleanEmail]
        );

        let personaId;
        let franqEfectiva = franquiciaIdResuelto;
        if (personaBuscada.rows.length > 0) {
          personaId = personaBuscada.rows[0].persona_id;
          franqEfectiva = personaBuscada.rows[0].franquicia_id || franquiciaIdResuelto;
          await client.query(
            `UPDATE public.personas
             SET nombre = COALESCE(NULLIF($1, ''), nombre),
                 apellido_paterno = COALESCE(NULLIF($2, ''), apellido_paterno),
                 apellido_materno = COALESCE(NULLIF($3, ''), apellido_materno),
                 telefono_movil = COALESCE(NULLIF($4, ''), telefono_movil),
                 curp = COALESCE(NULLIF($5, ''), curp),
                 pais_residencia = COALESCE(NULLIF($6, ''), pais_residencia),
                 estado_residencia = COALESCE(NULLIF($7, ''), estado_residencia),
                 ciudad_residencia = COALESCE(NULLIF($8, ''), ciudad_residencia),
                 rfc = COALESCE(NULLIF($9, ''), rfc),
                 tipo_persona = COALESCE(NULLIF($10, ''), tipo_persona),
                 fuente_origen = COALESCE(NULLIF($11, ''), fuente_origen),
                 utm_source = COALESCE(NULLIF($12, ''), utm_source),
                 rol_principal = COALESCE(NULLIF($13, ''), rol_principal),
                 notas = COALESCE(NULLIF($14, ''), notas),
                 franquicia_id = COALESCE(franquicia_id, $15::uuid),
                 updated_at = NOW()
             WHERE persona_id = $16::uuid`,
            [
              nombre ? String(nombre).trim() : '',
              apellido_paterno ? String(apellido_paterno).trim() : '',
              apellido_materno ? String(apellido_materno).trim() : '',
              telefono ? String(telefono).trim() : '',
              curpLimpia || '',
              pais ? String(pais).trim() : '',
              estado ? String(estado).trim() : '',
              ciudad ? String(ciudad).trim() : '',
              rfcLimpio || '',
              tipoPersonaLimpio || '',
              fuenteOrigenLimpia || '',
              utmSourceParaDb || '',
              rolPrincipalLimpio || '',
              notasLimpias || '',
              franqEfectiva,
              personaId
            ]
          );
        } else {
          const personaNueva = await client.query(
            `INSERT INTO public.personas (
               nombre, apellido_paterno, apellido_materno, email_personal, telefono_movil,
               curp, rfc, tipo_persona, pais_residencia, estado_residencia, ciudad_residencia,
               fuente_origen, utm_source, rol_principal, notas, franquicia_id
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::uuid)
             RETURNING persona_id`,
            [
              nombre ? String(nombre).trim() : '',
              apellido_paterno ? String(apellido_paterno).trim() : '',
              apellido_materno ? String(apellido_materno).trim() : null,
              cleanEmail,
              telefono ? String(telefono).trim() : null,
              curpLimpia,
              rfcLimpio,
              tipoPersonaLimpio,
              pais ? String(pais).trim() : null,
              estado ? String(estado).trim() : null,
              ciudad ? String(ciudad).trim() : null,
              fuenteOrigenLimpia,
              utmSourceParaDb,
              rolPrincipalLimpio,
              notasLimpias,
              franqEfectiva
            ]
          );
          personaId = personaNueva.rows[0].persona_id;
        }

        const alumnoBuscado = await client.query(
          `SELECT alumno_id, matricula FROM public.alumnos WHERE persona_id = $1::uuid LIMIT 1`,
          [personaId]
        );

        let alumnoId;
        let matricula;
        if (alumnoBuscado.rows.length > 0) {
          alumnoId = alumnoBuscado.rows[0].alumno_id;
          matricula = alumnoBuscado.rows[0].matricula;
          await client.query(
            `UPDATE public.alumnos
             SET grado_academico_previo = COALESCE(NULLIF($1, ''), grado_academico_previo),
                 institucion_procedencia = COALESCE(NULLIF($2, ''), institucion_procedencia),
                 empresa_actual = COALESCE(NULLIF($3, ''), empresa_actual),
                 puesto_actual = COALESCE(NULLIF($4, ''), puesto_actual),
                 franquicia_id = COALESCE(franquicia_id, $5::uuid),
                 updated_at = NOW()
             WHERE alumno_id = $6::uuid`,
            [
              grado_academico_previo ? String(grado_academico_previo).trim() : '',
              institucion_procedencia ? String(institucion_procedencia).trim() : '',
              empresa_actual ? String(empresa_actual).trim() : '',
              puesto_actual ? String(puesto_actual).trim() : '',
              franqEfectiva,
              alumnoId
            ]
          );
        } else {
          matricula = generarMatricula('BBS');
          const alumnoNuevo = await client.query(
            `INSERT INTO public.alumnos (
               persona_id, matricula, grado_academico_previo,
               institucion_procedencia, empresa_actual, puesto_actual, estatus_general, franquicia_id
             )
             VALUES ($1::uuid, $2, $3, $4, $5, $6, 'activo', $7::uuid)
             RETURNING alumno_id, matricula`,
            [
              personaId,
              matricula,
              grado_academico_previo ? String(grado_academico_previo).trim() : null,
              institucion_procedencia ? String(institucion_procedencia).trim() : null,
              empresa_actual ? String(empresa_actual).trim() : null,
              puesto_actual ? String(puesto_actual).trim() : null,
              franqEfectiva
            ]
          );
          alumnoId = alumnoNuevo.rows[0].alumno_id;
          matricula = alumnoNuevo.rows[0].matricula;
        }

        const inscripcionNueva = await client.query(
          `INSERT INTO public.inscripciones_programa (
             alumno_id, plan_id, ciclo_ingreso_id, generacion, fecha_inscripcion, utm_source, franquicia_id
           )
           VALUES ($1::uuid, $2::int, $3::int, $4, CURRENT_DATE, $5, $6::uuid)
           ON CONFLICT (alumno_id, plan_id) DO UPDATE
           SET ciclo_ingreso_id = EXCLUDED.ciclo_ingreso_id,
               generacion = COALESCE(NULLIF(EXCLUDED.generacion, ''), public.inscripciones_programa.generacion),
               utm_source = COALESCE(NULLIF(EXCLUDED.utm_source, ''), public.inscripciones_programa.utm_source),
               franquicia_id = COALESCE(public.inscripciones_programa.franquicia_id, EXCLUDED.franquicia_id),
               fecha_inscripcion = CURRENT_DATE,
               updated_at = NOW()
           RETURNING *`,
          [
            alumnoId,
            planIdNum,
            cicloIdNum,
            cohorteValor,
            utmSourceParaDb,
            franqEfectiva
          ]
        );

        const inscripcionCreada = inscripcionNueva.rows[0];
        const nombreCompleto = [nombre, apellido_paterno, apellido_materno]
          .filter(Boolean)
          .join(' ')
          .trim();

        let atribucionRegistrada = null;
        if (codigoReferidoParaDb || utmSourceParaDb) {
          atribucionRegistrada = await registrarAtribucionSiAplica(client, {
            codigoReferido: codigoReferidoParaDb,
            codigoAlianza: codigoUnicoAlianza,
            personaId,
            prospectoId: personaId,
            alumnoId,
            inscripcionId: inscripcionCreada.inscripcion_id,
            correoProspecto: cleanEmail,
            nombreProspecto: nombreCompleto || cleanEmail,
            programaCodigo,
            origenCanal: codigoReferidoLimpio ? 'codigo_referido' : 'enlace',
            utmSource: utmSourceParaDb,
            utmMedium: utm_medium ? String(utm_medium).trim() : null,
            utmCampaign: utm_campaign ? String(utm_campaign).trim() : null,
            metadata: {
              inscripcion_id: inscripcionCreada.inscripcion_id,
              plan_id: planIdNum,
              ciclo_ingreso_id: cicloIdNum,
              matricula,
              codigo_alianza: codigoUnicoAlianza || null,
              franquicia_id: franqEfectiva
            }
          });
        }

        const idInscripcionOpaco = String(inscripcionCreada.inscripcion_id);
        const numGrupo = Number(numero_personas_grupo) > 0 ? Number(numero_personas_grupo) : 1;
        const escalonNum = escalon_aplicado != null && escalon_aplicado !== '' ? Number(escalon_aplicado) : null;

        let alianzaCodigoRow = null;
        if (codigoUnicoAlianza) {
          alianzaCodigoRow = await upsertAlianzaCodigo(client, {
            codigo: codigoUnicoAlianza,
            estado: 'canjeado',
            escalonAplicado: escalonNum,
            grupoTamano: numGrupo,
            programaCodigo,
            cohorteCodigo: cohorteValor,
            inscripcionRefOpaco: idInscripcionOpaco
          });
        }

        return {
          personaId,
          alumnoId,
          matricula,
          programaCodigo,
          cohorteValor,
          inscripcionCreada,
          atribucionRegistrada,
          alianzaCodigoRow,
          idInscripcionOpaco,
          numGrupo,
          escalonNum,
          franqEfectiva
        };
      });

      const {
        personaId,
        alumnoId,
        matricula,
        programaCodigo,
        cohorteValor,
        inscripcionCreada,
        atribucionRegistrada,
        alianzaCodigoRow,
        idInscripcionOpaco,
        numGrupo,
        escalonNum,
        franqEfectiva
      } = txResult;

      let alianzaEventosEncolados = false;
      if (codigoUnicoAlianza) {
        try {
          await alianzaService.encolarEvento({
            idEvento: `canje-${idInscripcionOpaco}-${codigoUnicoAlianza}`,
            tipo: 'codigo.canjeado',
            codigo: codigoUnicoAlianza,
            datos: {
              programa: programaCodigo,
              id_inscripcion: idInscripcionOpaco
            }
          });

          await alianzaService.encolarEvento({
            idEvento: `insc-${idInscripcionOpaco}-${codigoUnicoAlianza}`,
            tipo: 'inscripcion.registrada',
            codigo: codigoUnicoAlianza,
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

      const apellidoCompleto = [apellido_paterno, apellido_materno].filter(Boolean).join(' ').trim();
      const postTxCtx = resolverTxContext(req, franqEfectiva);

      try {
        const hsResult = await enviarAHubSpot({
          email: cleanEmail,
          nombre: nombre ? String(nombre).trim() : '',
          apellido: apellidoCompleto,
          telefono: telefono ? String(telefono).trim() : '',
          passwordHash,
          matricula,
          planId: planIdNum,
          generacion: cohorteValor,
          inscripcionId: inscripcionCreada.inscripcion_id,
          utmSource: utmSourceParaDb,
          codigoReferido: codigoReferidoParaDb,
          rfc: rfcLimpio,
          tipoPersona: tipoPersonaLimpio,
          curp: curpLimpia
        });

        await withTenantTransaction(pool, postTxCtx, async (client) => {
          if (hsResult.contactId) {
            await client.query(
              `UPDATE public.personas
               SET hubspot_contact_id = $1,
                   hubspot_last_synced_at = NOW(),
                   updated_at = NOW()
               WHERE persona_id = $2::uuid`,
              [String(hsResult.contactId), personaId]
            );
          }

          if (hsResult.dealId && hsResult.dealId !== 'omitido_sin_scope_deals') {
            await client.query(
              `UPDATE public.inscripciones_programa
               SET hubspot_deal_id = $1,
                   hubspot_pipeline_stage = $2,
                   updated_at = NOW()
               WHERE inscripcion_id = $3::uuid`,
              [String(hsResult.dealId), hsResult.stage, inscripcionCreada.inscripcion_id]
            );
          }

          await client.query(
            `INSERT INTO public.hubspot_sync_logs (
               entidad, registro_local_id, hubspot_object_id, direccion, evento, payload_json, estatus_sync
             )
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
            [
              'inscripciones_programa',
              String(inscripcionCreada.inscripcion_id),
              String(hsResult.contactId || hsResult.dealId || 'sin_id'),
              'db_a_hubspot',
              'crear_inscripcion_contacto',
              JSON.stringify({
                ...hsResult,
                utm_source: utmSourceParaDb,
                codigo_referido: codigoReferidoParaDb,
                codigo_alianza: codigoUnicoAlianza || null,
                atribucion_id: atribucionRegistrada?.atribucion_id || null,
                franquicia_id: franqEfectiva,
                password_hash_enviado: Boolean(passwordHash)
              }),
              'exitoso'
            ]
          );
        }).catch(() => {});

        return res.status(201).json({
          ok: true,
          persona_id: personaId,
          alumno_id: alumnoId,
          matricula,
          curp: curpLimpia,
          rfc: rfcLimpio,
          tipo_persona: tipoPersonaLimpio,
          fuente_origen: fuenteOrigenLimpia,
          rol_principal: rolPrincipalLimpio,
          franquicia_id: franqEfectiva,
          codigo_alianza: codigoUnicoAlianza,
          alianza_codigo: alianzaCodigoRow,
          alianza_eventos_encolados: alianzaEventosEncolados,
          utm_source: utmSourceParaDb,
          codigo_referido: codigoReferidoParaDb,
          atribucion: atribucionRegistrada,
          inscripcion: {
            ...inscripcionCreada,
            hubspot_contact_id: hsResult.contactId || 'sin_contacto',
            hubspot_deal_id: hsResult.dealId,
            hubspot_pipeline_stage: hsResult.stage
          }
        });
      } catch (hsError) {
        console.error('Error sincronizando con HubSpot:', hsError);

        await withTenantTransaction(pool, postTxCtx, async (client) => {
          await client.query(
            `INSERT INTO public.hubspot_sync_logs (
               entidad, registro_local_id, hubspot_object_id, direccion, evento, payload_json, estatus_sync, mensaje_error
             )
             VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
            [
              'inscripciones_programa',
              String(inscripcionCreada.inscripcion_id),
              'sin_id',
              'db_a_hubspot',
              'crear_inscripcion_contacto',
              JSON.stringify({
                email: cleanEmail,
                plan_id: planIdNum,
                generacion: cohorteValor,
                utm_source: utmSourceParaDb,
                codigo_referido: codigoReferidoParaDb,
                codigo_alianza: codigoUnicoAlianza || null,
                atribucion_id: atribucionRegistrada?.atribucion_id || null,
                franquicia_id: franqEfectiva
              }),
              'error',
              hsError.message
            ]
          );
        }).catch(() => {});

        return res.status(201).json({
          ok: true,
          warning: 'Guardado en PostgreSQL; pendiente sincronizar con HubSpot',
          hubspot_error: hsError.message,
          persona_id: personaId,
          alumno_id: alumnoId,
          matricula,
          curp: curpLimpia,
          rfc: rfcLimpio,
          tipo_persona: tipoPersonaLimpio,
          fuente_origen: fuenteOrigenLimpia,
          rol_principal: rolPrincipalLimpio,
          franquicia_id: franqEfectiva,
          codigo_alianza: codigoUnicoAlianza,
          alianza_codigo: alianzaCodigoRow,
          alianza_eventos_encolados: alianzaEventosEncolados,
          utm_source: utmSourceParaDb,
          codigo_referido: codigoReferidoParaDb,
          atribucion: atribucionRegistrada,
          inscripcion: inscripcionCreada
        });
      }
    } catch (error) {
      console.error('Error guardando en PostgreSQL:', error);
      if (error.code === '42501') {
        return res.status(403).json({
          ok: false,
          error: 'Operación bloqueada por política RLS multi-tenant'
        });
      }
      return res.status(error.statusCode || 500).json({ ok: false, error: error.message, code: error.code || null });
    }
  });

  router.get('/:personaId', async (req, res) => {
    const { personaId } = req.params;
    if (!esUuid(personaId)) {
      return res.status(400).json({ ok: false, error: 'personaId inválido' });
    }

    const txCtx = resolverTxContext(req);
    const idLimpio = String(personaId).trim();

    try {
      const payload = await withTenantTransaction(pool, txCtx, async (client) => {
        const pRes = await client.query(
          `SELECT * FROM public.personas WHERE persona_id = $1::uuid`,
          [idLimpio]
        );
        if (!pRes.rows.length) {
          return null;
        }

        const [aRes, dRes, insRes] = await Promise.all([
          client.query(`SELECT * FROM public.alumnos WHERE persona_id = $1::uuid`, [idLimpio]),
          client.query(`SELECT * FROM public.docentes WHERE persona_id = $1::uuid`, [idLimpio]),
          client.query(
            `SELECT ip.*, pe.nombre_plan, pe.clave_plan, ce.nombre_ciclo, ce.codigo_ciclo
             FROM public.inscripciones_programa ip
             JOIN public.alumnos a ON a.alumno_id = ip.alumno_id
             LEFT JOIN public.planes_estudio pe ON pe.plan_id = ip.plan_id
             LEFT JOIN public.ciclos_escolares ce ON ce.ciclo_id = ip.ciclo_ingreso_id
             WHERE a.persona_id = $1::uuid
             ORDER BY ip.fecha_inscripcion DESC`,
            [idLimpio]
          )
        ]);

        return {
          persona: pRes.rows[0],
          alumno: aRes.rows[0] || null,
          docente: dRes.rows[0] || null,
          inscripciones_programa: insRes.rows
        };
      });

      if (!payload) {
        return res.status(404).json({ ok: false, error: 'Persona no encontrada' });
      }

      return res.json({ ok: true, data: payload });
    } catch (err) {
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  router.patch('/:id', async (req, res) => {
    const personaId = req.params.id;
    if (!esUuid(personaId)) {
      return res.status(400).json({ ok: false, error: 'personaId inválido' });
    }

    const txCtx = resolverTxContext(req);

    try {
      const updated = await withTenantTransaction(pool, txCtx, async (client) => {
        const catalogo = await obtenerCatalogoRoles(client);
        const body = req.body || {};
        const updates = [];
        const params = [];
        let idx = 1;

        let nuevoRolNormalizado = null;
        if (Object.prototype.hasOwnProperty.call(body, 'rol_principal')) {
          nuevoRolNormalizado = String(body.rol_principal || '').trim().toLowerCase();
          if (!nuevoRolNormalizado || !catalogo.has(nuevoRolNormalizado)) {
            const err = new Error('Rol principal no válido en catálogo');
            err.statusCode = 400;
            throw err;
          }
          updates.push(`rol_principal = $${idx++}`);
          params.push(nuevoRolNormalizado);
        }

        const camposPermitidos = [
          'nombre', 'apellido_paterno', 'apellido_materno', 'email_personal',
          'telefono_movil', 'curp', 'rfc', 'tipo_persona', 'empresa_actual',
          'puesto_actual', 'pais_residencia', 'estado_residencia',
          'ciudad_residencia', 'fuente_origen', 'utm_source', 'notas'
        ];
        for (const campo of camposPermitidos) {
          if (Object.prototype.hasOwnProperty.call(body, campo)) {
            updates.push(`${campo} = $${idx++}`);
            params.push(body[campo]);
          }
        }

        if (!updates.length) {
          const err = new Error('Sin campos para actualizar');
          err.statusCode = 400;
          throw err;
        }

        updates.push(`updated_at = NOW()`);
        params.push(personaId);

        const { rows } = await client.query(
          `UPDATE public.personas
              SET ${updates.join(', ')}
            WHERE persona_id = $${idx}::uuid
            RETURNING *`,
          params
        );

        if (!rows.length) {
          const err = new Error('Persona no encontrada');
          err.statusCode = 404;
          throw err;
        }

        const syncRoles = body.sync_persona_roles !== false;
        if (nuevoRolNormalizado && syncRoles) {
          await client.query(
            `INSERT INTO public.persona_roles (persona_id, rol, activo)
             VALUES ($1::uuid, $2, true)
             ON CONFLICT (persona_id, rol)
             DO UPDATE SET activo = true`,
            [personaId, nuevoRolNormalizado]
          );
        }

        return rows[0];
      });

      return res.json({ ok: true, data: updated });
    } catch (err) {
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS multi-tenant' });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  router.post('/:personaId/matricular', async (req, res) => {
    const { personaId } = req.params;
    return ejecutarMatriculaPersona(personaId, req.body || {}, req, res);
  });

  router.post('/:personaId/asignar-docente', async (req, res) => {
    const { personaId } = req.params;
    if (!esUuid(personaId)) {
      return res.status(400).json({ ok: false, error: 'personaId inválido' });
    }

    const body = req.body || {};
    const txCtx = resolverTxContext(req);
    const idLimpio = String(personaId).trim();

    try {
      const docente = await withTenantTransaction(pool, txCtx, async (client) => {
        const pRes = await client.query(
          `SELECT * FROM public.personas WHERE persona_id = $1::uuid`,
          [idLimpio]
        );
        if (!pRes.rows.length) {
          const err = new Error('Persona no encontrada');
          err.statusCode = 404;
          throw err;
        }

        const dExist = await client.query(
          `SELECT * FROM public.docentes WHERE persona_id = $1::uuid LIMIT 1`,
          [idLimpio]
        );

        let docRow;
        if (dExist.rows.length) {
          const updD = await client.query(
            `UPDATE public.docentes
             SET grado_academico = COALESCE($1, grado_academico),
                 especialidad = COALESCE($2, especialidad),
                 tipo_contratacion = COALESCE($3, tipo_contratacion),
                 estatus = COALESCE($4, estatus),
                 updated_at = NOW()
             WHERE docente_id = $5::uuid
             RETURNING *`,
            [
              body.grado_academico !== undefined ? limpiarTexto(body.grado_academico, 120) : null,
              body.especialidad !== undefined ? limpiarTexto(body.especialidad, 180) : null,
              body.tipo_contratacion !== undefined ? limpiarTexto(body.tipo_contratacion, 60) : null,
              body.estatus_docente !== undefined ? limpiarTexto(body.estatus_docente, 30) : 'activo',
              dExist.rows[0].docente_id
            ]
          );
          docRow = updD.rows[0];
        } else {
          const numeroEmpleado = limpiarTexto(body.numero_empleado, 40) || generarNumeroEmpleado('DOC');
          const insD = await client.query(
            `INSERT INTO public.docentes (
               persona_id, numero_empleado, grado_academico, especialidad, tipo_contratacion, estatus
             )
             VALUES ($1::uuid, $2, $3, $4, $5, 'activo')
             RETURNING *`,
            [
              idLimpio,
              numeroEmpleado,
              limpiarTexto(body.grado_academico, 120),
              limpiarTexto(body.especialidad, 180),
              limpiarTexto(body.tipo_contratacion, 60) || 'asignatura'
            ]
          );
          docRow = insD.rows[0];
        }

        await client.query(
          `UPDATE public.personas
           SET rol_principal = CASE WHEN rol_principal = 'alumno' THEN 'alumno_docente' ELSE 'docente' END,
               updated_at = NOW()
           WHERE persona_id = $1::uuid`,
          [idLimpio]
        );

        await registrarBitacora(client, {
          accion: 'asignar_docente',
          entidad: 'docentes',
          registroId: docRow.docente_id,
          usuarioActor: body.usuario_actor,
          detalle: { persona_id: personaId }
        });

        return docRow;
      });

      return res.status(201).json({
        ok: true,
        data: docente
      });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ ok: false, error: 'Ya existe un docente con ese número de empleado' });
      }
      if (err.code === '42501') {
        return res.status(403).json({ ok: false, error: 'Operación bloqueada por política RLS multi-tenant' });
      }
      return res.status(err.statusCode || 500).json({ ok: false, error: err.message });
    }
  });

  return router;
}

createPersonasRouter.enviarAHubSpot = enviarAHubSpot;
module.exports = createPersonasRouter;

const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const {
  withTenantTransaction,
  assertValidUuid,
} = require('../middleware/tenantContext');
const {
  createAlianzaCodigosService,
  normalizarCodigoAlianza,
} = require('../services/alianzaCodigos.service');

const router = express.Router();
const JWT_SECRET = process.env.JWT_SECRET || 'boardroom_secret_key_2026';

// --- HELPERS DE VALIDACIÓN FISCAL ---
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
    error: "El campo tipo_persona debe ser 'persona_fisica' o 'persona_moral'.",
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

function extraerCodigoAlianza({ codigo_alianza, codigo, utm_source }) {
  const candidatoDirecto =
    (typeof codigo_alianza === 'string' && codigo_alianza.trim() ? codigo_alianza.trim() : null) ||
    (typeof codigo === 'string' && codigo.trim() ? codigo.trim() : null);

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

// --- RESOLUCIÓN FAIL-CLOSED DE FRANQUICIA (ref_token JWT -> codigo_referido -> slug) ---
async function resolverFranquiciaDesdeRequest(clientOrPool, req, { codigoRaw, slugRaw } = {}) {
  if (req?.tenantAuthMode === 'api_key' && req?.tenant?.franquicia_id) {
    return assertValidUuid(String(req.tenant.franquicia_id), 'franquicia_id');
  }

  const body = req?.body || {};
  const rawToken = typeof body.ref_token === 'string' ? body.ref_token.trim().slice(0, 2000) : '';

  if (rawToken) {
    try {
      const decoded = jwt.verify(rawToken, JWT_SECRET);
      if (decoded && decoded.purpose === 'referral_attribution' && decoded.franquicia_id) {
        const { rows } = await clientOrPool.query(
          `SELECT id
           FROM public.franquicias
           WHERE id = $1
             AND estatus = 'activa'
           LIMIT 1`,
          [decoded.franquicia_id]
        );
        if (rows[0]?.id) return assertValidUuid(String(rows[0].id), 'franquicia_id');
      }
    } catch {
      // Token expirado o inválido: no asignar franquicia por token
    }
  }

  const cleanCodigo =
    typeof codigoRaw === 'string' && codigoRaw.trim() ? codigoRaw.trim().slice(0, 120) : null;
  if (cleanCodigo) {
    const { rows } = await clientOrPool.query(
      `SELECT id
       FROM public.franquicias
       WHERE estatus = 'activa'
         AND UPPER(codigo_referido) = UPPER($1)
       LIMIT 1`,
      [cleanCodigo]
    );
    if (rows[0]?.id) return assertValidUuid(String(rows[0].id), 'franquicia_id');
  }

  const cleanSlug =
    typeof slugRaw === 'string' && slugRaw.trim() ? slugRaw.trim().slice(0, 120) : null;
  if (cleanSlug) {
    const { rows } = await clientOrPool.query(
      `SELECT id
       FROM public.franquicias
       WHERE estatus = 'activa'
         AND LOWER(slug) = LOWER($1)
       LIMIT 1`,
      [cleanSlug]
    );
    if (rows[0]?.id) return assertValidUuid(String(rows[0].id), 'franquicia_id');
  }

  return null;
}

// --- FUNCIÓN AUXILIAR PARA ENVIAR A HUBSPOT ---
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
  rfc,
  tipoPersona,
  curp,
}) {
  const token = process.env.HUBSPOT_ACCESS_TOKEN || process.env.HUBSPOT_TOKEN;
  if (!token) {
    throw new Error('Falta HUBSPOT_ACCESS_TOKEN en las variables de entorno');
  }

  const cleanEmail = email.trim().toLowerCase();
  const crearDeals = process.env.HUBSPOT_CREAR_DEALS === 'true';

  const contactProperties = {
    email: cleanEmail,
    firstname: nombre || '',
    lastname: apellido || '',
    phone: telefono || '',
    ...(passwordHash ? { password_hash: passwordHash, military_status: 'Activo' } : {}),
    ...(curp ? { curp } : {}),
    ...(rfc ? { rfc } : {}),
    ...(tipoPersona ? { tipo_persona: tipoPersona } : {}),
  };

  // 1. Crear o localizar/actualizar contacto en HubSpot
  const contactRes = await fetch('https://api.hubapi.com/crm/v3/objects/contacts', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ properties: contactProperties }),
  });

  let contactId = null;
  const contactData = await contactRes.json();

  if (contactRes.ok) {
    contactId = String(contactData.id);
  } else if (contactRes.status === 409) {
    const searchRes = await fetch('https://api.hubapi.com/crm/v3/objects/contacts/search', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        filterGroups: [
          {
            filters: [{ propertyName: 'email', operator: 'EQ', value: cleanEmail }],
          },
        ],
        limit: 1,
      }),
    });
    const searchData = await searchRes.json();
    contactId = searchData?.results?.[0]?.id ? String(searchData.results[0].id) : null;

    if (contactId) {
      const updateRes = await fetch(
        `https://api.hubapi.com/crm/v3/objects/contacts/${encodeURIComponent(contactId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ properties: contactProperties }),
        }
      );

      if (!updateRes.ok) {
        const updateErr = await updateRes.text();
        throw new Error(`Error actualizando contacto HubSpot (${updateRes.status}): ${updateErr}`);
      }
    }
  } else {
    throw new Error(`Error contacto HubSpot (${contactRes.status}): ${JSON.stringify(contactData)}`);
  }

  // 2. Crear deal solo si está habilitado explícitamente
  let dealId = 'omitido_sin_scope_deals';
  let stage = null;

  if (crearDeals) {
    const dealProperties = {
      dealname: `${nombre || cleanEmail} - Plan ${planId}${generacion ? ` (${generacion})` : ''}`,
    };
    if (process.env.HUBSPOT_PIPELINE_ID) {
      dealProperties.pipeline = process.env.HUBSPOT_PIPELINE_ID;
    }
    if (process.env.HUBSPOT_STAGE_INSCRITO) {
      dealProperties.dealstage = process.env.HUBSPOT_STAGE_INSCRITO;
    }

    const dealRes = await fetch('https://api.hubapi.com/crm/v3/objects/deals', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ properties: dealProperties }),
    });

    const dealData = await dealRes.json();
    if (!dealRes.ok) {
      throw new Error(`Error deal HubSpot (${dealRes.status}): ${JSON.stringify(dealData)}`);
    }

    dealId = String(dealData.id);
    stage = dealData.properties?.dealstage || null;

    if (contactId) {
      const assocRes = await fetch(
        `https://api.hubapi.com/crm/v3/objects/deals/${encodeURIComponent(dealId)}/associations/contacts/${encodeURIComponent(contactId)}/3`,
        {
          method: 'PUT',
          headers: { Authorization: `Bearer ${token}` },
        }
      );
      if (!assocRes.ok) {
        const assocErr = await assocRes.text();
        console.warn('No se pudo asociar deal con contacto en HubSpot:', assocRes.status, assocErr);
      }
    }
  }

  return {
    contactId: contactId || null,
    dealId,
    stage,
    inscripcionId,
    matricula,
    planId,
    generacion,
    utm_source: utmSource || null,
    codigo_referido: utmSource || null,
  };
}

module.exports = (pool) => {
  const alianzaService = createAlianzaCodigosService(pool);

  router.post('/registro-alumno-db', async (req, res) => {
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
      franquicia_slug,
      slug_franquicia,
      utm_medium,
      utm_campaign,
      codigo_alianza,
      codigo,
      escalon_aplicado,
      numero_personas_grupo,
    } = req.body || {};

    const rawReferencia =
      utm_source || codigo_referido || req.headers['x-referral-source'] || '';
    const utmSourceLimpio =
      typeof rawReferencia === 'string' && rawReferencia.trim() ? rawReferencia.trim() : null;

    const codigoAlianzaLimpio = extraerCodigoAlianza({
      codigo_alianza,
      codigo,
      utm_source: utmSourceLimpio,
    });

    const utmSourceEfectivo = utmSourceLimpio || codigoAlianzaLimpio || null;
    const slugFranquicia =
      (typeof franquicia_slug === 'string' && franquicia_slug.trim()) ||
      (typeof slug_franquicia === 'string' && slug_franquicia.trim()) ||
      null;

    const planIdNum = Number(plan_id);
    const cicloIdNum = Number(ciclo_ingreso_id);

    if (
      !email ||
      !Number.isInteger(planIdNum) ||
      planIdNum <= 0 ||
      !Number.isInteger(cicloIdNum) ||
      cicloIdNum <= 0
    ) {
      return res.status(400).json({
        ok: false,
        error: 'Faltan email, plan_id o ciclo_ingreso_id válido',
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

    const curpLimpia =
      typeof curp === 'string' && curp.trim() ? curp.trim().toUpperCase() : null;
    const fuenteOrigenLimpia =
      typeof fuente_origen === 'string' && fuente_origen.trim()
        ? fuente_origen.trim()
        : 'registro_alumno_db';
    const rolPrincipalLimpio =
      typeof rol_principal === 'string' && rol_principal.trim()
        ? rol_principal.trim()
        : 'alumno';
    const notasLimpias =
      typeof notas === 'string' && notas.trim() ? notas.trim() : null;

    const cleanEmail = String(email).trim().toLowerCase();
    const passwordHash =
      typeof password === 'string' && password.length > 0
        ? await bcrypt.hash(password, 10)
        : null;

    try {
      const franquiciaIdResuelto = await resolverFranquiciaDesdeRequest(pool, req, {
        codigoRaw: codigo_referido || utmSourceLimpio,
        slugRaw: slugFranquicia,
      });

      const txCtx = franquiciaIdResuelto
        ? { tenantId: franquiciaIdResuelto, isMatrixAdmin: false, failClosed: false }
        : { tenantId: null, isMatrixAdmin: false, failClosed: true };

      const txResult = await withTenantTransaction(pool, txCtx, async (client) => {
        const [planCheck, cicloCheck] = await Promise.all([
          client.query(
            'SELECT plan_id, clave_plan, nombre_plan FROM public.planes_estudio WHERE plan_id = $1::int',
            [planIdNum]
          ),
          client.query(
            'SELECT ciclo_id FROM public.ciclos_escolares WHERE ciclo_id = $1::int',
            [cicloIdNum]
          ),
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

        // 1. Persona
        const personaBuscada = await client.query(
          `SELECT persona_id FROM public.personas WHERE LOWER(email_personal) = $1 LIMIT 1`,
          [cleanEmail]
        );

        let personaId;
        if (personaBuscada.rows.length > 0) {
          personaId = personaBuscada.rows[0].persona_id;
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
              utmSourceEfectivo || '',
              rolPrincipalLimpio || '',
              notasLimpias || '',
              franquiciaIdResuelto,
              personaId,
            ]
          );
        } else {
          const personaNueva = await client.query(
            `INSERT INTO public.personas (
               nombre, apellido_paterno, apellido_materno, email_personal, telefono_movil,
               curp, pais_residencia, estado_residencia, ciudad_residencia, rfc, tipo_persona,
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
              pais ? String(pais).trim() : null,
              estado ? String(estado).trim() : null,
              ciudad ? String(ciudad).trim() : null,
              rfcLimpio,
              tipoPersonaLimpio,
              fuenteOrigenLimpia,
              utmSourceEfectivo,
              rolPrincipalLimpio,
              notasLimpias,
              franquiciaIdResuelto,
            ]
          );
          personaId = personaNueva.rows[0].persona_id;
        }

        // 2. Alumno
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
              franquiciaIdResuelto,
              alumnoId,
            ]
          );
        } else {
          matricula = `BBS-${Date.now().toString().slice(-6)}`;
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
              franquiciaIdResuelto,
            ]
          );
          alumnoId = alumnoNuevo.rows[0].alumno_id;
          matricula = alumnoNuevo.rows[0].matricula;
        }

        // 3. Inscripción al programa
        const inscripcionNueva = await client.query(
          `INSERT INTO public.inscripciones_programa (
             alumno_id, plan_id, ciclo_ingreso_id, generacion, fecha_inscripcion, franquicia_id
           )
           VALUES ($1::uuid, $2::int, $3::int, $4, CURRENT_DATE, $5::uuid)
           ON CONFLICT (alumno_id, plan_id) DO UPDATE
           SET ciclo_ingreso_id = EXCLUDED.ciclo_ingreso_id,
               generacion = COALESCE(NULLIF(EXCLUDED.generacion, ''), public.inscripciones_programa.generacion),
               franquicia_id = COALESCE(public.inscripciones_programa.franquicia_id, EXCLUDED.franquicia_id),
               fecha_inscripcion = CURRENT_DATE,
               updated_at = NOW()
           RETURNING *`,
          [alumnoId, planIdNum, cicloIdNum, cohorteValor, franquiciaIdResuelto]
        );

        const inscripcionCreada = inscripcionNueva.rows[0];
        const nombreCompleto = [nombre, apellido_paterno, apellido_materno]
          .filter(Boolean)
          .join(' ')
          .trim();

        // 4. Registrar atribución en public.atribuciones_referido si existe utm_source / codigo_referido / codigo_alianza
        const referenciaParaAtribucion = utmSourceEfectivo;
        let atribucionRegistrada = null;
        if (referenciaParaAtribucion) {
          const aliadoRes = await client.query(
            `SELECT aliado_id, codigo_referido
             FROM public.aliados_comerciales
             WHERE UPPER(codigo_referido) = UPPER($1)
                OR (LOWER($1) = 'trantiaxbbs' AND UPPER(codigo_referido) = 'TRANTIA-BBS')
             LIMIT 1`,
            [referenciaParaAtribucion]
          );

          const aliadoId = aliadoRes.rows[0]?.aliado_id || null;
          const codigoParaAtribucion = aliadoRes.rows[0]?.codigo_referido || referenciaParaAtribucion;

          const atribucionRes = await client.query(
            `INSERT INTO public.atribuciones_referido (
               aliado_id,
               codigo_referido,
               prospecto_id,
               alumno_id,
               correo_prospecto,
               nombre_prospecto,
               programa_codigo,
               origen_canal,
               utm_source,
               utm_medium,
               utm_campaign,
               metadata,
               estatus_atribucion,
               atribuido_at,
               expira_at
             )
             VALUES (
               $1::uuid,
               $2,
               $3::uuid,
               $4::uuid,
               $5,
               $6,
               $7,
               'enlace',
               $8,
               $9,
               $10,
               $11::jsonb,
               'activa',
               NOW(),
               NOW() + INTERVAL '8 days'
             )
             RETURNING *`,
            [
              aliadoId,
              codigoParaAtribucion,
              personaId,
              alumnoId,
              cleanEmail,
              nombreCompleto || cleanEmail,
              programaCodigo,
              utmSourceEfectivo,
              utm_medium ? String(utm_medium).trim() : null,
              utm_campaign ? String(utm_campaign).trim() : null,
              JSON.stringify({
                inscripcion_id: inscripcionCreada.inscripcion_id,
                plan_id: planIdNum,
                ciclo_ingreso_id: cicloIdNum,
                matricula,
                codigo_alianza: codigoAlianzaLimpio || null,
                franquicia_id: franquiciaIdResuelto,
              }),
            ]
          );
          atribucionRegistrada = atribucionRes.rows[0];
        }

        return {
          personaId,
          alumnoId,
          matricula,
          programaCodigo,
          cohorteValor,
          inscripcionCreada,
          atribucionRegistrada,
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
      } = txResult;

      // 5. Encolar y despachar eventos de la alianza sin datos personales (no bloquea el flujo)
      let alianzaEventosEncolados = false;
      if (codigoAlianzaLimpio) {
        try {
          const idInscripcionOpaco = String(inscripcionCreada.inscripcion_id);
          const numGrupo = Number(numero_personas_grupo) > 0 ? Number(numero_personas_grupo) : 1;
          const escalonNum =
            escalon_aplicado != null && escalon_aplicado !== '' ? Number(escalon_aplicado) : null;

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
                idInscripcionOpaco,
              ]
            );
          });

          await alianzaService.encolarEvento({
            idEvento: `canje-${idInscripcionOpaco}-${codigoAlianzaLimpio}`,
            tipo: 'codigo.canjeado',
            codigo: codigoAlianzaLimpio,
            datos: {
              programa: programaCodigo,
              id_inscripcion: idInscripcionOpaco,
            },
          });

          await alianzaService.encolarEvento({
            idEvento: `insc-${idInscripcionOpaco}-${codigoAlianzaLimpio}`,
            tipo: 'inscripcion.registrada',
            codigo: codigoAlianzaLimpio,
            datos: {
              programa: programaCodigo,
              cohorte: cohorteValor,
              escalon_aplicado: escalonNum,
              numero_personas_grupo: numGrupo,
            },
          });

          await alianzaService.procesarColaPendientes(10);
          alianzaEventosEncolados = true;
        } catch (alianzaErr) {
          console.warn('Evento de alianza pendiente de reintento:', alianzaErr.message);
        }
      }

      const apellidoCompleto = [apellido_paterno, apellido_materno].filter(Boolean).join(' ').trim();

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
          utmSource: utmSourceEfectivo,
          rfc: rfcLimpio,
          tipoPersona: tipoPersonaLimpio,
          curp: curpLimpia,
        });

        await withTenantTransaction(pool, txCtx, async (client) => {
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
                utm_source: utmSourceEfectivo,
                codigo_referido: utmSourceEfectivo,
                atribucion_id: atribucionRegistrada?.atribucion_id || null,
                franquicia_id: franquiciaIdResuelto,
                password_hash_enviado: Boolean(passwordHash),
              }),
              'exitoso',
            ]
          );
        });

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
          franquicia_id: franquiciaIdResuelto,
          codigo_alianza: codigoAlianzaLimpio,
          alianza_eventos_encolados: alianzaEventosEncolados,
          utm_source: utmSourceEfectivo,
          atribucion: atribucionRegistrada,
          inscripcion: {
            ...inscripcionCreada,
            hubspot_contact_id: hsResult.contactId || 'sin_contacto',
            hubspot_deal_id: hsResult.dealId,
            hubspot_pipeline_stage: hsResult.stage,
          },
        });
      } catch (hsError) {
        console.error('Error sincronizando con HubSpot:', hsError);

        await withTenantTransaction(pool, txCtx, async (client) => {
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
                utm_source: utmSourceEfectivo,
                codigo_referido: utmSourceEfectivo,
                atribucion_id: atribucionRegistrada?.atribucion_id || null,
                franquicia_id: franquiciaIdResuelto,
              }),
              'error',
              hsError.message,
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
          franquicia_id: franquiciaIdResuelto,
          codigo_alianza: codigoAlianzaLimpio,
          alianza_eventos_encolados: alianzaEventosEncolados,
          utm_source: utmSourceEfectivo,
          atribucion: atribucionRegistrada,
          inscripcion: inscripcionCreada,
        });
      }
    } catch (error) {
      if (error.code === '42501') {
        return res.status(403).json({
          ok: false,
          error: 'Operación bloqueada por política RLS multi-tenant',
        });
      }
      console.error('Error guardando en PostgreSQL:', error);
      return res.status(error.statusCode || 500).json({ ok: false, error: error.message });
    }
  });

  return router;
};

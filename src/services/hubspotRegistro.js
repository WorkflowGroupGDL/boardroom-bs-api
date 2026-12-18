const bcrypt = require('bcrypt');

async function enviarAHubSpot({
  email,
  nombre,
  apellido,
  telefono,
  matricula,
  planId,
  generacion,
  inscripcionId,
  utmSource,
  codigoAlianza,
  empresa,
  cargo,
  password,
  passwordHash,
  overwritePassword = false
}) {
  const token = process.env.HUBSPOT_ACCESS_TOKEN || process.env.HUBSPOT_TOKEN;
  if (!token) {
    throw new Error('Falta HUBSPOT_ACCESS_TOKEN en las variables de entorno');
  }

  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) {
    throw new Error('Email requerido para sincronizar con HubSpot');
  }

  let hashedPassword = typeof passwordHash === 'string' && passwordHash.trim()
    ? passwordHash.trim()
    : null;

  if (!hashedPassword && typeof password === 'string' && password.length > 0) {
    hashedPassword = await bcrypt.hash(password, 10);
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json'
  };

  const baseProperties = {
    email: cleanEmail,
    firstname: nombre || '',
    lastname: apellido || '',
    phone: telefono || ''
  };

  const optionalProperties = {
    ...(empresa ? { company: empresa } : {}),
    ...(cargo ? { jobtitle: cargo } : {}),
    ...(matricula ? { matricula_escolar: String(matricula) } : {}),
    ...(utmSource ? { utm_source: String(utmSource) } : {}),
    ...(codigoAlianza ? { codigo_alianza: String(codigoAlianza) } : {})
  };

  const createProperties = {
    ...baseProperties,
    ...optionalProperties,
    ...(hashedPassword ? { password_hash: hashedPassword, military_status: 'Activo' } : {})
  };

  // 1. Crear contacto en HubSpot
  const contactRes = await fetch('https://api.hubapi.com/crm/v3/objects/contacts', {
    method: 'POST',
    headers,
    body: JSON.stringify({ properties: createProperties })
  });

  let contactData = {};
  try {
    contactData = await contactRes.json();
  } catch {
    contactData = {};
  }

  let contactId = null;

  if (contactRes.ok) {
    contactId = String(contactData.id);
  } else if (contactRes.status === 409) {
    // Buscar contacto existente por email
    const searchRes = await fetch('https://api.hubapi.com/crm/v3/objects/contacts/search', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        filterGroups: [
          {
            filters: [{ propertyName: 'email', operator: 'EQ', value: cleanEmail }]
          }
        ],
        properties: ['email', 'password_hash'],
        limit: 1
      })
    });

    const searchData = await searchRes.json().catch(() => ({}));
    const existingContact = searchData?.results?.[0];
    contactId = existingContact?.id ? String(existingContact.id) : null;

    if (contactId) {
      const existingHash = existingContact?.properties?.password_hash;
      const shouldSetPassword =
        Boolean(hashedPassword) && (overwritePassword || !existingHash);

      const patchProperties = {
        firstname: nombre || '',
        lastname: apellido || '',
        phone: telefono || '',
        ...optionalProperties,
        ...(shouldSetPassword ? { password_hash: hashedPassword, military_status: 'Activo' } : {})
      };

      await fetch(`https://api.hubapi.com/crm/v3/objects/contacts/${encodeURIComponent(contactId)}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ properties: patchProperties })
      }).catch(() => {});
    }
  } else if (contactRes.status === 400) {
    // Reintento 1: propiedades base + password_hash (por si falló una propiedad de admisión)
    const retryWithHashProps = {
      ...baseProperties,
      ...(hashedPassword ? { password_hash: hashedPassword, military_status: 'Activo' } : {})
    };

    const retryHashRes = await fetch('https://api.hubapi.com/crm/v3/objects/contacts', {
      method: 'POST',
      headers,
      body: JSON.stringify({ properties: retryWithHashProps })
    });
    const retryHashData = await retryHashRes.json().catch(() => ({}));

    if (retryHashRes.ok) {
      contactId = String(retryHashData.id);
    } else {
      // Reintento 2: solo propiedades base (por si password_hash aún no existe en HubSpot)
      const retryBaseRes = await fetch('https://api.hubapi.com/crm/v3/objects/contacts', {
        method: 'POST',
        headers,
        body: JSON.stringify({ properties: baseProperties })
      });
      const retryBaseData = await retryBaseRes.json().catch(() => ({}));

      if (retryBaseRes.ok) {
        contactId = String(retryBaseData.id);
      } else {
        throw new Error(`Error contacto HubSpot (retry): ${JSON.stringify(retryBaseData)}`);
      }
    }
  } else {
    throw new Error(`Error contacto HubSpot: ${JSON.stringify(contactData)}`);
  }

  return {
    contactId: contactId || 'sin_contacto',
    dealId: null,
    stage: null,
    planId,
    generacion,
    matricula,
    inscripcionId,
    passwordSynced: Boolean(hashedPassword)
  };
}

module.exports = { enviarAHubSpot };

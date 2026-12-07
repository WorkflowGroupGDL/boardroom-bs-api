async function enviarAHubSpot({ email, nombre, apellido, telefono, matricula, planId, generacion, inscripcionId }) {
    const token = process.env.HUBSPOT_ACCESS_TOKEN;
    if (!token) {
      throw new Error('Falta HUBSPOT_ACCESS_TOKEN en las variables de entorno');
    }
  
    // 1. Crear o actualizar contacto en HubSpot
    const contactRes = await fetch('https://api.hubapi.com/crm/v3/objects/contacts', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        properties: {
          email: email.trim().toLowerCase(),
          firstname: nombre || '',
          lastname: apellido || '',
          phone: telefono || ''
        }
      })
    });
  
    let contactId;
    const contactData = await contactRes.json();
  
    if (contactRes.ok) {
      contactId = contactData.id;
    } else if (contactRes.status === 409 && contactData?.message) {
      // Si el contacto ya existe por email, HubSpot suele indicar el ID existente o podemos buscarlo
      const searchRes = await fetch('https://api.hubapi.com/crm/v3/objects/contacts/search', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          filterGroups: [
            {
              filters: [{ propertyName: 'email', operator: 'EQ', value: email.trim().toLowerCase() }]
            }
          ]
        })
      });
      const searchData = await searchRes.json();
      contactId = searchData?.results?.[0]?.id || 'sin_contacto';
    } else {
      throw new Error(`Error contacto HubSpot: ${JSON.stringify(contactData)}`);
    }
  
    // 2. Crear negocio (Deal) y asociarlo al contacto
    const dealRes = await fetch('https://api.hubapi.com/crm/v3/objects/deals', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        properties: {
          dealname: `${nombre || email} - Plan ${planId}${generacion ? ` (${generacion})` : ''}`,
          ...(process.env.HUBSPOT_PIPELINE_ID ? { pipeline: process.env.HUBSPOT_PIPELINE_ID } : {}),
          ...(process.env.HUBSPOT_STAGE_INSCRITO ? { dealstage: process.env.HUBSPOT_STAGE_INSCRITO } : {})
        },
        associations: contactId !== 'sin_contacto'
          ? [
              {
                to: { id: contactId },
                types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 3 }]
              }
            ]
          : []
      })
    });
  
    const dealData = await dealRes.json();
    if (!dealRes.ok) {
      throw new Error(`Error deal HubSpot: ${JSON.stringify(dealData)}`);
    }
  
    return {
      contactId,
      dealId: dealData.id,
      stage: dealData.properties?.dealstage || null,
      inscripcionId
    };
  }
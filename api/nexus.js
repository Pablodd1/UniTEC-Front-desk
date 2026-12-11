// POST /api/nexus — registra/actualiza el contacto en CRM Nexus (Google AppSheet).
//
// Integración server-side con la AppSheet REST API:
//   POST https://api.appsheet.com/api/v1/apps/{appId}/tables/{table}/Action
//   Header: ApplicationAccessKey: <key>
//
// Requisito del cliente (2026-12-11): registrar automáticamente los contactos en Nexus
// con motivo de la solicitud + historial de la conversación, y solo considerar "registrado"
// cuando la API confirme técnicamente (AddRows devuelve el RowNumber de la fila creada).
//
// Fails-safe: sin NEXUS_APP_ID / NEXUS_ACCESS_KEY el endpoint responde {configured:false}
// y el flujo de escalamiento sigue idéntico. La escritura nunca bloquea la alerta.
//
// Variables de entorno:
//   NEXUS_APP_ID       (obligatoria)  — App ID (parte final del URL de la app en AppSheet)
//   NEXUS_ACCESS_KEY   (obligatoria)  — ApplicationAccessKey (AppSheet → Integrations → API)
//   NEXUS_TABLE        (opcional)     — tabla destino, default 'Contactos'
//   NEXUS_COL_*        (opcionales)   — mapeo de columnas: NEXUS_COL_NAME, NEXUS_COL_PHONE,
//                                       NEXUS_COL_CITY, NEXUS_COL_EMAIL, NEXUS_COL_MOTIVO,
//                                       NEXUS_COL_HISTORIAL, NEXUS_COL_BRAND, NEXUS_COL_SESION
//
// Body: { sessionId, name, phone, city, email, motivo, historial: [{role,text}], brand,
//         dryRun?: true }
//   dryRun=true hace un Action=Find que NO escribe: sirve para validar conectividad y
//   mapeo de columnas sin ensuciar el CRM.

import { getDoc, setDoc } from './_firestore-rest.js';

const APPSHEET_BASE = 'https://api.appsheet.com/api/v1/apps';

// ── Mapeo de columnas: defaults hispanos estándar, ajustables por env ────────────
function colMap() {
  return {
    name: process.env.NEXUS_COL_NAME || 'Nombre',
    phone: process.env.NEXUS_COL_PHONE || 'Telefono',
    city: process.env.NEXUS_COL_CITY || 'Ciudad',
    email: process.env.NEXUS_COL_EMAIL || 'Correo',
    motivo: process.env.NEXUS_COL_MOTIVO || 'Motivo',
    historial: process.env.NEXUS_COL_HISTORIAL || 'Historial',
    brand: process.env.NEXUS_COL_BRAND || 'Marca',
    sesion: process.env.NEXUS_COL_SESION || 'Sesion',
  };
}

function nexusConfig() {
  const appId = String(process.env.NEXUS_APP_ID || '').trim();
  const key = String(process.env.NEXUS_ACCESS_KEY || '').trim();
  return {
    configured: Boolean(appId && key),
    appId,
    key,
    table: String(process.env.NEXUS_TABLE || 'Contactos').trim() || 'Contactos',
  };
}

function formatHistorial(historial, cols) {
  const turns = Array.isArray(historial) ? historial.slice(-10) : [];
  if (!turns.length) return '';
  return turns
    .map((t) => {
      const who = t?.role === 'user' ? 'Cliente' : t?.role === 'staff' ? 'Asesor' : 'Bot';
      return `${who}: ${String(t?.text || '').replace(/\s+/g, ' ').slice(0, 220)}`;
    })
    .join('\n')
    .slice(0, 1600);
}

// ── Núcleo compartido (lo usa el handler y notify-escalation) ────────────────────
export async function writeNexusContact(input = {}) {
  const cfg = nexusConfig();
  if (!cfg.configured) {
    return { configured: false, ok: false, skipped: 'not_configured' };
  }

  const {
    sessionId = '', name = '', phone = '', city = '', email = '',
    motivo = '', historial, brand = '', dryRun = false,
  } = input;

  // Sin ningún dato de contacto no hay qué registrar.
  if (!dryRun && !String(phone || '').trim() && !String(email || '').trim() && !String(name || '').trim()) {
    return { configured: true, ok: false, skipped: 'no_data' };
  }

  const cols = colMap();

  // Dedupe 90 s por sesión (mismo criterio que el resto de escalamientos): la captura
  // de datos dispara UN registro, no uno por reintento.
  let deduped = false;
  if (sessionId) {
    try {
      const prev = await getDoc(`conversations/${sessionId}`);
      const lastAt = Date.parse(prev?.fields?.lastNexusAt || '') || 0;
      if (lastAt && Date.now() - lastAt < 90000) {
        deduped = true;
        return { configured: true, ok: true, deduped: true, lastNexusAt: prev?.fields?.lastNexusAt };
      }
    } catch {
      // best-effort: un fallo de dedupe no bloquea la escritura
    }
  }

  let action;
  let body;
  if (dryRun) {
    // Find que no puede devolver filas: valida appId + tabla + columnas SIN escribir.
    action = 'Find';
    body = {
      Action: 'Find',
      Properties: { Locale: 'es-CO' },
      Selector: `FILTER(${cfg.table}, [${cols.sesion}] = "__nexus_probe_never__")`,
      RowKeys: [],
    };
  } else {
    const row = {};
    if (name) row[cols.name] = String(name).slice(0, 120);
    if (phone) row[cols.phone] = String(phone).slice(0, 40);
    if (city) row[cols.city] = String(city).slice(0, 80);
    if (email) row[cols.email] = String(email).slice(0, 120);
    if (motivo) row[cols.motivo] = String(motivo).slice(0, 160);
    if (historial?.length) row[cols.historial] = formatHistorial(historial, cols);
    if (brand) row[cols.brand] = String(brand).slice(0, 40);
    if (sessionId) row[cols.sesion] = String(sessionId).slice(0, 80);
    action = 'Add';
    body = {
      Action: 'Add',
      Properties: { Locale: 'es-CO', Timezone: 'America/Bogota' },
      Rows: [row],
    };
  }

  try {
    const res = await fetch(`${APPSHEET_BASE}/${cfg.appId}/tables/${cfg.table}/Action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ApplicationAccessKey: cfg.key,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });

    if (!res.ok) {
      const snippet = String(await res.text().catch(() => '')).slice(0, 300);
      return { configured: true, ok: false, error: `nexus_http_${res.status}`, detail: snippet, dryRun };
    }

    const data = await res.json().catch(() => ({}));
    const created = Array.isArray(data?.AddRows) ? data.AddRows[0] : null;
    const nexusId = created?.RowNumber != null ? String(created.RowNumber) : '';

    if (dryRun) {
      return { configured: true, ok: true, dryRun: true, rowsSeen: Array.isArray(data?.Rows) ? data.Rows.length : null };
    }
    if (!nexusId) {
      return { configured: true, ok: false, error: 'nexus_no_row_confirmation', detail: JSON.stringify(data).slice(0, 300) };
    }

    const at = new Date().toISOString();
    // Confirma técnicamente en la sesión: dedupe + auditoría legible en el panel.
    if (sessionId) {
      await setDoc(`conversations/${sessionId}`, { lastNexusAt: at, nexusId }, ['lastNexusAt', 'nexusId'])
        .catch((e) => console.warn('[nexus] session stamp failed:', e?.message || e));
    }

    return { configured: true, ok: true, nexusId, at };
  } catch (e) {
    return { configured: true, ok: false, error: String(e?.message || e).slice(0, 200) };
  }
}

// ── Handler HTTP ──────────────────────────────────────────────────────────────────
function setCORS(res, req) {
  const ALLOWED = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  let origin = req.headers.origin || '';
  if (!origin && req.headers.referer) {
    try { origin = new URL(req.headers.referer).origin; } catch {}
  }
  if (ALLOWED.length > 0 && origin) {
    const ok = ALLOWED.some((a) => {
      const ac = a.replace(/^https?:\/\//, '').toLowerCase();
      const oc = origin.replace(/^https?:\/\//, '').toLowerCase();
      return oc === ac || oc.endsWith('.' + ac);
    });
    if (!ok) { res.status(403).json({ error: 'Origin not allowed' }); return false; }
    res.setHeader('Access-Control-Allow-Origin', origin);
  } else {
    res.setHeader('Access-Control-Allow-Origin', origin || '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS,POST');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  return true;
}

export default async function handler(req, res) {
  if (!setCORS(res, req)) return;
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method === 'GET') {
    // Read-only: estado de la configuración, sin exponer la key.
    const cfg = nexusConfig();
    return res.status(200).json({
      configured: cfg.configured,
      appId: cfg.appId ? `${cfg.appId.slice(0, 4)}…` : '',
      table: cfg.table,
    });
  }
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const body = req.body || {};
  const result = await writeNexusContact({
    sessionId: String(body.sessionId || '').slice(0, 120),
    name: body.name,
    phone: body.phone,
    city: body.city,
    email: body.email,
    motivo: body.motivo,
    historial: body.historial,
    brand: body.brand,
    dryRun: Boolean(body.dryRun),
  });

  if (!result.configured) {
    return res.status(200).json({ ok: false, configured: false, error: 'not_configured' });
  }
  if (result.ok) {
    return res.status(200).json({ ok: true, ...result });
  }
  return res.status(502).json({ ok: false, ...result });
}

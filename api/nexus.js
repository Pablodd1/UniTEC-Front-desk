// POST /api/nexus — registra el contacto en CRM Nexus ("2 Task manager Sellers").
//
// Nexus es una app React+Express construida en Google AI Studio, con Firestore propio
// (proyecto gen-lang-client-0329981830). Sus reglas permiten create/update público en
// leads/tasks, así que el chatbot escribe DIRECTAMENTE en el Firestore de Nexus — no se
// toca el servidor ni el front de Nexus. La app reacciona en vivo (listeners).
//
// Requisito del cliente (2026-12-11): registrar automáticamente el contacto con motivo +
// historial de la conversación, clasificar la oportunidad y mantenerla pendiente hasta que
// un asesor la atienda (lead estado 'no_contactado' + tarea de contacto en el task manager).
//
// Comportamiento:
//   - Upsert por teléfono: si ya existe un lead con ese teléfono se actualiza (nota +
//     historial + prioridad); si no, se crea lead + tarea de seguimiento.
//   - Dedupe 90 s por sesión del chatbot (lastNexusAt).
//   - dryRun=true hace una query que no escribe: valida clave + base de datos + reglas.
//   - Fails-safe: cualquier error se reporta y NUNCA rompe la alerta del equipo.
//
// Env (opcionales, con defaults públicos del repo de Nexus):
//   NEXUS_API_KEY, NEXUS_PROJECT_ID, NEXUS_DB_ID

import { getDoc, setDoc } from './_firestore-rest.js';

const NEXUS_API_KEY = process.env.NEXUS_API_KEY || 'AIzaSyBI97-vP0oBbHwtFRM_zZNVeC82mVeNQGk';
const NEXUS_PROJECT = process.env.NEXUS_PROJECT_ID || 'gen-lang-client-0329981830';
const NEXUS_DB = process.env.NEXUS_DB_ID || 'ai-studio-2taskmanagersell-5a8c1bad-2c9d-47c1-ba8d-c26cb9582d25';

const FS_BASE = `https://firestore.googleapis.com/v1/projects/${NEXUS_PROJECT}/databases/${NEXUS_DB}/documents`;

// ── Autenticación: token anónimo del proyecto Nexus (si está habilitado) ──────────
// Si el signUp anónimo falla, se usa solo ?key= (las reglas de Nexus permiten escritura pública).
let _token = null;
let _tokenAt = 0;
async function nexusToken() {
  try {
    if (_token && Date.now() - _tokenAt < 3000000) return _token;
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${NEXUS_API_KEY}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ returnSecureToken: true }),
        signal: AbortSignal.timeout(8000),
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    _token = data.idToken || null;
    _tokenAt = Date.now();
    return _token;
  } catch {
    return null;
  }
}

async function fsCall(path, opts = {}) {
  const token = await nexusToken();
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  const url = token ? path : `${path}${path.includes('?') ? '&' : '?'}key=${NEXUS_API_KEY}`;
  if (token) headers.Authorization = `Bearer ${token}`;
  return fetch(url, { ...opts, headers, signal: AbortSignal.timeout(10000) });
}

const sv = (v) => ({ stringValue: String(v) });
const bv = (v) => ({ booleanValue: !!v });
const iv = (v) => ({ integerValue: String(Math.round(Number(v) || 0)) });
const tv = (v) => ({ timestampValue: new Date(v).toISOString() });

// Bogotá (UTC-5, sin DST): fechas del CRM en el huso del equipo.
const bogotaNow = () => new Date(Date.now() - 5 * 3600 * 1000);
const todayStr = () => bogotaNow().toISOString().slice(0, 10);

function formatHistorial(historial) {
  const turns = Array.isArray(historial) ? historial.slice(-10) : [];
  if (!turns.length) return '';
  return turns
    .map((t) => {
      const who = t?.role === 'user' ? 'Cliente' : t?.role === 'staff' ? 'Asesor' : 'Bot';
      return `${who}: ${String(t?.text || '').replace(/\s+/g, ' ').slice(0, 220)}`;
    })
    .join('\n');
}

// ── Leads ─────────────────────────────────────────────────────────────────────────
async function findLeadByPhone(phone) {
  const q = {
    structuredQuery: {
      from: [{ collectionId: 'leads' }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'telefono' },
          op: 'EQUAL',
          value: { stringValue: String(phone) },
        },
      },
      limit: 2,
    },
  };
  const res = await fsCall(`${FS_BASE}:runQuery`, { method: 'POST', body: JSON.stringify(q) });
  if (!res.ok) {
    throw new Error(`nexus_http_${res.status}: ${String(await res.text().catch(() => '')).slice(0, 200)}`);
  }
  const rows = await res.json();
  const doc = (Array.isArray(rows) ? rows : []).find((r) => r && r.document);
  if (!doc) return null;
  return { id: doc.document.name.split('/').pop(), fields: doc.document.fields || {} };
}

async function createLead(fields) {
  const res = await fsCall(`${FS_BASE}/leads`, { method: 'POST', body: JSON.stringify({ fields }) });
  if (!res.ok) {
    throw new Error(`nexus_http_${res.status}: ${String(await res.text().catch(() => '')).slice(0, 200)}`);
  }
  const doc = await res.json();
  return doc?.name?.split('/').pop() || '';
}

async function updateLead(id, fields) {
  const mask = Object.keys(fields).map((f) => `updateMask.fieldPaths=${f}`).join('&');
  const res = await fsCall(`${FS_BASE}/leads/${id}?${mask}`, { method: 'PATCH', body: JSON.stringify({ fields }) });
  if (!res.ok) {
    throw new Error(`nexus_http_${res.status}: ${String(await res.text().catch(() => '')).slice(0, 200)}`);
  }
  return id;
}

async function createTask(task) {
  const res = await fsCall(`${FS_BASE}/tasks`, { method: 'POST', body: JSON.stringify({ fields: task }) });
  if (!res.ok) return '';
  const doc = await res.json();
  return doc?.name?.split('/').pop() || '';
}

function fv(fields, key) {
  const v = fields?.[key];
  if (!v || typeof v !== 'object') return '';
  return v.stringValue || v.integerValue || '';
}

// ── Rollup de salud del puente: lo lee el monitor /api/nexus-bridge-check ────────
async function rollupNexusHealth(outcome) {
  try {
    await setDoc('config/main', {
      nexusHealth: {
        at: new Date().toISOString(),
        ok: Boolean(outcome?.ok),
        mode: String(outcome?.mode || ''),
        error: String(outcome?.error || outcome?.skipped || '').slice(0, 120),
      },
    }, ['nexusHealth']);
  } catch (e) {
    console.warn('[nexus] health rollup failed:', e?.message || e);
  }
}

// ── Núcleo compartido (handler + notify-escalation) ───────────────────────────────
export async function writeNexusContact(input = {}) {
  const {
    sessionId = '', name = '', phone = '', city = '', email = '',
    motivo = '', historial, brand = '', dryRun = false,
  } = input;

  const p = String(phone || '').trim();
  const m = String(motivo || '').trim();

  if (!dryRun && !p && !String(email || '').trim()) {
    return { configured: true, ok: false, skipped: 'no_data' };
  }

  // Dedupe 90 s por sesión del chatbot (mismo criterio que los escalamientos).
  if (sessionId && !dryRun) {
    try {
      const prev = await getDoc(`conversations/${sessionId}`);
      const lastAt = Date.parse(prev?.fields?.lastNexusAt || '') || 0;
      if (lastAt && Date.now() - lastAt < 90000) {
        return { configured: true, ok: true, deduped: true, lastNexusAt: prev?.fields?.lastNexusAt };
      }
    } catch { /* best-effort */ }
  }

  if (dryRun) {
    // Query de lectura que NO escribe: valida clave + base + reglas de Nexus.
    try {
      await findLeadByPhone('__nexus_probe_never__');
      return { configured: true, ok: true, dryRun: true, up: true };
    } catch (e) {
      return { configured: true, ok: false, dryRun: true, error: String(e?.message || e).slice(0, 200) };
    }
  }

  const fullName = String(name || '').trim() || 'Cliente';
  const parts = fullName.split(/\s+/);
  const nombre = parts[0] || 'Cliente';
  const apellido = parts.slice(1).join(' ') || '';
  const ciudad = String(city || '').trim();
  const historialText = formatHistorial(historial);
  const detalles = [m, historialText ? `Historial de la conversación:\n${historialText}` : '']
    .filter(Boolean).join('\n\n').slice(0, 1500);
  const priority = m.includes('GERENCIA') ? 'high' : 'medium';
  const nowIso = new Date().toISOString();

  try {
    let mode = 'created';
    let leadId = '';
    let taskId = '';

    const existing = p ? await findLeadByPhone(p) : null;

    if (existing) {
      mode = 'updated';
      leadId = existing.id;
      const prevNotas = Array.isArray(existing.fields?.notas?.arrayValue?.values)
        ? existing.fields.notas.arrayValue.values : [];
      const prevHistorial = Array.isArray(existing.fields?.historial?.arrayValue?.values)
        ? existing.fields.historial.arrayValue.values : [];
      const nota = {
        mapValue: { fields: {
          id: sv(`bot-${Date.now()}`),
          type: sv('text'),
          content: sv(`[Chatbot IAgo] ${m}${historialText ? ' · Ver detalles.' : ''}`.slice(0, 500)),
          timestamp: tv(nowIso),
        } },
      };
      const histEvent = {
        mapValue: { fields: {
          id: sv(`bot-hist-${Date.now()}`),
          action: sv('Nuevo contacto desde el chatbot'),
          timestamp: tv(nowIso),
          user: sv('Chatbot IAgo'),
          eventType: sv('note_added'),
        } },
      };
      const update = {
        notas: { arrayValue: { values: [...prevNotas, nota] } },
        historial: { arrayValue: { values: [...prevHistorial, histEvent] } },
        detalles: sv(detalles),
        deleted: bv(false),
        nextFollowUp: sv(todayStr()),
      };
      if (priority === 'high') update.priority = sv('high');
      if (ciudad && !fv(existing.fields, 'ciudad')) update.ciudad = sv(ciudad);
      await updateLead(leadId, update);
    } else {
      const historial = [{
        mapValue: { fields: {
          id: sv(`bot-hist-${Date.now()}`),
          action: sv('Creación desde el chatbot IAgo UNITEC'),
          timestamp: tv(nowIso),
          user: sv('Chatbot IAgo'),
          eventType: sv('creation'),
        } },
      }];
      leadId = await createLead({
        nombre: sv(nombre.slice(0, 60)),
        apellido: sv(apellido.slice(0, 60)),
        empresa: sv('Particular'),
        pais: sv(ciudad ? 'Colombia' : ''),
        ...(ciudad ? { ciudad: sv(ciudad.slice(0, 80)) } : {}),
        celular: p ? sv(p.slice(0, 40)) : undefined,
        telefono: p ? sv(p.slice(0, 40)) : undefined,
        categoriaOrigen: sv('Chatbot IAgo UNITEC'),
        estado: sv('no_contactado'),
        valorEstimado: iv(0),
        notas: { arrayValue: { values: [] } },
        historial: { arrayValue: { values: historial } },
        detalles: sv(detalles),
        email: sv(String(email || '').slice(0, 120)),
        assignedTo: sv(''),
        createdBy: sv('chatbot-unitec'),
        createdByName: sv('Chatbot IAgo UNITEC'),
        priority: sv(priority),
        nextFollowUp: sv(todayStr()),
        deleted: bv(false),
      });
      if (!leadId) throw new Error('nexus_no_lead_confirmation');

      // Tarea de seguimiento en el task manager: la oportunidad queda pendiente hasta
      // que el asesor la marque completada (atención registrada).
      taskId = await createTask({
        leadId: sv(leadId),
        leadNombre: sv(fullName.slice(0, 80)),
        title: sv(`Contactar: ${fullName}`.slice(0, 120)),
        description: sv(`${m} · Tel: ${p || '—'} · Ciudad: ${ciudad || '—'}`.slice(0, 300)),
        dueDate: sv(todayStr()),
        completed: bv(false),
        priority: sv(priority),
        assignedTo: sv(''),
        assignedToName: sv('Sin asignar'),
        createdAt: tv(nowIso),
      });
    }

    const at = new Date().toISOString();
    if (sessionId) {
      await setDoc(`conversations/${sessionId}`, { lastNexusAt: at, nexusId: leadId }, ['lastNexusAt', 'nexusId'])
        .catch((e) => console.warn('[nexus] session stamp failed:', e?.message || e));
    }

    const outcome = { configured: true, ok: true, nexusId: leadId, mode, taskId, at };
    await rollupNexusHealth(outcome);
    return outcome;
  } catch (e) {
    const outcome = { configured: true, ok: false, error: String(e?.message || e).slice(0, 200) };
    await rollupNexusHealth(outcome);
    return outcome;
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
    return res.status(200).json({
      configured: Boolean(NEXUS_API_KEY && NEXUS_PROJECT && NEXUS_DB),
      projectId: NEXUS_PROJECT,
      target: 'firestore (nexus)',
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

  if (result.ok) return res.status(200).json({ ok: true, ...result });
  return res.status(502).json({ ok: false, ...result });
}

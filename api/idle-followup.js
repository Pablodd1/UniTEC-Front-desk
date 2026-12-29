import { skipForeignCron } from './_cron-guard.js';
import { getToken, setDoc, fromValue } from './_firestore-rest.js';
import { TEST_SESSION_RE, PROTECTED_STATUS } from './_alert.js';

// GET /api/idle-followup?dryRun=true — server-side WhatsApp follow-up (cron */5).
//
// Why this exists: the client-side idle timer (ChatTab.tsx, 3min/8min) only fires while the
// customer's browser tab is OPEN. A customer who closes the tab (the most common "abandono")
// gets nothing. This sweep messages customers who went silent AND left a phone number, so a
// real lead is never lost to a closed tab.
//
// Guardrails:
//   · real conversation only (userMessageCount >= 1)   · contact captured (customerPhone / extractedData.phone)
//   · status not human_*/completed/resolved            · one follow-up per session (waFollowupSentAt)
//   · idle > 8 min (well past the client-side 3/8min, so no double-message while the tab is open)
//   · quiet hours 21:00-07:00 Bogotá => skip            · bounded query on lastUpdated (single-field index)

const PROJECT = 'chatbot-bi-front-desk';
const RUN = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents:runQuery`;

const WINDOW_MIN = 40;
const IDLE_MIN = 8;
const MAX_PER_RUN = 20;

const FOLLOWUP_TEXT = '¿Sigues ahí? Soy IAgo, el asistente virtual de UNITEC USA DESIGN. Quedó pendiente tu consulta y queremos ayudarte a resolverla. Si en este momento estás ocupado, no te preocupes; podemos continuar más adelante. ¿Te gustaría que uno de nuestros asesores comerciales te contacte para brindarte atención personalizada? Escríbenos por WhatsApp: https://wa.me/573142332147';

const minutesSince = (iso) => {
  if (!iso) return Infinity;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? Infinity : (Date.now() - t) / 60000;
};
const bogotaHour = () => Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: 'America/Bogota' }).format(new Date()));

// Customer-facing WhatsApp (NO "ALERTFROMCHATBOT" prefix — that one is staff-facing).
async function sendCustomerWhatsApp(phone, text) {
  const accountSid = process.env.TWILIO_ACCOUNT_SID || '';
  const authToken = process.env.TWILIO_AUTH_TOKEN || '';
  const twilioNumber = process.env.TWILIO_PHONE_NUMBER || '';
  if (!accountSid || !authToken || !twilioNumber) return { success: false, error: 'Twilio creds missing' };

  let p = (phone || '').trim();
  if (!p) return { success: false, error: 'no phone' };
  if (!p.startsWith('+')) p = '+' + p.replace(/\D/g, '');

  try {
    const formData = new URLSearchParams();
    formData.append('To', `whatsapp:${p}`);
    formData.append('From', `whatsapp:${twilioNumber}`);
    formData.append('Body', text);

    const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
      method: 'POST',
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64'),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: formData,
      signal: AbortSignal.timeout(8000),
    });
    const data = await r.json();
    return { success: r.ok, sid: data.sid, error: r.ok ? '' : String(data?.message || `HTTP ${r.status}`) };
  } catch (e) {
    return { success: false, error: e.message };
  }
}

export default async function handler(req, res) {
  if (skipForeignCron(req, res)) return;
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') return res.status(204).end();

  const dryRun = String(req.query?.dryRun || '') === 'true';
  const hour = bogotaHour();
  const quiet = hour >= 21 || hour < 7;
  if (quiet && !dryRun) return res.status(200).json({ skipped: 'quiet_hours', bogotaHour: hour });

  try {
    const token = await getToken();
    const cutoff = new Date(Date.now() - WINDOW_MIN * 60000).toISOString();
    const query = {
      structuredQuery: {
        from: [{ collectionId: 'conversations' }],
        where: { fieldFilter: { field: { fieldPath: 'lastUpdated' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: cutoff } } },
        orderBy: [{ field: { fieldPath: 'lastUpdated' }, direction: 'DESCENDING' }],
        limit: 400,
      },
    };
    const r = await fetch(RUN, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(query),
      signal: AbortSignal.timeout(12000),
    });
    if (!r.ok) return res.status(502).json({ error: 'runQuery_failed', status: r.status });
    const rows = await r.json();
    const docs = (Array.isArray(rows) ? rows : []).filter((x) => x.document).map((x) => {
      const fields = Object.fromEntries(Object.entries(x.document.fields || {}).map(([k, v]) => [k, fromValue(v)]));
      return { id: x.document.name.split('/').pop(), fields };
    });

    const plan = [];
    for (const d of docs) {
      if (TEST_SESSION_RE.test(d.id)) continue;
      if (PROTECTED_STATUS.test(String(d.fields.status || ''))) continue;
      if (d.fields.waFollowupSentAt) continue; // one follow-up per session
      if (Number(d.fields.analytics?.userMessageCount || 0) < 1) continue; // real conversation
      const phone = String(d.fields.customerPhone || d.fields.extractedData?.phone || '').trim();
      if (!phone) continue; // no contact captured
      const idle = minutesSince(d.fields.lastUpdated);
      if (idle < IDLE_MIN) continue;
      plan.push({ id: d.id, phone: phone.replace(/\D/g, '').slice(-4), idleMin: Math.round(idle), step: d.fields.funnelStep || '', doc: d });
    }

    if (dryRun) {
      return res.status(200).json({ dryRun: true, scanned: docs.length, toMessage: plan.length, plan: plan.map(({ doc, ...p }) => p).slice(0, 100) });
    }

    const results = [];
    for (const p of plan.slice(0, MAX_PER_RUN)) {
      const fullPhone = String(p.doc.fields.customerPhone || p.doc.fields.extractedData?.phone || '').trim();
      const sent = await sendCustomerWhatsApp(fullPhone, FOLLOWUP_TEXT);
      if (sent.success) {
        const now = new Date().toISOString();
        try {
          await setDoc(`conversations/${p.id}`, { waFollowupSentAt: now, waFollowupText: FOLLOWUP_TEXT }, ['waFollowupSentAt', 'waFollowupText'], token);
          await setDoc(`conversations/${p.id}/messages/wa_followup_${Date.now()}`, { role: 'model', text: FOLLOWUP_TEXT, createdAt: now, source: 'wa_followup' }, null, token);
        } catch (recErr) {
          console.warn('[idle-followup] record failed:', recErr?.message);
        }
      }
      results.push({ id: p.id, phone: p.phone, ...sent });
    }

    return res.status(200).json({ quiet: false, scanned: docs.length, candidates: plan.length, messaged: results.filter((x) => x.success).length, results: results.slice(0, 50) });
  } catch (err) {
    console.error('[idle-followup] error:', err?.message || err);
    return res.status(500).json({ error: 'server_error', detail: String(err?.message || err) });
  }
}

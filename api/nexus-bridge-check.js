// GET /api/nexus-bridge-check — monitor del puente Chatbot ↔ CRM Nexus.
//
// Lo ejecuta el cron de Vercel cada 10 min (vercel.json) y también puede llamarse manual.
// Chequea SIN gastar tokens ni molestar a nadie:
//   1. Servidor de Nexus vivo: GET {NEXUS_BASE_URL}/api/health
//   2. Última escritura en Nexus: config/main.nexusHealth (ok/at/error) que escribe
//      /api/nexus tras cada intento real de registro.
//   3. Rails del chatbot: config/main.escalationHealth (ok/failStreak) que escribe
//      /api/notify-escalation.
//
// Solo alerta (Telegram, vía alertAnomaly con dedupe de 10 min) cuando algo falla:
//   - Nexus caído
//   - la última escritura en Nexus falló hace < 1 h
//   - los rails del chatbot fallaron hace < 1 h (failStreak > 0)
// No alerta si simplemente no hay transacciones todavía (nexusHealth ausente = normal).
//
// Persiste el estado en config/main.nexusBridgeHealth para lectura externa.

import { skipForeignCron } from './_cron-guard.js';
import { alertAnomaly } from './anomaly-alert.js';
import { getDoc, setDoc } from './_firestore-rest.js';

const NEXUS_BASE = String(process.env.NEXUS_BASE_URL || 'https://service-2-task-manager-sellers.ai.studio').replace(/\/+$/, '');

function mapField(v) {
  if (!v || typeof v !== 'object') return null;
  if (v.mapValue && v.mapValue.fields) {
    const out = {};
    for (const [k, fv] of Object.entries(v.mapValue.fields)) {
      if (fv.stringValue !== undefined) out[k] = fv.stringValue;
      else if (fv.booleanValue !== undefined) out[k] = fv.booleanValue;
      else if (fv.integerValue !== undefined) out[k] = Number(fv.integerValue);
      else if (fv.doubleValue !== undefined) out[k] = Number(fv.doubleValue);
      else if (fv.mapValue) out[k] = mapField(fv);
      else if (fv.arrayValue) out[k] = 'array';
    }
    return out;
  }
  return v.stringValue ?? v.booleanValue ?? null;
}

export default async function handler(req, res) {
  if (skipForeignCron(req, res)) return;
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed' });
  }

  const checks = {};
  try {
    const r = await fetch(`${NEXUS_BASE}/api/health`, { signal: AbortSignal.timeout(8000) });
    const j = await r.json().catch(() => ({}));
    checks.nexusUp = Boolean(r.ok && j && j.status === 'ok');
    checks.nexusEnv = j?.env || '';
  } catch (e) {
    checks.nexusUp = false;
    checks.nexusErr = String(e?.message || e).slice(0, 120);
  }

  let cfg = {};
  try {
    const doc = await getDoc('config/main');
    const f = (doc && doc.fields) || {};
    cfg = {
      escalationHealth: mapField(f.escalationHealth),
      nexusHealth: mapField(f.nexusHealth),
    };
  } catch (e) {
    checks.cfgErr = String(e?.message || e).slice(0, 120);
  }

  const now = Date.now();
  const nh = cfg.nexusHealth || null;
  const eh = cfg.escalationHealth || null;
  const nexusHealthAt = nh?.at ? Date.parse(nh.at) : 0;
  const escHealthAt = eh?.at ? Date.parse(eh.at) : 0;

  const status = {
    at: new Date().toISOString(),
    nexusServer: checks.nexusUp ? 'ok' : 'fail',
    nexusEnv: checks.nexusEnv || '',
    nexusLastWrite: nh ? (nh.ok ? 'ok' : 'fail') : 'none_yet',
    nexusLastWriteAt: nh?.at || null,
    nexusLastError: nh?.error || '',
    chatbotRails: eh ? (eh.ok !== false ? 'ok' : 'fail') : 'ok',
    chatbotRailsFailStreak: eh?.failStreak || 0,
  };

  const nexusServerDown = !checks.nexusUp;
  const nexusWriteFailing = Boolean(
    nh && nh.ok === false && nexusHealthAt && now - nexusHealthAt < 60 * 60 * 1000
  );
  const railsFailing = Boolean(
    eh && eh.ok === false && escHealthAt && now - escHealthAt < 60 * 60 * 1000
  );
  status.failing = nexusServerDown || nexusWriteFailing || railsFailing;

  // Persistir para lectura externa (yo, el panel, o el usuario).
  await setDoc('config/main', { nexusBridgeHealth: status }, ['nexusBridgeHealth'])
    .catch(() => {});

  if (status.failing) {
    await alertAnomaly('NEXUS_BRIDGE', JSON.stringify(status).slice(0, 400)).catch(() => {});
  }

  return res.status(200).json(status);
}

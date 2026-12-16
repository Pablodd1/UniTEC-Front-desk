import { getDoc, setDoc } from './_firestore-rest.js';
import { skipForeignCron } from './_cron-guard.js';
// api/chatbot-watch.js — monitor del chatbot UniTEC. Cron cada 2 h.
//
// Qué hace, en este orden:
//   A. Sondas reales de conversación contra /api/chat (precio, especificaciones, envíos).
//   B. Auditoría de solicitudes de asesor: se avisó, se atendió, quedó alguien esperando.
//   C. Integridad: widget embebido, precios catálogo-vs-bot, Gemini, canal de voz.
//   D. Reporte a Telegram (Nancy) + push a Mission Control + historial en config/main.monitor.
//
// Reglas:
//   · Solo escribe dos cosas: config/main.monitor (aquí) y nada más. No toca sesiones ni mensajes.
//   · Las sesiones de prueba usan `test-monitor-…`, excluidas del embudo, del informe y del SLA sweep.
//   · ?dryRun=true  → no envía Telegram, no escribe historial, no hace push a Mission Control.
//   · ?force=true   → ignora las horas de silencio (21:00–07:00 Bogotá).
//   · Protegido por CRON_SECRET (o SWEEP_KEY) cuando existe; acepta `Authorization: Bearer` (Vercel cron)
//     o `?key=`.
//
// Variables de entorno:
//   CRON_SECRET / SWEEP_KEY        protección del endpoint
//   NANCY_TELEGRAM_CHAT_ID         destinatario del reporte (coma-separado para varios)
//   MONITOR_TELEGRAM_CHAT_ID       respaldo si Nancy no está configurada
//   MC_INGEST_URL + MC_INGEST_TOKEN  push a Mission Control (opcional)
//   MONITOR_BASE_URL               base para las sondas (default: deploy de Vercel)

import {
  bogotaNow, recentSessions, auditEscalations, priceIntegrity, widgetHealth,
  runChatProbes, probe, readEscalationHealth, readMonitorHistory, writeMonitorHistory,
  brandSnapshot, channelHealth,
} from './_monitor-core.js';
import { sendTelegramTo, escapeHtml } from './telegram-send.js';
import { createRequire } from 'module';

const require_ = createRequire(import.meta.url);
const firebaseConfig = require_('../firebase-applet-config.json');

const QUIET_FROM = 21; // Bogotá
const QUIET_TO = 7;

/**
 * Canales realmente caídos. `twilioWhatsApp` aparece como no-ok cuando el SMS ya salió
 * (se omite a propósito); contarlo como fallo marcaba amarillo para siempre.
 */
function realFailed(eh) {
  const delivered = Array.isArray(eh?.delivered) ? eh.delivered : [];
  return (Array.isArray(eh?.failed) ? eh.failed : []).filter((c) => c && !(c === 'twilioWhatsApp' && delivered.includes('twilioSms')));
}

function authorized(req) {
  // El cron de Vercel se identifica con este user-agent. Se acepta aunque el Bearer no llegue:
  // un cron que falla en silencio es peor que un endpoint que cuesta 3 turnos de Gemini.
  const ua = String(req.headers?.['user-agent'] || '').toLowerCase();
  if (ua.includes('vercel-cron')) return true;
  const secret = process.env.CRON_SECRET || process.env.SWEEP_KEY || '';
  if (!secret) return true;
  const header = String(req.headers?.authorization || '').replace(/^Bearer\s+/i, '');
  const provided = header || String(req.query?.key || '');
  return provided === secret;
}

/** Destinatarios: env primero, luego config/main.monitorChatId (sobrevive a despliegues). */
async function resolveRecipients() {
  const nancy = String(process.env.NANCY_TELEGRAM_CHAT_ID || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (nancy.length) return { chatIds: nancy, via: 'NANCY_TELEGRAM_CHAT_ID' };
  const fallback = String(process.env.MONITOR_TELEGRAM_CHAT_ID || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (fallback.length) return { chatIds: fallback, via: 'MONITOR_TELEGRAM_CHAT_ID' };
  // Firestore como respaldo: una variable de entorno que no llega a una invocación del cron dejaba
  // el reporte en silencio (pasó a las 16:00 y 18:00). El doc se lee siempre.
  try {
    const { getDoc } = await import('./_firestore-rest.js');
    const doc = await getDoc('config/main');
    const fromDoc = String(doc?.fields?.monitorChatId || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (fromDoc.length) return { chatIds: fromDoc, via: 'config/main.monitorChatId' };
  } catch (_) { /* sin config */ }
  return { chatIds: [], via: 'sin destinatario (configura NANCY_TELEGRAM_CHAT_ID)' };
}

function severityLabel(status) {
  return status === 'red' ? '🔴 ROJO' : status === 'yellow' ? '🟡 AMARILLO' : '🟢 VERDE';
}

export function buildMessage(report) {
  const { bogota, chat, escalations, integrity, widget, health, voice, status, recipients, quiet } = report;
  const lines = [];
  lines.push(`<b>${severityLabel(status)} · MONITOR CHATBOT UNITEC</b>`);
  lines.push(`<b>${bogota.dayKey} ${bogota.hm} COL</b>${quiet ? ' · modo silencio' : ''}`);
  lines.push('');
  lines.push(`<b>Chat:</b> ${chat.passed}/${chat.total} sondas OK · p50 ${(chat.p50 / 1000).toFixed(1)} s · máx ${(chat.max / 1000).toFixed(1)} s`);
  if (chat.passed < chat.total) {
    for (const r of chat.results.filter((x) => !x.passed).slice(0, 3)) {
      lines.push(`  ✗ ${escapeHtml(r.name)}: ${escapeHtml(r.error || 'sin respuesta')}`);
    }
  }
  lines.push(`<b>Asesores (2 h):</b> ${escalations.requested} solicitados · ${escalations.attended} atendidos (${escalations.attendanceRate}%) · ${escalations.stuckRequested} esperando${report.escalations.stuckRequested > 0 && report.quiet ? ' (silencio nocturno, se atiende 07:00)' : ''}`);
  if (escalations.undelivered || escalations.slaFailed) {
    lines.push(`  ⚠️ ${escalations.undelivered} sin entregar · ${escalations.slaFailed} re-alertas fallidas`);
  }
  const ch = report.channels || {};
  const eh = report.escalationHealth;
  if (eh && eh.at) {
    const failed = realFailed(eh);
    const hoursOld = Math.round((Date.now() - Date.parse(eh.at)) / 3600000);
    lines.push(`<b>Última alerta:</b> ${eh.ok ? 'entregada' : 'NO entregada'}${failed.length ? ` · sin canal: ${escapeHtml(failed.join(', '))}` : ''} (hace ${hoursOld} h)`);
    // El motivo del historial solo se muestra si el canal sigue caído en vivo: si ya está OK,
    // repetir un error viejo solo confunde.
    const stillDown = !ch.email?.ok || !ch.sms?.ok || !ch.telegram?.ok;
    const firstErr = failed.map((c) => eh.channelErrors?.[c]).find(Boolean);
    if (firstErr && stillDown) lines.push(`  motivo: ${escapeHtml(String(firstErr).slice(0, 110))}`);
  }
  const smsLabel = ch.sms?.ok ? 'OK' : (ch.sms?.configured ? 'sin saldo' : 'sin número');
  lines.push(`<b>Canales en vivo:</b> Telegram ${ch.telegram?.ok ? 'OK' : 'CAÍDO'} · email ${ch.email?.ok ? 'OK' : 'CAÍDO'} · SMS ${smsLabel}`);
  const healthLine = health.status ? `Gemini ${health.status} (${health.latency || 0} ms)` : `Gemini sin datos`;
  const voiceLine = voice.ok ? 'voz OK' : `voz ${voice.status || 'sin respuesta'}`;
  const widgetLine = widget.ok ? 'widget OK' : `widget: ${escapeHtml((widget.problems || []).join(', ') || 'falla')}`;
  const bundleLine = report.bundle.expectedHash && report.bundle.changed
    ? `bundle HASH CAMBIADO (${report.bundle.servedHash.slice(0,8)} ≠ ${report.bundle.expectedHash.slice(0,8)})`
    : report.bundle.servedHash ? `bundle ${report.bundle.servedHash.slice(0,8)}` : 'bundle sin datos';
  lines.push(`<b>Servicios:</b> ${widgetLine} · ${healthLine} · ${voiceLine} · ${bundleLine}`);
  lines.push(`<b>Precios:</b> ${integrity.mismatches} diferencias de valor, ${integrity.unitMismatches} de unidad (de ${integrity.checked} SKU)`);
  if (report.action) lines.push(`<b>Qué corregir hoy:</b> ${escapeHtml(report.action)}`);
  lines.push('');
  lines.push(`<b>Envío:</b> ${escapeHtml(recipients.via)}`);
  return lines.join('\n');
}

function pickAction(report) {
  if (report.chat.passed < report.chat.total) return 'El chat no respondió bien: revisar /api/chat y la clave de Gemini.';
  if (report.escalations.undelivered > 0) return 'Hay solicitudes de asesor sin entregar: revisar Telegram/Twilio del equipo.';
  if (report.escalations.stuckRequested > 0) return 'Hay clientes esperando asesor: entrar al panel y tomar la conversación.';
  if (report.escalations.slaFailed > 0) return 'Fallaron re-alertas SLA: revisar /api/notify-escalation.';
  const ch = report.channels || {};
  if (!ch.telegram?.ok) return 'Telegram caído: hoy no hay ningún canal de alerta. Revisar TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID.';
  const down = [['email', ch.email], ['sms', ch.sms]]
    .filter(([, v]) => v && !v.ok)
    .map(([k, v]) => `${k}: ${v.error || (v.configured ? `HTTP ${v.status || '?'}` : 'sin configurar')}`);
  if (down.length) return `Canales caídos → ${down.join(' · ')}.`;
  if (!report.widget.ok) return 'El widget no carga en unitecusadesign.com: revisar el snippet embebido.';
  if (report.bundle.expectedHash && report.bundle.changed) return `El bundle del frontend cambió (${report.bundle.servedHash.slice(0,8)} ≠ ${report.bundle.expectedHash.slice(0,8)}): verificar que el despliegue fue intencional.`;
  if (report.integrity.mismatches > 0 || report.integrity.unitMismatches > 0) return 'Precios inconsistentes entre catálogo y bot: definir fuente de verdad.';
  if (report.chat.p50 > 8000) return 'El chat está lento (>8 s): revisar carga del modelo.';
  return '';
}

export default async function handler(req, res) {
  if (skipForeignCron(req, res)) return; // cron de un proyecto duplicado: no ejecutar
  if (!authorized(req)) return res.status(401).json({ ok: false, error: 'unauthorized' });

  const dryRun = String(req.query?.dryRun || '') === 'true';
  const force = String(req.query?.force || '') === 'true';
  const fullWidget = String(req.query?.full || '') === 'true';
  const now = bogotaNow();
  const quiet = !force && (now.hour < QUIET_TO || now.hour >= QUIET_FROM);
  const started = Date.now();
  // Clave del slot de 2 h en UTC: el cron dispara dos veces por slot (dos deploys activos) y sin
  // esto el destinatario recibiría el mismo reporte dos veces.
  const utcHour = new Date().getUTCHours();
  const slot = `${now.iso.slice(0, 10)}T${String(utcHour - (utcHour % 2)).padStart(2, '0')}Z`;

  // ── Una sola corrida por slot (Vercel invoca el cron dos veces en el mismo minuto) ──
  // Se corta antes de las sondas: si ya corrió en este slot, no gasta Gemini ni duplica el reporte.
  // `?force=true` lo salta para pruebas manuales.
  if (!dryRun && !force) {
    const prevRun = await readMonitorHistory().catch(() => null);
    const prevAt = Date.parse(prevRun?.last?.at || '') || 0;
    if (prevRun?.last?.slot === slot && prevAt && Date.now() - prevAt < 30 * 60 * 1000) {
      return res.status(200).json({ ok: true, skipped: 'already_ran_this_slot', slot, lastAt: prevRun.last.at, status: prevRun.last.status });
    }
  }

  const report = {
    source: 'unitec-chatbot',
    project: firebaseConfig.projectId,
    bogota: now,
    dryRun,
    quiet,
    status: 'green',
    chat: { ok: false, passed: 0, total: 0, p50: 0, max: 0, results: [], error: '' },
    escalations: { requested: 0, attended: 0, attendanceRate: 100, undelivered: 0, slaFailed: 0, stuckRequested: 0, staffNoShow: 0 },
    integrity: { ok: true, checked: 0, mismatches: 0, unitMismatches: 0, examples: [], unitExamples: [] },
    widget: { ok: false, problems: [] },
    health: { status: '', latency: 0 },
    voice: { ok: false, status: 0 },
    bundle: { ok: false, servedHash: '', expectedHash: '', changed: false },
    analytics: null,
    escalationHealth: null,
    recipients: { chatIds: [], via: 'sin destinatario' },
    channels: { telegram: { ok: false }, email: { ok: false }, sms: { ok: false } },
    telegram: null,
    missionControl: null,
    history: null,
    action: '',
  };

  const soft = async (fn) => {
    try { return { ok: true, value: await fn() }; } catch (err) { return { ok: false, error: String(err?.message || err) }; }
  };

  // ── Capas A + B en paralelo: sondas de chat y lectura de sesiones son independientes ──
  const [chat, sessions] = await Promise.all([
    soft(runChatProbes),
    soft(() => recentSessions(600)),
  ]);
  if (chat.ok) report.chat = chat.value;
  else report.chat.error = chat.error;

  if (sessions.ok) {
    report.escalations = await auditEscalations(sessions.value, 2);
    report.analytics = brandSnapshot(sessions.value, 24);
  } else {
    report.escalations.error = sessions.error;
  }

  // ── Integridad y servicios (capa C) ───────────────────────────────────────
  const [integrity, widget, sysHealth, voiceToken, escHealth, channels] = await Promise.all([
    soft(priceIntegrity),
    soft(() => widgetHealth({ full: fullWidget })),
    soft(() => probe('/api/system-health', { timeoutMs: 12000 })),
    soft(() => probe('/api/xai-voice-token', { method: 'POST', body: { model: 'grok-voice-latest' }, timeoutMs: 15000 })),
    soft(readEscalationHealth),
    soft(channelHealth),
  ]);

  if (integrity.ok) report.integrity = integrity.value;
  else report.integrity.error = integrity.error;
  if (widget.ok) report.widget = widget.value;
  else report.widget.problems = [widget.error];
  if (sysHealth.ok) report.health = { status: sysHealth.value.json?.status || 'sin datos', latency: sysHealth.value.json?.latency || 0 };
  else report.health = { status: 'sin respuesta', latency: 0 };
  if (voiceToken.ok) report.voice = { ok: voiceToken.value.ok && voiceToken.value.json?.ok !== false, status: voiceToken.value.status };
  if (escHealth.ok) report.escalationHealth = escHealth.value;
  if (channels.ok) report.channels = channels.value;

  // ── Hash del bundle servido (detecta deploys no intencionados o corruptos) ──
  // Se hace con fetch directo (no probe) porque probe() trunca el texto a 400 chars
  // y el tag <script> del bundle queda más abajo en el HTML.
  let bundleHtml = '';
  try {
    const bundleRes = await fetch(`${BASE_URL()}/`, { signal: AbortSignal.timeout(15000) });
    bundleHtml = await bundleRes.text();
  } catch (err) {
    bundleHtml = '';
  }
  if (bundleHtml) {
    const m = bundleHtml.match(/assets\/index-([A-Za-z0-9_-]+)\.js/);
    if (m) {
      report.bundle.servedHash = m[1];
      // Hash esperado: se lee de config/main.monitorHash (se actualiza tras cada deploy válido)
      const expectedDoc = await getDoc('config/main').catch(() => null);
      const expected = String(expectedDoc?.fields?.monitorHash || '');
      report.bundle.expectedHash = expected;
      if (expected && m[1] !== expected) {
        report.bundle.changed = true;
        report.bundle.ok = false;
      } else if (!expected) {
        // Primera corrida: se toma el hash actual como baseline (sin alertar)
        report.bundle.ok = true;
        // Persistir el hash como baseline para futuras detección de cambios
        try {
          await setDoc('config/main', { monitorHash: m[1] }, ['monitorHash']);
        } catch (_) { /* no crítico: se reintenta en la próxima corrida */ }
      } else {
        report.bundle.ok = true;
      }
    } else {
      report.bundle.ok = false;
      report.bundle.servedHash = 'no-encontrado';
    }
  } else {
    report.bundle.ok = false;
    report.bundle.servedHash = 'sin-respuesta';
  }

  // ── Severidad ─────────────────────────────────────────────────────────────
  const eh = report.escalationHealth;
  const ch = report.channels;
  const ehFresh = eh?.at ? (Date.now() - Date.parse(eh.at)) < 3 * 3600000 : false;
  // En silencio nocturno (21:00–07:00 Bogotá) el sweep difiere a propósito: un cliente que pidió
  // asesor a las 23:00 no debe pintar ROJO toda la madrugada. Se informa en amarillo y se escala
  // a rojo cuando abre la operación.
  const overnightWait = report.escalations.stuckRequested > 0 && quiet;
  const red = report.chat.passed < report.chat.total
    || report.escalations.undelivered > 0
    || (report.escalations.stuckRequested > 0 && !overnightWait)
    || report.escalations.slaFailed > 0
    || !report.widget.ok
    || !ch.telegram?.ok
    || (ehFresh && (eh?.ok === false || Number(eh?.failStreak || 0) > 0));
  const yellow = overnightWait
    || !ch.email?.ok
    || !ch.sms?.ok
    || report.integrity.mismatches > 0
    || report.integrity.unitMismatches > 0
    || report.escalations.staffNoShow > 0
    || report.chat.p50 > 8000
    || (report.health.status && report.health.status !== 'up')
    || !report.voice.ok
    || (report.bundle.expectedHash && report.bundle.changed);
  report.status = red ? 'red' : yellow ? 'yellow' : 'green';
  report.action = pickAction(report);

  // ── Destinatarios y envío (capa D) ────────────────────────────────────────
  const recipients = await resolveRecipients().catch(() => ({ chatIds: [], via: 'sin destinatario' }));
  report.recipients = recipients;

  const shouldSendBase = recipients.chatIds.length > 0 && (!quiet || report.status === 'red');
  let alreadySentThisSlot = false;
  if (shouldSendBase) {
    const prev = await readMonitorHistory().catch(() => null);
    alreadySentThisSlot = prev?.last?.slot === slot && !!prev?.last?.telegram?.sent;
  }
  const shouldSend = shouldSendBase && !alreadySentThisSlot;
  report.slot = slot;
  report.alreadySentThisSlot = alreadySentThisSlot;
  if (!dryRun && shouldSend) {
    const message = buildMessage(report);
    report.telegram = await sendTelegramTo(recipients.chatIds, message).catch((e) => ({ sent: false, error: String(e?.message || e) }));
  }

  // ── Push a Mission Control ────────────────────────────────────────────────
  const mcUrl = process.env.MC_INGEST_URL || '';
  if (!dryRun && mcUrl) {
    const payload = {
      source: 'unitec-chatbot',
      project: firebaseConfig.projectId,
      generatedAt: now.iso,
      dayKey: now.dayKey,
      status: report.status,
      chat: { passed: report.chat.passed, total: report.chat.total, p50: report.chat.p50, max: report.chat.max },
      escalations: report.escalations,
      integrity: report.integrity,
      services: { widget: report.widget.ok, gemini: report.health.status, voice: report.voice.ok, bundle: report.bundle.ok },
      analytics: report.analytics,
      escalationHealth: report.escalationHealth,
      action: report.action,
    };
    try {
      const r = await fetch(mcUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(process.env.MC_INGEST_TOKEN ? { Authorization: `Bearer ${process.env.MC_INGEST_TOKEN}` } : {}) },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12000),
      });
      report.missionControl = { ok: r.ok, status: r.status, error: r.ok ? '' : (await r.text().catch(() => '')).slice(0, 200) };
    } catch (e) {
      report.missionControl = { ok: false, status: 0, error: String(e?.message || e) };
    }
  } else if (!mcUrl) {
    report.missionControl = { ok: false, skipped: 'MC_INGEST_URL no configurada' };
  }

  // ── Historial (bounded, sin PII) ──────────────────────────────────────────
  const historyEntry = {
    at: now.iso,
    dayKey: now.dayKey,
    hm: now.hm,
    slot,
    status: report.status,
    chat: { passed: report.chat.passed, total: report.chat.total, p50: report.chat.p50 },
    escalations: {
      requested: report.escalations.requested,
      attended: report.escalations.attended,
      undelivered: report.escalations.undelivered,
      stuck: report.escalations.stuckRequested,
    },
    integrity: { mismatches: report.integrity.mismatches, unitMismatches: report.integrity.unitMismatches },
    services: { widget: report.widget.ok, gemini: report.health.status, voice: report.voice.ok, bundle: report.bundle.ok },
    channels: { telegram: !!report.channels?.telegram?.ok, email: !!report.channels?.email?.ok, sms: !!report.channels?.sms?.ok },
    telegram: report.telegram ? { sent: !!report.telegram.sent, via: recipients.via } : null,
    sendAttempted: !dryRun && shouldSend,
    alreadySentThisSlot,
    missionControl: report.missionControl ? { ok: !!report.missionControl.ok } : null,
    durationMs: Date.now() - started,
  };
  if (!dryRun) {
    report.history = await writeMonitorHistory(historyEntry)
      .then(() => 'written')
      .catch((e) => `failed: ${e?.message || e}${e?.cause ? ` / ${e.cause.code || e.cause.message}` : ''}`);
  }
  report.historyEntry = historyEntry;
  report.durationMs = Date.now() - started;
  report.ok = true;

  return res.status(200).json(report);
}

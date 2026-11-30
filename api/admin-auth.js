// api/admin-auth.js — server-side admin login (replaces the hardcoded client-side check).
//
// POST { email, password }
//   · verifies against ADMIN_EMAIL / ADMIN_PASSWORD (env) with a timing-safe SHA-256 compare
//   · returns a 12 h HMAC-signed token (see _admin-token.js) on success
//   · 200 { ok, token, exp, email } · 401 invalid_credentials · 429 rate_limited (5 / 5 min per IP)
//     · 503 admin_auth_not_configured · 405 method_not_allowed
//
// No secrets are logged. No hardcoded fallback credentials.

import { createHash, timingSafeEqual } from 'crypto';
import { signAdminToken, ADMIN_TOKEN_TTL_HOURS } from './_admin-token.js';

const WINDOW_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 5;

// In-memory rate limit (per IP). Serverless instances may reset it on cold start — acceptable
// for a low-volume admin login, and bounded by the opportunistic pruning below.
const attempts = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const rec = attempts.get(ip);
  if (!rec || now - rec.startedAt >= WINDOW_MS) {
    attempts.set(ip, { startedAt: now, count: 1 });
    return false;
  }
  rec.count += 1;
  if (attempts.size > 1000) {
    for (const [k, v] of attempts) {
      if (now - v.startedAt >= WINDOW_MS) attempts.delete(k);
    }
  }
  return rec.count > MAX_ATTEMPTS;
}

function sha256(s) {
  return createHash('sha256').update(String(s)).digest();
}

/** Timing-safe equality: hash both sides (SHA-256 → fixed length) then compare constant-time. */
function safeEqualStr(a, b) {
  const ha = sha256(a);
  const hb = sha256(b);
  return ha.length === hb.length && timingSafeEqual(ha, hb);
}

function clientIp(req) {
  const fwd = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim();
  if (fwd) return fwd;
  return String(req?.headers?.['x-real-ip'] || req?.socket?.remoteAddress || '');
}

export default async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method_not_allowed' });

  const adminEmail = String(process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const adminPassword = String(process.env.ADMIN_PASSWORD || '');
  const hasSecret = Boolean(process.env.ADMIN_SECRET);

  if (!adminEmail || !adminPassword || !hasSecret) {
    console.error('[admin-auth] not configured: ADMIN_EMAIL, ADMIN_PASSWORD and ADMIN_SECRET must all be set');
    return res.status(503).json({
      ok: false,
      error: 'admin_auth_not_configured',
      message: 'La autenticación del administrador no está configurada en el servidor. Define ADMIN_EMAIL, ADMIN_PASSWORD y ADMIN_SECRET en Vercel y vuelve a desplegar.',
    });
  }

  const ip = clientIp(req);
  if (rateLimited(ip)) {
    return res.status(429).json({
      ok: false,
      error: 'rate_limited',
      message: 'Demasiados intentos. Espera unos minutos e inténtalo de nuevo.',
    });
  }

  let body = {};
  try {
    body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
  } catch {
    body = {};
  }

  const providedEmail = String(body?.email || '').trim().toLowerCase();
  const providedPassword = String(body?.password || '');

  const emailOk = safeEqualStr(providedEmail, adminEmail);
  const passOk = safeEqualStr(providedPassword, adminPassword);

  if (!emailOk || !passOk) {
    return res.status(401).json({ ok: false, error: 'invalid_credentials' });
  }

  const { token, exp } = signAdminToken(adminEmail, ADMIN_TOKEN_TTL_HOURS);
  if (!token) {
    return res.status(503).json({ ok: false, error: 'admin_auth_not_configured' });
  }

  return res.status(200).json({ ok: true, token, exp, email: adminEmail });
}

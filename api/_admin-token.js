// api/_admin-token.js — signed admin session token (12 h) for the dashboard.
//
// Replaces the old client-side credential check: /api/admin-auth verifies email+password against
// env and returns a token signed with ADMIN_SECRET (same HMAC-SHA256 scheme as _staff-token.js,
// but bound to the admin EMAIL instead of a session id, so it cannot be replayed under another
// identity). Admin endpoints accept it as `Authorization: Bearer <token>`.
//
// Underscore prefix => Vercel does not expose this file as an endpoint.

import { createHmac, timingSafeEqual } from 'crypto';

export const ADMIN_TOKEN_TTL_HOURS = 12;

const secret = () => process.env.ADMIN_SECRET || '';

function sign(payload) {
  return createHmac('sha256', secret()).update(payload).digest('base64url');
}

/**
 * Token = "<expMs>.<base64url hmac_sha256(`admin.<email>.<expMs>`)>".
 * Returns { token: '', exp: 0 } when it cannot sign (no ADMIN_SECRET / no email) — caller must
 * degrade gracefully.
 */
export function signAdminToken(email, ttlHours = ADMIN_TOKEN_TTL_HOURS) {
  if (!secret() || !email) return { token: '', exp: 0 };
  const exp = Date.now() + ttlHours * 3600 * 1000;
  return { token: `${exp}.${sign(`admin.${email}.${exp}`)}`, exp };
}

/**
 * Constant-time verify. The email is part of the signed payload, so the caller must supply it
 * (verifyAdmin uses ADMIN_EMAIL). Returns { ok: true, email, exp } on success; on failure a
 * `reason` without the email (never logs secret material).
 */
export function verifyAdminToken(email, token) {
  if (!secret() || !email || !token) return { ok: false, reason: 'not_configured_or_missing' };
  const raw = String(token);
  const dot = raw.indexOf('.');
  if (dot <= 0) return { ok: false, reason: 'malformed' };
  const exp = Number(raw.slice(0, dot));
  const sig = raw.slice(dot + 1);
  if (!Number.isFinite(exp)) return { ok: false, reason: 'bad_exp' };
  if (Date.now() > exp) return { ok: false, reason: 'expired', exp };
  const expected = sign(`admin.${email}.${exp}`);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: 'bad_signature' };
  return { ok: true, email, exp };
}

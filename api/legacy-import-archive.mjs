import driveService from './_lib/drive-service.mjs';
const { readSession, sendJson } = driveService;
const ALLOWED_ORIGIN = 'https://ks.purchasing.my.id';
const ALLOWED_HOST = 'ks.purchasing.my.id';

function strictSameOrigin(req) {
  const origin = String(req.headers.origin || '').trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
  const proto = String(req.headers['x-forwarded-proto'] || (req.socket?.encrypted ? 'https' : 'http')).split(',')[0].trim().toLowerCase();
  try { return !!origin && host === ALLOWED_HOST && proto === 'https' && new URL(origin).origin === ALLOWED_ORIGIN; }
  catch { return false; }
}

export default function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED' }); }
  if (!strictSameOrigin(req)) return sendJson(res, 403, { ok: false, code: 'ORIGIN_NOT_ALLOWED' });
  const session = readSession(req);
  if (!session) return sendJson(res, 401, { ok: false, code: 'ADMIN_SESSION_REQUIRED' });
  if (session.role !== 'admin') return sendJson(res, 403, { ok: false, code: 'ADMIN_ONLY' });
  // Intentionally no WIF token exchange or Firestore request before role/permission rollout.
  return sendJson(res, 403, { ok: false, code: 'RBAC_PERMISSION_NOT_CONFIGURED', error: 'Akses Legacy Archive ditutup sampai permission per akun aktif.' });
}

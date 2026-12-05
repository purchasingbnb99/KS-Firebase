import driveService from './_lib/drive-service.mjs';
const { sendJson } = driveService;

// Retired permanently after successful catalog reset and Executor IAM retirement.
// No session, IAM, WIF, or Firestore operation is performed by this endpoint.
export default function handler(_req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  return sendJson(res, 410, {
    ok: false,
    code: 'CATALOG_RESET_RETIRED',
    error: 'Catalog Reset Center sudah dinonaktifkan setelah reset berhasil.'
  });
}

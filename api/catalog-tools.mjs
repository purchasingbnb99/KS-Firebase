import archiveInventory from './_lib/catalog-tools/catalog-archive-inventory.mjs';
import fullRawBackup from './_lib/catalog-tools/catalog-full-raw-backup.mjs';
import importPreflight from './_lib/catalog-tools/catalog-import-preflight.mjs';
import subcollectionInventory from './_lib/catalog-tools/catalog-subcollection-inventory.mjs';
import driveService from './_lib/drive-service.mjs';

const { sendJson } = driveService;

// Internal dispatch key is added only by the Vercel rewrites below.
// The original method, body, headers, and business query parameters are passed through.
const HANDLERS = Object.freeze({
  'archive-inventory': archiveInventory,
  'full-raw-backup': fullRawBackup,
  'import-preflight': importPreflight,
  'subcollection-inventory': subcollectionInventory
});

export default async function handler(req, res) {
  const params = new URL(req.url || '/', 'https://local.invalid').searchParams;
  const tool = String(params.get('__catalogTool') || '').trim();
  const selected = HANDLERS[tool];

  if (!selected) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    return sendJson(res, 404, {
      ok: false,
      readOnly: true,
      writesPerformed: 0,
      deletesPerformed: 0,
      code: 'CATALOG_TOOL_NOT_FOUND',
      error: 'Endpoint katalog tidak ditemukan.'
    });
  }

  // Each original handler retains its own method, origin, session, role, and input validation.
  return selected(req, res);
}

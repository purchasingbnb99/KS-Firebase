import crypto from 'node:crypto';
import driveService from './_lib/drive-service.mjs';

const { env, readSession, originMatchesRequest, sendJson } = driveService;
const PROJECT_ID = 'kartustock-8c988';
const FIRESTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const ALLOWED_COLLECTIONS = new Set([
  'products',
  'mutations',
  'requests',
  'warehouses',
  'monthlyAssetSnapshots'
]);
const PAGE_SIZE_MAX = 200;
const MAX_DOCS_PER_COLLECTION = 30000;

let cachedToken = '';
let cachedTokenExpiresAt = 0;
let cachedTokenEmail = '';

function apiError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function readServiceAccount() {
  let account = null;
  const raw = env('FIREBASE_SERVICE_ACCOUNT_JSON');
  if (raw) {
    try { account = JSON.parse(raw); }
    catch { throw apiError(503, 'FIREBASE_SERVICE_ACCOUNT_INVALID', 'Service Account JSON tidak valid.'); }
  } else {
    account = {
      project_id: env('FIREBASE_PROJECT_ID'),
      client_email: env('FIREBASE_CLIENT_EMAIL'),
      private_key: env('FIREBASE_PRIVATE_KEY')
    };
  }
  const projectId = String(account?.project_id || env('FIREBASE_PROJECT_ID') || '').trim();
  const clientEmail = String(account?.client_email || env('FIREBASE_CLIENT_EMAIL') || '').trim();
  const privateKey = String(account?.private_key || env('FIREBASE_PRIVATE_KEY') || '').replace(/\\n/g, '\n').trim();
  if (projectId !== PROJECT_ID) throw apiError(503, 'FIREBASE_PROJECT_MISMATCH', `Service Account harus berasal dari project ${PROJECT_ID}.`);
  if (!clientEmail || !privateKey.includes('BEGIN PRIVATE KEY')) throw apiError(503, 'FIREBASE_SERVICE_ACCOUNT_NOT_CONFIGURED', 'Service Account Firestore belum dikonfigurasi.');
  return { clientEmail, privateKey };
}

function b64url(value) { return Buffer.from(value).toString('base64url'); }

async function getAccessToken(account) {
  if (cachedToken && cachedTokenExpiresAt > Date.now() + 60000 && cachedTokenEmail === account.clientEmail) return cachedToken;
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({
    iss: account.clientEmail,
    scope: FIRESTORE_SCOPE,
    aud: TOKEN_URL,
    iat: now,
    exp: now + 3600
  }));
  const unsigned = `${header}.${claims}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  let signature;
  try { signature = signer.sign(account.privateKey, 'base64url'); }
  catch { throw apiError(503, 'FIREBASE_PRIVATE_KEY_INVALID', 'Private key Service Account tidak valid.'); }

  // This POST only exchanges a signed JWT for an OAuth access token.
  // Firestore is accessed exclusively with GET requests in this module.
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${unsigned}.${signature}`
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.access_token) {
    console.error('Catalog import preflight token exchange failed:', response.status, result.error || 'TOKEN_ERROR');
    throw apiError(503, 'FIREBASE_TOKEN_EXCHANGE_FAILED', 'Vercel gagal memperoleh token Firestore.');
  }
  cachedToken = String(result.access_token);
  cachedTokenExpiresAt = Date.now() + Math.max(60, Number(result.expires_in || 3600)) * 1000;
  cachedTokenEmail = account.clientEmail;
  return cachedToken;
}

async function firestoreList(accessToken, collectionId, pageSize, pageToken) {
  const url = new URL(`${FIRESTORE_BASE}/${collectionId}`);
  url.searchParams.set('pageSize', String(pageSize));
  if (pageToken) url.searchParams.set('pageToken', pageToken);
  const response = await fetch(url.toString(), {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = String(payload?.error?.status || `HTTP_${response.status}`);
    throw apiError(response.status, code, `Pembacaan koleksi ${collectionId} gagal.`);
  }
  return payload;
}

function decodeValue(value) {
  if (!value || typeof value !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(value, 'nullValue')) return null;
  if (Object.prototype.hasOwnProperty.call(value, 'stringValue')) return value.stringValue;
  if (Object.prototype.hasOwnProperty.call(value, 'booleanValue')) return value.booleanValue;
  if (Object.prototype.hasOwnProperty.call(value, 'integerValue')) return Number(value.integerValue);
  if (Object.prototype.hasOwnProperty.call(value, 'doubleValue')) return Number(value.doubleValue);
  if (Object.prototype.hasOwnProperty.call(value, 'timestampValue')) return value.timestampValue;
  if (Object.prototype.hasOwnProperty.call(value, 'referenceValue')) return value.referenceValue;
  if (Object.prototype.hasOwnProperty.call(value, 'bytesValue')) return value.bytesValue;
  if (Object.prototype.hasOwnProperty.call(value, 'geoPointValue')) return value.geoPointValue;
  if (Object.prototype.hasOwnProperty.call(value, 'arrayValue')) return (value.arrayValue?.values || []).map(decodeValue);
  if (Object.prototype.hasOwnProperty.call(value, 'mapValue')) return decodeFields(value.mapValue?.fields || {});
  return null;
}

function decodeFields(fields) {
  const result = {};
  for (const [key, value] of Object.entries(fields || {})) result[key] = decodeValue(value);
  return result;
}

function documentId(document) {
  const parts = String(document?.name || '').split('/');
  return parts[parts.length - 1] || '';
}

function productSummary(document) {
  const data = decodeFields(document.fields || {});
  return {
    documentId: documentId(document),
    productId: String(data.id || documentId(document)),
    sku: String(data.sku || ''),
    name: String(data.name || ''),
    origin: String(data.origin || '').toLowerCase(),
    stock: Number.isFinite(Number(data.stock)) ? Number(data.stock) : null
  };
}

function snapshotReference(document) {
  const data = decodeFields(document.fields || {});
  const summary = data.summary && typeof data.summary === 'object' ? data.summary : {};
  return {
    documentId: documentId(document),
    period: String(data.period || documentId(document)),
    createTime: document.createTime || null,
    updateTime: document.updateTime || null,
    totalProducts: Number.isFinite(Number(summary.totalProducts ?? data.totalProducts)) ? Number(summary.totalProducts ?? data.totalProducts) : null,
    totalStock: Number.isFinite(Number(summary.totalStock ?? data.totalStock)) ? Number(summary.totalStock ?? data.totalStock) : null,
    totalAssetValue: Number.isFinite(Number(summary.totalAssetValue ?? data.totalAssetValue)) ? Number(summary.totalAssetValue ?? data.totalAssetValue) : null,
    fieldNames: Object.keys(document.fields || {})
  };
}

function safeError(error) {
  const status = Number(error?.status) || 500;
  const code = String(error?.code || 'CATALOG_IMPORT_PREFLIGHT_FAILED').slice(0, 80);
  const message = status >= 500 && status !== 503
    ? 'Preflight gagal membaca Firestore. Data Production tidak diubah; periksa log server.'
    : String(error?.message || 'Permintaan tidak dapat diproses.').slice(0, 240);
  return { status, body: { ok: false, readOnly: true, writesPerformed: 0, code, error: message } };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");

  if (req.method === 'OPTIONS') {
    if (!originMatchesRequest(req)) return sendJson(res, 403, { ok: false, error: 'ORIGIN_NOT_ALLOWED', writesPerformed: 0 });
    res.statusCode = 204;
    return res.end();
  }
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    return sendJson(res, 405, { ok: false, readOnly: true, writesPerformed: 0, error: 'METHOD_NOT_ALLOWED' });
  }
  if (!originMatchesRequest(req)) return sendJson(res, 403, { ok: false, readOnly: true, writesPerformed: 0, error: 'ORIGIN_NOT_ALLOWED' });

  const session = readSession(req);
  if (!session) return sendJson(res, 401, { ok: false, readOnly: true, writesPerformed: 0, error: 'ADMIN_SESSION_REQUIRED' });
  if (String(session.role || '').toLowerCase() !== 'admin') {
    return sendJson(res, 403, { ok: false, readOnly: true, writesPerformed: 0, error: 'ADMIN_ONLY' });
  }

  try {
    const params = new URL(req.url, 'https://local.invalid').searchParams;
    const collectionId = String(params.get('collection') || '').trim();
    if (!ALLOWED_COLLECTIONS.has(collectionId)) {
      throw apiError(400, 'COLLECTION_NOT_ALLOWED', 'Koleksi tidak termasuk allowlist preflight.');
    }
    const requestedPageSize = Number(params.get('pageSize') || 200);
    const pageSize = Number.isInteger(requestedPageSize) ? Math.min(PAGE_SIZE_MAX, Math.max(1, requestedPageSize)) : PAGE_SIZE_MAX;
    const pageToken = String(params.get('pageToken') || '');
    if (pageToken.length > 12000) throw apiError(400, 'PAGE_TOKEN_TOO_LONG', 'Page token terlalu panjang.');

    const account = readServiceAccount();
    const accessToken = await getAccessToken(account);
    const page = await firestoreList(accessToken, collectionId, pageSize, pageToken);
    const sourceDocuments = Array.isArray(page.documents) ? page.documents : [];
    if (sourceDocuments.length > MAX_DOCS_PER_COLLECTION) {
      throw apiError(413, 'COLLECTION_PAGE_LIMIT', 'Jumlah dokumen pada halaman melebihi batas aman.');
    }

    let documents = [];
    let excludedProducts = [];
    let snapshotReferences = [];
    if (collectionId === 'products') {
      for (const document of sourceDocuments) {
        const summary = productSummary(document);
        if (summary.origin === 'import') {
          documents.push({ documentId: summary.documentId, rawDocument: document });
        } else {
          excludedProducts.push(summary);
        }
      }
    } else if (collectionId === 'monthlyAssetSnapshots') {
      snapshotReferences = sourceDocuments.map(snapshotReference);
    } else {
      documents = sourceDocuments.map(document => ({ documentId: documentId(document), rawDocument: document }));
    }

    return sendJson(res, 200, {
      ok: true,
      readOnly: true,
      writesPerformed: 0,
      projectId: PROJECT_ID,
      database: '(default)',
      collection: collectionId,
      pageSize,
      documents,
      excludedProducts,
      snapshotReferences,
      scannedCount: sourceDocuments.length,
      returnedCount: documents.length,
      excludedCount: excludedProducts.length,
      referenceCount: snapshotReferences.length,
      nextPageToken: String(page.nextPageToken || ''),
      security: { role: 'admin', serverSideFirestoreRead: true, firestoreWritesAllowedByThisRoute: false }
    });
  } catch (error) {
    const safe = safeError(error);
    if (safe.status >= 500) console.error('Catalog import preflight failed:', safe.body.code);
    return sendJson(res, safe.status, safe.body);
  }
}

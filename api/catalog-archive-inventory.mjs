import crypto from 'node:crypto';
import driveService from './_lib/drive-service.mjs';

const { env, readSession, originMatchesRequest, sendJson } = driveService;
const PROJECT_ID = 'kartustock-8c988';
const DATABASE_ID = '(default)';
const FIRESTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FIRESTORE_DOCUMENTS = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents`;
const MAX_COLLECTION_ID_LENGTH = 150;
const MAX_COLLECTIONS = 1000;
const MAX_PAGE_TOKEN_LENGTH = 12000;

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

function base64url(value) { return Buffer.from(value).toString('base64url'); }

async function getAccessToken(account) {
  if (cachedToken && cachedTokenExpiresAt > Date.now() + 60000 && cachedTokenEmail === account.clientEmail) return cachedToken;
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = base64url(JSON.stringify({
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

  // OAuth token exchange only. It does not read or write Firestore data.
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
    console.error('Archive inventory token exchange failed:', response.status, result.error || 'TOKEN_ERROR');
    throw apiError(503, 'FIREBASE_TOKEN_EXCHANGE_FAILED', 'Vercel gagal memperoleh token Firestore.');
  }
  cachedToken = String(result.access_token);
  cachedTokenExpiresAt = Date.now() + Math.max(60, Number(result.expires_in || 3600)) * 1000;
  cachedTokenEmail = account.clientEmail;
  return cachedToken;
}

async function listRootCollectionIds(accessToken, pageToken = '') {
  const response = await fetch(`${FIRESTORE_DOCUMENTS}:listCollectionIds`, {
    // Firestore listCollectionIds is an HTTP POST but is a read-only discovery method.
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ pageSize: MAX_COLLECTIONS, ...(pageToken ? { pageToken } : {}) })
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = String(payload?.error?.status || `HTTP_${response.status}`);
    throw apiError(response.status, code, 'Inventaris nama koleksi Firestore gagal dibaca.');
  }
  return payload;
}

async function countRootCollection(accessToken, collectionId) {
  const body = {
    structuredAggregationQuery: {
      structuredQuery: { from: [{ collectionId }] },
      aggregations: [{ count: {}, alias: 'documentCount' }]
    }
  };
  const response = await fetch(`${FIRESTORE_DOCUMENTS}:runAggregationQuery`, {
    // Firestore count aggregation reads a count only; no document fields are returned.
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = String(payload?.error?.status || `HTTP_${response.status}`);
    throw apiError(response.status, code, `Count koleksi ${collectionId} gagal dibaca.`);
  }
  const responseItem = Array.isArray(payload) ? payload.find(item => item?.result?.aggregateFields?.documentCount) : payload;
  const rawCount = responseItem?.result?.aggregateFields?.documentCount?.integerValue;
  if (rawCount === undefined || !/^\d+$/.test(String(rawCount))) {
    throw apiError(502, 'FIRESTORE_COUNT_RESPONSE_INVALID', `Respons count koleksi ${collectionId} tidak dikenali.`);
  }
  return Number(rawCount);
}

function validCollectionId(value) {
  const id = String(value || '').trim();
  // Avoid path injection; Firestore collection IDs cannot contain a slash.
  return id.length > 0 && id.length <= MAX_COLLECTION_ID_LENGTH && !id.includes('/') && !id.includes('\\') && !/[\u0000-\u001f]/.test(id);
}

function safeError(error) {
  const status = Number(error?.status) || 500;
  const code = String(error?.code || 'ARCHIVE_INVENTORY_FAILED').slice(0, 80);
  const message = status >= 500 && status !== 503
    ? 'Inventaris gagal membaca metadata Firestore. Tidak ada data yang diubah; periksa log server.'
    : String(error?.message || 'Permintaan tidak dapat diproses.').slice(0, 240);
  return { status, body: { ok: false, readOnly: true, writesPerformed: 0, deletesPerformed: 0, code, error: message } };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");

  if (req.method === 'OPTIONS') {
    if (!originMatchesRequest(req)) return sendJson(res, 403, { ok: false, error: 'ORIGIN_NOT_ALLOWED', writesPerformed: 0, deletesPerformed: 0 });
    res.statusCode = 204;
    return res.end();
  }
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    return sendJson(res, 405, { ok: false, readOnly: true, writesPerformed: 0, deletesPerformed: 0, error: 'METHOD_NOT_ALLOWED' });
  }
  if (!originMatchesRequest(req)) return sendJson(res, 403, { ok: false, readOnly: true, writesPerformed: 0, deletesPerformed: 0, error: 'ORIGIN_NOT_ALLOWED' });

  const session = readSession(req);
  if (!session) return sendJson(res, 401, { ok: false, readOnly: true, writesPerformed: 0, deletesPerformed: 0, error: 'ADMIN_SESSION_REQUIRED' });
  if (String(session.role || '').toLowerCase() !== 'admin') {
    return sendJson(res, 403, { ok: false, readOnly: true, writesPerformed: 0, deletesPerformed: 0, error: 'ADMIN_ONLY' });
  }

  try {
    const params = new URL(req.url, 'https://local.invalid').searchParams;
    const action = String(params.get('action') || 'collections').trim();
    const pageToken = String(params.get('pageToken') || '');
    if (pageToken.length > MAX_PAGE_TOKEN_LENGTH) throw apiError(400, 'PAGE_TOKEN_TOO_LONG', 'Page token terlalu panjang.');
    const account = readServiceAccount();
    const accessToken = await getAccessToken(account);

    if (action === 'collections') {
      const page = await listRootCollectionIds(accessToken, pageToken);
      const ids = Array.isArray(page.collectionIds) ? page.collectionIds : [];
      if (ids.some(id => !validCollectionId(id))) throw apiError(502, 'COLLECTION_ID_INVALID', 'Firestore mengembalikan collection ID yang tidak valid.');
      return sendJson(res, 200, {
        ok: true,
        readOnly: true,
        projectId: PROJECT_ID,
        database: DATABASE_ID,
        scope: 'ROOT_COLLECTION_NAMES_ONLY',
        collectionIds: ids,
        nextPageToken: page.nextPageToken || null,
        writesPerformed: 0,
        deletesPerformed: 0,
        driveFilesDownloaded: 0,
        driveFilesDeleted: 0
      });
    }

    if (action === 'count') {
      const collectionId = String(params.get('collection') || '').trim();
      if (!validCollectionId(collectionId)) throw apiError(400, 'INVALID_COLLECTION_ID', 'Collection ID tidak valid.');
      const documentCount = await countRootCollection(accessToken, collectionId);
      return sendJson(res, 200, {
        ok: true,
        readOnly: true,
        projectId: PROJECT_ID,
        database: DATABASE_ID,
        scope: 'ROOT_COLLECTION_DOCUMENT_COUNT_ONLY',
        collectionId,
        documentCount,
        documentFieldsReturned: false,
        writesPerformed: 0,
        deletesPerformed: 0,
        driveFilesDownloaded: 0,
        driveFilesDeleted: 0
      });
    }

    throw apiError(400, 'INVALID_ACTION', 'Action harus collections atau count.');
  } catch (error) {
    const result = safeError(error);
    return sendJson(res, result.status, result.body);
  }
}

import crypto from 'node:crypto';
import driveService from './_lib/drive-service.mjs';

const { env, readSession, originMatchesRequest, sendJson, bodyObject } = driveService;
const PROJECT_ID = 'kartustock-8c988';
const DATABASE_ID = '(default)';
const DOCUMENTS_ROOT = `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents`;
const FIRESTORE_DOCUMENTS = `https://firestore.googleapis.com/v1/${DOCUMENTS_ROOT}`;
const FIRESTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const COLLECTIONS = ['mutations', 'products', 'requests', 'warehouses'];
const BASELINE_COUNTS = Object.freeze({ mutations: 104, products: 148, requests: 76, warehouses: 2 });
const PAGE_SIZE = 2; // bounded response size; Firestore documents are limited to 1 MiB - 4 bytes.
const MAX_PAGE_TOKEN_LENGTH = 12000;
const MAX_PAGE_RESPONSE_BYTES = 3.4 * 1024 * 1024;
const MAX_EXPORT_AGE_MS = 55 * 60 * 1000;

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

  // OAuth JWT exchange only. No Firestore data is written by this endpoint.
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
    console.error('Full raw backup token exchange failed:', response.status, result.error || 'TOKEN_ERROR');
    throw apiError(503, 'FIREBASE_TOKEN_EXCHANGE_FAILED', 'Vercel gagal memperoleh token Firestore.');
  }
  cachedToken = String(result.access_token);
  cachedTokenExpiresAt = Date.now() + Math.max(60, Number(result.expires_in || 3600)) * 1000;
  cachedTokenEmail = account.clientEmail;
  return cachedToken;
}

async function firestoreJson(url, options, fallbackMessage) {
  const response = await fetch(url, options);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = String(payload?.error?.status || `HTTP_${response.status}`);
    const status = response.status >= 400 && response.status < 500 ? response.status : 502;
    throw apiError(status, code, fallbackMessage);
  }
  return payload;
}

async function listRootCollectionIds(accessToken) {
  const ids = [];
  let pageToken = '';
  do {
    const payload = await firestoreJson(`${FIRESTORE_DOCUMENTS}:listCollectionIds`, {
      // Firestore listCollectionIds is an HTTP POST read-only discovery method.
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ pageSize: 1000, ...(pageToken ? { pageToken } : {}) })
    }, 'Daftar root collection Firestore gagal dibaca.');
    ids.push(...(Array.isArray(payload.collectionIds) ? payload.collectionIds : []));
    pageToken = String(payload.nextPageToken || '');
    if (ids.length > 1000) throw apiError(413, 'ROOT_COLLECTION_LIMIT', 'Jumlah root collection melebihi batas aman.');
  } while (pageToken);
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

function parseAggregationRows(payload) { return Array.isArray(payload) ? payload : [payload]; }

function extractCountAndReadTime(payload) {
  const rows = parseAggregationRows(payload);
  const resultRow = rows.find(row => row?.result?.aggregateFields?.documentCount?.integerValue !== undefined);
  const countText = resultRow?.result?.aggregateFields?.documentCount?.integerValue;
  const readTime = [...rows].reverse().find(row => typeof row?.readTime === 'string')?.readTime || '';
  if (countText === undefined || !/^\d+$/.test(String(countText))) throw apiError(502, 'FIRESTORE_COUNT_RESPONSE_INVALID', 'Respons hitungan Firestore tidak dikenali.');
  const count = Number(countText);
  if (!Number.isSafeInteger(count)) throw apiError(502, 'FIRESTORE_COUNT_UNSAFE', 'Hitungan dokumen di luar rentang aman.');
  return { count, readTime };
}

async function countCollection(accessToken, collectionId, readTime = '') {
  const body = {
    structuredAggregationQuery: {
      structuredQuery: { from: [{ collectionId }] },
      aggregations: [{ count: {}, alias: 'documentCount' }]
    },
    ...(readTime ? { readTime } : {})
  };
  const payload = await firestoreJson(`${FIRESTORE_DOCUMENTS}:runAggregationQuery`, {
    // Firestore count aggregation is read-only. readTime pins all counts to one snapshot.
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body)
  }, `Count koleksi ${collectionId} gagal dibaca.`);
  return extractCountAndReadTime(payload);
}

function validateReadTime(value) {
  const readTime = String(value || '').trim();
  const timestamp = Date.parse(readTime);
  if (!readTime || !Number.isFinite(timestamp)) throw apiError(400, 'READ_TIME_INVALID', 'Snapshot readTime tidak valid. Mulai ekspor baru.');
  const age = Date.now() - timestamp;
  if (age < -60000 || age > MAX_EXPORT_AGE_MS) throw apiError(409, 'READ_TIME_EXPIRED', 'Waktu snapshot sudah kedaluwarsa. Mulai backup baru agar seluruh dokumen memakai satu snapshot konsisten.');
  return readTime;
}

function normalizeDirectDocumentName(name, collectionId) {
  const prefix = `${DOCUMENTS_ROOT}/${collectionId}/`;
  const value = String(name || '');
  if (!value.startsWith(prefix)) throw apiError(502, 'DOCUMENT_NAME_OUT_OF_SCOPE', 'Firestore mengembalikan dokumen di luar project atau collection yang diizinkan.');
  const documentId = value.slice(prefix.length);
  if (!documentId || documentId.includes('/') || documentId.includes('\\')) throw apiError(502, 'DOCUMENT_PATH_NOT_ROOT_LEVEL', 'Dokumen tidak berada langsung di root collection yang diizinkan.');
  return value;
}

async function startSnapshot(accessToken) {
  const rootIds = await listRootCollectionIds(accessToken);
  const actual = rootIds.join('|');
  const expected = [...COLLECTIONS].sort((a, b) => a.localeCompare(b)).join('|');
  if (actual !== expected) {
    throw apiError(409, 'ROOT_COLLECTION_SCOPE_CHANGED', 'Daftar root collection Production berbeda dari inventaris Stage 1. Hentikan backup dan perbarui cakupan terlebih dahulu.');
  }

  // First aggregate obtains a Firestore-issued readTime; all other counts and pages use it.
  const first = await countCollection(accessToken, 'products');
  const readTime = validateReadTime(first.readTime);
  const counts = { products: first.count };
  for (const collectionId of COLLECTIONS) {
    if (collectionId === 'products') continue;
    counts[collectionId] = (await countCollection(accessToken, collectionId, readTime)).count;
  }

  for (const collectionId of COLLECTIONS) {
    if (counts[collectionId] !== BASELINE_COUNTS[collectionId]) {
      throw apiError(409, 'BASELINE_COUNT_MISMATCH', `Jumlah dokumen koleksi ${collectionId} berbeda dari inventaris 2 Desember 2026. Tidak ada paket backup yang dibuat; tinjau ulang cakupan dan baseline.`);
    }
  }
  const rootIdsAfter = await listRootCollectionIds(accessToken);
  if (rootIdsAfter.join('|') !== expected) throw apiError(409, 'ROOT_COLLECTION_SCOPE_CHANGED', 'Daftar root collection berubah selama persiapan snapshot. Ulangi pemetaan sebelum backup.');

  return {
    ok: true,
    readOnly: true,
    projectId: PROJECT_ID,
    database: DATABASE_ID,
    snapshotReadTime: readTime,
    collections: COLLECTIONS.map(collectionId => ({ collectionId, expectedDocumentCount: counts[collectionId] })),
    totalExpectedDocuments: COLLECTIONS.reduce((sum, id) => sum + counts[id], 0),
    pageSize: PAGE_SIZE,
    snapshotConsistency: 'ALL_COLLECTIONS_PINNED_TO_ONE_FIRESTORE_READ_TIME',
    writesPerformed: 0,
    deletesPerformed: 0,
    driveFilesDownloaded: 0,
    driveFilesDeleted: 0
  };
}

async function readCollectionPage(accessToken, collectionId, pageToken, readTime) {
  if (!COLLECTIONS.includes(collectionId)) throw apiError(400, 'COLLECTION_NOT_ALLOWED', 'Collection tidak termasuk dalam cakupan backup yang telah dipetakan.');
  if (pageToken.length > MAX_PAGE_TOKEN_LENGTH) throw apiError(400, 'PAGE_TOKEN_TOO_LONG', 'Page token terlalu panjang.');
  const pinnedReadTime = validateReadTime(readTime);
  const url = new URL(`${FIRESTORE_DOCUMENTS}/${encodeURIComponent(collectionId)}`);
  url.searchParams.set('pageSize', String(PAGE_SIZE));
  url.searchParams.set('readTime', pinnedReadTime);
  if (pageToken) url.searchParams.set('pageToken', pageToken);
  const payload = await firestoreJson(url.toString(), {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }
  }, `Dokumen koleksi ${collectionId} gagal dibaca.`);
  const documents = Array.isArray(payload.documents) ? payload.documents : [];
  const names = new Set();
  for (const document of documents) {
    const name = normalizeDirectDocumentName(document?.name, collectionId);
    if (names.has(name)) throw apiError(502, 'DUPLICATE_DOCUMENT_IN_PAGE', 'Firestore mengembalikan document path ganda.');
    names.add(name);
  }
  const responseBody = {
    ok: true,
    readOnly: true,
    projectId: PROJECT_ID,
    database: DATABASE_ID,
    collectionId,
    snapshotReadTime: pinnedReadTime,
    rawDocuments: documents,
    nextPageToken: String(payload.nextPageToken || ''),
    writesPerformed: 0,
    deletesPerformed: 0,
    driveFilesDownloaded: 0,
    driveFilesDeleted: 0
  };
  if (Buffer.byteLength(JSON.stringify(responseBody), 'utf8') > MAX_PAGE_RESPONSE_BYTES) {
    throw apiError(413, 'PAGE_RESPONSE_TOO_LARGE', 'Halaman dokumen terlalu besar untuk dikirim dengan aman. Backup dihentikan tanpa membuat arsip parsial.');
  }
  return responseBody;
}

function safeError(error) {
  const status = Number(error?.status) || 500;
  const code = String(error?.code || 'FULL_RAW_BACKUP_FAILED').slice(0, 80);
  const message = status >= 500 && status !== 503
    ? 'Full raw backup gagal membaca Firestore. Tidak ada data yang diubah; periksa log server.'
    : String(error?.message || 'Permintaan tidak dapat diproses.').slice(0, 240);
  return { status, body: { ok: false, readOnly: true, code, error: message, writesPerformed: 0, deletesPerformed: 0, driveFilesDownloaded: 0, driveFilesDeleted: 0 } };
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
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST, OPTIONS');
    return sendJson(res, 405, { ok: false, readOnly: true, error: 'METHOD_NOT_ALLOWED', writesPerformed: 0, deletesPerformed: 0 });
  }
  if (!originMatchesRequest(req)) return sendJson(res, 403, { ok: false, readOnly: true, error: 'ORIGIN_NOT_ALLOWED', writesPerformed: 0, deletesPerformed: 0 });

  const session = readSession(req);
  if (!session) return sendJson(res, 401, { ok: false, readOnly: true, error: 'ADMIN_SESSION_REQUIRED', writesPerformed: 0, deletesPerformed: 0 });
  if (String(session.role || '').toLowerCase() !== 'admin') return sendJson(res, 403, { ok: false, readOnly: true, error: 'ADMIN_ONLY', writesPerformed: 0, deletesPerformed: 0 });

  try {
    const body = bodyObject(req);
    const action = String(body.action || '').trim();
    const allowedKeys = action === 'start'
      ? new Set(['action'])
      : action === 'page'
        ? new Set(['action', 'collectionId', 'pageToken', 'readTime'])
        : new Set(['action']);
    if (Object.keys(body).some(key => !allowedKeys.has(key))) throw apiError(400, 'UNEXPECTED_REQUEST_FIELD', 'Field permintaan tidak diizinkan.');
    if (!['start', 'page'].includes(action)) throw apiError(400, 'INVALID_ACTION', 'Aksi backup tidak dikenal.');

    const account = readServiceAccount();
    const accessToken = await getAccessToken(account);
    const result = action === 'start'
      ? await startSnapshot(accessToken)
      : await readCollectionPage(accessToken, String(body.collectionId || '').trim(), String(body.pageToken || ''), String(body.readTime || ''));
    return sendJson(res, 200, result);
  } catch (error) {
    const safe = safeError(error);
    if (safe.status >= 500) console.error('Full raw backup failed:', safe.body.code);
    return sendJson(res, safe.status, safe.body);
  }
}

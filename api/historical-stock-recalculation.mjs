import crypto from 'node:crypto';
import driveService from './_lib/drive-service.mjs';
import {
  buildHistoricalRecalculationReport,
  normalizeFirestoreDocuments
} from './_lib/historical-stock-engine.mjs';

const { env, readSession, originMatchesRequest, sendJson } = driveService;
const PROJECT_ID = 'kartustock-8c988';
const FIRESTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const PAGE_SIZE = 500;
const MAX_DOCS_PER_COLLECTION = 30000;
const MAX_RESPONSE_PRODUCTS = 1000;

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
    console.error('Historical recalculation token exchange failed:', response.status, result.error || 'TOKEN_ERROR');
    throw apiError(503, 'FIREBASE_TOKEN_EXCHANGE_FAILED', 'Vercel gagal memperoleh token Firestore.');
  }
  cachedToken = String(result.access_token);
  cachedTokenExpiresAt = Date.now() + Math.max(60, Number(result.expires_in || 3600)) * 1000;
  cachedTokenEmail = account.clientEmail;
  return cachedToken;
}

async function firestoreGet(accessToken, url) {
  const response = await fetch(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const status = String(payload?.error?.status || '');
    const error = apiError(response.status, status || `HTTP_${response.status}`, 'Pembacaan data Firestore gagal.');
    throw error;
  }
  return payload;
}

async function listCollection(accessToken, collectionId) {
  const records = [];
  let pageToken = '';
  do {
    const url = new URL(`${FIRESTORE_BASE}/${collectionId}`);
    url.searchParams.set('pageSize', String(PAGE_SIZE));
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const response = await firestoreGet(accessToken, url.toString());
    records.push(...normalizeFirestoreDocuments(response.documents || []));
    if (records.length > MAX_DOCS_PER_COLLECTION) {
      throw apiError(413, 'COLLECTION_SCAN_LIMIT', `Koleksi ${collectionId} melewati batas pemeriksaan ${MAX_DOCS_PER_COLLECTION} dokumen.`);
    }
    pageToken = String(response.nextPageToken || '');
  } while (pageToken);
  return records;
}

function safeError(error) {
  const status = Number(error?.status) || 500;
  const code = String(error?.code || 'HISTORICAL_RECALCULATION_FAILED').slice(0, 80);
  const message = status >= 500 && status !== 503
    ? 'Audit rekonstruksi gagal. Data Production tidak diubah; periksa log server.'
    : String(error?.message || 'Permintaan tidak dapat diproses.').slice(0, 240);
  return { status, body: { ok: false, readOnly: true, code, error: message, writesPerformed: 0 } };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');

  if (req.method === 'OPTIONS') {
    if (!originMatchesRequest(req)) return sendJson(res, 403, { ok: false, error: 'ORIGIN_NOT_ALLOWED', writesPerformed: 0 });
    res.statusCode = 204;
    return res.end();
  }
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET, OPTIONS');
    return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED', readOnly: true, writesPerformed: 0 });
  }
  if (!originMatchesRequest(req)) return sendJson(res, 403, { ok: false, error: 'ORIGIN_NOT_ALLOWED', readOnly: true, writesPerformed: 0 });

  const session = readSession(req);
  if (!session) return sendJson(res, 401, { ok: false, error: 'ADMIN_SESSION_REQUIRED', readOnly: true, writesPerformed: 0 });
  if (String(session.role || '').toLowerCase() !== 'admin') {
    return sendJson(res, 403, { ok: false, error: 'ADMIN_ONLY', readOnly: true, writesPerformed: 0 });
  }

  try {
    const skuFilter = String(req.query?.sku || new URL(req.url, 'https://local.invalid').searchParams.get('sku') || '').trim();
    if (skuFilter.length > 80) throw apiError(400, 'SKU_FILTER_TOO_LONG', 'Filter SKU terlalu panjang.');

    const account = readServiceAccount();
    const accessToken = await getAccessToken(account);
    const [products, mutations, requests, warehouses] = await Promise.all([
      listCollection(accessToken, 'products'),
      listCollection(accessToken, 'mutations'),
      listCollection(accessToken, 'requests'),
      listCollection(accessToken, 'warehouses')
    ]);

    const report = buildHistoricalRecalculationReport({ products, mutations, requests, skuFilter });
    report.totals.warehousesInFirestore = warehouses.length;
    report.totals.productsOmittedFromResponse = Math.max(0, report.products.length - MAX_RESPONSE_PRODUCTS);
    report.products = report.products.slice(0, MAX_RESPONSE_PRODUCTS);
    report.security = { role: 'admin', serverSideFirestoreRead: true, firestoreWritesAllowedByThisRoute: false };
    return sendJson(res, 200, report);
  } catch (error) {
    const safe = safeError(error);
    if (safe.status >= 500) console.error('Historical stock preview failed:', safe.body.code);
    return sendJson(res, safe.status, safe.body);
  }
}

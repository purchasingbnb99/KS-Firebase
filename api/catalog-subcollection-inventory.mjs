import crypto from 'node:crypto';
import driveService from './_lib/drive-service.mjs';

const { env, readSession, originMatchesRequest, sendJson, bodyObject } = driveService;
const PROJECT_ID = 'kartustock-8c988';
const DATABASE_ID = '(default)';
const FIRESTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DOCUMENTS_ROOT = `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents`;
const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/${DOCUMENTS_ROOT}`;
const MAX_COLLECTION_ID_LENGTH = 150;
const MAX_COLLECTIONS_PER_PARENT = 5000;
const MAX_DOCUMENT_ID_LENGTH = 1500;
const MAX_PAGE_SIZE = 200;
const MAX_BATCH_PATHS = 20;
const MAX_PAGE_TOKEN_LENGTH = 16000;
const MAX_PATH_LENGTH = 6000;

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

  // OAuth JWT exchange only. Firestore operations below are read-only.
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
    console.error('Subcollection inventory token exchange failed:', response.status, result.error || 'TOKEN_ERROR');
    throw apiError(503, 'FIREBASE_TOKEN_EXCHANGE_FAILED', 'Vercel gagal memperoleh token Firestore.');
  }
  cachedToken = String(result.access_token);
  cachedTokenExpiresAt = Date.now() + Math.max(60, Number(result.expires_in || 3600)) * 1000;
  cachedTokenEmail = account.clientEmail;
  return cachedToken;
}

function validCollectionId(value) {
  const id = String(value || '').trim();
  return id.length > 0 && id.length <= MAX_COLLECTION_ID_LENGTH && !id.includes('/') && !id.includes('\\') && !/[\u0000-\u001f]/.test(id);
}

function normalizeDocumentPath(value) {
  const path = String(value || '').trim().replace(/^\/+|\/+$/g, '');
  if (!path || path.length > MAX_PATH_LENGTH || path.includes('\\') || /[\u0000-\u001f]/.test(path)) {
    throw apiError(400, 'INVALID_DOCUMENT_PATH', 'Document path tidak valid.');
  }
  const parts = path.split('/');
  if (parts.length % 2 !== 0 || parts.some((part, index) => {
    if (!part || part === '.' || part === '..') return true;
    const isCollectionId = index % 2 === 0;
    return isCollectionId ? part.length > MAX_COLLECTION_ID_LENGTH : part.length > MAX_DOCUMENT_ID_LENGTH;
  })) throw apiError(400, 'INVALID_DOCUMENT_PATH', 'Document path harus berupa pasangan collection/document yang valid.');
  return parts.join('/');
}

function parentResource(parentDocumentPath = '') {
  if (!parentDocumentPath) return FIRESTORE_BASE;
  const normalized = normalizeDocumentPath(parentDocumentPath);
  return `${FIRESTORE_BASE}/${normalized.split('/').map(encodeURIComponent).join('/')}`;
}

function normalizeFullDocumentName(name) {
  const prefix = `${DOCUMENTS_ROOT}/`;
  const value = String(name || '');
  if (!value.startsWith(prefix)) throw apiError(502, 'DOCUMENT_NAME_INVALID', 'Firestore mengembalikan nama dokumen di luar project/database yang diizinkan.');
  return normalizeDocumentPath(value.slice(prefix.length));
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

async function listRootCollections(accessToken, pageToken = '') {
  return firestoreJson(`${FIRESTORE_BASE}:listCollectionIds`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ pageSize: 1000, ...(pageToken ? { pageToken } : {}) })
  }, 'Nama root collection gagal dibaca.');
}

async function listChildCollections(accessToken, documentPath) {
  const resource = parentResource(documentPath);
  const ids = [];
  let pageToken = '';
  do {
    const response = await firestoreJson(`${resource}:listCollectionIds`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ pageSize: 1000, ...(pageToken ? { pageToken } : {}) })
    }, 'Nama subcollection gagal dibaca.');
    const pageIds = Array.isArray(response.collectionIds) ? response.collectionIds : [];
    if (pageIds.some(id => !validCollectionId(id))) throw apiError(502, 'COLLECTION_ID_INVALID', 'Firestore mengembalikan collection ID yang tidak valid.');
    ids.push(...pageIds);
    if (ids.length > MAX_COLLECTIONS_PER_PARENT) throw apiError(413, 'SUBCOLLECTION_LIMIT_EXCEEDED', `Satu parent memiliki lebih dari ${MAX_COLLECTIONS_PER_PARENT} subcollection.`);
    pageToken = response.nextPageToken || '';
  } while (pageToken);
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

async function listDocumentsPage(accessToken, parentDocumentPath, collectionId, pageToken = '') {
  if (!validCollectionId(collectionId)) throw apiError(400, 'INVALID_COLLECTION_ID', 'Collection ID tidak valid.');
  if (pageToken.length > MAX_PAGE_TOKEN_LENGTH) throw apiError(400, 'PAGE_TOKEN_TOO_LONG', 'Page token terlalu panjang.');
  const resource = parentResource(parentDocumentPath);
  const url = new URL(`${resource}/${encodeURIComponent(collectionId)}`);
  url.searchParams.set('pageSize', String(MAX_PAGE_SIZE));
  url.searchParams.set('showMissing', 'true');
  if (pageToken) url.searchParams.set('pageToken', pageToken);
  const payload = await firestoreJson(url.toString(), {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' }
  }, 'Daftar document path gagal dibaca.');
  const documents = Array.isArray(payload.documents) ? payload.documents : [];
  const mapped = documents.map(document => {
    const documentPath = normalizeFullDocumentName(document.name);
    const exists = !!(document.createTime || document.updateTime);
    return { documentPath, exists, hasChildrenCandidate: true };
  });
  return { documents: mapped, nextPageToken: payload.nextPageToken || null };
}

async function countCollection(accessToken, parentDocumentPath, collectionId) {
  if (!validCollectionId(collectionId)) throw apiError(400, 'INVALID_COLLECTION_ID', 'Collection ID tidak valid.');
  const resource = parentResource(parentDocumentPath);
  const body = {
    structuredAggregationQuery: {
      structuredQuery: { from: [{ collectionId }] },
      aggregations: [{ count: {}, alias: 'documentCount' }]
    }
  };
  const payload = await firestoreJson(`${resource}:runAggregationQuery`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body)
  }, `Count koleksi ${collectionId} gagal dibaca.`);
  const rows = Array.isArray(payload) ? payload : [payload];
  const rawCount = rows.find(row => row?.result?.aggregateFields?.documentCount)?.result?.aggregateFields?.documentCount?.integerValue;
  if (rawCount === undefined || !/^\d+$/.test(String(rawCount))) throw apiError(502, 'FIRESTORE_COUNT_RESPONSE_INVALID', `Respons count koleksi ${collectionId} tidak dikenali.`);
  return Number(rawCount);
}

function safeError(error) {
  const status = Number(error?.status) || 500;
  const code = String(error?.code || 'SUBCOLLECTION_INVENTORY_FAILED').slice(0, 80);
  const message = status >= 500 && status !== 503
    ? 'Inventaris subcollection gagal membaca metadata Firestore. Tidak ada data yang diubah; periksa log server.'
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
  if (!['GET', 'POST'].includes(req.method)) {
    res.setHeader('Allow', 'GET, POST, OPTIONS');
    return sendJson(res, 405, { ok: false, readOnly: true, writesPerformed: 0, deletesPerformed: 0, error: 'METHOD_NOT_ALLOWED' });
  }
  if (!originMatchesRequest(req)) return sendJson(res, 403, { ok: false, readOnly: true, writesPerformed: 0, deletesPerformed: 0, error: 'ORIGIN_NOT_ALLOWED' });

  const session = readSession(req);
  if (!session) return sendJson(res, 401, { ok: false, readOnly: true, writesPerformed: 0, deletesPerformed: 0, error: 'ADMIN_SESSION_REQUIRED' });
  if (String(session.role || '').toLowerCase() !== 'admin') return sendJson(res, 403, { ok: false, readOnly: true, writesPerformed: 0, deletesPerformed: 0, error: 'ADMIN_ONLY' });

  try {
    const params = new URL(req.url, 'https://local.invalid').searchParams;
    const body = req.method === 'POST' ? bodyObject(req) : {};
    const action = String((req.method === 'POST' ? body.action : params.get('action')) || 'root-collections').trim();
    if (req.method === 'POST' && action !== 'children-batch') throw apiError(405, 'METHOD_NOT_ALLOWED_FOR_ACTION', 'POST hanya diizinkan untuk children-batch yang bersifat read-only.');
    const account = readServiceAccount();
    const accessToken = await getAccessToken(account);

    if (action === 'root-collections') {
      const pageToken = String(params.get('pageToken') || '');
      if (pageToken.length > MAX_PAGE_TOKEN_LENGTH) throw apiError(400, 'PAGE_TOKEN_TOO_LONG', 'Page token terlalu panjang.');
      const page = await listRootCollections(accessToken, pageToken);
      const ids = Array.isArray(page.collectionIds) ? page.collectionIds : [];
      if (ids.some(id => !validCollectionId(id))) throw apiError(502, 'COLLECTION_ID_INVALID', 'Firestore mengembalikan collection ID yang tidak valid.');
      return sendJson(res, 200, { ok: true, action, projectId: PROJECT_ID, database: DATABASE_ID, collectionIds: ids, nextPageToken: page.nextPageToken || null, readOnly: true, writesPerformed: 0, deletesPerformed: 0 });
    }

    if (action === 'document-page') {
      const parentDocumentPath = String(params.get('parentDocumentPath') || '');
      if (parentDocumentPath) normalizeDocumentPath(parentDocumentPath);
      const collectionId = String(params.get('collection') || '');
      const pageToken = String(params.get('pageToken') || '');
      const page = await listDocumentsPage(accessToken, parentDocumentPath, collectionId, pageToken);
      return sendJson(res, 200, {
        ok: true, action,
        parentDocumentPath: parentDocumentPath || null,
        collectionId,
        documents: page.documents,
        nextPageToken: page.nextPageToken,
        fieldsReturnedToBrowser: false,
        scope: 'DOCUMENT_PATHS_AND_EXISTENCE_ONLY',
        writesPerformed: 0, deletesPerformed: 0
      });
    }

    if (action === 'children-batch') {
      const paths = body.documentPaths;
      if (!Array.isArray(paths) || paths.length < 1 || paths.length > MAX_BATCH_PATHS) throw apiError(400, 'DOCUMENT_PATH_BATCH_SIZE_INVALID', `Batch harus berisi 1 sampai ${MAX_BATCH_PATHS} document path.`);
      const normalized = [...new Set(paths.map(normalizeDocumentPath))];
      const parents = await Promise.all(normalized.map(async documentPath => ({ documentPath, collectionIds: await listChildCollections(accessToken, documentPath) })));
      return sendJson(res, 200, { ok: true, action, parents, fieldsReturnedToBrowser: false, writesPerformed: 0, deletesPerformed: 0 });
    }

    if (action === 'count') {
      const parentDocumentPath = String(params.get('parentDocumentPath') || '');
      if (parentDocumentPath) normalizeDocumentPath(parentDocumentPath);
      const collectionId = String(params.get('collection') || '');
      const documentCount = await countCollection(accessToken, parentDocumentPath, collectionId);
      return sendJson(res, 200, { ok: true, action, parentDocumentPath: parentDocumentPath || null, collectionId, documentCount, countIncludesMissingParents: false, writesPerformed: 0, deletesPerformed: 0 });
    }

    throw apiError(400, 'INVALID_ACTION', 'Action harus root-collections, document-page, children-batch, atau count.');
  } catch (error) {
    const result = safeError(error);
    return sendJson(res, result.status, result.body);
  }
}

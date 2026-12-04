import driveService from './_lib/drive-service.mjs';
import { getLegacyArchiveFirestoreAccessToken } from './_lib/legacy-archive-wif.mjs';

const { env, readSession, sendJson, bodyObject } = driveService;
const PROJECT_ID = 'kartustock-8c988';
const DATABASE_ID = '(default)';
const COLLECTION_ID = 'legacyImportResetArchive';
const DOCUMENTS_ROOT = `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents`;
const COLLECTION_URL = `https://firestore.googleapis.com/v1/${DOCUMENTS_ROOT}/${COLLECTION_ID}`;
const FIRESTORE_DOCUMENTS = `https://firestore.googleapis.com/v1/${DOCUMENTS_ROOT}`;
const ALLOWED_ORIGIN = 'https://ks.purchasing.my.id';
const ALLOWED_HOST = 'ks.purchasing.my.id';
const EXPECTED_COUNTS = Object.freeze({ products: 52, requests: 47, mutations: 70 });
const EXPECTED_TOTAL = 169;
const PAGE_SIZE = 200;
const MAX_DOCUMENTS = 300;
const MAX_RESPONSE_BYTES = 3.4 * 1024 * 1024;
const MAX_PAGE_TOKEN_LENGTH = 12000;

const readRateBuckets = new Map();

function apiError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function firstHeader(value) {
  return String(value || '').split(',')[0].trim();
}

// Archive access is intentionally stricter than the shared application's general origin helper:
// requests without Origin, over HTTP, from preview domains, or from another host are rejected.
function strictSameOrigin(req) {
  const origin = String(req.headers.origin || '').trim();
  const host = firstHeader(req.headers.host).toLowerCase();
  const forwardedHost = firstHeader(req.headers['x-forwarded-host']).toLowerCase();
  const forwardedProto = firstHeader(req.headers['x-forwarded-proto']).toLowerCase();
  const protocol = forwardedProto || (req.socket?.encrypted ? 'https' : 'http');
  if (!origin || host !== ALLOWED_HOST || (forwardedHost && forwardedHost !== ALLOWED_HOST) || protocol !== 'https') return false;
  try {
    const parsed = new URL(origin);
    return parsed.origin === ALLOWED_ORIGIN && parsed.host.toLowerCase() === ALLOWED_HOST && parsed.protocol === 'https:';
  } catch {
    return false;
  }
}


function isReadRateLimited(req) {
  const ip = firstHeader(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown') || 'unknown';
  const now = Date.now();
  const prior = readRateBuckets.get(ip);
  if (!prior || now - prior.startedAt >= 60_000) {
    readRateBuckets.set(ip, { startedAt: now, count: 1 });
    if (readRateBuckets.size > 1000) {
      for (const [key, value] of readRateBuckets) if (now - value.startedAt >= 60_000) readRateBuckets.delete(key);
    }
    return false;
  }
  if (prior.count >= 20) return true;
  prior.count++;
  return false;
}

async function firestoreJson(url, options, fallbackMessage) {
  const response = await fetch(url, {
    ...options,
    headers: {
      Accept: 'application/json',
      ...(options?.headers || {})
    }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = String(payload?.error?.status || `HTTP_${response.status}`);
    const status = response.status >= 400 && response.status < 500 ? response.status : 502;
    throw apiError(status, code, fallbackMessage);
  }
  return payload;
}

function parseAggregationRows(payload) {
  return Array.isArray(payload) ? payload : [payload];
}

function extractCountAndReadTime(payload) {
  const rows = parseAggregationRows(payload);
  const row = rows.find(item => item?.result?.aggregateFields?.archiveCount?.integerValue !== undefined);
  const countText = row?.result?.aggregateFields?.archiveCount?.integerValue;
  const readTime = [...rows].reverse().find(item => typeof item?.readTime === 'string')?.readTime || '';
  if (countText === undefined || !/^\d+$/.test(String(countText)) || !readTime) {
    throw apiError(502, 'LEGACY_ARCHIVE_COUNT_RESPONSE_INVALID', 'Respons count/readTime Firestore tidak valid.');
  }
  const count = Number(countText);
  if (!Number.isSafeInteger(count)) throw apiError(502, 'LEGACY_ARCHIVE_COUNT_UNSAFE', 'Jumlah dokumen arsip di luar rentang aman.');
  return { count, readTime };
}

async function countArchive(accessToken) {
  const payload = await firestoreJson(`${FIRESTORE_DOCUMENTS}:runAggregationQuery`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      structuredAggregationQuery: {
        structuredQuery: { from: [{ collectionId: COLLECTION_ID }] },
        aggregations: [{ count: {}, alias: 'archiveCount' }]
      }
    })
  }, 'Jumlah dokumen Legacy Archive gagal dibaca.');
  return extractCountAndReadTime(payload);
}

function decodeFirestoreValue(value) {
  if (!value || typeof value !== 'object') return null;
  if (Object.prototype.hasOwnProperty.call(value, 'nullValue')) return null;
  if (Object.prototype.hasOwnProperty.call(value, 'stringValue')) return value.stringValue;
  if (Object.prototype.hasOwnProperty.call(value, 'booleanValue')) return value.booleanValue;
  if (Object.prototype.hasOwnProperty.call(value, 'integerValue')) {
    const raw = String(value.integerValue);
    const number = Number(raw);
    return Number.isSafeInteger(number) ? number : raw;
  }
  if (Object.prototype.hasOwnProperty.call(value, 'doubleValue')) return Number(value.doubleValue);
  if (Object.prototype.hasOwnProperty.call(value, 'timestampValue')) return String(value.timestampValue);
  if (Object.prototype.hasOwnProperty.call(value, 'referenceValue')) return { __firestoreType: 'reference', value: String(value.referenceValue) };
  if (Object.prototype.hasOwnProperty.call(value, 'bytesValue')) return { __firestoreType: 'bytes', base64: String(value.bytesValue) };
  if (Object.prototype.hasOwnProperty.call(value, 'geoPointValue')) return { __firestoreType: 'geoPoint', ...value.geoPointValue };
  if (Object.prototype.hasOwnProperty.call(value, 'arrayValue')) return (value.arrayValue?.values || []).map(decodeFirestoreValue);
  if (Object.prototype.hasOwnProperty.call(value, 'mapValue')) return decodeFirestoreMap(value.mapValue?.fields || {});
  return null;
}

function decodeFirestoreMap(fields) {
  const result = {};
  for (const [key, value] of Object.entries(fields || {})) result[key] = decodeFirestoreValue(value);
  return result;
}

function validateArchiveDocument(document) {
  const prefix = `${DOCUMENTS_ROOT}/${COLLECTION_ID}/`;
  const fullName = String(document?.name || '');
  if (!fullName.startsWith(prefix)) throw apiError(502, 'LEGACY_ARCHIVE_DOCUMENT_OUT_OF_SCOPE', 'Firestore mengembalikan dokumen di luar koleksi arsip yang diizinkan.');
  const archiveDocumentId = fullName.slice(prefix.length);
  if (!archiveDocumentId || archiveDocumentId.includes('/') || archiveDocumentId.includes('\\')) {
    throw apiError(502, 'LEGACY_ARCHIVE_DOCUMENT_PATH_INVALID', 'Path dokumen arsip tidak valid.');
  }

  const fields = document?.fields || {};
  const data = decodeFirestoreMap(fields);
  const sourceCollection = String(data.sourceCollection || '').toLowerCase();
  const sourceDocumentId = String(data.sourceDocumentId || '');
  const sourceDocumentName = String(data.sourceDocumentName || '');
  if (!Object.prototype.hasOwnProperty.call(EXPECTED_COUNTS, sourceCollection)) {
    throw apiError(502, 'LEGACY_ARCHIVE_SOURCE_COLLECTION_INVALID', 'Jenis koleksi sumber arsip tidak dikenal.');
  }
  if (!sourceDocumentId || sourceDocumentId.includes('/') || sourceDocumentId.includes('\\')) {
    throw apiError(502, 'LEGACY_ARCHIVE_SOURCE_ID_INVALID', 'ID dokumen sumber arsip tidak valid.');
  }
  const idPrefix = sourceCollection === 'products' ? 'product' : sourceCollection === 'requests' ? 'request' : 'mutation';
  if (archiveDocumentId !== `${idPrefix}__${sourceDocumentId}`) {
    throw apiError(502, 'LEGACY_ARCHIVE_IDENTITY_MISMATCH', 'ID arsip tidak cocok dengan identitas dokumen sumber.');
  }
  const expectedSourceName = `${DOCUMENTS_ROOT}/${sourceCollection}/${sourceDocumentId}`;
  if (sourceDocumentName !== expectedSourceName) {
    throw apiError(502, 'LEGACY_ARCHIVE_SOURCE_PATH_MISMATCH', 'Path dokumen sumber tidak cocok dengan collection dan ID sumber.');
  }
  if (!fields.sourceFields?.mapValue || typeof fields.sourceFields.mapValue.fields !== 'object') {
    throw apiError(502, 'LEGACY_ARCHIVE_SOURCE_FIELDS_INVALID', 'Data sourceFields mentah tidak ditemukan atau tidak valid.');
  }
  if (!data.archiveClass || !data.archivedAt || !data.archiveVersion) {
    throw apiError(502, 'LEGACY_ARCHIVE_METADATA_INVALID', 'Metadata dokumen arsip tidak lengkap.');
  }

  return {
    archiveDocumentId,
    sourceCollection,
    sourceDocumentId,
    sourceDocumentName,
    archiveClass: String(data.archiveClass),
    archiveVersion: String(data.archiveVersion),
    archivedAt: String(data.archivedAt),
    reconciliationEvidence: data.reconciliationEvidence == null ? '' : String(data.reconciliationEvidence),
    sourceFields: decodeFirestoreMap(fields.sourceFields.mapValue.fields),
    // Preserve the original Firestore typed-value map for audit/forensic inspection.
    sourceFieldsRaw: fields.sourceFields.mapValue.fields
  };
}

async function listArchiveDocuments(accessToken, readTime) {
  const documents = [];
  const seenNames = new Set();
  let pageToken = '';
  do {
    if (pageToken.length > MAX_PAGE_TOKEN_LENGTH) throw apiError(502, 'LEGACY_ARCHIVE_PAGE_TOKEN_INVALID', 'Page token arsip terlalu panjang.');
    const url = new URL(COLLECTION_URL);
    url.searchParams.set('pageSize', String(PAGE_SIZE));
    url.searchParams.set('readTime', readTime);
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const payload = await firestoreJson(url.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${accessToken}` }
    }, 'Dokumen Legacy Archive gagal dibaca.');

    for (const rawDocument of Array.isArray(payload.documents) ? payload.documents : []) {
      const name = String(rawDocument?.name || '');
      if (seenNames.has(name)) throw apiError(502, 'LEGACY_ARCHIVE_DUPLICATE_DOCUMENT', 'Firestore mengembalikan path dokumen arsip ganda.');
      seenNames.add(name);
      documents.push(validateArchiveDocument(rawDocument));
      if (documents.length > MAX_DOCUMENTS) throw apiError(413, 'LEGACY_ARCHIVE_DOCUMENT_LIMIT', 'Jumlah arsip melebihi batas tampilan saat ini.');
    }
    pageToken = String(payload.nextPageToken || '');
  } while (pageToken);
  return documents;
}

function validateArchivePartition(documents) {
  const counts = { products: 0, requests: 0, mutations: 0 };
  const sourceIdentities = new Set();
  for (const document of documents) {
    counts[document.sourceCollection]++;
    const identity = `${document.sourceCollection}/${document.sourceDocumentId}`;
    if (sourceIdentities.has(identity)) throw apiError(502, 'LEGACY_ARCHIVE_DUPLICATE_SOURCE_IDENTITY', 'Identitas dokumen sumber muncul lebih dari satu kali di arsip.');
    sourceIdentities.add(identity);
  }
  if (documents.length !== EXPECTED_TOTAL || Object.keys(EXPECTED_COUNTS).some(key => counts[key] !== EXPECTED_COUNTS[key])) {
    throw apiError(409, 'LEGACY_ARCHIVE_MANIFEST_MISMATCH', 'Jumlah atau komposisi arsip tidak sesuai manifest 52 produk, 47 request, dan 70 mutasi. Data tidak ditampilkan.');
  }
  return counts;
}

function safeError(error) {
  const status = Number(error?.status) || 500;
  const code = String(error?.code || 'LEGACY_ARCHIVE_FAILED').slice(0, 80);
  const message = status >= 500 && status !== 503
    ? 'Legacy Archive gagal dibaca. Tidak ada data yang diubah; periksa log server.'
    : String(error?.message || 'Permintaan tidak dapat diproses.').slice(0, 240);
  return { status, body: { ok: false, readOnly: true, code, error: message, writesPerformed: 0, deletesPerformed: 0, googleDriveCalls: 0 } };
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  res.setHeader('Vary', 'Origin');

  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return sendJson(res, 405, { ok: false, readOnly: true, error: 'METHOD_NOT_ALLOWED', writesPerformed: 0, deletesPerformed: 0, googleDriveCalls: 0 });
  }
  if (!strictSameOrigin(req)) return sendJson(res, 403, { ok: false, readOnly: true, error: 'ORIGIN_NOT_ALLOWED', writesPerformed: 0, deletesPerformed: 0, googleDriveCalls: 0 });

  const session = readSession(req);
  if (!session) return sendJson(res, 401, { ok: false, readOnly: true, error: 'ADMIN_SESSION_REQUIRED', writesPerformed: 0, deletesPerformed: 0, googleDriveCalls: 0 });
  if (String(session.role || '').toLowerCase() !== 'admin') {
    return sendJson(res, 403, { ok: false, readOnly: true, error: 'ADMIN_ONLY', writesPerformed: 0, deletesPerformed: 0, googleDriveCalls: 0 });
  }
  if (isReadRateLimited(req)) return sendJson(res, 429, { ok: false, readOnly: true, error: 'RATE_LIMITED', writesPerformed: 0, deletesPerformed: 0, googleDriveCalls: 0 });

  try {
    const body = bodyObject(req);
    if (!body || Object.keys(body).length !== 1 || body.action !== 'list') {
      throw apiError(400, 'INVALID_REQUEST', 'Hanya action=list yang diizinkan.');
    }

    const accessToken = await getLegacyArchiveFirestoreAccessToken();
    const { count, readTime } = await countArchive(accessToken);
    if (count !== EXPECTED_TOTAL) {
      throw apiError(409, 'LEGACY_ARCHIVE_COUNT_MISMATCH', `Jumlah arsip Firestore saat ini ${count}; target manifest adalah ${EXPECTED_TOTAL}. Tidak ada data yang ditampilkan.`);
    }
    const documents = await listArchiveDocuments(accessToken, readTime);
    if (documents.length !== count) throw apiError(502, 'LEGACY_ARCHIVE_SNAPSHOT_COUNT_MISMATCH', 'Jumlah dokumen hasil pembacaan tidak cocok dengan count snapshot.');
    const counts = validateArchivePartition(documents);
    documents.sort((a, b) => Date.parse(b.archivedAt) - Date.parse(a.archivedAt));

    const result = {
      ok: true,
      readOnly: true,
      projectId: PROJECT_ID,
      database: DATABASE_ID,
      collectionId: COLLECTION_ID,
      snapshotReadTime: readTime,
      summary: { total: documents.length, ...counts },
      documents,
      writesPerformed: 0,
      deletesPerformed: 0,
      googleDriveCalls: 0
    };
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_RESPONSE_BYTES) {
      throw apiError(413, 'LEGACY_ARCHIVE_RESPONSE_TOO_LARGE', 'Respons arsip melebihi batas aman untuk satu halaman.');
    }
    return sendJson(res, 200, result);
  } catch (error) {
    const safe = safeError(error);
    if (safe.status >= 500) console.error('Legacy Archive API failed:', safe.body.code);
    return sendJson(res, safe.status, safe.body);
  }
}

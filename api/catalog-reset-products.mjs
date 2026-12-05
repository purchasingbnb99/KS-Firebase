import crypto from 'node:crypto';
import driveService from './_lib/drive-service.mjs';
import { getLegacyArchiveFirestoreAccessToken } from './_lib/legacy-archive-wif.mjs';
import { getCatalogResetAccessToken } from './_lib/catalog-reset-wif.mjs';
import {
  PROJECT_ID, DATABASE_ID, DOCUMENTS_ROOT, ARCHIVE_COLLECTION, EXPECTED_COUNTS, EXPECTED_LOCAL_PRODUCTS,
  EXPECTED_IMPORT_PRODUCTS, PREVIEW_TTL_MS, MAX_COMMIT_BYTES, MAX_ARCHIVE_DOCUMENT_BYTES, CONFIRMATION_PHRASE,
  TARGET_PRODUCTS, firestoreString, documentId, sha256, collectionFingerprint,
  validateSnapshot, buildArchiveFields, validateArchiveDocuments, verifyPreviewPayload
} from './_lib/catalog-reset-core.mjs';

const { env, readSession, sendJson, bodyObject } = driveService;
const ALLOWED_ORIGIN = 'https://ks.purchasing.my.id';
const ALLOWED_HOST = 'ks.purchasing.my.id';
const FIRESTORE_DOCUMENTS = `https://firestore.googleapis.com/v1/${DOCUMENTS_ROOT}`;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 8;
const rateBuckets = new Map();

function apiError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function firstHeader(value) { return String(value || '').split(',')[0].trim(); }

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

function isRateLimited(req) {
  const ip = firstHeader(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown') || 'unknown';
  const now = Date.now();
  const current = rateBuckets.get(ip);
  if (!current || now - current.startedAt >= RATE_WINDOW_MS) {
    rateBuckets.set(ip, { startedAt: now, count: 1 });
    if (rateBuckets.size > 1000) {
      for (const [key, value] of rateBuckets) if (now - value.startedAt >= RATE_WINDOW_MS) rateBuckets.delete(key);
    }
    return false;
  }
  if (current.count >= RATE_LIMIT) return true;
  current.count++;
  return false;
}

async function firestoreJson(url, options, fallbackMessage) {
  let response;
  try {
    response = await fetch(url, {
      ...options,
      headers: { Accept: 'application/json', ...(options?.headers || {}) }
    });
  } catch (error) {
    throw apiError(502, 'FIRESTORE_NETWORK_ERROR', `${fallbackMessage} Koneksi Firestore gagal.`);
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = String(payload?.error?.status || `HTTP_${response.status}`);
    const status = response.status >= 400 && response.status < 500 ? response.status : 502;
    throw apiError(status, code, fallbackMessage);
  }
  return payload;
}

async function getCollectionReadTime(accessToken) {
  const payload = await firestoreJson(`${FIRESTORE_DOCUMENTS}:runAggregationQuery`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      structuredAggregationQuery: {
        structuredQuery: { from: [{ collectionId: 'products' }] },
        aggregations: [{ count: {}, alias: 'catalogCount' }]
      }
    })
  }, 'Snapshot produk Firestore gagal dibaca.');
  const rows = Array.isArray(payload) ? payload : [payload];
  const row = rows.find((item) => item?.result?.aggregateFields?.catalogCount?.integerValue !== undefined);
  const readTime = [...rows].reverse().find((item) => typeof item?.readTime === 'string')?.readTime || '';
  const count = Number(row?.result?.aggregateFields?.catalogCount?.integerValue);
  if (!readTime || !Number.isSafeInteger(count)) throw apiError(502, 'FIRESTORE_READ_TIME_INVALID', 'Firestore tidak mengembalikan snapshot produk yang valid.');
  return { readTime, productCount: count };
}

async function listCollection(accessToken, collectionId, readTime, transactionId = '') {
  const documents = [];
  const seen = new Set();
  let pageToken = '';
  do {
    const url = new URL(`${FIRESTORE_DOCUMENTS}/${collectionId}`);
    url.searchParams.set('pageSize', '300');
    if (readTime) url.searchParams.set('readTime', readTime);
    if (transactionId) url.searchParams.set('transaction', transactionId);
    if (pageToken) url.searchParams.set('pageToken', pageToken);
    const payload = await firestoreJson(url.toString(), {
      method: 'GET', headers: { Authorization: `Bearer ${accessToken}` }
    }, `Koleksi ${collectionId} gagal dibaca.`);
    for (const document of Array.isArray(payload.documents) ? payload.documents : []) {
      const id = documentId(document);
      if (seen.has(id)) throw apiError(502, 'DUPLICATE_DOCUMENT_ID', `Dokumen duplikat ditemukan pada ${collectionId}.`);
      if (!document.updateTime || !document.fields) throw apiError(502, 'DOCUMENT_SHAPE_INVALID', `Dokumen ${collectionId}/${id} tidak lengkap.`);
      seen.add(id);
      documents.push(document);
      if (documents.length > 5000) throw apiError(413, 'COLLECTION_TOO_LARGE', `Koleksi ${collectionId} melebihi batas pemeriksaan.`);
    }
    pageToken = String(payload.nextPageToken || '');
    if (pageToken.length > 12000) throw apiError(502, 'PAGE_TOKEN_INVALID', 'Page token Firestore tidak valid.');
  } while (pageToken);
  return documents;
}

async function readSnapshot(accessToken, transactionId = '', includeArchive = false) {
  let readTime = '';
  let productCount = null;
  if (!transactionId) {
    const snapshot = await getCollectionReadTime(accessToken);
    readTime = snapshot.readTime;
    productCount = snapshot.productCount;
  }

  // Execute uses one read-write Firestore transaction for all four operational
  // collections. This places every protected history document in the transaction
  // read set so a concurrent request/mutation/warehouse change aborts the commit.
  const names = ['products', 'requests', 'mutations', 'warehouses'];
  if (!transactionId && includeArchive) names.push(ARCHIVE_COLLECTION);
  const collections = {};
  if (transactionId) {
    // Keep operations on one Firestore transaction sequential and bounded.
    for (const name of names) collections[name] = await listCollection(accessToken, name, '', transactionId);
  } else {
    const pairs = await Promise.all(names.map(async (name) => [
      name,
      await listCollection(accessToken, name, readTime)
    ]));
    Object.assign(collections, Object.fromEntries(pairs));
  }
  if (!collections[ARCHIVE_COLLECTION]) collections[ARCHIVE_COLLECTION] = [];
  if (productCount !== null && collections.products.length !== productCount) {
    throw apiError(409, 'PRODUCT_COUNT_SNAPSHOT_MISMATCH', 'Jumlah produk berubah selama pembacaan snapshot. Ulangi Preview.');
  }
  return { readTime, transactionId, collections };
}

async function beginReadWriteTransaction(accessToken) {
  const payload = await firestoreJson(`${FIRESTORE_DOCUMENTS}:beginTransaction`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ options: { readWrite: { concurrencyMode: 'OPTIMISTIC' } } })
  }, 'Tidak dapat memulai transaksi Firestore untuk mengunci snapshot operasional.');
  const transactionId = String(payload.transaction || '');
  if (!transactionId) throw apiError(502, 'FIRESTORE_TRANSACTION_MISSING', 'Firestore tidak mengembalikan ID transaksi.');
  return transactionId;
}

async function rollbackTransaction(accessToken, transactionId) {
  if (!transactionId) return;
  try {
    await firestoreJson(`${FIRESTORE_DOCUMENTS}:rollback`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ transaction: transactionId })
    }, 'Rollback transaksi baca gagal.');
  } catch (error) {
    // Rollback is best-effort for an uncommitted read-write transaction; the
    // transaction also expires server-side. Never hide the primary error.
    console.warn('Catalog Reset transaction rollback did not complete:', String(error?.code || 'ROLLBACK_FAILED'));
  }
}

function makePreviewToken(payload) {
  const secret = env('KARTU_STOCK_SESSION_SECRET');
  if (secret.length < 32) throw apiError(503, 'SESSION_SECRET_NOT_CONFIGURED', 'Session secret server belum dikonfigurasi.');
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${signature}`;
}

function verifyPreviewToken(token) {
  const secret = env('KARTU_STOCK_SESSION_SECRET');
  if (secret.length < 32 || typeof token !== 'string' || token.length > 60_000) {
    throw apiError(400, 'PREVIEW_TOKEN_INVALID', 'Token Preview tidak valid. Jalankan Preview kembali.');
  }
  const parts = token.split('.');
  if (parts.length !== 2) throw apiError(400, 'PREVIEW_TOKEN_INVALID', 'Token Preview tidak valid. Jalankan Preview kembali.');
  const expected = crypto.createHmac('sha256', secret).update(parts[0]).digest();
  let supplied;
  try { supplied = Buffer.from(parts[1], 'base64url'); } catch { supplied = Buffer.alloc(0); }
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) {
    throw apiError(400, 'PREVIEW_TOKEN_INVALID', 'Token Preview tidak valid. Jalankan Preview kembali.');
  }
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')); }
  catch { throw apiError(400, 'PREVIEW_TOKEN_INVALID', 'Token Preview tidak valid. Jalankan Preview kembali.'); }
  if (!verifyPreviewPayload(payload)) throw apiError(409, 'PREVIEW_TOKEN_EXPIRED', 'Preview sudah kedaluwarsa atau tidak cocok. Jalankan Preview kembali.');
  return payload;
}

function buildSnapshotManifest(snapshot) {
  const checked = validateSnapshot(snapshot.collections);
  const batchId = `catalog-reset-${Date.now()}-${crypto.randomBytes(5).toString('hex')}`;
  return {
    version: 1,
    projectId: PROJECT_ID,
    batchId,
    issuedAt: Date.now(),
    expiresAt: Date.now() + PREVIEW_TTL_MS,
    readTime: snapshot.readTime,
    targets: checked.targets,
    counts: checked.counts,
    fingerprints: checked.fingerprints,
    localProductsFingerprint: checked.localProductsFingerprint
  };
}

function verifySameSnapshot(snapshot, preview) {
  const checked = validateSnapshot(snapshot.collections);
  for (const name of Object.keys(EXPECTED_COUNTS)) {
    if (checked.fingerprints[name] !== preview.fingerprints[name]) {
      throw apiError(409, 'LIVE_DATA_CHANGED_AFTER_PREVIEW', `Data ${name} berubah setelah Preview. Tidak ada reset dilakukan. Jalankan Preview kembali.`);
    }
  }
  if (checked.localProductsFingerprint !== preview.localProductsFingerprint) {
    throw apiError(409, 'LOCAL_CATALOG_CHANGED_AFTER_PREVIEW', 'Produk Lokal berubah setelah Preview. Tidak ada reset dilakukan.');
  }
  return checked;
}

function makeCommitWrites(productsById, targets, batchId) {
  const archivedAt = new Date().toISOString();
  const writes = [];
  for (const target of targets) {
    const document = productsById.get(target.documentId);
    if (!document) throw apiError(409, 'IMPORT_TARGET_MISSING', `Produk target hilang: ${target.documentId}`);
    const archiveId = `product__${target.documentId}__${batchId}`;
    const archiveName = `${DOCUMENTS_ROOT}/${ARCHIVE_COLLECTION}/${archiveId}`;
    const archiveDocument = { name: archiveName, fields: buildArchiveFields(document, batchId, archivedAt) };
    const archiveDocumentBytes = Buffer.byteLength(JSON.stringify(archiveDocument), 'utf8');
    if (archiveDocumentBytes > MAX_ARCHIVE_DOCUMENT_BYTES) {
      throw apiError(413, 'RESET_ARCHIVE_DOCUMENT_TOO_LARGE', `Dokumen ${target.sku} terlalu besar untuk arsip Firestore. Tidak ada produk yang dihapus.`);
    }
    writes.push({
      update: archiveDocument,
      currentDocument: { exists: false }
    });
    writes.push({
      delete: String(document.name),
      currentDocument: { updateTime: String(document.updateTime) }
    });
  }
  const requestBody = { writes };
  const bytes = Buffer.byteLength(JSON.stringify(requestBody), 'utf8');
  if (bytes > MAX_COMMIT_BYTES) throw apiError(413, 'RESET_COMMIT_TOO_LARGE', 'Payload arsip melebihi batas aman satu transaksi. Tidak ada data yang diubah.');
  if (writes.length !== EXPECTED_IMPORT_PRODUCTS * 2 || writes.length > 500) {
    throw apiError(500, 'RESET_WRITE_COUNT_INVALID', 'Jumlah operasi reset tidak sesuai allowlist.');
  }
  return requestBody;
}

function verifyPostReset(snapshot, preview) {
  const products = snapshot.collections.products;
  const locals = products.filter((document) => firestoreString(document, 'origin') === 'lokal');
  const imports = products.filter((document) => firestoreString(document, 'origin') === 'import');
  const other = products.filter((document) => !['import', 'lokal'].includes(firestoreString(document, 'origin')));
  const localOk = products.length === EXPECTED_LOCAL_PRODUCTS && locals.length === EXPECTED_LOCAL_PRODUCTS && imports.length === 0 && other.length === 0;
  const localFingerprintOk = collectionFingerprint(locals) === preview.localProductsFingerprint;
  const batchArchives = snapshot.collections[ARCHIVE_COLLECTION].filter((document) => firestoreString(document, 'resetBatchId') === preview.batchId);
  const archiveOk = validateArchiveDocuments(snapshot.collections[ARCHIVE_COLLECTION], preview.targets, preview.batchId);
  const historiesOk = ['requests', 'mutations', 'warehouses'].every((name) =>
    snapshot.collections[name].length === EXPECTED_COUNTS[name] && collectionFingerprint(snapshot.collections[name]) === preview.fingerprints[name]
  );
  return {
    products: { expectedLocal: 96, actual: products.length, importRemaining: imports.length, local: locals.length, otherOrigin: other.length, status: localOk ? 'PASS' : 'REVIEW' },
    lokalIdentityAndFields: localFingerprintOk ? 'PASS' : 'REVIEW',
    archive: { expected: 52, actual: batchArchives.length, rawFieldsVerified: archiveOk, status: archiveOk ? 'PASS' : 'REVIEW' },
    requests: { actual: snapshot.collections.requests.length, unchanged: historiesOk && collectionFingerprint(snapshot.collections.requests) === preview.fingerprints.requests },
    mutations: { actual: snapshot.collections.mutations.length, unchanged: historiesOk && collectionFingerprint(snapshot.collections.mutations) === preview.fingerprints.mutations },
    warehouses: { actual: snapshot.collections.warehouses.length, unchanged: historiesOk && collectionFingerprint(snapshot.collections.warehouses) === preview.fingerprints.warehouses },
    preservedHistoryAndWarehouseStatus: historiesOk ? 'PASS' : 'REVIEW'
  };
}

function postResetPassed(report) {
  return report.products.status === 'PASS' && report.lokalIdentityAndFields === 'PASS' &&
    report.archive.status === 'PASS' && report.preservedHistoryAndWarehouseStatus === 'PASS';
}

async function actionPreview(req, res) {
  const accessToken = await getLegacyArchiveFirestoreAccessToken();
  const snapshot = await readSnapshot(accessToken);
  const manifest = buildSnapshotManifest(snapshot);
  const token = makePreviewToken(manifest);
  return sendJson(res, 200, {
    ok: true,
    action: 'preview',
    readOnly: true,
    projectId: PROJECT_ID,
    snapshotReadTime: snapshot.readTime,
    counts: manifest.counts,
    candidates: manifest.targets.map(({ documentId: id, sku, name }) => ({ id, sku, name })),
    previewToken: token,
    expiresAt: new Date(manifest.expiresAt).toISOString(),
    firestoreWrites: 0,
    firestoreDeletes: 0,
    googleDriveCalls: 0
  });
}

async function actionExecute(req, res, body) {
  if (body.confirmation !== CONFIRMATION_PHRASE) {
    throw apiError(400, 'RESET_CONFIRMATION_REQUIRED', `Ketik persis ${CONFIRMATION_PHRASE} untuk melanjutkan.`);
  }
  const preview = verifyPreviewToken(body.previewToken);
  const accessToken = await getCatalogResetAccessToken();
  const transactionId = await beginReadWriteTransaction(accessToken);
  let commitAttempted = false;
  const batchId = preview.batchId;
  let commitResult;

  try {
    // Every protected collection is read inside this read-write transaction.
    // Firestore will abort the commit if any of those documents changes after read.
    const snapshot = await readSnapshot(accessToken, transactionId);
    const checked = verifySameSnapshot(snapshot, preview);
    const productsById = new Map(snapshot.collections.products.map((document) => [documentId(document), document]));

    for (const target of preview.targets) {
      const document = productsById.get(target.documentId);
      if (!document || document.updateTime !== target.updateTime || sha256(document.fields) !== target.fieldsHash) {
        throw apiError(409, 'PRODUCT_CHANGED_AFTER_PREVIEW', `Produk ${target.sku} berubah setelah Preview. Tidak ada penghapusan dilakukan.`);
      }
    }

    const requestBody = makeCommitWrites(productsById, preview.targets, batchId);
    requestBody.transaction = transactionId;
    commitAttempted = true;
    commitResult = await firestoreJson(`${FIRESTORE_DOCUMENTS}:commit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(requestBody)
    }, 'Transaksi Reset Katalog gagal. Jika koneksi terputus, jangan ulangi sebelum memeriksa arsip dan katalog.');
  } catch (error) {
    if (!commitAttempted) {
      await rollbackTransaction(accessToken, transactionId);
      throw error;
    }

    // A definitive Firestore 4xx response means the transactional commit was rejected.
    // Network/5xx outcomes are checked against the resulting state before any retry is considered.
    if (Number(error?.status) >= 400 && Number(error?.status) < 500) {
      await rollbackTransaction(accessToken, transactionId);
      throw error;
    }
    try {
      const afterUncertainCommit = await readSnapshot(accessToken, '', true);
      const inferred = verifyPostReset(afterUncertainCommit, preview);
      if (postResetPassed(inferred)) {
        return sendJson(res, 200, {
          ok: true, action: 'execute', status: 'RESET_SUCCESS_CONFIRMED_AFTER_CONNECTION_RETRY',
          batchId, archivedProducts: 52, deletedProducts: 52, postCheck: inferred,
          note: 'Commit terdeteksi selesai melalui verifikasi pasca-operasi; jangan jalankan reset ulang.'
        });
      }
    } catch (_) { /* keep the original ambiguity error below */ }
    throw apiError(502, 'RESET_COMMIT_OUTCOME_UNCERTAIN', 'Respons commit tidak dapat dipastikan. Jangan ulangi reset; periksa koleksi arsip dan katalog sebelum tindakan berikutnya.');
  }

  const responseComplete = Array.isArray(commitResult.writeResults) &&
    commitResult.writeResults.length === EXPECTED_IMPORT_PRODUCTS * 2 && !!commitResult.commitTime;

  let postCheck;
  try {
    const postSnapshot = await readSnapshot(accessToken, '', true);
    postCheck = verifyPostReset(postSnapshot, preview);
  } catch (error) {
    // Firestore returned a commit response, so the atomic write transaction was accepted.
    // A failed follow-up read must never be reported as zero writes or trigger a retry.
    return sendJson(res, 202, {
      ok: false, action: 'execute', status: 'RESET_COMMITTED_POSTCHECK_UNAVAILABLE',
      projectId: PROJECT_ID, database: DATABASE_ID, batchId,
      commitTime: commitResult.commitTime || null, writesCommitted: responseComplete ? commitResult.writeResults.length : EXPECTED_IMPORT_PRODUCTS * 2,
      archivedProducts: 52, deletedProducts: 52, googleDriveChanges: 0,
      message: 'Transaksi Firestore telah diterima. Pemeriksaan akhir tidak dapat dibaca. Jangan jalankan ulang; periksa katalog dan arsip sebelum tindakan berikutnya.',
      verificationError: String(error?.code || 'POSTCHECK_READ_FAILED')
    });
  }

  const passed = postResetPassed(postCheck);
  return sendJson(res, passed ? 200 : 202, {
    ok: passed,
    action: 'execute',
    status: passed ? 'RESET_SUCCESS' : 'RESET_COMMITTED_POSTCHECK_REVIEW',
    projectId: PROJECT_ID,
    database: DATABASE_ID,
    batchId,
    commitTime: commitResult.commitTime || null,
    writesCommitted: responseComplete ? commitResult.writeResults.length : EXPECTED_IMPORT_PRODUCTS * 2,
    archivedProducts: 52,
    deletedProducts: 52,
    googleDriveChanges: 0,
    postCheck,
    message: passed
      ? 'Reset 52 produk Import berhasil. 96 produk Lokal, request, mutasi, warehouse, dan file Google Drive tetap dipertahankan.'
      : 'Transaksi sudah committed, tetapi satu atau lebih post-check perlu ditinjau. Jangan jalankan reset ulang.'
  });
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
    return sendJson(res, 405, { ok: false, error: 'METHOD_NOT_ALLOWED' });
  }
  if (!strictSameOrigin(req)) return sendJson(res, 403, { ok: false, error: 'ORIGIN_NOT_ALLOWED' });
  const session = readSession(req);
  if (!session) return sendJson(res, 401, { ok: false, error: 'ADMIN_SESSION_REQUIRED' });
  if (String(session.role || '').toLowerCase() !== 'admin') return sendJson(res, 403, { ok: false, error: 'ADMIN_ONLY' });
  if (isRateLimited(req)) return sendJson(res, 429, { ok: false, error: 'RATE_LIMITED' });

  try {
    const body = bodyObject(req);
    if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.action !== 'string') {
      throw apiError(400, 'INVALID_REQUEST', 'Request reset tidak valid.');
    }
    if (body.action === 'preview') {
      if (Object.keys(body).length !== 1) throw apiError(400, 'INVALID_REQUEST', 'Preview tidak menerima parameter tambahan.');
      return await actionPreview(req, res);
    }
    if (body.action === 'execute') {
      if (Object.keys(body).sort().join('|') !== ['action', 'confirmation', 'previewToken'].sort().join('|')) {
        throw apiError(400, 'INVALID_REQUEST', 'Execute hanya menerima token Preview dan kode konfirmasi.');
      }
      return await actionExecute(req, res, body);
    }
    throw apiError(400, 'INVALID_ACTION', 'Action harus preview atau execute.');
  } catch (error) {
    const status = Number(error?.status) || 500;
    const code = String(error?.code || 'CATALOG_RESET_FAILED').slice(0, 80);
    const safeMessage = status >= 500 && status !== 503
      ? 'Reset Katalog gagal atau belum dapat diverifikasi. Tidak ada pengulangan otomatis. Periksa log server.'
      : String(error?.message || 'Permintaan tidak dapat diproses.').slice(0, 260);
    if (status >= 500) console.error('Catalog Reset API failed:', code);
    const uncertain = code === 'RESET_COMMIT_OUTCOME_UNCERTAIN';
    return sendJson(res, status, {
      ok: false, code, error: safeMessage,
      firestoreWrites: uncertain ? 'UNKNOWN' : 0,
      firestoreDeletes: uncertain ? 'UNKNOWN' : 0,
      googleDriveCalls: 0, retryAllowed: !uncertain
    });
  }
}

export { TARGET_PRODUCTS };

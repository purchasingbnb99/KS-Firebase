import crypto from 'node:crypto';
import { TARGET_PRODUCTS } from './catalog-reset-manifest.mjs';

export const PROJECT_ID = 'kartustock-8c988';
export const DATABASE_ID = '(default)';
export const DOCUMENTS_ROOT = `projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents`;
export const ARCHIVE_COLLECTION = 'catalogResetArchiveProducts';
export const EXPECTED_COUNTS = Object.freeze({ products: 148, requests: 76, mutations: 104, warehouses: 2 });
export const EXPECTED_LOCAL_PRODUCTS = 96;
export const EXPECTED_IMPORT_PRODUCTS = 52;
export const PREVIEW_TTL_MS = 15 * 60 * 1000;
export const MAX_COMMIT_BYTES = 8_500_000;
export const MAX_ARCHIVE_DOCUMENT_BYTES = 900_000;
export const CONFIRMATION_PHRASE = 'RESET-KATALOG-IMPORT-52';

const TARGET_BY_ID = new Map(TARGET_PRODUCTS.map((item) => [item.documentId, item]));

export function firestoreString(document, fieldName) {
  const value = document?.fields?.[fieldName];
  if (!value || typeof value !== 'object') return '';
  if (Object.hasOwn(value, 'stringValue')) return String(value.stringValue);
  if (Object.hasOwn(value, 'integerValue')) return String(value.integerValue);
  if (Object.hasOwn(value, 'doubleValue')) return String(value.doubleValue);
  if (Object.hasOwn(value, 'booleanValue')) return String(value.booleanValue);
  return '';
}

export function documentId(document) {
  const name = String(document?.name || '');
  const prefix = `${DOCUMENTS_ROOT}/`;
  if (!name.startsWith(prefix)) throw new Error('DOCUMENT_OUT_OF_PROJECT_SCOPE');
  const remainder = name.slice(prefix.length);
  const slash = remainder.indexOf('/');
  if (slash <= 0 || remainder.slice(slash + 1).includes('/')) throw new Error('DOCUMENT_PATH_INVALID');
  return remainder.slice(slash + 1);
}

export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256(value) {
  return crypto.createHash('sha256').update(typeof value === 'string' ? value : stableJson(value)).digest('hex');
}

export function collectionFingerprint(documents) {
  const rows = documents.map((document) => ({
    name: String(document.name || ''),
    updateTime: String(document.updateTime || ''),
    fieldsHash: sha256(document.fields || {})
  })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return sha256(rows);
}

export function validateSnapshot(collections) {
  for (const [collection, expected] of Object.entries(EXPECTED_COUNTS)) {
    if (!Array.isArray(collections[collection]) || collections[collection].length !== expected) {
      throw Object.assign(new Error(`Jumlah ${collection} tidak sesuai baseline ${expected}. Reset dibatalkan.`), {
        status: 409, code: 'COLLECTION_COUNT_MISMATCH'
      });
    }
  }

  const products = collections.products;
  const imports = products.filter((document) => firestoreString(document, 'origin') === 'import');
  const locals = products.filter((document) => firestoreString(document, 'origin') === 'lokal');
  const other = products.filter((document) => !['import', 'lokal'].includes(firestoreString(document, 'origin')));

  if (imports.length !== EXPECTED_IMPORT_PRODUCTS || locals.length !== EXPECTED_LOCAL_PRODUCTS || other.length !== 0) {
    throw Object.assign(new Error('Pembagian produk Import/Lokal berbeda dari hasil audit. Reset dibatalkan.'), {
      status: 409, code: 'PRODUCT_ORIGIN_PARTITION_MISMATCH'
    });
  }

  const importById = new Map(imports.map((document) => [documentId(document), document]));
  if (importById.size !== TARGET_PRODUCTS.length) {
    throw Object.assign(new Error('ID produk Import duplikat atau tidak lengkap.'), { status: 409, code: 'IMPORT_IDENTITY_MISMATCH' });
  }

  const targets = [];
  for (const expected of TARGET_PRODUCTS) {
    const document = importById.get(expected.documentId);
    if (!document) {
      throw Object.assign(new Error(`Produk target tidak ditemukan: ${expected.documentId}`), { status: 409, code: 'IMPORT_TARGET_MISSING' });
    }
    if (
      firestoreString(document, 'sku') !== expected.sku ||
      firestoreString(document, 'name') !== expected.name ||
      firestoreString(document, 'origin') !== 'import' ||
      !document.updateTime || !document.fields
    ) {
      throw Object.assign(new Error(`Identitas/versi produk tidak cocok: ${expected.documentId}`), { status: 409, code: 'IMPORT_TARGET_FIELD_MISMATCH' });
    }
    targets.push({
      documentId: expected.documentId,
      sku: expected.sku,
      name: expected.name,
      updateTime: String(document.updateTime),
      fieldsHash: sha256(document.fields)
    });
  }

  return {
    targets,
    counts: {
      products: products.length,
      importProducts: imports.length,
      lokalProducts: locals.length,
      mutations: collections.mutations.length,
      requests: collections.requests.length,
      warehouses: collections.warehouses.length
    },
    fingerprints: Object.fromEntries(Object.entries(collections).map(([name, documents]) => [name, collectionFingerprint(documents)])),
    localProductsFingerprint: collectionFingerprint(locals)
  };
}

export function buildArchiveFields(document, batchId, archivedAt) {
  const id = documentId(document);
  return {
    archiveVersion: { stringValue: 'KARTU-STOCK-CATALOG-RESET-1.0.0' },
    archiveClass: { stringValue: 'IMPORT_PRODUCT_RESET' },
    resetBatchId: { stringValue: batchId },
    sourceCollection: { stringValue: 'products' },
    sourceDocumentId: { stringValue: id },
    sourceDocumentName: { stringValue: String(document.name) },
    sourceCreateTime: { stringValue: String(document.createTime || '') },
    sourceUpdateTime: { stringValue: String(document.updateTime || '') },
    sourceFieldsSha256: { stringValue: sha256(document.fields || {}) },
    archivedAt: { timestampValue: archivedAt },
    sourceFields: { mapValue: { fields: document.fields || {} } }
  };
}

export function validateArchiveDocuments(archiveDocuments, targets, batchId) {
  const scoped = archiveDocuments.filter((document) => firestoreString(document, 'resetBatchId') === batchId);
  if (scoped.length !== targets.length) return false;
  const bySourceId = new Map(scoped.map((document) => [firestoreString(document, 'sourceDocumentId'), document]));
  if (bySourceId.size !== targets.length) return false;
  for (const target of targets) {
    const archive = bySourceId.get(target.documentId);
    const fields = archive?.fields || {};
    const sourceFields = fields.sourceFields?.mapValue?.fields;
    if (!sourceFields) return false;
    const expectedArchiveId = `product__${target.documentId}__${batchId}`;
    if (String(archive?.name || '') !== `${DOCUMENTS_ROOT}/${ARCHIVE_COLLECTION}/${expectedArchiveId}`) return false;
    if (firestoreString(archive, 'resetBatchId') !== batchId) return false;
    if (firestoreString(archive, 'archiveVersion') !== 'KARTU-STOCK-CATALOG-RESET-1.0.0') return false;
    if (!fields.archivedAt?.timestampValue) return false;
    if (firestoreString(archive, 'sourceDocumentId') !== target.documentId) return false;
    if (firestoreString(archive, 'sourceCollection') !== 'products') return false;
    if (firestoreString(archive, 'archiveClass') !== 'IMPORT_PRODUCT_RESET') return false;
    if (firestoreString(archive, 'sourceDocumentName') !== `${DOCUMENTS_ROOT}/products/${target.documentId}`) return false;
    if (firestoreString(archive, 'sourceUpdateTime') !== target.updateTime) return false;
    if (firestoreString(archive, 'sourceFieldsSha256') !== target.fieldsHash) return false;
    if (sha256(sourceFields) !== target.fieldsHash) return false;
  }
  return true;
}

export function verifyPreviewPayload(payload, now = Date.now()) {
  if (!payload || payload.version !== 1 || payload.projectId !== PROJECT_ID) return false;
  if (typeof payload.batchId !== 'string' || !/^catalog-reset-\d+-[a-f0-9]{10}$/.test(payload.batchId)) return false;
  if (!Number.isFinite(payload.expiresAt) || payload.expiresAt <= now) return false;
  if (!Array.isArray(payload.targets) || payload.targets.length !== EXPECTED_IMPORT_PRODUCTS) return false;
  if (typeof payload.readTime !== 'string' || !payload.readTime) return false;
  if (!payload.fingerprints || !payload.counts || typeof payload.localProductsFingerprint !== 'string') return false;
  for (const collection of Object.keys(EXPECTED_COUNTS)) {
    if (typeof payload.fingerprints[collection] !== 'string' || !/^[a-f0-9]{64}$/.test(payload.fingerprints[collection])) return false;
  }
  if (!/^[a-f0-9]{64}$/.test(payload.localProductsFingerprint)) return false;
  const byId = new Map(payload.targets.map((target) => [target?.documentId, target]));
  if (byId.size !== EXPECTED_IMPORT_PRODUCTS) return false;
  return TARGET_PRODUCTS.every((expected) => {
    const target = byId.get(expected.documentId);
    return target && target.sku === expected.sku && target.name === expected.name &&
      typeof target.updateTime === 'string' && target.updateTime.length > 0 &&
      typeof target.fieldsHash === 'string' && /^[a-f0-9]{64}$/.test(target.fieldsHash);
  });
}

export { TARGET_PRODUCTS, TARGET_BY_ID };

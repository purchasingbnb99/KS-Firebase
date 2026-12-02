const IMPORT_ORIGIN = 'import';
const LOCAL_ORIGIN = 'lokal';
const MAX_EXPORT_FILE_BYTES = 40 * 1024 * 1024;

export function decodeFirestoreValue(value) {
  if (!value || typeof value !== 'object') return null;
  if (Object.hasOwn(value, 'nullValue')) return null;
  if (Object.hasOwn(value, 'stringValue')) return value.stringValue;
  if (Object.hasOwn(value, 'booleanValue')) return value.booleanValue;
  if (Object.hasOwn(value, 'integerValue')) return Number(value.integerValue);
  if (Object.hasOwn(value, 'doubleValue')) return Number(value.doubleValue);
  if (Object.hasOwn(value, 'timestampValue')) return value.timestampValue;
  if (Object.hasOwn(value, 'referenceValue')) return value.referenceValue;
  if (Object.hasOwn(value, 'bytesValue')) return value.bytesValue;
  if (Object.hasOwn(value, 'geoPointValue')) return value.geoPointValue;
  if (Object.hasOwn(value, 'arrayValue')) return (value.arrayValue?.values || []).map(decodeFirestoreValue);
  if (Object.hasOwn(value, 'mapValue')) return decodeFirestoreFields(value.mapValue?.fields || {});
  return null;
}

export function decodeFirestoreFields(fields) {
  const output = {};
  for (const [key, value] of Object.entries(fields || {})) output[key] = decodeFirestoreValue(value);
  return output;
}

export function decodeFirestoreDocument(document) {
  return decodeFirestoreFields(document?.fields || {});
}

export function getDocumentId(document) {
  const parts = String(document?.name || '').split('/');
  return parts[parts.length - 1] || String(document?.documentId || '');
}

export function normalizeProductName(value) {
  return String(value || '')
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[^A-Z0-9#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function asText(value) { return String(value ?? '').trim(); }
function rowForDoc(collection, doc, classification, details = {}) {
  const data = decodeFirestoreDocument(doc.rawDocument || doc);
  const docId = doc.documentId || getDocumentId(doc.rawDocument || doc);
  return {
    collection,
    documentId: docId,
    classification,
    sourceProductId: asText(data.product_id || data.productId || data.product_ref || data.productRef),
    sourceSku: asText(data.sku).toUpperCase(),
    productName: asText(data.product_name || data.productName || data.name),
    origin: asText(data.origin).toLowerCase(),
    type: asText(data.type),
    status: asText(data.status),
    createdAt: asText(data.created_at || data.createdAt || data.date),
    evidence: details.evidence || '',
    reviewReason: details.reviewReason || ''
  };
}

function flattenReferences(value, path = '$', output = [], depth = 0) {
  if (depth > 8 || value === null || value === undefined) return output;
  if (Array.isArray(value)) {
    value.forEach((item, index) => flattenReferences(item, `${path}[${index}]`, output, depth + 1));
    return output;
  }
  if (typeof value !== 'object') return output;
  const keys = Object.keys(value);
  const sku = asText(value.sku || value.SKU).toUpperCase();
  const productId = asText(value.product_id || value.productId || value.product_ref || value.productRef || value.productDocumentId);
  const productName = asText(value.product_name || value.productName || value.name);
  const origin = asText(value.origin || value.catalogOrigin).toLowerCase();
  if (sku || productId || productName || origin === IMPORT_ORIGIN || origin === LOCAL_ORIGIN) {
    output.push({ path, sku, productId, productName, origin });
  }
  for (const key of keys) {
    if (['image', 'image_gallery', 'imageGallery', 'photo', 'photos', 'created_at', 'createdAt', 'updated_at', 'updatedAt'].includes(key)) continue;
    const child = value[key];
    if (child && typeof child === 'object') flattenReferences(child, `${path}.${key}`, output, depth + 1);
  }
  return output;
}

function indexById(products) {
  return new Map(products.map(product => [asText(product.data.id || product.documentId), product]));
}

function buildLegacyCrosswalk(legacyProducts, currentProducts, excludedProducts = []) {
  const currentByName = new Map();
  const currentBySku = new Map();
  for (const item of currentProducts) {
    const key = normalizeProductName(item.data.name);
    if (!currentByName.has(key)) currentByName.set(key, []);
    currentByName.get(key).push(item);
    const sku = asText(item.data.sku).toUpperCase();
    if (sku) currentBySku.set(sku, { id: asText(item.data.id || item.documentId), sku, name: asText(item.data.name), origin: IMPORT_ORIGIN });
  }
  for (const item of excludedProducts) {
    const sku = asText(item.sku).toUpperCase();
    if (sku && !currentBySku.has(sku)) currentBySku.set(sku, { id: asText(item.productId || item.documentId), sku, name: asText(item.name), origin: asText(item.origin).toLowerCase() || LOCAL_ORIGIN });
  }
  return (legacyProducts || []).filter(item => asText(item.origin).toLowerCase() === IMPORT_ORIGIN).map(old => {
    const matches = currentByName.get(normalizeProductName(old.product_name)) || [];
    const sameSkuCurrent = currentBySku.get(asText(old.sku).toUpperCase()) || null;
    let matched = null;
    let status = 'NO_EXACT_NAME_MATCH';
    let reason = 'Tidak ada nama barang yang cocok persis pada katalog Import aktif.';
    if (matches.length === 1) {
      matched = matches[0];
      status = 'NAME_EXACT_MATCH_ONLY';
      reason = 'Nama unik cocok setelah normalisasi; bukan bukti Product ID atau identitas fisik.';
    } else if (matches.length > 1) {
      status = 'AMBIGUOUS_NAME_MATCH';
      reason = 'Lebih dari satu produk aktif mempunyai nama yang sama.';
    }
    const skuReused = !!sameSkuCurrent && normalizeProductName(sameSkuCurrent.name) !== normalizeProductName(old.product_name);
    if (skuReused) {
      status = matched ? 'NAME_MATCH_WITH_SKU_REUSE' : 'SKU_REUSED_FOR_DIFFERENT_NAME';
      reason += ' SKU lama kini dipakai oleh nama produk berbeda; jangan cocokkan berdasarkan SKU saja.';
    }
    return {
      legacyProductId: asText(old.product_id),
      legacySku: asText(old.sku).toUpperCase(),
      legacyName: asText(old.product_name),
      legacyPhotoProvider: asText(old.source_provider),
      legacyDriveFileId: asText(old.drive_file_id),
      candidateProductId: matched ? asText(matched.data.id || matched.documentId) : '',
      candidateSku: matched ? asText(matched.data.sku).toUpperCase() : '',
      candidateName: matched ? asText(matched.data.name) : '',
      candidateCurrentStock: matched && Number.isFinite(Number(matched.data.stock)) ? Number(matched.data.stock) : '',
      sameSkuCurrentProductId: sameSkuCurrent ? sameSkuCurrent.id : '',
      sameSkuCurrentName: sameSkuCurrent ? sameSkuCurrent.name : '',
      sameSkuCurrentOrigin: sameSkuCurrent ? sameSkuCurrent.origin : '',
      status,
      reason,
      approvedMapping: false
    };
  });
}

function attachRequestEvidence(row, requestLink) {
  if (!requestLink) return row;
  if (requestLink.evidence && !row.evidence.includes(requestLink.evidence)) {
    row.evidence = [row.evidence, requestLink.evidence].filter(Boolean).join(';');
  }
  if (requestLink.reviewReason && !row.reviewReason.includes(requestLink.reviewReason)) {
    row.reviewReason = [row.reviewReason, requestLink.reviewReason].filter(Boolean).join(' ');
  }
  return row;
}

function classifyMutation(doc, maps, legacyBySku, requestLinks = new Map()) {
  const data = decodeFirestoreDocument(doc.rawDocument || doc);
  const sku = asText(data.sku).toUpperCase();
  const name = asText(data.product_name || data.productName || data.name);
  const explicitId = asText(data.product_id || data.productId || data.product_ref || data.productRef || data.productDocumentId);
  const direct = explicitId ? maps.byId.get(explicitId) : null;
  const explicitOrigin = asText(data.origin || data.catalogOrigin).toLowerCase();
  const docId = doc.documentId || getDocumentId(doc.rawDocument || doc);
  const requestLink = requestLinks.get(docId) || null;
  const make = (classification, details) => attachRequestEvidence(rowForDoc('mutations', doc, classification, details), requestLink);

  if ((direct && direct.origin === IMPORT_ORIGIN) || explicitOrigin === IMPORT_ORIGIN) {
    return make('IMPORT_CONFIRMED', { evidence: direct ? 'EXPLICIT_PRODUCT_ID' : 'EXPLICIT_ORIGIN_IMPORT' });
  }
  if ((direct && direct.origin === LOCAL_ORIGIN) || explicitOrigin === LOCAL_ORIGIN) {
    return make('LOCAL_CONFIRMED', { evidence: direct ? 'EXPLICIT_PRODUCT_ID' : 'EXPLICIT_ORIGIN_LOCAL' });
  }
  const legacy = legacyBySku.get(sku);
  if (legacy && normalizeProductName(legacy.product_name) === normalizeProductName(name)) {
    return make('IMPORT_CANDIDATE', {
      evidence: 'LEGACY_MANIFEST_SKU_AND_NAME_EXACT',
      reviewReason: 'SKU dan nama cocok dengan manifest Import lama; tidak ada Product ID langsung.'
    });
  }
  const importMatches = maps.importBySku.get(sku) || [];
  if (importMatches.length === 1 && normalizeProductName(importMatches[0].data.name) === normalizeProductName(name)) {
    return make('IMPORT_CANDIDATE', {
      evidence: 'CURRENT_IMPORT_SKU_AND_NAME_EXACT',
      reviewReason: 'SKU/nama cocok dengan master aktif tetapi mutasi tidak menyimpan Product ID.'
    });
  }
  const localMatches = maps.localBySku.get(sku) || [];
  if (localMatches.length === 1 && normalizeProductName(localMatches[0].name) === normalizeProductName(name)) {
    return make('UNRESOLVED', {
      evidence: 'LOCAL_SKU_AND_NAME_CANDIDATE',
      reviewReason: 'Kandidat Lokal berdasarkan SKU/nama; tidak ada Product ID eksplisit.'
    });
  }
  // A request-group match can corroborate an Import origin, but it is never
  // promoted to a stored foreign-key relationship because legacy mutations
  // do not carry request_id. Keep the result as a review-only candidate.
  if (!explicitId && requestLink?.requestOrigin === IMPORT_ORIGIN) {
    return make('IMPORT_CANDIDATE', {
      evidence: 'APPROVED_IMPORT_REQUEST_GROUP_MATCH',
      reviewReason: 'SKU, nama, dan kuantitas cocok dengan kelompok request Import berstatus approved; tidak ada request_id pada mutasi sehingga relasi tetap kandidat, bukan foreign key.'
    });
  }
  return make('UNRESOLVED', {
    evidence: explicitId ? 'UNMATCHED_PRODUCT_ID' : 'NO_EXPLICIT_PRODUCT_LINK',
    reviewReason: 'Tidak ada hubungan yang cukup untuk menentukan katalog.'
  });
}

function quantityToken(value) {
  if (value === null || value === undefined || value === '') return '';
  const number = Number(value);
  return Number.isFinite(number) ? String(number) : asText(value);
}

function buildRequestMutationReconciliation(mutations, requests) {
  const mutationGroups = new Map();
  const requestGroups = new Map();
  const groupKey = (sku, name) => `${asText(sku).toUpperCase()}\u001f${normalizeProductName(name)}`;

  for (const doc of mutations || []) {
    const data = decodeFirestoreDocument(doc.rawDocument || doc);
    if (asText(data.type).toLowerCase() !== 'outbound' || !/approval\s*request/i.test(asText(data.note))) continue;
    const sku = asText(data.sku).toUpperCase();
    const name = asText(data.product_name || data.productName || data.name);
    if (!sku || !normalizeProductName(name)) continue;
    const key = groupKey(sku, name);
    if (!mutationGroups.has(key)) mutationGroups.set(key, []);
    mutationGroups.get(key).push({ id: doc.documentId || getDocumentId(doc.rawDocument || doc), qty: quantityToken(data.change_qty), sku, name, data });
  }

  for (const doc of requests || []) {
    const data = decodeFirestoreDocument(doc.rawDocument || doc);
    if (asText(data.status).toLowerCase() !== 'approved') continue;
    const origin = asText(data.origin || data.catalogOrigin).toLowerCase();
    const sku = asText(data.sku).toUpperCase();
    const name = asText(data.product_name || data.productName || data.name);
    if (!sku || !normalizeProductName(name)) continue;
    const key = groupKey(sku, name);
    if (!requestGroups.has(key)) requestGroups.set(key, []);
    requestGroups.get(key).push({ id: doc.documentId || getDocumentId(doc.rawDocument || doc), qty: quantityToken(data.qty), origin, sku, name, data });
  }

  const rows = [];
  const requestLinks = new Map();
  const keys = new Set([...mutationGroups.keys(), ...requestGroups.keys()]);
  const stats = {
    groups: 0, uniqueOneToOneGroups: 0, multiDocumentGroups: 0,
    exactQuantityGroups: 0, mismatchGroups: 0, mutationOnlyGroups: 0,
    requestOnlyGroups: 0, matchedMutationCount: 0, matchedRequestCount: 0,
    byOrigin: { import: 0, lokal: 0 }
  };

  for (const key of [...keys].sort()) {
    const mutationItems = mutationGroups.get(key) || [];
    const requestItems = requestGroups.get(key) || [];
    const sku = (mutationItems[0]?.data?.sku || requestItems[0]?.data?.sku || '').toString();
    const name = mutationItems[0]?.name || requestItems[0]?.name || '';
    const mutationQty = mutationItems.map(item => item.qty).sort();
    const requestQty = requestItems.map(item => item.qty).sort();
    const qtyMatch = mutationItems.length > 0 && requestItems.length > 0 &&
      mutationQty.length === requestQty.length && mutationQty.every((qty, index) => qty === requestQty[index]);
    const origins = [...new Set(requestItems.map(item => item.origin).filter(Boolean))].sort();
    const allRequestsHaveSameOrigin = requestItems.length > 0 && requestItems.every(item => item.origin && item.origin === origins[0]);
    const requestOrigin = allRequestsHaveSameOrigin && origins.length === 1 ? origins[0] : origins.length > 1 ? 'mixed' : '';
    let matchStatus = 'NO_MATCH';
    if (!mutationItems.length) { matchStatus = 'REQUEST_ONLY'; stats.requestOnlyGroups++; }
    else if (!requestItems.length) { matchStatus = 'MUTATION_ONLY'; stats.mutationOnlyGroups++; }
    else if (qtyMatch && (requestOrigin === IMPORT_ORIGIN || requestOrigin === LOCAL_ORIGIN)) {
      matchStatus = mutationItems.length === 1 && requestItems.length === 1 ? 'MATCHED_UNIQUE_1_TO_1' : 'MATCHED_GROUP_QTY_MULTISET';
      stats.exactQuantityGroups++;
      stats.matchedMutationCount += mutationItems.length;
      stats.matchedRequestCount += requestItems.length;
      stats.byOrigin[requestOrigin] += mutationItems.length;
      if (mutationItems.length === 1 && requestItems.length === 1) stats.uniqueOneToOneGroups++;
      else stats.multiDocumentGroups++;
      const evidence = matchStatus === 'MATCHED_UNIQUE_1_TO_1'
        ? `APPROVED_${requestOrigin.toUpperCase()}_REQUEST_GROUP_MATCH_UNIQUE_1_TO_1`
        : `APPROVED_${requestOrigin.toUpperCase()}_REQUEST_GROUP_MATCH_MULTISET`;
      const reviewReason = matchStatus === 'MATCHED_UNIQUE_1_TO_1'
        ? 'Kecocokan kelompok 1:1 berdasarkan SKU, nama, status approved, dan kuantitas; mutasi tetap tidak menyimpan request_id.'
        : 'Kecocokan kelompok berdasarkan SKU, nama, status approved, dan multiset kuantitas; tidak dapat menetapkan foreign key per dokumen karena request_id tidak tersimpan.';
      for (const mutation of mutationItems) requestLinks.set(mutation.id, { requestOrigin, matchStatus, evidence, reviewReason, requestDocumentIds: requestItems.map(item => item.id) });
    } else if (mutationItems.length && requestItems.length) {
      matchStatus = requestOrigin === 'mixed' ? 'MIXED_REQUEST_ORIGIN' : 'QUANTITY_OR_COUNT_MISMATCH';
      stats.mismatchGroups++;
    }
    rows.push({
      sku, normalizedProductName: normalizeProductName(name), requestOrigin,
      approvedRequestCount: requestItems.length, approvalMutationCount: mutationItems.length,
      requestQtyMultiset: requestQty.join(';'), mutationQtyMultiset: mutationQty.join(';'),
      countsAndQtyMatch: qtyMatch ? 'YES' : 'NO', matchStatus,
      requestDocumentIds: requestItems.map(item => item.id).join(';'),
      mutationDocumentIds: mutationItems.map(item => item.id).join(';'),
      linkageLimit: 'Kecocokan grup SKU + nama + status approved + kuantitas; bukan relasi foreign key karena request_id tidak tersimpan pada mutasi.'
    });
  }
  stats.groups = rows.length;
  return { rows, requestLinks, stats };
}

function classifyRequest(doc, maps, legacyBySku) {
  const data = decodeFirestoreDocument(doc.rawDocument || doc);
  const refs = flattenReferences(data);
  const productRefs = refs.length ? refs : [{ path: '$', sku: asText(data.sku).toUpperCase(), productId: '', productName: asText(data.product_name || data.productName), origin: asText(data.origin).toLowerCase() }];
  const origins = new Set();
  let hasImportConfirmed = false;
  let hasLocalConfirmed = false;
  let hasImportCandidate = false;
  let hasLocalCandidate = false;
  const evidence = [];

  for (const ref of productRefs) {
    if (ref.productId) {
      const product = maps.byId.get(ref.productId);
      if (product?.origin === IMPORT_ORIGIN) { hasImportConfirmed = true; origins.add('import'); evidence.push('EXPLICIT_PRODUCT_ID_IMPORT'); continue; }
      if (product?.origin === LOCAL_ORIGIN) { hasLocalConfirmed = true; origins.add('lokal'); evidence.push('EXPLICIT_PRODUCT_ID_LOCAL'); continue; }
    }
    if (ref.origin === IMPORT_ORIGIN) { hasImportConfirmed = true; origins.add('import'); evidence.push('EXPLICIT_ORIGIN_IMPORT'); continue; }
    if (ref.origin === LOCAL_ORIGIN) { hasLocalConfirmed = true; origins.add('lokal'); evidence.push('EXPLICIT_ORIGIN_LOCAL'); continue; }
    const legacy = legacyBySku.get(ref.sku);
    if (legacy && normalizeProductName(legacy.product_name) === normalizeProductName(ref.productName)) {
      hasImportCandidate = true; origins.add('import-candidate'); evidence.push('LEGACY_MANIFEST_SKU_AND_NAME_EXACT'); continue;
    }
    const imports = maps.importBySku.get(ref.sku) || [];
    if (imports.length === 1 && normalizeProductName(imports[0].data.name) === normalizeProductName(ref.productName)) {
      hasImportCandidate = true; origins.add('import-candidate'); evidence.push('CURRENT_IMPORT_SKU_AND_NAME_EXACT'); continue;
    }
    const locals = maps.localBySku.get(ref.sku) || [];
    if (locals.length === 1 && normalizeProductName(locals[0].name) === normalizeProductName(ref.productName)) {
      hasLocalCandidate = true; origins.add('local-candidate'); evidence.push('CURRENT_LOCAL_SKU_AND_NAME_EXACT');
    }
  }

  let classification = 'UNRESOLVED';
  let reviewReason = 'Relasi produk tidak cukup untuk klasifikasi.';
  if ((hasImportConfirmed || hasImportCandidate) && (hasLocalConfirmed || hasLocalCandidate)) {
    classification = 'MIXED_DOCUMENT';
    reviewReason = 'Dokumen memuat referensi kandidat/terkonfirmasi untuk Lokal dan Import; hanya boleh dipisah pada level line item setelah schema diverifikasi.';
  } else if (hasImportConfirmed) {
    classification = 'IMPORT_CONFIRMED';
    reviewReason = 'Ada origin Import atau Product ID eksplisit.';
  } else if (hasLocalConfirmed) {
    classification = 'LOCAL_CONFIRMED';
    reviewReason = 'Ada origin Lokal atau Product ID eksplisit.';
  } else if (hasImportCandidate) {
    classification = 'IMPORT_CANDIDATE';
    reviewReason = 'Hanya berdasarkan SKU/nama/manifest; belum ada Product ID eksplisit.';
  } else if (hasLocalCandidate) {
    classification = 'UNRESOLVED';
    reviewReason = 'Ada kandidat Lokal berdasarkan SKU/nama, tetapi tidak ada Product ID eksplisit.';
  }
  return rowForDoc('requests', doc, classification, { evidence: [...new Set(evidence)].join(';'), reviewReason });
}

function csvEscape(value) {
  const text = value === null || value === undefined ? '' : (typeof value === 'object' ? JSON.stringify(value) : String(value));
  return `"${text.replace(/"/g, '""')}"`;
}

function toCsv(rows, columns) {
  const header = columns.map(csvEscape).join(',');
  const body = rows.map(row => columns.map(column => csvEscape(row[column])).join(',')).join('\r\n');
  return `${header}\r\n${body}${body ? '\r\n' : ''}`;
}

function extractDriveId(source) {
  const value = asText(source);
  if (!value || value.startsWith('data:image/')) return '';
  const patterns = [/[?&]id=([A-Za-z0-9_-]{10,})/i, /\/d\/([A-Za-z0-9_-]{10,})/i, /(?:uc\?export=view&id=)([A-Za-z0-9_-]{10,})/i];
  for (const pattern of patterns) {
    const match = value.match(pattern);
    if (match) return match[1];
  }
  return '';
}

function classifyPhotoSource(source) {
  const value = asText(source);
  if (!value) return 'missing';
  if (/^data:image\//i.test(value)) return 'embedded_data_url';
  if (/placehold\.co|placeholder/i.test(value)) return 'placeholder';
  if (extractDriveId(value)) return 'google_drive_reference';
  if (/^https?:\/\//i.test(value)) return 'external_url';
  return 'unknown_reference';
}

function collectPhotoReferences(products) {
  const rows = [];
  for (const product of products) {
    const data = product.data;
    const productId = asText(data.id || product.documentId);
    const sku = asText(data.sku).toUpperCase();
    const name = asText(data.name);
    const mainImage = asText(data.image);
    rows.push({ productId, sku, productName: name, photoType: 'main', photoLabel: asText(data.image_label || data.imageLabel || 'Foto Utama'), sourceType: classifyPhotoSource(mainImage), driveFileId: extractDriveId(mainImage), sourceOmitted: /^data:image\//i.test(mainImage) });
    const gallery = Array.isArray(data.image_gallery) ? data.image_gallery : (Array.isArray(data.imageGallery) ? data.imageGallery : []);
    gallery.forEach((entry, index) => {
      const src = typeof entry === 'string' ? entry : asText(entry?.src || entry?.url);
      rows.push({ productId, sku, productName: name, photoType: `gallery_${index + 1}`, photoLabel: typeof entry === 'string' ? `Foto ${index + 2}` : asText(entry?.label || `Foto ${index + 2}`), sourceType: classifyPhotoSource(src), driveFileId: extractDriveId(src), sourceOmitted: /^data:image\//i.test(src) });
    });
  }
  return rows;
}

function collectSupplierReferences(products) {
  const rows = [];
  for (const product of products) {
    const data = product.data;
    const supplier = asText(data.supplier || data.supplier_name || data.supplierName);
    const supplierId = asText(data.supplier_id || data.supplierId);
    if (supplier || supplierId) rows.push({ productId: asText(data.id || product.documentId), sku: asText(data.sku).toUpperCase(), productName: asText(data.name), supplierId, supplierName: supplier });
  }
  return rows;
}

function jsonFile(value) { return JSON.stringify(value, null, 2) + '\n'; }

function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

function push16(output, value) { output.push(value & 255, (value >>> 8) & 255); }
function push32(output, value) { output.push(value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255); }

export function buildStoredZip(files) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  const date = new Date();
  const dosTime = ((date.getHours() & 31) << 11) | ((date.getMinutes() & 63) << 5) | ((Math.floor(date.getSeconds() / 2)) & 31);
  const dosDate = (((Math.max(1980, date.getFullYear()) - 1980) & 127) << 9) | (((date.getMonth() + 1) & 15) << 5) | (date.getDate() & 31);

  for (const [name, content] of Object.entries(files)) {
    const fileName = encoder.encode(name);
    const data = content instanceof Uint8Array ? content : encoder.encode(String(content));
    if (data.byteLength > MAX_EXPORT_FILE_BYTES) throw new Error(`Berkas ${name} melebihi batas 40 MB per file.`);
    const checksum = crc32(data);
    const local = [];
    push32(local, 0x04034b50); push16(local, 20); push16(local, 0x0800); push16(local, 0); push16(local, dosTime); push16(local, dosDate);
    push32(local, checksum); push32(local, data.length); push32(local, data.length); push16(local, fileName.length); push16(local, 0);
    const localBytes = new Uint8Array(local.length + fileName.length + data.length);
    localBytes.set(local, 0); localBytes.set(fileName, local.length); localBytes.set(data, local.length + fileName.length);
    localParts.push(localBytes);

    const central = [];
    push32(central, 0x02014b50); push16(central, 20); push16(central, 20); push16(central, 0x0800); push16(central, 0); push16(central, dosTime); push16(central, dosDate);
    push32(central, checksum); push32(central, data.length); push32(central, data.length); push16(central, fileName.length); push16(central, 0); push16(central, 0);
    push16(central, 0); push16(central, 0); push32(central, 0); push32(central, localOffset);
    const centralBytes = new Uint8Array(central.length + fileName.length);
    centralBytes.set(central, 0); centralBytes.set(fileName, central.length);
    centralParts.push(centralBytes);
    localOffset += localBytes.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const end = [];
  push32(end, 0x06054b50); push16(end, 0); push16(end, 0); push16(end, centralParts.length); push16(end, centralParts.length);
  push32(end, centralSize); push32(end, localOffset); push16(end, 0);
  const totalSize = localOffset + centralSize + end.length;
  const output = new Uint8Array(totalSize);
  let offset = 0;
  for (const part of localParts) { output.set(part, offset); offset += part.length; }
  for (const part of centralParts) { output.set(part, offset); offset += part.length; }
  output.set(new Uint8Array(end), offset);
  return output;
}

async function sha256Hex(content) {
  const bytes = new TextEncoder().encode(content);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function buildPreflightFiles(input) {
  const generatedAt = input.generatedAt || new Date().toISOString();
  const productsDocs = input.collections.products || [];
  const currentProducts = productsDocs.map(doc => ({ documentId: doc.documentId || getDocumentId(doc.rawDocument), rawDocument: doc.rawDocument, data: decodeFirestoreDocument(doc.rawDocument) }));
  const localExcluded = input.excludedProducts || [];
  const legacyProducts = input.legacyManifest?.products || [];
  const crosswalk = buildLegacyCrosswalk(legacyProducts, currentProducts, localExcluded);
  const legacyNameSet = new Set(legacyProducts.filter(item => asText(item.origin).toLowerCase() === IMPORT_ORIGIN).map(item => normalizeProductName(item.product_name)));
  const currentWithoutLegacyName = currentProducts.filter(product => !legacyNameSet.has(normalizeProductName(product.data.name))).map(product => ({
    productId: asText(product.data.id || product.documentId),
    currentSku: asText(product.data.sku).toUpperCase(),
    currentName: asText(product.data.name),
    currentStockAtScan: Number.isFinite(Number(product.data.stock)) ? Number(product.data.stock) : '',
    origin: asText(product.data.origin).toLowerCase(),
    status: 'NO_EXACT_NAME_IN_2026_11_14_IMPORT_MANIFEST',
    note: 'Produk aktif tidak ditemukan berdasarkan nama pada manifest referensi lama; bukan bukti bahwa produk benar-benar baru.'
  }));
  const legacyBySku = new Map(legacyProducts.filter(item => asText(item.origin).toLowerCase() === IMPORT_ORIGIN).map(item => [asText(item.sku).toUpperCase(), item]));
  const byId = indexById(currentProducts.map(product => ({ ...product, origin: asText(product.data.origin).toLowerCase() })));
  for (const local of localExcluded) {
    const id = asText(local.productId || local.documentId);
    if (id) byId.set(id, { documentId: asText(local.documentId), data: { id, sku: local.sku, name: local.name }, origin: LOCAL_ORIGIN });
  }
  const importBySku = new Map();
  for (const product of currentProducts) {
    const sku = asText(product.data.sku).toUpperCase();
    if (!importBySku.has(sku)) importBySku.set(sku, []);
    importBySku.get(sku).push(product);
  }
  const localBySku = new Map();
  for (const product of localExcluded) {
    const sku = asText(product.sku).toUpperCase();
    if (!localBySku.has(sku)) localBySku.set(sku, []);
    localBySku.get(sku).push(product);
  }
  const maps = { byId, importBySku, localBySku };
  const mutations = input.collections.mutations || [];
  const requests = input.collections.requests || [];
  const requestReconciliation = buildRequestMutationReconciliation(mutations, requests);
  const warehouses = input.collections.warehouses || [];
  const snapshots = input.collections.monthlyAssetSnapshots || [];
  const mutationRows = mutations.map(doc => classifyMutation(doc, maps, legacyBySku, requestReconciliation.requestLinks));
  const requestRows = requests.map(doc => classifyRequest(doc, maps, legacyBySku));
  const productRows = currentProducts.map(product => ({
    collection: 'products', documentId: product.documentId,
    classification: 'IMPORT_CONFIRMED',
    sourceProductId: asText(product.data.id || product.documentId),
    sourceSku: asText(product.data.sku).toUpperCase(),
    productName: asText(product.data.name),
    origin: asText(product.data.origin).toLowerCase(),
    type: '', status: '', createdAt: asText(product.data.created_at || product.data.createdAt),
    evidence: 'EXPLICIT_PRODUCT_ORIGIN_IMPORT', reviewReason: 'Master Import aktif pada saat preflight.'
  }));
  const warehouseRows = warehouses.map(doc => {
    const data = decodeFirestoreDocument(doc.rawDocument);
    return { collection: 'warehouses', documentId: doc.documentId || getDocumentId(doc.rawDocument), classification: 'REFERENCE_ONLY', sourceProductId: '', sourceSku: '', productName: '', origin: '', type: '', status: '', createdAt: asText(data.created_at || data.createdAt), evidence: 'GLOBAL_WAREHOUSE_REFERENCE', reviewReason: 'Master gudang tidak termasuk target reset.' };
  });
  const snapshotRows = snapshots.map(snapshot => ({ collection: 'monthlyAssetSnapshots', documentId: snapshot.documentId, classification: 'REFERENCE_ONLY', sourceProductId: '', sourceSku: '', productName: '', origin: '', type: '', status: '', createdAt: asText(snapshot.createTime), evidence: 'MONTHLY_SNAPSHOT_REFERENCE_ONLY', reviewReason: 'Snapshot bulanan tidak diubah oleh reset katalog.' }));
  const dependencyRows = [...productRows, ...mutationRows, ...requestRows, ...warehouseRows, ...snapshotRows];
  const mixedRows = [...mutationRows, ...requestRows].filter(row => row.classification === 'MIXED_DOCUMENT');
  const unresolvedRows = dependencyRows.filter(row => row.classification === 'UNRESOLVED');
  const currentSkuNameMatches = row => {
    const currentImport = maps.importBySku.get(row.sourceSku) || [];
    if (currentImport.some(product => normalizeProductName(product.data.name) === normalizeProductName(row.productName))) return true;
    const currentLocal = maps.localBySku.get(row.sourceSku) || [];
    if (currentLocal.some(product => normalizeProductName(product.name) === normalizeProductName(row.productName))) return true;
    return false;
  };
  const legacyMutationCandidateRows = mutationRows.filter(row =>
    row.classification === 'IMPORT_CANDIDATE' && row.evidence.includes('LEGACY_MANIFEST_SKU_AND_NAME_EXACT')
  );
  const currentSkuExists = row => (maps.importBySku.get(row.sourceSku) || []).length > 0 || (maps.localBySku.get(row.sourceSku) || []).length > 0;
  const orphanCandidateRows = legacyMutationCandidateRows.filter(row => !currentSkuExists(row));
  const skuReuseConflictRows = legacyMutationCandidateRows.filter(row => currentSkuExists(row) && !currentSkuNameMatches(row)).map(row => {
    const activeNames = [
      ...(maps.importBySku.get(row.sourceSku) || []).map(product => asText(product.data.name)),
      ...(maps.localBySku.get(row.sourceSku) || []).map(product => asText(product.name))
    ].filter(Boolean);
    return { ...row, currentActiveProductNames: activeNames.join(' | '), conflictType: 'LEGACY_SKU_REUSED_FOR_DIFFERENT_ACTIVE_PRODUCT_NAME' };
  });
  const activeSameNameLegacyMutationRows = legacyMutationCandidateRows.filter(row => currentSkuNameMatches(row));
  const photoRows = collectPhotoReferences(currentProducts);
  const supplierRows = collectSupplierReferences(currentProducts);

  const approvalMutations = mutations.filter(doc => {
    const data = decodeFirestoreDocument(doc.rawDocument || doc);
    return asText(data.type).toLowerCase() === 'outbound' && /approval\s*request/i.test(asText(data.note));
  });
  const approvalWithoutRequestId = approvalMutations.filter(doc => {
    const data = decodeFirestoreDocument(doc.rawDocument || doc);
    return !asText(data.request_id || data.requestId);
  });
  const importApprovalMissingRequestId = approvalWithoutRequestId.filter(doc => {
    const id = doc.documentId || getDocumentId(doc.rawDocument || doc);
    const classified = mutationRows.find(row => row.documentId === id);
    return classified && ['IMPORT_CONFIRMED', 'IMPORT_CANDIDATE'].includes(classified.classification);
  });
  const localApprovalMissingRequestId = approvalWithoutRequestId.filter(doc => requestReconciliation.requestLinks.get(doc.documentId || getDocumentId(doc.rawDocument || doc))?.requestOrigin === LOCAL_ORIGIN);

  const crosswalkCounts = {
    legacyImportProducts: crosswalk.length,
    uniqueExactNameMatches: crosswalk.filter(row => ['NAME_EXACT_MATCH_ONLY', 'NAME_MATCH_WITH_SKU_REUSE'].includes(row.status)).length,
    legacyWithoutExactNameMatch: crosswalk.filter(row => ['NO_EXACT_NAME_MATCH', 'SKU_REUSED_FOR_DIFFERENT_NAME'].includes(row.status)).length,
    currentWithoutLegacyNameMatch: currentWithoutLegacyName.length,
    skuReuseWarnings: crosswalk.filter(row => ['NAME_MATCH_WITH_SKU_REUSE', 'SKU_REUSED_FOR_DIFFERENT_NAME'].includes(row.status)).length
  };
  const classificationCounts = {};
  for (const row of dependencyRows) classificationCounts[row.classification] = (classificationCounts[row.classification] || 0) + 1;
  const productOrigins = new Map(localExcluded.map(item => [item.origin || 'unknown', 0]));
  for (const item of localExcluded) productOrigins.set(item.origin || 'unknown', (productOrigins.get(item.origin || 'unknown') || 0) + 1);

  const collectionCounts = {
    productsImport: currentProducts.length,
    productsExcluded: localExcluded.length,
    mutations: mutations.length,
    requests: requests.length,
    warehouses: warehouses.length,
    monthlyAssetSnapshots: snapshots.length
  };
  const baseline = { productsImport: 52, productsLocal: 96, mutations: 104, requests: 76, warehouses: 2 };
  const baselineComparison = Object.fromEntries(Object.entries(baseline).map(([key, expected]) => {
    const actual = key === 'productsLocal' ? localExcluded.filter(item => item.origin === 'lokal').length : collectionCounts[key];
    return [key, { expected, actual: Number(actual || 0), matches: Number(actual || 0) === expected }];
  }));

  const archiveCandidates = {
    products: productRows.map(row => ({ collection: 'products', documentId: row.documentId, classification: 'IMPORT_CONFIRMED', decision: 'ARCHIVE_CANDIDATE_REQUIRES_GATE' })),
    mutations: mutationRows.filter(row => ['IMPORT_CONFIRMED', 'IMPORT_CANDIDATE'].includes(row.classification)).map(row => ({ collection: 'mutations', documentId: row.documentId, classification: row.classification, decision: 'REVIEW_BEFORE_ARCHIVE' })),
    requests: requestRows.filter(row => ['IMPORT_CONFIRMED', 'IMPORT_CANDIDATE', 'MIXED_DOCUMENT'].includes(row.classification)).map(row => ({ collection: 'requests', documentId: row.documentId, classification: row.classification, decision: row.classification === 'MIXED_DOCUMENT' ? 'MANUAL_ITEM_LEVEL_REVIEW' : 'REVIEW_BEFORE_ARCHIVE' }))
  };
  const resetPlan = {
    planVersion: '1.0.1',
    mode: 'DRY_RUN_READ_ONLY',
    executable: false,
    warning: 'Ini adalah kandidat arsip, bukan daftar penghapusan yang disetujui. Tidak ada write/delete yang dilakukan.',
    targetCatalog: { origin: 'import', currentGeneration: 'legacy/unknown', proposedNextGeneration: 'import-v2', targetActiveProducts: 0, targetOpeningStock: 0 },
    preserve: ['products origin=lokal', 'warehouse master', 'embedded supplier references', 'Google Drive files', 'monthlyAssetSnapshots', 'Admin/Staff/session/license/OAuth'],
    candidates: archiveCandidates,
    excludedLocalProductCount: localExcluded.filter(item => item.origin === 'lokal').length,
    mixedDocumentIds: mixedRows.map(row => row.documentId),
    unresolvedDocumentIds: unresolvedRows.map(row => ({ collection: row.collection, documentId: row.documentId, reason: row.reviewReason })),
    orphanMutationCandidateIds: orphanCandidateRows.map(row => row.documentId),
    legacySkuReuseConflictMutationIds: skuReuseConflictRows.map(row => row.documentId),
    activeSameNameLegacyMutationIds: activeSameNameLegacyMutationRows.map(row => row.documentId)
  };

  const summary = {
    package: 'KARTU STOCK Full Import Reset — Read-only Preflight Export',
    version: '1.0.1',
    mode: 'READ_ONLY',
    generatedAt,
    projectId: input.projectId || 'kartustock-8c988',
    database: '(default)',
    writesPerformed: 0,
    deletesPerformed: 0,
    driveFilesDownloaded: 0,
    driveFilesDeleted: 0,
    baseline,
    baselineComparison,
    collectionCounts,
    classificationCounts,
    legacyCrosswalk: crosswalkCounts,
    legacyMutationCandidateCount: legacyMutationCandidateRows.length,
    orphanMutationCount: orphanCandidateRows.length,
    orphanMutationCountMeaning: 'Mutasi kandidat yang cocok dengan SKU/nama manifest Import lama dan SKU-nya tidak ditemukan pada katalog aktif; tetap perlu review sumber.',
    legacyMutationSkuReuseConflictCount: skuReuseConflictRows.length,
    legacyMutationSameSkuNameActiveCount: activeSameNameLegacyMutationRows.length,
    approvalOutboundWithoutRequestId: approvalWithoutRequestId.length,
    importApprovalOutboundWithoutRequestId: importApprovalMissingRequestId.length,
    localApprovalOutboundWithoutRequestId: localApprovalMissingRequestId.length,
    approvedRequestMutationReconciliation: requestReconciliation.stats,
    mixedDocumentCount: mixedRows.length,
    unresolvedDocumentCount: unresolvedRows.length,
    photoReferenceCount: photoRows.length,
    drivePhotoReferenceCount: photoRows.filter(row => row.driveFileId).length,
    embeddedSupplierReferenceCount: supplierRows.length,
    supplierCollectionDiscoveredInV154Source: false,
    supplierNote: 'V1.5.4 client source uses supplier fields embedded in products; no dedicated suppliers Firestore collection was found in that source snapshot.',
    collectionsRead: ['products', 'mutations', 'requests', 'warehouses', 'monthlyAssetSnapshots'],
    collectionsNotRead: ['supplier collection (not present in V1.5.4 client source)', 'users/license/audit collections (not in confirmed collection allowlist)'],
    importantLimitations: [
      'Products origin=import are exported as raw Firestore REST documents. Non-Import products are represented only by minimal exclusion summaries.',
      'All mutation and request documents are exported raw because legacy and mixed dependencies require review; classification does not itself authorize archiving.',
      'Monthly Asset Snapshots are exported as reference metadata only; their full item payload is not included or modified.',
      'Supplier is embedded in product/request fields in the V1.5.4 client source; no dedicated suppliers collection was found in that source snapshot.',
      'Google Drive files are not downloaded or changed. Only product document references and IDs are inventoried.',
      'Legacy mutation candidates are separated into no-current-SKU orphan candidates and active-SKU reuse conflicts; neither class proves product identity.',
      'Approved request to mutation reconciliation is group-level by SKU, normalized name, approved status, and quantity; request_id is absent from mutations, so no foreign-key relationship is claimed.',
      'The 14 Nov photo manifest is a local-memory reference inventory and is not a verified Firestore backup.'
    ],
    collectionPages: input.pageStats || {}
  };

  const files = {
    'preflight-summary.json': jsonFile(summary),
    'products-import.raw.json': jsonFile({ source: 'Firestore REST GET', collection: 'products', documentCount: currentProducts.length, documents: currentProducts.map(product => ({ documentId: product.documentId, rawDocument: product.rawDocument })) }),
    'products-excluded-local-summary.json': jsonFile({ source: 'Firestore REST GET (minimal exclusion metadata only)', documentCount: localExcluded.length, products: localExcluded }),
    'mutations-all.raw.json': jsonFile({ source: 'Firestore REST GET', collection: 'mutations', documentCount: mutations.length, documents: mutations }),
    'requests-all.raw.json': jsonFile({ source: 'Firestore REST GET', collection: 'requests', documentCount: requests.length, documents: requests }),
    'warehouses-reference.raw.json': jsonFile({ source: 'Firestore REST GET; retained reference', collection: 'warehouses', documentCount: warehouses.length, documents: warehouses }),
    'monthlyAssetSnapshots-reference.json': jsonFile({ source: 'Firestore REST GET; metadata only', collection: 'monthlyAssetSnapshots', documentCount: snapshots.length, documents: snapshots }),
    'legacy-import-manifest-reference.json': jsonFile({ source: 'Local photo manifest dated 2026-11-14; reference only, not authoritative backup', products: legacyProducts }),
    'legacy-sku-crosswalk.csv': toCsv(crosswalk, ['legacyProductId','legacySku','legacyName','candidateProductId','candidateSku','candidateName','candidateCurrentStock','sameSkuCurrentProductId','sameSkuCurrentName','status','reason','approvedMapping']),
    'current-products-without-legacy-name-match.csv': toCsv(currentWithoutLegacyName, ['productId','currentSku','currentName','currentStockAtScan','origin','status','note']),
    'dependency-manifest.csv': toCsv(dependencyRows, ['collection','documentId','classification','sourceProductId','sourceSku','productName','origin','type','status','createdAt','evidence','reviewReason']),
    'orphan-mutation-candidates.csv': toCsv(orphanCandidateRows, ['collection','documentId','classification','sourceSku','productName','type','createdAt','evidence','reviewReason']),
    'legacy-sku-reuse-mutation-conflicts.csv': toCsv(skuReuseConflictRows, ['collection','documentId','classification','sourceSku','productName','currentActiveProductNames','conflictType','type','createdAt','evidence','reviewReason']),
    'approved-request-mutation-reconciliation.csv': toCsv(requestReconciliation.rows, ['sku','normalizedProductName','requestOrigin','approvedRequestCount','approvalMutationCount','requestQtyMultiset','mutationQtyMultiset','countsAndQtyMatch','matchStatus','requestDocumentIds','mutationDocumentIds','linkageLimit']),
    'mixed-document-exceptions.csv': toCsv(mixedRows, ['collection','documentId','classification','sourceProductId','sourceSku','productName','status','evidence','reviewReason']),
    'unresolved-documents.csv': toCsv(unresolvedRows, ['collection','documentId','classification','sourceProductId','sourceSku','productName','origin','type','status','createdAt','evidence','reviewReason']),
    'photo-reference-manifest.csv': toCsv(photoRows, ['productId','sku','productName','photoType','photoLabel','sourceType','driveFileId','sourceOmitted']),
    'supplier-reference-manifest.csv': toCsv(supplierRows, ['productId','sku','productName','supplierId','supplierName']),
    'dry-run-reset-candidate-plan.json': jsonFile(resetPlan)
  };

  const checksums = [];
  for (const [name, content] of Object.entries(files)) checksums.push(`${await sha256Hex(content)}  ${name}`);
  files['SHA256SUMS.txt'] = checksums.join('\n') + '\n';
  const estimatedBytes = Object.values(files).reduce((sum, content) => sum + new TextEncoder().encode(content).byteLength, 0);
  if (estimatedBytes > MAX_EXPORT_FILE_BYTES * 4) throw new Error('Total export melewati 160 MB; gunakan preflight per subset collection.');
  return { files, summary, crosswalk, dependencyRows, photoRows, supplierRows, mixedRows, unresolvedRows, archiveCandidates, orphanCandidateRows, skuReuseConflictRows, requestReconciliation, estimatedBytes };
}

export async function buildPreflightZip(files) {
  return buildStoredZip(files);
}

export function summarizeLegacyCrosswalk(legacyProducts, currentProducts) {
  return buildLegacyCrosswalk(legacyProducts, currentProducts);
}

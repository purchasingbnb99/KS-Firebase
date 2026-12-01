const STOCK_EVENT_TYPES = new Set(['inbound', 'outbound', 'adjustment', 'transfer']);
const EPSILON = 1e-9;

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function text(value) {
  return String(value ?? '').trim();
}

function parseTimestamp(value) {
  const raw = text(value);
  if (!raw) return null;
  const time = Date.parse(raw);
  return Number.isFinite(time) ? time : null;
}

function jakartaParts(timestamp) {
  const date = new Date(timestamp);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);
  const result = {};
  for (const part of parts) if (part.type !== 'literal') result[part.type] = part.value;
  return result;
}

function formatJakartaSortKey(timestamp) {
  const parts = jakartaParts(timestamp);
  const millis = String(new Date(timestamp).getUTCMilliseconds()).padStart(3, '0');
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}.${millis}+07:00`;
}

function validDateOnly(value) {
  const raw = text(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const date = new Date(`${raw}T00:00:00+07:00`);
  return Number.isFinite(date.getTime()) && formatJakartaSortKey(date.getTime()).startsWith(`${raw}T`);
}

function requestEffectiveSortKey(request) {
  const requestDate = text(request?.request_date || request?.requestDate);
  const requestCreatedAt = parseTimestamp(request?.created_at || request?.createdAt);
  if (!validDateOnly(requestDate)) return null;
  if (requestCreatedAt === null) return `${requestDate}T00:00:00.000+07:00`;
  const parts = jakartaParts(requestCreatedAt);
  const millis = String(new Date(requestCreatedAt).getUTCMilliseconds()).padStart(3, '0');
  return `${requestDate}T${parts.hour}:${parts.minute}:${parts.second}.${millis}+07:00`;
}

function getRequestId(mutation) {
  return text(mutation?.request_id || mutation?.requestId);
}

function getMutationDelta(mutation) {
  const type = text(mutation?.type).toLowerCase();
  const qty = finiteNumber(mutation?.change_qty ?? mutation?.qty);
  const initial = finiteNumber(mutation?.initial_stock ?? mutation?.initialStock);
  const final = finiteNumber(mutation?.final_stock ?? mutation?.finalStock);

  if (type === 'inbound') {
    if (qty === null || qty < 0) return { delta: null, reason: 'INVALID_INBOUND_QTY' };
    return { delta: Math.abs(qty), initial, final };
  }
  if (type === 'outbound') {
    if (qty === null || qty < 0) return { delta: null, reason: 'INVALID_OUTBOUND_QTY' };
    return { delta: -Math.abs(qty), initial, final };
  }
  if (type === 'adjustment') {
    if (initial === null || final === null) return { delta: null, reason: 'ADJUSTMENT_BALANCE_FIELDS_MISSING' };
    // change_qty is stored as an absolute quantity in the current app.
    return { delta: final - initial, initial, final };
  }
  if (type === 'transfer') {
    if (initial === null || final === null) return { delta: null, reason: 'TRANSFER_BALANCE_FIELDS_MISSING' };
    if (Math.abs(final - initial) > EPSILON) return { delta: null, reason: 'TRANSFER_NET_STOCK_CHANGED_UNEXPECTEDLY', initial, final };
    return { delta: 0, initial, final };
  }
  return { delta: null, reason: STOCK_EVENT_TYPES.has(type) ? 'UNCLASSIFIED_EVENT' : 'UNKNOWN_MUTATION_TYPE' };
}

function buildRequestIndex(requests) {
  const byId = new Map();
  for (const request of requests || []) {
    const id = text(request?.id || request?.request_id || request?.requestId || request?.documentId);
    if (id) byId.set(id, request);
  }
  return byId;
}

function legacyApprovalCandidates(mutation, requests) {
  const type = text(mutation?.type).toLowerCase();
  const note = text(mutation?.note).toLowerCase();
  if (type !== 'outbound' || !note.includes('approval request')) return [];
  const sku = text(mutation?.sku).toUpperCase();
  const qty = finiteNumber(mutation?.change_qty ?? mutation?.qty);
  const requesterMatch = note.match(/approval request\s*\((.*?)\s*-\s*(.*?)\)/i);
  return (requests || []).filter(request => {
    const requestSku = text(request?.sku).toUpperCase();
    const requestQty = finiteNumber(request?.qty);
    if (requestSku !== sku || qty === null || requestQty !== qty) return false;
    const status = text(request?.status).toLowerCase();
    if (status && status !== 'approved') return false;
    if (!requesterMatch) return false;
    return text(request?.requester).toLowerCase() === text(requesterMatch[1]).toLowerCase()
      && text(request?.dept).toLowerCase() === text(requesterMatch[2]).toLowerCase();
  });
}

function normalizeMutation(mutation, requestIndex, allRequests) {
  const id = text(mutation?.id || mutation?.documentId);
  const type = text(mutation?.type).toLowerCase();
  const postedAt = parseTimestamp(mutation?.created_at || mutation?.createdAt || mutation?.date);
  const deltaInfo = getMutationDelta(mutation);
  const requestId = getRequestId(mutation);
  const linkedRequest = requestId ? requestIndex.get(requestId) || null : null;
  const isApprovalOutbound = type === 'outbound' && text(mutation?.note).toLowerCase().includes('approval request');
  const requestDate = linkedRequest ? text(linkedRequest.request_date || linkedRequest.requestDate) : '';
  const requestEffectiveKey = linkedRequest ? requestEffectiveSortKey(linkedRequest) : null;
  const legacyCandidates = !requestId && isApprovalOutbound
    ? legacyApprovalCandidates(mutation, allRequests)
    : [];
  const canBackdate = !!linkedRequest && validDateOnly(requestDate) && !!requestEffectiveKey && isApprovalOutbound;
  const effectiveKey = canBackdate
    ? requestEffectiveKey
    : (postedAt === null ? null : formatJakartaSortKey(postedAt));

  const warnings = [];
  if (postedAt === null) warnings.push('MISSING_POSTED_TIMESTAMP');
  if (deltaInfo.delta === null) warnings.push(deltaInfo.reason || 'DELTA_NOT_DETERMINABLE');
  if (deltaInfo.initial === null || deltaInfo.final === null) warnings.push('BALANCE_BEFORE_AFTER_MISSING');
  if (type === 'transfer' && (!text(mutation?.from_warehouse || mutation?.fromWarehouse) || !text(mutation?.to_warehouse || mutation?.toWarehouse))) {
    warnings.push('TRANSFER_WAREHOUSE_DIMENSION_MISSING');
  }
  if (isApprovalOutbound && !requestId) warnings.push('APPROVAL_REQUEST_ID_MISSING');
  if (requestId && !linkedRequest) warnings.push('LINKED_REQUEST_NOT_FOUND');
  if (linkedRequest && !validDateOnly(requestDate)) warnings.push('REQUEST_DATE_INVALID_OR_MISSING');

  return {
    id,
    sku: text(mutation?.sku).toUpperCase(),
    productName: text(mutation?.product_name || mutation?.productName),
    type,
    delta: deltaInfo.delta,
    initialStock: deltaInfo.initial,
    finalStock: deltaInfo.final,
    postedAt: postedAt === null ? null : new Date(postedAt).toISOString(),
    postedSortKey: postedAt === null ? null : formatJakartaSortKey(postedAt),
    effectiveSortKey: effectiveKey,
    effectiveDateSource: canBackdate ? 'request_date' : 'posting_date',
    requestId: requestId || null,
    requestDate: requestDate || null,
    approvedAt: text(mutation?.approved_at || mutation?.approvedAt) || null,
    stockPostedAt: text(mutation?.stock_posted_at || mutation?.stockPostedAt) || null,
    warehouse: text(mutation?.warehouse || mutation?.warehouse_name || mutation?.warehouseName) || null,
    fromWarehouse: text(mutation?.from_warehouse || mutation?.fromWarehouse) || null,
    toWarehouse: text(mutation?.to_warehouse || mutation?.toWarehouse) || null,
    note: text(mutation?.note).slice(0, 180),
    operator: text(mutation?.operator || mutation?.user).slice(0, 80),
    linkedRequest: !!linkedRequest,
    legacyMatchCandidates: legacyCandidates.length,
    backdateApplied: canBackdate,
    warnings
  };
}

function roundStock(value) {
  return Math.round((Number(value) + Number.EPSILON) * 1e6) / 1e6;
}

export function analyzeSku({ product, mutations = [], requests = [] }) {
  const sku = text(product?.sku).toUpperCase();
  const currentStock = finiteNumber(product?.stock);
  const requestIndex = buildRequestIndex(requests);
  const events = mutations
    .filter(mutation => text(mutation?.sku).toUpperCase() === sku)
    .map(mutation => normalizeMutation(mutation, requestIndex, requests));

  const blockers = [];
  const warnings = [];
  if (!sku) blockers.push('PRODUCT_SKU_MISSING');
  if (currentStock === null || currentStock < 0) blockers.push('CURRENT_STOCK_INVALID');
  if (!events.length) blockers.push('NO_MUTATION_HISTORY');

  const postedOrdered = [...events].sort((a, b) => {
    const at = a.postedAt ? Date.parse(a.postedAt) : Number.MAX_SAFE_INTEGER;
    const bt = b.postedAt ? Date.parse(b.postedAt) : Number.MAX_SAFE_INTEGER;
    return at - bt || a.id.localeCompare(b.id);
  });

  let openingBalance = null;
  let previousFinal = null;
  let continuityBreaks = 0;
  let missingEventData = 0;
  let currentStockMatchesLastMutation = false;
  let firstPostedAt = null;
  let lastPostedAt = null;

  for (let index = 0; index < postedOrdered.length; index++) {
    const event = postedOrdered[index];
    if (event.postedAt === null || event.initialStock === null || event.finalStock === null || event.delta === null) {
      missingEventData++;
      continue;
    }
    if (index === 0) openingBalance = event.initialStock;
    if (previousFinal !== null && Math.abs(event.initialStock - previousFinal) > EPSILON) continuityBreaks++;
    if (Math.abs((event.initialStock + event.delta) - event.finalStock) > EPSILON) continuityBreaks++;
    previousFinal = event.finalStock;
    if (!firstPostedAt) firstPostedAt = event.postedAt;
    lastPostedAt = event.postedAt;
  }

  if (missingEventData > 0) blockers.push('MUTATION_FIELDS_INCOMPLETE');
  if (continuityBreaks > 0) blockers.push('POSTING_BALANCE_CHAIN_BROKEN');
  if (previousFinal !== null && currentStock !== null) {
    currentStockMatchesLastMutation = Math.abs(previousFinal - currentStock) <= EPSILON;
    if (!currentStockMatchesLastMutation) blockers.push('CURRENT_PRODUCT_STOCK_MISMATCH');
  } else {
    blockers.push('OPENING_OR_CLOSING_BALANCE_UNVERIFIABLE');
  }

  const unknownTypes = events.filter(event => event.delta === null || !STOCK_EVENT_TYPES.has(event.type));
  if (unknownTypes.length) blockers.push('UNKNOWN_OR_UNCLASSIFIED_MUTATIONS');

  const unlinkedApprovals = events.filter(event => event.type === 'outbound' && event.warnings.includes('APPROVAL_REQUEST_ID_MISSING'));
  if (unlinkedApprovals.length) warnings.push('LEGACY_APPROVALS_NOT_BACKDATED_AUTOMATICALLY');
  const invalidLinkedApprovals = events.filter(event => event.type === 'outbound' && event.requestId && !event.backdateApplied);
  if (invalidLinkedApprovals.length) blockers.push('LINKED_APPROVAL_EFFECTIVE_DATE_INVALID');

  const warehouseMissingEvents = events.filter(event => !event.warehouse);
  const transferWarehouseMissing = events.filter(event => event.type === 'transfer' && (!event.fromWarehouse || !event.toWarehouse));
  if (warehouseMissingEvents.length || transferWarehouseMissing.length) warnings.push('WAREHOUSE_HISTORY_NOT_FULLY_RECONSTRUCTABLE');

  const duplicateSkuProduct = !!product?.duplicateSku;
  if (duplicateSkuProduct) blockers.push('DUPLICATE_PRODUCT_SKU');

  const replayEvents = [...events].sort((a, b) => {
    const ak = a.effectiveSortKey || a.postedSortKey || '';
    const bk = b.effectiveSortKey || b.postedSortKey || '';
    return ak.localeCompare(bk) || (a.postedAt || '').localeCompare(b.postedAt || '') || a.id.localeCompare(b.id);
  });

  let runningBalance = openingBalance;
  const timeline = [];
  if (runningBalance !== null) {
    for (const event of replayEvents) {
      if (event.delta === null || !event.effectiveSortKey) {
        timeline.push({ ...event, projectedBalance: null, replayStatus: 'not_calculable' });
        continue;
      }
      const before = runningBalance;
      runningBalance = roundStock(runningBalance + event.delta);
      timeline.push({
        id: event.id,
        sku: event.sku,
        type: event.type,
        delta: event.delta,
        initialStockRecorded: event.initialStock,
        finalStockRecorded: event.finalStock,
        replayBalanceBefore: roundStock(before),
        projectedBalance: roundStock(runningBalance),
        effectiveSortKey: event.effectiveSortKey,
        effectiveDateSource: event.effectiveDateSource,
        postedAt: event.postedAt,
        requestId: event.requestId,
        requestDate: event.requestDate,
        backdateApplied: event.backdateApplied,
        warehouse: event.warehouse,
        fromWarehouse: event.fromWarehouse,
        toWarehouse: event.toWarehouse,
        warnings: event.warnings
      });
    }
  }

  const negativeBalanceCount = timeline.filter(event => Number.isFinite(event.projectedBalance) && event.projectedBalance < -EPSILON).length;
  if (negativeBalanceCount > 0) warnings.push('HISTORICAL_NEGATIVE_BALANCE_DETECTED');

  const status = blockers.length
    ? 'BLOCKED'
    : (warnings.length ? 'PREVIEW_WITH_WARNINGS' : 'PREVIEW_READY');

  return {
    productId: text(product?.documentId || product?.id),
    sku,
    name: text(product?.name),
    origin: text(product?.origin || 'lokal').toLowerCase(),
    currentWarehouse: text(product?.warehouse) || null,
    scope: 'SKU_TOTAL_NOT_PER_WAREHOUSE',
    currentStock,
    openingBalance,
    firstPostedAt,
    lastPostedAt,
    eventCount: events.length,
    linkedApprovalCount: events.filter(event => event.backdateApplied).length,
    unlinkedApprovalCount: unlinkedApprovals.length,
    legacyApprovalCandidateCount: unlinkedApprovals.reduce((sum, event) => sum + event.legacyMatchCandidates, 0),
    continuityBreaks,
    currentStockMatchesLastMutation,
    negativeBalanceCount,
    warehouseMissingEventCount: warehouseMissingEvents.length,
    transferWarehouseMissingCount: transferWarehouseMissing.length,
    status,
    blockers: [...new Set(blockers)],
    warnings: [...new Set(warnings)],
    timeline
  };
}

export function buildHistoricalRecalculationReport({ products = [], mutations = [], requests = [], skuFilter = '' }) {
  const normalizedFilter = text(skuFilter).toUpperCase();
  const filteredProducts = (products || []).filter(product => !normalizedFilter || text(product.sku).toUpperCase() === normalizedFilter);
  const skuCounts = new Map();
  for (const product of products || []) {
    const key = text(product.sku).toUpperCase();
    if (key) skuCounts.set(key, (skuCounts.get(key) || 0) + 1);
  }
  const analyses = filteredProducts.map(product => analyzeSku({
    product: { ...product, duplicateSku: (skuCounts.get(text(product.sku).toUpperCase()) || 0) > 1 },
    mutations,
    requests
  }));

  const statusCounts = { PREVIEW_READY: 0, PREVIEW_WITH_WARNINGS: 0, BLOCKED: 0 };
  for (const analysis of analyses) statusCounts[analysis.status]++;

  const activeSkuSet = new Set((products || []).map(product => text(product?.sku).toUpperCase()).filter(Boolean));
  const allOrphanMutations = (mutations || [])
    .filter(mutation => {
      const mutationSku = text(mutation?.sku).toUpperCase();
      return !mutationSku || !activeSkuSet.has(mutationSku);
    })
    .map(mutation => {
      const mutationSku = text(mutation?.sku).toUpperCase();
      return {
        mutationId: text(mutation?.documentId || mutation?.id),
        sku: mutationSku || null,
        productName: text(mutation?.product_name || mutation?.productName) || null,
        type: text(mutation?.type).toLowerCase() || null,
        changeQty: finiteNumber(mutation?.change_qty ?? mutation?.qty),
        initialStock: finiteNumber(mutation?.initial_stock ?? mutation?.initialStock),
        finalStock: finiteNumber(mutation?.final_stock ?? mutation?.finalStock),
        createdAt: text(mutation?.created_at || mutation?.createdAt || mutation?.date) || null,
        requestId: getRequestId(mutation) || null,
        warehouse: text(mutation?.warehouse || mutation?.warehouse_name || mutation?.warehouseName) || null,
        fromWarehouse: text(mutation?.from_warehouse || mutation?.fromWarehouse) || null,
        toWarehouse: text(mutation?.to_warehouse || mutation?.toWarehouse) || null,
        note: text(mutation?.note).slice(0, 180) || null,
        operator: text(mutation?.operator || mutation?.user).slice(0, 80) || null,
        orphanReason: mutationSku ? 'PRODUCT_NOT_FOUND_FOR_SKU' : 'MUTATION_SKU_MISSING'
      };
    });
  const orphanMutations = normalizedFilter
    ? allOrphanMutations.filter(item => item.sku === normalizedFilter)
    : allOrphanMutations;
  const productsWithoutMutation = analyses.filter(item => item.eventCount === 0).length;
  const productsWithStockMismatch = analyses.filter(item => item.blockers.includes('CURRENT_PRODUCT_STOCK_MISMATCH')).length;
  const productsWithChainBreak = analyses.filter(item => item.blockers.includes('POSTING_BALANCE_CHAIN_BROKEN')).length;

  return {
    mode: 'READ_ONLY_PREVIEW',
    writesPerformed: 0,
    generatedAt: new Date().toISOString(),
    filters: { sku: normalizedFilter || null },
    totals: {
      productsInFirestore: products.length,
      productsAnalyzed: analyses.length,
      mutationsInFirestore: mutations.length,
      requestsInFirestore: requests.length,
      orphanMutationCount: mutations.filter(mutation => !products.some(product => text(product.sku).toUpperCase() === text(mutation.sku).toUpperCase())).length,
      approvalMutationsWithoutRequestId: analyses.reduce((sum, item) => sum + item.unlinkedApprovalCount, 0),
      productsWithoutMutation,
      productsWithStockMismatch,
      productsWithChainBreak,
      statusCounts
    },
    orphanMutations,
    limitations: [
      'Laporan ini hanya membaca Firestore; tidak menulis stok, mutasi, request, snapshot, atau projection.',
      'Mutasi Approval lama tanpa request_id tidak di-backdate otomatis; kandidat pencocokan hanya informasi audit.',
      'Riwayat per gudang belum dapat direkonstruksi penuh karena mutasi lama tidak menyimpan warehouse/from_warehouse/to_warehouse secara terstruktur.',
      'Opening balance diambil dari initial_stock transaksi pertama menurut waktu posting; validitasnya bergantung pada kelengkapan mutasi dan kontinuitas saldo.',
      'Transfer diperlakukan sebagai perubahan lokasi dengan net quantity nol pada level SKU total; detail perpindahan gudang lama belum dapat dibuktikan.',
      'Hasil ini adalah preview, bukan saldo resmi dan bukan perintah untuk mengubah master stock.'
    ],
    products: analyses
  };
}

export function decodeFirestoreValue(value) {
  if (!value || typeof value !== 'object') return null;
  if ('nullValue' in value) return null;
  if ('stringValue' in value) return value.stringValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('timestampValue' in value) return value.timestampValue;
  if ('referenceValue' in value) return value.referenceValue;
  if ('bytesValue' in value) return value.bytesValue;
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(decodeFirestoreValue);
  if ('mapValue' in value) return decodeFirestoreMap(value.mapValue.fields || {});
  return null;
}

export function decodeFirestoreMap(fields) {
  const result = {};
  for (const [key, value] of Object.entries(fields || {})) result[key] = decodeFirestoreValue(value);
  return result;
}

export function normalizeFirestoreDocuments(documents = []) {
  return (documents || []).map(doc => ({
    ...decodeFirestoreMap(doc.fields || {}),
    documentId: text(doc.name).split('/').pop()
  }));
}

'use strict';

const runButton = document.getElementById('run');
const downloadButton = document.getElementById('download');
const clearButton = document.getElementById('clear');
const statusBox = document.getElementById('status');
const results = document.getElementById('results');
const metrics = document.getElementById('metrics');
const rows = document.getElementById('rows');
const MAX_DOCUMENT_PATHS = 15000;
const MAX_SUBCOLLECTIONS = 5000;
const MAX_DEPTH = 8;
const CHILDREN_BATCH_SIZE = 20;
let lastInventory = null;
let cancelled = false;

function setStatus(message, type = '') {
  statusBox.textContent = message;
  statusBox.className = `status${type ? ` ${type}` : ''}`;
}

async function apiGet(params) {
  const url = new URL('/api/catalog-subcollection-inventory', window.location.origin);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== '') {
      url.searchParams.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    }
  }
  const response = await fetch(url.toString(), {
    method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' }
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok !== true) {
    const error = new Error(body.error || `HTTP_${response.status}`);
    error.status = response.status;
    error.code = body.code || '';
    throw error;
  }
  return body;
}


async function apiPost(action, payload = {}) {
  const url = new URL('/api/catalog-subcollection-inventory', window.location.origin);
  const response = await fetch(url.toString(), {
    method: 'POST', credentials: 'same-origin', cache: 'no-store',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...payload })
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok !== true) {
    const error = new Error(body.error || `HTTP_${response.status}`);
    error.status = response.status;
    error.code = body.code || '';
    throw error;
  }
  return body;
}

function parentPathOfDocumentPath(documentPath) {
  const parts = documentPath.split('/');
  return parts.slice(0, -1).join('/');
}

function collectionIdOfDocumentPath(documentPath) {
  const parts = documentPath.split('/');
  return parts[parts.length - 2];
}

function depthOfCollectionPath(collectionPath) {
  return (collectionPath.split('/').length - 1) / 2;
}

async function listDocuments(parentDocumentPath, collectionId, onProgress) {
  const documents = [];
  let pageToken = '';
  do {
    const page = await apiGet({ action: 'document-page', parentDocumentPath, collection: collectionId, pageToken });
    documents.push(...page.documents);
    pageToken = page.nextPageToken || '';
    if (documents.length > MAX_DOCUMENT_PATHS) throw new Error(`Batas ${MAX_DOCUMENT_PATHS} document path tercapai. Scan dihentikan sebagai PARTIAL, bukan dianggap lengkap.`);
    if (onProgress) onProgress(documents.length);
  } while (pageToken);
  return documents;
}

async function renderResult(inventory) {
  rows.replaceChildren();
  for (const item of inventory.subcollections) {
    const tr = document.createElement('tr');
    for (const value of [item.collectionPath, new Intl.NumberFormat('id-ID').format(item.documentCount), new Intl.NumberFormat('id-ID').format(item.missingParentDocumentCount), item.depth]) {
      const td = document.createElement('td');
      td.textContent = String(value);
      tr.append(td);
    }
    rows.append(tr);
  }
  document.getElementById('rootCount').textContent = String(inventory.totals.rootCollectionCount);
  document.getElementById('subCount').textContent = String(inventory.totals.subcollectionCount);
  document.getElementById('docCount').textContent = new Intl.NumberFormat('id-ID').format(inventory.totals.documentPathsChecked);
  document.getElementById('missingCount').textContent = new Intl.NumberFormat('id-ID').format(inventory.totals.missingParentDocumentCount);
  document.getElementById('scopeNote').textContent = `Selesai ${inventory.generatedAt}. Document fields returned to browser: false. Missing parent documents are surfaced via showMissing. Status: ${inventory.status}. Firestore writes ${inventory.writesPerformed}; deletes ${inventory.deletesPerformed}. Google Drive changes ${inventory.driveFilesDownloaded + inventory.driveFilesDeleted}.`;
  results.hidden = false;
  metrics.hidden = false;
}

async function runInventory() {
  runButton.disabled = true;
  downloadButton.disabled = true;
  clearButton.disabled = true;
  results.hidden = true;
  metrics.hidden = true;
  rows.replaceChildren();
  lastInventory = null;
  cancelled = false;
  const startedAt = new Date().toISOString();
  try {
    setStatus('Memverifikasi sesi Admin dan membaca daftar root collections…');
    const rootCollectionIds = [];
    let rootPage = await apiGet({ action: 'root-collections' });
    rootCollectionIds.push(...rootPage.collectionIds);
    let rootPageToken = rootPage.nextPageToken || '';
    while (rootPageToken) {
      rootPage = await apiGet({ action: 'root-collections', pageToken: rootPageToken });
      rootCollectionIds.push(...rootPage.collectionIds);
      rootPageToken = rootPage.nextPageToken || '';
      if (rootCollectionIds.length > 1000) throw new Error('Root collection melebihi batas 1.000. Scan dihentikan sebagai PARTIAL.');
    }
    rootCollectionIds.sort((a, b) => a.localeCompare(b));
    const rootCollections = [];
    const subcollections = [];
    const queue = [];
    const discoveredDocumentPaths = new Set();
    const discoveredSubcollectionPaths = new Set();
    const missingParentDocuments = new Set();
    let missingParentDocumentCount = 0;

    for (let i = 0; i < rootCollectionIds.length; i++) {
      const collectionId = rootCollectionIds[i];
      setStatus(`Membaca document path root: ${collectionId} (${i + 1}/${rootCollectionIds.length})…`);
      const [rootCount, docs] = await Promise.all([
        apiGet({ action: 'count', parentDocumentPath: '', collection: collectionId }),
        listDocuments('', collectionId)
      ]);
      let missingInRoot = 0;
      for (const doc of docs) {
        if (!discoveredDocumentPaths.has(doc.documentPath)) {
          discoveredDocumentPaths.add(doc.documentPath);
          queue.push(doc.documentPath);
        }
        if (!doc.exists) {
          missingParentDocumentCount++;
          missingInRoot++;
          missingParentDocuments.add(doc.documentPath);
        }
      }
      rootCollections.push({ collectionId, documentCount: rootCount.documentCount, documentPathsReturned: docs.length, missingParentDocumentCount: missingInRoot });
    }

    while (queue.length) {
      if (cancelled) throw new Error('Scan dibatalkan oleh pengguna. Hasil parsial tidak diekspor.');
      if (discoveredDocumentPaths.size > MAX_DOCUMENT_PATHS) throw new Error(`Batas ${MAX_DOCUMENT_PATHS} document path tercapai. Scan dihentikan sebagai PARTIAL.`);
      const batch = queue.splice(0, CHILDREN_BATCH_SIZE);
      setStatus(`Memeriksa subcollection pada ${discoveredDocumentPaths.size.toLocaleString('id-ID')} document path… Antrean ${queue.length.toLocaleString('id-ID')}.`);
      const childResult = await apiPost('children-batch', { documentPaths: batch });
      for (const parent of childResult.parents) {
        for (const collectionId of parent.collectionIds) {
          const collectionPath = `${parent.documentPath}/${collectionId}`;
          if (discoveredSubcollectionPaths.has(collectionPath)) continue;
          if (discoveredSubcollectionPaths.size >= MAX_SUBCOLLECTIONS) throw new Error(`Batas ${MAX_SUBCOLLECTIONS} subcollection tercapai. Scan dihentikan sebagai PARTIAL.`);
          discoveredSubcollectionPaths.add(collectionPath);
          const parentDocumentPath = parent.documentPath;
          const depth = depthOfCollectionPath(collectionPath);
          if (depth > MAX_DEPTH) throw new Error(`Kedalaman melebihi batas ${MAX_DEPTH}: ${collectionPath}. Scan dihentikan sebagai PARTIAL.`);
          setStatus(`Menghitung dan memetakan ${collectionPath}…`);
          const [countResult, docs] = await Promise.all([
            apiGet({ action: 'count', parentDocumentPath, collection: collectionId }),
            listDocuments(parentDocumentPath, collectionId)
          ]);
          let missingInThisCollection = 0;
          for (const doc of docs) {
            if (!doc.exists) {
              missingParentDocumentCount++;
              missingInThisCollection++;
              missingParentDocuments.add(doc.documentPath);
            }
            if (!discoveredDocumentPaths.has(doc.documentPath)) {
              discoveredDocumentPaths.add(doc.documentPath);
              queue.push(doc.documentPath);
            }
          }
          subcollections.push({
            collectionPath,
            parentDocumentPath,
            collectionId,
            documentCount: countResult.documentCount,
            documentPathsReturned: docs.length,
            missingParentDocumentCount: missingInThisCollection,
            depth
          });
        }
      }
    }

    subcollections.sort((a, b) => a.collectionPath.localeCompare(b.collectionPath));
    lastInventory = {
      package: 'KARTU STOCK Firestore Subcollection Inventory',
      version: '1.0.0',
      mode: 'READ_ONLY_HIERARCHY_INVENTORY',
      generatedAt: new Date().toISOString(),
      startedAt,
      projectId: rootPage.projectId,
      database: rootPage.database,
      status: 'COMPLETE',
      scope: 'Root collection names and document paths; recursive child collection paths and direct document counts; missing parent document paths with descendants. No document field values returned to browser/export.',
      rootCollections,
      rootCollectionIds,
      subcollections,
      missingParentDocuments: [...missingParentDocuments].sort((a, b) => a.localeCompare(b)),
      totals: {
        rootCollectionCount: rootCollectionIds.length,
        rootDocumentCount: rootCollections.reduce((sum, item) => sum + item.documentCount, 0),
        subcollectionCount: subcollections.length,
        subcollectionDocumentCount: subcollections.reduce((sum, item) => sum + item.documentCount, 0),
        documentPathsChecked: discoveredDocumentPaths.size,
        missingParentDocumentCount
      },
      limits: { maxDocumentPaths: MAX_DOCUMENT_PATHS, maxSubcollections: MAX_SUBCOLLECTIONS, maxDepth: MAX_DEPTH, maxChildrenBatchSize: CHILDREN_BATCH_SIZE },
      fieldsReturnedToBrowser: false,
      fieldsFetchedByServerAndDiscarded: true,
      writesPerformed: 0,
      deletesPerformed: 0,
      driveFilesDownloaded: 0,
      driveFilesDeleted: 0
    };
    await renderResult(lastInventory);
    downloadButton.disabled = false;
    setStatus(`Inventaris selesai. ${rootCollectionIds.length} root collections, ${subcollections.length} subcollections, ${discoveredDocumentPaths.size.toLocaleString('id-ID')} document paths. Writes 0; deletes 0; Drive changes 0.`, 'ok');
  } catch (error) {
    setStatus(`Inventaris gagal/tidak lengkap: ${error.message}. Tidak ada write/delete atau perubahan Google Drive.`, 'err');
    console.error('Subcollection inventory failed:', error.code || error.status || 'UNKNOWN');
  } finally {
    runButton.disabled = false;
    clearButton.disabled = false;
  }
}

function downloadInventory() {
  if (!lastInventory || lastInventory.status !== 'COMPLETE') return;
  const content = JSON.stringify(lastInventory, null, 2) + '\n';
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `KARTU_STOCK_Firestore_Subcollection_Inventory_${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function clearLocalResults() {
  lastInventory = null;
  rows.replaceChildren();
  results.hidden = true;
  metrics.hidden = true;
  downloadButton.disabled = true;
  setStatus('Hasil lokal dibersihkan. Tidak ada data Firestore yang diubah.');
}

runButton.addEventListener('click', runInventory);
downloadButton.addEventListener('click', downloadInventory);
clearButton.addEventListener('click', clearLocalResults);

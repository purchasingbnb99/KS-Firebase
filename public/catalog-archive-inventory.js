'use strict';

const runButton = document.getElementById('run');
const downloadButton = document.getElementById('download');
const statusBox = document.getElementById('status');
const results = document.getElementById('results');
const rows = document.getElementById('rows');
const total = document.getElementById('total');
const scopeNote = document.getElementById('scopeNote');
let lastInventory = null;

function setStatus(message, type = '') {
  statusBox.textContent = message;
  statusBox.className = `status${type ? ` ${type}` : ''}`;
}

async function apiGet(params) {
  const url = new URL('/api/catalog-archive-inventory', window.location.origin);
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
  const response = await fetch(url.toString(), {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { Accept: 'application/json' }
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

function renderInventory(inventory) {
  rows.replaceChildren();
  for (const item of inventory.collections) {
    const tr = document.createElement('tr');
    const name = document.createElement('td');
    const count = document.createElement('td');
    name.textContent = item.collectionId;
    count.textContent = new Intl.NumberFormat('id-ID').format(item.documentCount);
    tr.append(name, count);
    rows.append(tr);
  }
  total.textContent = `${inventory.collections.length} koleksi`;
  scopeNote.textContent = `Selesai ${inventory.generatedAt}. Root collections saja; subcollections belum dipindai. Field dokumen tidak dikirim ke browser. Writes ${inventory.writesPerformed}; deletes ${inventory.deletesPerformed}; Google Drive changes ${inventory.driveFilesDownloaded + inventory.driveFilesDeleted}.`;
  results.hidden = false;
}

async function runInventory() {
  runButton.disabled = true;
  downloadButton.disabled = true;
  rows.replaceChildren();
  results.hidden = true;
  lastInventory = null;
  try {
    setStatus('Memverifikasi sesi Admin dan menemukan nama root collections…');
    const first = await apiGet({ action: 'collections' });
    const collectionIds = [...first.collectionIds];
    let token = first.nextPageToken;
    while (token) {
      const page = await apiGet({ action: 'collections', pageToken: token });
      collectionIds.push(...page.collectionIds);
      token = page.nextPageToken;
      if (collectionIds.length > 1000) throw new Error('Jumlah root collections melewati batas inventaris 1000. Hentikan dan review manual.');
    }
    collectionIds.sort((a, b) => a.localeCompare(b));
    const collectionResults = [];
    for (let i = 0; i < collectionIds.length; i++) {
      const collectionId = collectionIds[i];
      setStatus(`Menghitung jumlah dokumen: ${collectionId} (${i + 1}/${collectionIds.length})…`);
      const count = await apiGet({ action: 'count', collection: collectionId });
      collectionResults.push({ collectionId, documentCount: count.documentCount, documentFieldsReturned: false });
    }
    lastInventory = {
      package: 'KARTU STOCK Firestore Root Collection Inventory',
      version: '1.0.0',
      mode: 'READ_ONLY_INVENTORY_ONLY',
      generatedAt: new Date().toISOString(),
      projectId: first.projectId,
      database: first.database,
      scope: 'Root collection names and aggregate document counts only; no document fields and no subcollections.',
      collections: collectionResults,
      totals: {
        rootCollectionCount: collectionResults.length,
        rootDocumentCount: collectionResults.reduce((sum, item) => sum + item.documentCount, 0)
      },
      writesPerformed: 0,
      deletesPerformed: 0,
      driveFilesDownloaded: 0,
      driveFilesDeleted: 0
    };
    renderInventory(lastInventory);
    downloadButton.disabled = false;
    setStatus(`Inventaris selesai. ${collectionResults.length} root collections; ${lastInventory.totals.rootDocumentCount} dokumen (jumlah agregat). Tidak ada field dokumen yang diekspor. Writes 0; deletes 0; Drive changes 0.`, 'ok');
  } catch (error) {
    setStatus(`Inventaris gagal: ${error.message}. Tidak ada write/delete atau perubahan Google Drive.`, 'err');
    console.error('Archive inventory failed:', error.code || error.status || 'UNKNOWN');
  } finally {
    runButton.disabled = false;
  }
}

function downloadInventory() {
  if (!lastInventory) return;
  const content = JSON.stringify(lastInventory, null, 2) + '\n';
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `KARTU_STOCK_Firestore_Root_Collection_Inventory_${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

runButton.addEventListener('click', runInventory);
downloadButton.addEventListener('click', downloadInventory);

const API = '/api/catalog-full-raw-backup';
const COLLECTIONS = ['mutations', 'products', 'requests', 'warehouses'];
const EXPECTED = { mutations: 104, products: 148, requests: 76, warehouses: 2 };
const MAX_TOTAL_RAW_BYTES = 80 * 1024 * 1024;
const MAX_CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_PAGES_PER_COLLECTION = 1000;
const encoder = new TextEncoder();
const $ = (id) => document.getElementById(id);

function setStatus(message, kind = '') {
  const el = $('status');
  el.textContent = message;
  el.className = kind;
}
function setProgress(percent) { $('bar').style.width = `${Math.max(0, Math.min(100, percent))}%`; }
function formatBytes(value) {
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(2)} MB`;
}
async function apiPost(payload) {
  const response = await fetch(API, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(payload)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok !== true || body.readOnly !== true) {
    const error = new Error(body.error || `Backup API gagal (${response.status}).`);
    error.code = body.code || 'BACKUP_API_FAILED';
    throw error;
  }
  if (body.writesPerformed !== 0 || body.deletesPerformed !== 0 || body.driveFilesDownloaded !== 0 || body.driveFilesDeleted !== 0) {
    throw new Error('Pemeriksaan read-only gagal. Proses dihentikan.');
  }
  return body;
}
function getDocumentName(document) {
  const name = String(document?.name || '');
  if (!name.startsWith('projects/kartustock-8c988/databases/(default)/documents/')) throw new Error('Document name di luar project/database yang diizinkan.');
  return name;
}
async function collectCollection(collectionId, readTime, expectedCount, state) {
  const documents = [];
  const names = new Set();
  let pageToken = '';
  let pages = 0;
  while (true) {
    pages += 1;
    if (pages > MAX_PAGES_PER_COLLECTION) throw new Error(`Batas halaman koleksi ${collectionId} terlampaui.`);
    const page = await apiPost({ action: 'page', collectionId, pageToken, readTime });
    if (page.collectionId !== collectionId || page.snapshotReadTime !== readTime) throw new Error(`Snapshot readTime berubah pada koleksi ${collectionId}.`);
    const pageDocs = Array.isArray(page.rawDocuments) ? page.rawDocuments : [];
    for (const document of pageDocs) {
      const name = getDocumentName(document);
      const prefix = `projects/kartustock-8c988/databases/(default)/documents/${collectionId}/`;
      const id = name.slice(prefix.length);
      if (!name.startsWith(prefix) || !id || id.includes('/')) throw new Error(`Dokumen tidak berada pada root collection ${collectionId}.`);
      if (names.has(name)) throw new Error(`Document path ganda ditemukan pada ${collectionId}.`);
      names.add(name);
      const bytes = encoder.encode(JSON.stringify(document)).byteLength;
      state.totalRawBytes += bytes;
      if (state.totalRawBytes > MAX_TOTAL_RAW_BYTES) throw new Error('Ukuran raw backup melebihi batas aman browser 80 MB. Tidak ada ZIP parsial yang dibuat. Gunakan metode export resmi/terpisah untuk dataset besar.');
      documents.push(document);
    }
    state.totalPages += 1;
    setStatus(`Membaca ${collectionId}: ${documents.length}/${expectedCount} dokumen · ${pages} halaman · ${formatBytes(state.totalRawBytes)} raw data.\nSemua halaman dipatok ke readTime ${readTime}. Firestore writes=0; deletes=0; Drive changes=0.`);
    const next = String(page.nextPageToken || '');
    if (!next) break;
    if (next === pageToken) throw new Error(`Page token tidak bergerak pada koleksi ${collectionId}.`);
    pageToken = next;
  }
  if (documents.length !== expectedCount) throw new Error(`Jumlah ${collectionId} tidak cocok: baseline ${expectedCount}, diekspor ${documents.length}.`);
  return { documents, pages };
}
function makeChunkFiles(collectionId, documents, readTime) {
  const files = {};
  const paths = [];
  let chunk = [];
  let chunkBytes = 0;
  let chunkNumber = 1;
  const flush = () => {
    if (!chunk.length) return;
    const fileName = `raw/${collectionId}-${String(chunkNumber).padStart(3, '0')}.json`;
    files[fileName] = JSON.stringify({
      format: 'FIRESTORE_REST_DOCUMENTS_RAW',
      projectId: 'kartustock-8c988',
      database: '(default)',
      collectionId,
      snapshotReadTime: readTime,
      documentCount: chunk.length,
      documents: chunk
    }, null, 2) + '\n';
    paths.push(fileName);
    chunkNumber += 1;
    chunk = [];
    chunkBytes = 0;
  };
  for (const document of documents) {
    const text = JSON.stringify(document);
    const size = encoder.encode(text).byteLength + 1;
    if (size > MAX_CHUNK_BYTES) throw new Error(`Satu dokumen ${collectionId} terlalu besar untuk chunk backup.`);
    if (chunk.length && chunkBytes + size > MAX_CHUNK_BYTES) flush();
    chunk.push(document);
    chunkBytes += size;
  }
  flush();
  return { files, paths };
}
function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let j = 0; j < 8; j++) crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1));
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
function push16(out, value) { out.push(value & 255, (value >>> 8) & 255); }
function push32(out, value) { out.push(value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255); }
export function buildStoredZip(files) {
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | (Math.floor(now.getSeconds() / 2) & 31);
  const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
  for (const [name, content] of Object.entries(files)) {
    const fileName = encoder.encode(name);
    const data = content instanceof Uint8Array ? content : encoder.encode(String(content));
    if (data.byteLength > 5 * 1024 * 1024) throw new Error(`Ukuran file ZIP ${name} melebihi 5 MB per chunk.`);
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
  const centralSize = centralParts.reduce((sum, item) => sum + item.length, 0);
  const end = [];
  push32(end, 0x06054b50); push16(end, 0); push16(end, 0); push16(end, centralParts.length); push16(end, centralParts.length); push32(end, centralSize); push32(end, localOffset); push16(end, 0);
  if (localOffset + centralSize + end.length > 100 * 1024 * 1024) throw new Error('Ukuran ZIP melewati batas 100 MB.');
  const output = new Uint8Array(localOffset + centralSize + end.length);
  let offset = 0;
  for (const part of localParts) { output.set(part, offset); offset += part.length; }
  for (const part of centralParts) { output.set(part, offset); offset += part.length; }
  output.set(new Uint8Array(end), offset);
  return output;
}
async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return Array.from(new Uint8Array(digest)).map(value => value.toString(16).padStart(2, '0')).join('');
}
function renderRows(rows) {
  $('results').innerHTML = '';
  for (const row of rows) {
    const tr = document.createElement('tr');
    for (const value of [row.collectionId, row.expected, row.actual, row.chunks, row.status]) {
      const td = document.createElement('td');
      td.textContent = String(value);
      tr.appendChild(td);
    }
    $('results').appendChild(tr);
  }
}
function clearLocal() {
  setProgress(0);
  $('results').innerHTML = '<tr><td colspan="5" class="small">Belum ada hasil.</td></tr>';
  setStatus('Hasil lokal dibersihkan. Tidak ada data Firestore yang diubah.');
}

async function runBackup() {
  if (!$('confirmSensitive').checked) {
    setStatus('Centang konfirmasi pengamanan arsip sebelum melanjutkan.', 'error');
    return;
  }
  const startBtn = $('startBtn');
  startBtn.disabled = true;
  $('clearBtn').disabled = true;
  setProgress(1);
  $('results').innerHTML = '<tr><td colspan="5" class="small">Memulai snapshot…</td></tr>';
  const state = { totalRawBytes: 0, totalPages: 0 };
  try {
    setStatus('Memverifikasi sesi Admin, root collection, dan jumlah dokumen pada satu titik waktu…');
    const snapshot = await apiPost({ action: 'start' });
    const readTime = snapshot.snapshotReadTime;
    const expectedTotal = snapshot.totalExpectedDocuments;
    if (snapshot.projectId !== 'kartustock-8c988' || snapshot.database !== '(default)' || snapshot.snapshotConsistency !== 'ALL_COLLECTIONS_PINNED_TO_ONE_FIRESTORE_READ_TIME') throw new Error('Identitas project/database atau konsistensi snapshot tidak cocok.');
    const counts = Object.fromEntries(snapshot.collections.map(item => [item.collectionId, item.expectedDocumentCount]));
    for (const id of COLLECTIONS) if (counts[id] !== EXPECTED[id]) throw new Error(`Baseline ${id} berubah. Ekspor dibatalkan.`);
    const allDocs = {};
    const summaryRows = [];

    for (let index = 0; index < COLLECTIONS.length; index++) {
      const collectionId = COLLECTIONS[index];
      setStatus(`Mengambil data mentah koleksi ${collectionId}…\nSnapshot: ${readTime}\nJangan tutup tab sampai ZIP selesai dibuat.`);
      const result = await collectCollection(collectionId, readTime, EXPECTED[collectionId], state);
      allDocs[collectionId] = result.documents;
      summaryRows.push({ collectionId, expected: EXPECTED[collectionId], actual: result.documents.length, chunks: 0, status: 'COMPLETE' });
      setProgress(5 + ((index + 1) / COLLECTIONS.length) * 75);
    }

    const actualTotal = COLLECTIONS.reduce((sum, id) => sum + allDocs[id].length, 0);
    if (actualTotal !== expectedTotal || actualTotal !== 330) throw new Error(`Total dokumen tidak cocok: ${actualTotal}/${expectedTotal}.`);

    const files = {};
    const collectionManifest = [];
    for (const id of COLLECTIONS) {
      const chunkResult = makeChunkFiles(id, allDocs[id], readTime);
      Object.assign(files, chunkResult.files);
      const summaryRow = summaryRows.find(row => row.collectionId === id);
      if (summaryRow) summaryRow.chunks = chunkResult.paths.length;
      collectionManifest.push({ collectionId: id, expectedDocumentCount: EXPECTED[id], exportedDocumentCount: allDocs[id].length, rawFiles: chunkResult.paths });
    }

    const manifest = {
      package: 'KARTU STOCK Full Raw Firestore Documents Backup',
      version: '1.0.0',
      status: 'COMPLETE',
      exportType: 'CUSTOM_LOGICAL_RAW_JSON_ARCHIVE_NOT_NATIVE_FIRESTORE_MANAGED_EXPORT',
      generatedAt: new Date().toISOString(),
      snapshotReadTime: readTime,
      snapshotConsistency: 'All collections and paginated documents use the same Firestore readTime.',
      projectId: 'kartustock-8c988',
      database: '(default)',
      rootCollectionCount: 4,
      totalDocumentCount: actualTotal,
      collections: collectionManifest,
      subcollections: { inventoryStatus: 'COMPLETE', discoveredCount: 0, exportedCount: 0 },
      sourceInventories: {
        rootInventory: '2026-12-02T07:01:49.658Z',
        subcollectionInventory: '2026-12-02T11:05:58.203Z'
      },
      excluded: [
        'Firestore Security Rules and composite indexes',
        'Firebase Authentication users and providers',
        'Cloud Storage objects and bytes',
        'Google Drive photo files/bytes (only Firestore references inside documents are preserved)',
        'Vercel project settings and environment variables',
        'Firebase project settings and IAM configuration'
      ],
      limitations: [
        'This is a custom JSON archive of Firestore REST typed documents, not a native Firestore managed-export artifact.',
        'Restore requires a separately reviewed restore tool and must first be tested against a separate Emulator/project.',
        'All documents include sensitive business data. Keep the ZIP private.',
        'The archive is complete for the four mapped root collections at snapshotReadTime; it is not a complete backup of the entire Firebase/Vercel/Google Drive environment.'
      ],
      writesPerformed: 0,
      deletesPerformed: 0,
      driveFilesDownloaded: 0,
      driveFilesDeleted: 0
    };
    files['manifest.json'] = JSON.stringify(manifest, null, 2) + '\n';
    files['VALIDATION-REPORT.json'] = JSON.stringify({
      status: 'COMPLETE', projectId: 'kartustock-8c988', database: '(default)', snapshotReadTime: readTime,
      expectedTotalDocuments: expectedTotal, exportedTotalDocuments: actualTotal,
      duplicatesDetected: 0, missingDocuments: 0, unexpectedDocuments: 0,
      collections: summaryRows,
      rawBytesEstimated: state.totalRawBytes, pagesRead: state.totalPages,
      snapshotConsistency: true, writesPerformed: 0, deletesPerformed: 0, driveFilesDownloaded: 0, driveFilesDeleted: 0
    }, null, 2) + '\n';
    files['RESTORE-NOTES.txt'] = [
      'KARTU STOCK — Full Raw Firestore Backup V1.0.0',
      '',
      'Archive type: custom JSON containing Firestore REST Document resources with typed `fields` values, `name`, `createTime`, and `updateTime`.',
      'This ZIP is NOT a native Firestore managed-export artifact and cannot be imported directly using Firebase Console Import/Export.',
      'Do not restore into Production. A separately developed restore utility must be tested against Firestore Emulator or a separate Firebase project first.',
      'Preserve each document path and Firestore REST typed value. Do not convert timestamps, integer strings, bytes, references, arrays, maps, geo points, or null values during archive/restore.',
      'This archive includes sensitive catalog, supplier, request, and stock-mutation information. Keep it in a private, access-controlled location.',
      'The archive excludes Firestore Rules/indexes, Auth users, Cloud Storage objects, Google Drive bytes, Vercel settings/environment variables, and project IAM configuration.',
      'No Firestore writes/deletes or Google Drive file changes were performed by the exporter.'
    ].join('\n') + '\n';

    const checksums = [];
    for (const [name, content] of Object.entries(files)) checksums.push(`${await sha256Hex(content)}  ${name}`);
    files['SHA256SUMS.txt'] = checksums.join('\n') + '\n';
    setProgress(90);
    setStatus('Menghitung SHA-256 dan membangun ZIP. Data hanya berada dalam memori browser hingga file diunduh…');
    const zipBytes = buildStoredZip(files);
    const blob = new Blob([zipBytes], { type: 'application/zip' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    link.href = url;
    link.download = `KARTU_STOCK_Firestore_FULL_RAW_BACKUP_${stamp}.zip`;
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    renderRows(summaryRows);
    setProgress(100);
    setStatus(`BACKUP ZIP BERHASIL DIBUAT.\nSnapshot readTime: ${readTime}\nDokumen: ${actualTotal}/330\nRaw data: ${formatBytes(state.totalRawBytes)}\nZIP: ${formatBytes(zipBytes.byteLength)}\nSHA256SUMS.txt: dibuat untuk semua file di dalam arsip.\nFirestore writes=0; deletes=0; Google Drive changes=0.\nSimpan ZIP secara privat. Jangan jalankan reset.`, 'ok');
    // Release document payloads from page memory after creating the download.
    for (const id of COLLECTIONS) allDocs[id].length = 0;
  } catch (error) {
    setProgress(0);
    setStatus(`BACKUP DIBATALKAN / GAGAL: ${error.message}\nTidak ada ZIP parsial yang diunduh. Periksa kondisi dan mulai ulang dari snapshot baru.`, 'error');
  } finally {
    startBtn.disabled = false;
    $('clearBtn').disabled = false;
  }
}

$('startBtn').addEventListener('click', runBackup);
$('clearBtn').addEventListener('click', clearLocal);

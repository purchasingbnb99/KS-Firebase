(() => {
  'use strict';
  const API = '/api/catalog-reset-products';
  const CONFIRMATION = 'RESET-KATALOG-IMPORT-52';
  let previewToken = '';
  let previewTimer = null;
  const byId = (id) => document.getElementById(id);
  const setText = (id, value) => { const el = byId(id); if (el) el.textContent = String(value ?? ''); };
  const setStatus = (id, message, type = '') => {
    const el = byId(id);
    if (!el) return;
    el.textContent = message;
    el.className = `status ${type}`.trim();
  };
  const setBusy = (button, busy, label) => {
    if (!button) return;
    if (busy) {
      button.dataset.originalText = button.textContent;
      button.disabled = true;
      button.textContent = label;
    } else {
      button.disabled = false;
      if (button.dataset.originalText) button.textContent = button.dataset.originalText;
    }
  };

  async function getJson(url, options) {
    const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store', ...options });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload.error || `HTTP ${response.status}`);
      error.status = response.status;
      error.code = payload.code || '';
      throw error;
    }
    return payload;
  }

  async function verifyAdminSession() {
    try {
      const session = await getJson('/api/session', { method: 'GET' });
      if (session.authenticated === true && session.role === 'admin') {
        byId('access-card').classList.add('hidden');
        byId('reset-app').classList.remove('hidden');
        return;
      }
      setStatus('access-status', 'Akses ditolak. Login Admin melalui aplikasi KARTU STOCK terlebih dahulu.', 'danger');
    } catch (_) {
      setStatus('access-status', 'Sesi Admin server tidak dapat diverifikasi. Buka aplikasi utama dan login Admin.', 'danger');
    }
  }

  function clearPreview() {
    previewToken = '';
    if (previewTimer) clearTimeout(previewTimer);
    previewTimer = null;
    byId('candidate-section').classList.add('hidden');
    byId('candidate-body').replaceChildren();
    byId('confirmation').value = '';
    byId('confirmation').disabled = true;
    byId('execute-button').disabled = true;
    setText('candidate-count', '');
    setText('preview-summary', '');
    setStatus('preview-status', 'Preview dibersihkan. Jalankan Preview kembali sebelum reset.');
  }

  function showCandidates(items) {
    const body = byId('candidate-body');
    body.replaceChildren();
    items.forEach((item, index) => {
      const row = document.createElement('tr');
      for (const value of [index + 1, item.sku, item.name, item.id]) {
        const cell = document.createElement('td');
        cell.textContent = String(value ?? '');
        row.appendChild(cell);
      }
      body.appendChild(row);
    });
    setText('candidate-count', `${items.length} dokumen`);
    byId('candidate-section').classList.remove('hidden');
  }

  async function runPreview() {
    const button = byId('preview-button');
    setBusy(button, true, 'Memeriksa Firestore…');
    clearPreview();
    setStatus('preview-status', 'Memeriksa snapshot Firestore Production secara read-only…');
    try {
      const result = await getJson(API, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'preview' })
      });
      if (result.action !== 'preview' || result.candidates?.length !== 52 || !result.previewToken) {
        throw new Error('Respons Preview tidak sesuai dengan target 52 produk. Reset dinonaktifkan.');
      }
      previewToken = result.previewToken;
      showCandidates(result.candidates);
      setText('preview-summary', `Snapshot ${result.snapshotReadTime}`);
      setStatus('preview-status', `PREVIEW LULUS. Produk: ${result.counts.products}; Import: ${result.counts.importProducts}; Lokal: ${result.counts.lokalProducts}; Request: ${result.counts.requests}; Mutasi: ${result.counts.mutations}; Warehouse: ${result.counts.warehouses}.`, 'success');
      byId('confirmation').disabled = false;
      previewTimer = setTimeout(() => {
        previewToken = '';
        byId('execute-button').disabled = true;
        byId('confirmation').disabled = true;
        setStatus('preview-status', 'Preview kedaluwarsa. Jalankan Preview kembali sebelum reset.', 'danger');
      }, 15 * 60 * 1000);
    } catch (error) {
      clearPreview();
      setStatus('preview-status', `${error.message}${error.status === 401 || error.status === 403 ? ' Login Admin kembali melalui aplikasi utama.' : ''}`, 'danger');
    } finally {
      setBusy(button, false);
      byId('execute-button').disabled = !previewToken || byId('confirmation').value !== CONFIRMATION;
    }
  }

  async function executeReset() {
    if (!previewToken) return;
    if (byId('confirmation').value !== CONFIRMATION) {
      setStatus('execute-status', `Kode konfirmasi harus tepat: ${CONFIRMATION}`, 'danger');
      return;
    }
    const approved = window.confirm('Konfirmasi akhir: arsipkan dan keluarkan hanya 52 produk Import dari katalog aktif? 96 produk Lokal, semua request, semua mutasi, 2 warehouse, dan Google Drive harus tetap utuh.');
    if (!approved) return;

    const button = byId('execute-button');
    const tokenForThisRun = previewToken;
    previewToken = '';
    setBusy(button, true, 'Menjalankan transaksi atomik…');
    byId('confirmation').disabled = true;
    byId('preview-button').disabled = true;
    setStatus('execute-status', 'Server memeriksa ulang seluruh data, mengarsipkan 52 dokumen, lalu menghapus dokumen aktif dalam satu transaksi Firestore…');
    try {
      const result = await getJson(API, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'execute', previewToken: tokenForThisRun, confirmation: CONFIRMATION })
      });
      if (result.status === 'RESET_SUCCESS' || result.status === 'RESET_SUCCESS_CONFIRMED_AFTER_CONNECTION_RETRY') {
        setStatus('execute-status', `${result.status}\nBatch: ${result.batchId}\nProduk diarsipkan: ${result.archivedProducts}\nProduk dikeluarkan dari katalog aktif: ${result.deletedProducts}\nVerifikasi akhir: ${JSON.stringify(result.postCheck || {}, null, 2)}\n\nReset berhasil. Jangan jalankan ulang.`, 'success');
      } else {
        setStatus('execute-status', `${result.status || 'RESET_REVIEW'}\n${result.message || 'Reset sudah diproses dan membutuhkan pemeriksaan akhir.'}\n${JSON.stringify(result.postCheck || {}, null, 2)}\n\nJangan jalankan ulang sebelum status arsip dan katalog diperiksa.`, 'danger');
      }
    } catch (error) {
      setStatus('execute-status', `RESET BELUM DAPAT DIPASTIKAN: ${error.message}\nJangan jalankan ulang. Periksa Vercel logs dan koleksi catalogResetArchiveProducts terlebih dahulu.`, 'danger');
    } finally {
      setBusy(button, false);
      button.disabled = true;
      byId('preview-button').disabled = false;
      byId('confirmation').value = '';
      if (previewTimer) clearTimeout(previewTimer);
      previewTimer = null;
    }
  }

  byId('preview-button').addEventListener('click', runPreview);
  byId('execute-button').addEventListener('click', executeReset);
  byId('clear-button').addEventListener('click', () => {
    clearPreview();
    setStatus('execute-status', 'Belum ada operasi reset.');
  });
  byId('confirmation').addEventListener('input', () => {
    byId('execute-button').disabled = !previewToken || byId('confirmation').value !== CONFIRMATION;
  });
  verifyAdminSession();
})();

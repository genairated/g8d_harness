// SPEC-barcode-teleprompter.md §2/§3 — 條碼產生器 view（BT1）。
// 左清單右內容（照文件管理頁骨架，D8）；右側：格式／每列張數＋「值清單」＋「條碼圖」。
// 資料存在工作區 .harness/barcodes/（見 portal/barcodes.js）；純函式（CODE39 編碼、QR、驗證、CSV）在 ./barcode-encode.js。
import { C39_HINT, validateValue, code39Svg, qrSvg, toCsv } from './barcode-encode.js';

export const meta = { route: '/app/barcodes', title: '條碼產生器', icon: 'barcode', menuGroup: 'barcodes' };

const MAX_ITEMS = 1000;       // 沿用原系統 BR-AUX-VAL-01
const SAVE_DELAY = 600;
const COPIED_MS = 1500;       // D9：「已複製 ✓」顯示時間

let container = null;
let qrLib = null, qrLoading = null;
const S = {
  list: [], q: '', sort: 'created-desc',
  id: null,            // 目前選中的條碼集 id
  set: null,           // 目前條碼集全文（null＝沒選或讀不到）
  loadError: false,    // 選中的條碼集檔案讀不到（壞檔／被刪）
  saveState: 'idle',   // idle | pending | saving | error
};
let pendingPatch = null, saveTimer = null, saving = Promise.resolve(), loadSeq = 0;
const copyTimers = new WeakMap();

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));   // 要能安全放進屬性值，不用 window.escapeHtml（它不跳脫引號）
const toast = (m, t) => { if (typeof window.showToast === 'function') window.showToast(m, t); };
const $ = (sel) => container && container.querySelector(sel);
const newItemId = () => 'it_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const fmtLabel = (f) => (f === 'QR' ? 'QR Code' : 'CODE39');

function fmtTime(iso) {   // YYYY-MM-DD HH:mm（本地時間，D1）
  const d = new Date(iso); if (isNaN(d)) return '';
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

async function ensureQr() {
  if (qrLib) return qrLib;
  if (!qrLoading) qrLoading = import('/vendor/qrcode-generator.mjs').then(m => { qrLib = m.default || m.qrcode; return qrLib; }).catch(e => { qrLoading = null; throw e; });
  return qrLoading;
}

// ── 後端 ─────────────────────────────────────────────────────────────────────
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) { const e = new Error(method + ' ' + url + ' → ' + r.status); e.status = r.status; throw e; }
  return r.json();
}
async function loadList() {
  try { S.list = await api('GET', '/api/barcodes'); } catch (e) { S.list = []; toast('讀取條碼集清單失敗', 'error'); }
  renderList();
}
async function selectSet(id) {
  await flushSave();
  S.id = id; S.set = null; S.loadError = false;
  const seq = ++loadSeq;
  renderList(); renderRight();
  if (!id) return;
  try { const s = await api('GET', '/api/barcodes/' + encodeURIComponent(id)); if (seq !== loadSeq) return; S.set = s; }
  catch (e) { if (seq !== loadSeq) return; S.loadError = true; }
  renderRight();
}

// 儲存：變更先合併進 pendingPatch、延遲送出；同一時間只有一個 PUT 在跑（伺服器端另有同檔排隊）。
function queueSave(patch) {
  if (!S.set) return;
  pendingPatch = Object.assign(pendingPatch || {}, patch);
  S.saveState = 'pending'; paintSaveState();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { flushSave(); }, SAVE_DELAY);
}
function flushSave() {
  clearTimeout(saveTimer); saveTimer = null;
  if (!pendingPatch || !S.set) return saving;
  const patch = pendingPatch, id = S.set.id; pendingPatch = null;
  S.saveState = 'saving'; paintSaveState();
  saving = saving.then(async () => {
    try {
      const r = await api('PUT', '/api/barcodes/' + encodeURIComponent(id), patch);
      const row = S.list.find(x => x.id === id);
      if (row) { row.title = r.title; row.updatedAt = r.updatedAt; row.format = r.format; row.count = r.items.length; }
      if (!pendingPatch) S.saveState = 'idle';
      if ('title' in patch) renderList();
    } catch (e) { S.saveState = 'error'; toast('儲存失敗，請稍後再試', 'error'); }
    paintSaveState();
  });
  return saving;
}
function paintSaveState() {
  const el = $('#bc-save'); if (!el) return;
  const m = { idle: ['已儲存', ''], pending: ['編輯中…', ''], saving: ['儲存中…', ''], error: ['儲存失敗', 'text-red-600 dark:text-red-400'] }[S.saveState];
  el.textContent = m[0];
  el.className = 'bc-muted text-xs ' + m[1];
}

// ── 左欄 ─────────────────────────────────────────────────────────────────────
function visibleList() {
  const q = S.q.trim().toLowerCase();
  let a = S.list.filter(x => !q || String(x.title || '').toLowerCase().includes(q));
  const by = S.sort;
  a = a.slice().sort((x, y) => by === 'title'
    ? String(x.title).localeCompare(String(y.title), 'zh-Hant')
    : (String(x.createdAt).localeCompare(String(y.createdAt)) || String(x.id).localeCompare(String(y.id))) * (by === 'created-asc' ? 1 : -1));
  return a;
}
function renderList() {
  const box = $('#bc-list'); if (!box) return;
  const a = visibleList();
  if (!a.length) {
    box.innerHTML = '<div class="px-4 py-8 text-center text-sm bc-muted">' + (S.list.length ? '沒有符合的條碼集' : '還沒有條碼集<br>按下方「＋ 新增條碼集」開始') + '</div>';
    return;
  }
  box.innerHTML = a.map(x => '<button type="button" class="bc-li' + (x.id === S.id ? ' on' : '') + '" data-id="' + esc(x.id) + '"' + (x.id === S.id ? ' aria-current="true"' : '') + '>'
    + '<span class="bc-li-t">' + esc(x.title || '（未命名）') + '</span><span class="bc-li-d">' + esc(fmtTime(x.createdAt)) + '</span></button>').join('');
}

// ── 右側 ─────────────────────────────────────────────────────────────────────
const ICON = {
  pencil: '<i data-lucide="pencil" class="h-3.5 w-3.5"></i>',
  alert: '<i data-lucide="circle-alert" class="h-4 w-4 flex-shrink-0"></i>',
};
function refreshIcons() { if (typeof lucide !== 'undefined') lucide.createIcons(); }

function renderRight() {
  const box = $('#bc-right'); if (!box) return;
  if (!S.id) {
    box.innerHTML = '<div class="flex-1 flex items-center justify-center p-8 text-center text-sm bc-muted">從左邊選一個條碼集，或按「＋ 新增條碼集」</div>';
    return;
  }
  if (S.loadError) {
    box.innerHTML = '<div class="flex-1 flex flex-col items-center justify-center gap-3 p-8 text-center">'
      + '<div class="flex items-center gap-2 text-sm bc-danger">' + ICON.alert + '這個條碼集的檔案讀不到（可能已損壞或被刪除）</div>'
      + '<button type="button" id="bc-del" class="bc-btn bc-btn-danger">刪除這筆…</button></div>';
    refreshIcons(); return;
  }
  if (!S.set) { box.innerHTML = '<div class="flex-1 flex items-center justify-center text-sm bc-muted">載入中…</div>'; return; }
  const s = S.set;
  box.innerHTML =
    '<div class="bc-head">'
    + '<div class="flex items-start justify-between gap-3 flex-wrap">'
    +   '<div class="flex-1" style="min-width:min(100%,240px)"><div id="bc-title-wrap"></div>'
    +   '<div class="text-xs bc-muted mt-0.5">建立時間 ' + esc(fmtTime(s.createdAt)) + '　<span id="bc-count">' + s.items.length + ' 筆條碼</span>　<span id="bc-save" class="bc-muted text-xs">已儲存</span></div></div>'
    +   '<div class="flex items-center gap-2 flex-wrap">'
    +     '<button type="button" id="bc-csv" class="bc-btn"><i data-lucide="download" class="h-4 w-4"></i>匯出 CSV</button>'
    +     '<button type="button" id="bc-del" class="bc-btn bc-btn-danger"><i data-lucide="trash-2" class="h-4 w-4"></i>刪除…</button>'
    +     '<span class="bc-vsep" aria-hidden="true"></span>'
    +     '<button type="button" id="bc-print" class="bc-btn bc-btn-primary"><i data-lucide="printer" class="h-4 w-4"></i>列印</button>'
    +   '</div></div>'
    + '<div class="flex items-center gap-x-5 gap-y-2 flex-wrap mt-3">'
    +   '<div class="flex items-center gap-2"><span class="bc-lbl">條碼格式</span><div class="bc-seg" role="group" aria-label="條碼格式" id="bc-fmt"></div></div>'
    +   '<div class="flex items-center gap-2"><span class="bc-lbl">每列張數</span><div class="bc-seg" role="group" aria-label="每列張數" id="bc-per"></div></div>'
    + '</div></div>'
    + '<div class="bc-body">'
    +   '<div class="bc-vals"><div class="bc-vals-h"><span class="bc-lbl">條碼值</span>'
    +     '<div class="flex items-center gap-2"><button type="button" id="bc-batch" class="bc-btn bc-btn-sm"><i data-lucide="clipboard-paste" class="h-3.5 w-3.5"></i>批次貼上</button>'
    +     '<button type="button" id="bc-add" class="bc-btn bc-btn-sm"><i data-lucide="plus" class="h-3.5 w-3.5"></i>新增一列</button></div></div>'
    +     '<div id="bc-rows" class="bc-rows"></div></div>'
    +   '<div class="bc-art-wrap"><div id="bc-art" class="bc-grid"></div></div>'
    + '</div>';
  renderTitle(); renderSegs(); renderRows(); renderArt();
  refreshIcons();
}

function renderTitle(editing) {
  const wrap = $('#bc-title-wrap'); if (!wrap || !S.set) return;
  if (!editing) {
    wrap.innerHTML = '<button type="button" id="bc-title" class="bc-title" title="點一下改名">' + esc(S.set.title) + '<span class="bc-title-ic">' + ICON.pencil + '</span></button>';
    refreshIcons(); return;
  }
  wrap.innerHTML = '<input id="bc-title-in" class="bc-title-in" maxlength="200" aria-label="條碼集名稱" value="' + esc(S.set.title) + '">';
  const inp = $('#bc-title-in'); inp.focus(); inp.select();
  let done = false;
  const commit = (save) => {
    if (done) return; done = true;
    const v = inp.value.trim();
    if (save && v && v !== S.set.title) { S.set.title = v; queueSave({ title: v }); const row = S.list.find(x => x.id === S.id); if (row) row.title = v; renderList(); }
    renderTitle();
  };
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commit(true); } else if (e.key === 'Escape') { e.preventDefault(); commit(false); } });
  inp.addEventListener('blur', () => commit(true));
}

function renderSegs() {
  const s = S.set; if (!s) return;
  $('#bc-fmt').innerHTML = ['CODE39', 'QR'].map(f => '<button type="button" data-fmt="' + f + '" aria-pressed="' + (s.format === f) + '">' + fmtLabel(f) + '</button>').join('');
  $('#bc-per').innerHTML = [2, 3, 4, 5, 6].map(n => '<button type="button" data-per="' + n + '" aria-pressed="' + (s.layout.perRow === n) + '">' + n + '</button>').join('');
}

function rowErrHtml(v) {
  return v.ok || v.empty ? '' : '<div class="bc-row-err">' + ICON.alert + '<span>' + esc(v.bad.length ? '含 ' + fmtLabel(S.set.format) + ' 不支援的字元' : v.reason) + '</span></div>';
}
function rowHtml(it, i) {
  const v = validateValue(S.set.format, it.value);
  return '<div class="bc-row' + (!v.ok && !v.empty ? ' bad' : '') + '" data-id="' + esc(it.id) + '">'
    + '<div class="bc-row-main"><span class="bc-no" aria-hidden="true">' + (i + 1) + '</span>'
    + '<input class="bc-val" spellcheck="false" autocomplete="off" aria-label="第 ' + (i + 1) + ' 列的值" value="' + esc(it.value) + '">'
    + '<span class="bc-acts"><button type="button" class="bc-act bc-copy" data-act="copy" aria-label="複製第 ' + (i + 1) + ' 列的值">複製</button>'
    + '<button type="button" class="bc-act bc-rm" data-act="rm" aria-label="刪除第 ' + (i + 1) + ' 列" title="刪除這一列"><i data-lucide="x" class="h-3.5 w-3.5"></i></button></span></div>'
    + '<div class="bc-row-errw">' + rowErrHtml(v) + '</div></div>';
}
function renderRows() {
  const box = $('#bc-rows'); if (!box || !S.set) return;
  if (!S.set.items.length) { box.innerHTML = '<div class="px-4 py-8 text-center text-sm bc-muted">還沒有值<br>按「新增一列」，或「批次貼上」一次貼多行</div>'; return; }
  box.innerHTML = S.set.items.map(rowHtml).join('');
  refreshIcons();
}
function renumber() {
  container.querySelectorAll('#bc-rows .bc-row').forEach((r, i) => {
    r.querySelector('.bc-no').textContent = i + 1;
    r.querySelector('.bc-val').setAttribute('aria-label', '第 ' + (i + 1) + ' 列的值');
  });
}
function paintCount() { const c = $('#bc-count'); if (c && S.set) c.textContent = S.set.items.length + ' 筆條碼'; const row = S.list.find(x => x.id === S.id); if (row && S.set) row.count = S.set.items.length; }

// 條碼圖
function cardHtml(it, i) {
  const s = S.set, v = validateValue(s.format, it.value);
  if (v.empty) return '<div class="bc-card bc-empty" data-id="' + esc(it.id) + '"><span class="bc-card-note">第 ' + (i + 1) + ' 列還沒有值</span></div>';
  if (!v.ok) {
    return '<div class="bc-card bc-bad" data-id="' + esc(it.id) + '" role="group" aria-label="第 ' + (i + 1) + ' 列無法產生">' + ICON.alert
      + '<div class="bc-bad-t">第 ' + (i + 1) + ' 列無法產生</div><div class="bc-bad-d">' + esc(s.format === 'CODE39' && v.bad.length ? C39_HINT : v.reason) + '</div>'
      + '<div class="bc-card-text">' + esc(it.value) + '</div></div>';
  }
  let art;
  if (s.format === 'QR') {
    if (!qrLib) return '<div class="bc-card" data-id="' + esc(it.id) + '"><span class="bc-card-note">載入 QR 元件…</span></div>';
    try { art = '<div class="bc-art bc-art-qr">' + qrSvg(it.value, qrLib) + '</div>'; }
    catch (e) { return '<div class="bc-card bc-bad" data-id="' + esc(it.id) + '">' + ICON.alert + '<div class="bc-bad-t">第 ' + (i + 1) + ' 列無法產生</div><div class="bc-bad-d">內容過長，QR Code 放不下</div><div class="bc-card-text">' + esc(it.value) + '</div></div>'; }
  } else {
    art = '<div class="bc-art">' + code39Svg(it.value, { height: s.layout.height }) + '</div>';
  }
  return '<div class="bc-card" data-id="' + esc(it.id) + '">' + art + (s.layout.showText ? '<div class="bc-card-text">' + esc(it.value) + '</div>' : '') + '</div>';
}
function renderArt() {
  const g = $('#bc-art'); if (!g || !S.set) return;
  const s = S.set;
  g.style.setProperty('--per', s.layout.perRow);
  g.style.setProperty('--per-m', Math.min(s.layout.perRow, 2));
  if (!s.items.length) { g.innerHTML = '<div class="bc-grid-empty">加入值之後，這裡會即時出現條碼</div>'; return; }
  if (s.format === 'QR' && !qrLib) {
    g.innerHTML = s.items.map(cardHtml).join('');
    ensureQr().then(() => { if (S.set === s) renderArt(); }).catch(() => { g.innerHTML = '<div class="bc-grid-empty bc-danger">QR 元件載入失敗</div>'; });
    return;
  }
  g.innerHTML = s.items.map(cardHtml).join(''); refreshIcons();
}
function updateOne(id) {   // 打字時只更新那一列的錯誤提示與那一張卡，不重畫整個清單（保住游標）
  const s = S.set, i = s.items.findIndex(x => x.id === id); if (i < 0) return;
  const it = s.items[i], v = validateValue(s.format, it.value);
  const row = container.querySelector('#bc-rows .bc-row[data-id="' + id + '"]');
  if (row) { row.classList.toggle('bad', !v.ok && !v.empty); row.querySelector('.bc-row-errw').innerHTML = rowErrHtml(v); }
  const card = container.querySelector('#bc-art .bc-card[data-id="' + id + '"]');
  if (card) { const t = document.createElement('div'); t.innerHTML = cardHtml(it, i); card.replaceWith(t.firstElementChild); }
  refreshIcons();
}

// ── 動作 ─────────────────────────────────────────────────────────────────────
async function createSet() {
  try {
    await flushSave();
    const s = await api('POST', '/api/barcodes', { title: '未命名條碼集' });
    S.list.push({ id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt, format: s.format, count: 0 });
    S.q = ''; const q = $('#bc-q'); if (q) q.value = '';
    await selectSet(s.id);
    renderTitle(true);   // 新建完直接進入改名
  } catch (e) { toast('新增失敗', 'error'); }
}
async function deleteSet() {
  const id = S.id; if (!id) return;
  const t = S.set ? S.set.title : '這筆';
  if (!window.confirm('刪除條碼集「' + t + '」？此動作無法復原。')) return;
  clearTimeout(saveTimer); pendingPatch = null;
  try { await api('DELETE', '/api/barcodes/' + encodeURIComponent(id)); }
  catch (e) { if (e.status !== 404) { toast('刪除失敗', 'error'); return; } }
  S.list = S.list.filter(x => x.id !== id);
  S.id = null; S.set = null; S.loadError = false; ++loadSeq;
  renderList(); renderRight(); toast('已刪除', 'success');
}
function setFormat(f) {
  if (!S.set || S.set.format === f) return;
  S.set.format = f; queueSave({ format: f });
  const row = S.list.find(x => x.id === S.id); if (row) row.format = f;
  renderSegs(); renderRows(); renderArt();
}
function setPer(n) {
  if (!S.set || S.set.layout.perRow === n) return;
  S.set.layout.perRow = n; queueSave({ layout: { perRow: n } });
  renderSegs(); renderArt();
}
function addRow(afterId, value) {
  const s = S.set; if (!s) return null;
  if (s.items.length >= MAX_ITEMS) { toast('已達上限 ' + MAX_ITEMS + ' 列', 'error'); return null; }
  const it = { id: newItemId(), value: value || '' };
  const i = afterId ? s.items.findIndex(x => x.id === afterId) : -1;
  s.items.splice(i < 0 ? s.items.length : i + 1, 0, it);
  queueSave({ items: s.items }); paintCount();
  renderRows(); renderArt();
  return it;
}
function focusRow(id) {
  const inp = container.querySelector('#bc-rows .bc-row[data-id="' + id + '"] .bc-val');
  if (inp) { inp.focus(); inp.scrollIntoView({ block: 'nearest' }); }
}
function removeRow(id) {
  const s = S.set, i = s.items.findIndex(x => x.id === id); if (i < 0) return;
  s.items.splice(i, 1); queueSave({ items: s.items }); paintCount();
  renderRows(); renderArt();
  const nxt = s.items[Math.min(i, s.items.length - 1)]; if (nxt) focusRow(nxt.id);
}
// 把多行文字加進清單：每行一列；上限 MAX_ITEMS。afterId＝插在哪一列後面（空白列會被直接填入）。回傳加了幾列。
function addLines(text, afterId) {
  const s = S.set; if (!s) return 0;
  const lines = String(text).split(/\r\n|\r|\n/).map(x => x.replace(/\s+$/, '')).filter(x => x !== '');
  if (!lines.length) return 0;
  let at = afterId ? s.items.findIndex(x => x.id === afterId) : s.items.length - 1;
  let n = 0, skipped = 0;
  const cur = at >= 0 ? s.items[at] : null;
  const fillCur = cur && cur.value === '';
  lines.forEach((ln, k) => {
    ln = ln.slice(0, 500);
    if (k === 0 && fillCur) { cur.value = ln; n++; return; }
    if (s.items.length >= MAX_ITEMS) { skipped++; return; }
    s.items.splice(++at, 0, { id: newItemId(), value: ln }); n++;
  });
  queueSave({ items: s.items }); paintCount(); renderRows(); renderArt();
  if (skipped) toast('超過上限 ' + MAX_ITEMS + ' 列，有 ' + skipped + ' 行沒有加入', 'warning');
  return n;
}
function openBatch() {
  if (!S.set || container.querySelector('#bc-dlg')) return;
  const d = document.createElement('div');
  d.id = 'bc-dlg'; d.className = 'bc-dlg-bg';
  d.innerHTML = '<div class="bc-dlg" role="dialog" aria-modal="true" aria-labelledby="bc-dlg-t">'
    + '<h3 id="bc-dlg-t" class="font-bold text-base mb-1">批次貼上</h3>'
    + '<p class="text-xs bc-muted mb-2">一行一個值，空白行會略過；單一條碼集上限 ' + MAX_ITEMS + ' 列。</p>'
    + '<textarea id="bc-dlg-ta" class="bc-ta" rows="10" spellcheck="false" aria-label="要貼上的多行值"></textarea>'
    + '<div class="flex items-center justify-between gap-2 mt-3 flex-wrap"><span id="bc-dlg-n" class="text-xs bc-muted"></span>'
    + '<div class="flex gap-2"><button type="button" class="bc-btn" id="bc-dlg-x">取消</button><button type="button" class="bc-btn bc-btn-primary" id="bc-dlg-ok">加入</button></div></div></div>';
  container.appendChild(d);
  const ta = d.querySelector('#bc-dlg-ta'), n = d.querySelector('#bc-dlg-n');
  const count = () => { const c = ta.value.split(/\r\n|\r|\n/).filter(x => x.trim() !== '').length; n.textContent = '共 ' + c + ' 行；目前已有 ' + S.set.items.length + ' 列'; };
  const close = () => { d.remove(); const b = $('#bc-batch'); if (b) b.focus(); };
  ta.addEventListener('input', count); count();
  d.querySelector('#bc-dlg-x').onclick = close;
  d.querySelector('#bc-dlg-ok').onclick = () => { const k = addLines(ta.value, null); close(); if (k) toast('已加入 ' + k + ' 列', 'success'); };
  d.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); }
    if (e.key === 'Tab') {   // 簡單的焦點圈：Tab 不跑出對話框
      const f = d.querySelectorAll('textarea,button'); const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
  });
  d.addEventListener('mousedown', (e) => { if (e.target === d) close(); });
  ta.focus();
}

// D9 一鍵複製：成功→按鈕變「已複製 ✓」約 1.5 秒；剪貼簿被擋→選取該值並提示按 Ctrl+C（同設定頁的退路寫法）
async function copyRow(btn) {
  const row = btn.closest('.bc-row'), inp = row.querySelector('.bc-val');
  const text = inp.value;
  try {
    if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('no clipboard');
    await navigator.clipboard.writeText(text);
    btn.textContent = '已複製 ✓'; btn.classList.add('done');
    clearTimeout(copyTimers.get(btn));
    copyTimers.set(btn, setTimeout(() => { btn.textContent = '複製'; btn.classList.remove('done'); }, COPIED_MS));
  } catch (e) {
    try { inp.focus(); inp.select(); } catch (_) { /* ignore */ }
    toast('無法自動複製，已選取文字，請按 Ctrl+C', 'error');
  }
}

function exportCsv() {
  const s = S.set; if (!s) return;
  const blob = new Blob([toCsv(s)], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = (s.title.replace(/[\\/:*?"<>|]+/g, '_').trim() || 'barcodes') + '.csv';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// 列印：只印條碼與文字（不含平台外框）。在隱藏 iframe 組一份獨立頁面再 print()。
async function printSet() {
  const s = S.set; if (!s) return;
  await flushSave();
  if (s.format === 'QR') { try { await ensureQr(); } catch (e) { toast('QR 元件載入失敗，無法列印', 'error'); return; } }
  const ok = [], bad = [];
  s.items.forEach((it, i) => { const v = validateValue(s.format, it.value); (v.ok ? ok : bad).push(i); });
  if (!ok.length) { toast('沒有可列印的條碼', 'error'); return; }
  if (bad.length && !window.confirm('有 ' + bad.length + ' 列無法產生條碼，列印時會略過。要繼續列印嗎？')) return;
  const per = s.layout.perRow;
  const cards = ok.map(i => {
    const it = s.items[i];
    let art;
    try { art = s.format === 'QR' ? '<div class="art qr">' + qrSvg(it.value, qrLib) + '</div>' : '<div class="art">' + code39Svg(it.value, { height: s.layout.height }) + '</div>'; } catch (e) { return ''; }
    return '<div class="c">' + art + (s.layout.showText ? '<div class="t">' + esc(it.value) + '</div>' : '') + '</div>';
  }).join('');
  const html = '<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><title>' + esc(s.title) + '</title><style>'
    + '@page{size:A4;margin:10mm}*{box-sizing:border-box}html,body{margin:0;background:#fff;color:#000;font-family:"Microsoft JhengHei","Noto Sans TC",sans-serif}'
    + '.g{display:grid;grid-template-columns:repeat(' + per + ',1fr);gap:4mm}'
    + '.c{break-inside:avoid;border:0.2mm solid #ccc;border-radius:1mm;padding:3mm;text-align:center;background:#fff}'
    + '.art svg{display:block;width:100%}.art.qr svg{width:100%;height:auto;max-width:42mm;margin:0 auto}'
    + '.t{margin-top:1.5mm;font:11pt/1.3 "Consolas","Courier New",monospace;word-break:break-all}'
    + '</style></head><body><div class="g">' + cards + '</div></body></html>';
  const old = document.getElementById('bc-print-frame'); if (old) old.remove();
  const f = document.createElement('iframe');
  f.id = 'bc-print-frame'; f.setAttribute('aria-hidden', 'true'); f.tabIndex = -1;
  f.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
  document.body.appendChild(f);
  const w = f.contentWindow;
  w.document.open(); w.document.write(html); w.document.close();
  if (bad.length) toast('已略過 ' + bad.length + ' 列無法產生的值', 'error');
  setTimeout(() => { try { w.focus(); w.print(); } catch (e) { toast('無法開啟列印視窗', 'error'); } setTimeout(() => f.remove(), 60000); }, 250);
}

// ── 事件 ─────────────────────────────────────────────────────────────────────
function onClick(e) {
  const t = e.target;
  const li = t.closest('.bc-li'); if (li) { selectSet(li.dataset.id); return; }
  if (t.closest('#bc-new')) { createSet(); return; }
  if (t.closest('#bc-title')) { renderTitle(true); return; }
  const fmt = t.closest('[data-fmt]'); if (fmt) { setFormat(fmt.dataset.fmt); return; }
  const per = t.closest('[data-per]'); if (per) { setPer(Number(per.dataset.per)); return; }
  if (t.closest('#bc-add')) { const last = S.set.items[S.set.items.length - 1]; const it = addRow(last && last.id); if (it) focusRow(it.id); return; }
  if (t.closest('#bc-batch')) { openBatch(); return; }
  if (t.closest('#bc-del')) { deleteSet(); return; }
  if (t.closest('#bc-csv')) { exportCsv(); return; }
  if (t.closest('#bc-print')) { printSet(); return; }
  const act = t.closest('[data-act]');
  if (act) {
    const id = act.closest('.bc-row').dataset.id;
    if (act.dataset.act === 'copy') copyRow(act); else if (act.dataset.act === 'rm') removeRow(id);
  }
}
function onInput(e) {
  const t = e.target;
  if (t.id === 'bc-q') { S.q = t.value; renderList(); return; }
  if (t.classList.contains('bc-val') && S.set) {
    const id = t.closest('.bc-row').dataset.id, it = S.set.items.find(x => x.id === id);
    if (!it) return; it.value = t.value.slice(0, 500);
    queueSave({ items: S.set.items }); updateOne(id);
  }
}
function onChange(e) { if (e.target.id === 'bc-sort') { S.sort = e.target.value; renderList(); } }
function onKeydown(e) {
  const t = e.target;
  if (!t.classList || !t.classList.contains('bc-val') || !S.set) return;
  const id = t.closest('.bc-row').dataset.id;
  const i = S.set.items.findIndex(x => x.id === id);
  if (e.key === 'Enter') {
    e.preventDefault();
    const nxt = S.set.items[i + 1];
    if (nxt) focusRow(nxt.id); else { const it = addRow(id); if (it) focusRow(it.id); }
  } else if (e.key === 'ArrowDown' && S.set.items[i + 1]) { e.preventDefault(); focusRow(S.set.items[i + 1].id); }
  else if (e.key === 'ArrowUp' && i > 0) { e.preventDefault(); focusRow(S.set.items[i - 1].id); }
}
function onPaste(e) {   // 在值欄位直接貼多行 → 視為批次貼上
  const t = e.target;
  if (!t.classList || !t.classList.contains('bc-val') || !S.set) return;
  const text = (e.clipboardData || window.clipboardData).getData('text');
  if (!/\r|\n/.test(text.replace(/[\r\n]+$/, ''))) return;   // 單行照常貼
  e.preventDefault();
  const k = addLines(text, t.closest('.bc-row').dataset.id);
  if (k) toast('已加入 ' + k + ' 列', 'success');
}

const STYLE = `
.bc{--bc-pri:#0e7490;--bc-pri-h:#155e75;--bc-on:#fff;--bc-soft:#ecfeff;--bc-text:#1e293b;--bc-mut:#64748b;--bc-bg:#fff;--bc-sur:#f8fafc;--bc-bd:#e2e8f0;--bc-dng:#b91c1c;--bc-dng-bg:#fef2f2;--bc-ok:#15803d;color:var(--bc-text)}
.dark .bc{--bc-pri:#22d3ee;--bc-pri-h:#67e8f9;--bc-on:#082f49;--bc-soft:#083344;--bc-text:#e2e8f0;--bc-mut:#94a3b8;--bc-bg:#0f172a;--bc-sur:#0a0e1a;--bc-bd:#334155;--bc-dng:#f87171;--bc-dng-bg:#2a1215;--bc-ok:#4ade80}
.bc *{box-sizing:border-box}
.bc-muted{color:var(--bc-mut)}.bc-danger{color:var(--bc-dng)}
.bc-left{background:var(--bc-bg);border-right:1px solid var(--bc-bd)}
.bc-search{width:100%;height:36px;border:1px solid var(--bc-bd);border-radius:8px;background:var(--bc-bg);color:var(--bc-text);padding:0 10px 0 32px;font-size:13px}
.bc-select{height:36px;border:1px solid var(--bc-bd);border-radius:8px;background:var(--bc-bg);color:var(--bc-text);padding:0 8px;font-size:13px;max-width:130px}
.bc :is(button,input,select,textarea):focus-visible{outline:2px solid var(--bc-pri);outline-offset:2px}
.bc-li{display:block;width:100%;text-align:left;padding:10px 12px;border-radius:8px;border:0;border-left:3px solid transparent;background:transparent;color:var(--bc-text);cursor:pointer}
.bc-li:hover{background:var(--bc-sur)}
.bc-li.on{background:var(--bc-soft);border-left-color:var(--bc-pri)}
.bc-li-t{display:block;font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bc-li-d{display:block;font-size:12px;color:var(--bc-mut);margin-top:1px}
.bc-btn{display:inline-flex;align-items:center;gap:6px;height:36px;padding:0 14px;border-radius:8px;font-size:14px;font-weight:600;border:1px solid var(--bc-bd);background:var(--bc-bg);color:var(--bc-text);cursor:pointer;white-space:nowrap}
.bc-btn:hover{background:var(--bc-sur)}
.bc-btn-sm{height:32px;padding:0 10px;font-size:13px}
.bc-btn-primary{background:var(--bc-pri);border-color:var(--bc-pri);color:var(--bc-on)}
.bc-btn-primary:hover{background:var(--bc-pri-h);border-color:var(--bc-pri-h)}
.bc-btn-danger{color:var(--bc-dng);border-color:var(--bc-dng);background:transparent}
.bc-btn-danger:hover{background:var(--bc-dng-bg)}
.bc-new{width:100%;justify-content:center;color:var(--bc-pri);border-color:var(--bc-pri);background:var(--bc-soft)}
.bc-vsep{width:1px;height:24px;background:var(--bc-bd)}
.bc-lbl{font-size:13px;font-weight:600;color:var(--bc-mut)}
.bc-head{padding:14px 20px;border-bottom:1px solid var(--bc-bd);background:var(--bc-bg)}
.bc-title{display:inline-flex;align-items:center;gap:8px;max-width:100%;border:0;background:transparent;color:var(--bc-text);font-size:20px;font-weight:700;padding:2px 6px;margin-left:-6px;border-radius:8px;cursor:text;text-align:left;overflow-wrap:anywhere}
.bc-title:hover{background:var(--bc-sur)}
.bc-title-ic{color:var(--bc-mut);display:inline-flex}
.bc-title-in{width:100%;max-width:420px;height:36px;font-size:18px;font-weight:700;border:1px solid var(--bc-pri);border-radius:8px;padding:0 8px;background:var(--bc-bg);color:var(--bc-text)}
.bc-seg{display:inline-flex;border:1px solid var(--bc-bd);border-radius:8px;overflow:hidden;background:var(--bc-bg)}
.bc-seg button{height:32px;min-width:44px;padding:0 12px;border:0;border-right:1px solid var(--bc-bd);background:transparent;color:var(--bc-text);font-size:13px;font-weight:500;cursor:pointer}
.bc-seg button:last-child{border-right:0}
.bc-seg button:hover{background:var(--bc-sur)}
.bc-seg button[aria-pressed="true"]{background:var(--bc-pri);color:var(--bc-on);font-weight:700}
.bc-seg button:focus-visible{outline-offset:-2px}
.bc-body{flex:1;min-height:0;display:flex}
.bc-vals{width:min(420px,45%);min-width:260px;border-right:1px solid var(--bc-bd);display:flex;flex-direction:column;background:var(--bc-bg)}
.bc-vals-h{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 12px;flex-wrap:wrap}
.bc-rows{flex:1;overflow-y:auto;padding:0 6px 12px}
.bc-row{border-left:3px solid transparent;border-radius:6px}
.bc-row:hover,.bc-row:focus-within{background:var(--bc-sur)}
.bc-row.bad{border-left-color:var(--bc-dng);background:var(--bc-dng-bg)}
.bc-row-main{position:relative;display:flex;align-items:center;gap:8px;height:40px;padding:0 6px}
.bc-no{width:28px;text-align:right;font-size:12px;color:var(--bc-mut);flex-shrink:0;font-variant-numeric:tabular-nums}
.bc-val{flex:1;min-width:0;height:32px;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--bc-text);font:13px/1 Consolas,"Courier New",monospace;padding:0 106px 0 6px}
.bc-val:hover{border-color:var(--bc-bd)}
.bc-acts{position:absolute;right:10px;top:50%;transform:translateY(-50%);display:flex;gap:4px;opacity:0;pointer-events:none}
.bc-row:hover .bc-acts,.bc-row:focus-within .bc-acts{opacity:1;pointer-events:auto}
.bc-act{height:26px;border:1px solid var(--bc-bd);border-radius:6px;background:var(--bc-bg);color:var(--bc-text);font-size:12px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;justify-content:center}
.bc-copy{width:68px}
.bc-rm{width:26px;color:var(--bc-mut)}
.bc-act:hover{background:var(--bc-soft);border-color:var(--bc-pri)}
.bc-copy.done{color:var(--bc-ok);border-color:var(--bc-ok)}
.bc-row-errw:not(:empty){padding:0 6px 6px 42px}
.bc-row-err{display:flex;align-items:center;gap:6px;font-size:12px;color:var(--bc-dng)}
.bc-art-wrap{flex:1;min-width:0;overflow:auto;padding:16px;background:var(--bc-sur)}
.bc-grid{display:grid;grid-template-columns:repeat(var(--per,3),minmax(0,1fr));gap:12px;align-items:start}
.bc-grid-empty{grid-column:1/-1;text-align:center;padding:40px 0;font-size:13px;color:var(--bc-mut)}
.bc-card{background:#fff;color:#000;border:1px solid #cbd5e1;border-radius:8px;padding:10px 8px;text-align:center;min-width:0;overflow:hidden}
.bc-art svg{display:block;width:100%}
.bc-art-qr svg{width:100%;max-width:150px;height:auto;margin:0 auto}
.bc-card-text{margin-top:6px;font:12px/1.3 Consolas,"Courier New",monospace;color:#000;word-break:break-all}
.bc-card-note{font-size:12px;color:#64748b}
.bc-bad{border:1px dashed #dc2626;background:#fff;display:flex;flex-direction:column;align-items:center;gap:2px;color:#b91c1c}
.bc-bad-t{font-size:13px;font-weight:700;color:#b91c1c}
.bc-bad-d{font-size:12px;color:#475569}
.bc-empty{border-style:dashed;border-color:#cbd5e1}
.bc-dlg-bg{position:fixed;inset:0;background:rgba(15,23,42,.5);display:flex;align-items:center;justify-content:center;z-index:60;padding:16px}
.bc-dlg{width:min(520px,100%);background:var(--bc-bg);color:var(--bc-text);border:1px solid var(--bc-bd);border-radius:12px;padding:18px}
.bc-ta{width:100%;border:1px solid var(--bc-bd);border-radius:8px;background:var(--bc-bg);color:var(--bc-text);font:13px/1.5 Consolas,"Courier New",monospace;padding:8px;resize:vertical}
@media (max-width:767px){
  .bc-root{flex-direction:column}
  .bc-left{width:100%!important;max-height:36%;border-right:0;border-bottom:1px solid var(--bc-bd)}
  .bc-body{flex-direction:column;overflow-y:auto}
  .bc-vals{width:100%;min-width:0;border-right:0;border-bottom:1px solid var(--bc-bd);max-height:50vh;flex-shrink:0}
  .bc-art-wrap{overflow:visible;flex:none}
  .bc-grid{grid-template-columns:repeat(var(--per-m,2),minmax(0,1fr))}
  .bc-head{padding:12px}
}
@media (prefers-reduced-motion:reduce){.bc *{transition:none!important}}
`;

const PANEL = '<style>' + STYLE + '</style>'
  + '<section class="bc bc-root flex-1 overflow-hidden flex h-full bg-slate-50/50 dark:bg-slate-900/40">'
  + '<div class="bc-left w-72 flex-shrink-0 flex flex-col">'
  +   '<div class="p-3 flex items-center gap-2" style="border-bottom:1px solid var(--bc-bd)">'
  +     '<div class="relative flex-1 min-w-0"><i data-lucide="search" class="absolute left-3 top-[11px] h-3.5 w-3.5 bc-muted"></i>'
  +     '<input id="bc-q" type="search" class="bc-search" placeholder="搜尋條碼集…" aria-label="搜尋條碼集"></div>'
  +     '<select id="bc-sort" class="bc-select" aria-label="排序"><option value="created-desc">建立時間 新→舊</option><option value="created-asc">建立時間 舊→新</option><option value="title">名稱</option></select>'
  +   '</div>'
  +   '<div id="bc-list" class="flex-1 overflow-y-auto p-2"></div>'
  +   '<div class="p-3" style="border-top:1px solid var(--bc-bd)"><button type="button" id="bc-new" class="bc-btn bc-new"><i data-lucide="plus" class="h-4 w-4"></i>新增條碼集</button></div>'
  + '</div>'
  + '<div id="bc-right" class="flex-1 min-w-0 flex flex-col min-h-0"></div>'
  + '</section>';

let handlers = null;
export function mount(root /* , ctx */) {
  container = root;
  if (typeof window.showPanel === 'function') window.showPanel('__view_root__');
  root.classList.remove('hidden');
  if (typeof window.highlightMenuBtn === 'function') window.highlightMenuBtn('menu-barcodes');
  const pathEl = document.getElementById('header-file-path'); if (pathEl) pathEl.innerText = '條碼產生器';
  const titleEl = document.getElementById('header-file-title'); if (titleEl) titleEl.innerText = '把一批值變成可列印、可掃描的條碼';
  const vscodeEl = document.getElementById('btn-vscode'); if (vscodeEl) vscodeEl.href = '#';
  const savedEl = document.getElementById('last-saved'); if (savedEl) savedEl.classList.add('hidden');
  const backEl = document.getElementById('btn-back'); if (backEl) backEl.classList.add('hidden');

  Object.assign(S, { list: [], q: '', id: null, set: null, loadError: false, saveState: 'idle' });
  pendingPatch = null; ++loadSeq;
  root.innerHTML = PANEL;
  handlers = { click: onClick, input: onInput, change: onChange, keydown: onKeydown, paste: onPaste };
  for (const k in handlers) root.addEventListener(k, handlers[k]);
  $('#bc-sort').value = S.sort;
  renderRight();
  refreshIcons();
  loadList();
}

export function unmount() {
  if (S.set && pendingPatch) flushSave();   // 離開前把還沒送出的編輯送出（單頁內切換，fetch 不會被中止）
  if (container) {
    for (const k in (handlers || {})) container.removeEventListener(k, handlers[k]);
    container.classList.add('hidden'); container.innerHTML = '';
  }
  const f = document.getElementById('bc-print-frame'); if (f) f.remove();
  handlers = null; container = null;
}

// SPEC-view-chat-context.md — 頭像對話脈絡：目前選中的條碼集（server 的 CHAT_CONTEXT_PROVIDERS.barcodes 依 setId 現讀值清單注入）。
export function getChatContext() {
  if (S.set) return { kind: 'barcodes', key: 'barcodes:' + S.set.id, label: '條碼產生器：' + S.set.title, payload: { setId: S.set.id } };
  return { kind: 'barcodes', key: 'barcodes:list', label: '條碼產生器', payload: {} };
}

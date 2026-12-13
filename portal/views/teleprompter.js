// SPEC-barcode-teleprompter.md §2/§4 — 提詞器 view（BT2）。
// 左清單右內容（照文件管理頁骨架，D8）；右側：講稿編輯（左）＋顯示設定（右）。
// 「開始提詞」開小型提詞視窗（D10）：優先 Document Picture-in-Picture（永遠置頂），不支援則退回彈出視窗。
// 資料存在工作區 .harness/teleprompter/（見 portal/teleprompter.js）；提詞視窗本體是 portal/teleprompter-viewer.html。

import { speechSupported, createRecognizer } from './teleprompter-voice.mjs';

export const meta = { route: '/app/teleprompter', title: '提詞器', icon: 'scroll-text', menuGroup: 'teleprompter' };

const SAVE_DELAY = 600;
const MODES = [['POPUP', '小視窗'], ['FULL', '全螢幕'], ['TOP', '上半屏'], ['BOTTOM', '下半屏']];

let container = null;
const S = {
  list: [], q: '', sort: 'created-desc',
  id: null, script: null, eff: null, loadError: false,
  ws: null,            // 工作區預設顯示設定（含 window＝上次提詞視窗大小位置）
  saveState: 'idle',   // idle | pending | saving | error
};
let pendingPatch = null, saveTimer = null, saving = Promise.resolve(), loadSeq = 0, chan = null;

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const toast = (m, t) => { if (typeof window.showToast === 'function') window.showToast(m, t); };
const $ = (sel) => container && container.querySelector(sel);
const refreshIcons = () => { if (typeof lucide !== 'undefined') lucide.createIcons(); };
const pipSupported = () => typeof window.documentPictureInPicture !== 'undefined' && !!window.documentPictureInPicture.requestWindow;

function fmtTime(iso) {   // YYYY-MM-DD HH:mm（本地時間，D1）
  const d = new Date(iso); if (isNaN(d)) return '';
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
function wsHeader() {   // 提詞視窗是獨立頁（沒有平台的 fetch 包裝），工作區用網址參數帶
  try { const w = sessionStorage.getItem('current_workspace'); if (w) return w; } catch (_) { /* ignore */ }
  return '';
}
function scriptStats(text) {
  const lines = String(text || '').split(/\r\n|\r|\n/).map(x => x.trim()).filter(Boolean);
  return { chars: String(text || '').replace(/\s+/g, '').length, chapters: lines.filter(l => l.charAt(0) === '#').length, speak: lines.filter(l => l.charAt(0) !== '#' && !l.startsWith('--')).length };
}

// ── 後端 ─────────────────────────────────────────────────────────────────────
async function api(method, url, body) {
  const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : undefined, body: body ? JSON.stringify(body) : undefined });
  if (!r.ok) { const e = new Error(method + ' ' + url + ' → ' + r.status); e.status = r.status; throw e; }
  return r.json();
}
function postToViewers(msg) {   // 用臨時頻道送：就算離開提詞器頁（頻道已關）、最後一次存檔完成才通知，也送得出去
  try { const c = new BroadcastChannel('hana-teleprompter'); c.postMessage(msg); setTimeout(() => c.close(), 500); } catch (_) { /* ignore */ }
}
function notifyViewers(extra) {   // 通知已開的提詞視窗重讀（講稿或設定改了，不可默默顯示舊內容）
  postToViewers(Object.assign({ type: 'changed', id: S.id, workspace: wsHeader() }, extra || {}));
}
async function loadList() {
  try { S.list = await api('GET', '/api/teleprompter'); } catch (e) { S.list = []; toast('讀取講稿清單失敗', 'error'); }
  renderList();
}
async function loadWs() { try { S.ws = await api('GET', '/api/teleprompter-settings'); } catch (_) { S.ws = null; } }
async function selectScript(id) {
  await flushSave();
  S.id = id; S.script = null; S.eff = null; S.loadError = false;
  const seq = ++loadSeq;
  renderList(); renderRight();
  if (!id) return;
  try {
    const s = await api('GET', '/api/teleprompter/' + encodeURIComponent(id));
    if (seq !== loadSeq) return;
    S.eff = s.effective; if (s.windowPref && S.ws) S.ws.window = s.windowPref;
    delete s.effective; delete s.windowPref; S.script = s;
  } catch (e) { if (seq !== loadSeq) return; S.loadError = true; }
  renderRight();
}

// 儲存：變更先合併進 pendingPatch、延遲送出；同一時間只有一個 PUT 在跑（伺服器端另有同檔排隊）。
function mergePatch(a, b) {
  const out = Object.assign({}, a || {}, b);
  if (a && a.settings && b.settings && typeof a.settings === 'object' && typeof b.settings === 'object') out.settings = Object.assign({}, a.settings, b.settings);
  return out;
}
function queueSave(patch) {
  if (!S.script) return;
  pendingPatch = mergePatch(pendingPatch, patch);
  S.saveState = 'pending'; paintSaveState();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { flushSave(); }, SAVE_DELAY);
}
function flushSave() {
  clearTimeout(saveTimer); saveTimer = null;
  if (!pendingPatch || !S.script) return saving;
  const patch = pendingPatch, id = S.script.id; pendingPatch = null;
  S.saveState = 'saving'; paintSaveState();
  saving = saving.then(async () => {
    try {
      const r = await api('PUT', '/api/teleprompter/' + encodeURIComponent(id), patch);
      const row = S.list.find(x => x.id === id);
      if (row) { row.title = r.title; row.updatedAt = r.updatedAt; }
      if (!pendingPatch) S.saveState = 'idle';
      if ('title' in patch) renderList();
      notifyViewers({ id });
    } catch (e) { S.saveState = 'error'; toast('儲存失敗，請稍後再試', 'error'); }
    paintSaveState();
  });
  return saving;
}
function paintSaveState() {
  const el = $('#tp-save'); if (!el) return;
  const m = { idle: ['已儲存', ''], pending: ['編輯中…', ''], saving: ['儲存中…', ''], error: ['儲存失敗', 'tp-danger'] }[S.saveState];
  el.textContent = m[0];
  el.className = 'tp-muted text-xs ' + m[1];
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
  const box = $('#tp-list'); if (!box) return;
  const a = visibleList();
  if (!a.length) {
    box.innerHTML = '<div class="px-4 py-8 text-center text-sm tp-muted">' + (S.list.length ? '沒有符合的講稿' : '還沒有講稿<br>按下方「＋ 新增講稿」開始') + '</div>';
    return;
  }
  box.innerHTML = a.map(x => '<button type="button" class="tp-li' + (x.id === S.id ? ' on' : '') + '" data-id="' + esc(x.id) + '"' + (x.id === S.id ? ' aria-current="true"' : '') + '>'
    + '<span class="tp-li-t">' + esc(x.title || '（未命名）') + '</span><span class="tp-li-d">' + esc(fmtTime(x.createdAt)) + '</span></button>').join('');
}

// ── 右側 ─────────────────────────────────────────────────────────────────────
const ICON_ALERT = '<i data-lucide="circle-alert" class="h-4 w-4 flex-shrink-0"></i>';

function renderRight() {
  const box = $('#tp-right'); if (!box) return;
  if (!S.id) {
    box.innerHTML = '<div class="flex-1 flex items-center justify-center p-8 text-center text-sm tp-muted">從左邊選一份講稿，或按「＋ 新增講稿」</div>';
    return;
  }
  if (S.loadError) {
    box.innerHTML = '<div class="flex-1 flex flex-col items-center justify-center gap-3 p-8 text-center">'
      + '<div class="flex items-center gap-2 text-sm tp-danger">' + ICON_ALERT + '這份講稿的檔案讀不到（可能已損壞或被刪除）</div>'
      + '<button type="button" id="tp-del" class="tp-btn tp-btn-danger">刪除這筆…</button></div>';
    refreshIcons(); return;
  }
  if (!S.script) { box.innerHTML = '<div class="flex-1 flex items-center justify-center text-sm tp-muted">載入中…</div>'; return; }
  const s = S.script, st = scriptStats(s.text);
  box.innerHTML =
    '<div class="tp-head"><div class="flex items-start justify-between gap-3 flex-wrap">'
    +   '<div class="flex-1" style="min-width:min(100%,240px)"><div id="tp-title-wrap"></div>'
    +   '<div class="text-xs tp-muted mt-0.5">建立時間 ' + esc(fmtTime(s.createdAt)) + '　<span id="tp-stats">' + statsText(st) + '</span>　<span id="tp-save" class="tp-muted text-xs">已儲存</span></div></div>'
    +   '<div class="flex items-center gap-2 flex-wrap">'
    +     '<button type="button" id="tp-del" class="tp-btn tp-btn-danger"><i data-lucide="trash-2" class="h-4 w-4"></i>刪除…</button>'
    +     '<span class="tp-vsep" aria-hidden="true"></span>'
    +     '<button type="button" id="tp-start" class="tp-btn tp-btn-primary"><i data-lucide="play" class="h-4 w-4"></i>開始提詞</button>'
    +   '</div></div></div>'
    + '<div class="tp-body">'
    +   '<div class="tp-editor"><div class="flex items-center justify-between gap-2 flex-wrap mb-1.5"><label for="tp-text" class="tp-lbl">講稿</label>'
    +     '<span class="text-xs tp-muted"><code>#</code> 開頭是章節，<code>--</code> 開頭是舞台提示（不唸）</span></div>'
    +     '<textarea id="tp-text" class="tp-ta" spellcheck="false" placeholder="# 開場&#10;大家好，我是 Hana。&#10;-- 停頓，切到下一頁&#10;&#10;# 第二章&#10;每一行就是提詞視窗裡的一句。"></textarea></div>'
    +   '<aside class="tp-side" aria-label="顯示設定" id="tp-side"></aside>'
    + '</div>';
  $('#tp-text').value = s.text;
  renderTitle(); renderSide();
  refreshIcons();
}
function statsText(st) { return '約 ' + st.chars.toLocaleString() + ' 字　' + st.speak + ' 句　' + st.chapters + ' 個章節'; }

function renderTitle(editing) {
  const wrap = $('#tp-title-wrap'); if (!wrap || !S.script) return;
  if (!editing) {
    wrap.innerHTML = '<button type="button" id="tp-title" class="tp-title" title="點一下改名">' + esc(S.script.title) + '<span class="tp-title-ic"><i data-lucide="pencil" class="h-3.5 w-3.5"></i></span></button>';
    refreshIcons(); return;
  }
  wrap.innerHTML = '<input id="tp-title-in" class="tp-title-in" maxlength="200" aria-label="講稿名稱" value="' + esc(S.script.title) + '">';
  const inp = $('#tp-title-in'); inp.focus(); inp.select();
  let done = false;
  const commit = (save) => {
    if (done) return; done = true;
    const v = inp.value.trim();
    if (save && v && v !== S.script.title) { S.script.title = v; queueSave({ title: v }); const row = S.list.find(x => x.id === S.id); if (row) row.title = v; renderList(); }
    renderTitle();
  };
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commit(true); } else if (e.key === 'Escape') { e.preventDefault(); commit(false); } });
  inp.addEventListener('blur', () => commit(true));
}

// 顯示設定面板
const SLIDERS = [
  ['fontSize', '字級', 24, 120, 1, 'px'],
  ['lineHeight', '行高', 1, 2.5, 0.1, ''],
  ['paddingX', '左右留白', 0, 40, 1, '%'],
  ['focusPosition', '焦點線位置', 10, 90, 1, '%'],
  ['overlapCount', '翻頁保留行數', 0, 3, 1, ' 行'],
];
const COLORS = [['bg', '背景'], ['textColor', '文字'], ['barColor', '焦點線']];
function renderSide() {
  const box = $('#tp-side'); if (!box || !S.script || !S.eff) return;
  const e = S.eff, custom = !!S.script.settings;
  let h = '<div class="tp-sec"><div class="tp-sec-h">文字與版面</div>';
  for (const [k, label, lo, hi, step, unit] of SLIDERS) {
    h += '<div class="tp-ctl"><div class="flex items-center justify-between"><label for="tp-s-' + k + '" class="tp-lbl">' + label + '</label><output id="tp-o-' + k + '" class="tp-out">' + e[k] + unit + '</output></div>'
      + '<input type="range" id="tp-s-' + k + '" data-key="' + k + '" data-unit="' + esc(unit) + '" min="' + lo + '" max="' + hi + '" step="' + step + '" value="' + e[k] + '" class="tp-range"></div>';
  }
  h += '</div><div class="tp-sec"><div class="tp-sec-h">顯示區域</div><div class="tp-seg" role="group" aria-label="顯示區域" id="tp-mode">'
    + MODES.map(([v, l]) => '<button type="button" data-mode="' + v + '" aria-pressed="' + (e.windowMode === v) + '">' + l + '</button>').join('') + '</div>'
    + '<p class="tp-help" id="tp-mode-help"></p></div>';
  h += '<div class="tp-sec"><div class="tp-sec-h">語音跟讀</div>'
    + '<label class="tp-sw"><input type="checkbox" id="tp-voice"' + (e.voiceFollow ? ' checked' : '') + '><span>開啟語音跟讀</span></label>'
    + '<div class="tp-ctl" style="margin-top:8px"><div class="flex items-center justify-between"><label for="tp-s-voiceSensitivity" class="tp-lbl">寬鬆度</label><output id="tp-o-voiceSensitivity" class="tp-out">' + e.voiceSensitivity + '</output></div>'
    + '<input type="range" id="tp-s-voiceSensitivity" data-key="voiceSensitivity" data-unit="" min="0" max="1" step="0.1" value="' + e.voiceSensitivity + '" class="tp-range"></div>'
    + '<p class="tp-help" id="tp-voice-help"></p></div>';
  h += '<div class="tp-sec"><div class="tp-sec-h">顏色</div><div class="tp-colors">'
    + COLORS.map(([k, l]) => '<label class="tp-color"><input type="color" data-color="' + k + '" value="' + esc(e[k]).toLowerCase() + '" aria-label="' + l + '顏色"><span>' + l + '</span><code>' + esc(e[k]) + '</code></label>').join('') + '</div></div>';
  h += '<div class="tp-sec"><div class="tp-sec-h">套用範圍</div><p class="tp-help" id="tp-scope">' + (custom ? '這份講稿使用自己的設定。' : '這份講稿沿用「工作區預設」。') + '</p>'
    + '<div class="flex gap-2 flex-wrap"><button type="button" class="tp-btn tp-btn-sm" id="tp-set-default" title="把目前這組設定存成本工作區的預設">設為工作區預設</button>'
    + '<button type="button" class="tp-btn tp-btn-sm" id="tp-reset"' + (custom ? '' : ' disabled') + '>改回工作區預設</button></div></div>';
  box.innerHTML = h;
  paintModeHelp(); paintVoiceHelp();
}
function paintVoiceHelp() {
  const el = $('#tp-voice-help'); if (!el) return;
  el.textContent = speechSupported(window)
    ? '用瀏覽器內建的語音辨識，照稿唸到一行大部分的字加最後一個字，畫面就自動換行；手動翻頁一樣可用。第一次會要求麥克風權限；Chrome／Edge 的辨識需要連網。寬鬆度越高，越容易判定唸完。'
    : '此瀏覽器不支援語音辨識（請改用 Chrome 或 Edge），開關存得起來但不會生效。';
}
function paintModeHelp() {
  const el = $('#tp-mode-help'); if (!el || !S.eff) return;
  el.textContent = S.eff.windowMode === 'POPUP'
    ? (pipSupported() ? '約螢幕 1/3 高、只顯示 3～5 行；用瀏覽器的子母畫面，永遠浮在簡報上面。' : '此瀏覽器不支援置頂子母畫面，會改用一般彈出視窗（簡報全螢幕時可能被蓋住）。')
    : '進階：用一般視窗開，適合另接一台螢幕專門提詞。';
}
function paintSliderOut(k, v) { const o = $('#tp-o-' + k); const inp = $('#tp-s-' + k); if (o) o.textContent = v + (inp ? inp.dataset.unit : ''); }

function setSetting(patch) {   // 改的是這份講稿的覆寫設定
  if (!S.script) return;
  S.eff = Object.assign({}, S.eff, patch);
  S.script.settings = Object.assign({}, S.script.settings || {}, patch);
  queueSave({ settings: patch });
  const sc = $('#tp-scope'); if (sc) sc.textContent = '這份講稿使用自己的設定。';
  const rb = $('#tp-reset'); if (rb) rb.disabled = false;
}

// ── 動作 ─────────────────────────────────────────────────────────────────────
async function createScript() {
  try {
    await flushSave();
    const s = await api('POST', '/api/teleprompter', { title: '未命名講稿' });
    S.list.push({ id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt });
    S.q = ''; const q = $('#tp-q'); if (q) q.value = '';
    await selectScript(s.id);
    renderTitle(true);   // 新建完直接進入改名
  } catch (e) { toast('新增失敗', 'error'); }
}
// ── 從簡報匯入（BT4）──────────────────────────────────────────────────────────
const IMP = { decks: [], pick: null, busy: false };
function impMsg(t, err) { const m = $('#tp-imp-msg'); if (m) { m.textContent = t || ''; m.classList.toggle('tp-danger', !!err); } }
function renderImpList() {
  const box = $('#tp-imp-list'); if (!box) return;
  if (!IMP.decks.length) { box.innerHTML = '<div class="px-3 py-6 text-center text-sm tp-muted">這個工作區裡找不到含旁白的簡報</div>'; return; }
  box.innerHTML = IMP.decks.map((d, i) => '<button type="button" role="radio" class="tp-imp-it" data-i="' + i + '" aria-checked="' + (IMP.pick === i) + '">'
    + '<span><span class="tp-imp-n">' + esc(d.name) + '</span><span class="tp-imp-m">' + esc(d.path) + '　' + d.slides + ' 頁（' + d.withTranscript + ' 頁有旁白）</span></span></button>').join('');
}
async function openImport() {
  const dlg = $('#tp-imp-dlg'); if (!dlg) return;
  Object.assign(IMP, { decks: [], pick: null, busy: false });
  $('#tp-imp-title').value = ''; delete $('#tp-imp-title').dataset.touched; $('#tp-imp-go').disabled = true; impMsg('讀取簡報清單…');
  $('#tp-imp-list').innerHTML = '';
  if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  try {
    IMP.decks = await api('GET', '/api/teleprompter-import/decks'); impMsg('');
  } catch (e) { IMP.decks = []; impMsg('讀取簡報清單失敗，請稍後再試', true); }
  if (!$('#tp-imp-dlg') || !$('#tp-imp-dlg').open) return;
  renderImpList();
  const first = $('.tp-imp-it'); if (first) first.focus();
}
function closeImport() { const dlg = $('#tp-imp-dlg'); if (dlg && dlg.open) dlg.close(); }
function pickDeck(i) {
  IMP.pick = i; renderImpList();
  const d = IMP.decks[i], t = $('#tp-imp-title');
  if (d && t && !t.dataset.touched) t.value = d.name.replace(/\.html?$/i, '');
  $('#tp-imp-go').disabled = false;
}
async function doImport() {
  const d = IMP.decks[IMP.pick]; if (!d || IMP.busy) return;
  IMP.busy = true; $('#tp-imp-go').disabled = true; impMsg('匯入中…');
  try {
    await flushSave();
    const r = await api('POST', '/api/teleprompter-import', { path: d.path, title: $('#tp-imp-title').value.trim() });
    const s = r.script;
    S.list.push({ id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt });
    S.q = ''; const q = $('#tp-q'); if (q) q.value = '';
    closeImport();
    await selectScript(s.id);
    toast('已匯入 ' + r.chapters + ' 章' + (r.noNarration ? '（其中 ' + r.noNarration + ' 頁沒有旁白）' : '') + (r.truncated ? '；講稿太長，後面被截掉了' : ''), r.truncated ? 'error' : 'success');
  } catch (e) {
    impMsg(e.status === 403 ? '這個檔案不在目前的工作區內，無法匯入' : e.status === 404 ? '找不到這個簡報檔（可能已被移動或刪除）' : e.status === 422 ? '這個檔案裡找不到投影片' : '匯入失敗，請稍後再試', true);
    $('#tp-imp-go').disabled = false;
  }
  IMP.busy = false;
}
async function deleteScript() {
  const id = S.id; if (!id) return;
  const t = S.script ? S.script.title : '這筆';
  if (!window.confirm('刪除講稿「' + t + '」？此動作無法復原。')) return;
  clearTimeout(saveTimer); pendingPatch = null;
  try { await api('DELETE', '/api/teleprompter/' + encodeURIComponent(id)); }
  catch (e) { if (e.status !== 404) { toast('刪除失敗', 'error'); return; } }
  postToViewers({ type: 'deleted', id, workspace: wsHeader() });
  S.list = S.list.filter(x => x.id !== id);
  S.id = null; S.script = null; S.eff = null; S.loadError = false; ++loadSeq;
  renderList(); renderRight(); toast('已刪除', 'success');
}
async function saveWsDefault() {
  if (!S.eff) return;
  const { bg, textColor, barColor, fontSize, lineHeight, paddingX, focusPosition, overlapCount, windowMode, voiceFollow, voiceSensitivity } = S.eff;
  try {
    S.ws = Object.assign({}, S.ws || {}, await api('PUT', '/api/teleprompter-settings', { bg, textColor, barColor, fontSize, lineHeight, paddingX, focusPosition, overlapCount, windowMode, voiceFollow, voiceSensitivity }));
    toast('已設為本工作區的預設', 'success');
  } catch (e) { toast('儲存預設失敗', 'error'); }
}
async function resetToWsDefault() {
  if (!S.script) return;
  clearTimeout(saveTimer); pendingPatch = null; await saving;
  try {
    const r = await api('PUT', '/api/teleprompter/' + encodeURIComponent(S.id), { settings: null });
    S.script.settings = r.settings;
    await loadWs();
    const g = await api('GET', '/api/teleprompter/' + encodeURIComponent(S.id));
    S.eff = g.effective; renderSide(); notifyViewers({ id: S.id });
  } catch (e) { toast('改回預設失敗', 'error'); }
}

// ── 語音代收（BT3-3）：子母畫面拿不到麥克風時，由主頁收音、結果經 BroadcastChannel 傳進提詞視窗 ──────────
// 放在模組層級（不隨 view 卸載而關閉），這樣簡報在同一個分頁開起來、切離提詞器頁面時代收也不會斷；整頁關閉才結束。
const RELAY = { chan: null, rec: null, session: 0, ws: '' };
function relayStop(state) {
  if (RELAY.rec) { RELAY.rec.stop(); RELAY.rec = null; }
  if (state && RELAY.chan) RELAY.chan.postMessage({ type: 'voice-state', state, workspace: RELAY.ws });
}
function relayStart(m) {
  relayStop();
  RELAY.ws = m.workspace || '';
  if (!speechSupported(window)) { RELAY.chan.postMessage({ type: 'voice-state', state: 'unsupported', workspace: RELAY.ws }); return; }
  RELAY.rec = createRecognizer({
    lang: m.lang || 'zh-TW', win: window,
    onNewSession: () => { RELAY.session++; },
    onText: (text) => { RELAY.chan.postMessage({ type: 'speech', text, session: RELAY.session, workspace: RELAY.ws }); },
    onState: (state, detail) => { RELAY.chan.postMessage({ type: 'voice-state', state, detail, workspace: RELAY.ws }); },
  });
  RELAY.rec.start();
}
function relayInit() {
  if (RELAY.chan) return;
  try {
    RELAY.chan = new BroadcastChannel('hana-teleprompter');
    RELAY.chan.onmessage = (ev) => {
      const m = ev.data || {};
      if (m.type === 'voice-relay-req') relayStart(m);
      else if (m.type === 'voice-relay-stop') relayStop();
    };
    window.addEventListener('pagehide', () => relayStop('gone'));
  } catch (_) { RELAY.chan = null; }
}

// ── 開始提詞（D10）──────────────────────────────────────────────────────────
// 實際行為（Chrome／Edge 116+）：Document PiP 只能指定「內容大小」，位置由瀏覽器決定（通常貼在螢幕一角），
// 所以只記大小；退路彈出視窗可指定位置，會記大小與位置。視窗大小改了由提詞視窗自己存回工作區預設。
function viewerUrl(mode, layout) {
  const p = new URLSearchParams({ id: S.id, mode, layout });
  const w = wsHeader(); if (w) p.set('workspace', w);
  return '/teleprompter-viewer.html?' + p.toString();
}
function defaultSize() {
  const sw = screen.availWidth || 1280, sh = screen.availHeight || 800;
  const pref = (S.ws && S.ws.window) || {};
  return {
    width: pref.width >= 200 ? pref.width : Math.round(sw / 2),
    height: pref.height >= 100 ? pref.height : Math.round(sh / 3),
    left: pref.left, top: pref.top, sw, sh,
  };
}
function openPopup(layout) {
  const z = defaultSize(), ax = screen.availLeft || 0, ay = screen.availTop || 0;
  let w = z.width, h = z.height, l, t;
  if (layout === 'full') { w = z.sw; h = z.sh; l = ax; t = ay; }
  else if (layout === 'top') { w = z.sw; h = Math.round(z.sh / 2); l = ax; t = ay; }
  else if (layout === 'bottom') { w = z.sw; h = Math.round(z.sh / 2); l = ax; t = ay + z.sh - h; }
  else {   // 小視窗：記得的位置優先，否則放螢幕下緣中央
    l = z.left != null ? z.left : ax + Math.round((z.sw - w) / 2);
    t = z.top != null ? z.top : ay + z.sh - h - 40;
  }
  const win = window.open(viewerUrl(layout === 'popup' ? 'popup' : 'window', layout), 'hana-teleprompter',
    'popup=yes,width=' + w + ',height=' + h + ',left=' + Math.round(l) + ',top=' + Math.round(t));
  if (!win) { toast('瀏覽器擋住了彈出視窗，請允許本站的彈出視窗後再按一次', 'error'); return null; }
  try { win.focus(); } catch (_) { /* ignore */ }
  return win;
}
async function startTeleprompter() {
  if (!S.script) return;
  if (!scriptStats(S.script.text).speak) { toast('講稿是空的（或只有章節與舞台提示），沒有可以提詞的內容', 'error'); const ta = $('#tp-text'); if (ta) ta.focus(); return; }
  const mode = S.eff.windowMode;
  // 子母畫面要求「使用者剛按下」的狀態，所以先開視窗、再存檔、再載入內容。
  if (mode === 'POPUP' && pipSupported()) {
    const z = defaultSize();
    let pip = null;
    try { pip = await window.documentPictureInPicture.requestWindow({ width: z.width, height: z.height }); }
    catch (e) { pip = null; }
    if (pip) {
      await flushSave();
      pip.document.title = '提詞器';
      const st = pip.document.createElement('style'); st.textContent = 'html,body{margin:0;height:100%;overflow:hidden;background:#000}iframe{display:block;border:0;width:100%;height:100%}';
      pip.document.head.appendChild(st);
      const f = pip.document.createElement('iframe'); f.src = viewerUrl('pip', 'popup'); f.title = '提詞視窗'; f.allow = 'microphone';
      pip.document.body.appendChild(f);
      f.addEventListener('load', () => { try { f.contentWindow.focus(); } catch (_) { /* ignore */ } });
      return;
    }
    // 開不起來（例如不是使用者操作觸發）→ 退回彈出視窗，並讓使用者知道
  }
  await flushSave();
  const win = openPopup(mode === 'POPUP' ? 'popup' : mode.toLowerCase());
  if (win && mode === 'POPUP') toast('此瀏覽器無法置頂，簡報全螢幕時提詞視窗可能被蓋住', 'error');
}

// ── 事件 ─────────────────────────────────────────────────────────────────────
function onClick(e) {
  const t = e.target;
  const li = t.closest('.tp-li'); if (li) { selectScript(li.dataset.id); return; }
  if (t.closest('#tp-new')) { createScript(); return; }
  if (t.closest('#tp-imp')) { openImport(); return; }
  if (t.closest('#tp-imp-cancel')) { closeImport(); return; }
  if (t.closest('#tp-imp-go')) { doImport(); return; }
  const di = t.closest('.tp-imp-it'); if (di) { pickDeck(Number(di.dataset.i)); return; }
  if (t.closest('#tp-title')) { renderTitle(true); return; }
  if (t.closest('#tp-del')) { deleteScript(); return; }
  if (t.closest('#tp-start')) { startTeleprompter(); return; }
  const m = t.closest('[data-mode]'); if (m) { setSetting({ windowMode: m.dataset.mode }); renderSide(); return; }
  if (t.closest('#tp-set-default')) { saveWsDefault(); return; }
  if (t.closest('#tp-reset')) { resetToWsDefault(); return; }
}
function onInput(e) {
  const t = e.target;
  if (t.id === 'tp-q') { S.q = t.value; renderList(); return; }
  if (t.id === 'tp-imp-title') { t.dataset.touched = '1'; return; }
  if (t.id === 'tp-text' && S.script) {
    S.script.text = t.value; queueSave({ text: t.value });
    const el = $('#tp-stats'); if (el) el.textContent = statsText(scriptStats(t.value));
    return;
  }
  if (t.dataset && t.dataset.key) { const v = Number(t.value); paintSliderOut(t.dataset.key, v); setSetting({ [t.dataset.key]: v }); return; }
  if (t.dataset && t.dataset.color) {
    const v = t.value.toUpperCase(); const code = t.parentElement.querySelector('code'); if (code) code.textContent = v;
    setSetting({ [t.dataset.color]: v });
  }
}
function onChange(e) {
  if (e.target.id === 'tp-sort') { S.sort = e.target.value; renderList(); return; }
  if (e.target.id === 'tp-voice') setSetting({ voiceFollow: !!e.target.checked });
}
function onPageHide() {   // 分頁關閉／重新整理時，還沒送出的編輯用 keepalive 補送
  if (!pendingPatch || !S.script) return;
  try { fetch('/api/teleprompter/' + encodeURIComponent(S.script.id), { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(pendingPatch), keepalive: true }); pendingPatch = null; } catch (_) { /* ignore */ }
}

const STYLE = `
.tp{--tp-pri:#0e7490;--tp-pri-h:#155e75;--tp-on:#fff;--tp-soft:#ecfeff;--tp-text:#1e293b;--tp-mut:#64748b;--tp-bg:#fff;--tp-sur:#f8fafc;--tp-bd:#e2e8f0;--tp-dng:#b91c1c;--tp-dng-bg:#fef2f2;color:var(--tp-text)}
.dark .tp{--tp-pri:#22d3ee;--tp-pri-h:#67e8f9;--tp-on:#082f49;--tp-soft:#083344;--tp-text:#e2e8f0;--tp-mut:#94a3b8;--tp-bg:#0f172a;--tp-sur:#0a0e1a;--tp-bd:#334155;--tp-dng:#f87171;--tp-dng-bg:#2a1215}
.tp *{box-sizing:border-box}
.tp-muted{color:var(--tp-mut)}.tp-danger{color:var(--tp-dng)}
.tp code{font:12px Consolas,"Courier New",monospace;background:var(--tp-sur);border:1px solid var(--tp-bd);border-radius:4px;padding:0 4px}
.tp-left{background:var(--tp-bg);border-right:1px solid var(--tp-bd)}
.tp-search{width:100%;height:36px;border:1px solid var(--tp-bd);border-radius:8px;background:var(--tp-bg);color:var(--tp-text);padding:0 10px 0 32px;font-size:13px}
.tp-select{height:36px;border:1px solid var(--tp-bd);border-radius:8px;background:var(--tp-bg);color:var(--tp-text);padding:0 8px;font-size:13px;max-width:130px}
.tp :is(button,input,select,textarea):focus-visible{outline:2px solid var(--tp-pri);outline-offset:2px}
.tp-li{display:block;width:100%;text-align:left;padding:10px 12px;border-radius:8px;border:0;border-left:3px solid transparent;background:transparent;color:var(--tp-text);cursor:pointer}
.tp-li:hover{background:var(--tp-sur)}
.tp-li.on{background:var(--tp-soft);border-left-color:var(--tp-pri)}
.tp-li-t{display:block;font-size:14px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.tp-li-d{display:block;font-size:12px;color:var(--tp-mut);margin-top:1px}
.tp-btn{display:inline-flex;align-items:center;gap:6px;height:36px;padding:0 14px;border-radius:8px;font-size:14px;font-weight:600;border:1px solid var(--tp-bd);background:var(--tp-bg);color:var(--tp-text);cursor:pointer;white-space:nowrap}
.tp-btn:hover{background:var(--tp-sur)}
.tp-btn:disabled{opacity:.5;cursor:not-allowed}
.tp-btn-sm{height:32px;padding:0 10px;font-size:13px}
.tp-btn-primary{background:var(--tp-pri);border-color:var(--tp-pri);color:var(--tp-on)}
.tp-btn-primary:hover{background:var(--tp-pri-h);border-color:var(--tp-pri-h)}
.tp-btn-danger{color:var(--tp-dng);border-color:var(--tp-dng);background:transparent}
.tp-btn-danger:hover{background:var(--tp-dng-bg)}
.tp-new{width:100%;justify-content:center;color:var(--tp-pri);border-color:var(--tp-pri);background:var(--tp-soft)}
.tp-imp{width:100%;justify-content:center;margin-top:8px}
.tp-dlg{border:1px solid var(--tp-bd);border-radius:12px;padding:0;background:var(--tp-bg);color:var(--tp-text);width:min(520px,calc(100vw - 32px));max-height:calc(100vh - 48px)}
.tp-dlg::backdrop{background:rgba(2,6,23,.55)}
.tp-dlg-b{padding:18px 20px;display:flex;flex-direction:column;max-height:calc(100vh - 50px)}
.tp-dlg-h{font-size:16px;font-weight:700;margin:0 0 6px}
.tp-imp-list{border:1px solid var(--tp-bd);border-radius:8px;overflow-y:auto;max-height:min(280px,40vh);margin-top:8px;background:var(--tp-sur)}
.tp-imp-it{display:flex;align-items:flex-start;gap:8px;width:100%;text-align:left;padding:8px 10px;border:0;border-bottom:1px solid var(--tp-bd);background:transparent;color:var(--tp-text);cursor:pointer}
.tp .tp-imp-it:focus-visible{outline-offset:-3px}
.tp-dlg .tp-title-in{font-size:14px;font-weight:500;width:100%}
.tp-imp-it:last-child{border-bottom:0}
.tp-imp-it:hover{background:var(--tp-bg)}
.tp-imp-it[aria-checked="true"]{background:var(--tp-soft);box-shadow:inset 3px 0 0 var(--tp-pri)}
.tp-imp-n{display:block;font-size:13px;font-weight:600;word-break:break-all}
.tp-imp-m{display:block;font-size:12px;color:var(--tp-mut);word-break:break-all}
.tp-vsep{width:1px;height:24px;background:var(--tp-bd)}
.tp-lbl{font-size:13px;font-weight:600;color:var(--tp-mut)}
.tp-head{padding:14px 20px;border-bottom:1px solid var(--tp-bd);background:var(--tp-bg)}
.tp-title{display:inline-flex;align-items:center;gap:8px;max-width:100%;border:0;background:transparent;color:var(--tp-text);font-size:20px;font-weight:700;padding:2px 6px;margin-left:-6px;border-radius:8px;cursor:text;text-align:left;overflow-wrap:anywhere}
.tp-title:hover{background:var(--tp-sur)}
.tp-title-ic{color:var(--tp-mut);display:inline-flex}
.tp-title-in{width:100%;max-width:420px;height:36px;font-size:18px;font-weight:700;border:1px solid var(--tp-pri);border-radius:8px;padding:0 8px;background:var(--tp-bg);color:var(--tp-text)}
.tp-body{flex:1;min-height:0;display:flex}
.tp-editor{flex:1;min-width:0;display:flex;flex-direction:column;padding:14px 16px;background:var(--tp-sur)}
.tp-ta{flex:1;min-height:200px;width:100%;resize:none;border:1px solid var(--tp-bd);border-radius:8px;background:var(--tp-bg);color:var(--tp-text);font:15px/1.75 "Microsoft JhengHei","Noto Sans TC",system-ui,sans-serif;padding:12px 14px}
.tp-side{width:300px;flex-shrink:0;overflow-y:auto;border-left:1px solid var(--tp-bd);background:var(--tp-bg);padding:6px 16px 16px}
.tp-sec{padding:12px 0;border-bottom:1px solid var(--tp-bd)}
.tp-sec:last-child{border-bottom:0}
.tp-sec-h{font-size:13px;font-weight:700;margin-bottom:8px}
.tp-ctl{margin-bottom:8px}
.tp-out{font-size:13px;font-variant-numeric:tabular-nums;color:var(--tp-text)}
.tp-range{width:100%;accent-color:var(--tp-pri);height:24px;margin:0}
.tp-seg{display:flex;border:1px solid var(--tp-bd);border-radius:8px;overflow:hidden;background:var(--tp-bg)}
.tp-seg button{flex:1;height:34px;padding:0 6px;border:0;border-right:1px solid var(--tp-bd);background:transparent;color:var(--tp-text);font-size:13px;cursor:pointer}
.tp-seg button:last-child{border-right:0}
.tp-seg button:hover{background:var(--tp-sur)}
.tp-seg button[aria-pressed="true"]{background:var(--tp-pri);color:var(--tp-on);font-weight:700}
.tp-seg button:focus-visible{outline-offset:-2px}
.tp-sw{display:flex;align-items:center;gap:8px;min-height:32px;font-size:13px;cursor:pointer}
.tp-sw input{width:18px;height:18px;accent-color:var(--tp-pri);margin:0;cursor:pointer}
.tp-help{font-size:12px;line-height:1.5;color:var(--tp-mut);margin:8px 0 0}
.tp-colors{display:grid;grid-template-columns:1fr;gap:6px}
.tp-color{display:flex;align-items:center;gap:8px;height:36px;border:1px solid var(--tp-bd);border-radius:8px;padding:0 8px;font-size:13px;cursor:pointer}
.tp-color input{width:28px;height:24px;border:0;padding:0;background:transparent;cursor:pointer}
.tp-color span{flex:1}
@media (max-width:1023px){
  .tp-body{flex-direction:column;overflow-y:auto}
  .tp-editor{flex:none}
  .tp-ta{min-height:260px}
  .tp-side{width:100%;border-left:0;border-top:1px solid var(--tp-bd);overflow:visible}
}
@media (max-width:767px){
  .tp-root{flex-direction:column}
  .tp-left{width:100%!important;max-height:36%;border-right:0;border-bottom:1px solid var(--tp-bd)}
  .tp-head{padding:12px}
}
@media (prefers-reduced-motion:reduce){.tp *{transition:none!important}}
`;

const PANEL = '<style>' + STYLE + '</style>'
  + '<section class="tp tp-root flex-1 overflow-hidden flex h-full bg-slate-50/50 dark:bg-slate-900/40">'
  + '<div class="tp-left w-72 flex-shrink-0 flex flex-col">'
  +   '<div class="p-3 flex items-center gap-2" style="border-bottom:1px solid var(--tp-bd)">'
  +     '<div class="relative flex-1 min-w-0"><i data-lucide="search" class="absolute left-3 top-[11px] h-3.5 w-3.5 tp-muted"></i>'
  +     '<input id="tp-q" type="search" class="tp-search" placeholder="搜尋講稿…" aria-label="搜尋講稿"></div>'
  +     '<select id="tp-sort" class="tp-select" aria-label="排序"><option value="created-desc">建立時間 新→舊</option><option value="created-asc">建立時間 舊→新</option><option value="title">名稱</option></select>'
  +   '</div>'
  +   '<div id="tp-list" class="flex-1 overflow-y-auto p-2"></div>'
  +   '<div class="p-3" style="border-top:1px solid var(--tp-bd)"><button type="button" id="tp-new" class="tp-btn tp-new"><i data-lucide="plus" class="h-4 w-4"></i>新增講稿</button>'
  +   '<button type="button" id="tp-imp" class="tp-btn tp-btn-sm tp-imp" title="讀簡報每一頁的旁白，一頁一章建成新講稿"><i data-lucide="presentation" class="h-4 w-4"></i>從簡報匯入</button></div>'
  + '</div>'
  + '<div id="tp-right" class="flex-1 min-w-0 flex flex-col min-h-0"></div>'
  + '<dialog id="tp-imp-dlg" class="tp-dlg" aria-labelledby="tp-imp-h">'
  +   '<div class="tp-dlg-b"><h2 id="tp-imp-h" class="tp-dlg-h">從簡報匯入講稿</h2>'
  +   '<p class="tp-help">讀簡報每一頁的旁白（<code>data-transcript</code>），一頁一章；太長的旁白會依句號、問號、驚嘆號切成多行（每行約 30 字）。</p>'
  +   '<div id="tp-imp-list" class="tp-imp-list" role="radiogroup" aria-label="簡報檔"></div>'
  +   '<label for="tp-imp-title" class="tp-lbl mt-3 block">講稿名稱</label>'
  +   '<input id="tp-imp-title" class="tp-title-in" maxlength="200" placeholder="預設用簡報檔名">'
  +   '<p id="tp-imp-msg" class="tp-help" role="status" aria-live="polite"></p>'
  +   '<div class="flex justify-end gap-2 mt-3"><button type="button" id="tp-imp-cancel" class="tp-btn">取消</button>'
  +   '<button type="button" id="tp-imp-go" class="tp-btn tp-btn-primary" disabled>匯入</button></div></div>'
  + '</dialog>'
  + '</section>';

let handlers = null;
export function mount(root /* , ctx */) {
  container = root;
  if (typeof window.showPanel === 'function') window.showPanel('__view_root__');
  root.classList.remove('hidden');
  if (typeof window.highlightMenuBtn === 'function') window.highlightMenuBtn('menu-teleprompter');
  const pathEl = document.getElementById('header-file-path'); if (pathEl) pathEl.innerText = '提詞器';
  const titleEl = document.getElementById('header-file-title'); if (titleEl) titleEl.innerText = '一面看簡報、一面看講稿';
  const vscodeEl = document.getElementById('btn-vscode'); if (vscodeEl) vscodeEl.href = '#';
  const savedEl = document.getElementById('last-saved'); if (savedEl) savedEl.classList.add('hidden');
  const backEl = document.getElementById('btn-back'); if (backEl) backEl.classList.add('hidden');

  Object.assign(S, { list: [], q: '', id: null, script: null, eff: null, loadError: false, saveState: 'idle' });
  pendingPatch = null; ++loadSeq;
  root.innerHTML = PANEL;
  handlers = { click: onClick, input: onInput, change: onChange };
  for (const k in handlers) root.addEventListener(k, handlers[k]);
  window.addEventListener('pagehide', onPageHide);
  relayInit();
  try {
    chan = new BroadcastChannel('hana-teleprompter');
    chan.onmessage = (ev) => { const m = ev.data || {}; if (m.type === 'win' && S.ws) S.ws.window = m.window; };   // 提詞視窗改了大小 → 更新記憶
  } catch (_) { chan = null; }
  $('#tp-sort').value = S.sort;
  renderRight();
  refreshIcons();
  loadWs(); loadList();
}

export function unmount() {
  if (S.script && pendingPatch) flushSave();   // 離開前把還沒送出的編輯送出（單頁內切換，fetch 不會被中止）
  window.removeEventListener('pagehide', onPageHide);
  if (chan) { try { chan.close(); } catch (_) { /* ignore */ } chan = null; }
  if (container) {
    for (const k in (handlers || {})) container.removeEventListener(k, handlers[k]);
    container.classList.add('hidden'); container.innerHTML = '';
  }
  handlers = null; container = null;
}

// SPEC-view-chat-context.md — 頭像對話脈絡：目前選中的講稿（server 的 CHAT_CONTEXT_PROVIDERS.teleprompter 依 scriptId 現讀全文注入）。
export function getChatContext() {
  if (S.script) return { kind: 'teleprompter', key: 'teleprompter:' + S.script.id, label: '提詞器：' + S.script.title, payload: { scriptId: S.script.id } };
  return { kind: 'teleprompter', key: 'teleprompter:list', label: '提詞器', payload: {} };
}

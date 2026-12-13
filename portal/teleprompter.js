'use strict';
// Teleprompter（提詞器）persistence — SPEC-barcode-teleprompter.md §4.2。
// 每個工作區自己的目錄樹：只寫 <workspace>/.harness/teleprompter/，絕不跨工作區。
//   index.json      清單目錄（共用 list-index 格式，SPEC-list-index.md）
//   <scriptId>.json 一份講稿一個檔 { id, title, createdAt, updatedAt, text, settings? }（真相）
//   settings.json   本工作區預設顯示設定（講稿沒有自己的 settings 時套用）＋最後一次提詞視窗大小位置
// 寫入：同一個檔一條排隊（讀最新→套用→暫存檔換名寫回），沿用 barcodes.js／notes.js 的做法。
const fs   = require('fs');
const path = require('path');
const listIndex = require('./list-index');

const MAX_TEXT_LEN = 500000;
const MAX_TITLE_LEN = 200;
const ID_RE = /^tp_[A-Za-z0-9_]+$/;
const WINDOW_MODES = ['POPUP', 'FULL', 'TOP', 'BOTTOM'];   // POPUP＝預設小視窗（D10）；其餘為進階「顯示區域」

// 顯示設定欄位（沿用 g8d 原規格 SPEC-TELEPROMPTER.md §3.4 改 camelCase；BT2 用到的＋之後語音跟讀預留的）
const DISPLAY_DEFAULTS = {
  bg: '#000000',          // teleprompter_bg
  textColor: '#FFFFFF',   // teleprompter_text
  barColor: '#FFFFE0',    // teleprompter_bar（焦點線）
  fontSize: 48,           // font_size（px，視窗太矮時會自動縮小）
  lineHeight: 1.5,        // line_height
  paddingX: 10,           // padding_x（左右留白 %，0–40）
  overlapCount: 1,        // overlap_count（翻頁保留上一頁行數）
  scrollSpeed: 300,       // scroll_speed（ms）
  focusPosition: 50,      // focus_position（%，10–90）；小視窗以置中較自然，原預設 35 適合全螢幕大畫面
  windowMode: 'POPUP',    // window_mode：原 FULL/TOP/BOTTOM，新增 POPUP（D10 小視窗）
  voiceFollow: false,     // BT3：語音跟讀開關（預設關：開啟時瀏覽器會要求麥克風權限）
  voiceSensitivity: 0.8,  // BT3：跟讀寬鬆度 0～1（越高越容易判定唸完）
  voiceLang: 'zh-TW',     // BT3：辨識語言
};
const WINDOW_DEFAULTS = { width: 0, height: 0, left: null, top: null };   // 0＝照螢幕比例算（約半寬、1/3 高）

function dirOf(root) { return path.join(root, '.harness', 'teleprompter'); }
function indexPath(root) { return path.join(dirOf(root), 'index.json'); }
function settingsPath(root) { return path.join(dirOf(root), 'settings.json'); }
function isValidId(id) { return typeof id === 'string' && ID_RE.test(id); }
function scriptPath(root, id) {
  if (!isValidId(id)) throw Object.assign(new Error('invalid id'), { status: 400 });
  return path.join(dirOf(root), id + '.json');
}
function genId() { return 'tp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8); }

// ── 欄位整理（讀取容錯＋寫入驗證共用）────────────────────────────────────────
function clampNum(v, lo, hi, dflt, int) {
  let n = Number(v);
  if (v === null || v === '' || typeof v === 'boolean' || !Number.isFinite(n)) return dflt;
  if (int) n = Math.round(n);
  return Math.min(hi, Math.max(lo, n));
}
function hex(v, dflt) {
  if (typeof v !== 'string') return dflt;
  const m = v.trim().match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);
  if (!m) return dflt;
  return m[1].length === 3 ? '#' + m[1].split('').map(c => c + c).join('').toUpperCase() : '#' + m[1].toUpperCase();
}
// 只挑「有給且合法」的欄位（用於講稿覆寫）；缺欄不補預設，由呼叫端疊在預設上。
function pickDisplay(raw) {
  const o = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return o;
  const D = DISPLAY_DEFAULTS;
  const set = (k, v) => { if (v !== undefined) o[k] = v; };
  const col = (k) => { const h = hex(raw[k], null); if (h) o[k] = h; };
  col('bg'); col('textColor'); col('barColor');
  const num = (k, lo, hi, int) => { if (raw[k] !== undefined) { const n = clampNum(raw[k], lo, hi, null, int); if (n !== null) o[k] = n; } };
  num('fontSize', 12, 200, true); num('lineHeight', 1, 3, false); num('paddingX', 0, 40, true);
  num('overlapCount', 0, 5, true); num('scrollSpeed', 0, 2000, true); num('focusPosition', 10, 90, true);
  num('voiceSensitivity', 0, 1, false);
  if (WINDOW_MODES.includes(raw.windowMode)) set('windowMode', raw.windowMode);
  if (typeof raw.voiceFollow === 'boolean') set('voiceFollow', raw.voiceFollow);
  if (typeof raw.voiceLang === 'string' && /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/.test(raw.voiceLang)) set('voiceLang', raw.voiceLang);
  void D;
  return o;
}
function normDisplay(raw) { return Object.assign({}, DISPLAY_DEFAULTS, pickDisplay(raw)); }
function normWindow(raw) {
  const w = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  const pos = (v) => { if (v === null || v === undefined || v === '') return null; const n = Math.round(Number(v)); return Number.isFinite(n) ? Math.min(20000, Math.max(-20000, n)) : null; };
  return {
    width: clampNum(w.width, 0, 10000, 0, true) >= 200 ? clampNum(w.width, 0, 10000, 0, true) : 0,
    height: clampNum(w.height, 0, 10000, 0, true) >= 100 ? clampNum(w.height, 0, 10000, 0, true) : 0,
    left: pos(w.left), top: pos(w.top),
  };
}
// 工作區預設：{ ...顯示欄位, window:{width,height,left,top} }。任何壞的東西都退回預設。
function normSettings(raw) {
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {};
  return Object.assign(normDisplay(r), { window: normWindow(r.window) });
}
function normalizeScript(raw, id) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const now = new Date().toISOString();
  const s = {
    id,
    title: String(raw.title == null ? '' : raw.title).slice(0, MAX_TITLE_LEN),
    createdAt: raw.createdAt || raw.updatedAt || now,
    updatedAt: raw.updatedAt || raw.createdAt || now,
    text: String(raw.text == null ? '' : raw.text).slice(0, MAX_TEXT_LEN),
  };
  const ov = pickDisplay(raw.settings);
  s.settings = Object.keys(ov).length ? ov : null;   // null＝沿用工作區預設
  return s;
}
function metaOf(s) { return { id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt }; }

// ── 讀 ─────────────────────────────────────────────────────────────────────
async function readScript(root, id) {
  let p;
  try { p = scriptPath(root, id); } catch (_) { return null; }
  try { return normalizeScript(JSON.parse(await fs.promises.readFile(p, 'utf8')), id); } catch (_) { return null; }
}
function readScriptSync(root, id) {
  try { return normalizeScript(JSON.parse(fs.readFileSync(scriptPath(root, id), 'utf8')), id); } catch (_) { return null; }
}
async function readSettings(root) {
  try { return normSettings(JSON.parse(await fs.promises.readFile(settingsPath(root), 'utf8'))); } catch (_) { return normSettings(null); }
}
// 講稿實際生效的顯示設定＝預設 ← 工作區預設 ← 講稿覆寫
function effectiveOf(script, wsSettings) {
  return Object.assign({}, normDisplay(wsSettings), (script && script.settings) || {});
}

// ── 清單目錄 ─────────────────────────────────────────────────────────────────
function byCreated(a, b) {
  return String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || String(a.id).localeCompare(String(b.id));
}
async function scriptIds(root) {
  try {
    return (await fs.promises.readdir(dirOf(root), { withFileTypes: true }))
      .filter(d => d.isFile() && /^tp_[A-Za-z0-9_]+\.json$/.test(d.name)).map(d => d.name.slice(0, -5));
  } catch (_) { return []; }
}
async function scanScripts(root) {
  const out = await listIndex.eachYield(await scriptIds(root), async (id) => {
    const s = await readScript(root, id);    // 壞檔 → null → 略過
    return s ? metaOf(s) : undefined;
  });
  return out.sort(byCreated);
}
function getIdx(root) {
  if (!root) return null;
  return listIndex.open({
    kind: 'teleprompter',
    indexPath: indexPath(root),
    workspace: root,
    scanSource: () => scanScripts(root),
    fingerprintSource: async () => listIndex.idSetFingerprint(await scriptIds(root)),
    sort: byCreated,
  });
}
async function listScripts(root) {
  const r = await getIdx(root).list();
  if (!r.fallback) return r;
  if (!fs.existsSync(dirOf(root))) return { items: [], fallback: true };
  return { items: await scanScripts(root), fallback: true };
}
function registerIndexKind() {
  listIndex.registerIndexKind('teleprompter', (wsRoot) => (fs.existsSync(dirOf(wsRoot)) ? getIdx(wsRoot) : null));
}

// ── 寫（同檔排隊＋原子寫入）────────────────────────────────────────────────────
const queues = new Map();
function enqueue(file, job) {
  const prev = queues.get(file) || Promise.resolve();
  const run = prev.then(job);
  const tail = run.catch(() => {});
  queues.set(file, tail);
  tail.then(() => { if (queues.get(file) === tail) queues.delete(file); });
  return run;
}
async function writeScriptFile(root, s) {
  await listIndex.writeAtomic(scriptPath(root, s.id), JSON.stringify(s, null, 2));
}

async function createScript(root, data) {
  data = data || {};
  const now = new Date().toISOString();
  const id = genId();
  const s = normalizeScript({
    title: String(data.title || '').trim() || '未命名講稿',
    createdAt: now, updatedAt: now, text: data.text, settings: data.settings,
  }, id);
  await enqueue(scriptPath(root, id), () => writeScriptFile(root, s));
  await getIdx(root).upsert(metaOf(s));
  return s;
}

// patch：{title?, text?, settings?}。settings 給 null＝清掉覆寫、回到工作區預設；給物件＝與現有覆寫合併。
async function updateScript(root, id, patch) {
  patch = patch || {};
  const file = scriptPath(root, id);
  const s = await enqueue(file, async () => {
    const cur = await readScript(root, id);
    if (!cur) return null;
    if ('title' in patch) cur.title = String(patch.title == null ? '' : patch.title).trim().slice(0, MAX_TITLE_LEN) || cur.title;
    if ('text' in patch) cur.text = String(patch.text == null ? '' : patch.text).slice(0, MAX_TEXT_LEN);
    if ('settings' in patch) {
      if (patch.settings === null) cur.settings = null;
      else { const m = Object.assign({}, cur.settings || {}, pickDisplay(patch.settings)); cur.settings = Object.keys(m).length ? m : null; }
    }
    cur.updatedAt = new Date().toISOString();
    await writeScriptFile(root, cur);
    return cur;
  });
  if (s) await getIdx(root).upsert(metaOf(s));
  return s;
}

async function deleteScript(root, id) {
  const file = scriptPath(root, id);
  const existed = await enqueue(file, async () => {
    try { await fs.promises.unlink(file); return true; } catch (e) { return e && e.code === 'ENOENT' ? false : Promise.reject(e); }
  });
  if (existed) await getIdx(root).remove(id);
  return existed;
}

// 工作區預設：patch 為顯示欄位（可部分）與／或 window。合併後整份重新驗證再寫。
async function updateSettings(root, patch) {
  patch = (patch && typeof patch === 'object') ? patch : {};
  const file = settingsPath(root);
  return enqueue(file, async () => {
    const cur = await readSettings(root);
    const next = Object.assign({}, cur, pickDisplay(patch));
    if (patch.window && typeof patch.window === 'object') next.window = Object.assign({}, cur.window, patch.window);
    const out = normSettings(next);
    await listIndex.writeAtomic(file, JSON.stringify(out, null, 2));
    return out;
  });
}

module.exports = {
  DISPLAY_DEFAULTS, WINDOW_DEFAULTS, WINDOW_MODES, MAX_TEXT_LEN, dirOf, indexPath, settingsPath, isValidId,
  normSettings, normDisplay, normalizeScript, effectiveOf,
  listScripts, readScript, readScriptSync, createScript, updateScript, deleteScript, scanScripts,
  readSettings, updateSettings, registerIndexKind,
};

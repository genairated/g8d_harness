'use strict';
// Barcode sets（條碼產生器）persistence — SPEC-barcode-teleprompter.md §3.2。
// 和白板一樣是「每個工作區自己的目錄樹」：只寫 <workspace>/.harness/barcodes/，絕不跨工作區。
//   index.json      清單目錄（共用 list-index 格式，SPEC-list-index.md）
//   <setId>.json    一個條碼集一個檔（真相；目錄壞了可從這些檔重建）
// 寫入：同一個檔一條排隊（讀最新→套用→暫存檔換名寫回），沿用 notes.js 的做法。
const fs   = require('fs');
const path = require('path');
const listIndex = require('./list-index');

const MAX_ITEMS = 1000;          // 沿用原系統 BR-AUX-VAL-01
const MAX_VALUE_LEN = 500;
const MAX_TITLE_LEN = 200;
const FORMATS = ['CODE39', 'QR'];
const ID_RE = /^bc_[A-Za-z0-9_]+$/;

function barcodesDir(root) { return path.join(root, '.harness', 'barcodes'); }
function indexPath(root) { return path.join(barcodesDir(root), 'index.json'); }
function isValidId(id) { return typeof id === 'string' && ID_RE.test(id); }
function setPath(root, id) {
  if (!isValidId(id)) throw Object.assign(new Error('invalid id'), { status: 400 });
  return path.join(barcodesDir(root), id + '.json');
}

function genSetId() { return 'bc_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8); }
function genItemId() { return 'it_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

// ── 欄位整理（讀取容錯＋寫入驗證共用）────────────────────────────────────────
function clampInt(v, lo, hi, dflt) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
}
function normLayout(l) {
  l = (l && typeof l === 'object') ? l : {};
  return { perRow: clampInt(l.perRow, 2, 6, 3), showText: l.showText !== false, height: clampInt(l.height, 20, 200, 60) };
}
function normItems(items) {
  if (!Array.isArray(items)) return [];
  const seen = new Set(), out = [];
  for (const it of items) {
    if (out.length >= MAX_ITEMS) break;
    if (it == null) continue;
    const value = String(typeof it === 'object' ? (it.value == null ? '' : it.value) : it).slice(0, MAX_VALUE_LEN);
    let id = typeof it === 'object' && typeof it.id === 'string' && it.id && !seen.has(it.id) ? it.id : genItemId();
    while (seen.has(id)) id = genItemId();
    seen.add(id);
    out.push({ id, value });
  }
  return out;
}
// 把任何讀到的東西整理成合法條碼集；缺欄補預設、多欄忽略。id 對不上檔名則視為壞檔（回 null）。
function normalizeSet(raw, id) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const now = new Date().toISOString();
  return {
    id,
    title: String(raw.title == null ? '' : raw.title).slice(0, MAX_TITLE_LEN),
    createdAt: raw.createdAt || raw.updatedAt || now,
    updatedAt: raw.updatedAt || raw.createdAt || now,
    format: FORMATS.includes(raw.format) ? raw.format : 'CODE39',
    layout: normLayout(raw.layout),
    items: normItems(raw.items),
  };
}
function metaOf(s) {
  return { id: s.id, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt, format: s.format, count: s.items.length };
}

// ── 讀 ─────────────────────────────────────────────────────────────────────
// 單筆（非同步）。不存在或壞檔 → null，呼叫端回 404；不丟錯，整頁不會因為一個壞檔掛掉。
async function readSet(root, id) {
  let p;
  try { p = setPath(root, id); } catch (_) { return null; }
  try { return normalizeSet(JSON.parse(await fs.promises.readFile(p, 'utf8')), id); } catch (_) { return null; }
}
// 同步版（只給頭像對話注入用）
function readSetSync(root, id) {
  try { return normalizeSet(JSON.parse(fs.readFileSync(setPath(root, id), 'utf8')), id); } catch (_) { return null; }
}

// ── 清單目錄 ─────────────────────────────────────────────────────────────────
function byCreated(a, b) {
  return String(a.createdAt || '').localeCompare(String(b.createdAt || '')) || String(a.id).localeCompare(String(b.id));
}
async function setIds(root) {
  try {
    return (await fs.promises.readdir(barcodesDir(root), { withFileTypes: true }))
      .filter(d => d.isFile() && /^bc_[A-Za-z0-9_]+\.json$/.test(d.name)).map(d => d.name.slice(0, -5));
  } catch (_) { return []; }
}
async function scanSets(root) {
  const ids = await setIds(root);
  const out = await listIndex.eachYield(ids, async (id) => {
    const s = await readSet(root, id);     // 壞檔 → null → 略過
    return s ? metaOf(s) : undefined;
  });
  return out.sort(byCreated);
}
function getIdx(root) {
  if (!root) return null;
  return listIndex.open({
    kind: 'barcodes',
    indexPath: indexPath(root),
    workspace: root,
    scanSource: () => scanSets(root),
    fingerprintSource: async () => listIndex.idSetFingerprint(await setIds(root)),
    sort: byCreated,
  });
}
// 清單：先讀目錄；目錄缺／壞就直接掃檔案（保底，模組已排重建），回 { items, fallback }。
async function listSets(root) {
  const r = await getIdx(root).list();
  if (!r.fallback) return r;
  if (!fs.existsSync(barcodesDir(root))) return { items: [], fallback: true };
  return { items: await scanSets(root), fallback: true };
}
function registerIndexKind() {
  listIndex.registerIndexKind('barcodes', (wsRoot) => (fs.existsSync(barcodesDir(wsRoot)) ? getIdx(wsRoot) : null));
}

// ── 寫（同檔排隊＋原子寫入）────────────────────────────────────────────────────
const queues = new Map();   // 檔案路徑 → 排隊尾端 Promise
function enqueue(file, job) {
  const prev = queues.get(file) || Promise.resolve();
  const run = prev.then(job);
  const tail = run.catch(() => {});
  queues.set(file, tail);
  tail.then(() => { if (queues.get(file) === tail) queues.delete(file); });
  return run;
}
async function writeSetFile(root, s) {
  await listIndex.writeAtomic(setPath(root, s.id), JSON.stringify(s, null, 2));
}

async function createSet(root, data) {
  data = data || {};
  const now = new Date().toISOString();
  const id = genSetId();
  const s = normalizeSet({
    title: String(data.title || '').trim() || '未命名條碼集',
    createdAt: now, updatedAt: now,
    format: data.format, layout: data.layout, items: data.items,
  }, id);
  await enqueue(setPath(root, id), () => writeSetFile(root, s));
  await getIdx(root).upsert(metaOf(s));      // 業務檔先寫成功、再更新目錄；目錄失敗不影響業務
  return s;
}

// patch：{title?, format?, layout?, items?}。回傳更新後的條碼集；不存在 → null。
async function updateSet(root, id, patch) {
  patch = patch || {};
  const file = setPath(root, id);
  const s = await enqueue(file, async () => {
    const cur = await readSet(root, id);
    if (!cur) return null;
    if ('title' in patch) cur.title = String(patch.title == null ? '' : patch.title).trim().slice(0, MAX_TITLE_LEN) || cur.title;
    if ('format' in patch && FORMATS.includes(patch.format)) cur.format = patch.format;
    if ('layout' in patch) cur.layout = normLayout(Object.assign({}, cur.layout, patch.layout));
    if ('items' in patch) cur.items = normItems(patch.items);
    cur.updatedAt = new Date().toISOString();
    await writeSetFile(root, cur);
    return cur;
  });
  if (s) await getIdx(root).upsert(metaOf(s));
  return s;
}

async function deleteSet(root, id) {
  const file = setPath(root, id);
  const existed = await enqueue(file, async () => {
    try { await fs.promises.unlink(file); return true; } catch (e) { return e && e.code === 'ENOENT' ? false : Promise.reject(e); }
  });
  if (existed) await getIdx(root).remove(id);
  return existed;
}

module.exports = {
  MAX_ITEMS, FORMATS, barcodesDir, indexPath, isValidId,
  listSets, readSet, readSetSync, createSet, updateSet, deleteSet, scanSets, registerIndexKind,
};

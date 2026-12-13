'use strict';
// 簡報講稿匯入提詞器（BT4，SPEC-barcode-teleprompter.md §4.1 最後一點／§12）。
// 讀工作區內 presentation-core 格式的 deck（SPEC-presentation-core.md §3：<section class="slide" data-transcript>），
// 一頁一章轉成提詞器講稿文字（`# 章節標題` 一行、之後每行一句）。純函式＋唯讀檔案存取，不寫任何東西。
const fs   = require('fs');
const path = require('path');

const MAX_DECK_BYTES = 12 * 1024 * 1024;   // 單一 deck 上限（含內嵌圖片的 deck 也放得下，再大就不當簡報處理）
const MAX_SCAN_DEPTH = 4;
const MAX_DECKS = 300;
const LINE_MAX = 30;                       // 每行約 30 字（BT4-2）
const SKIP_DIRS = new Set(['node_modules', '.git', '.releases', '.harness', '.worktable', '.venv', 'vendor', 'portal', '_tmp', 'dist', 'build']);

// ── HTML 小工具（不引入解析函式庫，deck 結構固定）────────────────────────────
const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return Number.isFinite(cp) && cp > 0 && cp <= 0x10FFFF ? String.fromCodePoint(cp) : m; } catch (_) { return m; }
    }
    return Object.prototype.hasOwnProperty.call(NAMED, e) ? NAMED[e] : m;
  });
}
function stripTags(s) { return decodeEntities(String(s).replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim(); }
function attrOf(tag, name) {   // 取屬性值（雙引號或單引號），回傳已解碼字串；沒有回 null
  const m = tag.match(new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')', 'i'));
  return m ? decodeEntities(m[1] !== undefined ? m[1] : m[2]) : null;
}

// 切出每一張投影片：{ tag, body }。投影片＝class 含 slide 的 <section>；範圍到下一張開頭、或 </main>／檔尾。
function findSlides(html) {
  const re = /<section\b[^>]*>/gi;
  const starts = [];
  let m;
  while ((m = re.exec(html))) {
    const cls = attrOf(m[0], 'class');
    if (cls && /(^|\s)slide(\s|$)/.test(cls)) starts.push({ tag: m[0], at: m.index, end: m.index + m[0].length });
  }
  return starts.map((s, i) => {
    let stop = i + 1 < starts.length ? starts[i + 1].at : html.length;
    if (i + 1 >= starts.length) { const c = html.indexOf('</main>', s.end); if (c >= 0) stop = c; }
    return { tag: s.tag, body: html.slice(s.end, stop) };
  });
}

function cuesSay(body) {   // 沒有 data-transcript 時，把 data-cues 的 say 串起來（與引擎補位規則一致，SPEC-presentation-core §8.1）
  const m = body.match(/<script\b[^>]*\bdata-cues\b[^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return '';
  try {
    let j = JSON.parse(m[1]);
    if (j && !Array.isArray(j) && Array.isArray(j.cues)) j = j.cues;
    if (!Array.isArray(j)) return '';
    return j.map(c => (c && typeof c.say === 'string') ? c.say.trim() : '').filter(Boolean).join('\n');
  } catch (_) { return ''; }
}
function titleOf(body) {
  const m = body.match(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/i);
  return m ? stripTags(m[2]) : '';
}

// 解析一份 deck → [{ n, title, transcript }]
function parseDeck(html) {
  return findSlides(String(html)).map((s, i) => {
    let t = attrOf(s.tag, 'data-transcript');
    if (t === null) t = attrOf(s.tag, 'data-notes');
    if (t === null || !t.trim()) t = cuesSay(s.body);
    return { n: i + 1, title: titleOf(s.body), transcript: String(t || '').replace(/\r\n?/g, '\n').trim() };
  });
}

// ── 長行切句（BT4-2）──────────────────────────────────────────────────────────
// 規則：① 先依句號／問號／驚嘆號（中英文）切句，句尾的收尾引號括號跟著前一句；
//       ② 單句仍超過 max 字 → 依逗號、頓號、分號、冒號切、再貪婪合併到不超過 max；
//       ③ 還是太長（沒有標點的長串）→ 硬切在 max 字，但英文字（連續英數）不可被切斷，也不讓標點落在行首。
const CLOSERS = '」』）)”’"\'】》〉]';
const SENT_RE = new RegExp('[^。？！?!]*?(?:[。？！?!]+|\\.(?=\\s|$))[' + CLOSERS.replace(/[\]\\^-]/g, '\\$&') + ']*|[^。？！?!]+$', 'g');
const CLAUSE_RE = /[^，、；：,;:]*[，、；：,;:]+|[^，、；：,;:]+$/g;
const WORDCH = /[A-Za-z0-9'’_\-.@/%]/;   // 同屬一個英文／數字詞的字元（切行時不拆開）
const len = (s) => Array.from(s).length;

function hardSplit(s, max) {
  const cs = Array.from(s), out = [];
  let i = 0;
  while (cs.length - i > max) {
    let cut = i + max;
    // 英文詞不可被切斷：往前找到詞的開頭；整段都是同一個詞就往後找到詞尾（寧可超長也不切字）
    if (WORDCH.test(cs[cut - 1]) && WORDCH.test(cs[cut])) {
      let b = cut; while (b > i && WORDCH.test(cs[b - 1])) b--;
      if (b > i) cut = b; else { while (cut < cs.length && WORDCH.test(cs[cut])) cut++; }
    }
    while (cut < cs.length && (CLOSERS.includes(cs[cut]) || '，、；：,;:。？！?!'.includes(cs[cut]))) cut++;   // 標點不落行首
    out.push(cs.slice(i, cut).join('').trim());
    i = cut;
  }
  const rest = cs.slice(i).join('').trim();
  if (rest) out.push(rest);
  return out.filter(Boolean);
}
function splitSentence(s, max) {
  if (len(s) <= max) return [s];
  const pieces = (s.match(CLAUSE_RE) || [s]).map(x => x.trim()).filter(Boolean);
  const out = [];
  let cur = '';
  for (const p of pieces) {
    if (len(p) > max) {
      if (cur) { out.push(cur); cur = ''; }
      out.push(...hardSplit(p, max));
    } else if (!cur) cur = p;
    else if (len(cur) + len(p) <= max) cur += (/[A-Za-z0-9]$/.test(cur) && /^[A-Za-z0-9]/.test(p) ? ' ' : '') + p;
    else { out.push(cur); cur = p; }
  }
  if (cur) out.push(cur);
  return out;
}
// 一整段文字 → 行陣列。原本就換行的地方保留；空行略過。
function splitLongLines(text, max) {
  max = Number.isFinite(max) && max >= 8 ? Math.floor(max) : LINE_MAX;
  const out = [];
  for (const raw of String(text == null ? '' : text).split('\n')) {
    const para = raw.replace(/\s+/g, ' ').trim();
    if (!para) continue;
    for (const sent of (para.match(SENT_RE) || [para]).map(x => x.trim()).filter(Boolean)) out.push(...splitSentence(sent, max));
  }
  return out;
}

// 提詞器裡行首 `#`／`--` 有特殊意義（章節／舞台提示）；旁白內文若剛好這樣開頭，去掉開頭符號以免被誤判。
function safeLine(l) { return l.replace(/^[#\-\s]+/, '').trim(); }

// deck HTML → { slides, chapters, text, noNarration }
function deckToScript(html, opts) {
  const max = opts && opts.maxLen;
  const slides = parseDeck(html);
  const parts = [];
  let none = 0;
  for (const s of slides) {
    const title = (s.title || '').replace(/\n/g, ' ').replace(/^[#\s]+/, '').trim() || ('第 ' + s.n + ' 頁');
    parts.push('# ' + title);
    const lines = splitLongLines(s.transcript, max).map(safeLine).filter(Boolean);
    if (!lines.length) { none++; parts.push('-- （這一頁沒有旁白）'); } else parts.push(...lines);
    parts.push('');
  }
  return { slides: slides.length, chapters: slides.length, noNarration: none, text: parts.join('\n').replace(/\n+$/, '\n') };
}

// ── 檔案存取（限制在工作區內）─────────────────────────────────────────────────
function within(base, target) {
  const rel = path.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}
// 工作區相對路徑 → 實際檔案路徑；越界、非 html、不存在都丟 status 錯誤。
async function resolveDeckFile(root, relPath) {
  const bad = (status, msg) => Object.assign(new Error(msg), { status });
  if (typeof relPath !== 'string' || !relPath.trim() || relPath.includes('\0')) throw bad(400, 'path required');
  if (path.isAbsolute(relPath) || /^[A-Za-z]:/.test(relPath)) throw bad(403, 'path outside workspace');
  const base = await fs.promises.realpath(root).catch(() => path.resolve(root));
  const target = path.resolve(base, relPath);
  if (!within(base, target)) throw bad(403, 'path outside workspace');
  if (!/\.html?$/i.test(target)) throw bad(400, 'only .html decks');
  let real;
  try { real = await fs.promises.realpath(target); } catch (_) { throw bad(404, 'deck not found'); }
  if (!within(base, real)) throw bad(403, 'path outside workspace');   // 符號連結跳出工作區也擋
  const st = await fs.promises.stat(real);
  if (!st.isFile()) throw bad(404, 'deck not found');
  if (st.size > MAX_DECK_BYTES) throw bad(413, 'deck too large');
  return { file: real, base };
}
async function readDeck(root, relPath) {
  const { file } = await resolveDeckFile(root, relPath);
  return fs.promises.readFile(file, 'utf8');
}

// 列出工作區內的簡報檔（含 data-transcript 或 slide section 的 .html）。
async function listDecks(root) {
  const base = await fs.promises.realpath(root).catch(() => path.resolve(root));
  const found = [];
  async function walk(dir, depth) {
    if (found.length >= MAX_DECKS) return;
    let ents;
    try { ents = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const d of ents) {
      if (found.length >= MAX_DECKS) return;
      const p = path.join(dir, d.name);
      if (d.isDirectory()) {
        if (depth < MAX_SCAN_DEPTH && !SKIP_DIRS.has(d.name) && !d.name.startsWith('.')) await walk(p, depth + 1);
      } else if (d.isFile() && /\.html?$/i.test(d.name)) {
        try {
          const st = await fs.promises.stat(p);
          if (st.size > MAX_DECK_BYTES) continue;
          const slides = parseDeck(await fs.promises.readFile(p, 'utf8'));
          if (!slides.some(x => x.transcript)) continue;   // 沒有任何旁白的 html 不是可匯入的簡報
          found.push({ path: path.relative(base, p).split(path.sep).join('/'), name: d.name, slides: slides.length,
            withTranscript: slides.filter(s => s.transcript).length, mtime: st.mtime.toISOString() });
        } catch (_) { /* 讀不了就略過 */ }
      }
    }
  }
  await walk(base, 0);
  return found;
}

module.exports = { LINE_MAX, parseDeck, splitLongLines, deckToScript, resolveDeckFile, readDeck, listDecks };

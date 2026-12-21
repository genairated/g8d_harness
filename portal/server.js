const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const url = require('url');
const crypto = require('crypto');
const { execFile } = require('child_process');
const mcpServer = require('./mcp-server');
const { ApiRouter } = require('./api-router');
const pluginLoader = require('./plugin-loader');
const docgraph = require('../docgraph/query');
const docgraphProfile = require('../docgraph/profiles/hana');
const { SchedulerManager } = require('./scheduler');
const { createTelegramBot } = require('./telegram');
const docRegistry = require('./document-registry');
const notesStore = require('./notes');
const deployNext = require('./deploy-next'); // SCHED-DEPLOY-NEXT (SPEC-schedule-deploy-control.md §4.8)
const pmStore = require('./pm');
const { buildPmWorkbook } = require('./pm-export');
const whiteboardsStore = require('./whiteboards');
const teleprompterImport = require('./teleprompter-import');   // BT4: 簡報講稿匯入提詞器
const teleprompterStore = require('./teleprompter');   // BT2: SPEC-barcode-teleprompter.md §4 — 提詞器（每工作區一個目錄）
const barcodesStore = require('./barcodes');   // BT1: SPEC-barcode-teleprompter.md §3 — 條碼產生器（每工作區一個目錄）
const audioTopics = require('./audio-topics');
const uidesignStore = require('./uidesign');
const modelQuota = require('./model-quota');
const issuesStore = require('./issues'); // §IR — SPEC-issue-report.md 回報給 Hana
const usageTracker = require('./usage-tracker'); // §UA — SPEC-usage-analytics.md，記錄層，不動 modelQuota 任何一行
const listIndex = require('./list-index'); // §IDX-0 — SPEC-list-index.md §4，全平台清單目錄檔共用模組
const chatIndex = require('./chat-index'); // §IDX-CHAT — SPEC-list-index.md §9.3，對話清單目錄
chatIndex.register();
const meetingsIndex = require('./meetings-index'); // IDX-MTG: SPEC-list-index.md 9.8
meetingsIndex.register();
teleprompterStore.registerIndexKind();   // BT2: 講稿目錄的重建／核對／狀態
barcodesStore.registerIndexKind();   // BT1: 條碼集目錄的重建／核對／狀態
whiteboardsStore.registerIndexKind(); // IDX-WB: SPEC-list-index.md 9.12 — 白板目錄的重建／核對／狀態
uidesignStore.registerIndexKind(); // IDX-UID: SPEC-list-index.md 9.13 — 元件／畫面／範本／演示四份目錄的重建／核對／狀態
docRegistry.registerIndexKind(); // IDX-DOC: SPEC-list-index.md 9.9 — 文件管理目錄的重建／核對／狀態

// Keep the portal alive even if a spawned CLI / node-pty throws asynchronously.
// Without this, one bad child process could take down the whole server and make
// every subsequent request (and the web UI) hang.
process.on('uncaughtException', (err) => {
  console.error('[Harness] Uncaught exception (server kept alive):', (err && err.stack) || err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[Harness] Unhandled rejection (server kept alive):', reason);
});

// --- Harness wiring ---
// The portal now lives in the standalone harness and loads a project by root path.
// HARNESS_PROJECT_ROOT is the first "manifest seam": later this comes from a project
// registry / per-project harness.json instead of a hardcoded default.
const PORT = process.env.HARNESS_PORT ? parseInt(process.env.HARNESS_PORT, 10) : 3400;
// --- Access-security defaults (SPEC-setup §12) ---
// Bind to loopback by default: only this machine can reach the portal (the portal = a shell on
// this box). Set PORTAL_BIND=0.0.0.0 to expose it (remote/phone), ideally behind Tailscale.
const BIND = process.env.PORTAL_BIND || '127.0.0.1';
// Optional token gate. UNSET/empty ⇒ gate fully OFF ⇒ behaviour is 100% identical to before
// (zero-config default; first install is never locked out because loopback needs no token).
const PORTAL_TOKEN = process.env.PORTAL_TOKEN || '';
// Host allow-list for the token gate — blocks DNS-rebinding (a page resolving an attacker
// domain to 127.0.0.1 to reach us with the browser's cookies). Extra hosts via PORTAL_ALLOWED_HOSTS.
const PORTAL_ALLOWED_HOSTS = new Set(
  ['localhost', '127.0.0.1', '::1'].concat(
    (process.env.PORTAL_ALLOWED_HOSTS || '').split(',').map(function (s) { return s.trim().toLowerCase(); }).filter(Boolean)
  )
);

// Constant-time token compare. Length is checked first because timingSafeEqual throws on a
// length mismatch (and an early length check leaks only length, not content).
function portalTokenMatches(candidate) {
  if (!candidate) return false;
  const a = Buffer.from(String(candidate));
  const b = Buffer.from(PORTAL_TOKEN);
  if (a.length !== b.length) return false;
  try { return crypto.timingSafeEqual(a, b); } catch (e) { return false; }
}

function parsePortalCookies(req) {
  const raw = (req.headers && req.headers.cookie) || '';
  const out = {};
  raw.split(';').forEach(function (part) {
    const i = part.indexOf('=');
    if (i < 0) return;
    const k = part.slice(0, i).trim();
    if (k) out[k] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

// Access gate. Returns true if the request may proceed; on rejection it has already written the
// 401/403 and the caller must `return`. Disabled entirely when PORTAL_TOKEN is unset.
// Token accepted from three sources: ?token= (login), cookie portal_token, header X-Portal-Token.
// A correct ?token= seeds an HttpOnly cookie so every later same-origin request (images / iframes /
// downloads / navigations) carries it — the frontend needs zero changes. /api/ping is exempt.
function passAuth(req, res, parsedUrl, pathname) {
  if (!PORTAL_TOKEN) return true;
  if (pathname === '/api/ping') return true;

  const hostName = ((req.headers && req.headers.host) || '').toLowerCase().split(':')[0];
  if (hostName && !PORTAL_ALLOWED_HOSTS.has(hostName)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden host');
    return false;
  }

  const fromQuery = parsedUrl.query && parsedUrl.query.token;
  if (fromQuery && portalTokenMatches(fromQuery)) {
    res.setHeader('Set-Cookie', 'portal_token=' + encodeURIComponent(PORTAL_TOKEN) + '; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000');
    return true;
  }
  const cookies = parsePortalCookies(req);
  if (portalTokenMatches(cookies.portal_token) || portalTokenMatches(req.headers['x-portal-token'])) return true;

  res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Unauthorized');
  return false;
}
// A random id per server process. The frontend polls it; when it changes (a deploy restarted the
// server onto a new version) the page auto-reloads to pick up the new code. See /api/ping.
const BOOT_ID = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
// Set at boot if this process came back from a graceful POST /api/restart (the supervisor relaunched
// us). The frontend reads it from /api/status to show a one-time "已重新啟動完畢" line in chat.
let LAST_RESTART = null;
// When a restart is requested WHILE a chat job is running (the classic case: Hana self-modifies and
// deploys from inside her own turn), we must NOT exit immediately — that would kill the job before
// its reply is saved, losing the very conversation that triggered the self-heal. Instead we defer:
// flag it here, and exit only after the last in-flight job finishes + saves (see respondChat).
let RESTART_PENDING = false;
// Which release this process is running, derived from its own path (.releases/vN/portal → "vN").
// "dev" when running from the working tree. Deploy reads it to confirm the new version actually held
// (vs. the supervisor having auto-fallen-back to last-known-good after a boot-crash).
const RUNNING_VERSION = (() => {
  try { const b = path.basename(path.resolve(__dirname, '..')); return /^v\d+$/.test(b) ? b : 'dev'; }
  catch (e) { return 'dev'; }
})();
// Mutable so the workspace can be switched at runtime via /api/workspace/activate.
// Handlers read these at call-time, so reassigning them re-points the whole portal.
// Default project workspace: an explicit HARNESS_PROJECT_ROOT, else Hana's own install dir
// (HARNESS_HOME, set by the supervisor) — never a hardcoded machine path (open-source friendly).
let WORKSPACE_ROOT = path.resolve(process.env.HARNESS_PROJECT_ROOT || process.env.HARNESS_HOME || path.join(__dirname, '..'));
let WORKTABLE_DIR = path.join(WORKSPACE_ROOT, '.worktable');

// agy (Antigravity) CLI `--model` flag expects the EXACT model label as printed by
let activeBuildProcess = null;

console.log(`[Worktable Server] Root workspace path: ${WORKSPACE_ROOT}`);
console.log(`[Worktable Server] Worktable directory: ${WORKTABLE_DIR}`);

// Helper to check if a resolved path is safe (stays inside the workspace root)
function isPathSafe(targetPath, root = WORKSPACE_ROOT) {
  const resolved = path.resolve(targetPath);
  return resolved.startsWith(root);
}

function resolveWorkspace(req) {
  let root = req.headers['x-workspace'];
  // The X-Workspace header is %-encoded by the frontend (HTTP headers must be ASCII; workspace paths
  // can be non-ASCII, e.g. 範例專案). Decode it back to the real path.
  if (root) { try { root = decodeURIComponent(root); } catch (e) {} }
  if (!root && req.url) {
    const parsed = url.parse(req.url, true);
    if (parsed.query && parsed.query.workspace) {
      root = parsed.query.workspace;
    }
  }
  if (!root && req.headers.referer) {
    try {
      const refUrl = url.parse(req.headers.referer, true);
      if (refUrl.query && refUrl.query.workspace) {
        root = refUrl.query.workspace;
      }
    } catch (e) {}
  }
  // No PER-TAB source (header / ?workspace=) → fall back to the STABLE startup default. We deliberately
  // do NOT fall back to the active_workspace COOKIE or the registry's `active` here: both are SHARED
  // across browser tabs (a cookie is per-domain; reg.active is global), so one tab's workspace choice
  // would leak into another tab's headerless first request — exactly the multi-tab contamination bug.
  // WORKSPACE_ROOT is set once at startup (from reg.active) and is never mutated by an in-session
  // switch, so every headerless request resolves to the same stable default. Per-tab selection is
  // owned entirely by the frontend (sessionStorage → X-Workspace header on every request).
  if (!root) {
    root = WORKSPACE_ROOT;
  }
  root = path.resolve(root);
  const manifest = getManifest(root);
  const worktablePath = (manifest.worktable && manifest.worktable.path) || '.worktable';
  const worktableDir = path.join(root, worktablePath);
  const harnessDir = path.join(root, '.harness');
  const chatHistoryDir = path.join(harnessDir, 'runtime', 'chat_history');
  const knowledgeDir = path.join(harnessDir, 'knowledge');
  const commandsDir = path.join(harnessDir, 'commands');
  return {
    root,
    worktableDir,
    harnessDir,
    chatHistoryDir,
    knowledgeDir,
    commandsDir
  };
}

// §3.7（SPEC-chat-background-task.md）：對話衍生任務的工作區「由 sessionId 判定＋不存在即拒」。
// 根因：AI 把 `D:\…\客戶專案` 這種路徑塞進 curl＋JSON，兩道跳脫常把反斜線吃掉，平台收到不存在的路徑
// 卻照單全收 → 任務掛到幽靈工作區、使用者看不到也不報錯。sessionId 是平台自己發的確定值，能反查到
// 它住在哪個工作區的 chat_history 就以那裡為準；查不到才用請求帶的，且資料夾不存在就當場拒絕。
// 請求裡「原文」帶的工作區（標頭／?workspace=），只用來在錯誤訊息裡如實回報收到什麼。
function requestedWorkspaceRaw(req) {
  let h = req.headers['x-workspace'];
  if (h) { try { h = decodeURIComponent(h); } catch (e) {} return String(h); }
  try { const q = url.parse(req.url || '', true).query; if (q && q.workspace) return String(q.workspace); } catch (e) {}
  return null;
}
// sessionId → 它所在的工作區根目錄（已註冊工作區＋HARNESS_HOME 中找 chat_<sid>.json／context_<sid>.md）。
// preferRoot 先查：同一 sessionId 若碰巧多處都有，以請求本來指的那個為準。找不到回 null。
function findWorkspaceBySessionId(sessionId, preferRoot) {
  const sid = String(sessionId || '').trim();
  if (!sid || !/^[A-Za-z0-9_.-]{1,200}$/.test(sid) || sid.includes('..')) return null;  // 防路徑穿越
  const cands = [];
  if (preferRoot) cands.push(preferRoot);
  try { for (const p of (loadRegistry().projects || [])) if (p && p.root) cands.push(p.root); } catch (e) {}
  cands.push(HARNESS_HOME);
  const seen = new Set();
  for (const c of cands) {
    let root;
    try { root = path.resolve(String(c)); } catch (e) { continue; }
    const key = root.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const dir = path.join(root, '.harness', 'runtime', 'chat_history');   // 同 resolveWorkspace().chatHistoryDir
    if (fs.existsSync(path.join(dir, `chat_${sid}.json`)) || fs.existsSync(path.join(dir, `context_${sid}.md`))) return root;
  }
  return null;
}
// 「可用的工作區資料夾」：是資料夾，且（已註冊／HARNESS_HOME／WORKSPACE_ROOT，或裡面除了 `.harness`
// 之外還有東西）。光 existsSync 不夠——平台過去收到幽靈路徑時會自動替它建 `.harness` 骨架，於是
// `D:\SideProject\g8d_harness\Projects客戶專案` 這種資料夾真的「存在」（2026-11-23 查證）。
function isUsableWorkspaceDir(root) {
  try {
    const r = path.resolve(String(root));
    if (!fs.existsSync(r) || !fs.statSync(r).isDirectory()) return false;
    const key = r.toLowerCase();
    const known = [HARNESS_HOME, WORKSPACE_ROOT];
    try { for (const p of (loadRegistry().projects || [])) if (p && p.root) known.push(p.root); } catch (e) {}
    if (known.some(k => { try { return path.resolve(String(k)).toLowerCase() === key; } catch (e) { return false; } })) return true;
    return fs.readdirSync(r).some(n => n !== '.harness');
  } catch (e) { return false; }
}
// 決定對話衍生任務的工作區：sessionId 查得到 → 用查到的（覆蓋請求帶的）；查不到 → 請求帶的
// （沒帶 → WORKSPACE_ROOT，舊流程不變）。一律 path.resolve() 正規化；資料夾不存在 → ok:false＋中文錯誤。
function resolveTaskWorkspace(requested, sessionId) {
  const raw = (requested === undefined || requested === null || requested === '') ? null : String(requested);
  let reqRoot = null;
  try { reqRoot = path.resolve(raw || WORKSPACE_ROOT); } catch (e) {}
  const found = sessionId ? findWorkspaceBySessionId(sessionId, reqRoot) : null;
  if (found) return { ok: true, root: found, source: 'session' };
  if (!reqRoot || !isUsableWorkspaceDir(reqRoot)) {
    return {
      ok: false,
      error: '找不到工作區資料夾：收到「' + raw + '」（解析後為 ' + reqRoot + '）。'
        + '可能是路徑裡的反斜線在傳遞時被吃掉了；請改用正斜線（例如 D:/SideProject/xxx），'
        + '或帶上正確的 sessionId 讓平台自動判定。本次未建立／未觸發任何排程。',
    };
  }
  return { ok: true, root: reqRoot, source: 'request' };
}

// Decks live under <workspace>/presentations/. A deck authored inside a client workspace stays in
// that workspace; decks made in the harness itself still resolve through the HARNESS_HOME fallback.
// PXW-01/06 (SPEC-presentation-export.md §6/§8): workspace (X-Workspace / ?workspace=) FIRST, then
// HARNESS_HOME. Returns { root, file } for the hit, or { root:null, tried:[…both paths…] } so the
// 404 can name exactly where we looked. `suffix` is '.html' for decks, '.blocks.json' for block decks.
function locateDeck(req, deckName, suffix = '.html') {
  const tried = [];
  const roots = [];
  try { roots.push(resolveWorkspace(req).root); } catch (e) {}
  if (!roots.some(r => path.resolve(r).toLowerCase() === path.resolve(HARNESS_HOME).toLowerCase())) roots.push(HARNESS_HOME);
  for (const root of roots) {
    const file = path.join(root, 'presentations', deckName + suffix);
    tried.push(file);
    if (fs.existsSync(file)) return { root, file, tried };
  }
  return { root: null, file: null, tried };
}
function deckNotFound(res, label, tried) {
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: `找不到 ${label}（已找過：${tried.join('、')}）`, tried }));
}

// Notes (Stickies) persistence lives in ./notes.js (shared with telegram.js + scheduler.js);
// server.js just delegates to it with HARNESS_HOME. See notesStore require at top of file.
function readNotes() { return notesStore.readNotes(HARNESS_HOME); }
function updateNotes(fn) { return notesStore.updateNotes(HARNESS_HOME, fn); }

// PM (Project Management) persistence lives in ./pm.js (SPEC-project-management.md), same
// single-file + workspace-tag pattern as notes.js.
function readPm() { return pmStore.readPm(HARNESS_HOME); }
// 寫入一律經 updatePm：排隊＋「讀最新→套用→暫存檔換名」（SPEC-list-index.md §9.11）。
// 驗證失敗在 mutator 裡 throw PmHttpError，由 pmSend 轉成對應的 HTTP 狀態。
function updatePm(fn) { return pmStore.updatePm(HARNESS_HOME, fn); }
class PmHttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
function pmSend(res, promise, okStatus, errStatus) {
  promise.then(r => {
    res.writeHead(typeof okStatus === 'function' ? okStatus(r) : okStatus, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(r));
  }).catch(e => {
    res.writeHead(e instanceof PmHttpError ? e.status : (errStatus || 400), { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  });
}
function genNoteId() { return notesStore.genNoteId(); }
const NOTE_COLORS = notesStore.NOTE_COLORS;

// Run codegraph CLI tool and return JSON results
function runCodegraph(args, root, callback) {
  execFile('codegraph', args, { cwd: root, shell: true }, (error, stdout, stderr) => {
    if (error) {
      callback(error, null);
      return;
    }
    try {
      const data = JSON.parse(stdout);
      callback(null, data);
    } catch (parseErr) {
      callback(new Error(`Failed to parse codegraph JSON output: ${stdout || stderr}`), null);
    }
  });
}

// Only return codegraph results from the active codebase. The scope prefix comes from the
// active workspace's manifest (tools.codegraph.scope); empty scope = no filtering.
function getCodegraphScope(root) {
  try { return ((getManifest(root).tools.codegraph) || {}).scope || ''; } catch (e) { return ''; }
}

function filterCgByScope(items, filePathKey, root) {
  if (!Array.isArray(items)) return items;
  const scope = getCodegraphScope(root);
  if (!scope) return items;
  return items.filter(item => {
    const fp = filePathKey ? item[filePathKey] : (item.node ? item.node.filePath : item.filePath);
    return fp && fp.startsWith(scope);
  });
}

// Compile a simple glob (e.g. "*.html") to an anchored, case-insensitive RegExp.
function globToRegex(glob) {
  return new RegExp('^' + glob.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
}

// IDX-TREE (SPEC-list-index.md §9.5): lazy, async one-level folder listing. Same visible rules as
// getFolderTree (hidden / skipDirs / .md .html .bpmn / section filter) but only ONE level; a
// sub-directory is marked hasChildren after a single readdir look-ahead (so folders that would
// have been pruned — e.g. image-only ep_N dirs in an *.html section — still don't show up).
const TREE_SKIP_DIRS = new Set(['node_modules', '.next', 'publish', 'app_data', 'dist', 'build', '.git', '.turbo', '.antigravitycli', '.claude', '.codegraph', 'out']);
function treeFileVisible(name, matchRe) {
  if (name.startsWith('.')) return false;
  if (!(name.endsWith('.md') || name.endsWith('.html') || name.endsWith('.bpmn'))) return false;
  return !(matchRe && !matchRe.test(name));
}
async function treeDirHasChildren(absDir, matchRe) {
  let ents;
  try { ents = await fs.promises.readdir(absDir, { withFileTypes: true }); } catch (e) { return false; }
  for (const d of ents) {
    if (d.name.startsWith('.')) continue;
    if (d.isDirectory() || d.isSymbolicLink()) { if (!TREE_SKIP_DIRS.has(d.name)) return true; continue; }
    if (treeFileVisible(d.name, matchRe)) return true;
  }
  return false;
}
async function getFolderLevel(dirPath, relativeTo, filter = null) {
  const matchRe = filter ? globToRegex(filter) : null;
  let ents;
  try { ents = await fs.promises.readdir(dirPath, { withFileTypes: true }); } catch (e) { return []; }
  const items = await Promise.all(ents.map(async d => {
    const file = d.name;
    if (file.startsWith('.')) return null;
    const fullPath = path.join(dirPath, file);
    let isDir = d.isDirectory(), st = null;
    if (!isDir && d.isSymbolicLink()) {
      try { st = await fs.promises.stat(fullPath); isDir = st.isDirectory(); } catch (e) { return null; }
    }
    const relPath = path.relative(relativeTo, fullPath).replace(/\\/g, '/');
    if (isDir) {
      if (TREE_SKIP_DIRS.has(file)) return null;
      if (!(await treeDirHasChildren(fullPath, matchRe))) return null;
      return { type: 'directory', name: file, path: relPath, hasChildren: true };
    }
    if (!treeFileVisible(file, matchRe)) return null;
    try { if (!st) st = await fs.promises.stat(fullPath); } catch (e) { return null; }
    return { type: 'file', name: file, path: relPath, mtime: st.mtime };
  }));
  return items.filter(Boolean).sort((a, b) => {
    if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}
// Resolve (section, relPath) to an absolute dir guaranteed to sit inside that section's base dir
// (string check + realpath check, so ../ and symlink escapes are both refused).
async function resolveTreeDir(wctx, manifest, sectionKey, relPath) {
  let base, filter = null;
  if (sectionKey === 'worktable') base = wctx.worktableDir;
  else {
    const sec = ((manifest.sidebar && manifest.sidebar.sections) || []).find(s => s.label === sectionKey || s.path === sectionKey);
    if (!sec) return { error: 'unknown section', code: 404 };
    base = path.join(wctx.root, sec.path);
    filter = sec.filter || null;
  }
  const target = path.resolve(wctx.root, relPath || path.relative(wctx.root, base) || '.');
  const rel = path.relative(path.resolve(base), target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return { error: 'path outside section', code: 403 };
  if (rel.split(path.sep).some(seg => seg && (seg.startsWith('.') || TREE_SKIP_DIRS.has(seg)))) return { error: 'path not browsable', code: 403 };
  try {
    const [rb, rt] = await Promise.all([fs.promises.realpath(base), fs.promises.realpath(target)]);
    const rr = path.relative(rb, rt);
    if (rr.startsWith('..') || path.isAbsolute(rr)) return { error: 'path outside section', code: 403 };
  } catch (e) { return { error: 'not found', code: 404 }; }
  return { dir: target, filter };
}
// Sidebar search needs names across a whole section; walk async on demand (never on /api/status).
// Capped so a huge tree can't produce an unbounded response.
async function searchFolderTree(dirPath, relativeTo, filter, query, out, cap) {
  if (out.length >= cap) return;
  const level = await getFolderLevel(dirPath, relativeTo, filter);
  const dirs = [];
  for (const it of level) {
    if (it.type === 'directory') dirs.push(it);
    else if ((it.name.toLowerCase().includes(query) || it.path.toLowerCase().includes(query)) && out.length < cap) out.push(it);
  }
  for (const d of dirs) {
    if (out.length >= cap) return;
    await searchFolderTree(path.join(relativeTo, d.path), relativeTo, filter, query, out, cap);
  }
}

// Function to recursively crawl a directory and return a nested folder/file tree.
// `filter` (optional glob like "*.html") restricts which FILES are included; directories
// whose filtered subtree ends up empty are pruned — this keeps source-asset folders
// (e.g. presentations/ep_N/ holding images + a manifest.md) out of an *.html section.
function getFolderTree(dirPath, relativeTo = WORKSPACE_ROOT, filter = null) {
  let results = [];
  if (!fs.existsSync(dirPath)) return results;

  const matchRe = filter ? globToRegex(filter) : null;
  const list = fs.readdirSync(dirPath);
  list.forEach(file => {
    // Skip hidden files/directories like .git, .next, node_modules
    if (file.startsWith('.')) return;

    const fullPath = path.join(dirPath, file);
    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch (e) {
      return; // Skip if stat fails
    }

    const relPath = path.relative(relativeTo, fullPath).replace(/\\/g, '/');

    if (stat && stat.isDirectory()) {
      const skipDirs = ['node_modules', '.next', 'publish', 'app_data', 'dist', 'build', '.git', '.turbo', '.antigravitycli', '.claude', '.codegraph', 'out'];
      if (skipDirs.includes(file)) return;

      const children = getFolderTree(fullPath, relativeTo, filter);
      if (children.length > 0) {
        results.push({
          type: 'directory',
          name: file,
          path: relPath,
          children
        });
      }
    } else if (file.endsWith('.md') || file.endsWith('.html') || file.endsWith('.bpmn')) {
      // When a section declares a filter (e.g. "*.html"), only matching files appear.
      if (matchRe && !matchRe.test(file)) return;
      results.push({
        type: 'file',
        name: file,
        path: relPath,
        mtime: stat.mtime
      });
    }
  });

  // Directories first, then natural (number-aware) order so episode2 sorts before episode10.
  return results.sort((a, b) => {
    if (a.type !== b.type) {
      return a.type === 'directory' ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

// ── Sync-call breadcrumbs (freeze forensics) ──────────────────────────────────
// The server is single-threaded: ANY synchronous call that blocks (spawnSync, a
// sync sqlite read) freezes the WHOLE event loop — /api/ping stops answering, 0%
// CPU, only an external kill recovers it. A frozen process can't be queried, but
// a log line written JUST BEFORE the blocking call survives. So we breadcrumb the
// risky sync calls: "→ X" before, "✓ X (Nms)" after. After a freeze, the LAST
// "→ X" with no matching "✓ X" names the exact culprit.
function traceSync(label, fn) {
  const _t = Date.now();
  console.log('[sync] → ' + label);
  try { return fn(); }
  finally { console.log('[sync] ✓ ' + label + ' (' + (Date.now() - _t) + 'ms)'); }
}

// LAG-2：spawnSync 的非同步替身。回傳形狀與 spawnSync 相同（status/signal/stdout/stderr/error），
// 呼叫端只需改成 `await spawnAsync(...)`；子程序執行期間主線仍可處理其他請求。
// 支援 env/cwd/timeout/encoding/shell/stdio（與 spawnSync 同名選項）；逾時會殺掉子程序並回 error.code='ETIMEDOUT'。
function spawnAsync(cmd, args, opts) {
  opts = opts || {};
  return new Promise((resolve) => {
    const cp = require('child_process');
    let child;
    const stdio = opts.stdio || 'pipe';
    try {
      child = cp.spawn(cmd, args || [], { env: opts.env, cwd: opts.cwd, shell: opts.shell, stdio, windowsHide: true });
    } catch (e) { return resolve({ status: null, signal: null, stdout: null, stderr: null, error: e }); }
    const outC = [], errC = [];
    let timedOut = false, spawnErr = null, done = false;
    if (child.stdout) child.stdout.on('data', d => outC.push(d));
    if (child.stderr) child.stderr.on('data', d => errC.push(d));
    const timer = opts.timeout ? setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch (e) {}
    }, opts.timeout) : null;
    const finish = (status, signal) => {
      if (done) return; done = true;
      if (timer) clearTimeout(timer);
      const enc = opts.encoding;
      const toOut = (c) => { if (!c.length) return enc ? '' : Buffer.alloc(0); const b = Buffer.concat(c); return enc ? b.toString(enc === 'buffer' ? 'utf8' : enc) : b; };
      let error = spawnErr;
      if (!error && timedOut) { error = new Error('spawnAsync ' + cmd + ' ETIMEDOUT'); error.code = 'ETIMEDOUT'; }
      resolve({ status: timedOut ? null : status, signal: signal || null, stdout: child.stdout ? toOut(outC) : null, stderr: child.stderr ? toOut(errC) : null, error: error || undefined });
    };
    child.on('error', e => { spawnErr = e; finish(null, null); });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

// Generic extension point: optional private plugins may register additional HTTP routes.
// Each handler is (req, res, pathname, parsedUrl) => boolean (true = it claimed the request).
// Absent in the public edition → the array simply stays empty and no routes are added.
const extraRoutes = [];

// Route table (SPEC-portal-architecture.md §3.2, TASK.md §B1/B2). Routes below are migrated out
// of the legacy if-chain in batches — each batch's exact prior behavior is preserved, only the
// dispatch mechanism changes. Anything not registered here still lives in the if-chain further
// down and is handled unchanged.
const apiRouter = new ApiRouter();

apiRouter.get('/api/manifest', (req, res) => {
  try {
    const wctx = resolveWorkspace(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ root: wctx.root, manifest: getManifest(wctx.root) }));
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
  }
});

// PUT /api/manifest — write harness.json for a (whitelisted) workspace (SPEC-workspace-settings.md
// §4.2, TASK.md §W2). body.root picks the TARGET workspace to write (may differ from the caller's
// current X-Workspace — the settings UI can edit any registered workspace); falls back to
// resolveWorkspace(req) when omitted so a bare PUT still writes "the workspace I'm looking at".
apiRouter.put('/api/manifest', (req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    try {
      const patch = JSON.parse(body || '{}');
      let root;
      try { root = patch.root ? path.resolve(String(patch.root)) : resolveWorkspace(req).root; }
      catch (e) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'invalid root' })); return; }

      // Whitelist: root must be a registered project or the harness's own home — never an
      // arbitrary path (this endpoint can create files, so this is the actual security boundary).
      const reg = loadRegistry();
      const known = reg.projects.map(p => normalizeRoot(p.root)).concat([normalizeRoot(WORKSPACE_ROOT)]);
      if (!known.includes(normalizeRoot(root))) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'root not in registered workspaces' }));
        return;
      }

      // Schema validation — reject the whole payload with a field-level message rather than
      // partially applying a malformed patch.
      const out = {};
      for (const f of ['name', 'subtitle', 'icon']) {
        if (patch[f] !== undefined) {
          if (typeof patch[f] !== 'string') { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: f + ' must be a string' })); return; }
          out[f] = patch[f];
        }
      }
      if (patch.avatar !== undefined) {
        if (typeof patch.avatar !== 'string') { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'avatar must be a string' })); return; }
        const resolvedAvatar = path.resolve(path.join(root, patch.avatar));
        if (patch.avatar && !isPathSafe(resolvedAvatar, root)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'avatar path escapes workspace' }));
          return;
        }
        out.avatar = patch.avatar;
      }
      if (patch.nav !== undefined) {
        if (typeof patch.nav !== 'object' || patch.nav === null || Array.isArray(patch.nav)) {
          res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'nav must be an object' })); return;
        }
        const nav = {};
        for (const k of Object.keys(patch.nav)) {
          if (!(k in DEFAULT_NAV)) continue; // unknown key: silently dropped (forward-compat)
          if (typeof patch.nav[k] !== 'boolean') { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'nav.' + k + ' must be a boolean' })); return; }
          nav[k] = patch.nav[k];
        }
        out.nav = nav;
      }
      if (patch.sidebar !== undefined) {
        if (!patch.sidebar || !Array.isArray(patch.sidebar.sections)) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'sidebar.sections must be an array' })); return; }
        const sections = [];
        for (const s of patch.sidebar.sections) {
          if (!s || typeof s.label !== 'string' || typeof s.icon !== 'string' || typeof s.path !== 'string' || typeof s.filter !== 'string') {
            res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'sidebar.sections entries need string label/icon/path/filter' })); return;
          }
          const resolvedSecPath = path.resolve(path.join(root, s.path));
          if (!isPathSafe(resolvedSecPath, root)) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'sidebar section path escapes workspace: ' + s.path })); return; }
          sections.push({ label: s.label, icon: s.icon, path: s.path, filter: s.filter });
        }
        out.sidebar = { sections };
      }
      if (patch.tools !== undefined) {
        if (typeof patch.tools !== 'object' || patch.tools === null || Array.isArray(patch.tools)) {
          res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'tools must be an object' })); return;
        }
        const tools = {};
        for (const k of ['codegraph', 'docgraph']) {
          if (!(k in patch.tools)) continue;
          const v = patch.tools[k];
          if (v !== null && (typeof v !== 'object' || Array.isArray(v))) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'tools.' + k + ' must be an object or null' })); return; }
          if (v !== null) tools[k] = v; // null = remove the tool (omit from output)
        }
        out.tools = tools;
      }
      // WSX2 (§8.4): order/hidden are plugin *names* — never validated against the actual
      // discovered plugin list (a plugin may belong to a workspace that isn't currently mounted),
      // just deduped/trimmed like any other string-list field.
      if (patch.plugins !== undefined) {
        if (typeof patch.plugins !== 'object' || patch.plugins === null || Array.isArray(patch.plugins)) {
          res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'plugins must be an object' })); return;
        }
        const plugins = { order: [], hidden: [], openMode: {}, slug: {}, openIn: {}, target: {}, externalUrl: {} };
        for (const f of ['order', 'hidden']) {
          if (patch.plugins[f] === undefined) continue;
          if (!Array.isArray(patch.plugins[f]) || patch.plugins[f].some(x => typeof x !== 'string')) {
            res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'plugins.' + f + ' must be an array of strings' })); return;
          }
          const seen = new Set();
          const cleaned = [];
          for (const raw of patch.plugins[f]) {
            const v = raw.trim();
            if (!v || seen.has(v)) continue;
            seen.add(v); cleaned.push(v);
          }
          plugins[f] = cleaned;
        }
        // WSXT1 (§14): openMode.<name> must be one of embed/tab/standalone — strict like order/hidden,
        // so the settings UI never silently writes a broken value.
        if (patch.plugins.openMode !== undefined) {
          if (typeof patch.plugins.openMode !== 'object' || patch.plugins.openMode === null || Array.isArray(patch.plugins.openMode)) {
            res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'plugins.openMode must be an object' })); return;
          }
          const openMode = {};
          for (const k of Object.keys(patch.plugins.openMode)) {
            const v = patch.plugins.openMode[k];
            if (!PLUGIN_OPEN_MODES.has(v)) {
              res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'plugins.openMode.' + k + ' must be one of embed|tab|standalone' })); return;
            }
            openMode[k] = v;
          }
          plugins.openMode = openMode;
        }
        // WSXU (§21 D24): slug.<name> must match the D24 format, and values must be unique within
        // the same PUT — strict like order/hidden/openMode, so the settings UI never silently
        // writes a broken/ambiguous value.
        if (patch.plugins.slug !== undefined) {
          if (typeof patch.plugins.slug !== 'object' || patch.plugins.slug === null || Array.isArray(patch.plugins.slug)) {
            res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'plugins.slug must be an object' })); return;
          }
          const slug = {};
          const seenSlugValues = new Map();
          for (const k of Object.keys(patch.plugins.slug)) {
            const v = patch.plugins.slug[k];
            if (v === '' || v === undefined || v === null) continue; // empty = no alias, per §20
            if (typeof v !== 'string' || !PLUGIN_SLUG_RE.test(v)) {
              res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'plugins.slug.' + k + ' must match ^[a-z0-9][a-z0-9-]{0,39}$' })); return;
            }
            if (seenSlugValues.has(v)) {
              res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'plugins.slug value "' + v + '" is duplicated (used by both "' + seenSlugValues.get(v) + '" and "' + k + '")' })); return;
            }
            seenSlugValues.set(v, k);
            slug[k] = v;
          }
          plugins.slug = slug;
        }
        // WSXW (§28 D26/D30/D31): openIn.<name> must be embed|tab, target.<name> must be
        // internal|external, externalUrl.<name> must be a valid http(s) URL (D30) — strict like
        // openMode/slug, so the settings UI never silently writes a broken value.
        if (patch.plugins.openIn !== undefined) {
          if (typeof patch.plugins.openIn !== 'object' || patch.plugins.openIn === null || Array.isArray(patch.plugins.openIn)) {
            res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'plugins.openIn must be an object' })); return;
          }
          const openIn = {};
          for (const k of Object.keys(patch.plugins.openIn)) {
            const v = patch.plugins.openIn[k];
            if (!PLUGIN_OPEN_INS.has(v)) {
              res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'plugins.openIn.' + k + ' must be one of embed|tab' })); return;
            }
            openIn[k] = v;
          }
          plugins.openIn = openIn;
        }
        if (patch.plugins.target !== undefined) {
          if (typeof patch.plugins.target !== 'object' || patch.plugins.target === null || Array.isArray(patch.plugins.target)) {
            res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'plugins.target must be an object' })); return;
          }
          const target = {};
          for (const k of Object.keys(patch.plugins.target)) {
            const v = patch.plugins.target[k];
            if (!PLUGIN_TARGETS.has(v)) {
              res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'plugins.target.' + k + ' must be one of internal|external' })); return;
            }
            target[k] = v;
          }
          plugins.target = target;
        }
        if (patch.plugins.externalUrl !== undefined) {
          if (typeof patch.plugins.externalUrl !== 'object' || patch.plugins.externalUrl === null || Array.isArray(patch.plugins.externalUrl)) {
            res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'plugins.externalUrl must be an object' })); return;
          }
          const externalUrl = {};
          for (const k of Object.keys(patch.plugins.externalUrl)) {
            const v = patch.plugins.externalUrl[k];
            if (v === '' || v === undefined || v === null) continue; // empty = unset
            if (!isValidExternalUrl(v)) {
              res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'plugins.externalUrl.' + k + ' must start with http:// or https:// and be at most 500 chars' })); return;
            }
            externalUrl[k] = v;
          }
          plugins.externalUrl = externalUrl;
        }
        // WSXW (§26 D31): target=external requires a non-empty externalUrl — never persist a
        // plugin that would open a blank tab / empty iframe.
        for (const k of Object.keys(plugins.target)) {
          if (plugins.target[k] === 'external' && !plugins.externalUrl[k]) {
            res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'plugins.target.' + k + ' is external but plugins.externalUrl.' + k + ' is missing' })); return;
          }
        }
        out.plugins = plugins;
      }

      // SBC-5 (SPEC-sidebar-card-carousel.md §7): rotateSeconds must be 0 or an integer 3..120;
      // quotaRefreshSeconds must be 0 or an integer 30..3600. Reject the whole payload (400, no
      // write) on a bad value — same "all or nothing" policy as every other field above.
      if (patch.sidebarCards !== undefined) {
        if (typeof patch.sidebarCards !== 'object' || patch.sidebarCards === null || Array.isArray(patch.sidebarCards)) {
          res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'sidebarCards must be an object' })); return;
        }
        const sc = { rotateSeconds: 8, quotaRefreshSeconds: 300, hidden: [], order: [] };
        if (patch.sidebarCards.rotateSeconds !== undefined) {
          if (!isValidRotateSeconds(patch.sidebarCards.rotateSeconds)) {
            res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'sidebarCards.rotateSeconds must be 0 or an integer between 3 and 120' })); return;
          }
          sc.rotateSeconds = patch.sidebarCards.rotateSeconds;
        }
        if (patch.sidebarCards.quotaRefreshSeconds !== undefined) {
          if (!isValidQuotaRefreshSeconds(patch.sidebarCards.quotaRefreshSeconds)) {
            res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'sidebarCards.quotaRefreshSeconds must be 0 or an integer between 30 and 3600' })); return;
          }
          sc.quotaRefreshSeconds = patch.sidebarCards.quotaRefreshSeconds;
        }
        if (patch.sidebarCards.hidden !== undefined) {
          if (!Array.isArray(patch.sidebarCards.hidden) || patch.sidebarCards.hidden.some(x => typeof x !== 'string')) {
            res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'sidebarCards.hidden must be an array of strings' })); return;
          }
          sc.hidden = patch.sidebarCards.hidden;
        }
        if (patch.sidebarCards.order !== undefined) {
          if (!Array.isArray(patch.sidebarCards.order) || patch.sidebarCards.order.some(x => typeof x !== 'string')) {
            res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'sidebarCards.order must be an array of strings' })); return;
          }
          sc.order = patch.sidebarCards.order;
        }
        out.sidebarCards = sc;
      }

      const manifestPath = path.join(root, 'harness.json');
      // Merge onto whatever raw harness.json already exists so untouched top-level keys (e.g.
      // worktable/chat overrides not editable from this UI, per SPEC-workspace-settings §6) survive.
      let existing = {};
      try { if (fs.existsSync(manifestPath)) existing = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch (e) {}
      if (fs.existsSync(manifestPath)) {
        try { fs.copyFileSync(manifestPath, manifestPath + '.bak'); } catch (e) { console.error('[Harness] manifest backup failed:', e.message); }
      }
      const merged = Object.assign({}, existing, out);
      fs.writeFileSync(manifestPath, JSON.stringify(merged, null, 2), 'utf8');

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ root, manifest: getManifest(root) }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// API: Workspace registry — list known projects + active root
apiRouter.get('/api/workspace', (req, res) => {
  const wctx = resolveWorkspace(req);
  const reg = loadRegistry();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ active: wctx.root, projects: reg.projects }));
});

apiRouter.get('/api/models', (req, res, ctx) => {
  getCliModels(ctx.parsedUrl.query.refresh === '1')
    .then(data => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); })
    .catch(err => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: err.message })); });
});

// API: slash-command registry for the input "/" menu (global + active-workspace commands).
apiRouter.get('/api/commands', (req, res) => {
  const wctx = resolveWorkspace(req);
  const cmds = loadCommands(wctx.commandsDir).map(c => ({ name: c.name, description: c.description, icon: c.icon, type: c.type, source: c.source }));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ commands: cmds }));
});

// API: output styles (SPEC-output-style.md §5) — list global+project styles for the chat dropdown,
// and switch the active one. Backs both the UI select and the `/output-style` skill.
apiRouter.get('/api/output-styles', (req, res) => {
  const wctx = resolveWorkspace(req);
  const styles = listOutputStyles(wctx).map(s => ({ name: s.name, description: s.description, scope: s.scope, active: s.active }));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ styles }));
});
apiRouter.post('/api/output-style', (req, res) => {
  const wctx = resolveWorkspace(req);
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    try {
      const { name, scope } = JSON.parse(body || '{}');
      if (!name) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Missing name' })); return; }
      setOutputStyle(name, scope === 'global' ? 'global' : 'project', wctx);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// API: lightweight liveness/version ping. The frontend polls this; a changed bootId means the
// server was restarted onto a new version (a deploy) → the page reloads to get the new code.
apiRouter.get('/api/ping', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ bootId: BOOT_ID, version: RUNNING_VERSION }));
});

// X3 (SPEC-chat-durability): best-effort snapshot of every in-flight chat turn to disk. Called by
// Deploy_Harness.ps1 right before it stops this port, and by our own SIGINT/SIGTERM handlers below.
// Honest caveat: on Windows, Stop-Process is a hard kill that never reaches a signal handler — X1
// (save-on-send) and X2 (throttled mid-run checkpoint) are the real safety net; this is a bonus for
// the paths that DO get a chance to run (graceful /api/restart, Ctrl+C, this explicit flush call).
function flushPendingChatTurns() {
  let flushed = 0;
  for (const ctx of jobs.values()) {
    if (ctx.status !== 'running') continue;
    saveChatPending(ctx, ctx._lastCheckpointTrace || []);
    flushed++;
  }
  return flushed;
}
apiRouter.post('/api/chat/flush', (req, res) => {
  const flushed = flushPendingChatTurns();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, flushed }));
});
// CMQ-6: GET /api/chat/queue?sessionId= — 這個工作區裡各對話的訊息佇列（排隊中／執行中／已完成）。
// 工作區來自 X-Workspace 標頭（resolveWorkspace）；別的工作區的佇列完全不會出現。
apiRouter.get('/api/chat/queue', (req, res) => {
  const wctx = resolveWorkspace(req);
  let sessionId = null;
  try { sessionId = new URL(req.url, 'http://localhost').searchParams.get('sessionId'); } catch (e) {}
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ queue: chatQueue.list(wctx.root, sessionId || null) }));
});
['SIGINT', 'SIGTERM'].forEach((sig) => {
  process.on(sig, () => {
    try { const n = flushPendingChatTurns(); if (n) console.log(`[Chat] ${sig} — flushed ${n} in-flight turn(s) to disk.`); } catch (e) {}
    process.exit(0);
  });
});

// API: CLI limit-aware status (SPEC-resilient-cli Part B). Reactive only — reflects the outcome of
// real chat calls (no polling, no fabricated quota %). Frontend re-fetches after each turn.
apiRouter.get('/api/limits', (req, res) => {
  const now = Date.now();
  const list = Object.values(limitState).map(s => {
    let status = s.status;
    if (status === 'limited' && s.resetAt && new Date(s.resetAt).getTime() <= now) status = 'unknown';
    return Object.assign({}, s, { status, resetPassed: s.status === 'limited' && s.resetAt && new Date(s.resetAt).getTime() <= now });
  });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ models: list }));
});

// SBC-2 (SPEC-sidebar-card-carousel.md §6.1): process-wide single snapshot of GET /api/model-quota,
// shared by every workspace/browser/tab so the sidebar carousel rotating through quota cards never
// causes a new query per page-flip. `model-quota.js` itself is untouched — this cache sits purely in
// server.js, in front of modelQuota.fetchAllQuota().
let quotaSnapshot = null; // { data, fetchedAt: <ms epoch>, degraded: boolean }
let quotaInFlight = null; // shared in-flight Promise<data> while a refetch is already running
const QUOTA_MIN_MAX_AGE_SEC = 30; // server-enforced floor — a misconfigured maxAgeSec can never hammer upstream faster than this
const QUOTA_DEFAULT_MAX_AGE_SEC = 300; // back-compat default for callers (old frontend) that never pass ?maxAgeSec
async function getQuotaSnapshot(maxAgeSec, force) {
  const now = Date.now();
  const effectiveMaxAgeSec = Math.max(QUOTA_MIN_MAX_AGE_SEC, (typeof maxAgeSec === 'number' && isFinite(maxAgeSec)) ? maxAgeSec : QUOTA_DEFAULT_MAX_AGE_SEC);
  // SPEC-model-quota.md §9 D11/D12 (MQR-3): a snapshot whose last fetch contained any broken/stale
  // provider is not trustworthy for the full TTL — cap its reuse window at the 30s floor so a
  // transient network hiccup can't leave a red/yellow card glued on screen for up to 5 minutes.
  const cacheWindowSec = (quotaSnapshot && quotaSnapshot.degraded) ? Math.min(effectiveMaxAgeSec, QUOTA_MIN_MAX_AGE_SEC) : effectiveMaxAgeSec;
  if (!force && quotaSnapshot && (now - quotaSnapshot.fetchedAt) < cacheWindowSec * 1000) {
    return { data: quotaSnapshot.data, fetchedAt: quotaSnapshot.fetchedAt, cached: true };
  }
  // Concurrency guard: if a refetch is already underway (triggered by another request that arrived
  // just before this one), piggyback on it instead of firing a second upstream query.
  if (quotaInFlight) {
    const data = await quotaInFlight;
    return { data, fetchedAt: quotaSnapshot ? quotaSnapshot.fetchedAt : now, cached: true };
  }
  quotaInFlight = modelQuota.fetchAllQuota();
  try {
    const data = await quotaInFlight;
    const degraded = Array.isArray(data.providers) && data.providers.some((p) => p.health === 'broken' || p.health === 'stale');
    quotaSnapshot = { data, fetchedAt: Date.now(), degraded };
    return { data, fetchedAt: quotaSnapshot.fetchedAt, cached: false };
  } finally {
    quotaInFlight = null;
  }
}

// API: Model quota dashboard — active/proactive query (SPEC-model-quota.md §3), independent of
// /api/limits above (that one stays reactive/passive; this one reads local CLI state on demand).
// SBC-2: now backed by the process-wide cache above — ?maxAgeSec=N (floor 30s) / ?force=1 control
// freshness; response carries `cached`/`fetchedAt` so the frontend can show "N 分鐘前更新".
apiRouter.get('/api/model-quota', async (req, res) => {
  try {
    const parsedUrl = url.parse(req.url, true);
    const q = parsedUrl.query || {};
    const maxAgeSec = q.maxAgeSec !== undefined ? parseInt(q.maxAgeSec, 10) : undefined;
    const force = q.force === '1' || q.force === 'true';
    const snap = await getQuotaSnapshot(maxAgeSec, force);
    const data = Object.assign({}, snap.data, { cached: snap.cached, fetchedAt: new Date(snap.fetchedAt).toISOString() });
    // MQ-12/13: persist health snapshot + notify only on ok→broken ("just broke") and broken→ok
    // ("recovered") transitions (D5, no notification fatigue). MQ-14: wrapped separately so a
    // notify failure never breaks this response; delivery itself is fire-and-forget (SinkManager
    // does not await/throw synchronously) and reuses the existing web+telegram sink pipeline.
    // SBC-2: only run this on an actual fetch (cached:false) — a cache HIT means the data hasn't
    // changed since the last time this already ran, so re-running it per request would just be
    // wasted disk I/O (and, in theory, able to double-fire a transition if timing lined up oddly).
    if (!snap.cached) try {
      const snapshotPath = path.join(GLOBAL_KNOWLEDGE_DIR, 'model-quota-health.json');
      const transitions = modelQuota.updateHealthSnapshot(data.providers, snapshotPath);
      for (const t of transitions) {
        const summary = t.kind === 'degraded'
          ? `${t.label} 額度查詢異常：${t.message || '原因不明'}`
          : `${t.label} 額度查詢已恢復正常。`;
        schedulerManager.sinkManager.deliver(['web', 'telegram'], {
          id: 'notif_quota_' + t.id + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
          kind: 'model_quota_health',
          type: t.kind === 'degraded' ? 'model_quota_degraded' : 'model_quota_recovered',
          providerId: t.id,
          providerLabel: t.label,
          message: t.message || null,
          summary,
          createdAt: t.since,
        });
      }
    } catch (notifyErr) {
      console.error('[model-quota] health notify error:', notifyErr.message);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: (err && err.message) || String(err) }));
  }
});

// API: Get TTS voice configuration
apiRouter.get('/api/voice-config', (req, res) => {
  const configPath = path.join(GLOBAL_KNOWLEDGE_DIR, 'voice-config.json');
  let config = { voice: '', speed: 1.2, browsers: {} };
  try {
    if (fs.existsSync(configPath)) {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
  } catch (e) {
    console.error('[Harness] Error reading voice config:', e);
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(config));
});

// BST4-2: GET /api/bpmn-styles — 全域自訂 BPMN 風格檔（global-knowledge/bpmn-styles/<id>.json），
// 比照 voice-config.json 的讀法（單純讀檔，不建索引）。目錄不存在／檔案壞掉一律視為「沒有自訂風格」，
// 不報 500，讓前端可以安心呼叫。回傳陣列，前端負責與內建包合併（同 id 以這裡回傳的為準）。
apiRouter.get('/api/bpmn-styles', (req, res) => {
  const dir = path.join(GLOBAL_KNOWLEDGE_DIR, 'bpmn-styles');
  const packs = [];
  try {
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const pack = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          if (pack && pack.id) packs.push(pack);
        } catch (e) {
          console.error('[Harness] Error reading custom bpmn style', f, e.message);
        }
      }
    }
  } catch (e) {
    console.error('[Harness] Error listing bpmn-styles dir:', e.message);
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ packs }));
});

// BST4-3: POST /api/bpmn-styles — 存一份自訂風格（global-knowledge/bpmn-styles/<id>.json）。
// id 只允許小寫英數與 -/_（同時當檔名用，必須擋住路徑穿越）；內建 id 不可覆寫成檔案以外的東西——
// 使用者真要覆寫內建包也允許（規格 §6.2：同 id 以使用者檔為準，刪掉 json 即復原）。
const BPMN_STYLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
apiRouter.post('/api/bpmn-styles', (req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    try {
      const pack = JSON.parse(body || '{}');
      const id = String(pack && pack.id || '');
      if (!BPMN_STYLE_ID_RE.test(id)) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'invalid id' })); return; }
      if (!Array.isArray(pack.typeColors)) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'typeColors required' })); return; }
      const dir = path.join(GLOBAL_KNOWLEDGE_DIR, 'bpmn-styles');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, id + '.json'), JSON.stringify(pack, null, 2), 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// BST4-3: DELETE /api/bpmn-styles/:id — 刪掉自訂風格檔（內建包因此復原成程式內建定義）。
apiRouter.delete('/api/bpmn-styles/:id', (req, res, ctx) => {
  const id = String(ctx.params.id || '');
  if (!BPMN_STYLE_ID_RE.test(id)) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'invalid id' })); return; }
  try {
    const f = path.join(GLOBAL_KNOWLEDGE_DIR, 'bpmn-styles', id + '.json');
    if (fs.existsSync(f)) fs.unlinkSync(f);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
});

// ── MTGT: 逐字稿文件匯入（docx/txt）樣板解析 + 預覽確認（spec §11）───────────────────────────
// 樣板存於 global-knowledge/transcript-templates/<id>.json（跨工作區共用，純資料，改動免 Deploy）。
// 解析（切段/套 regex/算命中率）交給 render-service/transcript_template.py（純文字，零新依賴）。

// 上傳 base64 或本地路徑 → 落一份可讀檔案供 python 解析；base64 落在 workspace 的 runtime/tmp
// （天條：產出只留本工作區），呼叫端算完命中率就刪，不留垃圾。回傳 { srcPath, cleanup }。
function _mtgResolveSourceFile(opts, wctx) {
  if (opts.path) {
    const p = String(opts.path);
    if (!fs.existsSync(p)) throw new Error('找不到本地檔案：' + p);
    return { srcPath: p, cleanup: false };
  }
  if (opts.dataUrl) {
    let safeName = path.basename(String(opts.filename || 'transcript')).replace(/[\\/]/g, '_').replace(/[\x00-\x1f<>:"|?*]/g, '_');
    if (!safeName || safeName === '.' || safeName.includes('..')) safeName = 'transcript';
    const ext = path.extname(safeName).toLowerCase() || '.txt';
    const m = String(opts.dataUrl).match(/^data:[^;,]*(?:;base64)?,([\s\S]*)$/);
    const b64 = m ? m[1] : String(opts.dataUrl);
    let buf; try { buf = Buffer.from(b64, 'base64'); } catch (e) { buf = null; }
    if (!buf || !buf.length) throw new Error('上傳內容空白或格式錯誤');
    const tmpDir = path.join(wctx.harnessDir, 'runtime', 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmpPath = path.join(tmpDir, 'transcript_preview_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + ext);
    fs.writeFileSync(tmpPath, buf);
    return { srcPath: tmpPath, cleanup: true };
  }
  throw new Error('需要 file（上傳）或 path（本地路徑）');
}

// GET /api/meeting/transcript-templates — 列出可用樣板（內建 teams + 之後「樣板解析」學到的）。
apiRouter.get('/api/meeting/transcript-templates', (req, res) => {
  const dir = path.join(GLOBAL_KNOWLEDGE_DIR, 'transcript-templates');
  const templates = [];
  try {
    if (fs.existsSync(dir)) {
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const t = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          if (t && t.id) templates.push({ id: t.id, name: t.name || t.id, createdBy: t.createdBy || '' });
        } catch (e) { console.error('[Meeting] transcript-templates 讀取失敗', f, e.message); }
      }
    }
  } catch (e) { console.error('[Meeting] transcript-templates 列表失敗', e.message); }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, templates }));
});

// POST /api/meeting/transcript-preview — MTGT-2：{ path|dataUrl+filename, templateId } → 預覽表格。
apiRouter.post('/api/meeting/transcript-preview', (req, res) => {
  const wctx = resolveWorkspace(req);
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    let tmpPath = null;
    try {
      const opts = JSON.parse(body || '{}');
      const templateId = String(opts.templateId || 'none');
      const { srcPath, cleanup } = _mtgResolveSourceFile(opts, wctx);
      if (cleanup) tmpPath = srcPath;
      const templatesDir = path.join(GLOBAL_KNOWLEDGE_DIR, 'transcript-templates');
      const script = path.join(RENDER_SERVICE_DIR, 'transcript_template.py');
      const run = await spawnAsync(venvPython(), [script, '--action', 'preview', '--source', srcPath, '--template-id', templateId, '--templates-dir', templatesDir],
        { env: venvSpawnEnv(), timeout: 60000, encoding: 'utf8' });
      let out;
      if (run.status === 0) { try { out = JSON.parse((run.stdout || '').trim()); } catch (e) { out = { ok: false, error: '解析輸出失敗' }; } }
      else { out = { ok: false, error: (run.stderr || '預覽失敗').slice(-500) }; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    } finally {
      if (tmpPath) { try { fs.unlinkSync(tmpPath); } catch (e) {} }
    }
  });
});

// 「樣板解析」的 LLM prompt：只要求輸出樣板 JSON（Python re 具名群組），不加任何說明文字。
function _transcriptLearnPrompt(sampleText) {
  return '你是一個逐字稿格式偵探。以下是一段會議逐字稿的原始文字（已用空白行切成多個「段」，每段理論上是一位講者的一次發言）。\n'
    + '請分析這些段落的共同排列規律，回傳一個 JSON 物件（不要加 markdown code block、不要任何說明文字，只輸出 JSON），格式如下：\n'
    + '{"id":"建議的英文小寫 id（3-20字，只能 a-z 0-9 - _）","name":"這個格式的中文名稱（例如 XX會議軟體逐字稿）",'
    + '"blockPattern":"Python re 正規表示式字串，用 (?P<speaker>...) (?P<time>...) (?P<text>...) 三個具名群組分別對應講者/時間/內容；'
    + '整段比對用 ^ 開頭 $ 結尾；內容可能跨多行，呼叫端會用 re.DOTALL 編譯，你不用自己加 (?s) 旗標"}\n'
    + '若某些段落沒有明顯的講者或時間，speaker 或 time 群組可以匹配空字串，但 regex 裡仍要保留這兩個具名群組。\n'
    + '只需要判斷這一種格式，不用列出多個候選，也不用附任何解釋。\n\n以下是原始文字樣本（已依空白行分段）：\n\n' + sampleText;
}

// 從模型輸出裡取出第一個 JSON 物件（容忍 ```json fence／前後贅字）。
function _extractLlmJsonObject(text) {
  let t = String(text || '').trim();
  t = t.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  const m = t.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('模型未回傳可解析的 JSON');
  return JSON.parse(m[0]);
}

const TRANSCRIPT_TEMPLATE_ID_RE = /^[a-z][a-z0-9_-]{2,29}$/;

// POST /api/meeting/transcript-learn — MTGT-4：「樣板解析」按鈕。送樣本給模型 → 候選樣板 →
// 後端自行套用驗證（命中率 ≥60% 才落檔）→ 成功後立即回新樣板 id + 用該樣板跑出的預覽結果。
apiRouter.post('/api/meeting/transcript-learn', (req, res) => {
  const wctx = resolveWorkspace(req);
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    let tmpPath = null;
    try {
      const opts = JSON.parse(body || '{}');
      const { srcPath, cleanup } = _mtgResolveSourceFile(opts, wctx);
      if (cleanup) tmpPath = srcPath;
      const templatesDir = path.join(GLOBAL_KNOWLEDGE_DIR, 'transcript-templates');
      const script = path.join(RENDER_SERVICE_DIR, 'transcript_template.py');

      const extractRun = await spawnAsync(venvPython(), [script, '--action', 'extract', '--source', srcPath],
        { env: venvSpawnEnv(), timeout: 60000, encoding: 'utf8' });
      if (extractRun.status !== 0) throw new Error((extractRun.stderr || '取出文字失敗').slice(-500));
      const extracted = JSON.parse((extractRun.stdout || '').trim());
      if (!extracted.ok) throw new Error(extracted.error || '取出文字失敗');
      const fullText = extracted.text || '';
      const sample = fullText.split('\n').slice(0, 80).join('\n').slice(0, 6000);
      if (!sample.trim()) throw new Error('檔案內容是空的，無法學樣板');

      const llmRes = await runModelsSequential({ prompt: _transcriptLearnPrompt(sample), models: [DEFAULT_MEETING_MODEL], perTimeoutMs: MEETING_SUMMARY_TIMEOUT_MS, wsRoot: wctx.root });
      const lr = llmRes[0];
      if (!lr || !lr.ok) throw new Error((lr && lr.error) || '呼叫模型失敗');
      const candidate = _extractLlmJsonObject(lr.output);
      if (!candidate.blockPattern) throw new Error('模型回傳缺少 blockPattern');
      let id = String(candidate.id || '').toLowerCase().replace(/[^a-z0-9_-]/g, '');
      if (!TRANSCRIPT_TEMPLATE_ID_RE.test(id)) id = 'learned-' + Date.now().toString(36);
      let finalId = id, n = 2;
      while (fs.existsSync(path.join(templatesDir, finalId + '.json'))) { finalId = id + '-' + n; n++; }

      const validateRun = await spawnAsync(venvPython(), [script, '--action', 'validate', '--source', srcPath, '--template-json', JSON.stringify({ blockPattern: candidate.blockPattern }), '--templates-dir', templatesDir],
        { env: venvSpawnEnv(), timeout: 60000, encoding: 'utf8' });
      let vout;
      if (validateRun.status === 0) { try { vout = JSON.parse((validateRun.stdout || '').trim()); } catch (e) { vout = { ok: false, error: '驗證輸出解析失敗' }; } }
      else { vout = { ok: false, error: (validateRun.stderr || '驗證失敗').slice(-500) }; }
      if (!vout.ok || !vout.passed) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: '新樣板命中率僅 ' + (vout.matchRate || 0) + '%，未達 60% 門檻，不落檔', matchRate: vout.matchRate || 0 }));
      }

      const templateFile = {
        id: finalId,
        name: (candidate.name || finalId).trim(),
        blockPattern: candidate.blockPattern,
        blockSplit: 'blank-line',
        createdBy: 'learned',
        createdAt: new Date().toISOString(),
      };
      fs.mkdirSync(templatesDir, { recursive: true });
      fs.writeFileSync(path.join(templatesDir, finalId + '.json'), JSON.stringify(templateFile, null, 2), 'utf8');

      const previewRun = await spawnAsync(venvPython(), [script, '--action', 'preview', '--source', srcPath, '--template-id', finalId, '--templates-dir', templatesDir],
        { env: venvSpawnEnv(), timeout: 60000, encoding: 'utf8' });
      let preview = { ok: true, total: vout.total, matched: vout.matched, matchRate: vout.matchRate, rows: vout.rows, warnings: vout.warnings };
      if (previewRun.status === 0) { try { preview = JSON.parse((previewRun.stdout || '').trim()); } catch (e) {} }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, templateId: finalId, preview }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    } finally {
      if (tmpPath) { try { fs.unlinkSync(tmpPath); } catch (e) {} }
    }
  });
});

// ── 回報給 Hana（SPEC-issue-report.md §5.4，IR1）：問題單存 HARNESS_HOME/.harness/issues/，所有工作區共用 ──
// GET /api/issues/config — 前端錄製器讀「保留幾分鐘」（D5）。必須排在 /api/issues/:id 之前。
apiRouter.get('/api/issues/config', (req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(issuesStore.readConfig(HARNESS_HOME)));
});
// POST /api/issues — 送件（含 rrweb 事件，上限 30MB，超過 413）
apiRouter.post('/api/issues', (req, res) => {
  const chunks = []; let size = 0; let tooBig = false;
  req.on('data', c => {
    if (tooBig) return;
    size += c.length;
    if (size > issuesStore.MAX_BODY_BYTES) { tooBig = true; chunks.length = 0; return; }
    chunks.push(c);
  });
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (tooBig) return send(413, { error: '回報內容超過 30MB 上限' });
    try {
      const data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const wctx = resolveWorkspace(req);
      if (data && data.auto) {   // IR4-AUTO：跨分頁 60 秒去重，命中就只累加次數、不新建
        const dup = issuesStore.dedupAuto(HARNESS_HOME, data.auto, { workspace: wctx.root });
        if (dup) return send(200, { id: dup.id, deduped: true, count: dup.count });
      }
      const issue = issuesStore.createIssue(HARNESS_HOME, data, { workspace: wctx.root });
      send(201, { id: issue.id, status: issue.status, workspace: issue.workspace });
    } catch (e) {
      send(e.status || 400, { error: e.message });
    }
  });
});
// GET /api/issues?status=&type= — 清單（不含大欄位）
apiRouter.get('/api/issues', async (req, res, ctx) => {
  const qp = ctx.parsedUrl.query || {};
  const r = await issuesStore.listIndexed(HARNESS_HOME, { status: qp.status, type: qp.type });   // IDX-ISS：一次只讀一次目錄
  const headers = { 'Content-Type': 'application/json', 'X-Open-Count': String(r.open) };
  if (r.fallback) headers['X-Index-Fallback'] = '1';
  res.writeHead(200, headers);
  res.end(JSON.stringify(r.items));
});
// GET /api/issues/summary — 側欄徽章用：未結案數（待處理＋處理中＋已修正待驗證）。必須排在 :id 之前。
apiRouter.get('/api/issues/summary', async (req, res) => {
  const r = await issuesStore.listIndexed(HARNESS_HOME);
  const headers = { 'Content-Type': 'application/json' };
  if (r.fallback) headers['X-Index-Fallback'] = '1';
  res.writeHead(200, headers);
  res.end(JSON.stringify({ open: r.open, total: r.total }));
});
// GET /api/issues/:id — 單筆（issue.json + timeline.md）
apiRouter.get('/api/issues/:id', (req, res, ctx) => {
  const it = issuesStore.readIssue(HARNESS_HOME, ctx.params.id);
  if (!it) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(Object.assign({}, it, { timeline: issuesStore.readTimeline(HARNESS_HOME, it.id) })));
});
// GET /api/issues/:id/replay — rrweb 事件。檔案本身就是 gzip，原樣送出並標 Content-Encoding，瀏覽器自動解開。
apiRouter.get('/api/issues/:id/replay', (req, res, ctx) => {
  const gz = issuesStore.readReplayGz(HARNESS_HOME, ctx.params.id);
  if (!gz) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip', 'Content-Length': gz.length, 'Cache-Control': 'no-store' });
  res.end(gz);
});
// GET /api/issues/:id/timeline — 文字時間軸原文（timeline.md）
apiRouter.get('/api/issues/:id/timeline', (req, res, ctx) => {
  const it = issuesStore.readIssue(HARNESS_HOME, ctx.params.id);
  if (!it) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
  res.end(issuesStore.readTimeline(HARNESS_HOME, it.id));
});
// GET /api/issues/:id/files/:name — 貼圖／指認圖（檔名白名單＋路徑必須落在該筆 files/ 內，防路徑穿越）
apiRouter.get('/api/issues/:id/files/:name', (req, res, ctx) => {
  const f = issuesStore.resolveFile(HARNESS_HOME, ctx.params.id, ctx.params.name);
  if (!f) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  res.writeHead(200, { 'Content-Type': f.mime, 'Cache-Control': 'private, max-age=3600' });
  fs.createReadStream(f.abs).pipe(res);
});
// POST /api/issues/:id/sessions { sessionId, label? } — 記一段頭像對話進 linkedSessions[]（去重）
apiRouter.post('/api/issues/:id/sessions', (req, res, ctx) => {
  let body = '';
  req.on('data', c => { body += c; if (body.length > 10000) req.destroy(); });
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    try {
      const d = JSON.parse(body || '{}');
      const linked = issuesStore.linkSession(HARNESS_HOME, ctx.params.id, d.sessionId, d.label);
      if (!linked) return send(404, { error: 'not found' });
      send(200, { linkedSessions: linked });
    } catch (e) { send(e.status || 400, { error: e.message }); }
  });
});
// POST /api/issues/:id/status { status, note?, by? } — 改狀態（走 updateIssueStatus：寫狀態紀錄、同步清單目錄、結案自動歸檔）
apiRouter.post('/api/issues/:id/status', (req, res, ctx) => {
  let body = '';
  req.on('data', c => { body += c; if (body.length > 10000) req.destroy(); });
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    try {
      const d = JSON.parse(body || '{}');
      const it = issuesStore.updateIssueStatus(HARNESS_HOME, ctx.params.id, d.status, d.by || 'commander', d.note);
      if (!it) return send(404, { error: 'not found' });
      send(200, { id: it.id, status: it.status, history: it.history });
    } catch (e) { send(e.status || 400, { error: e.message }); }
  });
});

// GET /api/notes?status=&scope=
apiRouter.get('/api/notes', (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const norm = p => { try { return path.resolve(String(p || '')).toLowerCase(); } catch (e) { return ''; } };
  const active = norm(wctx.root);
  const qp = ctx.parsedUrl.query;
  const status = qp.status || 'active';
  const scope = qp.scope || 'workspace';
  let list = readNotes();
  if (status !== 'all') list = list.filter(n => n.status === status);
  if (scope !== 'all') list = list.filter(n => norm(n.workspace || WORKSPACE_ROOT) === active);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(list));
});

// POST /api/notes — create. body {text, color?, x?, y?, dueAt?}
apiRouter.post('/api/notes', (req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const data = JSON.parse(body || '{}');
      const text = String(data.text || '').trim();
      if (!text) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'text required' })); return; }
      const wctx = resolveWorkspace(req);
      const now = new Date().toISOString();
      const note = {
        id: genNoteId(),
        text,
        color: NOTE_COLORS.includes(data.color) ? data.color : 'yellow',
        x: typeof data.x === 'number' ? data.x : (0.08 + Math.random() * 0.55),
        y: typeof data.y === 'number' ? data.y : (0.08 + Math.random() * 0.55),
        z: Date.now(),
        w: typeof data.w === 'number' ? data.w : null,
        dueAt: data.dueAt || null,
        remindedAt: null,
        status: 'active',
        workspace: wctx.root,
        createdAt: now,
        updatedAt: now,
        completedAt: null,
      };
      await updateNotes(list => { list.push(note); });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(note));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// PUT /api/notes/:id — update text/color/x/y/z/w/dueAt/status
apiRouter.put('/api/notes/:id', (req, res, ctx) => {
  const nid = ctx.params.id;
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const patch = JSON.parse(body || '{}');
      const note = await updateNotes(list => {
        const idx = list.findIndex(n => n.id === nid);
        if (idx === -1) return null;
        const note = list[idx];
        const FIELDS = ['text', 'color', 'x', 'y', 'z', 'w', 'dueAt', 'status'];
        for (const f of FIELDS) { if (f in patch) note[f] = patch[f]; }
        if ('color' in patch && !NOTE_COLORS.includes(note.color)) note.color = 'yellow';
        if ('status' in patch) {
          if (patch.status === 'done') { note.completedAt = new Date().toISOString(); note.remindedAt = null; }
          else if (patch.status === 'active') { note.completedAt = null; }
        }
        note.updatedAt = new Date().toISOString();
        return note;
      });
      if (!note) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(note));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// DELETE /api/notes/:id — permanent delete
apiRouter.delete('/api/notes/:id', async (req, res, ctx) => {
  const nid = ctx.params.id;
  let ok = false;
  try {
    await updateNotes(list => {
      const next = list.filter(n => n.id !== nid);
      ok = next.length !== list.length;
      return next;
    });
  } catch (e) { ok = false; }
  res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok }));
});

// Whiteboards (SPEC-whiteboard.md §5) — unlike notes/pm, genuinely per-workspace directory tree
// under <workspace>/.harness/whiteboards/ (天條: never written outside the current workspace).
const WHITEBOARD_MAX_BYTES = 8 * 1024 * 1024; // §5.1 soft warning threshold (front-end only)

// SPEC-whiteboard.md §8 (WB4/WB-15) — Hana (or any caller without a live Excalidraw instance, e.g. a
// CLI skill) posts bare-bones element descriptions; Excalidraw's renderer will crash/misbehave on
// elements missing internal bookkeeping fields (id/seed/versionNonce/version/…). This backfills every
// field Excalidraw actually needs, preserving anything the caller already supplied.
function _wbRandInt() { return Math.floor(Math.random() * 2147483647); }
function fillElementDefaults(el) {
  el = el && typeof el === 'object' ? el : {};
  const type = el.type || 'rectangle';
  const now = Date.now();
  const base = {
    id: el.id || ('el_' + now + '_' + Math.random().toString(36).slice(2, 8)),
    type,
    x: typeof el.x === 'number' ? el.x : 0,
    y: typeof el.y === 'number' ? el.y : 0,
    width: typeof el.width === 'number' ? el.width : 100,
    height: typeof el.height === 'number' ? el.height : 100,
    angle: typeof el.angle === 'number' ? el.angle : 0,
    strokeColor: el.strokeColor || '#1e1e1e',
    backgroundColor: el.backgroundColor || 'transparent',
    fillStyle: el.fillStyle || 'hachure',
    strokeWidth: typeof el.strokeWidth === 'number' ? el.strokeWidth : 2,
    strokeStyle: el.strokeStyle || 'solid',
    roughness: typeof el.roughness === 'number' ? el.roughness : 1,
    opacity: typeof el.opacity === 'number' ? el.opacity : 100,
    groupIds: Array.isArray(el.groupIds) ? el.groupIds : [],
    frameId: 'frameId' in el ? el.frameId : null,
    roundness: 'roundness' in el ? el.roundness : (type === 'rectangle' || type === 'diamond' || type === 'ellipse' ? { type: 3 } : null),
    seed: typeof el.seed === 'number' ? el.seed : _wbRandInt(),
    version: typeof el.version === 'number' ? el.version : 1,
    versionNonce: typeof el.versionNonce === 'number' ? el.versionNonce : _wbRandInt(),
    isDeleted: false,
    boundElements: 'boundElements' in el ? el.boundElements : null,
    updated: now,
    link: 'link' in el ? el.link : null,
    locked: !!el.locked
  };
  if (type === 'text') {
    base.text = el.text || '';
    base.fontSize = typeof el.fontSize === 'number' ? el.fontSize : 20;
    base.fontFamily = typeof el.fontFamily === 'number' ? el.fontFamily : 1;
    base.textAlign = el.textAlign || 'left';
    base.verticalAlign = el.verticalAlign || 'top';
    base.baseline = typeof el.baseline === 'number' ? el.baseline : base.fontSize;
    base.containerId = 'containerId' in el ? el.containerId : null;
    base.originalText = el.originalText || base.text;
    base.lineHeight = typeof el.lineHeight === 'number' ? el.lineHeight : 1.25;
  }
  if (type === 'arrow' || type === 'line') {
    base.points = Array.isArray(el.points) ? el.points : [[0, 0], [base.width, base.height]];
    base.lastCommittedPoint = 'lastCommittedPoint' in el ? el.lastCommittedPoint : null;
    // Excalidraw arrow binding — {elementId, focus, gap} — links an arrow endpoint to a shape so
    // dragging the shape drags the arrow with it (SPEC-whiteboard.md §8: 畫連線圖用).
    base.startBinding = 'startBinding' in el ? el.startBinding : null;
    base.endBinding = 'endBinding' in el ? el.endBinding : null;
    base.startArrowhead = 'startArrowhead' in el ? el.startArrowhead : null;
    base.endArrowhead = 'endArrowhead' in el ? el.endArrowhead : (type === 'arrow' ? 'arrow' : null);
  }
  if (type === 'freedraw') {
    base.points = Array.isArray(el.points) ? el.points : [[0, 0]];
    base.pressures = Array.isArray(el.pressures) ? el.pressures : [];
    base.simulatePressure = 'simulatePressure' in el ? el.simulatePressure : true;
    base.lastCommittedPoint = 'lastCommittedPoint' in el ? el.lastCommittedPoint : null;
  }
  return Object.assign({}, el, base);
}

// GET /api/whiteboards — list current workspace's boards
apiRouter.get('/api/whiteboards', async (req, res) => {
  const wctx = resolveWorkspace(req);
  const r = await whiteboardsStore.listBoards(wctx.root); // IDX-WB: 讀目錄；壞檔走保底掃描
  const h = { 'Content-Type': 'application/json' };
  if (r.fallback) h['X-Index-Fallback'] = '1';
  res.writeHead(200, h);
  res.end(JSON.stringify(r.items));
});

// POST /api/whiteboards — create. body {title?}
apiRouter.post('/api/whiteboards', (req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const data = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const now = new Date().toISOString();
      const id = whiteboardsStore.genWhiteboardId();
      const title = String(data.title || '').trim() || '未命名白板';
      const meta = { id, title, createdAt: now, updatedAt: now };
      const board = { id, title, elements: [], appState: {}, files: {}, updatedAt: now };
      whiteboardsStore.writeBoard(wctx.root, id, board);
      await whiteboardsStore.upsertMeta(wctx.root, meta);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(meta));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// GET /api/whiteboards/:id — full board content
apiRouter.get('/api/whiteboards/:id', (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const board = whiteboardsStore.readBoard(wctx.root, ctx.params.id);
  if (!board) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(board));
});

// PUT /api/whiteboards/:id — save. body {title?, elements?, appState?, files?}
apiRouter.put('/api/whiteboards/:id', (req, res, ctx) => {
  const id = ctx.params.id;
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const patch = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const board = whiteboardsStore.readBoard(wctx.root, id);
      if (!board) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
      const FIELDS = ['title', 'elements', 'appState', 'files'];
      for (const f of FIELDS) { if (f in patch) board[f] = patch[f]; }
      board.updatedAt = new Date().toISOString();
      whiteboardsStore.writeBoard(wctx.root, id, board);
      await whiteboardsStore.upsertMeta(wctx.root, { id, title: board.title || '', updatedAt: board.updatedAt });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: board.id, title: board.title, updatedAt: board.updatedAt }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// DELETE /api/whiteboards/:id — permanent delete (destructive; front-end must confirm)
apiRouter.delete('/api/whiteboards/:id', async (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const board = whiteboardsStore.readBoard(wctx.root, ctx.params.id);
  if (!board) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  await whiteboardsStore.deleteBoard(wctx.root, ctx.params.id);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});

// Barcode sets (SPEC-barcode-teleprompter.md §3) — per-workspace tree under <ws>/.harness/barcodes/.
function barcodeJson(res, code, obj, extra) {
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json' }, extra || {}));
  res.end(JSON.stringify(obj));
}
function barcodeBody(req, res, fn) {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try { await fn(body ? JSON.parse(body) : {}); }
    catch (e) { barcodeJson(res, e.status || 400, { error: e.message }); }
  });
}
// GET /api/barcodes — 清單（只有標題與時間等目錄欄位）
apiRouter.get('/api/barcodes', async (req, res) => {
  const wctx = resolveWorkspace(req);
  try {
    const r = await barcodesStore.listSets(wctx.root);
    barcodeJson(res, 200, r.items, r.fallback ? { 'X-Index-Fallback': '1' } : null);
  } catch (e) { barcodeJson(res, 500, { error: e.message }); }
});
// POST /api/barcodes — 新增。body {title?, format?, layout?, items?}
apiRouter.post('/api/barcodes', (req, res) => {
  const wctx = resolveWorkspace(req);
  barcodeBody(req, res, async (data) => barcodeJson(res, 201, await barcodesStore.createSet(wctx.root, data)));
});
// GET /api/barcodes/:id — 整份條碼集（含值清單）
apiRouter.get('/api/barcodes/:id', async (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const s = await barcodesStore.readSet(wctx.root, ctx.params.id);
  if (!s) return barcodeJson(res, 404, { error: 'not found' });
  barcodeJson(res, 200, s);
});
// PUT /api/barcodes/:id — 部分更新。body {title?, format?, layout?, items?}
apiRouter.put('/api/barcodes/:id', (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  barcodeBody(req, res, async (patch) => {
    const s = await barcodesStore.updateSet(wctx.root, ctx.params.id, patch);
    if (!s) return barcodeJson(res, 404, { error: 'not found' });
    barcodeJson(res, 200, s);
  });
});
// DELETE /api/barcodes/:id — 永久刪除（前端要先二次確認）
apiRouter.delete('/api/barcodes/:id', async (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  try {
    const ok = await barcodesStore.deleteSet(wctx.root, ctx.params.id);
    barcodeJson(res, ok ? 200 : 404, { ok });
  } catch (e) { barcodeJson(res, e.status || 500, { error: e.message }); }
});

// Teleprompter（提詞器，SPEC-barcode-teleprompter.md §4）— per-workspace tree under <ws>/.harness/teleprompter/.
// GET 單筆時多帶 effective（講稿實際生效的顯示設定＝預設←工作區預設←講稿覆寫）與 windowPref（上次提詞視窗大小位置）。
// 工作區預設設定走獨立路徑 /api/teleprompter-settings（避免和 :id 衝突）。
apiRouter.get('/api/teleprompter', async (req, res) => {
  const wctx = resolveWorkspace(req);
  try {
    const r = await teleprompterStore.listScripts(wctx.root);
    barcodeJson(res, 200, r.items, r.fallback ? { 'X-Index-Fallback': '1' } : null);
  } catch (e) { barcodeJson(res, 500, { error: e.message }); }
});
apiRouter.post('/api/teleprompter', (req, res) => {
  const wctx = resolveWorkspace(req);
  barcodeBody(req, res, async (data) => barcodeJson(res, 201, await teleprompterStore.createScript(wctx.root, data)));
});
apiRouter.get('/api/teleprompter-settings', async (req, res) => {
  const wctx = resolveWorkspace(req);
  try { barcodeJson(res, 200, await teleprompterStore.readSettings(wctx.root)); }
  catch (e) { barcodeJson(res, 500, { error: e.message }); }
});
apiRouter.put('/api/teleprompter-settings', (req, res) => {
  const wctx = resolveWorkspace(req);
  barcodeBody(req, res, async (patch) => barcodeJson(res, 200, await teleprompterStore.updateSettings(wctx.root, patch)));
});
apiRouter.get('/api/teleprompter/:id', async (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const s = await teleprompterStore.readScript(wctx.root, ctx.params.id);
  if (!s) return barcodeJson(res, 404, { error: 'not found' });
  const ws = await teleprompterStore.readSettings(wctx.root);
  barcodeJson(res, 200, Object.assign({}, s, { effective: teleprompterStore.effectiveOf(s, ws), windowPref: ws.window }));
});
apiRouter.put('/api/teleprompter/:id', (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  barcodeBody(req, res, async (patch) => {
    const s = await teleprompterStore.updateScript(wctx.root, ctx.params.id, patch);
    if (!s) return barcodeJson(res, 404, { error: 'not found' });
    barcodeJson(res, 200, s);
  });
});
apiRouter.delete('/api/teleprompter/:id', async (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  try {
    const ok = await teleprompterStore.deleteScript(wctx.root, ctx.params.id);
    barcodeJson(res, ok ? 200 : 404, { ok });
  } catch (e) { barcodeJson(res, e.status || 500, { error: e.message }); }
});

// BT4（SPEC-barcode-teleprompter.md §12）：從簡報匯入講稿——一頁一章。只讀當前工作區內的 .html，越界一律 403。
// GET  /api/teleprompter-import/decks          列出可匯入的簡報 [{path,name,slides,withTranscript,mtime}]
// POST /api/teleprompter-import {path,title?}  讀 deck 的 data-transcript → 建新講稿（回 201＋{script,slides,chapters,noNarration}）
apiRouter.get('/api/teleprompter-import/decks', async (req, res) => {
  const wctx = resolveWorkspace(req);
  try { barcodeJson(res, 200, await teleprompterImport.listDecks(wctx.root)); }
  catch (e) { barcodeJson(res, e.status || 500, { error: e.message }); }
});
apiRouter.post('/api/teleprompter-import', (req, res) => {
  const wctx = resolveWorkspace(req);
  barcodeBody(req, res, async (data) => {
    const html = await teleprompterImport.readDeck(wctx.root, data && data.path);
    const r = teleprompterImport.deckToScript(html);
    if (!r.slides) return barcodeJson(res, 422, { error: '這個檔案裡找不到投影片（需要 <section class="slide">）' });
    const base = path.basename(String(data.path)).replace(/\.html?$/i, '');
    const s = await teleprompterStore.createScript(wctx.root, { title: String(data.title || '').trim() || base, text: r.text });
    barcodeJson(res, 201, { script: s, slides: r.slides, chapters: r.chapters, noNarration: r.noNarration, truncated: s.text.length < r.text.length });
  });
});

// POST /api/whiteboards/:id/elements — SPEC-whiteboard.md §8 (WB4/WB-15): Hana 也能畫。
// body { elements:[...], mode:'append'|'replace' }。elements 只需給有意義的欄位（type/x/y/…），
// 缺的內部欄位（id/seed/versionNonce/version…）由 fillElementDefaults 補齊，防止前端 Excalidraw 炸掉。
// mode=replace 也是「Hana 讀現有 elements、重算座標做對齊/等距排列」的寫回路徑（§8.2）。
apiRouter.post('/api/whiteboards/:id/elements', (req, res, ctx) => {
  const id = ctx.params.id;
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const data = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const board = whiteboardsStore.readBoard(wctx.root, id);
      if (!board) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
      const incoming = Array.isArray(data.elements) ? data.elements : [];
      const filled = incoming.map(fillElementDefaults);
      const mode = data.mode === 'replace' ? 'replace' : 'append';
      board.elements = mode === 'replace' ? filled : (Array.isArray(board.elements) ? board.elements : []).concat(filled);
      board.updatedAt = new Date().toISOString();
      whiteboardsStore.writeBoard(wctx.root, id, board);
      await whiteboardsStore.upsertMeta(wctx.root, { id, title: board.title || '', updatedAt: board.updatedAt });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, mode, count: filled.length, updatedAt: board.updatedAt }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// POST /api/whiteboards/:id/interpret — SPEC-whiteboard.md §7 (WB3): 框選 AI 判讀。
// body { image: 'data:image/png;base64,...'（只含框內元素的截圖）, prompt?, mode:'text'|'custom', model? }
// 圖片落地在 <id>/assets/interpret_<ts>.png（天條：工作區內、隨白板生死），再用既有一次性模型呼叫
// （_spawnCliPrintOnce）帶絕對路徑要求模型 Read（比照 chat 多模態「路徑＋Read」既有模式，不塞 base64 進 prompt）。
const WB_INTERPRET_TIMEOUT_MS = 90000; // §7.2 護欄：單次逾時 90 秒
const WB_INTERPRET_MAX_BYTES = 20 * 1024 * 1024; // 框選截圖遠小於整張白板存檔，20MB 綽綽有餘
const WB_INTERPRET_VISION_PROVIDERS = new Set(['claude', 'gemini']); // 已知能透過 CLI Read 讀圖的 provider；其餘退回 Claude（D3）
let _wbInterpretInFlight = false; // §7.2 護欄：同一時間只允許一個判讀請求在跑（單人平台，全域鎖即可）

apiRouter.post('/api/whiteboards/:id/interpret', (req, res, ctx) => {
  const id = ctx.params.id;
  let body = '';
  let tooBig = false;
  req.on('data', c => { body += c; if (body.length > WB_INTERPRET_MAX_BYTES) tooBig = true; });
  req.on('end', async () => {
    if (tooBig) { res.writeHead(413, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: '圖片過大' })); return; }
    if (_wbInterpretInFlight) { res.writeHead(429, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: '已有一個判讀請求在跑，請稍候再試' })); return; }
    let data;
    try { data = JSON.parse(body || '{}'); } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'bad json' })); return;
    }
    const wctx = resolveWorkspace(req);
    const board = whiteboardsStore.readBoard(wctx.root, id);
    if (!board) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
    const m = String(data.image || '').match(/^data:image\/([a-z0-9.+-]+);base64,(.+)$/i);
    if (!m) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: '缺少或格式錯誤的圖片' })); return; }
    const mode = data.mode === 'custom' ? 'custom' : 'text';
    const promptText = mode === 'custom'
      ? String(data.prompt || '').trim()
      : '辨識這張圖裡的手寫文字，只輸出文字本身，不要加說明';
    if (!promptText) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: '自訂模式需要輸入 prompt' })); return; }

    _wbInterpretInFlight = true;
    try {
      const assetsDir = path.join(whiteboardsStore.boardDir(wctx.root, id), 'assets');
      fs.mkdirSync(assetsDir, { recursive: true });
      const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
      const imgPath = path.join(assetsDir, `interpret_${Date.now()}.${ext}`);
      fs.writeFileSync(imgPath, Buffer.from(m[2], 'base64'));

      // D3: 預設用目前 chat 選定的 provider/model；不支援讀圖（未知能力）的 provider 退回 Claude。
      const { provider: reqProvider } = parseChatModel(data.model || DEFAULT_CHAT_MODEL);
      const useDefault = !WB_INTERPRET_VISION_PROVIDERS.has(reqProvider);
      const provider = useDefault ? 'claude' : reqProvider;
      const modelArg = useDefault ? 'sonnet' : parseChatModel(data.model || DEFAULT_CHAT_MODEL).modelArg;

      const prompt = `請用 Read 工具開啟並讀取這張圖片：${imgPath}\n\n${promptText}\n\n只回覆結果本身，不要加多餘的說明、前言或客套話。`;
      let text = '';
      try {
        text = await _spawnCliPrintOnce({ provider, modelArg, prompt, wsRoot: wctx.root, timeoutMs: WB_INTERPRET_TIMEOUT_MS });
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '模型呼叫失敗：' + (e.message || String(e)) }));
        return;
      }
      text = (text || '').trim();
      if (!text || text.startsWith('❌') || text.startsWith('⚠️')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: text || '模型沒有回覆內容，可能是逾時、未安裝／未登入，或看不懂這張圖片' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ text }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message || String(e) }));
    } finally {
      _wbInterpretInFlight = false;
    }
  });
});

// ── UI 設計系統 L1 元件庫 API（SPEC-ui-designer.md §5/§5.1，TASK.md UID-02）────────────────
// D12 工作區隔離鐵則：全部走 resolveWorkspace(req)，資料只讀寫該工作區的 .harness/uidesign/，
// 不做全域回退（沒有就是沒有，前端顯示「還沒有元件庫，要新建嗎」，絕不去讀 global 或別的工作區）。

// GET /api/ui/tokens — 當前工作區的設計 token
apiRouter.get('/api/ui/tokens', (req, res) => {
  const wctx = resolveWorkspace(req);
  const lib = uidesignStore.readLibrary(wctx.root);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(lib.tokens));
});

// PUT /api/ui/tokens — 覆寫設計 token
apiRouter.put('/api/ui/tokens', (req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    try {
      const tokens = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const lib = uidesignStore.readLibrary(wctx.root);
      lib.tokens = tokens;
      uidesignStore.writeLibrary(wctx.root, lib);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, tokens }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// GET /api/ui/components — 列表（不含 html/css 內文，輕量）；空清單時前端要顯示「新建或匯入」提示
apiRouter.get('/api/ui/components', async (req, res) => {
  const wctx = resolveWorkspace(req);
  const r = await uidesignStore.listComponents(wctx.root); // IDX-UID：只讀一份目錄（缺／壞時保底掃檔並背景重建）
  res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, r.fallback ? { 'X-Index-Fallback': '1' } : {}));
  res.end(JSON.stringify(r.items));
});

// POST /api/ui/components — 建立。body {name, category?, description?, html?, css?, params?, variants?}
apiRouter.post('/api/ui/components', (req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const data = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const now = new Date().toISOString();
      const id = uidesignStore.genComponentId();
      const name = String(data.name || '').trim() || '未命名元件';
      const component = {
        id, name,
        category: data.category || '未分類',
        description: data.description || '',
        params: Array.isArray(data.params) ? data.params : [],
        variants: Array.isArray(data.variants) ? data.variants : [],
        html: typeof data.html === 'string' ? data.html : '<button class="btn">按鈕</button>',
        css: typeof data.css === 'string' ? data.css : '.btn { padding: 8px 16px; border-radius: 8px; border: none; background: var(--ui-color-primary, #0891b2); color: #fff; }',
        createdAt: now, updatedAt: now
      };
      uidesignStore.writeComponent(wctx.root, id, component);
      await uidesignStore.upsertComponent(wctx.root, component);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(component));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// GET /api/ui/components/:id — 完整內容（含 html/css/params/variants）
apiRouter.get('/api/ui/components/:id', (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const component = uidesignStore.readComponent(wctx.root, ctx.params.id);
  if (!component) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(component));
});

// PUT /api/ui/components/:id — 更新。body 可帶任一欄位 {name, category, description, html, css, params, variants}
apiRouter.put('/api/ui/components/:id', (req, res, ctx) => {
  const id = ctx.params.id;
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const patch = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const component = uidesignStore.readComponent(wctx.root, id);
      if (!component) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
      const FIELDS = ['name', 'category', 'description', 'html', 'css', 'params', 'variants'];
      for (const f of FIELDS) { if (f in patch) component[f] = patch[f]; }
      component.updatedAt = new Date().toISOString();
      uidesignStore.writeComponent(wctx.root, id, component);
      await uidesignStore.upsertComponent(wctx.root, component);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(component));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// DELETE /api/ui/components/:id
apiRouter.delete('/api/ui/components/:id', async (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const component = uidesignStore.readComponent(wctx.root, ctx.params.id);
  if (!component) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  await uidesignStore.deleteComponent(wctx.root, ctx.params.id);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});

// ── UI 設計系統 L2 設計畫布（screens）API（SPEC-ui-designer.md §7 UID2，TASK.md UID-07）────
// D12 工作區隔離鐵則：一律 resolveWorkspace(req)，畫面只存在 <workspace>/.harness/uidesign/screens/，
// 不做全域回退。

// GET /api/ui/devices — 裝置清單＝出廠預設（桌機/平板/手機/PDA）＋ 當前工作區的自訂尺寸。
apiRouter.get('/api/ui/devices', (req, res) => {
  const wctx = resolveWorkspace(req);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(uidesignStore.listDevices(wctx.root)));
});

// POST /api/ui/devices — 新增自訂尺寸。body {label?, width, height}。存進工作區，之後選單選得到。
apiRouter.post('/api/ui/devices', (req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    try {
      const data = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const device = uidesignStore.addCustomDevice(wctx.root, data);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(device));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// DELETE /api/ui/devices/:id — 移除自訂尺寸（只影響選單，既有畫面的 frame 不動）。
apiRouter.delete('/api/ui/devices/:id', (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  uidesignStore.deleteCustomDevice(wctx.root, ctx.params.id);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});

// ── UI 設計系統 UID9：以「螢幕尺寸」設計（密度無關單位 dp，SPEC §7.2/D13）─────────────────
// 機型預設表當「種子」複製進工作區（models.json），D12：一律 resolveWorkspace(req)，不做全域回退。

// GET /api/ui/models — 機型清單（出廠預設 + 本工作區自訂，首次呼叫自動種子）
apiRouter.get('/api/ui/models', (req, res) => {
  const wctx = resolveWorkspace(req);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(uidesignStore.readModels(wctx.root)));
});

// POST /api/ui/models — 新增自訂機型。body {label?, diagonalInch, nativeWidth, nativeHeight}
apiRouter.post('/api/ui/models', (req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    try {
      const data = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const model = uidesignStore.addModel(wctx.root, data);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(model));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// DELETE /api/ui/models/:id — 只影響選單，既有畫面已記錄的 nativeWidth/scale 不受影響。
apiRouter.delete('/api/ui/models/:id', (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  uidesignStore.deleteModel(wctx.root, ctx.params.id);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});

// GET /api/ui/screens — 列當前工作區的畫面（index.json，輕量：不含 elements）
apiRouter.get('/api/ui/screens', async (req, res) => {
  const wctx = resolveWorkspace(req);
  const r = await uidesignStore.listScreens(wctx.root);
  res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, r.fallback ? { 'X-Index-Fallback': '1' } : {}));
  res.end(JSON.stringify(r.items));
});

// UID9：依 body 決定 unit。'dp'（尺寸模式）＝挑機型或自填「對角吋數＋實體解析度」，算出
// scale=PPI/160，畫框（frame）以 dp 呈現＝實體像素÷scale。其餘（含未帶 unit 的舊呼叫）維持
// 'px'（解析度模式），scale=1，frame 就是實體像素——向後相容、不影響 UID2 既有行為。
function resolveScreenSizing(wctx, data) {
  if (data.unit === 'dp') {
    let diagonalInch, nativeWidth, nativeHeight;
    if (data.modelId) {
      const model = uidesignStore.findModel(wctx.root, data.modelId);
      if (!model) throw new Error('找不到指定的機型');
      diagonalInch = model.diagonalInch; nativeWidth = model.nativeWidth; nativeHeight = model.nativeHeight;
    } else {
      diagonalInch = Number(data.diagonalInch);
      nativeWidth = Math.round(Number(data.nativeWidth));
      nativeHeight = Math.round(Number(data.nativeHeight));
    }
    if (!(diagonalInch > 0) || !nativeWidth || !nativeHeight) throw new Error('尺寸模式需要對角吋數與實體解析度');
    const { scale } = uidesignStore.computeScale(diagonalInch, nativeWidth, nativeHeight);
    const frame = { width: Math.round(nativeWidth / scale), height: Math.round(nativeHeight / scale) };
    return { unit: 'dp', diagonalInch, nativeWidth, nativeHeight, scale: Math.round(scale * 100) / 100, frame, device: data.modelId || null };
  }
  const deviceId = data.device || 'desktop-1440';
  const preset = uidesignStore.findDevice(wctx.root, deviceId) || uidesignStore.DEVICE_PRESETS[0];
  const frame = (data.frame && data.frame.width && data.frame.height)
    ? { width: Number(data.frame.width), height: Number(data.frame.height) }
    : { width: preset.width, height: preset.height };
  return { unit: 'px', diagonalInch: null, nativeWidth: null, nativeHeight: null, scale: 1, frame, device: deviceId };
}

// POST /api/ui/screens — 新建。body {name?, device?, frame?:{width,height}} 或 UID9 尺寸模式
// {unit:'dp', modelId?} / {unit:'dp', diagonalInch, nativeWidth, nativeHeight}
apiRouter.post('/api/ui/screens', (req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const data = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const now = new Date().toISOString();
      const id = uidesignStore.genScreenId();
      const sizing = resolveScreenSizing(wctx, data);
      const deviceId = sizing.unit === 'dp' ? sizing.device : (sizing.device || data.device || 'desktop-1440');
      // UID10 §7.3.1：語意標記（來源標記）。purpose/origin/sourceTemplateId 全部選填，沒帶
      // 就是未標記（undefined），向後相容——既有呼叫（沒帶這三個欄位）行為完全不變。
      const PURPOSES = ['login', 'list', 'detail', 'form', 'dashboard', 'scan', 'other'];
      const ORIGINS = ['manual', 'template', 'image', 'skill'];
      const screen = {
        id,
        name: String(data.name || '').trim() || '新畫面',
        device: deviceId,
        frame: sizing.frame,
        unit: sizing.unit,
        diagonalInch: sizing.diagonalInch,
        nativeWidth: sizing.nativeWidth,
        nativeHeight: sizing.nativeHeight,
        scale: sizing.scale,
        purpose: PURPOSES.includes(data.purpose) ? data.purpose : undefined,
        origin: ORIGINS.includes(data.origin) ? data.origin : 'manual',
        sourceTemplateId: data.sourceTemplateId || undefined,
        elements: Array.isArray(data.elements) ? data.elements : [],
        notes: typeof data.notes === 'string' ? data.notes : '',
        createdAt: now, updatedAt: now
      };
      uidesignStore.writeScreen(wctx.root, id, screen);
      await uidesignStore.upsertScreen(wctx.root, screen);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(screen));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// GET /api/ui/screens/:id — 完整內容（含 elements）
apiRouter.get('/api/ui/screens/:id', (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const screen = uidesignStore.readScreen(wctx.root, ctx.params.id);
  if (!screen) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(screen));
});

// PUT /api/ui/screens/:id — 存檔。body 可帶任一欄位 {name, device, frame, elements}
apiRouter.put('/api/ui/screens/:id', (req, res, ctx) => {
  const id = ctx.params.id;
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const patch = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const screen = uidesignStore.readScreen(wctx.root, id);
      if (!screen) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
      // UID9：unit/diagonalInch/nativeWidth/nativeHeight/scale 可個別覆寫（例如指揮官事後校正
      // 某台機型的實際 PPI）；舊呼叫不帶這些欄位時 screen 保留原值，不受影響（向後相容）。
      // UID10：purpose/origin/sourceTemplateId 可個別覆寫（例如屬性面板事後補標／改標）；
      // 舊呼叫不帶這些欄位時 screen 保留原值，不受影響（向後相容）。
      const FIELDS = ['name', 'device', 'frame', 'elements', 'notes', 'unit', 'diagonalInch', 'nativeWidth', 'nativeHeight', 'scale', 'purpose', 'origin', 'sourceTemplateId'];
      for (const f of FIELDS) { if (f in patch) screen[f] = patch[f]; }
      screen.updatedAt = new Date().toISOString();
      uidesignStore.writeScreen(wctx.root, id, screen);
      await uidesignStore.upsertScreen(wctx.root, screen);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(screen));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// POST /api/ui/screens/:id/duplicate — 複製畫面（UID-08）。body {name?}
apiRouter.post('/api/ui/screens/:id/duplicate', (req, res, ctx) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const wctx = resolveWorkspace(req);
      const src = uidesignStore.readScreen(wctx.root, ctx.params.id);
      if (!src) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
      const data = body ? JSON.parse(body) : {};
      const now = new Date().toISOString();
      const id = uidesignStore.genScreenId();
      const copy = Object.assign({}, src, {
        id,
        name: (data.name && String(data.name).trim()) || (src.name + '（複製）'),
        createdAt: now, updatedAt: now
      });
      uidesignStore.writeScreen(wctx.root, id, copy);
      await uidesignStore.upsertScreen(wctx.root, copy);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(copy));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// DELETE /api/ui/screens/:id
apiRouter.delete('/api/ui/screens/:id', async (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const screen = uidesignStore.readScreen(wctx.root, ctx.params.id);
  if (!screen) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  await uidesignStore.deleteScreen(wctx.root, ctx.params.id);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});

// ── UI 設計系統 L6 設計指南（guideline.md + decisions.json）API（SPEC-ui-designer.md §6.1，
// TASK.md UID-21/UID-22）。D12：一律 resolveWorkspace(req)，只讀寫當前工作區
// .harness/uidesign/guideline/，出廠預設當種子（首次使用自動複製，已存在不覆寫）。

// GET /api/ui/guideline — 當前工作區的 guideline.md 全文（純文字）
apiRouter.get('/api/ui/guideline', (req, res) => {
  const wctx = resolveWorkspace(req);
  const content = uidesignStore.readGuidelineMd(wctx.root);
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(content);
});

// PUT /api/ui/guideline — 覆寫 guideline.md。body {content}
apiRouter.put('/api/ui/guideline', (req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    try {
      const data = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      uidesignStore.writeGuidelineMd(wctx.root, data.content || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// ── UI 設計系統 L5 範本庫（templates）API（SPEC-ui-designer.md §6.2、§7 UID5，TASK.md
// UID-17～UID-20）。D12：一律 resolveWorkspace(req)，只讀寫當前工作區 .harness/uidesign/templates/；
// 內建骨架範本與骨架佔位元件是「種子」——ensureTemplatesSeed 只在缺席時補、不覆寫已存在的檔案。

// GET /api/ui/templates — 列表（輕量：不含 elements，含縮圖）；可用 ?device= 依裝置分類篩選
apiRouter.get('/api/ui/templates', async (req, res) => {
  const wctx = resolveWorkspace(req);
  const r = await uidesignStore.listTemplates(wctx.root); // 種子檢查每工作區只做一次
  let list = r.items;
  const u = url.parse(req.url, true);
  const deviceGroup = u.query && u.query.device;
  if (deviceGroup && deviceGroup !== 'all') list = list.filter(t => t.deviceGroup === deviceGroup);
  res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, r.fallback ? { 'X-Index-Fallback': '1' } : {}));
  res.end(JSON.stringify(list));
});

// POST /api/ui/templates — 「畫面另存為範本」。body {name, device, frame, elements, tags?, sourceScreenId?}
// 前端已把死內容（overrides）抽成佔位再送進來（D9），後端只負責存檔與縮圖產生，不做內容判斷。
apiRouter.post('/api/ui/templates', (req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const data = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const now = new Date().toISOString();
      const id = uidesignStore.genTemplateId();
      const frame = (data.frame && data.frame.width && data.frame.height)
        ? { width: Number(data.frame.width), height: Number(data.frame.height) }
        : { width: 1440, height: 900 };
      const name = String(data.name || '').trim() || '未命名範本';
      const elements = Array.isArray(data.elements) ? data.elements : [];
      const template = {
        id, name,
        device: data.device || 'desktop-1440',
        deviceGroup: uidesignStore.deviceGroupOf(wctx.root, data.device || 'desktop-1440'),
        tags: Array.isArray(data.tags) ? data.tags : [],
        frame, elements,
        source: 'screen',
        sourceScreenId: data.sourceScreenId || null,
        thumbnail: uidesignStore.genThumbnailSvg(frame, elements),
        createdAt: now, updatedAt: now
      };
      uidesignStore.writeTemplate(wctx.root, id, template);
      await uidesignStore.upsertTemplate(wctx.root, template);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(template));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// GET /api/ui/templates/:id — 完整內容（含 elements）
apiRouter.get('/api/ui/templates/:id', (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const template = uidesignStore.readTemplate(wctx.root, ctx.params.id);
  if (!template) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(template));
});

// DELETE /api/ui/templates/:id
apiRouter.delete('/api/ui/templates/:id', async (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const template = uidesignStore.readTemplate(wctx.root, ctx.params.id);
  if (!template) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  await uidesignStore.deleteTemplate(wctx.root, ctx.params.id);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});

// POST /api/ui/templates/:id/apply — 套用範本＝新建一個畫面，內容抄範本的 frame/device/elements。
// body {name?}。與 duplicate 畫面共用同一批 uidesignStore screen 函式，不另寫一套建畫面邏輯。
apiRouter.post('/api/ui/templates/:id/apply', (req, res, ctx) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const wctx = resolveWorkspace(req);
      const template = uidesignStore.readTemplate(wctx.root, ctx.params.id);
      if (!template) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
      const data = body ? JSON.parse(body) : {};
      const now = new Date().toISOString();
      const id = uidesignStore.genScreenId();
      // UID10：套用範本一律標記 origin:'template'，sourceTemplateId 記下範本 id 與套用時的
      // 範本版本（用範本 updatedAt 當版本戳，範本目前沒有獨立 version 欄位）。
      const screen = {
        id,
        name: (data.name && String(data.name).trim()) || template.name,
        device: template.device,
        frame: template.frame,
        origin: 'template',
        sourceTemplateId: { id: template.id, version: template.updatedAt || null },
        elements: JSON.parse(JSON.stringify(template.elements || [])),
        notes: '套用自範本「' + template.name + '」',
        createdAt: now, updatedAt: now
      };
      uidesignStore.writeScreen(wctx.root, id, screen);
      await uidesignStore.upsertScreen(wctx.root, screen);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(screen));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// ── UID11 依範本重套（Restyle）API（SPEC-ui-designer.md §7.3.2，TASK.md UID-41～44）──────
// D12：一律 resolveWorkspace(req)。preview 為 dry-run（不寫檔），apply/batch 才落地並產生可退回
// 的版本快照（saveScreenRevision）。對位/保留/回報邏輯全部收在 uidesignStore.restyleMatchScreen，
// 這裡只負責讀寫與組 HTTP 回應，不重複實作演算法。

// POST /api/ui/screens/:id/restyle/preview — body {templateId}。只回傳試算結果，不落地。
apiRouter.post('/api/ui/screens/:id/restyle/preview', (req, res, ctx) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    try {
      const data = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const screen = uidesignStore.readScreen(wctx.root, ctx.params.id);
      if (!screen) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'screen not found' })); return; }
      const template = uidesignStore.readTemplate(wctx.root, data.templateId);
      if (!template) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'template not found' })); return; }
      const result = uidesignStore.restyleMatchScreen(screen, template);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(Object.assign({ templateId: template.id, templateName: template.name, screenId: screen.id }, result)));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// POST /api/ui/screens/:id/restyle/apply — body {templateId}。落地：存一份重套前快照到
// screens/revisions/，再把畫面 elements 換成對位結果，回傳新畫面 + 回報清單。
apiRouter.post('/api/ui/screens/:id/restyle/apply', (req, res, ctx) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const data = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const id = ctx.params.id;
      const screen = uidesignStore.readScreen(wctx.root, id);
      if (!screen) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'screen not found' })); return; }
      const template = uidesignStore.readTemplate(wctx.root, data.templateId);
      if (!template) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'template not found' })); return; }
      const result = uidesignStore.restyleMatchScreen(screen, template);
      uidesignStore.saveScreenRevision(wctx.root, id, screen, {
        reason: 'restyle', label: '重套前（範本：' + template.name + '）', templateId: template.id
      });
      screen.elements = result.elements;
      screen.updatedAt = new Date().toISOString();
      uidesignStore.writeScreen(wctx.root, id, screen);
      await uidesignStore.upsertScreen(wctx.root, screen);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        screen, templateId: template.id, templateName: template.name,
        matchedCount: result.matchedCount, templateElementCount: result.templateElementCount,
        unmatchedFromScreen: result.unmatchedFromScreen, unmatchedFromTemplate: result.unmatchedFromTemplate
      }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// POST /api/ui/screens/restyle/batch — body {screenIds:[], templateId}。整批套用（UID-42），
// 逐張各自走一次 apply 同款邏輯（各自存自己的可退回版本），單張失敗不擋其他張。
apiRouter.post('/api/ui/screens/restyle/batch', (req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const data = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const screenIds = Array.isArray(data.screenIds) ? data.screenIds : [];
      const template = uidesignStore.readTemplate(wctx.root, data.templateId);
      if (!template) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'template not found' })); return; }
      const results = await Promise.all(screenIds.map(async (screenId) => {
        const screen = uidesignStore.readScreen(wctx.root, screenId);
        if (!screen) return { screenId, ok: false, error: 'screen not found' };
        try {
          const result = uidesignStore.restyleMatchScreen(screen, template);
          uidesignStore.saveScreenRevision(wctx.root, screenId, screen, {
            reason: 'restyle', label: '重套前（範本：' + template.name + '，整批套用）', templateId: template.id
          });
          screen.elements = result.elements;
          screen.updatedAt = new Date().toISOString();
          uidesignStore.writeScreen(wctx.root, screenId, screen);
          await uidesignStore.upsertScreen(wctx.root, screen);
          return {
            screenId, ok: true, screenName: screen.name,
            matchedCount: result.matchedCount, templateElementCount: result.templateElementCount,
            unmatchedFromScreen: result.unmatchedFromScreen, unmatchedFromTemplate: result.unmatchedFromTemplate
          };
        } catch (e) { return { screenId, ok: false, error: e.message }; }
      }));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ templateId: template.id, templateName: template.name, results }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// GET /api/ui/screens/:id/revisions — 該畫面的重套版本清單（新到舊）
apiRouter.get('/api/ui/screens/:id/revisions', (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const list = uidesignStore.listScreenRevisions(wctx.root, ctx.params.id);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(list));
});

// POST /api/ui/screens/:id/revisions/:revId/restore — 一鍵退回（UID-43）。退回前先把「即將被
// 取代的當下版本」也存一份，讓這次退回本身仍是可逆的（不會把退回動作變成單向門）。
apiRouter.post('/api/ui/screens/:id/revisions/:revId/restore', async (req, res, ctx) => {
  try {
    const wctx = resolveWorkspace(req);
    const id = ctx.params.id;
    const current = uidesignStore.readScreen(wctx.root, id);
    if (!current) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'screen not found' })); return; }
    const revision = uidesignStore.readScreenRevision(wctx.root, id, ctx.params.revId);
    if (!revision) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'revision not found' })); return; }
    uidesignStore.saveScreenRevision(wctx.root, id, current, { reason: 'restore-superseded', label: '退回前的版本（即將被取代）' });
    const restored = Object.assign({}, revision.snapshot, { id, updatedAt: new Date().toISOString() });
    uidesignStore.writeScreen(wctx.root, id, restored);
    await uidesignStore.upsertScreen(wctx.root, restored);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(restored));
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
});

// GET /api/ui/decisions — 當前工作區的元件選用決策表
apiRouter.get('/api/ui/decisions', (req, res) => {
  const wctx = resolveWorkspace(req);
  const list = uidesignStore.readDecisions(wctx.root);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(list));
});

// PUT /api/ui/decisions — 覆寫決策表。body：整份陣列
apiRouter.put('/api/ui/decisions', (req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    try {
      const data = JSON.parse(body || '[]');
      const wctx = resolveWorkspace(req);
      uidesignStore.writeDecisions(wctx.root, Array.isArray(data) ? data : []);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// ── UI 設計系統 UID12 情境流程（Scenario Flows）API（SPEC-ui-designer.md §7.4，
// TASK.md UID-46～50/UID-55）。D12：一律 resolveWorkspace(req)，只讀寫當前工作區的
// .harness/uidesign/flows/，不做全域回退。流程是與元件／畫面／範本並列的第四種資料，本身
// 不改動畫面——步驟只是「screenId + 一句說明」的敘事順序。

// GET /api/ui/flows — 列當前工作區的流程（index.json，輕量：不含 steps 細節）
apiRouter.get('/api/ui/flows', async (req, res) => {
  const wctx = resolveWorkspace(req);
  const r = await uidesignStore.listFlows(wctx.root);
  res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, r.fallback ? { 'X-Index-Fallback': '1' } : {}));
  res.end(JSON.stringify(r.items));
});

// POST /api/ui/flows — 新建。body {name?, description?, device?, steps?:[]}
apiRouter.post('/api/ui/flows', (req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const data = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const now = new Date().toISOString();
      const id = uidesignStore.genFlowId();
      const flow = {
        id,
        name: String(data.name || '').trim() || '未命名流程',
        description: typeof data.description === 'string' ? data.description : '',
        device: data.device || null,
        steps: Array.isArray(data.steps) ? data.steps : [],
        createdAt: now, updatedAt: now
      };
      uidesignStore.writeFlow(wctx.root, id, flow);
      await uidesignStore.upsertFlow(wctx.root, flow);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(flow));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// GET /api/ui/flows/:id — 完整內容（含 steps）。§7.4.1「失效不壞整條」：逐步檢查 screenId
// 對應的畫面是否還存在，存在與否現算現標成 step._invalid（不落地、不改寫儲存資料本身），
// 前端清單／重播/簡報模式據此顯示失效提示，整條流程照樣可開啟。
apiRouter.get('/api/ui/flows/:id', (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const flow = uidesignStore.readFlow(wctx.root, ctx.params.id);
  if (!flow) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  const steps = (flow.steps || []).map((step) => {
    const screen = step && step.screenId ? uidesignStore.readScreen(wctx.root, step.screenId) : null;
    return Object.assign({}, step, { _invalid: !screen, _screenName: screen ? screen.name : null });
  });
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(Object.assign({}, flow, { steps })));
});

// PUT /api/ui/flows/:id — 更新。body 可帶任一欄位 {name, description, device, steps}
apiRouter.put('/api/ui/flows/:id', (req, res, ctx) => {
  const id = ctx.params.id;
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', async () => {
    try {
      const patch = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const flow = uidesignStore.readFlow(wctx.root, id);
      if (!flow) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
      const FIELDS = ['name', 'description', 'device', 'steps'];
      for (const f of FIELDS) { if (f in patch) flow[f] = patch[f]; }
      if (!Array.isArray(flow.steps)) flow.steps = [];
      flow.updatedAt = new Date().toISOString();
      uidesignStore.writeFlow(wctx.root, id, flow);
      await uidesignStore.upsertFlow(wctx.root, flow);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(flow));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// DELETE /api/ui/flows/:id
apiRouter.delete('/api/ui/flows/:id', async (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const flow = uidesignStore.readFlow(wctx.root, ctx.params.id);
  if (!flow) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  await uidesignStore.deleteFlow(wctx.root, ctx.params.id);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true }));
});

// GET /api/ui/screens/:id/usage — UID-55 刪畫面前的引用提示。掃 flows/index.json 判斷這張畫面
// 被哪些流程的第幾步引用，一律由伺服器判定（前端不自行推測）。回傳 [{flowId,flowName,stepIndex}]，
// 空陣列＝未被任何流程引用（前端據此決定要不要多一次確認）。
apiRouter.get('/api/ui/screens/:id/usage', (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const usage = uidesignStore.findScreenUsageInFlows(wctx.root, ctx.params.id);
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(usage));
});

// GET /api/ui/flows/:id/export-check — UID13 匯出前的誠實檢查（SPEC §7.4.4／TASK UID-53）：
// 只計算不寫檔，回報失效步驟（畫面已刪）與掃到的外部網址（匯出後離線開啟連不到），
// 前端據此列出清單問使用者「仍要匯出」或「先修好再匯」，不靜默略過。
apiRouter.get('/api/ui/flows/:id/export-check', (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const computed = uidesignStore.computeFlowExport(wctx.root, ctx.params.id);
  if (!computed) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ stepCount: computed.stepCount, skipped: computed.skipped, externalRefs: computed.externalRefs }));
});

// POST /api/ui/flows/:id/export — 實際匯出。把流程烘成一份離線 index.html（素材已內嵌成
// iframe srcdoc，不靠執行期 fetch），寫進 <workspace>/.harness/uidesign/exports/<flowId>/
// （D12 工作區隔離、天條：產物只落在當前工作區）。回傳與 export-check 相同的檢查結果，
// 讓「匯出後才發現有問題」也能被使用者看到，不是只有匯出前才報。
apiRouter.post('/api/ui/flows/:id/export', (req, res, ctx) => {
  const wctx = resolveWorkspace(req);
  const computed = uidesignStore.computeFlowExport(wctx.root, ctx.params.id);
  if (!computed) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
  try {
    const dir = uidesignStore.writeFlowExport(wctx.root, ctx.params.id, computed);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, dir, stepCount: computed.stepCount, skipped: computed.skipped, externalRefs: computed.externalRefs }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
});

// POST /api/chat/delegate — CBG-1（SPEC-chat-background-task.md §3.1）：由對話觸發一筆「一次性」
// 背景任務，沿用既有排程器執行（D4：不另造背景執行系統）。建一筆 chatTask:true 的 Schedule（一次性
// trigger、enabled:false，觸發後不再自動續排）並立刻 triggerNow；結果跑完後由 fireScheduledJob 的
// onComplete（chatTask 分支）自動附加回這個 sessionId 的對話（見 appendMessageToChatSession）。
apiRouter.post('/api/chat/delegate', (req, res, ctx) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    try {
      const data = JSON.parse(body || '{}');
      const sessionId = String(data.sessionId || '').trim();
      const prompt = String(data.prompt || '').trim();
      if (!sessionId || !prompt) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'sessionId 與 prompt 皆為必填' }));
        return;
      }
      // §3.7：工作區以 sessionId 反查為準（不再信任 AI 自己塞的路徑）；查不到才用請求帶的，不存在即拒。
      const wsPick = resolveTaskWorkspace(data.workspace || requestedWorkspaceRaw(req) || resolveWorkspace(req).root, sessionId);
      if (!wsPick.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: wsPick.error }));
        return;
      }
      const wctx = { root: wsPick.root };
      const model = data.model || 'claude::sonnet';
      const name = '對話背景任務：' + prompt.slice(0, 40).replace(/\n/g, ' ');
      const s = schedulerManager.createSchedule({
        name,
        enabled: false,                 // 一次性：不留在自動排程循環裡（CBG-1）
        trigger: { type: 'once' },
        task: { kind: 'prompt', prompt },
        model,
        workspace: wctx.root,
        chatTask: true,                 // CBG-2: GET /api/schedules 要濾掉這筆
        origin: { kind: 'chat', sessionId, workspace: wctx.root },
      });
      const result = schedulerManager.triggerNow(s.id, { channel: 'chat', sessionId, workspace: wctx.root });
      if (!result || result.ok === false) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: (result && result.error) || 'trigger failed' }));
        return;
      }
      const run = schedulerManager.getRunningRun(s.id);
      broadcastChatTaskChange({ reason: 'chat-task-started', sessionId, workspace: wctx.root, scheduleId: s.id });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ taskId: s.id, scheduleId: s.id, runId: run ? run.id : null }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
  });
});

// DELETE /api/chat/history/:sessionId/messages/:index — SPEC-chat-message-delete.md §Y.
// MUST live in the route table, not the legacy `pathname.startsWith('/api/chat/history/')`
// DELETE if-block further down (that one still owns whole-session delete via `split('/').pop()`,
// which would misread the trailing `/messages/:index` segment as the session id and wipe the
// whole session). apiRouter.dispatch() runs before the legacy if-chain, so this route wins.
apiRouter.delete('/api/chat/history/:sessionId/messages/:index', (req, res, ctx) => {
  const { sessionId } = ctx.params;
  const index = parseInt(ctx.params.index, 10);
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    try {
      const { expectRole, expectPrefix, cascadeNextAssistant } = JSON.parse(body || '{}');
      const wctx = resolveWorkspace(req);
      const sessionPath = path.join(wctx.chatHistoryDir, `chat_${sessionId}.json`);
      if (!fs.existsSync(sessionPath)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Chat history not found' }));
        return;
      }
      const data = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
      const messages = Array.isArray(data.messages) ? data.messages : [];
      const msg = Number.isInteger(index) ? messages[index] : undefined;
      // Optimistic lock: index drift is easy (another tab, a stale render) — refuse rather than
      // guess which message the caller actually meant.
      if (!msg || msg.role !== expectRole
          || (typeof expectPrefix === 'string' && chatMsgText(msg).slice(0, expectPrefix.length) !== expectPrefix)) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'message mismatch' }));
        return;
      }

      const toRemove = [index];
      if (cascadeNextAssistant && msg.role === 'user' && messages[index + 1] && messages[index + 1].role === 'assistant') {
        toRemove.push(index + 1);
      }
      const removedSet = new Set(toRemove);
      const removedMessages = toRemove.map(i => messages[i]);
      const nextMessages = messages.filter((_, i) => !removedSet.has(i));

      // Only delete attachment files no SURVIVING message still references (same sandbox check
      // as the whole-session DELETE below: must resolve inside chatHistoryDir/attachments).
      const survivingPaths = new Set();
      nextMessages.forEach(m => (m.attachments || []).forEach(a => { if (a && a.path) survivingPaths.add(a.path); }));
      const attRoot = path.resolve(path.join(wctx.chatHistoryDir, 'attachments'));
      removedMessages.forEach(m => (m.attachments || []).forEach(a => {
        if (!a || !a.path || survivingPaths.has(a.path)) return;
        try {
          const abs = path.resolve(wctx.root, a.path);
          if (abs.startsWith(attRoot + path.sep) && fs.existsSync(abs)) fs.unlinkSync(abs);
        } catch (e) { console.error('[chat/delete-message] attachment cleanup failed:', e.message); }
      }));

      data.messages = nextMessages;
      chatIndex.writeFileAtomicSync(sessionPath, JSON.stringify(data, null, 2));
      chatIndex.syncUpsert(wctx.chatHistoryDir, data, sessionId);

      // Rewrite context_<sessionId>.md so the next turn doesn't resurrect the deleted content.
      // writeContextFile() no-ops on an empty array, so clear the file by hand in that case —
      // otherwise a stale context file with the deleted content would linger.
      const contextPath = path.join(wctx.chatHistoryDir, `context_${sessionId}.md`);
      if (nextMessages.length) writeContextFile(sessionId, nextMessages, wctx.chatHistoryDir);
      else if (fs.existsSync(contextPath)) { try { fs.unlinkSync(contextPath); } catch (e) {} }

      // `trace` (per-turn tool-call log) is session-level, not per-message — it is NOT cleaned up
      // here. That's an accepted limitation (SPEC-chat-message-delete.md §3.3): it doesn't feed
      // into context_*.md and so is never resent to the model, but it will still show the deleted
      // turn's tool activity if the session's trace log is inspected directly.
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, removed: toRemove.length, messages: nextMessages }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
  });
});

// LAG-1a: 主線（event loop）延遲量測——Node 內建 perf_hooks，直方圖只在記憶體、不寫檔、不新增依賴。
// 每 60 秒重置一次，所以 GET /api/diag/event-loop 回的是「近 60~120 秒」的數字。
let _loopMon = null, _loopMonSince = Date.now();
try {
  _loopMon = require('perf_hooks').monitorEventLoopDelay({ resolution: 10 });
  _loopMon.enable();
  setInterval(() => { try { _loopMon.reset(); _loopMonSince = Date.now(); } catch (e) {} }, 60000).unref();
} catch (e) { _loopMon = null; }

const server = http.createServer((req, res) => {
  // CORS Headers — tightened from '*' to same-origin (the portal is same-origin only; a wildcard
  // let any website script the API). X-Portal-Token added for the optional token gate.
  res.setHeader('Access-Control-Allow-Origin', 'http://localhost:' + PORT);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Portal-Token');

  if (req.method === 'OPTIONS') {
    res.writeHead(200);
    res.end();
    return;
  }

  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;

  // Access gate (SPEC-setup §12). No-op unless PORTAL_TOKEN is set.
  if (!passAuth(req, res, parsedUrl, pathname)) return;

  // Breadcrumb every API request (skip the high-frequency pollers). If the server
  // freezes, the LAST '[req]' line is the request that triggered it.
  if (pathname.startsWith('/api/') && pathname !== '/api/ping' && pathname !== '/api/jobs') {
    console.log('[req] ' + req.method + ' ' + pathname);
  }

  // Optional plugin routes — first handler to claim the request wins. Registered by the
  // plugin loader below; empty (no-op) in the public edition.
  for (const route of extraRoutes) {
    try { if (route(req, res, pathname, parsedUrl)) return; }
    catch (e) { console.error('[extraRoutes] handler error:', e.message); }
  }

  // Route table (B1/B2) — tried before the legacy if-chain. Routes not yet migrated fall through.
  if (apiRouter.dispatch(req, res, pathname, parsedUrl)) return;

  // P3 (SPEC-plugin-contract.md §4): plugin backend routes, forced under /api/x/<name>/*. Loaded
  // fresh per request (not mounted once at startup) because plugins are workspace-scoped and the
  // active workspace can change at runtime — see B3's ApiRouter.mount() for the shared wrapping
  // (ctx.workspace injection) this reuses on a throwaway router instance.
  if (pathname.indexOf('/api/x/') === 0) {
    handlePluginApiRoute(req, res, pathname, parsedUrl);
    return;
  }

  // Serve Frontend UI (index.html)
  if (pathname === '/' || pathname === '/index.html') {
    const htmlPath = path.join(__dirname, 'index.html');
    if (fs.existsSync(htmlPath)) {
      // no-cache: the SPA must never be served stale, or a UI change (new loadFile / iframe
      // logic) keeps running the OLD cached index.html — exactly the "raw?path= 404 / stale
      // behaviour" symptom. Always revalidate.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache', 'Expires': '0' });
      res.end(fs.readFileSync(htmlPath));
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('index.html not found.');
    }
    return;
  }

  // R1: router core script, served like index.html (no generic root static handler exists —
  // other root-level portal/*.js files are loaded via /raw?path=... instead, but this one must be
  // reachable at a fixed URL since index.html <script src="/router.js"> can't know the workspace).
  if (pathname === '/router.js') {
    const routerPath = path.join(__dirname, 'router.js');
    if (fs.existsSync(routerPath)) {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache, must-revalidate' });
      res.end(fs.readFileSync(routerPath));
      return;
    }
  }

  // R3 (SPEC-portal-architecture.md §3.1, SPEC-plugin-contract.md §3): platform view modules,
  // dynamically import()-ed by router.js as views/<name>.js. §V13: every menu route now has a
  // view module here; the R5 legacy-panel fallback in router.js has been removed. Sandboxed the
  // same way /vendor/ is.
  // WSXT2 (SPEC-workspace-settings.md §14/§D17): standalone plugin shell — a bare HTML page (no
  // Hana chrome: no sidebar/header/avatar) that mounts ONLY the plugin's own view, for plugins meant
  // to be delivered as an independent site (e.g. a client-facing manual). Strict name regex so this
  // doesn't shadow any other top-level route. Must run before the /views/x/ block below only in the
  // sense of being a distinct prefix — order relative to it doesn't matter, but keeping it adjacent
  // since both share the same trust-gate / lookup logic.
  if (/^\/x\/([A-Za-z0-9_-]+)$/.test(pathname)) {
    const name = pathname.slice('/x/'.length);
    const wctx = resolveWorkspace(req);
    // WSXU (§21): resolve by name OR configured slug (name wins on collision, D24).
    const plugin = findPluginByKey(applyPluginManifestOrder(getPlugins(wctx), getManifest(wctx.root).plugins), name);
    if (!plugin) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    if (plugin.trust === 'code' && !plugin.enabled) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Plugin not trusted: ' + (plugin.disabledReason || name));
      return;
    }
    const wsEnc = encodeURIComponent(wctx.root);
    const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const title = plugin.title || plugin.name;
    // WSXU (§21): asset/API references always use the resolved plugin.name, not the url key —
    // `name` here may be a slug alias; view/style module files and the API prefix are keyed by
    // name only (D21), so resolving once via findPluginByKey() and using plugin.name from here on
    // avoids ambiguity regardless of which alias the browser used to reach this page.
    const stylesTag = plugin.styles
      ? `<link rel="stylesheet" href="/views/x/${encodeURIComponent(plugin.name)}.css?workspace=${wsEnc}">`
      : '';
    const html = `<!DOCTYPE html>
<html lang="zh-TW" class="h-full">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${escapeHtml(title)}</title>
<script src="/vendor/tailwind.js"></script>
<script src="/vendor/lucide.min.js"></script>
<!-- WSXT2 fix: 獨立頁沒有 index.html 的 <style>，平台設計系統變數（--surface/--border/--text/
     --brand/--radius…）會整組解析不出來，外掛 CSS 就沒底色沒邊框 —— 看起來像「跑版」。
     變數已抽成 /shell/theme-vars.css，兩邊共用同一份。必須排在外掛自己的樣式之前，
     外掛才覆蓋得掉。 -->
<link rel="stylesheet" href="/shell/theme-vars.css">
<style>
  /* 獨立頁的版面基準：index.html 的 #view-root 是 flex-1 撐滿父層，獨立頁沒有那層外框，
     所以在這裡自己把 html/body/#view-root 串成一條滿版高度鏈。少了這段，外掛寫
     height:100% 會算成 0（例如手冊的 iframe 整個塌掉）。 */
  html, body { height: 100%; margin: 0; }
  body { background-color: var(--bg); color: var(--text); }
  #view-root { height: 100%; overflow-y: auto; }
</style>
${stylesTag}
<script>
  // WSXT2/D17: standalone shell has no Hana chrome, so it re-derives the per-tab workspace from
  // ?workspace= (import() can't carry the X-Workspace header — same reasoning as router.js's plugin
  // route) instead of relying on sessionStorage having been seeded by index.html's boot step.
  (function () {
    const params = new URLSearchParams(location.search);
    const ws = params.get('workspace') || '';
    if (ws) { try { sessionStorage.setItem('current_workspace', ws); } catch (e) {} }
    const savedTheme = localStorage.getItem('theme') || 'light';
    document.documentElement.classList.toggle('dark', savedTheme === 'dark');
    if (window.tailwind) { window.tailwind.config = { darkMode: 'class' }; }
  })();
</script>
</head>
<body class="h-full">
<div id="view-root"></div>
<div id="toast-container" class="fixed bottom-6 right-6 z-50 flex flex-col space-y-2 pointer-events-none"></div>
<script>
  // WSXT2/D18: minimal compat layer — a standalone plugin gets ITS OWN view+data, but not the
  // platform chrome it's normally embedded in. Platform-only globals are stubbed as no-ops (with a
  // console warning) instead of left undefined, so a plugin that happens to reference them doesn't
  // hard-crash to a blank page; it just silently no-ops that one call.
  (function () {
    const ws = sessionStorage.getItem('current_workspace') || '';
    window.apiFetch = function (input, init) {
      init = init || {};
      const headers = init.headers instanceof Headers ? init.headers : new Headers(init.headers || {});
      headers.set('X-Workspace', encodeURIComponent(ws));
      init.headers = headers;
      return fetch(input, init);
    };
    window.showToast = function (message, type) {
      const container = document.getElementById('toast-container');
      if (!container) return;
      const el = document.createElement('div');
      const bad = type === 'error';
      el.className = 'px-4 py-3 rounded-xl border shadow-xl text-xs font-semibold ' +
        (bad ? 'bg-red-50 border-red-200 text-red-900' : 'bg-white border-slate-200 text-slate-800');
      el.textContent = message;
      container.appendChild(el);
      setTimeout(function () { el.remove(); }, 3500);
    };
    ['loadFile', 'router', 'statusData'].forEach(function (key) {
      Object.defineProperty(window, key, {
        configurable: true,
        get: function () { console.warn('[standalone] ' + key + '() 在獨立頁不可用'); return function () {}; }
      });
    });
  })();
</script>
<script src="/shell/issue-auto-report.js"></script>
<script type="module">
  import('/views/x/${encodeURIComponent(plugin.name)}.js?workspace=${wsEnc}').then(function (mod) {
    if (mod && typeof mod.mount === 'function') {
      mod.mount(document.getElementById('view-root'), {
        workspace: ${JSON.stringify(wctx.root)},
        sub: null,
        plugin: ${JSON.stringify(plugin.name)},
        apiFetch: window.apiFetch
      });
    } else {
      console.error('[standalone] plugin view module has no mount():', ${JSON.stringify(plugin.name)});
    }
  }).catch(function (e) {
    console.error('[standalone] failed to load plugin view module:', e);
  });
</script>
</body>
</html>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }

  // P2 (SPEC-plugin-contract.md §3): plugin view/style modules, served at /views/x/<name>.js|.css —
  // resolved to whichever tier (ship/global/project) won the plugin's `view`/`styles` file, NOT from
  // portal/views/ like the platform views below. Must run BEFORE the generic /views/ handler since
  // both share the '/views/' prefix.
  if (pathname.startsWith('/views/x/')) {
    const rest = decodeURIComponent(pathname.slice('/views/x/'.length));
    const ext = path.extname(rest).toLowerCase();
    const name = rest.slice(0, rest.length - ext.length);
    const wctx = resolveWorkspace(req);
    // WSXU (§21): resolve by name OR configured slug (name wins on collision, D24) — the internal
    // links generated above always use plugin.name, but this handler must still accept a slug in
    // the URL directly (e.g. a bookmarked/cached page referencing the alias).
    const plugin = findPluginByKey(applyPluginManifestOrder(getPlugins(wctx), getManifest(wctx.root).plugins), name);
    const wantsStyles = ext === '.css';
    const file = wantsStyles ? plugin && plugin.styles : plugin && plugin.view;
    if (!plugin || !file || (ext !== '.js' && ext !== '.css')) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return;
    }
    if (plugin.trust === 'code' && !plugin.enabled) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Plugin not trusted: ' + (plugin.disabledReason || name));
      return;
    }
    const full = path.resolve(plugin.dir, file);
    if (!isPathSafe(full, plugin.dir) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return;
    }
    res.writeHead(200, { 'Content-Type': (wantsStyles ? 'text/css' : 'text/javascript') + '; charset=utf-8', 'Cache-Control': 'no-cache, must-revalidate' });
    res.end(fs.readFileSync(full));
    return;
  }

  // SBC-4 (SPEC-sidebar-card-carousel.md §5): a plugin's card module, served at
  // /views/xcard/<pluginName>/<cardId>.js — same trust gate + path-safety as /views/x/ above, just
  // keyed by (pluginName, cardId) instead of (pluginOrSlug). Always resolved by plugin.name (not
  // slug) since the carousel registers cards using the ids /api/status already returned.
  if (pathname.startsWith('/views/xcard/')) {
    const rest = decodeURIComponent(pathname.slice('/views/xcard/'.length));
    const slashIdx = rest.indexOf('/');
    if (slashIdx === -1 || !rest.endsWith('.js')) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
    const pluginName = rest.slice(0, slashIdx);
    const cardId = rest.slice(slashIdx + 1, rest.length - '.js'.length);
    const wctx = resolveWorkspace(req);
    const plugin = findPluginByKey(getPlugins(wctx), pluginName);
    if (!plugin) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
    if (plugin.trust === 'code' && !plugin.enabled) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Plugin not trusted: ' + (plugin.disabledReason || pluginName));
      return;
    }
    const cardDef = (plugin.cards || []).find(c => c.id === cardId);
    if (!cardDef || !cardDef.module) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
    const full = path.resolve(plugin.dir, cardDef.module);
    if (!isPathSafe(full, plugin.dir) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return;
    }
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache, must-revalidate' });
    res.end(fs.readFileSync(full));
    return;
  }

  // BT2 (D10)：小型提詞視窗頁（Document Picture-in-Picture／彈出視窗共用）。獨立頁、不帶平台外框，不注入任何東西。
  if (pathname === '/teleprompter-viewer.html') {
    const vf = path.join(__dirname, 'teleprompter-viewer.html');
    if (!fs.existsSync(vf)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, must-revalidate' });
    res.end(fs.readFileSync(vf));
    return;
  }

  if (pathname.startsWith('/views/')) {
    const vroot = path.join(__dirname, 'views');
    const full = path.resolve(vroot, decodeURIComponent(pathname.slice('/views/'.length)).replace(/^[/\\]+/, ''));
    if (!isPathSafe(full, vroot) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return;
    }
    const ct = path.extname(full).toLowerCase() === '.css' ? 'text/css' : 'text/javascript';
    res.writeHead(200, { 'Content-Type': ct + '; charset=utf-8', 'Cache-Control': 'no-cache, must-revalidate' });
    res.end(fs.readFileSync(full));
    return;
  }

  // Portal shell modules (portal/shell/) — classic (non-module) <script src> JS extracted from
  // index.html's inline scripts (sidebar/header/theme/avatar-tts). Sandboxed the same way /views/ is.
  if (pathname.startsWith('/shell/')) {
    const sroot = path.join(__dirname, 'shell');
    const full = path.resolve(sroot, decodeURIComponent(pathname.slice('/shell/'.length)).replace(/^[/\\]+/, ''));
    if (!isPathSafe(full, sroot) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return;
    }
    const ct = path.extname(full).toLowerCase() === '.css' ? 'text/css' : 'text/javascript';
    res.writeHead(200, { 'Content-Type': ct + '; charset=utf-8', 'Cache-Control': 'no-cache, must-revalidate' });
    res.end(fs.readFileSync(full));
    return;
  }

  // Vendored frontend libs for OFFLINE use (portal/vendor/). Served from a REAL directory URL so
  // CSS-relative font urls (bpmn.css → ../font/bpmn.woff2) and ESM relative imports (./min-dash.js)
  // resolve correctly — unlike /raw?path= where the URL's dir is "/". MIME incl. fonts.
  if (pathname.startsWith('/vendor/')) {
    const vroot = path.join(__dirname, 'vendor');
    const full  = path.resolve(vroot, decodeURIComponent(pathname.slice('/vendor/'.length)).replace(/^[/\\]+/, ''));
    if (!isPathSafe(full, vroot) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return;
    }
    const vt = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
      '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.eot': 'application/vnd.ms-fontobject',
      '.svg': 'image/svg+xml', '.map': 'application/json' };
    const ct = vt[path.extname(full).toLowerCase()] || 'application/octet-stream';
    // no-cache (not the old 24h max-age): these vendor files aren't truly immutable — Hana
    // patches them in place (e.g. pptx2html.js JSZip 3.x fixes). A 24h cache meant a deploy's
    // fix silently kept serving the pre-fix file to already-open browsers until the cache
    // expired, even after a hard page reload. Same reasoning as index.html's no-cache above.
    res.writeHead(200, { 'Content-Type': ct + (ct.startsWith('text/') ? '; charset=utf-8' : ''), 'Cache-Control': 'no-cache, must-revalidate' });
    fs.createReadStream(full).pipe(res);
    return;
  }

  // Serve a RAW workspace file with its real Content-Type (for iframe previews, e.g. an HTML
  // presentation the menu plays). Workspace-sandboxed via isPathSafe. /api/file returns JSON for
  // markdown rendering; this returns the file as-is so a browser/iframe runs it.
  if (pathname === '/raw') {
    let rel = parsedUrl.query.path;
    if (rel) {
      // Strip leading slashes to normalize relative paths
      rel = rel.replace(/^[/\\]+/, '');
    }
    const wctx = resolveWorkspace(req);
    let root = wctx.root;
    let full = rel ? path.resolve(root, rel) : null;
    if (rel && (rel.startsWith('portal/') || rel.startsWith('global-knowledge/')) && !fs.existsSync(full)) {
      // 優先從 Harness 程式根目錄 (__dirname 的上層) 尋找
      const progFull = path.resolve(path.join(__dirname, '..'), rel);
      if (fs.existsSync(progFull)) {
        root = path.join(__dirname, '..');
        full = progFull;
      } else {
        const altFull = path.resolve(HARNESS_HOME, rel);
        if (fs.existsSync(altFull)) {
          root = HARNESS_HOME;
          full = altFull;
        }
      }
    }
    if (!full || !isPathSafe(full, root) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return;
    }
    const types = { '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg' };
    const ext = path.extname(full).toLowerCase();
    const ct = types[ext] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': ct + (ct.startsWith('text/') ? '; charset=utf-8' : '') });
    
    if (ext === '.html') {
      let htmlContent = fs.readFileSync(full, 'utf8');
      if (htmlContent.includes('id="voiceSelect"') || full.includes('presentations')) {
        const injectScript = `
<style>
/* Hide the presentation's old static avatar and restore buttons */
#hanaAvatarFloat {
  display: none !important;
}
.hana-avatar-restore-btn {
  display: none !important;
}

/* Floating widget animations and core styling matching the portal */
@keyframes hana-float-idle {
  0%, 100% { transform: translateY(0px); }
  50%       { transform: translateY(-9px); }
}
@keyframes hana-float-thinking {
  0%, 100% { transform: translateY(0px) rotate(-1deg); }
  33%      { transform: translateY(-5px) rotate(1.2deg); }
  66%      { transform: translateY(-8px) rotate(-0.6deg); }
}
@keyframes hana-float-speaking {
  0%, 100% { transform: translateY(0px) scale(1); }
  50%      { transform: translateY(-3px) scale(1.025); }
}
#hana-float-circle {
  width: 120px; height: 120px;
  border-radius: 50%;
  overflow: hidden;
  border: 2.5px solid rgba(34,211,238,0.55);
  box-shadow: 0 0 18px rgba(34,211,238,0.25), 0 4px 16px rgba(0,0,0,0.4);
  background: #0f172a;
  flex-shrink: 0;
}
#hana-float-img {
  width: 120px; height: 120px;
  object-fit: contain;
  display: block;
  pointer-events: none;
  animation: hana-float-idle 3.5s ease-in-out infinite;
}
#hana-float-img.state-thinking { animation: hana-float-thinking 2s ease-in-out infinite; }
#hana-float-img.state-speaking { animation: hana-float-speaking 0.85s ease-in-out infinite; }

@keyframes hana-bubble-float {
  0%, 100% { transform: translateX(-50%) translateY(0); }
  50%       { transform: translateX(-50%) translateY(-5px); }
}
#hana-think-bubble { transition: opacity 0.35s; }
#hana-think-bubble.visible {
  opacity: 1 !important;
  animation: hana-bubble-float 1.8s ease-in-out infinite;
}

.hana-mode-btn { transition: all 0.2s ease; }
.hana-mode-btn:hover { transform: scale(1.12); }
.hana-mode-btn.active {
  background: rgba(8,145,178,0.5) !important;
  border-color: rgba(34,211,238,0.9) !important;
  box-shadow: 0 0 12px rgba(34,211,238,0.45);
}

#hana-icon-panel {
  opacity: 0;
  pointer-events: none;
  transform: translateX(6px);
  transition: opacity 0.2s ease, transform 0.2s ease;
}
#hana-float-widget:hover #hana-icon-panel {
  opacity: 1;
  pointer-events: auto;
  transform: translateX(0);
}

/* Global avatar hidden mode styling */
#hana-float-widget.avatar-hidden #hana-float-circle,
#hana-float-widget.avatar-hidden #hana-think-bubble,
#hana-float-widget.avatar-hidden #hana-mode-badge,
#hana-float-widget.avatar-hidden #hana-float-close-btn {
  display: none !important;
}
#hana-float-widget.avatar-hidden #hana-icon-panel {
  opacity: 1 !important;
  pointer-events: auto !important;
  transform: none !important;
}
#hana-float-widget.avatar-hidden #hana-float-restore-btn {
  display: flex !important;
}

#hana-float-widget:hover #hana-float-close-btn {
  opacity: 1;
}
#hana-float-close-btn:hover {
  background: #ef4444 !important;
  color: white !important;
  border-color: #ef4444 !important;
  transform: scale(1.1);
}
#hana-float-restore-btn:hover {
  background: rgba(6, 182, 212, 0.15) !important;
  border-color: #06b6d4 !important;
  box-shadow: 0 0 15px rgba(6, 182, 212, 0.5) !important;
  color: #fff !important;
  transform: scale(1.05);
}

/* Style footer as a floating controls bar in presentation mode */
.presentation-mode footer {
  position: fixed !important;
  bottom: 40px !important;
  left: 50% !important;
  transform: translateX(-50%) !important;
  z-index: 1000 !important;
  background: rgba(15, 23, 42, 0.85) !important;
  backdrop-filter: blur(10px) !important;
  -webkit-backdrop-filter: blur(10px) !important;
  border: 1px solid rgba(255, 255, 255, 0.15) !important;
  padding: 8px 16px !important;
  border-radius: 9999px !important;
  height: auto !important;
  width: auto !important;
  opacity: 0 !important;
  pointer-events: none !important;
  transition: opacity 0.3s ease !important;
  box-shadow: 0 10px 30px rgba(0,0,0,0.6) !important;
  display: flex !important;
  align-items: center !important;
  justify-content: center !important;
  border-top: none !important;
  padding-top: 8px !important;
}
.presentation-mode footer.visible {
  opacity: 1 !important;
  pointer-events: auto !important;
}
.presentation-mode footer .slide-number,
.presentation-mode footer .dots,
.presentation-mode footer input,
.presentation-mode footer .slideJumpInput {
  display: none !important;
}
.presentation-mode footer .controls {
  opacity: 1 !important;
  pointer-events: auto !important;
  display: flex !important;
  gap: 16px !important;
}
</style>

<script src="/raw?path=portal/tts-normalize.js"></script>
<script src="/raw?path=portal/presentation-player/hana-overlay.js"></script>
`;
        if (htmlContent.includes('</body>')) {
          htmlContent = htmlContent.replace('</body>', injectScript + '</body>');
        } else {
          htmlContent += injectScript;
        }
      }
      res.end(htmlContent);
    } else {
      res.end(fs.readFileSync(full));
    }
    return;
  }

  // API: docgraph (markdown governance knowledge graph) queries against the loaded project
  if (pathname.startsWith('/api/docgraph/')) {
    const wctx = resolveWorkspace(req);
    const op = pathname.slice('/api/docgraph/'.length);
    const id = parsedUrl.query.id || '';
    const q = (parsedUrl.query.q || '').toLowerCase();
    try {
      const payload = docgraph.withDb(wctx.root, (db) => {
        switch (op) {
          case 'stats': return docgraph.stats(db);
          case 'gaps':  return docgraph.gaps(db, getDocgraphProfile(wctx.root));
          case 'impact': return { node: docgraph.node(db, id), rows: docgraph.impact(db, id) };
          case 'refs':   return { node: docgraph.node(db, id), rows: docgraph.refs(db, id) };
          case 'trace':  return { node: docgraph.node(db, id), rows: docgraph.trace(db, id) };
          case 'search': {
            const rows = db.prepare(
              `SELECT id, type, title, file, defined FROM nodes
               WHERE LOWER(id) LIKE ? OR LOWER(IFNULL(title,'')) LIKE ?
               ORDER BY (type='DOC'), type, id LIMIT 40`
            ).all('%' + q + '%', '%' + q + '%');
            return { rows };
          }
          default: return null;
        }
      });
      if (payload === null) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `Unknown docgraph op: ${op}` }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ project: wctx.root, ...payload }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // API: Get Status (manifest-driven sections). IDX-TREE: trees are FIRST LEVEL ONLY now —
  // directories carry hasChildren:true and the sidebar loads deeper levels via /api/folder-tree.
  if (pathname === '/api/status') {
    (async () => {
      try {
        const wctx = resolveWorkspace(req);
        const manifest = getManifest(wctx.root);
        const secDefs = manifest.sidebar.sections || [];
        const [worktableTree, ...secTrees] = await Promise.all([
          getFolderLevel(wctx.worktableDir, wctx.root),
          ...secDefs.map(s => getFolderLevel(path.join(wctx.root, s.path), wctx.root, s.filter || null))
        ]);
        const sections = secDefs.map((s, i) => ({
          label: s.label,
          icon: s.icon || 'folder',
          path: s.path,
          tree: secTrees[i]
        }));

        const statusData = {
          workspaceRoot: wctx.root,
          manifest,
          bootId: BOOT_ID,
          version: RUNNING_VERSION,
          lastRestart: LAST_RESTART,
          dashboardExists: fs.existsSync(path.join(wctx.worktableDir, 'DASHBOARD.md')),
          taskExists: fs.existsSync(path.join(wctx.worktableDir, 'TASK.md')),
          worktable: worktableTree,
          sections,
          // P2 (SPEC-plugin-contract.md §3): workspace-contributed sidebar items. Frontend renders
          // these into #dynamic-sections as nav buttons (router.navigate('/app/x/<name>')), not
          // folder trees like `sections` above.
          // WSX2: sorted per manifest.plugins.order, each entry flagged `hidden` per
          // manifest.plugins.hidden — shell/sidebar.js skips hidden ones, views/settings.js needs
          // the full flagged list to manage them.
          plugins: applyPluginManifestOrder(getPlugins(wctx), manifest.plugins)
        };

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(statusData));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    })();
    return;
  }

  // API: one folder level for the sidebar tree (IDX-TREE). ?section=<worktable|label|path>&path=<rel>
  // With ?q=<text> instead: walk every section and return matching files (sidebar search).
  if (pathname === '/api/folder-tree' && req.method === 'GET') {
    (async () => {
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      try {
        const wctx = resolveWorkspace(req);
        const manifest = getManifest(wctx.root);
        const q = new URL(req.url, 'http://x').searchParams;
        const search = (q.get('q') || '').trim().toLowerCase();
        if (search) {
          const keys = ['worktable', ...(manifest.sidebar.sections || []).map(s => s.path)];
          const files = [];
          for (const k of keys) {
            const r = await resolveTreeDir(wctx, manifest, k, '');
            if (r.error) continue;
            await searchFolderTree(r.dir, wctx.root, r.filter, search, files, 200);
          }
          return send(200, { items: files });
        }
        const r = await resolveTreeDir(wctx, manifest, q.get('section') || '', q.get('path') || '');
        if (r.error) return send(r.code, { error: r.error });
        send(200, { items: await getFolderLevel(r.dir, wctx.root, r.filter) });
      } catch (err) { send(500, { error: err.message }); }
    })();
    return;
  }

  // GET /api/manifest, GET /api/workspace — migrated to the route table (TASK.md §B2 batch 1).

  // API: Activate (and auto-register) a workspace by absolute path
  if (pathname === '/api/workspace/activate' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const { root } = JSON.parse(body || '{}');
        if (!root) throw new Error('缺少 root 參數');
        const resolved = path.resolve(root);
        if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
          throw new Error('找不到目錄或不是資料夾: ' + resolved);
        }
        ensureHarnessScaffold(resolved);
        ensureGlobalScaffold();
        const scaffold = ensureWorktable(resolved);
        const reg = loadRegistry();
        if (!reg.projects.some(p => normalizeRoot(p.root) === normalizeRoot(resolved))) {
          reg.projects.push({ name: path.basename(resolved), root: resolved });
        }
        reg.active = resolved;
        saveRegistry(reg);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, active: resolved, scaffold }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // API: Rename a registered workspace's display name (does not touch the actual directory)
  if (pathname === '/api/workspace/rename' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const { root, name } = JSON.parse(body || '{}');
        if (!root) throw new Error('缺少 root 參數');
        const trimmedName = (name || '').trim();
        if (!trimmedName) throw new Error('名稱不可為空');
        const resolved = path.resolve(root);
        const reg = loadRegistry();
        const entry = reg.projects.find(p => normalizeRoot(p.root) === normalizeRoot(resolved));
        if (!entry) throw new Error('找不到此工作區：' + resolved);
        entry.name = trimmedName;
        saveRegistry(reg);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, projects: reg.projects }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // API: Remove a workspace from the registry (unregister only — the folder on disk is untouched).
  // Refuses to remove the currently active workspace or the last remaining entry.
  if (pathname === '/api/workspace/remove' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const { root } = JSON.parse(body || '{}');
        if (!root) throw new Error('缺少 root 參數');
        const resolved = path.resolve(root);
        const reg = loadRegistry();
        if (reg.projects.length <= 1) throw new Error('至少要保留一個工作區');
        if (normalizeRoot(reg.active) === normalizeRoot(resolved)) throw new Error('無法移除目前使用中的工作區，請先切換到其他工作區');
        const idx = reg.projects.findIndex(p => normalizeRoot(p.root) === normalizeRoot(resolved));
        if (idx === -1) throw new Error('找不到此工作區：' + resolved);
        reg.projects.splice(idx, 1);
        saveRegistry(reg);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, projects: reg.projects }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // API: CodeGraph Query
  if (pathname === '/api/codegraph/query') {
    const wctx = resolveWorkspace(req);
    const query = parsedUrl.query.query || '';
    const kind = parsedUrl.query.kind || '';
    const limit = parsedUrl.query.limit || '15';
    
    if (!query) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing query parameter' }));
      return;
    }
    
    const args = ['query', '-j', '-l', limit];
    if (kind) {
      args.push('-k', kind);
    }
    args.push(query);
    
    runCodegraph(args, wctx.root, (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      } else {
        // Filter to active codebase scope only
        const filtered = filterCgByScope(data, null, wctx.root);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(filtered));
      }
    });
    return;
  }

  // API: CodeGraph Callers
  if (pathname === '/api/codegraph/callers') {
    const wctx = resolveWorkspace(req);
    const symbol = parsedUrl.query.symbol || '';
    const limit = parsedUrl.query.limit || '20';
    
    if (!symbol) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing symbol parameter' }));
      return;
    }
    
    runCodegraph(['callers', '-j', '-l', limit, symbol], wctx.root, (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      } else {
        if (data && data.callers) {
          data.callers = filterCgByScope(data.callers, 'filePath', wctx.root);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      }
    });
    return;
  }

  // API: CodeGraph Callees
  if (pathname === '/api/codegraph/callees') {
    const wctx = resolveWorkspace(req);
    const symbol = parsedUrl.query.symbol || '';
    const limit = parsedUrl.query.limit || '20';
    
    if (!symbol) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing symbol parameter' }));
      return;
    }
    
    runCodegraph(['callees', '-j', '-l', limit, symbol], wctx.root, (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      } else {
        if (data && data.callees) {
          data.callees = filterCgByScope(data.callees, 'filePath', wctx.root);
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      }
    });
    return;
  }

  // API: CodeGraph Impact
  if (pathname === '/api/codegraph/impact') {
    const wctx = resolveWorkspace(req);
    const symbol = parsedUrl.query.symbol || '';
    const depth = parsedUrl.query.depth || '2';
    
    if (!symbol) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing symbol parameter' }));
      return;
    }
    
    runCodegraph(['impact', '-j', '-d', depth, symbol], wctx.root, (err, data) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      } else {
        if (data && data.affected) {
          data.affected = filterCgByScope(data.affected, 'filePath', wctx.root);
          data.nodeCount = data.affected.length;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      }
    });
    return;
  }

  // API: Read Markdown File Content
  if (pathname === '/api/file') {
    const wctx = resolveWorkspace(req);
    const relativePath = parsedUrl.query.path;
    if (!relativePath) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Missing path query parameter' }));
      return;
    }

    const fullPath = path.resolve(wctx.root, relativePath);
    if (!isPathSafe(fullPath, wctx.root)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Access denied: Out of bounds' }));
      return;
    }

    if (!fs.existsSync(fullPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `File not found: ${relativePath}` }));
      return;
    }

    try {
      const content = fs.readFileSync(fullPath, 'utf8');
      const stats = fs.statSync(fullPath);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        path: relativePath,
        fullPath: fullPath.replace(/\\/g, '/'),
        content,
        mtime: stats.mtime
      }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // POST /api/file/save — write content to a workspace-relative file (BPMN editor save / save-as).
  // isPathSafe-guarded; creates parent dirs; only allows known editable extensions.
  if (pathname === '/api/file/save' && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', async () => {
      try {
        const data = JSON.parse(body || '{}');
        const relPath = data.path;
        const content = data.content;
        if (!relPath || content === undefined) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Missing path or content' }));
          return;
        }
        const fullPath = path.resolve(wctx.root, relPath);
        if (!isPathSafe(fullPath, wctx.root)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Access denied: out of bounds' }));
          return;
        }
        if (!['.bpmn', '.svg', '.md'].includes(path.extname(fullPath).toLowerCase())) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'File type not allowed' }));
          return;
        }
        // K2-02 / K4-02: doc.md writeback — capture pre-write state before overwriting
        const wbCtx = {};
        if (path.extname(fullPath).toLowerCase() === '.md' && path.basename(fullPath) === 'doc.md') {
          const _wbDocId = docRegistry.docIdFromPath(wctx.root, fullPath);
          if (_wbDocId) {
            const _wbDocDir  = docRegistry.getDocumentDir(wctx.root, _wbDocId);
            const _wbSrc     = path.join(_wbDocDir, 'source.docx');
            const _wbSrcPptx = path.join(_wbDocDir, 'source.pptx');
            const _wbSrcFile = fs.existsSync(_wbSrc) ? _wbSrc
                             : fs.existsSync(_wbSrcPptx) ? _wbSrcPptx : null;
            if (_wbSrcFile) {
              wbCtx.docId   = _wbDocId;
              wbCtx.docDir  = _wbDocDir;
              if (_wbSrcFile === _wbSrc)    wbCtx.sourceDocx = _wbSrc;
              else                          wbCtx.sourcePptx = _wbSrcPptx;
              if (fs.existsSync(fullPath)) {
                try {
                  wbCtx.oldMd    = fs.readFileSync(fullPath, 'utf8');
                  wbCtx.mdMtime  = fs.statSync(fullPath).mtimeMs;
                } catch (e) {}
              }
              try {
                wbCtx.oldSource  = fs.readFileSync(_wbSrcFile);   // for COW history snapshot
                wbCtx.srcMtime   = fs.statSync(_wbSrcFile).mtimeMs;
              } catch (e) {}
            }
          }
        }
        // J8: capture BPMN "before" content (COW baseline) before overwriting
        let oldBpmnContent = null;
        if (path.extname(fullPath).toLowerCase() === '.bpmn' && fs.existsSync(fullPath)) {
          try { oldBpmnContent = fs.readFileSync(fullPath); } catch (e) {}
        }
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, content, 'utf8');
        // Reverse sync: flow.json is the source of truth, .bpmn is its projection.
        let flowSynced = false;
        if (path.extname(fullPath).toLowerCase() === '.bpmn') {
          try {
            const { bpmnToFlow } = require('./render-service/flow-bpmn');
            const flowPath = fullPath.replace(/\.bpmn$/i, '.flow.json');
            fs.writeFileSync(flowPath, JSON.stringify(bpmnToFlow(content), null, 2), 'utf8');
            flowSynced = true;
          } catch (e) { console.error('[flow-sync] bpmn→flow failed:', e.message); }
          // Version history (DOC-J5/J8): editing a flowchart is a doc edit; snapshot the bpmn asset.
          try {
            const docId = docRegistry.docIdFromPath(wctx.root, fullPath);
            if (docId) {
              const reg = docRegistry.readRegistry(wctx.root);
              if (reg.documents.some(d => d.id === docId)) {
                const docDir      = docRegistry.getDocumentDir(wctx.root, docId);
                const assetRelPath = path.relative(docDir, fullPath).replace(/\\/g, '/');
                docRegistry.appendDocHistory(wctx.root, docId, {
                  kind: 'edit', by: 'Hana', summary: '編輯流程圖',
                  change: 'flow',
                  assets: [{ type: 'flow', path: assetRelPath, beforeContent: oldBpmnContent }],
                });
              }
            }
          } catch (e) { console.error('[DocHistory] flowchart edit log failed:', e.message); }
        }
        // K2-02 / K4-02: run writeback if this was a doc.md save with source.docx or source.pptx
        let writebackResult = null;
        if (wbCtx.docId) {
          const _isPptx    = !!wbCtx.sourcePptx;
          const _wbSrcFile = wbCtx.sourceDocx || wbCtx.sourcePptx;
          const _wbScriptName = _isPptx ? 'pptx-writeback.py' : 'docx-writeback.py';
          const _wbScript  = path.join(RENDER_SERVICE_DIR, _wbScriptName);
          const _wbFileArg = _isPptx ? '--pptx' : '--docx';
          const _srcLabel  = _isPptx ? 'source.pptx' : 'source.docx';
          // §9.4: if source file mtime is more than 2s newer than doc.md, skip writeback
          if ((wbCtx.srcMtime || 0) > (wbCtx.mdMtime || 0) + 2000) {
            writebackResult = { ok: true, changed: 0, warning: _srcLabel + ' newer than doc.md; writeback skipped' };
            console.warn('[K4] skipped writeback for', wbCtx.docId, '—', _srcLabel, 'modified externally');
          } else if (fs.existsSync(_wbScript)) {
            const _tmpBase = path.join(wbCtx.docDir, '_wb_base_tmp.md');
            try {
              fs.writeFileSync(_tmpBase, wbCtx.oldMd || '', 'utf8');
              const _wbRun = await spawnAsync(
                venvPython(),
                [_wbScript, _wbFileArg, _wbSrcFile, '--new', fullPath, '--base', _tmpBase],
                { env: venvSpawnEnv(), timeout: 30000, encoding: 'utf8' }
              );
              if (_wbRun.status === 0) {
                try { writebackResult = JSON.parse(_wbRun.stdout.trim() || '{"ok":true,"changed":0}'); }
                catch (pe) { writebackResult = { ok: false, error: 'writeback json parse error' }; }
              } else {
                writebackResult = { ok: false, error: (_wbRun.stderr || 'writeback failed').slice(0, 300) };
                console.error('[K4] writeback failed for', wbCtx.docId, ':', writebackResult.error);
              }
            } catch (wbErr) {
              writebackResult = { ok: false, error: wbErr.message };
              console.error('[K4] writeback error:', wbErr.message);
            } finally {
              try { fs.unlinkSync(_tmpBase); } catch (e2) {}
            }
            // K2-03 / K4-02: append edit event + snapshot source file (J8 COW mechanism)
            if (writebackResult && writebackResult.ok && writebackResult.changed > 0) {
              try {
                docRegistry.appendDocHistory(wctx.root, wbCtx.docId, {
                  kind: 'edit', by: '老闆',
                  summary: `文字校修（回寫 ${writebackResult.changed} 段）`,
                  change: 'text',
                  assets: [{ type: 'source', path: _srcLabel, beforeContent: wbCtx.oldSource }],
                });
              } catch (he) { console.error('[K4] history append failed:', he.message); }
            }
          }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: relPath, flowSynced, writeback: writebackResult }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // API: Toggle Checkbox in File
  if (pathname === '/api/toggle' && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const { filePath, lineIndex, originalText, checked } = JSON.parse(body);
        
        if (!filePath || lineIndex === undefined || originalText === undefined || checked === undefined) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Missing required parameters' }));
          return;
        }

        const fullPath = path.resolve(wctx.root, filePath);
        if (!isPathSafe(fullPath, wctx.root)) {
          res.writeHead(403, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Access denied: Out of bounds' }));
          return;
        }

        if (!fs.existsSync(fullPath)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'File not found' }));
          return;
        }

        const fileContent = fs.readFileSync(fullPath, 'utf8');
        const lines = fileContent.split(/\r?\n/);
        
        if (lineIndex < 0 || lineIndex >= lines.length) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Line index out of bounds' }));
          return;
        }

        const line = lines[lineIndex];
        const normalize = (str) => str.replace(/-\s*\[\s*[x ]\s*\]/, '- [ ]').trim();

        if (normalize(line) !== normalize(decodeURIComponent(originalText))) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ 
            error: 'Conflict: File content changed.',
            currentLine: line,
            expectedLine: decodeURIComponent(originalText)
          }));
          return;
        }

        const newCheckedState = checked ? '- [x]' : '- [ ]';
        lines[lineIndex] = line.replace(/-\s*\[\s*[x ]\s*\]/, newCheckedState);
        
        const joinChar = fileContent.includes('\r\n') ? '\r\n' : '\n';
        fs.writeFileSync(fullPath, lines.join(joinChar), 'utf8');

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, updatedLine: lines[lineIndex] }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // API: Real-Time Chunked Stream for PowerShell Deployment script execution (supports JSON inputs)
  if (pathname === '/api/deploy' && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const { protocol, dbSync, cleanMode, apps } = JSON.parse(body || '{}');

        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'Transfer-Encoding': 'chunked'
        });

        const { spawn } = require('child_process');
        const psScript = path.join(wctx.root, '1_Build_And_Launch_Profile.ps1');

        // Map UI configuration to script parameters
        const autoMode = 'true';
        const protocolIn = protocol === 'https' ? '2' : '1';
        const dbSyncIn = dbSync ? 'Y' : 'N';
        const cleanModeIn = cleanMode ? 'Y' : 'N';
        const appStr = (apps && apps.length > 0) ? apps.join(',') : 'all';
        const noPause = 'true';

        res.write(`[Worktable Portal] --- Starting Non-Interactive Build & Deploy Pipeline ---\n`);
        res.write(`[Worktable Portal] Config: Protocol=${protocol.toUpperCase()}, DbSync=${dbSyncIn}, CleanMode=${cleanModeIn}, TargetApps=${appStr}\n`);
        res.write(`[Worktable Portal] Executing: 1_Build_And_Launch_Profile.ps1 -AutoMode ${autoMode} -ProtocolIn ${protocolIn} -DbSyncIn ${dbSyncIn} -CleanMode ${cleanModeIn} -App "${appStr}" -NoPause ${noPause}\n\n`);

        if (activeBuildProcess) {
          res.write(`[Worktable Portal] Warning: Terminating previous active deploy process...\n`);
          try {
            activeBuildProcess.kill('SIGINT');
          } catch (e) {}
          activeBuildProcess = null;
        }

        // Spawn PowerShell using -Command to ensure correct named parameters binding
        const psCommand = `& "${psScript}" -AutoMode true -ProtocolIn "${protocolIn}" -DbSyncIn "${dbSyncIn}" -CleanMode "${cleanModeIn}" -App "${appStr}" -NoPause true`;
        const child = spawn('powershell.exe', [
          '-NoProfile',
          '-ExecutionPolicy', 'Bypass',
          '-Command', psCommand
        ], {
          cwd: wctx.root,
          env: Object.assign({}, process.env, {
            PORTAL_PID: process.pid.toString()
          })
        });

        activeBuildProcess = child;

        child.stdout.on('data', (data) => {
          res.write(data);
        });

        child.stderr.on('data', (data) => {
          res.write(data);
        });

        child.on('error', (err) => {
          res.write(`\n[Server Error] Failed to launch PowerShell: ${err.message}\n`);
        });

        child.on('close', (code) => {
          res.write(`\n[Worktable Portal] --- Deployment Script Finished. Exit Code: ${code} ---\n`);
          res.end();
          if (activeBuildProcess === child) {
            activeBuildProcess = null;
          }
        });

        // Handle client connection abort (TCP close)
        res.on('close', () => {
          if (activeBuildProcess === child) {
            console.log('[Worktable Portal] Client closed connection, killing process...');
            try {
              child.kill('SIGINT');
            } catch (e) {}
            activeBuildProcess = null;
          }
        });
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // API: Abort ongoing deploy process
  if (pathname === '/api/deploy/abort' && req.method === 'POST') {
    if (activeBuildProcess) {
      try {
        activeBuildProcess.kill('SIGINT');
        activeBuildProcess = null;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, message: 'Process abort requested successfully.' }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, message: 'No active build process running.' }));
    }
    return;
  }

  // API: Get Chat Histories
  if (pathname === '/api/chat/history' && req.method === 'GET') {
    try {
      const wctx = resolveWorkspace(req);
      const wantTopic = parsedUrl.query.scope === 'topic';   // CTI-2：只有明確帶 scope=topic 才回主題對話，預設行為不變
      // IDX-CHAT：讀工作區的對話目錄（chat.json），不再逐檔打開；目錄不可用時非同步掃資料夾保底。
      chatIndex.listAll(wctx.chatHistoryDir).then(r => {
        if (r.fallback) res.setHeader('X-Index-Fallback', '1');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(wantTopic ? chatIndex.toTopicList(r.items, makeTopicExistsFn(wctx)) : chatIndex.toHistoryList(r.items)));
      }).catch(err => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      });
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // API: F2 — sessions linked to a given file (filePath = relative-to-workspace path = stable key).
  // The floating chat uses this to offer 接續上次 / 開新對話 when you open a chat on a file.
  if (pathname === '/api/chat-sessions' && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const target = (parsedUrl.query.filePath || '').toString();
    // CTX6 (SPEC-view-chat-context.md §7.3-(2)): ctxKey= is the generic-context sibling of
    // filePath= — same 0/N-session contract, different match field. filePath path below is
    // left completely untouched for compatibility.
    const ctxKeyTarget = (parsedUrl.query.ctxKey || '').toString();
    // IDX-CHAT：改讀對話目錄再過濾（filePath／ctxKey 兩條匹配欄位與回傳欄位都與改前相同）。
    const wantList = !!(target || ctxKeyTarget);
    (wantList ? chatIndex.listAll(wctx.chatHistoryDir) : Promise.resolve({ items: [], fallback: false })).then(r => {
      if (r.fallback) res.setHeader('X-Index-Fallback', '1');
      const out = target ? chatIndex.toSessionsByFile(r.items, target) : (ctxKeyTarget ? chatIndex.toSessionsByCtx(r.items, ctxKeyTarget) : []);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessions: chatIndex.sortSessions(out) }));
    }).catch(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessions: [] }));
    });
    return;
  }

  // API: Get Specific Chat History
  if (pathname.startsWith('/api/chat/history/') && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const sessionId = pathname.split('/').pop();
    const sessionPath = path.join(wctx.chatHistoryDir, `chat_${sessionId}.json`);
    
    if (!fs.existsSync(sessionPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Chat history not found' }));
      return;
    }
    
    try {
      const raw = fs.readFileSync(sessionPath, 'utf8');
      const data = JSON.parse(raw);
      // CBG-6 舊檔相容（SPEC-chat-background-task.md §3.5）：trace 從 session-level 搬到逐則訊息
      // 是這次才做的——既有檔案的訊息上完全沒有 msg.trace，只有 session 級 `trace`（只存得下
      // 最後一輪）。只在「整份訊息都沒有 per-message trace」時才把它掛到最後一則 assistant
      // 訊息，只救得回最後一輪，不假裝補齊全部（誠實原則），不回寫磁碟、只在回應時補。
      if (Array.isArray(data.messages) && Array.isArray(data.trace) && data.trace.length
          && !data.messages.some(m => Array.isArray(m && m.trace) && m.trace.length)) {
        for (let i = data.messages.length - 1; i >= 0; i--) {
          if (data.messages[i] && data.messages[i].role === 'assistant') { data.messages[i].trace = data.trace; break; }
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // GET /api/models, GET /api/commands — migrated to the route table (TASK.md §B2 batch 1).

  // API: Rename a chat history session title
  if (pathname.startsWith('/api/chat/history/') && req.method === 'PATCH') {
    const wctx = resolveWorkspace(req);
    const sessionId = pathname.split('/').pop();
    const sessionPath = path.join(wctx.chatHistoryDir, `chat_${sessionId}.json`);
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const { title } = JSON.parse(body || '{}');
        if (!fs.existsSync(sessionPath)) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
        const data = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
        data.title = (title || '').slice(0, 120);
        chatIndex.writeFileAtomicSync(sessionPath, JSON.stringify(data, null, 2));
        chatIndex.syncUpsert(wctx.chatHistoryDir, data, sessionId);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, title: data.title }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // API: Delete a chat history session (in the active workspace)
  if (pathname.startsWith('/api/chat/history/') && req.method === 'DELETE') {
    const wctx = resolveWorkspace(req);
    const sessionId = pathname.split('/').pop();
    const sessionPath = path.join(wctx.chatHistoryDir, `chat_${sessionId}.json`);
    try {
      if (fs.existsSync(sessionPath)) fs.unlinkSync(sessionPath);
      chatIndex.syncRemove(wctx.chatHistoryDir, sessionId);   // IDX-CHAT
      // MM-M1-04: attachments live and die with the conversation. Sanitise the id and confirm the
      // folder resolves inside chatHistoryDir before recursive-removing it (no orphans, no traversal).
      const attDir = path.join(wctx.chatHistoryDir, 'attachments', sessionId);
      if (/^[A-Za-z0-9_.-]+$/.test(String(sessionId)) && !String(sessionId).includes('..')
          && path.resolve(attDir).startsWith(path.resolve(wctx.chatHistoryDir) + path.sep)) {
        fs.rmSync(attDir, { recursive: true, force: true });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // GET /api/ping, GET /api/limits, GET /api/voice-config — migrated to the route table (TASK.md §B2 batch 1).

  // API: Save TTS voice configuration
  if (pathname === '/api/voice-config' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const payload = JSON.parse(body || '{}');
        const configPath = path.join(GLOBAL_KNOWLEDGE_DIR, 'voice-config.json');
        
        fs.mkdirSync(GLOBAL_KNOWLEDGE_DIR, { recursive: true });
        
        let config = { voice: '', speed: 1.2, browsers: {} };
        try {
          if (fs.existsSync(configPath)) {
            config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
          }
        } catch (e) {
          console.error('[Harness] Error reading voice config for merge:', e);
        }
        
        if (payload.browser) {
          config.browsers = config.browsers || {};
          config.browsers[payload.browser] = {
            voice: payload.voice || '',
            speed: typeof payload.speed === 'number' ? payload.speed : 1.2
          };
          config.voice = payload.voice || config.voice || '';
          config.speed = typeof payload.speed === 'number' ? payload.speed : (config.speed || 1.2);
        } else {
          config.voice = payload.voice || config.voice || '';
          config.speed = typeof payload.speed === 'number' ? payload.speed : (config.speed || 1.2);
          if (payload.browsers) {
            config.browsers = config.browsers || {};
            for (const k of Object.keys(payload.browsers)) {
              const bval = payload.browsers[k];
              if (typeof bval === 'string') {
                config.browsers[k] = bval;
              } else if (bval && typeof bval === 'object') {
                config.browsers[k] = {
                  voice: bval.voice || '',
                  speed: typeof bval.speed === 'number' ? bval.speed : 1.2
                };
              }
            }
          }
        }
        
        fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, config }));
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // API: request a graceful restart. We drop a marker (so the NEXT boot can announce "restart
  // complete") and then exit; the supervisor loop (Start_Harness.ps1) relaunches us on the version
  // current.json now points at. This is how a deploy/self-heal goes live with no human in the loop.
  if (pathname === '/api/restart' && req.method === 'POST') {
    const reason = (parsedUrl.query.reason || 'manual').toString().slice(0, 80);
    try {
      fs.mkdirSync(RELEASES_DIR, { recursive: true });
      fs.writeFileSync(path.join(RELEASES_DIR, 'restart-pending.json'),
        JSON.stringify({ reason, requestedAt: new Date().toISOString(), fromBootId: BOOT_ID }));
    } catch (e) { /* best effort — the restart still happens */ }
    const running = listRunningJobs().length;
    const deferred = running > 0;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, bootId: BOOT_ID, deferred, runningJobs: running }));
    if (deferred) {
      // A job (e.g. Hana's self-modify turn) is still running. Wait for it to finish + save, THEN
      // exit (respondChat triggers the exit). Safety: force the restart after 10 min if a job hangs.
      RESTART_PENDING = true;
      console.log(`\x1b[33m[Harness] ⏳ 新版本已就緒 (${reason})，等 ${running} 個工作完成後再套用（不會打斷 Hana）…\x1b[0m`);
      setTimeout(() => { if (RESTART_PENDING) { console.log('\x1b[33m[Harness] ⏳ 等待逾時（10 分鐘），現在直接套用新版。\x1b[0m'); killSpawnedChildren('重啟'); process.exit(0); } }, 10 * 60 * 1000);
    } else {
      console.log(`\x1b[32m[Harness] ✅ 正在套用新版 (${reason}) — 重新啟動中…\x1b[0m`);
      setTimeout(() => { killSpawnedChildren('重啟'); process.exit(0); }, 200);
    }
    return;
  }

  // API: list the currently-RUNNING jobs (the browser filters to its active workspace + reattaches)
  if (pathname === '/api/jobs' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // CHAT-JOB-ISO: only CHAT-origin jobs may be reattached as conversation tabs. A scheduled run
    // (origin:'schedule') or a knowledge-distill job (origin:'distill') is background work owned by
    // its own page; restoring it as a chat tab made a reopened browser show a phantom conversation
    // whose close button (close = abort this turn) KILLED the live schedule. Filtering happens HERE,
    // at the browser-facing layer only — listRunningJobs() itself stays complete.
    res.end(JSON.stringify({ jobs: listRunningJobs().filter(j => !j.origin) }));
    return;
  }
  // API: explicitly abort a running job (the Stop button calls this — browser-close does NOT kill)
  if (pathname.startsWith('/api/jobs/') && pathname.endsWith('/abort') && req.method === 'POST') {
    const jobId = pathname.slice('/api/jobs/'.length, -('/abort'.length));
    const ok = abortJob(jobId);
    res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok }));
    return;
  }
  // LAG-1a: 唯讀診斷——主線延遲（毫秒）。p50/p99/max 愈大代表主線被霸佔、網頁愈卡。
  if (pathname === '/api/diag/event-loop' && req.method === 'GET') {
    const ms = (ns) => Math.round(ns / 1e4) / 100;
    const h = _loopMon;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(h ? {
      ok: true, unit: 'ms', windowSec: Math.round((Date.now() - _loopMonSince) / 1000), resolutionMs: 10,
      samples: h.count, p50: ms(h.percentile(50)), p99: ms(h.percentile(99)), max: ms(h.max),
      note: '含取樣解析度 10ms 的基準值；數字遠高於 10 才代表真的卡。每 60 秒重置。'
    } : { ok: false, error: 'monitor unavailable' }));
    return;
  }
  // API: poll a single job's status/result (a reopened browser uses this to reattach + finish)
  if (pathname.startsWith('/api/jobs/') && req.method === 'GET') {
    const jobId = pathname.slice('/api/jobs/'.length);
    const j = jobs.get(jobId);
    if (!j) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      jobId: j.jobId, sessionId: j.activeSessionId, status: j.status,
      provider: j.provider, model: j.modelArg, workspace: j.wctx && j.wctx.root,
      startTime: j.startT, elapsedMs: j.elapsedMs || (Date.now() - j.startT),
      reply: j.result || null, history: j.history || null, thinking: j.thinking || null, trace: j.finalTrace || null,
      liveOutput: j.liveOutput || null
    }));
    return;
  }

  // API: Chat Dialogue — provider-routed to the matching local CLI
  // MM-M1-01: chat attachment upload. Lands the file under THIS workspace's chat_history so it's
  // isolated per-workspace and dies with the conversation (the DELETE handler rms the folder). Base64
  // JSON body (consistent with the doc-image upload path) — no multipart dep. Hard limits: ≤25MB per
  // file, ≤5 files per compose (client passes `staged`) → 413. Path-traversal proof: sessionId +
  // safeName are sanitised and the resolved path must stay inside chatHistoryDir.
  if (pathname === '/api/chat/upload' && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    const MAX_BYTES = 25 * 1024 * 1024;
    const MAX_BODY = 36 * 1024 * 1024;   // base64 inflates ~33%; cap the raw JSON body just above 25MB
    let body = '';
    let tooBig = false;
    req.on('data', chunk => {
      if (tooBig) return;
      body += chunk;
      if (body.length > MAX_BODY) {
        tooBig = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '檔案過大（單檔上限 25MB）' }));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (tooBig) return;
      try {
        const { sessionId, name, dataUrl, staged } = JSON.parse(body || '{}');
        if (Number(staged) >= 5) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '單則最多 5 個附件' }));
          return;
        }
        // sessionId: only the id charset we generate (session_<ts>); never separators or `..`.
        const sid = String(sessionId || '');
        if (!sid || !/^[A-Za-z0-9_.-]+$/.test(sid) || sid.includes('..')) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'sessionId 不合法' }));
          return;
        }
        // Decode base64 payload (data URL or raw base64).
        const m = String(dataUrl || '').match(/^data:([^;,]*)?(?:;base64)?,([\s\S]*)$/);
        const b64 = m ? m[2] : String(dataUrl || '');
        const mime = (m && m[1]) || '';
        let buf = null;
        try { buf = Buffer.from(b64, 'base64'); } catch (e) { buf = null; }
        if (!buf || !buf.length) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '附件內容空白或格式錯誤' }));
          return;
        }
        if (buf.length > MAX_BYTES) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '檔案過大（單檔上限 25MB）' }));
          return;
        }
        // safeName: basename only, strip separators/illegal chars, reject `..`; CJK kept for readable names.
        let safeName = path.basename(String(name || 'file')).replace(/[\\/]/g, '_').replace(/[\x00-\x1f<>:"|?*]/g, '_');
        if (!safeName || safeName === '.' || safeName.includes('..')) safeName = 'file';
        safeName = safeName.slice(0, 120);
        const ts = Date.now() + '_' + Math.random().toString(36).slice(2, 7);
        const dir = path.join(wctx.chatHistoryDir, 'attachments', sid);
        const abs = path.join(dir, `${ts}_${safeName}`);
        // Defence in depth: the resolved absolute path must stay inside chatHistoryDir.
        const rootResolved = path.resolve(wctx.chatHistoryDir);
        if (!path.resolve(abs).startsWith(rootResolved + path.sep)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '路徑不合法' }));
          return;
        }
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(abs, buf);
        const rel = path.relative(wctx.root, abs).split(path.sep).join('/');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ path: rel, name: safeName, kind: attachmentKind(safeName, mime) }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // MM-M1-05: serve a stored chat attachment as raw bytes, so a sent message can show the real image
  // thumbnail (click → lightbox) and non-image files stay openable. An <img src> cannot carry the
  // X-Workspace header, so the caller passes ?workspace= instead (resolveWorkspace already honours it).
  // Double-guarded: isPathSafe inside the workspace AND the resolved file must live under
  // chat_history/attachments/ — this endpoint is never a general workspace file reader.
  if (pathname === '/api/chat/attachment' && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const rel = parsedUrl.query.path;
    if (!rel) { res.writeHead(400); res.end('path required'); return; }
    const abs = path.resolve(wctx.root, String(rel));
    const attRoot = path.resolve(path.join(wctx.chatHistoryDir, 'attachments'));
    if (!isPathSafe(abs, wctx.root) || !abs.startsWith(attRoot + path.sep)) {
      res.writeHead(403); res.end('access denied'); return;
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { res.writeHead(404); res.end('not found'); return; }
    const ext = path.extname(abs).toLowerCase();
    const ATT_MIMES = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
      '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
      '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
      '.csv': 'text/plain; charset=utf-8', '.json': 'application/json',
      '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
      '.mp4': 'video/mp4', '.webm': 'video/webm',
    };
    try {
      const stat = fs.statSync(abs);
      const headers = {
        'Content-Type': ATT_MIMES[ext] || 'application/octet-stream',
        'Content-Length': stat.size,
        'Cache-Control': 'private, max-age=86400',
      };
      if (parsedUrl.query.download) {
        // stored name is `<ts>_<rand>_<原檔名>` — hand the user back the original name
        const orig = path.basename(abs).replace(/^\d+_[a-z0-9]{1,8}_/, '');
        headers['Content-Disposition'] = "attachment; filename*=UTF-8''" + encodeURIComponent(orig);
      }
      res.writeHead(200, headers);
      fs.createReadStream(abs).pipe(res);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  if (pathname === '/api/chat' && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      try {
        const { sessionId, messages, model, effort, jobId: clientJobId, filePath, meetingId, pmProjectIds, context } = JSON.parse(body || '{}');

        if (!messages || !Array.isArray(messages)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Missing messages array' }));
          return;
        }

        const activeSessionId = sessionId || `session_${Date.now()}`;
        const selectedModel = model || DEFAULT_CHAT_MODEL;
        const { provider, modelArg } = parseChatModel(selectedModel);
        console.log(`[Chat API] provider=${provider} model="${modelArg}"`);

        // SPEC-view-chat-context.md §3.4/CTX1: prefer the new single `context` param (any view via
        // getChatContext()); if the caller only sent the legacy filePath/meetingId/pmProjectIds
        // fields (older front-end code, Telegram, etc.), convert them in-place so buildChatPrompt
        // only ever has to look at one shape. filePath/meetingId/pmProjectIds themselves are left
        // untouched below — session save/resume/reattach still key off them exactly as before.
        const chatContext = (context && context.kind) ? context
          : (filePath ? { kind: 'file', payload: { filePath } }
          : (meetingId ? { kind: 'meeting', payload: { meetingId } }
          : ((Array.isArray(pmProjectIds) && pmProjectIds.length) ? { kind: 'pm', payload: { pmProjectIds } } : null)));

        // --- Slash-command interception (runs BEFORE any CLI) ---------------------------------
        // The portal resolves commands itself so behaviour is identical across all CLIs.
        const lastText = chatMsgText(messages[messages.length - 1]);
        const cmd = detectCommand(lastText);
        // The ctx IS the job: it carries a captured workspace context (wctx) so it stays correct
        // even if the user switches workspace while it runs, and it's registered so it survives a
        // browser disconnect and can be listed/aborted/reattached.
        const jobId = clientJobId || ('job_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8));
        // CTX6 (SPEC-view-chat-context.md §7): keep the RAW context object (only set when the
        // client actually sent one, i.e. a view's getChatContext()) separate from `chatContext`
        // above — that one also gets synthesized from legacy filePath/meetingId/pmProjectIds for
        // buildChatPrompt's provider dispatch, and we must NOT let that synthesis leak a
        // contextKind/contextKey/contextLabel onto plain file/meeting/pm session records.
        const ctx = { req, res, messages, activeSessionId, modelArg, provider, effort, startT: Date.now(), jobId, wctx: snapshotWctx(wctx), status: 'running', filePath: filePath || null, meetingId: meetingId || null, pmProjectIds: Array.isArray(pmProjectIds) && pmProjectIds.length ? pmProjectIds : null, context: chatContext, rawContext: (context && context.kind) ? context : null };
        jobs.set(jobId, ctx);
        // IR2-5：在問題單頁開的頭像對話，把這段 session 記進該筆的 linkedSessions[]（去重）。附屬動作，失敗不影響對話。
        if (context && context.kind === 'issue' && context.payload && context.payload.scope === 'detail') {
          try { issuesStore.linkSession(HARNESS_HOME, context.payload.issueId, activeSessionId, context.label); } catch (e) {}
        }
        // X1 (SPEC-chat-durability): the user's message must hit disk BEFORE it's handed to a CLI —
        // a Deploy/crash/kill between here and finalize used to lose the whole turn (it only lived
        // in memory). Best-effort: never let a save failure block the actual chat request.
        // CMQ-1: 先蓋上提問序號再落檔，重開對話時每一問都對得上。
        cmqStampQuestion(ctx);
        saveChatPending(ctx, []);
        if (cmd) {
          const def = loadCommands(wctx.commandsDir).find(c => c.name === cmd.name);
          // /memory (builtin): ALWAYS distil from THIS conversation. Any text the user typed
          // after /memory is STEERING (what to focus on / pin), not content to store verbatim —
          // the memory must be grounded in the actual history, not just echo the command.
          if (def && def.type === 'builtin' && def.name === 'memory') {
            ctx.memoryIntent = true;
            ctx.fullPrompt = buildMemoryUpdatePrompt(messages, cmd.rest, wctx.knowledgeDir);
            cmqSubmit(ctx, { mergeable: false });   // CMQ: 走每條對話的佇列（指令不併入他人）
            return;
          }
          // prompt-type command: expand its template with the args, then run as a normal turn.
          if (def && def.type === 'prompt') {
            // `extends`: a project skill inherits a base skill's body (e.g. /deck extends the
            // 簡報通則). Portal stitches the base in front so the rules are always applied —
            // not dependent on the model remembering to go read the base file.
            let body = def.body;
            if (def.extends) {
              const base = loadCommands(wctx.commandsDir).find(c => c.name === def.extends);
              if (base) body = base.body + '\n\n--- 以上為繼承的通則；以下為本技能的特化 ---\n\n' + body;
            }
            // SKILL-SHELL: a skill used to be sent NAKED (fullPrompt = 技能本文), bypassing
            // buildChatPrompt entirely — no 聊天外殼、no 長期記憶/人設、no 對話歷史、no 使用者原文。
            // 後果：(a) 技能本文若沒寫 {{args}}，使用者打在指令後的文字被靜默丟棄；(b) 模型收到一張
            // 「沒有請求對象」的指示單，只有夠強的模型撐得住，換個模型就回「你沒有給我任務」；
            // (c) 沒有人設 → 回覆變英文。修法：技能一律走與一般對話相同的 prompt 外殼，技能本文
            // 當作「本次要執行的指示」附在後面；使用者原文永遠保留在「使用者問題」裡，不再遺失。
            const hasArgsSlot = /\{\{\s*args\s*\}\}/.test(body);
            body = body.replace(/\{\{\s*args\s*\}\}/g, cmd.rest);
            // PORTAL-BASE: skills call this server's own API by curl. They used to hardcode
            // http://localhost:3300 (the OLD _harness prod port); this server listens on PORT
            // (default 3400), so every such curl got ECONNREFUSED and the model concluded
            // "Harness 服務沒在跑" — a wrong diagnosis cascading into wrong answers. Skills now
            // write {{PORTAL}}; legacy :3300 literals are rewritten too so no skill can go stale.
            const portalBase = 'http://localhost:' + PORT;
            body = body.replace(/\{\{\s*PORTAL\s*\}\}/g, portalBase)
                       .replace(/http:\/\/(?:localhost|127\.0\.0\.1):3300/g, portalBase);
            if (!hasArgsSlot && cmd.rest && cmd.rest.trim()) {
              body += `\n\n--- 本次指令參數（使用者打在 /${cmd.name} 後面的原文）---\n${cmd.rest.trim()}\n`;
            }
            const skillCtxFile = writeContextFile(activeSessionId, messages.slice(0, -1), wctx.chatHistoryDir);
            ctx.fullPrompt = buildChatPrompt(messages, skillCtxFile, wctx, ctx.context, provider, activeSessionId)
              + `\n\n=== 本次要執行的技能：/${cmd.name} ===\n`
              + '（上面「使用者問題」是使用者的原始輸入；斜線指令後面的文字就是本次技能的參數。請依下列技能指示執行，不要只是複述它。）\n\n'
              + body
              + `\n=== 技能指示結束 ===\n`;
            cmqSubmit(ctx, { mergeable: false });
            return;
          }
          // Unknown command → fall through and treat as a normal message.
        }

        // MM-M2-01 / MM-M3-01: some attachments need server-side pre-processing BEFORE the prompt is
        // built (buildChatPrompt is sync), so it can inject real content instead of just a path:
        //   • audio (mp3/m4a/wav) → sttTranscribe → transcript                       (M2, engine现成)
        //   • video (mp4/…)       → ffmpeg extract audio→STT + keyframes→JPG for Read (M3, 需 ffmpeg)
        //   • office (docx/xlsx/pptx) → run the existing converter → doc.md for Read  (M3, Office 深度)
        // Every derived file is written INSIDE the attachment's own attachments/<sid>/ folder (天条:
        // 只写当前工作区、随对话删除). Failure degrades honestly — the error is surfaced, never faked.
        const lastMsgForAtt = messages[messages.length - 1];
        const attsForPrep = (lastMsgForAtt && Array.isArray(lastMsgForAtt.attachments)) ? lastMsgForAtt.attachments : [];
        const rootResolvedPrep = path.resolve(wctx.root);
        // resolve an attachment's stored (workspace-relative) path back to a safe absolute path inside
        // the workspace, or null if it escapes / doesn't exist.
        const _attAbs = (rel) => {
          if (!rel) return null;
          const abs = path.resolve(rootResolvedPrep, String(rel));
          if (abs !== rootResolvedPrep && !abs.startsWith(rootResolvedPrep + path.sep)) return null;
          return (fs.existsSync(abs) && fs.statSync(abs).isFile()) ? abs : null;
        };
        const _toRel = (abs) => path.relative(rootResolvedPrep, abs).split(path.sep).join('/');
        for (const a of attsForPrep) {
          if (!a || !a.path) continue;
          const abs = _attAbs(a.path);
          if (!abs) continue;

          if (a.kind === 'audio') {
            try {
              const r = await sttTranscribe({ audio: abs, lang: 'auto', model: 'medium', beamSize: 1 });
              a.transcript = (r && r.text) || '';
            } catch (e) { a.transcriptError = e.message || String(e); }
            continue;
          }

          if (a.kind === 'video') {
            const vp = require('./render-service/video-preprocess');
            if (!vp.ffmpegAvailable()) {
              a.videoError = 'ffmpeg 未安裝或不在 PATH，無法從影片抽音軌/影格。請先安裝 ffmpeg 並重啟 portal。';
              continue;
            }
            const dir = path.dirname(abs);
            const base = path.basename(abs).replace(/\.[^.]+$/, '');
            // ① audio track → STT transcript (best-effort; a silent video simply has no transcript)
            try {
              const wav = path.join(dir, `${base}.audio.wav`);
              await vp.extractAudioAsync(abs, wav);
              const r = await sttTranscribe({ audio: wav, lang: 'auto', model: 'medium', beamSize: 1 });
              a.transcript = (r && r.text) || '';
            } catch (e) { a.transcriptError = e.message || String(e); }
            // ② keyframes → images Hana can Read
            try {
              const frames = await vp.extractKeyframesAsync(abs, dir, base, 6);
              if (frames.length) a.frames = frames.map(_toRel);
            } catch (e) { a.framesError = e.message || String(e); }
            continue;
          }

          if (a.kind === 'office') {
            // Office 深度: a binary .docx/.xlsx/.pptx is opaque to Read → run the same mechanical
            // converter the document registry uses (--import <file> <doc_dir>) to get a real doc.md.
            const ext = (path.extname(abs).toLowerCase());
            const convName = ext === '.xlsx' ? 'xlsx-convert.py'
              : ext === '.pptx' ? 'pptx-convert.py'
              : (ext === '.docx' || ext === '.doc') ? 'docx-convert.py' : null;
            if (!convName) continue;   // .xls/.ppt/odt → no converter; leave M1 path-only injection
            try {
              const convDir = path.join(path.dirname(abs), path.basename(abs) + '.converted');
              const cr = await spawnAsync(venvPython(),
                [path.join(RENDER_SERVICE_DIR, convName), '--import', abs, convDir],
                { env: venvSpawnEnv(), timeout: 120000, encoding: 'utf8' });
              const mdAbs = path.join(convDir, 'doc.md');
              if (cr.status === 0 && fs.existsSync(mdAbs)) a.officeMd = _toRel(mdAbs);
              else a.officeError = (cr.stderr || cr.error && cr.error.message || '轉換失敗').toString().slice(0, 300);
            } catch (e) { a.officeError = e.message || String(e); }
            continue;
          }
        }

        // v2a: persist the full prior transcript to a file the agent can read, then build a
        // compact prompt that points at it (continuity without bloating argv/stdin).
        const contextFilePath = writeContextFile(activeSessionId, messages.slice(0, -1), wctx.chatHistoryDir);
        ctx.fullPrompt = buildChatPrompt(messages, contextFilePath, wctx, ctx.context, provider, activeSessionId);

        // CMQ: 不直接開跑，交給這條對話的佇列決定（獨立唯讀→並行；其餘→排隊；明確補充→併入重做）。
        // rebuildPrompt：合併後以「前文＋補充」的完整需求重建 prompt。
        cmqSubmit(ctx, {
          rebuildPrompt: (effectiveText) => {
            // 以「現在硬碟上的對話」為準（前一個的回覆這時已落檔），排除自己與更晚的提問。
            const curNo = ctx.cmqQuestionNo || 0;
            const disk = readChatSessionMessages(activeSessionId, wctx.chatHistoryDir);
            const prior = (disk.length ? disk : messages.slice(0, -1)).filter(m => !(m && m.role === 'user' && (m.questionNo || 0) >= curNo));
            const cur = Object.assign({}, messages[messages.length - 1], { content: effectiveText });
            const ctxFile = writeContextFile(activeSessionId, prior, wctx.chatHistoryDir);
            return buildChatPrompt(prior.concat([cur]), ctxFile, wctx, ctx.context, provider, activeSessionId);
          },
        });
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    return;
  }

  // ===== Notes API (Stickies, SN1) =====================================
  // 便條看板：single global-knowledge/notes/notes.json, workspace-tagged (schedules.json pattern).
  // `text` is stored/returned as-is; the client MUST render it via textContent (never innerHTML) —
  // this endpoint does not sanitize/escape, so a raw <script> round-trips as plain JSON string data.

  // GET/POST /api/notes, PUT/DELETE /api/notes/:id — migrated to the route table (see apiRouter.*
  // registrations near the top of this file, TASK.md §B2 batch 1).

  // ===== Project Management API (PM1, SPEC-project-management.md §4) ====
  // 專案管理：single global-knowledge/pm/pm.json, workspace-tagged on Project (schedules.json /
  // notes.json pattern). Task carries no workspace of its own — isolation is via
  // projectId -> project.workspace (same convention as schedule runs -> scheduleId -> workspace).
  // `name`/`description` are stored/returned as-is; the client MUST render via textContent, never
  // innerHTML — this endpoint does not sanitize/escape.

  function pmNorm(p) { return pmStore.normWs(p); }

  // GET /api/pm/projects?scope=workspace|all&includeArchived=0|1
  if (pathname === '/api/pm/projects' && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const active = pmNorm(wctx.root);
    const qp = parsedUrl.query;
    const scope = qp.scope || 'workspace';
    const includeArchived = qp.includeArchived === '1';
    const { projects } = readPm();
    let list = projects;
    if (scope !== 'all') list = list.filter(p => pmNorm(p.workspace || WORKSPACE_ROOT) === active);
    if (!includeArchived) list = list.filter(p => !p.archived);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(list));
    return;
  }

  // POST /api/pm/projects — create. body {name, description?, color?}
  if (pathname === '/api/pm/projects' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const data = JSON.parse(body || '{}');
        const name = String(data.name || '').trim();
        if (!name) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'name required' })); return; }
        const wctx = resolveWorkspace(req);
        const now = new Date().toISOString();
        const project = {
          id: pmStore.genProjectId(),
          name,
          description: data.description ? String(data.description) : '',
          color: data.color ? String(data.color) : null,
          workspace: wctx.root,
          archived: false,
          createdAt: now,
          updatedAt: now,
        };
        pmSend(res, updatePm(pm => { pm.projects.push(project); return project; }), 201);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // PUT /api/pm/projects/:id — update name/description/color/archived
  const pmProjectIdMatch = pathname.match(/^\/api\/pm\/projects\/([^/]+)$/);
  if (pmProjectIdMatch && req.method === 'PUT') {
    const pid = pmProjectIdMatch[1];
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const patch = JSON.parse(body || '{}');
        pmSend(res, updatePm(pm => {
          const idx = pm.projects.findIndex(p => p.id === pid);
          if (idx === -1) throw new PmHttpError(404, 'not found');
          const project = pm.projects[idx];
          const FIELDS = ['name', 'description', 'color', 'archived'];
          for (const f of FIELDS) { if (f in patch) project[f] = patch[f]; }
          project.updatedAt = new Date().toISOString();
          pm.projects[idx] = project;
          return project;
        }), 200);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // DELETE /api/pm/projects/:id — permanently delete project + all its tasks (destructive)
  if (pmProjectIdMatch && req.method === 'DELETE') {
    const pid = pmProjectIdMatch[1];
    pmSend(res, updatePm(pm => {
      const nextProjects = pm.projects.filter(p => p.id !== pid);
      const ok = nextProjects.length !== pm.projects.length;
      if (ok) {
        pm.projects = nextProjects;
        pm.tasks = pm.tasks.filter(t => t.projectId !== pid);
      }
      return { ok };
    }), r => (r.ok ? 200 : 404), 500);
    return;
  }

  // GET /api/pm/projects/:id/tasks — list tasks for project, ordered by `order`
  const pmProjectTasksMatch = pathname.match(/^\/api\/pm\/projects\/([^/]+)\/tasks$/);
  if (pmProjectTasksMatch && req.method === 'GET') {
    const pid = pmProjectTasksMatch[1];
    const wctx = resolveWorkspace(req);
    const pm = readPm();
    const project = pm.projects.find(p => p.id === pid);
    if (!project || pmNorm(project.workspace || WORKSPACE_ROOT) !== pmNorm(wctx.root)) {
      res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return;
    }
    const list = pm.tasks.filter(t => t.projectId === pid).sort((a, b) => (a.order || 0) - (b.order || 0));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(list));
    return;
  }

  // GET /api/pm/projects/:id/export — single-project Excel export (總覽/清單/甘特圖 tabs, formula-linked).
  const pmProjectExportMatch = pathname.match(/^\/api\/pm\/projects\/([^/]+)\/export$/);
  if (pmProjectExportMatch && req.method === 'GET') {
    const pid = pmProjectExportMatch[1];
    (async () => {
      try {
        const wctx = resolveWorkspace(req);
        const pm = readPm();
        const project = pm.projects.find(p => p.id === pid);
        if (!project || pmNorm(project.workspace || WORKSPACE_ROOT) !== pmNorm(wctx.root)) {
          res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return;
        }
        const tasks = pm.tasks.filter(t => t.projectId === pid).sort((a, b) => (a.order || 0) - (b.order || 0));
        const wb = buildPmWorkbook(project, tasks, pm.resources);
        const buf = await wb.xlsx.writeBuffer();
        const fname = project.name.replace(/[\\/:*?"<>|]/g, '_') + '.xlsx';
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(fname),
          'Content-Length': buf.length,
        });
        res.end(buf);
      } catch (e) {
        console.error('[pm-export] error:', e);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    })();
    return;
  }

  // POST /api/pm/projects/:id/tasks — create. body {name, start?, end?, progress?, status?, deps?, isMilestone?, color?}
  if (pmProjectTasksMatch && req.method === 'POST') {
    const pid = pmProjectTasksMatch[1];
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const data = JSON.parse(body || '{}');
        const name = String(data.name || '').trim();
        if (!name) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'name required' })); return; }
        const wctx = resolveWorkspace(req);
        pmSend(res, updatePm(pm => {
        const project = pm.projects.find(p => p.id === pid);
        if (!project || pmNorm(project.workspace || WORKSPACE_ROOT) !== pmNorm(wctx.root)) {
          throw new PmHttpError(404, 'not found');
        }
        const today = pmStore.localDateStr(new Date());
        const start = data.start || today;
        const end = data.end || pmStore.addDaysStr(start, 1);
        // deps: only same-project, non-self (task doesn't exist yet so self-ref impossible), no cycle
        let deps = [];
        if (Array.isArray(data.deps)) {
          const sameProjectIds = new Set(pm.tasks.filter(t => t.projectId === pid).map(t => t.id));
          deps = data.deps.filter(d => sameProjectIds.has(d));
        }
        const maxOrder = pm.tasks.filter(t => t.projectId === pid).reduce((m, t) => Math.max(m, t.order || 0), -1);
        // PMHR-03: assigneeId must resolve to a resource in the SAME workspace as this project.
        let assigneeId = null;
        if (data.assigneeId != null && data.assigneeId !== '') {
          const resource = pm.resources.find(r => r.id === data.assigneeId);
          if (!resource || pmNorm(resource.workspace || WORKSPACE_ROOT) !== pmNorm(project.workspace || WORKSPACE_ROOT)) {
            throw new PmHttpError(400, 'assigneeId must be a resource in the same workspace');
          }
          assigneeId = resource.id;
        }
        const estimateHours = typeof data.estimateHours === 'number' && data.estimateHours >= 0 ? data.estimateHours : null;
        const now = new Date().toISOString();
        const task = {
          id: pmStore.genTaskId(),
          projectId: pid,
          name,
          start,
          end,
          progress: typeof data.progress === 'number' ? data.progress : 0,
          status: ['todo', 'in_progress', 'done'].includes(data.status) ? data.status : 'todo',
          deps,
          isMilestone: !!data.isMilestone,
          order: maxOrder + 1,
          color: data.color ? String(data.color) : null,
          baseline: null,
          assigneeId,
          estimateHours,
          createdAt: now,
          updatedAt: now,
        };
        pm.tasks.push(task);
        return task;
        }), 201);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // POST /api/pm/tasks/:id/baseline — snapshot current start/end into baseline
  const pmTaskBaselineMatch = pathname.match(/^\/api\/pm\/tasks\/([^/]+)\/baseline$/);
  if (pmTaskBaselineMatch && req.method === 'POST') {
    const tid = pmTaskBaselineMatch[1];
    const wctx = resolveWorkspace(req);
    pmSend(res, updatePm(pm => {
      const idx = pm.tasks.findIndex(t => t.id === tid);
      if (idx === -1) throw new PmHttpError(404, 'not found');
      const task = pm.tasks[idx];
      const project = pm.projects.find(p => p.id === task.projectId);
      if (!project || pmNorm(project.workspace || WORKSPACE_ROOT) !== pmNorm(wctx.root)) throw new PmHttpError(404, 'not found');
      task.baseline = { start: task.start, end: task.end };
      task.updatedAt = new Date().toISOString();
      pm.tasks[idx] = task;
      return task;
    }), 200, 500);
    return;
  }

  // PUT /api/pm/tasks/:id — update name/start/end/progress/status/deps/isMilestone/order/color/baseline
  // DELETE /api/pm/tasks/:id — delete, and scrub other tasks' deps referencing it
  const pmTaskIdMatch = pathname.match(/^\/api\/pm\/tasks\/([^/]+)$/);
  if (pmTaskIdMatch && req.method === 'PUT') {
    const tid = pmTaskIdMatch[1];
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const patch = JSON.parse(body || '{}');
        const wctx = resolveWorkspace(req);
        pmSend(res, updatePm(pm => {
        const idx = pm.tasks.findIndex(t => t.id === tid);
        if (idx === -1) { throw new PmHttpError(404, 'not found'); }
        const task = pm.tasks[idx];
        const project = pm.projects.find(p => p.id === task.projectId);
        if (!project || pmNorm(project.workspace || WORKSPACE_ROOT) !== pmNorm(wctx.root)) {
          throw new PmHttpError(404, 'not found');
        }
        if ('deps' in patch) {
          if (!Array.isArray(patch.deps)) { throw new PmHttpError(400, 'deps must be an array'); }
          const sameProjectIds = new Set(pm.tasks.filter(t => t.projectId === task.projectId).map(t => t.id));
          for (const depId of patch.deps) {
            if (depId === tid) { throw new PmHttpError(400, 'task cannot depend on itself'); }
            if (!sameProjectIds.has(depId)) { throw new PmHttpError(400, 'dep must be in the same project'); }
            if (pmStore.wouldCycle(pm.tasks, tid, depId)) { throw new PmHttpError(400, 'dep would create a cycle'); }
          }
        }
        // PMHR-03: assigneeId (if patched) must resolve to a resource in the SAME workspace as the task's project.
        if ('assigneeId' in patch) {
          if (patch.assigneeId != null && patch.assigneeId !== '') {
            const resource = pm.resources.find(r => r.id === patch.assigneeId);
            if (!resource || pmNorm(resource.workspace || WORKSPACE_ROOT) !== pmNorm(project.workspace || WORKSPACE_ROOT)) {
              throw new PmHttpError(400, 'assigneeId must be a resource in the same workspace');
            }
            patch.assigneeId = resource.id;
          } else {
            patch.assigneeId = null;
          }
        }
        const FIELDS = ['name', 'start', 'end', 'progress', 'status', 'deps', 'isMilestone', 'order', 'color', 'baseline', 'assigneeId', 'estimateHours'];
        for (const f of FIELDS) { if (f in patch) task[f] = patch[f]; }
        task.updatedAt = new Date().toISOString();
        pm.tasks[idx] = task;
        return task;
        }), 200);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  if (pmTaskIdMatch && req.method === 'DELETE') {
    const tid = pmTaskIdMatch[1];
    const wctx = resolveWorkspace(req);
    pmSend(res, updatePm(pm => {
      const task = pm.tasks.find(t => t.id === tid);
      if (!task) throw new PmHttpError(404, 'not found');
      const project = pm.projects.find(p => p.id === task.projectId);
      if (!project || pmNorm(project.workspace || WORKSPACE_ROOT) !== pmNorm(wctx.root)) throw new PmHttpError(404, 'not found');
      pm.tasks = pm.tasks.filter(t => t.id !== tid);
      // Scrub dangling deps referencing the deleted task (avoid orphaned references).
      for (const t of pm.tasks) {
        if (Array.isArray(t.deps) && t.deps.includes(tid)) t.deps = t.deps.filter(d => d !== tid);
      }
      return { ok: true };
    }), 200, 500);
    return;
  }

  // ===== Resource Management API (PMHR1, SPEC-project-management.md §14) ================
  // 人力資源：resources[] lives in the same pm.json (R1: workspace-shared pool, not per-project).
  // `name`/`role` are stored/returned as-is; the client MUST render via textContent, never innerHTML.

  // GET /api/pm/resources?includeArchived=0|1 — current workspace's pool (resolveWorkspace filter).
  if (pathname === '/api/pm/resources' && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const active = pmNorm(wctx.root);
    const includeArchived = parsedUrl.query.includeArchived === '1';
    const { resources } = readPm();
    let list = resources.filter(r => pmNorm(r.workspace || WORKSPACE_ROOT) === active);
    if (!includeArchived) list = list.filter(r => !r.archived);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(list));
    return;
  }

  // POST /api/pm/resources — create. body {name, role?, color?, weeklyHours?}
  if (pathname === '/api/pm/resources' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const data = JSON.parse(body || '{}');
        const name = String(data.name || '').trim();
        if (!name) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'name required' })); return; }
        const weeklyHours = typeof data.weeklyHours === 'number' && data.weeklyHours > 0 ? data.weeklyHours : 40;
        const wctx = resolveWorkspace(req);
        const now = new Date().toISOString();
        const resource = {
          id: pmStore.genResourceId(),
          name,
          role: data.role ? String(data.role) : '',
          color: data.color ? String(data.color) : null,
          weeklyHours,
          // PMWD: 個人休假日（週末以外的不上班日：排休/調休/特休）。正規化後才落檔。
          daysOff: pmStore.normalizeDaysOff(data.daysOff),
          workspace: wctx.root,
          archived: false,
          createdAt: now,
          updatedAt: now,
        };
        pmSend(res, updatePm(pm => { pm.resources.push(resource); return resource; }), 201);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // PUT /api/pm/resources/:id — update name/role/color/weeklyHours/archived
  // DELETE /api/pm/resources/:id — delete, and clear assigneeId on all tasks referencing it (R… no
  // cascade to tasks themselves, same "scrub the reference, keep the task" convention as task deps).
  const pmResourceIdMatch = pathname.match(/^\/api\/pm\/resources\/([^/]+)$/);
  if (pmResourceIdMatch && req.method === 'PUT') {
    const rid = pmResourceIdMatch[1];
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const patch = JSON.parse(body || '{}');
        const wctx = resolveWorkspace(req);
        pmSend(res, updatePm(pm => {
          const idx = pm.resources.findIndex(r => r.id === rid);
          if (idx === -1 || pmNorm(pm.resources[idx].workspace || WORKSPACE_ROOT) !== pmNorm(wctx.root)) throw new PmHttpError(404, 'not found');
          const resource = pm.resources[idx];
          const FIELDS = ['name', 'role', 'color', 'weeklyHours', 'archived'];
          for (const f of FIELDS) { if (f in patch) resource[f] = patch[f]; }
          if ('daysOff' in patch) resource.daysOff = pmStore.normalizeDaysOff(patch.daysOff); // PMWD
          resource.updatedAt = new Date().toISOString();
          pm.resources[idx] = resource;
          return resource;
        }), 200);
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  if (pmResourceIdMatch && req.method === 'DELETE') {
    const rid = pmResourceIdMatch[1];
    const wctx = resolveWorkspace(req);
    pmSend(res, updatePm(pm => {
      const resource = pm.resources.find(r => r.id === rid);
      if (!resource || pmNorm(resource.workspace || WORKSPACE_ROOT) !== pmNorm(wctx.root)) throw new PmHttpError(404, 'not found');
      pm.resources = pm.resources.filter(r => r.id !== rid);
      for (const t of pm.tasks) { if (t.assigneeId === rid) t.assigneeId = null; }
      return { ok: true };
    }), 200, 500);
    return;
  }

  // GET /api/pm/workload?from=&to=&scope=workspace|all — §14.4 weekly load per resource, aggregated
  // across ALL projects (R1's whole point: catch a person overloaded by two projects at once).
  if (pathname === '/api/pm/workload' && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const active = pmNorm(wctx.root);
    const qp = parsedUrl.query;
    const scope = qp.scope === 'all' ? 'all' : 'workspace';
    const from = qp.from ? String(qp.from) : null;
    const to = qp.to ? String(qp.to) : null;
    const pm = readPm();
    const resources = scope === 'all' ? pm.resources : pm.resources.filter(r => pmNorm(r.workspace || WORKSPACE_ROOT) === active);
    const resourceIds = new Set(resources.map(r => r.id));
    // PMHR3/§14.5-3: optional `projectIds=a,b` narrows the aggregation to a chosen set of projects —
    // the multi-project aligned view sums exactly the checked projects. Omitted = every project
    // (R1's default: cross-project overload is the whole point).
    const projectFilter = qp.projectIds ? new Set(String(qp.projectIds).split(',').map(s => s.trim()).filter(Boolean)) : null;
    const tasks = pm.tasks.filter(t => t.assigneeId && resourceIds.has(t.assigneeId) && (!projectFilter || projectFilter.has(t.projectId)));
    const result = pmStore.computeWorkload({ resources, tasks }, { from, to });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  // ===== Audio Topics API (AT1, SPEC-audio-topic.md §5) =================
  // Whisper initial_prompt, named + reusable + shared across all 4 audio entry points. Two-file
  // scope model (🌐 global-knowledge/audio-topics.json ∪ 📁 <workspace>/.harness/runtime/…), same
  // spirit as the skill global/workspace split — see portal/audio-topics.js.

  // GET /api/audio-topics — merged list (global ∪ current workspace) + the workspace's defaultTopicId.
  if (pathname === '/api/audio-topics' && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      topics: audioTopics.mergedList(HARNESS_HOME, wctx.root),
      defaultTopicId: audioTopics.getDefaultTopicId(wctx.root),
    }));
    return;
  }

  // POST /api/audio-topics/compile — compile-only preview (no save), for the management UI's
  // live token-usage bar. MUST be checked before the generic /:id routes below.
  if (pathname === '/api/audio-topics/compile' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const data = JSON.parse(body || '{}');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(audioTopics.compileTopic(data)));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // PUT /api/audio-topics/default — set the CURRENT workspace's default topic pointer (may point at
  // a global or a workspace topic id, or null to clear). Never touches the global file.
  if (pathname === '/api/audio-topics/default' && req.method === 'PUT') {
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const data = JSON.parse(body || '{}');
        const topicId = data.topicId || null;
        if (topicId && !audioTopics.resolveTopic(HARNESS_HOME, wctx.root, topicId)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'topic not found' }));
        }
        const w = audioTopics.readWorkspace(wctx.root);
        w.defaultTopicId = topicId;
        audioTopics.writeWorkspace(wctx.root, w);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, defaultTopicId: topicId }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // POST /api/audio-topics — create. body {name, scope:"global"|"workspace", lang, meetingType,
  // people[], terms[], topicLine, notes, prompt?}. `prompt` given → used as-is (still budget-checked);
  // otherwise compiled from the structured fields (guide skeleton). Always token-budget gated.
  if (pathname === '/api/audio-topics' && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const data = JSON.parse(body || '{}');
        const name = String(data.name || '').trim();
        if (!name) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'name required' })); }
        const scope = data.scope === 'global' ? 'global' : 'workspace';
        const lang = ['zh', 'en', 'auto'].includes(data.lang) ? data.lang : 'zh';
        const people = Array.isArray(data.people) ? data.people.map(String).filter(Boolean) : [];
        const terms = Array.isArray(data.terms) ? data.terms.map(String).filter(Boolean) : [];
        const topicLine = String(data.topicLine || '').trim();
        const notes = String(data.notes || '').trim();
        const meetingType = String(data.meetingType || '').trim();
        const manualPrompt = String(data.prompt || '').trim();
        const compiled = manualPrompt
          ? audioTopics.truncateRawToBudget(manualPrompt)
          : audioTopics.compileTopic({ lang, people, terms, topicLine, notes, meetingType });
        const now = new Date().toISOString();
        const topic = {
          id: audioTopics.genTopicId(), name, scope, lang, meetingType, people, terms, topicLine, notes,
          prompt: compiled.prompt,
          workspace: scope === 'workspace' ? wctx.root : null,
          updatedAt: now,
        };
        if (scope === 'global') {
          const g = audioTopics.readGlobal(HARNESS_HOME);
          g.topics.push(topic);
          audioTopics.writeGlobal(HARNESS_HOME, g);
        } else {
          const w = audioTopics.readWorkspace(wctx.root);
          w.topics.push(topic);
          audioTopics.writeWorkspace(wctx.root, w);
        }
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ topic, truncated: compiled.truncated || undefined }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // PUT /api/audio-topics/:id — update (recompiles unless a non-empty `prompt` is given directly).
  // `scope` in the patch moves the topic between the global and workspace files.
  // DELETE /api/audio-topics/:id — remove; clears the current workspace's defaultTopicId if it matched.
  const topicIdMatch = pathname.match(/^\/api\/audio-topics\/([^/]+)$/);
  if (topicIdMatch && req.method === 'PUT') {
    const tid = topicIdMatch[1];
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const patch = JSON.parse(body || '{}');
        const g = audioTopics.readGlobal(HARNESS_HOME);
        const w = audioTopics.readWorkspace(wctx.root);
        let scope = null, idx = -1, topic = null;
        idx = g.topics.findIndex(t => t.id === tid);
        if (idx !== -1) { scope = 'global'; topic = g.topics[idx]; }
        else {
          idx = w.topics.findIndex(t => t.id === tid);
          if (idx !== -1) { scope = 'workspace'; topic = w.topics[idx]; }
        }
        if (!topic) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'not found' })); }

        const FIELDS = ['name', 'lang', 'meetingType', 'people', 'terms', 'topicLine', 'notes'];
        for (const f of FIELDS) { if (f in patch) topic[f] = patch[f]; }
        const manualPrompt = String(patch.prompt || '').trim();
        const compiled = manualPrompt ? audioTopics.truncateRawToBudget(manualPrompt) : audioTopics.compileTopic(topic);
        topic.prompt = compiled.prompt;
        topic.updatedAt = new Date().toISOString();

        const newScope = (patch.scope === 'global' || patch.scope === 'workspace') ? patch.scope : scope;
        if (scope === 'global') g.topics.splice(idx, 1); else w.topics.splice(idx, 1);
        topic.scope = newScope;
        topic.workspace = newScope === 'workspace' ? wctx.root : null;
        if (newScope === 'global') g.topics.push(topic); else w.topics.push(topic);

        audioTopics.writeGlobal(HARNESS_HOME, g);
        audioTopics.writeWorkspace(wctx.root, w);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ topic, truncated: compiled.truncated || undefined }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }
  if (topicIdMatch && req.method === 'DELETE') {
    const tid = topicIdMatch[1];
    const wctx = resolveWorkspace(req);
    const g = audioTopics.readGlobal(HARNESS_HOME);
    const w = audioTopics.readWorkspace(wctx.root);
    let ok = false;
    const gi = g.topics.findIndex(t => t.id === tid);
    if (gi !== -1) { g.topics.splice(gi, 1); audioTopics.writeGlobal(HARNESS_HOME, g); ok = true; }
    else {
      const wi = w.topics.findIndex(t => t.id === tid);
      if (wi !== -1) { w.topics.splice(wi, 1); ok = true; }
    }
    if (ok) {
      if (w.defaultTopicId === tid) w.defaultTopicId = null;
      audioTopics.writeWorkspace(wctx.root, w);
    }
    res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok }));
    return;
  }

  // ===== Scheduler API =================================================

  // CBGV-1（SPEC-chat-background-task.md §3.6.2）：判斷「這筆排程只該在對話裡可見，不該出現在
  // 排程清單」。週期性（cron）排程永遠留在清單——它是指揮官主動要管的真排程，不論帶不帶 chat
  // origin／chatTask；非 cron（once / interval / manual 或任何其他型別）只要帶 chatTask:true
  // （§CBG 的 /api/chat/delegate）或帶 chat origin（CBGO 另建排程再觸發那條路）就視為對話衍生的
  // 一次性任務，從清單濾掉。供 GET /api/schedules 與日後任何讀取排程清單的面共用，不要散落 inline
  // 條件（CBGV-5：worktable/views/schedule.js、Telegram /schedules 等走同一個 GET，天然套用）。
  function isChatOnlySchedule(s) {
    if (!s) return false;
    if (s.trigger && s.trigger.type === 'cron') return false;
    if (s.chatTask === true) return true;
    return !!(s.origin && s.origin.kind === 'chat' && s.origin.sessionId);
  }

  // GET /api/schedules — list schedules for the ACTIVE workspace only (workspace isolation).
  // (SCHED-DEPLOY validation helpers `validatePostRunPatch`/`postRunConflicts` live at module
  // scope below the request router — see their definitions there.)
  // Each schedule carries a `workspace`; a null one = legacy/untagged → runs in WORKSPACE_ROOT
  // (see the runner default), so it belongs to the harness home for display too. Normalise paths
  // (collapse doubled separators, lowercase) before comparing.
  if (pathname === '/api/schedules' && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const norm = p => { try { return path.resolve(String(p || '')).toLowerCase(); } catch (e) { return ''; } };
    // IDX-SCH（SPEC-list-index.md §9.2）：改讀「該工作區的排程清單目錄」——預設只回現役，?archived=1 才讀歸檔；
    // 不再整份解析 7.75MB 的 schedules.json，也不再回傳指示全文（task.prompt 改成 taskKind＋前 120 字 taskPreview，
    // 要全文用 GET /api/schedules/:id）。回應標頭 X-Archived-Count＝該工作區歸檔筆數（前端「歷史」摺疊列用）；
    // 目錄壞了／不存在 → 自動走保底（非同步讀主檔、同樣欄位形狀）並加 X-Index-Fallback: 1。
    // 工作區隔離：目錄本身就是一個工作區一份（比對鍵＝path.resolve()+小寫，null workspace＝harness home）。
    const wantArchived = /(?:^|&)archived=(?:1|true)(?:&|$)/.test(String(req.url || '').split('?')[1] || '');
    schedulerManager.listSchedulesForWorkspace(wctx.root, wantArchived).then(idxRes => {
      const list = idxRes.items
        // CBGV-1（SPEC-chat-background-task.md §3.6.2，指揮官 2026-10-01 推翻 §3.6 修法第 1 點）：
        // 凡是「對話中為了把工作做掉而建立的一次性排程」一律從排程清單濾掉，不限於 chatTask:true
        // 這一條路（§CBG 的 /api/chat/delegate）。指揮官主動要的「週期性（cron）定時任務」永遠留著
        // ——判準見 isChatOnlySchedule()。
        .filter(s => !isChatOnlySchedule(s))
        .map(s => {  // SCHED-14: 附帶目前執行中的 run（開始時間 + 自動/手動）供清單顯示「執行中」（IDX-RUN：讀記憶體）
          const r = s.archived ? null : schedulerManager.getRunningRun(s.id);
          return Object.assign({}, s, { running: r ? { runId: r.id, startedAt: r.startedAt, trigger: r.trigger || 'auto' } : null });
        });
      const hdr = { 'Content-Type': 'application/json', 'X-Archived-Count': String(idxRes.archivedCount) };
      if (idxRes.fallback) hdr['X-Index-Fallback'] = '1';
      res.writeHead(200, hdr);
      res.end(JSON.stringify(list));
    }).catch(err => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err && err.message || err) }));
    });
    return;
  }

  // GET /api/schedules/deploy-targets — SCHED-DEPLOY-NEXT §4.8: the「部署成功後接續」dropdown may
  // point ACROSS workspaces, so it lists every schedule — but deliberately only {id,name,workspace
  // label,enabled,archived}: no task text, no runs, no notifications (the workspace-isolation rule
  // for schedule READ surfaces still holds for everything that carries content).
  if (pathname === '/api/schedules/deploy-targets' && req.method === 'GET') {
    let reg = null; try { reg = loadRegistry(); } catch (e) {}
    const norm = p => { try { return path.resolve(String(p || '')).toLowerCase(); } catch (e) { return ''; } };
    const labelOf = ws => {
      const r = norm(ws || WORKSPACE_ROOT);
      const hit = reg && (reg.projects || []).find(p => norm(p.root) === r);
      if (hit && hit.name) return hit.name;
      if (r === norm(HARNESS_HOME)) return 'Harness';
      return path.basename(ws || WORKSPACE_ROOT);
    };
    // IDX-SCH：改讀各工作區的現役排程目錄（不整份解析主檔）；目錄尚未暖機／任一份不可讀 → 保底走主檔。
    // 只回現役：前端下拉本來就濾掉已歸檔（views/schedule.js），歸檔的排程不再列入。
    schedulerManager.listActiveSchedulesAllWorkspaces().then(async idxList => {
      const src = idxList || await schedulerManager.loadSchedulesAsync();
      const list = src
        .filter(s => !isChatOnlySchedule(s))
        .map(s => ({ id: s.id, name: s.name, workspace: labelOf(s.workspace), enabled: !!s.enabled, archived: !!s.archived }));
      const hdr = { 'Content-Type': 'application/json' };
      if (!idxList) hdr['X-Index-Fallback'] = '1';
      res.writeHead(200, hdr);
      res.end(JSON.stringify(list));
    }).catch(err => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(err && err.message || err) }));
    });
    return;
  }

  // POST /api/schedules — create
  if (pathname === '/api/schedules' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const data = JSON.parse(body || '{}');
        // SCHED-DEPLOY Z1: validate postRun shape + D2 invariant BEFORE createSchedule writes anything.
        const pv = validatePostRunPatch(data);
        if (!pv.ok) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: pv.error })); return; }
        if (postRunConflicts(data, null)) {
          res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: POSTRUN_CONFLICT_MSG })); return;
        }
        // Tag the schedule with the active workspace (from X-Workspace) so it stays isolated to it.
        // （保留原文，§3.7 的 resolveTaskWorkspace 才能在錯誤訊息裡如實回報收到什麼；正規化在下面做。）
        if (!data.workspace) { try { data.workspace = requestedWorkspaceRaw(req) || resolveWorkspace(req).root; } catch (e) {} }
        // CBGO-2 (SPEC-chat-background-task.md §3.6): accept an optional chat origin so a schedule
        // built IN a conversation (not via /api/chat/delegate) still knows which session to report
        // back to. chatTask is deliberately left untouched here — this schedule still shows up in
        // the schedule list (決策①), only §CBG's chatTask:true ones are filtered out there.
        // Validate the shape ourselves; anything that isn't a well-formed chat origin is silently
        // dropped — must never block creation (指揮官可能漏帶，或帶的是別種 origin).
        const chatOrigin = !!(data.origin && typeof data.origin === 'object' && data.origin.kind === 'chat' && data.origin.sessionId);
        // §3.7：帶 chat origin → sessionId 反查到的工作區覆蓋 data.workspace；一律 path.resolve() 正規化；
        // 最後決定的工作區資料夾不存在 → 400，不建立排程（不再「成功」掛到幽靈工作區）。
        const wsPick = resolveTaskWorkspace(data.workspace, chatOrigin ? data.origin.sessionId : null);
        if (!wsPick.ok) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: wsPick.error })); return; }
        data.workspace = wsPick.root;
        if (chatOrigin) {
          let ow = wsPick.root;   // 查到 session → 就是它；查不到 → origin 自帶的若真存在才沿用
          if (wsPick.source !== 'session' && data.origin.workspace) {
            try { const r = path.resolve(String(data.origin.workspace)); if (isUsableWorkspaceDir(r)) ow = r; } catch (e) {}
          }
          data.origin = { kind: 'chat', sessionId: String(data.origin.sessionId), workspace: ow };
        } else {
          delete data.origin;
        }
        const s = schedulerManager.createSchedule(data);
        broadcastScheduleChange({ reason: 'schedule-created', scheduleId: s.id, workspace: s.workspace });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(s));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // POST /api/schedules/:id/run — manual trigger
  const schedRunMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/run$/);
  if (schedRunMatch && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      // TGC10-01: optional origin ({channel,chatId,sessionId}) so the completion notification can
      // be routed back to the conversation that triggered it, instead of always broadcasting.
      // Absent/unparseable body → origin undefined → behavior identical to before this change.
      let origin;
      try {
        const data = body ? JSON.parse(body) : {};
        if (data && data.origin && typeof data.origin === 'object') origin = data.origin;
      } catch (e) { /* ignore malformed body — origin stays undefined, same as no body */ }
      // CBGO-3 (SPEC-chat-background-task.md §3.6): if this trigger carries a chat origin and the
      // schedule itself doesn't have one yet, backfill it onto the SCHEDULE (not just this run) —
      // covers "先建、之後才知道 sessionId" / "建的時候忘了帶". This is separate from the run-level
      // `origin` above (TGC10-01/02, Telegram {channel,chatId,sessionId} delivery routing) — distinct
      // shape ({kind:'chat',...}), distinct purpose (CBG-4's deliverChatTaskResult reads
      // schedule.origin, not run.origin), so existing Telegram manual-trigger behavior is untouched.
      if (origin && origin.kind === 'chat' && origin.sessionId) {
        const sBefore = schedulerManager.getSchedule(schedRunMatch[1]);
        if (sBefore) {
          // §3.7：sessionId 反查工作區。只在「排程本身工作區已不存在（幽靈）」或「它是對話衍生的一次性
          // 排程」時才改寫 schedule.workspace——指揮官的週期排程（cron）工作區若存在就不動。
          const found = findWorkspaceBySessionId(origin.sessionId, sBefore.workspace || null);
          const curWs = sBefore.workspace ? path.resolve(String(sBefore.workspace)) : null;
          const curOk = curWs ? isUsableWorkspaceDir(curWs) : true;
          const chatOnlyish = !(sBefore.trigger && sBefore.trigger.type === 'cron');
          const patch = {};
          if (found && (!curOk || chatOnlyish) && (!curWs || curWs.toLowerCase() !== found.toLowerCase())) patch.workspace = found;
          else if (curWs && curWs !== sBefore.workspace) patch.workspace = curWs;   // 斜線正規化
          if (!(sBefore.origin && sBefore.origin.kind === 'chat' && sBefore.origin.sessionId)) {
            let ow = found || patch.workspace || curWs || null;
            if (!found && origin.workspace) {
              try { const r = path.resolve(String(origin.workspace)); if (isUsableWorkspaceDir(r)) ow = r; } catch (e) {}
            }
            patch.origin = { kind: 'chat', sessionId: String(origin.sessionId), workspace: ow };
          } else if (found && sBefore.origin.workspace && path.resolve(String(sBefore.origin.workspace)).toLowerCase() !== found.toLowerCase()
                     && String(sBefore.origin.sessionId) === String(origin.sessionId)) {
            patch.origin = Object.assign({}, sBefore.origin, { workspace: found });   // 修正幽靈 origin.workspace
          }
          if (Object.keys(patch).length) schedulerManager.updateSchedule(schedRunMatch[1], patch);
        }
      }
      // §3.7 保險：最後要跑的工作區資料夾不存在 → 400，不觸發（null ＝ harness home，照舊放行）。
      {
        const sNow = schedulerManager.getSchedule(schedRunMatch[1]);
        if (sNow && sNow.workspace) {
          const w = path.resolve(String(sNow.workspace));
          if (!isUsableWorkspaceDir(w)) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: '找不到這筆排程的工作區資料夾：「' + sNow.workspace + '」（解析後為 ' + w + '）。'
              + '可能是建立時路徑的反斜線被吃掉了；請修正排程的工作區，或觸發時帶正確的 sessionId 讓平台自動判定。本次未觸發。' }));
            return;
          }
        }
      }
      const result = schedulerManager.triggerNow(schedRunMatch[1], origin);
      if (!result) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
      if (result.ok === false) {  // SCHED-15: already-running → 409, don't double-fire
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
        return;
      }
      const triggeredSched = schedulerManager.getSchedule(schedRunMatch[1]);
      broadcastScheduleChange({ reason: 'manual-run', scheduleId: schedRunMatch[1], workspace: triggeredSched && triggeredSched.workspace });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    });
    return;
  }

  // POST /api/schedules/:id/abort — SCH-STOP: 中止該排程「目前正在跑」的 run。
  // 語意＝叫停，不是還原：已寫入的檔案/已上線的程式/已過帳的資料不會退回。
  const schedAbortMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/abort$/);
  if (schedAbortMatch && req.method === 'POST') {
    const scheduleId = schedAbortMatch[1];
    const schedule = schedulerManager.getSchedule(scheduleId);
    if (!schedule) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'not found' })); return; }
    // 工作區隔離（§5 鐵則）：只准中止「當前工作區」看得到的排程，避免跨工作區誤停別人的任務。
    const norm = p => { try { return path.resolve(String(p || '')).toLowerCase(); } catch (e) { return ''; } };
    const active = norm(resolveWorkspace(req).root);
    const owner  = norm(schedule.workspace || WORKSPACE_ROOT);
    if (active !== owner) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'forbidden-workspace' }));
      return;
    }
    const run = schedulerManager.getRunningRun(scheduleId);
    if (!run) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not-running' }));
      return;
    }
    let aborted = !!(run.jobId && abortJob(run.jobId));
    if (!aborted) {
      // SCH-STOP: 退一步——用 scheduleId／runId 在 jobs 裡找還在跑、屬於這個排程的 job。
      for (const [jid, j] of jobs) {
        const si = j && j.schedInfo;
        if (si && si.scheduleId === scheduleId && (!si.runId || si.runId === run.id) && j.status === 'running' && abortJob(jid)) { aborted = true; break; }
      }
    }
    if (!aborted) {
      // 真的找不到程序，但紀錄還標 running（例如 server 重啟留下的孤兒）：直接標成已中止，別讓指揮官卡住。
      schedulerManager.updateRun(scheduleId, run.id, {
        status: 'aborted', finishedAt: new Date().toISOString(),
        delivery: { summary: '🛑 找不到執行程序，已直接標記中止（已產生的變更不會自動還原）' },
      });
      broadcastScheduleChange({ reason: 'abort-orphan', scheduleId, runId: run.id, workspace: schedule.workspace });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, runId: run.id, orphan: true }));
      return;
    }
    broadcastScheduleChange({ reason: 'abort-requested', scheduleId, runId: run.id, workspace: schedule.workspace });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, runId: run.id }));
    return;
  }

  // GET /api/schedules/stream — SSE: 排程資料變動輕量通知（SLV）。前端收到後自己重抓
  // /api/schedules /api/activities，這裡不推整包資料。必須放在 schedIdMatch（/api/schedules/:id）
  // 之前，否則 'stream' 會被那條正則當成排程 id 吃掉。
  if (pathname === '/api/schedules/stream' && req.method === 'GET') {
    const wctx = resolveWorkspace(req); // EventSource 帶不了自訂標頭，靠 ?workspace= query（resolveWorkspace 已支援）
    const client = { res, workspace: _normScheduleWorkspace(wctx.root) };
    res.writeHead(200, {
      'Content-Type':  'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection':    'keep-alive',
    });
    res.write(': connected\n\n');
    scheduleSSEClients.add(client);
    const heartbeat = setInterval(() => {
      try { res.write(': ping\n\n'); } catch (e) {}
    }, 25000);
    if (heartbeat.unref) heartbeat.unref();
    req.on('close', () => {
      clearInterval(heartbeat);
      scheduleSSEClients.delete(client);
    });
    return;
  }

  // GET /api/schedules/candidates — H5: all unreviewed memory candidates for current workspace
  if (pathname === '/api/schedules/candidates' && req.method === 'GET') {
    const wctxCand = resolveWorkspace(req);
    const candidates = schedulerManager.collectCandidates(wctxCand.root);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, candidates }));
    return;
  }

  // ── KD1: 知識精華收斂 API（spec: specs/SPEC-knowledge-distill.md）─────────────────────
  // 工作區隔離鐵則：三個端點一律 resolveWorkspace(req)，提案檔／候選都只作用於當前工作區。

  // POST /api/knowledge-distill/run — 背景跑 /knowledge-distill 技能產提案，立即回 jobId。
  // body: { model?: 'claude::opus', mode?: 'run'|'rethink', rowIds?: [] }
  if (pathname === '/api/knowledge-distill/run' && req.method === 'POST') {
    let kdBody = '';
    req.on('data', c => { kdBody += c; });
    req.on('end', () => {
      try {
        const wctxKD = resolveWorkspace(req);
        const payload = JSON.parse(kdBody || '{}');
        const model = typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : 'claude::opus';
        const mode  = payload.mode === 'rethink' ? 'rethink' : 'run';
        const rowIds = Array.isArray(payload.rowIds) ? payload.rowIds.map(String) : null;
        // Nothing to distill → don't burn a model call producing an empty proposal.
        if (mode === 'run') {
          const pending = schedulerManager.collectCandidates(wctxKD.root) || [];
          if (!pending.length) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: '目前沒有待審候選，不需要彙整', candidateCount: 0 }));
            return;
          }
        }
        const started = fireDistillJob(wctxKD, model, mode, rowIds);
        res.writeHead(started.ok ? 200 : 409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(Object.assign({ workspace: wctxKD.root, model, mode }, started)));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // GET /api/knowledge-distill/status — 本工作區彙整 job 的進度（前端輪詢用）
  if (pathname === '/api/knowledge-distill/status' && req.method === 'GET') {
    const wctxKS = resolveWorkspace(req);
    const job = getDistillJob(wctxKS);
    const proposal = readDistillProposal(wctxKS);
    let candidateCount = 0;
    try { candidateCount = (schedulerManager.collectCandidates(wctxKS.root) || []).length; } catch (e) {}
    const live = job ? jobs.get(job.jobId) : null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      workspace: wctxKS.root,
      running: !!(job && job.status === 'running'),
      job: job ? {
        jobId: job.jobId, mode: job.mode, model: job.model, status: job.status,
        startedAt: job.startedAt, finishedAt: job.finishedAt || null,
        elapsedMs: job.elapsedMs || (live ? Date.now() - live.startT : null),
        error: job.error || null, summary: job.summary || null,
        liveOutput: (live && live.liveOutput) ? String(live.liveOutput).slice(-2000) : null,
      } : null,
      candidateCount,
      hasProposal: !!proposal,
      generatedAt: proposal ? (proposal.generatedAt || null) : null,
    }));
    return;
  }

  // GET /api/knowledge-distill/proposal — 目前提案 + 完整性檢查（有無候選未登進任何列）
  if (pathname === '/api/knowledge-distill/proposal' && req.method === 'GET') {
    const wctxKP = resolveWorkspace(req);
    const proposal = readDistillProposal(wctxKP);
    if (!proposal) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, workspace: wctxKP.root, proposal: null, completeness: null, summary: null }));
      return;
    }
    // A proposal generated for ANOTHER workspace must never surface here (a stale file copied in,
    // or a path typed two different ways). Compare with the same resolve+lowercase normalisation
    // the scheduler uses.
    const normKP = p => { try { return path.resolve(String(p || '')).toLowerCase(); } catch (e) { return ''; } };
    if (proposal.workspace && normKP(proposal.workspace) !== normKP(wctxKP.root)) {
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: '提案檔的工作區與當前工作區不符', proposalWorkspace: proposal.workspace }));
      return;
    }
    const completeness = checkDistillCompleteness(wctxKP, proposal);
    const rows = Array.isArray(proposal.rows) ? proposal.rows : [];
    const clusters = Array.isArray(proposal.clusters) ? proposal.clusters : [];
    const conflictPairs = new Set();
    for (const r of rows) {
      for (const other of (Array.isArray(r.conflictsWith) ? r.conflictsWith : [])) {
        conflictPairs.add([String(r.id), String(other)].sort().join('|'));
      }
    }
    const countBy = v => rows.filter(r => r.verdict === v).length;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      workspace: wctxKP.root,
      proposal,
      completeness,
      summary: {
        clusters: clusters.length,
        rows: rows.length,
        keep: countBy('adopt') + countBy('merge') + countBy('partial'),
        drop: countBy('outdated') + countBy('wrong') + countBy('duplicate'),
        conflictPairs: conflictPairs.size,
        housekeeping: Array.isArray(proposal.housekeeping) ? proposal.housekeeping.length : 0,
        pending: rows.filter(r => !r.status || r.status === 'pending').length,
        model: proposal.model || null,
        generatedAt: proposal.generatedAt || null,
      },
    }));
    return;
  }

  // ── KD3: 往返討論（spec §3.2／D6）────────────────────────────────────────────────
  // POST /api/knowledge-distill/rethink — 指揮官對某幾列送出備註後，觸發 Hana 只對這幾列重新思考。
  // body: { rows: [{ id, note }], model? }
  // 這一步做兩件事：① 把備註寫進該列 thread、狀態轉 commented（純狀態轉換，不需要模型）；
  // ② 才交給 fireDistillJob(mode:'rethink') 讓技能真的重新想一次（見該函式與技能檔 §B）。
  if (pathname === '/api/knowledge-distill/rethink' && req.method === 'POST') {
    let rtBody = '';
    req.on('data', c => { rtBody += c; });
    req.on('end', () => {
      try {
        const wctxRT = resolveWorkspace(req);
        const payload = JSON.parse(rtBody || '{}');
        const model = typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : 'claude::sonnet';
        const reqRows = Array.isArray(payload.rows) ? payload.rows : [];
        if (!reqRows.length) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: '請指定要重新思考的列（rows）' }));
          return;
        }
        const proposal = readDistillProposal(wctxRT);
        if (!proposal) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: '目前沒有進行中的提案' }));
          return;
        }
        const normRT = p => { try { return path.resolve(String(p || '')).toLowerCase(); } catch (e) { return ''; } };
        if (proposal.workspace && normRT(proposal.workspace) !== normRT(wctxRT.root)) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: '提案檔的工作區與當前工作區不符' }));
          return;
        }
        const rows = Array.isArray(proposal.rows) ? proposal.rows : [];
        const rowIds = [];
        const skipped = [];
        const nowIso = new Date().toISOString();
        for (const item of reqRows) {
          const id = String((item && item.id) || '').trim();
          const note = String((item && item.note) || '').trim();
          const row = rows.find(r => String(r.id) === id);
          if (!id || !note || !row) { skipped.push(id || '(missing id)'); continue; }
          if (!Array.isArray(row.thread)) row.thread = [];
          row.thread.push({ by: 'commander', at: nowIso, text: note });
          row.status = 'commented';
          rowIds.push(id);
        }
        if (!rowIds.length) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: '沒有有效的列可送出（缺 id 或備註內容）', skipped }));
          return;
        }
        writeDistillProposal(wctxRT, proposal);
        const started = fireDistillJob(wctxRT, model, 'rethink', rowIds);
        res.writeHead(started.ok ? 200 : 409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(Object.assign({ workspace: wctxRT.root, model, mode: 'rethink', rowIds, skipped }, started)));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // ── KD4: 套用與逐候選清空（spec §3.3／§5）───────────────────────────────────────
  // POST /api/knowledge-distill/apply
  // body: { decisions?: {rowId: 'accepted'|'rejected'}, housekeeping?: [idx,...] }
  // 「接受／拒絕」目前只存在 KD2 頁面本地狀態（kdRowState）——commented/disputed/agreed 才會
  // 真的寫回 proposal.json（KD3 的 rethink）。apply 收到 decisions 後先把它套進對應列的 status，
  // 再依 spec §3.2 表格決定要不要寫入記憶檔。housekeeping 用 index 指定（該陣列本身無穩定 id）。
  //
  // 設計取捨（與 spec §5／TASK.md KD4-4 字面「只移除已定案列」略有不同，此處誠實記下）：
  // 沒有把已定案列從 proposal.rows 陣列刪掉，只改 status 為 applied/rejected 並保留在原地——
  // 若真的刪掉陣列元素，candidateLedger 裡引用同一候選、但還沒全部定案的其餘 rowIds 會變成
  // 「指向不存在的列」，讓既有 checkDistillCompleteness()（GET /proposal 每次都會跑）的
  // danglingRowIds 檢查誤判提案不完整、鎖住其餘列的套用鈕——反而破壞現有防呆。改成「留列、
  // 標狀態」後：① thread 完整討論紀錄可回溯；② 待審視野一樣會清空（accepted/agreed/rejected
  // /applied 都不算「待審」）；③ 全部列都定案時整份 proposal.json 照樣刪除，效果等價。
  if (pathname === '/api/knowledge-distill/apply' && req.method === 'POST') {
    let apBody = '';
    req.on('data', c => { apBody += c; });
    req.on('end', () => {
      try {
        const wctxAP = resolveWorkspace(req);
        const payload = JSON.parse(apBody || '{}');
        const decisions = (payload.decisions && typeof payload.decisions === 'object') ? payload.decisions : {};
        const hkSelected = new Set((Array.isArray(payload.housekeeping) ? payload.housekeeping : []).map(String));

        const proposal = readDistillProposal(wctxAP);
        if (!proposal) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: '目前沒有進行中的提案' }));
          return;
        }
        const normAP = p => { try { return path.resolve(String(p || '')).toLowerCase(); } catch (e) { return ''; } };
        if (proposal.workspace && normAP(proposal.workspace) !== normAP(wctxAP.root)) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: '提案檔的工作區與當前工作區不符' }));
          return;
        }

        // KD4-1：先快照四個記憶檔（不論這次是否真的有東西要寫）——出事能還原。
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        const snapDir = path.join(distillDir(wctxAP), 'snapshots', ts);
        try {
          fs.mkdirSync(snapDir, { recursive: true });
          for (const name of Object.keys(MEMORY_SPECS)) {
            fs.writeFileSync(path.join(snapDir, name + '.md'), readMemoryFile(name, wctxAP.knowledgeDir), 'utf8');
          }
        } catch (e) { console.error('[Distill] snapshot failed:', e.message); }

        const DECIDED = new Set(['accepted', 'agreed', 'rejected', 'applied']);
        const rows = Array.isArray(proposal.rows) ? proposal.rows : [];
        const ops = [];
        const bucketCounts = {};
        const nowIso = new Date().toISOString();

        // KD4-2：組 ops（accepted 用 op.new；agreed 用 thread 最後一則 hana/agree 的 newText），
        // 一次交給既有 applyMemoryOps；已 applied/rejected 的列不可重複處理。
        for (const r of rows) {
          if (r.status === 'applied' || r.status === 'rejected') continue;
          const incoming = decisions[String(r.id)];
          const effective = (incoming === 'accepted' || incoming === 'rejected') ? incoming : r.status;
          if (effective === 'rejected') { r.status = 'rejected'; continue; }
          if (effective !== 'accepted' && effective !== 'agreed') continue; // pending/commented/disputed：本次不處理

          const op = r.op || {};
          let finalText = op.new;
          if (effective === 'agreed') {
            const thread = Array.isArray(r.thread) ? r.thread : [];
            const lastAgree = [...thread].reverse().find(t => t.by === 'hana' && t.outcome === 'agree');
            if (lastAgree && lastAgree.newText) finalText = lastAgree.newText;
          }
          const bucket = String(r.bucket || 'MEMORY').toUpperCase();
          if (op.action === 'add' || op.action === 'replace' || op.action === 'remove') {
            // applyMemoryOps 的 add 動作讀 op.text（不是 op.new）；replace/remove 讀 op.old/op.new。
            // 兩個欄位都給，符合它實際吃的形狀，不必分岔寫兩份 push。
            ops.push({ file: bucket, action: op.action, old: op.old, new: finalText, text: finalText });
            bucketCounts[bucket] = (bucketCounts[bucket] || 0) + 1;
          }
          r.status = 'applied';
        }

        // housekeeping（spec D2）：只套用指揮官在頁面上勾選的項目，預設不勾就完全不動。
        const hk = Array.isArray(proposal.housekeeping) ? proposal.housekeeping : [];
        const hkAppliedIdx = [];
        hk.forEach((h, idx) => {
          if (!hkSelected.has(String(idx))) return;
          const hop = h.op || {};
          const bucket = String(h.bucket || 'MEMORY').toUpperCase();
          if (hop.action === 'add' || hop.action === 'replace' || hop.action === 'remove') {
            ops.push({ file: bucket, action: hop.action, old: hop.old, new: hop.new, text: hop.new });
            bucketCounts[bucket] = (bucketCounts[bucket] || 0) + 1;
          }
          hkAppliedIdx.push(idx);
        });
        if (hkAppliedIdx.length) proposal.housekeeping = hk.filter((h, idx) => !hkAppliedIdx.includes(idx));

        const memorySummary = ops.length ? applyMemoryOps({ ops }, wctxAP.knowledgeDir) : [];
        const capWarnings = memorySummary.filter(s => s.startsWith('⚠️'));

        // KD4-3：依 candidateLedger 結算候選——只有所有衍生列都已定案才 reviewed:true。
        const ledger = Array.isArray(proposal.candidateLedger) ? proposal.candidateLedger : [];
        const rowStatusOf = id => { const row = rows.find(x => String(x.id) === String(id)); return row ? row.status : null; };
        let settledCount = 0;
        const inProgress = [];
        for (const entry of ledger) {
          const rowIds = Array.isArray(entry.rowIds) ? entry.rowIds : [];
          const decidedRowIds = rowIds.filter(id => DECIDED.has(rowStatusOf(id)));
          entry.decidedCount = decidedRowIds.length;
          entry.totalCount = rowIds.length;
          if (rowIds.length && decidedRowIds.length === rowIds.length) {
            entry.settled = true;
            settledCount++;
            try {
              const existing = schedulerManager.getMemoryCandidate(entry.scheduleId, entry.runId) || {};
              schedulerManager.saveMemoryCandidate(entry.scheduleId, entry.runId, Object.assign({}, existing, {
                reviewed: true, reviewedAt: nowIso, viaDistill: true,
              }));
            } catch (e) { console.error('[Distill] mark candidate reviewed failed:', e.message); }
          } else {
            entry.settled = false;
            inProgress.push({ scheduleId: entry.scheduleId, runId: entry.runId, decided: decidedRowIds.length, total: rowIds.length });
          }
        }
        // 已全部結案的候選從帳本移除（候選本身已因 reviewed:true 從 collectCandidates 消失，
        // 帳本留著只是佔位）；未結案的留著，附 decidedCount/totalCount 供頁面顯示「處理中 x/y」。
        proposal.candidateLedger = ledger.filter(e => !e.settled);

        // KD4-4：提案檔生命週期。「全部定案」＝ rows 裡沒有還停在 pending/commented/disputed 的列
        // （見檔頭註解：此處保留列本體、只改狀態，故用「是否還有未定案列」判斷，而非陣列長度）。
        const stillOpen = rows.some(r => !DECIDED.has(r.status));
        let deleted = false;
        if (!stillOpen) {
          try { fs.unlinkSync(distillProposalPath(wctxAP)); } catch (e) {}
          deleted = true;
        } else {
          writeDistillProposal(wctxAP, proposal);
        }

        // KD4-5：回傳寫入摘要。
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          ok: true,
          workspace: wctxAP.root,
          written: bucketCounts,
          capWarnings,
          settledCandidates: settledCount,
          stillInProgress: inProgress,
          proposalDeleted: deleted,
          snapshotDir: snapDir,
        }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // POST /api/schedules/:id/runs/:runId/candidate/review — H5: adopt or discard a candidate
  const candReviewMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/runs\/([^/]+)\/candidate\/review$/);
  if (candReviewMatch && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const { id: candSchedId, runId: candRunId } = { id: candReviewMatch[1], runId: candReviewMatch[2] };
        const sched = schedulerManager.getSchedule(candSchedId);
        if (!sched) { res.writeHead(404); res.end(JSON.stringify({ ok: false, error: 'schedule not found' })); return; }
        const wctxRev = resolveWorkspace(req);
        const normRev = p => { try { return path.resolve(String(p || '')).toLowerCase(); } catch (e) { return ''; } };
        if (normRev(sched.workspace || WORKSPACE_ROOT) !== normRev(wctxRev.root)) {
          res.writeHead(403); res.end(JSON.stringify({ ok: false, error: 'workspace mismatch' })); return;
        }
        const candidate = schedulerManager.getMemoryCandidate(candSchedId, candRunId);
        if (!candidate) { res.writeHead(404); res.end(JSON.stringify({ ok: false, error: 'no candidate' })); return; }
        const payload = JSON.parse(body || '{}');
        const accepted = payload.accepted === true;
        const bucket   = (payload.bucket || candidate.bucket || 'MEMORY').toUpperCase();
        let memorySummary = [];
        if (accepted && candidate.insight) {
          memorySummary = applyMemoryOps({ ops: [{ file: bucket, action: 'add', text: candidate.insight }] }, wctxRev.knowledgeDir);
        }
        schedulerManager.saveMemoryCandidate(candSchedId, candRunId, Object.assign({}, candidate, {
          reviewed: true, accepted, reviewedAt: new Date().toISOString(), finalBucket: accepted ? bucket : null,
        }));
        schedulerManager.updateRun(candSchedId, candRunId, { valueReviewed: true });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, accepted, memorySummary }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // GET /api/schedules/:id/runs — run history (H2-03: workspace isolation)
  // DELETE /api/schedules/:id/runs/transcripts — batch-clear transcripts (H3-02)
  const schedClearMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/runs\/transcripts$/);
  if (schedClearMatch && req.method === 'DELETE') {
    const sid = schedClearMatch[1];
    const sched = schedulerManager.loadSchedules().find(s => s.id === sid);
    if (!sched) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
    const wctxC = resolveWorkspace(req);
    const normC = p => { try { return path.resolve(String(p || '')).toLowerCase(); } catch (e) { return ''; } };
    if (normC(sched.workspace || WORKSPACE_ROOT) !== normC(wctxC.root)) {
      res.writeHead(403); res.end(JSON.stringify({ error: 'forbidden' })); return;
    }
    const qpC = parsedUrl.query;
    const clearAll = qpC.all === 'true';
    const olderDays = qpC.olderThanDays ? parseInt(qpC.olderThanDays, 10) : null;
    if (!clearAll && !(olderDays > 0)) {
      res.writeHead(400); res.end(JSON.stringify({ error: 'specify all=true or olderThanDays=N' })); return;
    }
    const cutoff = (olderDays > 0) ? new Date(Date.now() - olderDays * 86400000).toISOString() : null;
    const allRuns = schedulerManager.getRuns(sid, 10000);
    let cleared = 0;
    for (const run of allRuns) {
      if (run.transcriptCleared) continue;
      if (!clearAll && cutoff && (run.startedAt || '') >= cutoff) continue; // keep recent
      // Delete chat_sched_<runId>.json
      const sessPath = path.join(wctxC.chatHistoryDir, `chat_sched_${run.id}.json`);
      try { if (fs.existsSync(sessPath)) fs.unlinkSync(sessPath); } catch (e) {}
      chatIndex.syncRemove(wctxC.chatHistoryDir, 'sched_' + run.id);   // IDX-CHAT
      // Delete transcript artifacts; keep other artifact kinds
      const runDir = path.join(schedulerManager.runsDir, sid, run.id);
      const keptIds = [];
      if (fs.existsSync(runDir)) {
        try {
          for (const f of fs.readdirSync(runDir).filter(f => f.startsWith('art_') && f.endsWith('.json'))) {
            try {
              const art = JSON.parse(fs.readFileSync(path.join(runDir, f), 'utf8'));
              if (art.kind === 'transcript') { fs.unlinkSync(path.join(runDir, f)); }
              else { keptIds.push(art.id); }
            } catch (e) {}
          }
        } catch (e) {}
      }
      schedulerManager.updateRun(sid, run.id, { transcriptCleared: true, artifactIds: keptIds });
      cleared++;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, cleared }));
    return;
  }

  const schedRunsMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/runs$/);
  if (schedRunsMatch && req.method === 'GET') {
    const sid = schedRunsMatch[1];
    const sched = schedulerManager.loadSchedules().find(s => s.id === sid);
    if (!sched) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
    const wctxR = resolveWorkspace(req);
    const normR = p => { try { return path.resolve(String(p || '')).toLowerCase(); } catch (e) { return ''; } };
    if (normR(sched.workspace || WORKSPACE_ROOT) !== normR(wctxR.root)) {
      res.writeHead(403); res.end(JSON.stringify({ error: 'forbidden' })); return;
    }
    const runs = schedulerManager.getRuns(sid);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(runs));
    return;
  }

  // PUT /api/schedules/:id — update
  // DELETE /api/schedules/:id — delete
  const schedIdMatch = pathname.match(/^\/api\/schedules\/([^/]+)$/);
  if (schedIdMatch) {
    const sid = schedIdMatch[1];
    if (req.method === 'PUT') {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        try {
          const patch = JSON.parse(body || '{}');
          // H7: whitelist delivery sinks; strip unknowns, default to ['web','telegram']
          if ('delivery' in patch) {
            const VALID = ['web', 'telegram'];
            const d = Array.isArray(patch.delivery) ? [...new Set(patch.delivery.filter(s => VALID.includes(s)))] : null;
            patch.delivery = (d && d.length) ? d : ['web', 'telegram'];
          }
          // SCHED-DEPLOY Z1: validate postRun shape + D2 invariant against the FINAL state (patch
          // merged over what's already on disk) BEFORE any write happens.
          const existingSched = schedulerManager.getSchedule(sid);
          if (!existingSched) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
          const pv = validatePostRunPatch(patch, { selfId: sid, existing: existingSched });
          if (!pv.ok) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: pv.error })); return; }
          if (postRunConflicts(patch, existingSched)) {
            res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: POSTRUN_CONFLICT_MSG })); return;
          }
          const updated = schedulerManager.updateSchedule(sid, patch);
          if (!updated) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
          broadcastScheduleChange({ reason: 'schedule-updated', scheduleId: sid, workspace: updated.workspace });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(updated));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        }
      });
      return;
    }
    if (req.method === 'DELETE') {
      const beforeDel = schedulerManager.getSchedule(sid); // 刪前先留一份 workspace，刪完就查不到了
      const ok = schedulerManager.deleteSchedule(sid);
      if (ok) broadcastScheduleChange({ reason: 'schedule-deleted', scheduleId: sid, workspace: beforeDel && beforeDel.workspace });
      res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok }));
      return;
    }
    if (req.method === 'GET') {
      const s = schedulerManager.getSchedule(sid);
      if (!s) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(s));
      return;
    }
  }

  // GET /api/schedules/:id/runs/:runId/artifact/:artId — artifact detail
  const artMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/runs\/([^/]+)\/artifact\/([^/]+)$/);
  if (artMatch && req.method === 'GET') {
    const art = schedulerManager.getArtifact(artMatch[1], artMatch[2], artMatch[3]);
    if (!art) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(art));
    return;
  }

  // GET /api/activities — notification list (web sink, SCHED-08), scoped to the ACTIVE workspace.
  // Notifications carry a scheduleId; map it → the schedule's workspace and keep only this one
  // (null workspace = harness home, matching the runner default). Fetch a wide window, filter, then
  // trim to the requested limit so isolation never starves the feed.
  if (pathname === '/api/activities' && req.method === 'GET') {
    const qp = url.parse(req.url, true).query;
    const limit = Math.min(parseInt(qp.limit || '50', 10) || 50, 200);
    const wctx = resolveWorkspace(req);
    const norm = p => { try { return path.resolve(String(p || '')).toLowerCase(); } catch (e) { return ''; } };
    const active = norm(wctx.root);
    const wsMap = {};
    schedulerManager.loadSchedules().forEach(s => { wsMap[s.id] = s.workspace; });
    const list = schedulerManager.getNotifications(200)
      .filter(n => norm(wsMap[n.scheduleId] || WORKSPACE_ROOT) === active)
      .slice(0, limit);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(list));
    return;
  }

  // DELETE /api/activities/:id — dismiss a notification
  const actDismissMatch = pathname.match(/^\/api\/activities\/([^/]+)$/);
  if (actDismissMatch && req.method === 'DELETE') {
    // 刪前先找出這則通知屬於哪個排程／工作區，刪完就查不到了（dismissNotification 只回 boolean）。
    const beforeNotif = schedulerManager.getNotifications(200).find(n => n.id === actDismissMatch[1]);
    const ok = schedulerManager.dismissNotification(actDismissMatch[1]);
    if (ok && beforeNotif) {
      const owningSched = schedulerManager.getSchedule(beforeNotif.scheduleId);
      broadcastScheduleChange({ reason: 'notification-dismissed', scheduleId: beforeNotif.scheduleId, workspace: owningSched && owningSched.workspace });
    }
    res.writeHead(ok ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok }));
    return;
  }

  // GET /api/runs — cross-schedule run query (SCHED-09 Hana 自我感知)
  // Params: since, until, scheduleId, status, limit
  if (pathname === '/api/runs' && req.method === 'GET') {
    const qp = url.parse(req.url, true).query;
    // IDX-RUN（SPEC-list-index.md §9.1／決策 D2）：預設只回「當前工作區」（X-Workspace）的執行記錄，
    // 跨區用途帶 ?scope=all。目錄暖機後回的是清單摘要欄位（已含 fromChat／origin 標註）。
    const runsWctx = resolveWorkspace(req);
    const runs = schedulerManager.queryRuns({
      since:      qp.since      || null,
      until:      qp.until      || null,
      scheduleId: qp.scheduleId || null,
      status:     qp.status     || null,
      limit:      Math.min(parseInt(qp.limit || '50', 10) || 50, 500),
      workspace:  qp.scope === 'all' ? null : runsWctx.root,
    });
    // CBG-2: 對話觸發的背景任務不進排程清單，但仍保留在執行記錄——標註「來自對話」讓看的人
    // 知道這筆不是一般排程。查 schedule 一次性快取，避免同一批 runs 重複讀同一個排程檔。
    const schedCache = new Map();
    const getSched = id => { if (!schedCache.has(id)) schedCache.set(id, schedulerManager.getSchedule(id)); return schedCache.get(id); };
    const labeled = runs.map(r => {
      if (r && r.fromChat !== undefined) return r;   // IDX-RUN：目錄摘要在寫入時就標好了 fromChat／origin
      const s = r && r.scheduleId ? getSched(r.scheduleId) : null;
      // CBGO-5 (SPEC-chat-background-task.md §3.6 查證結果): portal/index.html 的徽章/狀態小卡/
      // 停止連動（CBGU-2, fetchChatRunningTasks 等）全部只看 r.fromChat && r.origin.sessionId——
      // 查證發現 fromChat 原本綁死 schedule.chatTask===true，§CBGO 的排程刻意不設 chatTask（決策①），
      // 若不補這段，前端就會把它濾掉（這正是「chatTask 條件在擋」的那一處，已依指示放寬）。放寬成
      // 「有 chat origin 即算」，並在 run 自己沒帶 per-run origin 時（例如由 cron 自動觸發，TGC10-02
      // 原本就不帶 run-level origin）用 schedule.origin 回填，前端完全不必改。
      const hasChatOrigin = s && s.origin && s.origin.kind === 'chat' && s.origin.sessionId;
      if (s && s.chatTask === true) return Object.assign({}, r, { fromChat: true });
      if (hasChatOrigin) {
        return Object.assign({}, r, {
          fromChat: true,
          origin: (r && r.origin && r.origin.sessionId) ? r.origin : s.origin,
        });
      }
      return r;
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(labeled));
    return;
  }

  // GET /api/usage/events|summary|control-chart — §UA-4 (SPEC-usage-analytics.md §3.3).
  // Workspace isolation follows the same convention as /api/schedules /api/activities: resolve the
  // active workspace from X-Workspace, normalise with path.resolve()+lowercase, null workspace in a
  // stored event = WORKSPACE_ROOT. usageTracker's query fns take (eventWorkspaceRoot, defaultRoot,
  // filters) where the first arg is "which workspace's files to read" — pass the active workspace
  // itself since usage events are isolated per-workspace by directory, not by a shared pool.
  // UASZ-3 (D34/§3.3)：scope 只接受 current/all，其他值一律當 current，不回 400（相容舊呼叫）。
  const parseUsageScope = (qp) => (qp && qp.scope === 'all') ? 'all' : 'current';
  if (pathname === '/api/usage/events' && req.method === 'GET') {
    const qp = url.parse(req.url, true).query;
    const wctx = resolveWorkspace(req);
    const result = usageTracker.queryEvents(wctx.root, WORKSPACE_ROOT, {
      from: qp.from || null, to: qp.to || null,
      trigger: qp.trigger || null, skill: qp.skill || null,
      provider: qp.provider || null, model: qp.model || null,
      scope: parseUsageScope(qp),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }
  if (pathname === '/api/usage/summary' && req.method === 'GET') {
    const qp = url.parse(req.url, true).query;
    const wctx = resolveWorkspace(req);
    const result = usageTracker.querySummary(wctx.root, WORKSPACE_ROOT, {
      from: qp.from || null, to: qp.to || null,
      trigger: qp.trigger || null, skill: qp.skill || null,
      provider: qp.provider || null, model: qp.model || null,
      scope: parseUsageScope(qp),
    }, qp.groupBy || null);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }
  // GET /api/usage/xbar-r — UASF-4 (D11)：X-Bar/R，分組＝(日期, sessionId)，n 隨組變動。
  if (pathname === '/api/usage/xbar-r' && req.method === 'GET') {
    const qp = url.parse(req.url, true).query;
    const wctx = resolveWorkspace(req);
    const result = usageTracker.queryXbarR(wctx.root, WORKSPACE_ROOT, {
      from: qp.from || null, to: qp.to || null,
      trigger: qp.trigger || null, skill: qp.skill || null,
      provider: qp.provider || null, model: qp.model || null,
      scope: parseUsageScope(qp),
    });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }
  // GET/PUT /api/usage/settings — UASC-1 (D19/D20)：設定統計指標彈窗存檔。
  if (pathname === '/api/usage/settings' && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const result = usageTracker.readUsageSettings(wctx.root, WORKSPACE_ROOT);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }
  if (pathname === '/api/usage/settings' && req.method === 'PUT') {
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let patch;
      try { patch = JSON.parse(body || '{}'); } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'invalid JSON body' }));
        return;
      }
      const result = usageTracker.writeUsageSettings(wctx.root, WORKSPACE_ROOT, patch);
      if (!result.ok) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: result.errors.join('；') }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.value));
    });
    return;
  }
  // GET /api/usage/trend — UASC-2 (D17)：固定組距 X-Bar/R，取代 G4 原本呼叫的 X/MR。
  if (pathname === '/api/usage/trend' && req.method === 'GET') {
    const qp = url.parse(req.url, true).query;
    const wctx = resolveWorkspace(req);
    const settings = usageTracker.readUsageSettings(wctx.root, WORKSPACE_ROOT);
    const result = usageTracker.queryUsageTrend(wctx.root, WORKSPACE_ROOT, {
      from: qp.from || null, to: qp.to || null,
      trigger: qp.trigger || null, skill: qp.skill || null,
      provider: qp.provider || null, model: qp.model || null,
      scope: parseUsageScope(qp),
    }, settings);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }
  // GET /api/usage/control-chart — v0.6（D17）：保留端點、前端不再呼叫，避免破壞尚未更新的快取頁面。
  if (pathname === '/api/usage/control-chart' && req.method === 'GET') {
    const qp = url.parse(req.url, true).query;
    const wctx = resolveWorkspace(req);
    const result = usageTracker.queryControlChart(wctx.root, WORKSPACE_ROOT, {
      from: qp.from || null, to: qp.to || null,
      trigger: qp.trigger || null, skill: qp.skill || null,
      provider: qp.provider || null, model: qp.model || null,
      scope: parseUsageScope(qp),
    }, qp.subject || null);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  // GET /api/runs/:runId — single run detail (needs scheduleId from run file)
  const runIdMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
  if (runIdMatch && req.method === 'GET') {
    const runId = runIdMatch[1];
    // Search all schedules for this runId
    const list = schedulerManager.loadSchedules();
    let found = null;
    for (const s of list) {
      const r = schedulerManager.getRun(s.id, runId);
      if (r) { found = r; break; }
    }
    if (!found) { res.writeHead(404); res.end(JSON.stringify({ error: 'not found' })); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(found));
    return;
  }

  // ===== END Scheduler API =============================================

  // ===== Telegram C&C API ===============================================

  // GET /api/telegram/status — bot configuration & polling status
  if (pathname === '/api/telegram/status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(telegramBot.getStatus()));
    return;
  }

  // POST /api/telegram/bind-start — open a 10-min bind window so /bind on Telegram adds this chat
  if (pathname === '/api/telegram/bind-start' && req.method === 'POST') {
    if (!telegramBot.isConfigured()) {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Telegram not configured (no botToken)' }));
      return;
    }
    const expiresAt = telegramBot.openBindWindow(10);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, expiresAt, message: '10 分鐘內在 Telegram 傳送 /bind 即可綁定。' }));
    return;
  }

  // GET /api/telegram/console — console log entries
  if (pathname === '/api/telegram/console' && req.method === 'GET') {
    const limit = parseInt(new URL(req.url, 'http://x').searchParams.get('limit') || '100', 10);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(telegramBot.getConsoleLog(limit)));
    return;
  }

  // DELETE /api/telegram/console — clear all console log entries
  if (pathname === '/api/telegram/console' && req.method === 'DELETE') {
    const ok = telegramBot.clearConsoleLog();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok }));
    return;
  }

  // DELETE /api/telegram/console/:idx — C5: delete single console entry by index
  if (req.method === 'DELETE' && /^\/api\/telegram\/console\/(\d+)$/.test(pathname)) {
    const idx = parseInt(pathname.split('/').pop(), 10);
    const ok  = telegramBot.deleteConsoleEntry(idx);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok }));
    return;
  }

  // GET /api/telegram/context — C3: sticky workspace context per chat
  if (pathname === '/api/telegram/context' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(telegramBot.getAllContexts()));
    return;
  }

  // POST /api/telegram/context — C3: set context from web UI
  if (pathname === '/api/telegram/context' && req.method === 'POST') {
    let body = '';
    req.on('data', function (d) { body += d; });
    req.on('end', function () {
      try {
        const { chatId, root, label } = JSON.parse(body);
        if (!chatId || !root) { res.writeHead(400); res.end('{"error":"chatId and root required"}'); return; }
        telegramBot.setContext(chatId, root, label || root);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      } catch (e) { res.writeHead(400); res.end('{"error":"invalid JSON"}'); }
    });
    return;
  }

  // POST /api/telegram/console/send — C3: trusted web-UI → same handler → log + sync to phone
  if (pathname === '/api/telegram/console/send' && req.method === 'POST') {
    let body = '';
    req.on('data', function (d) { body += d; });
    req.on('end', function () {
      try {
        const { text } = JSON.parse(body);
        if (!text || !String(text).trim()) { res.writeHead(400); res.end('{"error":"text required"}'); return; }
        telegramBot.handleWebMessage(String(text).trim()).then(function () {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{"ok":true}');
        }).catch(function (e) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: e.message }));
        });
      } catch (e) { res.writeHead(400); res.end('{"error":"invalid JSON"}'); }
    });
    return;
  }

  // GET /api/telegram/images/:filename — C6: serve downloaded Telegram images
  const tgImgMatch = pathname.match(/^\/api\/telegram\/images\/([^/]+)$/);
  if (tgImgMatch && req.method === 'GET') {
    const fname = tgImgMatch[1];
    if (!/^[a-zA-Z0-9_\-.]+$/.test(fname)) { res.writeHead(400); res.end('invalid filename'); return; }
    const imgPath = path.join(HARNESS_HOME, 'global-knowledge', 'telegram', 'images', fname);
    if (!fs.existsSync(imgPath)) { res.writeHead(404); res.end('not found'); return; }
    const ext  = path.extname(fname).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
    res.writeHead(200, { 'Content-Type': mime });
    fs.createReadStream(imgPath).pipe(res);
    return;
  }

  // ===== END Telegram C&C API ===========================================

  // POST /api/presentations/:name/export — PRES-EXPORT-04
  // :name = deck filename without .html, e.g. presentation-hana-episode1-v2
  const exportMatch = pathname.match(/^\/api\/presentations\/([^/]+)\/export$/);
  if (exportMatch && req.method === 'POST') {
    const deckName = exportMatch[1];
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', async () => {
      try {
        const { slidesToPngs } = require('./render-service/screenshot');
        const { buildPptx } = require('./render-service/export');

        // Locate the deck HTML — workspace first, HARNESS_HOME fallback (PXW-01)
        const hit = locateDeck(req, deckName);
        if (!hit.root) return deckNotFound(res, `deck：presentations/${deckName}.html`, hit.tried);
        const deckRoot = hit.root;

        // Build the URL pointing at our own server so /raw can inject core + overlay
        // Pin /raw to deckRoot so it resolves presentations/ regardless of the portal's DEFAULT
        // workspace. A header-less server-side fetch otherwise resolves against the active workspace
        // (e.g. a client project like 範例專案) → 404 → Playwright sees 0 .slide → misleading「找不到 .slide」.
        const deckUrl = `http://localhost:${PORT}/raw?path=presentations/${deckName}.html&workspace=${encodeURIComponent(deckRoot)}`;
        const slides = await slidesToPngs(deckUrl);

        const exportDir = path.join(deckRoot, 'presentations', 'exports');
        const outputPath = await buildPptx(slides, deckName, exportDir);
        const relPath = path.relative(deckRoot, outputPath).replace(/\\/g, '/');

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: relPath, slides: slides.length }));
      } catch (e) {
        console.error('[export-pptx] error:', e);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // POST /api/presentations/:name/record — PRES-REC-02
  // Records deck to MP4 via TTS WAV + ffmpeg; requires ffmpeg in PATH.
  const recordMatch = pathname.match(/^\/api\/presentations\/([^/]+)\/record$/);
  if (recordMatch && req.method === 'POST') {
    const deckName = recordMatch[1];
    req.on('data', () => {});
    req.on('end', async () => {
      try {
        const { recordDeck, ffmpegAvailable } = require('./render-service/record');
        const { loadVoiceConfig } = require('./render-service/tts-edge');
        if (!ffmpegAvailable()) throw new Error('ffmpeg 未安裝或不在 PATH，請先安裝 ffmpeg 並重啟 portal');
        const hit = locateDeck(req, deckName); // PXW-03: same resolution as export
        if (!hit.root) return deckNotFound(res, `deck：presentations/${deckName}.html`, hit.tried);
        const deckRoot = hit.root;
        const vc = loadVoiceConfig(HARNESS_HOME); // edge-tts voice + rate matching the browser config
        // Pin /raw to deckRoot so it resolves presentations/ regardless of the portal's DEFAULT
        // workspace. A header-less server-side fetch otherwise resolves against the active workspace
        // (e.g. a client project like 範例專案) → 404 → Playwright sees 0 .slide → misleading「找不到 .slide」.
        const deckUrl = `http://localhost:${PORT}/raw?path=presentations/${deckName}.html&workspace=${encodeURIComponent(deckRoot)}`;
        const exportDir = path.join(deckRoot, 'presentations', 'exports');
        const outputPath = path.join(exportDir, deckName + '.mp4');
        const result = await recordDeck(deckUrl, outputPath, { edgeVoice: vc.voice, edgeRate: vc.rate });
        const relPath = path.relative(deckRoot, result.outputPath).replace(/\\/g, '/');
        const vttRel = result.vttPath ? path.relative(deckRoot, result.vttPath).replace(/\\/g, '/') : null;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: relPath, vtt: vttRel, slides: result.slideCount, segments: result.segmentCount, voice: vc.voice }));
      } catch (e) {
        console.error('[record-mp4] error:', e);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // GET /api/presentations/exports/<file> — serve recorded media (mp4 / vtt) with HTTP Range support
  // so <video> can stream + seek. Recorded media follows its deck, so look in the current workspace
  // first and fall back to HARNESS_HOME for decks that live in the harness itself.
  // PXW-04: a <video>/<track> request can't send X-Workspace, so the frontend appends ?workspace=
  // (resolveWorkspace already honours it). Without it, behaviour is unchanged.
  const exportFileMatch = pathname.match(/^\/api\/presentations\/exports\/([^/]+)$/);
  if (exportFileMatch && req.method === 'GET') {
    const fileName = decodeURIComponent(exportFileMatch[1]);
    let exportsDir = path.join(HARNESS_HOME, 'presentations', 'exports');
    try {
      const wsExports = path.join(resolveWorkspace(req).root, 'presentations', 'exports');
      if (!/[\/]/.test(fileName) && fs.existsSync(path.join(wsExports, fileName))) exportsDir = wsExports;
    } catch (e) {}
    const filePath = path.join(exportsDir, fileName);
    if (/[\\/]/.test(fileName) || !isPathSafe(filePath, exportsDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'not found' }));
    }
    const ext = path.extname(filePath).toLowerCase();
    const ctype = ext === '.mp4' ? 'video/mp4' : ext === '.vtt' ? 'text/vtt; charset=utf-8' : ext === '.mp3' ? 'audio/mpeg' : 'application/octet-stream';
    const stat = fs.statSync(filePath);
    const range = req.headers.range;
    if (range && ext === '.mp4') {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] ? parseInt(m[1], 10) : 0;
      let end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
      if (isNaN(start) || start < 0) start = 0;
      if (isNaN(end) || end >= stat.size) end = stat.size - 1;
      if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
      res.writeHead(206, {
        'Content-Type': ctype,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Type': ctype, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes' });
      fs.createReadStream(filePath).pipe(res);
    }
    return;
  }

  // GET /api/block-decks — list .blocks.json files (PRES-BLOCK-02/03)
  if (pathname === '/api/block-decks' && req.method === 'GET') {
    try {
      // PXW-06: list the current workspace's block decks plus HARNESS_HOME's (deduped by name;
      // the workspace copy wins — same precedence as locateDeck()).
      const names = new Set();
      const roots = [];
      try { roots.push(resolveWorkspace(req).root); } catch (e) {}
      roots.push(HARNESS_HOME);
      for (const root of roots) {
        const presDir = path.join(root, 'presentations');
        if (!fs.existsSync(presDir)) continue;
        fs.readdirSync(presDir).filter(f => f.endsWith('.blocks.json')).forEach(f => names.add(f.replace('.blocks.json', '')));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, decks: [...names] }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // GET /api/documents/import-tree — list docx/pptx files for the import dialog (DOC-I2-02)
  if (pathname === '/api/documents/import-tree' && req.method === 'GET') {
    try {
      const wctx = resolveWorkspace(req);
      const skipDirs = new Set(['node_modules', '.next', 'publish', 'app_data', 'dist', 'build',
        '.git', '.turbo', '.documents', '.harness', '.worktable', '.codegraph',
        '.antigravitycli', '.claude', 'out', '.venv', '.releases', 'global-knowledge']);
      function walkImportable(dir, relativeTo) {
        const items = [];
        if (!fs.existsSync(dir)) return items;
        for (const name of fs.readdirSync(dir)) {
          if (name.startsWith('.')) continue;
          const full = path.join(dir, name);
          let st; try { st = fs.statSync(full); } catch(e) { continue; }
          const rel = path.relative(relativeTo, full).replace(/\\/g, '/');
          if (st.isDirectory()) {
            if (skipDirs.has(name)) continue;
            const children = walkImportable(full, relativeTo);
            if (children.length > 0) items.push({ type: 'directory', name, path: rel, children });
          } else if (/\.(docx|pptx|xlsx)$/i.test(name)) {
            items.push({ type: 'file', name, path: rel, mtime: st.mtime });
          }
        }
        return items.sort((a, b) => {
          if (a.type !== b.type) return a.type === 'directory' ? -1 : 1;
          return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
        });
      }
      const tree = walkImportable(wctx.root, wctx.root);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, tree }));
    } catch(e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // POST /api/documents/import — SSE streaming batch import (DOC-I2-01/02/03/04)
  if (pathname === '/api/documents/import' && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', async () => {
      let files = [], overwrite = false;
      try { ({ files = [], overwrite = false } = JSON.parse(body || '{}')); } catch(e) {}
      const wctx = resolveWorkspace(req);

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      });
      const send = (obj) => { try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch(e) {} };

      send({ type: 'start', total: files.length });
      let successCount = 0, skipCount = 0, failCount = 0;

      for (const relPath of files) {
        const ext = path.extname(relPath).toLowerCase();

        const fullSrc = path.resolve(wctx.root, relPath);
        if (!fullSrc.startsWith(wctx.root) || !fs.existsSync(fullSrc)) {
          send({ type: 'error', file: relPath, error: '找不到檔案或路徑不合法' });
          failCount++;
          continue;
        }

        const reg = docRegistry.readRegistry(wctx.root);
        const existing = reg.documents.find(d => d.sourcePath === relPath);

        if (existing && !overwrite) {
          send({ type: 'skip', file: relPath, docId: existing.id, reason: '已存在（略過）' });
          skipCount++;
          continue;
        }

        const docId = existing ? existing.id : docRegistry.generateDocId();
        const docDir = path.join(wctx.root, '.documents', docId);

        // Backup old doc.md before overwrite
        if (existing && overwrite) {
          const oldMd = path.join(docDir, 'doc.md');
          if (fs.existsSync(oldMd)) {
            const bak = path.join(docDir, `doc.${Date.now()}.bak.md`);
            try { fs.copyFileSync(oldMd, bak); } catch(e) {}
            send({ type: 'backup', file: relPath, docId, bak: path.basename(bak) });
          }
        }

        docRegistry.ensureDocumentDir(wctx.root, docId);

        // Copy source file (convert from the copy, never lock original)
        const sourceCopy = path.join(docDir, ext === '.pptx' ? 'source.pptx' : ext === '.xlsx' ? 'source.xlsx' : 'source.docx');
        try { fs.copyFileSync(fullSrc, sourceCopy); }
        catch(e) {
          send({ type: 'error', file: relPath, error: `複製失敗: ${e.message}` });
          failCount++;
          continue;
        }

        send({ type: 'converting', file: relPath, docId });

        const convScript = path.join(RENDER_SERVICE_DIR, ext === '.pptx' ? 'pptx-convert.py' : ext === '.xlsx' ? 'xlsx-convert.py' : 'docx-convert.py');
        const convArgs = [convScript, '--import', sourceCopy, docDir, '--source', relPath];

        await new Promise((resolve) => {
          execFile(venvPython(), convArgs, { env: venvSpawnEnv(), timeout: 120000 }, (err, stdout, stderr) => {
            if (err) {
              send({ type: 'error', file: relPath, error: (stderr || err.message || '轉換失敗').slice(0, 300) });
              failCount++;
              return resolve();
            }
            // 不存 title：Word 是自由格式，沒有可靠的「文件標題」（第一行/某段都不一定是），而 title
            // 又是很標準的詞、留個「其實是檔名」的 title 欄遲早誤導。顯示名一律由 sourcePath（原始檔名）
            // 推導 → 單一真相來源、不會與檔名不同步。`name` 僅供匯入進度顯示，不寫入 registry。
            const name = path.basename(relPath, path.extname(relPath));
            try {
              docRegistry.upsertDocument(wctx.root, {
                id: docId,
                sourcePath: relPath,
                mdPath: `.documents/${docId}/doc.md`,
                type: ext === '.pptx' ? 'pptx' : ext === '.xlsx' ? 'workbook' : 'doc',
                exports: [],
              });
              // Version history (DOC-J5): first import = born:imported; overwrite = an edit.
              if (existing && overwrite) {
                docRegistry.appendDocHistory(wctx.root, docId, { kind: 'edit', by: '老闆', summary: '覆蓋匯入', change: 'text' });
              } else {
                docRegistry.appendDocHistory(wctx.root, docId, { kind: 'born', origin: 'imported', by: '老闆', summary: `匯入自 ${relPath}` });
              }
              send({ type: 'success', file: relPath, docId, name });
              successCount++;
            } catch(e2) {
              send({ type: 'error', file: relPath, error: `registry 更新失敗: ${e2.message}` });
              failCount++;
            }
            resolve();
          });
        });
      }

      send({ type: 'done', success: successCount, skip: skipCount, fail: failCount });
      res.end();
    });
    return;
  }

  // IDX-0 (SPEC-list-index.md §5.1): 手動重建目錄。body { kind? }（不帶＝該工作區全部），帶 X-Workspace；
  // 立刻回 202，進度看 GET /api/index/status。各功能由後續子項以 listIndex.registerIndexKind() 登錄。
  if (pathname === '/api/index/rebuild' && req.method === 'POST') {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        const { kind } = JSON.parse(body || '{}');
        const wctx = resolveWorkspace(req);
        const r = listIndex.rebuildWorkspace(wctx.root, kind || null);
        if (kind && !r.accepted.length) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: '沒有這個目錄種類: ' + kind, kinds: listIndex.listKinds() }));
          return;
        }
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, workspace: wctx.root, accepted: r.accepted }));
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }
  // IDX-0: 各目錄狀態（count／updatedAt／rebuiltAt／是否重建中），只看當前工作區。
  if (pathname === '/api/index/status' && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    listIndex.statusWorkspace(wctx.root).then(kinds => {
      // IDX-CHAT：對話目錄最近一次重建略過的空檔／壞檔（不刪檔），掛在 chat 那一項。
      for (const k of kinds) if (k && k.kind === 'chat') { const sk = chatIndex.skippedFor(wctx.root); k.skipped = sk.length; k.skippedFiles = sk.slice(0, 20); }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, workspace: wctx.root, kinds }));
    }).catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    });
    return;
  }

  // GET /api/documents — list documents for the active workspace (DOC-I1-02)
  if (pathname === '/api/documents' && req.method === 'GET') {
    try {
      const wctx = resolveWorkspace(req);
      // IDX-DOC: pre-J5 文件歷史回填（DOC-J5）不再每次列清單都跑；改在開機核對／重建目錄時背景做（document-registry.js rebuildDocuments）。
      const reg  = docRegistry.readRegistry(wctx.root);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, documents: reg.documents }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // ── 刪除 / 資源回收桶（soft-delete + recycle bin）───────────────────────────
  // GET /api/documents/recycle — 已刪除(trash)+ 孤兒目錄清單（帶檔名/建立/刪除時間/大小）。
  if (pathname === '/api/documents/recycle' && req.method === 'GET') {
    try {
      const wctx = resolveWorkspace(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, items: docRegistry.listRecycle(wctx.root) }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }
  // POST /api/documents/recycle/empty — 徹底刪除整桶（含孤兒）。
  if (pathname === '/api/documents/recycle/empty' && req.method === 'POST') {
    try {
      const wctx = resolveWorkspace(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, purged: docRegistry.emptyRecycle(wctx.root) }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }
  // POST /api/documents/:id/restore — 從 trash 還原到正式列表。
  const recRestoreMatch = pathname.match(/^\/api\/documents\/([^/]+)\/restore$/);
  if (recRestoreMatch && req.method === 'POST') {
    try {
      const wctx = resolveWorkspace(req);
      const doc = docRegistry.restoreDocument(wctx.root, recRestoreMatch[1]);
      if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'not in recycle bin' })); }
      res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, doc }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }
  // DELETE /api/documents/:id/purge — 從電腦中移除（rm 目錄；含孤兒）。
  const recPurgeMatch = pathname.match(/^\/api\/documents\/([^/]+)\/purge$/);
  if (recPurgeMatch && req.method === 'DELETE') {
    try {
      const wctx = resolveWorkspace(req);
      docRegistry.purgeDocument(wctx.root, recPurgeMatch[1]);
      res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }
  // DELETE /api/documents/:id — 軟刪除（搬到 trash、目錄留著、可還原）。
  const recDeleteMatch = pathname.match(/^\/api\/documents\/([^/]+)$/);
  if (recDeleteMatch && req.method === 'DELETE') {
    try {
      const wctx = resolveWorkspace(req);
      const doc = docRegistry.softDeleteDocument(wctx.root, recDeleteMatch[1]);
      if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'document not found' })); }
      res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, doc }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  }

  // GET /api/documents/templates — list template families for the "+ 新增文件" dialog (DOC-J3-01).
  // Reads .documents/.templates/index.json (written by the doc-template skill / J2). Must be matched
  // BEFORE the /api/documents/:id route below, which would otherwise swallow "templates" as an id.
  if (pathname === '/api/documents/templates' && req.method === 'GET') {
    try {
      const wctx = resolveWorkspace(req);
      const idxPath = path.join(wctx.root, '.documents', '.templates', 'index.json');
      let templates = [];
      if (fs.existsSync(idxPath)) {
        try { templates = (JSON.parse(fs.readFileSync(idxPath, 'utf8')).templates) || []; } catch (e) {}
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, templates }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // POST /api/documents/new — dispatch the doc-new skill as a BACKGROUND job (DOC-J3-01).
  // Body: { sourceType:'template'|'copy', sourceRef, name, description, model? }.
  //   template → sourceRef = family name; copy → sourceRef = an existing docId.
  // We reuse the scheduler as the background-job home (survives browser close, visible in 排程,
  // can resume on rate-limit): create a one-off schedule (skill task) and fire it immediately, so
  // it never touches the interactive chat budget.
  if (pathname === '/api/documents/new' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const { sourceType, sourceRef, name, description, model } = JSON.parse(body || '{}');
        const nm = (name || '').trim();
        const desc = (description || '').trim();
        if (!nm)   { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '請填寫文件名稱' })); return; }
        if (!desc) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '請填寫說明' })); return; }
        if (sourceType !== 'template' && sourceType !== 'copy') { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: '來源類型不合法' })); return; }
        if (!sourceRef) { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: sourceType === 'template' ? '請選擇範本家族' : '請選擇要複製的文件' })); return; }

        const wctx = resolveWorkspace(req);
        // Build the args block the doc-new skill parses (來源 / 文件名稱 / 說明). Plain text so it
        // survives prompt round-tripping; the skill reads these three labelled fields.
        const srcLine = sourceType === 'template'
          ? ('範本家族「' + sourceRef + '」')
          : ('複製現有文件 ' + sourceRef);
        const args = [
          '來源：' + srcLine,
          '文件名稱：' + nm,
          '說明：',
          desc,
        ].join('\n');

        const schedule = schedulerManager.createSchedule({
          name:      '生成文件：' + nm,
          enabled:   false,  // never auto-fires; triggerNow (below) ignores enabled and runs it once now
          trigger:   { type: 'once', atISO: new Date().toISOString() },
          task:      { kind: 'skill', skill: 'doc-new', args },
          model:     model || DEFAULT_CHAT_MODEL,
          workspace: wctx.root,
          delivery:  ['web'],
          guardrails:{ maxRuntimeMs: 3600000 }, // doc-new (read template + draw flow + fill) can run long
        });
        // Fire now as a background run (trigger='manual'). The schedule stays disabled, so it lingers
        // as a finished one-off in the 排程 panel (like D-series tasks) — visible for progress, never re-run.
        const result = schedulerManager.triggerNow(schedule.id);
        res.writeHead(202, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, scheduleId: schedule.id, fired: !!(result && result.ok) }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // GET /api/documents/:id — single document entry (DOC-I1-02)
  const docGetMatch = pathname.match(/^\/api\/documents\/([^/]+)$/);
  if (docGetMatch && req.method === 'GET') {
    try {
      const wctx = resolveWorkspace(req);
      const reg  = docRegistry.readRegistry(wctx.root);
      const doc  = reg.documents.find(d => d.id === docGetMatch[1]);
      if (!doc) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'not found' }));
      } else {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, document: doc }));
      }
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // GET /api/documents/:id/info — DOCSORT-4：詳細資訊小視窗用（開窗才呼叫，清單不呼叫）。
  // 回絕對路徑（真身 / md）、存在與否、大小、檔案系統時間。只 stat，不讀檔內容；
  // sourcePath 解析後即使跑出工作區外也照實回報路徑，但僅做 stat。
  // ('/info' 結尾，不會被上面 `^…/([^/]+)$` 的單筆路由吃掉，無順序衝突。)
  const docInfoMatch = pathname.match(/^\/api\/documents\/([^/]+)\/info$/);
  if (docInfoMatch && req.method === 'GET') {
    try {
      const wctx = resolveWorkspace(req);
      const reg  = docRegistry.readRegistry(wctx.root);
      const doc  = reg.documents.find(d => d.id === docInfoMatch[1]);
      if (!doc) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'not found' }));
        return;
      }
      const statOf = (rel) => {
        if (!rel) return { relPath: rel || null, absPath: null, exists: false, size: null, mtime: null, birthtime: null };
        const abs = path.resolve(wctx.root, rel);
        const out = { relPath: rel, absPath: abs, exists: false, size: null, mtime: null, birthtime: null };
        try {
          const st = fs.statSync(abs);
          if (st.isFile()) {
            out.exists = true; out.size = st.size;
            out.mtime = st.mtime.toISOString(); out.birthtime = st.birthtime.toISOString();
          }
        } catch (_) { /* 不存在／無權限 → exists:false */ }
        return out;
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: doc.id, source: statOf(doc.sourcePath), md: statOf(doc.mdPath) }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // GET /api/documents/:id/history — version timeline (born + edits), with snapshot sizes (DOC-J5-04)
  const docHistMatch = pathname.match(/^\/api\/documents\/([^/]+)\/history$/);
  if (docHistMatch && req.method === 'GET') {
    try {
      const wctx = resolveWorkspace(req);
      const reg  = docRegistry.readRegistry(wctx.root);
      const doc  = reg.documents.find(d => d.id === docHistMatch[1]);
      if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'not found' })); }
      const histDir = docRegistry.getHistoryDir(wctx.root, doc.id);
      const events  = docRegistry.readDocHistory(wctx.root, doc.id).map(ev => {
        let size = null;
        if (ev.snapshot) {
          try { size = fs.statSync(path.join(histDir, ev.snapshot)).size; } catch (e) {}
        }
        // J8: backfill change field for pre-J8 edit events (infer from summary, don't rewrite disk)
        const evOut = { ...ev, size };
        if (ev.kind === 'edit' && !ev.change) {
          const s = ev.summary || '';
          evOut.change = /流程圖/.test(s) ? 'flow' : /圖片|插入|更換/.test(s) ? 'image' : 'text';
          if (!evOut.assets) evOut.assets = [];
        }
        return evOut;
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, events }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // GET /api/documents/:id/history/:rev/asset?path=<rel> — asset snapshot at rev ≤ N (DOC-J8-03)
  // 衍生規則：path 相同、rev ≤ N 的最後一筆快照。用於 diff 並排顯示前後版流程圖/圖片。
  const docHistAssetMatch = pathname.match(/^\/api\/documents\/([^/]+)\/history\/(\d+)\/asset$/);
  if (docHistAssetMatch && req.method === 'GET') {
    try {
      const wctx = resolveWorkspace(req);
      const reg  = docRegistry.readRegistry(wctx.root);
      const doc  = reg.documents.find(d => d.id === docHistAssetMatch[1]);
      if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'not found' })); }
      const rev      = Number(docHistAssetMatch[2]);
      const assetRel = (new URLSearchParams(req.url.split('?')[1] || '')).get('path') || '';
      if (!assetRel) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'path param required' })); }
      const snapAbs = docRegistry.resolveAssetSnapshot(wctx.root, doc.id, assetRel, rev);
      if (!snapAbs) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'no snapshot for this asset at rev ' + rev })); }
      if (!isPathSafe(snapAbs, wctx.root)) { res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'access denied' })); }
      const ext  = path.extname(snapAbs).toLowerCase();
      const mime = ext === '.bpmn' ? 'application/xml' : ext === '.svg' ? 'image/svg+xml'
                 : ext === '.png'  ? 'image/png'       : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
                 : ext === '.gif'  ? 'image/gif'        : ext === '.webp' ? 'image/webp'
                 // J8-FIX: Office 真身正名 MIME（勿留 octet-stream）——放大比對窗以 arrayBuffer 擬真渲染
                 : ext === '.pptx' ? 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
                 : ext === '.docx' ? 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
                 : ext === '.xlsx' ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                 : 'application/octet-stream';
      const buf = fs.readFileSync(snapAbs);
      res.writeHead(200, { 'Content-Type': mime, 'Content-Length': buf.length });
      res.end(buf);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // GET /api/documents/:id/history/:rev — a single revision's snapshot md (read-only preview/diff)
  const docHistRevMatch = pathname.match(/^\/api\/documents\/([^/]+)\/history\/(\d+)$/);
  if (docHistRevMatch && req.method === 'GET') {
    try {
      const wctx = resolveWorkspace(req);
      const reg  = docRegistry.readRegistry(wctx.root);
      const doc  = reg.documents.find(d => d.id === docHistRevMatch[1]);
      if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'not found' })); }
      const rev = Number(docHistRevMatch[2]);
      const ev  = docRegistry.readDocHistory(wctx.root, doc.id).find(e => e.rev === rev);
      if (!ev || !ev.snapshot) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'revision not found' })); }
      const snapAbs = path.join(docRegistry.getHistoryDir(wctx.root, doc.id), ev.snapshot);
      if (!isPathSafe(snapAbs, wctx.root) || !fs.existsSync(snapAbs)) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'snapshot missing' })); }
      const content = fs.readFileSync(snapAbs, 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, rev, event: ev, content }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // POST /api/documents/:id/restore/:rev — write a revision back to doc.md + log an edit (DOC-J5-04)
  const docRestoreMatch = pathname.match(/^\/api\/documents\/([^/]+)\/restore\/(\d+)$/);
  if (docRestoreMatch && req.method === 'POST') {
    req.on('data', () => {});
    req.on('end', () => {
      try {
        const wctx = resolveWorkspace(req);
        const reg  = docRegistry.readRegistry(wctx.root);
        const doc  = reg.documents.find(d => d.id === docRestoreMatch[1]);
        if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'not found' })); }
        const rev = Number(docRestoreMatch[2]);
        const ev  = docRegistry.readDocHistory(wctx.root, doc.id).find(e => e.rev === rev);
        if (!ev || !ev.snapshot) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'revision not found' })); }
        const histDir = docRegistry.getHistoryDir(wctx.root, doc.id);
        const snapAbs = path.join(histDir, ev.snapshot);
        const mdAbs   = path.join(wctx.root, doc.mdPath);
        if (!isPathSafe(snapAbs, wctx.root) || !fs.existsSync(snapAbs)) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'snapshot missing' })); }
        if (!isPathSafe(mdAbs, wctx.root)) { res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'access denied' })); }
        // Restore doc.md
        fs.copyFileSync(snapAbs, mdAbs);
        // J8: restore sibling assets referenced by this rev (flow/image)
        const docDir    = docRegistry.getDocumentDir(wctx.root, doc.id);
        const restoredAssets = [];
        if (Array.isArray(ev.assets) && ev.assets.length > 0) {
          for (const a of ev.assets) {
            if (!a.path) continue;
            const assetSnap = docRegistry.resolveAssetSnapshot(wctx.root, doc.id, a.path, rev);
            if (!assetSnap) continue;
            const assetTarget = path.join(docDir, a.path);
            if (!isPathSafe(assetTarget, wctx.root)) continue;
            try {
              fs.mkdirSync(path.dirname(assetTarget), { recursive: true });
              fs.copyFileSync(assetSnap, assetTarget);
              restoredAssets.push({ type: a.type, path: a.path });
            } catch (e) { console.error('[Restore] asset restore failed:', e.message); }
          }
        }
        // Restore is itself an edit: snapshot the result as a new rev (intermediate versions preserved).
        const restoreChange = restoredAssets.length > 0
          ? (restoredAssets.some(a => a.type === 'flow') ? 'flow' : 'image') : 'text';
        docRegistry.appendDocHistory(wctx.root, doc.id, {
          kind: 'edit', by: 'Hana', summary: `還原至第 ${rev} 版`,
          change: restoreChange,
          assets: restoredAssets.map(a => ({ type: a.type, path: a.path })),
        });
        const content = fs.readFileSync(mdAbs, 'utf8');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, content }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // POST /api/documents/:id/flow-style — BST3-1 (SPEC-bpmn-style.md §2): set/clear this document's
  // default BPMN display style (registry documents[].flowStyle). No whitelist here on purpose — the
  // set of valid style ids lives client-side in BPMN_STYLE_PACKS (index.html) so a new pack (e.g. the
  // BST3-3 'drawio' one) needs zero server changes. body: { flowStyle: 'bpmn'|'visio'|'drawio'|'' }.
  // '' (or any falsy) clears the default back to "no doc-level override" (≡ bpmn 原生, per §2 決策 3).
  const docFlowStyleMatch = pathname.match(/^\/api\/documents\/([^/]+)\/flow-style$/);
  if (docFlowStyleMatch && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      try {
        const wctx = resolveWorkspace(req);
        const reg  = docRegistry.readRegistry(wctx.root);
        const doc  = reg.documents.find(d => d.id === docFlowStyleMatch[1]);
        if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'document not found' })); }
        let flowStyle = '';
        try { flowStyle = String((JSON.parse(body || '{}')).flowStyle || ''); } catch (e) {}
        flowStyle = flowStyle.slice(0, 40); // sanity cap; not a whitelist (see comment above)
        docRegistry.upsertDocument(wctx.root, { id: doc.id, flowStyle });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, flowStyle }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // POST /api/documents/:id/flowchart-dismiss — manual correction of the mechanical classifier's
  // over-flagging: an EMF/WMF *illustration* wrongly tagged as a Visio 待補 flowchart. Removes the
  // 待補 note + ```bpmn placeholder for that image, restores it as a plain ![](png), deletes the
  // *_pending.bpmn. Zero-AI (the commander already sees it's not a flowchart). body: { bpmn }.
  const docDismissMatch = pathname.match(/^\/api\/documents\/([^/]+)\/flowchart-dismiss$/);
  if (docDismissMatch && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      try {
        const wctx = resolveWorkspace(req);
        const reg  = docRegistry.readRegistry(wctx.root);
        const doc  = reg.documents.find(d => d.id === docDismissMatch[1]);
        if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'document not found' })); }
        const pendingRef = String((JSON.parse(body || '{}')).bpmn || '').replace(/^\.?\//, '');  // assets/imageN_pending.bpmn
        if (!/_pending\.bpmn$/i.test(pendingRef)) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'invalid bpmn ref' })); }
        const base   = path.basename(pendingRef).replace(/_pending\.bpmn$/i, '');  // imageN
        const pngRef  = pendingRef.replace(/_pending\.bpmn$/i, '.png');            // assets/imageN.png
        const mdAbs  = path.join(wctx.root, doc.mdPath);
        if (!isPathSafe(mdAbs, wctx.root) || !fs.existsSync(mdAbs)) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'doc.md not found' })); }
        let md = fs.readFileSync(mdAbs, 'utf8');
        const b = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        // 待補 blockquote (optional) + the ```bpmn fence referencing *this* image's pending bpmn.
        // (?:(?!```)[\s\S])*? keeps the lazy match from crossing into another fence.
        const fence = '```bpmn(?:(?!```)[\\s\\S])*?' + b + '_pending\\.bpmn(?:(?!```)[\\s\\S])*?```';
        const re = new RegExp('(?:>[^\\n]*' + b + '\\.png[^\\n]*\\r?\\n\\s*\\r?\\n)?' + fence, 'g');
        const before = md;
        md = md.replace(re, '![](' + pngRef + ')');
        if (md === before) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'placeholder not found in doc.md' })); }
        fs.writeFileSync(mdAbs, md);
        try {                                   // drop the now-unused placeholder bpmn (keep the png)
          const pendAbs = path.join(path.dirname(mdAbs), pendingRef);
          if (isPathSafe(pendAbs, wctx.root) && fs.existsSync(pendAbs)) fs.unlinkSync(pendAbs);
        } catch (e) {}
        try { docRegistry.appendDocHistory(wctx.root, doc.id, { kind: 'edit', by: 'Hana', summary: '撤銷流程圖標記', change: 'text' }); }
        catch (e) { console.error('[DocHistory] dismiss edit log failed:', e.message); }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, content: md }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // POST /api/documents/:id/image — insert/replace one image (SPEC-document-templates C). Saves the
  // uploaded image into the doc's assets/ and rewrites the Nth markdown image in doc.md — a placeholder
  // ![alt](placeholder) OR a real ![alt](assets/x.png) → ![alt](assets/<new>), preserving alt text.
  // body: { index: <0-based Nth ![] in doc order>, image: "data:image/<type>;base64,..." }.
  const docImgMatch = pathname.match(/^\/api\/documents\/([^/]+)\/image$/);
  if (docImgMatch && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 30 * 1024 * 1024) req.destroy(); });   // 30MB cap
    req.on('end', async () => {
      try {
        const wctx = resolveWorkspace(req);
        const reg  = docRegistry.readRegistry(wctx.root);
        const doc  = reg.documents.find(d => d.id === docImgMatch[1]);
        if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'document not found' })); }
        const payload = JSON.parse(body || '{}');
        const index = Number(payload.index);
        const m = String(payload.image || '').match(/^data:image\/([a-z0-9.+-]+);base64,(.+)$/i);
        if (!Number.isInteger(index) || index < 0 || !m) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'bad index or image' })); }
        const ext = ({ png: 'png', jpeg: 'jpg', jpg: 'jpg', gif: 'gif', webp: 'webp', 'svg+xml': 'svg' })[m[1].toLowerCase()] || 'png';
        const buf = Buffer.from(m[2], 'base64');
        const mdAbs = path.join(wctx.root, doc.mdPath);
        if (!isPathSafe(mdAbs, wctx.root) || !fs.existsSync(mdAbs)) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'doc.md not found' })); }
        const assetsDir = path.join(path.dirname(mdAbs), 'assets');
        fs.mkdirSync(assetsDir, { recursive: true });
        const fname = 'img_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6) + '.' + ext;
        fs.writeFileSync(path.join(assetsDir, fname), buf);
        // rewrite the Nth markdown image (![alt](url)), preserving its alt text
        let md = fs.readFileSync(mdAbs, 'utf8');
        // L2-04: extract el anchor for this image index BEFORE rewriting md
        let _imgElId = null;
        { let _ic = -1; for (const _ln of md.split('\n')) { if (/!\[[^\]]*\]\([^)]*\)/.test(_ln)) { if (++_ic === index) { const _em = _ln.match(/<!--\s*el:([^\s>]+)\s*-->/i); _imgElId = _em ? _em[1] : null; break; } } } }
        let i = -1, done = false, wasPlaceholder = false;
        md = md.replace(/!\[([^\]]*)\]\(([^)]*)\)/g, (full, alt, url) => {
          if (++i === index && !done) {
            done = true;
            wasPlaceholder = !/^assets\//i.test(String(url).trim());   // placeholder vs real image
            return '![' + alt + '](assets/' + fname + ')';
          }
          return full;
        });
        if (!done) {
          try { fs.unlinkSync(path.join(assetsDir, fname)); } catch (e) {}
          res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'image index ' + index + ' not found' }));
        }
        fs.writeFileSync(mdAbs, md);
        // Version history (DOC-J5/J8): inserting/replacing an image; snapshot the new asset.
        try {
          const newAssetRelPath = 'assets/' + fname;
          docRegistry.appendDocHistory(wctx.root, doc.id, {
            kind: 'edit', by: 'Hana',
            summary: `${wasPlaceholder ? '插入圖片' : '更換圖片'}（第 ${index + 1} 張）`,
            change: 'image',
            assets: [{ type: 'image', path: newAssetRelPath }],
          });
        } catch (e) { console.error('[DocHistory] image edit log failed:', e.message); }
        // L2-04: writeback new image binary into source.docx / source.pptx via el anchor
        if (_imgElId) {
          try {
            const _docDir  = path.dirname(mdAbs);
            const _srcDocx = path.join(_docDir, 'source.docx');
            const _srcPptx = path.join(_docDir, 'source.pptx');
            const _imgWbSc = path.join(RENDER_SERVICE_DIR, 'image-writeback.py');
            if (fs.existsSync(_imgWbSc)) {
              const _srcFile = fs.existsSync(_srcDocx) ? _srcDocx : (fs.existsSync(_srcPptx) ? _srcPptx : null);
              if (_srcFile) {
                const _wbRun = await spawnAsync(
                  venvPython(),
                  [_imgWbSc, _srcFile.endsWith('.pptx') ? '--pptx' : '--docx', _srcFile,
                   '--el-id', String(_imgElId), '--new-image', path.join(assetsDir, fname)],
                  { env: venvSpawnEnv(), timeout: 30000, encoding: 'utf8' }
                );
                if (_wbRun.status !== 0) {
                  console.warn('[L2-04] image-writeback failed:', (_wbRun.stderr || '').slice(0, 300));
                } else {
                  try {
                    const _wbRes = JSON.parse(_wbRun.stdout.trim() || '{}');
                    if (_wbRes.ok) {
                      docRegistry.appendDocHistory(wctx.root, doc.id, {
                        kind: 'edit', by: 'Hana',
                        summary: `換圖回寫 source（${_wbRes.media_part || ''}）`,
                        change: 'image',
                        assets: [{ type: 'source', path: _srcFile.endsWith('.pptx') ? 'source.pptx' : 'source.docx' }],
                      });
                    }
                  } catch (_pe) { /* JSON parse error */ }
                }
              }
            }
          } catch (_e) { console.warn('[L2-04] image writeback error:', _e.message); }
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, content: md, asset: 'assets/' + fname }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // ═══ P2-DOCX: 擬真上就地編輯（realistic in-place editing）endpoints ══════════════
  // All four edit the working copy (.documents/<id>/source.docx) only; the original 真身 at
  // registry.sourcePath is touched ONLY by /writeback-truth (manual, commander-triggered).

  // POST /api/documents/:id/inplace-text — DOC-P2D-01: run-level text writeback keyed by paraId.
  //   body: { edits: { "<paraId>": "<new plain text>", … } }  (from docx-preview <p data-el>)
  const docInplaceMatch = pathname.match(/^\/api\/documents\/([^/]+)\/inplace-text$/);
  if (docInplaceMatch && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 10 * 1024 * 1024) req.destroy(); });
    req.on('end', async () => {
      let _tmpEdits = null;
      try {
        const wctx = resolveWorkspace(req);
        const reg  = docRegistry.readRegistry(wctx.root);
        const doc  = reg.documents.find(d => d.id === docInplaceMatch[1]);
        if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'document not found' })); }
        const edits = (JSON.parse(body || '{}').edits) || {};
        if (!edits || typeof edits !== 'object' || !Object.keys(edits).length) {
          res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'no edits' }));
        }
        const docDir  = docRegistry.getDocumentDir(wctx.root, doc.id);
        // DOC-P2P-01: same run-level text writeback for pptx — pick source.pptx + pptx-writeback.py
        // when there is no docx working copy (edits keyed by shape/para composite key vs paraId).
        const srcDocx = path.join(docDir, 'source.docx');
        const srcPptx = path.join(docDir, 'source.pptx');
        const srcFile = fs.existsSync(srcDocx) ? srcDocx : (fs.existsSync(srcPptx) ? srcPptx : null);
        if (!srcFile) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'source.docx/pptx not found' })); }
        const isPptx   = srcFile.endsWith('.pptx');
        const wbName   = isPptx ? 'pptx-writeback.py' : 'docx-writeback.py';
        const wbScript = path.join(RENDER_SERVICE_DIR, wbName);
        if (!fs.existsSync(wbScript)) { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: wbName + ' missing' })); }
        const oldSource = fs.readFileSync(srcFile);   // COW baseline for history
        _tmpEdits = path.join(docDir, '_inplace_edits_tmp.json');
        fs.writeFileSync(_tmpEdits, JSON.stringify(edits), 'utf8');
        const run = await spawnAsync(
          venvPython(), [wbScript, isPptx ? '--pptx' : '--docx', srcFile, '--edits', _tmpEdits],
          { env: venvSpawnEnv(), timeout: 30000, encoding: 'utf8' }
        );
        let result;
        if (run.status === 0) {
          try { result = JSON.parse((run.stdout || '').trim() || '{"ok":false}'); }
          catch (pe) { result = { ok: false, error: 'writeback json parse error' }; }
        } else {
          result = { ok: false, error: (run.stderr || 'writeback failed').slice(0, 300) };
        }
        if (result.ok && (result.changed || 0) > 0) {
          try {
            docRegistry.appendDocHistory(wctx.root, doc.id, {
              kind: 'edit', by: '老闆', summary: `就地改字（回寫 ${result.changed} 段）`,
              change: 'text', assets: [{ type: 'source', path: isPptx ? 'source.pptx' : 'source.docx', beforeContent: oldSource }],
            });
          } catch (he) { console.error('[P2D-01] history append failed:', he.message); }
          docRegistry.setDocDirty(wctx.root, doc.id, true);
        }
        res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      } finally {
        if (_tmpEdits) { try { fs.unlinkSync(_tmpEdits); } catch (_) {} }
      }
    });
    return;
  }

  // ═══ P2-SHEET (SPEC-excel-import §4, XLSX-06/07/08): 試算表就地編輯回寫 + 風險偵測 ═══════
  // POST /api/documents/:id/sheet-writeback
  //   body: { changes:[{sheet,cell,formula?,value?}], values?:{sheet:{coord:disp}}, baseMtime? }
  //   ① 樂觀鎖：baseMtime 舊於現在的 source.xlsx mtime → 409（Excel 端已改，先重開編輯器，§4.3）。
  //   ② 只改被動格（xlsx-writeback.py，openpyxl）→ ③ 用編輯器重算值 overlay 重生 doc.md（openpyxl
  //   不保留公式快取，用 Univer 重算值補文字真身）→ ④ 記 edit 事件並快照 source.xlsx（延伸 J8/K）→
  //   ⑤ 標 dirty。所有動作僅碰工作複本 source.xlsx，registry.sourcePath 真身只由 /writeback-truth 動。
  const sheetWbMatch = pathname.match(/^\/api\/documents\/([^/]+)\/sheet-writeback$/);
  if (sheetWbMatch && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 20 * 1024 * 1024) req.destroy(); });
    req.on('end', async () => {
      let _tmpEdits = null, _tmpVals = null;
      try {
        const wctx = resolveWorkspace(req);
        const reg  = docRegistry.readRegistry(wctx.root);
        const doc  = reg.documents.find(d => d.id === sheetWbMatch[1]);
        if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'document not found' })); }
        const payload = JSON.parse(body || '{}');
        const changes = Array.isArray(payload.changes) ? payload.changes : [];
        if (!changes.length) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'no changes' })); }
        const docDir  = docRegistry.getDocumentDir(wctx.root, doc.id);
        const srcXlsx = path.join(docDir, 'source.xlsx');
        if (!fs.existsSync(srcXlsx)) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'source.xlsx not found' })); }
        // ① optimistic concurrency: reject if source.xlsx changed on disk since the editor loaded it.
        const curMtime = fs.statSync(srcXlsx).mtimeMs;
        if (payload.baseMtime && curMtime > payload.baseMtime + 1000) {
          res.writeHead(409, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, conflict: true, error: 'source.xlsx 已被外部修改，請重新開啟編輯器再送出（避免蓋掉 Excel 端改動）' }));
        }
        const wbScript = path.join(RENDER_SERVICE_DIR, 'xlsx-writeback.py');
        if (!fs.existsSync(wbScript)) { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'xlsx-writeback.py missing' })); }
        const oldSource = fs.readFileSync(srcXlsx);   // COW baseline for history snapshot
        _tmpEdits = path.join(docDir, '_sheet_edits_tmp.json');
        fs.writeFileSync(_tmpEdits, JSON.stringify({ changes }), 'utf8');
        const run = await spawnAsync(venvPython(), [wbScript, '--edits', _tmpEdits, srcXlsx],
          { env: venvSpawnEnv(), timeout: 60000, encoding: 'utf8' });
        let result;
        if (run.status === 0) {
          try { result = JSON.parse((run.stdout || '').trim() || '{"ok":false}'); }
          catch (pe) { result = { ok: false, error: 'writeback json parse error' }; }
        } else {
          result = { ok: false, error: (run.stderr || 'writeback failed').slice(0, 300) };
        }
        if (result.ok && (result.changed || 0) > 0) {
          // ② regenerate doc.md from the new source.xlsx, injecting editor-recomputed values so
          //    formula cells stay searchable (openpyxl drops caches on save).
          try {
            const convScript = path.join(RENDER_SERVICE_DIR, 'xlsx-convert.py');
            const convArgs = [convScript, '--import', srcXlsx, docDir, '--source', doc.sourcePath || 'source.xlsx'];
            if (payload.values && typeof payload.values === 'object') {
              _tmpVals = path.join(docDir, '_sheet_vals_tmp.json');
              fs.writeFileSync(_tmpVals, JSON.stringify(payload.values), 'utf8');
              convArgs.push('--values', _tmpVals);
            }
            const cr = await spawnAsync(venvPython(), convArgs, { env: venvSpawnEnv(), timeout: 120000, encoding: 'utf8' });
            result.mdRegenerated = cr.status === 0;
            if (cr.status !== 0) result.mdWarning = (cr.stderr || 'doc.md regen failed').slice(0, 200);
          } catch (re) { result.mdRegenerated = false; result.mdWarning = re.message; }
          // ④ edit event + snapshot source.xlsx (J8 COW), ⑤ mark dirty
          try {
            docRegistry.appendDocHistory(wctx.root, doc.id, {
              kind: 'edit', by: '老闆', summary: `試算表編輯（回寫 ${result.changed} 格）`,
              change: 'data', assets: [{ type: 'source', path: 'source.xlsx', beforeContent: oldSource }],
            });
          } catch (he) { console.error('[XLSX-07] history append failed:', he.message); }
          docRegistry.setDocDirty(wctx.root, doc.id, true);
        }
        res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      } finally {
        if (_tmpEdits) { try { fs.unlinkSync(_tmpEdits); } catch (_) {} }
        if (_tmpVals)  { try { fs.unlinkSync(_tmpVals);  } catch (_) {} }
      }
    });
    return;
  }

  // GET /api/documents/:id/sheet-risk — XLSX-08：回寫失真風險偵測（圖表/樞紐/條件式格式/巨集…）+
  //   目前 source.xlsx mtime（供前端 pin baseMtime 做樂觀鎖）。
  const sheetRiskMatch = pathname.match(/^\/api\/documents\/([^/]+)\/sheet-risk$/);
  if (sheetRiskMatch && req.method === 'GET') {
    (async () => { try {
      const wctx = resolveWorkspace(req);
      const reg  = docRegistry.readRegistry(wctx.root);
      const doc  = reg.documents.find(d => d.id === sheetRiskMatch[1]);
      if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'document not found' })); }
      const docDir  = docRegistry.getDocumentDir(wctx.root, doc.id);
      const srcXlsx = path.join(docDir, 'source.xlsx');
      if (!fs.existsSync(srcXlsx)) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'source.xlsx not found' })); }
      const wbScript = path.join(RENDER_SERVICE_DIR, 'xlsx-writeback.py');
      const run = await spawnAsync(venvPython(), [wbScript, '--detect', srcXlsx],
        { env: venvSpawnEnv(), timeout: 30000, encoding: 'utf8' });
      let out = { ok: false };
      if (run.status === 0) { try { out = JSON.parse((run.stdout || '').trim() || '{"ok":false}'); } catch (e) {} }
      else { out = { ok: false, error: (run.stderr || 'detect failed').slice(0, 200) }; }
      try { out.sourceMtime = fs.statSync(srcXlsx).mtimeMs; } catch (_) {}
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
    } })();
    return;
  }

  // POST /api/documents/:id/source-image — DOC-P2D-02: replace one image binary in source.docx
  //   by its drawing anchor (wp:docPr id), reusing image-writeback.py. Preserves the original
  //   image frame (extent) — only the media bytes change.
  //   body: { docPrId: "<id>", image: "data:image/…;base64,…" }
  // Fidelity flow overlay (§13.11): return each flowchart's w14:paraId keyed by its source media
  // index (word/media/imageN), so the client can anchor bpmn-svg onto [data-el=paraId] instead of
  // guessing by image count/position. READ-ONLY (extract_flow_anchors never mutates the docx).
  const docFlowAnchorsMatch = pathname.match(/^\/api\/documents\/([^/]+)\/flow-anchors$/);
  if (docFlowAnchorsMatch && req.method === 'GET') {
    (async () => { try {
      const wctx = resolveWorkspace(req);
      const reg  = docRegistry.readRegistry(wctx.root);
      const doc  = reg.documents.find(d => d.id === docFlowAnchorsMatch[1]);
      if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'document not found' })); }
      const docDir  = docRegistry.getDocumentDir(wctx.root, doc.id);
      const srcDocx = path.join(docDir, 'source.docx');
      if (!fs.existsSync(srcDocx)) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'source.docx not found' })); }
      const conv = path.join(RENDER_SERVICE_DIR, 'docx-convert.py');
      const run = await spawnAsync(
        venvPython(), [conv, '--flow-anchors', srcDocx],
        { env: venvSpawnEnv(), timeout: 30000, encoding: 'utf8' }
      );
      let anchors = [];
      if (run.status === 0) { try { anchors = JSON.parse((run.stdout || '').trim() || '[]'); } catch (e) {} }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, anchors }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
    } })();
    return;
  }

  // GET /api/documents/:id/preview-docx — browser-safe copy of source.docx for the 擬真 render surfaces.
  // Browsers/docx-preview cannot decode EMF/WMF vector images (Word flowcharts, Visio-OLE previews), so
  // they render BLANK when source.docx is fed straight to docx.renderAsync. This endpoint returns a
  // DERIVED copy where those parts are transcoded to PNG (docx-convert.py --browser-safe). READ-ONLY:
  // source.docx (真身) is never touched; the result is cached beside the doc and rebuilt when source
  // changes. Used by the preview modal / 全螢幕 / split / print fidelity fetches (docx only).
  const docPreviewDocxMatch = pathname.match(/^\/api\/documents\/([^/]+)\/preview-docx$/);
  if (docPreviewDocxMatch && req.method === 'GET') {
    (async () => { try {
      const wctx = resolveWorkspace(req);
      const reg  = docRegistry.readRegistry(wctx.root);
      const doc  = reg.documents.find(d => d.id === docPreviewDocxMatch[1]);
      if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'document not found' })); }
      const docDir  = docRegistry.getDocumentDir(wctx.root, doc.id);
      const srcDocx = path.join(docDir, 'source.docx');
      if (!fs.existsSync(srcDocx)) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'source.docx not found' })); }

      const cacheDocx = path.join(docDir, '.preview-safe.docx');
      const srcMtime  = fs.statSync(srcDocx).mtimeMs;
      const fresh     = fs.existsSync(cacheDocx) && fs.statSync(cacheDocx).mtimeMs >= srcMtime;
      if (!fresh) {
        const conv = path.join(RENDER_SERVICE_DIR, 'docx-convert.py');
        const run = await spawnAsync(
          venvPython(), [conv, '--browser-safe', srcDocx, cacheDocx],
          { env: venvSpawnEnv(), timeout: 60000, encoding: 'utf8' }
        );
        if (run.status !== 0 || !fs.existsSync(cacheDocx)) {
          // Transcode failed → fall back to serving the raw source (blank EMF, but never breaks preview).
          console.error('[preview-docx] browser-safe build failed:', (run.stderr || run.stdout || '').slice(0, 500));
          const raw = fs.readFileSync(srcDocx);
          res.writeHead(200, { 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'Content-Length': raw.length, 'X-Preview-Safe': '0' });
          return res.end(raw);
        }
      }
      const buf = fs.readFileSync(cacheDocx);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Length': buf.length,
        'Cache-Control': 'no-cache',
        'X-Preview-Safe': '1',
      });
      return res.end(buf);
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
    } })();
    return;
  }

  const docSrcImgMatch = pathname.match(/^\/api\/documents\/([^/]+)\/source-image$/);
  if (docSrcImgMatch && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 30 * 1024 * 1024) req.destroy(); });
    req.on('end', async () => {
      let _tmpImg = null;
      try {
        const wctx = resolveWorkspace(req);
        const reg  = docRegistry.readRegistry(wctx.root);
        const doc  = reg.documents.find(d => d.id === docSrcImgMatch[1]);
        if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'document not found' })); }
        const payload = JSON.parse(body || '{}');
        const docPrId = String(payload.docPrId || '').trim();
        const m = String(payload.image || '').match(/^data:image\/([a-z0-9.+-]+);base64,(.+)$/i);
        if (!docPrId || !m) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'bad docPrId or image' })); }
        const ext = ({ png: 'png', jpeg: 'jpg', jpg: 'jpg', gif: 'gif', webp: 'webp', 'svg+xml': 'svg' })[m[1].toLowerCase()] || 'png';
        const docDir  = docRegistry.getDocumentDir(wctx.root, doc.id);
        const srcDocx = path.join(docDir, 'source.docx');
        const srcPptx = path.join(docDir, 'source.pptx');
        const srcFile = fs.existsSync(srcDocx) ? srcDocx : (fs.existsSync(srcPptx) ? srcPptx : null);
        if (!srcFile) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'source file not found' })); }
        const imgWb = path.join(RENDER_SERVICE_DIR, 'image-writeback.py');
        if (!fs.existsSync(imgWb)) { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'image-writeback.py missing' })); }
        const oldSource = fs.readFileSync(srcFile);
        _tmpImg = path.join(docDir, '_inplace_img_tmp.' + ext);
        fs.writeFileSync(_tmpImg, Buffer.from(m[2], 'base64'));
        const isPptx = srcFile.endsWith('.pptx');
        const elId   = isPptx ? (docPrId.includes('/') ? docPrId : docPrId + '/image') : docPrId;
        const run = await spawnAsync(
          venvPython(), [imgWb, isPptx ? '--pptx' : '--docx', srcFile, '--el-id', elId, '--new-image', _tmpImg],
          { env: venvSpawnEnv(), timeout: 30000, encoding: 'utf8' }
        );
        let result;
        if (run.status === 0) {
          try { result = JSON.parse((run.stdout || '').trim() || '{"ok":false}'); }
          catch (pe) { result = { ok: false, error: 'image-writeback json parse error' }; }
        } else {
          result = { ok: false, error: (run.stderr || 'image-writeback failed').slice(0, 300) };
        }
        if (result.ok) {
          try {
            docRegistry.appendDocHistory(wctx.root, doc.id, {
              kind: 'edit', by: '老闆', summary: `就地換圖（${result.media_part || ''}）`,
              change: 'image', assets: [{ type: 'source', path: isPptx ? 'source.pptx' : 'source.docx', beforeContent: oldSource }],
            });
          } catch (he) { console.error('[P2D-02] history append failed:', he.message); }
          docRegistry.setDocDirty(wctx.root, doc.id, true);
        }
        res.writeHead(result.ok ? 200 : 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      } finally {
        if (_tmpImg) { try { fs.unlinkSync(_tmpImg); } catch (_) {} }
      }
    });
    return;
  }

  // POST /api/documents/:id/writeback-truth — DOC-P2D-04: manually push the working copy back to
  //   the original 真身 at registry.sourcePath. No hash/mtime guard, no auto git commit (spec §13.6).
  //   body: { mode: 'jia' | 'yi' }  — 乙(bpmn→svg)=default per spec, but its flowchart synthesis
  //   depends on a docPr↔bpmn map that import does not record (docx-convert.py:633 strips the
  //   anchor) → 乙 currently writes back like 甲 (原格式保留) with an honest warning. See TASK §P2-DOCX.
  const docWbTruthMatch = pathname.match(/^\/api\/documents\/([^/]+)\/writeback-truth$/);
  if (docWbTruthMatch && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 1024 * 1024) req.destroy(); });
    req.on('end', () => {
      try {
        const wctx = resolveWorkspace(req);
        const reg  = docRegistry.readRegistry(wctx.root);
        const doc  = reg.documents.find(d => d.id === docWbTruthMatch[1]);
        if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'document not found' })); }
        const requestedMode = (JSON.parse(body || '{}').mode) === 'jia' ? 'jia' : 'yi';
        const srcRel = String(doc.sourcePath || '');
        if (!srcRel || /^生成[\\/]/.test(srcRel)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: '此文件無原始真身路徑（生成文件）— 無法寫回' }));
        }
        const docDir  = docRegistry.getDocumentDir(wctx.root, doc.id);
        const srcDocx = path.join(docDir, 'source.docx');
        const srcPptx = path.join(docDir, 'source.pptx');
        const workingCopy = fs.existsSync(srcDocx) ? srcDocx : (fs.existsSync(srcPptx) ? srcPptx : null);
        if (!workingCopy) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'source working copy not found' })); }
        const dest = path.resolve(wctx.root, srcRel);
        if (!isPathSafe(dest, wctx.root)) { res.writeHead(403, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'destination out of bounds' })); }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        // 乙 (bpmn→svg) flowchart synthesis is not yet wired (see route comment) → both modes copy
        // the working copy (文字/圖片皆為最新；差異僅流程圖，尚未實作).
        fs.copyFileSync(workingCopy, dest);
        const effectiveMode = 'jia';
        const warning = requestedMode === 'yi'
          ? '乙（bpmn→svg 交付版）的流程圖合成尚未實作，已以甲（保留原始格式）寫回真身'
          : null;
        docRegistry.setDocDirty(wctx.root, doc.id, false);
        try {
          docRegistry.appendDocHistory(wctx.root, doc.id, {
            kind: 'edit', by: '老闆',
            summary: `寫回真身（${effectiveMode === 'jia' ? '甲·保留原格式' : '乙·交付版'}）→ ${srcRel}`,
          });
        } catch (he) { console.error('[P2D-04] history append failed:', he.message); }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, mode: effectiveMode, requestedMode, dest: srcRel, warning }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // POST /api/documents/:id/open-desktop — DOC-P2D-05: open the source working copy in the OS
  //   default app (Word) for structural editing (add rows/cols etc.). Windows-first.
  const docOpenDeskMatch = pathname.match(/^\/api\/documents\/([^/]+)\/open-desktop$/);
  if (docOpenDeskMatch && req.method === 'POST') {
    req.on('data', () => {});
    req.on('end', () => {
      try {
        const wctx = resolveWorkspace(req);
        const reg  = docRegistry.readRegistry(wctx.root);
        const doc  = reg.documents.find(d => d.id === docOpenDeskMatch[1]);
        if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'document not found' })); }
        const docDir  = docRegistry.getDocumentDir(wctx.root, doc.id);
        // workbook(xlsx) / doc(docx) / pptx 都可能是工作複本；擇一存在者用 OS 預設 App 開啟。
        const srcDocx = path.join(docDir, 'source.docx');
        const srcPptx = path.join(docDir, 'source.pptx');
        const srcXlsx = path.join(docDir, 'source.xlsx');
        const target  = fs.existsSync(srcDocx) ? srcDocx
                      : fs.existsSync(srcPptx) ? srcPptx
                      : fs.existsSync(srcXlsx) ? srcXlsx : null;
        if (!target) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'source working copy not found' })); }
        const { spawn } = require('child_process');
        if (process.platform === 'win32') {
          // `start` is a cmd builtin; empty "" is the window title arg so a quoted path isn't mistaken for it.
          spawn('cmd', ['/c', 'start', '', target], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
        } else if (process.platform === 'darwin') {
          spawn('open', [target], { detached: true, stdio: 'ignore' }).unref();
        } else {
          spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, opened: path.basename(target) }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // POST /api/documents/:id/refresh-from-source — DESKRB-01/02:「更新AI記憶」（桌面編輯回讀）
  //   open-desktop 開的是 .documents/<id>/source.*（工作複本），使用者在 Word/Excel/PPT 改完存檔後，
  //   工作複本已含新內容。本端點：讀該工作複本 → 依 doc.type 重跑對應轉檔器（docx/pptx/xlsx-convert.py，
  //   --import <工作複本> <docDir>）重生 doc.md → appendDocHistory 記一筆 edit＋快照 source.*（COW）→
  //   setDocDirty。只碰工作複本，絕不 re-copy 原始真身（會蓋掉桌面改動）、不自動寫回真身。
  //   防呆：source.* mtime 未新於 doc.md → 回「桌面端沒有新變更」不重生（不做白工）。
  //   參考既有 sheet-writeback 的重生段（≈:2784–2805）。
  const docRefreshMatch = pathname.match(/^\/api\/documents\/([^/]+)\/refresh-from-source$/);
  if (docRefreshMatch && req.method === 'POST') {
    req.on('data', () => {});
    req.on('end', async () => {
      try {
        const wctx = resolveWorkspace(req);
        const reg  = docRegistry.readRegistry(wctx.root);
        const doc  = reg.documents.find(d => d.id === docRefreshMatch[1]);
        if (!doc) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'document not found' })); }
        // 型別 → { 工作複本檔名, 轉檔器 }。舊值 'sheet' 視同 'workbook'（向後相容，§8）。
        const REFRESH_MAP = {
          doc:      { src: 'source.docx', conv: 'docx-convert.py' },
          pptx:     { src: 'source.pptx', conv: 'pptx-convert.py' },
          workbook: { src: 'source.xlsx', conv: 'xlsx-convert.py' },
        };
        const dtype = doc.type === 'sheet' ? 'workbook' : (doc.type || 'doc');
        const spec  = REFRESH_MAP[dtype];
        if (!spec) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: '此文件型別不支援桌面編輯回讀：' + dtype })); }
        const docDir  = docRegistry.getDocumentDir(wctx.root, doc.id);
        const srcPath = path.join(docDir, spec.src);
        if (!fs.existsSync(srcPath)) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: spec.src + ' 工作複本不存在（請先用「桌面開啟」編輯）' })); }
        const mdPath = path.join(docDir, 'doc.md');
        // ② mtime 防呆：工作複本未新於 doc.md → 桌面端沒有動過，不重生。
        const srcMtime = fs.statSync(srcPath).mtimeMs;
        const mdMtime  = fs.existsSync(mdPath) ? fs.statSync(mdPath).mtimeMs : 0;
        if (mdMtime && srcMtime <= mdMtime) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, changed: false, message: '桌面端沒有新變更' }));
        }
        const convScript = path.join(RENDER_SERVICE_DIR, spec.conv);
        if (!fs.existsSync(convScript)) { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: spec.conv + ' missing' })); }
        const oldSource = fs.readFileSync(srcPath);   // COW baseline for history snapshot
        // 重跑轉檔器重生 doc.md。--source 帶原始真身相對路徑（僅寫進 frontmatter 顯示用，不 re-copy）。
        const convArgs = [convScript, '--import', srcPath, docDir, '--source', doc.sourcePath || spec.src];
        const cr = await spawnAsync(venvPython(), convArgs, { env: venvSpawnEnv(), timeout: 120000, encoding: 'utf8' });
        if (cr.status !== 0) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: (cr.stderr || 'doc.md 重生失敗').slice(0, 300) }));
        }
        // edit 事件 ＋ 快照 source.*（COW）＋ 標 dirty。
        try {
          docRegistry.appendDocHistory(wctx.root, doc.id, {
            kind: 'edit', by: '老闆', summary: '更新AI記憶（讀回桌面編輯）',
            change: 'data', assets: [{ type: 'source', path: spec.src, beforeContent: oldSource }],
          });
        } catch (he) { console.error('[DESKRB] history append failed:', he.message); }
        docRegistry.setDocDirty(wctx.root, doc.id, true);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, changed: true, message: '已讀回桌面編輯並記一版異動' }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // POST /api/block-decks/:name/export — editable pptx from block deck JSON (PRES-BLOCK-02)
  const blockExportMatch = pathname.match(/^\/api\/block-decks\/([^/]+)\/export$/);
  if (blockExportMatch && req.method === 'POST') {
    const deckName = blockExportMatch[1];
    req.on('data', () => {});
    req.on('end', async () => {
      try {
        // PXW-06: workspace first, HARNESS_HOME fallback; export lands in the hit root's presentations/exports
        const hit = locateDeck(req, deckName, '.blocks.json');
        if (!hit.root) return deckNotFound(res, `block deck：${deckName}.blocks.json`, hit.tried);
        const deckData = JSON.parse(fs.readFileSync(hit.file, 'utf8'));
        const { buildEditablePptx } = require('./render-service/block-export');
        const exportDir = path.join(hit.root, 'presentations', 'exports');
        const outputPath = await buildEditablePptx(deckData, deckName, exportDir, hit.root);
        const relPath = path.relative(hit.root, outputPath).replace(/\\/g, '/');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, path: relPath, slides: (deckData.slides || []).length }));
      } catch (e) {
        console.error('[block-export] error:', e);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // ===== Doc Export API (DOC-P4-01) =====================================================
  // POST /api/doc/export-docx — convert a workspace .md file to .docx (python-docx)
  if (pathname === '/api/doc/export-docx' && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      try {
        const { mdFilePath, bpmnImages } = JSON.parse(body || '{}');
        if (!mdFilePath) { res.writeHead(400); res.end(JSON.stringify({ error: '缺少 mdFilePath' })); return; }
        const wctx = resolveWorkspace(req);
        const fullMd = path.resolve(wctx.root, mdFilePath);
        if (!fullMd.startsWith(wctx.root)) { res.writeHead(403); res.end('Access denied'); return; }
        if (!fs.existsSync(fullMd)) { res.writeHead(404); res.end(JSON.stringify({ error: '找不到檔案' })); return; }
        const stamp = Date.now();
        const tmpDocx = path.join(os.tmpdir(), 'harness_export_' + stamp + '.docx');
        const script = path.join(RENDER_SERVICE_DIR, 'md-to-docx.py');
        // Write BPMN assets to temp dir so Python can embed them. Each item is either a legacy
        // PNG dataURL string, or { png: dataURL, svg: '<svg…>' } (DOC-I6-02 true-SVG embed).
        let tmpBpmnDir = null;
        if (Array.isArray(bpmnImages) && bpmnImages.length > 0) {
          tmpBpmnDir = path.join(os.tmpdir(), 'harness_bpmn_' + stamp);
          fs.mkdirSync(tmpBpmnDir, { recursive: true });
          bpmnImages.forEach((item, idx) => {
            let pngUrl = null, svgStr = null;
            if (typeof item === 'string') pngUrl = item;
            else if (item && typeof item === 'object') { pngUrl = item.png; svgStr = item.svg; }
            if (typeof pngUrl === 'string' && pngUrl.startsWith('data:image/png;base64,')) {
              try {
                const buf = Buffer.from(pngUrl.slice('data:image/png;base64,'.length), 'base64');
                fs.writeFileSync(path.join(tmpBpmnDir, idx + '.png'), buf);
              } catch (_) {}
            }
            if (typeof svgStr === 'string' && svgStr.indexOf('<svg') !== -1) {
              try { fs.writeFileSync(path.join(tmpBpmnDir, idx + '.svg'), svgStr, 'utf8'); } catch (_) {}
            }
          });
        }
        const scriptArgs = [script, fullMd, tmpDocx];
        if (tmpBpmnDir) scriptArgs.push(tmpBpmnDir);
        execFile(venvPython(), scriptArgs, { env: venvSpawnEnv(), timeout: 60000 }, (err, _stdout, stderr) => {
          if (tmpBpmnDir) {
            try { fs.readdirSync(tmpBpmnDir).forEach(f => { try { fs.unlinkSync(path.join(tmpBpmnDir, f)); } catch (_) {} }); fs.rmdirSync(tmpBpmnDir); } catch (_) {}
          }
          if (err || !fs.existsSync(tmpDocx)) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: '匯出失敗: ' + (stderr || (err && err.message) || '未知錯誤') }));
            return;
          }
          const buf = fs.readFileSync(tmpDocx);
          try { fs.unlinkSync(tmpDocx); } catch (_) {}
          const fname = path.basename(fullMd, '.md') + '.docx';
          res.writeHead(200, {
            'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(fname),
            'Content-Length': buf.length
          });
          res.end(buf);
        });
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // POST /api/doc/export-pdf-pptx — DV-05 (SPEC-document-registry §12): render source.pptx to PDF,
  // one landscape page per slide, via the SAME Playwright print mechanism as doc's export-pdf
  // (print bootstrap ?print=pptx reuses _renderPptxInto — no LibreOffice).
  if (pathname === '/api/doc/export-pdf-pptx' && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', async () => {
      try {
        const { srcPath } = JSON.parse(body || '{}');
        if (!srcPath) { res.writeHead(400); res.end(JSON.stringify({ error: '缺少 srcPath' })); return; }
        const wctx = resolveWorkspace(req);
        const fullSrc = path.resolve(wctx.root, srcPath);
        if (!fullSrc.startsWith(wctx.root)) { res.writeHead(403); res.end('Access denied'); return; }
        if (!fs.existsSync(fullSrc)) { res.writeHead(404); res.end(JSON.stringify({ error: '找不到 source.pptx' })); return; }

        const { officeToPdf } = require('./render-service/doc-pdf');
        const printUrl = `http://localhost:${PORT}/?print=pptx`
          + `&path=${encodeURIComponent(srcPath)}`
          + `&workspace=${encodeURIComponent(wctx.root)}`;
        const pdfBuffer = await officeToPdf(printUrl);

        const fname = path.basename(fullSrc, path.extname(fullSrc)) + '.pdf';
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(fname),
          'Content-Length': pdfBuffer.length
        });
        res.end(pdfBuffer);
      } catch (e) {
        console.error('[export-pdf-pptx] error:', e);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '匯出 PDF 失敗：' + (e && e.message || e) }));
      }
    });
    return;
  }

  // POST /api/doc/export-pdf-workbook — DV-06 (SPEC-document-registry §12): render source.xlsx to
  // PDF, every sheet in order with a page-break between (Excel「匯出整本活頁簿成 PDF」standard —
  // print-view fidelity, not pixel-perfect layout). Same Playwright mechanism, no LibreOffice.
  if (pathname === '/api/doc/export-pdf-workbook' && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', async () => {
      try {
        const { srcPath } = JSON.parse(body || '{}');
        if (!srcPath) { res.writeHead(400); res.end(JSON.stringify({ error: '缺少 srcPath' })); return; }
        const wctx = resolveWorkspace(req);
        const fullSrc = path.resolve(wctx.root, srcPath);
        if (!fullSrc.startsWith(wctx.root)) { res.writeHead(403); res.end('Access denied'); return; }
        if (!fs.existsSync(fullSrc)) { res.writeHead(404); res.end(JSON.stringify({ error: '找不到 source.xlsx' })); return; }

        const { officeToPdf } = require('./render-service/doc-pdf');
        const printUrl = `http://localhost:${PORT}/?print=workbook`
          + `&path=${encodeURIComponent(srcPath)}`
          + `&workspace=${encodeURIComponent(wctx.root)}`;
        const pdfBuffer = await officeToPdf(printUrl);

        const fname = path.basename(fullSrc, path.extname(fullSrc)) + '.pdf';
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(fname),
          'Content-Length': pdfBuffer.length
        });
        res.end(pdfBuffer);
      } catch (e) {
        console.error('[export-pdf-workbook] error:', e);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '匯出 PDF 失敗：' + (e && e.message || e) }));
      }
    });
    return;
  }

  // POST /api/doc/export-pdf-fidelity — FX-A-03 (SPEC-doc-fidelity-export.md §3): render source.docx
  // to PDF via the 擬真 print bootstrap (?print=doc-fidelity reuses docx-preview + _synthDocFlowSvg —
  // same engine as _renderDocFidelity's screen preview), so BPMN drawn on top of the flowchart
  // frames shows up in the PDF too. Same Playwright mechanism as pptx/workbook above.
  if (pathname === '/api/doc/export-pdf-fidelity' && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', async () => {
      try {
        const { srcPath, docId, title } = JSON.parse(body || '{}');
        if (!srcPath) { res.writeHead(400); res.end(JSON.stringify({ error: '缺少 srcPath' })); return; }
        const wctx = resolveWorkspace(req);
        const fullSrc = path.resolve(wctx.root, srcPath);
        if (!fullSrc.startsWith(wctx.root)) { res.writeHead(403); res.end('Access denied'); return; }
        if (!fs.existsSync(fullSrc)) { res.writeHead(404); res.end(JSON.stringify({ error: '找不到 source.docx' })); return; }

        // FX-A-08: srcPath 磁碟上恆為 <docDir>/source.docx（工作複本固定命名），basename 沒意義
        // （永遠是「source」）— 原始檔名要用前端 _docDisplayName(doc) 帶來的 title（來自 doc 的
        // sourcePath front-matter），沒帶才退回 basename。
        const titleName = title || path.basename(fullSrc, path.extname(fullSrc));

        const { officeToPdf } = require('./render-service/doc-pdf');
        const printUrl = `http://localhost:${PORT}/?print=doc-fidelity`
          + `&path=${encodeURIComponent(srcPath)}`
          + `&docId=${encodeURIComponent(docId || '')}`
          + `&workspace=${encodeURIComponent(wctx.root)}`
          + `&title=${encodeURIComponent(titleName)}`;
        let pdfBuffer = await officeToPdf(printUrl);
        // FX-A-08: Chromium's page.pdf() can't set /Author, so post-process the metadata dict via
        // pikepdf (page content bytes untouched). /Title already matches document.title client-side
        // (initDocFidelityPrintMode); rewritten here too as a second guarantee.
        const tmpPdf = path.join(os.tmpdir(), 'harness_fidelity_pdf_' + Date.now() + '_' + Math.random().toString(36).slice(2) + '.pdf');
        try {
          fs.writeFileSync(tmpPdf, pdfBuffer);
          const metaScript = path.join(RENDER_SERVICE_DIR, 'pdf-metadata.py');
          const mr = await spawnAsync(venvPython(),
            [metaScript, tmpPdf, '--title', titleName, '--author', 'Hana 特助辦公室 (Hana Assistant Office)'],
            { env: venvSpawnEnv(), timeout: 30000, encoding: 'utf8' });
          if (mr.status === 0) {
            pdfBuffer = fs.readFileSync(tmpPdf);
          } else {
            console.error('[export-pdf-fidelity] pdf-metadata failed:', mr.stderr);
          }
        } finally {
          try { fs.unlinkSync(tmpPdf); } catch (_) {}
        }

        const fname = titleName + '.pdf';
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(fname),
          'Content-Length': pdfBuffer.length
        });
        res.end(pdfBuffer);
      } catch (e) {
        console.error('[export-pdf-fidelity] error:', e);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '匯出 PDF 失敗：' + (e && e.message || e) }));
      }
    });
    return;
  }

  // POST /api/doc/export-docx-fidelity — FX-B (SPEC-doc-fidelity-export.md §4): 擬真 docx 交付檔.
  // Front-end renders each rebuilt assets/*.bpmn to a high-res PNG (bpmn-js) and POSTs them here;
  // docx-bpmn-bake.py takes source.docx as base and swaps ONLY the recognised flowchart drawings'
  // media to the BPMN raster (extent resized to keep frame width) — everything else byte-identical.
  // Output → .documents/<id>/exports/<title>.fidelity.docx; source.docx (真身) is NOT touched.
  if (pathname === '/api/doc/export-docx-fidelity' && req.method === 'POST') {
    let body = '';
    req.on('data', d => { body += d; if (body.length > 80 * 1024 * 1024) req.destroy(); });
    req.on('end', async () => {
      let tmpDir = null;
      try {
        const { srcPath, title, images, docId, bakeIntoSource } = JSON.parse(body || '{}');
        if (!srcPath) { res.writeHead(400); res.end(JSON.stringify({ error: '缺少 srcPath' })); return; }
        if (!Array.isArray(images) || !images.length) {
          res.writeHead(400); res.end(JSON.stringify({ error: '沒有可烤入的流程圖（BPMN）' })); return;
        }
        const wctx = resolveWorkspace(req);
        const fullSrc = path.resolve(wctx.root, srcPath);
        if (!fullSrc.startsWith(wctx.root)) { res.writeHead(403); res.end('Access denied'); return; }
        if (!fs.existsSync(fullSrc)) { res.writeHead(404); res.end(JSON.stringify({ error: '找不到 source.docx' })); return; }

        const bake = path.join(RENDER_SERVICE_DIR, 'docx-bpmn-bake.py');
        if (!fs.existsSync(bake)) { res.writeHead(500); res.end(JSON.stringify({ error: 'docx-bpmn-bake.py 不存在' })); return; }

        const docDir     = path.dirname(fullSrc);
        const exportsDir = path.join(docDir, 'exports');
        fs.mkdirSync(exportsDir, { recursive: true });
        tmpDir = path.join(docDir, '_bake_tmp_' + Date.now());
        fs.mkdirSync(tmpDir, { recursive: true });

        // decode each PNG dataURL to disk; build the bake manifest (stem = load-bearing imageN)
        const manImages = [];
        for (const it of images) {
          const stem = String(it && it.stem || '').replace(/[^A-Za-z0-9_]/g, '');
          const m = String(it && it.png || '').match(/^data:image\/png;base64,(.+)$/i);
          if (!stem || !m) continue;
          const pngPath = path.join(tmpDir, stem + '.png');
          fs.writeFileSync(pngPath, Buffer.from(m[1], 'base64'));
          manImages.push({ stem, png: pngPath, w: it.w || 0, h: it.h || 0 });
        }
        if (!manImages.length) { res.writeHead(400); res.end(JSON.stringify({ error: '流程圖影像解析失敗' })); return; }
        const manifestPath = path.join(tmpDir, 'manifest.json');
        fs.writeFileSync(manifestPath, JSON.stringify({ images: manImages }), 'utf8');

        const safeTitle = String(title || path.basename(fullSrc, path.extname(fullSrc)) || 'document')
          .replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
        const outName = safeTitle + '.fidelity.docx';
        const outPath = path.join(exportsDir, outName);

        const run = await spawnAsync(
          venvPython(), [bake, '--docx', fullSrc, '--out', outPath, '--manifest', manifestPath],
          { env: venvSpawnEnv(), timeout: 120000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
        );
        let report = {};
        try { report = JSON.parse((run.stdout || '').trim() || '{}'); } catch (e) {}
        if (run.status !== 0 || !report.ok || !fs.existsSync(outPath)) {
          console.error('[export-docx-fidelity] bake failed:', run.stderr || run.stdout);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: '烤入 BPMN 失敗：' + (report.error || run.stderr || '未知錯誤'), report }));
          return;
        }

        // 生成型 docx（doc-new）：流程圖是 BPMN_image<n> 書籤佔位，bake 走「插入 inline 圖」而非「換圖元」。
        // 這種 source.docx 是「doc.md 才是真身」的可重烤衍生交付物 → 就地把流程圖烤進 source.docx 本身，
        // 桌面 Word 直接開 source.docx 也看得到圖（與 .fidelity.docx 一致）。冪等（bake 重烤前先清該段）。
        // 匯入型（EMF 置換、真身寫回）刻意不在此觸碰 source.docx——那是 FX-C 帶快照＋顯式確認的破壞性動作。
        const inserted = Array.isArray(report.inserted) ? report.inserted.length : 0;
        const replaced = Array.isArray(report.replaced) ? report.replaced.length : 0;
        if (inserted > 0 && replaced === 0) {
          const run2 = await spawnAsync(
            venvPython(), [bake, '--docx', fullSrc, '--in-place', '--manifest', manifestPath],
            { env: venvSpawnEnv(), timeout: 120000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
          );
          let rep2 = {};
          try { rep2 = JSON.parse((run2.stdout || '').trim() || '{}'); } catch (e) {}
          if (run2.status !== 0 || !rep2.ok) {
            // 非致命：.fidelity.docx 已產出可交付；就地烤 source.docx 失敗只記 log，不擋下載。
            console.error('[export-docx-fidelity] in-place bake source.docx failed:', run2.stderr || run2.stdout);
          } else {
            console.log(`[export-docx-fidelity] source.docx baked in-place (inserted ${(rep2.inserted || []).length})`);
          }
        }

        // FX-C（匯入型真身寫回，spec §5／TASK §FX3）：置換路（replaced>0）刻意不自動觸碰 source.docx——
        // 客戶原檔是破壞性覆寫，只在指揮官顯式勾選「烤 BPMN 進真身」（bakeIntoSource:true，前端已跳確認
        // 對話框）才動手。動手前先快照舊 source.docx（COW baseline，走既有 registry 歷史機制，同
        // refresh-from-source :3241-3248 的作法）→ 可從版本歷史還原；成功後標「已變更」(dirty)。
        let inPlaceTruth = null;
        if (bakeIntoSource && replaced > 0) {
          if (!docId) {
            inPlaceTruth = { ok: false, error: '缺少 docId，無法記錄版本快照' };
          } else {
            const reg = docRegistry.readRegistry(wctx.root);
            const doc = reg.documents.find(d => d.id === docId);
            if (!doc) {
              inPlaceTruth = { ok: false, error: 'document not found: ' + docId };
            } else {
              try {
                const oldSource = fs.readFileSync(fullSrc);   // COW baseline BEFORE overwrite
                const run3 = await spawnAsync(
                  venvPython(), [bake, '--docx', fullSrc, '--in-place', '--manifest', manifestPath],
                  { env: venvSpawnEnv(), timeout: 120000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
                );
                let rep3 = {};
                try { rep3 = JSON.parse((run3.stdout || '').trim() || '{}'); } catch (e) {}
                if (run3.status !== 0 || !rep3.ok) {
                  console.error('[export-docx-fidelity] FX-C in-place bake failed:', run3.stderr || run3.stdout);
                  inPlaceTruth = { ok: false, error: rep3.error || run3.stderr || '烤入真身失敗' };
                } else {
                  docRegistry.appendDocHistory(wctx.root, doc.id, {
                    kind: 'edit', by: '老闆', summary: '烤 BPMN 進真身（source.docx，已自動快照可還原）',
                    change: 'data', assets: [{ type: 'source', path: 'source.docx', beforeContent: oldSource }],
                  });
                  docRegistry.setDocDirty(wctx.root, doc.id, true);
                  inPlaceTruth = { ok: true, replaced: (rep3.replaced || []).length };
                  console.log(`[export-docx-fidelity] FX-C source.docx baked in-place (replaced ${(rep3.replaced || []).length})`);
                }
              } catch (e3) {
                console.error('[export-docx-fidelity] FX-C error:', e3);
                inPlaceTruth = { ok: false, error: e3.message };
              }
            }
          }
        }

        const buf = fs.readFileSync(outPath);
        res.writeHead(200, {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(outName),
          'Content-Length': buf.length,
          'X-Bake-Replaced': String(replaced + inserted),
          'X-Bake-Skipped': encodeURIComponent(JSON.stringify(report.skipped || [])),
          'X-Bake-InPlace-Truth': inPlaceTruth ? encodeURIComponent(JSON.stringify(inPlaceTruth)) : '',
        });
        res.end(buf);
      } catch (e) {
        console.error('[export-docx-fidelity] error:', e);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '匯出擬真 docx 失敗：' + (e && e.message || e) }));
      } finally {
        if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {} }
      }
    });
    return;
  }

  // ===== Meeting Transcriber API (G3, SPEC-meeting-transcriber §7) =====================
  // Each meeting lives in <workspace>/.harness/runtime/meetings/<meetingId>/ (file-based, survives
  // restart — same spirit as chat_history). All python spawns use venvPython() + venvSpawnEnv().

  // POST /api/meeting/start — create meetingDir + initial meta + spawn meeting_record.py
  if (pathname === '/api/meeting/start' && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const { spawn } = require('child_process');
        const opts = JSON.parse(body || '{}');
        const source = ['mic', 'loopback', 'both'].includes(opts.source) ? opts.source : 'both';
        const model = opts.model || 'medium';
        const lang = opts.lang || 'zh';
        const meetingId = 'meeting_' + Date.now();
        const meetingDir = path.join(wctx.harnessDir, 'runtime', 'meetings', meetingId);
        fs.mkdirSync(meetingDir, { recursive: true });
        // AT2-a: opts.topicId (may be '', '__none__', or a specific id) resolves via the current
        // workspace's merged topic list + defaultTopicId; an explicit opts.prompt still wins.
        const topicResolved = audioTopics.resolvePromptForRequest(HARNESS_HOME, wctx.root, opts.topicId);
        const promptToUse = opts.prompt || (topicResolved && topicResolved.prompt) || null;
        const meta = {
          meetingId, title: (opts.title || '').trim() || ('會議 ' + new Date().toLocaleString('zh-TW')),
          source, model, lang, startedAt: new Date().toISOString(), finishedAt: null,
          status: 'recording', workspace: wctx.root,
          topicId: (topicResolved && topicResolved.topic && topicResolved.topic.id) || null, prompt: promptToUse,
        };
        fs.writeFileSync(path.join(meetingDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
        meetingsIndex.syncDir(meetingDir);
        meetingGitCommit(path.dirname(meetingDir), meetingId, 'started', 'Hana');
        const args = ['-u', path.join(RENDER_SERVICE_DIR, 'meeting_record.py'),
          '--dir', meetingDir, '--source', source, '--model', model, '--lang', lang];
        if (promptToUse) { args.push('--prompt', String(promptToUse)); }
        const child = spawn(venvPython(), args, { env: venvSpawnEnv(), windowsHide: true });
        let errTail = '';
        child.stderr.on('data', d => { errTail += d.toString(); if (errTail.length > 4000) errTail = errTail.slice(-4000); });
        child.on('exit', (code) => {
          const e = meetingProcs.get(meetingId);
          if (e) { e.exited = true; e.exitCode = code; }
          console.log(`[Meeting] ${meetingId} recorder exited code=${code}`);
          // MTG-ABRT-01: 沒按停止就退出＝靜默中斷 → 當場標 aborted + 附真因 + 推 Telegram，
          // 前端輪詢（mtgPollTranscript）下一拍就會跳出紅色警告列，不必等指揮官事後翻檔案。
          markMeetingAbortedIfCrashed(meetingId, meetingDir, code, errTail, wctx);
        });
        child.on('error', (err) => {
          console.error('[Meeting] spawn error:', err.message);
          // MTG-ABRT-01: spawn 失敗（例：venv python 不在）不會觸發 'exit'，不接這裡的話畫面會
          // 永遠停在「錄製中」——跟行程中途死掉是同一種症狀，同樣要跟指揮官講。
          markMeetingAbortedIfCrashed(meetingId, meetingDir, null, '', wctx, '錄製程式啟動失敗：' + err.message);
        });
        meetingProcs.set(meetingId, { child, meetingDir, title: meta.title, errTailRef: () => errTail });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, meetingId, meta }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // ── MTGT: 逐字稿文件匯入（docx/txt）樣板解析 + 預覽確認（spec §11）──────────────────────────
  // POST /api/meeting/import — MTG-IMP-03: 匯入既有音檔/字幕 → 標準 meeting 目錄 → 觸發既有 finalize。
  // 兩種輸入擇一：本地路徑 { path }（大檔免上傳，只讀不複製）或 base64 上傳 { dataUrl, filename }
  // （沿用 /api/chat/upload 的 no-multipart-dep 慣例）。副檔名白名單分派：audio→STT、subtitle→純解析。
  // 大檔採「先回 meetingId、背景轉錄」，meta.status（importing→transcribing→done/error）供前端輪詢。
  if (pathname === '/api/meeting/import' && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    const MAX_BODY = 220 * 1024 * 1024;   // base64 上傳上限（~160MB 原始檔）；更大檔請用本地路徑模式
    let body = '';
    let tooBig = false;
    req.on('data', c => {
      if (tooBig) return;
      body += c;
      if (body.length > MAX_BODY) {
        tooBig = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: '上傳檔案過大，請改用本地路徑模式（大檔免上傳）' }));
        req.destroy();
      }
    });
    req.on('end', async () => {
      if (tooBig) return;
      try {
        const { spawn } = require('child_process');
        const opts = JSON.parse(body || '{}');
        const AUDIO_EXTS = ['.mp3', '.mp4', '.m4a', '.wav'];
        const SUB_EXTS = ['.vtt', '.srt'];
        const DOC_EXTS = ['.docx', '.txt'];   // MTGT: 樣板解析 + 預覽確認（spec §11）
        const lang = opts.lang || 'zh';
        const model = opts.model || 'medium';
        const templateId = String(opts.templateId || 'none');

        // 決定來源：本地路徑（只讀）或 base64 上傳（存進 meetingDir/source.<ext>）。
        let ext = '', origin = '', localPath = null, uploadBuf = null;
        if (opts.path) {
          localPath = String(opts.path);
          origin = localPath;
          ext = path.extname(localPath).toLowerCase();
        } else if (opts.dataUrl) {
          let safeName = path.basename(String(opts.filename || 'import'))
            .replace(/[\\/]/g, '_').replace(/[\x00-\x1f<>:"|?*]/g, '_');
          if (!safeName || safeName === '.' || safeName.includes('..')) safeName = 'import';
          origin = safeName;
          ext = path.extname(safeName).toLowerCase();
          const m = String(opts.dataUrl).match(/^data:[^;,]*(?:;base64)?,([\s\S]*)$/);
          const b64 = m ? m[1] : String(opts.dataUrl);
          try { uploadBuf = Buffer.from(b64, 'base64'); } catch (e) { uploadBuf = null; }
          if (!uploadBuf || !uploadBuf.length) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ ok: false, error: '上傳內容空白或格式錯誤' }));
          }
        } else {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: '需要 file（上傳）或 path（本地路徑）' }));
        }

        const kind = AUDIO_EXTS.includes(ext) ? 'audio' : (SUB_EXTS.includes(ext) ? 'subtitle' : (DOC_EXTS.includes(ext) ? 'document' : null));
        if (!kind) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: '不支援的格式（僅 mp3/mp4/m4a/wav/vtt/srt/docx/txt）' }));
        }
        if (localPath && !fs.existsSync(localPath)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: '找不到本地檔案：' + localPath }));
        }

        const meetingId = 'meeting_' + Date.now();
        const meetingDir = path.join(wctx.harnessDir, 'runtime', 'meetings', meetingId);
        fs.mkdirSync(meetingDir, { recursive: true });
        let sourcePath = localPath;
        if (uploadBuf) {
          sourcePath = path.join(meetingDir, 'source' + ext);   // 只有上傳才落地；本地路徑不複製
          fs.writeFileSync(sourcePath, uploadBuf);
        }
        const meta = {
          meetingId,
          title: (opts.title || '').trim() || ('匯入 ' + new Date().toLocaleString('zh-TW')),
          source: 'import', origin, importKind: kind, model, lang,
          startedAt: new Date().toISOString(), finishedAt: null,
          status: 'importing', workspace: wctx.root,
        };
        if (kind === 'document') meta.templateId = templateId;
        const metaPath = path.join(meetingDir, 'meta.json');
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
        meetingsIndex.syncDir(meetingDir);
        meetingGitCommit(path.dirname(meetingDir), meetingId, 'import started', 'Hana');

        // MTGT-5: docx/txt 走純文字樣板解析，同步完成（無 STT，很快），不需背景 child process。
        if (kind === 'document') {
          const templatesDir = path.join(GLOBAL_KNOWLEDGE_DIR, 'transcript-templates');
          const script = path.join(RENDER_SERVICE_DIR, 'transcript_template.py');
          const run = await spawnAsync(venvPython(), [script, '--action', 'import-text', '--source', sourcePath, '--template-id', templateId, '--templates-dir', templatesDir],
            { env: venvSpawnEnv(), timeout: 60000, encoding: 'utf8' });
          let result;
          if (run.status === 0) { try { result = JSON.parse((run.stdout || '').trim()); } catch (e) { result = { ok: false, error: '解析輸出失敗' }; } }
          else { result = { ok: false, error: (run.stderr || '匯入失敗').slice(-500) }; }
          if (!result.ok) {
            meta.status = 'error'; meta.error = result.error || '匯入失敗';
            fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
            meetingsIndex.syncDir(meetingDir);
            console.log(`[Meeting] ${meetingId} import (document) failed: ${meta.error}`);
          } else {
            fs.writeFileSync(path.join(meetingDir, 'transcript.txt'), result.transcript || '', 'utf8');
            meta.status = 'done'; meta.finishedAt = new Date().toISOString();
            fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
            meetingsIndex.syncDir(meetingDir);
            meetingGitCommit(path.dirname(meetingDir), meetingId, 'import (document) done', 'Hana');
            finalizeMeetingSummary(meetingId, meetingDir, wctx).catch(e => console.error('[Meeting] import summary error:', e.message));
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, meetingId, meta }));
        }

        const args = ['-u', path.join(RENDER_SERVICE_DIR, 'meeting_import.py'),
          '--dir', meetingDir, '--source', sourcePath, '--kind', kind, '--lang', lang, '--model', model];
        const child = spawn(venvPython(), args, { env: venvSpawnEnv(), windowsHide: true });
        let errTail = '';
        child.stderr.on('data', d => { errTail += d.toString(); if (errTail.length > 4000) errTail = errTail.slice(-4000); });
        child.on('exit', (code) => {
          console.log(`[Meeting] ${meetingId} import (${kind}) exited code=${code}`);
          if (code === 0) {
            meetingsIndex.syncDir(meetingDir);   // python 自己把 status 寫成 done／error，這裡補上目錄
            // transcript.txt 就緒 → 完全重用既有多模型摘要（best-effort，比照錄製收尾）。
            finalizeMeetingSummary(meetingId, meetingDir, wctx).catch(e => console.error('[Meeting] import summary error:', e.message));
          } else {
            // python 通常已把 status 寫成 error；保底再標一次，附 errTail 尾巴供前端顯示。
            try {
              const mp = path.join(meetingDir, 'meta.json');
              const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
              if (m.status !== 'error') { m.status = 'error'; m.error = (errTail || 'import failed').slice(-500); fs.writeFileSync(mp, JSON.stringify(m, null, 2), 'utf8'); }
              meetingsIndex.syncDir(meetingDir);
            } catch (e) {}
          }
        });
        child.on('error', (err) => { console.error('[Meeting] import spawn error:', err.message); });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, meetingId, meta }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // POST /api/meeting/stop — write STOP control file, wait for graceful finalise, then summarise
  if (pathname === '/api/meeting/stop' && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', async () => {
      try {
        const { meetingId } = JSON.parse(body || '{}');
        const meetingDir = path.join(wctx.harnessDir, 'runtime', 'meetings', meetingId);
        if (!fs.existsSync(meetingDir)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: false, error: 'meeting not found' }));
        }
        fs.writeFileSync(path.join(meetingDir, 'STOP'), '');   // §8 graceful stop signal
        const metaPath = path.join(meetingDir, 'meta.json');
        let meta = null;
        const procEntry = meetingProcs.get(meetingId);
        for (let i = 0; i < 60; i++) {                          // up to ~30s for the recorder to drain
          await new Promise(r => setTimeout(r, 500));
          try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (e) {}
          if (meta && meta.status === 'done') break;
          // If the proc already exited (orphan from prior deploy), no need to keep waiting
          if (procEntry && procEntry.exited) break;
        }
        // Process died without cleanly writing done → mark aborted so frontend can unblock
        if (!meta || meta.status === 'recording') {
          const now = new Date().toISOString();
          meta = Object.assign(meta || {}, { status: 'aborted', finishedAt: now });
          try { fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8'); } catch (e) {}
          console.log(`[Meeting] stop: ${meetingId} proc exited without done → marked aborted`);
        }
        meetingsIndex.syncDir(meetingDir);
        meetingProcs.delete(meetingId);
        meetingGitCommit(path.join(wctx.harnessDir, 'runtime', 'meetings'), meetingId, 'stopped', 'Hana');
        // G3: summarise + write to chat_history asynchronously (don't block the response).
        finalizeMeetingSummary(meetingId, meetingDir, wctx).catch(e => console.error('[Meeting] summary error:', e.message));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, meta }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // GET /api/meetings — list this workspace's meetings (newest first)
  if (pathname === '/api/meetings' && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    // IDX-MTG：讀 <ws>/.harness/index/meetings.json（目錄不可用時自動走非同步掃資料夾保底）
    meetingsIndex.listAll(wctx.root).then(r => {
      const h = { 'Content-Type': 'application/json' };
      if (r.fallback) h['X-Index-Fallback'] = '1';
      res.writeHead(200, h);
      res.end(JSON.stringify({ meetings: r.items }));
    }).catch(e => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    });
    return;
  }

  // GET /api/meeting/:id/transcript — live tail (frontend polls while recording)
  const mtgTxMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/transcript$/);
  if (mtgTxMatch && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const meetingDir = path.join(wctx.harnessDir, 'runtime', 'meetings', mtgTxMatch[1]);
    let transcript = '', labeled = null, corrected = null, meta = {}, partial = null;
    try { transcript = fs.readFileSync(path.join(meetingDir, 'transcript.txt'), 'utf8'); } catch (e) {}
    try { labeled = fs.readFileSync(path.join(meetingDir, 'transcript.labeled.txt'), 'utf8'); } catch (e) {}
    // MTG-CVW-01：校正稿（MCR1 產出），無則 null → 前端無校正版時不顯切換鈕。
    try { corrected = fs.readFileSync(path.join(meetingDir, 'transcript.corrected.txt'), 'utf8'); } catch (e) {}
    try { meta = JSON.parse(fs.readFileSync(path.join(meetingDir, 'meta.json'), 'utf8')); } catch (e) {}
    // MTG-P4-03：即時逐字（VAD 斷句前的暫定文字），錄製中才有意義；原子寫入見 meeting_record.py write_partial。
    try { partial = JSON.parse(fs.readFileSync(path.join(meetingDir, 'partial.json'), 'utf8')); } catch (e) {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ transcript, labeled, corrected, meta, partial }));
    return;
  }

  // GET /api/meeting/:id/audio — MTG-PLAY-01: serve audio.wav for playback, with HTTP Range support
  // (206 Partial Content) so <audio> can seek/scrub. Same Range pattern as the exports/<file> route above.
  const mtgAudioMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/audio$/);
  if (mtgAudioMatch && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const meetingsDir = path.join(wctx.harnessDir, 'runtime', 'meetings');
    const meetingDir = path.join(meetingsDir, mtgAudioMatch[1]);
    const filePath = path.join(meetingDir, 'audio.wav');
    if (!isPathSafe(meetingDir, path.resolve(meetingsDir)) || !fs.existsSync(filePath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: '找不到錄音檔' }));
    }
    const stat = fs.statSync(filePath);
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(range);
      let start = m && m[1] ? parseInt(m[1], 10) : 0;
      let end = m && m[2] ? parseInt(m[2], 10) : stat.size - 1;
      if (isNaN(start) || start < 0) start = 0;
      if (isNaN(end) || end >= stat.size) end = stat.size - 1;
      if (start > end) { res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }); return res.end(); }
      res.writeHead(206, {
        'Content-Type': 'audio/wav',
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': stat.size, 'Accept-Ranges': 'bytes' });
      fs.createReadStream(filePath).pipe(res);
    }
    return;
  }

  // POST /api/meeting/:id/diarize — speaker separation (needs HF_TOKEN; may take minutes)
  const mtgDiaMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/diarize$/);
  if (mtgDiaMatch && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    const diaChunks = [];
    req.on('data', (d) => { diaChunks.push(d); });
    req.on('end', () => {
      const meetingDir = path.join(wctx.harnessDir, 'runtime', 'meetings', mtgDiaMatch[1]);
      if (!process.env.HF_TOKEN) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'HF_TOKEN 未設定，無法執行語者分離（請先設環境變數並同意 pyannote 條款）。' }));
      }
      // 發言人數提示（§6.1）：可選；數的是「會發言的人」，不是與會人頭。留空 → 自動。
      let speakers = null;
      try { speakers = JSON.parse(Buffer.concat(diaChunks).toString() || '{}').speakers; } catch (e) {}
      const diaArgs = ['-u', path.join(RENDER_SERVICE_DIR, 'diarize.py'), '--dir', meetingDir];
      const nSpk = parseInt(speakers, 10);
      if (Number.isInteger(nSpk) && nSpk > 0) diaArgs.push('--speakers', String(nSpk));
      const { spawn } = require('child_process');
      const child = spawn(venvPython(), diaArgs,
        { env: venvSpawnEnv() });   // HF_TOKEN flows via process.env; diarize.py never logs it
      let out = '', err = '';
      child.stdout.on('data', d => { out += d.toString(); });
      child.stderr.on('data', d => { err += d.toString(); if (err.length > 4000) err = err.slice(-4000); });
      child.on('exit', (code) => {
        if (code === 0) {
          let result = {}; try { result = JSON.parse(out.trim()); } catch (e) {}
          let labeled = ''; try { labeled = fs.readFileSync(path.join(meetingDir, 'transcript.labeled.txt'), 'utf8'); } catch (e) {}
          meetingGitCommit(path.dirname(meetingDir), mtgDiaMatch[1], 'diarized', 'Hana');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result, labeled }));
        } else {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: (err || 'diarize failed').slice(-1500), code }));
        }
      });
      child.on('error', (e) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      });
    });
    return;
  }

  // POST /api/meeting/:id/remap — post-meeting rename 人員A=王經理,人員B=李工
  const mtgRemapMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/remap$/);
  if (mtgRemapMatch && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const { map } = JSON.parse(body || '{}');
        const meetingDir = path.join(wctx.harnessDir, 'runtime', 'meetings', mtgRemapMatch[1]);
        const { spawn } = require('child_process');
        const child = spawn(venvPython(), ['-u', path.join(RENDER_SERVICE_DIR, 'diarize.py'), 'remap', '--dir', meetingDir, '--map', String(map || '')],
          { env: venvSpawnEnv() });
        let out = '', err = '';
        child.stdout.on('data', d => { out += d.toString(); });
        child.stderr.on('data', d => { err += d.toString(); });
        child.on('exit', (code) => {
          if (code === 0) {
            let labeled = ''; try { labeled = fs.readFileSync(path.join(meetingDir, 'transcript.labeled.txt'), 'utf8'); } catch (e) {}
            meetingGitCommit(path.dirname(meetingDir), mtgRemapMatch[1], 'remapped', '老闆');
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, labeled }));
          } else {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: (err || 'remap failed').slice(-1000), code }));
          }
        });
        child.on('error', (e) => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: e.message })); });
      } catch (e) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      }
    });
    return;
  }

  // ── Meeting Management APIs (G9-W2, G10-W3, G11-W4, G12-W5) ──────────────────────────

  // DELETE /api/meeting/:id — hard delete dir + git "removed" commit (G9/W2, G10/W3)
  const mtgDelMatch = pathname.match(/^\/api\/meeting\/([^/]+)$/);
  if (mtgDelMatch && req.method === 'DELETE') {
    const wctx = resolveWorkspace(req);
    const meetingId = mtgDelMatch[1];
    const meetingsDir = path.join(wctx.harnessDir, 'runtime', 'meetings');
    const meetingDir = path.join(meetingsDir, meetingId);
    try {
      if (!fs.existsSync(meetingDir)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'meeting not found' }));
      }
      fs.rmSync(meetingDir, { recursive: true, force: true });
      meetingsIndex.syncRemove(meetingDir);
      meetingGitCommit(meetingsDir, meetingId, 'removed', '老闆');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // PUT /api/meeting/:id/meta — update title/tags/speakers (G9/W2)
  const mtgMetaMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/meta$/);
  if (mtgMetaMatch && req.method === 'PUT') {
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const upd = JSON.parse(body || '{}');
        const meetingsDir = path.join(wctx.harnessDir, 'runtime', 'meetings');
        const meetingDir = path.join(meetingsDir, mtgMetaMatch[1]);
        const metaPath = path.join(meetingDir, 'meta.json');
        let meta = {};
        try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (e) {}
        if (upd.title !== undefined) meta.title = upd.title;
        if (upd.tags !== undefined) meta.tags = Array.isArray(upd.tags) ? upd.tags : [];
        if (upd.speakers !== undefined) meta.speakers = upd.speakers;
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
        meetingsIndex.syncDir(meetingDir);
        meetingGitCommit(meetingsDir, mtgMetaMatch[1], 'meta updated', '老闆');
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, meta }));
      } catch (e) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: e.message })); }
    });
    return;
  }

  // PUT /api/meeting/:id/transcript — save corrected transcript → commit (W5/W3)
  const mtgTxPutMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/transcript$/);
  if (mtgTxPutMatch && req.method === 'PUT') {
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const { content } = JSON.parse(body || '{}');
        const meetingsDir = path.join(wctx.harnessDir, 'runtime', 'meetings');
        const meetingDir = path.join(meetingsDir, mtgTxPutMatch[1]);
        fs.writeFileSync(path.join(meetingDir, 'transcript.txt'), content || '', 'utf8');
        meetingGitCommit(meetingsDir, mtgTxPutMatch[1], 'transcript edited', '老闆');
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true }));
      } catch (e) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: e.message })); }
    });
    return;
  }

  // PUT /api/meeting/:id/summary — save edited summary → commit (G11/W4/W3)
  const mtgSumPutMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/summary$/);
  if (mtgSumPutMatch && req.method === 'PUT') {
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const { content } = JSON.parse(body || '{}');
        const meetingsDir = path.join(wctx.harnessDir, 'runtime', 'meetings');
        const meetingDir = path.join(meetingsDir, mtgSumPutMatch[1]);
        fs.writeFileSync(path.join(meetingDir, 'summary.md'), content || '', 'utf8');
        meetingGitCommit(meetingsDir, mtgSumPutMatch[1], 'summary edited', '老闆');
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true }));
      } catch (e) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: e.message })); }
    });
    return;
  }

  // PUT /api/meeting/:id/actions — save edited Action items → commit (G11/W4/W3)
  const mtgActPutMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/actions$/);
  if (mtgActPutMatch && req.method === 'PUT') {
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const { actions } = JSON.parse(body || '{}');
        const meetingsDir = path.join(wctx.harnessDir, 'runtime', 'meetings');
        const meetingDir = path.join(meetingsDir, mtgActPutMatch[1]);
        fs.writeFileSync(path.join(meetingDir, 'actions.json'), JSON.stringify(actions || [], null, 2), 'utf8');
        meetingGitCommit(meetingsDir, mtgActPutMatch[1], 'actions edited', '老闆');
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true }));
      } catch (e) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: e.message })); }
    });
    return;
  }

  // POST /api/meeting/:id/correct — MCR1: 單一模型逐字稿校正（只修辨識錯字，另存 transcript.corrected.txt）
  const mtgCorrectMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/correct$/);
  if (mtgCorrectMatch && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    const meetingId = mtgCorrectMatch[1];
    const meetingsDir = path.join(wctx.harnessDir, 'runtime', 'meetings');
    const meetingDir = path.join(meetingsDir, meetingId);
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(meetingDir, 'meta.json'), 'utf8')); } catch (e) {}
    let baseCheck = '';
    try { baseCheck = fs.readFileSync(path.join(meetingDir, 'transcript.labeled.txt'), 'utf8'); } catch (e) {}
    if (!baseCheck.trim()) { try { baseCheck = fs.readFileSync(path.join(meetingDir, 'transcript.txt'), 'utf8'); } catch (e) {} }
    if (!baseCheck.trim()) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: '逐字稿為空，無法校正' }));
    }
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      let opts = {};
      try { opts = JSON.parse(body || '{}'); } catch (e) {}
      if (_meetingCorrectInFlight.has(meetingId)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, status: 'already-running' }));
      }
      const runId = String(Date.now());
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'processing', runId }));
      _meetingCorrectInFlight.add(meetingId);
      correctMeetingTranscript(meetingId, meetingDir, meta, { model: opts.model || DEFAULT_MEETING_MODEL, wsRoot: wctx.root, runId })
        .catch(e => console.error('[Meeting] correct error:', e.message))
        .finally(() => _meetingCorrectInFlight.delete(meetingId));
    });
    return;
  }

  // POST /api/meeting/:id/summarize — Claude → summary.md + actions.json (G11/W4)
  const mtgSumRunMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/summarize$/);
  if (mtgSumRunMatch && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    const meetingId = mtgSumRunMatch[1];
    const meetingsDir = path.join(wctx.harnessDir, 'runtime', 'meetings');
    const meetingDir = path.join(meetingsDir, meetingId);
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(meetingDir, 'meta.json'), 'utf8')); } catch (e) {}
    // MTG-COR-03: 有校正版就吃校正版（corrected → labeled → raw）
    let transcript = '';
    try { transcript = fs.readFileSync(path.join(meetingDir, 'transcript.corrected.txt'), 'utf8'); } catch (e) {}
    if (!transcript.trim()) { try { transcript = fs.readFileSync(path.join(meetingDir, 'transcript.labeled.txt'), 'utf8'); } catch (e) {} }
    if (!transcript.trim()) { try { transcript = fs.readFileSync(path.join(meetingDir, 'transcript.txt'), 'utf8'); } catch (e) {} }
    if (!transcript.trim()) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: '逐字稿為空，無法產摘要' }));
    }
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      let sumOpts = {};
      try { sumOpts = JSON.parse(body || '{}'); } catch (e) {}
      if (_meetingSummarizeInFlight.has(meetingId)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, status: 'already-running' }));
      }
      const runId = String(Date.now());   // MTG-SUM-14: returned so the poller can confirm THIS run finished (vs. reading a stale prior run's data)
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'processing', runId }));
      _meetingSummarizeInFlight.add(meetingId);
      meetingSummarizeToFiles(meetingId, meetingDir, meetingsDir, meta, transcript, wctx, {
        models: sumOpts.models, mode: sumOpts.mode, chosenModel: sumOpts.chosenModel, parts: sumOpts.parts, runId
      }).catch(e => console.error('[Meeting] summarize error:', e.message))
        .finally(() => _meetingSummarizeInFlight.delete(meetingId));
    });
    return;
  }

  // POST /api/meeting/:id/summary/finalize — MTG-SUM-03 收尾: pick/merge from ALREADY-generated
  // versions (no re-run of models for pick). body { mode:'pick'|'merge', chosenModel? }
  const mtgFinMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/summary\/finalize$/);
  if (mtgFinMatch && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    const meetingId = mtgFinMatch[1];
    const meetingsDir = path.join(wctx.harnessDir, 'runtime', 'meetings');
    const meetingDir = path.join(meetingsDir, meetingId);
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(meetingDir, 'meta.json'), 'utf8')); } catch (e) {}
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      let opts = {};
      try { opts = JSON.parse(body || '{}'); } catch (e) {}
      const okParsed = _loadMeetingVersionsForFinalize(meetingDir, meta);
      const versions = (meta.summary && Array.isArray(meta.summary.versions)) ? meta.summary.versions : [];
      if (!okParsed.length) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: '尚無可用的模型版本，請先產生摘要' }));
      }
      const title = meta.title || meetingId;
      _finalizeMeetingSummary({ meetingId, meetingDir, meetingsDir, title, okParsed, versions, mode: opts.mode || 'pick', chosenModel: opts.chosenModel, wsRoot: wctx.root, actor: '老闆' })
        .then(fin => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, mode: fin.mode, chosenModel: fin.chosenModel })); })
        .catch(e => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: e.message })); });
    });
    return;
  }

  // GET /api/meeting/:id/history — git log for this meeting (G10/W3)
  const mtgHistMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/history$/);
  if (mtgHistMatch && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const meetingId = mtgHistMatch[1];
    const meetingsDir = path.join(wctx.harnessDir, 'runtime', 'meetings');
    (async () => { try {
      const r = await spawnAsync('git', ['log', '--pretty=format:%H|%ai|%s', '--all', '--', meetingId + '/'], { cwd: meetingsDir });
      const lines = (r.stdout || '').toString().split('\n').filter(Boolean);
      const commits = lines.map(l => { const [hash, date, ...msg] = l.split('|'); return { hash, date, message: msg.join('|') }; });
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ commits }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ commits: [] }));
    } })();
    return;
  }

  // GET /api/meeting/:id/diff?commit=<hash> — show diff for one commit (G10/W3)
  const mtgDiffMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/diff$/);
  if (mtgDiffMatch && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const commit = (parsedUrl.query.commit || '').toString().replace(/[^a-f0-9]/gi, '');
    const meetingsDir = path.join(wctx.harnessDir, 'runtime', 'meetings');
    (async () => { try {
      const args = commit ? ['show', '--stat', '-p', commit] : ['show', 'HEAD'];
      const r = await spawnAsync('git', args, { cwd: meetingsDir });
      const diff = (r.stdout || '').toString();
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ diff }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ diff: '' }));
    } })();
    return;
  }

  // GET /api/meeting/:id — full meeting detail: meta + summary + actions (G11)
  const mtgGetMatch = pathname.match(/^\/api\/meeting\/([^/]+)$/);
  if (mtgGetMatch && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const meetingId = mtgGetMatch[1];
    const meetingsDir = path.join(wctx.harnessDir, 'runtime', 'meetings');
    const meetingDir = path.join(meetingsDir, meetingId);
    let meta = {}, summary = null, keypoints = null, actions = null;
    try { meta = JSON.parse(fs.readFileSync(path.join(meetingDir, 'meta.json'), 'utf8')); } catch (e) {}
    try { summary = fs.readFileSync(path.join(meetingDir, 'summary.md'), 'utf8'); } catch (e) {}
    try { keypoints = fs.readFileSync(path.join(meetingDir, 'keypoints.md'), 'utf8'); } catch (e) {}
    // P3 §5.5.5 相容: pre-P3 meetings only have 【重點】 embedded in summary.md → fall back, no migration.
    if ((!keypoints || !keypoints.trim()) && summary) keypoints = _extractLegacyKeypoints(summary);
    try { actions = JSON.parse(fs.readFileSync(path.join(meetingDir, 'actions.json'), 'utf8')); } catch (e) {}
    // MTG-SUM-05: per-model versions + MTG-SUM-03 provenance for the UI.
    const versions = _readMeetingVersions(meetingDir, meta);
    const provenance = (meta && meta.summary) || null;
    // MTG-SUM-04: lazy backfill — transcript exists but no summary.md → kick a default single-model run.
    let summarizing = _meetingSummarizeInFlight.has(meetingId);
    if (!summary || !summary.trim()) {
      let transcript = '';
      try { transcript = fs.readFileSync(path.join(meetingDir, 'transcript.labeled.txt'), 'utf8'); } catch (e) {}
      if (!transcript.trim()) { try { transcript = fs.readFileSync(path.join(meetingDir, 'transcript.txt'), 'utf8'); } catch (e) {} }
      if (transcript.trim()) summarizing = _maybeLazySummarize(meetingId, meetingDir, meetingsDir, meta, transcript, wctx);
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ meta, summary, keypoints, actions, versions, provenance, summarizing }));
    return;
  }

  // GET /api/meeting/:id/export/markdown — MTG-EXP-01/03: read-only assembled markdown (§3), used
  // by the ?print=meeting PDF bootstrap. Playwright's page.goto can't set the X-Workspace header, so
  // it navigates with ?workspace=<ws> instead — resolveWorkspace() already falls back to that query
  // param (same convention as the pptx/workbook/doc-fidelity print URLs above).
  const mtgExportMdMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/export\/markdown$/);
  if (mtgExportMdMatch && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const meetingId = mtgExportMdMatch[1];
    const parsedQ = url.parse(req.url, true).query;
    const sel = parsedQ.selection || 'final';
    const inc = { actions: parsedQ.actions !== '0', transcript: parsedQ.transcript === '1' };
    const meetingsDir = path.join(wctx.harnessDir, 'runtime', 'meetings');
    const meetingDir = path.join(meetingsDir, meetingId);
    if (!path.resolve(meetingDir).startsWith(path.resolve(meetingsDir) + path.sep) || !fs.existsSync(meetingDir)) {
      res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: '找不到會議' })); return;
    }
    let meta = {}; try { meta = JSON.parse(fs.readFileSync(path.join(meetingDir, 'meta.json'), 'utf8')); } catch (e) {}
    try {
      const markdown = assembleMeetingMarkdown(meetingDir, meta, { selection: sel, include: inc });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, title: meta.title || meetingId, markdown }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // POST /api/meeting/:id/export — MTG-EXP-02/03 (SPEC-meeting-export.md §5/§6): assemble markdown
  // (§3) then hand off to whichever engine matches `format` — docx via md-to-docx.py (SAME engine as
  // /api/doc/export-docx), pdf via the ?print=meeting bootstrap + officeToPdf() (SAME Playwright
  // mechanism as export-pdf-pptx/workbook/fidelity above). 天條: read-only assembly; the only write
  // is the produced file under this meeting's own exports/ — summary/keypoints/actions/transcript
  // are never touched.
  const mtgExportMatch = pathname.match(/^\/api\/meeting\/([^/]+)\/export$/);
  if (mtgExportMatch && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    const meetingId = mtgExportMatch[1];
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', async () => {
      try {
        const { format, selection, include } = JSON.parse(body || '{}');
        const fmt = format === 'pdf' ? 'pdf' : 'docx';
        const sel = selection || 'final';
        const inc = { actions: !(include && include.actions === false), transcript: !!(include && include.transcript) };
        const meetingsDir = path.join(wctx.harnessDir, 'runtime', 'meetings');
        const meetingDir = path.join(meetingsDir, meetingId);
        if (!path.resolve(meetingDir).startsWith(path.resolve(meetingsDir) + path.sep)) {
          res.writeHead(403); res.end('Access denied'); return;
        }
        if (!fs.existsSync(meetingDir)) { res.writeHead(404, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: '找不到會議' })); return; }
        let meta = {}; try { meta = JSON.parse(fs.readFileSync(path.join(meetingDir, 'meta.json'), 'utf8')); } catch (e) {}
        const title = meta.title || meetingId;
        const exportsDir = path.join(meetingDir, 'exports');
        fs.mkdirSync(exportsDir, { recursive: true });
        const fname = _mtgExportFilename(title, sel, fmt);
        const outPath = path.join(exportsDir, fname);

        if (fmt === 'docx') {
          const mdContent = assembleMeetingMarkdown(meetingDir, meta, { selection: sel, include: inc });
          const stamp = Date.now();
          const tmpMd = path.join(os.tmpdir(), 'harness_mtg_export_' + stamp + '.md');
          fs.writeFileSync(tmpMd, mdContent, 'utf8');
          const script = path.join(RENDER_SERVICE_DIR, 'md-to-docx.py');
          execFile(venvPython(), [script, tmpMd, outPath], { env: venvSpawnEnv(), timeout: 60000 }, (err, _stdout, stderr) => {
            try { fs.unlinkSync(tmpMd); } catch (_) {}
            if (err || !fs.existsSync(outPath)) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ error: '匯出失敗: ' + (stderr || (err && err.message) || '未知錯誤') }));
              return;
            }
            const buf = fs.readFileSync(outPath);
            res.writeHead(200, {
              'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(fname),
              'Content-Length': buf.length
            });
            res.end(buf);
          });
        } else {
          const { officeToPdf } = require('./render-service/doc-pdf');
          const printUrl = `http://localhost:${PORT}/?print=meeting`
            + `&id=${encodeURIComponent(meetingId)}`
            + `&selection=${encodeURIComponent(sel)}`
            + `&actions=${inc.actions ? '1' : '0'}`
            + `&transcript=${inc.transcript ? '1' : '0'}`
            + `&workspace=${encodeURIComponent(wctx.root)}`;
          const pdfBuffer = await officeToPdf(printUrl);
          fs.writeFileSync(outPath, pdfBuffer);
          res.writeHead(200, {
            'Content-Type': 'application/pdf',
            'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(fname),
            'Content-Length': pdfBuffer.length
          });
          res.end(pdfBuffer);
        }
      } catch (e) {
        console.error('[meeting export] error:', e);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // POST /api/stt/loopback/start — F6: spawn one-shot loopback_capture.py, return { captureId }
  if (pathname === '/api/stt/loopback/start' && req.method === 'POST') {
    const wctx = resolveWorkspace(req);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      try {
        const { spawn } = require('child_process');
        const opts = JSON.parse(body || '{}');
        // F7 (§6b.8): model comes from the chat STT selector (default small); no longer hard-wired medium.
        const model = opts.model || 'small';
        const lang = opts.lang || 'zh';
        const captureId = 'sttlb_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
        const captureDir = path.join(wctx.harnessDir, 'runtime', 'stt_loopback', captureId);
        fs.mkdirSync(captureDir, { recursive: true });
        // AT2-c: same topicId resolution as the mic path (F4) — opts.topicId('' | '__none__' | id).
        const topicResolved = audioTopics.resolvePromptForRequest(HARNESS_HOME, wctx.root, opts.topicId);
        const args = ['-u', path.join(RENDER_SERVICE_DIR, 'loopback_capture.py'),
          '--dir', captureDir, '--model', model, '--lang', lang];
        if (topicResolved && topicResolved.prompt) { args.push('--prompt', String(topicResolved.prompt)); }
        const child = spawn(venvPython(), args, { env: venvSpawnEnv(), windowsHide: true });
        let errTail = '';
        child.stderr.on('data', d => { errTail += d.toString(); if (errTail.length > 4000) errTail = errTail.slice(-4000); });
        child.on('exit', (code) => {
          const e = sttLoopbackCaptures.get(captureId);
          if (e) { e.exited = true; e.exitCode = code; e.errTail = errTail; }
        });
        child.on('error', (err) => { console.error('[F6 loopback] spawn error:', err.message); });
        sttLoopbackCaptures.set(captureId, { child, captureDir });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ captureId }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // POST /api/stt/loopback/stop — F6: signal stop (or just wait if already ending on its own),
  // block until result.json appears (manual/silence/maxDuration all converge on the same file),
  // then return { text, endedBy }. Reuses the meeting_record.py STOP-file convention.
  if (pathname === '/api/stt/loopback/stop' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', async () => {
      try {
        const { captureId } = JSON.parse(body || '{}');
        const entry = sttLoopbackCaptures.get(captureId);
        const wctx = resolveWorkspace(req);
        const captureDir = (entry && entry.captureDir) ||
          path.join(wctx.harnessDir, 'runtime', 'stt_loopback', String(captureId || ''));
        if (!fs.existsSync(captureDir)) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'capture not found' }));
        }
        const resultPath = path.join(captureDir, 'result.json');
        if (!fs.existsSync(resultPath)) {
          try { fs.writeFileSync(path.join(captureDir, 'STOP'), ''); } catch (e) {}
        }
        let result = null;
        for (let i = 0; i < 240; i++) {   // up to ~2min for the python side to finalize + transcribe
          try { result = JSON.parse(fs.readFileSync(resultPath, 'utf8')); } catch (e) {}
          if (result) break;
          if (entry && entry.exited) break;   // child died without writing result → stop waiting
          await new Promise(r => setTimeout(r, 500));
        }
        sttLoopbackCaptures.delete(captureId);
        if (!result) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: '擷取未能完成', endedBy: 'error' }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: result.text || '', endedBy: result.endedBy || 'manual' }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message }));
      }
    });
    return;
  }

  // GET /api/stt/loopback/poll — F6: non-blocking check for silence/maxDuration auto-end (never
  // writes STOP — only /stop does that). Frontend polls this so it can auto-fill without the user
  // pressing stop when the VAD or hard cap already ended the capture server-side.
  if (pathname === '/api/stt/loopback/poll' && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const captureId = (parsedUrl.query.captureId || '').toString();
    const entry = sttLoopbackCaptures.get(captureId);
    const captureDir = (entry && entry.captureDir) ||
      path.join(wctx.harnessDir, 'runtime', 'stt_loopback', captureId);
    let result = null;
    try { result = JSON.parse(fs.readFileSync(path.join(captureDir, 'result.json'), 'utf8')); } catch (e) {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(result
      ? JSON.stringify({ done: true, text: result.text || '', endedBy: result.endedBy || 'silence' })
      : JSON.stringify({ done: false }));
    return;
  }

  // GET /api/stt/loopback/partial — FVOICE2-03: real-time rolling transcript while a loopback
  // capture is still recording. loopback_capture.py writes partial.json every time it cuts a
  // rolling segment (§6b.3); this just reads whatever is there right now (empty text if none yet).
  if (pathname === '/api/stt/loopback/partial' && req.method === 'GET') {
    const wctx = resolveWorkspace(req);
    const captureId = (parsedUrl.query.captureId || '').toString();
    const entry = sttLoopbackCaptures.get(captureId);
    const captureDir = (entry && entry.captureDir) ||
      path.join(wctx.harnessDir, 'runtime', 'stt_loopback', captureId);
    let partial = null;
    try { partial = JSON.parse(fs.readFileSync(path.join(captureDir, 'partial.json'), 'utf8')); } catch (e) {}
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ text: (partial && partial.text) || '' }));
    return;
  }

  // POST /api/stt — F4/F5 shared: audio blob (raw body) → stt.py → { text }
  if (pathname === '/api/stt' && req.method === 'POST') {
    const lang = (parsedUrl.query.lang || 'zh').toString();
    // F7 (§6b.8): model comes from the chat STT selector (default small); no longer hard-wired medium.
    const model = (parsedUrl.query.model || 'small').toString();
    // AT2-b: topicId ('' | '__none__' | id) from query, resolved against the requesting workspace.
    const topicId = (parsedUrl.query.topicId || '').toString();
    const wctxStt = resolveWorkspace(req);
    const topicResolved = audioTopics.resolvePromptForRequest(HARNESS_HOME, wctxStt.root, topicId);
    const chunks = [];
    let tooBig = false;
    req.on('data', d => { chunks.push(d); if (chunks.reduce((n, c) => n + c.length, 0) > 30 * 1024 * 1024) tooBig = true; });
    req.on('end', async () => {
      if (tooBig) { res.writeHead(413, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: '音訊過大' })); }
      let tmp = null;
      try {
        const buf = Buffer.concat(chunks);
        const ext = (req.headers['content-type'] || '').includes('ogg') ? '.ogg' : '.webm';
        tmp = path.join(os.tmpdir(), 'hana_stt_' + Date.now() + '_' + Math.random().toString(36).slice(2) + ext);
        fs.writeFileSync(tmp, buf);
        // Warm worker (no per-request model reload). Interactive short clip → beam_size 1 (greedy).
        const result = await sttTranscribe({ audio: tmp, lang, model, beamSize: 1, prompt: topicResolved && topicResolved.prompt });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: result.text || '', language: result.language || lang }));
      } catch (e) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: (e.message || 'stt failed').slice(-800) }));
      } finally {
        if (tmp) { try { fs.unlinkSync(tmp); } catch (_) {} }
      }
    });
    return;
  }

  // R2 (SPEC-portal-architecture.md §3.2): SPA fallback for the frontend router's /app/<view>
  // paths. Reaches here only if nothing above claimed the request (all /api, /raw, /vendor
  // handlers run first) — same no-cache index.html response as '/', so a reload/deep-link on
  // /app/chat etc. re-serves the shell and the client-side router (router.js) takes it from there.
  if (pathname === '/app' || pathname.indexOf('/app/') === 0) {
    const htmlPath = path.join(__dirname, 'index.html');
    if (fs.existsSync(htmlPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache', 'Expires': '0' });
      res.end(fs.readFileSync(htmlPath));
      return;
    }
  }

  // 404 For any other requests
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
});

// --- Claude MCP Integration Helpers ---
const https = require('https');
// Harness's own home in the active workspace — deliberately INDEPENDENT of .worktable (which
// is a project-governance concept). Layout:
//   .harness/knowledge/  (git-TRACKED)   memory/ + skills/  — the accumulating "brain"
//   .harness/commands/   (git-TRACKED)   slash-command registry (one .md per command)
//   .harness/runtime/    (git-IGNORED)   chat_history/ + v2a context_*.md — per-machine
// .gitignore must ignore ONLY .harness/runtime/ (a parent-ignored dir can't re-include a child).
let HARNESS_DIR = path.join(WORKSPACE_ROOT, '.harness');
let CHAT_HISTORY_DIR = path.join(HARNESS_DIR, 'runtime', 'chat_history');
let KNOWLEDGE_DIR = path.join(HARNESS_DIR, 'knowledge');   // project-scoped (MEMORY.md, PERSONA.md, skills/)
let COMMANDS_DIR = path.join(HARNESS_DIR, 'commands');
// GLOBAL knowledge — shared across ALL workspaces. Lives in the HARNESS INSTALL dir (where the
// portal runs from), NOT the active workspace and NOT ~/.harness. Rationale: same drive as the
// app (avoids C:\Users permission quirks), it's the natural "global home" since the portal boots
// here, and when _harness itself is the active workspace these files become directly viewable.
// gitignored (`global-knowledge/`) so personal memory is never committed/published.
// HARNESS_HOME (self-heal): the FIXED install root that holds DATA shared across every versioned
// release (global-knowledge, registry, …). Code runs from an immutable .releases/vN copy, but the
// data must NOT live inside a release dir (or it'd vanish on version switch). The launcher sets
// HARNESS_HOME explicitly when running a release; in dev it defaults to the root above portal/,
// so current behaviour is unchanged.
const HARNESS_HOME = process.env.HARNESS_HOME ? path.resolve(process.env.HARNESS_HOME) : path.resolve(__dirname, '..');
// Export the resolved home so EVERY spawned agent (which inherits process.env) can locate Hana's
// install dir via $HARNESS_HOME — no hardcoded path. Covers the case where we weren't launched by
// the supervisor (direct `node`), where this env var wouldn't otherwise be set.
process.env.HARNESS_HOME = HARNESS_HOME;
issuesStore.registerIndex(HARNESS_HOME); // IDX-ISS: SPEC-list-index.md 9.7 — 必須在 HARNESS_HOME 宣告之後（放檔頭曾讓 v147/v148 開機即崩）
const GLOBAL_KNOWLEDGE_DIR = path.join(HARNESS_HOME, 'global-knowledge');
// Plugin tiers (SPEC-plugin-contract.md, TASK.md §P1) — same ship/global/project shape as
// loadCommands() above, one directory-per-plugin (holding plugin.json) instead of one-file-per-command.
const SHIP_PLUGINS_DIR = path.join(__dirname, 'plugins');
const GLOBAL_PLUGINS_DIR = path.join(GLOBAL_KNOWLEDGE_DIR, 'plugins');
const schedulerManager = new SchedulerManager(HARNESS_HOME);

// ── SLV: SSE 排程即時更新 ────────────────────────────────────────────────
// Server 只推「排程資料有變動」的輕量事件，不推整包資料——前端收到後自己重新呼叫既有的
// GET /api/schedules / GET /api/activities 重繪，避免兩份狀態不同步。
// 工作區隔離（鐵則）：每個連線記錄自己正規化後的 workspace；廣播時只送給同工作區的連線。
const scheduleSSEClients = new Set(); // { res, workspace(normalized), heartbeat }
function _normScheduleWorkspace(p) {
  try { return path.resolve(String(p || WORKSPACE_ROOT)).toLowerCase(); } catch (e) { return ''; }
}
function broadcastScheduleChange(evt) {
  if (!scheduleSSEClients.size) return; // nobody listening — skip the work
  const owner = _normScheduleWorkspace((evt && evt.workspace) || WORKSPACE_ROOT);
  const payload = JSON.stringify({
    reason:     evt && evt.reason,
    scheduleId: evt && evt.scheduleId,
    runId:      evt && evt.runId || null,
  });
  for (const client of scheduleSSEClients) {
    if (client.workspace !== owner) continue; // 跨工作區絕不外洩
    try { client.res.write('event: schedules-changed\ndata: ' + payload + '\n\n'); }
    catch (e) { /* dead connection — 'close' handler will clean it up */ }
  }
}
// SLV-1: SchedulerManager 內部的 run 起訖/狀態變動都經此廣播（scheduleId/runId/workspace）。
schedulerManager.setChangeListener(broadcastScheduleChange);

// CBG-5 (SPEC-chat-background-task.md §3.3): 沿用同一條 SSE 管道（§9.3）與同一組已做好工作區
// 隔離的連線集合，只是換一個輕量事件名——「這條對話有變動」，不推資料本體，前端自己重抓那個
// session。刻意不另開一條 SSE 端點（不重造輪子，D4 的精神也適用於這裡）。
function broadcastChatTaskChange(evt) {
  if (!scheduleSSEClients.size) return;
  const owner = _normScheduleWorkspace((evt && evt.workspace) || WORKSPACE_ROOT);
  const payload = JSON.stringify({
    reason:    evt && evt.reason,     // 'chat-task-started' | 'chat-task-finished'
    sessionId: evt && evt.sessionId,
    scheduleId: evt && evt.scheduleId || null,
  });
  for (const client of scheduleSSEClients) {
    if (client.workspace !== owner) continue; // 跨工作區絕不外洩
    try { client.res.write('event: chat-task-changed\ndata: ' + payload + '\n\n'); }
    catch (e) { /* dead connection — 'close' handler will clean it up */ }
  }
}

// ── Shared venv python resolver (SPEC-meeting-transcriber §8) ───────────────
// All python spawns (stt.py / meeting_record.py / diarize.py) MUST use the harness venv's
// absolute interpreter — never a relative path, never `python` on PATH. The venv lives at
// HARNESS_HOME/.venv (the FIXED install root): Deploy only snapshots portal/+docgraph/, so the
// venv is never copied into the read-only .releases/ tree — code runs from a release but the
// interpreter stays in the dev tree. Override with $HARNESS_VENV if the venv ever moves.
const RENDER_SERVICE_DIR = path.join(__dirname, 'render-service');
function venvPython() {
  return process.env.HARNESS_VENV || path.join(HARNESS_HOME, '.venv', 'Scripts', 'python.exe');
}
// Standard env for every python spawn: PYTHONUTF8 so Windows console/file IO is utf-8 (cp950 would
// choke on 中文/®), and pass HF_TOKEN through (G2 diarize reads it from os.environ; never logged).
function venvSpawnEnv(extra) {
  return Object.assign({}, process.env, { PYTHONUTF8: '1' }, extra || {});
}

// ── Persistent STT worker (F4/F5 latency fix) ───────────────────────────────
// /api/stt & _sttFile used to spawn `stt.py` per request → Whisper model RELOADED every call
// (~several seconds; the in-process _MODEL_CACHE singleton only helps a long-lived process). Instead
// keep ONE warm `stt.py --serve` child: model loaded once, requests streamed as newline-delimited
// JSON over stdin/stdout. Lazily started, auto-restarts if it dies. Worker logs go to stderr only.
let _sttWorker = null;        // { child, buf, pending: Map<id,{resolve,reject}> }
let _sttReqId = 0;
function _sttWorkerStart() {
  const { spawn } = require('child_process');
  const child = spawn(venvPython(), [path.join(RENDER_SERVICE_DIR, 'stt.py'), '--serve', '--model', 'medium'],
    { env: venvSpawnEnv() });
  const w = { child, buf: '', pending: new Map() };
  child.stdout.on('data', (d) => {
    w.buf += d.toString();
    let i;
    while ((i = w.buf.indexOf('\n')) >= 0) {
      const line = w.buf.slice(0, i).trim();
      w.buf = w.buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch (e) { continue; }
      const p = w.pending.get(msg.id);
      if (p) { w.pending.delete(msg.id); msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg); }
    }
  });
  child.stderr.on('data', () => {});   // model-ready / log lines — keep OFF stdout, ignore here
  const die = (e) => {
    for (const p of w.pending.values()) p.reject(e || new Error('stt worker exited'));
    w.pending.clear();
    if (_sttWorker === w) _sttWorker = null;   // next sttTranscribe() respawns
  };
  child.on('exit', () => die(new Error('stt worker exited')));
  child.on('error', (e) => die(e));
  return w;
}
// Transcribe via the warm worker. { audio, lang, model, beamSize, prompt } → { text, language, ... }.
// `prompt` (AT1) is the audio topic's compiled initial_prompt; stt.py merges it with the Chinese
// punctuation prompt itself (see stt.py transcribe_file) — callers just pass it through or omit it.
function sttTranscribe({ audio, lang, model, beamSize, prompt }) {
  return new Promise((resolve, reject) => {
    if (!_sttWorker) _sttWorker = _sttWorkerStart();
    const w = _sttWorker;
    const id = ++_sttReqId;
    const to = setTimeout(() => { if (w.pending.has(id)) { w.pending.delete(id); reject(new Error('stt timeout')); } }, 120000);
    w.pending.set(id, {
      resolve: (v) => { clearTimeout(to); resolve(v); },
      reject: (e) => { clearTimeout(to); reject(e); },
    });
    const reqLine = JSON.stringify({ id, audio, lang: lang || 'auto', model: model || 'medium', beam_size: beamSize || 5, prompt: prompt || null });
    try { w.child.stdin.write(reqLine + '\n'); }
    catch (e) { w.pending.delete(id); clearTimeout(to); reject(e); }
  });
}

// Live meeting recorders (G1/G3): meetingId → { child, meetingDir, title }. Kept SEPARATE from the
// chat `jobs` Map on purpose — a meeting is a long-running python child, not a chat turn, and must
// not leak into listRunningJobs() (which gates deferred restarts) or abortJob(). Stop is graceful
// (write a STOP control file, §8), never taskkill — hard-kill would corrupt the wav tail + last chunk.
const meetingProcs = new Map();

// F6 loopback one-shot captures (separate from meetingProcs — no meeting object, no live transcript
// UI, just start→collect→stop→text). captureId → { child, captureDir, exited }.
const sttLoopbackCaptures = new Map();

// Telegram C&C bot — C1…C5
// Resolve how to launch the claude-code CLI, ONCE at startup (cached). Prefer a globally-installed
// `claude` binary — it skips npx's per-turn package-resolution tax, can't be silently re-downloaded
// mid-run, and lets YOU pin the version (matters for Fable 5, whose CLI support is version-gated).
// Falls back to `npx @anthropic-ai/claude-code` when no global install is present, so behaviour is
// unchanged on machines without it. A fresh `npm i -g @anthropic-ai/claude-code` is picked up on the
// next server restart (the probe runs once).
let _claudeLauncher = null;
function claudeLauncher() {
  if (_claudeLauncher) return _claudeLauncher;
  const { spawnSync } = require('child_process');
  const bin = process.platform === 'win32' ? 'claude.cmd' : 'claude';
  try {
    const r = spawnSync(bin, ['--version'], { stdio: 'ignore', shell: true, timeout: 10000 });
    if (r.status === 0) {
      console.log(`\x1b[36m[Chat] 使用全域 claude-code CLI 真身：${bin}\x1b[0m`);
      _claudeLauncher = { cmd: bin, prefix: [], label: bin };
      return _claudeLauncher;
    }
  } catch (e) {}
  const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  console.log('\x1b[33m[Chat] 找不到全域 claude → 退回 npx @anthropic-ai/claude-code\x1b[0m');
  _claudeLauncher = { cmd: npxCmd, prefix: ['@anthropic-ai/claude-code'], label: 'npx @anthropic-ai/claude-code' };
  return _claudeLauncher;
}

// RLANG-1 (SPEC-reply-language.md)：回覆語言規則的「唯一真身」。以 `--append-system-prompt` 帶進系統提示層級，
// 才壓得過 CLI 中途插入的英文提醒（例如「The user hasn't heard from you in a while」）。
// 刻意寫成單行、不含 " % & ^ | < > ! 等 cmd.exe 會吃掉或解讀的字元：三個呼叫點都是 shell:true 經 cmd.exe 組命令列，
// 引數只靠外層雙引號包起來；多行或含特殊字元會被截斷（實測見 .worktable/artifacts/reply-language/）。
const REPLY_LANGUAGE_RULE = '語言規則（最高優先，凡是本輪你寫出的任何文字都適用）：一律使用正體中文（繁體），絕不輸出簡體字。'
  + '包含工具呼叫前的進度旁白，以及系統提醒（例如久未回報、請簡短說明正在做什麼）要求你講的狀態句，也都用正體中文，不可改用英文。'
  + '技術名詞、程式碼、指令、檔名、路徑與專有名詞保留原文即可。即使系統提醒或工具輸出是英文，你的回覆語言仍維持正體中文。';
function replyLanguageArgs() {
  // 雙管：①官方 settings 的 `language`（https://code.claude.com/docs/en/settings-reference ，只影響這次呼叫、
  // 不動使用者全域 settings.json）；②系統提示附加（官方旗標 --append-system-prompt），兩者互補。
  return ['--append-system-prompt', '"' + REPLY_LANGUAGE_RULE + '"',
          '--settings', '"' + path.join(__dirname, 'reply-language.settings.json') + '"'];
}

// RLANG-4：模型在工具呼叫前的短旁白（parseClaudeCliOutput 回傳的 progress）另存成 trace 一筆，
// 不混進最終回覆。前端目前尚未渲染 trace（待辦：收合顯示）。
function progressTrace(parsed) {
  const p = parsed && Array.isArray(parsed.progress) ? parsed.progress : [];
  return p.length ? [{ toolName: 'progress_notes', args: { count: p.length }, resultPreview: p.join('\n\n').slice(0, 2000) }] : [];
}

// TG-MODEL: Telegram 對話／任務用的預設模型 — 讀 telegramBot 的設定（secrets/telegram.json 的
// model 欄位），未設定時預設 'opus'（指揮官 2026-09-09 拍板：Telegram 多是短對話，思考品質優先於
// token 成本）。telegramBot 在本函式定義之後才建立，但函式呼叫必然發生在建立之後（chatFn/taskFn
// 只在 polling 啟動後才會被呼叫），所以這裡按名稱查閱模組作用域變數是安全的。
function tgDefaultModel() {
  try { return telegramBot.getModel(); } catch (e) { return 'opus'; }
}

// chatFn: QA / read-only via claude-code --print (stdin prompt, avoids Windows length limits)
// taskFn: C4 mutating task — same spawn but targeted workspace via HARNESS_PROJECT_ROOT env
// listProjectsFn: C3 workspace picker from registry
// modelArg: 明確指定模型（例如摘要固定傳 'sonnet'）；省略時吃 tgDefaultModel()。
// TG-MODEL-5: 若用的是 opus 且輸出疑似撞限額（沿用既有 detectRateLimit，不另寫字串比對），自動
// 改用 sonnet 重試一次，並在回覆前面加警示行。只退回一次，不無限重試。
function _tgSpawnClaude(prompt, workspaceRoot, timeoutMs, modelArg) {
  const model = modelArg || tgDefaultModel();
  const wsRootForUsage = workspaceRoot || WORKSPACE_ROOT;
  const runOnce = function (m) {
    return new Promise(function (resolve) {
      const { spawn } = require('child_process');
      const { cmd, prefix } = claudeLauncher();
      const env = Object.assign({}, process.env);
      if (workspaceRoot) env.HARNESS_PROJECT_ROOT = workspaceRoot;
      const tgCallStartT = Date.now();
      // --output-format json (§UA-1): same shared parser as the other 2 Claude CLI call sites —
      // falls back to plain text on any malformed/missing body, never resolves blank.
      const child = spawn(cmd,
        [...prefix, '--print', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', ...replyLanguageArgs(), '--model', m],
        { shell: true, stdio: ['pipe', 'pipe', 'pipe'], env, cwd: workspaceRoot || HARNESS_HOME }
      );
      let output = '';
      child.stdout.on('data', function (d) { output += d.toString(); });
      child.stderr.on('data', function (d) { output += d.toString(); });
      const killer = setTimeout(function () { try { child.kill(); } catch (e) {} }, timeoutMs || 120000);
      child.on('close', function () {
        clearTimeout(killer);
        const parsed = usageTracker.parseClaudeCliOutput(output, cleanCliOutput);
        recordUsageForChat(wsRootForUsage, { trigger: 'telegram', background: false, sessionId: null, scheduleId: null }, null, 'claude', m, parsed.usage, parsed.costUsd, parsed.source, Date.now() - tgCallStartT);
        resolve(parsed.text.trim() || '（無回應）');
      });
      child.on('error', function (e) { clearTimeout(killer); resolve('⚠️ 回應失敗：' + e.message); });
      try { child.stdin.write(prompt); child.stdin.end(); } catch (e) {}
    });
  };
  return runOnce(model).then(function (output) {
    if (model === 'opus' && detectRateLimit('claude', output, '').limited) {
      return runOnce('sonnet').then(function (retryOutput) {
        return '⚠️ Opus 額度目前用滿，本則改用 Sonnet 回答\n\n' + retryOutput;
      });
    }
    return output;
  });
}

// TGC7-01: normalise a workspace path for comparison (same convention as telegram.js _normWs).
function _tgNormWs(p) { try { return path.resolve(String(p || '')).toLowerCase(); } catch (e) { return ''; } }

// TGC8-02/03: the wctx shape buildChatPrompt/writeContextFile/saveChatSession expect, derived
// from a plain workspace root — mirrors fireScheduledJob's wctx construction (same directory
// convention: <root>/.harness/{runtime/chat_history,knowledge,commands}).
function _tgWctxFor(workspaceRoot) {
  const root = workspaceRoot || HARNESS_HOME;
  return {
    root,
    chatHistoryDir: path.join(root, '.harness', 'runtime', 'chat_history'),
    knowledgeDir:   path.join(root, '.harness', 'knowledge'),
    commandsDir:    path.join(root, '.harness', 'commands'),
  };
}

// TGC8-03: front-context for the task path, sourced from the workspace's active CHAT SESSION
// (same file the free-chat path reads/writes) instead of the console log — same 12-entries /
// 1000-chars-each量級 as TGC7's buildTgContextBlock, just a different source. Returns '' (never
// throws) when sessionId is falsy or the session file doesn't exist yet — callers degrade to the
// console-log-based buildTgContextBlock in that case (TGC8-03 容錯 contract).
function buildTgSessionContextBlock(workspaceRoot, sessionId) {
  if (!sessionId) return '';
  try {
    const chatHistoryDir = path.join(workspaceRoot || HARNESS_HOME, '.harness', 'runtime', 'chat_history');
    const sessionPath = path.join(chatHistoryDir, `chat_${sessionId}.json`);
    if (!fs.existsSync(sessionPath)) return '';
    const data = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
    const msgs = Array.isArray(data.messages) ? data.messages.slice(-12) : [];
    if (!msgs.length) return '';
    return '近期對話紀錄：\n' + msgs.map(function (m) {
      return (m.role === 'user' ? '指揮官' : 'Hana') + '：' + chatMsgText(m).slice(0, 1000);
    }).join('\n') + '\n\n';
  } catch (e) { return ''; }
}

// TGC8-04: list this workspace's general-purpose chat sessions (both web- and telegram-origin —
// they're now the SAME pool, per SPEC-telegram.md §17 D2 "取代，不是並存"), newest first. Mirrors
// getChatHistories()'s filtering (exclude schedule-origin and any view-scoped session tied to a
// file/meeting/pm/context) but returns full `messages` too, since /chats /whichchat /back /recap
// all need the transcript, not just the list metadata getChatHistories() returns.
// IDX-CHAT：改讀對話目錄再過濾（async）；messages 只在被讀取時才開檔（/back、摘要卡、/recap 需要時）。
async function _tgListChatSessions(workspaceRoot) {
  const dir = path.join(workspaceRoot || HARNESS_HOME, '.harness', 'runtime', 'chat_history');
  const r = await chatIndex.listAll(dir);
  return chatIndex.toTelegramList(r.items, dir);
}

// TGC8-04: /newchat — create an empty session (origin:'telegram') in this workspace's chat
// history, optionally with a caller-given title. saveChatSession() itself never accepts a fresh
// title (it only ever PRESERVES one from an existing file), so a title arg is applied with a
// small direct patch right after the initial save.
function _tgCreateChatSession(workspaceRoot, title) {
  const wctx = _tgWctxFor(workspaceRoot);
  const sessionId = 'session_' + Date.now();
  saveChatSession(sessionId, [], [], wctx.chatHistoryDir, null, 'telegram', null, null, null, null);
  if (title) {
    try {
      const p = path.join(wctx.chatHistoryDir, `chat_${sessionId}.json`);
      const data = JSON.parse(fs.readFileSync(p, 'utf8'));
      data.title = title;
      chatIndex.writeFileAtomicSync(p, JSON.stringify(data, null, 2));
      chatIndex.syncUpsert(wctx.chatHistoryDir, data, sessionId);
    } catch (e) { console.error('[Telegram] _tgCreateChatSession title patch failed:', e.message); }
  }
  return sessionId;
}

// TGC8-05: /recap — one LLM call to condense the whole session transcript into a short summary.
// Deliberately NOT routed through buildChatPrompt (this isn't a chat turn, no persona/memory
// shell needed) — a plain, purpose-built summarization prompt via the same _tgSpawnClaude used
// elsewhere in this file.
async function _tgRecapSession(workspaceRoot, sessionId) {
  const wctx = _tgWctxFor(workspaceRoot);
  const sessionPath = path.join(wctx.chatHistoryDir, `chat_${sessionId}.json`);
  let data = null;
  try { data = JSON.parse(fs.readFileSync(sessionPath, 'utf8')); } catch (e) { return '（找不到這本對話）'; }
  const msgs = Array.isArray(data.messages) ? data.messages : [];
  if (!msgs.length) return '（這本對話還沒有內容）';
  const transcript = msgs.map(function (m) {
    return (m.role === 'user' ? '指揮官' : 'Hana') + '：' + chatMsgText(m);
  }).join('\n');
  const prompt = '請把下面這段對話濃縮成一段約 150～300 字的重點摘要（用繁體中文，條列或短段落皆可，只回摘要本身，不要客套話）：\n\n' + transcript.slice(0, 20000);
  // TG-MODEL-4: 機械式壓縮，固定用 sonnet，不吃使用者選的預設模型（省額度）。
  return _tgSpawnClaude(prompt, workspaceRoot, 120000, 'sonnet');
}

// TGC7-01: shared "recent console history" prompt block for both chatFn and taskFn.
// `context` is the raw console log array (telegram.js getConsoleLog()); filters to entries
// belonging to the same chatId, and (when the entry carries a workspace field) the same
// workspace — entries without a workspace field are legacy/unscoped and always kept (no data
// migration, per SPEC-telegram.md §16.3). Final 12 entries, each capped at 1000 chars.
function buildTgContextBlock(context, workspaceRoot, chatId) {
  if (!context || !context.length) return '';
  const activeWs = workspaceRoot ? _tgNormWs(workspaceRoot) : null;
  const filtered = context.filter(function (m) {
    if (chatId != null && m.chatId != null && String(m.chatId) !== String(chatId)) return false;
    if (activeWs && m.workspace && _tgNormWs(m.workspace) !== activeWs) return false;
    return true;
  }).slice(-12);
  if (!filtered.length) return '';
  return '近期控制台紀錄：\n' +
    filtered.map(function (m) {
      return (m.role === 'user' ? '指揮官' : 'Hana') + '：' + (m.text || '').slice(0, 1000);
    }).join('\n') + '\n\n';
}

// F5 helper: transcribe an audio file via the warm STT worker (server Whisper) → text.
// `prompt` (AT2-d) is the resolved audio topic for the chat's current workspace, if any.
function _sttFile(audioPath, lang, prompt) {
  return sttTranscribe({ audio: audioPath, lang: lang || 'zh', model: 'medium', beamSize: 1, prompt })
    .then((r) => (r && r.text) || '');
}
// F5 helper: text → edge-tts mp3 → ffmpeg ogg/opus (Telegram voice notes require OGG-Opus). Returns
// the ogg path (caller deletes it) or null on failure (best-effort: text reply still goes out).
async function _ttsToOgg(text) {
  return new Promise(async (resolve) => {
    try {
      const vc = loadVoiceConfig(HARNESS_HOME);   // { voice, rate } matching the browser config
      const base = path.join(os.tmpdir(), 'hana_tgv_' + Date.now() + '_' + Math.random().toString(36).slice(2));
      const txt = base + '.txt', mp3 = base + '.mp3', ogg = base + '.ogg';
      fs.writeFileSync(txt, text, 'utf8');   // -f reads from file → no shell escaping issues
      const _r1 = await spawnAsync(venvPython(), ['-m', 'edge_tts', '-f', txt, '-v', vc.voice, '--rate', vc.rate, '--write-media', mp3], { timeout: 60000 });
      if (_r1.error || _r1.status !== 0) throw (_r1.error || new Error('edge_tts exit ' + _r1.status));
      const _r2 = await spawnAsync('ffmpeg', ['-y', '-i', mp3, '-c:a', 'libopus', '-b:a', '32k', ogg], { timeout: 60000 });
      if (_r2.error || _r2.status !== 0) throw (_r2.error || new Error('ffmpeg exit ' + _r2.status));
      try { fs.unlinkSync(txt); } catch (e) {}
      try { fs.unlinkSync(mp3); } catch (e) {}
      resolve(fs.existsSync(ogg) ? ogg : null);
    } catch (e) { console.error('[Telegram] tts->ogg error:', e.message); resolve(null); }
  });
}

const telegramBot = createTelegramBot(HARNESS_HOME, schedulerManager, {
  // C3: workspace list for /use picker
  listProjectsFn: function () {
    try { return loadRegistry().projects || []; } catch (e) { return []; }
  },

  // F5: inbound voice → text (server Whisper) and reply text → voice note (edge-tts → ogg/opus).
  // `prompt` (AT2-d): telegram.js resolves the chat's current workspace default audio topic and
  // passes the compiled prompt through here — this wrapper stays a thin forward, no lookup itself.
  sttFn: function (audioPath, lang, prompt) { return _sttFile(audioPath, lang, prompt); },
  ttsVoiceFn: function (text) { return _ttsToOgg(text); },
  voiceLang: 'zh',

  // C2 chat / TGC8-02: 自由打字併入網頁對話本 — load chat_<sessionId>.json, append the user's
  // message, build the prompt via the SAME shell the web chat uses (buildChatPrompt: 人設／長期
  // 記憶／對話歷史／技能), spawn, append the reply, and persist via saveChatSession +
  // writeContextFile. This REPLACES the old hand-assembled sysprompt+memoryBlock+consoleLog prompt
  // — per SPEC-telegram.md §17 D2, Telegram free chat no longer has its own memory, it shares the
  // web one. `context`/`chatId` are kept only as no-op-safe params (unused here, present so the
  // call signature doesn't force a breaking change elsewhere).
  chatFn: async function (text, context, ctx, chatId, sessionId) {
    const workspaceRoot = (ctx && ctx.root) || HARNESS_HOME;
    const wctx = _tgWctxFor(workspaceRoot);
    const sid  = sessionId || ('session_' + Date.now());
    const sessionPath = path.join(wctx.chatHistoryDir, `chat_${sid}.json`);

    let existing = null;
    try { existing = JSON.parse(fs.readFileSync(sessionPath, 'utf8')); } catch (e) {}
    const messages = (existing && Array.isArray(existing.messages)) ? existing.messages.slice() : [];
    messages.push({ role: 'user', content: text, ts: new Date().toISOString() });

    const contextFilePath = writeContextFile(sid, messages.slice(0, -1), wctx.chatHistoryDir);
    const prompt = buildChatPrompt(messages, contextFilePath, wctx, null, 'claude', sid);
    const reply  = await _tgSpawnClaude(prompt, workspaceRoot, 120000);

    messages.push({ role: 'assistant', content: reply, ts: new Date().toISOString(), meta: { provider: 'claude', channel: 'telegram' } });
    try {
      saveChatSession(sid, messages, [], wctx.chatHistoryDir, existing && existing.filePath,
        (existing && existing.origin) || 'telegram', null, null, null, null);
    } catch (e) { console.error('[Telegram] chatFn saveChatSession failed:', e.message); }
    return reply;
  },

  // C4 task: mutating work — spawn targeted at the confirmed workspace
  // TGC8-03: front-context now comes from the workspace's active CHAT SESSION (sessionId) —
  // same source the free-chat path reads/writes — instead of the console log. `context`/`chatId`
  // stay as a fallback for callers that don't (yet) resolve a sessionId (容錯，不得爆).
  taskFn: function (text, workspaceRoot, context, chatId, sessionId) {
    const wsRoot = workspaceRoot || HARNESS_HOME;
    const knowledgeDir = path.join(wsRoot, '.harness', 'knowledge');
    const memoryBlock = injectMemoryBlock(knowledgeDir);
    const sysprompt = '你是 Hana，正在執行指揮官透過 Telegram 派發的任務。' +
      '工作區路徑：' + wsRoot + '。' +
      '你的任務看板在 .worktable/TASK.md 與 .worktable/DASHBOARD.md；要找「我們的任務 / A / B / C 系列」就讀那裡。注意「task」指 worktable 路線圖，不是排程清單。' +
      '「排程 / schedule」＝ Harness portal 排程器（不是 CronList/CronCreate 工具，別用那套）。排程資料在 ' + HARNESS_HOME + '/global-knowledge/schedules/schedules.json（用 workspace 欄位過濾本工作區）。要改排程時間或停用，對它 PUT：curl -X PUT http://localhost:3400/api/schedules/<id> 送 JSON（改 trigger.atISO 或 enabled），server 會自動重算下次執行；別碰 CronCreate/CronList。' +
      '若這次任務是要你去「觸發」某個排程立即執行（呼叫 POST http://localhost:3400/api/schedules/<id>/run），務必在 request body 帶上 origin，讓完成通知回到這個對話、不要廣播到所有對話。這裡的 chatId、sessionId、workspaceRoot 都是本次呼叫的確定值，直接照抄，不要自己猜：curl -X POST http://localhost:3400/api/schedules/<id>/run -H "Content-Type: application/json" -d \'{"origin":{"channel":"telegram","chatId":"' + chatId + '","sessionId":"' + sessionId + '"}}\'（本次 workspaceRoot = ' + wsRoot + '）。' +
      '請完整執行任務後，只回覆「結果摘要」與「產出檔路徑」（若有）。';
    const contextBlock = sessionId
      ? buildTgSessionContextBlock(wsRoot, sessionId)
      : buildTgContextBlock(context, wsRoot, chatId);   // 舊呼叫點沒帶 sessionId 時的容錯退回
    const prompt = sysprompt + '\n\n' + memoryBlock + contextBlock + '任務：' + text;
    return _tgSpawnClaude(prompt, wsRoot, 3600000); // 60-min timeout per architecture note
  },

  // TGC8-04: /chats /whichchat /back
  listChatSessionsFn: function (workspaceRoot) { return _tgListChatSessions(workspaceRoot); },
  // TGC8-04: /newchat
  createChatSessionFn: function (workspaceRoot, title) { return _tgCreateChatSession(workspaceRoot, title); },
  // TGC8-05: /recap
  recapSessionFn: function (workspaceRoot, sessionId) { return _tgRecapSession(workspaceRoot, sessionId); },

  // /meeting command: list and read meetings for a given workspace
  // IDX-MTG：改讀會議清單目錄（非同步，回 Promise<陣列>；telegram.js 的呼叫端已 await）
  meetingsFn: function (workspaceRoot) {
    return meetingsIndex.listAll(workspaceRoot || HARNESS_HOME).then(function (r) { return r.items; });
  },
  meetingDetailFn: function (workspaceRoot, meetingId) {
    const meetingDir = path.join(workspaceRoot || HARNESS_HOME, '.harness', 'runtime', 'meetings', meetingId);
    let meta = {}, transcript = '', summary = '';
    try { meta = JSON.parse(fs.readFileSync(path.join(meetingDir, 'meta.json'), 'utf8')); } catch (e) {}
    try { transcript = fs.readFileSync(path.join(meetingDir, 'transcript.labeled.txt'), 'utf8'); } catch (e) {}
    if (!transcript) { try { transcript = fs.readFileSync(path.join(meetingDir, 'transcript.txt'), 'utf8'); } catch (e) {} }
    try { summary = fs.readFileSync(path.join(meetingDir, 'summary.md'), 'utf8'); } catch (e) {}
    return { meta, transcript, summary };
  },
});

// Optional private plugins — any `render-service/*-plugin.js` is auto-loaded and may register
// extra HTTP routes and Telegram handlers through the generic extension points. The public
// edition simply ships no such file, so this loop registers nothing (feature absent, no error).
(function loadPlugins() {
  const dir = path.join(__dirname, 'render-service');
  let files = [];
  try { files = fs.readdirSync(dir).filter(function (f) { return /-plugin\.js$/.test(f); }); } catch (e) { return; }
  for (const f of files) {
    try {
      require('./render-service/' + f).register({
        server: { extraRoutes },
        bot: telegramBot,
        HARNESS_HOME,
        spawn: _tgSpawnClaude,
      });
      console.log('[plugin] loaded ' + f);
    } catch (e) {
      console.error('[plugin] load error (' + f + '):', e.message);
    }
  }
})();

// The self-heal release store (immutable .releases/vN + current/last-known-good pointers + the
// restart marker). Lives under the shared home, NOT the per-release code dir.
const RELEASES_DIR = path.join(HARNESS_HOME, '.releases');
function readReleaseVersion() {
  try { return (JSON.parse(fs.readFileSync(path.join(RELEASES_DIR, 'current.json'), 'utf8')).version) || null; }
  catch (e) { return null; }
}
// Re-point every harness-derived path when the active workspace changes (one place → no drift).
function recomputeHarnessPaths(root) {
  HARNESS_DIR = path.join(root, '.harness');
  CHAT_HISTORY_DIR = path.join(HARNESS_DIR, 'runtime', 'chat_history');
  KNOWLEDGE_DIR = path.join(HARNESS_DIR, 'knowledge');
  COMMANDS_DIR = path.join(HARNESS_DIR, 'commands');
}
// Make any workspace self-configuring: create the .harness scaffold and ensure that
// workspace's .gitignore keeps runtime/ out of git (knowledge/ + commands/ stay tracked).
function ensureHarnessScaffold(root) {
  try {
    for (const d of [path.join(root, '.harness', 'knowledge', 'skills'),
                     path.join(root, '.harness', 'commands'),
                     path.join(root, '.harness', 'runtime', 'chat_history')]) {
      fs.mkdirSync(d, { recursive: true });
    }
    const gi = path.join(root, '.gitignore');
    const txt = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
    // Only append if the workspace has no .harness rule yet — don't fight an existing setup.
    if (!/^\s*\.harness/m.test(txt)) {
      fs.writeFileSync(gi, (txt && !txt.endsWith('\n') ? txt + '\n' : txt) + '.harness/runtime/\n', 'utf8');
    }
  } catch (e) { console.error('[Harness] ensureHarnessScaffold failed (continuing):', e.message); }
}
// Seed the GLOBAL knowledge home once: empty USER.md/AGENT.md + an editable copy of the
// shipped memory policy (so the user has a real file to tune). Runs at startup, idempotent.
function ensureGlobalScaffold() {
  try {
    fs.mkdirSync(path.join(GLOBAL_KNOWLEDGE_DIR, 'skills'), { recursive: true });
    const seeds = {
      'USER.md': '# 使用者 (USER)\n\n> 關於使用者本人、跨專案成立的長期偏好。由 /memory 維護。\n',
      'AGENT.md': '# 代理自我 (AGENT)\n\n> 這個 AI 的核心自我與自我認知，跨專案繼承。由 /memory 維護。\n'
    };
    for (const [f, seed] of Object.entries(seeds)) {
      const p = path.join(GLOBAL_KNOWLEDGE_DIR, f);
      if (!fs.existsSync(p)) fs.writeFileSync(p, seed, 'utf8');
    }
    const policyPath = path.join(GLOBAL_KNOWLEDGE_DIR, 'memory-policy.md');
    const shipped = path.join(__dirname, 'policy', 'memory-policy.md');
    if (!fs.existsSync(policyPath) && fs.existsSync(shipped)) fs.copyFileSync(shipped, policyPath);
  } catch (e) { console.error('[Harness] ensureGlobalScaffold failed (continuing):', e.message); }
}

// --- Slash-command registry ----------------------------------------------------------------
// Commands merge from TWO sources (workspace overrides global on name collision):
//   GLOBAL    portal/commands/*.md          ships with harness → in EVERY workspace (one copy)
//   WORKSPACE <ws>/.harness/commands/*.md    project-specific custom commands
// Frontmatter: { name, description, icon, type: builtin|prompt }. A `builtin` is handled by
// portal CODE (its body is just a nameplate for the menu); a `prompt` IS its body — a template
// the portal fills with {{args}} and sends to the current CLI. Either way ONE definition works
// across all CLIs, because the portal resolves it before anything reaches a model.
const GLOBAL_COMMANDS_DIR = path.join(__dirname, 'commands');
function parseFrontmatter(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return null;
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([a-zA-Z_]+):\s*(.*)$/);
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  return { meta, body: m[2].trim() };
}
function loadCommands(commandsDir = COMMANDS_DIR) {
  const byName = new Map();
  // Three tiers, later wins on name collision: SHIP defaults < GLOBAL (user, inherited everywhere)
  // < PROJECT. The global tier (global-knowledge/commands) is the editable home for cross-project
  // skills like the "簡報通則" presentation rules.
  for (const tier of [
    { dir: GLOBAL_COMMANDS_DIR, source: 'ship' },                           // 出貨：portal/commands
    { dir: path.join(GLOBAL_KNOWLEDGE_DIR, 'commands'), source: 'global' },  // 全域：global-knowledge/commands
    { dir: commandsDir, source: 'project' },                                // 專案：<workspace>/.harness/commands
  ]) {
    const { dir, source } = tier;
    try {
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.md')) continue;
        const parsed = parseFrontmatter(fs.readFileSync(path.join(dir, f), 'utf8'));
        if (!parsed || !parsed.meta.name) continue;
        byName.set(parsed.meta.name, {
          name: parsed.meta.name,
          file: path.join(dir, f),                // 絕對路徑：讓 agent 在任何工作區都讀得到技能本文
          description: parsed.meta.description || '',
          icon: parsed.meta.icon || 'terminal',
          type: parsed.meta.type || 'prompt',
          source,                                 // 出貨 / 全域 / 專案：此指令最終定義來自哪一層
          extends: parsed.meta.extends || null,   // a prompt skill can inherit another's body
          scope: parsed.meta.scope || null,       // `self` = only in the harness's OWN dev workspace
          body: parsed.body
        });
      }
    } catch (e) { console.error('[Commands] load failed for', dir, ':', e.message); }
  }
  // Gate `scope: self` skills (e.g. /self-heal) to the harness's OWN dev tree, so they can't be
  // triggered inside a user's project. Active workspace root = parent of <root>/.harness/commands.
  let wsRoot = null;
  try { wsRoot = path.resolve(commandsDir, '..', '..'); } catch (e) {}
  const isSelfWorkspace = wsRoot && HARNESS_HOME && wsRoot.toLowerCase() === HARNESS_HOME.toLowerCase();
  return [...byName.values()].filter(c => c.scope !== 'self' || isSelfWorkspace);
}
// Compact index of available commands/skills, injected into chat so the agent KNOWS what skills
// exist (e.g. recognises「簡報通則」by name) and can author/extend them. Full bodies on demand.
function commandsIndexForPrompt(commandsDir = COMMANDS_DIR) {
  try {
    const cmds = loadCommands(commandsDir);
    if (!cmds.length) return '';
    return '\n=== 你自己具備的能力（技能清單） ===\n'
      + '下列每一項都是「你做得到」的事，不是外部工具的介紹。使用者的需求若對應到其中一項，'
      + '**即使他沒有打 `/指令`**，你也要當成自己的能力去執行——先用讀檔工具讀出該技能檔的完整內容（下方括號內為絕對路徑），'
      + '再照它的步驟做。**不要回答「我沒有這個能力」**；技能檔裡寫了需要的服務或前置條件，就照它說的去啟動或確認。\n'
      + cmds.map(c => `- /${c.name}：${c.description}${c.file ? `（技能檔：${c.file}）` : ''}`).join('\n')
      + '\n=== 能力清單結束 ===\n';
  } catch (e) { return ''; }
}
// "/name rest..." → { name, rest }; otherwise null. Only fires when the message LEADS with a slash.
function detectCommand(text) {
  const m = (text || '').match(/^\/([a-zA-Z][\w-]*)\s*([\s\S]*)$/);
  return m ? { name: m[1], rest: m[2].trim() } : null;
}

// --- Output style (SPEC-output-style.md) ------------------------------------------------------
// Claude Code CLI natively supports output styles: a `.md` file under `~/.claude/output-styles/`
// (global) or `<workspace>/.claude/output-styles/` (project), selected via the `outputStyle` field
// in the matching `settings.json`. These are THE SAME files Claude Code itself reads/writes — the
// portal never maintains a duplicate config; writing the file IS the setting taking effect (no
// separate "sync to CLI" step, unlike a naive custom-config design would need).
function claudeConfigDir(scope, wctx) {
  return scope === 'project' ? path.join((wctx && wctx.root) || WORKSPACE_ROOT, '.claude') : path.join(os.homedir(), '.claude');
}
function outputStylesDir(scope, wctx) { return path.join(claudeConfigDir(scope, wctx), 'output-styles'); }
function claudeSettingsJsonPath(scope, wctx) { return path.join(claudeConfigDir(scope, wctx), 'settings.json'); }
function readClaudeSettingsJson(scope, wctx) {
  try {
    const p = claudeSettingsJsonPath(scope, wctx);
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {}
  return {};
}
// Merge-write: settings.json is also written by Claude Code itself (model/theme/…), so this must
// preserve unrelated fields rather than overwrite the whole file.
function writeClaudeSettingsJson(scope, wctx, patch) {
  const p = claudeSettingsJsonPath(scope, wctx);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const next = Object.assign({}, readClaudeSettingsJson(scope, wctx), patch);
  fs.writeFileSync(p, JSON.stringify(next, null, 2), 'utf8');
}
// Shipped built-in styles (portal/output-styles/*.md) — seeded into ~/.claude/output-styles/ on
// first use only (never overwrites a name the user already customized themselves).
// RLANG-3：內建 style 內容變更時要能更新既有副本，但使用者自改過的不可蓋掉。判斷方式＝「上次種入內容的雜湊」：
//   ~/.claude/output-styles/.harness-seeded.json 記錄 { 檔名: 上次由平台寫入的 sha256 }。
//   副本不存在 → 種入並記錄；副本＝新版 → 只補記錄；
//   副本雜湊＝記錄值（自上次種入後沒被動過）→ 安全覆寫成新版；
//   副本雜湊≠記錄值（使用者改過）→ 不動，也不再記錄；
//   沒有記錄（舊版平台種的）→ 只有副本恰等於「已知舊版內容」（OUTPUT_STYLE_LEGACY_HASHES）才視為未改過而更新，否則保守不動。
const OUTPUT_STYLE_LEGACY_HASHES = {
  'pm.md': ['3d467db9368183cb4a45a1868570ef215702076eaac424804dc1febc6d870bfd'],   // 9dac98b 版（無「最優先：正體中文」規定）
};
function _sha256(buf) { return require('crypto').createHash('sha256').update(buf).digest('hex'); }
function ensureBuiltinOutputStyles() {
  const shipDir = path.join(__dirname, 'output-styles');
  const dir = outputStylesDir('global');
  try {
    if (!fs.existsSync(shipDir)) return;
    fs.mkdirSync(dir, { recursive: true });
    const recPath = path.join(dir, '.harness-seeded.json');
    let rec = {};
    try { rec = JSON.parse(fs.readFileSync(recPath, 'utf8')) || {}; } catch (e) { rec = {}; }
    let recDirty = false;
    for (const f of fs.readdirSync(shipDir)) {
      if (!f.endsWith('.md')) continue;
      const src = path.join(shipDir, f), dest = path.join(dir, f);
      const shipBuf = fs.readFileSync(src), shipHash = _sha256(shipBuf);
      if (!fs.existsSync(dest)) { fs.writeFileSync(dest, shipBuf); rec[f] = shipHash; recDirty = true; continue; }
      const curHash = _sha256(fs.readFileSync(dest));
      if (curHash === shipHash) { if (rec[f] !== shipHash) { rec[f] = shipHash; recDirty = true; } continue; }
      const untouched = rec[f] ? curHash === rec[f] : (OUTPUT_STYLE_LEGACY_HASHES[f] || []).includes(curHash);
      if (untouched) {
        fs.writeFileSync(dest, shipBuf); rec[f] = shipHash; recDirty = true;
        console.log(`[OutputStyle] 內建 style ${f} 已更新到新版（副本未被使用者改過）`);
      }
    }
    if (recDirty) fs.writeFileSync(recPath, JSON.stringify(rec, null, 2), 'utf8');
  } catch (e) { console.error('[OutputStyle] seed failed:', e.message); }
}
function listOutputStylesInDir(dir, scope) {
  const out = [];
  try {
    if (!fs.existsSync(dir)) return out;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.md')) continue;
      const parsed = parseFrontmatter(fs.readFileSync(path.join(dir, f), 'utf8'));
      const name = (parsed && parsed.meta.name) || f.replace(/\.md$/, '');
      out.push({ name, description: (parsed && parsed.meta.description) || '', scope, file: path.join(dir, f) });
    }
  } catch (e) {}
  return out;
}
// "Currently effective style" resolution (§3): project settings.json wins, else global, else 'default'.
function activeOutputStyleName(wctx) {
  const proj = readClaudeSettingsJson('project', wctx);
  if (proj && proj.outputStyle) return proj.outputStyle;
  const glob = readClaudeSettingsJson('global', wctx);
  if (glob && glob.outputStyle) return glob.outputStyle;
  return 'default';
}
function listOutputStyles(wctx) {
  ensureBuiltinOutputStyles();
  const active = activeOutputStyleName(wctx);
  const byName = new Map();
  // 'default' always exists as an option — it writes NO file / clears outputStyle, meaning
  // Claude Code's native default behavior (no style extension appended).
  byName.set('default', { name: 'default', description: '不套用任何風格（Claude Code 原生預設行為）', scope: 'builtin' });
  for (const s of listOutputStylesInDir(outputStylesDir('global'), 'global')) byName.set(s.name, s);
  for (const s of listOutputStylesInDir(outputStylesDir('project', wctx), 'project')) byName.set(s.name, s);
  return [...byName.values()].map(s => Object.assign({}, s, { active: s.name === active }));
}
function setOutputStyle(name, scope, wctx) {
  const s = scope === 'global' ? 'global' : 'project';
  if (name === 'default') writeClaudeSettingsJson(s, wctx, { outputStyle: undefined });
  else writeClaudeSettingsJson(s, wctx, { outputStyle: name });
}
// Fallback body for CLIs WITHOUT a native output-style mechanism (Codex/Gemini/Grok) — buildChatPrompt
// splices this into the prompt when provider !== 'claude'. Claude Code itself needs none of this;
// the file + settings.json above is all it reads.
function activeOutputStyleBodyForFallback(wctx) {
  const name = activeOutputStyleName(wctx);
  if (!name || name === 'default') return '';
  const s = listOutputStyles(wctx).find(x => x.name === name);
  if (!s || !s.file) return '';
  try {
    const parsed = parseFrontmatter(fs.readFileSync(s.file, 'utf8'));
    return (parsed && parsed.body) || '';
  } catch (e) { return ''; }
}

// --- Long-term memory (Hermes-style: bounded files + add/replace/remove, two-tier) ----------
// The portal OWNS the write MECHANISM (so every model is consistent); the editable POLICY
// lives in policy/memory-policy.md (or a user override in GLOBAL_KNOWLEDGE_DIR). Four bounded
// files across two scopes:
//   USER  / AGENT   → GLOBAL  (~/.harness/knowledge) — inherited by every workspace
//   MEMORY/ PERSONA → PROJECT (<ws>/.harness/knowledge) — local, never leaks across projects
const MEMORY_SPECS = {
  USER:    { scope: 'global',  file: 'USER.md',    cap: 1500, desc: '使用者本人（全域、跨專案）' },
  AGENT:   { scope: 'global',  file: 'AGENT.md',   cap: 2500, desc: 'AI 核心自我（全域、跨專案）' },
  MEMORY:  { scope: 'project', file: 'MEMORY.md',  cap: 3000, desc: '本專案事實／教訓' },
  PERSONA: { scope: 'project', file: 'PERSONA.md', cap: 1500, desc: '本專案角色特化' }
};
// projDir overrides the PROJECT knowledge dir (global scope is always fixed). A background job
// passes its captured dir so a /memory that finishes after a workspace switch still writes to the
// right project. Defaults to the live KNOWLEDGE_DIR.
function memoryFilePath(name, projDir) {
  const spec = MEMORY_SPECS[name];
  if (!spec) return null;
  return path.join(spec.scope === 'global' ? GLOBAL_KNOWLEDGE_DIR : (projDir || KNOWLEDGE_DIR), spec.file);
}
function readMemoryFile(name, projDir) {
  const p = memoryFilePath(name, projDir);
  try { return p && fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : ''; } catch (e) { return ''; }
}
function writeMemoryFileRaw(name, content, projDir) {
  const p = memoryFilePath(name, projDir);
  if (!p) return;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content, 'utf8');
}
function loadMemoryPolicy() {
  for (const p of [path.join(GLOBAL_KNOWLEDGE_DIR, 'memory-policy.md'), path.join(__dirname, 'policy', 'memory-policy.md')]) {
    try { if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8'); } catch (e) {}
  }
  return '';
}
// Build the prompt that asks the current CLI to emit add/replace/remove ops (per the policy),
// grounded in THIS conversation + the CURRENT memory files (so it can supersede & stay bounded).
function buildMemoryUpdatePrompt(messages, guidance, projDir) {
  const convo = messages.slice(0, -1)
    .map(m => (m.role === 'user' ? 'User: ' : 'Assistant: ') + chatMsgText(m)).join('\n');
  let p = loadMemoryPolicy() + '\n\n=== 目前的記憶檔（含字數/上限）===\n';
  for (const name of Object.keys(MEMORY_SPECS)) {
    const spec = MEMORY_SPECS[name];
    const cur = readMemoryFile(name, projDir);
    p += `\n# ${name}（${spec.desc}，目前 ${cur.length}/${spec.cap} 字）\n${cur || '(空)'}\n`;
  }
  if (guidance) p += '\n=== 使用者本次的特別指示 ===\n' + guidance + '\n';
  p += '\n=== 這次對話 ===\n' + (convo || '(對話尚無內容)') + '\n=== 結束 ===\n\n請只輸出政策要求的 JSON（不要其他文字、不要 code fence）。';
  return p;
}
// Extract the ops JSON from a model reply that may be wrapped in prose / fences.
function parseMemoryOps(reply) {
  if (!reply) return null;
  const s = String(reply);
  
  // Try to find a JSON block by scanning backwards from the last '}'
  let j = s.lastIndexOf('}');
  while (j > 0) {
    let braceCount = 0;
    let i = j;
    while (i >= 0) {
      if (s[i] === '}') {
        braceCount++;
      } else if (s[i] === '{') {
        braceCount--;
        if (braceCount === 0) {
          const candidate = s.slice(i, j + 1);
          try {
            const parsed = JSON.parse(candidate);
            if (parsed && (Array.isArray(parsed.ops) || typeof parsed.note === 'string')) {
              return parsed;
            }
          } catch (e) {
            // Not a valid JSON, or not the memory update schema. Keep searching backwards.
          }
        }
      }
      i--;
    }
    j = s.lastIndexOf('}', j - 1);
  }
  
  // Fallback to the original index-based JSON extraction
  const cleaned = s.replace(/```+\s*json/gi, '').replace(/```+/g, '');
  const first = cleaned.indexOf('{'), last = cleaned.lastIndexOf('}');
  if (first >= 0 && last > first) {
    try { return JSON.parse(cleaned.slice(first, last + 1)); } catch (e) {}
  }
  return null;
}
// Apply ops to the bounded files. Returns a human-readable summary of what changed.
function applyMemoryOps(parsed, projDir) {
  const summary = [];
  const ops = (parsed && Array.isArray(parsed.ops)) ? parsed.ops : [];
  for (const op of ops) {
    const name = String(op.file || '').toUpperCase();
    if (!MEMORY_SPECS[name]) continue;
    let content = readMemoryFile(name, projDir);
    if (op.action === 'add' && op.text) {
      const entry = String(op.text).trim().replace(/^[-*]\s*/, '');
      content = content.replace(/\s*$/, '') + '\n- ' + entry + '\n';
      summary.push(`${name}：＋ ${entry.slice(0, 40)}`);
    } else if (op.action === 'replace' && op.old) {
      if (content.includes(op.old)) { content = content.split(op.old).join(op.new || ''); summary.push(`${name}：改寫一條`); }
      else if (op.new) { content = content.replace(/\s*$/, '') + '\n- ' + String(op.new).trim() + '\n'; summary.push(`${name}：＋ ${String(op.new).slice(0, 40)}（原文未找到→改為新增）`); }
      else continue;
    } else if (op.action === 'remove' && op.old) {
      if (content.includes(op.old)) { content = content.split(op.old).join(''); summary.push(`${name}：刪除一條`); } else continue;
    } else continue;
    writeMemoryFileRaw(name, content, projDir);
    const cap = MEMORY_SPECS[name].cap;
    if (content.length > cap * 1.15) summary.push(`⚠️ ${name} 已超出上限（${content.length}/${cap}），下次更新時請壓縮`);
  }
  return summary;
}
// Frozen memory block injected into every chat prompt (Hermes-style). Only files with at least
// one real entry are included, so empty seed files don't bloat the prompt.
function injectMemoryBlock(projDir) {
  let block = '';
  for (const name of Object.keys(MEMORY_SPECS)) {
    const cur = readMemoryFile(name, projDir);
    if (!/^\s*-\s+\S/m.test(cur)) continue;
    // Strip the file header (#) and comment (>) lines — inject only the real entries.
    const body = cur.split(/\r?\n/).filter(l => { const t = l.trim(); return t && !t.startsWith('#') && !t.startsWith('>'); }).join('\n').trim();
    if (body) block += `\n【${name}】\n${body}\n`;
  }
  return block ? '\n=== 你的長期記憶（據此回答，勿逐字覆述）===' + block + '=== 記憶結束 ===\n' : '';
}

// --- Workspace registry (multi-project switching) ---
// Stores known project roots + the active one so the selection survives restarts. Lives in the
// harness install's global home (GLOBAL_KNOWLEDGE_DIR) — off C:\Users (avoids permission quirks),
// gitignored, and invisible in the knowledge menu (getFolderTree only lists *.md).
function getRegistryPath() {
  return path.join(GLOBAL_KNOWLEDGE_DIR, 'projects.json');
}
// Windows paths are case-insensitive and accept both separators, but path.resolve() preserves
// whatever case/separator the caller typed. Registry lookups must ignore both, or the SAME real
// directory typed two different ways (e.g. once via HARNESS_HOME with a lowercase drive letter,
// once pasted from Explorer with an uppercase one) gets registered as two separate entries — the
// frontend's active-workspace match then silently disagrees with which entry the list highlights.
function normalizeRoot(root) {
  return path.resolve(root || '').replace(/\//g, '\\').toLowerCase();
}
function loadRegistry() {
  try {
    const p = getRegistryPath();
    if (fs.existsSync(p)) {
      const reg = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (reg && Array.isArray(reg.projects)) return reg;
    }
  } catch (e) {}
  return { active: WORKSPACE_ROOT, projects: [{ name: path.basename(WORKSPACE_ROOT), root: WORKSPACE_ROOT }] };
}
function saveRegistry(reg) {
  try {
    const p = getRegistryPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(reg, null, 2), 'utf8');
  } catch (e) { console.error('[Harness] Failed to save registry:', e.message); }
}
function setActiveProject(root) {
  const resolved = path.resolve(root);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error('找不到目錄或不是資料夾: ' + resolved);
  }
  WORKSPACE_ROOT = resolved;
  WORKTABLE_DIR = path.join(resolved, '.worktable');
  recomputeHarnessPaths(resolved);
  ensureHarnessScaffold(resolved);
  ensureGlobalScaffold();
  const scaffold = ensureWorktable(resolved);
  const reg = loadRegistry();
  if (!reg.projects.some(p => normalizeRoot(p.root) === normalizeRoot(resolved))) {
    reg.projects.push({ name: path.basename(resolved), root: resolved });
  }
  reg.active = resolved;
  saveRegistry(reg);
  console.log('[Harness] Active workspace switched to: ' + resolved);
  return scaffold;
}
// On startup, the persisted registry.active wins over the env default (the env is only
// the first-run seed); falls back to the default if that dir no longer exists.
function initActiveProject() {
  const reg = loadRegistry();
  let chosen = WORKSPACE_ROOT;
  if (reg.active && fs.existsSync(reg.active)) chosen = path.resolve(reg.active);
  WORKSPACE_ROOT = chosen;
  WORKTABLE_DIR = path.join(chosen, '.worktable');
  recomputeHarnessPaths(chosen);
  ensureHarnessScaffold(chosen);
  ensureGlobalScaffold();
  ensureWorktable(chosen);
  if (!reg.projects.some(p => normalizeRoot(p.root) === normalizeRoot(chosen))) {
    reg.projects.push({ name: path.basename(chosen), root: chosen });
  }
  reg.active = chosen;
  saveRegistry(reg);
}

// --- Project manifest (configurable sidebar / tools / brand per workspace) ---
// Forced cores (chat, worktable) are always present. CodeGraph/DocGraph render only when
// their config block exists. A project without harness.json gets an auto-detected default.
// SPEC-workspace-settings.md §3 / SPEC-sidebar-worktable-card.md §6: `nav` is opt-out (a missing
// key means "shown") so every existing harness.json keeps behaving exactly as before this feature
// shipped. `dashboard`+`task` were merged into a single `worktable` key (C5) since the two buttons
// are now one card, not two independent menu rows.
const DEFAULT_NAV = {
  chat: true,
  worktable: true,
  scheduler: true,
  telegram: true,
  documents: true,
  meeting: true,
  notes: true,
  audioTopics: true,
  pm: true,
  whiteboard: true,
  barcodes: true,
  teleprompter: true,
  uidesign: true
};
function buildDefaultManifest(root) {
  const has = (d) => { try { return fs.existsSync(path.join(root, d)); } catch (e) { return false; } };
  const known = [
    { d: 'governance',  label: '法規與標準 (Governance)', icon: 'scale' },
    { d: 'legislation', label: '立法 (Legislation)',      icon: 'landmark' },
    { d: 'specs',       label: '規格 (Specs)',            icon: 'file-code' },
    { d: 'docs',        label: 'Docs',                     icon: 'book' },
    { d: 'adr',         label: 'ADR',                      icon: 'git-commit' }
  ];
  const sections = [];
  for (const k of known) if (has(k.d)) sections.push({ label: k.label, icon: k.icon, path: k.d, filter: '*.md' });
  const tools = {};
  if (has('.codegraph')) tools.codegraph = { label: 'CodeGraph 探索器', icon: 'network', scope: '' };
  if (has('.docgraph'))  tools.docgraph  = { label: 'DocGraph 知識圖譜', icon: 'git-fork', profile: 'hana' };
  return {
    name: path.basename(root),
    subtitle: 'Workspace',
    icon: 'folder-tree',
    avatar: 'portal/hana_face.png',
    nav: Object.assign({}, DEFAULT_NAV),
    worktable: { label: '工作台 (Worktable)', icon: 'layout-dashboard', path: '.worktable', progress: '.worktable/TASK.md' },
    chat: { label: 'AI 對話 (Chat)', icon: 'message-square' },
    sidebar: { sections },
    tools,
    // WSX2 (SPEC-workspace-settings.md §8.3): plugin display order / hidden set. Both opt-out —
    // a missing/malformed field means "show all, in discovery order", identical to today's behavior.
    // WSXT1 (§14): openMode is a per-plugin-name map; missing entry = 'embed' (today's behavior).
    plugins: { order: [], hidden: [], openMode: {}, slug: {}, openIn: {}, target: {}, externalUrl: {} },
    // SBC-5 (SPEC-sidebar-card-carousel.md §7): defaults mirror "no sidebarCards node at all" —
    // rotate every 8s, quota TTL 300s, every card shown, discovery order. A harness.json that
    // omits this whole node must behave identically to before this feature existed.
    sidebarCards: { rotateSeconds: 8, quotaRefreshSeconds: 300, hidden: [], order: [] }
  };
}
// SBC-5: coerce an arbitrary harness.json `sidebarCards` field — any type mismatch/out-of-range
// value falls back to the matching default field rather than throwing (same per-field drop policy
// as normalizePluginsManifest), so a hand-edited/corrupt harness.json never breaks the sidebar.
function normalizeSidebarCardsManifest(raw, def) {
  const base = def || { rotateSeconds: 8, quotaRefreshSeconds: 300, hidden: [], order: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return Object.assign({}, base);
  const out = Object.assign({}, base);
  if (Number.isInteger(raw.rotateSeconds) && (raw.rotateSeconds === 0 || (raw.rotateSeconds >= 3 && raw.rotateSeconds <= 120))) out.rotateSeconds = raw.rotateSeconds;
  if (Number.isInteger(raw.quotaRefreshSeconds) && (raw.quotaRefreshSeconds === 0 || (raw.quotaRefreshSeconds >= 30 && raw.quotaRefreshSeconds <= 3600))) out.quotaRefreshSeconds = raw.quotaRefreshSeconds;
  if (Array.isArray(raw.hidden)) out.hidden = raw.hidden.filter(x => typeof x === 'string');
  if (Array.isArray(raw.order)) out.order = raw.order.filter(x => typeof x === 'string');
  return out;
}
function isValidRotateSeconds(v) { return Number.isInteger(v) && (v === 0 || (v >= 3 && v <= 120)); }
function isValidQuotaRefreshSeconds(v) { return Number.isInteger(v) && (v === 0 || (v >= 30 && v <= 3600)); }
const PLUGIN_OPEN_MODES = new Set(['embed', 'tab', 'standalone']);
// WSXU (§19 D24): slug format — lowercase alnum + dash, must start with alnum, 1-40 chars.
const PLUGIN_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
// WSXW (§26 D26): the two-dimension open model replacing the old openMode tri-state.
const PLUGIN_OPEN_INS = new Set(['embed', 'tab']);
const PLUGIN_TARGETS = new Set(['internal', 'external']);
// WSXW (§26 D30): externalUrl is fed into window.open()/iframe src — only http(s) accepted, no
// javascript:/data:/relative paths, capped length so a malformed harness.json can't bloat pages.
function isValidExternalUrl(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= 500 && /^https?:\/\//i.test(v);
}
// WSX2: coerce an arbitrary harness.json `plugins` field into { order: string[], hidden: string[],
// openMode: object, slug: object, openIn: object, target: object, externalUrl: object }. Any type
// mismatch (not an object, non-array field, non-string entries) falls back to the empty default
// rather than throwing — a malformed harness.json must never break the whole sidebar.
function normalizePluginsManifest(raw) {
  const asStrArray = (v) => Array.isArray(v) ? v.filter(x => typeof x === 'string') : [];
  const empty = { order: [], hidden: [], openMode: {}, slug: {}, openIn: {}, target: {}, externalUrl: {} };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return empty;
  // WSXT1 (§14): unknown keys or invalid values are dropped per-key, not the whole field — a
  // broken harness.json must never take down the sidebar.
  const openMode = {};
  if (raw.openMode && typeof raw.openMode === 'object' && !Array.isArray(raw.openMode)) {
    for (const k of Object.keys(raw.openMode)) {
      const v = raw.openMode[k];
      if (typeof v === 'string' && PLUGIN_OPEN_MODES.has(v)) openMode[k] = v;
    }
  }
  // WSXU (§21): slug is a per-plugin-name map of page-url aliases. Unknown keys/malformed values
  // are dropped per-key (same reasoning as openMode) — a broken harness.json must never take down
  // the sidebar. Duplicate values are NOT de-duped here (this is the read path, not the write-time
  // validator); a harness.json hand-edited into having duplicates just resolves both keys to the
  // same URL, which is harmless and not this function's job to police.
  const slug = {};
  if (raw.slug && typeof raw.slug === 'object' && !Array.isArray(raw.slug)) {
    for (const k of Object.keys(raw.slug)) {
      const v = raw.slug[k];
      if (typeof k === 'string' && typeof v === 'string' && PLUGIN_SLUG_RE.test(v)) slug[k] = v;
    }
  }
  // WSXW (§28): openIn/target/externalUrl — same per-key drop policy as openMode/slug.
  const openIn = {};
  if (raw.openIn && typeof raw.openIn === 'object' && !Array.isArray(raw.openIn)) {
    for (const k of Object.keys(raw.openIn)) {
      const v = raw.openIn[k];
      if (typeof v === 'string' && PLUGIN_OPEN_INS.has(v)) openIn[k] = v;
    }
  }
  const target = {};
  if (raw.target && typeof raw.target === 'object' && !Array.isArray(raw.target)) {
    for (const k of Object.keys(raw.target)) {
      const v = raw.target[k];
      if (typeof v === 'string' && PLUGIN_TARGETS.has(v)) target[k] = v;
    }
  }
  const externalUrl = {};
  if (raw.externalUrl && typeof raw.externalUrl === 'object' && !Array.isArray(raw.externalUrl)) {
    for (const k of Object.keys(raw.externalUrl)) {
      const v = raw.externalUrl[k];
      if (isValidExternalUrl(v)) externalUrl[k] = v;
    }
  }
  return { order: asStrArray(raw.order), hidden: asStrArray(raw.hidden), openMode, slug, openIn, target, externalUrl };
}
function getManifest(root) {
  const def = buildDefaultManifest(root);
  let m = null;
  try {
    const p = path.join(root, 'harness.json');
    if (fs.existsSync(p)) m = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) { console.error('[Harness] harness.json parse error:', e.message); }
  if (!m) return def;
  return {
    name: m.name || def.name,
    subtitle: (m.subtitle !== undefined) ? m.subtitle : def.subtitle,
    icon: m.icon || def.icon,
    avatar: m.avatar || def.avatar,
    nav: Object.assign({}, DEFAULT_NAV, (m.nav && typeof m.nav === 'object') ? m.nav : {}),
    worktable: Object.assign({}, def.worktable, m.worktable || {}),
    chat: Object.assign({}, def.chat, m.chat || {}),
    sidebar: { sections: (m.sidebar && Array.isArray(m.sidebar.sections)) ? m.sidebar.sections : def.sidebar.sections },
    tools: (m.tools && typeof m.tools === 'object') ? m.tools : def.tools,
    plugins: m.plugins !== undefined ? normalizePluginsManifest(m.plugins) : def.plugins,
    // SBC-5: omitted entirely in an existing harness.json -> def.sidebarCards (full defaults),
    // identical to pre-SBC behavior.
    sidebarCards: m.sidebarCards !== undefined ? normalizeSidebarCardsManifest(m.sidebarCards, def.sidebarCards) : def.sidebarCards
  };
}
// --- Plugin loading (SPEC-plugin-contract.md, TASK.md §P) ---
// Trust model (D4/§5): trust:"code" plugins (they ship executable view/route files) only load for
// workspaces the registry marks trusted:true — PLUS the harness's own dev tree, which is always
// trusted (same "self" carve-out loadCommands() already uses for `scope: self` skills). trust:"prompt"
// plugins would need no gate at all, but P-phase only ships trust:"code" (P5's demo plugin), so every
// plugin discovered today is gated by this check.
function isWorkspaceTrusted(root) {
  try {
    const resolved = path.resolve(root);
    if (resolved.toLowerCase() === HARNESS_HOME.toLowerCase()) return true;
    const reg = loadRegistry();
    const entry = (reg.projects || []).find(p => path.resolve(p.root).toLowerCase() === resolved.toLowerCase());
    return !!(entry && entry.trusted === true);
  } catch (e) { return false; }
}
// Merged plugin list for a resolved workspace (wctx from resolveWorkspace()), annotated with
// `enabled`/`disabledReason` per the trust gate. Untrusted trust:"code" plugins are still RETURNED
// (so the sidebar can show them, disabled, with a reason — §6 "未信任者側欄顯示但停用並標示原因")
// rather than silently omitted.
// SBC-4 (SPEC-sidebar-card-carousel.md §5): plugin.json's optional `cards[]` — each entry needs a
// string id/title/icon/module or is dropped (not the whole plugin) so one malformed card entry
// never breaks that plugin's other cards, same per-item drop policy used elsewhere in this file.
function normalizePluginCards(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const c of raw) {
    if (!c || typeof c !== 'object') continue;
    if (typeof c.id !== 'string' || !c.id || seen.has(c.id)) continue;
    if (typeof c.module !== 'string' || !c.module) continue;
    seen.add(c.id);
    out.push({ id: c.id, title: typeof c.title === 'string' ? c.title : c.id, icon: typeof c.icon === 'string' ? c.icon : 'square', module: c.module });
  }
  return out;
}
// IDX-TREE: discovery result kept in memory per project plugins dir (was re-scanned on every
// /api/status). Plugins are added/removed by writing files (the /plugin skill), not by a server
// route, so instead of trusting "reload after the route" we validate with a few stat() calls: the
// three tier dirs' mtime (add/remove a plugin dir) + every known plugin.json mtime (in-place edit).
const pluginDiscoveryCache = new Map(); // projectDir -> { sig, list }
function pluginDirSig(dirs, list) {
  const m = (f) => { try { return fs.statSync(f).mtimeMs; } catch (e) { return 0; } };
  return [dirs.shipDir, dirs.globalDir, dirs.projectDir].map(m).join(',') + '|' +
    list.map(pl => m(path.join(pl.dir, 'plugin.json'))).join(',');
}
function invalidatePluginCache() { pluginDiscoveryCache.clear(); }
function getPlugins(wctx) {
  const dirs = {
    shipDir: SHIP_PLUGINS_DIR,
    globalDir: GLOBAL_PLUGINS_DIR,
    projectDir: path.join(wctx.harnessDir, 'plugins')
  };
  let hit = pluginDiscoveryCache.get(dirs.projectDir);
  if (!hit || hit.sig !== pluginDirSig(dirs, hit.list)) {
    const fresh = pluginLoader.loadPlugins(dirs);
    hit = { sig: pluginDirSig(dirs, fresh), list: fresh };
    pluginDiscoveryCache.set(dirs.projectDir, hit);
  }
  const list = hit.list;
  const trusted = isWorkspaceTrusted(wctx.root);
  return list.map(p => {
    const gated = p.trust === 'code' && !trusted;
    const reason = gated ? '未信任的工作區（trust:"code" 外掛需 registry 標記 trusted，或位於 Harness 自身開發樹）' : null;
    // D7: cards are still returned (so the settings page can list them + the reason) even when
    // gated — only the carousel-mounting step (frontend) skips them for an untrusted workspace.
    const cards = normalizePluginCards(p.cards).map(c => Object.assign({}, c, { pluginName: p.name, enabled: !gated, disabledReason: reason }));
    return Object.assign({}, p, {
      enabled: !gated,
      disabledReason: reason,
      cards
    });
  });
}
// WSXU (§19 D24 / §21): resolve a plugin by either its `name` OR its configured `slug`, `name`
// always wins on a collision — the lookup order is fixed (name first, slug second) so behavior
// never depends on plugin discovery/load order. `list` is expected to already carry a `slug` field
// per entry (i.e. the output of applyPluginManifestOrder()), but falls back gracefully if not.
function findPluginByKey(list, key) {
  const byName = list.find(p => p.name === key);
  if (byName) return byName;
  return list.find(p => p.slug && p.slug === key) || null;
}
// WSX2 (SPEC-workspace-settings.md §8.4): apply the workspace's manifest.plugins.{order,hidden}
// on top of the discovered plugin list. Named-but-unordered plugins sort after the ordered ones,
// by name. Hidden plugins are still RETURNED (flagged `hidden:true`) — the settings UI needs the
// full list to let the operator un-hide something; only the sidebar (shell/sidebar.js) skips them.
// This is intentionally the single place that does this — /api/status is the only consumer today.
function applyPluginManifestOrder(list, pluginsCfg) {
  const order = (pluginsCfg && Array.isArray(pluginsCfg.order)) ? pluginsCfg.order : [];
  const hidden = new Set((pluginsCfg && Array.isArray(pluginsCfg.hidden)) ? pluginsCfg.hidden : []);
  // WSXT1 (§14): per-plugin openMode map; unset = 'embed' (today's behavior, D16). WSXW keeps this
  // as a read-only legacy field (D28) — it's now derived FROM openIn/target when those are set,
  // and used to derive openIn/target when they are NOT set (migration path for old harness.json).
  const openModeCfg = (pluginsCfg && pluginsCfg.openMode && typeof pluginsCfg.openMode === 'object') ? pluginsCfg.openMode : {};
  // WSXU (§21): per-plugin-name slug map; unset/empty = no alias (name-only, today's behavior).
  const slugCfg = (pluginsCfg && pluginsCfg.slug && typeof pluginsCfg.slug === 'object') ? pluginsCfg.slug : {};
  // WSXW (§28): the two-dimension model. openIn/target only carry a value once the settings UI has
  // written the new fields for that plugin; until then they're absent and D28's migration kicks in.
  const openInCfg = (pluginsCfg && pluginsCfg.openIn && typeof pluginsCfg.openIn === 'object') ? pluginsCfg.openIn : {};
  const targetCfg = (pluginsCfg && pluginsCfg.target && typeof pluginsCfg.target === 'object') ? pluginsCfg.target : {};
  const externalUrlCfg = (pluginsCfg && pluginsCfg.externalUrl && typeof pluginsCfg.externalUrl === 'object') ? pluginsCfg.externalUrl : {};
  const orderIndex = new Map(order.map((name, i) => [name, i]));
  const sorted = list.slice().sort((a, b) => {
    const ai = orderIndex.has(a.name) ? orderIndex.get(a.name) : Infinity;
    const bi = orderIndex.has(b.name) ? orderIndex.get(b.name) : Infinity;
    if (ai !== bi) return ai - bi;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
  return sorted.map(p => {
    const slug = (typeof slugCfg[p.name] === 'string' && slugCfg[p.name]) ? slugCfg[p.name] : null;
    const key = slug || p.name;
    const hasNewFields = PLUGIN_OPEN_INS.has(openInCfg[p.name]) || PLUGIN_TARGETS.has(targetCfg[p.name]);
    let openIn, target;
    if (hasNewFields) {
      openIn = PLUGIN_OPEN_INS.has(openInCfg[p.name]) ? openInCfg[p.name] : 'embed';
      target = PLUGIN_TARGETS.has(targetCfg[p.name]) ? targetCfg[p.name] : 'internal';
    } else {
      // WSXW (§28 D28): migrate the legacy tri-state — embed->(embed,internal),
      // tab->(tab,internal), standalone->(tab,internal). Unset legacy value = embed (D16).
      const legacy = PLUGIN_OPEN_MODES.has(openModeCfg[p.name]) ? openModeCfg[p.name] : 'embed';
      openIn = legacy === 'embed' ? 'embed' : 'tab';
      target = 'internal';
    }
    const externalUrl = (target === 'external' && typeof externalUrlCfg[p.name] === 'string' && externalUrlCfg[p.name]) ? externalUrlCfg[p.name] : null;
    // WSXW (§28): keep emitting openMode, reverse-derived from the new model, so front-ends not
    // yet redeployed after this change don't break. embed+internal->embed, tab+internal->standalone,
    // anything external->tab (closest legacy analog: opens outside the embedded panel).
    const openMode = target === 'external' ? 'tab' : (openIn === 'embed' ? 'embed' : 'standalone');
    return Object.assign({}, p, {
      hidden: hidden.has(p.name),
      openMode,
      openIn,
      target,
      externalUrl,
      slug,
      // WSXU (§21/D20): every plugin lists all its routes, even embed-only ones — the settings UI
      // needs to show "what URL would this be" regardless of openMode. api always uses `name`
      // (D21: plugin code hardcodes /api/x/<name>/, slug must never touch it).
      routes: {
        embed: '/app/x/' + key,
        standalone: '/x/' + key,
        api: '/api/x/' + p.name + '/',
        // WSXW (§28): front-end route for "embed + external URL" (an in-page iframe of externalUrl).
        embedExternal: '/app/xurl/' + key
      }
    });
  });
}
// P3 handler for /api/x/<name>/*. `require()`d fresh (cache-busted) every call, not cached across
// requests: plugin route files are meant to be editable during development (P5's demo plugin) and
// re-requiring a small module per request is cheap next to the CLI/process work the rest of the
// portal already does per request.
function requirePluginModuleFresh(absPath) {
  const resolved = require.resolve(absPath);
  delete require.cache[resolved];
  return require(resolved);
}
function handlePluginApiRoute(req, res, pathname, parsedUrl) {
  const name = pathname.split('/')[3]; // '', 'api', 'x', '<name>', ...
  const wctx = resolveWorkspace(req);
  const plugin = name && getPlugins(wctx).find(p => p.name === name);
  if (!plugin) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'unknown plugin: ' + name }));
  }
  if (!plugin.enabled) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: plugin.disabledReason || 'plugin not trusted' }));
  }
  if (!plugin.routes) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'plugin has no server routes' }));
  }
  const routesPath = path.resolve(plugin.dir, plugin.routes);
  if (!isPathSafe(routesPath, plugin.dir)) {
    res.writeHead(403, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'plugin routes path escapes plugin dir' }));
  }
  let registerFn;
  try {
    const mod = requirePluginModuleFresh(routesPath);
    registerFn = typeof mod === 'function' ? mod : mod && mod.default;
    if (typeof registerFn !== 'function') throw new Error('routes module must export a register(api) function (module.exports = function(api){...})');
  } catch (e) {
    console.error('[plugins] failed to load routes for "' + name + '":', e.message);
    res.writeHead(500, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ error: 'plugin route load failed: ' + e.message }));
  }
  const scoped = new ApiRouter();
  scoped.mount(name, registerFn, () => wctx);
  if (!scoped.dispatch(req, res, pathname, parsedUrl)) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'no matching route in plugin "' + name + '"' }));
  }
}
function getDocgraphProfile(root = WORKSPACE_ROOT) {
  try {
    const name = ((getManifest(root).tools.docgraph) || {}).profile || 'hana';
    return require('../docgraph/profiles/' + name);
  } catch (e) { return docgraphProfile; }
}

// --- Worktable scaffolding ---
// Worktable is a forced core, so every workspace should have the standard structure.
// On activation we create .worktable + the essential files if they are missing (never
// overwriting existing ones). Wrapped in try/catch so a non-writable directory degrades
// gracefully instead of crashing the portal.
function dashboardTemplate(name) {
  const date = new Date().toISOString().slice(0, 10);
  return `# ${name} — Dashboard\n\n> 由 Harness 自動建立的工作台看板 (${date})。\n\n## 專案狀態\n\n- 建立日期：${date}\n- 狀態：🟢 Active\n\n## 進度摘要\n\n（在此記錄專案進度、里程碑與重點。）\n`;
}
function taskTemplate() {
  return `# Active TASK\n\n> 勾選的任務會反映在左上角的 Action 進度條。\n\n- [ ] 設定此工作區的第一個任務\n`;
}
function ensureWorktable(root) {
  const m = getManifest(root);
  const wtPath = (m.worktable && m.worktable.path) || '.worktable';
  const wtDir = path.join(root, wtPath);
  const created = [];
  try {
    if (!fs.existsSync(wtDir)) { fs.mkdirSync(wtDir, { recursive: true }); created.push(wtPath + '/'); }
    const files = [
      { name: 'DASHBOARD.md', content: dashboardTemplate(m.name || path.basename(root)) },
      { name: 'TASK.md', content: taskTemplate() }
    ];
    for (const f of files) {
      const fp = path.join(wtDir, f.name);
      if (!fs.existsSync(fp)) { fs.writeFileSync(fp, f.content, 'utf8'); created.push(wtPath + '/' + f.name); }
    }
    return { ok: true, created };
  } catch (e) {
    console.error('[Harness] Worktable scaffold failed:', e.message);
    return { ok: false, error: e.message, created };
  }
}

const anthropicTools = [
  {
    name: "list_specs",
    description: "Lists all available markdown specification and task files in the workspace (specs/, governance/, legislation/, .worktable/).",
    input_schema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "search_specs",
    description: "Scans all project specifications and task files for target keywords or text patterns, returning matching file paths and line snippets.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The search term or keyword to scan for (e.g. \"Batch 07\", \"eval\", \"excel-service\")."
        }
      },
      required: ["query"]
    }
  },
  {
    name: "read_spec",
    description: "Reads and returns the complete text content of a specific specification or markdown file inside the workspace.",
    input_schema: {
      type: "object",
      properties: {
        filePath: {
          type: "string",
          description: "Relative path of the target file inside the workspace (e.g. \"specs/packages/layout/SPEC-LAYOUT.md\")."
        }
      },
      required: ["filePath"]
    }
  }
];

// REMOVED getClaudeToken() + callClaudeWithTools(): they read the SUBSCRIPTION OAuth accessToken out of
// ~/.claude/.credentials.json and called the API directly with it — the exact "extract the login token and
// use it in your own code" pattern Anthropic suspends accounts for. Both were dead code (never called).
// Hana talks to Claude ONLY through the official claude-code CLI (which manages its own auth) — the
// sanctioned path. Do NOT re-introduce OAuth-token extraction.

function httpsPost(urlStr, headers, payload) {
  return new Promise((resolve, reject) => {
    const parsedUrl = url.parse(urlStr);
    const options = {
      hostname: parsedUrl.hostname,
      path: parsedUrl.path,
      method: 'POST',
      headers: headers
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error(`Failed to parse response: ${data}`));
          }
        } else {
          reject(new Error(`API Error (Status ${res.statusCode}): ${data}`));
        }
      });
    });

    req.on('error', (e) => { reject(e); });
    req.write(JSON.stringify(payload));
    req.end();
  });
}

// callClaudeWithTools() removed — see the note where getClaudeToken() was (dead OAuth-token→API path).

function cleanAnsi(text) {
  if (typeof text !== 'string') return '';
  // 1. Strip OSC Operating System Command sequences (like window title setting: ESC ] 0 ; ... BEL/ESC)
  let clean = text.replace(/\u001b\].*?[\u0007\u001b]/g, '');
  // 2. Strip CSI Control Sequence Introducer sequences (standard colors, cursors, etc.)
  return clean.replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, '');
}

function cleanCliOutput(text) {
  if (typeof text !== 'string') return '';
  let clean = cleanAnsi(text);
  const lines = clean.split('\n');
  const filteredLines = lines.filter(line => {
    const trimmed = line.trim();
    if (trimmed.startsWith('Warning:')) return false;
    if (trimmed.startsWith('Ripgrep is not available')) return false;
    if (trimmed.startsWith('Attempt ')) return false;
    // agy status spinners (e.g. "(Waiting for background task to complete...)") are NOT the
    // answer — they show while agy works. If such a line is all we captured, dropping it makes
    // the reply correctly empty → the empty-handler returns a clear "retry" message instead of
    // showing the spinner text as if it were the answer.
    if (/^\(Waiting for .*\.\.\.\)$/.test(trimmed)) return false;
    return true;
  });
  return filteredLines.join('\n').trim();
}

// agy `--print` exits 0 and writes nothing to stdout/stderr even when the request fails.
// Parse its --log-file to recover a human-readable reason when the reply comes back empty.
// ── Resilient CLI (SPEC-resilient-cli) — Part A detection + Part B limit-aware state ──────────
// We CANNOT query remaining quota from any CLI; we only observe success / rate-limit at call time.
// So Part B reflects reality: per provider+model, remember the last outcome + (if limited) reset.
// Subscription quota is per ACCOUNT (machine-global), so this lives in the global home, not a ws.
const LIMIT_STATE_FILE = path.join(GLOBAL_KNOWLEDGE_DIR, 'cli-limit-state.json');
let limitState = {};   // `${provider}::${model}` -> { provider, model, status, lastUsedAt, resetAt, lastError, updatedAt }
function loadLimitState() { try { limitState = JSON.parse(fs.readFileSync(LIMIT_STATE_FILE, 'utf8')) || {}; } catch (e) { limitState = {}; } }
function saveLimitState() { try { fs.mkdirSync(path.dirname(LIMIT_STATE_FILE), { recursive: true }); fs.writeFileSync(LIMIT_STATE_FILE, JSON.stringify(limitState, null, 2)); } catch (e) {} }
function recordLimitOutcome(provider, model, outcome) {
  if (!provider || provider === 'memory') return;
  const key = `${provider}::${model || ''}`;
  const now = new Date().toISOString();
  const prev = limitState[key] || {};
  if (outcome.status === 'ok') {
    limitState[key] = { provider, model, status: 'ok', lastUsedAt: now, resetAt: null, lastError: null, updatedAt: now };
  } else { // limited
    limitState[key] = { provider, model, status: 'limited', lastUsedAt: prev.lastUsedAt || now, resetAt: outcome.resetAt || prev.resetAt || null, lastError: outcome.error || prev.lastError || null, updatedAt: now };
  }
  saveLimitState();
}

// "2h" / "1h30m" / "45m" / "90s" -> ms
function parseRelativeDuration(s) {
  let ms = 0; const re = /(\d+)\s*([hms])/gi; let m;
  while ((m = re.exec(s))) { const n = +m[1]; ms += m[2].toLowerCase() === 'h' ? n * 3600000 : m[2].toLowerCase() === 'm' ? n * 60000 : n * 1000; }
  return ms || null;
}
// Detect a rate-limit/quota-exhausted signal (+reset time) from a CLI's output (+ agy log). See SPEC B4.
function detectRateLimit(provider, output, logText) {
  const out = (output || '') + '\n' + (logText || '');
  // Parse a reset time. Handles absolute dates ("Jun 19th, 2026 10:01 PM"), and bare times like
  // Claude's "resets 2:30pm (Asia/Taipei)" → today (or tomorrow if already past) at that time.
  const absDate = (raw) => {
    let s = String(raw).replace(/\(.*?\)/g, '').replace(/(\d+)(st|nd|rd|th)/gi, '$1').trim();
    let d = new Date(s);
    if (isNaN(d.getTime())) {
      // 分鐘可省略：Claude 整點時寫「resets 4am」（無冒號），但至少要有「:分」或 am/pm 其一，免得誤吃單獨數字
      const tm = s.match(/^(\d{1,2})(?::(\d{2}))?\s*([ap]m)?\b/i);
      if (tm && (tm[2] !== undefined || tm[3])) {
        d = new Date(); let h = +tm[1];
        if (tm[3] && /pm/i.test(tm[3]) && h < 12) h += 12;
        if (tm[3] && /am/i.test(tm[3]) && h === 12) h = 0;
        d.setHours(h, +(tm[2] || 0), 0, 0);
        if (d.getTime() < Date.now()) d.setDate(d.getDate() + 1);
      }
    }
    return isNaN(d.getTime()) ? null : d.toISOString();
  };
  if (provider === 'codex') {
    if (/usage limit|hit your .{0,20}limit/i.test(out)) {
      const m = out.match(/try again at ([^.\n]+)/i);
      return { limited: true, resetAt: m ? absDate(m[1]) : null };
    }
  } else if (provider === 'gemini') {
    if (/RESOURCE_EXHAUSTED/.test(out)) {
      const m = out.match(/Resets in ([0-9hms]+)/i);
      const ms = m ? parseRelativeDuration(m[1]) : null;
      return { limited: true, resetAt: ms ? new Date(Date.now() + ms).toISOString() : null };
    }
  } else if (provider === 'claude') {
    // Claude Code's 5-hour cap says "session limit" (not "usage limit") and "resets <time>" (no "at").
    if (/usage limit|session limit|rate.?limit|too many requests|\b429\b|hit your .{0,20}limit/i.test(out)) {
      const m = out.match(/resets?(?:\s+at)?\s+([^.\n]+)/i) || out.match(/try again at ([^.\n]+)/i);
      return { limited: true, resetAt: m ? absDate(m[1]) : null };
    }
  } else if (provider === 'grok') {
    // No real rate-limit hit observed yet — best-effort generic patterns (same shape as claude/codex).
    if (/usage limit|rate.?limit|too many requests|\b429\b|quota exceeded/i.test(out)) {
      const m = out.match(/resets?(?:\s+at)?\s+([^.\n]+)/i) || out.match(/try again at ([^.\n]+)/i);
      return { limited: true, resetAt: m ? absDate(m[1]) : null };
    }
  }
  return { limited: false, resetAt: null };
}
// agy auth status from its log (Part A): "not logged into Antigravity" appears on EVERY startup
// before the keyring fallback succeeds, so only treat it as a real failure when NO success follows.
function agyAuthStatus(logText) {
  if (!logText) return 'unknown';
  if (/authenticated successfully|authenticated via keyring|effective:\s*keyring/i.test(logText)) return 'ok';
  if (/not logged into Antigravity|not authenticated/i.test(logText)) return 'auth_failed';
  return 'unknown';
}
function formatLimitMessage(provider, rl) {
  const name = provider === 'gemini' ? 'Antigravity (Gemini)' : provider === 'codex' ? 'Codex' : provider === 'grok' ? 'Grok' : 'Claude';
  let when = '';
  if (rl.resetAt) { try { when = `約 ${new Date(rl.resetAt).toLocaleString('zh-TW', { hour12: false })} 後重置。`; } catch (e) {} }
  return `⚠️ **${name} 配額已用盡（限流）**。${when} 請稍後再試，或先改用其他模型。`;
}

function extractAgyError(logFile) {
  let log = '';
  try {
    log = fs.readFileSync(logFile, 'utf8');
  } catch (e) {
    return null;
  }
  const lines = log.split('\n');

  const quotaLine = lines.find(l => l.includes('RESOURCE_EXHAUSTED'));
  if (quotaLine) {
    const reset = quotaLine.match(/Resets in ([0-9hms]+)/);
    return `⚠️ **Antigravity (Gemini) 配額已用盡** (RESOURCE_EXHAUSTED / 429)。`
      + (reset ? ` 約 ${reset[1]} 後重置。` : '')
      + ` 請稍後再試，或先改用 Claude 模型。`;
  }

  if (lines.some(l => l.includes('not logged into Antigravity') || l.includes('not authenticated'))) {
    return `⚠️ **尚未登入 Antigravity CLI**。請在終端機執行 \`agy\` 完成 Google 登入後再試。`;
  }

  const execErr = lines.filter(l => l.includes('agent executor error')).pop();
  if (execErr) {
    const msg = execErr.replace(/.*agent executor error:\s*/, '').slice(0, 300);
    return `⚠️ **Antigravity CLI 執行錯誤**：${msg}`;
  }

  return null;
}

// CTI-2（SPEC-chat-topic-index.md §3.2/D6）：「這段主題對話的對象還在不在」。便宜判斷（查檔／查一次小清單）、
// 每次請求各種資料只讀一次；判斷不了回 null（前端顯示「不確定」），絕不把不確定當成存在。
function makeTopicExistsFn(wctx) {
  let schedIds = null, pmIds = null;
  const tailOf = (t) => String(t.key).slice(t.kind.length + 1);
  return (t, e) => {
    if (t.level === 'list') return true;   // 功能清單本身永遠在
    const id = tailOf(t);
    switch (t.kind) {
      case 'file': {
        const fp = e.filePath || id;
        const abs = path.resolve(wctx.root, fp);
        if (!isPathSafe(abs, path.resolve(wctx.root))) return null;
        return fs.existsSync(abs);
      }
      case 'meeting': {
        const mid = e.meetingId || id;
        if (!/^[\w.-]+$/.test(mid)) return null;
        return fs.existsSync(path.join(wctx.harnessDir, 'runtime', 'meetings', mid));
      }
      case 'pm': {
        if (!pmIds) pmIds = new Set((readPm().projects || []).map(p => p.id));
        const ids = e.pmProjectIds || id.split(',');
        return ids.length ? ids.every(x => pmIds.has(x)) : null;
      }
      case 'schedule': {
        if (!schedIds) schedIds = new Set(schedulerManager.loadSchedules().map(s => s.id));
        return schedIds.has(id);
      }
      case 'issue': return !!issuesStore.readIssue(HARNESS_HOME, id);
      default: return null;
    }
  };
}

function saveChatSession(sessionId, messages, trace, dir, filePath, origin, schedInfo, pending, scope, chatContext) {
  // dir lets a background JOB save to ITS OWN workspace's history (captured at job start),
  // not the live (mutable) CHAT_HISTORY_DIR — so a job that finishes after the user switched
  // workspaces still writes to the right project.
  const targetDir = dir || CHAT_HISTORY_DIR;
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  const sessionPath = path.join(targetDir, `chat_${sessionId}.json`);
  // Preserve a user-set custom title + the F2 filePath link across saves.
  let title, existingFilePath, existingOrigin, existingSchedule, existingMeetingId, existingPmIds;
  let existingContextKind, existingContextKey, existingContextLabel;
  try {
    if (fs.existsSync(sessionPath)) {
      const ex = JSON.parse(fs.readFileSync(sessionPath, 'utf8'));
      title = ex.title; existingFilePath = ex.filePath;
      existingOrigin = ex.origin; existingSchedule = ex.schedule;
      existingMeetingId = ex.meetingId; existingPmIds = ex.pmProjectIds;
      existingContextKind = ex.contextKind; existingContextKey = ex.contextKey; existingContextLabel = ex.contextLabel;
    }
  } catch (e) {}
  // 對話脈絡（文件 / 會議 / 專案）：跟 filePath 一樣要跨存檔保留，因為歷史列表靠它判斷
  // 「這是不是從『AI 對話』直接開的對話」——有脈絡的一律不列出（見 getChatHistories）。
  const meetingId = (scope && scope.meetingId) || existingMeetingId || null;
  const pmProjectIds = (scope && scope.pmProjectIds) || existingPmIds || null;
  // CTX6 (SPEC-view-chat-context.md §7): 通用脈絡欄位（schedule/uidesign/whiteboard/notes/...），
  // 與 filePath/meetingId/pmProjectIds 並存、不取代。只在有新值時覆蓋，否則保留舊值（跨存檔延續）。
  const contextKind = (chatContext && chatContext.kind) || existingContextKind || null;
  const contextKey = (chatContext && chatContext.key) || existingContextKey || null;
  const contextLabel = (chatContext && chatContext.label) || existingContextLabel || null;
  // H1: origin — explicit param > preserved from file > backward-compat inference from sessionId prefix.
  const effectiveOrigin = origin || existingOrigin || (sessionId.startsWith('sched_') ? 'schedule' : 'human');
  const data = {
    sessionId,
    title,
    origin: effectiveOrigin,
    // H1: schedule block present only for scheduled sessions; preserved across re-saves.
    ...(schedInfo ? { schedule: schedInfo } : (existingSchedule ? { schedule: existingSchedule } : {})),
    // F2: the file this conversation is about (relative-to-workspace path = the stable key).
    filePath: filePath || existingFilePath || null,
    ...(meetingId ? { meetingId } : {}),
    ...(pmProjectIds ? { pmProjectIds } : {}),
    // CTX6: generic view context (schedule/uidesign/whiteboard/notes/...), persisted so
    // getChatHistories() can exclude it and GET /api/chat-sessions?ctxKey= can find it back.
    ...(contextKind ? { contextKind, contextKey, contextLabel } : {}),
    updatedAt: new Date().toISOString(),
    messages,
    trace,
    // X1 (SPEC-chat-durability): unlike title/filePath/origin/schedule above, `pending` is NEVER
    // preserved from the existing file — it must be explicitly passed on every write. That's what
    // makes finalize's call (which omits it) clear it: JSON.stringify drops the `undefined` key.
    ...(pending ? { pending } : {}),
  };
  chatIndex.writeFileAtomicSync(sessionPath, JSON.stringify(data, null, 2));   // IDX-CHAT：先寫暫存再換名
  chatIndex.syncUpsert(targetDir, data, sessionId);                           // IDX-CHAT：業務檔寫好後同步目錄
}

// CBG-3 (SPEC-chat-background-task.md §3.2): per-session serialization lock, shared by EVERY
// writer that touches a chat session file — the foreground turn's pending/checkpoint/finalize
// saves AND a background task's result append. Without this, two writers racing a plain
// read→modify→write would clobber each other (AC5). `_chatSessionLocks` holds a promise-chain
// tail per sessionId; each caller's work is queued onto it, so writers for the SAME session always
// run one-at-a-time and in call order, while different sessions never block each other.
const _chatSessionLocks = new Map();
function withChatSessionLock(sessionId, fn) {
  const prev = _chatSessionLocks.get(sessionId) || Promise.resolve();
  const next = prev.then(fn, fn).finally(() => {
    if (_chatSessionLocks.get(sessionId) === next) _chatSessionLocks.delete(sessionId);
  });
  // Swallow so one caller's rejection doesn't poison the chain for the next queued writer; each
  // caller still gets its own rejection via the returned `next` promise.
  next.catch(() => {});
  _chatSessionLocks.set(sessionId, next);
  return next;
}

// Read just the `messages` array off a session file right now (not a cached copy) — used to
// detect whether another writer appended something since the caller's own snapshot was taken.
function readChatSessionMessages(sessionId, dir) {
  try {
    const p = path.join(dir || CHAT_HISTORY_DIR, `chat_${sessionId}.json`);
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    return Array.isArray(data.messages) ? data.messages : [];
  } catch (e) { return []; }
}

// Merge-aware save — MUST be called from inside withChatSessionLock(). `knownMessages` is the
// caller's own in-memory snapshot (a believed-prefix of what's on disk); `appendMsgs` are new
// message(s) the caller wants to add after it. Reconciles against whatever is ACTUALLY on disk
// right now: if another writer (e.g. a background task's append) slipped in extra messages after
// `knownMessages` while this caller wasn't looking, those are preserved and the new message(s)
// land after them — nobody's write is silently dropped (SPEC-chat-background-task.md AC5).
function saveChatSessionMerged(sessionId, knownMessages, appendMsgs, trace, dir, filePath, origin, schedInfo, pending, scope, chatContext, insertFn) {
  const diskMessages = readChatSessionMessages(sessionId, dir);
  const extra = (diskMessages.length >= knownMessages.length) ? diskMessages.slice(knownMessages.length) : [];
  // CMQ-5: `insertFn` (optional) places the new message(s) by question order instead of plain append.
  const finalMessages = insertFn
    ? insertFn(knownMessages.concat(extra), appendMsgs || [])
    : knownMessages.concat(extra).concat(appendMsgs || []);
  saveChatSession(sessionId, finalMessages, trace, dir, filePath, origin, schedInfo, pending, scope, chatContext);
  return finalMessages;
}

// CBG-3: append ONE message (a background task's result) to an EXISTING chat session, under the
// shared per-session lock. Never overwrites the whole file — reads whatever is on disk at the
// moment the lock is actually acquired (so it naturally waits out any foreground turn currently
// mid-write) and appends after it. Returns false (and logs, doesn't throw) if the session file
// doesn't exist yet — a background task should only ever target a session that was already
// persisted (the delegating turn's own send-time save, per SPEC-chat-durability §3.1).
function appendMessageToChatSession(sessionId, dir, msg) {
  return withChatSessionLock(sessionId, () => {
    const targetDir = dir || CHAT_HISTORY_DIR;
    const sessionPath = path.join(targetDir, `chat_${sessionId}.json`);
    let existing = null;
    try { existing = JSON.parse(fs.readFileSync(sessionPath, 'utf8')); } catch (e) {}
    if (!existing) {
      console.error(`[ChatBG] appendMessageToChatSession: session ${sessionId} not found under ${targetDir} — skipped`);
      return false;
    }
    const messages = Array.isArray(existing.messages) ? existing.messages : [];
    messages.push(msg);
    saveChatSession(
      sessionId, messages, existing.trace || [], targetDir,
      existing.filePath, existing.origin, existing.schedule, null,
      { meetingId: existing.meetingId, pmProjectIds: existing.pmProjectIds },
      existing.contextKind ? { kind: existing.contextKind, key: existing.contextKey, label: existing.contextLabel } : null
    );
    return true;
  });
}

// X1-X3 (SPEC-chat-durability): write the CURRENT half-finished turn to disk — used before
// dispatching to a CLI (X1), on throttled mid-run checkpoints (X2), and by /api/chat/flush + the
// Deploy-time flush (X3). `ctx.pendingSince` is set once per job so every checkpoint of the same
// turn reports the same start time.
function saveChatPending(ctx, trace) {
  if (!ctx.pendingSince) ctx.pendingSince = new Date().toISOString();
  // CBG-3: go through the shared per-session lock + merge-aware save (not a bare saveChatSession)
  // so a background task's append landing mid-turn isn't clobbered by the next checkpoint's
  // from-memory rewrite of ctx.messages — see withChatSessionLock / saveChatSessionMerged above.
  try {
    withChatSessionLock(ctx.activeSessionId, () => {
      saveChatSessionMerged(ctx.activeSessionId, ctx.messages, [], trace || [], ctx.wctx && ctx.wctx.chatHistoryDir,
        ctx.filePath, ctx.origin, ctx.schedInfo,
        { since: ctx.pendingSince, model: ctx.modelArg, jobId: ctx.jobId },
        { meetingId: ctx.meetingId, pmProjectIds: ctx.pmProjectIds }, ctx.rawContext);
    });
  } catch (e) { console.error('[Chat] pending save failed (continuing):', e.message); }
}

// X2: throttled (>=30s apart) checkpoint during a long-running CLI turn — called from each
// provider's stdout/onData handler with the accumulated partial output so far.
// LAG-1b: partialText 可傳「函式」——先過 30 秒節流，真的要存檔時才呼叫它取文字，
// 避免每收一小段輸出就把整份輸出重新解析／清理一遍（主線被霸佔、網頁卡頓的主因）。
function checkpointChatSession(ctx, partialText, toolName) {
  const now = Date.now();
  if (ctx._lastCheckpointAt && now - ctx._lastCheckpointAt < 30000) return;
  ctx._lastCheckpointAt = now;
  if (typeof partialText === 'function') { try { partialText = partialText(); } catch (e) { partialText = ''; } }
  const trace = [{ toolName, args: {}, resultPreview: cleanCliOutput(partialText || '').slice(0, 500) }];
  ctx._lastCheckpointTrace = trace;
  saveChatPending(ctx, trace);
}

// G10/W3: ensure runtime/meetings is a local git repo (audit trail, no remote, never push).
async function ensureMeetingsGit(meetingsDir) {
  try {
    fs.mkdirSync(meetingsDir, { recursive: true });
    if (!fs.existsSync(path.join(meetingsDir, '.git'))) {
      const gitEnv = Object.assign({}, process.env, {
        GIT_AUTHOR_NAME: 'Hana', GIT_AUTHOR_EMAIL: 'hana@harness',
        GIT_COMMITTER_NAME: 'Hana', GIT_COMMITTER_EMAIL: 'hana@harness',
      });
      await spawnAsync('git', ['init'], { cwd: meetingsDir, env: gitEnv });
      // Write .gitignore to exclude audio files (large, not useful in diff)
      fs.writeFileSync(path.join(meetingsDir, '.gitignore'), '*.wav\n*.opus\n*.mp3\nSTOP\n', 'utf8');
      await spawnAsync('git', ['add', '-A'], { cwd: meetingsDir, env: gitEnv });
      await spawnAsync('git', ['commit', '-m', 'init meetings audit repo'], { cwd: meetingsDir, env: gitEnv });
    }
  } catch (e) { console.warn('[Meeting] ensureMeetingsGit error:', e.message.slice(0, 200)); }
}

// G10/W3: auto-commit any write to the meetings audit repo.
// meetingsDir = <workspace>/.harness/runtime/meetings (the repo root)
// action      = e.g. 'started', 'stopped', 'diarized', 'summary edited', 'removed'
// actor       = 'Hana' or '老闆'
// LAG-2：改成非同步＋串接佇列（git add -A 在大型稽核庫可跑數秒，原本會凍住整台伺服器；多筆提交排隊以免搶 index.lock）。
// 呼叫端都是「提交後不看結果」的稽核動作，故保持 fire-and-forget（回傳 Promise 但沒人需要等）。
let _mtgGitChain = Promise.resolve();
function meetingGitCommit(meetingsDir, meetingId, action, actor) {
  _mtgGitChain = _mtgGitChain.then(() => _meetingGitCommitNow(meetingsDir, meetingId, action, actor)).catch(() => {});
  return _mtgGitChain;
}
async function _meetingGitCommitNow(meetingsDir, meetingId, action, actor) {
  try {
    await ensureMeetingsGit(meetingsDir);
    const gitEnv = Object.assign({}, process.env, {
      GIT_AUTHOR_NAME: actor || 'Hana', GIT_AUTHOR_EMAIL: 'hana@harness',
      GIT_COMMITTER_NAME: actor || 'Hana', GIT_COMMITTER_EMAIL: 'hana@harness',
    });
    // timeout: a hung local git (e.g. a stale index.lock) must not hang the queue forever.
    await spawnAsync('git', ['add', '-A'], { cwd: meetingsDir, env: gitEnv, timeout: 20000 });
    const msg = meetingId + ': ' + action + ' by ' + (actor || 'Hana');
    const r = await spawnAsync('git', ['commit', '-m', msg], { cwd: meetingsDir, env: gitEnv, timeout: 20000 });
    if (r.status !== 0) {
      const errStr = ((r.stderr || '')).toString() + ((r.stdout || '')).toString();
      if (!errStr.includes('nothing to commit') && !errStr.includes('nothing added to commit')) {
        console.warn('[Meeting] git commit warn:', errStr.slice(0, 300));
      }
    }
  } catch (e) { console.warn('[Meeting] meetingGitCommit failed:', e.message.slice(0, 200)); }
}


// ── MTG-ABRT-01：錄製行程「沒按停止就死掉」＝靜默中斷 ───────────────────────────────
// 踩過的雷：venv 缺 CUDA 執行庫會把整個 meeting_record.py 行程硬殺（不是丟例外），錄音只留
// 十幾秒、逐字稿全空，但 meta.status 仍停在 'recording'，畫面永遠顯示「🔴 錄製中」——指揮官
// 只會覺得「怎麼沒在錄」，要事後翻檔案才發現。過去只有 /api/meeting/stop 才會補標 aborted，
// 不按停止就永遠沒人知道。下面兩支讓行程退出的當下就把中斷寫進 meta 並對外通知。

// 從 stderr 尾巴萃取一句「人看得懂」的中斷原因（給前端警告列直接顯示）。
function meetingAbortReason(code, errTail) {
  const lines = String(errTail || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
  // 只抓「看起來像錯誤」的那一行。錄製程式平常就把進度訊息寫 stderr（例：「音源：mic…」），
  // 直接拿最後一行會把這種正常訊息當成「中斷原因」講給指揮官聽，反而誤導。
  const BAD = /(Error|Exception|Traceback|Fatal|failed|Failed|not found|No such|錯誤|失敗|找不到|無法)/;
  let detail = '';
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 25; i--) {
    if (BAD.test(lines[i])) { detail = lines[i].slice(0, 300); break; }
  }
  // 4294967295 (=0xFFFFFFFF) 是 Windows 行程被外力終止的典型碼，別把它當成程式自己的結束碼顯示。
  const killed = (code === null || code === undefined || code === 4294967295 || code < 0);
  const codeTxt = killed ? '行程被強制結束' : ('結束碼 ' + code);
  if (detail) return detail + '（' + codeTxt + '）';
  return '錄製程式沒有正常結束（' + codeTxt + '），音檔與逐字稿可能不完整。';
}

// 推 Telegram：人不在畫面前也收得到（畫面警告列見 index.html mtgUpdateAlert）。
function notifyMeetingAborted(meta, wctx) {
  try {
    const wsLabel = path.basename((wctx && wctx.root) || WORKSPACE_ROOT) || '';
    schedulerManager.sinkManager.deliverOne('telegram', {
      kind: 'meeting_aborted',
      workspaceLabel: wsLabel,
      title: meta.title || meta.meetingId,
      reason: meta.abortReason || '',
    }).catch(e => console.error('[Meeting] telegram push failed:', e.message));
  } catch (e) { console.error('[Meeting] notifyMeetingAborted failed:', e.message); }
}

// 行程退出時判定是否為靜默中斷；是 → 標 meta、留痕、通知。回傳是否標記了中斷。
function markMeetingAbortedIfCrashed(meetingId, meetingDir, code, errTail, wctx, reasonOverride) {
  try {
    if (fs.existsSync(path.join(meetingDir, 'STOP'))) return false;   // 指揮官按了停止＝正常收尾
    const metaPath = path.join(meetingDir, 'meta.json');
    let m = null;
    try { m = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (e) { return false; }
    if (!m || m.status !== 'recording') return false;                 // 已寫 done/error＝正常結束
    m.status = 'aborted';
    m.finishedAt = new Date().toISOString();
    m.abortReason = reasonOverride || meetingAbortReason(code, errTail);
    fs.writeFileSync(metaPath, JSON.stringify(m, null, 2), 'utf8');
    meetingsIndex.syncDir(meetingDir);
    console.error('[Meeting] ' + meetingId + ' 錄製中斷：' + m.abortReason);
    meetingGitCommit(path.dirname(meetingDir), meetingId, 'aborted (process died)', 'Hana');
    notifyMeetingAborted(m, wctx);
    return true;
  } catch (e) { console.error('[Meeting] markMeetingAbortedIfCrashed failed:', e.message); return false; }
}

// ── MTG-SUM-01: shared primitive「跑 N 模型」(SPEC-meeting-summary §3 / SPEC-multi-model-panel) ──
// Run N models SEQUENTIALLY over ONE prompt and return N results. Serial (not concurrent) to avoid
// CLI auth contention (D4). Each model gets its own timeout; a failure/empty result is a forfeit
// (ok:false), NEVER retried. Consumed by multi-model meeting summary (Q) and (future) deep-think (§O).
//   opts = { prompt, models:['provider::model',...], perTimeoutMs, wsRoot }
//   → [{ model:'provider::model', ok, output, elapsedMs, error? }]
async function runModelsSequential({ prompt, models, perTimeoutMs, wsRoot } = {}) {
  const list = (Array.isArray(models) ? models : []).filter(Boolean);
  const timeoutMs = perTimeoutMs || 180000;
  const results = [];
  for (const modelKey of list) {
    const startedAt = Date.now();
    let ok = false, output = '', error = null;
    try {
      const { provider, modelArg } = parseChatModel(modelKey);
      output = await _spawnCliPrintOnce({ provider, modelArg, prompt, wsRoot, timeoutMs });
      const t = (output || '').trim();
      ok = !!(t && !t.startsWith('❌') && !t.startsWith('⚠️'));
    } catch (e) { error = e.message; ok = false; }
    const r = { model: modelKey, ok, output: output || '', elapsedMs: Date.now() - startedAt };
    if (error) r.error = error;
    results.push(r);
  }
  return results;
}

// One-shot, ctx-free CLI --print spawn for a single model. Reuses the same launchers/args as the
// chat engine (chatViaClaude/Codex/Gemini) but decoupled from the streaming `ctx` machinery.
// Resolves the (cleaned) reply text; rejects only on spawn error. Applies its own timeout.
function _spawnCliPrintOnce({ provider, modelArg, prompt, wsRoot, timeoutMs } = {}) {
  const { spawn } = require('child_process');
  const os = require('os');
  const cwd = wsRoot || HARNESS_HOME;
  const to = timeoutMs || 180000;
  return new Promise((resolve, reject) => {
    if (provider === 'claude') {
      const { cmd, prefix } = claudeLauncher();
      const env = Object.assign({}, process.env, { GEMINI_CLI_TRUST_WORKSPACE: 'true' });
      if (wsRoot) env.HARNESS_PROJECT_ROOT = wsRoot;
      // --output-format json (§UA-1): same shared parser as the other 2 Claude CLI call sites —
      // on a malformed/missing body it falls back to plain text, never an empty resolve().
      const args = [...prefix, '--print', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', ...replyLanguageArgs(), '--model', modelArg || 'sonnet'];
      const child = spawn(cmd, args, { cwd, shell: true, stdio: ['pipe', 'pipe', 'pipe'], env });
      let out = '', err = '', done = false;
      const oneShotStartT = Date.now();
      const killer = setTimeout(() => { if (!done) { try { child.kill('SIGINT'); } catch (e) {} } }, to);
      child.stdout.on('data', d => out += d.toString());
      child.stderr.on('data', d => err += d.toString());
      child.on('close', () => {
        if (done) return; done = true; clearTimeout(killer);
        const parsedOneShot = usageTracker.parseClaudeCliOutput(out || err, cleanCliOutput);
        recordUsageForChat(wsRoot, { trigger: 'chat', background: true, sessionId: null, scheduleId: null }, null, 'claude', modelArg || 'sonnet', parsedOneShot.usage, parsedOneShot.costUsd, parsedOneShot.source, Date.now() - oneShotStartT);
        resolve(parsedOneShot.text);
      });
      child.on('error', (e) => { if (done) return; done = true; clearTimeout(killer); reject(e); });
      try { child.stdin.write(prompt); child.stdin.end(); } catch (e) {}
      return;
    }
    if (provider === 'codex') {
      const model = modelArg || 'gpt-5.6-terra';
      const outFile = path.join(os.tmpdir(), `codex_sum_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`);
      const args = ['exec', '-m', model, '--dangerously-bypass-approvals-and-sandbox', '-c', 'model_reasoning_effort=low', '-c', 'mcp_servers={}', '--skip-git-repo-check', '--output-last-message', outFile, '-'];
      const child = spawn('codex', args, { cwd, shell: true, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
      let out = '', done = false;
      const codexOneShotStartT = Date.now();
      const killer = setTimeout(() => { if (!done) { try { child.kill('SIGINT'); } catch (e) {} } }, to);
      child.stdout.on('data', d => out += d.toString());
      child.on('close', () => {
        if (done) return; done = true; clearTimeout(killer);
        let reply = '';
        try { if (fs.existsSync(outFile)) reply = fs.readFileSync(outFile, 'utf8').trim(); } catch (e) {}
        try { fs.unlinkSync(outFile); } catch (e) {}
        if (!reply) reply = extractCodexReply(out) || cleanCliOutput(out);
        const codexOneShotUsage = usageTracker.codexApproxUsage();
        recordUsageForChat(wsRoot, { trigger: 'chat', background: true, sessionId: null, scheduleId: null }, null, 'codex', model, codexOneShotUsage.tokens, null, codexOneShotUsage.source, Date.now() - codexOneShotStartT);
        resolve(reply);
      });
      child.on('error', (e) => { if (done) return; done = true; clearTimeout(killer); try { fs.unlinkSync(outFile); } catch (_) {} reject(e); });
      try { child.stdin.write(prompt); child.stdin.end(); } catch (e) {}
      return;
    }
    if (provider === 'grok') {
      const home = process.env.USERPROFILE || path.join(process.env.HOMEDRIVE || 'C:', process.env.HOMEPATH || '');
      const grokPath = path.join(home, '.grok', 'bin', 'grok.exe');
      const model = modelArg || 'grok-4.5';
      let promptFile = null;
      const promptArgs = Buffer.byteLength(prompt, 'utf8') > 6000
        ? (promptFile = path.join(os.tmpdir(), `grok_sumprompt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`),
           fs.writeFileSync(promptFile, prompt, 'utf8'),
           ['--prompt-file', promptFile])
        : ['-p', prompt];
      const args = ['--model', model, '--output-format', 'plain', ...promptArgs];
      const child = spawn(grokPath, args, { cwd, shell: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
      let out = '', done = false;
      const cleanup = () => { if (promptFile) { try { fs.unlinkSync(promptFile); } catch (e) {} } };
      const killer = setTimeout(() => { if (!done) { try { child.kill('SIGINT'); } catch (e) {} } }, to);
      child.stdout.on('data', d => out += d.toString());
      child.on('close', () => { if (done) return; done = true; clearTimeout(killer); cleanup(); resolve(cleanCliOutput(out)); });
      child.on('error', (e) => { if (done) return; done = true; clearTimeout(killer); cleanup(); reject(e); });
      return;
    }
    if (provider === 'gemini') {
      const pty = require('node-pty');
      const home = process.env.USERPROFILE || path.join(process.env.HOMEDRIVE || 'C:', process.env.HOMEPATH || '');
      const agyPath = path.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe');
      const agyModelLabel = modelArg || 'gemini-3.5-flash';
      const geminiEffort = resolveGeminiEffort(agyModelLabel, null);
      const agyLogFile = path.join(os.tmpdir(), `agy_sum_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.log`);
      let agyPrompt = prompt, agyPromptFile = null;
      if (Buffer.byteLength(prompt, 'utf8') > 6000) {   // Windows argv cap — spill big prompts to a file
        try {
          agyPromptFile = path.join(os.tmpdir(), `agy_sumprompt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`);
          fs.writeFileSync(agyPromptFile, prompt, 'utf8');
          agyPrompt = `請讀取檔案 ${agyPromptFile}（UTF-8 純文字），它是你這次要執行的完整指示。讀完後嚴格依照其中要求作答，不要複述指示本身。`;
        } catch (e) { agyPrompt = prompt; agyPromptFile = null; }
      }
      const args = ['--dangerously-skip-permissions', '--model', agyModelLabel, ...(geminiEffort ? ['--effort', geminiEffort] : []), '--print-timeout', '60m', '--log-file', agyLogFile, '--print', agyPrompt];
      const cleanup = () => { try { fs.unlinkSync(agyLogFile); } catch (_) {} if (agyPromptFile) { try { fs.unlinkSync(agyPromptFile); } catch (_) {} } };
      let p;
      try { p = pty.spawn(agyPath, args, { name: 'xterm-256color', cols: 200, rows: 50, cwd, env: Object.assign({}, process.env, { GEMINI_CLI_TRUST_WORKSPACE: 'true', TERM: 'xterm-256color' }) }); }
      catch (e) { cleanup(); return reject(e); }
      let out = '', done = false;
      const geminiOneShotStartT = Date.now();
      const recordGeminiOneShot = () => recordUsageForChat(wsRoot, { trigger: 'chat', background: true, sessionId: null, scheduleId: null }, null, 'gemini', agyModelLabel, null, null, 'unavailable', Date.now() - geminiOneShotStartT);
      const killer = setTimeout(() => { if (done) return; done = true; try { p.kill(); } catch (e) {} cleanup(); recordGeminiOneShot(); resolve(cleanCliOutput(out)); }, to);
      p.onData(d => { out += d; });
      p.onExit(() => { if (done) return; done = true; clearTimeout(killer); cleanup(); recordGeminiOneShot(); const reply = cleanCliOutput(out); const parts = splitGeminiReply(reply); resolve((parts && parts.answer) || reply); });
      p.on('error', (e) => { if (done) return; done = true; clearTimeout(killer); cleanup(); reject(e); });
      return;
    }
    reject(new Error('unknown provider: ' + provider));
  });
}

const DEFAULT_MEETING_MODEL = 'claude::sonnet';
const MEETING_SUMMARY_TIMEOUT_MS = 180000;
const _meetingSummarizeInFlight = new Set();   // MTG-SUM-04: de-dup lazy + manual runs per meeting

// MCR1 (SPEC-meeting-correction §4): 校正分段常數 — 長會議必須分段餵，避免單次 prompt 過長。
const MEETING_CORRECT_CHUNK_LINES = 120;
const MEETING_CORRECT_CHUNK_CHARS = 4000;
const MEETING_CORRECT_OVERLAP_LINES = 5;
const _meetingCorrectInFlight = new Set();   // MTG-COR-02: de-dup concurrent correct runs per meeting

// P3 (§5.5.3): normalize a `parts` selection — {summary,keypoints,actions}, default all true.
function _normalizeMeetingParts(parts) {
  const p = parts || {};
  return { summary: p.summary !== false, keypoints: p.keypoints !== false, actions: p.actions !== false };
}

// P3: prompt is built dynamically from `parts` — 方案 A′ (MSUM-D1) asks the model for only the
// checked sections in ONE call. `existingSummaryMd` (when summary isn't requested this run but a
// prior version exists) is fed back as context so regenerated keypoints/actions stay consistent.
function _meetingSummaryPrompt(title, transcript, parts, existingSummaryMd) {
  parts = _normalizeMeetingParts(parts);
  const sections = [];
  if (parts.summary) sections.push('## SUMMARY\n（Markdown，整體概述敘事，總長不超過 300 字）');
  if (parts.keypoints) sections.push('## KEYPOINTS\n（Markdown 條列會議重點與決議，總長不超過 400 字）');
  if (parts.actions) sections.push(
    '## ACTIONS_JSON\n（純 JSON 陣列，每筆格式 {"id":"1","item":"...","owner":"","due":"","done":false,"source":"extracted"}，'
    + '若能從逐字稿找到 owner/due 就填，找不到留空字串。輸出必須是合法 JSON 陣列，不要加 markdown code block。）'
  );
  let p = '以下是一場會議的逐字稿，來源逐字稿可能簡繁混排（例如標題簡體、內文繁體），請一併理解全部內容，'
    + '不要因為字形不同而略過任何段落；請用繁體中文輸出下列部分，嚴格遵守格式：\n\n' + sections.join('\n\n') + '\n\n會議標題：' + title + '\n';
  if (existingSummaryMd && existingSummaryMd.trim()) {
    p += '\n（此模型已有的整體摘要，僅供你保持語氣與內容一致，不必重複輸出）：\n' + existingSummaryMd.trim() + '\n';
  }
  p += '\n逐字稿：\n' + String(transcript).slice(0, 14000);
  return p;
}

// 彙整 prompt (D2/MSUM-D3): a lead model reads all N versions' 摘要+重點 → one consolidated best
// pair (actions merge separately via _mergeMeetingActions — no ACTIONS_JSON asked here).
function _meetingMergePrompt(title, okParsed) {
  let p = '以下是多個 AI 模型針對同一場會議各自整理的內容（分「整體摘要」與「會議重點」兩部分）。'
    + '請你作為主編，參考各版之長、補齊彼此的漏項，分別產出一份「最完整、最有條理」的最佳版本。'
    + '嚴格只輸出以下格式（不要評論各版差異）：\n\n'
    + '## SUMMARY\n（Markdown，整體概述敘事，總長不超過 300 字）\n\n'
    + '## KEYPOINTS\n（Markdown 條列，會議重點與決議，總長不超過 400 字）\n\n'
    + '會議標題：' + title + '\n\n';
  okParsed.forEach((v, i) => {
    p += '── 版本 ' + (i + 1) + '（模型：' + v.model + '）──\n摘要：\n' + (v.summaryMd || '（無）')
      + '\n重點：\n' + (v.keypointsMd || '（無）') + '\n\n';
  });
  return p;
}

// P3: parses up to three sections. `parts` (the request that produced rawOutput) is only used for
// the unstructured-fallback case (no headers found at all) to decide which single field to fill.
function _parseMeetingSummaryOutput(rawOutput, parts) {
  parts = _normalizeMeetingParts(parts);
  const sumMatch = rawOutput.match(/##\s*SUMMARY\s*\n([\s\S]*?)(?=##\s*KEYPOINTS\b|##\s*ACTIONS_JSON\b|$)/i);
  const kpMatch = rawOutput.match(/##\s*KEYPOINTS\s*\n([\s\S]*?)(?=##\s*ACTIONS_JSON\b|$)/i);
  const actMatch = rawOutput.match(/##\s*ACTIONS_JSON\s*\n([\s\S]*?)$/i);
  let summaryMd = sumMatch ? sumMatch[1].trim() : '';
  let keypointsMd = kpMatch ? kpMatch[1].trim() : '';
  let actions = [];
  if (actMatch) {
    try { actions = JSON.parse(actMatch[1].trim()); } catch (e) {
      const m = (actMatch[1] || '').match(/\[[\s\S]*\]/);
      if (m) { try { actions = JSON.parse(m[0]); } catch (_) {} }
    }
  }
  if (!Array.isArray(actions)) actions = [];
  if (!sumMatch && !kpMatch && !actMatch) {   // unstructured fallback: whole output → the requested part
    const fallback = rawOutput.trim() || '（產生失敗）';
    if (parts.summary) summaryMd = fallback;
    else if (parts.keypoints) keypointsMd = fallback;
  }
  return { summaryMd, keypointsMd, actions };
}

// P3 §5.5.5 相容: pre-P3 summary.md embeds 【重點】(and 【決議】) inline — pull that out as the
// keypoints fallback for meetings that never got a keypoints.md written.
function _extractLegacyKeypoints(summaryMd) {
  const s = String(summaryMd || '');
  const kp = s.match(/【重點】([\s\S]*?)(?=【決議】|【待辦】|$)/);
  const de = s.match(/【決議】([\s\S]*?)(?=【待辦】|$)/);
  let out = '';
  if (kp) out += kp[1].trim();
  if (de) out += (out ? '\n\n' : '') + '【決議】\n' + de[1].trim();
  return out.trim() || null;
}

// modelKey 'claude::opus' → filename-safe fragment 'claude.opus' (Windows disallows ':').
function modelFileKey(modelKey) {
  return String(modelKey).replace(/::/g, '.').replace(/[^\w.\-]+/g, '_');
}

// MTG-EXP-01: 'claude::sonnet' → 'Claude sonnet' — server-side mirror of index.html's
// mtgModelBrand() so §3's "模型品牌 · 產生時間" section headers stay consistent with the UI.
function _mtgModelBrandLabel(modelKey) {
  if (!modelKey) return '模型';
  const parts = String(modelKey).split('::');
  const prov = ({ claude: 'Claude', gemini: 'Gemini', codex: 'Codex', grok: 'Grok' })[parts[0]] || parts[0];
  return parts[1] ? prov + ' ' + parts[1] : prov;
}

function _mtgDurationLabel(meta) {
  if (!meta || !meta.startedAt || !meta.finishedAt) return '';
  const start = new Date(meta.startedAt), end = new Date(meta.finishedAt);
  if (isNaN(start) || isNaN(end)) return '';
  const mins = Math.round((end - start) / 60000);
  if (mins <= 0) return '';
  return mins >= 60 ? `${Math.floor(mins / 60)} 小時 ${mins % 60} 分` : `${mins} 分鐘`;
}

function _mtgSpeakersLabel(meta) {
  const sp = meta && meta.speakers;
  if (!sp) return '（未標記）';
  if (Array.isArray(sp)) return sp.join('、') || '（未標記）';
  return String(sp).trim() || '（未標記）';
}

// GFM table for the 待辦 section (§3.4).
function _mtgActionsToMdTable(actions) {
  const arr = Array.isArray(actions) ? actions : [];
  if (!arr.length) return '（無待辦事項）';
  let md = '| 項目 | 負責人 | 期限 | 狀態 |\n|---|---|---|---|\n';
  for (const a of arr) {
    const esc = (s) => String(s || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    md += `| ${esc(a.item)} | ${esc(a.owner)} | ${esc(a.due)} | ${a.done ? '✅ 已完成' : '⬜ 待辦'} |\n`;
  }
  return md;
}

// selection ('final' | modelKey | 'all') → 檔名版本標籤（MEX-D3）。
function _mtgVersionLabel(selection) {
  if (selection === 'final' || selection === 'all') return selection;
  return modelFileKey(selection);
}

function _mtgExportFilename(title, selection, ext) {
  const verLabel = _mtgVersionLabel(selection);
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const safeTitle = String(title || 'meeting').replace(/[\\/:*?"<>|]/g, '_').trim() || 'meeting';
  return `${safeTitle}_${verLabel}_${dateStr}.${ext}`;
}

// MTG-EXP-01 (SPEC-meeting-export.md §3): assemble ONE markdown doc = 標題頁 + 摘要 + 會議重點
// (+ 待辦選配 + 逐字稿選配), shared by both the docx and pdf export paths so the two engines never
// drift apart. Read-only: only ever fs.readFileSync's the meeting dir, never writes.
//   selection: 'final' → summary.md/keypoints.md/actions.json (收尾版)
//              '<modelKey>' → summary.<fileKey>.md 等（某模型版）
//              'all' → meta.summary.versions[] 逐版拼節，每節含三分項（§Q P3 P3 未落地 → 回退【重點】段）
function assembleMeetingMarkdown(meetingDir, meta, opts) {
  opts = opts || {};
  const selection = opts.selection || 'final';
  const include = opts.include || {};
  const includeActions = include.actions !== false;
  const includeTranscript = !!include.transcript;
  const title = (meta && meta.title) || path.basename(meetingDir);

  let md = `# ${title}\n\n`;
  md += `**日期**：${meta && meta.startedAt ? new Date(meta.startedAt).toLocaleString('zh-TW') : '（未知）'}`;
  const dur = _mtgDurationLabel(meta);
  if (dur) md += `　**時長**：${dur}`;
  md += `\n\n**與會者**：${_mtgSpeakersLabel(meta)}\n\n---\n\n`;

  function readPart(fileKey) {
    const sumFile = fileKey === 'final' ? 'summary.md' : `summary.${fileKey}.md`;
    const kpFile = fileKey === 'final' ? 'keypoints.md' : `keypoints.${fileKey}.md`;
    const actFile = fileKey === 'final' ? 'actions.json' : `actions.${fileKey}.json`;
    let summaryMd = ''; try { summaryMd = fs.readFileSync(path.join(meetingDir, sumFile), 'utf8'); } catch (e) {}
    let keypointsMd = ''; try { keypointsMd = fs.readFileSync(path.join(meetingDir, kpFile), 'utf8'); } catch (e) {}
    // §5.5.5 相容: P3 未落地／pre-P3 會議沒有 keypoints.* → 回退 summary.md 內【重點】段。
    if (!keypointsMd.trim() && summaryMd) keypointsMd = _extractLegacyKeypoints(summaryMd) || '';
    let actions = []; try { actions = JSON.parse(fs.readFileSync(path.join(meetingDir, actFile), 'utf8')); } catch (e) {}
    return { summaryMd: summaryMd.trim() || '（無摘要）', keypointsMd: keypointsMd.trim() || '（無）', actions };
  }

  function partsBlock(headingLevel, parts) {
    const h = '#'.repeat(headingLevel);
    let s = `${h} 摘要\n\n${parts.summaryMd}\n\n${h} 會議重點\n\n${parts.keypointsMd}\n\n`;
    if (includeActions) s += `${h} 待辦\n\n${_mtgActionsToMdTable(parts.actions)}\n\n`;
    return s;
  }

  if (selection === 'all') {
    const versions = (meta && meta.summary && Array.isArray(meta.summary.versions)) ? meta.summary.versions : [];
    const okVersions = versions.filter(v => v.ok);
    if (!okVersions.length) {
      md += partsBlock(2, readPart('final'));
    } else {
      for (const v of okVersions) {
        const time = v.generatedAt ? new Date(v.generatedAt).toLocaleString('zh-TW') : '';
        md += `## ${_mtgModelBrandLabel(v.model)}${time ? ' · ' + time : ''}\n\n`;
        md += partsBlock(3, readPart(modelFileKey(v.model)));
      }
    }
  } else if (selection === 'final') {
    md += partsBlock(2, readPart('final'));
  } else {
    md += partsBlock(2, readPart(modelFileKey(selection)));
  }

  if (includeTranscript) {
    let transcript = ''; try { transcript = fs.readFileSync(path.join(meetingDir, 'transcript.labeled.txt'), 'utf8'); } catch (e) {}
    if (!transcript.trim()) { try { transcript = fs.readFileSync(path.join(meetingDir, 'transcript.txt'), 'utf8'); } catch (e) {} }
    md += `## 逐字稿\n\n\`\`\`\n${transcript.trim() || '（無逐字稿）'}\n\`\`\`\n\n`;
  }

  return md;
}

// MTG-SUM-03: 彙整模式 actions = N 版待辦的聯集去重（最完整、漏項最少）。Dedupe by normalized item text.
function _mergeMeetingActions(actionLists) {
  const seen = new Map();
  for (const list of (Array.isArray(actionLists) ? actionLists : [])) {
    for (const a of (Array.isArray(list) ? list : [])) {
      const item = ((a && a.item) || '').trim();
      if (!item) continue;
      const key = item.toLowerCase().replace(/\s+/g, ' ');
      if (seen.has(key)) {
        const ex = seen.get(key);                       // fill blanks from a later version
        if (!ex.owner && a.owner) ex.owner = a.owner;
        if (!ex.due && a.due) ex.due = a.due;
        continue;
      }
      seen.set(key, { id: '', item, owner: a.owner || '', due: a.due || '', done: !!a.done, source: a.source || 'extracted' });
    }
  }
  return Array.from(seen.values()).map((a, i) => ({ ...a, id: String(i + 1) }));
}

function _writeMeetingSummaryMeta(meetingDir, summaryMeta) {
  try {
    const metaPath = path.join(meetingDir, 'meta.json');
    let m = {};
    try { m = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (e) {}
    m.summarizedAt = summaryMeta.summarizedAt;   // keep legacy top-level field for back-compat
    m.summary = summaryMeta;                       // MTG-SUM-03 provenance block
    fs.writeFileSync(metaPath, JSON.stringify(m, null, 2), 'utf8');
    meetingsIndex.syncDir(meetingDir);
  } catch (e) {}
}

// Collect per-model version content for the UI (prefers meta.summary.versions; falls back to scan).
// P3: also reads each model's keypoints.<key>.md + actions.<key>.json so the versions panel can show
// all three parts, and carries the `parts` flags (which of the three currently exist on disk).
function _readMeetingVersions(meetingDir, meta) {
  const out = [];
  const metaVers = meta && meta.summary && Array.isArray(meta.summary.versions) ? meta.summary.versions : null;
  if (metaVers) {
    for (const v of metaVers) {
      const fileKey = modelFileKey(v.model);
      if (!v.ok) { out.push({ model: v.model, generatedAt: v.generatedAt, ok: false, error: v.error || null, parts: v.parts || null }); continue; }
      let content = ''; try { content = fs.readFileSync(path.join(meetingDir, v.file), 'utf8'); } catch (e) {}
      let keypoints = ''; try { keypoints = fs.readFileSync(path.join(meetingDir, 'keypoints.' + fileKey + '.md'), 'utf8'); } catch (e) {}
      let actions = null; try { actions = JSON.parse(fs.readFileSync(path.join(meetingDir, 'actions.' + fileKey + '.json'), 'utf8')); } catch (e) {}
      out.push({ model: v.model, generatedAt: v.generatedAt, ok: true, content, keypoints, actions, elapsedMs: v.elapsedMs, parts: v.parts || null });
    }
    return out;
  }
  try {   // legacy fallback: scan summary.<key>.md (excludes summary.md itself)
    for (const f of fs.readdirSync(meetingDir)) {
      const m = f.match(/^summary\.(.+)\.md$/);
      if (m) {
        let content = ''; try { content = fs.readFileSync(path.join(meetingDir, f), 'utf8'); } catch (e) {}
        out.push({ model: m[1], generatedAt: null, ok: true, content });
      }
    }
  } catch (e) {}
  return out;
}

// MTG-COR-01 (SPEC-meeting-correction §4): 依行為單位切段，每段 ≤MEETING_CORRECT_CHUNK_LINES 行
// 且 ≤MEETING_CORRECT_CHUNK_CHARS 字；每段附前一段末尾 MEETING_CORRECT_OVERLAP_LINES 行當前後文
// （僅供模型理解語境，不併入輸出、不重複校正），避免長會議跨段語意斷裂。
function _chunkMeetingTranscriptLines(lines) {
  const chunks = [];
  let i = 0;
  while (i < lines.length) {
    let end = i, chars = 0;
    while (end < lines.length && (end - i) < MEETING_CORRECT_CHUNK_LINES && chars < MEETING_CORRECT_CHUNK_CHARS) {
      chars += (lines[end] || '').length;
      end++;
    }
    if (end === i) end = i + 1;   // safety: a single line longer than the char cap still advances
    const overlapStart = Math.max(0, i - MEETING_CORRECT_OVERLAP_LINES);
    chunks.push({ start: i, end, overlapLines: lines.slice(overlapStart, i) });
    i = end;
  }
  return chunks;
}

// MTG-COR-01: prompt only asks for 辨識錯字修正 — no rewrite/summarize/reorder/add/remove, keeps
// [HH:MM:SS] + 語者標籤 line-for-line so the model output can be reconciled against the input 1:1.
function _meetingCorrectionPrompt(meta, contextLines, targetLines) {
  const title = (meta && meta.title) || '（未命名會議）';
  const tags = (meta && Array.isArray(meta.tags) && meta.tags.length) ? meta.tags.join('、') : '（無）';
  const speakers = _mtgSpeakersLabel(meta);
  const contextBlock = contextLines.length ? contextLines.join('\n') : '（無，本段為逐字稿開頭）';
  const targetBlock = targetLines.join('\n');
  return `你是會議逐字稿校正助手。以下逐字稿由語音辨識直接產生，可能有同音字、近音字、專有名詞、數字或標點斷句錯誤。

會議主題：${title}
標籤：${tags}
與會者（專有名詞校正線索）：${speakers}

【只做以下事，其餘一律不要動】
- 只修正明顯的語音辨識錯字（同音字／近音字／專有名詞誤植／數字誤植／標點斷句錯誤）。
- 絕對不要改寫語意、不要摘要、不要重新排序、不要增刪句子或詞語。
- 每一行都要保留原本的 [HH:MM:SS] 時間戳與語者標籤，逐行對應輸出，輸出行數必須與輸入完全一致，不可合併或拆分任何一行。
- 中文一律使用台灣繁體用語。

【前後文參考（上一段末尾，僅供理解語境，不要輸出、也不要校正它】
${contextBlock}

【請逐行校正以下這段，輸出行數需與輸入相同】
${targetBlock}

請只輸出校正後的逐字稿內容（每行一句、含原始時間戳與語者標籤），不要輸出任何說明文字、不要加註解、不要加前後綴。`;
}

// MTG-COR-01「某行漏掉/行數對不上以原行補回」: 行數不符 → 整段回退原文（防當機精神：寧可少改不掉
// 行）；行數相符但某行的 [HH:MM:SS] 前綴跑掉（模型可能誤刪/誤改時間戳）→ 只該行回退原文，其餘照收。
const MEETING_CORRECT_TS_RE = /^\[\d{1,2}:\d{2}:\d{2}\]/;
function _reconcileCorrectedChunk(originalLines, correctedText) {
  let correctedLines = String(correctedText || '').split(/\r?\n/);
  while (correctedLines.length && correctedLines[correctedLines.length - 1].trim() === '') correctedLines.pop();
  if (correctedLines.length !== originalLines.length) {
    return { lines: originalLines.slice(), fellBack: true, reason: `行數不符（原 ${originalLines.length} 行，校正後 ${correctedLines.length} 行）` };
  }
  let mismatchCount = 0;
  const outLines = originalLines.map((orig, idx) => {
    const cor = correctedLines[idx];
    const origTs = (orig.match(MEETING_CORRECT_TS_RE) || [])[0];
    const corTs = (cor.match(MEETING_CORRECT_TS_RE) || [])[0];
    if (origTs && corTs !== origTs) { mismatchCount++; return orig; }
    return cor;
  });
  return { lines: outLines, fellBack: false, mismatchCount };
}

function _writeMeetingCorrectionMeta(meetingDir, correctionMeta) {
  try {
    const metaPath = path.join(meetingDir, 'meta.json');
    let m = {};
    try { m = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (e) {}
    m.correction = correctionMeta;
    fs.writeFileSync(metaPath, JSON.stringify(m, null, 2), 'utf8');
    meetingsIndex.syncDir(meetingDir);
  } catch (e) {}
}

// MTG-COR-01 (SPEC-meeting-correction §4): 單一模型逐字稿校正。讀基底（labeled 優先，否則
// raw；空 → caller 需先 400），分段＋overlap 序列跑單一模型，逐段回填 transcript.corrected.txt +
// meta.correction（增量寫入，供輪詢）。某段模型棄權/行數對不上 → 該段保留原文 + 誠實記錄錯誤，
// 不假裝成功、不中斷其餘段落（防當機精神）。
//   opts = { model, wsRoot, runId }
async function correctMeetingTranscript(meetingId, meetingDir, meta, opts) {
  opts = opts || {};
  const model = opts.model || DEFAULT_MEETING_MODEL;
  const runId = opts.runId || String(Date.now());

  let base = 'labeled';
  let baseText = '';
  try { baseText = fs.readFileSync(path.join(meetingDir, 'transcript.labeled.txt'), 'utf8'); } catch (e) {}
  if (!baseText.trim()) { base = 'raw'; try { baseText = fs.readFileSync(path.join(meetingDir, 'transcript.txt'), 'utf8'); } catch (e) {} }
  if (!baseText.trim()) {
    const error = '逐字稿為空，無法校正';
    _writeMeetingCorrectionMeta(meetingDir, { correctedAt: new Date().toISOString(), model, base, status: 'error', error, runId });
    return { ok: false, error };
  }

  const lines = baseText.split(/\r?\n/);
  const trailingEmpty = lines.length > 0 && lines[lines.length - 1] === '';
  const bodyLines = trailingEmpty ? lines.slice(0, -1) : lines;

  const chunks = _chunkMeetingTranscriptLines(bodyLines);
  const outLines = new Array(bodyLines.length);
  const errors = [];
  let anyError = false;

  const flush = (status) => {
    const text = outLines.map(l => (l == null ? '' : l)).join('\n') + (trailingEmpty ? '\n' : '');
    try { fs.writeFileSync(path.join(meetingDir, 'transcript.corrected.txt'), text, 'utf8'); } catch (e) {}
    _writeMeetingCorrectionMeta(meetingDir, {
      correctedAt: new Date().toISOString(), model, base, status, chunks: chunks.length, runId,
      ...(errors.length ? { error: errors.join('；') } : {})
    });
  };

  _writeMeetingCorrectionMeta(meetingDir, { correctedAt: new Date().toISOString(), model, base, status: 'running', chunks: chunks.length, runId });

  for (let ci = 0; ci < chunks.length; ci++) {
    const chunk = chunks[ci];
    const targetLines = bodyLines.slice(chunk.start, chunk.end);
    const prompt = _meetingCorrectionPrompt(meta, chunk.overlapLines, targetLines);
    let output = '', ok = false;
    try {
      const { provider, modelArg } = parseChatModel(model);
      output = await _spawnCliPrintOnce({ provider, modelArg, prompt, wsRoot: opts.wsRoot, timeoutMs: MEETING_SUMMARY_TIMEOUT_MS });
      const t = (output || '').trim();
      ok = !!(t && !t.startsWith('❌') && !t.startsWith('⚠️'));
    } catch (e) { ok = false; errors.push(`第 ${ci + 1}/${chunks.length} 段：${e.message}`); }

    if (ok) {
      const rec = _reconcileCorrectedChunk(targetLines, output);
      for (let i = 0; i < rec.lines.length; i++) outLines[chunk.start + i] = rec.lines[i];
      if (rec.fellBack) { anyError = true; errors.push(`第 ${ci + 1}/${chunks.length} 段：${rec.reason}，已保留原文`); }
    } else {
      for (let i = 0; i < targetLines.length; i++) outLines[chunk.start + i] = targetLines[i];
      anyError = true;
      errors.push(`第 ${ci + 1}/${chunks.length} 段：模型未產出，已保留原文`);
    }
    flush('running');
  }

  const finalStatus = anyError ? 'error' : 'done';
  flush(finalStatus);
  console.log('[Meeting] correction', finalStatus, 'for', meetingId, '(' + chunks.length + ' chunks)');
  return { ok: true, status: finalStatus, chunks: chunks.length, error: errors.length ? errors.join('；') : undefined };
}

// G11/W4 + MTG-SUM-02/03/04 + P3 (§5.5): multi-model "三分項" meeting summary. For each selected
// model, ONE CLI call (方案 A′/MSUM-D1) asks only for the checked `parts` and writes
// summary.<key>.md / keypoints.<key>.md / actions.<key>.json — only the requested files are
// overwritten, unrequested parts keep whatever was already on disk. "一組" 防呆 (§5.5.3): a model
// with no existing summary.<key>.md always gets `summary` forced on, regardless of the request.
// Then finalize per mode into summary.md + keypoints.md + actions.json + meta provenance.
// Called by POST /api/meeting/:id/summarize (on-demand) and finalizeMeetingSummary / lazy backfill.
//   opts = { models:['provider::model',...], mode:'single'|'pick'|'merge', chosenModel?, parts? }
async function meetingSummarizeToFiles(meetingId, meetingDir, meetingsDir, meta, transcript, wctx, opts) {
  opts = opts || {};
  let models = (Array.isArray(opts.models) && opts.models.length) ? opts.models.filter(Boolean) : [DEFAULT_MEETING_MODEL];
  models = [...new Set(models)];   // de-dup, preserve order
  const requestedMode = opts.mode || (models.length > 1 ? 'pick' : 'single');
  const requestedParts = _normalizeMeetingParts(opts.parts);
  const title = (meta && meta.title) || meetingId;
  const runId = opts.runId || String(Date.now());   // MTG-SUM-14: ties this run's incremental writes together for the poller

  const nowIso = new Date().toISOString();
  const versions = [];   // provenance rows (model + file + time + ok + parts)
  const okParsed = [];   // { model, summaryMd, keypointsMd, actions } for finalize

  // MTG-SUM-14: publish runId + empty versions immediately, before any model runs, so the first poll
  // already sees "this run started" (x/N = 0/N) instead of stale data from a prior run.
  _writeMeetingSummaryMeta(meetingDir, { runId, summarizedAt: nowIso, models, mode: requestedMode, chosenModel: opts.chosenModel || null, versions: [], lastRunError: null });

  for (const modelKey of models) {
    const fileKey = modelFileKey(modelKey);
    const summaryPath = path.join(meetingDir, 'summary.' + fileKey + '.md');
    const keypointsPath = path.join(meetingDir, 'keypoints.' + fileKey + '.md');
    const actionsPath = path.join(meetingDir, 'actions.' + fileKey + '.json');
    const priorHasSummary = fs.existsSync(summaryPath);

    const parts = { ...requestedParts };
    if (!parts.summary && !priorHasSummary) parts.summary = true;   // 一組防呆：無摘要不可只勾重點/action

    let existingSummaryMd = '';
    if (!parts.summary && priorHasSummary) { try { existingSummaryMd = fs.readFileSync(summaryPath, 'utf8'); } catch (e) {} }

    const prompt = _meetingSummaryPrompt(title, transcript, parts, existingSummaryMd);
    const startedAt = Date.now();
    let ok = false, output = '', error = null;
    try {
      const { provider, modelArg } = parseChatModel(modelKey);
      output = await _spawnCliPrintOnce({ provider, modelArg, prompt, wsRoot: wctx.root, timeoutMs: MEETING_SUMMARY_TIMEOUT_MS });
      const t = (output || '').trim();
      ok = !!(t && !t.startsWith('❌') && !t.startsWith('⚠️'));
    } catch (e) { error = e.message; ok = false; }
    const elapsedMs = Date.now() - startedAt;
    const file = 'summary.' + fileKey + '.md';

    if (ok) {
      const parsed = _parseMeetingSummaryOutput(output, parts);
      if (parts.summary && parsed.summaryMd) fs.writeFileSync(summaryPath, parsed.summaryMd, 'utf8');
      if (parts.keypoints && parsed.keypointsMd) fs.writeFileSync(keypointsPath, parsed.keypointsMd, 'utf8');
      if (parts.actions) fs.writeFileSync(actionsPath, JSON.stringify(parsed.actions, null, 2), 'utf8');

      let summaryMd = ''; try { summaryMd = fs.readFileSync(summaryPath, 'utf8'); } catch (e) {}
      let keypointsMd = ''; try { keypointsMd = fs.readFileSync(keypointsPath, 'utf8'); } catch (e) {}
      let actions = []; try { actions = JSON.parse(fs.readFileSync(actionsPath, 'utf8')); } catch (e) {}
      if (!Array.isArray(actions)) actions = [];
      okParsed.push({ model: modelKey, summaryMd, keypointsMd, actions });
      versions.push({
        model: modelKey, file, generatedAt: nowIso, ok: true, elapsedMs,
        parts: { summary: fs.existsSync(summaryPath), keypoints: fs.existsSync(keypointsPath), actions: fs.existsSync(actionsPath) }
      });
    } else {
      versions.push({
        model: modelKey, file, generatedAt: nowIso, ok: false, elapsedMs, error: error || 'no-output',
        parts: { summary: fs.existsSync(summaryPath), keypoints: fs.existsSync(keypointsPath), actions: fs.existsSync(actionsPath) }
      });
    }
    // MTG-SUM-14: write meta.summary.versions incrementally (per model), not just after the whole loop —
    // otherwise a poller sees no change until every model finishes, even though work is progressing.
    _writeMeetingSummaryMeta(meetingDir, { runId, summarizedAt: nowIso, models, mode: requestedMode, chosenModel: opts.chosenModel || null, versions: versions.slice(), lastRunError: null });
  }

  if (!okParsed.length) {
    // Every model forfeited — do NOT clobber an existing good summary.md; just record the attempt,
    // and surface an honest error so the poller doesn't report a fake success (MTG-SUM-14 缺口 A #3).
    const lastRunError = '所有模型都沒產出、已保留原摘要';
    console.error('[Meeting] all models failed for', meetingId, '(' + models.join(', ') + ')');
    _writeMeetingSummaryMeta(meetingDir, { runId, summarizedAt: nowIso, models, mode: requestedMode, chosenModel: opts.chosenModel || null, versions, lastRunError });
    meetingGitCommit(meetingsDir, meetingId, 'summarize attempted (0/' + models.length + ' models ok)', 'Hana');
    return { ok: false, versions, error: lastRunError, runId };
  }

  const fin = await _finalizeMeetingSummary({ meetingId, meetingDir, meetingsDir, title, okParsed, versions, mode: requestedMode, chosenModel: opts.chosenModel, wsRoot: wctx.root, actor: 'Hana', runId });
  console.log('[Meeting] multi-model summary written for', meetingId, '—', fin.mode + ',', okParsed.length + '/' + models.length, 'ok');
  return { ok: true, versions, mode: fin.mode, chosenModel: fin.chosenModel, runId };
}

// MTG-SUM-03/10 收尾: finalize N generated versions → summary.md + keypoints.md + actions.json +
// meta provenance, 三分項一致 (§5.5.4).
//   mode 'merge' (≥2 ok): lead model reads all versions' 摘要+重點 → best pair (MSUM-D3: lead 重寫，
//     非聯集); actions = union-dedupe of ALL versions (unchanged from P1).
//   mode 'pick'/'single': chosenModel's version (or first ok) → its 摘要/重點/actions become final.
// Preserves the `versions` provenance rows; updates mode/chosenModel/summarizedAt. Shared by the
// generate path (meetingSummarizeToFiles) and the finalize-only endpoint (no model re-run for pick).
async function _finalizeMeetingSummary({ meetingId, meetingDir, meetingsDir, title, okParsed, versions, mode, chosenModel, wsRoot, actor, runId }) {
  const nowIso = new Date().toISOString();
  const models = versions.map(v => v.model);
  let finalSummary = '', finalKeypoints = '', finalActions = [], effectiveMode, chosen;
  if (mode === 'merge' && okParsed.length > 1) {
    const lead = (chosenModel && okParsed.some(v => v.model === chosenModel)) ? chosenModel : okParsed[0].model;
    const mergeRes = await runModelsSequential({ prompt: _meetingMergePrompt(title, okParsed), models: [lead], perTimeoutMs: MEETING_SUMMARY_TIMEOUT_MS, wsRoot });
    const mr = mergeRes[0];
    if (mr && mr.ok) {
      const parsed = _parseMeetingSummaryOutput(mr.output, { summary: true, keypoints: true, actions: false });
      finalSummary = parsed.summaryMd || okParsed[0].summaryMd;
      finalKeypoints = parsed.keypointsMd || (okParsed.find(v => v.keypointsMd) || {}).keypointsMd || '';
      effectiveMode = 'merge'; chosen = lead;
    } else {   // merge failed → first ok
      finalSummary = okParsed[0].summaryMd; finalKeypoints = okParsed[0].keypointsMd || ''; effectiveMode = 'pick'; chosen = okParsed[0].model;
    }
    finalActions = _mergeMeetingActions(okParsed.map(v => v.actions));   // union-dedupe across ALL versions
  } else {
    const pick = okParsed.find(v => v.model === chosenModel) || okParsed[0];
    finalSummary = pick.summaryMd; finalKeypoints = pick.keypointsMd || ''; finalActions = pick.actions; chosen = pick.model;
    effectiveMode = okParsed.length > 1 ? 'pick' : 'single';
  }
  fs.writeFileSync(path.join(meetingDir, 'summary.md'), finalSummary, 'utf8');
  fs.writeFileSync(path.join(meetingDir, 'keypoints.md'), finalKeypoints, 'utf8');
  fs.writeFileSync(path.join(meetingDir, 'actions.json'), JSON.stringify(finalActions, null, 2), 'utf8');
  _writeMeetingSummaryMeta(meetingDir, { runId: runId || null, summarizedAt: nowIso, models, mode: effectiveMode, chosenModel: chosen, versions, lastRunError: null });
  meetingGitCommit(meetingsDir, meetingId, 'summary finalized (' + effectiveMode + ')', actor || '老闆');
  return { ok: true, mode: effectiveMode, chosenModel: chosen };
}

// Load already-generated per-model versions from disk into the {model,summaryMd,keypointsMd,actions}
// finalize shape (used by the finalize-only endpoint — no model re-run for pick).
function _loadMeetingVersionsForFinalize(meetingDir, meta) {
  const out = [];
  const vers = (meta && meta.summary && Array.isArray(meta.summary.versions)) ? meta.summary.versions : [];
  for (const v of vers) {
    if (!v.ok) continue;
    let summaryMd = '';
    try { summaryMd = fs.readFileSync(path.join(meetingDir, v.file), 'utf8'); } catch (e) { continue; }
    const fileKey = modelFileKey(v.model);
    let keypointsMd = ''; try { keypointsMd = fs.readFileSync(path.join(meetingDir, 'keypoints.' + fileKey + '.md'), 'utf8'); } catch (e) {}
    let actions = [];
    try { actions = JSON.parse(fs.readFileSync(path.join(meetingDir, 'actions.' + fileKey + '.json'), 'utf8')); } catch (e) {}
    if (!Array.isArray(actions)) actions = [];
    out.push({ model: v.model, summaryMd, keypointsMd, actions });
  }
  return out;
}

// MTG-SUM-04: lazy backfill — a meeting with a transcript but no summary.md gets a default single-model
// run kicked off in the background (guarded so lazy + manual don't double-fire). Returns true if a run
// is now in flight (so the UI can show 「自動補摘要中…」). A COOLDOWN stops a persistently-failing
// transcript from re-firing on every GET (incl. the 5s detail poll) — otherwise it would hammer the CLI.
const _meetingLazyCooldownMs = 5 * 60 * 1000;
const _meetingLazyLastFail = new Map();   // meetingId -> Date.now() of last failed lazy attempt
function _maybeLazySummarize(meetingId, meetingDir, meetingsDir, meta, transcript, wctx) {
  if (_meetingSummarizeInFlight.has(meetingId)) return true;
  const failedAt = _meetingLazyLastFail.get(meetingId);
  if (failedAt && (Date.now() - failedAt) < _meetingLazyCooldownMs) return false;   // in cooldown → don't re-fire
  _meetingSummarizeInFlight.add(meetingId);
  meetingSummarizeToFiles(meetingId, meetingDir, meetingsDir, meta, transcript, wctx, { models: [DEFAULT_MEETING_MODEL], mode: 'single' })
    .then(r => { if (r && r.ok) _meetingLazyLastFail.delete(meetingId); else _meetingLazyLastFail.set(meetingId, Date.now()); })
    .catch(e => { console.error('[Meeting] lazy summarize failed:', e.message); _meetingLazyLastFail.set(meetingId, Date.now()); })
    .finally(() => _meetingSummarizeInFlight.delete(meetingId));
  return true;
}

// G3: a finished meeting → Hana summary + transcript link written into the workspace's chat_history
// as one session (title='會議：<title>') so it can later be distilled by /memory and cited by Hana.
async function finalizeMeetingSummary(meetingId, meetingDir, wctx) {
  let transcript = '';
  try { transcript = fs.readFileSync(path.join(meetingDir, 'transcript.labeled.txt'), 'utf8'); } catch (e) {}
  if (!transcript.trim()) { try { transcript = fs.readFileSync(path.join(meetingDir, 'transcript.txt'), 'utf8'); } catch (e) {} }
  if (!transcript.trim()) return;   // empty meeting (e.g. no speech captured) → nothing to summarise
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(path.join(meetingDir, 'meta.json'), 'utf8')); } catch (e) {}
  const title = meta.title || meetingId;
  const meetingsDir = path.dirname(meetingDir);
  // G11 + MTG-SUM-04: auto-summary on stop runs ONE default model (穩、便宜) as the 保底 —
  // multi-model / merge is opt-in via the detail UI. Guarded so it won't collide with a lazy backfill.
  if (_meetingSummarizeInFlight.has(meetingId)) return;
  _meetingSummarizeInFlight.add(meetingId);
  try {
    await meetingSummarizeToFiles(meetingId, meetingDir, meetingsDir, meta, transcript, wctx, { models: [DEFAULT_MEETING_MODEL], mode: 'single' });
  } catch (e) { console.error('[Meeting] meetingSummarizeToFiles failed:', e.message); }
  finally { _meetingSummarizeInFlight.delete(meetingId); }
  // Meetings are stored in runtime/meetings (GET /api/meetings) — not in chat_history.
  // Hana's self-awareness of past meetings comes from the meetings store, not the chat feed.
}

// IDX-CHAT：getChatHistories() 已由 chat-index.js 的對話目錄取代（toHistoryList）。

// --- Gemini MCP Integration Helpers ---

const geminiTools = [
  {
    functionDeclarations: [
      {
        name: "list_specs",
        description: "Lists all available markdown specification and task files in the workspace (specs/, governance/, legislation/, .worktable/).",
        parameters: {
          type: "OBJECT",
          properties: {}
        }
      },
      {
        name: "search_specs",
        description: "Scans all project specifications and task files for target keywords or text patterns, returning matching file paths and line snippets.",
        parameters: {
          type: "OBJECT",
          properties: {
            query: {
              type: "STRING",
              description: "The search term or keyword to scan for (e.g. \"Batch 07\", \"eval\", \"excel-service\")."
            }
          },
          required: ["query"]
        }
      },
      {
        name: "read_spec",
        description: "Reads and returns the complete text content of a specific specification or markdown file inside the workspace.",
        parameters: {
          type: "OBJECT",
          properties: {
            filePath: {
              type: "STRING",
              description: "Relative path of the target file inside the workspace (e.g. \"specs/packages/layout/SPEC-LAYOUT.md\")."
            }
          },
          required: ["filePath"]
        }
      }
    ]
  }
];

// NOTE: getGeminiCliOAuthToken() / getGoogleAdcToken() were removed. Those passed the agy
// Code Assist OAuth token (or a Google ADC user token) to the public generativelanguage API,
// which always rejected it with 401 ACCESS_TOKEN_TYPE_UNSUPPORTED. Direct Gemini calls now
// require a real GEMINI_API_KEY (AI Studio key); otherwise Gemini is served by the agy CLI.

async function callGeminiWithTools(messages, token, modelName = "gemini-3.5-flash-medium", apiKey = "") {
  let targetModel = modelName;
  if (modelName.startsWith('gemini-3.5-flash')) {
    targetModel = 'gemini-3.5-flash';
  } else if (modelName.startsWith('gemini-3.1-pro')) {
    targetModel = 'gemini-3.1-pro';
  }

  let urlStr;
  const headers = {
    "content-type": "application/json"
  };

  if (apiKey) {
    urlStr = `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${apiKey}`;
  } else if (token) {
    urlStr = `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent`;
    headers["Authorization"] = `Bearer ${token}`;
    // Required for OAuth-based auth: tells the API which project to bill
    headers["x-goog-user-project"] = process.env.GOOGLE_CLOUD_PROJECT || 'gemini-cli-prod';
  } else {
    throw new Error("無效的認證：未提供 Gemini API Key 且 Google ADC Access Token 為空。");
  }

  // Map messages to Gemini's format
  let contents = [];
  for (const msg of messages) {
    let role = msg.role;
    if (role === "assistant") {
      role = "model";
    }

    if (Array.isArray(msg.content)) {
      let parts = [];
      for (const block of msg.content) {
        if (block.type === "text") {
          parts.push({ text: block.text });
        } else if (block.type === "tool_use") {
          parts.push({
            functionCall: {
              name: block.name,
              args: block.input
            }
          });
        } else if (block.type === "tool_result") {
          role = "function";
          let respObj = {};
          try {
            respObj = JSON.parse(block.content);
          } catch(e) {
            respObj = { content: block.content };
          }
          parts.push({
            functionResponse: {
              name: block.name || block.tool_use_id,
              response: respObj
            }
          });
        }
      }
      contents.push({ role, parts });
    } else {
      contents.push({
        role: role,
        parts: [{ text: msg.content }]
      });
    }
  }

  let loopCount = 0;
  const maxLoops = 6;
  const executionTrace = [];

  while (loopCount < maxLoops) {
    loopCount++;
    const payload = {
      contents: contents,
      tools: geminiTools
    };

    console.log(`[Gemini API] Requesting ${modelName}, loop ${loopCount}...`);
    const response = await httpsPost(urlStr, headers, payload);

    if (!response.candidates || response.candidates.length === 0) {
      throw new Error(`Gemini API 回傳空內容。完整回應: ${JSON.stringify(response)}`);
    }

    const candidate = response.candidates[0];
    const candidateContent = candidate.content;
    
    // In Gemini, role must alternate, pushing model response into history context
    contents.push(candidateContent);

    const parts = candidateContent.parts || [];
    const functionCallPart = parts.find(p => p.functionCall);

    if (functionCallPart) {
      const { name: toolName, args: toolInput } = functionCallPart.functionCall;
      console.log(`[Gemini API] Gemini invoked: ${toolName}`);

      let resultText = "";
      try {
        if (toolName === "list_specs") {
          const files = mcpServer.listSpecs();
          resultText = JSON.stringify({ files });
        } else if (toolName === "search_specs") {
          const matches = mcpServer.searchSpecs(toolInput.query);
          resultText = JSON.stringify({ matches });
        } else if (toolName === "read_spec") {
          const content = mcpServer.readSpecFile(toolInput.filePath);
          resultText = JSON.stringify({ content });
        } else {
          resultText = JSON.stringify({ error: `Tool ${toolName} not found.` });
        }
      } catch (err) {
        resultText = JSON.stringify({ error: err.message });
      }

      executionTrace.push({
        toolName,
        args: toolInput,
        resultPreview: resultText.slice(0, 300) + (resultText.length > 300 ? "..." : "")
      });

      contents.push({
        role: "function",
        parts: [{
          functionResponse: {
            name: toolName,
            response: JSON.parse(resultText)
          }
        }]
      });

    } else {
      const textPart = parts.find(p => p.text);
      const replyText = textPart ? textPart.text : "";
      
      const simplifiedHistory = [];
      for (const item of contents) {
        let role = item.role;
        if (role === "model") role = "assistant";
        if (role === "function") continue; // Skip raw tool responses in output history
        
        const textParts = (item.parts || []).filter(p => p.text);
        if (textParts.length > 0) {
          simplifiedHistory.push({
            role: role,
            content: textParts.map(p => p.text).join('\n')
          });
        }
      }

      return {
        reply: replyText,
        history: simplifiedHistory,
        trace: executionTrace
      };
    }
  }

  throw new Error("超過最大工具調用循環上限");
}

// ===================== Chat: model providers + CLI routing =====================
const DEFAULT_CHAT_MODEL = 'claude::sonnet';

function parseChatModel(value) {
  if (value && value.includes('::')) {
    const i = value.indexOf('::');
    return { provider: value.slice(0, i), modelArg: value.slice(i + 2) };
  }
  // Back-compat with the old hardcoded dropdown values.
  if (value && value.startsWith('claude')) return { provider: 'claude', modelArg: value === 'claude-opus-4.6' ? 'opus' : 'sonnet' };
  if (value && value.startsWith('gpt-oss')) return { provider: 'gemini', modelArg: 'gpt-oss-120b' };
  if (value && value.startsWith('gemini')) return { provider: 'gemini', modelArg: value };
  return { provider: 'gemini', modelArg: 'gemini-3.5-flash' };
}

// Chat context v1: a sliding window of recent turns + a continuation/concise preface.
// - Model-agnostic: every CLI gets the SAME context, so the conversation continues even
//   when the user switches models mid-thread (cross-model continuity).
// - The preface tells the agent to answer directly and NOT re-run the project boot-check /
//   status report every turn (fixes the repeated boot-check) unless explicitly asked.
// - The window bounds cost so long conversations don't keep growing the prompt.
// v2a — file-based context. The PORTAL owns a model-agnostic transcript and writes the
// FULL conversation history to a gitignored file in the workspace. The prompt then points
// the agent at that file (which any CLI can read with its own tools) instead of stuffing
// the whole history into argv/stdin. This gives continuity WITHOUT window truncation or
// lossy distillation: long threads no longer grow the prompt, and references to much
// earlier turns still resolve because the agent can read the file. The last few turns are
// still inlined so short threads and agents that skip the read still have immediate context.
const CHAT_INLINE_TURNS = 3;
function chatMsgText(m) {
  return typeof m.content === 'string' ? m.content
    : (Array.isArray(m.content) ? m.content.filter(c => c.text).map(c => c.text).join('\n') : '');
}

// Write the full prior transcript to <chat_history>/context_<sessionId>.md and return its
// absolute path (or null if there's nothing to write / the write fails — callers degrade to
// inline-only). priorMessages = the conversation minus the current question.
function writeContextFile(sessionId, priorMessages, chatHistoryDir = CHAT_HISTORY_DIR) {
  if (!priorMessages || !priorMessages.length) return null;
  try {
    if (!fs.existsSync(chatHistoryDir)) fs.mkdirSync(chatHistoryDir, { recursive: true });
    let md = `# 對話歷史（session ${sessionId}）\n`;
    md += '> 這是你和使用者「目前這個對話視窗」的完整歷史記錄，依時間排序。回答時請參考此脈絡，但不要逐字覆述。\n\n';
    priorMessages.forEach((m, i) => {
      if (m.role === 'user') {
        md += `## [${i + 1}] 使用者\n${chatMsgText(m)}\n\n`;
      } else {
        const who = m.meta && m.meta.provider ? `Assistant · ${m.meta.provider}${m.meta.model ? '/' + m.meta.model : ''}` : 'Assistant';
        md += `## [${i + 1}] 你（${who}）\n${chatMsgText(m)}\n\n`;
      }
    });
    const filePath = path.join(chatHistoryDir, `context_${sessionId}.md`);
    fs.writeFileSync(filePath, md, 'utf8');
    return filePath;
  } catch (e) {
    console.error('[Chat] writeContextFile failed (degrading to inline-only):', e.message);
    return null;
  }
}

// SCHED-09: Hana 自我感知 — 把近 24h 排程執行摘要注入 prompt，讓 Hana 能回答「今天做了什麼」。
function injectActivityContext(workspaceRoot) {
  try {
    var since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    var runs = schedulerManager.queryRuns({ since: since, limit: 20 });
    if (!runs.length) return '';
    var schedules = schedulerManager.loadSchedules();
    var schedMap = {};
    var wsMap = {};
    schedules.forEach(function(s) { schedMap[s.id] = s.name; wsMap[s.id] = s.workspace; });
    // Workspace isolation: only surface runs whose schedule belongs to the active workspace
    // (null workspace = harness home, matching the runner default WORKSPACE_ROOT).
    if (workspaceRoot) {
      var norm = function (p) { try { return path.resolve(String(p || '')).toLowerCase(); } catch (e) { return ''; } };
      var active = norm(workspaceRoot);
      runs = runs.filter(function (r) { return norm(wsMap[r.scheduleId] || WORKSPACE_ROOT) === active; });
      if (!runs.length) return '';
    }
    var statusLabel = { success: '✅ 成功', failed: '❌ 失敗', 'limited-waiting': '⏳ 等待限額重置', running: '🔄 執行中', aborted: '🛑 已中止' };
    var lines = runs.map(function(r) {
      var name = schedMap[r.scheduleId] || r.scheduleId;
      var t = r.startedAt ? r.startedAt.slice(0, 16).replace('T', ' ') : '?';
      var st = statusLabel[r.status] || r.status;
      var dur = (r.usage && r.usage.runtimeMs) ? Math.round(r.usage.runtimeMs / 1000) + 's' : '';
      return '- [' + t + '] ' + name + '（' + (r.model || '?') + '）→ ' + st + (dur ? '，耗時 ' + dur : '');
    });
    return '\n\n=== 近 24 小時排程執行紀錄（Hana 自我感知）===\n' + lines.join('\n') + '\n=== 紀錄結束 ===\n';
  } catch (e) { return ''; }
}

// SN2-03: inject the current workspace's unfinished sticky notes (指揮官個人待辦便條白板) so Hana
// can answer "還有哪些待辦？" without a separate lookup. Read-only here — creation/edits always go
// through POST/PUT /api/notes (or the /note Telegram command), never written from inside a prompt.
function injectNotesContext(workspaceRoot) {
  try {
    let list = notesStore.readNotes(HARNESS_HOME).filter(function (n) { return n.status === 'active'; });
    if (workspaceRoot) {
      var active = notesStore.normWs(workspaceRoot);
      list = list.filter(function (n) { return notesStore.normWs(n.workspace || WORKSPACE_ROOT) === active; });
    }
    if (!list.length) return '';
    list.sort(function (a, b) {
      if (!a.dueAt && !b.dueAt) return 0;
      if (!a.dueAt) return 1;
      if (!b.dueAt) return -1;
      return a.dueAt.localeCompare(b.dueAt);
    });
    var todayStr = notesStore.localDateStr(new Date());
    var lines = list.slice(0, 30).map(function (n) {
      var mark = '';
      if (n.dueAt) {
        var d = n.dueAt.slice(0, 10);
        var label = d < todayStr ? '⚠️已過期' : (d === todayStr ? '📍今日到期' : ('到期 ' + n.dueAt.slice(0, 16).replace('T', ' ')));
        mark = '（' + label + '）';
      }
      return '- ' + String(n.text || '').slice(0, 200) + mark;
    });
    return '\n\n=== 指揮官的便條貼白板（未完成，個人待辦，非任務清單）===\n' + lines.join('\n') + '\n=== 便條結束 ===\n';
  } catch (e) { return ''; }
}

// PM-18: inject the current workspace's PM projects+tasks summary (progress, upcoming due dates)
// so Hana can answer "某專案進度如何/還有哪些任務沒完成" without a separate lookup. Read-only here —
// creation/edits always go through the PM API (or the /pm command), never written from inside a prompt.
function injectPmContext(workspaceRoot) {
  try {
    const { projects, tasks } = readPm();
    const active = pmStore.normWs(workspaceRoot || WORKSPACE_ROOT);
    const list = projects.filter(p => !p.archived && pmStore.normWs(p.workspace || WORKSPACE_ROOT) === active);
    if (!list.length) return '';
    const statusLabel = { todo: '待辦', in_progress: '進行中', done: '完成' };
    const lines = list.slice(0, 20).map(p => {
      const pTasks = tasks.filter(t => t.projectId === p.id).sort((a, b) => (a.order || 0) - (b.order || 0));
      if (!pTasks.length) return '- 【' + p.name + '】（無任務）';
      const done = pTasks.filter(t => t.status === 'done').length;
      const taskLines = pTasks.slice(0, 15).map(t => {
        const milestone = t.isMilestone ? '◆' : '';
        return '  · ' + milestone + t.name + '（' + t.start + '~' + t.end + '，' + (t.progress || 0) + '%，' + (statusLabel[t.status] || t.status) + '）';
      });
      return '- 【' + p.name + '】' + done + '/' + pTasks.length + ' 完成\n' + taskLines.join('\n');
    });
    return '\n\n=== 指揮官的專案管理（PM，非任務清單非便條）===\n' + lines.join('\n') + '\n=== PM 結束 ===\n';
  } catch (e) { return ''; }
}

// v0.6 (F6e-認人): the "來賓" segment is no longer just a `> 名字：` text prefix — the client now
// sends a structured, ordered `turns:[{speaker:'me'|'guest', name, text}]` on the user message.
// When a guest turn is present, inject a hidden framework (老闆 never sees this) so Hana treats
// that segment as another real person speaking to her (via loopback STT, may have transcription
// noise) and answers by addressing them by name — instead of reading it as 老闆 talking oddly.
function buildGuestFrameworkText(turns) {
  const guestTurns = Array.isArray(turns) ? turns.filter(t => t && t.speaker === 'guest' && t.text) : [];
  if (!guestTurns.length) return '';
  const names = [...new Set(guestTurns.map(t => (t.name || '').trim() || '來賓'))];
  const nameList = names.join('、');
  return '\n\n【隱藏框架 — 僅你可見，指揮官看不到】本則訊息含現場另一位真實說話者「' + nameList + '」'
    + '（透過電腦音訊 loopback 即時轉錄，逐字可能有辨識誤差，抓語意即可）。請把他當成對話的另一方，'
    + '直接稱呼他的名字回應（例如「' + names[0] + ' 你好，針對你的問題…」）。'
    + '主框內容才是指揮官 老闆對你說的（通常是備註或提問框架，可能為空）。\n'
    // F8 (§6b.7)：偵測到 guest 段＝這是即時通話 → 疊加「通話簡短模式」。對方在線上等口頭回覆、
    // 沒耐心讀長文；無 guest 段的一般開發對話走不到這裡（上面已 return ''），維持詳盡不受影響。
    + '\n【隱藏框架 — 通話簡短模式，僅你可見】這是即時通話，對方在線上等你口頭回覆、沒耐心讀長文。'
    + '請精準扼要：先稱呼對方名字，直接給結論與關鍵數字，一般 1–3 句話。'
    + '不要：逐點鋪陳、重述問題、對查不到的資料長篇免責、附「Sources:」來源清單、加免責聲明。'
    + '若資料不確定，用一句話點出即可（如「數字僅供參考」），不展開。簡短不等於亂答——重點與關鍵數字要正確。\n';
}

// MM-M1: classify a chat attachment by extension (fallback to MIME) into the kinds the injector /
// (future) STT step care about. Only image/pdf/text/office are read natively by the CLI's Read.
function attachmentKind(name, mime) {
  const m = String(name || '').toLowerCase().match(/\.([a-z0-9]+)$/);
  const e = m ? m[1] : '';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic', 'heif'].includes(e)) return 'image';
  if (e === 'pdf') return 'pdf';
  if (['txt', 'md', 'markdown', 'csv', 'json', 'log', 'xml', 'yaml', 'yml', 'html', 'htm'].includes(e)) return 'text';
  if (['docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt', 'odt', 'ods'].includes(e)) return 'office';
  if (['mp3', 'm4a', 'wav', 'ogg', 'opus', 'flac', 'aac'].includes(e)) return 'audio';
  if (['mp4', 'mov', 'avi', 'mkv', 'webm', 'm4v'].includes(e)) return 'video';
  const mm = String(mime || '').toLowerCase();
  if (mm.startsWith('image/')) return 'image';
  if (mm === 'application/pdf') return 'pdf';
  if (mm.startsWith('text/')) return 'text';
  if (mm.startsWith('audio/')) return 'audio';
  if (mm.startsWith('video/')) return 'video';
  return 'text';
}

// SPEC-view-chat-context.md §3.4/CTX1: one provider per context `kind`, registered here. Each
// provider takes (payload, wctx) and returns the prompt text to inject; file/meeting/pm were
// extracted verbatim from buildChatPrompt's old hardcoded if-blocks (D1: 搬移而非改寫, zero
// behavior change). `schedule` is added in CTX2 (SPEC §3.5). Unknown kind → the dispatch below
// falls through to a no-op string, so a plugin view filling in a kind the server doesn't know
// about never breaks chat — it just gets no extra context injected.
// CTX2: server-side mirror of views/schedule.js's triggerLabel() — same wording, so a schedule's
// trigger reads the same whether Hana sees it via chat context or the指揮官 sees it on screen.
function _scheduleTriggerLabel(t) {
  if (!t) return '—';
  if (t.type === 'cron') return 'Cron: ' + t.expr;
  if (t.type === 'interval') return '每 ' + Math.round((t.intervalMs || 3600000) / 60000) + ' 分鐘';
  if (t.type === 'once') return '單次: ' + (t.atISO || '');
  if (t.type === 'manual') return '手動觸發';
  return t.type;
}

const CHAT_CONTEXT_PROVIDERS = {
  // SPEC-view-chat-context.md §3.1 — 頭像在 CodeGraph 探索器開的對話：只給識別碼（symbol/檔案/
  // 行號），不在這裡重複組一份 callers/callees/impact——Hana 自己就有 codegraph_* 工具（explore/
  // search/callers/callees/impact/node），比 server 端再跑一次 CLI query 更即時也更完整。
  codegraph: function (payload, wctx) {
    if (!payload || !payload.symbol) {
      return '\n=== CodeGraph 探索器（使用者在這個面板，但還沒點開任何 symbol）===\n'
        + '若使用者問起某段程式，直接用你自己的 codegraph_explore/codegraph_search 等工具查，不必等使用者在畫面上點選。\n';
    }
    let p = '\n=== 使用者目前在 CodeGraph 探索器點開的 symbol（你正在跟使用者一起看它）===\n';
    p += '名稱：' + payload.symbol + (payload.kind ? '（' + payload.kind + '）' : '') + '\n';
    if (payload.filePath) p += '檔案：' + payload.filePath + (payload.startLine ? ':' + payload.startLine : '') + '\n';
    p += '=== 結束 ===\n';
    p += '需要更多細節（誰呼叫它、它呼叫誰、改了會影響什麼、原始碼）時，直接用你自己的 codegraph_* 工具查（codegraph_explore 通常一次就夠），不必請使用者去畫面上點。\n';
    return p;
  },
  // SPEC-view-chat-context.md §3.1 — 便條貼面板的頭像對話。便條內容早已由 injectNotesContext()
  // 無條件注入每一次聊天（SN2-03），這裡保留一個空 provider 只是讓「notes」這個 kind 有明確定義、
  // 避免日後誤以為漏掛——不要在這裡重複注入內容。
  notes: function () { return ''; },
  file: function (payload, wctx) {
    const filePath = payload && payload.filePath;
    // DOCSORT-5：視圖可附一段純文字備註（排序方式、詳細資訊視窗內容），原樣附在檔案內容之後；
    // 沒開任何文件（無 filePath）時也單獨注入備註。
    const viewNote = (payload && typeof payload.viewNote === 'string' && payload.viewNote)
      ? '\n=== 文件管理畫面狀態 ===\n' + payload.viewNote.slice(0, 3000) + '\n=== 結束 ===\n' : '';
    if (!filePath || !wctx || !wctx.root) return viewNote;
    try {
      const rootResolved = path.resolve(wctx.root);
      const abs = path.resolve(rootResolved, filePath);
      // Stay inside the workspace (no ../ escape) and only inject real files.
      if (!((abs === rootResolved || abs.startsWith(rootResolved + path.sep)) && fs.existsSync(abs) && fs.statSync(abs).isFile())) return viewNote;
      let content = fs.readFileSync(abs, 'utf8');
      const LIMIT = 8 * 1024;
      const truncated = content.length > LIMIT;
      if (truncated) content = content.slice(0, LIMIT);
      return '\n=== 目前開啟的檔案（你正在和使用者一起看這個檔，可直接針對它回答或修改）===\n'
        + '路徑：' + filePath + '\n--- 內容開始 ---\n' + content + '\n--- 內容結束 ---'
        + (truncated ? '\n（檔案過長，僅注入前 8KB；需要完整內容請用讀檔工具讀 ' + filePath + '）' : '') + '\n' + viewNote;
    } catch (e) { return viewNote; /* file unreadable → skip file injection, still answer */ }
  },
  meeting: function (payload, wctx) {
    const meetingId = payload && payload.meetingId;
    if (!meetingId || !wctx || !wctx.root) return '';
    try {
      const meetingDir = path.join(wctx.root, '.harness', 'runtime', 'meetings', meetingId);
      if (!fs.existsSync(meetingDir)) return '';
      let mtgMeta = {}, txContent = '', summaryContent = '', actionsContent = '';
      try { mtgMeta = JSON.parse(fs.readFileSync(path.join(meetingDir, 'meta.json'), 'utf8')); } catch (e) {}
      try { txContent = fs.readFileSync(path.join(meetingDir, 'transcript.labeled.txt'), 'utf8'); } catch (e) {}
      if (!txContent) { try { txContent = fs.readFileSync(path.join(meetingDir, 'transcript.txt'), 'utf8'); } catch (e) {} }
      try { summaryContent = fs.readFileSync(path.join(meetingDir, 'summary.md'), 'utf8'); } catch (e) {}
      try {
        const acts = JSON.parse(fs.readFileSync(path.join(meetingDir, 'actions.json'), 'utf8'));
        actionsContent = JSON.stringify(acts, null, 2);
      } catch (e) {}
      const title = mtgMeta.title || meetingId;
      let p = '\n=== 會議脈絡（你正在與使用者一起討論這場會議，可回答問題、也可修改逐字稿/摘要/Action）===\n';
      p += '會議標題：' + title + '\n';
      if (mtgMeta.startedAt) p += '時間：' + mtgMeta.startedAt + (mtgMeta.finishedAt ? ' ~ ' + mtgMeta.finishedAt : '') + '\n';
      if (summaryContent) p += '\n【摘要】\n' + summaryContent.slice(0, 3000) + '\n';
      if (actionsContent) p += '\n【Action Items】\n' + actionsContent.slice(0, 2000) + '\n';
      if (txContent) {
        const txTrunc = txContent.length > 8000;
        p += '\n【逐字稿】\n' + txContent.slice(0, 8000) + (txTrunc ? '\n（逐字稿過長，僅注入前 8000 字元）' : '') + '\n';
      }
      p += '=== 會議脈絡結束 ===\n';
      p += '若使用者要求修改逐字稿、摘要或 Action，請透過 PUT /api/meeting/' + meetingId + '/transcript (或 /summary 或 /actions) 寫回，並告知使用者已修改。\n';
      return p;
    } catch (e) { return ''; /* meeting context unreadable → skip */ }
  },
  pm: function (payload, wctx) {
    // PM7: 從甘特圖頭像開的討論 — 只針對使用者當下勾選的專案（可 1 個或多個）給詳細任務清單，
    // 讓「這個排程」「這幾個排程」的提問精準對應畫面上勾的是誰，而不是退回全部專案摘要。
    const pmProjectIds = payload && payload.pmProjectIds;
    if (!Array.isArray(pmProjectIds) || !pmProjectIds.length || !wctx || !wctx.root) return '';
    try {
      const { projects, tasks } = readPm();
      const active = pmStore.normWs(wctx.root || WORKSPACE_ROOT);
      const idSet = new Set(pmProjectIds);
      const list = projects.filter(p => idSet.has(p.id) && pmStore.normWs(p.workspace || WORKSPACE_ROOT) === active);
      if (!list.length) return '';
      const statusLabel = { todo: '待辦', in_progress: '進行中', done: '完成' };
      const lines = list.map(p => {
        const pTasks = tasks.filter(t => t.projectId === p.id).sort((a, b) => (a.order || 0) - (b.order || 0));
        if (!pTasks.length) return '- 【' + p.name + '】（無任務）';
        const done = pTasks.filter(t => t.status === 'done').length;
        const taskLines = pTasks.map(t => {
          const milestone = t.isMilestone ? '◆' : '';
          return '  · ' + milestone + t.name + '（' + t.start + '~' + t.end + '，' + (t.progress || 0) + '%，' + (statusLabel[t.status] || t.status) + (t.deps && t.deps.length ? '，依賴：' + t.deps.join('、') : '') + '）';
        });
        return '- 【' + p.name + '】' + done + '/' + pTasks.length + ' 完成\n' + taskLines.join('\n');
      });
      return '\n=== 使用者目前在甘特圖中勾選的專案（你正在和使用者一起看這 ' + list.length + ' 個排程，可直接針對它們回答或修改任務）===\n'
        + lines.join('\n') + '\n=== 勾選專案結束 ===\n';
    } catch (e) { return ''; /* pm context unreadable → skip */ }
  },
  // SPEC-issue-report.md §5.3／IR2-5：問題回報頁。清單層每筆一行；單筆層帶完整問題單＋timeline.md 全文。
  // 本階段只讀（寫入、改狀態是 IR3）。問題單是 D2 的刻意例外——所有工作區共用一份，不套工作區過濾。
  issue: function (payload) {
    try {
      const clip = function (s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) + '…（已截斷）' : s; };
      const typeLabel = function (t) { return t === 'feature' ? '新需求' : '問題'; };
      if (!payload || payload.scope !== 'detail') {
        const all = issuesStore.listIssues(HARNESS_HOME);
        const open = all.filter(function (i) { return issuesStore.OPEN_STATUSES.indexOf(i.status) !== -1; }).length;
        const lines = all.slice(0, 100).map(function (i) {
          return '#' + i.id + ' [' + typeLabel(i.type) + '][' + i.status + ']' + (i.auto ? '[自動建單×' + (i.auto.count || 1) + ']' : '') + ' ' + clip(i.title, 60) + '（畫面：' + (i.view || i.route || '—') + '，工作區：' + (i.workspace || '—') + '）';
        });
        return '\n=== 問題回報清單（指揮官在「問題回報」頁，尚未點開任何一筆；共 ' + all.length + ' 筆，未結案 ' + open + ' 筆）===\n'
          + (lines.length ? lines.join('\n') : '（還沒有任何回報）') + (all.length > 100 ? '\n（只列最新 100 筆）' : '') + '\n=== 清單結束 ===\n'
          + '本階段你只能讀取問題單、陪指揮官討論，不要修改問題單內容或狀態（那是下一階段功能）。要看某一筆完整內容，請指揮官點開那一筆，或自行讀 ' + path.join(issuesStore.issuesDir(HARNESS_HOME), '<編號>', 'issue.json') + '。\n';
      }
      const it = issuesStore.readIssue(HARNESS_HOME, payload.issueId);
      if (!it) return '';
      const tl = issuesStore.readTimeline(HARNESS_HOME, it.id);
      const dir = path.join(issuesStore.issuesDir(HARNESS_HOME), String(it.id));
      let p = '\n=== 指揮官正在看的問題單 #' + it.id + '（你正在和指揮官一起討論這一筆）===\n';
      p += '類型：' + typeLabel(it.type) + '｜狀態：' + it.status + '｜建立：' + it.createdAt + '\n';
      if (it.auto) p += '來源：系統自動建立（' + (it.auto.source === 'uncaught' ? '畫面程式錯誤' : '操作失敗提示') + '），同一錯誤共出現 ' + (it.auto.count || 1) + ' 次，第一次 ' + it.auto.firstAt + '、最後一次 ' + it.auto.lastAt + '；不是指揮官手動回報的。\n';
      p += '標題：' + it.title + '\n說明：' + it.description + '\n';
      p += '回報時所在畫面：' + (it.view || '—') + '（路由 ' + (it.route || '—') + '）｜工作區：' + (it.workspace || '—') + '｜平台版本：' + (it.version || '—') + '\n';
      if (it.env) p += '環境：' + clip(JSON.stringify(it.env), 600) + '\n';
      if (it.pick) p += '指認的位置：' + clip(JSON.stringify(it.pick), 600) + '\n';
      if (it.chatContext) p += '回報當下頭像脈絡：' + clip(JSON.stringify(it.chatContext), 600) + '\n';
      if (it.replay) p += '紀錄：' + it.replay.events + ' 筆事件' + (it.replay.fromPageLoad ? '（紀錄自頁面載入起，可能不足 ' + (it.replay.bufferMinutes || '') + ' 分鐘）' : '') + '\n';
      const errs = Array.isArray(it.errors) ? it.errors : [];
      if (errs.length) p += '\n【前端錯誤 ' + errs.length + ' 筆（最近 10 筆）】\n' + errs.slice(-10).map(function (e) { return '- ' + clip(typeof e === 'string' ? e : JSON.stringify(e), 700); }).join('\n') + '\n';
      const reqs = Array.isArray(it.requests) ? it.requests : [];
      const bad = reqs.filter(function (r) { return r && (r.ok === false || r.error || r.status >= 400 || r.status === 0); });
      if (bad.length) p += '\n【失敗的 API 請求 ' + bad.length + ' 筆（共記 ' + reqs.length + ' 筆）】\n' + bad.slice(-10).map(function (r) { return '- ' + clip(JSON.stringify(r), 700); }).join('\n') + '\n';
      if (Array.isArray(it.history) && it.history.length) p += '\n【處理紀錄】\n' + it.history.map(function (h) { return '- ' + h.at + ' ' + (h.from || '∅') + ' → ' + h.to + (h.note ? '（' + h.note + '）' : ''); }).join('\n') + '\n';
      if (it.resolution) p += '\n【處理結果】' + clip(JSON.stringify(it.resolution), 1200) + '\n';
      p += '\n【文字時間軸（timeline.md）】\n' + (tl ? clip(tl, 12000) : '（無）') + '\n';
      p += '=== 問題單結束 ===\n';
      p += '請先用這份資料直接說出：指揮官當時在哪個畫面、做了什麼、哪裡出錯，不必再問。需要更細（完整錯誤堆疊、原始事件）時，讀 ' + dir + '（issue.json、replay.json.gz、files/）。程式根因請用 codegraph 定位。\n'
        + '本階段你只能讀取問題單，不要修改其內容或狀態（下一階段才開放）。\n';
      return p;
    } catch (e) { return ''; /* issue context unreadable → skip */ }
  },
  // SPEC-view-chat-context.md §3.5/CTX2: D2/D3 — 跟著畫面走。清單頁給本工作區每筆一行摘要；
  // 已進入某一筆的 detail 頁給該筆完整內容（task 指示全文 + 最近 5 筆執行記錄）。
  // 工作區過濾鐵則：schedule.workspace 與 injectActivityContext 同一套 path.resolve()+小寫正規化
  // pattern — `all` 已經是過濾後的清單，list 用它、detail 也從它裡面 find（找不到就當作不存在，
  // 不洩漏其他工作區的排程是否存在）。
  schedule: function (payload, wctx) {
    try {
      const norm = function (p) { try { return path.resolve(String(p || '')).toLowerCase(); } catch (e) { return ''; } };
      const active = norm((wctx && wctx.root) || WORKSPACE_ROOT);
      const all = schedulerManager.loadSchedules().filter(function (s) { return norm(s.workspace || WORKSPACE_ROOT) === active; });

      const taskText = function (s) {
        return (s.task && s.task.kind === 'skill')
          ? ('/' + (s.task.skill || '') + (s.task.args ? ' ' + s.task.args : ''))
          : ((s.task && s.task.prompt) || '');
      };
      // D4/寫入授權：措辭沿用 server.js 現有 Telegram taskFn/chatFn 對 Hana 講排程系統的既有說法
      // （見 tgBotConfig.chatFn/taskFn 附近），保持「這是本地 Harness 排程器，不是 CronList/
      // CronCreate 那套雲端工具」的用語一致。額度護欄：/run 會真的燒模型額度，執行前要先問。
      const authNote = '\n「排程 / schedule」＝ Harness portal 排程器（不是 CronList/CronCreate 工具，別用那套）。'
        + '可用 POST /api/schedules 新建、PUT /api/schedules/<id> 修改（trigger/enabled/task…）、DELETE /api/schedules/<id> 刪除，指揮官已授權你直接改，不必每次先問。'
        + '【額度護欄】POST /api/schedules/<id>/run 會立即真的執行、燒模型額度——執行前務必先向指揮官確認取得同意才可以按；讀取、改設定、停用不需要先問。\n';

      if (payload && payload.scheduleId) {
        const s = all.find(function (x) { return x.id === payload.scheduleId; });
        if (!s) return '';
        const runs = schedulerManager.queryRuns({ scheduleId: s.id, limit: 5 });
        const statusLabel = { success: '✅ 成功', failed: '❌ 失敗', 'limited-waiting': '⏳ 等待限額重置', running: '🔄 執行中', aborted: '🛑 已中止', interrupted: '🛑 中斷' };
        const runLines = runs.map(function (r) {
          const t = r.startedAt ? r.startedAt.slice(0, 16).replace('T', ' ') : '?';
          const st = statusLabel[r.status] || r.status;
          const dur = (r.usage && r.usage.runtimeMs) ? Math.round(r.usage.runtimeMs / 1000) + 's' : '';
          let logTail = '';
          try {
            const artIds = r.artifactIds || [];
            const lastArtId = artIds[artIds.length - 1];
            if (lastArtId) {
              const art = schedulerManager.getArtifact(s.id, r.id, lastArtId);
              if (art && art.content) logTail = String(art.content).slice(-1024);
            }
          } catch (e) {}
          return '- [' + t + '] ' + st + (dur ? '，耗時 ' + dur : '') + (r.error ? '，錯誤：' + String(r.error).slice(0, 300) : '')
            + (logTail ? '\n  log 尾端：' + logTail : '');
        });
        let taskFull = taskText(s);
        const TASK_LIMIT = 8 * 1024;
        const taskTruncated = taskFull.length > TASK_LIMIT;
        if (taskTruncated) taskFull = taskFull.slice(0, TASK_LIMIT);
        let p = '\n=== 排程詳情（你正在和使用者一起看這筆排程，可直接回答或依指示修改）===\n';
        p += '名稱：' + s.name + '（id: ' + s.id + '）\n';
        p += '觸發：' + _scheduleTriggerLabel(s.trigger) + '\n';
        p += '啟用：' + (s.enabled ? '是' : '否') + (s.archived ? '（已歸檔）' : '') + '\n';
        p += '模型：' + s.model + '\n';
        p += 'postRun.deploy：' + (s.postRun && s.postRun.deploy ? '是' : '否') + '\n';
        p += 'chainNext：' + (s.chainNext || '無') + '\n';
        p += '上次執行：' + (s.lastRunAt || '無') + '，狀態：' + (s.lastRunStatus || '無') + '\n';
        p += '下次執行：' + (s.nextRunAt || '無') + '\n';
        p += '\n【task 指示全文】\n' + taskFull + (taskTruncated ? '\n（過長，僅注入前 8KB）' : '') + '\n';
        if (runLines.length) p += '\n【最近 ' + runLines.length + ' 筆執行記錄】\n' + runLines.join('\n') + '\n';
        p += '=== 排程詳情結束 ===\n';
        p += authNote;
        return p;
      }

      if (!all.length) return '\n=== 排程清單（本工作區）===\n（本工作區目前沒有排程）\n' + authNote;
      const lines = all.map(function (s) {
        let t = taskText(s);
        if (t.length > 200) t = t.slice(0, 200) + '…';
        return '- ' + s.name + '（id: ' + s.id + '）｜觸發：' + _scheduleTriggerLabel(s.trigger) + '｜啟用：' + (s.enabled ? '是' : '否')
          + '｜模型：' + s.model + '｜postRun.deploy：' + (s.postRun && s.postRun.deploy ? '是' : '否')
          + '｜chainNext：' + (s.chainNext || '無') + '｜上次執行：' + (s.lastRunAt || '無') + '（' + (s.lastRunStatus || '無') + '）'
          + '｜task：' + t;
      });
      return '\n=== 排程清單（本工作區，共 ' + all.length + ' 筆）===\n' + lines.join('\n') + '\n=== 排程清單結束 ===\n' + authNote;
    } catch (e) { return ''; /* schedule context unreadable → skip */ }
  },
  // SPEC-view-chat-context.md §3.8 (CTX7) + SPEC-ui-designer.md §11 — 頭像在「UI 設計系統」開的對話。
  // 這個 view 先前只回報 label、沒有 provider，Hana 拿不到任何資料，卻又答得很順 → 直接
  // 憑印象把元件的預設文字拼成不存在的「畫面名稱」（2026-08-21 客戶專案實例）。所以這個 provider
  // 的第一要務是「先給清單」：本工作區真正存在的元件／畫面／範本／演示各一行，附 id，讓
  // Hana 不必猜也無從猜起；再依 payload 給使用者當下那一筆的細節。資料一律用 uidesignStore
  // 從 <workspace>/.harness/uidesign/ 現讀，走 wctx.root，與所有 /api/ui/* 路由同一套工作區隔離。
  uidesign: function (payload, wctx) {
    try {
      const root = (wctx && wctx.root) || WORKSPACE_ROOT;
      const comps = uidesignStore.readIndex(root) || [];
      const screens = uidesignStore.readScreenIndex(root) || [];
      const templates = uidesignStore.readTemplateIndex(root) || [];
      const flows = uidesignStore.readFlowIndex(root) || [];
      const LIST_LIMIT = 80; // 夠涵蓋一個正常規模的設計系統；超過只給前 N 筆＋總數，避免灌爆 prompt
      const listOf = function (arr, fmt) {
        if (!arr.length) return '（無）';
        const shown = arr.slice(0, LIST_LIMIT).map(fmt).join('\n');
        return shown + (arr.length > LIST_LIMIT ? '\n（僅列出前 ' + LIST_LIMIT + ' 筆，總共 ' + arr.length + ' 筆）' : '');
      };

      let p = '\n=== UI 設計系統（本工作區實際存在的資料，以下是唯一真相，不得臆造不存在的名稱）===\n';
      p += '\n【元件庫｜共 ' + comps.length + ' 個】\n' + listOf(comps, function (c) { return '- ' + c.name + '（' + c.category + '，id: ' + c.id + '）' + (c.description ? '：' + c.description : ''); }) + '\n';
      p += '\n【畫面｜共 ' + screens.length + ' 張】\n' + listOf(screens, function (x) { return '- ' + x.name + '（id: ' + x.id + '）'; }) + '\n';
      p += '\n【範本｜共 ' + templates.length + ' 個】\n' + listOf(templates, function (t) { return '- ' + t.name + '（id: ' + t.id + '）'; }) + '\n';
      p += '\n【UI操作演示｜共 ' + flows.length + ' 條】\n' + listOf(flows, function (f) { return '- ' + f.name + '（' + (f.stepCount || 0) + ' 步，id: ' + f.id + '）'; }) + '\n';

      // 使用者當下正在看的那一筆 → 給細節（畫面給元件逐項、演示給步驟逐項、元件給參數/變體）。
      const screenDetail = function (id, title) {
        const sc = uidesignStore.readScreen(root, id);
        if (!sc) return '';
        const els = (sc.elements || []).slice().sort(function (a, b) { return (a.y || 0) - (b.y || 0); });
        const EL_LIMIT = 80;
        const compName = {};
        comps.forEach(function (c) { compName[c.id] = c.name; });
        const lines = els.slice(0, EL_LIMIT).map(function (el) {
          const ov = el.overrides || {};
          const texts = Object.keys(ov).map(function (k) { return k + '=' + String(ov[k]).replace(/\s+/g, ' ').slice(0, 60); }).join('，');
          return '- ' + (compName[el.componentId] || el.componentId) + (el.role ? '（' + el.role + '）' : '')
            + '｜位置 ' + Math.round(el.x) + ',' + Math.round(el.y) + ' 尺寸 ' + Math.round(el.width) + '×' + Math.round(el.height)
            + (texts ? '｜內容：' + texts : '') + '｜elId: ' + el.id;
        });
        let t = '\n【' + title + '：「' + sc.name + '」（id: ' + id + '）】\n';
        t += '畫框：' + ((sc.frame && sc.frame.width) || '?') + '×' + ((sc.frame && sc.frame.height) || '?') + '（' + (sc.device || '') + '）｜元件 ' + els.length + ' 個\n';
        if (sc.notes) t += '設計備註：' + String(sc.notes).slice(0, 1500) + '\n';
        t += lines.join('\n') + (els.length > EL_LIMIT ? '\n（僅列出前 ' + EL_LIMIT + ' 個元件）' : '') + '\n';
        return t;
      };

      if (payload && payload.flowId) {
        const flow = uidesignStore.readFlow(root, payload.flowId);
        if (flow) {
          p += '\n=== 使用者當下正在編輯的 UI操作演示（你正在和他一起看這一條）===\n';
          p += '名稱：' + flow.name + '（id: ' + flow.id + '）\n';
          if (flow.description) p += '情境說明：' + String(flow.description).slice(0, 1500) + '\n';
          const sName = {};
          screens.forEach(function (x) { sName[x.id] = x.name; });
          p += '步驟（共 ' + (flow.steps || []).length + ' 步）：\n';
          p += (flow.steps || []).map(function (st, i) {
            const nm = sName[st.screenId];
            return '  ' + (i + 1) + '. ' + (st.caption || '（未填說明）')
              + '｜畫面：' + (nm ? '「' + nm + '」' : '⚠ 這一步引用的畫面已不存在') + '（screenId: ' + (st.screenId || '無') + '）'
              + (st.hotspot ? '｜已標熱區' : '｜未標熱區')
              + (st.advance === 'hotspot' ? '（必須點擊熱區才前進）' : '')
              + (st.note ? '｜備註：' + String(st.note).replace(/\s+/g, ' ').slice(0, 200) : '');
          }).join('\n') + '\n';
          // 演示是「把既有畫面串起來」，所以把每一步的畫面內容也一併攤開，Hana 才講得出畫面上有什麼。
          const seen = {};
          (flow.steps || []).forEach(function (st) {
            if (!st.screenId || seen[st.screenId]) return;
            seen[st.screenId] = true;
            p += screenDetail(st.screenId, '這條演示用到的畫面');
          });
          p += '=== 演示結束 ===\n';
        }
      } else if (payload && payload.screenId) {
        p += '\n=== 使用者當下正在編輯的畫面（你正在和他一起看這一張）===\n'
          + screenDetail(payload.screenId, '畫面') + '=== 畫面結束 ===\n';
      } else if (payload && payload.componentId) {
        const c = uidesignStore.readComponent(root, payload.componentId);
        if (c) {
          p += '\n=== 使用者當下正在編輯的元件 ===\n';
          p += '名稱：' + c.name + '（' + c.category + '，id: ' + payload.componentId + '）\n';
          if (c.description) p += '說明：' + c.description + '\n';
          p += '參數：' + ((c.params || []).map(function (x) { return x.key + '（' + (x.label || '') + '，預設：' + String(x.default === undefined ? '' : x.default).slice(0, 40) + '）'; }).join('、') || '無') + '\n';
          p += '變體：' + ((c.variants || []).map(function (v) { return v.name; }).join('、') || '無') + '\n';
          p += '=== 元件結束 ===\n';
        }
      }

      p += '=== UI 設計系統結束 ===\n';
      p += '【鐵則】回答與這個功能有關的問題時，只能引用上面清單裡真實存在的名稱與 id；清單裡沒有的畫面／元件／演示就是不存在，'
        + '要嘛據實說沒有、要嘛提議建立，絕不可自行拼湊出一個看似合理的名稱。若上面的資訊不夠，直接用 GET /api/ui/screens、'
        + '/api/ui/components、/api/ui/templates、/api/ui/flows（帶 X-Workspace）查，不要用猜的。\n';
      p += '你可以直接改：POST/PUT/DELETE /api/ui/components[/:id]（元件）、/api/ui/screens[/:id]（畫面）、/api/ui/flows[/:id]（UI操作演示）、'
        + '/api/ui/templates[/:id]（範本）。畫面與演示是指揮官的資產，**刪除或整批覆寫前先問**；新增、改文案、加步驟不必先問。'
        + '設計取捨請遵循本工作區的設計指南（GET /api/ui/guideline）與技能 /ui-design、/ui-demo。\n';
      return p;
    } catch (e) { return ''; /* UI 設計資料讀不到 → 略過注入，仍照常回答 */ }
  },
  // BT1 (SPEC-barcode-teleprompter.md §3 / SPEC-view-chat-context.md)：頭像在條碼產生器開的對話。
  // 內容一律從工作區的條碼集檔現讀（不信任前端傳來的值），值太多時截斷並註明總數。
  barcodes: function (payload, wctx) {
    try {
      const root = (wctx && wctx.root) || WORKSPACE_ROOT;
      const s = payload && payload.setId ? barcodesStore.readSetSync(root, payload.setId) : null;
      const api = '\n你可以用 API 直接改（帶 X-Workspace）：GET/POST /api/barcodes、GET/PUT/DELETE /api/barcodes/<id>；'
        + 'PUT body `{ title?, format?: "CODE39"|"QR", layout?: {perRow 2~6}, items?: [{value}] }`，items 會整份取代（先 GET 再改）。'
        + '刪除條碼集是破壞性操作，先問使用者；新增或改值不必先問。CODE39 只支援大寫英文、數字與 - . 空白 $ / + %，中文等字元不能產生條碼。\n';
      if (!s) return '\n=== 條碼產生器（本工作區）===\n（使用者正在條碼產生器，但目前沒有選中任何條碼集）\n' + api;
      const LIMIT = 200;
      let p = '\n=== 目前開啟的條碼集（你正在和使用者一起看它）===\n';
      p += '標題：' + s.title + '（id: ' + s.id + '）\n格式：' + (s.format === 'QR' ? 'QR Code' : 'CODE39')
        + '　每列張數：' + s.layout.perRow + '　共 ' + s.items.length + ' 筆值\n--- 值清單（序號. 值）---\n';
      p += s.items.slice(0, LIMIT).map((it, i) => (i + 1) + '. ' + it.value).join('\n') + '\n';
      if (s.items.length > LIMIT) p += '（值太多，只列前 ' + LIMIT + ' 筆，全部共 ' + s.items.length + ' 筆；要看完整內容請 GET /api/barcodes/' + s.id + '）\n';
      p += '=== 條碼集結束 ===\n' + api;
      return p;
    } catch (e) { return ''; }
  },
  // BT2 (SPEC-barcode-teleprompter.md §4 / SPEC-view-chat-context.md)：頭像在提詞器開的對話。
  // 講稿內容一律從工作區檔案現讀（不信任前端傳來的字），太長截斷並註明總字數。
  teleprompter: function (payload, wctx) {
    try {
      const root = (wctx && wctx.root) || WORKSPACE_ROOT;
      const s = payload && payload.scriptId ? teleprompterStore.readScriptSync(root, payload.scriptId) : null;
      const api = '\n你可以用 API 直接改（帶 X-Workspace）：GET/POST /api/teleprompter、GET/PUT/DELETE /api/teleprompter/<id>；'
        + 'PUT body `{ title?, text?, settings? }`（text 整份取代，先 GET 再改）；工作區預設顯示設定 GET/PUT /api/teleprompter-settings。'
        + '講稿格式：`#` 開頭的行是章節標題、`--` 開頭的行是舞台指示（只顯示成提示、不唸）、其餘每行就是一句要唸的詞。'
        + '刪除講稿是破壞性操作，先問使用者；新增或改文字不必先問。\n';
      if (!s) return '\n=== 提詞器（本工作區）===\n（使用者正在提詞器，但目前沒有選中任何講稿）\n' + api;
      const LIMIT = 8000;
      let p = '\n=== 目前開啟的講稿（你正在和使用者一起看它）===\n標題：' + s.title + '（id: ' + s.id + '）　共 ' + s.text.length + ' 字\n--- 講稿全文 ---\n';
      p += s.text.slice(0, LIMIT) + '\n';
      if (s.text.length > LIMIT) p += '（講稿太長，只列前 ' + LIMIT + ' 字，全文共 ' + s.text.length + ' 字；要看完整內容請 GET /api/teleprompter/' + s.id + '）\n';
      p += '=== 講稿結束 ===\n' + api;
      return p;
    } catch (e) { return ''; }
  },
  // SPEC-view-chat-context.md §3.1 (CTX4) + SPEC-whiteboard.md §8 — 頭像在白板頁開的對話。
  // 「跟著畫面走」：payload.boardId 指的就是使用者眼前那張白板；沒有 boardId（vendor 還在載）就
  // 只給本工作區的白板清單。內容一律從 board.json 現讀（不信任前端傳來的場景），並照 whiteboards
  // API 一貫的工作區隔離走 wctx.root，不會讀到別的工作區。
  whiteboard: function (payload, wctx) {
    try {
      const root = (wctx && wctx.root) || WORKSPACE_ROOT;
      const list = whiteboardsStore.readIndex(root) || [];
      // 沿用 §8 elements API 既有措辭：Hana 可直接畫，但白板是使用者的畫布，破壞性的 replace 要先問。
      const authNote = '\n你可以直接在這張白板上畫東西：POST /api/whiteboards/<id>/elements'
        + '，body `{ elements: [...], mode: "append" | "replace" }`（Excalidraw 元素 JSON，缺的內部欄位後端會自動補齊；'
        + '箭頭要吸附就填 startBinding/endBinding）。白板面板每 2 秒輪詢，畫完使用者畫面上會自己出現，不必請他重整。'
        + '也可 PUT /api/whiteboards/<id> 改標題、GET /api/whiteboards 列出全部。'
        + '【護欄】`mode:"replace"` 會覆蓋整張白板的既有內容，屬破壞性操作——執行前先向使用者確認；append 不必問。'
        // §8.3.2 (WB5/WB-21)：涉及「A 切 B」「交集」「扇形/弓形」這類幾何精算需求，不要用四點自由曲線
        // 硬湊，改用 portal/wb-geometry.js（直線⇄圓/橢圓真實交點、弧段等角取樣、封閉輪廓組裝）。
        + '需要精算幾何交集（例如「畫出兩個圖形交接的那塊」）時，不要用猜的湊點，改用 portal/wb-geometry.js（node 直接呼叫即可，見 /whiteboard 技能 §4）。'
        // §8.3.3 (WB5/WB-22)：id 只給 Hana 自己呼叫 API 用，絕不能出現在講給指揮官聽的話裡。
        + '【重要】下面【畫面上的元素】每行開頭的 id=xxx 只給你呼叫 API 時內部對照用；回覆使用者時一律用人話描述（例如「左邊的三角形」「中間的圓」），絕對不要把 id 講出來或貼進回覆——使用者看不懂那串代號。'
        + '詳細畫法見技能 /whiteboard。\n';

      const boardId = payload && payload.boardId;
      const board = boardId ? whiteboardsStore.readBoard(root, boardId) : null;
      if (!board) {
        if (!list.length) return '\n=== 白板（本工作區）===\n（使用者正在白板面板，但本工作區目前沒有白板）\n' + authNote;
        return '\n=== 白板（本工作區，共 ' + list.length + ' 張）===\n'
          + '（使用者正在白板面板，但畫面尚未載入完某一張；以下是本工作區的白板清單）\n'
          + list.map(function (b) { return '- ' + (b.title || b.id) + '（id: ' + b.id + '，更新於 ' + (b.updatedAt || '?') + '）'; }).join('\n')
          + '\n=== 白板清單結束 ===\n' + authNote;
      }

      const els = (board.elements || []).filter(function (e) { return e && !e.isDeleted; });
      // 綁在容器裡的文字（containerId）另外掛回容器那一行，否則畫面上「框裡寫著什麼」會散成兩筆、讀不出關聯。
      const boundText = {};
      els.forEach(function (e) { if (e.type === 'text' && e.containerId) boundText[e.containerId] = (e.text || '').replace(/\s+/g, ' '); });
      const EL_LIMIT = 120; // 夠描述一張正常的架構圖；再多就只給統計，避免灌爆 prompt
      const shown = els.filter(function (e) { return !(e.type === 'text' && e.containerId); }).slice(0, EL_LIMIT);
      const counts = {};
      els.forEach(function (e) { counts[e.type] = (counts[e.type] || 0) + 1; });
      const countLine = Object.keys(counts).map(function (k) { return k + ' ' + counts[k]; }).join('、') || '（空白板）';

      // §8.3.3 (WB5/WB-22)：序號＋方位描述，取代「type + id」當主要描述——指揮官聽得懂「左邊的三角形」，
      // 聽不懂內部 id。方位以 shown 這批元素的整體 bbox 三等分（左/中/右、上/中/下）判斷；只有一個元素
      // 或 bbox 退化（全部同一點）時退回「唯一元素」。
      const bxs = shown.map(function (e) { return e.x + (e.width || 0) / 2; });
      const bys = shown.map(function (e) { return e.y + (e.height || 0) / 2; });
      const bMinX = Math.min.apply(null, bxs), bMaxX = Math.max.apply(null, bxs);
      const bMinY = Math.min.apply(null, bys), bMaxY = Math.max.apply(null, bys);
      function posLabel(e) {
        if (shown.length <= 1) return '唯一元素';
        const cx = e.x + (e.width || 0) / 2, cy = e.y + (e.height || 0) / 2;
        const spanX = bMaxX - bMinX, spanY = bMaxY - bMinY;
        const hx = spanX < 1 ? 1 : (cx - bMinX) / spanX;   // 0~1
        const hy = spanY < 1 ? 1 : (cy - bMinY) / spanY;
        const hLabel = hx < 1 / 3 ? '左' : (hx > 2 / 3 ? '右' : '中');
        const vLabel = hy < 1 / 3 ? '上' : (hy > 2 / 3 ? '下' : '中');
        if (hLabel === '中' && vLabel === '中') return '中間';
        if (vLabel === '中') return hLabel + '邊';
        if (hLabel === '中') return vLabel + '方';
        return vLabel + hLabel;
      }
      // §8.3.3：Excalidraw 沒有原生三角形——beautify 引擎（§6.2）用「三點封閉的 line」湊三角形，這裡
      // 用同樣的判斷法還原成「三角形」而不是講不出所以然的「線」，指揮官的描述才對得上畫面。
      function typeLabel(e) {
        const T = { rectangle: '矩形', diamond: '菱形', arrow: '箭頭', text: '文字', freedraw: '手繪筆跡', image: '圖片' };
        if (e.type === 'ellipse') {
          const w = e.width || 1, h = e.height || 1;
          const ratio = Math.max(w, h) / Math.max(1, Math.min(w, h));
          return ratio < 1.15 ? '圓' : '橢圓';
        }
        if (e.type === 'line') {
          const pts = Array.isArray(e.points) ? e.points : [];
          const closed = pts.length > 2 && Math.abs(pts[0][0] - pts[pts.length - 1][0]) < 1 && Math.abs(pts[0][1] - pts[pts.length - 1][1]) < 1;
          const distinct = closed ? pts.length - 1 : pts.length;
          if (closed && distinct === 3) return '三角形';
          if (closed && distinct === 4) return '四邊形';
          if (closed && distinct > 4) return '多邊形（含弧形，可能是幾何交集產物）';
          return pts.length <= 2 ? '直線' : '折線';
        }
        return T[e.type] || e.type;
      }
      const labelOf = {}; // id -> "序號 方位型別"，供箭頭/線的連線描述反查用
      const elLines = shown.map(function (e, i) {
        const serial = i + 1;
        const label = posLabel(e) + '的' + typeLabel(e);
        labelOf[e.id] = serial + '（' + label + '）';
        let desc = serial + '. ' + label + '　id=' + e.id + '（內部用，勿對指揮官提及）'
          + '　@(' + Math.round(e.x) + ',' + Math.round(e.y) + ') ' + Math.round(e.width || 0) + 'x' + Math.round(e.height || 0);
        const txt = e.type === 'text' ? (e.text || '') : (boundText[e.id] || '');
        if (txt) desc += ' 文字：「' + String(txt).replace(/\s+/g, ' ').slice(0, 120) + '」';
        if (e.type === 'arrow' || e.type === 'line') {
          const sb = e.startBinding && e.startBinding.elementId, eb = e.endBinding && e.endBinding.elementId;
          if (sb || eb) desc += ' 連線：' + (labelOf[sb] || sb || '?') + ' → ' + (labelOf[eb] || eb || '?');
        }
        return desc;
      });

      let p = '\n=== 目前開啟的白板（你正在和使用者一起看這張白板，可直接針對它回答或動手畫）===\n';
      p += '標題：' + (board.title || board.id) + '（id: ' + board.id + '）\n';
      p += '元素統計：' + countLine + '（共 ' + els.length + ' 個）\n';
      // §8.3.1 (WB5/WB-20)：白板脈絡下 index.html 每次送出都會自動夾帶一張最新畫布縮圖（見
      // getChatContext() 的 payload.thumbnail、sendFloatChat() 的自動附件邏輯）——這則訊息若有圖片
      // 附件，那就是使用者現在看到的畫面本身，不必只靠下面的座標文字腦補，直接 Read 那張圖來看。
      p += '（若這則訊息附帶一張圖片，那就是你現在看到的這張白板畫面截圖，請直接用 Read 打開來看，不要只憑下面的座標文字臆測形狀。）\n';
      if (elLines.length) {
        p += '\n【畫面上的元素】\n' + elLines.join('\n') + '\n';
        if (els.length > shown.length + Object.keys(boundText).length) {
          p += '（元素過多，僅列出前 ' + shown.length + ' 個；需要完整內容請 GET /api/whiteboards/' + board.id + '）\n';
        }
      }
      if (list.length > 1) {
        p += '\n本工作區其他白板：' + list.filter(function (b) { return b.id !== board.id; })
          .map(function (b) { return (b.title || b.id) + '（' + b.id + '）'; }).join('、') + '\n';
      }
      p += '=== 白板脈絡結束 ===\n';
      p += authNote;
      return p;
    } catch (e) { return ''; /* whiteboard context unreadable → skip */ }
  },
};

function buildChatPrompt(messages, contextFilePath, wctx, context, provider, chatSessionId) {
  const lastMsg = messages[messages.length - 1];
  const lastText = chatMsgText(lastMsg);
  const guestFramework = buildGuestFrameworkText(lastMsg && lastMsg.turns);
  const inline = messages.slice(0, -1).slice(-CHAT_INLINE_TURNS);

  let p = '（你正在一個聊天視窗中回答使用者。請直接、簡潔地回答下方「使用者問題」。若使用者要求你修改檔案或執行任務，你已獲完整授權，可直接動手、無需再請求許可。除非使用者明確要求，否則不要執行開機檢查流程、不要輸出系統/狀態報告。'
    + '【重要】聊天回覆只給「結果與重點」，不要把整份 HTML、整段程式碼、或大量檔案內容貼進對話。需要產生 HTML／程式碼／長文件時，請「寫成檔案」（放在工作區，例如簡報放 presentations/，其他放暫存或對應目錄），然後只在回覆中告訴我檔案路徑與一兩句摘要讓我檢視；嚴禁把產出的整頁 HTML 或 `<style>`/`<script>` 貼回聊天。）\n';
  // SPEC-output-style.md §6: Claude Code has a NATIVE output-style mechanism (a file under
  // ~/.claude/output-styles/ + settings.json's outputStyle field) — for provider==='claude' this
  // prompt is deliberately left untouched, the style takes effect via the CLI's own file reads.
  // The other CLIs (Codex/Gemini/Grok) have no such mechanism, so they get the style body spliced
  // into the prompt as a fallback.
  if (provider && provider !== 'claude') {
    const styleBody = activeOutputStyleBodyForFallback(wctx);
    if (styleBody) p += `\n=== 請以下列風格回覆 ===\n${styleBody}\n=== 風格指示結束 ===\n`;
  }
  // D: inject the frozen long-term memory block (USER/AGENT global + MEMORY/PERSONA project).
  p += injectMemoryBlock(wctx.knowledgeDir);
  // …and the skill/command index, so the agent is aware of available skills (e.g. 簡報通則).
  p += commandsIndexForPrompt(wctx.commandsDir);
  // SCHED-09: inject recent 24h run activity so Hana can answer "今天做了什麼" (scoped to this workspace)
  p += injectActivityContext(wctx && wctx.root);
  // SN2-03: sticky notes (指揮官個人待辦便條) — so "還有哪些待辦？" is answerable from web chat too.
  p += injectNotesContext(wctx && wctx.root);
  // PM-18: PM projects+tasks summary — so "某專案進度如何" is answerable from web chat too.
  p += injectPmContext(wctx && wctx.root);
  // SPEC-view-chat-context.md §3.4/CTX1: view-scoped context injection (file/meeting/pm/schedule/…),
  // dispatched by `context.kind` to CHAT_CONTEXT_PROVIDERS above. Replaces the three hardcoded
  // if-blocks this used to be (D1 方案 A) — behavior for file/meeting/pm is unchanged.
  const contextProvider = context && CHAT_CONTEXT_PROVIDERS[context.kind];
  if (contextProvider) p += contextProvider((context && context.payload) || {}, wctx);
  // MM-M1-03: files the user attached to THIS message (rides on lastMsg.attachments, like `turns`).
  // Only list the PATHS — no file content — and tell Hana to Read them directly (CLI Read is natively
  // multimodal: image/pdf/text/office). Mirrors the "開啟檔案" injection's anti-escape guard: resolve,
  // stay inside the workspace, and require a real on-disk file.
  const atts = (lastMsg && Array.isArray(lastMsg.attachments)) ? lastMsg.attachments : [];
  if (atts.length && wctx && wctx.root) {
    const rootResolved = path.resolve(wctx.root);
    const lines = [];
    for (const a of atts) {
      try {
        const rel = String((a && a.path) || '');
        if (!rel) continue;
        const abs = path.resolve(rootResolved, rel);
        if (!(abs === rootResolved || abs.startsWith(rootResolved + path.sep))) continue;
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
        const label = { image: '圖片', pdf: 'PDF', text: '文字檔', office: 'Office 文件', audio: '語音', video: '影片' }[a.kind] || '檔案';
        // MM-M2-01: audio attachments were pre-transcribed above (POST /api/chat handler) — inject the
        // transcript as text instead of just the path (Read can't natively transcribe audio).
        if (a.kind === 'audio') {
          if (a.transcript) {
            lines.push(`${lines.length + 1}. 路徑：${rel}（語音，逐字稿如下）\n   逐字稿：${a.transcript}`);
          } else {
            lines.push(`${lines.length + 1}. 路徑：${rel}（語音，轉錄失敗，無法產生逐字稿——請誠實告知使用者無法判讀此語音附件）`);
          }
          continue;
        }
        // MM-M3-01: video was pre-processed above (extract audio→STT transcript + keyframes→JPGs).
        // Inject the transcript as text and list the keyframe paths for Hana to Read (native multimodal).
        if (a.kind === 'video') {
          if (a.videoError) {
            lines.push(`${lines.length + 1}. 路徑：${rel}（影片，無法處理：${a.videoError}——請誠實告知使用者無法判讀此影片附件）`);
            continue;
          }
          let block = `${lines.length + 1}. 路徑：${rel}（影片）`;
          if (a.transcript) block += `\n   音軌逐字稿：${a.transcript}`;
          else if (a.transcriptError) block += `\n   （音軌轉錄失敗或此影片無聲音，請勿臆測其對白）`;
          const frames = Array.isArray(a.frames) ? a.frames : [];
          if (frames.length) {
            block += `\n   已抽出 ${frames.length} 張關鍵影格（請用 Read 逐一開來看畫面）：`;
            frames.forEach((fp, i) => { block += `\n     影格${i + 1}：${fp}`; });
          } else {
            block += `\n   （未能抽出影格畫面）`;
          }
          lines.push(block);
          continue;
        }
        // MM-M3-01: Office 深度 — a binary docx/xlsx/pptx was converted to a text doc.md above; point
        // Hana at that md (real content Read can parse) rather than the opaque binary.
        if (a.kind === 'office' && a.officeMd) {
          lines.push(`${lines.length + 1}. 路徑：${rel}（Office 文件，已機械轉成 Markdown 便於判讀；請 Read 轉換後的內容：${a.officeMd}）`);
          continue;
        }
        lines.push(`${lines.length + 1}. 路徑：${rel}（${label}）`);
      } catch (e) { /* unreadable attachment → skip */ }
    }
    if (lines.length) {
      p += '\n=== 使用者這則訊息附帶的檔案（請用 Read 工具直接開這些路徑判讀，不要臆測內容）===\n'
        + lines.join('\n')
        + '\n--- 附件清單結束 ---\n';
    }
  }
  // CBGV-2 (SPEC-chat-background-task.md §3.6.2，取代舊版 CBGO-1 措辭)：對話裡轉背景的三條路，
  // 講清楚各自怎麼做、結果回不回得來——sessionId 是本輪確定值，直接照抄，不要自己猜。
  if (chatSessionId) {
    p += '\n【對話裡轉背景的三條路】'
      + '【硬規則】長工一律走 POST /api/chat/delegate；不得用 CLI 內建 Agent 工具的背景模式、Bash 的背景執行、或任何「回覆結束後還要繼續跑」的方式代替——那些在本次回覆結束時就會被終止、平台看不到、也不會有結果回寫。前景、會在本次回覆內完成的子代理可以用。'
      + '①要在這次對話裡把一件長工做掉：直接 POST /api/chat/delegate（帶 sessionId:"' + chatSessionId + '"；不必再帶工作區，平台會依 sessionId 自動判定所屬工作區），'
      + '它天然不會出現在排程清單、完成後結果自動回寫這條對話。'
      + '②若情況特殊改用 POST /api/schedules 建一次性任務（trigger:{"type":"once"}）再 POST /api/schedules/<id>/run 觸發：'
      + 'request body 務必帶 origin:{"kind":"chat","sessionId":"' + chatSessionId + '"}（workspaceRoot = ' + (wctx && wctx.root ? String(wctx.root).replace(/\\/g, '/') : '') + '；帶了 sessionId 平台就會依它自動判定工作區，路徑若要寫一律用正斜線）'
      + '且顯式帶 chatTask:true——這樣它才會從排程清單隱藏、結果回寫到這條對話；忘記帶，排程照樣建立/觸發成功，但會留在排程清單製造噪音，結果也回不到這裡。'
      + '③指揮官明確要的「週期性定時排程」照常建、不要帶 chatTask，它本該留在排程清單讓他看得到。\n';
  }
  if (contextFilePath) {
    p += `\n本次對話的完整歷史記錄在檔案：${contextFilePath}（Markdown）。`;
    p += '若使用者的問題提到先前的內容、或你需要更早的脈絡，請先用讀檔工具讀取該檔案再回答。下方僅附最近幾輪對話作為即時參考。\n';
  }
  if (inline.length) {
    p += '\n--- 最近對話（供參考，請勿覆述）---\n';
    for (const m of inline) p += `${m.role === 'user' ? 'User' : 'Assistant'}: ${chatMsgText(m)}\n`;
    p += '--- 參考結束 ---\n';
  }
  p += guestFramework;
  p += `\n使用者問題：${lastText}`;
  return p;
}

// --- Job manager: a chat turn is a SERVER-OWNED job, not tied to the browser request ---------
// The job captures its workspace context at start (multi-workspace concurrency is safe) and keeps
// running even if the browser disconnects; the HTTP request is just one observer that receives the
// final result if still connected. Reattach-on-reopen UI builds on this.
const jobs = new Map();   // jobId -> ctx/job

// ── CMQ-P1 (SPEC-chat-concurrent-messages.md)：連續送訊息的佇列 ─────────────────────────────
// 每條對話一個佇列；純邏輯在 chat-queue.js（可單獨自測），這裡只注入 server 才有的東西：
// 怎麼啟動一個 job、怎麼中止、怎麼問輕量模型、怎麼廣播。
const chatQueueLib = require('./chat-queue');
function cmqStartJob(entry) {
  const ctx = entry.ctx;
  if (!ctx || ctx.status === 'done') return;
  ctx.status = 'running'; ctx.startT = Date.now();
  // 等過隊的（排隊／併入／被指示先停前一個）：前面的回覆已落檔，這時才組 prompt，才看得到前一個的成果。
  if (entry.mode && entry.mode !== 'solo' && entry.mode !== 'parallel' && typeof ctx.cmqRebuildPrompt === 'function') {
    try { ctx.fullPrompt = ctx.cmqRebuildPrompt(entry.text); } catch (e) { console.error('[CMQ] rebuild prompt failed (using original):', e.message); }
  }
  if (ctx.provider === 'gemini') chatViaGemini(ctx);
  else if (ctx.provider === 'codex') chatViaCodex(ctx);
  else if (ctx.provider === 'grok') chatViaGrok(ctx);
  else chatViaClaude(ctx);
}
const chatQueue = chatQueueLib.createChatQueue({
  start: cmqStartJob,
  // 中止執行中的：被「併入」取代者靜默結束（respondChat 看 cmqSuperseded 不落檔、不當回覆）。
  abort: (entry, reason) => {
    const ctx = entry.ctx; if (!ctx) return;
    if (reason === 'superseded') ctx.cmqSuperseded = true;
    abortJob(ctx.jobId);
  },
  // 還沒開始就被取代／取消的排隊者：HTTP 連線要收尾，job 標記完成。
  cancelQueued: (entry) => { if (entry.ctx) cmqEndWithoutReply(entry.ctx, entry.superseded ? 'superseded' : 'cancelled'); },
  // 關係判斷：一次輕量模型呼叫（沿用 Telegram 那條已有的 claude 輕量呼叫，不另造）。失敗＝unknown＝排隊。
  classify: async ({ prevTexts, newText, entry }) => {
    const out = await _tgSpawnClaude(chatQueueLib.buildClassifyPrompt(prevTexts, newText), entry.ws, 25000, 'haiku');
    return out;
  },
  mergeText: (last, cur) => last.text + '\n\n【補充（第 ' + cur.questionNo + ' 問）】' + cur.text,
  onChange: (entry, reason) => {
    try { broadcastChatTaskChange({ reason, sessionId: entry.sessionId, workspace: entry.ws }); } catch (e) {}
  },
  log: (m) => console.log('[CMQ] ' + m),
});
// 一個 job 結束（正常、失敗、被中止）都要通知佇列，才會接續下一個。
function cmqRelease(ctx) {
  if (ctx && ctx.cmq) { try { chatQueue.finish(ctx.cmq, ctx.aborted ? 'aborted' : 'done'); } catch (e) { console.error('[CMQ] release error:', e.message); } }
}
// 被取代或取消者：不落任何回覆，只把等待中的 HTTP 請求結案。
function cmqEndWithoutReply(ctx, why) {
  if (!ctx || ctx.status === 'done') return;
  ctx.status = 'done'; ctx.result = ''; ctx.history = ctx.messages;
  if (!ctx.detached && ctx.res && !ctx.res.headersSent && !ctx.res.writableEnded) {
    try {
      ctx.res.writeHead(200, { 'Content-Type': 'application/json' });
      ctx.res.end(JSON.stringify({ sessionId: ctx.activeSessionId, reply: why === 'superseded' ? '（這一問已併入後面的補充一起處理，請看該則回覆）' : '（已取消排隊）', history: ctx.messages, jobId: ctx.jobId, superseded: why === 'superseded', cancelled: why !== 'superseded', questionNo: ctx.cmq && ctx.cmq.questionNo }));
    } catch (e) {}
  }
  setTimeout(() => { try { jobs.delete(ctx.jobId); } catch (e) {} }, 5 * 60 * 1000);
}
// 把一個剛建好的 job 交給佇列（取代原本直接 chatViaXxx）。opts.mergeable=false → 斜線指令等不可被併入。
function cmqStampQuestion(ctx) {
  const lastMsg = ctx.messages[ctx.messages.length - 1];
  // 對話內第幾個提問＝使用者訊息序數（確定性，重開對話仍一致；不另存會漂移的計數器）
  ctx.cmqQuestionNo = ctx.messages.filter(m => m && m.role === 'user').length;
  if (lastMsg && lastMsg.role === 'user') { try { lastMsg.questionNo = ctx.cmqQuestionNo; } catch (e) {} }
}
function cmqSubmit(ctx, opts) {
  opts = opts || {};
  const lastMsg = ctx.messages[ctx.messages.length - 1];
  if (ctx.cmqQuestionNo == null) cmqStampQuestion(ctx);
  const questionNo = ctx.cmqQuestionNo;
  const text = lastMsg ? chatMsgText(lastMsg) : '';
  const entry = { jobId: ctx.jobId, ws: ctx.wctx.root, sessionId: ctx.activeSessionId, questionNo, text, origText: text, mergeable: opts.mergeable !== false, ctx, readOnly: null };
  ctx.cmq = entry;
  ctx.cmqRebuildPrompt = opts.rebuildPrompt || null;
  if (!opts.rebuildPrompt) entry.mergeable = false;
  ctx.status = 'queued';
  chatQueue.submit(entry);   // 不 await：HTTP 請求維持開著，job 完成時由 respondChat 回應
}

// Kill every LONG-LIVED child this server spawned — the persistent STT worker, meeting recorders,
// loopback captures, and any live CLI/pty job procs. Called right before a restart exit. WHY: on Windows
// these children inherit the server's console, and the supervisor's blocking `Start-Process -Wait` won't
// return until that whole tree is gone. An orphaned daemon therefore left the supervisor stuck waiting —
// exactly what forced a manual Ctrl+C on every restart. `taskkill /T` takes each child's whole subtree
// (a python worker may have grandchildren of its own).
// SCH-STOP: 共用的「整棵程序樹」收法。Windows 用 taskkill /F /T（一次帶多個 /PID），其他平台不動作。
function taskkillTrees(pids, opts) {
  if (process.platform !== 'win32' || !pids || !pids.length) return;
  const cp = require('child_process');
  const args = ['/F', '/T'];
  for (const pid of pids) { args.push('/PID', String(pid)); }
  if (opts && opts.async) { try { cp.execFile('taskkill', args, { windowsHide: true, timeout: 8000 }, () => {}); } catch (e) {} return; }
  try { cp.execFileSync('taskkill', args, { stdio: 'ignore', timeout: 8000 }); } catch (e) {}
}

function killSpawnedChildren(reason) {
  const pids = [];
  const add = (c) => { try { if (c && c.pid) pids.push(c.pid); } catch (e) {} };
  try { if (_sttWorker) add(_sttWorker.child); } catch (e) {}
  try { for (const e of meetingProcs.values()) add(e && e.child); } catch (e) {}
  try { for (const e of sttLoopbackCaptures.values()) add(e && e.child); } catch (e) {}
  try { for (const j of jobs.values()) add(j && j.proc); } catch (e) {}
  // Only bother with PIDs that are actually still alive (jobs.values() retains finished jobs, so many
  // of these are already-dead) and dedupe — every skipped PID is one fewer taskkill process spawn.
  const live = [...new Set(pids)].filter(pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } });
  if (!live.length) return;
  console.log(`\x1b[33m[Harness] 收拾 ${live.length} 個常駐子程序後再${reason || '結束'}…\x1b[0m`);
  // ONE taskkill invocation with repeated /PID flags: taskkill walks the process-tree snapshot once and
  // kills every tree in a single pass, instead of N serial spawns each doing its own full snapshot walk.
  taskkillTrees(live);
}

function snapshotWctx(wctx) {
  return { root: wctx.root, chatHistoryDir: wctx.chatHistoryDir, knowledgeDir: wctx.knowledgeDir, commandsDir: wctx.commandsDir };
}
// Is a spawned CLI/pty OS process still alive? Uniform across node-pty (ptyProcess) and
// child_process (child) — both expose .pid. Signal 0 probes existence WITHOUT actually signalling.
function procAlive(p) {
  if (!p || !p.pid) return false;
  try { process.kill(p.pid, 0); return true; }   // exists (running)
  catch (e) { return e.code === 'EPERM'; }        // EPERM = exists but no perm (still alive); ESRCH = gone
}

// A job only counts as genuinely running if its CLI/pty process is actually alive. WHY: a job whose
// child died / was killed WITHOUT its completion handler flipping status→'done' (an unclean shutdown,
// a Ctrl+C rescue, or a CLI that got reaped mid-turn) otherwise stays status='running' FOREVER — a
// ZOMBIE that (a) shows a phantom「思考中」in the UI and (b) makes EVERY deferred restart wait the full
// 10-minute safety deadline (gating on listRunningJobs). Probing the process drops these zombies so a
// restart fires promptly, while a genuinely-working job (live process) still correctly holds the line.
function jobIsRunning(j) {
  // CMQ: a queued turn is pending work that a restart would lose — count it as live (it has no proc yet).
  if (j.status === 'queued') return true;
  if (j.status !== 'running') return false;
  if (Date.now() - (j.startT || 0) < 15000) return true;   // just spawned — proc may not be attached yet
  return procAlive(j.proc);
}

function listRunningJobs() {
  return [...jobs.values()].filter(jobIsRunning).map(j => ({
    jobId: j.jobId, sessionId: j.activeSessionId, provider: j.provider, model: j.modelArg,
    workspace: j.wctx && j.wctx.root, startTime: j.startT, status: j.status,
    // CHAT-JOB-ISO: carry the job's origin tag ('schedule' | 'distill' | undefined=human chat) so
    // callers can tell background work apart from conversations. Kept on the FULL list (not filtered
    // here) because deferred restart / deploy gating must still count background jobs.
    origin: j.origin || null
  }));
}
function abortJob(jobId) {
  const j = jobs.get(jobId);
  // CMQ: abort of a still-queued turn = leave the queue (nothing is running to kill).
  if (j && j.status === 'queued' && j.cmq) {
    j.aborted = true; j.cmq.status = 'aborted'; j.cmq.finishedAt = Date.now();
    cmqEndWithoutReply(j, 'cancelled');
    try { broadcastChatTaskChange({ reason: 'chat-queue-finished', sessionId: j.activeSessionId, workspace: j.wctx && j.wctx.root }); } catch (e) {}
    return true;
  }
  if (!j || j.status !== 'running') return false;
  j.aborted = true;
  // SCH-STOP: Windows 上 Node 的 kill('SIGINT') 等同強制結束「那一個 pid」，而 CLI 是 shell:true 經 cmd.exe 起的，
  // 只會死外層、孫程序（真正的 claude/node）變孤兒。孤兒一旦脫離父子關係，之後 taskkill /T 就找不到它，
  // 所以 Windows 必須「先」趁樹還在時整棵收；其他平台維持原本的 SIGINT。
  const pid = j.proc && j.proc.pid;
  const fallbackKill = () => { try { if (j.proc) j.proc.kill('SIGINT'); } catch (e) {} };
  if (process.platform === 'win32' && pid) {
    // 同步收樹（約數百毫秒），之後才補一次 kill 當保險——順序不可顛倒，否則 taskkill 找不到子孫。
    taskkillTrees([pid]);
    fallbackKill();
  } else fallbackKill();
  return true;
}

// ── SCHED-DEPLOY (Z1-Z5): 排程的「佈署」一級控制 ───────────────────────────
// spec: specs/SPEC-schedule-deploy-control.md — D1 清單看得見／D2 只有鏈尾（chainNext 為空）可設
// 佈署／D3 單一布林／D4 由 server 執行、不叫模型自己跑。

// D2/D3 shape validation: `postRun`, if present in a POST/PUT body, must be `{deploy: boolean}` —
// unknown keys are stripped, non-boolean `deploy` is rejected. Mutates `patch.postRun` in place.
// SCHED-DEPLOY-NEXT (§4.8): the one extra key kept is `nextAfterDeploy` (an existing schedule id,
// not self, only with deploy=true). On PUT, omitting it keeps the value already on disk.
function validatePostRunPatch(patch, { selfId = null, existing = null } = {}) {
  if (!('postRun' in patch)) return { ok: true };
  const raw = patch.postRun;
  if (raw === null || typeof raw !== 'object' || typeof raw.deploy !== 'boolean') {
    return { ok: false, error: 'postRun.deploy 必須為 boolean' };
  }
  const nx = deployNext.sanitizeNextAfterDeploy(raw, { selfId, existing, schedules: schedulerManager.loadSchedules() });
  if (!nx.ok) return { ok: false, error: nx.error };
  patch.postRun = { deploy: raw.deploy }; // strip unknown keys
  if (nx.value) patch.postRun.nextAfterDeploy = nx.value;
  return { ok: true };
}

// D2 invariant check: chainNext non-empty ⇒ postRun.deploy must be false. Computed against the
// FINAL state after this patch lands — `existing` is null for create (POST), the current schedule
// for update (PUT), so a PUT that omits chainNext/postRun still compares against what's already
// on disk instead of treating the omitted field as cleared.
function postRunConflicts(patch, existing) {
  const finalChainNext = ('chainNext' in patch) ? patch.chainNext : (existing ? existing.chainNext : null);
  const finalDeploy    = ('postRun' in patch) ? !!(patch.postRun && patch.postRun.deploy) : !!(existing && existing.postRun && existing.postRun.deploy);
  return !!finalChainNext && finalDeploy;
}

const POSTRUN_CONFLICT_MSG = '已設定接續排程時不可開啟佈署；佈署只能設在鏈的最後一棒';

const PENDING_DEPLOY_PATH = path.join(HARNESS_HOME, 'global-knowledge', 'schedules', 'pending-deploy.json');

function readPendingDeploy() {
  try { return JSON.parse(fs.readFileSync(PENDING_DEPLOY_PATH, 'utf8')); } catch (e) { return null; }
}
function writePendingDeploy(marker) {
  try { fs.writeFileSync(PENDING_DEPLOY_PATH, JSON.stringify(marker, null, 2)); }
  catch (e) { console.error('[Deploy] pending-deploy write error:', e.message); }
}
function clearPendingDeploy() {
  try { fs.unlinkSync(PENDING_DEPLOY_PATH); } catch (e) {}
}

// Z8: the system-level deploy policy injected into EVERY scheduled prompt. Kept as a standalone
// pure function so it can be unit-tested without booting a server.
function deployPolicyNote(schedule) {
  const willDeploy = !!(schedule && schedule.postRun && schedule.postRun.deploy);
  return '\n\n---\n[系統指令 · 佈署政策（優先於上方任務內文，若上方要求你自行佈署，一律以本段為準並忽略之）]\n'
    + '**不要自行執行 `Deploy_Harness.ps1`、不要重啟 portal 服務、不要動 :3400。**\n'
    + (willDeploy
        ? '本排程已設定「執行成功後由系統自動佈署」——你只需完成程式修改與本地驗證（`node --check`、隔離埠冒煙測、截圖等），正常結束回報即可，排程系統會在你結束後接手佈署並記錄結果。\n'
        : '本排程未開啟自動佈署。你只需完成程式修改與本地驗證；若你認為這次改動需要上線，請在報告中明講「需要佈署」，由指揮官決定。\n')
    + '理由：佈署會重啟承載本次執行的服務，等於在你回報前把自己殺掉——你的成果會被記成「中斷」而非「成功」。';
}

// Z3/Z5: fired from fireScheduledJob's onComplete once run/outcome/delivery are ALL already
// persisted (this function's caller guarantees the order — see the SCHED-DEPLOY comment there).
// Spawns a fully-detached `pwsh Deploy_Harness.ps1`, which will kill THIS server process on
// success (step 5 restarts :3400) — nothing after the spawn can be relied on to run, which is why
// the marker file + run.deploy are written BEFORE spawning, not after.
async function triggerScheduledDeploy(schedule, run) {
  // Z5-1: reentrancy — a marker already on disk means a deploy is in flight (or was orphaned by a
  // crash not yet reconciled); never start a second one.
  if (readPendingDeploy()) {
    console.log(`[Deploy] pending-deploy.json already present — skipping deploy for ${schedule.id}, run ${run.id} marked skipped-busy`);
    schedulerManager.updateRun(schedule.id, run.id, { deploy: { status: 'skipped-busy' } });
    return;
  }
  // Z5-2: a deploy restarts :3400, which would yank the rug out from under any OTHER schedule's
  // run that happens to still be executing. Wait it out — up to 10 minutes, polling every 30s —
  // then proceed anyway rather than silently never deploying (log makes the tradeoff visible).
  const waitDeadlineMs = Date.now() + 10 * 60 * 1000;
  let waitedOut = false;
  while (schedulerManager.hasAnyRunningRun()) {
    if (Date.now() >= waitDeadlineMs) { waitedOut = true; break; }
    await new Promise(r => setTimeout(r, 30000));
  }
  // Z5-3: re-read the schedule right before spawning — D2 must hold at the moment of the act, not
  // just at onComplete-time, in case the schedules.json was hand-edited or PUT'd meanwhile.
  const fresh = schedulerManager.getSchedule(schedule.id);
  if (fresh && fresh.chainNext) {
    console.log(`[Deploy] ${schedule.id} now has chainNext set — aborting deploy (D2 recheck failed)`);
    schedulerManager.updateRun(schedule.id, run.id, { deploy: { status: 'skipped-busy' } });
    return;
  }
  const logPath = path.join(schedulerManager.runsDir, schedule.id, run.id, 'deploy.log');
  try { fs.mkdirSync(path.dirname(logPath), { recursive: true }); } catch (e) {}
  const deployScript = path.join(HARNESS_HOME, 'Deploy_Harness.ps1');
  const esc = s => String(s).replace(/'/g, "''");
  // Must be pwsh (PowerShell 7), never `powershell` (5.1's CP950 mangles the script's 中文 output).
  const psCmd = `& '${esc(deployScript)}' *>&1 | Tee-Object -FilePath '${esc(logPath)}'; ('HARNESS_DEPLOY_EXIT=' + $LASTEXITCODE) | Out-File -Append -Encoding utf8 '${esc(logPath)}'`;
  const startedAt = new Date().toISOString();
  writePendingDeploy({ scheduleId: schedule.id, runId: run.id, startedAt, logPath, waitedOut: waitedOut || undefined });
  schedulerManager.updateRun(schedule.id, run.id, { deploy: { status: 'running', startedAt, logPath } });
  console.log(`[Deploy] spawning pwsh Deploy_Harness.ps1 for ${schedule.id} (run ${run.id})${waitedOut ? ' — proceeding despite other run(s) still active (10min wait timed out)' : ''}`);
  // spawn() failing to actually launch the child (e.g. pwsh missing from PATH) surfaces
  // asynchronously via the child's 'error' event, NOT as a synchronous throw from spawn()
  // itself — a try/catch around the spawn() call alone never sees it. Left unhandled, that
  // 'error' event has no listener, which Node promotes to an uncaughtException; the server's
  // global handler swallows it with a log line and the pending-deploy marker is left stuck
  // forever with no deploy ever having run. Must listen on the child directly.
  try {
    const { spawn } = require('child_process');
    // WHY THE `cmd /c start` MIDDLEMAN (do not "simplify" this back to spawning pwsh directly):
    //  - `spawn('pwsh', ..., { detached: true })` maps to Windows DETACHED_PROCESS (no console).
    //    pwsh -Command under it exits within ~1s having run nothing, while reporting success.
    //    That is why EVERY scheduled deploy since launch failed with an empty deploy.log.
    //  - Dropping `detached` fixes the no-console problem but loses survival: the child then dies
    //    together with this server process — and Deploy_Harness.ps1's whole job is to stop this
    //    server, so the deploy would kill itself halfway. Verified both failures A/B locally.
    //  - `cmd /c start` launches pwsh as an independent process WITH a console: it both runs the
    //    script fully and outlives this process being force-killed. Verified locally.
    // Cost of the middleman: cmd exits immediately, so we cannot pipe the grandchild's stderr and
    // cannot learn its exit code here. Evidence lives in deploy.log (Tee-Object) + the watchdog
    // below + reconcilePendingDeploy() at next boot.
    const child = spawn('cmd', ['/c', 'start', '', '/min', 'pwsh', '-NoProfile', '-Command', psCmd],
                        { detached: true, stdio: 'ignore', windowsHide: true, cwd: HARNESS_HOME });
    child.on('error', (e) => {
      console.error('[Deploy] spawn error (async):', e.message);
      clearPendingDeploy();
      schedulerManager.updateRun(schedule.id, run.id, { deploy: { status: 'failed', finishedAt: new Date().toISOString(), error: e.message } });
    });
    // cmd itself returns as soon as `start` has handed off — code 0 here says nothing about the
    // deploy, so only a NON-zero exit (couldn't launch at all) is treated as failure.
    child.on('exit', (code) => {
      if (!code) return;
      console.error(`[Deploy] launcher exited ${code} for ${schedule.id} run ${run.id} — deploy never started`);
      try { fs.appendFileSync(logPath, `
HARNESS_DEPLOY_LAUNCH_EXIT=${code}
`); } catch (e2) {}
      clearPendingDeploy();
      schedulerManager.updateRun(schedule.id, run.id, { deploy: { status: 'failed', finishedAt: new Date().toISOString(), exitCode: code } });
    });
    // Watchdog replacing the stderr capture we gave up: a healthy deploy writes to deploy.log
    // within seconds. If 60s later the file is still empty AND this run still owns the pending
    // marker, pwsh never really ran — record that instead of leaving the marker stuck. (On a
    // successful deploy this server is long gone before the timer fires.)
    const watchdog = setTimeout(() => {
      let size = -1;
      try { size = fs.statSync(logPath).size; } catch (e2) {}
      if (size > 0) return;
      const marker = readPendingDeploy();
      if (!marker || marker.runId !== run.id) return;
      console.error(`[Deploy] watchdog: deploy.log still empty after 60s for ${schedule.id} run ${run.id} — treating as failed`);
      clearPendingDeploy();
      schedulerManager.updateRun(schedule.id, run.id, { deploy: { status: 'failed', finishedAt: new Date().toISOString(), error: 'deploy.log empty after 60s — pwsh never started' } });
    }, 60000);
    if (watchdog.unref) watchdog.unref();
    child.unref();
  } catch (e) {
    console.error('[Deploy] spawn error:', e.message);
    clearPendingDeploy();
    schedulerManager.updateRun(schedule.id, run.id, { deploy: { status: 'failed', finishedAt: new Date().toISOString(), error: e.message } });
  }
}

// Z4: boot-time reconciliation. Called once at startup (alongside flushPendingDeliveries).
// HONEST LIMITATION: if the deploy FAILED and rolled back, the process that comes back up is the
// OLD release — which doesn't have this function. The marker is left on disk, unrecovered, until
// some FUTURE boot of a server that DOES carry this code reconciles it (and Deploy_Harness.ps1's
// own console output + `.releases` history remain queryable in the meantime). This is the ceiling
// of what "the replaced process guarantees its own outcome gets recorded" can promise — don't
// pretend this path is seamless.
function reconcilePendingDeploy() {
  const marker = readPendingDeploy();
  if (!marker) return;
  const { scheduleId, runId, startedAt, logPath } = marker;
  let status = 'unknown';
  let exitCode = null;
  try {
    const log = fs.readFileSync(logPath, 'utf8');
    const m = log.match(/HARNESS_DEPLOY_EXIT=(-?\d+)\s*$/m);
    if (m) { exitCode = parseInt(m[1], 10); status = exitCode === 0 ? 'success' : 'failed'; }
  } catch (e) { /* log missing → stays 'unknown' */ }
  // Z4-6: a marker over 20 minutes old with no resolvable exit code is judged 'unknown' outright
  // (already the default) — the age check exists so this doesn't wait forever on a wedged deploy.
  const finishedAt = new Date().toISOString();
  schedulerManager.updateRun(scheduleId, runId, { deploy: { status, startedAt, finishedAt, exitCode, logPath } });
  const sched = schedulerManager.getSchedule(scheduleId);
  const list  = schedulerManager.loadSchedules();
  const idx   = list.findIndex(s => s.id === scheduleId);
  if (idx >= 0) {
    list[idx].lastDeployStatus = status;
    list[idx].lastDeployAt     = finishedAt;
    schedulerManager.saveSchedules(list);
  }
  // SCHED-DEPLOY-NEXT (§4.8): only a SUCCESS deploy continues to postRun.nextAfterDeploy. Re-read
  // the schedules fresh (the marker may be minutes old). failed/unknown never continue — and a
  // rolled-back OLD release doesn't carry this code at all, which is the correct outcome too.
  let continued = null;
  try {
    const d = deployNext.decideNextAfterDeploy({ status, scheduleId, schedules: schedulerManager.loadSchedules() });
    if (d.next) {
      const r = schedulerManager.triggerNow(d.next.id); // no origin — same as chainNext (broadcast notices)
      continued = { id: d.next.id, name: d.next.name, ok: !!(r && r.ok), error: r && !r.ok ? r.error : null };
      console.log(`[Deploy] next-after-deploy: ${scheduleId} → ${d.next.id} (${d.next.name}) ${continued.ok ? 'triggered' : 'NOT triggered: ' + continued.error}`);
    } else if (d.reason !== 'not-set') {
      console.log(`[Deploy] next-after-deploy skipped for ${scheduleId}: ${d.reason}`);
    }
  } catch (e) { console.error('[Deploy] next-after-deploy error:', e.message); }
  if (continued) {
    schedulerManager.updateRun(scheduleId, runId, { deploy: { status, startedAt, finishedAt, exitCode, logPath, nextAfterDeploy: continued } });
  }
  if (sched) {
    const sinks = (sched.delivery && sched.delivery.length) ? sched.delivery : ['web', 'telegram'];
    const summary = status === 'success'
      ? (continued
          ? (continued.ok
              ? `⬆ ${sched.name} 佈署完成，已上線。部署完成，已接續「${continued.name}」。`
              : `⬆ ${sched.name} 佈署完成，已上線。⚠ 接續「${continued.name}」未開跑（${continued.error}）。`)
          : `⬆ ${sched.name} 佈署完成，已上線。`)
      : status === 'failed'
        ? `⚠ ${sched.name} 佈署失敗，已自動回滾。log 見 ${logPath}`
        : `⚠ ${sched.name} 佈署結果未知（逾時或找不到記錄）。log 見 ${logPath}`;
    schedulerManager.sinkManager.deliver(sinks, {
      id: 'notif_deploy_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      type: 'deploy_complete', scheduleId, scheduleName: sched.name, runId, status, summary,
      createdAt: finishedAt,
    });
  }
  clearPendingDeploy();
  console.log(`[Deploy] reconciled pending deploy for ${scheduleId} (run ${runId}) → ${status}`);
}

// CBG-3/CBG-4 (SPEC-chat-background-task.md §3.2): when a chatTask schedule's run reaches a
// terminal state (success/failed/blocked/partial/aborted — NOT limited-waiting, which isn't done
// yet), append the result as a new assistant message to the ORIGINATING chat session
// (schedule.origin.sessionId) — not the scratch sched_<runId> session fireScheduledJob used to run
// the CLI turn itself. Telegram notification needs no extra code: schedule.delivery defaults to
// ['web','telegram'] and the existing sinkManager.deliver() call already fires it for every
// schedule, chatTask or not (D4/CBG-4: reuse the existing channel, don't build a second one).
function deliverChatTaskResult(schedule, run, ctx, status, summaryText, elapsedMs) {
  // CBGO-4 (SPEC-chat-background-task.md §3.6 決策③): the judgment is now "has a chat origin",
  // NOT "chatTask:true". A schedule built in-chat but left on the schedule list (chatTask stays
  // false — 決策①) must still report back here. `chatTask` from now on only decides whether
  // GET /api/schedules filters it out of the list — nothing about completion routing.
  if (!schedule.origin || schedule.origin.kind !== 'chat' || !schedule.origin.sessionId) return;
  const sessionId = schedule.origin.sessionId;
  const wsRoot = schedule.origin.workspace || schedule.workspace || WORKSPACE_ROOT;
  const chatHistoryDir = path.join(wsRoot, '.harness', 'runtime', 'chat_history');
  const content = (ctx && ctx.result) ? ctx.result : (summaryText || '（背景任務未產生文字回覆）');
  const assistantMsg = {
    role: 'assistant',
    content,
    ts: new Date().toISOString(),   // TS-1：背景任務回寫的訊息同樣帶時間戳
    meta: { bgTaskId: schedule.id, status, elapsedMs, origin: 'background', provider: ctx && ctx.provider, model: ctx && ctx.modelArg },
    trace: (ctx && ctx.finalTrace && ctx.finalTrace.length) ? ctx.finalTrace : undefined,
  };
  Promise.resolve(appendMessageToChatSession(sessionId, chatHistoryDir, assistantMsg))
    .then(ok => {
      if (ok) broadcastChatTaskChange({ reason: 'chat-task-finished', sessionId, workspace: wsRoot, scheduleId: schedule.id });
      else console.error(`[ChatBG] deliverChatTaskResult: session ${sessionId} missing, result not delivered to chat (schedule ${schedule.id})`);
    })
    .catch(e => console.error('[ChatBG] deliverChatTaskResult append failed:', e.message));
}

// SCH-LONG: hard runtime cap for one CLI run. Chat/Telegram keep the 60-min default; scheduled jobs
// set ctx.maxRuntimeMs from their guardrails (never below 60 min — legacy schedules store 300000,
// which was never enforced and must not suddenly start killing runs at 5 min).
const CHAT_DEFAULT_ABS_TIMEOUT_MS = 3600000;
const SCHED_MAX_RUNTIME_CAP_MS = 24 * 3600000;
function chatAbsTimeoutMs(ctx) {
  const v = ctx && Number(ctx.maxRuntimeMs);
  return v > 0 ? v : CHAT_DEFAULT_ABS_TIMEOUT_MS;
}

// ── Scheduled job runner ──────────────────────────────────────────────────
// Fires a schedule's task as a detached job (no real HTTP request/response).
// Called by schedulerManager's tick loop via setFireJob.
function fireScheduledJob(schedule, run) {
  const { provider, modelArg } = parseChatModel(schedule.model || 'claude::sonnet');
  const wsRoot = schedule.workspace || WORKSPACE_ROOT;
  const wctx = {
    root: wsRoot,
    chatHistoryDir: path.join(wsRoot, '.harness', 'runtime', 'chat_history'),
    knowledgeDir:   path.join(wsRoot, '.harness', 'knowledge'),
    commandsDir:    path.join(wsRoot, '.harness', 'commands'),
  };
  const jobId     = 'sched_job_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const sessionId = 'sched_' + run.id;
  // Fake response: scheduled jobs have no HTTP caller; detached=true prevents respondChat from
  // trying to write to it. The onComplete hook below handles result persistence instead.
  const fakeRes = { on: () => {} };
  // Expand a prompt-type skill (e.g. "/doc-new <args>") into its full body, mirroring the /api/chat
  // slash-command path. Without this, a scheduled skill run only gets the command INDEX + the raw
  // "/skill args" line, forcing the model to go read the skill file itself (fragile). Non-skill
  // prompts and unknown/builtin slashes fall through unchanged.
  let scheduledPrompt = run.resolvedPrompt;
  try {
    const c = detectCommand(scheduledPrompt);
    if (c) {
      const def = loadCommands(wctx.commandsDir).find(d => d.name === c.name);
      if (def && def.type === 'prompt') {
        let body = def.body;
        if (def.extends) {
          const base = loadCommands(wctx.commandsDir).find(d => d.name === def.extends);
          if (base) body = base.body + '\n\n--- 以上為繼承的通則；以下為本技能的特化 ---\n\n' + body;
        }
        scheduledPrompt = body.replace(/\{\{\s*args\s*\}\}/g, c.rest);
      }
    }
  } catch (e) { /* expansion best-effort — fall back to the raw resolvedPrompt */ }
  // SCHED-DEPLOY Z8: deploying is the SYSTEM's job (postRun.deploy), never the model's. Prompts
  // written before that existed (and any new one that copies them) still say "跑 Deploy_Harness.ps1
  // 晉升" as their last step — the model obeys, the deploy restarts :3400, and THIS server dies
  // before finishRun() can write, so a run that actually completed gets reconciled to 'interrupted'
  // (§WB1, §Z, §WB4 all hit this). Appended last and stated as overriding, so it wins over whatever
  // the stored prompt says without having to rewrite 43 existing prompts across two workspaces.
  scheduledPrompt += deployPolicyNote(schedule);
  // H4: append value-assessment instruction so the agent judges noteworthy insights at run end
  scheduledPrompt += '\n\n---\n[系統指令：任務完成後，在回覆**最末尾**加上以下 JSON 價值判定（必填，勿省略）：\n<memory-candidate>\n{"noteworthy":false}\n</memory-candidate>\n若本次執行有值得長期記住的洞見（踩過的雷、重要決策依據、系統規律），改為：\n<memory-candidate>\n{"noteworthy":true,"insight":"一兩句精煉洞見","bucket":"MEMORY|USER|AGENT|PERSONA"}\n</memory-candidate>\nbucket 選擇：MEMORY=專案事實教訓、USER=指揮官偏好、AGENT=Hana 行為、PERSONA=角色特化。此標籤由系統自動剝除、不影響正式輸出。]';
  // NOTIFY-SUM: let each schedule's prompt decide what one-line result gets pushed to Telegram/web,
  // instead of the system's fixed "執行完成，產出已儲存。" (e.g. FTP schedule: "沒有新檔案" vs
  // "新下載了 a.csv, b.csv"). Same append-then-strip pattern as <memory-candidate>/<run-outcome>.
  scheduledPrompt += '\n\n---\n[系統指令：任務完成後，在回覆最末尾（value 判定之前或之後皆可）加上以下標記，一句話寫出「要推播給指揮官看的這次執行結果重點」（例如：沒有新檔案／新下載了 a.csv, b.csv／已寄出 3 封草稿）：\n<notify-summary>一句話重點</notify-summary>\n若沒有值得特別回報的重點，可省略此標記，系統會使用預設摘要。此標籤由系統自動剝除、不影響正式輸出，也不會出現在存檔的 transcript 裡。]';
  const messages = [{ role: 'user', content: scheduledPrompt }];
  const contextFilePath = writeContextFile(sessionId, [], wctx.chatHistoryDir);
  const ctx = {
    req:            {},
    res:            fakeRes,
    messages,
    activeSessionId: sessionId,
    modelArg,
    provider,
    startT:         Date.now(),
    jobId,
    wctx,
    status:         'running',
    detached:       true, // never write to fakeRes
    // H1: tag scheduled sessions so they can be separated from human conversations.
    origin:   'schedule',
    schedInfo: { scheduleId: schedule.id, scheduleName: schedule.name, runId: run.id, trigger: run.trigger || 'auto' },
    maxRuntimeMs: Math.min(SCHED_MAX_RUNTIME_CAP_MS, Math.max(CHAT_DEFAULT_ABS_TIMEOUT_MS, Number(schedule.guardrails && schedule.guardrails.maxRuntimeMs) || 0)),
    onComplete: (ctx, meta) => {
      // Part C: rate-limit interruption → mark limited-waiting and schedule resume.
      // SCH-LONG: hitting the runtime cap (reason 'timeout') takes the same resumable path — it
      // continues ~1 min later from the saved progress instead of being recorded as a failure.
      const isTimeoutCut = !!(meta && meta.interrupted && meta.reason === 'timeout' && !ctx.aborted);
      if (isTimeoutCut && !meta.resetAt) meta.resetAt = new Date(Date.now() + 60000).toISOString();
      if (meta && meta.interrupted && (meta.reason === 'limit' || isTimeoutCut)) {
        const partial = (ctx.result || '').slice(0, 8000);
        const resumeAt = meta.resetAt ? new Date(meta.resetAt).toLocaleString('zh-TW', { hour12: false }) : '稍後';
        const sinks = (schedule.delivery && schedule.delivery.length) ? schedule.delivery : ['web', 'telegram'];
        schedulerManager.updateRun(schedule.id, run.id, {
          status:      'limited-waiting',
          finishedAt:  new Date().toISOString(),
          interrupted: { reason: isTimeoutCut ? 'timeout' : 'limit', resetAt: meta.resetAt || null, partial },
          usage:       { runtimeMs: ctx.elapsedMs || 0 },
          // B4: persist delivery intent atomically with status → survives a restart before sending.
          // TGC10-03: carry the run's manual-trigger origin (null for auto) through to delivery.
          delivery:    { sinks, status: 'limited-waiting', summary: (isTimeoutCut ? '達到執行時間上限，將於 ' : '達到 API 限額，將於 ') + resumeAt + ' 自動續跑。', scheduleName: schedule.name, deliveredSinks: [], origin: run.origin || null },
        });
        if (partial) schedulerManager.saveArtifact(schedule.id, run.id, 'transcript', partial);
        const queued = schedulerManager.scheduleResume(schedule, run, meta.resetAt, partial, isTimeoutCut ? 'timeout' : 'limit');
        console.log(`[Scheduler] run ${run.id} limited-waiting — resume ${queued ? 'queued at ' + meta.resetAt : 'maxResumes reached'}`);
        schedulerManager.recordRunOutcome(schedule.id, 'limited-waiting');
        schedulerManager.flushRunDelivery(schedule.id, run.id);
        return;
      }
      // SCH-STOP: 指揮官按了停止鍵中止這顆排程 job。ctx.aborted 由 abortJob() 設定；
      // claude/gemini 執行路徑收到中止都會把 meta.reason 標成 'aborted'。優先於下面泛用的
      // isFailed 判定，避免被誤記成 failed（進而推高熔斷計數、被誤判需要重試）。
      // 語意＝叫停不是還原：不記錄 candidate/outcome，直接收尾並 return——絕不落到 chainNext / postRun.deploy。
      if (ctx.aborted || (meta && meta.interrupted && meta.reason === 'aborted')) {
        const sinks = (schedule.delivery && schedule.delivery.length) ? schedule.delivery : ['web', 'telegram'];
        schedulerManager.updateRun(schedule.id, run.id, {
          status:      'aborted',
          finishedAt:  new Date().toISOString(),
          usage:       { runtimeMs: ctx.elapsedMs || 0 },
          delivery:    { sinks, status: 'aborted', summary: '🛑 已由指揮官中止（已產生的變更不會自動還原）', scheduleName: schedule.name, deliveredSinks: [], origin: run.origin || null },
        });
        if (ctx.result) schedulerManager.saveArtifact(schedule.id, run.id, 'transcript', ctx.result);
        schedulerManager.recordRunOutcome(schedule.id, 'aborted');
        schedulerManager.flushRunDelivery(schedule.id, run.id);
        console.log(`[Scheduler] run ${run.id} aborted by commander`);
        deliverChatTaskResult(schedule, run, ctx, 'aborted', '🛑 已由指揮官中止（已產生的變更不會自動還原）', ctx.elapsedMs || 0);
        return;
      }
      // H4: strip <memory-candidate> block from result before isFailed check and artifact save
      let candidateParsed = null;
      if (ctx.result) {
        const candMatch = ctx.result.match(/<memory-candidate>([\s\S]*?)<\/memory-candidate>/);
        if (candMatch) {
          ctx.result = ctx.result.replace(/<memory-candidate>[\s\S]*?<\/memory-candidate>\s*$/, '').trimEnd();
          try { candidateParsed = JSON.parse(candMatch[1].trim()); } catch (_) {}
        }
      }
      // SSTAT-01: strip <run-outcome status="…" reason="…" /> — agent self-marks
      // "ran clean but deliberately did nothing" (e.g. stopped on a pre-flight guardrail).
      // Same pattern as <memory-candidate>: parsed here, removed from the saved transcript.
      let outcomeMark = null;
      if (ctx.result) {
        const outMatch = ctx.result.match(/<run-outcome\b[^>]*\/>/);
        if (outMatch) {
          ctx.result = ctx.result.split(outMatch[0]).join('').trimEnd();
          const st = (outMatch[0].match(/status\s*=\s*"([^"]*)"/) || [])[1] || '';
          const rs = (outMatch[0].match(/reason\s*=\s*"([^"]*)"/) || [])[1] || '';
          if (st) outcomeMark = { status: st.trim(), reason: rs.trim() };
        }
      }
      // NOTIFY-SUM: strip <notify-summary>…</notify-summary> — agent's own one-line takeaway for
      // the delivery notification, letting the schedule's prompt decide what gets reported
      // (e.g. "沒有新檔案" vs "新下載了 a.csv, b.csv"). Same strip pattern as memory-candidate/run-outcome.
      let notifySummary = null;
      if (ctx.result) {
        const sumMatch = ctx.result.match(/<notify-summary>([\s\S]*?)<\/notify-summary>/);
        if (sumMatch) {
          ctx.result = ctx.result.replace(/<notify-summary>[\s\S]*?<\/notify-summary>\s*/, '').trimEnd();
          const t = sumMatch[1].trim();
          if (t) notifySummary = t;
        }
      }
      const isFailed = !ctx.result || ctx.result.startsWith('❌');
      let   status   = isFailed ? 'failed' : 'success';
      // SSTAT-01: an agent-declared `blocked` overrides the computed success — a clean run that
      // did nothing is NOT success. A real failure (❌ / no output) still wins over the mark.
      let   outcomeReason = null;
      if (outcomeMark && outcomeMark.status === 'blocked' && !isFailed) {
        status        = 'blocked';
        outcomeReason = outcomeMark.reason || null;
      } else if (outcomeMark && outcomeMark.status === 'partial' && !isFailed) {
        // SSTAT-P: agent shipped real changes but flagged something for the commander to
        // confirm. Distinct from `blocked` (no work done) — this is "done, but check X".
        status        = 'partial';
        outcomeReason = outcomeMark.reason || null;
      }
      const deliverSummary = isFailed
        ? '執行失敗' + (ctx.result ? '：' + ctx.result.slice(0, 80) : '')
        : status === 'blocked'
          ? '⚠ 未動工：' + (outcomeReason || '依前置護欄停止、待你決定')
          : status === 'partial'
            ? '✅ 完成·待確認：' + (outcomeReason || '已完成，有事項待你確認')
            // NOTIFY-SUM: agent-supplied one-liner wins over the fixed default when present.
            : (notifySummary || '執行完成，產出已儲存。');
      const sinks = (schedule.delivery && schedule.delivery.length) ? schedule.delivery : ['web', 'telegram'];
      const runPatch = {
        status,
        finishedAt: new Date().toISOString(),
        usage:      { runtimeMs: ctx.elapsedMs || 0 },
        error:      isFailed ? (ctx.result || 'unknown error').slice(0, 500) : null,
        outcomeReason,
        // B4: persist delivery intent atomically with status, so an interrupted send is re-flushed on boot.
        // TGC10-03: carry the run's manual-trigger origin (null for auto) through to delivery.
        delivery:   { sinks, status, summary: deliverSummary, scheduleName: schedule.name, deliveredSinks: [], origin: run.origin || null },
        valueAssessed: true,
      };
      // H4: save candidate sidecar if noteworthy
      if (!isFailed && candidateParsed && candidateParsed.noteworthy) {
        runPatch.hasCandidate = true;
        schedulerManager.saveMemoryCandidate(schedule.id, run.id, Object.assign({}, candidateParsed, {
          runId: run.id, scheduleId: schedule.id, scheduleName: schedule.name,
          createdAt: new Date().toISOString(), reviewed: false, accepted: null,
        }));
      }
      schedulerManager.updateRun(schedule.id, run.id, runPatch);
      if (ctx.result) {
        schedulerManager.saveArtifact(schedule.id, run.id, 'transcript', ctx.result);
      }
      schedulerManager.recordRunOutcome(schedule.id, status);
      schedulerManager.flushRunDelivery(schedule.id, run.id);
      console.log(`[Scheduler] run ${run.id} finished — status=${status}`);
      deliverChatTaskResult(schedule, run, ctx, status, deliverSummary, ctx.elapsedMs || 0);
      // SCHED-CHAIN: on a genuine success, auto-trigger the next schedule in the chain.
      // Only real 'success' chains — failed / blocked / limited-waiting / partial deliberately do
      // NOT, so a broken Phase A never silently kicks off Phase B, and a `partial` run (done but
      // something needs the commander's sign-off) never auto-chains or auto-deploys either.
      // Reuses the existing manual trigger path (triggerNow ignores `enabled`, guards against
      // double-firing a running one).
      // SCHC-1: `schedule` here is the closure captured when the job STARTED — if the commander
      // edits/clears chainNext or postRun while the job is running (the exact bug they hit: a
      // chain already mid-flight had its chainNext cleared, but the stale closure still fired the
      // next hop), that edit must win. Re-read from disk right before acting, mirroring Z5-3's
      // "recheck at the moment of the act, not at onComplete-time" pattern below.
      const fresh = schedulerManager.getSchedule(schedule.id);
      if (!fresh) {
        // SCHC-2: schedule was deleted while this run was in flight — neither chain nor deploy.
        console.log(`[Scheduler] ${schedule.id} no longer exists at completion — skipping chain/deploy`);
      } else if (status === 'success' && fresh.chainNext && fresh.chainNext !== schedule.id) {
        const chained = schedulerManager.triggerNow(fresh.chainNext);
        console.log(`[Scheduler] chainNext ${fresh.chainNext} → ${chained ? JSON.stringify(chained) : 'not found'}`);
      } else if (status === 'success' && !fresh.chainNext && fresh.postRun && fresh.postRun.deploy === true) {
        // SCHED-DEPLOY Z2: mutually exclusive with chaining above — only a chain-tail schedule
        // (no chainNext) that opted into postRun.deploy gets deployed by the server.
        triggerScheduledDeploy(fresh, run).catch(e => console.error('[Deploy] triggerScheduledDeploy error:', e.message));
      }
    },
  };
  ctx.fullPrompt = buildChatPrompt(messages, contextFilePath, wctx, null, provider);
  jobs.set(jobId, ctx);
  schedulerManager.updateRun(schedule.id, run.id, { jobId });

  if (provider === 'gemini') chatViaGemini(ctx);
  else if (provider === 'codex') chatViaCodex(ctx);
  else if (provider === 'grok') chatViaGrok(ctx);
  else chatViaClaude(ctx);
}

// Wire the scheduler's fireJob callback now that the function is defined.
schedulerManager.setFireJob(fireScheduledJob);

// ── KD: 知識精華收斂（Knowledge Distill）— spec: specs/SPEC-knowledge-distill.md ──────────
// KD1：提案產生。技能只產 proposal.json（一個字都不碰記憶檔）；真正寫入是 KD4 的 apply，
// 且一律走既有 applyMemoryOps。工作區隔離照 SPEC-scheduler 鐵則：一律 resolveWorkspace(req)
// + path.resolve() 正規化，提案檔只落在該工作區自己的 .harness/runtime/distill/ 底下。
function distillDir(wctx)          { return path.join(wctx.root, '.harness', 'runtime', 'distill'); }
function distillProposalPath(wctx) { return path.join(distillDir(wctx), 'proposal.json'); }
function readDistillProposal(wctx) {
  try {
    const p = distillProposalPath(wctx);
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) { return null; }
}
// KD3: 指揮官送出備註時，server 端把備註寫進該列 thread 並轉成 commented——這一步不需要模型，
// 純粹是狀態轉換，跟 KD3-2「Hana 重新思考」是分開的兩件事（那是 fireDistillJob 之後的事）。
function writeDistillProposal(wctx, proposal) {
  const p = distillProposalPath(wctx);
  try { fs.mkdirSync(path.dirname(p), { recursive: true }); } catch (e) {}
  fs.writeFileSync(p, JSON.stringify(proposal, null, 2), 'utf8');
}
// One in-flight distill job per workspace, keyed by the SAME normalised root the scheduler uses
// (so D:\x and d:/x are one workspace, not two). Holds only bookkeeping — the real work is a normal
// entry in `jobs`, so abort / zombie-detection / restart handling all come for free.
const distillJobs = new Map();  // normalisedRoot -> { jobId, mode, model, rowIds, startedAt, status, error, summary }
function distillKey(root) { try { return path.resolve(String(root || '')).toLowerCase(); } catch (e) { return ''; } }
function getDistillJob(wctx) {
  const j = distillJobs.get(distillKey(wctx.root));
  if (!j) return null;
  // A job whose underlying CLI died without its onComplete firing must not pin the workspace
  // forever (the same zombie problem jobIsRunning() solves for chat turns).
  if (j.status === 'running') {
    const live = jobs.get(j.jobId);
    if (!live || !jobIsRunning(live)) return Object.assign({}, j, { status: 'unknown' });
  }
  return j;
}
// 3.3 完整性檢查（防漏）：拿當下的候選清單比對提案的 candidateLedger——沒被登進任何列的候選就是
// 漏登，前端據此顯示警告並鎖住套用鈕。回傳的是「檢查結果」而非直接改提案（提案是模型的產出，
// server 不代改）。
function checkDistillCompleteness(wctx, proposal) {
  const result = { complete: true, unregistered: [], deferred: [], danglingRowIds: [], candidateCount: 0, ledgerCount: 0 };
  if (!proposal) return result;
  let candidates = [];
  try { candidates = schedulerManager.collectCandidates(wctx.root) || []; } catch (e) { candidates = []; }
  const ledger = Array.isArray(proposal.candidateLedger) ? proposal.candidateLedger : [];
  const rowIdSet = new Set((Array.isArray(proposal.rows) ? proposal.rows : []).map(r => String(r && r.id)));
  const keyOf = (sid, rid) => String(sid) + '::' + String(rid);
  const genAt = proposal.generatedAt ? String(proposal.generatedAt) : null;
  result.candidateCount = candidates.length;
  result.ledgerCount = ledger.length;
  for (const c of candidates) {
    const entry = ledger.find(e => keyOf(e && e.scheduleId, e && e.runId) === keyOf(c.scheduleId, c.runId));
    // Registered but with an EMPTY rowIds counts as unregistered too: a candidate that maps to no
    // row can never satisfy 3.3's "all derived rows decided" rule, so it would silently stick on
    // the pending list forever.
    if (!entry || !Array.isArray(entry.rowIds) || entry.rowIds.length === 0) {
      const miss = {
        scheduleId: c.scheduleId, runId: c.runId, scheduleName: c.scheduleName,
        startedAt: c.startedAt || null,
        insight: (c.candidate && c.candidate.insight) || '',
        reason: entry ? 'rowIds 為空' : '未登進 candidateLedger',
      };
      // 候選比提案「晚出生」（排程在彙整跑完之後才產生心得）不是提案缺漏——這一定會發生，
      // 且無論怎麼重跑都可能再發生一次。把它歸為 deferred：只提示「留到下一輪」，不鎖住套用。
      if (genAt && c.startedAt && String(c.startedAt) > genAt) result.deferred.push(miss);
      else result.unregistered.push(miss);
    }
  }
  for (const e of ledger) {
    for (const rid of (Array.isArray(e.rowIds) ? e.rowIds : [])) {
      if (!rowIdSet.has(String(rid))) result.danglingRowIds.push({ scheduleId: e.scheduleId, runId: e.runId, rowId: rid });
    }
  }
  // Ledger entries for candidates that are no longer pending (already reviewed elsewhere) are NOT
  // an error — the single-candidate 採用/丟棄 path still exists (spec 8) and may have cleared one.
  result.complete = result.unregistered.length === 0 && result.danglingRowIds.length === 0;
  return result;
}

// KD5-2: 一次全新彙整（非 rethink）成功產出提案後，推一則 Telegram 輕推。只讀「本工作區自己」的
// proposal.json（distillProposalPath 本來就落在 wctx.root 底下，不會跨工作區），沿用既有 sink
// （schedulerManager.sinkManager.deliverOne('telegram', ...)）而非另造管道——同 SN4 note_reminder
// 的用法：不做 chat-context 過濾、只在訊息內容標明是哪個工作區（單一指揮官帳號下等效於隔離）。
function notifyDistillReady(wctx) {
  const proposal = readDistillProposal(wctx);
  if (!proposal || !Array.isArray(proposal.rows) || proposal.rows.length === 0) return;
  const pending  = proposal.rows.filter(r => r && r.status === 'pending').length;
  const disputed = proposal.rows.filter(r => r && r.status === 'disputed').length;
  if (pending === 0 && disputed === 0) return; // 沒有需要指揮官看的東西，不推空訊息
  const wsLabel = path.basename(wctx.root || WORKSPACE_ROOT) || (wctx.root || WORKSPACE_ROOT);
  schedulerManager.sinkManager.deliverOne('telegram', {
    kind: 'distill_ready',
    workspaceLabel: wsLabel,
    pendingCount: pending,
    disputedCount: disputed,
  }).catch(e => console.error('[Distill] telegram push failed:', e.message));
}
// Kick the /knowledge-distill skill as a DETACHED job, mirroring fireScheduledJob's shape (same
// jobs map, same buildChatPrompt shell, same provider routing) — deliberately NOT a second agent
// pipeline. `mode` is 'run' (full distill) or 'rethink' (KD3: only the commented rows).
function fireDistillJob(wctx, modelValue, mode, rowIds) {
  const key = distillKey(wctx.root);
  const existing = getDistillJob(wctx);
  if (existing && existing.status === 'running') return { ok: false, error: '本工作區已有彙整在跑', jobId: existing.jobId };

  const { provider, modelArg } = parseChatModel(modelValue || 'claude::opus');
  const jobId     = 'distill_job_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  const sessionId = 'distill_' + Date.now();
  const proposalPath = distillProposalPath(wctx);
  try { fs.mkdirSync(distillDir(wctx), { recursive: true }); } catch (e) {}

  const args = [
    'mode:' + (mode === 'rethink' ? 'rethink' : 'run'),
    '工作區（workspace，絕對路徑）：' + wctx.root,
    '提案檔（proposalPath）：' + proposalPath,
    '專案 knowledge 目錄：' + wctx.knowledgeDir,
    '全域 knowledge 目錄（globalKnowledgeDir）：' + GLOBAL_KNOWLEDGE_DIR,
    'baseUrl：http://127.0.0.1:' + PORT,
    '本次模型（寫進 proposal.model）：' + (modelValue || 'claude::opus'),
    mode === 'rethink' ? ('要重新思考的列（rowIds）：' + (Array.isArray(rowIds) ? rowIds.join(', ') : '')) : '',
  ].filter(Boolean).join('\n');

  // Expand the skill body ourselves (the same reason fireScheduledJob does): a detached job never
  // passes through the /api/chat slash-command path, so without this the model would only see the
  // bare slash line and would have to go find the skill file itself.
  let prompt = '/knowledge-distill\n' + args;
  try {
    const def = loadCommands(wctx.commandsDir).find(d => d.name === 'knowledge-distill');
    if (def && def.type === 'prompt') {
      let body = def.body;
      if (def.extends) {
        const base = loadCommands(wctx.commandsDir).find(d => d.name === def.extends);
        if (base) body = base.body + '\n\n--- 以上為繼承的通則；以下為本技能的特化 ---\n\n' + body;
      }
      prompt = body.includes('{{args}}') ? body.replace(/\{\{\s*args\s*\}\}/g, args) : (body + '\n\n---\n本次參數：\n' + args);
    }
  } catch (e) { /* best-effort: fall back to the bare slash line */ }

  const messages = [{ role: 'user', content: prompt }];
  const contextFilePath = writeContextFile(sessionId, [], wctx.chatHistoryDir);
  const ctx = {
    req: {}, res: { on: () => {} },
    messages, activeSessionId: sessionId,
    modelArg, provider, startT: Date.now(), jobId,
    wctx: snapshotWctx(wctx),
    status: 'running',
    detached: true,
    origin: 'distill',
    onComplete: (c, meta) => {
      const rec = distillJobs.get(key);
      if (!rec || rec.jobId !== jobId) return;
      const interrupted = !!(meta && meta.interrupted);
      rec.status = interrupted ? 'interrupted' : (c.aborted ? 'aborted' : 'done');
      rec.finishedAt = new Date().toISOString();
      rec.elapsedMs = c.elapsedMs || (Date.now() - c.startT);
      rec.summary = (c.result || '').slice(0, 2000);
      if (interrupted) rec.error = (meta.reason === 'limit') ? '達到 API 限額，未完成' : '執行中斷';
      console.log('[Distill] job ' + jobId + ' (' + mode + ') -> ' + rec.status);
      // KD5-2: Telegram 輕推——只在「全新彙整」（非 rethink）成功產出提案時推一次，且只算「這個
      // 工作區自己」的 proposal.json（沿用 note_reminder 的 sink 用法：broadcast + workspaceLabel，
      // 不做 chat-context 過濾——單一指揮官帳號下等效，隔離的重點是「數字只算本工作區」）。
      if (rec.status === 'done' && (rec.mode || mode) !== 'rethink') {
        try { notifyDistillReady(wctx); } catch (e) { console.error('[Distill] notify failed:', e.message); }
      }
    },
  };
  ctx.fullPrompt = buildChatPrompt(messages, contextFilePath, wctx, null, provider);
  jobs.set(jobId, ctx);
  distillJobs.set(key, {
    jobId, mode: mode === 'rethink' ? 'rethink' : 'run', model: modelValue || 'claude::opus',
    rowIds: Array.isArray(rowIds) ? rowIds : null,
    startedAt: new Date().toISOString(), status: 'running', workspace: wctx.root,
  });

  if (provider === 'gemini') chatViaGemini(ctx);
  else if (provider === 'codex') chatViaCodex(ctx);
  else if (provider === 'grok') chatViaGrok(ctx);
  else chatViaClaude(ctx);
  return { ok: true, jobId };
}


// Register built-in web sink: persists notifications to notifications.json for portal UI.
// Telegram (§C) wires in as a second sink: schedulerManager.sinkManager.register('telegram', fn)
schedulerManager.sinkManager.register('web', function(payload) {
  schedulerManager.saveNotification(payload);
});

// ── H6/H5: Daily housekeeping + weekly candidate summary ─────────────────────
// Called on every scheduler tick (guarded: only runs once per day for daily tasks, once per week
// for the weekly summary push).

function _runWeeklySummaryCheck(state) {
  const sevenDaysMs = 7 * 24 * 3600 * 1000;
  if (state.lastWeeklySummaryAt && Date.now() - new Date(state.lastWeeklySummaryAt).getTime() < sevenDaysMs) return;
  const allCandidates = schedulerManager.collectCandidates(null); // null = across all workspaces
  if (allCandidates.length > 0) {
    schedulerManager.sinkManager.deliverOne('telegram', {
      id:         'weekly_review_' + Date.now(),
      type:       'weekly_review',
      summary:    `本週有 ${allCandidates.length} 條排程精華待審，請至 portal → 排程面板查看。`,
      count:      allCandidates.length,
      createdAt:  new Date().toISOString(),
    });
    console.log(`[Scheduler] H5 weekly summary: ${allCandidates.length} unreviewed candidate(s) — Telegram notified`);
  }
  state.lastWeeklySummaryAt = new Date().toISOString();
}

function runDailyHousekeeping() {
  const state = schedulerManager.getHousekeepingState();
  const today = new Date().toISOString().slice(0, 10);
  if (state.lastDailyHousekeepingDate === today) return; // already done today

  // H6: transcript cleanup (retention: 30 days OR most recent 20, whichever is wider)
  const targets = schedulerManager.collectHousekeepingTargets(30, 20);
  let cleaned = 0;
  for (const t of targets) {
    const wsRoot = t.workspace || WORKSPACE_ROOT;
    const chatDir = path.join(wsRoot, '.harness', 'runtime', 'chat_history');
    const chatFile = path.join(chatDir, 'chat_sched_' + t.runId + '.json');
    try { if (fs.existsSync(chatFile)) fs.unlinkSync(chatFile); } catch (e) {}
    chatIndex.syncRemove(chatDir, 'sched_' + t.runId);   // IDX-CHAT
    // Delete transcript artifacts; keep candidate.json and other non-transcript kinds
    const runDir = path.join(schedulerManager.runsDir, t.scheduleId, t.runId);
    const run = schedulerManager.getRun(t.scheduleId, t.runId);
    const keptIds = [];
    if (run && run.artifactIds && fs.existsSync(runDir)) {
      for (const artId of run.artifactIds) {
        const artPath = path.join(runDir, artId + '.json');
        try {
          const art = JSON.parse(fs.readFileSync(artPath, 'utf8'));
          if (art.kind === 'transcript') { fs.unlinkSync(artPath); }
          else { keptIds.push(artId); }
        } catch (e) { keptIds.push(artId); }
      }
    }
    schedulerManager.updateRun(t.scheduleId, t.runId, { transcriptCleared: true, artifactIds: keptIds });
    cleaned++;
  }
  if (cleaned > 0) console.log(`[Scheduler] H6 daily housekeeping: cleared transcripts for ${cleaned} run(s)`);

  // H5: weekly summary check (piggyback on daily tick)
  _runWeeklySummaryCheck(state);

  state.lastDailyHousekeepingDate = today;
  schedulerManager.saveHousekeepingState(state);
}

// Wire H6/H5 daily housekeeping into the scheduler tick.
schedulerManager.setHousekeepingFn(runDailyHousekeeping);

// ── SN4: due-note Telegram reminder scan ─────────────────────────────────────
// Lightweight scan piggybacking the existing 60s scheduler tick — no separate schedule object
// (see SPEC-stickies.md §8). Reminds once per due time (remindedAt dedupe), skips silently when
// Telegram isn't configured (sinkManager.deliverOne resolves false for an unregistered/unconfigured
// sink), and never lets a delivery failure crash the scheduler tick.
async function runNoteReminderScan() {
  try {
    const list = notesStore.readNotes(HARNESS_HOME);
    const now = new Date();
    const reminded = [];   // 已成功推播的便條 id；寫回時重新讀最新檔再標記，不用掃描開始時的舊清單覆寫
    for (const n of list) {
      if (n.status !== 'active' || !n.dueAt) continue;
      const due = new Date(n.dueAt);
      if (isNaN(due.getTime()) || due > now) continue;
      if (n.remindedAt && new Date(n.remindedAt) >= due) continue; // already reminded for this due time
      const wsLabel = path.basename(n.workspace || WORKSPACE_ROOT) || (n.workspace || WORKSPACE_ROOT);
      const ok = await schedulerManager.sinkManager.deliverOne('telegram', {
        kind: 'note_reminder',
        text: n.text,
        workspaceLabel: wsLabel,
      });
      if (ok) reminded.push(n.id);
    }
    if (reminded.length) {
      const stamp = now.toISOString();
      await notesStore.updateNotes(HARNESS_HOME, latest => {
        for (const n of latest) if (reminded.includes(n.id)) n.remindedAt = stamp;
      });
    }
  } catch (e) { console.error('[Notes] SN4 reminder scan error:', e.message); }
}
schedulerManager.setNoteReminderFn(runNoteReminderScan);

// §UA（SPEC-usage-analytics.md D4/D5）：從一個 chat/schedule ctx 判定這筆用量事件的
// trigger/background/sessionId/scheduleId。排程(fireScheduledJob)建的 ctx 一律 origin==='schedule'，
// 但若底層 schedule 本身是「對話衍生的一次性任務」（chatTask:true 或 origin.kind==='chat'，見
// §CBG/§CBGV），D5 拍板：改記 trigger:'chat' + background:true（它是對話的延伸，不是指揮官排的
// 定時任務），schedInfo.chatOrigin/chatSessionId 由 fireScheduledJob 建 ctx 時一併標好。
function usageTriggerInfoFor(ctx) {
  if (ctx && ctx.origin === 'schedule' && ctx.schedInfo) {
    const sched = ctx.schedInfo;
    const chatDerived = !!sched.chatOrigin;
    return {
      trigger: chatDerived ? 'chat' : 'schedule',
      background: chatDerived,
      sessionId: chatDerived ? (sched.chatSessionId || null) : null,
      scheduleId: sched.scheduleId || null,
    };
  }
  return {
    trigger: 'chat',
    background: false,
    sessionId: (ctx && ctx.activeSessionId) || null,
    scheduleId: null,
  };
}

// 落檔的單一入口（UA-3）：永不拋出例外，寫檔失敗只記 log，不中斷對話/排程主流程。
function recordUsageForChat(wsRoot, triggerInfo, skill, provider, model, tokens, costUsd, source, elapsedMs) {
  try {
    usageTracker.recordUsageEvent(wsRoot || WORKSPACE_ROOT, {
      trigger: triggerInfo.trigger,
      background: !!triggerInfo.background,
      skill: skill || null,
      sessionId: triggerInfo.sessionId || null,
      scheduleId: triggerInfo.scheduleId || null,
      provider: usageTracker.mapProviderId(provider),
      model: model || null,
      tokens: tokens || null,
      costUsd: (typeof costUsd === 'number') ? costUsd : null,
      elapsedMs: (typeof elapsedMs === 'number') ? elapsedMs : null,
      source: source || 'unavailable',
    });
  } catch (e) { console.error('[usage] recordUsageForChat failed (non-fatal):', e.message); }
}

// 供 chatViaClaude/chatViaCodex/chatViaGemini（ctx-based，chat／schedule 共用）呼叫：從 ctx 自動
// 推 trigger/skill/session/schedule，再落檔。startT 用來算 elapsedMs（與 respondChat 內部算法一致）。
function recordCliUsage(ctx, provider, model, tokens, costUsd, source, startT) {
  const info = usageTriggerInfoFor(ctx);
  const elapsedMs = Date.now() - (startT || Date.now());
  recordUsageForChat((ctx && ctx.wctx && ctx.wctx.root), info, ctx && ctx.skillName, provider, model, tokens, costUsd, source, elapsedMs);
}

function respondChat(ctx, replyText, trace, extraMeta) {
  if (ctx.status === 'done') return;   // guard against double-finish (e.g. abort + exit)
  // CMQ-4: this turn was superseded by a later "補充" message and merged into it — it must NOT leave a
  // (half-done) reply behind. End quietly and let the queue start the merged job.
  if (ctx.cmqSuperseded) { cmqEndWithoutReply(ctx, 'superseded'); cmqRelease(ctx); return; }
  // /memory turns: the CLI's reply is a JSON set of add/replace/remove ops (per the policy).
  // The portal parses + applies them to the bounded files, then swaps in a confirmation.
  if (ctx.memoryIntent) {
    ctx.memoryIntent = false;
    extraMeta = null;
    const parsed = parseMemoryOps(replyText);
    if (!parsed) {
      trace = [{ toolName: 'memory_update', args: { result: 'unparseable' }, resultPreview: String(replyText).slice(0, 300) }];
      replyText = '🧠 模型沒有回傳可解析的記憶更新（JSON），這次未寫入。可再試一次，或把指示講得更明確。';
    } else {
      // Use the JOB's captured project dir so a /memory that finishes after a workspace switch
      // still writes to the right project.
      const summary = applyMemoryOps(parsed, ctx.wctx && ctx.wctx.knowledgeDir);
      trace = [{ toolName: 'memory_update', args: { ops: (parsed.ops || []).length }, resultPreview: JSON.stringify(parsed).slice(0, 400) }];
      if (!summary.length) {
        replyText = '🧠 ' + (parsed.note || '這次沒有值得長期記住的內容，未更新記憶。');
      } else {
        replyText = '🧠 **記憶已更新**\n\n' + (parsed.note ? '> ' + parsed.note + '\n\n' : '') + summary.map(s => '- ' + s).join('\n');
      }
    }
    ctx.provider = 'memory';
  }
  const elapsedMs = Date.now() - (ctx.startT || Date.now());
  const meta = Object.assign({ provider: ctx.provider, model: ctx.modelArg, elapsedMs }, extraMeta || {});
  // CBG-6 (SPEC-chat-background-task.md §3.5): carry this turn's trace on the assistant message
  // itself, not just the session-level `trace` field (which only ever held the LAST turn's trace
  // and is overwritten every save — reopening an older conversation always showed no tool activity
  // for every turn but the most recent one). Session-level `trace` below is left untouched for
  // backward compat (SPEC-chat-durability's checkpoint/pending logic still reads it).
  // TS-1：訊息時間戳——助理訊息的時間在落檔當下蓋（使用者訊息的 ts 由前端送出時蓋，見 index.html
  // sendChatMessage）。舊對話沒有這個欄位，前端就不顯示時間，不做任何推估。
  const assistantMsg = { role: 'assistant', content: replyText, ts: new Date().toISOString(), meta, trace: (trace && trace.length) ? trace : undefined };
  // CMQ-1/5: tag the reply with the question it answers; when it ran alongside/behind other messages,
  // open it with a quote of the original question so it is never ambiguous which one it answers.
  if (ctx.cmq) {
    assistantMsg.replyTo = ctx.cmq.questionNo;
    if (ctx.cmq.mode && ctx.cmq.mode !== 'solo') {
      meta.mode = ctx.cmq.mode === 'preempt' ? 'queued' : ctx.cmq.mode;
      if (ctx.cmq.mergedFrom) meta.mergedFrom = ctx.cmq.mergedFrom;
      assistantMsg.content = chatQueueLib.quoteHeader(ctx.cmq.questionNo, ctx.cmq.origText, ctx.cmq.mergedFrom) + replyText;
    }
  }
  let updatedHistory = [...ctx.messages, assistantMsg];
  let cmqSavedP = null;
  // Save to the JOB's own workspace history (not the live, possibly-switched, global dir).
  // H1: pass origin + schedInfo so scheduled sessions are tagged and filtered from the history list.
  // CBG-3: go through the shared per-session lock + merge-aware save — a background task's result
  // may have appended to this SAME session while this turn was running; a bare overwrite using only
  // ctx.messages (captured at turn start) would silently drop it (AC5).
  try {
    cmqSavedP = withChatSessionLock(ctx.activeSessionId, () => {
      // CMQ-5: a sibling turn of the same conversation may still be running → keep the `pending`
      // marker alive for it (finalize normally clears it), and place this reply in question order.
      const sib = ctx.cmq ? chatQueue.activeSibling(ctx.cmq) : null;
      const sibPending = (sib && sib.ctx) ? { since: sib.ctx.pendingSince || new Date().toISOString(), model: sib.ctx.modelArg, jobId: sib.ctx.jobId } : null;
      return saveChatSessionMerged(ctx.activeSessionId, ctx.messages, [assistantMsg], trace, ctx.wctx && ctx.wctx.chatHistoryDir, ctx.filePath, ctx.origin, ctx.schedInfo, sibPending, { meetingId: ctx.meetingId, pmProjectIds: ctx.pmProjectIds }, ctx.rawContext,
        ctx.cmq ? (all, add) => add.reduce((acc, m) => chatQueueLib.insertReplyOrdered(acc, m), all) : null);
    });
  } catch (e) { console.error('[Chat] saveChatSession failed (continuing):', e.message); }
  // Mark the job done + stash the result so a reopened browser can fetch it (reattach phase).
  ctx.status = 'done'; ctx.result = assistantMsg.content; ctx.history = updatedHistory;
  ctx.elapsedMs = elapsedMs; ctx.finalTrace = trace; ctx.thinking = meta.thinking || null;
  // Hook for scheduled jobs: let the scheduler update the Run record on completion.
  if (typeof ctx.onComplete === 'function') try { ctx.onComplete(ctx, meta); } catch (e) { console.error('[Job] onComplete error:', e.message); }
  // Respond to the waiting browser ONLY if it is still connected.
  const sendResponse = (hist) => {
    if (!ctx.detached && ctx.res && !ctx.res.headersSent && !ctx.res.writableEnded) {
      try {
        ctx.res.writeHead(200, { 'Content-Type': 'application/json' });
        ctx.res.end(JSON.stringify({ sessionId: ctx.activeSessionId, reply: assistantMsg.content, history: hist, trace, provider: ctx.provider, model: ctx.modelArg, elapsedMs, thinking: meta.thinking || null, jobId: ctx.jobId, interrupted: meta.interrupted || false, reason: meta.reason || null, resetAt: meta.resetAt || null, replyTo: assistantMsg.replyTo || null }));
      } catch (e) { console.error('[Chat] response write error:', e.message); }
    }
  };
  if (ctx.cmq && cmqSavedP) {
    // CMQ-5: the client replaces its transcript with `history`, so for a conversation with several
    // messages in flight it must be the FINAL merged list (nothing the user sent meanwhile is lost),
    // known only once the locked save has run. Release the queue only after that.
    cmqSavedP.then((finalMsgs) => { if (Array.isArray(finalMsgs)) { ctx.history = finalMsgs; sendResponse(finalMsgs); } else sendResponse(updatedHistory); })
      .catch(() => sendResponse(updatedHistory))
      .then(() => cmqRelease(ctx));
  } else {
    sendResponse(updatedHistory);
    cmqRelease(ctx);
  }
  // Keep the finished job briefly (for reattach), then garbage-collect.
  setTimeout(() => { try { jobs.delete(ctx.jobId); } catch (e) {} }, 5 * 60 * 1000);
  // If a restart was deferred until in-flight work finished, and this was the LAST running job, do
  // it now — the session is already saved above, so the turn that triggered the self-heal is on disk.
  // (ctx.status was set to 'done' above, so it's already excluded from listRunningJobs().)
  if (RESTART_PENDING && listRunningJobs().length === 0) {
    console.log('\x1b[32m[Harness] ✅ 工作已全部完成並存檔 — 現在套用新版…\x1b[0m');
    setTimeout(() => { killSpawnedChildren('重啟'); process.exit(0); }, 400);
  }
}

// ── Gemini (agy) output post-processing: split "thinking/meta" from the real answer ──
// WHY THIS EXISTS: agy is a young, fast-moving CLI and its `--print` output format is NOT
// stable — expect it to change between releases. Unlike Codex (`--output-last-message`) and
// Claude (`--print`), which hand us a clean final answer, we scrape agy's WHOLE PTY stream,
// so agent meta-output can leak in. Artifacts observed via live capture (2026-06, Flash):
//   1. A TRAILING "工作總結 / Work Summary" block — agy narrating what it just did.
//   2. An occasional LEADING planning/narration paragraph (often English) before the real
//      (Chinese) answer. INTERMITTENT — mostly when the agent actually drives tools.
// We move these meta parts into `thinking` so (a) the chat shows a clean answer, (b) the v2a
// context file stores answer-only (no self-pollution next turn), (c) the UI can still reveal
// the thinking in a collapsible block on demand.
//
// DESIGN CHOICE — heuristics, NOT marker-matching: because agy's format is unstable, we do
// NOT hardcode magic delimiter strings (they would rot on the next agy release). We use
// language/structure heuristics that DEGRADE SAFELY: when unsure, return the WHOLE text as
// the answer and split nothing. The answer is never lost or truncated.
//
// ⚠️ FUTURE EDITORS (incl. AI): if agy changes and you observe EITHER
//    • meta/English narration leaking back into answers  → loosen/extend the leading split; OR
//    • REAL answers getting shoved into "thinking" / truncated → the heuristic is too
//      aggressive — RAISE the thresholds (MIN_LEADING_CHARS, the 0.5 ratio). Do NOT delete
//      this and dump raw output back to the user. Re-capture a fresh sample (see the agy
//      capture snippets used during dev) and validate before changing the numbers.
function splitGeminiReply(text) {
  const whole = { answer: text, thinking: '' };
  if (!text || typeof text !== 'string') return whole;
  // Don't touch error/status replies (they start with ❌/⚠️) — pass straight through.
  if (/^[\s]*[❌⚠️]/.test(text)) return whole;

  let answer = text;
  const thinking = [];

  // (1) Trailing work-summary. agy ends with e.g. "\n---\n**工作總結：** …". Only cut if the
  //     heading sits in the LATTER half of the text, so a mid-answer mention isn't mistaken
  //     for the trailer.
  const sumMatch = answer.match(/\n[-\s]*\n?\s*\*{0,2}\s*(工作總結|Work Summary)/i);
  if (sumMatch && sumMatch.index > answer.length * 0.5) {
    thinking.push(answer.slice(sumMatch.index).trim());
    answer = answer.slice(0, sumMatch.index).trim();
  }

  // (2) Leading non-CJK narration. If there IS a Chinese answer but the text opens with a
  //     SUBSTANTIAL run of non-CJK text, that lead-in is agy's planning narration. Guards keep
  //     it conservative: needs CJK somewhere (else the user asked in English → leave whole);
  //     the lead-in must be "substantial" (>= MIN_LEADING_CHARS or spans >=3 lines — a short
  //     "OK, " prefix is NOT split); and the remaining answer must be non-trivial.
  const MIN_LEADING_CHARS = 80;
  const cjk = /[㐀-鿿豈-﫿぀-ヿ]/;
  const firstCjk = answer.search(cjk);
  if (firstCjk > 0) {
    const lead = answer.slice(0, firstCjk).trim();
    const rest = answer.slice(firstCjk).trim();
    const looksLikeNarration = lead.length >= MIN_LEADING_CHARS || lead.split('\n').length >= 3;
    if (looksLikeNarration && rest.length >= 10) {
      thinking.unshift(lead);
      answer = rest;
    }
  }

  // Safety: a non-empty input must never yield an empty answer.
  if (!answer.trim()) return whole;
  return { answer: answer.trim(), thinking: thinking.join('\n\n---\n\n').trim() };
}

// --- Gemini via agy CLI (node-pty) ---
// `attempt` supports Part A auto-retry: agy's cold-start auth is flaky (it logs "not logged into
// Antigravity" then usually recovers via keyring), so an authed-but-empty result is retried.
function chatViaGemini(ctx, attempt) {
  attempt = attempt || 1;
  const MAX_AGY_ATTEMPTS = 3;   // initial + 2 retries
  const pty = require('node-pty');
  const os = require('os');
  const userHome = process.env.USERPROFILE || path.join(process.env.HOMEDRIVE || 'C:', process.env.HOMEPATH || '');
  const agyPath = path.join(userHome, 'AppData', 'Local', 'agy', 'bin', 'agy.exe');
  const agyModelLabel = ctx.modelArg || 'gemini-3.5-flash';
  const geminiEffort = resolveGeminiEffort(agyModelLabel, ctx.effort);
  const agyLogFile = path.join(os.tmpdir(), `agy_print_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.log`);
  // agy passes --print's value as a COMMAND-LINE ARGUMENT, and Windows caps command-line length
  // (a too-long arg fails CreateProcess with "error code: 206"). Normal chat prompts are small
  // (v2a inlines only ~3 turns), but /memory builds a huge one (policy + 4 memory files + the
  // whole conversation) and blows the limit. Fix: if the prompt is large, spill it to a temp file
  // and pass agy a short "read this file and follow it" pointer instead — agy reads files reliably
  // (same trick as v2a). Claude/Codex don't need this (their prompts go via stdin, no limit).
  let agyPrompt = ctx.fullPrompt;
  let agyPromptFile = null;
  if (Buffer.byteLength(agyPrompt, 'utf8') > 6000) {
    try {
      agyPromptFile = path.join(os.tmpdir(), `agy_prompt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`);
      fs.writeFileSync(agyPromptFile, ctx.fullPrompt, 'utf8');
      agyPrompt = `請讀取檔案 ${agyPromptFile}（UTF-8 純文字），它是你這次要執行的完整指示。讀完後請「嚴格依照其中要求」作答，不要複述指示本身。`;
    } catch (e) { agyPrompt = ctx.fullPrompt; agyPromptFile = null; }
  }
  // agy's --print takes the IMMEDIATELY FOLLOWING argument as the prompt. If another
  // flag (e.g. --dangerously-skip-permissions) sits right after --print, that flag
  // becomes the "prompt" and the real question is dropped. So --print + prompt go LAST.
  const effortArgs = geminiEffort ? ['--effort', geminiEffort] : [];
  const absMs = chatAbsTimeoutMs(ctx);
  const args = ['--dangerously-skip-permissions', '--model', agyModelLabel, ...effortArgs, '--print-timeout', `${Math.ceil(absMs / 60000)}m`, '--log-file', agyLogFile, '--print', agyPrompt];
  const displayCommand = `agy --print --model "${agyModelLabel}"${geminiEffort ? ` --effort ${geminiEffort}` : ''} "${ctx.fullPrompt.slice(0, 80)}..."`;
  const startT = Date.now();
  console.log(`[Chat] Gemini (agy) starting, model="${agyModelLabel}"${geminiEffort ? ` effort=${geminiEffort}` : ''} ...`);
  const ptyProcess = pty.spawn(agyPath, args, { name: 'xterm-256color', cols: 200, rows: 50, cwd: ctx.wctx.root, env: Object.assign({}, process.env, { GEMINI_CLI_TRUST_WORKSPACE: 'true', TERM: 'xterm-256color' }) });
  ctx.proc = ptyProcess;   // handle for explicit abort (/api/jobs/:id/abort)
  let allOutput = '', lastOutputTime = Date.now(), processExited = false, idleCheckInterval = null, absoluteTimeout = null;
  // Browser disconnect does NOT kill the job — it keeps running server-side and saves on finish.
  // Only an explicit abort kills it.
  ctx.res.on('close', () => { ctx.detached = true; });
  const geminiTrace = (exit) => ([{ toolName: 'gemini_cli_execution', args: { command: displayCommand, model: agyModelLabel, exitCode: exit, attempt }, resultPreview: cleanCliOutput(allOutput).slice(0, 500) }]);
  const finish = (errMessage) => {
    clearInterval(idleCheckInterval); clearTimeout(absoluteTimeout);
    if (!processExited) { processExited = true; try { ptyProcess.kill(); } catch (e) {} }
    console.log(`[Chat] Gemini finished (attempt ${attempt}) after ${Math.round((Date.now() - startT) / 1000)}s`);
    let logText = ''; try { logText = fs.readFileSync(agyLogFile, 'utf8'); } catch (e) {}
    const cleanFiles = () => { try { fs.unlinkSync(agyLogFile); } catch (e) {} if (agyPromptFile) { try { fs.unlinkSync(agyPromptFile); } catch (e) {} } };
    let replyText = cleanCliOutput(allOutput);
    const rl = detectRateLimit('gemini', replyText, logText);

    // Part B — rate-limited. Record it; if real partial work came through, save it as resumable (Part C).
    if (rl.limited) {
      recordLimitOutcome('gemini', agyModelLabel, { status: 'limited', resetAt: rl.resetAt, error: 'RESOURCE_EXHAUSTED' });
      // §UA-2: Antigravity/Gemini 官方不給用量資料（D3），一律 tokens:null + source:'unavailable'，不補 0。
      recordCliUsage(ctx, 'gemini', agyModelLabel, null, null, 'unavailable', startT);
      cleanFiles();
      if (replyText && replyText.length > 40 && !ctx.memoryIntent) {
        const { answer } = splitGeminiReply(replyText);
        return respondChat(ctx, answer, geminiTrace(1), { interrupted: true, reason: 'limit', resetAt: rl.resetAt });
      }
      return respondChat(ctx, formatLimitMessage('gemini', rl), geminiTrace(1), { interrupted: true, reason: 'limit', resetAt: rl.resetAt });
    }

    if (!replyText) {
      const authStatus = agyAuthStatus(logText);
      if (authStatus === 'auth_failed') {
        recordCliUsage(ctx, 'gemini', agyModelLabel, null, null, 'unavailable', startT);
        cleanFiles();
        return respondChat(ctx, '⚠️ **尚未登入 Antigravity CLI**。請在終端機執行 `agy` 完成 Google 登入後再試。', geminiTrace(1));
      }
      // SCH-LONG: hit the absolute timeout with nothing printed — not a cold-start flake, so don't
      // restart from scratch here; mark it resumable (files may already be changed on disk).
      if (ctx.timedOut && !ctx.aborted && !ctx.memoryIntent) {
        recordCliUsage(ctx, 'gemini', agyModelLabel, null, null, 'unavailable', startT);
        cleanFiles();
        return respondChat(ctx, `⏱ 已達執行時間上限（${Math.round(absMs / 60000)} 分鐘），已做的變更保留在檔案上。`, geminiTrace(1), { interrupted: true, reason: 'timeout' });
      }
      // Part A — authed (or unknown) but empty = agy's flaky cold-start. Auto-retry (not on user abort).
      if (attempt < MAX_AGY_ATTEMPTS && !ctx.aborted) {
        cleanFiles();
        console.log(`[Chat] Gemini transient empty (attempt ${attempt}/${MAX_AGY_ATTEMPTS}) — retrying`);
        return setTimeout(() => chatViaGemini(ctx, attempt + 1), attempt * 800);
      }
      cleanFiles();
      let progressInfo = '';
      if (allOutput && (ctx.aborted || errMessage)) {
        const cleanLines = cleanAnsi(allOutput).split('\n').map(l => l.trim()).filter(Boolean);
        if (cleanLines.length > 0) {
          const lastLines = cleanLines.slice(-15);
          progressInfo = `\n\n**中斷前最後執行的步驟與終端畫面：**\n\`\`\`\n${lastLines.join('\n')}\n\`\`\``;
        }
      }
      const msg = (ctx.aborted ? '⛔ 已中止。'
        : `⚠️ agy 暫時取用失敗（其實已登入），已自動重試 ${attempt - 1} 次仍無回應。請稍後再試，或先改用 Claude。`
          + (errMessage ? `\n（${errMessage}）` : '')) + progressInfo;
      recordCliUsage(ctx, 'gemini', agyModelLabel, null, null, 'unavailable', startT);
      return respondChat(ctx, msg, geminiTrace(1));
    }

    // Part B — a real answer ⇒ this model is OK right now.
    recordLimitOutcome('gemini', agyModelLabel, { status: 'ok' });
    recordCliUsage(ctx, 'gemini', agyModelLabel, null, null, 'unavailable', startT);
    cleanFiles();
    // Part C — interrupted-but-has-partial (user abort / timeout): mark for resume.
    const interruptedMeta = (ctx.aborted || errMessage) && !ctx.memoryIntent
      ? { interrupted: true, reason: ctx.aborted ? 'aborted' : 'timeout' } : null;
    const { answer, thinking } = ctx.memoryIntent ? { answer: replyText, thinking: '' } : splitGeminiReply(replyText);
    respondChat(ctx, answer, geminiTrace(errMessage ? 1 : 0), Object.assign({}, thinking ? { thinking } : null, interruptedMeta));
  };
  // LAG-1b: liveOutput 唯一讀者是 GET /api/jobs/:id（輪詢時才讀）→ 改成「讀取時才算」（getter，依長度快取），
  // 不再每段輸出整份 cleanAnsi；讀者看到的永遠是當下最新內容。
  let _liveCache = '', _liveCacheLen = -1;
  Object.defineProperty(ctx, 'liveOutput', {
    configurable: true, enumerable: true,
    get() { if (_liveCacheLen !== allOutput.length) { _liveCache = cleanAnsi(allOutput); _liveCacheLen = allOutput.length; } return _liveCache; },
    set(v) { _liveCache = v; _liveCacheLen = allOutput.length; }
  });
  ptyProcess.onData((d) => { allOutput += d; lastOutputTime = Date.now(); checkpointChatSession(ctx, () => ctx.liveOutput, 'gemini_cli_execution'); });
  ptyProcess.onExit(({ exitCode }) => { processExited = true; finish(exitCode !== 0 ? `Exit code: ${exitCode}` : null); });
  ptyProcess.on('error', (err) => finish(`PTY error: ${err.message}`));
  // SCH-LONG: idle cutoff removed (was 5 min of silence → finish()). Long reasoning / polish runs
  // routinely sit silent for >5 min and got cut mid-work, so onExit is now the ONLY completion
  // signal; the absolute timeout (chatAbsTimeoutMs) is the hard backstop for a truly hung agy.
  absoluteTimeout = setTimeout(() => { if (!processExited) { ctx.timedOut = true; finish(`Absolute timeout of ${Math.round(absMs / 60000)} minutes reached.`); } }, absMs);
}

// --- Claude via claude-code CLI (child_process) ---
function chatViaClaude(ctx) {
  const { spawn } = require('child_process');
  const { cmd, prefix, label } = claudeLauncher();
  const mappedModel = ctx.modelArg || 'sonnet';
  // Prompt goes via STDIN, NOT argv: with shell:true on Windows an argv prompt
  // containing spaces gets split into multiple shell tokens (everything after the
  // first space is dropped). stdin preserves the whole prompt verbatim.
  // --dangerously-skip-permissions: auto-approve all tool use so Claude can actually edit
  // files / run tasks in the workspace (no interactive approval channel in --print mode).
  // --output-format json (§UA/UA-1): lets us read back `usage`/`total_cost_usd` for the usage
  // ledger. The ONLY parser allowed to interpret this output is usageTracker.parseClaudeCliOutput
  // (shared by all 3 Claude CLI call sites) — it has its own fallback-to-plain-text guard, so a
  // malformed/missing JSON body never blanks the user's reply (see its header comment).
  // CEFF: 推理強度——沒選/default/不合法值一律不帶 --effort（交給 CLI 自己決定，行為與改前相同）。
  const claudeEffort = (typeof ctx.effort === 'string' && ['low', 'medium', 'high', 'xhigh', 'max'].includes(ctx.effort)) ? ctx.effort : null;
  const args = [...prefix, '--print', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', ...replyLanguageArgs(), '--model', mappedModel, ...(claudeEffort ? ['--effort', claudeEffort] : [])];
  const displayCommand = `${label} --print --model ${mappedModel}${claudeEffort ? ` --effort ${claudeEffort}` : ''} "${ctx.fullPrompt.slice(0, 80)}..."`;
  const startT = Date.now();
  console.log(`[Chat] Claude (claude-code) starting, model=${mappedModel}${claudeEffort ? ` effort=${claudeEffort}` : ''} ...`);
  const child = spawn(cmd, args, { cwd: ctx.wctx.root, shell: true, stdio: ['pipe', 'pipe', 'pipe'], env: Object.assign({}, process.env, { GEMINI_CLI_TRUST_WORKSPACE: 'true' }) });
  ctx.proc = child;   // handle for explicit abort
  let stdoutData = '', stderrData = '', processExited = false, timedOut = false;
  const absMs = chatAbsTimeoutMs(ctx);
  const absTimeout = setTimeout(() => { if (!processExited) { timedOut = true; console.log(`[Chat] Claude timeout (${Math.round(absMs / 60000)}m) — killing process`); try { child.kill('SIGINT'); } catch (e) {} } }, absMs);
  // Browser disconnect → detach (job survives); only explicit abort kills.
  ctx.res.on('close', () => { ctx.detached = true; });
  child.stdout.on('data', (d) => { stdoutData += d.toString(); checkpointChatSession(ctx, () => usageTracker.extractClaudePartialText(stdoutData), 'claude_cli_execution'); });
  child.stderr.on('data', (d) => stderrData += d.toString());
  child.on('close', (code) => {
    processExited = true; clearTimeout(absTimeout);
    console.log(`[Chat] Claude exited code=${code} after ${Math.round((Date.now() - startT) / 1000)}s`);
    // UA-1: single shared parser. On anything but a clean {result, usage} JSON body it falls back
    // to cleanCliOutput(raw) as plain text — same behaviour as before this change, just routed
    // through one function instead of each call site re-implementing the fallback.
    const parsedCli = usageTracker.parseClaudeCliOutput(stdoutData || stderrData, cleanCliOutput);
    let replyText = parsedCli.text;
    // CRC-FIX: stream-json 的原始 stdout 含工具結果（可能剛好引用到「usage limit」字樣），不能整包掃；
    // 只掃解析後的回覆文字＋stderr。
    const rl = detectRateLimit('claude', parsedCli.text + '\n' + stderrData, '');
    let extraMeta = null;
    if (rl.limited) {                                         // Part B — limit
      recordLimitOutcome('claude', mappedModel, { status: 'limited', resetAt: rl.resetAt, error: 'limit' });
      if (!(replyText && replyText.length > 40)) replyText = formatLimitMessage('claude', rl);
      extraMeta = { interrupted: true, reason: 'limit', resetAt: rl.resetAt };  // Part C — ALWAYS resumable (files may be changed on disk)
    } else if (timedOut && !replyText && ctx.origin === 'schedule') {
      // SCH-LONG: a scheduled run that hits its runtime cap is resumable, not a failure.
      replyText = `⏱ 已達執行時間上限（${Math.round(absMs / 60000)} 分鐘），已做的變更保留在檔案上。`;
      extraMeta = { interrupted: true, reason: 'timeout' };
    } else if (timedOut && !replyText) replyText = `❌ **錯誤**: Claude CLI 逾時（超過 ${Math.round(absMs / 60000)} 分鐘未回應）。請改用較快的模型或簡化問題。`;
    else if (code !== 0 && !replyText) replyText = `❌ **錯誤**: Claude CLI 執行失敗 (Exit Code ${code}).\n${stderrData}`;
    else if (replyText && !replyText.startsWith('❌')) recordLimitOutcome('claude', mappedModel, { status: 'ok' });   // Part B — ok
    // Part C — interrupted-but-has-partial (abort / timeout): mark for resume.
    if (!extraMeta && (ctx.aborted || (timedOut && code !== 0)) && replyText && !replyText.startsWith('❌')) extraMeta = { interrupted: true, reason: ctx.aborted ? 'aborted' : 'timeout' };
    // §UA-3: record this execution's token bill (best-effort, never blocks/throws).
    recordCliUsage(ctx, 'claude', mappedModel, parsedCli.usage, parsedCli.costUsd, parsedCli.source, startT);
    respondChat(ctx, replyText, [{ toolName: 'claude_cli_execution', args: { command: displayCommand, exitCode: code }, resultPreview: replyText.slice(0, 500) }, ...progressTrace(parsedCli)], extraMeta);
  });
  child.on('error', (err) => { processExited = true; ctx.status = 'done'; cmqRelease(ctx); if (ctx.detached) return; if (!ctx.res.headersSent) { try { ctx.res.writeHead(500, { 'Content-Type': 'application/json' }); ctx.res.end(JSON.stringify({ error: `Failed to spawn Claude CLI: ${err.message}` })); } catch (e) {} } });
  try { child.stdin.write(ctx.fullPrompt); child.stdin.end(); } catch (e) {}
}

// --- Codex via codex CLI (codex exec, prompt on stdin) ---
function extractCodexReply(raw) {
  let s = cleanCliOutput(raw);
  const idx = s.lastIndexOf('\ncodex\n');
  if (idx !== -1) s = s.slice(idx + 7);
  const tok = s.indexOf('tokens used');
  if (tok !== -1) s = s.slice(0, tok);
  return s.trim();
}
function chatViaCodex(ctx) {
  const { spawn } = require('child_process');
  const os = require('os');
  const model = ctx.modelArg || 'gpt-5.6-terra';
  const outFile = path.join(os.tmpdir(), `codex_out_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`);
  // Chat-tuned: codex exec is a full agent, so for Q&A we constrain it to be snappy —
  //   -s read-only            : never edit/run, just answer (faster + safe)
  //   model_reasoning_effort  : from the front-end's effort dropdown (CDX-05); undefined (no
  //                             effort sent, e.g. a scheduled job) falls back to 'low'; an
  //                             explicit 'default'/empty (only ever sent for Claude/Gemini) means
  //                             omit the flag entirely and let Codex use its own default.
  //   --output-last-message   : capture the clean final answer in a file (reliable)
  // and we preface the prompt to discourage deep repo exploration.
  // mcp_servers={} disables the codegraph MCP for chat so Codex answers directly
  // instead of booting the MCP and going off exploring the repo.
  // --skip-git-repo-check: codex exec otherwise refuses to run outside a git repo /
  // untrusted dir. Our chat is read-only sandboxed, so skipping the check is safe and
  // lets Codex work in any workspace (e.g. a freshly created, non-git folder).
  // --dangerously-bypass-approvals-and-sandbox: auto-approve + no sandbox so Codex can edit
  // files / run tasks without prompting (the web has no interactive approval channel). On
  // Windows the default workspace-write+auto-approval still blocked writes, so we bypass —
  // consistent with Claude/agy (--dangerously-skip-permissions). cwd is the workspace; git is the safety net.
  const effort = ctx.effort === undefined ? 'low' : ctx.effort;
  const effortArgs = (!effort || effort === 'default') ? [] : ['-c', `model_reasoning_effort=${effort}`];
  const args = ['exec', '-m', model, '--dangerously-bypass-approvals-and-sandbox', ...effortArgs, '-c', 'mcp_servers={}', '--skip-git-repo-check', '--output-last-message', outFile, '-'];
  const displayCommand = `codex exec -m ${model} "${ctx.fullPrompt.slice(0, 80)}..."`;
  const codexPrompt = ctx.fullPrompt;
  const startT = Date.now();
  console.log(`[Chat] Codex (codex exec) starting, model=${model} ...`);
  const child = spawn('codex', args, { cwd: ctx.wctx.root, shell: true, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
  ctx.proc = child;   // handle for explicit abort
  let stdoutData = '', stderrData = '', processExited = false, timedOut = false;
  const absTimeout = setTimeout(() => { if (!processExited) { timedOut = true; console.log('[Chat] Codex timeout — killing'); try { child.kill('SIGINT'); } catch (e) {} } }, chatAbsTimeoutMs(ctx));
  // Browser disconnect → detach (job survives); only explicit abort kills.
  ctx.res.on('close', () => { ctx.detached = true; });
  child.stdout.on('data', (d) => { stdoutData += d.toString(); checkpointChatSession(ctx, stdoutData, 'codex_cli_execution'); });
  child.stderr.on('data', (d) => stderrData += d.toString());
  child.on('close', (code) => {
    processExited = true; clearTimeout(absTimeout);
    console.log(`[Chat] Codex exited code=${code} after ${Math.round((Date.now() - startT) / 1000)}s`);
    let replyText = '';
    try { if (fs.existsSync(outFile)) replyText = fs.readFileSync(outFile, 'utf8').trim(); } catch (e) {}
    try { fs.unlinkSync(outFile); } catch (e) {}
    if (!replyText) replyText = extractCodexReply(stdoutData) || cleanCliOutput(stdoutData);
    const rl = detectRateLimit('codex', stdoutData + '\n' + stderrData, '');
    let extraMeta = null;
    if (rl.limited) {                                         // Part B — limit
      recordLimitOutcome('codex', model, { status: 'limited', resetAt: rl.resetAt, error: 'limit' });
      if (!(replyText && replyText.length > 40)) replyText = formatLimitMessage('codex', rl);
      extraMeta = { interrupted: true, reason: 'limit', resetAt: rl.resetAt };  // Part C — ALWAYS resumable (files may be changed on disk)
    } else if (code !== 0 && !replyText) replyText = `❌ **錯誤**: Codex CLI 執行失敗 (Exit Code ${code}).\n${cleanCliOutput(stderrData)}`;
    else if (!replyText) replyText = '❌ **錯誤**: Codex 未回傳內容（可能仍在思考或逾時）。';
    else if (!replyText.startsWith('❌')) recordLimitOutcome('codex', model, { status: 'ok' });   // Part B — ok
    if (!extraMeta && (ctx.aborted || (timedOut && code !== 0)) && replyText && !replyText.startsWith('❌')) extraMeta = { interrupted: true, reason: ctx.aborted ? 'aborted' : 'timeout' };
    // §UA-2: Codex 無法像 Claude 一樣要求 --output-format json 給出帳單；approx 讀本機 rollout 紀錄。
    const codexUsage = usageTracker.codexApproxUsage();
    recordCliUsage(ctx, 'codex', model, codexUsage.tokens, null, codexUsage.source, startT);
    respondChat(ctx, replyText, [{ toolName: 'codex_cli_execution', args: { command: displayCommand, model, exitCode: code }, resultPreview: replyText.slice(0, 500) }], extraMeta);
  });
  child.on('error', (err) => { processExited = true; ctx.status = 'done'; cmqRelease(ctx); clearTimeout(absTimeout); try { fs.unlinkSync(outFile); } catch (e) {} if (ctx.detached) return; if (!ctx.res.headersSent) { try { ctx.res.writeHead(500, { 'Content-Type': 'application/json' }); ctx.res.end(JSON.stringify({ error: `Failed to spawn Codex CLI: ${err.message}` })); } catch (e) {} } });
  try { child.stdin.write(codexPrompt); child.stdin.end(); } catch (e) {}
}

// --- Grok via xAI's official grok CLI (headless -p/--prompt-file, plain stdout, no PTY needed) ---
function chatViaGrok(ctx) {
  const { spawn } = require('child_process');
  const os = require('os');
  const home = process.env.USERPROFILE || path.join(process.env.HOMEDRIVE || 'C:', process.env.HOMEPATH || '');
  const grokPath = path.join(home, '.grok', 'bin', 'grok.exe');
  const model = ctx.modelArg || 'grok-4.5';
  // grok -p/--single does NOT read stdin (a "-" value is treated as literal prompt text), unlike
  // Claude/Codex which take the prompt on stdin. Short prompts go via -p as an argv value; long
  // prompts (same 6000-byte Windows argv cap agy hits) spill to a temp file via --prompt-file.
  let promptFile = null;
  const promptArgs = Buffer.byteLength(ctx.fullPrompt, 'utf8') > 6000
    ? (promptFile = path.join(os.tmpdir(), `grok_prompt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.txt`),
       fs.writeFileSync(promptFile, ctx.fullPrompt, 'utf8'),
       ['--prompt-file', promptFile])
    : ['-p', ctx.fullPrompt];
  // Only 'low'/'medium'/'high' are accepted (validated against real CLI); no effort sent = grok's own default.
  const effortArgs = (ctx.effort && ctx.effort !== 'default') ? ['--effort', ctx.effort] : [];
  const args = ['--model', model, ...effortArgs, '--output-format', 'plain', ...promptArgs];
  const displayCommand = `grok -p "${ctx.fullPrompt.slice(0, 80)}..." --model ${model}${ctx.effort && ctx.effort !== 'default' ? ` --effort ${ctx.effort}` : ''}`;
  const startT = Date.now();
  console.log(`[Chat] Grok starting, model=${model}${ctx.effort && ctx.effort !== 'default' ? ` effort=${ctx.effort}` : ''} ...`);
  const child = spawn(grokPath, args, { cwd: ctx.wctx.root, shell: true, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
  ctx.proc = child;   // handle for explicit abort
  let stdoutData = '', stderrData = '', processExited = false, timedOut = false;
  const cleanup = () => { if (promptFile) { try { fs.unlinkSync(promptFile); } catch (e) {} } };
  const absTimeout = setTimeout(() => { if (!processExited) { timedOut = true; console.log('[Chat] Grok timeout — killing'); try { child.kill('SIGINT'); } catch (e) {} } }, chatAbsTimeoutMs(ctx));
  // Browser disconnect → detach (job survives); only explicit abort kills.
  ctx.res.on('close', () => { ctx.detached = true; });
  child.stdout.on('data', (d) => { stdoutData += d.toString(); checkpointChatSession(ctx, stdoutData, 'grok_cli_execution'); });
  child.stderr.on('data', (d) => stderrData += d.toString());
  child.on('close', (code) => {
    processExited = true; clearTimeout(absTimeout); cleanup();
    console.log(`[Chat] Grok exited code=${code} after ${Math.round((Date.now() - startT) / 1000)}s`);
    let replyText = cleanCliOutput(stdoutData);
    const rl = detectRateLimit('grok', stdoutData + '\n' + stderrData, '');
    let extraMeta = null;
    if (rl.limited) {                                         // Part B — limit
      recordLimitOutcome('grok', model, { status: 'limited', resetAt: rl.resetAt, error: 'limit' });
      if (!(replyText && replyText.length > 40)) replyText = formatLimitMessage('grok', rl);
      extraMeta = { interrupted: true, reason: 'limit', resetAt: rl.resetAt };  // Part C — ALWAYS resumable (files may be changed on disk)
    } else if (code !== 0 && !replyText) replyText = `❌ **錯誤**: Grok CLI 執行失敗 (Exit Code ${code}).\n${cleanCliOutput(stderrData)}`;
    else if (!replyText) replyText = '❌ **錯誤**: Grok 未回傳內容（可能仍在思考或逾時）。';
    else if (!replyText.startsWith('❌')) recordLimitOutcome('grok', model, { status: 'ok' });   // Part B — ok
    if (!extraMeta && (ctx.aborted || (timedOut && code !== 0)) && replyText && !replyText.startsWith('❌')) extraMeta = { interrupted: true, reason: ctx.aborted ? 'aborted' : 'timeout' };
    respondChat(ctx, replyText, [{ toolName: 'grok_cli_execution', args: { command: displayCommand, model, exitCode: code }, resultPreview: replyText.slice(0, 500) }], extraMeta);
  });
  child.on('error', (err) => { processExited = true; ctx.status = 'done'; cmqRelease(ctx); clearTimeout(absTimeout); cleanup(); if (ctx.detached) return; if (!ctx.res.headersSent) { try { ctx.res.writeHead(500, { 'Content-Type': 'application/json' }); ctx.res.end(JSON.stringify({ error: `Failed to spawn Grok CLI: ${err.message}` })); } catch (e) {} } });
}

// --- Provider/model discovery for the dropdown (only installed CLIs are returned) ---
function commandExists(cmd) {
  try { require('child_process').execSync((process.platform === 'win32' ? 'where ' : 'which ') + cmd, { stdio: 'ignore' }); return true; } catch (e) { return false; }
}
function detectProvider(id) {
  const home = process.env.USERPROFILE || path.join(process.env.HOMEDRIVE || 'C:', process.env.HOMEPATH || '');
  if (id === 'claude') return fs.existsSync(path.join(home, '.claude')) || commandExists('npx');
  if (id === 'gemini') return fs.existsSync(path.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe'));
  if (id === 'codex') return commandExists('codex');
  if (id === 'grok') return fs.existsSync(path.join(home, '.grok', 'bin', 'grok.exe'));
  return false;
}
function loadProvidersConfig() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'cli-providers.json'), 'utf8')); } catch (e) { return { providers: [] }; }
}
// agy 1.1.8+ prints `agy models` as two columns: `<slug><spaces><Label>` (e.g.
// "gemini-3.5-flash-high     Gemini 3.5 Flash (High)"). A plain exec only sees the slug
// column truncated by the pipe width, so this needs a wide PTY (cols:200) to get both.
// Slugs ending in -low/-medium/-high are effort variants of one base model (agy's
// `--model <base> --effort <level>` syntax) — group them so the frontend gets one model
// entry with an `efforts` list instead of N unusable "whole line as value" entries.
const AGY_EFFORT_LABEL_ZH = { low: '低', medium: '中', high: '高' };
const AGY_EFFORT_ORDER = { low: 0, medium: 1, high: 2 };
function getAgyModels() {
  return new Promise((resolve) => {
    let done = false;
    const finish = (out) => { if (done) return; done = true; resolve(out); };
    try {
      const pty = require('node-pty');
      const home = process.env.USERPROFILE || path.join(process.env.HOMEDRIVE || 'C:', process.env.HOMEPATH || '');
      const agyPath = path.join(home, 'AppData', 'Local', 'agy', 'bin', 'agy.exe');
      const p = pty.spawn(agyPath, ['models'], { name: 'xterm-256color', cols: 200, rows: 50, env: process.env });
      let out = '';
      p.onData((d) => { out += d; });
      const parse = () => {
        const clean = cleanAnsi(out);
        const lines = clean.split('\n').map(l => l.trim()).filter(l => /\)\s*$/.test(l) && !/Fetching/i.test(l) && /[A-Za-z]/.test(l));
        const bases = new Map();   // base slug -> { label, efforts: Map(effort -> {value,label}) }
        for (const line of [...new Set(lines)]) {
          const m = line.match(/^(\S+)\s+(.+)$/);
          if (!m) continue;
          const slug = m[1], label = m[2].trim();
          const em = slug.match(/^(.+)-(high|medium|low)$/i);
          if (em) {
            const base = em[1], effort = em[2].toLowerCase();
            const cleanLabel = label.replace(/\s*\((?:High|Medium|Low)\)\s*$/i, '').trim();
            if (!bases.has(base)) bases.set(base, { label: cleanLabel, efforts: new Map() });
            bases.get(base).efforts.set(effort, { value: effort, label: AGY_EFFORT_LABEL_ZH[effort] });
          } else if (!bases.has(slug)) {
            bases.set(slug, { label, efforts: new Map() });
          }
        }
        finish([...bases.entries()].map(([base, info]) => ({
          value: base,
          label: info.label,
          efforts: [...info.efforts.values()].sort((a, b) => AGY_EFFORT_ORDER[a.value] - AGY_EFFORT_ORDER[b.value])
        })));
      };
      p.onExit(parse);
      setTimeout(() => { try { p.kill(); } catch (e) {} parse(); }, 15000);
    } catch (e) { finish([]); }
  });
}
let _modelsCache = null, _modelsCacheTime = 0;
async function getCliModels(force) {
  if (!force && _modelsCache && (Date.now() - _modelsCacheTime < 3600000)) return _modelsCache;
  const config = loadProvidersConfig();
  const providers = [];
  for (const p of config.providers || []) {
    if (!detectProvider(p.id)) continue;
    let models = p.models || [];
    if (p.dynamic === 'agy') { try { models = await getAgyModels(); } catch (e) { models = []; } }
    if (models.length) providers.push({ id: p.id, label: p.label, icon: p.icon || 'cpu', models, efforts: p.efforts || [] });
  }
  _modelsCache = { providers };
  _modelsCacheTime = Date.now();
  return _modelsCache;
}
// agy requires --effort whenever the base model supports it (no implicit default) and
// rejects it outright for bases that don't. Look up the base's real `efforts` list (from
// getAgyModels, cached in _modelsCache) instead of hardcoding which bases support what.
function resolveGeminiEffort(agyModel, requestedEffort) {
  const providers = (_modelsCache && _modelsCache.providers) || [];
  const gp = providers.find(p => p.id === 'gemini');
  const modelInfo = gp && (gp.models || []).find(m => m.value === agyModel);
  const efforts = (modelInfo && modelInfo.efforts) || [];
  if (!efforts.length) return null;   // base doesn't support --effort
  const wanted = requestedEffort && requestedEffort !== 'default' && requestedEffort !== 'none' ? requestedEffort : '';
  if (wanted && efforts.some(e => e.value === wanted)) return wanted;
  if (efforts.some(e => e.value === 'medium')) return 'medium';
  return efforts[0].value;
}

initActiveProject();
// P4 (SPEC-plugin-contract.md §5): log what loaded, from where, at what trust level — at startup
// for the initial active workspace (workspace switches log again via getPlugins()'s callers if
// something inspects them; this line covers the common "did my plugin load" question).
try {
  const startupCtx = resolveWorkspace({ headers: {} });
  const startupPlugins = getPlugins(startupCtx);
  if (startupPlugins.length) {
    console.log('[plugins] loaded for ' + startupCtx.root + ':');
    startupPlugins.forEach(p => console.log('[plugins]   - ' + p.name + ' (source=' + p.source + ', trust=' + (p.trust || 'prompt') + ', enabled=' + p.enabled + (p.enabled ? '' : ', reason=' + p.disabledReason) + ')'));
  } else {
    console.log('[plugins] none found for ' + startupCtx.root);
  }
} catch (e) { console.error('[plugins] startup log failed:', e.message); }
loadLimitState();   // SPEC-resilient-cli Part B — restore CLI limit/reset state across restarts

// FAIL LOUDLY if the port is already taken. Without this, the global uncaughtException handler
// swallows EADDRINUSE — so a stale/zombie node still holding 3300 makes a "restart" silently
// keep serving OLD code (you think you restarted, but you're talking to the old server). Now a
// port conflict prints a clear message and exits, instead of pretending to run.
server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`\n[Harness] ✗ Port ${PORT} is ALREADY IN USE — another (old) portal is still running.`);
    console.error(`[Harness]   Kill it first, then restart:  PowerShell →  Get-Process node | Stop-Process -Force`);
    console.error(`[Harness]   (or: Get-NetTCPConnection -LocalPort ${PORT} | %{ Stop-Process -Id $_.OwningProcess -Force })\n`);
    process.exit(1);
  }
  console.error('[Harness] server error:', err);
  process.exit(1);
});
// If we just came back from a graceful restart, surface a one-time "restart complete" notice the
// frontend can show in chat (consumed here so it only fires once).
try {
  const marker = path.join(RELEASES_DIR, 'restart-pending.json');
  if (fs.existsSync(marker)) {
    const m = JSON.parse(fs.readFileSync(marker, 'utf8'));
    LAST_RESTART = {
      reason: m.reason || 'manual',
      requestedAt: m.requestedAt || null,
      version: readReleaseVersion(),
      completedBootId: BOOT_ID,
      completedAt: new Date().toISOString()
    };
    fs.unlinkSync(marker);
  }
} catch (e) { /* ignore — the notice is best-effort */ }
// SPEC-setup §12.2-3: exposed to the network with no token = anyone who can reach the port gets
// full control of this machine. Warn loudly (red) but don't block — respect the user's choice.
if (BIND === '0.0.0.0' && !PORTAL_TOKEN) {
  console.log('\x1b[41m\x1b[97m⚠  你正把完整電腦控制權暴露到網路上 (PORTAL_BIND=0.0.0.0)，且未設 PORTAL_TOKEN。請設 PORTAL_TOKEN，或改用 Tailscale／PORTAL_BIND=127.0.0.1。\x1b[0m');
}
// Dual-stack loopback: on Windows `localhost` resolves to IPv6 ::1 FIRST. Binding only to
// 127.0.0.1 means every browser connection to http://localhost:PORT stalls ~2s on the ::1
// attempt before falling back to IPv4 — the portal looks broken/slow when the server is fine.
// So when we're on IPv4 loopback, ALSO listen on the IPv6 loopback (::1) with the same handler.
// Still loopback-only: this does not expose anything to the network. Best-effort — if the box
// has no IPv6, we warn once and keep serving on IPv4.
let server6 = null;
if (BIND === '127.0.0.1' || BIND === 'localhost') {
  try {
    const handler = server.listeners('request')[0];
    server6 = http.createServer(handler);
    server6.on('error', (err) => {
      // Never fatal: IPv4 is the primary listener. EADDRINUSE here usually means another
      // portal grabbed ::1 — the IPv4 listener's own error handler already covers the real conflict.
      console.warn(`[Harness] IPv6 loopback listener unavailable (${err && err.code || err}); localhost may be slow — use http://127.0.0.1:${PORT}`);
      server6 = null;
    });
    server6.listen(PORT, '::1', () => {
      console.log(`[Worktable Portal] Also listening on http://[::1]:${PORT} (localhost dual-stack)`);
    });
  } catch (e) {
    console.warn('[Harness] could not start IPv6 loopback listener:', e.message);
  }
}
server.listen(PORT, BIND, () => {
  console.log(`[Worktable Portal] Running at http://localhost:${PORT} (bind: ${BIND})`);
  console.log(`[Worktable Portal] Active workspace: ${WORKSPACE_ROOT}`);
  console.log(`[Worktable Portal] HARNESS_HOME (shared data): ${HARNESS_HOME}`);
  console.log(`[Worktable Portal] Press Ctrl+C to terminate.`);
  // Start the scheduler loop (checks every 60s; also fires missed runs on startup).
  schedulerManager.start();
  // Telegram C&C: start outbound sink + inbound long-polling (no-op if not configured).
  telegramBot.start();
  // B4 / SCHED-11: now that every sink is registered (web above + telegram via telegramBot.start),
  // re-send notifications for any run that finished but didn't deliver before the last restart.
  try { schedulerManager.flushPendingDeliveries(); } catch (e) { console.error('[Scheduler] flushPendingDeliveries error:', e.message); }
  // SCHED-DEPLOY Z4: recover a postRun deploy that was in flight when this process got replaced.
  try { reconcilePendingDeploy(); } catch (e) { console.error('[Deploy] reconcilePendingDeploy boot error:', e.message); }
  // IDX-0 (SPEC-list-index.md §5.1): 開始接請求之後，背景核對每個已登錄工作區的清單目錄（對不上就重建）；不 await、不拖慢開機。
  try { const reg = loadRegistry(); listIndex.verifyAllOnBoot([HARNESS_HOME].concat((reg.projects || []).map(p => p.root))).catch(e => console.error('[ListIndex] boot verify error:', e.message)); } catch (e) { console.error('[ListIndex] boot verify error:', e.message); }
  // Reconcile orphaned recordings: deploy restarts portal and orphans the meeting_record.py child.
  // Any meeting still showing status=recording at boot has no live proc → mark aborted.
  try {
    const reg = loadRegistry();
    const roots = [HARNESS_HOME].concat((reg.projects || []).map(function(p) { return p.root; }));
    const now = new Date().toISOString();
    for (const root of roots) {
      const meetingsDir = path.join(root, '.harness', 'runtime', 'meetings');
      if (!fs.existsSync(meetingsDir)) continue;
      let entries = [];
      try { entries = fs.readdirSync(meetingsDir); } catch (e) { continue; }
      for (const id of entries) {
        const metaPath = path.join(meetingsDir, id, 'meta.json');
        try {
          const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
          if (meta && meta.status === 'recording') {
            const updated = Object.assign({}, meta, { status: 'aborted', finishedAt: now });
            fs.writeFileSync(metaPath, JSON.stringify(updated, null, 2), 'utf8');
            meetingsIndex.syncDir(path.join(meetingsDir, id));
            console.log('[Meeting] boot reconcile: ' + id + ' marked aborted (orphaned on restart)');
          }
        } catch (e) {}
      }
    }
  } catch (e) { console.error('[Meeting] boot reconcile error:', e.message); }
  // A release becomes "last-known-good" once it has run healthy for 30s. This lets a DEFERRED
  // deploy (where Deploy couldn't verify the live boot, because the server hadn't restarted yet)
  // still advance lkg — with no polling. If this version boot-crashes within 30s, lkg is left at the
  // previous good one, so the supervisor falls back correctly.
  if (/^v\d+$/.test(RUNNING_VERSION)) {
    const t = setTimeout(() => {
      try {
        const lkgPath = path.join(RELEASES_DIR, 'last-known-good.json');
        let cur = null;
        try { cur = JSON.parse(fs.readFileSync(lkgPath, 'utf8')).version; } catch (e) {}
        if (cur !== RUNNING_VERSION) {
          fs.writeFileSync(lkgPath, JSON.stringify({ version: RUNNING_VERSION, updatedAt: new Date().toISOString(), by: 'uptime' }));
          console.log(`[Harness] ${RUNNING_VERSION} healthy for 30s → recorded as last-known-good.`);
        }
      } catch (e) { /* best effort */ }
    }, 30000);
    if (t.unref) t.unref();
  }
});

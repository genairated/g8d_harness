// 回報給 Hana — 出錯自動建問題單（SPEC-issue-report.md §5.6／D4，IR4-AUTO-2）。classic <script>。
// 兩類會自動建單：① 平台跳出的「操作失敗」提示 showToast(msg,'error')；② 畫面程式當掉（issue-recorder 派發的 harness:uncaught-error）。
// 成功／一般提醒類提示不收。送件沿用手動回報的快照與格式（IssueReportUI._submit），多帶 auto 欄位。
// 防迴圈（硬規則）：自動回報本身失敗只准 console.warn，絕不呼叫 showToast(...,'error')；送件函式執行期間進來的錯誤提示一律不再觸發。
// 本檔任何一處出錯都不得影響平台：全部 try/catch。
(function () {
  'use strict';
  if (window.IssueAutoReport) return;

  var TAB_DEDUP_MS = 60 * 1000;          // 同一指紋 60 秒內本分頁不再送（伺服器端還有跨分頁去重）
  var FLOOD_WINDOW_MS = 10 * 60 * 1000;  // 洪水保護：同一分頁 10 分鐘內最多自動送 20 筆
  var FLOOD_MAX = 20;
  var MAX_MSG = 300;

  var seen = {};        // fingerprint -> 最近一次送出的時間
  var sentAt = [];      // 近 10 分鐘內的送件時間
  var floodWarned = false;
  var inSend = false;   // 送件函式執行期間（同步）進來的錯誤提示一律不再觸發，杜絕自己觸發自己

  function plain(s) { return String(s == null ? '' : s).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(); }
  function clip(s, n) { s = String(s == null ? '' : s); return s.length > n ? s.slice(0, n) : s; }

  // 正規化：把每次都不一樣的部分換成佔位，同一種錯誤才會得到同一個指紋
  function normalize(msg) {
    return plain(msg).toLowerCase()
      .replace(/\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?z?/g, '<ts>')   // 時間戳
      .replace(/\b(sched|run|sess|session|task|job)_[a-z0-9_-]+/g, '<id>')       // sched_／run_ 這類 id
      .replace(/https?:\/\/[^\s'")]+/g, '<url>')
      .replace(/[a-z]:\\[^\s'")]*/g, '<path>')                                   // Windows 路徑
      .replace(/(^|[\s(=:'"])\/[\w.\-/]{2,}/g, '$1<path>')                       // 類 Unix 路徑
      .replace(/\b0x[0-9a-f]+\b/g, '<hex>')
      .replace(/\b[0-9a-f]{6,}\b/g, '<hex>')                                     // 十六進位 id
      .replace(/\d+/g, '<n>');                                                   // 其餘數字
  }
  function currentView() {
    var m = /^\/app\/([^/]+)/.exec(location.pathname);
    if (m) { try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; } }
    return location.pathname;
  }
  // 所在畫面以「堆疊中的檔名」為準（錯誤常在使用者已切頁後才非同步冒出，當下路由會是別的畫面）：
  // 先找 /views/<名>.js（畫面檔）；再找 /app/<名>:行:欄（內嵌在殼層頁的程式，名稱＝該頁載入時的路徑）；都沒有才退回目前路由。
  function viewFromStack(stack) {
    var t = String(stack || '');
    var m = /\/views\/([\w.-]+?)\.m?js\b/.exec(t) || /\/app\/([^/:\s)]+)(?::\d+){1,2}/.exec(t);
    if (!m) return '';
    try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
  }
  function viewOf(stack) { return viewFromStack(stack) || currentView(); }
  function fingerprintOf(source, msg, view) { return source + '|' + normalize(msg) + '|' + (view || currentView()); }

  function allowed(fp) {
    var now = Date.now();
    if (seen[fp] && now - seen[fp] < TAB_DEDUP_MS) return false;
    sentAt = sentAt.filter(function (t) { return now - t < FLOOD_WINDOW_MS; });
    if (sentAt.length >= FLOOD_MAX) {
      if (!floodWarned) { floodWarned = true; try { console.warn('[issue-auto-report] 10 分鐘內已自動回報 ' + FLOOD_MAX + ' 筆，暫停自動回報（手動回報不受影響）'); } catch (e) {} }
      return false;
    }
    floodWarned = false;
    seen[fp] = now; sentAt.push(now);
    return true;
  }

  function nowText() { var d = new Date(), p = function (n) { return String(n).padStart(2, '0'); }; return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()); }

  function send(source, message, extra, stack) {
    var msg = clip(plain(message) || '（沒有訊息）', MAX_MSG);
    var view = viewOf(stack);
    var fp = fingerprintOf(source, msg, view);
    if (!allowed(fp)) return;
    var label = source === 'uncaught' ? '畫面程式錯誤' : '操作失敗提示';
    var description = label + '：' + msg + '\n所在畫面：' + view + '（' + location.pathname + location.search + '）\n發生時間：' + nowText() + (extra ? '\n' + extra : '');
    var auto = { source: source, fingerprint: fp, message: msg };
    inSend = true;
    var p;
    try {
      if (window.IssueReportUI && typeof window.IssueReportUI._submit === 'function' && typeof window.IssueReportUI.collectContext === 'function') {
        var snap = null; try { snap = window.IssueRecorder ? window.IssueRecorder.snapshot() : null; } catch (e) {}
        var ctx = window.IssueReportUI.collectContext(); if (ctx) ctx.view = view;
        p = window.IssueReportUI._submit({ type: 'bug', title: msg, description: description, pick: null, images: [], snap: snap, ctx: ctx, auto: auto });
      } else {
        // 外掛獨立頁沒有錄製器與回報小窗：只送最基本的資訊（仍帶工作區標頭）
        p = (window.apiFetch || fetch)('/api/issues', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'bug', title: msg, description: description, route: location.pathname + location.search, view: view, env: { userAgent: navigator.userAgent, viewport: window.innerWidth + 'x' + window.innerHeight }, auto: auto }) })
          .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status)); return j.id; }); });
      }
    } catch (e) { inSend = false; try { console.warn('[issue-auto-report] 自動回報失敗：', e && e.message || e); } catch (x) {} return; }
    inSend = false;
    Promise.resolve(p).then(function (id) {
      try { if (typeof window.refreshIssueBadge === 'function') window.refreshIssueBadge(); } catch (e) {}
      try { window.dispatchEvent(new CustomEvent('harness:issue-created', { detail: { id: id, auto: true } })); } catch (e) {}
    }, function (e) {
      try { console.warn('[issue-auto-report] 自動回報失敗（不再提示、不重試）：', e && e.message || e); } catch (x) {}
    });
  }

  function onToast(message, stack) { if (inSend) return; send('toast', message, '', stack); }
  function onUncaught(e) { if (inSend) return; var d = (e && e.detail) || {}; send('uncaught', d.message || 'Error', d.source ? '來源檔：' + clip(d.source, 200) : '', (d.stack || '') + '\n' + (d.source || '')); }

  // 包住 showToast：原本的提示照常顯示，type==='error' 時另外送自動回報
  function wrap() {
    try {
      var orig = window.showToast;
      if (typeof orig !== 'function' || orig.__irAuto) return;
      var w = function (message, type) {
        var r = orig.apply(this, arguments);
        try { if (type === 'error') { var st = ''; try { st = String(new Error().stack || ''); } catch (x) {} onToast(message, st); } } catch (e) {}
        return r;
      };
      w.__irAuto = true;
      window.showToast = w;
    } catch (e) { try { console.warn('[issue-auto-report] 包裝 showToast 失敗：', e && e.message || e); } catch (x) {} }
  }
  wrap();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wrap);
  window.addEventListener('load', wrap);

  window.addEventListener('harness:uncaught-error', onUncaught);
  // 沒有錄製器（外掛獨立頁）時，自己接最基本的未捕捉錯誤；有錄製器就由它派發事件，不重複註冊收集器
  if (!window.IssueRecorder) {
    window.addEventListener('error', function (e) { if (e && (!e.target || e.target === window)) onUncaught({ detail: { message: e.message || (e.error && e.error.message) || 'Error', source: e.filename || '' } }); });
    window.addEventListener('unhandledrejection', function (e) { var r = e && e.reason; onUncaught({ detail: { message: 'Unhandled rejection: ' + (r && r.message || String(r)) } }); });
  }

  window.IssueAutoReport = { _normalize: normalize, _fingerprint: fingerprintOf, _viewFromStack: viewFromStack };
})();

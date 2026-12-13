// SPEC-barcode-teleprompter.md §4.1 / D5（BT3）：提詞器語音跟讀。
// 兩塊：① 判定邏輯（純函式，沒有 DOM／瀏覽器依賴，可用 node 直接測）；② 辨識器包裝（只在瀏覽器用，斷線自動重啟）。
// 速度優先、不求精準：認到「這一行大部分的字」＋「這一行最後一個字（不含標點）」就算唸完這一行。

const CN_DIGIT = { '〇': '0', '零': '0', '一': '1', '二': '2', '兩': '2', '三': '3', '四': '4', '五': '5', '六': '6', '七': '7', '八': '8', '九': '9' };

// 單字正規化：全形→半形、轉小寫、中文單字數字→阿拉伯數字；標點與空白回傳 ''。
function normChar(ch) {
  const c = ch.normalize('NFKC').toLowerCase();
  let out = '';
  for (const x of c) {
    if (CN_DIGIT[x]) out += CN_DIGIT[x];
    else if (/[\p{L}\p{N}]/u.test(x)) out += x;
  }
  return out;
}

// 把一行講稿拆成「可比對的字」。回傳 { norm, map }：norm＝正規化後的字串（逐字元），map[i]＝norm 第 i 個字在原文的字元索引（供畫面上色）。
export function prepLine(text) {
  const src = Array.from(String(text == null ? '' : text));   // 以碼點為單位，避免代理對被拆開
  let norm = ''; const map = [];
  src.forEach((ch, idx) => { for (const x of normChar(ch)) { norm += x; map.push(idx); } });
  return { norm, map, chars: src };
}
export function normalizeSpoken(s) { return prepLine(s).norm; }

// 比對一行與一段辨識文字。回傳：
//   mask[i]  這行第 i 個「可比對字」有沒有被認到
//   ratio    認到的比例；lastHit 最後一個字有沒有認到；end 最後一個認到的字在 spoken 裡的結尾位置（給下一行當起點）
//   ok       是否判定「這行唸完了」
// sensitivity 0～1：越高越寬鬆（需要的比例越低）。預設 0.8 ≈ 需認到約 58%。
export function matchLine(lineNorm, spokenNorm, sensitivity) {
  const a = Array.from(lineNorm), b = Array.from(spokenNorm), n = a.length, m = b.length;
  const mask = new Array(n).fill(false);
  if (n === 0) return { mask, ratio: 1, lastHit: true, end: 0, ok: true, empty: true };
  if (m === 0) return { mask, ratio: 0, lastHit: false, end: 0, ok: false };
  // 後綴 LCS 表，再由前往後走，取「最靠左」的對齊（這樣 end 不會多吃到下一行開頭的字）
  const w = m + 1, dp = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    dp[i * w + j] = a[i] === b[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
  let i = 0, j = 0, hits = 0, end = 0;
  while (i < n && j < m) {
    if (a[i] === b[j] && dp[i * w + j] === dp[(i + 1) * w + j + 1] + 1) { mask[i] = true; hits++; end = j + 1; i++; j++; }
    else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) i++;
    else j++;
  }
  const ratio = hits / n, lastHit = mask[n - 1];
  const s = Math.min(1, Math.max(0, sensitivity == null ? 0.8 : Number(sensitivity)));
  const need = n <= 2 ? 1 : Math.min(1, 0.9 - 0.4 * s);   // 太短的行（≤2 字）要全對，否則一句「好」就誤翻
  return { mask, ratio, lastHit, end, ok: lastHit && ratio >= need - 1e-9 };
}

// 跟讀狀態機：持有「目前行」與「已消耗的辨識文字位置」。
//   setLine(text, { skip })   換目前行；skip＝true（手動翻頁）時，之前聽到的全部丟掉，從新位置重新開始跟
//   feed(spoken)              餵「本次辨識連線到目前為止的累積文字」；回傳 { mask, ratio, advanced }
//   newSession()              辨識重新連線（累積文字從頭算）
export function createFollower(opts) {
  const o = opts || {};
  let line = prepLine(''), offset = 0, lastLen = 0, lastSpoken = '', last = null;
  const WIN_MIN = 24;
  function run() {
    const rest = lastSpoken.slice(Math.min(offset, lastSpoken.length));
    const cap = Math.max(WIN_MIN, line.norm.length * 2 + 10);   // 只看最近一小段，避免閒聊裡的常用字湊出假比對
    const cut = Math.max(0, rest.length - cap);
    const r = matchLine(line.norm, rest.slice(cut), o.sensitivity);
    r.end += cut;
    return r;
  }
  return {
    setLine(text, opt) {
      line = prepLine(text);
      if (opt && opt.skip) offset = lastLen;
      last = null;
    },
    newSession() { offset = 0; lastLen = 0; lastSpoken = ''; last = null; },
    feed(spoken) {
      lastSpoken = normalizeSpoken(spoken); lastLen = lastSpoken.length;
      if (offset > lastLen) offset = 0;   // 辨識文字被修正得比已消耗的位置還短 → 保守從頭算
      const r = run(); last = r;
      if (r.ok) { offset += r.end; }
      return { mask: r.mask, ratio: r.ratio, lastHit: r.lastHit, advanced: !!r.ok, empty: !!r.empty };
    },
    setSensitivity(v) { o.sensitivity = v; },
    get line() { return line; },
    get offset() { return offset; },
    get last() { return last; },
  };
}

// ── 辨識器包裝（瀏覽器）──────────────────────────────────────────────────────
export function speechSupported(win) {
  const w = win || (typeof window !== 'undefined' ? window : null);
  return !!(w && (w.SpeechRecognition || w.webkitSpeechRecognition));
}

// onText(fullText, isFinal)  本次連線的累積文字；onNewSession() 連線重啟（累積文字從頭算）
// onState(state, detail)     'listening' | 'restarting' | 'denied' | 'nomic' | 'network' | 'unsupported' | 'stopped'
export function createRecognizer({ lang, win, onText, onNewSession, onState }) {
  const w = win || window;
  const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
  const say = (s, d) => { try { onState && onState(s, d); } catch (_) { /* ignore */ } };
  if (!Ctor) { return { start() { say('unsupported'); }, stop() {}, get running() { return false; } }; }
  let rec = null, want = false, fast = 0, timer = null, fatal = false;
  function spawn() {
    clearTimeout(timer); timer = null;
    if (!want) return;
    const t0 = Date.now();
    try { onNewSession && onNewSession(); } catch (_) { /* ignore */ }
    rec = new Ctor();
    rec.lang = lang || 'zh-TW'; rec.continuous = true; rec.interimResults = true; rec.maxAlternatives = 1;
    rec.onstart = () => say('listening');
    rec.onresult = (ev) => {
      let text = '', fin = true;
      for (let i = 0; i < ev.results.length; i++) { text += ev.results[i][0].transcript; if (!ev.results[i].isFinal) fin = false; }
      fast = 0;
      try { onText && onText(text, fin); } catch (_) { /* ignore */ }
    };
    rec.onerror = (ev) => {
      const e = ev && ev.error;
      if (e === 'not-allowed' || e === 'service-not-allowed') { fatal = true; want = false; say('denied', e); }
      else if (e === 'audio-capture') { fatal = true; want = false; say('nomic', e); }
      else if (e === 'network') say('network', e);   // 繼續重試
      // no-speech／aborted：安靜重啟
    };
    rec.onend = () => {
      rec = null;
      if (!want || fatal) { if (!fatal) say('stopped'); return; }
      fast = (Date.now() - t0 < 1500) ? fast + 1 : 0;   // 連線一下就斷：逐次拉長等待，避免狂重啟
      if (fast > 8) { want = false; say('network', 'too-many-restarts'); return; }
      say('restarting');
      timer = setTimeout(spawn, Math.min(2500, 250 * (fast + 1)));
    };
    try { rec.start(); } catch (e) { rec = null; timer = setTimeout(spawn, 600); }
  }
  return {
    start() { if (want) return; want = true; fatal = false; fast = 0; spawn(); },
    stop() { want = false; clearTimeout(timer); timer = null; if (rec) { try { rec.abort(); } catch (_) { /* ignore */ } } },
    get running() { return want; },
  };
}

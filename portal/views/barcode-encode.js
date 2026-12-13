// 條碼產生器的純函式（無 DOM 依賴，Node 與瀏覽器都能跑，方便解碼驗證）— SPEC-barcode-teleprompter.md §3.3。
// CODE39 自寫編碼；QR 用 portal/vendor/qrcode-generator（由呼叫端傳入，離線可用）。
// 輸出的 SVG 固定白底黑條（掃描器需要深色條紋在淺色底上，深色模式也不反白）。

// 每個字元 9 個元素（條空交替、b s b s b s b s b），'1'＝寬、'0'＝窄。
const C39 = {
  '0': '000110100', '1': '100100001', '2': '001100001', '3': '101100000', '4': '000110001', '5': '100110000', '6': '001110000', '7': '000100101', '8': '100100100', '9': '001100100',
  'A': '100001001', 'B': '001001001', 'C': '101001000', 'D': '000011001', 'E': '100011000', 'F': '001011000', 'G': '000001101', 'H': '100001100', 'I': '001001100', 'J': '000011100',
  'K': '100000011', 'L': '001000011', 'M': '101000010', 'N': '000010011', 'O': '100010010', 'P': '001010010', 'Q': '000000111', 'R': '100000110', 'S': '001000110', 'T': '000010110',
  'U': '110000001', 'V': '011000001', 'W': '111000000', 'X': '010010001', 'Y': '110010000', 'Z': '011010000', '-': '010000101', '.': '110000100', ' ': '011000100', '*': '010010100',
  '$': '010101000', '/': '010100010', '+': '010001010', '%': '000101010',
};
const C39_HINT = 'CODE39 只支援英文大寫、數字與 - . 空白 $ / + %';
const WIDE = 3, NARROW = 1, GAP = 1, QUIET = 10;

// 值驗證：回 { ok, reason?, bad:[不支援的字元] }。'*' 是起訖符號，不能出現在值裡。
function validateValue(format, value) {
  const v = String(value == null ? '' : value);
  if (!v) return { ok: false, empty: true, bad: [], reason: '值是空的' };
  if (format === 'QR') {
    const bytes = typeof TextEncoder !== 'undefined' ? new TextEncoder().encode(v).length : v.length;
    return bytes > 1800 ? { ok: false, bad: [], reason: 'QR Code 內容過長（超過 1800 位元組）' } : { ok: true, bad: [] };
  }
  const bad = [];
  for (const ch of v) if (ch === '*' || !C39[ch]) { if (!bad.includes(ch)) bad.push(ch); }
  if (bad.length) return { ok: false, bad, reason: '含 CODE39 不支援的字元：' + bad.join(' ') };
  return { ok: true, bad: [] };
}

// CODE39 → 寬窄序列（含起訖 *），給繪圖與測試共用：[{bar:bool, w:1|3}, …]（字元間隔以 gap 項表示）。
function code39Elements(value) {
  const out = [];
  const s = '*' + value + '*';
  let first = true;
  for (const ch of s) {
    if (!first) out.push({ bar: false, w: GAP });
    first = false;
    const p = C39[ch];
    for (let i = 0; i < 9; i++) out.push({ bar: i % 2 === 0, w: p[i] === '1' ? WIDE : NARROW });
  }
  return out;
}

function escAttr(s) { return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }

// 回傳 SVG 字串（只有條，文字由呼叫端放在 HTML 裡）。value 必須先通過 validateValue。
function code39Svg(value, opts) {
  const height = (opts && opts.height) || 60;
  let x = QUIET, rects = '';
  for (const el of code39Elements(value)) {
    if (el.bar) rects += '<rect x="' + x + '" y="0" width="' + el.w + '" height="40"/>';
    x += el.w;
  }
  const total = x + QUIET;
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + ' 40" preserveAspectRatio="none" width="100%" height="' + height + '" role="img" aria-label="CODE39 ' + escAttr(value) + '">'
    + '<rect width="' + total + '" height="40" fill="#fff"/><g fill="#000" shape-rendering="crispEdges">' + rects + '</g></svg>';
}

// QR：qrLib 是 qrcode-generator 的 default export。回傳 { svg, count, isDark } 或丟錯（內容過長）。
function qrMatrix(value, qrLib) {
  if (typeof TextEncoder !== 'undefined') qrLib.stringToBytes = s => Array.from(new TextEncoder().encode(s));
  const qr = qrLib(0, 'M');
  qr.addData(String(value), 'Byte');
  qr.make();
  return qr;
}
function qrSvg(value, qrLib) {
  const qr = qrMatrix(value, qrLib);
  const n = qr.getModuleCount(), Q = 4, size = n + Q * 2;
  let d = '';
  for (let r = 0; r < n; r++) {
    let c = 0;
    while (c < n) {
      if (!qr.isDark(r, c)) { c++; continue; }
      let e = c; while (e < n && qr.isDark(r, e)) e++;
      d += 'M' + (c + Q) + ' ' + (r + Q) + 'h' + (e - c) + 'v1h-' + (e - c) + 'z';
      c = e;
    }
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + size + ' ' + size + '" role="img" aria-label="QR Code ' + escAttr(value) + '">'
    + '<rect width="' + size + '" height="' + size + '" fill="#fff"/><path d="' + d + '" fill="#000" shape-rendering="crispEdges"/></svg>';
}

// CSV：UTF-8 含 BOM（Excel 開中文不亂碼）、CRLF、欄位含逗號／引號／換行時加引號。
function csvCell(v) {
  const s = String(v == null ? '' : v);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function toCsv(set) {
  const fmt = set.format === 'QR' ? 'QR Code' : 'CODE39';
  const rows = [['序號', '值', '格式']].concat((set.items || []).map((it, i) => [i + 1, it.value, fmt]));
  return '﻿' + rows.map(r => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

export { C39, C39_HINT, validateValue, code39Elements, code39Svg, qrMatrix, qrSvg, toCsv };

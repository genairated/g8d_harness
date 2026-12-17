// 博杯外掛「畫面」冒煙測：在隔離埠 3399 起一個只服務這支 view 模組的極小頁面（不是 Harness server），
// 用 Playwright 模擬「按住左鍵 → 甩動 → 放開」，截圖四個時點：待命 / 握在手上 / 筊在跳 / 結果公布。
// 另外驗：語音勾勾（唸出來）會用到該角色設定的嗓音/速度/音高、觸控也能拿起筊、嗓音面板打得開。
// apiFetch 被 stub 掉（config 讀真的 roles.json，divine 回固定台詞）→ 不燒任何 token。
// speechSynthesis 也被 stub（假嗓音清單 + 攔下 speak）→ 不會真的發出聲音，但能驗到挑了哪個嗓音。
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 3399;
const PLUGIN = path.resolve(__dirname, '..', 'global-knowledge', 'plugins', 'bobei');
const OUT = path.resolve(__dirname, '..', '_tmp', 'bobei');
fs.mkdirSync(OUT, { recursive: true });

const PAGE = `<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8">
<style>html,body{margin:0;height:100%;background:#111}#view-root{position:absolute;inset:0}</style>
</head><body><div id="view-root"></div>
<script type="module">
const cfg = ${JSON.stringify(JSON.parse(fs.readFileSync(path.join(PLUGIN, 'roles.json'), 'utf8')))};
window.apiFetch = async (p) => {
  if (p.indexOf('/config') >= 0) return { ok:true, json: async () => ({
    model: cfg.model, outcomes: cfg.outcomes, tts: cfg.tts, scope: 'shared',
    roles: cfg.roles.map(r => ({ id:r.id, name:r.name, emoji:r.emoji, catchphrase:r.catchphrase, tts:r.tts||null }))
  })};
  return { ok:true, json: async () => ({ text:'（測試用固定台詞）\\n此事可行，然需加一層抽象。', source:'fallback', note:'visual test' })};
};
// 假嗓音清單（模擬一台 Windows + Edge：有線上自然嗓音也有系統內建）＋攔下 speak
window.__spoken = [];
const FAKE = [
  { name:'Microsoft Zhiwei - Chinese (Traditional, Taiwan)', lang:'zh-TW' },
  { name:'Microsoft Yating - Chinese (Traditional, Taiwan)', lang:'zh-TW' },
  { name:'Microsoft HsiaoChen Online (Natural) - Chinese (Taiwan)', lang:'zh-TW' },
  { name:'Microsoft YunJhe Online (Natural) - Chinese (Taiwan)', lang:'zh-TW' },
  { name:'Microsoft Xiaoxiao Online (Natural) - Chinese (Mainland)', lang:'zh-CN' },
  { name:'Microsoft Yunjian Online (Natural) - Chinese (Mainland)', lang:'zh-CN' },
  { name:'Microsoft Yunxi Online (Natural) - Chinese (Mainland)', lang:'zh-CN' },
  { name:'Microsoft Yunyang Online (Natural) - Chinese (Mainland)', lang:'zh-CN' },
  { name:'Google US English', lang:'en-US' }
];
// 真的 SpeechSynthesisUtterance 只收真的 SpeechSynthesisVoice（沒法在測試裡造），所以整個換成假的
window.SpeechSynthesisUtterance = class { constructor(t) { this.text = t; this.voice = null; this.lang = ''; this.rate = 1; this.pitch = 1; } };
const synth = window.speechSynthesis;
synth.getVoices = () => FAKE;
synth.speak = (u) => { window.__spoken.push({ text:u.text, voice:u.voice ? u.voice.name : null, lang:u.lang, rate:u.rate, pitch:u.pitch }); };
synth.cancel = () => {};
const mod = await import('/bobei.js');
mod.mount(document.getElementById('view-root'), { workspace:'test', apiFetch: window.apiFetch });
window.__ctx = () => mod.getChatContext();
window.__phase = () => (document.querySelector('.bobei-banner') || {}).className;
</script></body></html>`;

const server = http.createServer((req, res) => {
  if (req.url === '/' ) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
  if (req.url === '/bobei.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(PLUGIN, 'views', 'bobei.js')));
  }
  res.writeHead(404); res.end();
});

// 用合成的 PointerEvent 模擬手指：Playwright 的 touchscreen 只會 tap，沒有「按住拖曳」
async function touchDrag(page, pts) {
  await page.evaluate(async (pts) => {
    const stage = document.querySelector('#bobei-stage');
    const fire = (type, x, y) => stage.dispatchEvent(new PointerEvent(type, {
      bubbles: true, cancelable: true, clientX: x, clientY: y,
      pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1
    }));
    const wait = ms => new Promise(r => setTimeout(r, ms));
    fire('pointerdown', pts[0][0], pts[0][1]);
    await wait(60);
    for (const [x, y] of pts.slice(1)) { fire('pointermove', x, y); await wait(45); }
    const last = pts[pts.length - 1];
    fire('pointerup', last[0], last[1]);
  }, pts);
}

// 等到「手回到待命位置」才可以再擲（phase 回 idle 時 parkHand 會加回 .idle）
async function waitIdle(page) {
  await page.waitForFunction(() => document.querySelector('#bobei-hand').classList.contains('idle'), { timeout: 10000 });
}
// 結果公布的字樣只顯示 2.1 秒就開始淡出，所以 show 或 gone 都算公布過了
async function waitRevealed(page) {
  await page.waitForFunction(() => /show|gone/.test(document.querySelector('.bobei-banner').className), { timeout: 10000 });
}

(async () => {
  const { chromium } = require('playwright');
  await new Promise(r => server.listen(PORT, r));
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, hasTouch: true });
  const errors = [];
  page.on('pageerror', e => errors.push(String(e.message)));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  await page.goto('http://127.0.0.1:' + PORT + '/');
  await page.waitForSelector('.bobei-root');
  await page.waitForTimeout(600);
  const roleCount = await page.$$eval('#bobei-role option', o => o.length);
  const ttsDefault = await page.$eval('#bobei-tts', n => n.checked);
  await page.screenshot({ path: path.join(OUT, '1-idle.png') });

  // 按住左鍵拿起筊 → 甩一下
  await page.mouse.move(520, 420);
  await page.mouse.down();
  await page.waitForTimeout(120);
  for (const [x, y] of [[560, 400], [620, 370], [700, 345], [790, 330]]) {
    await page.mouse.move(x, y);
    await page.waitForTimeout(45);
  }
  const heldWhileDragging = await page.$eval('#bobei-hand', n => !n.classList.contains('idle'));
  await page.screenshot({ path: path.join(OUT, '2-holding.png') });
  await page.mouse.up();
  await page.waitForTimeout(380);
  const tumbling = await page.evaluate(() => window.__phase());
  await page.screenshot({ path: path.join(OUT, '3-tumbling.png') });

  // 等落定＋結果彈出
  await page.waitForFunction(() => document.querySelector('.bobei-banner').className.indexOf('show') >= 0, { timeout: 8000 });
  await page.waitForTimeout(500);
  await page.screenshot({ path: path.join(OUT, '4-result.png') });

  const resultName = await page.$eval('.bobei-banner .name', n => n.textContent);
  const resultFaces = await page.$eval('.bobei-banner .faces', n => n.textContent);
  const say = await page.$eval('#bobei-say', n => n.textContent);
  const chatCtx = await page.evaluate(() => window.__ctx());
  const spoken = await page.evaluate(() => window.__spoken);

  // 結果字樣與筊面必須一致（陽陽=笑筊 / 陰陰=陰筊 / 陽陰=聖筊）
  const f = resultFaces.split(' ').filter(Boolean);
  const expect = f[0] === f[1] ? (f[0] === '陽' ? '笑筊' : '陰筊') : '聖筊';

  // 語音：預設勾著 → 結果公布後應該唸過一次，且用的是「程式之神」設定的嗓音/速度/音高
  const roles = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'roles.json'), 'utf8')).roles;
  const codeGod = roles.find(r => r.id === 'code-god');

  // 取消勾選後再擲一次：不該再唸
  await waitIdle(page);
  await page.uncheck('#bobei-tts');
  await page.evaluate(() => { window.__spoken.length = 0; });
  await touchDrag(page, [[500, 430], [560, 400], [640, 360], [730, 335]]);
  await waitRevealed(page);
  const touchFaces = await page.$eval('.bobei-banner .faces', n => n.textContent.trim());
  const spokenAfterUncheck = await page.evaluate(() => window.__spoken.length);
  await page.screenshot({ path: path.join(OUT, '5-touch-result.png') });

  // 換一個角色、重新勾選，驗「每個角色吃自己的嗓音」
  await waitIdle(page);
  await page.check('#bobei-tts');
  await page.selectOption('#bobei-role', 'client-empress');
  await page.evaluate(() => { window.__spoken.length = 0; });
  await page.mouse.move(520, 430); await page.mouse.down();
  for (const [x, y] of [[570, 400], [650, 365], [740, 340]]) { await page.mouse.move(x, y); await page.waitForTimeout(45); }
  await page.mouse.up();
  await waitRevealed(page);
  await page.waitForTimeout(200);
  const spoken2 = await page.evaluate(() => window.__spoken);
  const empress = roles.find(r => r.id === 'client-empress');

  // 嗓音面板
  await page.click('#bobei-voices-btn');
  await page.waitForTimeout(200);
  const panelShown = await page.$eval('#bobei-voices', n => n.classList.contains('show'));
  const panelRows = await page.$$eval('#bobei-voices tbody tr', r => r.length);
  const panelMiss = await page.$$eval('#bobei-voices td.miss', r => r.length);
  await page.screenshot({ path: path.join(OUT, '6-voices-panel.png') });

  console.log('角色數：' + roleCount);
  console.log('筊面：' + resultFaces + ' → 公布：' + resultName + '（應為 ' + expect + '）');
  console.log('回答：' + say.replace(/\n/g, ' / '));
  console.log('唸出來（第一次，程式之神）：' + JSON.stringify(spoken));
  console.log('唸出來（換甲方娘娘）：' + JSON.stringify(spoken2));
  console.log('頭像脈絡：' + JSON.stringify(chatCtx));
  console.log('截圖：' + OUT);

  let fail = 0;
  const check = (n, ok, extra) => { console.log((ok ? 'PASS ' : 'FAIL ') + n + (extra ? ' — ' + extra : '')); if (!ok) fail++; };
  check('下拉選單有 10 位', roleCount === 10);
  check('語音勾勾預設跟著設定檔 tts.enabled', ttsDefault === true);
  check('拖曳時手跟著走（不是停在中央）', heldWhileDragging);
  check('擲出瞬間結果字樣先藏起來', tumbling === 'bobei-banner');
  check('公布的筊名與筊面一致', resultName === expect);
  check('回答區有內容', say.indexOf('測試用固定台詞') >= 0);
  check('勾了「唸出來」會唸一次', spoken.length === 1, JSON.stringify(spoken));
  check('唸的內容就是回答', spoken.length === 1 && spoken[0].text.indexOf('測試用固定台詞') >= 0);
  // 這個 context 的 UA 是 Chrome → 應該吃 browsers.chrome 的候選（程式之神＝Zhiwei）
  check('用了程式之神在 Chrome 的嗓音（Zhiwei）',
    spoken.length === 1 && /Zhiwei/.test(spoken[0].voice || ''), spoken[0] && spoken[0].voice);
  check('速度/音高吃角色設定', spoken.length === 1
    && spoken[0].rate === codeGod.tts.rate && spoken[0].pitch === codeGod.tts.pitch);
  check('觸控（手指按住拖曳）也能擲出筊', /^[陽陰] [陽陰]$/.test(touchFaces), touchFaces);
  check('取消勾選就不唸', spokenAfterUncheck === 0, 'spoken=' + spokenAfterUncheck);
  check('換角色就換嗓音（甲方娘娘在 Chrome＝Yating）',
    spoken2.length === 1 && /Yating/.test(spoken2[0].voice || ''), spoken2[0] && spoken2[0].voice);
  check('換角色也換速度/音高', spoken2.length === 1
    && spoken2[0].rate === empress.tts.rate && spoken2[0].pitch === empress.tts.pitch);
  check('getChatContext 回報當前角色與結果', !!chatCtx && chatCtx.kind === 'bobei' && chatCtx.label.indexOf(resultName) >= 0);
  check('嗓音面板打得開、列出每個角色', panelShown && panelRows === 10, 'rows=' + panelRows);
  check('嗓音面板：候選都找得到（沒有紅字）', panelMiss === 0, 'miss=' + panelMiss);
  check('沒有 JS 錯誤', errors.length === 0);
  if (errors.length) console.log(errors.join('\n'));

  // 換成 Edge 的 UA 再擲一次：同一位角色應該改吃 browsers.edge 的候選（程式之神＝YunJhe）
  const edgeCtx = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0'
  });
  const edgePage = await edgeCtx.newPage();
  await edgePage.goto('http://127.0.0.1:' + PORT + '/');
  await edgePage.waitForSelector('.bobei-root');
  await edgePage.waitForTimeout(600);
  await edgePage.mouse.move(520, 420); await edgePage.mouse.down();
  for (const [x, y] of [[570, 395], [650, 360], [750, 335]]) { await edgePage.mouse.move(x, y); await edgePage.waitForTimeout(45); }
  await edgePage.mouse.up();
  await waitRevealed(edgePage);
  await edgePage.waitForTimeout(150);
  const spokenEdge = await edgePage.evaluate(() => window.__spoken);
  console.log('唸出來（Edge UA，程式之神）：' + JSON.stringify(spokenEdge));
  check('Edge 吃 browsers.edge 的候選（程式之神＝YunJhe）',
    spokenEdge.length === 1 && /YunJhe/.test(spokenEdge[0].voice || ''), spokenEdge[0] && spokenEdge[0].voice);
  await edgeCtx.close();

  await browser.close();
  server.close();
  console.log(fail === 0 ? '\nALL PASS' : '\n' + fail + ' FAILED');
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('ERROR', e); server.close(); process.exit(1); });

// 博杯外掛後端冒煙測：只把「plugin 路由 + ApiRouter.mount 的擺放方式」鏡射到隔離埠 3399，
// 不起第二顆完整 server（避免 scheduler/Telegram 副作用）。測完自己關掉。
const http = require('http');
const path = require('path');
const { ApiRouter } = require('./api-router');

const PORT = 3399;
const WS = path.resolve(__dirname, '..');
const register = require('../global-knowledge/plugins/bobei/server/bobei.js');

const router = new ApiRouter();
router.mount('bobei', register, () => ({ root: WS }));

const server = http.createServer((req, res) => {
  const url = require('url').parse(req.url, true);
  if (!router.dispatch(req, res, url.pathname, url)) {
    res.writeHead(404); res.end('nope');
  }
});

function req(method, p, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, res => {
      let out = '';
      res.on('data', d => out += d);
      res.on('end', () => resolve({ status: res.statusCode, body: out }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  await new Promise(r => server.listen(PORT, r));
  let fail = 0;
  const check = (name, ok, extra) => { console.log((ok ? 'PASS ' : 'FAIL ') + name + (extra ? ' — ' + extra : '')); if (!ok) fail++; };

  const cfg = await req('GET', '/api/x/bobei/config');
  let c = null;
  try { c = JSON.parse(cfg.body); } catch (e) {}
  check('GET /config 200', cfg.status === 200, 'status=' + cfg.status);
  check('/config 有 10 位角色', !!c && c.roles && c.roles.length === 10, c && c.roles ? ('got ' + c.roles.length) : cfg.body.slice(0, 120));
  check('/config 有 3 種筊象', !!c && c.outcomes && c.outcomes.length === 3);
  check('/config 不外洩 fallback 台詞', !!c && c.roles && c.roles.every(r => !r.fallback));

  // 語音設定要送到前端（全域 tts + 每個角色自己的 tts）
  check('/config 帶全域 tts 設定', !!c && !!c.tts && typeof c.tts.enabled === 'boolean' && !!c.tts.browsers);
  check('/config 每位角色都有 tts', !!c && c.roles && c.roles.every(r => r.tts && r.tts.browsers && r.tts.browsers.edge));
  check('/config 標明設定來源 scope', !!c && c.scope === 'shared', c && c.scope);

  // 工作區覆寫：另起一個隔離埠，workspace 指到臨時目錄，驗證「共用為底、工作區疊上」
  const fs = require('fs');
  const os = require('os');
  const tmpWs = fs.mkdtempSync(path.join(os.tmpdir(), 'bobei-ws-'));
  fs.mkdirSync(path.join(tmpWs, '.harness', 'bobei'), { recursive: true });
  fs.writeFileSync(path.join(tmpWs, '.harness', 'bobei', 'roles.json'), JSON.stringify({
    model: 'off',
    tts: { enabled: false },
    roles: [
      { id: 'code-god', name: '程式之神（本工作區）', tts: { rate: 0.5 } },
      { id: 'local-only', name: '本地土地公', emoji: '🧧', catchphrase: '免驚', fallback: { sheng: '免驚，照做。' } }
    ]
  }), 'utf8');
  const router2 = new ApiRouter();
  router2.mount('bobei', register, () => ({ root: tmpWs }));
  const server2 = http.createServer((rq, rs) => {
    const u = require('url').parse(rq.url, true);
    if (!router2.dispatch(rq, rs, u.pathname, u)) { rs.writeHead(404); rs.end('nope'); }
  });
  await new Promise(r => server2.listen(3398, r));
  const req2 = (method, p, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port: 3398, path: p, method, headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {} }, res => {
      let out = ''; res.on('data', d => out += d); res.on('end', () => resolve({ status: res.statusCode, body: out }));
    });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
  const wcfgRaw = await req2('GET', '/api/x/bobei/config');
  let w = null; try { w = JSON.parse(wcfgRaw.body); } catch (e) {}
  check('工作區覆寫：scope=workspace', !!w && w.scope === 'workspace', w && w.scope);
  check('工作區覆寫：改掉 model', !!w && w.model === 'off', w && w.model);
  check('工作區覆寫：同 id 角色被改名', !!w && (w.roles.find(r => r.id === 'code-god') || {}).name === '程式之神（本工作區）');
  check('工作區覆寫：只寫 rate 不會弄掉 voice 候選', !!w && !!(w.roles.find(r => r.id === 'code-god') || {}).tts.browsers.edge.voice
    && (w.roles.find(r => r.id === 'code-god') || {}).tts.rate === 0.5);
  check('工作區覆寫：新角色被追加', !!w && w.roles.length === 11 && w.roles.some(r => r.id === 'local-only'));
  check('工作區覆寫：沒寫的角色照樣繼承共用設定', !!w && (w.roles.find(r => r.id === 'bug-overlord') || {}).name === 'Bug 大魔王');
  check('工作區覆寫：tts.enabled 被關掉但 browsers 保留', !!w && w.tts.enabled === false && !!w.tts.browsers);
  const wDiv = await req2('POST', '/api/x/bobei/divine', { roleId: 'local-only', outcomeId: 'sheng' });
  let wd = null; try { wd = JSON.parse(wDiv.body); } catch (e) {}
  check('工作區覆寫：新角色能擲（model:off → 走保底台詞）',
    wDiv.status === 200 && !!wd && wd.source === 'fallback' && wd.text === '免驚，照做。', wDiv.body.slice(0, 160));
  check('共用層不受工作區影響（再查一次仍是 10 位）', await (async () => {
    const again = await req('GET', '/api/x/bobei/config');
    try { return JSON.parse(again.body).roles.length === 10; } catch (e) { return false; }
  })());
  server2.close();
  fs.rmSync(tmpWs, { recursive: true, force: true });

  const bad = await req('POST', '/api/x/bobei/divine', { roleId: 'nope', outcomeId: 'sheng' });
  check('POST /divine 擋掉不存在的角色 → 400', bad.status === 400, 'status=' + bad.status);

  // 保底台詞路徑（不叫模型、零成本）：把 model 暫時當成 off 來測，靠直接驗證 fallback 內容。
  const off = await req('POST', '/api/x/bobei/divine', { roleId: 'bug-overlord', outcomeId: 'yin', question: '測試' });
  let o = null; try { o = JSON.parse(off.body); } catch (e) {}
  check('POST /divine 200 且有 text', off.status === 200 && !!o && typeof o.text === 'string' && o.text.length > 0, off.body.slice(0, 200));
  // 一律正體中文：模型回簡體就該重問、再犯就退保底台詞，螢幕與語音都不該出現簡體字
  const SIMP = '们见说这个过国来对时间题应该开关东车马龙书写现发会话语门风飞电动务两鸡码确认识试读请问长鱼';
  check('POST /divine 回的是正體中文（沒有簡體字）',
    !!o && ![...String(o.text)].some(ch => SIMP.indexOf(ch) >= 0), o && o.text);
  if (o) console.log('     source=' + o.source + ' note=' + (o.note || '-') + '\n     ' + String(o.text).replace(/\n/g, '\n     '));

  server.close();
  console.log(fail === 0 ? '\nALL PASS' : '\n' + fail + ' FAILED');
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('ERROR', e); server.close(); process.exit(1); });

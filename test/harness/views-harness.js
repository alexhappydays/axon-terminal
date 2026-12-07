// Electron harness for the F2 views (Markets, On-chain, AI Command Center, Portfolio, Research,
// Settings). Serves the real renderer modules over a private axh:// origin with the product CSP,
// backs window.axon with the REAL engine modules on live public data (views-data.js), screenshots each
// view off-screen at 1920x1080, runs interaction checks against the real engine objects, then quits.
//
//   npx electron test/harness/views-harness.js [outDir] [--keep] [--keep-tmp]
//
// Isolation: userData and AXON_DATA point at a fresh temp folder that is deleted on exit; the user's
// real data folder is never touched. The window opens at x=-4000 with showInactive and the app quits itself.
const { app, BrowserWindow, ipcMain, protocol, net } = require('electron');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-f2-harness-'));
app.setPath('userData', path.join(TMP, 'userData'));
process.env.AXON_DATA = path.join(TMP, 'data');
fs.mkdirSync(process.env.AXON_DATA, { recursive: true });
const OUT = path.resolve(process.argv.find((a, i) => i >= 2 && !a.startsWith('--') && !a.endsWith('.js')) || path.join(os.tmpdir(), 'axon-f2-shots'));
fs.mkdirSync(OUT, { recursive: true });
const KEEP = process.argv.includes('--keep');
const KEEP_TMP = process.argv.includes('--keep-tmp');
const HARD_LIMIT_MS = Number(process.env.F2_HARNESS_LIMIT_MS || 30 * 60e3);
const BT_WAIT_MS = Number(process.env.F2_BT_WAIT_MS || 25 * 60e3);  // the 30-day backtest downloads its own dataset
const WARM_MS = Number(process.env.F2_WARM_MS || 330e3);   // live samples needed by the 5m/15m scanners

const { HarnessData } = require('./views-data');
const log = (...a) => console.log(`[f2 ${new Date().toISOString().slice(11, 19)}]`, ...a);

protocol.registerSchemesAsPrivileged([{ scheme: 'axh', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

const CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data: https://app.hyperliquid.xyz; base-uri 'none'; form-action 'none'";
const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>AXIOM F2 views harness</title>
<link rel="stylesheet" href="/renderer/styles.css"><link rel="stylesheet" href="/__h/shell.css"><link rel="stylesheet" href="/renderer/views/views.css"></head>
<body><header id="bar"><b class="brand">AXIOM</b><nav id="nav"></nav><span id="clock"></span></header><main id="main"></main><div id="toasts"></div>
<script type="module" src="/__h/boot.js"></script></body></html>`;
// Minimal stand-in for the shell's top bar; the product shell (renderer/app.js) replaces it.
const SHELL_CSS = `#bar{position:absolute;left:0;right:0;top:0;height:26px;display:flex;align-items:center;gap:10px;padding:0 8px;background:#0d0e11;border-bottom:1px solid #1c1f24}
.brand{color:#fff;font:800 12px "Segoe UI",sans-serif;letter-spacing:.16em} #nav{display:flex;height:100%} #nav button{height:100%;padding:0 9px;font:600 10.5px Consolas,monospace;color:#8b929e;border-left:1px solid #1c1f24}
#nav button.on{background:#f5a623;color:#000} #clock{margin-left:auto;font:11px Consolas,monospace;color:#5a616d}
#main{position:absolute;left:0;right:0;top:26px;bottom:0}`;
const BOOT_JS = `import { wireEngine, setState, showView, listViews, bus, fmtTime, state } from '/renderer/ui/core.js';
import '/renderer/views/markets.js'; import '/renderer/views/onchain.js'; import '/renderer/views/agents.js';
import '/renderer/views/portfolio.js'; import '/renderer/views/research.js'; import '/renderer/views/settings.js';
// Harness-only interval accounting (the leak check counts live setInterval ids).
const IV = new Set(), si = window.setInterval.bind(window), ci = window.clearInterval.bind(window);
window.setInterval = (...a) => { const id = si(...a); IV.add(id); return id; };
window.clearInterval = (id) => { IV.delete(id); return ci(id); };
const snap = await window.axon.invoke('state:get');
for (const [k, v] of Object.entries(snap)) if (v != null) setState(k, v);
wireEngine();
const nav = document.getElementById('nav'), main = document.getElementById('main');
for (const v of listViews()) {
  const sec = document.createElement('section'); sec.id = 'view-' + v.id; sec.className = 'view'; main.appendChild(sec);
  const b = document.createElement('button'); b.type = 'button'; b.dataset.v = v.id; b.textContent = v.key + ' ' + v.title; b.onclick = () => showView(v.id); nav.appendChild(b);
}
bus.on('view', (id) => nav.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === id)));
addEventListener('keydown', (e) => { const v = listViews().find((x) => x.key === e.key); if (v) { e.preventDefault(); showView(v.id); } });
setInterval(() => { document.getElementById('clock').textContent = fmtTime(Date.now()) + ' UTC'; }, 1000);
window.__H = { show(id, tab) { showView(id); const v = listViews().find((x) => x.id === id); if (tab && v && v.tab) v.tab(tab); return true; }, showView, state, intervals: () => IV.size, ready: true };
showView('markets');`;

const MIME = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json' };
function serve(req) {
  const u = new URL(req.url);
  const p = decodeURIComponent(u.pathname);
  const text = (body, type, extra = {}) => new Response(body, { headers: { 'content-type': type, ...extra } });
  if (p === '/' || p === '/__h/index.html') return text(HTML, 'text/html', { 'content-security-policy': CSP });
  if (p === '/__h/boot.js') return text(BOOT_JS, 'text/javascript');
  if (p === '/__h/shell.css') return text(SHELL_CSS, 'text/css');
  // Only files under renderer/ are served.
  const file = path.resolve(ROOT, '.' + p);
  if (!file.startsWith(path.join(ROOT, 'renderer') + path.sep) || !fs.existsSync(file)) return new Response('not found', { status: 404 });
  return net.fetch(pathToFileURL(file).toString()).then(async (r) => text(await r.arrayBuffer(), MIME[path.extname(file)] || 'application/octet-stream'));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let win = null, data = null;
const rendererErrors = [];

async function waitFor(fn, ms, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(500); }
  log(`timeout waiting for ${label}`);
  return false;
}
async function shot(name) {
  const img = await win.webContents.capturePage();
  const f = path.join(OUT, `${name}.png`);
  fs.writeFileSync(f, img.toPNG());
  log('shot', f, JSON.stringify(img.getSize()));
  return f;
}
const js = (code) => win.webContents.executeJavaScript(code, true);
// Real mouse presses (100 ms between down and up, like a person) on live rows/tiles; success means the
// app's selection changed to the pressed asset. Presses are spread over the redraw cadence.
async function pressTest(selector, n) {
  let ok = 0, lost = 0, skipped = 0;
  for (let i = 0; i < n; i++) {
    const t = await js(`(() => { const cur = __H.state.selected?.asset; const els = [...document.querySelectorAll(${JSON.stringify(selector)})].filter((e) => e.dataset.asset && e.dataset.asset !== cur && e.getBoundingClientRect().height > 4 && e.getBoundingClientRect().top < innerHeight - 10);
      if (!els.length) return null; const e = els[${i} % els.length]; const r = e.getBoundingClientRect(); return { asset: e.dataset.asset, x: Math.round(r.left + Math.min(24, r.width / 2)), y: Math.round(r.top + r.height / 2) }; })()`);
    if (!t) { skipped++; await sleep(300); continue; }
    win.webContents.sendInputEvent({ type: 'mouseMove', x: t.x, y: t.y });
    win.webContents.sendInputEvent({ type: 'mouseDown', x: t.x, y: t.y, button: 'left', clickCount: 1 });
    await sleep(100);
    win.webContents.sendInputEvent({ type: 'mouseUp', x: t.x, y: t.y, button: 'left', clickCount: 1 });
    await sleep(200);
    if ((await js('__H.state.selected?.asset || null')) === t.asset) ok++; else lost++;
    await sleep(500 + (i % 4) * 230);
  }
  return { ok, lost, skipped };
}
const CHANNELS = ['state:get', 'chart:history', 'funding:history', 'oi:history', 'book:watch', 'trades:sub', 'trades:unsub', 'market:basis', 'ui:get', 'ui:set', 'alerts:list', 'alerts:add', 'alerts:remove',
  'agent:control', 'proposal:decide', 'risk:kill', 'risk:reset', 'exec:flatten', 'env:status', 'memory:search', 'perf:query', 'settings:set', 'keys:set', 'open:external', 'backtest', 'research:result', 'model:train', 'evolve:run', 'engine:control'];

async function run() {
  data = new HarnessData({ dir: process.env.AXON_DATA, log: (m) => { if (!/^info/.test(m)) log('engine:', m.slice(0, 240)); } });
  data.on('evt', (type, d) => { if (win && !win.isDestroyed()) win.webContents.send('evt', { type, data: d }); });
  for (const ch of CHANNELS) {
    ipcMain.handle(ch, (e, arg) => {
      if (!e.senderFrame || !String(e.senderFrame.url).startsWith('axh://')) throw new Error('unexpected sender');
      return data.invoke(ch, arg);
    });
  }
  const t0 = Date.now();
  await data.start();
  log(`engine modules started in ${Date.now() - t0} ms`);

  win = new BrowserWindow({ x: -4000, y: 40, width: 1920, height: 1080, useContentSize: true, enableLargerThanScreen: true, show: false, frame: false, backgroundColor: '#000000',
    webPreferences: { preload: path.join(__dirname, 'views-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  win.webContents.on('console-message', (_e, level, message, line, source) => { if (level >= 2) { rendererErrors.push(`${message} (${source}:${line})`); log('[renderer]', message, `${source}:${line}`); } });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.once('ready-to-show', () => { win.setPosition(-4000, 40); win.showInactive(); win.setContentSize(1920, 1080); });
  await win.loadURL('axh://app/__h/index.html');
  await waitFor(async () => js('!!window.__H'), 15000, 'renderer boot');

  const shots = [];
  const checks = {};
  // Start a real 30-day backtest from the Research screen (the same click a user makes). It runs in the
  // research worker thread while the other views are captured.
  await js("__H.show('research','bt')"); await sleep(300);
  await js("(() => { document.querySelector('.rs .rs-ctl .vseg button[data-v=\"30\"]').click(); document.querySelector('.rs .rs-ctl .vbtn.pri').click(); })()");
  log('backtest started from the Research view');
  // Scanner first so candles load and live samples accumulate while the intel modules fill in.
  await js("__H.show('markets','scan')");
  await waitFor(() => data.whales.view().t && data.calendar.snapshot().days.some((d) => d.status === 'ok') && data.unlocks.view().events.length && data.onchain.stablecoins() && data.onchain.chainTvl(), 150000, 'whales/calendar/unlocks/onchain');
  await sleep(4000);
  await js("__H.show('markets','heat')"); await sleep(2500); shots.push(await shot('markets-heatmap'));
  await js("__H.show('markets','flow')"); await sleep(15000);
  // Hover readout on the depth chart (cumulative size between the mid and the cursor price).
  await js("(() => { const c = document.querySelector('.mk .fl-depth canvas'); const r = c.getBoundingClientRect(); c.dispatchEvent(new MouseEvent('mousemove', { clientX: r.left + r.width * 0.3, clientY: r.top + r.height / 2, bubbles: true })); })()");
  await sleep(600); shots.push(await shot('markets-orderflow-hl'));
  await js("[...document.querySelectorAll('.mk .fl-ctl .vseg button')].find((b) => b.dataset.v === 'cb').click()"); await sleep(12000); shots.push(await shot('markets-orderflow-coinbase'));
  await js("[...document.querySelectorAll('.mk .fl-ctl .vseg button')].find((b) => b.dataset.v === 'hl').click()");
  await js("__H.show('markets','fund')"); await sleep(20000); shots.push(await shot('markets-funding'));
  await js("__H.show('markets','whale')"); await sleep(1500); shots.push(await shot('markets-whales'));
  await js("__H.show('markets','corr')"); await sleep(2000); shots.push(await shot('markets-correlation'));
  await js("__H.show('markets','cal')"); await sleep(1500); shots.push(await shot('markets-calendar'));
  await js("__H.show('onchain')"); await sleep(2000); shots.push(await shot('onchain'));
  await js("__H.show('portfolio')"); await sleep(2500); shots.push(await shot('portfolio-paper'));
  await js("document.querySelector('.pf .vseg button[data-v=live]').click()"); await sleep(1500); shots.push(await shot('portfolio-live'));
  await js("document.querySelector('.pf .vseg button[data-v=paper]').click()");
  await js("__H.show('research','mem')"); await sleep(500);
  await js("(() => { const i = document.querySelector('.rs input[type=text]'); i.value = 'funding flip ETH'; i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' })); })()"); await sleep(1200);
  shots.push(await shot('research-memory'));
  await js("__H.show('settings')"); await sleep(3000); shots.push(await shot('settings'));
  // Scanner last, once the 5m/15m live-sample windows can be covered.
  const left = WARM_MS - (Date.now() - t0);
  if (left > 0) { log(`waiting ${Math.round(left / 1000)} s more for live samples`); await sleep(left); }
  await js("__H.show('markets','scan')"); await sleep(8000); shots.push(await shot('markets-scanner'));
  // Live sample buffers for the watched/focused coins (activeAssetCtx ~1/s, bbo mids ~4/s) and two
  // coins on the slow allMids/REST cadence: all must accumulate points spanning the warm-up.
  checks.liveSamples = await js("import('/renderer/views/markets.js').then((m) => m.liveSampleStats(['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'HYPE', 'AVAX', 'LINK']))");
  checks.scanRedrawsPer10s = await js(`new Promise((res) => { let n = 0; const mo = new MutationObserver((l) => { n += l.filter((x) => x.type === 'childList').length; }); document.querySelectorAll('.mk-scan tbody').forEach((tb) => mo.observe(tb, { childList: true })); setTimeout(() => { mo.disconnect(); res(n); }, 10000); })`);
  checks.pressScannerRows = await pressTest('.mk-scan tbody tr[data-asset]', 20);
  await js("__H.show('markets','fund')"); await sleep(2000);
  checks.pressFundingRows = await pressTest('.mk-fund tbody tr[data-asset]', 20);
  await js("__H.show('markets','heat')"); await sleep(2000);
  checks.pressHeatTiles = await pressTest('.heat-tile[data-asset]', 20);
  // Trade-stream sharing: a chart data source (renderer/chart/datasource.js, as the terminal uses it) and
  // the Order flow tab both hold hl:BTC; leaving Order flow must not end the chart's stream.
  await js("__H.state.selected?.asset === 'BTC' || import('/renderer/ui/core.js').then((c) => c.select('BTC'))");
  await js("import('/renderer/chart/datasource.js').then((d) => { const ds = d.createDataSource(); window.__T = { n: 0 }; window.__T.un = ds.subscribeTrades('hl:BTC', (l) => { window.__T.n += l.length; }); return true; })");
  await js("__H.show('markets','flow')"); await sleep(15000);
  const tBoth = await js('window.__T.n');
  await js("__H.show('markets','scan')"); await js('window.__T.n = 0'); await sleep(15000);
  const tChartOnly = await js('window.__T.n');
  await js('window.__T.un()'); await sleep(500);
  checks.tradeSharing = { chartTradesWithOrderFlowOpen15s: tBoth, chartTradesAfterOrderFlowLeft15s: tChartOnly, engineRefsAfterRelease: data.tradeRefs.get('hl:BTC') || 0 };
  // Sector mode last among the market shots: CoinGecko sector membership (18 paced requests) takes minutes.
  await js("__H.show('markets','heat')"); await js("document.querySelector('.mk .vseg button[data-v=sector]').click()"); await sleep(2500);
  shots.push(await shot('markets-heatmap-sector'));
  checks.cgSectors = (data.feeds().find((f) => f.id === 'cg-sectors') || {}).state || 'missing';
  await js("document.querySelector('.mk .vseg button[data-v=perf]').click()");
  // Research results once the worker finishes the backtest (or reports its failure).
  const btDone = () => data.research.history(20).find((j) => j.kind === 'backtest' && ['done', 'failed'].includes(j.status));
  await js("__H.show('research','bt')");
  const btLeft = BT_WAIT_MS - (Date.now() - t0);
  if (!btDone() && btLeft > 0) { log(`waiting up to ${Math.round(btLeft / 1000)} s for the backtest job`); await waitFor(async () => !!btDone(), btLeft, 'backtest job'); }
  const bj = btDone();
  log('backtest job', bj ? `${bj.status} in ${Math.round((bj.ms || 0) / 1000)} s: ${bj.error || bj.result?.summary || ''}` : 'still running');
  await sleep(2500); shots.push(await shot('research-backtest'));
  await js("__H.show('research','queue')"); await sleep(1200); shots.push(await shot('research-queue'));
  await js("__H.show('agents')"); await sleep(800);
  await js("(() => { const c = document.querySelector('.ag .ag-card[data-key=research]'); if (c) c.click(); })()"); await sleep(1500); shots.push(await shot('agents'));

  // Interaction checks against the real engine objects behind the harness.
  await js("__H.show('settings')"); await sleep(500);
  checks.settingsClamp = await js(`(async () => {
    const row = [...document.querySelectorAll('.st .st-row')].find((r) => r.textContent.includes('Max leverage'));
    const inp = row.querySelector('input'); inp.value = '50'; inp.dispatchEvent(new Event('input'));
    row.closest('.vp').querySelector('.vbtn.pri').click(); await new Promise((r) => setTimeout(r, 300));
    return row.closest('.vp').querySelector('.st-msg').textContent;
  })()`);
  checks.settingsValid = await js(`(async () => {
    const row = [...document.querySelectorAll('.st .st-row')].find((r) => r.textContent.includes('Max leverage'));
    const inp = row.querySelector('input'); inp.value = '7'; inp.dispatchEvent(new Event('input'));
    row.closest('.vp').querySelector('.vbtn.pri').click(); await new Promise((r) => setTimeout(r, 500));
    return row.closest('.vp').querySelector('.st-msg').textContent + ' | input now ' + inp.value;
  })()`);
  checks.engineMaxLeverage = data.settings.maxLeverage;
  checks.killTwoClick = await js(`(async () => {
    const box = document.querySelector('.st .st-acts input[type=text]'); box.value = 'harness check';
    const btn = [...document.querySelectorAll('.st .vbtn')].find((b) => b.textContent.startsWith('Trip'));
    btn.click(); const armed = btn.textContent; btn.click(); await new Promise((r) => setTimeout(r, 800));
    return armed + ' -> ' + document.querySelector('.st .st-kill .state').textContent;
  })()`);
  checks.engineKillState = data.control.killState;
  await sleep(300); shots.push(await shot('settings-kill-tripped'));
  checks.killReset = await js(`(async () => {
    const btn = [...document.querySelectorAll('.st .vbtn')].find((b) => b.textContent.startsWith('Acknowledge'));
    btn.click(); btn.click(); await new Promise((r) => setTimeout(r, 800));
    return document.querySelector('.st .st-kill .state').textContent;
  })()`);
  checks.engineKillStateAfterReset = data.control.killState;
  checks.killHistory = data.control.snapshot().kill.history.map((h) => `${h.from}->${h.to} by ${h.by}`);
  // Desk pause set by the system (as after an unclean shutdown) can only be cleared by a person: the
  // Resume desk button appears and clears it through engine:control 'resume' -> Control.resume('user').
  data.control.pause('harness: simulated system pause; confirm to resume', 'system');
  data.emit('evt', 'risk', data.riskView()); await sleep(1500);
  checks.deskResume = await js(`(async () => {
    const b = [...document.querySelectorAll('.st .vbtn')].find((x) => x.textContent.startsWith('Resume desk'));
    const before = { visible: !!b && b.style.display !== 'none', desk: [...document.querySelectorAll('.st .st-kill .vkv span')].find((s) => s.textContent.startsWith('PAUSED'))?.textContent || null };
    if (!b) return { before };
    b.click(); b.click(); await new Promise((r) => setTimeout(r, 1500));
    return { before, after: { visible: b.style.display !== 'none' } };
  })()`);
  checks.engineDeskPausedAfterResume = data.control.paused;
  // Timer leaks: show each view three times (as repeated F-key presses do), leave it, count live intervals.
  checks.intervalLeaks = {};
  for (const id of ['portfolio', 'agents', 'research', 'settings', 'onchain', 'markets']) {
    const neutral = id === 'onchain' ? 'portfolio' : 'onchain';   // a view with a fixed timer count
    await js(`__H.showView('${neutral}')`); await sleep(300);
    const base = await js('__H.intervals()');
    await js(`__H.showView('${id}'); __H.showView('${id}'); __H.showView('${id}')`); await sleep(300);
    await js(`__H.showView('${neutral}')`); await sleep(300);
    checks.intervalLeaks[id] = (await js('__H.intervals()')) - base;   // expected 0
  }
  await js("__H.show('agents')"); await sleep(500);
  await js("document.querySelector('.ag .ag-card[data-key=market]').click()"); await sleep(600);
  checks.agentPause = await js(`(async () => {
    const b = [...document.querySelectorAll('.ag .ag-ctl .vbtn')].find((x) => x.textContent === 'Pause'); b.click();
    await new Promise((r) => setTimeout(r, 1500));
    return document.querySelector('.ag .ag-card.sel .vbadge').textContent;
  })()`);
  checks.engineAgentPaused = data.registry.get('market').paused;
  checks.agentRunNow = await js(`(async () => {
    [...document.querySelectorAll('.ag .ag-ctl .vbtn')].find((x) => x.textContent === 'Run now').click();
    await new Promise((r) => setTimeout(r, 800));
    return [...document.querySelectorAll('#toasts .toast')].map((t) => t.textContent).pop() || '';
  })()`);
  checks.agentFreqInvalid = await js(`(async () => {
    const i = document.querySelector('.ag input[data-in=freq]'); i.value = '0.01';
    [...document.querySelectorAll('.ag .ag-ctl .vbtn')].find((x) => x.textContent === 'Set').click();
    await new Promise((r) => setTimeout(r, 200));
    return document.querySelector('.ag .ag-ctl .st-msg').textContent;
  })()`);
  checks.agentResume = await js(`(async () => {
    [...document.querySelectorAll('.ag .ag-ctl .vbtn')].find((x) => x.textContent === 'Resume').click();
    await new Promise((r) => setTimeout(r, 1500));
    return document.querySelector('.ag .ag-card.sel .vbadge').textContent;
  })()`);
  checks.counts = await js(`({ scanRows: document.querySelectorAll('.mk-scan tbody tr').length, heatTiles: document.querySelectorAll('.heat-tile').length, fundRows: document.querySelectorAll('.mk-fund tbody tr').length,
    corrCells: document.querySelectorAll('.corr-grid .cc').length, ladderRows: document.querySelectorAll('.ladder tbody tr').length, prints: document.querySelectorAll('.fl-tape tbody tr').length,
    btcTx: document.querySelectorAll('.oc-tx tbody tr').length, chains: document.querySelectorAll('.oc-ch tbody tr').length, feeds: document.querySelectorAll('.st-wide tbody tr').length,
    calDays: document.querySelectorAll('.cal-day').length, unlockRows: document.querySelectorAll('.cal-unl tbody tr').length, whaleAgg: document.querySelectorAll('.wh-agg tbody tr').length })`);
  checks.scannerStatus = await js(`[...document.querySelectorAll('.mk-scan .vp')].map((p) => p.querySelector('.vp-t').textContent + ': ' + p.querySelectorAll('tbody tr').length + ' rows · ' + p.querySelector('.vp-meta').textContent)`);
  checks.backtestJob = bj ? { status: bj.status, ms: bj.ms, summary: bj.result?.summary || null, error: bj.error || null, dataset: bj.result?.dataset || null } : 'not finished';
  checks.researchQueue = data.research.queue().map((j) => `${j.kind}:${j.status}${j.ms != null ? ':' + Math.round(j.ms / 1000) + 's' : ''}${j.result?.summary ? ':' + String(j.result.summary).slice(0, 100) : ''}`);
  checks.agentA08 = (({ status, runs, lastTask, latency, errors }) => ({ status, runs, lastTask, latency, errors }))(data.registry.get('research'));
  checks.rendererErrors = rendererErrors.slice(0, 20);
  log('checks', JSON.stringify(checks, null, 1));
  log('feeds', JSON.stringify(data.feeds().map((f) => `${f.id}:${f.state}:${f.msgs}${f.lastError ? ':' + f.lastError : ''}`)));
  const oc = data.onchainView();
  log('onchain', JSON.stringify({ items: oc.items.length, btcTx: oc.items.filter((i) => i.kind === 'btc-transfer').length, scanned: oc.status.txsScanned, stableTotal: oc.stablecoins?.total?.usd, chains: oc.tvl?.rows?.length }));
  const wv = data.whales.view();
  log('whales', JSON.stringify({ wallets: wv.wallets.length, agg: wv.agg.length, coverage: wv.coverage && `${wv.coverage.ok}/${wv.coverage.total}` }), 'calendar', JSON.stringify(data.calendar.snapshot().days.map((d) => d.status).join(',')), 'unlocks', data.unlocks.view().events.length);
  fs.writeFileSync(path.join(OUT, 'checks.json'), JSON.stringify({ shots, checks, feeds: data.feeds() }, null, 1));
  if (!KEEP) quit(0);
}

// Quitting never deletes a folder Chromium still has open. userData (Cache_Data, Local State, ...) is held
// by the browser and network-service processes until the app has exited, so the temp folder is removed
// by a small detached helper (this Electron binary in Node mode) that waits for this process to exit,
// retries for up to 10 s while the child processes wind down, writes the outcome to <outDir>/cleanup.json
// and exits. The app itself exits right away.
let quitting = false;
function spawnCleanup() {
  const script = `const fs = require('fs'), path = require('path');
const [dir, pid, out] = process.argv.slice(1);
const alive = () => { try { process.kill(+pid, 0); return true; } catch { return false; } };
const t0 = Date.now();
const done = (ok, error) => { try { fs.writeFileSync(path.join(out, 'cleanup.json'), JSON.stringify({ dir, removed: ok, error: error || null, ms: Date.now() - t0 })); } catch {} process.exit(0); };
const wait = () => { if (alive() && Date.now() - t0 < 30000) return setTimeout(wait, 200); let n = 0; const go = () => { try { fs.rmSync(dir, { recursive: true, force: true }); done(!fs.existsSync(dir)); } catch (e) { if (++n < 20) setTimeout(go, 500); else done(false, e.message); } }; go(); };
wait();`;
  try {
    const c = spawn(process.execPath, ['-e', script, TMP, String(process.pid), OUT], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, detached: true, stdio: 'ignore', windowsHide: true });
    c.unref();
    log(`temp folder ${TMP} is removed by cleanup helper pid ${c.pid} after exit (result in ${path.join(OUT, 'cleanup.json')})`);
  } catch (e) { log(`could not start the cleanup helper, remove ${TMP} by hand: ${e.message}`); }
}
function quit(code) {
  if (quitting) return;
  quitting = true;
  try { data?.stop(); } catch (e) { log(`stop: ${e.message}`); }
  try { for (const w of BrowserWindow.getAllWindows()) w.destroy(); } catch { /* closing */ }
  if (!KEEP_TMP) spawnCleanup();
  // A short grace period lets the research worker thread receive its stop; then exit unconditionally.
  setTimeout(() => app.exit(code), 500);
}

app.whenReady().then(() => {
  protocol.handle('axh', serve);
  // Hard limit: quit(), and if anything still blocks, exit 15 s later regardless.
  setTimeout(() => { log('hard time limit reached'); quit(2); setTimeout(() => app.exit(2), 15000); }, HARD_LIMIT_MS);
  run().catch((e) => { log('FAILED', e.stack || e); quit(1); });
});
app.on('window-all-closed', () => quit(0));

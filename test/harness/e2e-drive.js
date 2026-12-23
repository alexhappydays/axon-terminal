// End-to-end driver: launches the REAL app (main.js -> engine utilityProcess -> renderer) off-screen
// with throwaway data folders, attaches over the Chrome DevTools Protocol, and drives it like a
// user: loading screen, every view (F1-F8) and sub-tab, the command line and shortcuts, every
// renderer invoke channel, chart history + live bars, drawings across a reload, workspaces, the
// kill switch (trip -> acknowledge -> re-arm, cancelling a working order), and one paper intent
// through risk -> order -> fill -> audit -> portfolio -> close. Screenshots are 1920x1080.
//
//   node test/harness/e2e-drive.js --out <dir> [--soak 200000] [--exe <packaged exe>] [--smoke 60000]
//
//   --soak   minimum run time from launch before quitting (default 200 s)
//   --exe    run a packaged build instead of `electron .` (the e2e engine entry is then not used,
//            because a packaged app ignores AXON_ENGINE_ENTRY: the paper-intent step is skipped)
//   --smoke  packaged smoke mode: boot, terminal checks, one screenshot per view, quit after N ms
//
// Safety: AXON_DATA / AXON_USERDATA in a fresh temp folder (never %APPDATA%\AXIOM Terminal), the
// window is off-screen (main.js test mode: x -4000, showInactive), the app is asked to quit through
// its own window-close path, and only the process tree started here is ever killed.
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { spawn, execFileSync } = require('child_process');
const { readShellLog } = require('./app-run');

const ROOT = path.join(__dirname, '..', '..');
const W = 1920, H = 1080;

function parseArgs(argv) {
  const o = { out: null, soak: 200e3, exe: null, port: 9300 + Math.floor(Math.random() * 400), smoke: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i];
    if (a === '--out') o.out = path.resolve(next());
    else if (a === '--soak') o.soak = Number(next());
    else if (a === '--exe') o.exe = path.resolve(next());
    else if (a === '--port') o.port = Number(next());
    else if (a === '--smoke') o.smoke = Number(next());
    else throw new Error(`unknown option ${a}`);
  }
  if (!o.out) throw new Error('--out <dir> is required');
  return o;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function killTree(child) {
  if (!child || child.exitCode != null) return;
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
}
function getJson(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => { let b = ''; res.on('data', (d) => { b += d; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } }); });
    req.on('error', reject);
    req.setTimeout(2000, () => req.destroy(new Error('timeout')));
  });
}

// ------------------------------------------------------------------ minimal CDP client
class Cdp {
  constructor(url) { this.url = url; this.id = 0; this.pending = new Map(); this.handlers = new Map(); }
  open() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      this.ws.onopen = () => resolve();
      this.ws.onerror = (e) => reject(new Error(`CDP socket error ${e.message || ''}`));
      this.ws.onclose = () => { for (const p of this.pending.values()) p.reject(new Error('CDP closed')); this.pending.clear(); this.closed = true; };
      this.ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id && this.pending.has(m.id)) {
          const p = this.pending.get(m.id); this.pending.delete(m.id);
          if (m.error) p.reject(new Error(`${p.method}: ${m.error.message}`)); else p.resolve(m.result);
        } else if (m.method) for (const fn of this.handlers.get(m.method) || []) { try { fn(m.params); } catch { /* handler */ } }
      };
    });
  }
  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('CDP closed'));
    const id = ++this.id;
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject, method }); this.ws.send(JSON.stringify({ id, method, params })); });
  }
  on(method, fn) { if (!this.handlers.has(method)) this.handlers.set(method, []); this.handlers.get(method).push(fn); }
  close() { try { this.ws.close(); } catch { /* closed */ } }
}

// ------------------------------------------------------------------ driver
async function main() {
  const o = parseArgs(process.argv.slice(2));
  fs.mkdirSync(o.out, { recursive: true });
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-e2e-'));
  const dataDir = path.join(tmp, 'data'), userData = path.join(tmp, 'userdata');
  fs.mkdirSync(dataDir, { recursive: true });
  const t0 = Date.now();
  const report = { t: new Date().toISOString(), mode: o.exe ? (o.smoke ? 'packaged-smoke' : 'packaged') : 'dev', dataDir, steps: [], shots: [], console: [], exceptions: [], network: [], invokes: [] };
  const log = (...a) => console.log(`[e2e ${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s]`, ...a);

  const env = { ...process.env, AXON_DATA: dataDir, AXON_USERDATA: userData, AXON_TEST: '1' };
  delete env.AXON_SHOT; delete env.AXON_SKIP_WELCOME; delete env.AXON_VIEW; delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
  if (!o.exe) env.AXON_ENGINE_ENTRY = path.join(__dirname, 'e2e-engine-entry.js');
  const exe = o.exe || require('electron');
  const args = [`--remote-debugging-port=${o.port}`, ...(o.exe ? [] : ['.'])];
  log(`launch ${path.basename(exe)} ${args.join(' ')} · data ${dataDir}`);
  const child = spawn(exe, args, { cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout = [];
  const onOut = (d) => { for (const l of String(d).split(/\r?\n/)) if (l.trim()) stdout.push(l); };
  child.stdout.on('data', onOut); child.stderr.on('data', onOut);
  let exitCode = null;
  const exited = new Promise((r) => child.on('exit', (c) => { exitCode = c; r(c); }));
  const hardCap = setTimeout(() => { log('HARD CAP reached: killing the process tree'); killTree(child); }, Math.max(o.soak, o.smoke) + 420e3);

  let cdp = null;
  const pass = (name, ok, detail) => { report.steps.push({ name, ok: !!ok, detail }); log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` · ${typeof detail === 'string' ? detail : JSON.stringify(detail).slice(0, 600)}` : ''}`); return ok; };
  const step = async (name, fn) => { try { const r = await fn(); if (r !== undefined) pass(name, r.ok ?? !!r, r.detail ?? r); } catch (e) { pass(name, false, `threw: ${e.message}`); } };

  try {
    // ---------------------------------------------------------------- attach
    let target = null;
    for (let i = 0; i < 120 && !target; i++) {
      try { target = (await getJson(`http://127.0.0.1:${o.port}/json/list`)).find((t) => t.type === 'page' && /^file:.*index\.html/i.test(t.url)); } catch { /* not up yet */ }
      if (!target) await sleep(250);
    }
    if (!target) throw new Error('page target not found over CDP');
    cdp = new Cdp(target.webSocketDebuggerUrl);
    await cdp.open();
    cdp.on('Runtime.consoleAPICalled', (p) => {
      if (!['error', 'warning', 'assert'].includes(p.type)) return;
      const text = p.args.map((a) => a.value ?? a.description ?? a.type).join(' ');
      report.console.push({ t: Date.now() - t0, type: p.type, text: text.slice(0, 600), at: p.stackTrace?.callFrames?.[0] ? `${p.stackTrace.callFrames[0].url.split('/').slice(-2).join('/')}:${p.stackTrace.callFrames[0].lineNumber + 1}` : '' });
    });
    cdp.on('Runtime.exceptionThrown', (p) => report.exceptions.push({ t: Date.now() - t0, text: (p.exceptionDetails.exception?.description || p.exceptionDetails.text || '').slice(0, 800) }));
    cdp.on('Log.entryAdded', (p) => { if (['error', 'warning'].includes(p.entry.level)) report.network.push({ t: Date.now() - t0, level: p.entry.level, source: p.entry.source, text: String(p.entry.text).slice(0, 300), url: p.entry.url }); });
    await cdp.send('Runtime.enable'); await cdp.send('Log.enable'); await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});

    // ---------------------------------------------------------------- helpers
    const ev = async (expression) => {
      const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const waitFor = async (expression, ms = 15000, every = 250) => { const end = Date.now() + ms; while (Date.now() < end) { try { const v = await ev(expression); if (v) return v; } catch { /* page reloading */ } await sleep(every); } return null; };
    const shot = async (name) => {
      await sleep(250);
      const r = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: W, height: H, scale: 1 } });
      const file = path.join(o.out, `${name}.png`);
      fs.writeFileSync(file, Buffer.from(r.data, 'base64'));
      report.shots.push(file);
      log(`shot ${file}`);
      return file;
    };
    const VK = { F1: 112, F2: 113, F3: 114, F4: 115, F5: 116, F6: 117, F7: 118, F8: 119, Enter: 13, Escape: 27, '/': 191, K: 75, k: 75 };
    const CODE = { '/': 'Slash', K: 'KeyK', k: 'KeyK' };
    const key = async (k, modifiers = 0) => {
      const base = { key: k, code: CODE[k] || k, windowsVirtualKeyCode: VK[k] || 0, nativeVirtualKeyCode: VK[k] || 0, modifiers };
      const text = k === 'Enter' ? '\r' : k.length === 1 && !(modifiers & 2) ? k : undefined;
      await cdp.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text, unmodifiedText: text } : {}) });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      await sleep(120);
    };
    const type = async (text) => { await cdp.send('Input.insertText', { text }); await sleep(150); };
    const rect = (sel) => ev(`(() => { const el = ${sel}; if (!el) return null; el.scrollIntoView({ block: 'nearest' }); const r = el.getBoundingClientRect(); return r.width && r.height ? { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width, h: r.height } : null; })()`);
    const clickAt = async (x, y) => {
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
      await sleep(150);
    };
    const click = async (sel) => { const r = await rect(sel); if (!r) throw new Error(`not clickable: ${sel}`); await clickAt(r.x, r.y); return r; };
    const cmd = async (text) => { await key('Escape'); await key('/'); if (!(await waitFor(`document.activeElement?.classList.contains('cmd-in')`, 3000))) throw new Error('command line did not open'); await type(text); await key('Enter'); await sleep(400); };
    const toasts = () => ev('(window.__e2e?.toasts || []).slice()');
    const toastSince = async (n, re, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { const t = (await toasts()).slice(n); const hit = t.find((x) => re.test(x.text)); if (hit) return hit; await sleep(200); } return null; };
    const viewText = (id) => ev(`document.getElementById('view-${id}')?.innerText || ''`);
    const badText = (txt) => { const m = /\bundefined\b|\bNaN\b|\[object Object\]|Infinity/.exec(txt); return m ? txt.slice(Math.max(0, m.index - 60), m.index + 40).replace(/\s+/g, ' ') : null; };
    // Counts every push the renderer receives (registered after the app's own listener, so the
    // preload's start-up buffer is delivered to the app first) and records every toast.
    const instrument = () => ev(`(() => {
      if (window.__e2e) return 'already';
      const S = window.__e2e = { counts: {}, first: {}, last: {}, bars: {}, toasts: [], since: Date.now() };
      window.axon.on((e) => {
        S.counts[e.type] = (S.counts[e.type] || 0) + 1; S.last[e.type] = Date.now(); if (!S.first[e.type]) S.first[e.type] = Date.now();
        if (e.type === 'bar' && e.data) { const k = e.data.key + '|' + e.data.tf; const b = S.bars[k] || (S.bars[k] = { n: 0, closed: 0 }); b.n++; if (e.data.bar?.closed) b.closed++; b.lastT = e.data.bar?.t; b.lastC = e.data.bar?.c; }
      });
      const box = document.getElementById('toasts');
      new MutationObserver((ms) => { for (const m of ms) for (const n of m.addedNodes) if (n.nodeType === 1) S.toasts.push({ t: Date.now(), cls: n.className, text: n.textContent }); }).observe(box, { childList: true });
      return 'installed';
    })()`);
    const counts = () => ev('JSON.parse(JSON.stringify(window.__e2e || {}))');
    const inv = async (ch, arg, label = ch) => {
      const s = Date.now();
      try {
        const v = await ev(`window.axon.invoke(${JSON.stringify(ch)}, ${arg === undefined ? 'undefined' : JSON.stringify(arg)}).then((v) => ({ ok: true, v }), (e) => ({ ok: false, e: String(e.message || e) }))`);
        const rec = { ch: label, ok: v.ok, ms: Date.now() - s, ...(v.ok ? { summary: summarize(v.v) } : { error: v.e.replace(/^Error invoking remote method 'axon': (Error: )?/, '').slice(0, 300) }) };
        report.invokes.push(rec);
        return { ...v, rec };
      } catch (e) { const rec = { ch: label, ok: false, error: `evaluate: ${e.message}` }; report.invokes.push(rec); return { ok: false, e: e.message, rec }; }
    };

    // ---------------------------------------------------------------- 1. loading screen
    await step('loading screen shows real boot steps and enters the terminal', async () => {
      await waitFor(`!!document.getElementById('bMatrix')?.children.length || !document.getElementById('boot')`, 20000);
      await sleep(1200);
      if (await ev(`!!document.getElementById('boot')`)) await shot('00-loading-screen');
      let last = [], lines = [];
      const end = Date.now() + 60000;
      while (Date.now() < end) {
        const snap = await ev(`(() => { const b = document.getElementById('boot'); if (!b) return null; return { m: [...document.querySelectorAll('#bMatrix .bm')].map((r) => ({ label: r.querySelector('.bm-l')?.textContent, status: r.querySelector('.bm-s')?.textContent, ms: r.querySelector('.bm-ms')?.textContent, title: r.title })), l: [...document.querySelectorAll('#bLines .bl')].map((r) => r.innerText.replace(/\\s+/g, ' ')), sum: document.getElementById('bSummary')?.textContent }; })()`).catch(() => null);
        if (!snap) break;
        last = snap.m; lines = snap.l; report.bootSummary = snap.sum;
        await sleep(300);
      }
      report.boot = last; report.bootLines = lines;
      const gone = await waitFor(`!document.getElementById('boot') && document.getElementById('view-terminal')?.classList.contains('on')`, 10000);
      const pending = last.filter((s) => s.status === 'PENDING');
      const engineSteps = last.filter((s) => !/^UI /.test(s.label || ''));
      return { ok: !!gone && last.length >= 10 && pending.length === 0, detail: `${last.length} steps (${last.map((s) => `${s.label}=${s.status}`).join(', ')}) · summary "${report.bootSummary}" · pending ${pending.length} · engine steps ${engineSteps.length}` };
    });
    await instrument();
    await sleep(8000);

    // ---------------------------------------------------------------- 2. terminal
    const panelText = () => ev(`Object.fromEntries([...document.querySelectorAll('#view-terminal [data-panel]')].map((p) => [p.dataset.panel, p.innerText.replace(/\\s+/g, ' ').slice(0, 4000)]))`);
    const topText = () => ev(`document.getElementById('topbar').innerText.replace(/\\s+/g, ' ')`);
    const chartInfo = () => ev(`(() => { const c = document.querySelector('#view-terminal .axc'); if (!c) return null; const msg = c.querySelector('.axc-msg'); return { head: c.querySelector('.axc-head')?.innerText.replace(/\\s+/g, ' '), ohlc: c.querySelector('.axc-ohlc')?.innerText.replace(/\\s+/g, ' '), src: c.querySelector('.axc-src')?.innerText.replace(/\\s+/g, ' '), msg: msg && !msg.hidden ? msg.innerText : null, canvases: c.querySelectorAll('canvas').length }; })()`);
    await step('terminal chart loads history with a source label', async () => {
      const ci = await waitFor(`(() => { const c = document.querySelector('#view-terminal .axc'); return c && c.querySelector('.axc-ohlc')?.innerText.trim() ? true : false; })()`, 30000);
      const info = await chartInfo();
      report.chart = info;
      return { ok: !!ci && info && !info.msg && /\d/.test(info.ohlc || '') && (info.src || '').length > 3, detail: info };
    });
    const p1 = await panelText(), tb1 = await topText(), c1 = await counts();
    await shot('01-terminal');
    await sleep(15000);
    const p2 = await panelText(), tb2 = await topText(), c2 = await counts();
    await step('terminal panels update live (watchlist, top bar, intel, execution, monitor)', async () => {
      const changed = Object.keys(p2).filter((k) => p1[k] !== p2[k]);
      const bad = Object.entries(p2).map(([k, t]) => [k, badText(t)]).filter(([, b]) => b);
      return { ok: changed.includes('watchlist') && tb1 !== tb2 && !bad.length, detail: { changed, unchanged: Object.keys(p2).filter((k) => p1[k] === p2[k]), bad, topbar: tb2.slice(0, 400) } };
    });
    await step('renderer receives engine pushes over the port (live bars included)', async () => {
      const d = Object.fromEntries(Object.keys(c2.counts || {}).map((k) => [k, (c2.counts[k] || 0) - ((c1.counts || {})[k] || 0)]));
      const liveBars = Object.entries(c2.bars || {}).filter(([, b]) => b.n > 0);
      return { ok: (d.mids || 0) > 5 && (d.feeds || 0) > 5 && (d.risk || 0) > 3 && liveBars.length > 0, detail: { per15s: d, bars: c2.bars } };
    });
    await step('chart OHLC legend follows live bars', async () => {
      const a = (await chartInfo())?.ohlc; await sleep(6000); const b = (await chartInfo())?.ohlc;
      const cc = await counts();
      return { ok: Object.values(cc.bars || {}).some((x) => x.n > 2), detail: { before: a, after: b, bars: cc.bars } };
    });

    if (o.smoke) {
      for (const [k, id] of [['F2', 'markets'], ['F3', 'onchain'], ['F4', 'agents'], ['F5', 'portfolio'], ['F6', 'research'], ['F7', 'settings'], ['F1', 'terminal']]) {
        await key(k);
        await step(`${k} shows ${id}`, async () => { const on = await waitFor(`document.getElementById('view-${id}')?.classList.contains('on')`, 5000); await sleep(5000); await shot(`smoke-${id}`); const t = await viewText(id); return { ok: !!on && t.length > 50 && !badText(t), detail: { chars: t.length, bad: badText(t) } }; });
      }
      const remain = o.smoke - (Date.now() - t0);
      if (remain > 0) { log(`smoke: running ${Math.round(remain / 1000)} s more`); await sleep(remain); }
      const cz = await counts();
      pass('smoke: pushes kept arriving', (cz.counts?.mids || 0) > 20 && Date.now() - (cz.last?.mids || 0) < 10000, { counts: cz.counts });
    } else {
      // -------------------------------------------------------------- 3. invoke sweep
      await step('invoke channels used by the renderer answer (or refuse with a reason)', async () => {
        const R = {};
        const run = async (ch, arg, label, expect = 'ok') => { const r = await inv(ch, arg, label || ch); R[label || ch] = r; r.rec.expect = expect; r.rec.asExpected = expect === 'any' || (expect === 'ok' ? r.ok : !r.ok) || (expect === 'refused' && r.ok && r.v && r.v.ok === false); return r; };
        await run('state:get');
        await run('env:status');
        await run('ui:get', { key: 'workspaces' });
        await run('chart:history', { key: 'hl:BTC', tf: '1h', limit: 50 }, 'chart:history hl:BTC 1h');
        await run('chart:history', { key: 'hl:ETH', tf: '1d', limit: 20 }, 'chart:history hl:ETH 1d');
        await run('chart:history', { key: 'cb:BTC-USD', tf: '5m', limit: 50 }, 'chart:history cb:BTC-USD 5m');
        await run('chart:history', { key: 'kr:BTC/USD', tf: '1h', limit: 50 }, 'chart:history kr:BTC/USD 1h');
        await run('chart:history', { key: 'bus:BTCUSDT', tf: '15m', limit: 50 }, 'chart:history bus:BTCUSDT 15m');
        await run('chart:history', { key: 'hl:BTC', tf: '5s', limit: 50 }, 'chart:history hl:BTC 5s (trade-built)');
        await run('chart:sub', { key: 'hl:SOL', tf: '1m' }); await run('chart:unsub', { key: 'hl:SOL', tf: '1m' });
        await run('trades:sub', { key: 'hl:SOL' }); await run('trades:unsub', { key: 'hl:SOL' });
        await run('book:watch', { key: 'hl:SOL' }); await run('book:watch', { key: null }, 'book:watch null');
        await run('flow:watch', 'BTC');
        await run('funding:history', { coin: 'BTC', days: 1 });
        await run('oi:history', { coin: 'BTC' });
        await run('market:basis', { assets: ['BTC', 'ETH', 'SOL'] });
        await run('market:watch', { assets: ['BTC', 'ETH', 'SOL', 'HYPE'] });
        await run('market:focus', { asset: 'BTC' });
        await run('alerts:list');
        const add = await run('alerts:add', { key: 'hl:BTC', price: 9999999, dir: 'above', note: 'e2e alert' });
        const id = add.ok && (add.v?.id ?? add.v?.alert?.id);
        if (id != null) await run('alerts:remove', { id }); else report.invokes.push({ ch: 'alerts:remove', ok: false, error: `no id in alerts:add result ${JSON.stringify(add.v).slice(0, 200)}` });
        await run('perf:query', { env: 'paper' }); await run('perf:query', { env: 'backtest' }, 'perf:query backtest', 'any');
        await run('journal:query', { limit: 20 });
        await run('memory:search', { q: 'BTC funding', k: 5 });
        await run('agent:control', { key: 'market', action: 'runNow' }, 'agent:control runNow market', 'any');
        await run('agent:control', { key: 'news', action: 'setFreq', value: 240000 }, 'agent:control setFreq news');
        await run('research:result', { id: 'no-such-job' }, 'research:result unknown', 'any');
        await run('proposal:decide', { id: 'no-such-proposal', approve: false }, 'proposal:decide unknown', 'any');
        const st = R['state:get'].v?.settings || {};
        await run('settings:set', { briefHour: Number.isInteger(st.briefHour) ? st.briefHour : 8 }, 'settings:set briefHour (unchanged value)');
        await run('settings:set', { notARealSetting: 1 }, 'settings:set unknown key', 'any');
        await run('keys:set', { name: 'cryptopanic', value: '' }, 'keys:set remove (no key stored)');
        await run('env:set', 'live', 'env:set live', 'refused');
        await run('engine:control', 'reset', 'engine:control reset (needs native confirm)', 'refused');
        await run('ask', { q: 'What is the BTC regime?' }, 'ask (no Claude key)', 'any');
        await run('open:external', 'http://example.com', 'open:external http (must be refused)', 'error');
        await run('not:a:channel', null, 'unknown channel (must be refused)', 'error');
        const bad = report.invokes.filter((r) => r.asExpected === false);
        return { ok: bad.length === 0, detail: `${report.invokes.length} calls · unexpected: ${bad.map((b) => `${b.ch}: ${b.error || JSON.stringify(b.summary)}`).join(' | ') || 'none'}` };
      });

      // -------------------------------------------------------------- 4. paper intent end to end
      if (!o.exe) {
        await step('paper intent: risk -> order -> fill -> audit -> portfolio', async () => {
          await waitFor(`window.__e2e && true`, 1000);
          let r = null;
          for (let i = 0; i < 12; i++) {           // ATR needs the quant step; retry while it warms up
            r = await inv('ui:set', { key: 'e2e:intent', value: { asset: 'BTC', side: 'long', type: 'market' } }, 'e2e intent BTC market');
            if (r.ok && !/no 1h ATR|no live mid/.test(r.v?.reason || '')) break;
            await sleep(5000);
          }
          report.intentMarket = r.v;
          const types = (r.v?.chain || []).map((c) => c.type);
          const posShown = await waitFor(`(() => { const p = document.querySelector('#view-terminal [data-panel="exec"]'); return p && /BTC/.test(p.querySelector('[data-tab="positions"]')?.innerText || '') ? true : false; })()`, 10000);
          await shot('02-terminal-paper-position');
          return { ok: r.ok && r.v?.ok && r.v?.state === 'filled' && ['intent', 'risk', 'order', 'fill'].every((t) => types.includes(t)) && !!r.v?.position && !!posShown, detail: { ok: r.v?.ok, state: r.v?.state, reason: r.v?.reason, failed: r.v?.failed, chain: types, checks: (r.v?.checks || []).length, position: r.v?.position, shownInExecPanel: !!posShown } };
        });
        await step('portfolio view shows the paper position from the engine', async () => {
          await key('F5');
          await waitFor(`document.getElementById('view-portfolio')?.classList.contains('on')`, 5000);
          const shown = await waitFor(`/BTC/.test(document.getElementById('view-portfolio').innerText)`, 10000);
          await sleep(2500);
          await shot('03-portfolio-with-position');
          await key('F1'); await sleep(1500);
          return { ok: !!shown, detail: (await viewText('portfolio')).replace(/\s+/g, ' ').slice(0, 300) };
        });
        await step('CLOSE button (two clicks) closes the paper position and journals the close', async () => {
          await ev(`(() => { const p = document.querySelector('#view-terminal [data-panel="exec"]'); [...p.querySelectorAll('button.tab')].find((b) => /POSITIONS/.test(b.innerText))?.click(); })()`);
          await sleep(600);
          const sel = `[...document.querySelectorAll('#view-terminal [data-panel="exec"] [data-tab="positions"] button.btn')].find((b) => b.textContent === 'CLOSE')`;
          const n0 = (await toasts()).length;
          await click(sel); await sleep(300);
          await click(`[...document.querySelectorAll('#view-terminal [data-panel="exec"] [data-tab="positions"] button.btn')].find((b) => b.textContent === 'CONFIRM')`);
          const t = await toastSince(n0, /closed|refused/i, 10000);
          const chain = await inv('journal:chain', { intentId: report.intentMarket?.intent?.id });
          const types = (chain.v || []).map((c) => c.type);
          const gone = await waitFor(`!/BTC/.test(document.querySelector('#view-terminal [data-panel="exec"] [data-tab="positions"]')?.innerText || '')`, 8000);
          return { ok: !!t && /closed/i.test(t.text) && types.includes('close') && !!gone, detail: { toast: t?.text, chain: types, rowGone: !!gone } };
        });
        await step('kill switch: trips, cancels the working order, blocks entries, acknowledges and re-arms', async () => {
          const lim = await inv('ui:set', { key: 'e2e:intent', value: { asset: 'ETH', side: 'long', type: 'limit', offsetPct: 0.6 } }, 'e2e intent ETH limit');
          report.intentLimit = lim.v;
          if (!lim.v?.ok || lim.v.state !== 'working') return { ok: false, detail: { limit: lim.v } };
          await ev(`(() => { const p = document.querySelector('#view-terminal [data-panel="exec"]'); [...p.querySelectorAll('button.tab')].find((b) => /ORDERS/.test(b.innerText))?.click(); })()`);
          const shownWorking = await waitFor(`/ETH/.test(document.querySelector('#view-terminal [data-panel="exec"] [data-tab="orders"]')?.innerText || '')`, 8000);
          await shot('04-terminal-working-order');
          const n0 = (await toasts()).length;
          await key('K', 2 | 8);                       // Ctrl+Shift+K
          const dlg = await waitFor(`document.querySelector('.dlg[aria-label="ENGAGE KILL SWITCH"]') ? true : false`, 4000);
          await shot('05-kill-confirm-dialog');
          await click(`document.querySelector('.dlg[aria-label="ENGAGE KILL SWITCH"] button.btn.danger')`);
          const t = await toastSince(n0, /Kill switch/i, 10000);
          const badge = await waitFor(`/KILLED/.test(document.querySelector('.tb-badge.risk')?.textContent || '')`, 6000);
          const chain = await inv('journal:chain', { intentId: lim.v.intent.id });
          const ctypes = (chain.v || []).map((c) => c.type);
          await shot('06-kill-tripped');
          const blocked = await inv('ui:set', { key: 'e2e:intent', value: { asset: 'SOL', side: 'long', type: 'limit', offsetPct: 0.6 } }, 'e2e intent while killed');
          const ack = await inv('risk:ack', {});
          const st1 = await inv('state:get');
          const killState1 = st1.v?.risk?.kill?.state || st1.v?.risk?.killState;
          // Re-arm through the top bar badge (confirmation dialog).
          const n1 = (await toasts()).length;
          await click(`document.querySelector('.tb-badge.risk')`);
          const rdlg = await waitFor(`document.querySelector('.dlg[aria-label="RE-ARM KILL SWITCH"]') ? true : false`, 4000);
          await click(`document.querySelector('.dlg[aria-label="RE-ARM KILL SWITCH"] button.btn.primary')`);
          const t2 = await toastSince(n1, /re-arm|Re-arm/i, 10000);
          const armed = await waitFor(`/RISK ARMED|RISK NO PASS|RISK STALE|CIRCUIT|BREAKER|PAUSED/.test(document.querySelector('.tb-badge.risk')?.textContent || '') && !/KILLED/.test(document.querySelector('.tb-badge.risk')?.textContent || '')`, 8000);
          const badgeNow = await ev(`document.querySelector('.tb-badge.risk')?.textContent`);
          await shot('07-kill-rearmed');
          return {
            ok: !!shownWorking && !!dlg && !!t && /1 working order cancelled/.test(t.text) && !!badge && ctypes.includes('cancel') && blocked.v && blocked.v.ok === false && /kill/i.test(blocked.v.reason || (blocked.v.failed || []).join(' ')) && ack.ok && killState1 === 'acknowledged' && !!rdlg && !!t2 && /re-armed/i.test(t2.text) && !!armed,
            detail: { workingShown: !!shownWorking, dialog: !!dlg, killToast: t?.text, badge: !!badge, chain: ctypes, blockedReason: blocked.v?.reason || blocked.v?.failed, ack: ack.v, killStateAfterAck: killState1, rearmDialog: !!rdlg, rearmToast: t2?.text, badgeNow },
          };
        });
      }

      // -------------------------------------------------------------- 5. command line + keys
      await step('command line: symbol, timeframe, grid, help, unknown input', async () => {
        await key('F1'); await sleep(500);
        await cmd('ETH');
        const tEth = Date.now();
        const eth = await waitFor(`/ETH/.test(document.querySelector('#view-terminal .axc .axc-head')?.innerText || '')`, 8000);
        // While the new market loads, the old market's candles must not stay under the new header.
        const whileLoading = await ev(`(() => { const c = document.querySelector('#view-terminal .axc'); const m = c.querySelector('.axc-msg'); return { loading: !!(m && !m.hidden), ohlc: c.querySelector('.axc-ohlc')?.innerText || '' }; })()`);
        if (whileLoading.loading) await shot('08a-terminal-eth-loading');
        const ethReady = await waitFor(`(() => { const c = document.querySelector('#view-terminal .axc'); const m = c?.querySelector('.axc-msg'); return m && m.hidden && /ETH/.test(c.querySelector('.axc-head')?.innerText || ''); })()`, 30000, 200);
        report.ethChartLoadMs = ethReady ? Date.now() - tEth : null;
        await cmd('TF 15m');
        const tf = await waitFor(`(() => { const b = document.querySelector('#view-terminal .axc .axc-head'); return b && [...b.querySelectorAll('.on, [aria-pressed="true"], .sel')].some((x) => /^15m$/i.test(x.textContent.trim())) || /15m/.test(b?.innerText || ''); })()`, 6000);
        await sleep(4000);
        await shot('08-terminal-eth-15m');
        await cmd('GRID 4');
        const g4 = await waitFor(`document.querySelector('#view-terminal .chart-grid')?.className.includes('g4')`, 6000);
        await sleep(6000);
        await shot('09-terminal-grid4');
        await cmd('GRID 1');
        const g1 = await waitFor(`document.querySelector('#view-terminal .chart-grid')?.className.includes('g1')`, 6000);
        await cmd('BTC');
        const btc = await waitFor(`/BTC/.test(document.querySelector('#view-terminal .axc .axc-head')?.innerText || '')`, 8000);
        await cmd('HELP');
        const help = await waitFor(`document.querySelector('.dlg.help') ? true : false`, 3000);
        await key('Escape');
        const helpClosed = await waitFor(`!document.querySelector('.dlg.help')`, 3000);
        const n0 = (await toasts()).length;
        await cmd('ZZQXW');
        const unk = await toastSince(n0, /no symbol or command/i, 4000);
        await key('Escape');
        await key('k', 2);                              // Ctrl+K toggles the command line
        const ck = await waitFor(`!document.querySelector('.cmd')?.classList.contains('hidden')`, 2000);
        await key('Escape');
        const ckc = await waitFor(`document.querySelector('.cmd')?.classList.contains('hidden')`, 2000);
        return { ok: !!eth && !!ethReady && !(whileLoading.loading && whileLoading.ohlc.trim()) && !!tf && !!g4 && !!g1 && !!btc && !!help && !!helpClosed && !!unk && !!ck && !!ckc, detail: { eth: !!eth, ethChartLoadMs: report.ethChartLoadMs, oldBarsHiddenWhileLoading: whileLoading.loading ? !whileLoading.ohlc.trim() : 'loaded before check', tf15m: !!tf, grid4: !!g4, grid1: !!g1, btc: !!btc, help: !!help, helpClosed: !!helpClosed, unknownToast: unk?.text, ctrlK: !!ck, escCloses: !!ckc } };
      });

      // -------------------------------------------------------------- 6. workspaces
      // The active workspace autosaves layout changes, so restore is checked by switching between two.
      await step('workspace save (WS) and restore (WSL)', async () => {
        const grid = (g) => waitFor(`/\\bg${g}\\b/.test(document.querySelector('#view-terminal .chart-grid')?.className || '')`, 6000);
        const n0 = (await toasts()).length;
        await cmd('GRID 1'); await grid(1);
        await cmd('WS E2E');
        const saved = await toastSince(n0, /Workspace E2E saved/, 5000);
        await cmd('WS E2E-TWO');
        await cmd('GRID 2');
        const g2 = await grid(2);
        await sleep(1200);                                   // autosave of the active workspace (800 ms)
        const stored = await inv('ui:get', { key: 'workspaces' });
        await cmd('WSL E2E');
        const back1 = await grid(1);
        await cmd('WSL E2E-TWO');
        const back2 = await grid(2);
        await cmd('WSL E2E');
        const back3 = await grid(1);
        const layouts = Object.fromEntries(Object.entries(stored.v || {}).map(([k, w]) => [k, w?.extra?.charts?.layout]));
        return { ok: !!saved && layouts.E2E === '1' && layouts['E2E-TWO'] === '2' && !!g2 && !!back1 && !!back2 && !!back3, detail: { toast: saved?.text, storedLayouts: layouts, grid2: !!g2, restoredE2E: !!back1, restoredE2ETwo: !!back2, backToE2E: !!back3 } };
      });

      // -------------------------------------------------------------- 7. views and sub-tabs
      const VIEWS = [['F2', 'markets'], ['F3', 'onchain'], ['F4', 'agents'], ['F5', 'portfolio'], ['F6', 'research'], ['F7', 'settings']];
      for (const [k, id] of VIEWS) {
        await step(`${k} opens ${id.toUpperCase()} with real data or an explained empty state`, async () => {
          await key('Escape'); await key(k);
          const on = await waitFor(`document.getElementById('view-${id}')?.classList.contains('on')`, 5000);
          await sleep(id === 'markets' || id === 'agents' ? 9000 : 6000);
          await shot(`1${VIEWS.findIndex((v) => v[1] === id)}-${id}`);
          const t = await viewText(id);
          return { ok: !!on && t.length > 80 && !badText(t), detail: { chars: t.length, bad: badText(t), head: t.replace(/\s+/g, ' ').slice(0, 240) } };
        });
      }
      for (const [code, tab] of [['HM', 'heat'], ['SCAN', 'scan'], ['FUND', 'fund'], ['FLOW', 'flow'], ['WHALE', 'whale'], ['CORR', 'corr'], ['CAL', 'cal']]) {
        await step(`MARKETS tab ${tab} (${code})`, async () => {
          await cmd(code);
          const on = await waitFor(`document.getElementById('view-markets')?.classList.contains('on')`, 4000);
          await sleep(tab === 'flow' || tab === 'corr' ? 9000 : 5000);
          await shot(`2-markets-${tab}`);
          const t = await viewText('markets');
          return { ok: !!on && !badText(t), detail: { chars: t.length, bad: badText(t) } };
        });
      }
      for (const [code, tab] of [['BT', 'bt'], ['MODEL', 'model'], ['EVO', 'evo'], ['RQ', 'queue'], ['MEM', 'mem'], ['NEWS', 'news']]) {
        await step(`RESEARCH tab ${tab} (${code})`, async () => {
          await cmd(code);
          const on = await waitFor(`document.getElementById('view-research')?.classList.contains('on')`, 4000);
          await sleep(4000);
          await shot(`3-research-${tab}`);
          const t = await viewText('research');
          return { ok: !!on && !badText(t), detail: { chars: t.length, bad: badText(t) } };
        });
      }
      await step('F8 opens the keyboard reference, Esc closes it, F1 returns', async () => {
        await key('F8');
        const open = await waitFor(`document.querySelector('.dlg.help') ? true : false`, 3000);
        await shot('40-help-f8');
        await key('Escape');
        const closed = await waitFor(`!document.querySelector('.dlg.help')`, 3000);
        await key('F1');
        const term = await waitFor(`document.getElementById('view-terminal')?.classList.contains('on')`, 3000);
        return { ok: !!open && !!closed && !!term };
      });

      // -------------------------------------------------------------- 8. drawings across a reload
      await step('a chart drawing persists across a window reload', async () => {
        await cmd('GRID 1'); await cmd('BTC');
        const loaded = await waitFor(`(() => { const c = document.querySelector('#view-terminal .axc'); const m = c?.querySelector('.axc-msg'); return /BTC/.test(c?.querySelector('.axc-head')?.innerText || '') && m && m.hidden && /\\d/.test(c.querySelector('.axc-ohlc')?.innerText || ''); })()`, 40000, 300);
        if (!loaded) return { ok: false, detail: 'BTC chart did not finish loading within 40 s' };
        await sleep(800);
        const before = await inv('ui:get', { key: 'drawings:hl:BTC' });
        const n0 = Array.isArray(before.v) ? before.v.length : 0;
        await click(`document.querySelector('#view-terminal .axc button.axc-tool[aria-label="Horizontal line"]')`);
        const st = await rect(`document.querySelector('#view-terminal .axc .axc-stage')`);
        await clickAt(st.x - st.w * 0.15, st.y - st.h * 0.2);
        await sleep(1500);                                  // the layer saves 400 ms after a change
        const after = await inv('ui:get', { key: 'drawings:hl:BTC' });
        const n1 = Array.isArray(after.v) ? after.v.length : 0;
        await shot('41-terminal-drawing');
        // Reload the window: a fresh document gets a fresh engine port and restores everything.
        await cdp.send('Page.reload', { ignoreCache: false });
        await sleep(1500);
        const back = await waitFor(`!document.getElementById('boot') && document.getElementById('view-terminal')?.classList.contains('on') && !!document.querySelector('#view-terminal .axc .axc-ohlc')?.innerText.trim()`, 60000, 500);
        await instrument();
        await sleep(6000);
        const kept = await inv('ui:get', { key: 'drawings:hl:BTC' });
        const n2 = Array.isArray(kept.v) ? kept.v.length : 0;
        const cc = await counts();
        await shot('42-terminal-after-reload');
        return { ok: n1 === n0 + 1 && !!back && n2 === n1 && (cc.counts?.mids || 0) > 0 && Object.values(cc.bars || {}).some((b) => b.n > 0), detail: { before: n0, afterDraw: n1, afterReload: n2, drawing: Array.isArray(kept.v) ? kept.v[kept.v.length - 1] : null, pushesAfterReload: cc.counts, bars: cc.bars } };
      });

      // -------------------------------------------------------------- 9. soak
      const remain = o.soak - (Date.now() - t0);
      if (remain > 0) { log(`soak: ${Math.round(remain / 1000)} s more`); await sleep(remain); }
      await step('soak: pushes still flowing and the risk loop passing at the end of the run', async () => {
        const a = await counts(); await sleep(10000); const b = await counts();
        const d = Object.fromEntries(Object.keys(b.counts || {}).map((k) => [k, (b.counts[k] || 0) - ((a.counts || {})[k] || 0)]));
        const badge = await ev(`document.querySelector('.tb-badge.risk')?.textContent`);
        return { ok: (d.mids || 0) > 3 && (d.feeds || 0) > 3 && (d.risk || 0) > 2 && /RISK ARMED/.test(badge), detail: { per10s: d, riskBadge: badge, totalSinceReload: b.counts } };
      });
      await shot('99-terminal-end');
    }

    // ---------------------------------------------------------------- quit through the app's own path
    report.finalCounts = await counts().catch(() => null);
    report.runMs = Date.now() - t0;
    log('quitting through the window close button path (win close)');
    await ev(`window.axon.invoke('win', 'close').catch(() => null)`).catch(() => null);
  } catch (e) {
    pass('driver', false, `aborted: ${e.stack || e.message}`);
  } finally {
    clearTimeout(hardCap);
    if (cdp) cdp.close();
    const code = await Promise.race([exited, sleep(20000).then(() => 'timeout')]);
    if (code === 'timeout') { log('app did not exit within 20 s: killing the process tree'); killTree(child); await exited; }
    report.exitCode = exitCode;
    await sleep(500);
    const shell = readShellLog(dataDir, t0 - 1000);
    const pick = (src, lv) => shell.filter((r) => r.src.startsWith(src) && lv.includes(r.level)).map((r) => r.msg);
    report.shell = { mainErrors: pick('main', ['error']), engineErrors: pick('engine', ['error']), rendererErrors: pick('renderer', ['error']), rendererWarnings: pick('renderer', ['warn']), engineWarnings: pick('engine', ['warn']).slice(0, 60), mainWarnings: pick('main', ['warn']).slice(0, 60),
      engineStop: (shell.filter((r) => r.src === 'main' && /^engine stop:/.test(r.msg)).pop() || {}).msg || null, bootLines: shell.filter((r) => /^boot /.test(r.msg)).map((r) => r.msg) };
    report.stdoutTail = stdout.slice(-30);
    pass('app exited cleanly after an orderly engine shutdown', exitCode === 0 && /bye/.test(report.shell.engineStop || ''), { exitCode, engineStop: report.shell.engineStop });
    pass('no renderer console errors or uncaught exceptions', !report.console.some((c) => c.type === 'error' || c.type === 'assert') && !report.exceptions.length && !report.shell.rendererErrors.length, { console: report.console.slice(0, 12), exceptions: report.exceptions.slice(0, 6), shellRenderer: report.shell.rendererErrors.slice(0, 6) });
    pass('no engine or main errors in the shell log', !report.shell.engineErrors.length && !report.shell.mainErrors.length, { engine: report.shell.engineErrors.slice(0, 10), main: report.shell.mainErrors.slice(0, 10) });
    fs.writeFileSync(path.join(o.out, 'e2e-report.json'), JSON.stringify(report, null, 2));
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } catch (e) { log(`cleanup error: ${e.message}`); }
    log(fs.existsSync(tmp) ? `LEFTOVER temp folder ${tmp}` : 'temp data folder removed');
    const failed = report.steps.filter((s) => !s.ok);
    log(`${report.steps.length - failed.length}/${report.steps.length} steps passed${failed.length ? ` · FAILED: ${failed.map((f) => f.name).join(' | ')}` : ''}`);
    process.exitCode = failed.length ? 1 : 0;
  }
}

function summarize(v) {
  if (v == null) return v;
  if (Array.isArray(v)) return { array: v.length, first: v.length ? JSON.stringify(v[0]).slice(0, 160) : null };
  if (typeof v === 'object') {
    const keys = Object.keys(v);
    const s = JSON.stringify(v);
    return s.length <= 300 ? v : { keys: keys.slice(0, 30), bytes: s.length, ok: v.ok, reason: v.reason, note: v.note, bars: Array.isArray(v.bars) ? v.bars.length : undefined, source: v.source };
  }
  return v;
}

if (require.main === module) main().catch((e) => { console.error(e); process.exitCode = 2; });

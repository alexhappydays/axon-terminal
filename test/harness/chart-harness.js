// Chart harness: runs the real chart modules in an off-screen Electron window against REAL
// Hyperliquid data and writes screenshots.
//
//   npx electron test/harness/chart-harness.js --out <dir> [--only main,grid] [--settle 1500]
//   node test/harness/chart-harness.js --record        (re-records test/fixtures/chart-*.json; no Electron)
//   node test/harness/chart-harness.js --record-book   (re-records only the L2 book fixture)
//
// The harness main stands in for the engine: it implements the chart IPC (chart:history,
// chart:sub, trades:sub, funding:history, oi:history, book:watch, ui:get/set, alerts:*) with
// Hyperliquid REST through engine/net/http.js and the Hyperliquid WebSocket through `ws`.
// Sub-minute bars are aggregated from real trades received since the harness started.
// It never touches the user's data folder: userData and AXON_DATA point at a temp directory.
const path = require('path');
const fs = require('fs');
const os = require('os');
const WebSocket = require('ws');
const http = require('../../engine/net/http.js');
const clock = require('../../engine/net/clock.js');

const ROOT = path.join(__dirname, '..', '..');
const args = process.argv.slice(2);
const argVal = (name, def) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : def; };

const S = 1000, M = 60 * S, H = 60 * M, D = 24 * H;
const TF_MS = { '1s': S, '5s': 5 * S, '15s': 15 * S, '30s': 30 * S, '1m': M, '3m': 3 * M, '5m': 5 * M, '15m': 15 * M, '30m': 30 * M, '1h': H, '4h': 4 * H, '1d': D, '1w': 7 * D, '1M': 31 * D };
const now = () => clock.serverNow();
const hhmmss = (t) => new Date(t).toISOString().slice(11, 19);

function parseKey(key) {
  const m = /^hl:([A-Za-z0-9]{1,16})$/.exec(String(key || ''));
  if (!m) throw new Error(`harness serves Hyperliquid perps only (got ${String(key).slice(0, 40)})`);
  return m[1];
}

// ------------------------------------------------------------------ Hyperliquid REST
async function candles(coin, tf, { before, limit = 500 } = {}) {
  const step = TF_MS[tf];
  const endTime = Number.isFinite(before) ? before - 1 : now() + 5000;
  // Hyperliquid answers 422 to a negative startTime (1000 monthly bars reach back before 1970).
  const startTime = Math.max(0, endTime - Math.min(5000, Math.max(1, limit)) * step);
  const rows = await http.hlInfo({ type: 'candleSnapshot', req: { coin, interval: tf, startTime, endTime } });
  if (!Array.isArray(rows)) throw new Error('candleSnapshot returned no array');
  const t = now();
  // The last REST candle is still forming whenever its close time T is in the future.
  return rows.map((r) => ({ t: r.t, T: r.T, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +r.v, n: r.n, closed: r.T < t }));
}

async function fundingHistory(coin, days) {
  let startTime = now() - Math.min(365, Math.max(1, days)) * D;
  const out = [];
  for (let page = 0; page < 20; page++) {
    const rows = await http.hlInfo({ type: 'fundingHistory', coin, startTime });
    if (!Array.isArray(rows) || !rows.length) break;
    // Settlement stamps carry a few ms of offset: floor to the hour.
    for (const r of rows) out.push({ t: Math.floor(r.time / H) * H, rate: +r.fundingRate });
    if (rows.length < 500) break;
    startTime = rows[rows.length - 1].time + 1;
  }
  return out;
}

// ------------------------------------------------------------------ trade -> bar aggregation
// Bars exist only for buckets that contain at least one trade. buyV = aggressor-buy volume.
// With dropPartial, the bucket holding the earliest trade is skipped: the stream started
// somewhere inside it, so its open/high/low/volume cannot be known.
function aggregateTrades(trades, step, { dropPartial = false } = {}) {
  const map = new Map();
  const sorted = trades.slice().sort((a, b) => a.time - b.time);       // stable: arrival order within a millisecond
  const minT = dropPartial && sorted.length ? (Math.floor(sorted[0].time / step) + 1) * step : -Infinity;
  for (const tr of sorted) {
    if (tr.time < minT) continue;
    const t = Math.floor(tr.time / step) * step, px = +tr.px, sz = +tr.sz;
    let b = map.get(t);
    if (!b) { b = { t, o: px, h: px, l: px, c: px, v: 0, buyV: 0, n: 0 }; map.set(t, b); }
    if (px > b.h) b.h = px;
    if (px < b.l) b.l = px;
    b.c = px; b.v += sz; b.n++;
    if (tr.side === 'B') b.buyV += sz;
  }
  return [...map.values()].sort((a, b) => a.t - b.t);
}

// ------------------------------------------------------------------ fixture recorder (plain node)
function fixtureSaver() {
  const dir = path.join(ROOT, 'test', 'fixtures');
  fs.mkdirSync(dir, { recursive: true });
  return (name, obj) => { fs.writeFileSync(path.join(dir, name), JSON.stringify(obj)); console.log('wrote', name); };
}

async function recordFixtures() {
  await clock.sync();
  const save = fixtureSaver();
  for (const [coin, tf, n] of [['BTC', '1h', 720], ['ETH', '15m', 600]]) {
    const bars = (await candles(coin, tf, { limit: n })).filter((b) => b.closed).map(({ closed, ...b }) => b);
    save(`chart-hl-${coin}-${tf}.json`, { meta: { source: 'Hyperliquid POST /info candleSnapshot', coin, interval: tf, recordedAt: new Date(now()).toISOString(), note: 'closed bars only; the forming bar was dropped' }, bars });
  }
  const funding = await http.hlInfo({ type: 'fundingHistory', coin: 'BTC', startTime: now() - 7 * D });
  save('chart-hl-BTC-funding.json', { meta: { source: 'Hyperliquid POST /info fundingHistory', coin: 'BTC', recordedAt: new Date(now()).toISOString() }, rows: funding.map((r) => ({ time: r.time, fundingRate: r.fundingRate })) });
  await recordBook(save);
  const trades = await new Promise((resolve, reject) => {
    const ws = new WebSocket('wss://api.hyperliquid.xyz/ws');
    const seen = new Set(), list = [];
    const done = setTimeout(() => { ws.close(); resolve(list); }, 75e3);
    ws.on('open', () => ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'trades', coin: 'BTC' } })));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw);
      if (msg.channel !== 'trades') return;
      for (const t of msg.data) { if (seen.has(t.tid)) continue; seen.add(t.tid); list.push({ coin: t.coin, side: t.side, px: t.px, sz: t.sz, time: t.time, tid: t.tid }); }
    });
    ws.on('error', (e) => { clearTimeout(done); reject(e); });
  });
  trades.sort((a, b) => a.time - b.time);
  save('chart-hl-BTC-trades.json', { meta: { source: 'Hyperliquid WS trades (first message is the 30-trade snapshot), deduped by tid', coin: 'BTC', recordedAt: new Date(now()).toISOString(), seconds: 75 }, trades });
}

// One real L2 snapshot (20 levels a side), normalized to the contract's Book shape.
async function recordBook(save) {
  const raw = await http.hlInfo({ type: 'l2Book', coin: 'BTC' });
  if (!raw || !Array.isArray(raw.levels) || raw.levels.length !== 2) throw new Error('l2Book returned no levels');
  const side = (levels) => levels.map((l) => [+l.px, +l.sz]);
  save('chart-hl-BTC-l2book.json', {
    meta: { source: 'Hyperliquid POST /info l2Book', coin: 'BTC', recordedAt: new Date(now()).toISOString(), note: 'levels as sent by the venue, best first' },
    book: { k: 'hl:BTC', bids: side(raw.levels[0]), asks: side(raw.levels[1]), t: raw.time, r: Date.now() },
  });
}

if (process.versions.electron) runHarness();
else if (require.main === module && args.includes('--record')) recordFixtures().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
else if (require.main === module && args.includes('--record-book')) clock.sync().then(() => recordBook(fixtureSaver())).then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
else if (require.main === module) { console.error('Run with: npx electron test/harness/chart-harness.js --out <dir>   (or: node test/harness/chart-harness.js --record)'); process.exit(2); }

// ------------------------------------------------------------------ Electron harness
function runHarness() {
  const { app, BrowserWindow, ipcMain } = require('electron');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-chart-harness-'));
  const outDir = path.resolve(argVal('--out', path.join(tmp, 'shots')));
  const only = argVal('--only', '').split(',').filter(Boolean);
  const settleMs = Number(argVal('--settle', 1200));
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(path.join(tmp, 'data'), { recursive: true });
  app.setPath('userData', path.join(tmp, 'userData'));      // never the real %APPDATA%\AXIOM Terminal
  process.env.AXON_DATA = path.join(tmp, 'data');

  let win = null;
  const log = (...a) => console.log('[harness]', ...a);
  const send = (type, data) => { if (win && !win.isDestroyed()) win.webContents.send('evt', { type, data }); };

  // ---- Hyperliquid WebSocket (one socket, reference-counted subscriptions, resubscribe on reconnect)
  const subs = new Map();                 // JSON(subscription) -> count
  const stats = { wsMsgs: 0, candleMsgs: 0, tradeMsgs: 0, bookMsgs: 0, reconnects: 0, tradesSeen: 0 };
  let ws = null, wsOpen = false, pingTimer = null, closing = false;
  function wsSend(obj) { if (wsOpen) ws.send(JSON.stringify(obj)); }
  function connect() {
    ws = new WebSocket('wss://api.hyperliquid.xyz/ws');
    ws.on('open', () => {
      wsOpen = true;
      for (const k of subs.keys()) wsSend({ method: 'subscribe', subscription: JSON.parse(k) });
      pingTimer = setInterval(() => wsSend({ method: 'ping' }), 20e3);
    });
    ws.on('message', (raw) => { let msg; try { msg = JSON.parse(raw); } catch { return; } stats.wsMsgs++; try { onWs(msg); } catch (e) { log('ws handler error', e.message); } });
    ws.on('close', () => { wsOpen = false; clearInterval(pingTimer); if (!closing) { stats.reconnects++; setTimeout(connect, 1000); } });
    ws.on('error', (e) => log('ws error', e.message));
  }
  function subscribe(subscription) {
    const k = JSON.stringify(subscription);
    subs.set(k, (subs.get(k) || 0) + 1);
    if (subs.get(k) === 1) wsSend({ method: 'subscribe', subscription });
  }
  function unsubscribe(subscription) {
    const k = JSON.stringify(subscription);
    if (!subs.has(k)) return;
    subs.set(k, subs.get(k) - 1);
    if (subs.get(k) <= 0) { subs.delete(k); wsSend({ method: 'unsubscribe', subscription }); }
  }

  // ---- state fed by the socket
  const tradeStore = new Map();           // coin -> { list, seen:Set, since }
  const barSubs = new Map();              // 'key|tf' -> { count, coin, tf, lastT, pending: Map<t, bar>, closedSent:Set }
  const tradeSubs = new Map();            // key -> { count, queue }
  const oiStore = new Map();              // coin -> [{ t, oiUsd }]
  let bookKey = null, bookPending = null;

  function store(coin) {
    let s = tradeStore.get(coin);
    if (!s) { s = { list: [], seen: new Set(), since: now() }; tradeStore.set(coin, s); subscribe({ type: 'trades', coin }); }
    return s;
  }

  // Open time of the first bucket known to be complete (the one after the earliest trade's bucket).
  function firstFullBucket(s, step) {
    let min = Infinity;
    for (const t of s.list) if (t.time < min) min = t.time;
    return Number.isFinite(min) ? (Math.floor(min / step) + 1) * step : Infinity;
  }

  function onWs(msg) {
    if (msg.channel === 'candle') {
      stats.candleMsgs++;
      const d = msg.data, sub = barSubs.get(`hl:${d.s}|${d.i}`);
      if (!sub) return;
      const bar = { t: d.t, T: d.T, o: +d.o, h: +d.h, l: +d.l, c: +d.c, v: +d.v, n: d.n, closed: false };
      // A candle for a new open time means the previous one is final: flush it as closed first.
      if (sub.last && bar.t > sub.last.t) sub.pending.set(sub.last.t, { ...sub.last, closed: true });
      sub.last = bar;
      sub.pending.set(bar.t, bar);
    } else if (msg.channel === 'trades') {
      stats.tradeMsgs++;
      const r = Date.now();
      const fresh = [];
      for (const t of msg.data) {
        const s = tradeStore.get(t.coin);
        if (!s || s.seen.has(t.tid)) continue;          // dedupe by tid (never by hash)
        s.seen.add(t.tid); s.list.push(t); fresh.push(t); stats.tradesSeen++;
      }
      if (!fresh.length) return;
      const coin = fresh[0].coin;
      const ts = tradeSubs.get(`hl:${coin}`);
      if (ts) for (const t of fresh) ts.queue.push({ k: `hl:${coin}`, v: 'hl', s: coin, a: coin, p: +t.px, q: +t.sz, side: t.side === 'B' ? 'buy' : 'sell', t: t.time, r, id: String(t.tid) });
      // Rebuild the touched buckets of every sub-minute subscription on this coin.
      for (const sub of barSubs.values()) {
        if (sub.coin !== coin || TF_MS[sub.tf] >= M) continue;
        const step = TF_MS[sub.tf];
        const touched = new Set(fresh.map((t) => Math.floor(t.time / step) * step));
        const s = tradeStore.get(coin);
        for (const bt of touched) {
          if (bt < firstFullBucket(s, step)) continue;
          const [bar] = aggregateTrades(s.list.filter((t) => t.time >= bt && t.time < bt + step), step);
          if (bar) { bar.closed = bt + step <= now(); sub.pending.set(bt, bar); if (!sub.last || bt >= sub.last.t) sub.last = bar; }
        }
      }
    } else if (msg.channel === 'l2Book') {
      stats.bookMsgs++;
      const d = msg.data;
      if (`hl:${d.coin}` !== bookKey) return;
      const bids = d.levels[0].map((l) => [+l.px, +l.sz]), asks = d.levels[1].map((l) => [+l.px, +l.sz]);
      const sum = (side) => side.reduce((a, l) => a + l[0] * l[1], 0);
      const bv = sum(bids), av = sum(asks);
      bookPending = { k: bookKey, bids, asks, t: d.time, r: Date.now(), imbalance: bv + av > 0 ? (bv - av) / (bv + av) : 0, spreadBps: bids.length && asks.length ? ((asks[0][0] - bids[0][0]) / ((asks[0][0] + bids[0][0]) / 2)) * 1e4 : null };
    } else if (msg.channel === 'activeAssetCtx') {
      const d = msg.data, list = oiStore.get(d.coin);
      if (!list) return;
      const t = now(), oiUsd = +d.ctx.openInterest * +d.ctx.markPx;
      if (Number.isFinite(oiUsd) && (!list.length || t - list[list.length - 1].t >= 5000)) list.push({ t, oiUsd });
    }
  }

  // Coalesced pushes: bars <= 4/s per key/tf, trades every 200 ms, book <= 4/s.
  const flushBars = setInterval(() => {
    const t = now();
    for (const [id, sub] of barSubs) {
      const step = TF_MS[sub.tf];
      // A sub-minute bucket that has ended is final even if no later trade arrives.
      if (step < M && sub.last && !sub.last.closed && sub.last.t + step <= t) { sub.last.closed = true; sub.pending.set(sub.last.t, sub.last); }
      if (!sub.pending.size) continue;
      const [key, tf] = id.split('|');
      for (const bar of [...sub.pending.values()].sort((a, b) => a.t - b.t)) send('bar', { key, tf, bar });
      sub.pending.clear();
    }
    if (bookPending) { send('book', bookPending); bookPending = null; }
  }, 250);
  const flushTrades = setInterval(() => {
    for (const [key, ts] of tradeSubs) { if (ts.queue.length) { send('trades', { key, list: ts.queue.splice(0) }); } }
  }, 200);

  // ---- IPC handlers (argument types checked like the real preload/main would)
  const ui = new Map();
  const faults = [];
  const uiFile = path.join(tmp, 'data', 'ui.json');
  const alerts = [];
  let alertSeq = 0;
  const str = (v, max = 64) => { if (typeof v !== 'string' || !v || v.length > max) throw new Error('bad argument'); return v; };
  const handlers = {
    async 'chart:history'(a) {
      const coin = parseKey(a.key), tf = str(a.tf, 4);
      if (!TF_MS[tf]) throw new Error(`unsupported timeframe ${tf}`);
      const limit = Number.isFinite(a.limit) ? Math.min(5000, Math.max(1, a.limit)) : 500;
      const source = { venue: 'Hyperliquid', market: `${coin}-PERP`, key: a.key };
      if (TF_MS[tf] >= M) {
        const bars = await candles(coin, tf, { before: a.before, limit });
        // Like the engine: the same note in source.note and in the top-level note.
        const iso = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
        const note = `Hyperliquid ${tf} candleSnapshot; ${bars.length} bars${bars.length ? ` ${iso(bars[0].t)} -> ${iso(bars[bars.length - 1].t)}` : ''}`;
        return { bars, complete: true, source: { ...source, feed: 'Hyperliquid candleSnapshot + WS candle', note }, note };
      }
      const s = store(coin);
      let bars = aggregateTrades(s.list, TF_MS[tf], { dropPartial: true });
      const t = now();
      for (const b of bars) b.closed = b.t + TF_MS[tf] <= t;
      if (Number.isFinite(a.before)) bars = bars.filter((b) => b.t < a.before);
      return {
        bars: bars.slice(-limit), complete: false, source: { ...source, feed: 'Hyperliquid WS trades → bars' },
        note: s.list.length
          ? `built from ${s.list.length.toLocaleString('en-US')} Hyperliquid trades since ${hhmmss(firstFullBucket(s, TF_MS[tf]))} UTC; buckets without a trade have no bar`
          : `waiting for the first Hyperliquid trades (subscribed ${hhmmss(s.since)} UTC)`,
      };
    },
    'chart:sub'(a) {
      const coin = parseKey(a.key), tf = str(a.tf, 4), id = `${a.key}|${tf}`;
      if (!TF_MS[tf]) throw new Error(`unsupported timeframe ${tf}`);
      let sub = barSubs.get(id);
      if (!sub) {
        sub = { count: 0, coin, tf, last: null, pending: new Map() };
        barSubs.set(id, sub);
        if (TF_MS[tf] >= M) subscribe({ type: 'candle', coin, interval: tf }); else store(coin);
      }
      sub.count++;
      return { ok: true };
    },
    'chart:unsub'(a) {
      const id = `${a.key}|${a.tf}`, sub = barSubs.get(id);
      if (!sub) return { ok: true };
      if (--sub.count <= 0) { barSubs.delete(id); if (TF_MS[sub.tf] >= M) unsubscribe({ type: 'candle', coin: sub.coin, interval: sub.tf }); }
      return { ok: true };
    },
    'trades:sub'(a) { const coin = parseKey(a.key); store(coin); const ts = tradeSubs.get(a.key) || { count: 0, queue: [] }; ts.count++; tradeSubs.set(a.key, ts); return { ok: true }; },
    'trades:unsub'(a) { const ts = tradeSubs.get(a.key); if (ts && --ts.count <= 0) tradeSubs.delete(a.key); return { ok: true }; },
    'funding:history'(a) { return fundingHistory(str(a.coin, 16), Number(a.days) || 30); },
    'oi:history'(a) {
      const coin = str(a.coin, 16);
      if (!oiStore.has(coin)) { oiStore.set(coin, []); subscribe({ type: 'activeAssetCtx', coin }); }
      return oiStore.get(coin).slice();
    },
    'book:watch'(a) {
      const coin = parseKey(a.key);
      if (bookKey) unsubscribe({ type: 'l2Book', coin: parseKey(bookKey) });
      bookKey = a.key; subscribe({ type: 'l2Book', coin });
      return { ok: true };
    },
    'ui:get'(a) { return ui.has(str(a.key, 128)) ? JSON.parse(ui.get(a.key)) : null; },
    'ui:set'(a) {
      const json = JSON.stringify(a.value ?? null);
      if (json.length > 512 * 1024) throw new Error('value too large');
      ui.set(str(a.key, 128), json);
      fs.writeFileSync(uiFile, JSON.stringify(Object.fromEntries(ui)));
      return { ok: true };
    },
    'alerts:list'() { return alerts.slice(); },
    'alerts:add'(a) {
      parseKey(a.key);
      if (!Number.isFinite(a.price) || a.price <= 0 || !['above', 'below'].includes(a.dir)) throw new Error('bad alert');
      const al = { id: `al${++alertSeq}`, key: a.key, price: a.price, dir: a.dir, note: String(a.note || '').slice(0, 80), t: now() };
      alerts.push(al);
      return al;
    },
    'alerts:remove'(a) { const i = alerts.findIndex((x) => x.id === a.id); if (i >= 0) alerts.splice(i, 1); return { ok: i >= 0 }; },
    'open:external'(url) { log('open:external (not opened in the harness):', String(url).slice(0, 120)); return null; },
    // Fault injection for the failure-path scenarios: the next `times` calls of `channel` whose
    // argument contains `match` throw `error`.
    'harness:fault'(a) {
      faults.push({ channel: str(a.channel, 32), match: String(a.match || ''), times: Math.max(1, Math.min(10, Number(a.times) || 1)), error: String(a.error || 'injected fault').slice(0, 120) });
      return { ok: true };
    },
    'harness:stats'() { return { ...stats, http: http.stats()['api.hyperliquid.xyz'] || null, clock: clock.status(), tradesByCoin: Object.fromEntries([...tradeStore].map(([c, s]) => [c, s.list.length])) }; },
  };

  // ---- scenarios
  const SCENARIOS = ['main', 'indicators', 'drawings-a', 'drawings-b', 'interact', 'heikin-log', 'compare', 'state', 'grid', 'depth', 'timeframes', 'five-sec', 'live-gaps', 'sub-fail', 'persist-fail', 'cap'];
  const results = [];
  let doneResolve = null;

  async function capture(name) {
    const img = await win.webContents.capturePage();
    const file = path.join(outDir, `${name}.png`);
    fs.writeFileSync(file, img.toPNG());
    return { file, size: img.getSize() };
  }

  async function runAll() {
    const list = only.length ? SCENARIOS.filter((s) => only.includes(s)) : SCENARIOS;
    for (const name of list) {
      const res = await new Promise((resolve) => {
        doneResolve = resolve;
        win.webContents.send('harness:run', name);
        setTimeout(() => resolve({ name, ok: false, error: 'scenario timed out after 330 s' }), 330e3);
      });
      doneResolve = null;
      await new Promise((r) => setTimeout(r, settleMs));
      let shot = null;
      try { shot = await capture(name); } catch (e) { res.ok = false; res.error = `${res.error || ''} capture failed: ${e.message}`; }
      results.push({ ...res, png: shot && shot.file, pngSize: shot && shot.size });
      log(`${res.ok ? 'OK  ' : 'FAIL'} ${name}${res.error ? ` — ${res.error}` : ''}${res.info ? ` ${JSON.stringify(res.info)}` : ''}`);
    }
    const summary = { outDir, tmp, at: new Date().toISOString(), stats: handlers['harness:stats'](), results };
    fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));
    log('summary', path.join(outDir, 'summary.json'));
    shutdown(results.every((r) => r.ok) ? 0 : 1);
  }

  function shutdown(code) {
    closing = true;
    clearInterval(flushBars); clearInterval(flushTrades); clearInterval(pingTimer);
    try { if (ws) ws.terminate(); } catch { /* already closed */ }
    clock.stop();
    try { if (win && !win.isDestroyed()) win.destroy(); } catch { /* */ }
    app.exit(code);
  }

  app.whenReady().then(async () => {
    try { await clock.sync(); } catch (e) { log('clock sync failed, using local time:', e.message); }
    connect();
    // Start collecting trades and open interest immediately so the late scenarios have real data.
    store('BTC'); store('ETH');
    for (const coin of ['BTC', 'ETH']) { oiStore.set(coin, []); subscribe({ type: 'activeAssetCtx', coin }); }

    ipcMain.handle('axon', async (_e, channel, arg) => {
      const fn = handlers[channel];
      if (!fn) throw new Error('blocked channel');
      const f = faults.find((x) => x.times > 0 && x.channel === channel && (!x.match || JSON.stringify(arg ?? null).includes(x.match)));
      if (f) { f.times--; log(`fault injected: ${channel} ${f.match}`); throw new Error(f.error); }
      return fn(arg && typeof arg === 'object' ? arg : arg ?? {});
    });
    ipcMain.handle('harness:input', async (_e, ev) => {
      if (!ev || typeof ev !== 'object') return false;
      if (ev.type === 'focus') { win.webContents.focus(); return true; }
      win.webContents.sendInputEvent(ev);
      return true;
    });
    ipcMain.on('harness:done', (_e, res) => { if (doneResolve) doneResolve(res); });
    ipcMain.on('harness:log', (_e, msg) => log('page:', msg));
    // The page must report ready quickly; a script error there would otherwise hang until the watchdog.
    const readyGuard = setTimeout(() => { log('page did not become ready within 30 s (script error?)'); shutdown(1); }, 30e3);
    ipcMain.once('harness:ready', () => { clearTimeout(readyGuard); runAll().catch((e) => { log('runAll failed', e); shutdown(1); }); });

    win = new BrowserWindow({
      x: -4000, y: 60, width: 1500, height: 900, show: false, backgroundColor: '#000000', useContentSize: true,
      webPreferences: { preload: path.join(__dirname, 'chart-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
    });
    win.webContents.on('console-message', (_e, level, message) => { if (level >= 2) log('console:', message); });
    win.webContents.on('render-process-gone', (_e, d) => { log('renderer gone', d.reason); shutdown(1); });
    win.showInactive();
    await win.loadFile(path.join(__dirname, 'chart.html'));
  });

  // Never leave a process behind.
  setTimeout(() => { log('watchdog: harness exceeded 18 minutes'); shutdown(1); }, 18 * 60e3).unref();
  app.on('window-all-closed', () => shutdown(results.length ? 0 : 1));
}

module.exports = { aggregateTrades, TF_MS };

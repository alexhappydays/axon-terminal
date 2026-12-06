'use strict';
// Regression tests for the verification findings in area "data". Each one fails on the code before its fix.
//   DATA-HL-TRADE-ORDER        Hyperliquid same-millisecond trades keep arrival order (never ordered by tid)
//   DATA-CB-OUTAGE-CLOSED-BAR  bars across a feed outage: marked, corrected after any outage length, no push flood
//   TRD-V4                     partial take-profit, breakeven and trailing stop are on disk straight away
//   AG-07                      first-cycle timeout, slow-not-error, A01 publishes features as coins complete
//   UI-2                       no venue is asked for bars before 1970 (Binance.US 1M returned HTTP 400)
//   DATA-CB-CANDLE-VS-TAPE     Coinbase history says live bars and candles can differ
//   DATA-TVL-CAVEAT            the chain TVL caveat no longer blames price alone
//   AG-13 / UPG-3              earlier-build files are reported once; decisions.json is copied into the journal
//   REL-3                      unparseable research files are moved aside and reported; load errors are not "could not save"
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { LiveSeries, CandleService, bucketStart, bucketsBack } = require('../engine/market/candles');
const { Registry } = require('../engine/market/registry');
const { createHyperliquid } = require('../engine/market/venues/hyperliquid');
const { createCoinbase } = require('../engine/market/venues/coinbase');
const { createKraken } = require('../engine/market/venues/kraken');
const { createBinanceUS } = require('../engine/market/venues/binanceus');
const { Store, readJsonFile } = require('../engine/store');
const { Paper } = require('../engine/paper');
const { Audit } = require('../engine/audit');
const { AgentRegistry } = require('../engine/agents/registry');
const { importLegacy } = require('../engine/legacy');
const OC = require('../engine/market/onchain');

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-data-fixes-')); dirs.push(d); return d; };
test.after(() => { for (const d of dirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await sleep(5); } throw new Error('timeout'); }

// ------------------------------------------------------------------ DATA-HL-TRADE-ORDER
function hl(http = { hlInfo: async () => { throw new Error('no network'); } }) {
  const hlRest = require('./fixtures/market-hl-rest.json');
  const reg = new Registry(); reg.setHlMeta(hlRest.metaAndAssetCtxs[0], hlRest.spotMeta);
  const v = createHyperliquid({ registry: reg, clock: { serverNow: () => Date.now() }, http });
  v.socket.isOpen = () => true; v.socket.send = () => true;
  return v;
}
const hlMsg = (rows) => ({ channel: 'trades', data: rows.map(([time, tid, px]) => ({ coin: 'BTC', side: 'B', px: String(px), sz: '1', time, hash: '0x0', tid })) });

test('DATA-HL-TRADE-ORDER: same-millisecond Hyperliquid trades are delivered in arrival order, not tid order; bars close on the last one', () => {
  const v = hl();
  const got = [];
  v.subscribeTrades('BTC', (t) => got.push(t), {});
  const T = 1796329260000;
  v.socket.emit('message', hlMsg([[T - 5000, 1, 99]])); // the snapshot message after subscribing
  got.length = 0;
  // One WS message, three trades in the same millisecond, tids NOT in execution order.
  v.socket.emit('message', hlMsg([[T + 10, 900, 100], [T + 10, 500, 101], [T + 10, 700, 102]]));
  assert.deepEqual(got.map((t) => t.p), [100, 101, 102], 'arrival order kept');
  assert.deepEqual(got.map((t) => t.id), [900, 500, 700]);
  // A later message whose times are out of order is still sorted by time, ties in arrival order.
  got.length = 0;
  v.socket.emit('message', hlMsg([[T + 20, 20, 3], [T + 30, 30, 5], [T + 20, 10, 4]]));
  assert.deepEqual(got.map((t) => t.p), [3, 4, 5]);
  // The trade-built bar takes its open from the first and its close from the last trade as executed.
  let now = T + 100;
  const ls = new LiveSeries({ key: 'hl:BTC', tf: '1s', mode: 'trades', now: () => now, graceMs: 0 });
  const bars = []; ls.on('bar', (b) => bars.push(b));
  got.length = 0;
  v.socket.emit('message', hlMsg([[T + 1000, 9, 200], [T + 1000, 3, 205], [T + 1000, 5, 203]]));
  for (const t of got) ls.onTrade(t);
  const b = bars[bars.length - 1];
  assert.deepEqual([b.o, b.c, b.h, b.l], [200, 203, 205, 200]);
});

test('DATA-HL-TRADE-ORDER: the recorded WS stream is delivered exactly as it arrived (its same-ms tids are not ascending)', () => {
  const msgs = require('./fixtures/market-hl-ws.json').messages.map((m) => JSON.parse(m.raw)).filter((m) => m.channel === 'trades');
  const arrival = msgs.flatMap((m) => m.data.filter((x) => x.coin === 'BTC').map((x) => x.tid));
  let inversions = 0;
  for (const m of msgs) for (let i = 1; i < m.data.length; i++) if (m.data[i].time === m.data[i - 1].time && m.data[i].tid < m.data[i - 1].tid) inversions++;
  assert.ok(inversions > 0, 'the fixture holds same-ms trades whose tids are out of order');
  const v = hl();
  const got = [];
  v.subscribeTrades('BTC', (t) => got.push(t.id), {});
  for (const m of msgs) v.socket.emit('message', m);
  assert.deepEqual(got, arrival);
});

test('DATA-HL-TRADE-ORDER: REST recentTrades (newest first) come back oldest first with same-ms trades in execution order', async () => {
  const T = 1796329260000;
  // Newest first, as the API returns them: executed order was 7 -> 3 -> 9 (all in one ms), then 4.
  const rows = [[T + 5, 4, 104], [T, 9, 103], [T, 3, 102], [T, 7, 101]].map(([time, tid, px]) => ({ coin: 'BTC', side: 'A', px: String(px), sz: '1', time, hash: '0x0', tid }));
  const v = hl({ hlInfo: async () => rows });
  const out = await v.recentTrades('BTC');
  assert.deepEqual(out.map((t) => t.p), [101, 102, 103, 104]);
});

// ------------------------------------------------------------------ DATA-CB-OUTAGE-CLOSED-BAR
test('DATA-CB-OUTAGE-CLOSED-BAR: a bar closed during a feed outage is marked; a gap fill after 4.5 min corrects every bar once (no push per trade)', () => {
  const T = Date.UTC(2026, 11, 4, 5, 24, 0);
  let now = T, live = true;
  const ls = new LiveSeries({ key: 'cb:BTC-USD', tf: '1m', mode: 'trades', now: () => now, graceMs: 1500, isStale: () => !live });
  ls.cut = T;
  const out = [];
  ls.on('bar', (b) => out.push(b));
  const tr = (sec, extra = {}) => ({ t: T + sec * 1000 + 500, p: 50000 + sec, q: 1, side: 'buy', ...extra });
  // 05:24:00 - 05:24:18 live, one trade a second.
  for (let s = 0; s <= 18; s++) { now = T + s * 1000 + 600; ls.onTrade(tr(s)); ls.tick(); }
  // The socket drops; the service timer keeps ticking for 272 s.
  live = false;
  for (let s = 19; s < 19 + 272; s++) { now = T + s * 1000 + 600; ls.tick(); }
  const closedOutage = out.filter((b) => b.closed);
  assert.equal(closedOutage.length, 1);
  assert.deepEqual([closedOutage[0].t, closedOutage[0].v, closedOutage[0].partial, closedOutage[0].feedDown], [T, 19, true, true],
    'the 05:24 bar closes with 19 of 60 trades and says it is incomplete');
  // The socket is back at 05:28:51: one live trade, then the REST gap fill delivers every missed trade at once.
  live = true;
  const back = 19 + 272; // second 291 = 05:28:51
  now = T + back * 1000 + 600; ls.tick();
  ls.onTrade(tr(back));
  const before = out.length;
  for (let s = 19; s < back; s++) ls.onTrade(tr(s, { recovered: true }));
  assert.equal(out.filter((b, i) => i >= before && b.closed).length, 0, 'no closed bar is pushed per recovered trade');
  ls.tick();
  const after = out.slice(before).filter((b) => b.closed);
  assert.deepEqual(after.map((b) => [b.t, b.v, !!b.corrected, !!b.partial]), [0, 1, 2, 3].map((m) => [T + m * 60e3, 60, true, false]),
    'one corrected, complete bar per bucket: 05:24 (older than keepDoneMs), 05:25, 05:26, 05:27');
  assert.equal(after[0].o, 50000); assert.equal(after[0].c, 50059);
  const st = ls.status();
  assert.equal(st.lateDropped, 0, 'no recovered trade is dropped');
  assert.equal(st.corrected, 4);
  assert.equal(st.feedDownBars, 1);
  assert.match(st.note, /feed outage/);
  // The bucket the feed came back in was marked until its recovered trades landed.
  const cur = ls.current();
  assert.deepEqual([cur.t, cur.v, !!cur.partial], [T + 4 * 60e3, 52, false]);
  // A second tick sends nothing more.
  const n = out.length; ls.tick();
  assert.equal(out.length, n);
});

test('DATA-CB-OUTAGE-CLOSED-BAR: without recovered trades the outage bar stays marked partial; a socket that was never live marks nothing', () => {
  const T = Date.UTC(2026, 11, 4, 6, 0, 0);
  let now = T, live = true;
  const ls = new LiveSeries({ key: 'hl:BTC', tf: '15s', mode: 'trades', now: () => now, graceMs: 0, isStale: () => !live });
  const out = []; ls.on('bar', (b) => out.push(b));
  now = T + 1000; ls.onTrade({ t: T + 900, p: 10, q: 1, side: 'buy' }); ls.tick();
  live = false; now = T + 5000; ls.tick();
  assert.equal(out[out.length - 1].partial, true, 'the forming bar is marked as soon as the socket is seen down');
  now = T + 16000; ls.tick();
  live = true; now = T + 20000; ls.tick();
  ls.onTrade({ t: T + 19900, p: 11, q: 1, side: 'buy' }); // an ordinary live trade proves nothing about the hole
  now = T + 31000; ls.tick();
  const closed = out.filter((b) => b.closed);
  assert.deepEqual(closed.map((b) => [b.t, !!b.partial, !!b.feedDown]), [[T, true, true], [T + 15000, true, true]]);
  // Never seen live (start-up before the socket connects): nothing is marked.
  const ls2 = new LiveSeries({ key: 'hl:ETH', tf: '15s', mode: 'trades', now: () => now, graceMs: 0, isStale: () => true });
  const out2 = []; ls2.on('bar', (b) => out2.push(b));
  ls2.tick(); ls2.onTrade({ t: now, p: 1, q: 1, side: 'buy' }); ls2.tick();
  assert.ok(out2.length > 0 && out2.every((b) => !b.partial));
  assert.equal(ls2.status().outages, 0);
});

test('DATA-CB-OUTAGE-CLOSED-BAR: Coinbase marks the trades its REST gap fill recovers', async () => {
  const win = require('./fixtures/market-cb-trades-window.json');
  const asc = win.trades.slice().sort((a, b) => a.trade_id - b.trade_id);
  const http = { getJson: async (url) => { const after = new URL(url).searchParams.get('after'); return asc.filter((x) => after == null || x.trade_id < Number(after)).sort((a, b) => b.trade_id - a.trade_id).slice(0, 1000); } };
  const cb = createCoinbase({ registry: new Registry(), http, clock: { serverNow: () => Date.now() }, gapRetryMs: [5] });
  cb.socket.isOpen = () => true; cb.socket.send = () => true;
  const got = [];
  cb.subscribeTrades(win.product, (t) => got.push(t), {});
  const ws = (x) => ({ type: 'match', product_id: win.product, trade_id: x.trade_id, price: x.price, size: x.size, side: x.side, time: x.time });
  const k = asc.length - 20;
  cb.socket.emit('message', ws(asc[k]));
  cb.socket.emit('message', ws(asc[k + 6])); // ids k+1 .. k+5 were missed
  await until(() => cb.state.gapTradesRecovered === 5);
  const rec = got.filter((t) => t.recovered === true).map((t) => t.id);
  assert.deepEqual(rec, asc.slice(k + 1, k + 6).map((x) => x.trade_id));
  assert.ok(got.filter((t) => !t.recovered).every((t) => t.id === asc[k].trade_id || t.id === asc[k + 6].trade_id));
});

// ------------------------------------------------------------------ TRD-V4
test('TRD-V4: breakeven, partial take-profit and trailing stop survive a crash (ledger on disk straight away, not at the next curve point)', () => {
  const dir = tmp();
  const store = new Store(dir, null);
  const t0 = Date.now();
  const book = new Paper(store, 10000, 'paper');
  book.open({ coin: 'BTC', side: 'long', margin: 1000, lev: 3, stopPct: 2, tpPct: 20, maker: true }, 50000, t0);
  const cfg = { breakeven: true, partial: true, trail: true };
  const crash = () => new Paper(new Store(dir, null), 10000, 'paper'); // a new process reading what is on disk
  // +2.2% = 1.1R: stop to breakeven. 9 s after the last curve point, so mark() adds no curve point.
  let ev = book.mark({ BTC: 51100 }, cfg, t0 + 9000).events.map((e) => e.type);
  assert.deepEqual(ev, ['breakeven']);
  assert.deepEqual(store.pendingNames(), [], 'nothing left waiting for a timer');
  let disk = crash().s.positions.BTC;
  assert.equal(disk.be, true);
  assert.equal(disk.stop, book.s.positions.BTC.stop);
  // +3.2% = 1.6R: half off.
  ev = book.mark({ BTC: 51600 }, cfg, t0 + 12000).events.map((e) => e.type);
  assert.deepEqual(ev, ['partial']);
  const mem = book.s.positions.BTC;
  const d2 = crash();
  disk = d2.s.positions.BTC;
  assert.equal(disk.part, true);
  assert.equal(disk.size, mem.size);
  assert.ok(Math.abs(disk.size - 0.03) < 1e-9, `half the position is left (${disk.size})`);
  assert.equal(d2.s.balance, book.s.balance, 'the banked partial is in the balance on disk');
  assert.ok(d2.s.balance > 10000);
  assert.deepEqual(d2.mark({ BTC: 51600 }, cfg, t0 + 13000).events, [], 'after a restart the partial does not fire a second time');
  // +4.4% = 2.2R: trailing stop starts.
  ev = book.mark({ BTC: 52200 }, cfg, t0 + 15000).events.map((e) => e.type);
  assert.deepEqual(ev, ['trail']);
  disk = crash().s.positions.BTC;
  assert.equal(disk.trail, true);
  assert.equal(disk.stop, book.s.positions.BTC.stop);
  // A later ratchet of the trailing stop is saved too (debounced: flushAll stands in for the 500 ms timer).
  assert.deepEqual(book.mark({ BTC: 52800 }, cfg, t0 + 17000).events, []);
  assert.deepEqual(store.pendingNames(), ['paper']);
  store.flushAll();
  assert.equal(crash().s.positions.BTC.stop, book.s.positions.BTC.stop);
});

// ------------------------------------------------------------------ AG-07
test('AG-07: work that completes after its timeout shows as slow (idle, last task ok), not ERROR; aborted work stays an error', async () => {
  const logs = [];
  const reg = new AgentRegistry({ throttleMs: 0, log: (level, msg) => logs.push(msg) });
  reg.define({ id: 'A04', key: 'technical', name: 'Technical Analysis' });
  const res = await reg.task('technical', 'cycle', async () => { await sleep(120); return '10/10 coins analysed'; }, { timeoutMs: 40 });
  assert.equal(res.ok, false);
  assert.match(res.error, /timed out/);
  assert.equal(reg.get('technical').taskInfo.overdue, true);
  await until(() => reg.get('technical').status !== 'running');
  const v = reg.get('technical');
  assert.equal(v.status, 'idle', 'not ERROR: the work completed and its results are published');
  assert.equal(v.lastTask.ok, true);
  assert.equal(v.lastTask.slow, true);
  assert.match(v.lastTask.summary, /^slow: finished \d+ s after its 0 s limit .*10\/10 coins analysed/);
  assert.equal(v.lastError, null);
  assert.deepEqual([v.runs, v.okRuns, v.failed, v.slow], [1, 1, 0, 1]);
  assert.equal(v.errors.length, 1, 'the timeout stays in the error history');
  assert.equal(v.errors[0].late, true);
  assert.ok(logs.some((l) => /was slow: finished \d+ s after its 0 s limit \(0 s in all\)/.test(l)), logs.join(' | '));
  assert.ok(!logs.some((l) => /s after it timed out/.test(l)), 'the old wording gave the total run time as the lateness');
  // Work that honours the abort and stops is an error: its cycle was abandoned.
  reg.define({ id: 'A01', key: 'market', name: 'Market Intelligence' });
  await reg.task('market', 'cycle', async (ctx) => { await sleep(80); if (ctx.signal.aborted) throw new Error('aborted'); return 'done'; }, { timeoutMs: 30 });
  await until(() => reg.get('market').status !== 'running');
  assert.equal(reg.get('market').status, 'error');
  assert.equal(reg.get('market').lastTask.ok, false);
});

test('AG-07: firstTimeoutMs applies until the first successful run, then the steady-state timeout', async () => {
  const reg = new AgentRegistry({ throttleMs: 0 });
  let calls = 0;
  reg.define({ id: 'A01', key: 'market', name: 'Market Intelligence', freqMs: 60e3, timeoutMs: 40, firstTimeoutMs: 2000, run: async () => { calls++; await sleep(120); return `run ${calls}`; } });
  const first = await reg.runNow('market');
  assert.equal(first.ok, true, 'a cold-start cycle longer than the steady-state limit is not cut off');
  const second = await reg.runNow('market');
  assert.equal(second.ok, false);
  assert.match(second.error, /timed out/);
  await until(() => reg.get('market').status !== 'running');
  // Both long-loading agents ask for the longer first-cycle limit.
  const H = require('./agents-impl-helpers.test.js');
  const hub = H.fixtureHub({ candles: H.AG.coins, now: () => H.AG_NOW, mids: () => ({}), ctxOf: () => ({ chg24h: 1, fundingApr: 8, volUsd: 1e9, oiUsd: 5e8, t: H.AG_NOW, stale: false }) });
  const c = H.makeCtx({ hub, now: () => H.AG_NOW });
  for (const mod of ['a01-market', 'a04-technical']) {
    const def = require(`../engine/agents/${mod}`).create(c.ctx).def;
    assert.ok(def.firstTimeoutMs >= 10 * 60e3, `${mod} firstTimeoutMs`);
    assert.equal(def.timeoutMs, undefined, `${mod} keeps the 5 min steady-state default`);
  }
});

test('AG-07: A01 publishes features as coins complete during its first cycle (most traded first); A03 waits for the complete market', async () => {
  const H = require('./agents-impl-helpers.test.js');
  const a01 = require('../engine/agents/a01-market');
  const a03 = require('../engine/agents/a03-quant');
  const vol = { BTC: 3e9, ETH: 2e9, kPEPE: 1e8 };
  const hub = H.fixtureHub({ candles: H.AG.coins, now: () => H.AG_NOW, mids: () => ({}), ctxOf: (coin) => ({ chg24h: 1, fundingApr: 8, volUsd: vol[coin], oiUsd: 5e8, t: H.AG_NOW, stale: false }) });
  // The third coin (least traded) hangs, as under Hyperliquid rate limiting.
  const real = hub.history; let release; const gate = new Promise((r) => { release = r; });
  hub.history = async (key, tf, o) => { if (key === 'hl:kPEPE') await gate; return real(key, tf, o); };
  const c = H.makeCtx({ hub, now: () => H.AG_NOW });
  const A1 = a01.create(c.ctx, { firstPublish: 1 }), A3 = a03.create(c.ctx);
  c.registry.define(A1.def); c.registry.define(A3.def);
  assert.equal(A1.snapshot(), null);
  const run = c.registry.runNow('market');
  await until(() => A1.snapshot() && Object.keys(A1.snapshot().coins).length === 2);
  const part = A1.snapshot();
  assert.deepEqual([part.partial, part.analysed, part.total, part.pending], [true, 2, 3, 1]);
  assert.deepEqual(Object.keys(part.coins), ['BTC', 'ETH'], 'most traded first');
  assert.equal(part.breadth.analysed, 2);
  assert.ok(part.coins.BTC.feat && part.coins.BTC.atrPct > 0, 'real features, not placeholders');
  assert.match(c.registry.get('market').task, /features for the first 2 published/);
  const q = await c.registry.runNow('quant');
  assert.match(q.value, /waiting for the first A01 market features/, 'pooled statistics wait for every coin');
  release();
  const r = await run;
  assert.equal(r.ok, true, r.error);
  const full = A1.snapshot();
  assert.equal(full.partial, undefined);
  assert.deepEqual(Object.keys(full.coins), ['BTC', 'ETH', 'kPEPE']);
  assert.deepEqual(full.coins.BTC.feat, part.coins.BTC.feat);
});

// ------------------------------------------------------------------ UI-2
test('UI-2: a 1000-bar monthly (and 5000-bar weekly) history never asks a venue for bars before 1970', async () => {
  const now = Date.UTC(2026, 11, 4, 12);
  assert.ok(bucketsBack(now, '1M', 999) < 0, 'the window the chart asks for starts in 1943');
  const adapters = {
    hl: [hl(), 'BTC'],
    cb: [createCoinbase({ registry: new Registry(), http: {} }), 'BTC-USD'],
    kr: [createKraken({ registry: new Registry(), http: {} }), 'BTC/USD'],
    bus: [createBinanceUS({ registry: new Registry(), http: {} }), 'BTCUSD'],
  };
  for (const [v, [real, market]] of Object.entries(adapters)) {
    const calls = [];
    const venue = { name: real.name, caps: real.caps, isLive: () => true, fetchBars: async (m, tf, r) => { calls.push({ tf, ...r }); return []; } };
    const svc = new CandleService({ venues: { [v]: venue }, now: () => now });
    try {
      for (const [tf, limit] of [['1M', 1000], ['1w', 5000]]) {
        const h = await svc.history(`${v}:${market}`, tf, { limit });
        assert.deepEqual(h.bars, []);
      }
      assert.ok(calls.length >= 2, `${v}: venue asked`);
      for (const c of calls) assert.ok(c.start >= 0 && c.end > c.start, `${v} ${c.tf}: start ${c.start}`);
    } finally { svc.stop(); }
  }
});

test('UI-2: Binance.US klines are requested with startTime >= 0 and the monthly bars come back', async () => {
  const urls = [];
  const sept2019 = Date.UTC(2019, 8, 1);
  const http = { getJson: async (url) => {
    urls.push(url);
    const st = Number(new URL(url).searchParams.get('startTime'));
    if (st < 0) throw new Error('api.binance.us: HTTP 400'); // what the venue answers (code -1100)
    return [[sept2019, '9600', '10500', '7700', '8300', '1234.5', sept2019 + 30 * 864e5 - 1, '0', 4321, '600', '0', '0']];
  } };
  const bus = createBinanceUS({ registry: new Registry(), http });
  const now = Date.UTC(2026, 11, 4, 12);
  const svc = new CandleService({ venues: { bus }, now: () => now });
  try {
    const h = await svc.history('bus:BTCUSD', '1M', { limit: 1000 });
    assert.equal(h.bars.length, 1);
    assert.equal(h.bars[0].t, sept2019);
    assert.equal(new URL(urls[0]).searchParams.get('startTime'), '0');
    // The adapter itself also refuses to send a negative start.
    await bus.fetchBars('BTCUSD', '1M', { start: -831081600000, end: now });
    assert.equal(new URL(urls[urls.length - 1]).searchParams.get('startTime'), '0');
  } finally { svc.stop(); }
});

// ------------------------------------------------------------------ DATA-CB-CANDLE-VS-TAPE
test('DATA-CB-CANDLE-VS-TAPE: Coinbase history says its live bars come from trades and can differ from the candles; venues with WS candles do not', async () => {
  const now = Date.UTC(2026, 11, 4, 12);
  const bar = { t: bucketStart(now - 3600e3, '1m'), o: 1, h: 2, l: 1, c: 2, v: 3 };
  const mk = (real) => ({ name: real.name, caps: real.caps, isLive: () => true, fetchBars: async () => [bar] });
  const cb = createCoinbase({ registry: new Registry(), http: {} });
  const svc = new CandleService({ venues: { cb: mk(cb), hl: mk(hl()) }, now: () => now });
  try {
    const h = await svc.history('cb:BTC-USD', '1m', { limit: 100 });
    assert.match(h.note, /live bars are built from Coinbase trades and history from Coinbase candles, which can differ from the trade tape by a few ticks/);
    assert.equal(h.source.note, h.note, 'the note is part of the source label the chart shows');
    const g = await svc.history('hl:BTC', '1m', { limit: 100 });
    assert.doesNotMatch(g.note, /trade tape/);
  } finally { svc.stop(); }
});

// ------------------------------------------------------------------ DATA-TVL-CAVEAT
test('DATA-TVL-CAVEAT: a chain TVL event no longer explains itself by price alone', async () => {
  assert.doesNotMatch(OC.TVL_CAVEAT, /includes token price moves/);
  assert.match(OC.TVL_CAVEAT, /cause not shown/);
  assert.match(OC.TVL_CAVEAT, /single protocols/);
  assert.match(OC.TVL_CAVEAT, /no exchange or bridged balances/);
  const src = fs.readFileSync(path.join(__dirname, '..', 'engine', 'market', 'onchain.js'), 'utf8');
  assert.ok(!src.includes("'; USD TVL includes token price moves'"), 'the event summary uses the caveat');
  const view = await import('../renderer/views/onchain.js');
  assert.match(view.TVL_FOOT, /single protocols: one large protocol leaving can move a whole chain/);
  assert.match(view.TVL_FOOT, /does not break the cause down/);
  assert.match(view.TVL_FOOT, /not exchange or bridged balances/);
  assert.match(view.TVL_FOOT_SHORT, /^Cause not shown: price, flows or a single protocol./);
  assert.ok(view.TVL_FOOT_SHORT.length <= 80, 'fits the one-line panel footer');
  const vsrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'views', 'onchain.js'), 'utf8');
  assert.ok(vsrc.includes("h('div.vp-foot', { title: TVL_FOOT }, TVL_FOOT_SHORT)") && !vsrc.includes('USD TVL includes token price moves'));
});

// ------------------------------------------------------------------ AG-13 / UPG-3
test('AG-13 / UPG-3: earlier-build files are reported once and kept; decisions.json is copied into the journal as legacy records', () => {
  const dir = tmp();
  const T = Date.UTC(2026, 10, 20, 8);
  const decisions = [
    { t: T, by: 'rules', coin: 'BTC', action: 'open_long', confidence: 0.62, thesis: 'momentum and funding agree', drivers: ['mom', 'fund'], status: 'filled' },
    { t: T + 3600e3, by: 'claude', coin: 'ETH', action: 'hold', confidence: 0.4, thesis: '<b>untrusted</b> text stays text', drivers: [], status: 'noted', note: 'n' },
    'not a record',
  ];
  const raw = JSON.stringify(decisions);
  fs.writeFileSync(path.join(dir, 'decisions.json'), raw);
  fs.writeFileSync(path.join(dir, 'weights.json'), JSON.stringify({ mom: 0.51, news: 0.27, fund: 0.15, rsi: 0.08 }));
  fs.writeFileSync(path.join(dir, 'evolution.json'), '{"pop":[]}');
  const store = new Store(dir, null);
  const audit = new Audit(dir);
  const r = importLegacy({ dir, store, audit });
  assert.equal(r.state, 'imported');
  assert.equal(r.decisions, 2);
  assert.deepEqual(r.files, ['decisions.json', 'weights.json', 'evolution.json']);
  assert.match(r.line, /earlier-build files found and kept on disk unchanged: decisions\.json, weights\.json, evolution\.json/);
  assert.match(r.line, /decisions\.json: 2 decision\(s\) copied into the journal/);
  assert.match(r.line, /Not used by this build: weights\.json \(learned composite weights; this build trades the fixed weights\); evolution\.json/);
  const recs = audit.tail(50, { type: 'decision' });
  assert.equal(recs.length, 2);
  const btc = recs.find((x) => x.actions[0].coin === 'BTC');
  assert.equal(btc.t, T, 'at its original time');
  assert.equal(btc.legacy, true);
  assert.match(btc.provenance, /earlier build \(decisions\.json\)/);
  assert.equal(btc.by, 'rules');
  assert.deepEqual(btc.actions[0], { coin: 'BTC', action: 'open_long', confidence: 0.62, thesis: 'momentum and funding agree', drivers: ['mom', 'fund'], status: 'filled', note: '' });
  // The owner's files are untouched, and a second start does nothing.
  assert.equal(fs.readFileSync(path.join(dir, 'decisions.json'), 'utf8'), raw);
  const again = importLegacy({ dir, store: new Store(dir, null), audit });
  assert.equal(again.state, 'done-before');
  assert.equal(again.line, null);
  assert.equal(audit.tail(50, { type: 'decision' }).length, 2);
  // A fresh profile says nothing and writes no marker.
  const clean = tmp();
  const r2 = importLegacy({ dir: clean, store: new Store(clean, null), audit: new Audit(clean) });
  assert.deepEqual([r2.state, r2.line], ['none', null]);
  assert.ok(!fs.existsSync(path.join(clean, 'legacy-import.json')));
  // An unreadable decisions.json is reported and left exactly where it is.
  const bad = tmp();
  fs.writeFileSync(path.join(bad, 'decisions.json'), '[{"t":1,');
  const r3 = importLegacy({ dir: bad, store: new Store(bad, null), audit: new Audit(bad) });
  assert.match(r3.line, /decisions\.json could not be read .* and was not imported/);
  assert.deepEqual(fs.readdirSync(bad).filter((f) => f.startsWith('decisions')), ['decisions.json']);
  // The engine runs it at start-up.
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'engine', 'engine.js'), 'utf8'), /importLegacy\(\{ dir: this\.dataDir, store: this\.store, audit: this\.audit \}\)/);
});

// ------------------------------------------------------------------ REL-3
test('REL-3: an unparseable research result, pin list or attempt counter is moved aside and reported', async () => {
  const { ResearchScheduler } = require('../engine/research');
  const backtest = require('../engine/backtest');
  const dir = tmp();
  const logs = [];
  const s = new ResearchScheduler({ dir, runner: { state: 'idle', run: async () => ({}), stop() {} }, startDelayMs: 0, tickMs: 3600e3, autoSchedule: false,
    memory: { add: (r) => ({ id: 'm1', ...r }) }, audit: { write() {} }, log: (l, m) => logs.push([l, m]) });
  try {
    fs.writeFileSync(path.join(s.resultsDir, 'backtest-1.json'), '{"summary":"cut of');
    fs.writeFileSync(path.join(s.resultsDir, 'backtest-2.json'), '{"summary":"fine"}');
    assert.deepEqual(s.result('backtest-2'), { summary: 'fine' });
    assert.equal(s.result('backtest-1'), null);
    assert.ok(!fs.existsSync(path.join(s.resultsDir, 'backtest-1.json')), 'the damaged file is not left to fail again');
    assert.equal(fs.readdirSync(s.resultsDir).filter((f) => /^backtest-1\.json\.corrupt-\d+$/.test(f)).length, 1);
    assert.ok(logs.some(([l, m]) => l === 'error' && /research result backtest-1\.json was unreadable .*moved to backtest-1\.json\.corrupt-/.test(m)), JSON.stringify(logs));
    assert.equal(s.result('backtest-404'), null);
    assert.equal(logs.filter(([, m]) => /backtest-404/.test(m)).length, 0, 'a missing result is not an error');
  } finally { s.stop(); }
  // Snapshot pin list.
  const ds = tmp();
  fs.writeFileSync(path.join(ds, 'pins.json'), '{"pins":[{"hash":"');
  assert.deepEqual(backtest.readPins(ds), []);
  assert.deepEqual(fs.readdirSync(ds).map((f) => f.replace(/\d+$/, 'N')), ['pins.json.corrupt-N']);
  fs.writeFileSync(path.join(ds, 'pins.json'), JSON.stringify({ pins: [{ hash: 'a'.repeat(64), t: 1 }] }));
  assert.equal(backtest.readPins(ds).length, 1);
  // The helper itself.
  const f = path.join(tmp(), 'x.json');
  assert.deepEqual(readJsonFile(f), { state: 'missing', data: null });
  fs.writeFileSync(f, 'nope');
  const r = readJsonFile(f);
  assert.equal(r.state, 'corrupt');
  assert.equal(fs.readFileSync(r.quarantined, 'utf8'), 'nope', 'original bytes kept');
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'engine', 'research-worker.js'), 'utf8'), /readJsonFile\(triesFile\)/);
});

test('REL-3: a file that could not be read is reported as a read failure, not as "could not save"', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'paper.json'), '{"start":10000,"bal');
  const store = new Store(dir, null);
  const seen = [];
  // The engine's own wording, taken from its onError handler.
  const src = fs.readFileSync(path.join(__dirname, '..', 'engine', 'engine.js'), 'utf8');
  assert.match(src, /const load = !!\(e && e\.kind === 'load'\);/);
  assert.match(src, /`could not \$\{load \? 'read' : 'save'\} \$\{name\}: /);
  store.onError = (name, e) => { const load = !!(e && e.kind === 'load'); seen.push(`could not ${load ? 'read' : 'save'} ${name}: ${e.message}`); };
  new Paper(store, 10000, 'paper');
  assert.equal(seen.length, 1);
  assert.match(seen[0], /^could not read paper: paper\.json unreadable .*moved to paper\.json\.corrupt-/);
  // A real write failure is still a save failure.
  const origErr = console.error; console.error = () => {};
  try { const circ = {}; circ.self = circ; store.writeNow('paper', circ); } finally { console.error = origErr; }
  assert.equal(seen.length, 2);
  assert.match(seen[1], /^could not save paper: /);
});

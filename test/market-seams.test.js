// Regression tests for the review findings on track A, built on recorded real data:
// - TradeStore retention when every trade is older than the window (used to crash the trim timer);
// - the seam between a Coinbase REST trade backfill and the live stream (REST lags the stream);
// - live trade-built bars across feed gaps (partial/gap flags) and late recovered trades (corrected);
// - hub: one 'trade' event per trade, single-flight ctx poll, funding top-up of the newest hour.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { TradeStore, CandleService, barsFromTrades, bucketStart, bucketEnd } = require('../engine/market/candles');
const { Registry } = require('../engine/market/registry');
const { createCoinbase } = require('../engine/market/venues/coinbase');
const { MarketHub } = require('../engine/market/hub');

const cbWin = require('./fixtures/market-cb-trades-window.json');
const hlWin = require('./fixtures/market-hl-trades-window.json');
const hlRest = require('./fixtures/market-hl-rest.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await sleep(5); } throw new Error('timeout'); }

const hlTrades = () => {
  const out = [];
  for (const m of hlWin.messages) {
    const j = JSON.parse(m.raw);
    if (j.channel !== 'trades') continue;
    for (const x of j.data) out.push({ k: `hl:${x.coin}`, v: 'hl', s: x.coin, a: x.coin, p: +x.px, q: +x.sz, side: x.side === 'B' ? 'buy' : 'sell', t: x.time, id: x.tid });
  }
  return out.sort((a, b) => a.t - b.t || a.id - b.id);
};

// ------------------------------------------------------------------ retention
test('TradeStore.trim: every trade older than the window empties the store without throwing; coverage restarts at the window', () => {
  const trades = hlTrades();
  const s = new TradeStore({ key: 'hl:BTC', retainMs: 60e3 });
  s.addMany(trades.map((x) => ({ ...x })));
  s.setCoverage(trades[0].t);
  const last = trades[trades.length - 1].t;
  const now = last + 5 * 3600e3;
  assert.equal(s.trim(now), trades.length);
  assert.equal(s.trades.length, 0);
  assert.equal(s.ids.size, 0);
  assert.equal(s.from, now - 60e3);
  assert.equal(s.trim(now + 1000), 0); // empty store: nothing to do, no error
  // keepFrom (an open sub-minute chart) extends retention, capped at maxRetainMs.
  const k = new TradeStore({ key: 'hl:BTC', retainMs: 60e3, maxRetainMs: 3600e3 });
  k.addMany(trades.map((x) => ({ ...x })));
  k.trim(last + 120e3, trades[0].t);
  assert.equal(k.trades.length, trades.length);
  k.trim(last + 2 * 3600e3, trades[0].t);
  assert.equal(k.trades.length, 0);
  // Per-market strings are shared across stored trades instead of one copy per trade.
  const i = new TradeStore({ key: 'cb:SOL-USD' });
  i.add({ k: `cb:${'SOL-USD'.slice(0)}`, p: 1, q: 1, t: 1, id: 1 }); i.add({ k: ['cb:', 'SOL-USD'].join(''), p: 1, q: 1, t: 2, id: 2 });
  assert.equal(i.trades[0].k, i.trades[1].k);
});

test('CandleService trim timer survives a feed whose trades all aged out (laptop asleep > 4 h)', async () => {
  const trades = hlTrades();
  let now = trades[40].t;
  const venue = { name: 'Hyperliquid', caps: { restTfs: ['1m'], wsTfs: ['1m'], restMax: 5000, tradeRest: false }, isLive: () => true,
    subscribeTrades: (m, onTrade, o) => { setImmediate(() => o.onSnapshot(trades.slice(0, 30))); return () => {}; } };
  const logs = [];
  const svc = new CandleService({ venues: { hl: venue }, now: () => now, log: (l, m) => logs.push(m) });
  try {
    const un = svc.subscribeTrades('hl:BTC', () => {});
    await svc.feeds.get('hl:BTC').ready;
    assert.equal(svc.feeds.get('hl:BTC').store.trades.length, 30);
    now += 5 * 3600e3;
    assert.doesNotThrow(() => svc._trim());
    assert.equal(svc.feeds.get('hl:BTC').store.trades.length, 0);
    assert.ok(!logs.some((l) => /trim/.test(l)), logs.join('\n'));
    un();
  } finally { svc.stop(); }
});

// ------------------------------------------------------------------ Coinbase REST / live seam
// REST /trades over the recorded SOL-USD window, lagging the live stream: only ids <= restMax exist.
function laggingCb(state) {
  return {
    getJson: async (url) => {
      const u = new URL(url);
      if (!u.pathname.endsWith('/trades')) throw new Error(`unexpected ${url}`);
      state.calls++;
      const max = state.restMax(); // what REST knows when the request is made
      if (state.gate) await state.gate;
      const after = u.searchParams.get('after');
      return cbWin.trades.filter((x) => x.trade_id <= max && (after == null || x.trade_id < Number(after))).sort((a, b) => b.trade_id - a.trade_id).slice(0, 1000);
    },
  };
}
const asc = cbWin.trades.slice().sort((a, b) => a.trade_id - b.trade_id);
const wsMatch = (x) => ({ type: 'match', trade_id: x.trade_id, side: x.side, size: x.size, price: x.price, product_id: cbWin.product, sequence: x.trade_id, time: x.time });
function cbVenue(http, now, gapRetryMs) {
  const cb = createCoinbase({ registry: new Registry(), http, clock: { serverNow: now }, gapRetryMs });
  cb.socket.isOpen = () => true; cb.socket.send = () => true;
  return cb;
}
const contiguous = (ids) => ids.every((id, i) => i === 0 || id === ids[i - 1] + 1);

test('seam: live trades that arrive during the REST backfill; the ids REST had not served yet are recovered', async () => {
  const k = asc.length - 30; // REST knows trades up to asc[k - 10] when the backfill runs
  const st = { calls: 0, gate: null, restMax: () => asc[k - 10].trade_id };
  let release; st.gate = new Promise((r) => { release = r; });
  const now = Date.parse(asc[k].time) + 1;
  const cb = cbVenue(laggingCb(st), () => now, [5, 5]);
  const svc = new CandleService({ venues: { cb }, now: () => now, backfillMs: 2 * 60e3 });
  try {
    const got = [];
    const un = svc.subscribeTrades(`cb:${cbWin.product}`, (tr) => got.push(tr));
    const feed = svc.feeds.get(`cb:${cbWin.product}`);
    // The socket delivers newer trades while the REST backfill is still in flight.
    for (const x of asc.slice(k + 1, k + 6)) cb.socket.emit('message', wsMatch(x));
    st.gate = null; st.restMax = () => asc[asc.length - 1].trade_id; // REST catches up
    release();
    await feed.ready;
    await until(() => feed.seam && /^recovered/.test(feed.seam.status));
    assert.deepEqual(feed.seam, { lastRest: asc[k - 10].trade_id, firstLive: asc[k + 1].trade_id, missing: 10, status: 'recovered 10' });
    const ids = feed.store.trades.map((t) => t.id).sort((a, b) => a - b);
    assert.ok(contiguous(ids), 'no hole between backfill and live stream');
    assert.equal(ids[ids.length - 1], asc[k + 5].trade_id);
    assert.equal(feed.store.gaps.length, 0);
    un();
  } finally { svc.stop(); }
});

test('seam: backfill first, then the live stream; the venue gap detector is seeded and REST retried until it catches up; live bars are corrected', async () => {
  // Pick a REST cut-off k such that the 10 missing trades end inside one 5 s bucket together with trade k.
  let k = asc.length - 40;
  while (bucketStart(Date.parse(asc[k - 9].time), '5s') !== bucketStart(Date.parse(asc[k].time), '5s')) k--;
  const st = { calls: 0, gate: null, lag: true };
  st.restMax = () => (st.lag ? asc[k - 10].trade_id : asc[asc.length - 1].trade_id);
  let now = Date.parse(asc[k].time) + 1;
  const cb = cbVenue(laggingCb(st), () => now, [60]);
  const svc = new CandleService({ venues: { cb }, now: () => now, backfillMs: 2 * 60e3, graceMs: 0 });
  const key = `cb:${cbWin.product}`;
  try {
    const bars = [];
    const un = svc.subscribe(key, '5s', (b) => bars.push(b));
    const feed = svc.feeds.get(key);
    await feed.ready;
    await sleep(20);
    assert.equal(feed.seam.status, 'venue gap detector seeded');
    // Live stream from k + 1: the detector sees ids k-9..k missing and asks REST (still lagging).
    const live = asc.slice(k + 1);
    for (const x of live) { now = Date.parse(x.time); cb.socket.emit('message', wsMatch(x)); svc._tick(); }
    now += 6000; svc._tick(); // every bucket closed before the recovered trades arrive
    st.lag = false; // REST catches up; the retry recovers the 10 trades
    await until(() => cb.state.gapTradesRecovered === 10);
    await sleep(10);
    svc._tick(); // corrected bars are re-sent once per bucket on the service timer, not once per late trade
    assert.equal(cb.state.gapFailures, 0);
    const ids = feed.store.trades.map((t) => t.id).sort((a, b) => a - b);
    assert.ok(contiguous(ids));
    // Live bars (last version per bucket) equal bars rebuilt from all the recorded trades.
    const status = un.status();
    assert.ok(status.corrected >= 1, JSON.stringify(status));
    assert.equal(status.lateDropped, 0);
    const lastBy = new Map(); for (const b of bars) if (b.closed) lastBy.set(b.t, b);
    const all = asc.map((x) => ({ p: Number(x.price), q: Number(x.size), t: Date.parse(x.time), side: x.side === 'buy' ? 'sell' : 'buy' })).sort((a, b) => a.t - b.t);
    const first = Math.min(...lastBy.keys());
    const ref = barsFromTrades(all.filter((x) => x.t >= first), '5s', { now: Infinity });
    assert.equal(lastBy.size, ref.length);
    for (const r of ref) {
      const b = lastBy.get(r.t);
      assert.deepEqual([b.o, b.h, b.l, b.c, b.n], [r.o, r.h, r.l, r.c, r.n], new Date(r.t).toISOString());
      assert.ok(Math.abs(b.v - r.v) < 1e-9 && !b.partial);
    }
    assert.ok(bars.some((b) => b.corrected && b.t === bucketStart(Date.parse(asc[k].time), '5s')));
    un();
  } finally { svc.stop(); }
});

test('seam: REST never catches up -> recorded as a gap, history is incomplete and says so', async () => {
  const k = asc.length - 30;
  const st = { calls: 0, gate: null, restMax: () => asc[k - 10].trade_id };
  const now = Date.parse(asc[k].time) + 1;
  const logs = [];
  const cb = cbVenue(laggingCb(st), () => now, [5, 5]);
  const svc = new CandleService({ venues: { cb }, now: () => now, backfillMs: 2 * 60e3, log: (l, m) => logs.push(m) });
  const key = `cb:${cbWin.product}`;
  try {
    const un = svc.subscribeTrades(key, () => {});
    const feed = svc.feeds.get(key);
    await feed.ready;
    cb.socket.emit('message', wsMatch(asc[k + 1]));
    await until(() => feed.store.gaps.length === 1);
    assert.match(feed.store.gaps[0].reason, /Coinbase trade ids \d+-\d+ missing \(recovered 0 of 10 trades after 2 retries\)/);
    const h = await svc.history(key, '5s', { limit: 20 });
    assert.equal(h.complete, false);
    assert.match(h.note, /1 feed gap excluded/);
    assert.ok(!h.bars.some((b) => b.t < feed.store.gaps[0].to && feed.store.gaps[0].from < bucketEnd(b.t, '5s')));
    un();
  } finally { svc.stop(); }
});

// ------------------------------------------------------------------ live bars across feed gaps
test('live trade-built bars across feed gaps: partial+gap while forming, re-sent partial when the gap is reported after close; history omits both', async () => {
  const trades = hlTrades();
  let now = trades[29].t + 1;
  let push, gap;
  const venue = { name: 'Hyperliquid', caps: { restTfs: ['1m'], wsTfs: ['1m'], restMax: 5000, tradeRest: false }, isLive: () => true,
    subscribeTrades: (m, onTrade, o) => { push = onTrade; gap = o.onGap; setImmediate(() => o.onSnapshot(trades.slice(0, 30))); return () => {}; } };
  const svc = new CandleService({ venues: { hl: venue }, now: () => now, graceMs: 0, barThrottleMs: 0 });
  try {
    const bars = [];
    const un = svc.subscribe('hl:BTC', '5s', (b) => bars.push(b));
    await svc.feeds.get('hl:BTC').ready;
    await sleep(10);
    const live = trades.slice(30);
    const buckets = [...new Set(live.map((x) => bucketStart(x.t, '5s')))].filter((b) => b > bucketStart(now, '5s'));
    const b1 = buckets[2], b2 = buckets[5];
    const g1 = { from: b1 + 1000, to: b1 + 3000, reason: 'reconnect; Hyperliquid has no trade-history API' };
    const g2 = { from: b2 + 500, to: b2 + 1500, reason: 'reconnect; Hyperliquid has no trade-history API' };
    let g1Sent = false, g2Sent = false;
    for (const x of live) {
      if ((x.t >= g1.from && x.t < g1.to) || (x.t >= g2.from && x.t < g2.to)) continue; // lost during the outage
      now = x.t;
      if (!g1Sent && x.t >= g1.to) { g1Sent = true; gap(g1); } // reported on reconnect, bucket still forming
      push(x);
      svc._tick();
      if (!g2Sent && x.t >= bucketEnd(b2, '5s') + 2000) { g2Sent = true; gap(g2); } // reported after b2 closed
    }
    now += 10e3; svc._tick();
    const closed = (t) => bars.filter((b) => b.t === t && b.closed);
    assert.deepEqual(closed(b1).map((b) => [b.partial, b.gap]), [[true, true]]);
    assert.deepEqual(closed(b2).map((b) => [!!b.partial, !!b.gap]), [[false, false], [true, true]]); // re-sent once flagged
    const st = un.status();
    assert.equal(st.gapBars, 2);
    assert.match(st.note, /feed gap/);
    // Every other closed bar is clean, and history() omits exactly the gap buckets.
    for (const b of bars) if (b.closed && b.t !== b1 && b.t !== b2) assert.ok(!b.partial, new Date(b.t).toISOString());
    const h = await svc.history('hl:BTC', '5s', { limit: 500 });
    assert.ok(!h.bars.some((b) => b.t === b1 || b.t === b2));
    assert.match(h.note, /2 feed gaps excluded/);
    const histT = new Set(h.bars.map((b) => b.t));
    // The latest version of each live bar: the clean ones are exactly the buckets history() returns (and match them).
    const lastBy = new Map(); for (const b of bars) if (b.closed) lastBy.set(b.t, b);
    for (const [t, b] of lastBy) {
      if (t < bucketStart(trades[30].t, '5s') + 5000) continue; // first bucket: started mid-bucket
      assert.equal(histT.has(t), !b.partial, `history vs live at ${new Date(t).toISOString()}`);
      const hb = h.bars.find((x) => x.t === t);
      if (hb) assert.deepEqual([hb.o, hb.h, hb.l, hb.c, hb.n], [b.o, b.h, b.l, b.c, b.n]);
    }
    un();
  } finally { svc.stop(); }
});

// ------------------------------------------------------------------ hub
function fakeHub(hl, venues = {}, clockNow = () => Date.now()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-seams-'));
  const clock = { serverNow: clockNow, start: async () => {}, stop: () => {}, status: () => ({}) };
  const hub = new MarketHub({ dir, global: false, clock, venues: { hl, ...venues }, log: () => {} });
  return { hub, dir, done: () => { hub.candles.stop(); fs.rmSync(dir, { recursive: true, force: true }); } };
}
const fakeHl = (extra = {}) => ({ on() {}, socket: { state: 'live', on() {} }, sockets: [], state: { restCtx: {} }, stop() {}, ...extra });

test('hub: the trade event fires once per trade however many subscribers a key has', async () => {
  let push; let subscribed = 0; let released = 0;
  const trades = hlTrades().slice(0, 10).map((x) => ({ ...x, k: 'kr:BTC/USD', v: 'kr' }));
  const kr = { name: 'Kraken', caps: { restTfs: ['1m'], wsTfs: ['1m'], restMax: 720, tradeRest: true }, isLive: () => true,
    subscribeTrades: (m, onTrade, o) => { subscribed++; push = onTrade; setImmediate(() => o.onSnapshot([])); return () => { released++; }; },
    fetchTrades: async (m, { from, to }) => ({ trades: [], from, to }) };
  const { hub, done } = fakeHub(fakeHl(), { kr });
  try {
    let events = 0; const a = []; const b = [];
    hub.on('trade', () => events++);
    const ua = hub.subscribeTrades('kr:BTC/USD', (t) => a.push(t));
    const ub = hub.subscribeTrades('kr:BTC/USD', (t) => b.push(t));
    await hub.candles.feeds.get('kr:BTC/USD').ready;
    for (const t of trades) push(t);
    assert.deepEqual([events, a.length, b.length, subscribed], [10, 10, 10, 1]);
    ua();
    push({ ...trades[0], id: 'x1' });
    assert.deepEqual([events, a.length, b.length], [11, 10, 11]);
    ub();
    assert.equal(hub.candles.feeds.get('kr:BTC/USD').refs, 0);
    push({ ...trades[0], id: 'x2' });
    assert.equal(events, 11); // no subscribers left: no trade event
  } finally { done(); }
});

test('hub: metaAndAssetCtxs poll is single-flight', async () => {
  let calls = 0; let resolve;
  const hl = fakeHl({ pollCtx: () => { calls++; return new Promise((r) => { resolve = r; }); } });
  const { hub, done } = fakeHub(hl);
  try {
    hub._watchSet = [];
    const p1 = hub._pollCtx(); const p2 = hub._pollCtx(); hub._pollCtx();
    assert.equal(calls, 1);
    resolve({}); await p1; await p2;
    const p3 = hub._pollCtx();
    assert.equal(calls, 2);
    resolve({}); await p3;
  } finally { done(); }
});

test('hub: fundingHistory tops up the newest settled hour, throttles retries, and reports coverage', async () => {
  const H = 3600e3;
  const rows = hlRest.fundingHistory; // recorded BTC hourly funding, newest 2026-12-03 20:00
  const lastHour = Math.floor(rows[rows.length - 1].time / H) * H;
  let now = lastHour + 5 * 60e3; // 20:05: the 20:00 settlement is published
  let published = rows.length;
  const calls = [];
  const hl = fakeHl({ fundingPage: async (coin, s, e) => { calls.push([s, e]); return rows.slice(0, published).filter((r) => r.time >= s && r.time <= e); } });
  const { hub, dir, done } = fakeHub(hl, {}, () => now);
  try {
    fs.mkdirSync(path.join(dir, 'history'), { recursive: true });
    const file = path.join(dir, 'history', 'funding-BTC.json');
    fs.writeFileSync(file, JSON.stringify(rows.slice(0, -1).map((r) => [r.time, Number(r.fundingRate)]))); // cache ends 19:00
    const from = rows[0].time;
    const a = await hub.fundingHistory('BTC', from);
    assert.equal(calls.length, 1);
    assert.equal(a.length, rows.length);
    assert.equal(a[a.length - 1].t, lastHour);
    assert.deepEqual([a.coveredTo, a.expectedTo], [lastHour, lastHour]);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).length, rows.length);
    // Next hour, before the exchange has published it: one request, then at most one a minute.
    now = lastHour + H + 30e3;
    published = rows.length; // 21:00 not there yet
    const b = await hub.fundingHistory('BTC', from);
    assert.equal(calls.length, 2);
    assert.deepEqual([b.coveredTo, b.expectedTo], [lastHour, lastHour + H]); // newest hour unknown, not zero
    await hub.fundingHistory('BTC', from);
    assert.equal(calls.length, 2, 'throttled');
  } finally { done(); }
});

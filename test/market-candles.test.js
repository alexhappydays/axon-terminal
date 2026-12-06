// Candle construction: bucket maths, exact aggregation vs the venues' own native bars, trade-built
// bars vs native bars, dedupe / out-of-order / late handling, and the live series. All price data
// comes from recorded real responses in test/fixtures/market-*.json.
const test = require('node:test');
const assert = require('node:assert/strict');
const { bucketStart, bucketEnd, bucketsBack, divides, aggregate, barsFromTrades, TradeStore, LiveSeries, TF_MS } = require('../engine/market/candles');
const { normBar } = require('../engine/market/venues/hyperliquid');

const hlRest = require('./fixtures/market-hl-rest.json');
const busRest = require('./fixtures/market-bus-rest.json');
const cbRest = require('./fixtures/market-cb-rest.json');
const krRest = require('./fixtures/market-kr-rest.json');
const hlWin = require('./fixtures/market-hl-trades-window.json');

const hlBars = (i) => hlRest.candles[i].map(normBar);
const busBars = (rows) => rows.map((x) => ({ t: x[0], o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[5], n: x[8], buyV: +x[9] }));
const cbBars = (rows) => rows.map((x) => ({ t: x[0] * 1000, o: x[3], h: x[2], l: x[1], c: x[4], v: x[5] })).sort((a, b) => a.t - b.t);
const krBars = (j) => j.result.XXBTZUSD.map((x) => ({ t: x[0] * 1000, o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[6], n: x[7] }));
const close = (a, b, rel = 1e-9) => Math.abs(a - b) <= rel * Math.max(1, Math.abs(a), Math.abs(b));

// Compares aggregated bars with native bars for every closed bucket fully covered by the source bars.
// Forming buckets are skipped: each REST response was captured at a slightly different instant, so a
// still-forming bar legitimately differs between two requests.
function assertEquivalent(agg, native, { label, checkN = true }) {
  const byT = new Map(native.map((b) => [b.t, b]));
  let compared = 0;
  for (const a of agg) {
    const n = byT.get(a.t);
    if (!n || a.closed === false) continue;
    assert.equal(a.o, n.o, `${label} open @${new Date(a.t).toISOString()}`);
    assert.equal(a.h, n.h, `${label} high @${new Date(a.t).toISOString()}`);
    assert.equal(a.l, n.l, `${label} low @${new Date(a.t).toISOString()}`);
    assert.equal(a.c, n.c, `${label} close @${new Date(a.t).toISOString()}`);
    assert.ok(close(a.v, n.v, 1e-8), `${label} volume ${a.v} vs ${n.v} @${new Date(a.t).toISOString()}`);
    if (checkN && n.n != null && a.n != null) assert.equal(a.n, n.n, `${label} trade count`);
    compared++;
  }
  return compared;
}

test('bucket boundaries: fixed, Monday weeks, calendar months', () => {
  const t = Date.UTC(2026, 11, 3, 20, 21, 37, 123); // Thursday
  assert.equal(bucketStart(t, '1s'), Date.UTC(2026, 11, 3, 20, 21, 37));
  assert.equal(bucketStart(t, '15s'), Date.UTC(2026, 11, 3, 20, 21, 30));
  assert.equal(bucketStart(t, '3m'), Date.UTC(2026, 11, 3, 20, 21));
  assert.equal(bucketStart(t, '4h'), Date.UTC(2026, 11, 3, 20));
  assert.equal(bucketStart(t, '1w'), Date.UTC(2026, 10, 30)); // Monday 30 Nov 2026
  assert.equal(new Date(bucketStart(t, '1w')).getUTCDay(), 1);
  assert.equal(bucketStart(t, '1M'), Date.UTC(2026, 11, 1));
  assert.equal(bucketEnd(Date.UTC(2026, 1, 1), '1M'), Date.UTC(2026, 2, 1)); // February has 28 days
  assert.equal(bucketsBack(t, '1M', 13), Date.UTC(2025, 10, 1));
  assert.equal(bucketsBack(t, '1h', 2), Date.UTC(2026, 11, 3, 18));
  assert.ok(divides('1m', '3m') && divides('15m', '30m') && divides('1h', '4h') && divides('1d', '1w') && divides('1d', '1M'));
  assert.ok(!divides('5m', '3m') && !divides('1w', '1M') && !divides('3m', '5m'));
});

test('aggregation equals Hyperliquid native bars (1m->3m/5m/15m, 15m->1h, 1h->4h)', () => {
  const now = hlRest.capturedAt;
  const m1 = hlBars('1m').map((b) => ({ ...b, closed: b.t + 6e4 <= now }));
  let n = 0;
  n += assertEquivalent(aggregate(m1, '3m', { now, coveredFrom: m1[0].t }), hlBars('3m'), { label: 'HL 1m->3m' });
  n += assertEquivalent(aggregate(m1, '5m', { now, coveredFrom: m1[0].t }), hlBars('5m'), { label: 'HL 1m->5m' });
  n += assertEquivalent(aggregate(m1, '15m', { now, coveredFrom: m1[0].t }), hlBars('15m'), { label: 'HL 1m->15m' });
  n += assertEquivalent(aggregate(hlBars('15m'), '1h', { now }), hlBars('1h'), { label: 'HL 15m->1h' });
  const h1 = hlBars('long1h');
  const four = aggregate(h1, '4h', { now, coveredFrom: bucketStart(h1[0].t, '4h') === h1[0].t ? h1[0].t : bucketEnd(bucketStart(h1[0].t, '4h'), '4h') });
  n += assertEquivalent(four, hlBars('long4h'), { label: 'HL 1h->4h' });
  assert.ok(n > 150, `compared ${n} buckets`);
});

test('aggregation equals Binance.US native klines (1m->3m/5m, 1m->1h) including taker-buy volume', () => {
  const now = busRest.capturedAt;
  const m1 = busBars(busRest.klines['1m']);
  let n = 0;
  for (const [tf, rows] of [['3m', busRest.klines['3m']], ['5m', busRest.klines['5m']], ['1h', busRest.klines['1h']]]) {
    const agg = aggregate(m1, tf, { now, coveredFrom: m1[0].t });
    n += assertEquivalent(agg, busBars(rows), { label: `BUS 1m->${tf}` });
    const nat = new Map(busBars(rows).map((b) => [b.t, b]));
    for (const a of agg) if (nat.has(a.t)) assert.ok(close(a.buyV, nat.get(a.t).buyV, 1e-8), 'buyV');
  }
  assert.ok(n > 40, `compared ${n}`);
});

test('aggregation equals Coinbase native candles (1m->5m/15m) even though empty minutes are omitted', () => {
  const now = cbRest.capturedAt;
  const m1 = cbBars(cbRest.candles['60']);
  const cov = bucketEnd(bucketStart(m1[0].t, '15m'), '15m');
  let n = 0;
  n += assertEquivalent(aggregate(m1, '5m', { now, coveredFrom: cov }), cbBars(cbRest.candles['300']), { label: 'CB 1m->5m', checkN: false });
  n += assertEquivalent(aggregate(m1, '15m', { now, coveredFrom: cov }), cbBars(cbRest.candles['900']), { label: 'CB 1m->15m', checkN: false });
  assert.ok(n > 25, `compared ${n}`);
});

test('aggregation equals Kraken native OHLC (1m->5m)', () => {
  const now = krRest.capturedAt;
  const m1 = krBars(krRest.ohlc1);
  const five = krBars(krRest.ohlc5);
  // Kraken's REST closes its last bar a little later: compare only buckets closed at capture time.
  const agg = aggregate(m1, '5m', { now, coveredFrom: bucketEnd(bucketStart(m1[0].t, '5m'), '5m') }).filter((b) => b.closed);
  const n = assertEquivalent(agg, five, { label: 'KR 1m->5m' });
  assert.ok(n > 100, `compared ${n}`);
});

test('the forming bucket stays closed:false; a leading partial bucket is dropped', () => {
  const m1 = hlBars('1m');
  const now = hlRest.capturedAt;
  const agg = aggregate(m1.map((b) => ({ ...b, closed: b.t + 6e4 <= now })), '15m', { now, coveredFrom: bucketEnd(bucketStart(m1[0].t + 1, '15m'), '15m') });
  assert.equal(agg[agg.length - 1].closed, false);
  assert.ok(agg.slice(0, -1).every((b) => b.closed));
  assert.ok(agg[0].t >= m1[0].t);
});

// ------------------------------------------------------------------ trade-built bars
const hlTrades = () => {
  const out = [];
  for (const m of hlWin.messages) {
    const j = JSON.parse(m.raw);
    if (j.channel !== 'trades') continue;
    for (const x of j.data) out.push({ p: +x.px, q: +x.sz, side: x.side === 'B' ? 'buy' : 'sell', t: x.time, id: x.tid });
  }
  return out;
};

test('1m bars built from live Hyperliquid WS trades equal Hyperliquid 1m candles', () => {
  const store = new TradeStore({ key: 'hl:BTC' });
  const trades = hlTrades();
  store.addMany(trades);
  store.setCoverage(trades[0].t + 1);
  const bars = barsFromTrades(store.trades, '1m', { from: store.from, now: hlWin.endedAt });
  const native = hlWin.candles1m.map(normBar);
  const full = bars.filter((b) => b.closed);
  assert.ok(full.length >= 2, 'at least two fully covered minutes');
  const n = assertEquivalent(full, native, { label: 'HL trades->1m' });
  assert.equal(n, full.length);
  // first (partially covered) minute must not produce a bar
  assert.ok(bars[0].t >= trades[0].t);
});

test('5s bars from trades: exact OHLCV, buy volume, no bar for empty buckets, aggregation-equivalent to 1m', () => {
  const trades = hlTrades();
  const from = trades[0].t + 1;
  const b5 = barsFromTrades(trades, '5s', { from, now: hlWin.endedAt });
  const b1m = barsFromTrades(trades, '1m', { from, now: hlWin.endedAt });
  for (const b of b5) {
    const tr = trades.filter((x) => x.t >= b.t && x.t < b.t + 5000);
    assert.ok(tr.length > 0, 'no bar without trades');
    assert.equal(b.n, tr.length);
    assert.equal(b.o, tr[0].p); assert.equal(b.c, tr[tr.length - 1].p);
    assert.equal(b.h, Math.max(...tr.map((x) => x.p))); assert.equal(b.l, Math.min(...tr.map((x) => x.p)));
    assert.ok(close(b.buyV, tr.filter((x) => x.side === 'buy').reduce((s, x) => s + x.q, 0)));
  }
  // 5 s bars aggregate exactly into the trade-built minute bars
  const agg = aggregate(b5.filter((b) => b.t >= b1m[0].t), '1m', { now: hlWin.endedAt });
  assertEquivalent(agg.filter((b) => b.closed), b1m.filter((b) => b.closed), { label: '5s->1m' });
  // every 1s bucket that has a bar has trades; buckets in between have none
  const b1s = barsFromTrades(trades, '1s', { from, now: hlWin.endedAt });
  const span = Math.floor((trades[trades.length - 1].t - from) / 1000);
  assert.ok(b1s.length <= span + 1);
});

test('Kraken and Binance.US REST trades build the same 1m bars as their native candles', () => {
  const kr = krRest.trades.result.XXBTZUSD.map((x) => ({ p: +x[0], q: +x[1], t: Math.floor(x[2] * 1000), side: x[3] === 'b' ? 'buy' : 'sell', id: x[6] }));
  const krB = barsFromTrades(kr, '1m', { from: kr[0].t + 1, now: krRest.capturedAt }).filter((b) => b.closed && bucketEnd(b.t, '1m') <= kr[kr.length - 1].t);
  assert.ok(krB.length >= 3);
  assertEquivalent(krB, krBars(krRest.ohlc1), { label: 'KR trades->1m' });
  const bus = busRest.aggTrades.map((x) => ({ p: +x.p, q: +x.q, t: x.T, side: x.m ? 'sell' : 'buy', id: x.a }));
  const busB = barsFromTrades(bus, '1m', { from: bus[0].t + 1, now: busRest.capturedAt }).filter((b) => bucketEnd(b.t, '1m') <= bus[bus.length - 1].t);
  assert.ok(busB.length >= 3);
  // aggTrades merge fills of one taker order, so compare OHLCV but not the trade count.
  const n = assertEquivalent(busB, busBars(busRest.klines['1m']), { label: 'BUS aggTrades->1m', checkN: false });
  assert.equal(n, busB.length);
  for (const b of busB) { const k = busBars(busRest.klines['1m']).find((x) => x.t === b.t); assert.ok(close(b.buyV, k.buyV, 1e-8), 'taker buy volume'); }
});

test('TradeStore: dedupe by id, out-of-order insertion, gaps exclude buckets, retention trims coverage', () => {
  const trades = hlTrades().slice(0, 1500);
  const s = new TradeStore({ key: 'hl:BTC', retainMs: 60e3 });
  // deliver shuffled and with duplicates (snapshot overlap)
  const shuffled = trades.slice().reverse();
  assert.equal(s.addMany(shuffled), trades.length);
  assert.equal(s.addMany(trades.slice(0, 30)), 0);
  assert.equal(s.dupes, 30);
  for (let i = 1; i < s.trades.length; i++) assert.ok(s.trades[i].t >= s.trades[i - 1].t);
  s.setCoverage(trades[0].t + 1);
  const all = barsFromTrades(s.trades, '5s', { from: s.from, now: Infinity });
  const g = { from: all[2].t + 1000, to: all[2].t + 2000 };
  s.addGap(g.from, g.to, 'test');
  const withGap = barsFromTrades(s.trades, '5s', { from: s.from, now: Infinity, gaps: s.gapsIn(-Infinity, Infinity) });
  assert.equal(withGap.length, all.length - 1);
  assert.ok(!withGap.some((b) => b.t === all[2].t));
  const last = s.last().t;
  const cut = s.trim(last + 30e3); // keep 60 s window back from "now"
  assert.ok(cut > 0);
  assert.ok(s.from >= last + 30e3 - 60e3);
  assert.ok(s.trades.every((x) => x.t >= last + 30e3 - 60e3));
  assert.equal(s.ids.size, s.trades.length);
});

test('LiveSeries (trades): forming updates, exact out-of-order handling, finalize on rollover, late trades dropped and counted', () => {
  let now = 0;
  const ls = new LiveSeries({ key: 'k', tf: '5s', mode: 'trades', now: () => now, graceMs: 1500 });
  const out = [];
  ls.on('bar', (b) => out.push(b));
  const T = 1796329260000;
  const tr = (dt, p, q, side = 'buy') => ({ t: T + dt, p, q, side });
  now = T + 100; ls.onTrade(tr(100, 100, 1));
  ls.onTrade(tr(900, 103, 1, 'sell'));
  ls.onTrade(tr(500, 99, 2)); // out of order inside the open bucket: affects low/volume, not open/close
  let b = out[out.length - 1];
  assert.deepEqual([b.o, b.h, b.l, b.c, b.v, b.n, b.closed], [100, 103, 99, 103, 4, 3, false]);
  ls.onTrade(tr(50, 98, 1)); // earlier than the first trade: becomes the open
  b = out[out.length - 1];
  assert.equal(b.o, 98);
  now = T + 5200; ls.onTrade(tr(5100, 101, 1)); // next bucket: previous finalizes first
  const closed = out.filter((x) => x.closed);
  assert.equal(closed.length, 1);
  assert.deepEqual([closed[0].t, closed[0].o, closed[0].h, closed[0].l, closed[0].c, closed[0].v, closed[0].buyV], [T, 98, 103, 98, 103, 5, 4]);
  // A late trade (e.g. recovered by a REST gap fill) for the recently finalized bucket corrects it:
  // the closed bar is re-sent with corrected:true, once, on the next timer tick (late trades are coalesced).
  ls.onTrade(tr(4000, 120, 1));
  assert.equal(ls.corrected, 0);
  ls.tick();
  assert.equal(ls.lateDropped, 0);
  assert.equal(ls.corrected, 1);
  const fix = out[out.length - 1];
  assert.deepEqual([fix.t, fix.closed, fix.corrected, fix.o, fix.h, fix.c, fix.v, fix.n], [T, true, true, 98, 120, 120, 6, 5]);
  const firstClose = (x) => x.closed && !x.corrected;
  // quiet market: timer finalizes after end + grace
  now = T + 10000 + 1499; ls.tick();
  assert.equal(out.filter(firstClose).length, 1);
  now = T + 10000 + 1500; ls.tick();
  assert.equal(out.filter(firstClose).length, 2);
  assert.equal(out[out.length - 1].t, T + 5000);
  // no trades => no bar for the next bucket
  now = T + 20000; ls.tick();
  assert.equal(out.filter(firstClose).length, 2);
  // Too late even for the retained buckets (keepDoneMs, default 180 s): dropped and counted, never applied.
  now = T + 400e3; ls.tick();
  const n = out.length;
  ls.onTrade(tr(6000, 1, 1));
  assert.equal(ls.lateDropped, 1);
  assert.equal(out.length, n);
});

test('LiveSeries (agg-ws): seed + WS base candles aggregate exactly to the target bar', () => {
  let now = hlRest.capturedAt;
  const m1 = hlBars('1m');
  // The last complete 15m bucket (its minutes and the native 15m bar are all final in the fixture).
  const t15 = bucketStart(m1[m1.length - 1].t, '15m') - TF_MS['15m'];
  const inBucket = m1.filter((b) => b.t >= t15 && b.t < t15 + TF_MS['15m']);
  const ls = new LiveSeries({ key: 'hl:BTC', tf: '15m', mode: 'agg-ws', baseTf: '1m', now: () => now, graceMs: 3000 });
  const out = [];
  ls.on('bar', (b) => out.push(b));
  ls._ensure(t15);
  // WS delivers the forming minute first, REST seed (closed minutes) arrives later and must not override it
  const forming = inBucket[inBucket.length - 1];
  ls.onCandle({ ...forming, closed: false });
  ls.seed(t15, inBucket.slice(0, -1).map((b) => ({ ...b, closed: true })).concat([{ ...forming, c: 1, closed: false }]));
  const b = out[out.length - 1];
  const native = hlBars('15m').find((x) => x.t === t15);
  assert.deepEqual([b.o, b.h, b.l, b.c, b.closed], [native.o, native.h, native.l, native.c, false]);
  assert.ok(close(b.v, native.v, 1e-8));
  now = t15 + TF_MS['15m'] + 3000; ls.tick();
  assert.equal(out[out.length - 1].closed, true);
  ls.onCandle({ ...forming, h: 1e9 });
  assert.equal(ls.lateDropped, 1);
});

test('LiveSeries (native): Binance closed flag finalizes immediately; stale rollovers are counted', () => {
  let now = 0;
  const ls = new LiveSeries({ key: 'bus:BTCUSD', tf: '1m', mode: 'native', baseTf: '1m', now: () => now, graceMs: 3000 });
  const out = []; ls.on('bar', (b) => out.push(b));
  const k = busBars(busRest.klines['1m']);
  now = k[0].t + 30e3;
  ls.onCandle({ ...k[0], closed: false });
  ls.onCandle({ ...k[0], closed: true });
  assert.equal(out.filter((x) => x.closed).length, 1);
  ls.onCandle({ ...k[0], closed: false });
  assert.equal(ls.lateDropped, 1);
  ls.onCandle({ ...k[1], closed: false });
  ls.onCandle({ ...k[2], closed: false }); // rollover finalizes k[1]
  assert.deepEqual(out.filter((x) => x.closed).map((x) => x.t), [k[0].t, k[1].t]);
});

test('LiveSeries (native): a REST copy of the forming bar never double-counts the WS bar', () => {
  const now = hlRest.capturedAt;
  const m1 = hlBars('1m');
  const last = m1[m1.length - 1];
  const ls = new LiveSeries({ key: 'hl:BTC', tf: '1m', mode: 'native', baseTf: '1m', now: () => now, graceMs: 3000 });
  const out = []; ls.on('bar', (b) => out.push(b));
  ls._ensure(last.t);
  ls.onCandle({ ...last, closed: false });
  ls.seed(last.t, [{ ...last, v: last.v / 2, closed: false }]); // older REST snapshot of the same bar
  const b = out[out.length - 1];
  assert.deepEqual([b.o, b.h, b.l, b.c, b.v, b.n], [last.o, last.h, last.l, last.c, last.v, last.n]);
});

// ------------------------------------------------------------------ CandleService over recorded REST data
const { CandleService } = require('../engine/market/candles');
const { Registry } = require('../engine/market/registry');
const { createCoinbase } = require('../engine/market/venues/coinbase');
const cbWin = require('./fixtures/market-cb-trades-window.json');

// Coinbase REST stub: /trades with the `after` cursor over the recorded window, /candles by granularity.
function cbHttp(trades, candles) {
  return {
    getJson: async (url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/trades')) {
        const after = u.searchParams.get('after');
        return trades.filter((x) => after == null || x.trade_id < Number(after)).sort((a, b) => b.trade_id - a.trade_id).slice(0, 1000);
      }
      if (u.pathname.endsWith('/candles')) {
        const s = Date.parse(u.searchParams.get('start')) / 1000, e = Date.parse(u.searchParams.get('end')) / 1000;
        return (candles[u.searchParams.get('granularity')] || []).filter((x) => x[0] >= s && x[0] <= e).sort((a, b) => b[0] - a[0]);
      }
      throw new Error(`unexpected ${url}`);
    },
  };
}

test('CandleService: 15s history built from a real Coinbase trade backfill; scroll-back pages older trades', async () => {
  const now = cbWin.capturedAt;
  const cb = createCoinbase({ registry: new Registry(), http: cbHttp(cbWin.trades, {}), clock: { serverNow: () => now } });
  const svc = new CandleService({ venues: { cb }, now: () => now, backfillMs: 2 * 60e3 });
  try {
    const h = await svc.history('cb:SOL-USD', '15s', { limit: 6 });
    assert.ok(h.bars.length >= 4 && h.bars.length <= 6, `bars ${h.bars.length}`);
    assert.match(h.note, /^15s bars built from [\d,]+ Coinbase trades since \d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC \(REST backfill [\d,]+ trades; live stream since .*\); buckets without trades have no bar/);
    assert.equal(h.complete, true);
    assert.equal(h.source.venue, 'Coinbase');
    // Each bar equals the bar computed directly from the recorded trades in its bucket (aggressor = inverted maker side).
    const trades = cbWin.trades.map((x) => ({ p: Number(x.price), q: Number(x.size), t: Date.parse(x.time), side: x.side === 'buy' ? 'sell' : 'buy', id: x.trade_id })).sort((a, b) => a.t - b.t || a.id - b.id);
    for (const b of h.bars) {
      const [ref] = barsFromTrades(trades.filter((x) => x.t >= b.t && x.t < b.t + 15e3), '15s', { now });
      assert.deepEqual([b.t, b.o, b.h, b.l, b.c, b.n], [ref.t, ref.o, ref.h, ref.l, ref.c, ref.n]);
      assert.ok(Math.abs(b.v - ref.v) < 1e-9 && Math.abs(b.buyV - ref.buyV) < 1e-9);
    }
    // Scroll-back: older bars come from paging the trade history backwards by id.
    const feed = svc.feeds.get('cb:SOL-USD');
    const from0 = feed.store.from;
    const older = await svc.history('cb:SOL-USD', '15s', { before: h.bars[0].t, limit: 8 });
    assert.ok(feed.store.from < from0, 'coverage extended backwards');
    assert.ok(older.bars.length > 0 && older.bars.every((b) => b.t < h.bars[0].t && b.closed));
    assert.equal(older.more, true);
  } finally { svc.stop(); }
});

test('CandleService: Coinbase 3m aggregated from 1m and 1h native, with notes saying how', async () => {
  const now = cbRest.capturedAt;
  const cb = createCoinbase({ registry: new Registry(), http: cbHttp([], cbRest.candles), clock: { serverNow: () => now } });
  const svc = new CandleService({ venues: { cb }, now: () => now });
  try {
    const h3 = await svc.history('cb:BTC-USD', '3m', { limit: 10 });
    assert.match(h3.note, /^3m aggregated exactly from [\d,]+ Coinbase 1m candles \(Coinbase has no native 3m\)/);
    assert.match(h3.note, /last bar forming/);
    const direct = aggregate(cbBars(cbRest.candles['60']).map((b) => ({ ...b, closed: b.t + 6e4 <= now })), '3m', { now });
    const n = assertEquivalent(h3.bars, direct, { label: 'service 3m', checkN: false });
    assert.ok(n >= 8);
    assert.equal(h3.bars[h3.bars.length - 1].closed, false);
    const h1 = await svc.history('cb:BTC-USD', '1h', { limit: 24 });
    assert.match(h1.note, /^Coinbase 1h candles \(native/);
    assert.equal(h1.bars.length, 24);
    assert.match(h1.source.feed, /Coinbase REST 1h candles \+ WS trades/);
  } finally { svc.stop(); }
});

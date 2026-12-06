// Chart data source: the pure bar-array helpers chart.js relies on (run on real recorded
// Hyperliquid candles) and the IPC-backed dataSource with an injected invoke/bus, checking the
// exact channels and argument shapes of the contract (chart:history, chart:sub/unsub with
// reference counting, 'bar' and 'trades' routing, funding:history, oi:history).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  TIMEFRAMES, TF_MS, tfMs, isSubMinute, nextBarTime, parseKey, isValidKey, isBar, cleanBars, prependBars,
  applyLiveBar, mergeBars, barIndexAt, timeToLogical, logicalToTime, createDataSource,
} from '../renderer/chart/datasource.js';

const require = createRequire(import.meta.url);
const BTC = require('./fixtures/chart-hl-BTC-1h.json').bars;
const FUNDING = require('./fixtures/chart-hl-BTC-funding.json').rows;

test('the 14 contract timeframes, sub-minute flag and calendar months', () => {
  assert.deepEqual(TIMEFRAMES, ['1s', '5s', '15s', '30s', '1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M']);
  for (const tf of TIMEFRAMES) assert.ok(TF_MS[tf] > 0, tf);
  assert.deepEqual(TIMEFRAMES.filter(isSubMinute), ['1s', '5s', '15s', '30s']);
  assert.equal(tfMs('4h'), 4 * 3600e3);
  // 1M steps by calendar month (Jan 31 days, Feb 2028 29 days), never a fixed 30 days.
  assert.equal(nextBarTime(Date.UTC(2028, 0, 1), '1M'), Date.UTC(2028, 1, 1));
  assert.equal(nextBarTime(Date.UTC(2028, 1, 1), '1M'), Date.UTC(2028, 2, 1));
  assert.equal(nextBarTime(Date.UTC(2028, 10, 1), '1M', 3), Date.UTC(2029, 1, 1));
  assert.equal(nextBarTime(1000, '5s', 2), 11000);
});

test('market keys follow the contract venue:market form', () => {
  assert.deepEqual(parseKey('hl:BTC'), { venue: 'hl', market: 'BTC', venueName: 'Hyperliquid', label: 'BTC-PERP', key: 'hl:BTC' });
  assert.equal(parseKey('cb:BTC-USD').venueName, 'Coinbase');
  assert.equal(parseKey('kr:BTC/USD').label, 'BTC/USD');
  assert.equal(parseKey('bus:BTCUSDT').venueName, 'Binance.US');
  assert.equal(parseKey('hl:kPEPE').label, 'kPEPE-PERP');
  for (const bad of ['', 'BTC', 'xx:BTC', 'hl:', 'hl:BTC<script>', `hl:${'A'.repeat(40)}`, null, 42]) assert.equal(isValidKey(bad), false, String(bad));
});

test('cleanBars sorts, drops malformed rows and keeps the last copy of a duplicate open time', () => {
  const real = BTC.slice(0, 50);
  const shuffled = real.slice().reverse();
  const dup = { ...real[10], c: real[10].c + 1 };
  const rows = [...shuffled, dup, { t: 1, o: 1, h: 0.5, l: 1, c: 1, v: 1 }, { t: 2, o: NaN, h: 1, l: 1, c: 1 }, null];
  const { bars, dropped } = cleanBars(rows);
  assert.equal(bars.length, 50);
  assert.equal(dropped, 4);                       // 3 malformed + 1 superseded duplicate
  for (let i = 1; i < bars.length; i++) assert.ok(bars[i].t > bars[i - 1].t);
  assert.equal(bars[10].c, dup.c);
  assert.equal(isBar(real[0]), true);
});

test('prependBars adds only strictly older bars', () => {
  const a = BTC.slice(100, 200), older = BTC.slice(50, 120);
  const out = prependBars(a, older);
  assert.equal(out.length, 150);
  assert.equal(out[0].t, BTC[50].t);
  assert.equal(out[50], a[0]);                    // the loaded copy wins on overlap
  assert.equal(prependBars(a, []), a);
});

test('applyLiveBar: update, append, late correction, insert, malformed', () => {
  const bars = BTC.slice(0, 20).map((b) => ({ ...b }));
  const last = bars[19];
  assert.deepEqual(applyLiveBar(bars, { ...last, c: last.c + 5, h: Math.max(last.h, last.c + 5) }), { kind: 'update', index: 19 });
  assert.equal(bars[19].c, last.c + 5);
  const next = { ...BTC[20] };
  assert.deepEqual(applyLiveBar(bars, next), { kind: 'append', index: 20 });
  assert.deepEqual(applyLiveBar(bars, { ...BTC[5], v: 1 }), { kind: 'historical', index: 5 });
  assert.equal(bars[5].v, 1);
  const gap = bars.splice(7, 1)[0];
  assert.deepEqual(applyLiveBar(bars, gap), { kind: 'insert', index: 7 });
  assert.equal(bars.length, 21);
  assert.deepEqual(applyLiveBar(bars, { t: 1, o: 1 }), { kind: 'ignored', index: -1 });
});

test('time <-> logical index is exact on bars and linear between them; inverse holds', () => {
  const bars = BTC.slice(0, 100), step = 3600e3;
  assert.equal(barIndexAt(bars, bars[42].t), 42);
  assert.equal(barIndexAt(bars, bars[42].t + 1800e3), 42);
  assert.equal(barIndexAt(bars, bars[0].t - 1), -1);
  for (const i of [0, 17, 99]) assert.equal(timeToLogical(bars, bars[i].t, step), i);
  assert.equal(timeToLogical(bars, bars[10].t + 900e3, step), 10.25);
  assert.equal(timeToLogical(bars, bars[99].t + 3 * step, step), 102);        // future slots for drawings
  assert.equal(timeToLogical(bars, bars[0].t - 2 * step, step), -2);
  for (const x of [-3.5, 0, 12.75, 99, 104.5]) assert.equal(logicalToTime(bars, timeToLogical(bars, logicalToTime(bars, x, step), step), step), logicalToTime(bars, x, step));
  // A gap in the bars (no bar for an hour) still maps monotonically.
  const gappy = bars.filter((_, i) => i !== 50);
  assert.equal(timeToLogical(gappy, bars[50].t, step), 49.5);
});

// ------------------------------------------------------------------ IPC data source
function fakeEngine() {
  const calls = [];
  const listeners = new Map();
  const bus = {
    on(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); return () => listeners.get(type).delete(fn); },
    emit(type, data) { for (const fn of listeners.get(type) || []) fn(data); },
  };
  const responses = {
    'chart:history': (a) => ({ bars: BTC.slice(-3), source: { venue: 'Hyperliquid', market: 'BTC-PERP', key: a.key, feed: 'Hyperliquid candleSnapshot + WS candle' }, complete: true, note: '' }),
    'funding:history': () => [...FUNDING.slice(0, 5).map((r) => ({ t: r.time, rate: +r.fundingRate })), { t: 'bad', rate: 1 }, null],
    'oi:history': () => [{ t: 1, oiUsd: 2e9 }, { t: 2, oiUsd: null }],
  };
  const invoke = async (ch, arg) => { calls.push([ch, arg]); const r = responses[ch]; return r ? r(arg) : { ok: true }; };
  const state = { feeds: [{ id: 'ws-hyperliquid', name: 'Hyperliquid WS', kind: 'ws', state: 'stale', lastMsgAt: 123 }, { id: 'rest-hl', name: 'Hyperliquid REST', kind: 'rest', state: 'live' }] };
  return { calls, bus, invoke, state };
}

test('history passes key/tf/before/limit through chart:history and returns the contract shape', async () => {
  const e = fakeEngine();
  const ds = createDataSource(e);
  const res = await ds.history('hl:BTC', '1h', { before: 1793736000000, limit: 1000 });
  assert.deepEqual(e.calls[0], ['chart:history', { key: 'hl:BTC', tf: '1h', before: 1793736000000, limit: 1000 }]);
  assert.equal(res.bars.length, 3);
  assert.equal(res.complete, true);
  assert.equal(res.source.feed, 'Hyperliquid candleSnapshot + WS candle');
  await ds.history('hl:BTC', '5s');
  assert.deepEqual(e.calls[1], ['chart:history', { key: 'hl:BTC', tf: '5s' }]);
});

test('bar subscriptions are reference counted and routed by key|tf', async () => {
  const e = fakeEngine();
  const ds = createDataSource(e);
  const got = { a: [], b: [], c: [] };
  const ua = ds.subscribe('hl:BTC', '1m', (bar) => got.a.push(bar));
  const ub = ds.subscribe('hl:BTC', '1m', (bar) => got.b.push(bar));
  const uc = ds.subscribe('hl:ETH', '1m', (bar) => got.c.push(bar));
  await ua.ready;
  assert.deepEqual(e.calls.filter((c) => c[0] === 'chart:sub'), [['chart:sub', { key: 'hl:BTC', tf: '1m' }], ['chart:sub', { key: 'hl:ETH', tf: '1m' }]]);
  e.bus.emit('bar', { key: 'hl:BTC', tf: '1m', bar: BTC[0] });
  e.bus.emit('bar', { key: 'hl:BTC', tf: '5m', bar: BTC[1] });      // other timeframe: not delivered
  e.bus.emit('bar', { key: 'hl:ETH', tf: '1m', bar: BTC[2] });
  assert.equal(got.a.length, 1); assert.equal(got.b.length, 1); assert.equal(got.c.length, 1);
  ua();
  ua();                                                                // idempotent
  assert.equal(e.calls.filter((c) => c[0] === 'chart:unsub').length, 0);
  ub();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(e.calls.filter((c) => c[0] === 'chart:unsub'), [['chart:unsub', { key: 'hl:BTC', tf: '1m' }]]);
  e.bus.emit('bar', { key: 'hl:BTC', tf: '1m', bar: BTC[3] });
  assert.equal(got.a.length, 1);
  uc();
});

test('a refused subscription resolves ready with ok:false instead of throwing', async () => {
  const e = fakeEngine();
  e.invoke = async (ch) => { if (ch === 'chart:sub') throw new Error('feed down'); return { ok: true }; };
  const ds = createDataSource(e);
  const u = ds.subscribe('hl:BTC', '1m', () => {});
  assert.deepEqual(await u.ready, { ok: false, error: 'feed down' });
});

test('trades, funding and open interest use their contract channels and drop malformed rows', async () => {
  const e = fakeEngine();
  const ds = createDataSource(e);
  const batches = [];
  const u = ds.subscribeTrades('hl:BTC', (list) => batches.push(list));
  e.bus.emit('trades', { key: 'hl:BTC', list: [{ k: 'hl:BTC', p: 1, q: 1, side: 'buy', t: 1, id: '1' }] });
  e.bus.emit('trades', { key: 'hl:ETH', list: [{}] });
  assert.equal(batches.length, 1);
  u();
  const f = await ds.funding('BTC', 14);
  assert.deepEqual(e.calls.find((c) => c[0] === 'funding:history'), ['funding:history', { coin: 'BTC', days: 14 }]);
  assert.equal(f.length, 5);
  assert.equal(f[0].t, FUNDING[0].time);
  const oi = await ds.oi('BTC');
  assert.deepEqual(oi, [{ t: 1, oiUsd: 2e9 }]);
  assert.deepEqual(ds.feedState('hl:BTC'), { state: 'stale', lastMsgAt: 123, name: 'Hyperliquid WS' });
  assert.equal(ds.feedState('cb:BTC-USD'), null);
  ds.destroy();
});

test('isBar rejects an open or close outside the high-low range (with float tolerance)', () => {
  const b = BTC[100];
  assert.equal(isBar(b), true);
  assert.equal(isBar({ ...b, o: b.h + 1 }), false);
  assert.equal(isBar({ ...b, c: b.l - 1 }), false);
  assert.equal(isBar({ t: 1, o: 200, h: 100, l: 90, c: 95, v: 1 }), false);
  assert.equal(isBar({ ...b, c: b.h * (1 + 1e-12) }), true);           // decimal-string rounding
  assert.equal(isBar({ ...b, v: Infinity }), false);
  const { bars, dropped } = cleanBars([b, { ...BTC[101], c: BTC[101].h + 50 }]);
  assert.equal(bars.length, 1); assert.equal(dropped, 1);
  // every recorded Hyperliquid bar passes the stricter check
  assert.equal(BTC.filter(isBar).length, BTC.length);
});

test('mergeBars: a REST tail refetch fills a live gap; older snapshots never replace newer bars', () => {
  // Live stream skipped bars 20..25 (reconnect): the array jumps from bar 19 to bar 26.
  const bars = BTC.slice(0, 20).map((b) => ({ ...b, closed: true }));
  bars.push({ ...BTC[26], closed: false });
  const rest = BTC.slice(19, 27).map((b, i, a) => ({ ...b, closed: i < a.length - 1 }));
  rest[rest.length - 1] = { ...rest[rest.length - 1], v: BTC[26].v / 2 };   // REST copy of the forming bar is older
  const m = mergeBars(bars, rest);
  assert.deepEqual(m, { replaced: 1, inserted: 6, appended: 0 });         // bar 19 (closed copy) replaced, 20..25 inserted
  assert.equal(bars.length, 27);
  for (let i = 1; i < bars.length; i++) assert.equal(bars[i].t - bars[i - 1].t, 3600e3);
  assert.equal(bars[26].v, BTC[26].v);                                      // the live (larger-volume) forming bar kept
  // A closed copy always wins; a new open time is appended.
  const m2 = mergeBars(bars, [{ ...BTC[26], closed: true }, { ...BTC[27], closed: false }, { t: 5, o: 1 }]);
  assert.deepEqual(m2, { replaced: 1, inserted: 0, appended: 1 });
  assert.equal(bars[26].closed, true);
});

test('live bars buffered while history loads: only those at or after the last REST bar are merged', () => {
  const rest = BTC.slice(0, 50).map((b, i) => ({ ...b, closed: i < 49 }));
  const lastT = rest[49].t;
  // Buffer: an old partial copy of bar 48 (superseded by REST), updates of bar 49, then bar 50 opens.
  const buf = [{ ...BTC[48], v: 0.1 }, { ...BTC[49], v: BTC[49].v + 1, closed: false }, { ...BTC[49], v: BTC[49].v + 2, closed: true }, { ...BTC[50], closed: false }];
  mergeBars(rest, buf.filter((b) => b.t >= lastT));
  assert.equal(rest.length, 51);
  assert.equal(rest[48].v, BTC[48].v);
  assert.equal(rest[49].v, BTC[49].v + 2); assert.equal(rest[49].closed, true);
  assert.equal(rest[50].t, BTC[50].t);
});

test('a failed subscribe is not cached: every subscriber sees the failure and the next subscribe asks again', async () => {
  const e = fakeEngine();
  let fail = true;
  const base = e.invoke;
  e.invoke = async (ch, arg) => { if (ch === 'chart:sub' && fail) { e.calls.push([ch, arg]); throw new Error('engine refused'); } return base(ch, arg); };
  const ds = createDataSource(e);
  const a = ds.subscribe('hl:BTC', '1m', () => {});
  const b = ds.subscribe('hl:BTC', '1m', () => {});                        // joins while the first is pending
  assert.deepEqual(await a.ready, { ok: false, error: 'engine refused' });
  assert.deepEqual(await b.ready, { ok: false, error: 'engine refused' });
  const c = ds.subscribe('hl:BTC', '1m', () => {});                        // after the failure: asks again
  assert.deepEqual(await c.ready, { ok: false, error: 'engine refused' });
  assert.equal(e.calls.filter((x) => x[0] === 'chart:sub').length, 2);
  fail = false;
  a(); b(); c();
  await new Promise((r) => setImmediate(r));
  assert.equal(e.calls.filter((x) => x[0] === 'chart:unsub').length, 0);   // the engine holds nothing to release
  const got = [];
  const d = ds.subscribe('hl:BTC', '1m', (bar) => got.push(bar));
  assert.deepEqual(await d.ready, { ok: true });
  assert.equal(e.calls.filter((x) => x[0] === 'chart:sub').length, 3);
  e.bus.emit('bar', { key: 'hl:BTC', tf: '1m', bar: BTC[0] });
  assert.equal(got.length, 1);
  const f = ds.subscribe('hl:BTC', '1m', () => {});                        // shares the live subscription
  assert.deepEqual(await f.ready, { ok: true });
  assert.equal(e.calls.filter((x) => x[0] === 'chart:sub').length, 3);
  d(); f();
  await new Promise((r) => setImmediate(r));
  assert.equal(e.calls.filter((x) => x[0] === 'chart:unsub').length, 1);
});

test('an engine answer of { ok: false } counts as a refused subscription', async () => {
  const e = fakeEngine();
  e.invoke = async (ch) => (ch === 'trades:sub' ? { ok: false, error: 'unknown market' } : { ok: true });
  const ds = createDataSource(e);
  const u = ds.subscribeTrades('hl:NOPE', () => {});
  assert.deepEqual(await u.ready, { ok: false, error: 'unknown market' });
  u();
  await new Promise((r) => setImmediate(r));
  assert.equal(e.calls.filter((x) => x[0] === 'trades:unsub').length, 0);
});

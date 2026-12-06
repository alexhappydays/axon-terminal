// US stocks: Alpaca client (fake HTTP), stream parsing, the 'us' venue's message handling, and the desk.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { AlpacaClient, parseStream, toBar } = require('../engine/market/alpaca');
const { createAlpaca, MAX_SYMBOLS } = require('../engine/market/venues/alpaca');
const { Registry } = require('../engine/market/registry');
const { StockDesk } = require('../engine/stocks/desk');
const { CandleService } = require('../engine/market/candles');

const KEYS = () => ({ key: 'PKTEST', secret: 'SECRETTEST' });
const memStore = () => { const d = {}; return { load: (n, def) => (n in d ? JSON.parse(JSON.stringify(d[n])) : def), save: (n, x) => { d[n] = JSON.parse(JSON.stringify(x)); } }; };

test('client: bars follow pages, are adjusted, IEX feed, keys in headers only', async () => {
  const calls = [];
  const request = async ({ url, headers }) => {
    calls.push({ url: new URL(url), headers });
    const u = new URL(url);
    if (!u.searchParams.get('page_token')) return { status: 200, data: { bars: { AAPL: [{ t: '2026-12-07T14:30:00Z', o: 1, h: 2, l: 0.5, c: 1.5, v: 10, n: 3, vw: 1.2 }] }, next_page_token: 'P2' } };
    return { status: 200, data: { bars: { AAPL: [{ t: '2026-12-07T14:31:00Z', o: 1.5, h: 1.6, l: 1.4, c: 1.5, v: 5 }, { t: 'bad', o: 1, h: 1, l: 1, c: 1, v: 1 }] }, next_page_token: null } };
  };
  const c = new AlpacaClient({ getKeys: KEYS, request });
  const r = await c.bars(['AAPL'], { tf: '1m', start: 0, end: 1e13 });
  assert.equal(r.AAPL.length, 2, 'malformed bar dropped');
  assert.equal(r.AAPL[0].t, Date.parse('2026-12-07T14:30:00Z'));
  const p = calls[0].url.searchParams;
  assert.deepEqual([p.get('timeframe'), p.get('adjustment'), p.get('feed')], ['1Min', 'all', 'iex']);
  assert.equal(calls[0].headers['APCA-API-KEY-ID'], 'PKTEST');
  assert.ok(!calls[0].url.href.includes('SECRETTEST'), 'secret never in the URL');
  const none = new AlpacaClient({ getKeys: () => ({}), request });
  await assert.rejects(none.bars(['AAPL'], {}), /No Alpaca keys/);
  const denied = new AlpacaClient({ getKeys: KEYS, request: async () => { const e = new Error('x'); e.status = 401; throw e; } });
  await assert.rejects(denied.snapshots(['AAPL']), /refused the keys/);
});

test('client: assets and snapshots read the payload inside the HTTP helper reply', async () => {
  const request = async ({ url }) => {
    const u = new URL(url);
    if (u.pathname === '/v2/assets') return { status: 200, data: [{ symbol: 'AAPL', name: 'Apple Inc.', exchange: 'NASDAQ', tradable: true, shortable: true, borrow_status: 'easy_to_borrow', fractionable: true }, { symbol: 'XYZW', tradable: false }, { symbol: 'BRK.B', name: 'Berkshire', tradable: true, shortable: true, borrow_status: 'hard_to_borrow' }] };
    return { status: 200, data: { AAPL: { latestTrade: { t: '2026-12-04T20:59:59Z', p: 190.5, s: 10, i: 1, x: 'V' }, latestQuote: { t: '2026-12-04T20:59:59Z', bp: 190.4, bs: 1, ap: 190.6, as: 1 }, prevDailyBar: { t: '2026-12-03T05:00:00Z', o: 1, h: 2, l: 0.5, c: 188, v: 100 } } } };
  };
  const c = new AlpacaClient({ getKeys: KEYS, request });
  const a = await c.assets();
  assert.deepEqual(a.map((x) => [x.symbol, x.easyToBorrow]), [['AAPL', true], ['BRK.B', false]]);
  const s = await c.snapshots(['AAPL']);
  assert.equal(s.AAPL.trade.p, 190.5); assert.equal(s.AAPL.prevDay.c, 188);
});

test('client: every timeframe the venue advertises maps to an Alpaca timeframe (regression: 3m/30m sent raw -> HTTP 400)', async () => {
  const { TF } = require('../engine/market/alpaca');
  const v = createAlpaca({ registry: new Registry(), getKeys: KEYS });
  for (const tf of v.caps.restTfs) assert.match(TF[tf] || '', /^\d+(Min|Hour|Day)$/, tf);
  const seen = [];
  const c = new AlpacaClient({ getKeys: KEYS, request: async ({ url }) => { seen.push(new URL(url).searchParams.get('timeframe')); return { status: 200, data: { bars: {} } }; } });
  await c.bars(['SPY'], { tf: '30m', start: 0, end: 1 });
  assert.deepEqual(seen, ['30Min']);
  await assert.rejects(c.bars(['SPY'], { tf: '2m' }), /no timeframe mapping/);
});

test('stream parsing: trades have no side, quotes need bid <= ask, control messages kept', () => {
  const ev = parseStream([
    { T: 'success', msg: 'authenticated' },
    { T: 't', S: 'AAPL', i: 7, x: 'V', p: 190.5, s: 100, c: ['@'], t: '2026-12-07T15:00:00.123456789Z', z: 'C' },
    { T: 'q', S: 'AAPL', bp: 190.4, bs: 2, ap: 190.6, as: 3, t: '2026-12-07T15:00:00Z' },
    { T: 'q', S: 'AAPL', bp: 191, bs: 2, ap: 190, as: 3, t: '2026-12-07T15:00:00Z' },
    { T: 'error', code: 405, msg: 'symbol limit exceeded' },
  ]);
  assert.deepEqual(ev.map((e) => e.type), ['success', 'trade', 'quote', 'error']);
  assert.equal(ev[1].side, null);
  assert.equal(ev[1].t, Date.parse('2026-12-07T15:00:00.123Z'));
  assert.equal(toBar({ t: 'x' }), null);
});

test('venue: idle without keys, routes stream messages to listeners, enforces the 30-symbol limit', () => {
  const reg = new Registry();
  let keys = {};
  const v = createAlpaca({ registry: reg, getKeys: () => keys, now: () => Date.parse('2026-12-07T15:00:00Z') });
  assert.equal(v.sockets.length, 0, 'not configured: no feed shown');
  assert.equal(v.isLive(), false);
  keys = KEYS();
  assert.equal(v.sockets.length, 1);
  const got = [];
  const un = v.subscribeTrades('AAPL', (t) => got.push(t));
  v.socket.emit('message', [{ T: 't', S: 'AAPL', i: 1, x: 'V', p: 10, s: 5, t: '2026-12-07T15:00:00Z' }, { T: 't', S: 'MSFT', i: 2, x: 'V', p: 10, s: 5, t: '2026-12-07T15:00:00Z' }]);
  assert.equal(got.length, 1);
  assert.equal(got[0].k, 'us:AAPL'); assert.equal(got[0].side, null);
  v.socket.emit('message', [{ T: 'q', S: 'AAPL', bp: 9.9, bs: 1, ap: 10.1, as: 1, t: '2026-12-07T15:00:01Z' }]);
  assert.equal(v.quote('AAPL').bid, 9.9);
  un();
  v.watchQuotes(Array.from({ length: MAX_SYMBOLS }, (_, i) => `S${String.fromCharCode(65 + (i % 26))}${i >= 26 ? 'X' : ''}`));
  assert.throws(() => v.subscribeTrades('ZZZZ', () => {}), /at most 30/);
  v.socket.emit('message', [{ T: 'error', code: 402, msg: 'auth failed' }]);
  assert.match(v.status().error, /refused the keys/);
});

test('candle service accepts us: keys and knows stock history is sparse', () => {
  const reg = new Registry();
  const v = createAlpaca({ registry: reg, getKeys: KEYS });
  const cs = new CandleService({ venues: { us: v } });
  const k = cs.parseKey('us:AAPL');
  assert.equal(k.v, 'us'); assert.equal(k.market, 'AAPL');
  assert.equal(v.caps.sparse, true);
  clearInterval(cs._timer); clearInterval(cs._trimTimer);
});

test('desk: prices from snapshots feed the paper book; watchlist validated; automatic trading stays off', async () => {
  const reg = new Registry();
  reg.setVenueMarkets('us', [{ market: 'AAPL', base: 'AAPL', quote: 'USD', status: 'online', shortable: true, easyToBorrow: true, name: 'Apple Inc.' }]);
  let t = Date.parse('2026-12-07T15:00:00Z');
  const fakeVenue = Object.assign(new (require('events'))(), {
    configured: () => true, restart() {}, stop() {}, watchQuotes: (s) => s, loadMarkets: async () => 1, quote: () => null,
    snapshots: async (syms) => Object.fromEntries(syms.map((s) => [s, { trade: { p: 200, t }, quote: { bid: 199.9, ask: 200.1, t }, prevDay: { c: 190 } }])),
    status: () => ({ configured: true }),
  });
  const hub = { registry: reg, venues: {} };
  const desk = new StockDesk({ store: memStore(), hub, getKeys: KEYS, now: () => t, venue: fakeVenue });
  assert.equal(hub.venues.us, fakeVenue);
  await desk.pollSnapshots();
  const st = desk.status();
  const aapl = st.watchlist.find((r) => r.sym === 'AAPL');
  assert.equal(aapl.p, 200); assert.ok(Math.abs(aapl.change - (200 / 190 - 1) * 100) < 1e-9); assert.equal(aapl.name, 'Apple Inc.');
  assert.equal(st.auto.enabled, false);
  const r = desk.order({ sym: 'AAPL', side: 'buy', qty: 5 });
  assert.equal(r.ok, true);
  assert.equal(desk.status().book.positions[0].qty, 5);
  assert.throws(() => desk.setWatchlist(Array.from({ length: 31 }, (_, i) => `A${String.fromCharCode(65 + (i % 26))}${i > 25 ? 'B' : ''}`)), /at most 30/);
  assert.deepEqual(desk.setWatchlist(['spy', 'bad!', 'qqq']), ['SPY', 'QQQ']);
});

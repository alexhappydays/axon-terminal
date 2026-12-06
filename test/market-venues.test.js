// Venue adapters fed with recorded real WS messages (test/fixtures/market-*-ws.json) and REST
// responses (market-*-rest.json): every message type is parsed into the normalised shapes, aggressor
// sides are right, gaps are detected and recovered over REST, the Kraken book checksum verifies, and
// subscription management sends the right wire messages.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Registry } = require('../engine/market/registry');
const { createHyperliquid, parseCtx } = require('../engine/market/venues/hyperliquid');
const { createCoinbase } = require('../engine/market/venues/coinbase');
const { createKraken } = require('../engine/market/venues/kraken');
const { createBinanceUS } = require('../engine/market/venues/binanceus');

const load = (n) => require(`./fixtures/market-${n}.json`);
const msgs = (n) => load(n).messages.map((m) => JSON.parse(m.raw));
const hlRest = load('hl-rest'); const cbRest = load('cb-rest'); const krRest = load('kr-rest'); const busRest = load('bus-rest');
const clock = { serverNow: () => Date.now() };
const tick = () => new Promise((r) => setImmediate(r));
const settle = async () => { for (let i = 0; i < 20; i++) await tick(); };

// Captures outgoing wire messages without a network connection.
function capture(venue) {
  const sent = [];
  venue.socket.isOpen = () => true;
  venue.socket.send = (m) => { sent.push(m); return true; };
  return sent;
}
const feed = (venue, list) => { for (const m of list) venue.socket.emit('message', m); };

function hlRegistry() { const r = new Registry(); r.setHlMeta(hlRest.metaAndAssetCtxs[0], hlRest.spotMeta); return r; }

// Coinbase REST /trades: `after` = cursor, returns trades with trade_id < after, newest first, `limit` rows.
function cbTradesApi(url) {
  const u = new URL(url);
  const after = u.searchParams.get('after');
  const limit = Number(u.searchParams.get('limit') || 1000);
  const rows = cbRest.trades.filter((x) => after == null || x.trade_id < Number(after)).sort((a, b) => b.trade_id - a.trade_id);
  return rows.slice(0, limit);
}

// ------------------------------------------------------------------ Hyperliquid
test('Hyperliquid: activeAssetCtx, bbo, trades snapshot, l2Book, candle, allMids, error', async () => {
  const reg = hlRegistry();
  const http = { hlInfo: async (body) => { throw new Error(`no network in this test (${body.type})`); } };
  const hl = createHyperliquid({ registry: reg, clock, http });
  const sent = capture(hl);
  const ctxs = []; const quotes = []; const trades = []; const snaps = []; const books = []; const bars = []; const mids = [];
  hl.on('ctx', (c, x) => ctxs.push([c, x]));
  hl.on('quote', (q) => quotes.push(q));
  hl.on('allMids', (m) => mids.push(m));
  hl.subscribeTrades('BTC', (t) => trades.push(t), { onSnapshot: (s) => snaps.push(s) });
  hl.watchBook('BTC', (b) => books.push(b), { restMs: 0 }); // WS only here; REST top-up tested below
  hl.subscribeCandles('BTC', '1m', (b) => bars.push(b));
  hl.watch(['BTC', 'ETH', 'NOT_A_COIN']);
  hl.focus(['BTC']);
  const types = sent.map((m) => `${m.method}:${m.subscription.type}:${m.subscription.coin || ''}`);
  assert.deepEqual(types.sort(), ['subscribe:activeAssetCtx:BTC', 'subscribe:activeAssetCtx:ETH', 'subscribe:bbo:BTC', 'subscribe:candle:BTC', 'subscribe:l2Book:BTC', 'subscribe:trades:BTC'].sort());
  feed(hl, msgs('hl-ws'));

  // activeAssetCtx: price and 24h change from the same update (DATA-7)
  const raw = msgs('hl-ws').find((m) => m.channel === 'activeAssetCtx').data.ctx;
  const [coin, c] = ctxs[0];
  assert.equal(coin, 'BTC');
  assert.equal(c.midPx, Number(raw.midPx));
  assert.ok(Math.abs(c.chg24h - (Number(raw.midPx) / Number(raw.prevDayPx) - 1) * 100) < 1e-12);
  assert.ok(Math.abs(c.fundingApr - Number(raw.funding) * 24 * 365 * 100) < 1e-9);
  assert.ok(Math.abs(c.oiUsd - Number(raw.openInterest) * Number(raw.markPx)) < 1e-6);
  assert.equal(c.src, 'hl-ws activeAssetCtx');
  assert.deepEqual(parseCtx({}).chg24h, null); // missing fields stay null, never 0

  // bbo -> quote
  const q = quotes[quotes.length - 1];
  assert.ok(q.bid < q.ask && q.p === (q.bid + q.ask) / 2 && q.quote === 'USDC' && q.src === 'hl-ws bbo');
  // trades: the first message is the unflagged 30-trade snapshot
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].length, 30);
  assert.ok(snaps[0].every((t) => t.snapshot === true));
  assert.ok(trades.length > 30);
  const first = msgs('hl-ws').find((m) => m.channel === 'trades').data[0];
  const nt = trades.find((t) => t.id === first.tid);
  assert.equal(nt.side, first.side === 'B' ? 'buy' : 'sell');
  assert.equal(nt.k, 'hl:BTC');
  assert.equal(new Set(trades.map((t) => t.id)).size, trades.length); // tid unique
  // l2Book: best first, [px, sz, n]
  assert.ok(books.length >= 1 && books.every((x) => x.src === 'hl-ws l2Book'));
  const b = books[0];
  assert.ok(b.bids[0][0] > b.bids[1][0] && b.asks[0][0] < b.asks[1][0] && b.bids[0][0] < b.asks[0][0]);
  // candle keeps T and n and is never marked closed by the stream
  assert.ok(bars.length > 0 && bars.every((x) => x.T && x.n != null && x.closed === false));
  // allMids filtered to perps
  assert.ok(mids.length === 1 && !Object.keys(mids[0].mids).some((k) => /^[@#]/.test(k)));
  // error channel surfaced
  assert.equal(hl.state.wsErrors, 1);
  assert.match(hl.state.lastWsError, /bogusChannel/);
  // mid(): fresh bbo wins; lag samples were recorded
  assert.equal(hl.mid('BTC').src, 'hl-ws bbo');
  assert.ok(hl.socket.status().lagMs != null);

  // Reconnect: subscriptions are replayed and the next trades message is treated as a new snapshot; a
  // jump past the last seen trade is reported as a gap (Hyperliquid has no trade-history API).
  const gaps = [];
  hl.subscribeTrades('BTC', () => {}, { onGap: (g) => gaps.push(g) });
  sent.length = 0;
  hl.socket._subscribe((m) => sent.push(m));
  assert.ok(sent.length >= 6);
  const last = trades[trades.length - 1];
  const later = { channel: 'trades', data: [{ ...first, time: last.t + 60e3, tid: last.id + 1e6 }] };
  feed(hl, [later]);
  assert.equal(snaps.length, 2);
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].from, last.t + 1);
  // focus change unsubscribes bbo for the old coin
  sent.length = 0;
  hl.focus(['ETH']);
  assert.deepEqual(sent.map((m) => `${m.method}:${m.subscription.type}:${m.subscription.coin}`).sort(), ['subscribe:bbo:ETH', 'unsubscribe:bbo:BTC']);
});

test('Hyperliquid: slow WS l2Book is topped up from REST l2Book while watched; newest book wins; failures counted', async () => {
  const rec = load('hl-l2book');
  const wsBook = msgs('hl-ws').find((m) => m.channel === 'l2Book');
  let calls = 0; let fail = false; let reply = rec.books.BTC;
  const http = { hlInfo: async (body) => { assert.deepEqual(body, { type: 'l2Book', coin: 'BTC' }); calls++; if (fail) throw new Error('HTTP 429'); return reply; } };
  let now = wsBook.data.time + 100;
  const hl = createHyperliquid({ registry: hlRegistry(), http, clock: { serverNow: () => now } });
  capture(hl);
  const got = [];
  const un = hl.watchBook('BTC', (x) => got.push(x), { restMs: 1000 });
  feed(hl, [wsBook]);
  assert.equal(got.length, 1);
  assert.equal(got[0].src, 'hl-ws l2Book');
  // WS copy is fresh: no REST call yet
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(calls, 0);
  // WS copy ages past restMs: the refresher fetches REST l2Book (recorded later, so it is newer)
  now = wsBook.data.time + 1500;
  await new Promise((r) => setTimeout(r, 600));
  assert.ok(calls >= 1);
  const rest = got[got.length - 1];
  assert.equal(rest.src, 'hl-rest l2Book');
  assert.equal(rest.t, rec.books.BTC.time);
  assert.ok(rest.bids[0][0] < rest.asks[0][0] && rest.bids.length === rec.books.BTC.levels[0].length);
  // An older book (the recorded WS one replayed) never replaces a newer one
  const n = got.length;
  feed(hl, [wsBook]);
  assert.equal(got.length, n);
  // REST failures are counted and surfaced in the socket status, not hidden
  fail = true; now = rec.books.BTC.time + 5000;
  await new Promise((r) => setTimeout(r, 600));
  const st = hl.socket.status();
  assert.ok(st.bookRestErrors >= 1 && /429/.test(st.lastBookRestError));
  un();
  hl.stop();
  reply = null;
});

// ------------------------------------------------------------------ Coinbase
test('Coinbase: ticker quote, match aggressor = inverted maker side (cross-checked with ticker), level2_batch book', async () => {
  const reg = new Registry();
  const http = { getJson: async (url) => (url.endsWith('/products') ? cbRest.products : cbTradesApi(url)) };
  const cb = createCoinbase({ registry: reg, http, clock, gapRetryMs: [5, 10] });
  await cb.loadMarkets();
  const sent = capture(cb);
  const trades = []; const books = []; const gaps = [];
  cb.subscribeTrades('BTC-USD', (t) => trades.push(t), { onGap: (g) => gaps.push(g) });
  cb.watchBook('BTC-USD', (b) => books.push(b));
  cb.watchQuotes(['BTC-USD']);
  await new Promise((r) => setTimeout(r, 80)); // batched subscribe
  const chans = sent.flatMap((m) => m.channels.map((c) => `${m.type}:${c.name}:${c.product_ids.join(',')}`));
  assert.ok(chans.includes('subscribe:matches:BTC-USD') && chans.includes('subscribe:level2_batch:BTC-USD') && chans.some((x) => x.startsWith('subscribe:ticker:')));
  const all = msgs('cb-ws');
  feed(cb, all);
  await settle();
  // Ids the REST page cannot supply are retried (REST lags the stream), then reported as a gap.
  for (let i = 0; i < 200 && !gaps.length; i++) await new Promise((r) => setTimeout(r, 10));

  // ticker `side` is the taker side; match `side` is the maker side: our inverted side must agree.
  const tickers = new Map(all.filter((m) => m.type === 'ticker').map((m) => [m.trade_id, m.side]));
  let checked = 0;
  for (const t of trades) if (tickers.has(t.id)) { assert.equal(t.side, tickers.get(t.id), `trade ${t.id}`); checked++; }
  assert.ok(checked >= 25, `cross-checked ${checked}`);
  const q = cb.quote('BTC-USD');
  assert.ok(q.bid < q.ask && q.quote === 'USD' && q.t > 0);
  // book: snapshot + l2update, best first, crossed never
  assert.ok(books.length > 100);
  for (const b of books) assert.ok(b.bids[0][0] < b.asks[0][0] && b.bids.length <= 50);
  // The recording kept only the first 30 matches; heartbeats then report newer trade ids. Two
  // heartbeats ahead trigger a REST recovery by trade id (served from the recorded /trades response,
  // which ends at id 1159018460). Fill ranges never overlap, so no trade is delivered twice; the ids the
  // recorded REST page cannot supply (after 1159018460) are reported as one gap with their time span.
  assert.ok(cb.state.gaps >= 2);
  assert.ok(cb.state.gapTradesRecovered > 900);
  const ids = trades.map((t) => t.id).sort((a, b) => a - b);
  assert.equal(new Set(ids).size, ids.length, 'no duplicates');
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1, 'contiguous trade ids after recovery');
  assert.equal(ids[ids.length - 1], 1159018460);
  assert.equal(gaps.length, 1);
  assert.match(gaps[0].reason, /Coinbase trade ids \d+-1159018466 missing/);
  assert.ok(gaps[0].to > gaps[0].from);
  // a replayed (older sequence) ticker is dropped
  const before = cb.state.outOfOrder;
  feed(cb, [all.find((m) => m.type === 'ticker')]);
  assert.equal(cb.state.outOfOrder, before + 1);
});

test('Coinbase: REST trade backfill pages backwards by id with exact coverage; those trades rebuild Coinbase 1m candles', async () => {
  const win = load('cb-trades-window');
  // REST /trades over the recorded window: `after` cursor returns older trades, newest first.
  const api = (url) => {
    const u = new URL(url); const after = u.searchParams.get('after');
    return win.trades.filter((x) => after == null || x.trade_id < Number(after)).sort((a, b) => b.trade_id - a.trade_id).slice(0, 1000);
  };
  const urls = [];
  const cb = createCoinbase({ registry: new Registry(), http: { getJson: async (url) => { urls.push(url); return api(url); } }, clock: { serverNow: () => win.capturedAt } });
  const from = win.from + 60e3;
  const r = await cb.fetchTrades(win.product, { from, to: win.capturedAt });
  assert.equal(r.from, from); // paged far enough back to cover `from` exactly
  assert.ok(urls.length >= 2 && urls.slice(1).every((u) => /after=\d+/.test(u)));
  assert.ok(r.trades.every((t) => t.t >= from));
  const ids = r.trades.map((t) => t.id).sort((a, b) => a - b);
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1);
  for (let i = 1; i < r.trades.length; i++) assert.ok(r.trades[i].t >= r.trades[i - 1].t);
  // REST side is the maker side: the aggressor is the opposite
  const raw = win.trades.find((x) => x.trade_id === r.trades[0].id);
  assert.equal(r.trades[0].side, raw.side === 'buy' ? 'sell' : 'buy');
  // Complete minutes rebuilt from the trades equal Coinbase's own 1m candles.
  const { barsFromTrades, bucketEnd } = require('../engine/market/candles');
  const lastT = r.trades[r.trades.length - 1].t;
  const bars = barsFromTrades(r.trades, '1m', { from: r.from, now: win.capturedAt }).filter((b) => bucketEnd(b.t, '1m') <= lastT);
  const native = new Map(win.candles60.map((x) => [x[0] * 1000, { l: x[1], h: x[2], o: x[3], c: x[4], v: x[5] }]));
  let n = 0;
  for (const b of bars) {
    const k = native.get(b.t);
    assert.ok(k, `Coinbase candle for ${new Date(b.t).toISOString()}`);
    assert.deepEqual([b.o, b.h, b.l, b.c], [k.o, k.h, k.l, k.c]);
    assert.ok(Math.abs(b.v - k.v) < 1e-8, `volume ${b.v} vs ${k.v}`);
    n++;
  }
  assert.ok(n >= 3, `compared ${n} minutes`);
});

// ------------------------------------------------------------------ Kraken
test('Kraken v2: book checksum verifies on every recorded update; a corrupted update triggers resubscribe', async () => {
  const reg = new Registry();
  const http = { getJson: async () => krRest.assetPairs };
  const kr = createKraken({ registry: reg, http, clock });
  await kr.loadMarkets();
  const sent = capture(kr);
  const books = []; const trades = []; const bars = [];
  kr.watchBook('BTC/USD', (b) => books.push(b));
  kr.subscribeTrades('BTC/USD', (t) => trades.push(t));
  kr.subscribeCandles('BTC/USD', '1m', (b) => bars.push(b));
  kr.watchQuotes(['BTC/USD']);
  await new Promise((r) => setTimeout(r, 80));
  const params = sent.map((m) => `${m.method}:${m.params.channel}:${m.params.symbol.join(',')}:${m.params.depth || m.params.interval || ''}`);
  assert.ok(params.includes('subscribe:book:BTC/USD:10') && params.includes('subscribe:ohlc:BTC/USD:1') && params.includes('subscribe:trade:BTC/USD:'));
  const all = msgs('kr-ws');
  feed(kr, all);
  const nBook = all.filter((m) => m.channel === 'book').length;
  assert.equal(kr.state.checksumOk, nBook);
  assert.equal(kr.state.checksumFail, 0);
  assert.equal(books.length, nBook);
  for (const b of books) { assert.ok(b.bids.length <= 10 && b.asks.length <= 10 && b.bids[0][0] < b.asks[0][0]); assert.equal(b.verified, true); }
  // trades: taker side, contiguous ids
  assert.ok(trades.length > 10);
  const ids = trades.map((t) => t.id);
  for (let i = 1; i < ids.length; i++) assert.equal(ids[i], ids[i - 1] + 1);
  const rawTrade = all.find((m) => m.channel === 'trade').data[0];
  assert.equal(trades[0].side, rawTrade.side);
  // ohlc
  assert.ok(bars.length > 0 && bars.every((b) => b.closed === false && b.n != null));
  // ticker quote (exchange timestamp)
  const q = kr.quote('BTC/USD');
  assert.ok(q.bid <= q.ask && q.quote === 'USD');
  // Corrupt one quantity in a recorded update: checksum must fail, local book dropped, resubscribed.
  sent.length = 0;
  const upd = JSON.parse(JSON.stringify(all.filter((m) => m.channel === 'book' && m.type === 'update' && m.data[0].bids.length)[0]));
  upd.data[0].bids[0].qty += 1;
  feed(kr, [all.find((m) => m.channel === 'book' && m.type === 'snapshot'), upd]);
  assert.equal(kr.state.checksumFail, 1);
  assert.deepEqual(sent.map((m) => `${m.method}:${m.params.channel}`), ['unsubscribe:book', 'subscribe:book']);
  assert.equal(kr.state.books['BTC/USD'], undefined);
});

test('Kraken: REST OHLC and trades parse to bars/trades with taker side and ids', async () => {
  const urls = [];
  const http = { getJson: async (url) => { urls.push(url); if (url.includes('AssetPairs')) return krRest.assetPairs; if (url.includes('/OHLC')) return krRest.ohlc5; return krRest.trades; } };
  const kr = createKraken({ registry: new Registry(), http, clock: { serverNow: () => krRest.capturedAt } });
  await kr.loadMarkets();
  const rows = krRest.ohlc5.result.XXBTZUSD;
  const start = rows[0][0] * 1000; const end = rows[rows.length - 1][0] * 1000;
  const bars = await kr.fetchBars('BTC/USD', '5m', { start, end });
  assert.equal(bars.length, rows.length);
  assert.ok(urls.some((u) => u.includes('pair=XBTUSD') && u.includes('interval=5')));
  const tr = krRest.trades.result.XXBTZUSD;
  const r = await kr.fetchTrades('BTC/USD', { from: Math.floor(tr[0][2] * 1000), to: Math.floor(tr[tr.length - 1][2] * 1000) + 1, maxPages: 1 });
  assert.equal(r.trades.length, tr.length);
  assert.equal(r.trades[0].side, tr[0][3] === 'b' ? 'buy' : 'sell');
  assert.equal(r.trades[0].id, tr[0][6]);
  assert.ok(urls.some((u) => /since=\d{19}/.test(u)), 'since in nanoseconds');
});

// ------------------------------------------------------------------ Binance.US
test('Binance.US: aggTrade sides, bookTicker stamped on receipt, kline closed flag, partial depth; id gap recovered by REST', async () => {
  const all = msgs('bus-ws');
  const live = all.filter((m) => m.stream === 'btcusd@aggTrade').map((m) => m.data);
  // Serve REST aggTrades from the recorded live trades (same fields) to recover a deliberately skipped id.
  const http = {
    getJson: async (url) => {
      if (url.includes('exchangeInfo')) return { symbols: busRest.symbols };
      const u = new URL(url);
      const fromId = Number(u.searchParams.get('fromId'));
      return live.filter((x) => x.a >= fromId).slice(0, Number(u.searchParams.get('limit') || 500)).map(({ e, E, s, ...rest }) => rest);
    },
  };
  const reg = new Registry();
  const bus = createBinanceUS({ registry: reg, http, clock });
  await bus.loadMarkets();
  const sent = capture(bus);
  const trades = []; const gaps = []; const bars = []; const books = []; const quotes = [];
  bus.subscribeTrades('BTCUSD', (t) => trades.push(t), { onGap: (g) => gaps.push(g) });
  bus.subscribeCandles('BTCUSD', '1m', (b) => bars.push(b));
  bus.watchBook('BTCUSD', (b) => books.push(b));
  bus.on('quote', (q) => quotes.push(q));
  bus.watchQuotes(['BTCUSD']);
  await new Promise((r) => setTimeout(r, 300));
  const params = sent.flatMap((m) => m.params);
  assert.ok(params.includes('btcusd@aggTrade') && params.includes('btcusd@kline_1m') && params.includes('btcusd@bookTicker') && params.includes('usdtusd@bookTicker'));
  assert.ok(sent.every((m) => m.method === 'SUBSCRIBE' && Number.isInteger(m.id)));
  // skip one recorded aggTrade to create a gap
  const skipped = live[5].a;
  const r0 = Date.now();
  feed(bus, all.filter((m) => !(m.stream === 'btcusd@aggTrade' && m.data.a === skipped)));
  await settle();
  assert.equal(bus.state.gaps, 1);
  assert.equal(gaps.length, 0);
  assert.ok(trades.some((t) => t.id === skipped), 'skipped trade recovered over REST');
  assert.equal(new Set(trades.map((t) => t.id)).size, live.length);
  for (const t of trades) { const x = live.find((y) => y.a === t.id); assert.equal(t.side, x.m ? 'sell' : 'buy'); assert.equal(t.t, x.T); }
  // bookTicker has no exchange time: stamped on receipt and labelled
  const q = quotes.find((x) => x.s === 'BTCUSD');
  assert.equal(q.quote, 'USD');
  assert.ok(q.t >= r0 && q.src.includes('receive'));
  // kline: closed flag straight from `x`, taker-buy volume kept
  assert.ok(bars.length === 6 && bars.every((b) => b.closed === false && b.buyV >= 0 && b.n > 0));
  // depth10 partial book
  assert.ok(books.length === 30 && books.every((b) => b.bids[0][0] < b.asks[0][0] && b.tSrc === 'receive'));
});

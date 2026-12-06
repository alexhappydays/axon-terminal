// Coinbase Exchange spot (public). WS: ticker, matches, heartbeat, level2_batch (public top-50 book;
// the full `level2`/`level3`/`full` channels need authentication). REST: products, candles, trades.
// Measured schemas (AUDIT.md section 4):
//   ticker {type,sequence,product_id,price,best_bid,best_ask,...,time(ISO µs),trade_id,last_size}
//   match/last_match {type,trade_id,side,size,price,product_id,sequence,time}: `side` is the MAKER side,
//     so the aggressor is the opposite side.
//   heartbeat {type,last_trade_id,product_id,sequence,time}
//   level2_batch: snapshot {product_id,bids,asks,time} then l2update {product_id,changes:[[side,px,size]],time}
// Gap handling: trade ids are contiguous per product, so a jump in trade_id (or a heartbeat ahead of the
// last match) triggers a REST backfill of the missing ids; `sequence` going backwards drops the message.
const EventEmitter = require('events');
const { Socket, SubscriptionSet } = require('../../net/ws');
const defaultHttp = require('../../net/http');
const defaultClock = require('../../net/clock');

const WS_URL = 'wss://ws-feed.exchange.coinbase.com';
const REST = 'https://api.exchange.coinbase.com';
const GRAN = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '1d': 86400 };
const BOOK_KEEP = 1000; // levels kept per side from the snapshot; everything better than the worst kept level is exact

const invert = (s) => (s === 'buy' ? 'sell' : 'buy');

function normMatch(m, r) {
  return { k: `cb:${m.product_id}`, v: 'cb', s: m.product_id, a: m.product_id.split('-')[0], p: Number(m.price), q: Number(m.size), side: invert(m.side), t: Date.parse(m.time), r, id: m.trade_id };
}
function normRestTrade(product, x, r) {
  return { k: `cb:${product}`, v: 'cb', s: product, a: product.split('-')[0], p: Number(x.price), q: Number(x.size), side: invert(x.side), t: Date.parse(x.time), r, id: x.trade_id };
}

// Order book side kept as Map(priceString -> qty) with the worst kept price as the exactness boundary.
class BookSide {
  constructor(desc) { this.desc = desc; this.m = new Map(); this.bound = null; }
  load(levels) {
    const sorted = levels.map(([p, q]) => [p, Number(q)]).filter(([, q]) => q > 0).sort((a, b) => (this.desc ? Number(b[0]) - Number(a[0]) : Number(a[0]) - Number(b[0])));
    const kept = sorted.slice(0, BOOK_KEEP);
    this.m = new Map(kept);
    this.bound = sorted.length > BOOK_KEEP ? Number(kept[kept.length - 1][0]) : null;
  }
  apply(p, q) {
    const px = Number(p);
    if (this.bound != null && (this.desc ? px < this.bound : px > this.bound)) return; // outside the exact window
    if (q === 0) this.m.delete(p); else this.m.set(p, q);
  }
  top(n) {
    const arr = [...this.m].map(([p, q]) => [Number(p), q]);
    arr.sort((a, b) => (this.desc ? b[0] - a[0] : a[0] - b[0]));
    return arr.slice(0, n);
  }
}

function createCoinbase({ registry, log = () => {}, http = defaultHttp, clock = defaultClock, WebSocket = null, url = WS_URL, staleMs = 30000, gapRetryMs = [1500, 4000, 8000] } = {}) {
  const ev = new EventEmitter();
  ev.setMaxListeners(0);
  // Subscription keys: `${channel}|${product}`
  const subs = new SubscriptionSet({
    key: (s) => `${s.channel}|${s.product}`, batchMs: 50,
    toMsgs: (list, kind) => {
      const by = new Map();
      for (const s of list) { if (!by.has(s.channel)) by.set(s.channel, []); by.get(s.channel).push(s.product); }
      return [{ type: kind, channels: [...by].map(([name, product_ids]) => ({ name, product_ids })) }];
    },
  });
  const st = {
    tick: {},           // product -> { bid, ask, p, t, r, open24h, vol24h }
    seq: {},            // `${channel}|${product}` -> last sequence
    lastTrade: {},      // product -> { id, t }
    hbAhead: {},        // product -> consecutive heartbeats ahead of last match
    filling: {},        // product -> Promise
    outOfOrder: 0, gaps: 0, gapTradesRecovered: 0, gapFailures: 0, errors: 0, lastWsError: null,
    books: {},          // product -> { bids: BookSide, asks: BookSide, t }
  };
  const tradeL = new Map(); const bookL = new Map();

  const sock = new Socket({
    id: 'cb-ws', name: 'Coinbase WS', url, WebSocket, log, staleMs, pingMs: 20000,
    isData: (m) => !!m && m.type !== 'subscriptions',
    subscribe: (send) => { st.books = {}; subs.replay(send); },
    extra: () => ({ subs: subs.size(), outOfOrder: st.outOfOrder, tradeGaps: st.gaps, gapTradesRecovered: st.gapTradesRecovered, gapFailures: st.gapFailures, wsErrors: st.errors, lastWsError: st.lastWsError }),
  });
  subs.socket = sock;

  // Drops messages whose sequence goes backwards for the same channel/product.
  function inOrder(ch, m) {
    if (m.sequence == null) return true;
    const k = `${ch}|${m.product_id}`;
    const last = st.seq[k];
    if (last != null && m.sequence <= last) { st.outOfOrder++; return false; }
    st.seq[k] = m.sequence;
    return true;
  }

  sock.on('message', (m) => {
    const r = clock.serverNow();
    switch (m.type) {
      case 'ticker': {
        if (!inOrder('ticker', m)) return;
        const t = Date.parse(m.time);
        const q = { bid: Number(m.best_bid) || null, ask: Number(m.best_ask) || null, p: Number(m.price), t, r, open24h: Number(m.open_24h), vol24h: Number(m.volume_24h) };
        st.tick[m.product_id] = q;
        sock.noteLag(r - t);
        if (m.product_id === 'USDT-USD' && q.bid && q.ask) registry.setFx('USDT', 'cb', (q.bid + q.ask) / 2, t, 'Coinbase USDT-USD');
        ev.emit('quote', quoteFor(m.product_id));
        break;
      }
      case 'match': case 'last_match': {
        if (!inOrder('matches', m)) return;
        onMatch(normMatch(m, r));
        break;
      }
      case 'heartbeat': {
        const lt = st.lastTrade[m.product_id];
        if (!tradeL.has(m.product_id) || !lt) return;
        if (m.last_trade_id > lt.id) {
          // Two heartbeats in a row ahead of our last match means matches were missed. The missing ids
          // are handed to a REST fill and marked as handled, so later heartbeats never re-request them.
          st.hbAhead[m.product_id] = (st.hbAhead[m.product_id] || 0) + 1;
          if (st.hbAhead[m.product_id] >= 2) {
            st.hbAhead[m.product_id] = 0;
            const toT = Date.parse(m.time);
            fillGap(m.product_id, lt.id + 1, m.last_trade_id, lt.t, toT);
            st.lastTrade[m.product_id] = { id: m.last_trade_id, t: toT };
          }
        } else st.hbAhead[m.product_id] = 0;
        break;
      }
      case 'snapshot': {
        const b = { bids: new BookSide(true), asks: new BookSide(false), t: Date.parse(m.time) || r };
        b.bids.load(m.bids || []); b.asks.load(m.asks || []);
        st.books[m.product_id] = b;
        emitBook(m.product_id, r);
        break;
      }
      case 'l2update': {
        const b = st.books[m.product_id];
        if (!b) return; // updates before a snapshot cannot be applied
        for (const [side, p, size] of m.changes || []) (side === 'buy' ? b.bids : b.asks).apply(p, Number(size));
        b.t = Date.parse(m.time) || r;
        sock.noteLag(r - b.t);
        emitBook(m.product_id, r);
        break;
      }
      case 'error': {
        st.errors++; st.lastWsError = `${m.message}${m.reason ? ': ' + m.reason : ''}`.slice(0, 300);
        log('warn', `[cb ws] ${st.lastWsError}`);
        break;
      }
      default: break;
    }
  });

  function onMatch(tr) {
    const lt = st.lastTrade[tr.s];
    if (lt && tr.id <= lt.id) return; // duplicate or replayed
    if (lt && tr.id > lt.id + 1) fillGap(tr.s, lt.id + 1, tr.id - 1, lt.t, tr.t);
    st.lastTrade[tr.s] = { id: tr.id, t: tr.t };
    st.hbAhead[tr.s] = 0;
    sock.noteLag(tr.r - tr.t);
    for (const l of tradeL.get(tr.s) || []) l.onTrade(tr);
  }

  // Fetches trade ids [fromId, toId] over REST and delivers them; reports a gap if that fails.
  // Callers advance lastTrade past toId before calling, so fill ranges never overlap and a delayed
  // live match for one of these ids is dropped as already handled (the fill delivers it).
  // Coinbase REST /trades lags the WS feed by up to several seconds (measured ~4 s), so ids that are not
  // there yet are retried after `gapRetryMs` delays before the hole is reported as a gap.
  // Resolves { ok, recovered, error } (never rejects: fills for one product run in sequence).
  function fillGap(product, fromId, toId, fromT, toT) {
    if (toId < fromId) return Promise.resolve({ ok: true, recovered: 0 });
    st.gaps++;
    const want = toId - fromId + 1;
    const prev = st.filling[product] || Promise.resolve();
    const run = prev.then(async () => {
      const have = new Set();
      let err = null;
      for (let attempt = 0; attempt <= gapRetryMs.length && have.size < want; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, gapRetryMs[attempt - 1]));
        if (!tradeL.has(product)) return { ok: false, recovered: have.size, error: 'unsubscribed' };
        try {
          const got = (await tradesByIdRange(product, fromId, toId)).filter((tr) => !have.has(tr.id));
          // `recovered` tells live bar series the hole of a feed outage is being filled (candles.js LiveSeries).
          for (const tr of got) { have.add(tr.id); tr.recovered = true; }
          st.gapTradesRecovered += got.length;
          for (const l of tradeL.get(product) || []) for (const tr of got) l.onTrade(tr);
          err = null;
        } catch (e) { err = e; }
      }
      if (have.size >= want) return { ok: true, recovered: have.size };
      const why = err ? err.message : `recovered ${have.size} of ${want} trades after ${gapRetryMs.length} retries`;
      st.gapFailures++;
      log('warn', `[cb] trade gap ${product} ids ${fromId}-${toId}: ${why}`);
      for (const l of tradeL.get(product) || []) l.onGap && l.onGap({ from: fromT, to: toT, reason: `Coinbase trade ids ${fromId}-${toId} missing (${why})` });
      return { ok: false, recovered: have.size, error: why };
    });
    st.filling[product] = run;
    return run;
  }
  // Seam between a REST backfill and the live stream (see TradeFeed._joinSeam).
  function fillTrades(product, after, before) {
    const lt = st.lastTrade[product];
    if (!lt || lt.id < before.id) st.lastTrade[product] = { id: before.id, t: before.t };
    return fillGap(product, after.id + 1, before.id - 1, after.t, before.t).then((r) => { if (!r.ok) throw new Error(r.error); return r.recovered; });
  }
  function seedLastTrade(product, last) {
    if (!tradeL.has(product)) return;
    const lt = st.lastTrade[product];
    if (!lt || lt.id < last.id) st.lastTrade[product] = { id: last.id, t: last.t };
  }

  async function tradesByIdRange(product, fromId, toId) {
    const out = []; let after = toId + 1; let pages = 0;
    while (pages < 10) {
      const rows = await http.getJson(`${REST}/products/${encodeURIComponent(product)}/trades?limit=1000&after=${after}`);
      pages++;
      if (!Array.isArray(rows) || !rows.length) break;
      const r = clock.serverNow();
      for (const x of rows) if (x.trade_id >= fromId && x.trade_id <= toId) out.push(normRestTrade(product, x, r));
      const minId = Math.min(...rows.map((x) => x.trade_id));
      if (minId <= fromId) break;
      after = minId;
    }
    return out.sort((a, b) => a.id - b.id);
  }

  function emitBook(product, r) {
    const set = bookL.get(product);
    if (!set || !set.size) return;
    const b = st.books[product];
    const book = { k: `cb:${product}`, bids: b.bids.top(50), asks: b.asks.top(50), t: b.t, r };
    for (const fn of set) fn(book);
  }

  function quoteFor(product) {
    const q = st.tick[product];
    if (!q) return null;
    const m = registry.venueMarket('cb', product);
    return { k: `cb:${product}`, v: 'cb', s: product, a: m ? m.base : product.split('-')[0], p: q.p, bid: q.bid, ask: q.ask, t: q.t, r: q.r, quote: m ? m.quote : product.split('-')[1], src: 'Coinbase ticker' };
  }

  // ---------------------------------------------------------------- REST
  async function loadMarkets() {
    const rows = await http.getJson(`${REST}/products`);
    if (!Array.isArray(rows)) throw new Error('Coinbase products: unexpected response');
    registry.setVenueMarkets('cb', rows.map((p) => ({ market: p.id, base: p.base_currency, quote: p.quote_currency, status: p.status === 'online' && !p.trading_disabled && !p.cancel_only ? 'online' : 'offline' })));
    return rows.length;
  }
  async function fetchBars(product, tf, { start, end }) {
    const g = GRAN[tf];
    if (!g) throw new Error(`Coinbase: ${tf} not native`);
    const s = new Date(Math.floor(start / 1000) * 1000).toISOString(), e = new Date(Math.floor(end / 1000) * 1000).toISOString();
    const rows = await http.getJson(`${REST}/products/${encodeURIComponent(product)}/candles?granularity=${g}&start=${s}&end=${e}`);
    if (!Array.isArray(rows)) throw new Error('Coinbase candles: unexpected response');
    // [time(s), low, high, open, close, volume], newest first; intervals without trades are omitted.
    return rows.map((x) => ({ t: x[0] * 1000, o: x[3], h: x[2], l: x[1], c: x[4], v: x[5] })).filter((b) => b.t >= start && b.t <= end).sort((a, b) => a.t - b.t);
  }
  // Trades covering [from, to): pages backwards by trade id from `to` (or from the newest trade).
  // `anchor` (oldest trade already held) lets scroll-back continue contiguously by id.
  async function fetchTrades(product, { from, to, anchor = null, maxPages = 12 } = {}) {
    const out = []; let after = anchor && anchor.id != null ? anchor.id : null; let pages = 0; let reached = false; let last = null;
    const top = anchor ? anchor.t : clock.serverNow();
    while (pages < maxPages) {
      const rows = await http.getJson(`${REST}/products/${encodeURIComponent(product)}/trades?limit=1000${after != null ? `&after=${after}` : ''}`);
      pages++;
      if (!Array.isArray(rows) || !rows.length) { reached = true; break; } // start of history
      const r = clock.serverNow();
      let minId = Infinity; let minT = Infinity;
      for (const x of rows) {
        const tr = normRestTrade(product, x, r);
        if (tr.id < minId) minId = tr.id;
        if (tr.t < minT) minT = tr.t;
        if (!anchor && pages === 1 && (!last || tr.id > last.id)) last = { id: tr.id, t: tr.t }; // newest trade REST knows
        if (tr.t >= from) out.push(tr);
      }
      if (minT < from) { reached = true; break; }
      after = minId;
    }
    out.sort((a, b) => a.t - b.t || a.id - b.id);
    const coveredFrom = reached ? from : (out.length ? out[0].t + 1 : top);
    // Paging by id from the anchor (or from the newest trade) is contiguous up to `top`.
    return { trades: out.filter((x) => x.t >= coveredFrom), from: coveredFrom, to: top, contiguous: true, pages, last };
  }
  async function recentTrades(product) { return (await fetchTrades(product, { from: 0, maxPages: 1 })).trades; }

  // ---------------------------------------------------------------- subscriptions
  function subscribeTrades(product, onTrade, { onSnapshot, onGap } = {}) {
    const l = { onTrade, onGap };
    if (!tradeL.has(product)) tradeL.set(product, new Set());
    tradeL.get(product).add(l);
    subs.add({ channel: 'matches', product }); subs.add({ channel: 'heartbeat', product });
    if (onSnapshot) setImmediate(() => onSnapshot([])); // REST backfill is used instead of a WS snapshot
    return () => {
      const s = tradeL.get(product);
      if (!s || !s.delete(l)) return;
      subs.remove({ channel: 'matches', product }); subs.remove({ channel: 'heartbeat', product });
      if (!s.size) { tradeL.delete(product); delete st.lastTrade[product]; }
    };
  }
  function watchBook(product, fn) {
    if (!bookL.has(product)) bookL.set(product, new Set());
    bookL.get(product).add(fn);
    if (subs.add({ channel: 'level2_batch', product })) delete st.books[product];
    else if (st.books[product]) setImmediate(() => emitBook(product, clock.serverNow()));
    return () => {
      const s = bookL.get(product);
      if (!s || !s.delete(fn)) return;
      if (subs.remove({ channel: 'level2_batch', product })) delete st.books[product];
      if (!s.size) bookL.delete(product);
    };
  }
  const tickerSet = new Set();
  // Replaces the products streaming ticker quotes (USDT-USD is always kept for FX).
  function watchQuotes(products) {
    const next = new Set([...(products || []).filter((p) => registry.venueMarket('cb', p)), 'USDT-USD']);
    for (const p of tickerSet) if (!next.has(p)) { subs.remove({ channel: 'ticker', product: p }); subs.remove({ channel: 'heartbeat', product: p }); tickerSet.delete(p); delete st.tick[p]; }
    for (const p of next) if (!tickerSet.has(p)) { subs.add({ channel: 'ticker', product: p }); subs.add({ channel: 'heartbeat', product: p }); tickerSet.add(p); }
    return [...tickerSet];
  }

  return Object.assign(ev, {
    id: 'cb', name: 'Coinbase', sockets: [sock], socket: sock,
    caps: { restTfs: Object.keys(GRAN), wsTfs: [], restMax: 300, tradeRest: true, contiguousIds: true, sparse: true,
      // Measured: Coinbase's /candles and its own trade tape agree on volume but differ by a few ticks in open/high/low/close.
      candleVsTapeNote: 'live bars are built from Coinbase trades and history from Coinbase candles, which can differ from the trade tape by a few ticks in open/high/low/close (volume matches), so a live bar can change slightly after a reload', book: 'level2_batch (public top 50; full level2 requires authentication)' },
    start: () => { watchQuotes([]); sock.start(); }, stop: () => sock.stop(), isLive: () => sock.state === 'live',
    markets: () => [...registry.venueMarkets.cb.values()],
    loadMarkets, fetchBars, history: fetchBars, fetchTrades, recentTrades, tradesByIdRange, fillTrades, seedLastTrade,
    subscribeTrades, subscribeCandles: () => { throw new Error('Coinbase has no public WS candles'); }, watchBook, watchQuotes,
    quote: quoteFor, quotes: () => [...tickerSet].map(quoteFor).filter(Boolean), state: st,
  });
}

module.exports = { createCoinbase, normMatch, normRestTrade, BookSide, GRAN };

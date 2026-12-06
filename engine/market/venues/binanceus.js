// Binance.US spot. WS combined stream with dynamic SUBSCRIBE: aggTrade, bookTicker, kline_<i>,
// depth20@100ms. REST: exchangeInfo, klines (every interval we need is native), aggTrades.
// Measured schemas (AUDIT.md section 4):
//   aggTrade {e,E,s,a,p,q,f,l,T,m,M}  (m = buyer is maker, so the aggressor sold)
//   bookTicker {u,s,b,B,a,A}: no timestamp -> stamped with receive time and labelled as such
//   kline {e,E,s,k:{t,T,s,i,f,L,o,c,h,l,v,n,x,q,V,Q,B}} (x = closed, V = taker-buy base volume)
// aggTrade ids are contiguous per symbol: a jump triggers a REST backfill by id.
// Liquidity is thin (top bid ~0.0007 BTC); the venue is used for cross-venue comparison.
const EventEmitter = require('events');
const { Socket, SubscriptionSet } = require('../../net/ws');
const defaultHttp = require('../../net/http');
const defaultClock = require('../../net/clock');

const WS_URL = 'wss://stream.binance.us:9443/stream';
const REST = 'https://api.binance.us';
const TFS = ['1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'];

// Bid/ask midpoint without binary floating-point noise (e.g. 53043.604999999996).
const midOf = (b, a) => +((b + a) / 2).toPrecision(12);

function normAgg(sym, x, r) {
  return { k: `bus:${sym}`, v: 'bus', s: sym, p: Number(x.p), q: Number(x.q), side: x.m ? 'sell' : 'buy', t: x.T, r, id: x.a };
}
function normKline(k) {
  return { t: k.t, o: Number(k.o), h: Number(k.h), l: Number(k.l), c: Number(k.c), v: Number(k.v), n: k.n, buyV: Number(k.V), closed: !!k.x };
}

function createBinanceUS({ registry, log = () => {}, http = defaultHttp, clock = defaultClock, WebSocket = null, url = WS_URL, staleMs = 30000, gapRetryMs = [1500, 4000, 8000] } = {}) {
  const ev = new EventEmitter();
  ev.setMaxListeners(0);
  let reqId = 1;
  // Binance accepts at most 5 incoming messages per second per connection: batch subscriptions.
  const subs = new SubscriptionSet({
    key: (s) => s, batchMs: 250,
    toMsgs: (list, kind) => {
      const out = [];
      for (let i = 0; i < list.length; i += 200) out.push({ method: kind.toUpperCase(), params: list.slice(i, i + 200), id: reqId++ });
      return out;
    },
  });
  const st = { tick: {}, lastTrade: {}, gaps: 0, gapFailures: 0, errors: 0, lastWsError: null };
  const tradeL = new Map(); const bookL = new Map(); const candleL = new Map();
  const asset = (sym) => registry.venueMarket('bus', sym)?.base || sym.replace(/(USDT|USDC|USD)$/, '');

  const sock = new Socket({
    id: 'bus-ws', name: 'Binance.US WS', url, WebSocket, log, staleMs, pingMs: 20000, // protocol ping frames
    isData: (m) => !!m && !!m.stream,
    subscribe: (send) => subs.replay(send),
    extra: () => ({ subs: subs.size(), tradeGaps: st.gaps, gapFailures: st.gapFailures, wsErrors: st.errors, lastWsError: st.lastWsError }),
  });
  subs.socket = sock;

  sock.on('message', (m) => {
    const r = clock.serverNow();
    if (m.error) { st.errors++; st.lastWsError = JSON.stringify(m.error).slice(0, 300); log('warn', `[bus ws] ${st.lastWsError}`); return; }
    if (!m.stream || !m.data) return;
    const d = m.data;
    const [name, kind] = m.stream.split('@');
    const sym = name.toUpperCase();
    if (kind === 'aggTrade') {
      const tr = normAgg(sym, d, r);
      tr.a = asset(sym);
      sock.noteLag(r - tr.t);
      const lt = st.lastTrade[sym];
      if (lt && tr.id <= lt.id) return;
      if (lt && tr.id > lt.id + 1) fillGap(sym, lt, tr);
      st.lastTrade[sym] = { id: tr.id, t: tr.t };
      for (const l of tradeL.get(sym) || []) l.onTrade(tr);
    } else if (kind === 'bookTicker') {
      // No exchange timestamp on this stream: t is our receive time.
      const q = { bid: Number(d.b), ask: Number(d.a), bidSz: Number(d.B), askSz: Number(d.A), p: midOf(Number(d.b), Number(d.a)), t: r, r, tSrc: 'receive' };
      st.tick[sym] = q;
      if ((sym === 'USDTUSD' || sym === 'USDCUSD') && q.bid && q.ask) registry.setFx(sym.slice(0, 4), 'bus', q.p, r, `Binance.US ${sym} (receive-time)`);
      ev.emit('quote', quoteFor(sym));
    } else if (kind && kind.startsWith('kline_')) {
      const bar = normKline(d.k);
      sock.noteLag(r - d.E);
      for (const fn of candleL.get(`${sym}|${d.k.i}`) || []) fn(bar);
    } else if (kind === 'depth5' || kind === 'depth10' || kind === 'depth20') { // partial book snapshots
      const book = { k: `bus:${sym}`, bids: d.bids.map(([p, q]) => [Number(p), Number(q)]), asks: d.asks.map(([p, q]) => [Number(p), Number(q)]), t: r, r, tSrc: 'receive', lastUpdateId: d.lastUpdateId };
      for (const fn of bookL.get(sym) || []) fn(book);
    }
  });

  // Recovers aggTrade ids strictly between lt and tr over REST (retrying after `gapRetryMs` while REST
  // catches up with the stream), or reports the hole as a gap. Resolves { ok, recovered, error }.
  async function fillGap(sym, lt, tr) {
    st.gaps++;
    const fromId = lt.id + 1, toId = tr.id - 1, want = toId - fromId + 1;
    const have = new Set(); let err = null;
    for (let attempt = 0; attempt <= gapRetryMs.length && have.size < want; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, gapRetryMs[attempt - 1]));
      if (!tradeL.has(sym)) return { ok: false, recovered: have.size, error: 'unsubscribed' };
      try {
        const got = (await aggTradesById(sym, fromId, toId)).filter((x) => !have.has(x.id));
        // `recovered` tells live bar series the hole of a feed outage is being filled (candles.js LiveSeries).
        for (const x of got) { have.add(x.id); x.recovered = true; }
        for (const l of tradeL.get(sym) || []) for (const x of got) l.onTrade(x);
        err = null;
      } catch (e) { err = e; }
    }
    if (have.size >= want) return { ok: true, recovered: have.size };
    const why = err ? err.message : `recovered ${have.size} of ${want} after ${gapRetryMs.length} retries`;
    st.gapFailures++;
    log('warn', `[bus] trade gap ${sym} ids ${fromId}-${toId}: ${why}`);
    for (const l of tradeL.get(sym) || []) l.onGap && l.onGap({ from: lt.t, to: tr.t, reason: `Binance.US aggTrade ids ${fromId}-${toId} missing (${why})` });
    return { ok: false, recovered: have.size, error: why };
  }
  // Seam between a REST backfill and the live stream (see TradeFeed._joinSeam).
  function fillTrades(sym, after, before) {
    if (before.id - after.id <= 1) return Promise.resolve(0);
    return fillGap(sym, after, before).then((r) => { if (!r.ok) throw new Error(r.error); return r.recovered; });
  }
  function seedLastTrade(sym, last) {
    if (!tradeL.has(sym)) return;
    const lt = st.lastTrade[sym];
    if (!lt || lt.id < last.id) st.lastTrade[sym] = { id: last.id, t: last.t };
  }

  function quoteFor(sym) {
    const q = st.tick[sym];
    if (!q) return null;
    const m = registry.venueMarket('bus', sym);
    return { k: `bus:${sym}`, v: 'bus', s: sym, a: m ? m.base : asset(sym), p: q.p, bid: q.bid, ask: q.ask, t: q.t, r: q.r, quote: m ? m.quote : null, src: 'Binance.US bookTicker (receive-time)', tSrc: 'receive' };
  }

  // ---------------------------------------------------------------- REST
  async function loadMarkets() {
    const j = await http.getJson(`${REST}/api/v3/exchangeInfo`, { weight: 10 });
    if (!j || !Array.isArray(j.symbols)) throw new Error('Binance.US exchangeInfo: unexpected response');
    registry.setVenueMarkets('bus', j.symbols.map((s) => ({ market: s.symbol, base: s.baseAsset, quote: s.quoteAsset, status: s.status === 'TRADING' ? 'online' : 'offline' })));
    return j.symbols.length;
  }
  async function fetchBars(sym, tf, { start, end }) {
    if (!TFS.includes(tf)) throw new Error(`Binance.US: ${tf} not native`);
    const rows = await http.getJson(`${REST}/api/v3/klines?symbol=${sym}&interval=${tf}&startTime=${Math.max(0, Math.floor(start))}&endTime=${Math.floor(end)}&limit=1000`, { weight: 2 });
    if (!Array.isArray(rows)) throw new Error('Binance.US klines: unexpected response');
    // [openTime, o, h, l, c, v, closeTime, quoteV, n, takerBuyBase, takerBuyQuote, _]
    return rows.map((x) => ({ t: x[0], o: Number(x[1]), h: Number(x[2]), l: Number(x[3]), c: Number(x[4]), v: Number(x[5]), n: x[8], buyV: Number(x[9]) }))
      .filter((b) => b.t >= start && b.t <= end).sort((a, b) => a.t - b.t);
  }
  async function aggTradesById(sym, fromId, toId) {
    const out = []; let id = fromId; let pages = 0;
    while (id <= toId && pages < 10) {
      const rows = await http.getJson(`${REST}/api/v3/aggTrades?symbol=${sym}&fromId=${id}&limit=1000`, { weight: 2 });
      pages++;
      if (!Array.isArray(rows) || !rows.length) break;
      const r = clock.serverNow();
      for (const x of rows) if (x.a >= fromId && x.a <= toId) out.push({ ...normAgg(sym, x, r), a: asset(sym) });
      id = rows[rows.length - 1].a + 1;
    }
    return out;
  }
  // Trades covering [from, to): pages backwards by aggTrade id from the anchor (our oldest trade) or
  // from the newest trade, so the block is contiguous by construction.
  async function fetchTrades(sym, { from, to, anchor = null, maxPages = 12 } = {}) {
    const r0 = clock.serverNow();
    let rows = anchor && anchor.id != null ? null : await http.getJson(`${REST}/api/v3/aggTrades?symbol=${sym}&limit=1000`, { weight: 2 });
    let pages = rows ? 1 : 0;
    let lowest = anchor && anchor.id != null ? anchor.id : null;
    const out = []; let reached = false;
    // Newest trade REST knows (first page, newest last), even if older than `from` (quiet market).
    const last = Array.isArray(rows) && rows.length ? { id: rows[rows.length - 1].a, t: rows[rows.length - 1].T } : null;
    for (;;) {
      if (rows) {
        if (!rows.length) { reached = true; break; }
        const r = clock.serverNow();
        for (const x of rows) if (x.T >= from) out.push({ ...normAgg(sym, x, r), a: asset(sym) });
        lowest = Math.min(lowest ?? Infinity, rows[0].a);
        if (rows[0].T < from || rows[0].a === 0) { reached = true; break; }
      }
      if (pages >= maxPages || lowest == null) break;
      const fromId = Math.max(0, lowest - 1000);
      rows = await http.getJson(`${REST}/api/v3/aggTrades?symbol=${sym}&fromId=${fromId}&limit=${Math.max(1, lowest - fromId)}`, { weight: 2 });
      pages++;
      if (Array.isArray(rows)) rows = rows.filter((x) => x.a < lowest);
      else throw new Error('Binance.US aggTrades: unexpected response');
    }
    out.sort((a, b) => a.t - b.t || a.id - b.id);
    const coveredFrom = reached ? from : (out.length ? out[0].t + 1 : (anchor ? anchor.t : r0));
    return { trades: out.filter((x) => x.t >= coveredFrom), from: coveredFrom, to: anchor ? anchor.t : r0, contiguous: true, pages, last };
  }
  async function recentTrades(sym) { return (await fetchTrades(sym, { from: 0, maxPages: 1 })).trades; }

  // ---------------------------------------------------------------- subscriptions
  const lc = (sym) => sym.toLowerCase();
  function subscribeTrades(sym, onTrade, { onSnapshot, onGap } = {}) {
    const l = { onTrade, onGap };
    if (!tradeL.has(sym)) tradeL.set(sym, new Set());
    tradeL.get(sym).add(l);
    subs.add(`${lc(sym)}@aggTrade`);
    if (onSnapshot) setImmediate(() => onSnapshot([])); // REST backfill is used instead of a WS snapshot
    return () => {
      const s = tradeL.get(sym);
      if (!s || !s.delete(l)) return;
      subs.remove(`${lc(sym)}@aggTrade`);
      if (!s.size) { tradeL.delete(sym); delete st.lastTrade[sym]; }
    };
  }
  function subscribeCandles(sym, tf, fn) {
    if (!TFS.includes(tf)) throw new Error(`Binance.US kline ${tf} not available`);
    const k = `${sym}|${tf}`;
    if (!candleL.has(k)) candleL.set(k, new Set());
    candleL.get(k).add(fn);
    subs.add(`${lc(sym)}@kline_${tf}`);
    return () => { const s = candleL.get(k); if (s && s.delete(fn)) { subs.remove(`${lc(sym)}@kline_${tf}`); if (!s.size) candleL.delete(k); } };
  }
  function watchBook(sym, fn) {
    if (!bookL.has(sym)) bookL.set(sym, new Set());
    bookL.get(sym).add(fn);
    subs.add(`${lc(sym)}@depth20@100ms`);
    return () => { const s = bookL.get(sym); if (s && s.delete(fn)) { subs.remove(`${lc(sym)}@depth20@100ms`); if (!s.size) bookL.delete(sym); } };
  }
  const tickerSet = new Set();
  function watchQuotes(symbols) {
    const next = new Set([...(symbols || []).filter((s) => registry.venueMarket('bus', s)), 'USDTUSD', 'USDCUSD']);
    for (const s of tickerSet) if (!next.has(s)) { subs.remove(`${lc(s)}@bookTicker`); tickerSet.delete(s); delete st.tick[s]; }
    for (const s of next) if (!tickerSet.has(s)) { subs.add(`${lc(s)}@bookTicker`); tickerSet.add(s); }
    return [...tickerSet];
  }

  return Object.assign(ev, {
    id: 'bus', name: 'Binance.US', sockets: [sock], socket: sock,
    caps: { restTfs: TFS, wsTfs: TFS, restMax: 1000, tradeRest: true, contiguousIds: true },
    start: () => { watchQuotes([]); sock.start(); }, stop: () => sock.stop(), isLive: () => sock.state === 'live',
    markets: () => [...registry.venueMarkets.bus.values()],
    loadMarkets, fetchBars, history: fetchBars, fetchTrades, recentTrades, aggTradesById, fillTrades, seedLastTrade,
    subscribeTrades, subscribeCandles, watchBook, watchQuotes,
    quote: quoteFor, quotes: () => [...tickerSet].map(quoteFor).filter(Boolean), state: st,
  });
}

module.exports = { createBinanceUS, normAgg, normKline, TFS };

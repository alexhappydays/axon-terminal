// US stocks through Alpaca market data (venue id 'us', keys like 'us:AAPL'). Data only; AXIOM never sends
// orders to Alpaca. Free plan: IEX exchange only for live data, one stream connection, 30 symbols.
//
// - Live: WebSocket v2/<feed>. Auth by message, then subscribe to trades, quotes and minute bars.
// - History: REST /v2/stocks/bars, split- and dividend-adjusted, sparse (no bars when the market is
//   closed), so the candle service must not read a gap as "history exhausted" (caps.sparse).
// - Liveness: the venue is live when the stream is connected and authenticated. A quiet stream while the
//   US market is closed is normal and is NOT an outage; `session()` says whether trading is open.
// - Trades carry no aggressor side (side: null). There is no depth book: watchBook gives the top of book
//   (one level a side) and says so.
// - Without keys the venue stays idle and lists no sockets, so it never shows as a broken feed.
const EventEmitter = require('events');
const { Socket } = require('../../net/ws');
const { AlpacaClient, parseStream, STREAM, STREAM_ERRORS } = require('../alpaca');
const uscal = require('../uscal');

const MAX_SYMBOLS = 30;
const REST_TFS = ['1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d'];

function createAlpaca({ registry, getKeys, feed = 'iex', log = () => {}, WebSocket = null, request, now = Date.now, client: injected = null } = {}) {
  const ev = new EventEmitter();
  ev.setMaxListeners(0);
  const client = injected || new AlpacaClient({ getKeys, feed, ...(request ? { request } : {}), now });
  const st = { authed: false, error: null, errorAt: null, quote: {}, last: {}, subscribed: { trades: new Set(), quotes: new Set(), bars: new Set() }, listed: 0, msgs: 0 };
  const tradeL = new Map(), quoteL = new Map(), candleL = new Map(), bookL = new Map();
  const watched = new Set();   // symbols for quotes (watchlist)
  let running = false;

  const wanted = () => {
    const t = new Set([...tradeL.keys(), ...watched]), q = new Set([...quoteL.keys(), ...bookL.keys(), ...watched]), b = new Set(candleL.keys());
    return { trades: t, quotes: q, bars: b };
  };
  const symbolCount = (w = wanted()) => new Set([...w.trades, ...w.quotes, ...w.bars]).size;

  const sock = new Socket({
    id: 'us-ws', name: `Alpaca ${feed.toUpperCase()} stocks`, url: STREAM(feed), WebSocket, log,
    // Quiet markets are normal for stocks: allow long silences before calling the socket stale or dead.
    staleMs: 10 * 60e3, deadMs: 20 * 60e3, pingMs: 30000,
    isData: (m) => Array.isArray(m) && m.some((x) => x && (x.T === 't' || x.T === 'q' || x.T === 'b' || (x.T === 'success' && x.msg === 'authenticated') || x.T === 'subscription')),
    subscribe: (send) => {
      st.authed = false;
      for (const k of Object.keys(st.subscribed)) st.subscribed[k] = new Set();
      const k = getKeys ? getKeys() || {} : {};
      if (k.key && k.secret) send({ action: 'auth', key: k.key, secret: k.secret });
    },
    extra: () => ({ authed: st.authed, symbols: symbolCount(), maxSymbols: MAX_SYMBOLS, lastStreamError: st.error, market: uscal.status(now()).state }),
  });

  function sync() {
    if (!st.authed || !sock.isOpen()) return;
    const w = wanted();
    const add = {}, rem = {};
    for (const ch of ['trades', 'quotes', 'bars']) {
      const a = [...w[ch]].filter((s) => !st.subscribed[ch].has(s)), r = [...st.subscribed[ch]].filter((s) => !w[ch].has(s));
      if (a.length) add[ch] = a;
      if (r.length) rem[ch] = r;
      st.subscribed[ch] = new Set(w[ch]);
    }
    if (Object.keys(rem).length) sock.send({ action: 'unsubscribe', ...rem });
    if (Object.keys(add).length) sock.send({ action: 'subscribe', ...add });
  }
  function guard(sym) {
    const w = wanted();
    const all = new Set([...w.trades, ...w.quotes, ...w.bars, sym]);
    if (all.size > MAX_SYMBOLS) throw new Error(`Alpaca's free plan streams at most ${MAX_SYMBOLS} stocks at once; close another stock chart or shorten the stock watchlist first.`);
  }

  sock.on('message', (frame) => {
    st.msgs++;
    for (const e of parseStream(frame)) {
      if (e.type === 'success' && e.msg === 'authenticated') { st.authed = true; st.error = null; sync(); ev.emit('authed'); continue; }
      if (e.type === 'error') {
        st.error = `${STREAM_ERRORS[e.code] || e.msg} (code ${e.code})`; st.errorAt = now();
        log('warn', `[alpaca] stream error: ${st.error}`);
        // Bad keys, a second connection or a plan without this feed: retrying only repeats the error.
        if (e.code === 402 || e.code === 406 || e.code === 409) { sock.stop(); running = false; }
        continue;
      }
      const key = `us:${e.sym}`;
      if (e.type === 'trade') {
        st.last[e.sym] = { p: e.p, t: e.t };
        const tr = { k: key, v: 'us', s: e.sym, a: e.sym, p: e.p, q: e.q, side: null, t: e.t, r: now(), id: e.id };
        for (const fn of tradeL.get(e.sym) || []) fn(tr);
      } else if (e.type === 'quote') {
        st.quote[e.sym] = { bid: e.bid, ask: e.ask, bidSz: e.bidSz, askSz: e.askSz, t: e.t };
        const q = quoteFor(e.sym);
        for (const fn of quoteL.get(e.sym) || []) fn(q);
        const book = { k: key, bids: [[e.bid, e.bidSz]], asks: [[e.ask, e.askSz]], t: e.t, r: now(), src: `Alpaca ${feed.toUpperCase()} top of book (no depth on this feed)` };
        for (const fn of bookL.get(e.sym) || []) fn(book);
      } else if (e.type === 'bar') {
        const bar = { t: e.t, o: e.o, h: e.h, l: e.l, c: e.c, v: e.v, n: e.n };
        for (const fn of candleL.get(e.sym) || []) fn(bar, true);
      }
    }
  });

  function quoteFor(sym) {
    const q = st.quote[sym], l = st.last[sym];
    if (!q && !l) return null;
    const p = l ? l.p : (q.bid + q.ask) / 2;
    return { k: `us:${sym}`, v: 'us', s: sym, a: sym, p, bid: q ? q.bid : null, ask: q ? q.ask : null, t: Math.max(q ? q.t : 0, l ? l.t : 0), r: now(), quote: 'USD', src: `alpaca-${feed}`, market: uscal.status(now()).state };
  }
  const on = (map, sym, fn) => { if (!map.has(sym)) map.set(sym, new Set()); map.get(sym).add(fn); sync(); return () => { const s = map.get(sym); if (s && s.delete(fn) && !s.size) map.delete(sym); sync(); }; };

  async function loadMarkets() {
    const list = await client.assets();
    registry.setVenueMarkets('us', list.map((a) => ({ market: a.symbol, base: a.symbol, quote: 'USD', status: 'online', name: a.name, exchange: a.exchange, shortable: a.shortable, easyToBorrow: a.easyToBorrow, fractionable: a.fractionable })));
    st.listed = list.length;
    ev.lastAssets = list;
    return list.length;
  }
  async function fetchBars(sym, tf, { start, end } = {}) {
    if (!REST_TFS.includes(tf)) throw new Error(`Alpaca bars: ${tf} not available`);
    const r = await client.bars([sym], { tf, start, end });
    return (r[sym] || []).filter((b) => (start == null || b.t >= start) && (end == null || b.t <= end));
  }

  // A live getter (Object.assign would copy its value once): the feed appears when keys are added.
  Object.defineProperty(ev, 'sockets', { get: () => (client.configured() ? [sock] : []), enumerable: true });
  return Object.assign(ev, {
    id: 'us', name: 'US stocks (Alpaca)', socket: sock,
    caps: { restTfs: REST_TFS, wsTfs: ['1m'], restMax: 10000, tradeRest: false, sparse: true, session: 'us-equity', historyNote: `Alpaca ${feed === 'iex' ? 'free plan: live data from the IEX exchange only' : 'full-market feed'}; history split- and dividend-adjusted, no bars while the market is closed` },
    configured: () => client.configured(),
    start: () => { if (running || !client.configured()) return; running = true; sock.start(); },
    stop: () => { running = false; sock.stop(); st.authed = false; },
    restart: () => { running = false; sock.stop(); st.authed = false; st.error = null; if (client.configured()) { running = true; sock.start(); } },
    isLive: () => client.configured() && sock.isOpen() && st.authed,
    session: (t = now()) => uscal.status(t),
    markets: () => [...(registry.venueMarkets.us || new Map()).values()],
    loadMarkets, fetchBars, history: fetchBars,
    recentTrades: async () => ({ trades: [], from: null }),
    subscribeTrades: (sym, fn) => { guard(sym); return on(tradeL, sym, fn); },
    subscribeCandles: (sym, tf, fn) => { if (tf !== '1m') throw new Error(`Alpaca streams 1m bars only (asked ${tf})`); guard(sym); return on(candleL, sym, fn); },
    watchBook: (sym, fn) => { guard(sym); return on(bookL, sym, fn); },
    watchQuotes: (symbols) => {
      const next = [...new Set(symbols || [])].slice(0, MAX_SYMBOLS);
      watched.clear(); for (const s of next) watched.add(s);
      sync();
      return next;
    },
    snapshots: (symbols) => client.snapshots(symbols),
    movers: (top) => client.movers(top), mostActive: (top) => client.mostActive(top),
    quote: quoteFor, quotes: () => [...watched].map(quoteFor).filter(Boolean),
    status: () => ({ configured: client.configured(), live: client.configured() && sock.isOpen() && st.authed, error: st.error, errorAt: st.errorAt, listed: st.listed, symbols: symbolCount(), maxSymbols: MAX_SYMBOLS, feed, session: uscal.status(now()) }),
    state: st,
  });
}

module.exports = { createAlpaca, MAX_SYMBOLS };

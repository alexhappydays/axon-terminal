// Hyperliquid perps: WS (allMids for breadth, activeAssetCtx per watched coin, bbo for focus coins,
// trades, l2Book, candle) + REST /info (metaAndAssetCtxs, spotMeta, candleSnapshot, recentTrades,
// fundingHistory) through the shared rate-limited http client.
// Message schemas are the ones measured live (AUDIT.md section 4):
//   activeAssetCtx {coin, ctx:{funding,openInterest,prevDayPx,dayNtlVlm,premium,oraclePx,markPx,midPx,impactPxs,dayBaseVlm}}
//   bbo {coin,time,bbo:[{px,sz,n},{px,sz,n}]}   trades [{coin,side:'B'|'A',px,sz,time,hash,tid,users}]
//   l2Book {coin,time,levels:[[{px,sz,n}],[...]]}  candle {t,T,s,i,o,c,h,l,v,n}  allMids {mids}
// The first trades message after (re)subscribing is an unflagged snapshot of the last 30 trades.
// Trades are identified by `tid` (some `hash` values are all zeros).
const EventEmitter = require('events');
const { Socket, SubscriptionSet } = require('../../net/ws');
const defaultHttp = require('../../net/http');
const defaultClock = require('../../net/clock');

const WS_URL = 'wss://api.hyperliquid.xyz/ws';
// HL also has 1w/1M candles, but its weeks start on Thursday and its "1M" is a 30-day period; the
// candle service aggregates those from 1d so every venue uses Monday weeks and calendar months.
const NATIVE = ['1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d'];
const BBO_FRESH_MS = 5000;

const num = (x) => (x == null || x === '' ? null : Number(x));
// Bid/ask midpoint without binary floating-point noise.
const midOf = (b, a) => +((b + a) / 2).toPrecision(12);

function parseCtx(c) {
  const markPx = num(c.markPx), midPx = num(c.midPx), oraclePx = num(c.oraclePx), prevDayPx = num(c.prevDayPx);
  const funding = num(c.funding), oi = num(c.openInterest);
  const px = midPx || markPx;
  return {
    markPx, oraclePx, midPx, prevDayPx,
    // 24h change from the same update as the price (DATA-7); prevDayPx is a rolling 24 h reference.
    chg24h: px && prevDayPx ? (px / prevDayPx - 1) * 100 : null,
    fundingHr: funding, fundingApr: funding == null ? null : funding * 24 * 365 * 100,
    premium: num(c.premium), oiUsd: oi != null && markPx ? oi * markPx : null, oi,
    volUsd: num(c.dayNtlVlm), volBase: num(c.dayBaseVlm),
    impactPxs: Array.isArray(c.impactPxs) ? c.impactPxs.map(Number) : null,
  };
}

function normTrade(x, r) {
  return { k: `hl:${x.coin}`, v: 'hl', s: x.coin, a: x.coin, p: Number(x.px), q: Number(x.sz), side: x.side === 'B' ? 'buy' : 'sell', t: x.time, r, id: x.tid };
}
// DATA-HL-TRADE-ORDER: trades in execution order. Arrival order IS execution order (measured live: it
// reproduces Hyperliquid's own candles exactly, while tids are not ordered within a millisecond). So
// trades sharing a millisecond keep the order the exchange sent them in: a stable sort by time only,
// never by tid. A list that is newest-first throughout (REST recentTrades) is reversed first, so its
// ties end up oldest-first too.
function execOrder(list) {
  let desc = list.length > 1 && list[0].t > list[list.length - 1].t;
  for (let i = 1; desc && i < list.length; i++) if (list[i].t > list[i - 1].t) desc = false;
  if (desc) list.reverse();
  return list.sort((x, y) => x.t - y.t);
}
function normBar(k) {
  return { t: k.t, o: Number(k.o), h: Number(k.h), l: Number(k.l), c: Number(k.c), v: Number(k.v), n: k.n, T: k.T };
}

function createHyperliquid({ registry, log = () => {}, http = defaultHttp, clock = defaultClock, WebSocket = null, url = WS_URL, staleMs = 15000 } = {}) {
  const ev = new EventEmitter();
  ev.setMaxListeners(0);
  const subs = new SubscriptionSet({ key: (s) => JSON.stringify(s), toMsgs: (list, kind) => list.map((s) => ({ method: kind, subscription: s })) });
  const st = {
    allMids: {}, allMidsAt: null, allMidsDropped: null,
    wsCtx: {},            // coin -> { ...ctx, r }
    restCtx: {}, restCtxAt: null,
    bbo: {},              // coin -> { bid, ask, bidSz, askSz, t, r }
    lastTradeT: {}, awaitSnap: new Set(),
    wsErrors: 0, lastWsError: null,
    books: {}, bookInflight: new Set(), bookTimer: null, bookRest: 0, bookRestErrors: 0, lastBookRestError: null,
  };
  const tradeL = new Map();   // coin -> Set({ onTrade, onSnapshot, onGap })
  const candleL = new Map();  // `${coin}|${tf}` -> Set(fn)
  const bookL = new Map();    // coin -> Set({ fn, restMs })
  const watchSet = new Set(); const focusSet = new Set();

  const sock = new Socket({
    id: 'hl-ws', name: 'Hyperliquid WS', url, WebSocket, log, staleMs, pingMs: 20000,
    ping: () => ({ method: 'ping' }),
    isData: (m) => !!m && m.channel !== 'pong' && m.channel !== 'subscriptionResponse',
    subscribe: (send) => {
      // Every trades subscription replays a fresh 30-trade snapshot after a reconnect.
      for (const coin of tradeL.keys()) st.awaitSnap.add(coin);
      subs.replay(send);
    },
    extra: () => ({ subs: subs.size(), watched: watchSet.size, focus: [...focusSet], wsErrors: st.wsErrors, lastWsError: st.lastWsError, bookRestRefreshes: st.bookRest, bookRestErrors: st.bookRestErrors, lastBookRestError: st.lastBookRestError }),
  });
  subs.socket = sock;

  sock.on('message', (m) => {
    const r = clock.serverNow();
    const d = m.data;
    switch (m.channel) {
      case 'allMids': {
        const { mids, dropped } = registry.filterPerpMids(d && d.mids);
        st.allMidsAt = r; st.allMidsDropped = dropped;
        for (const [coin, p] of Object.entries(mids)) st.allMids[coin] = { p, t: r };
        ev.emit('allMids', { mids, t: r });
        break;
      }
      case 'activeAssetCtx': {
        if (!d || !d.coin || !d.ctx) return;
        const c = { ...parseCtx(d.ctx), t: r, src: 'hl-ws activeAssetCtx' };
        st.wsCtx[d.coin] = c;
        ev.emit('ctx', d.coin, c);
        break;
      }
      case 'bbo': {
        if (!d || !d.coin || !Array.isArray(d.bbo)) return;
        const [b, a] = d.bbo;
        const q = { bid: b ? Number(b.px) : null, ask: a ? Number(a.px) : null, bidSz: b ? Number(b.sz) : null, askSz: a ? Number(a.sz) : null, t: d.time, r };
        st.bbo[d.coin] = q;
        sock.noteLag(r - d.time);
        ev.emit('quote', quoteFor(d.coin));
        break;
      }
      case 'trades': {
        if (!Array.isArray(d) || !d.length) return;
        const byCoin = new Map();
        for (const x of d) { if (!byCoin.has(x.coin)) byCoin.set(x.coin, []); byCoin.get(x.coin).push(normTrade(x, r)); }
        for (const [coin, list] of byCoin) {
          execOrder(list); // same-ms trades stay in arrival order, never tid order (DATA-HL-TRADE-ORDER)
          sock.noteLag(r - list[list.length - 1].t);
          const ls = tradeL.get(coin);
          if (st.awaitSnap.has(coin)) {
            st.awaitSnap.delete(coin);
            for (const tr of list) tr.snapshot = true;
            // After a reconnect: if the snapshot starts after the last trade we saw, trades in between may be lost.
            const lastT = st.lastTradeT[coin];
            if (lastT != null && list[0].t > lastT + 1) for (const l of ls || []) l.onGap && l.onGap({ from: lastT + 1, to: list[0].t, reason: 'reconnect; Hyperliquid has no trade-history API' });
            for (const l of ls || []) l.onSnapshot && l.onSnapshot(list);
          }
          st.lastTradeT[coin] = Math.max(st.lastTradeT[coin] || 0, list[list.length - 1].t);
          for (const l of ls || []) for (const tr of list) l.onTrade(tr);
        }
        break;
      }
      case 'l2Book': {
        if (!d || !d.coin || !Array.isArray(d.levels)) return;
        sock.noteLag(r - d.time);
        deliverBook(normBook(d, r, 'hl-ws l2Book'));
        break;
      }
      case 'candle': {
        if (!d || !d.s) return;
        const bar = { ...normBar(d), closed: false };
        for (const fn of candleL.get(`${d.s}|${d.i}`) || []) fn(bar);
        break;
      }
      case 'error': {
        st.wsErrors++; st.lastWsError = String(d).slice(0, 300);
        log('warn', `[hl ws] ${st.lastWsError}`);
        break;
      }
      default: break;
    }
  });

  // ---------------------------------------------------------------- quotes / mids
  function quoteFor(coin) {
    const now = clock.serverNow();
    const b = st.bbo[coin];
    if (b && now - b.r < BBO_FRESH_MS && b.bid && b.ask) return { k: `hl:${coin}`, v: 'hl', s: coin, a: coin, p: midOf(b.bid, b.ask), bid: b.bid, ask: b.ask, t: b.t, r: b.r, quote: 'USDC', src: 'hl-ws bbo' };
    const m = mid(coin);
    if (!m) return null;
    return { k: `hl:${coin}`, v: 'hl', s: coin, a: coin, p: m.p, bid: null, ask: null, t: m.t, r: m.t, quote: 'USDC', src: m.src };
  }
  // Mid for a coin. Live streams first: bbo (~10/s, exchange time) then activeAssetCtx (~1/s), each
  // while it is fresh (BBO_FRESH_MS). Otherwise the newest of the low-frequency sources: allMids WS
  // (pushes only every ~12 s, so breadth only), REST metaAndAssetCtxs (20 s poll), or a stale stream
  // value. `t` is always that observation's own time, so callers can judge staleness.
  function mid(coin) {
    const now = clock.serverNow();
    const b = st.bbo[coin];
    const bbo = b && b.bid && b.ask ? { p: midOf(b.bid, b.ask), t: b.t, src: 'hl-ws bbo' } : null;
    if (bbo && now - b.r < BBO_FRESH_MS) return bbo;
    const w = st.wsCtx[coin];
    const wc = w && (w.midPx || w.markPx) ? { p: w.midPx || w.markPx, t: w.t, src: 'hl-ws activeAssetCtx' } : null;
    if (wc && now - w.t < BBO_FRESH_MS) return wc;
    const c = [];
    if (bbo) c.push(bbo);
    if (wc) c.push(wc);
    const a = st.allMids[coin];
    if (a) c.push({ p: a.p, t: a.t, src: 'hl-ws allMids' });
    const rc = st.restCtx[coin];
    if (rc && (rc.midPx || rc.markPx)) c.push({ p: rc.midPx || rc.markPx, t: rc.t, src: 'hl-rest metaAndAssetCtxs' });
    if (!c.length) return null;
    c.sort((x, y) => y.t - x.t);
    return c[0];
  }
  function ctx(coin) {
    const w = st.wsCtx[coin], rc = st.restCtx[coin];
    if (w && (!rc || w.t >= rc.t)) return w;
    return rc || null;
  }

  // ---------------------------------------------------------------- REST
  async function loadMeta() {
    const [mac, spotMeta] = await Promise.all([http.hlInfo({ type: 'metaAndAssetCtxs' }), http.hlInfo({ type: 'spotMeta' })]);
    registry.setHlMeta(mac[0], spotMeta);
    applyRestCtx(mac);
    return { perps: registry.perps().length, delisted: registry.perps({ includeDelisted: true }).length - registry.perps().length, spot: registry.spotByKey.size };
  }
  function applyRestCtx(mac) {
    const [meta, ctxs] = mac;
    if (!meta || !Array.isArray(meta.universe) || !Array.isArray(ctxs)) throw new Error('Hyperliquid metaAndAssetCtxs: unexpected response');
    st.meta = meta; // raw meta (universe + marginTables) for the risk engine
    const r = clock.serverNow();
    const out = {};
    meta.universe.forEach((u, i) => {
      const c = ctxs[i];
      if (!c || u.isDelisted) return;
      out[u.name] = { ...parseCtx(c), maxLev: u.maxLeverage, t: r, src: 'hl-rest metaAndAssetCtxs' };
    });
    st.restCtx = out; st.restCtxAt = r;
    return out;
  }
  async function pollCtx() {
    // The universe-wide context poll feeds the risk circuit (ctx stale > 60 s blocks trading): it uses
    // the priority lane so background candle loads cannot starve it.
    const mac = await http.hlInfo({ type: 'metaAndAssetCtxs' }, { priority: 'high' });
    registry.setHlMeta(mac[0], null);
    return applyRestCtx(mac);
  }
  async function fetchBars(coin, tf, { start, end, priority }) {
    if (!NATIVE.includes(tf)) throw new Error(`Hyperliquid: ${tf} not native here`);
    const rows = await http.hlInfo({ type: 'candleSnapshot', req: { coin, interval: tf, startTime: Math.floor(start), endTime: Math.floor(end) } }, priority ? { priority } : {});
    if (!Array.isArray(rows)) throw new Error('Hyperliquid candleSnapshot: unexpected response');
    return rows.map(normBar).filter((b) => b.t >= start && b.t <= end).sort((a, b) => a.t - b.t);
  }
  async function recentTrades(coin) {
    const rows = await http.hlInfo({ type: 'recentTrades', coin });
    const r = clock.serverNow();
    return execOrder(rows.map((x) => normTrade(x, r))); // REST is newest first; same-ms trades stay in execution order
  }
  async function fundingPage(coin, startTime, endTime) {
    const body = { type: 'fundingHistory', coin, startTime: Math.floor(startTime) };
    if (endTime != null) body.endTime = Math.floor(endTime);
    return http.hlInfo(body);
  }

  // ---------------------------------------------------------------- subscriptions
  function subscribeTrades(coin, onTrade, { onSnapshot, onGap } = {}) {
    const l = { onTrade, onSnapshot, onGap };
    if (!tradeL.has(coin)) tradeL.set(coin, new Set());
    const set = tradeL.get(coin);
    const fresh = !subs.has({ type: 'trades', coin });
    set.add(l);
    if (fresh) st.awaitSnap.add(coin);
    else if (onSnapshot) setImmediate(() => onSnapshot([])); // already streaming: no new snapshot will come
    subs.add({ type: 'trades', coin });
    return () => {
      if (!set.delete(l)) return;
      subs.remove({ type: 'trades', coin });
      if (!set.size) { tradeL.delete(coin); st.awaitSnap.delete(coin); }
    };
  }
  function subscribeCandles(coin, tf, fn) {
    if (!NATIVE.includes(tf)) throw new Error(`Hyperliquid WS candle ${tf} not used`);
    const k = `${coin}|${tf}`;
    if (!candleL.has(k)) candleL.set(k, new Set());
    candleL.get(k).add(fn);
    subs.add({ type: 'candle', coin, interval: tf });
    return () => { const s = candleL.get(k); if (s && s.delete(fn)) { subs.remove({ type: 'candle', coin, interval: tf }); if (!s.size) candleL.delete(k); } };
  }
  // ---------------------------------------------------------------- books
  // The l2Book WS channel pushes only every ~12 s (measured 2026-12-03: 12.4 s for every nSigFigs
  // variant), while REST l2Book answers in ~200 ms with a book < 1 s old. So while a book is watched
  // it is topped up from REST whenever the newest copy is older than the watcher's `restMs`
  // (single-flight per coin). Books are delivered newest-first-wins by exchange time and labelled
  // with their source.
  function normBook(d, r, src) {
    return { k: `hl:${d.coin}`, bids: d.levels[0].map((x) => [Number(x.px), Number(x.sz), x.n]), asks: d.levels[1].map((x) => [Number(x.px), Number(x.sz), x.n]), t: d.time, r, src };
  }
  function deliverBook(book) {
    const coin = book.k.slice(3);
    const last = st.books[coin];
    if (last && book.t <= last.t) return; // an older REST reply after a newer push
    st.books[coin] = book;
    for (const l of bookL.get(coin) || []) { try { l.fn(book); } catch (e) { log('warn', `[hl] book listener ${coin}: ${e.message}`); } }
  }
  async function restBook(coin) {
    if (st.bookInflight.has(coin)) return;
    st.bookInflight.add(coin);
    try {
      const d = await http.hlInfo({ type: 'l2Book', coin });
      if (!d || !Array.isArray(d.levels) || d.levels.length !== 2) throw new Error('unexpected l2Book response');
      st.bookRest++;
      deliverBook(normBook({ ...d, coin }, clock.serverNow(), 'hl-rest l2Book'));
    } catch (e) {
      st.bookRestErrors++; st.lastBookRestError = e.message;
      if (Date.now() - (st.bookRestWarnAt || 0) > 60e3) { st.bookRestWarnAt = Date.now(); log('warn', `[hl] REST l2Book ${coin}: ${e.message}`); }
    } finally { st.bookInflight.delete(coin); }
  }
  function bookTick() {
    const now = clock.serverNow();
    for (const [coin, set] of bookL) {
      const every = Math.min(...[...set].map((l) => l.restMs));
      if (!Number.isFinite(every)) continue;
      const b = st.books[coin];
      if (!b || now - b.t >= every) restBook(coin);
    }
  }
  function watchBook(coin, fn, { restMs = 2000 } = {}) {
    if (!bookL.has(coin)) bookL.set(coin, new Set());
    const l = { fn, restMs: restMs > 0 ? restMs : Infinity };
    bookL.get(coin).add(l);
    subs.add({ type: 'l2Book', coin });
    if (!st.bookTimer) { st.bookTimer = setInterval(bookTick, 500); if (st.bookTimer.unref) st.bookTimer.unref(); }
    const cached = st.books[coin];
    if (cached) setImmediate(() => { try { fn(cached); } catch { /* listener errors are logged on live deliveries */ } });
    return () => {
      const s = bookL.get(coin);
      if (!s || !s.delete(l)) return;
      subs.remove({ type: 'l2Book', coin });
      if (!s.size) { bookL.delete(coin); delete st.books[coin]; }
      if (!bookL.size) { clearInterval(st.bookTimer); st.bookTimer = null; }
    };
  }
  // Replaces the set of coins streaming activeAssetCtx (~1 msg/s each).
  function watch(coins) {
    const next = new Set((coins || []).filter((c) => registry.isPerp(c)));
    for (const c of watchSet) if (!next.has(c)) { subs.remove({ type: 'activeAssetCtx', coin: c }); watchSet.delete(c); }
    for (const c of next) if (!watchSet.has(c)) { subs.add({ type: 'activeAssetCtx', coin: c }); watchSet.add(c); }
    return [...watchSet];
  }
  // Replaces the set of coins streaming bbo (~10 msg/s each): the selected coin and open positions.
  function focus(coins) {
    const next = new Set((coins || []).filter((c) => registry.isPerp(c)));
    for (const c of focusSet) if (!next.has(c)) { subs.remove({ type: 'bbo', coin: c }); focusSet.delete(c); delete st.bbo[c]; }
    for (const c of next) if (!focusSet.has(c)) { subs.add({ type: 'bbo', coin: c }); focusSet.add(c); }
    return [...focusSet];
  }

  function start() { subs.add({ type: 'allMids' }); sock.start(); }
  function stop() { sock.stop(); clearInterval(st.bookTimer); st.bookTimer = null; }

  return Object.assign(ev, {
    id: 'hl', name: 'Hyperliquid', sockets: [sock], socket: sock,
    caps: { restTfs: NATIVE, wsTfs: NATIVE, restMax: 5000, tradeRest: false, historyNote: 'Hyperliquid serves only the most recent ~5000 bars per interval' },
    start, stop, isLive: () => sock.state === 'live',
    markets: () => registry.perps().map((p) => ({ market: p.coin, key: `hl:${p.coin}`, venue: 'hl', type: 'perp', base: p.base, quote: 'USDC' })),
    loadMeta, pollCtx, fetchBars, history: fetchBars, recentTrades, fundingPage,
    subscribeTrades, subscribeCandles, watchBook, watch, focus,
    quote: quoteFor, quotes: () => Object.keys(st.restCtx).map(quoteFor).filter(Boolean),
    mid, ctx, state: st, watched: () => [...watchSet], focused: () => [...focusSet],
  });
}

module.exports = { createHyperliquid, parseCtx, normTrade, normBar, NATIVE };

// Kraken spot. WS v2: ticker, trade, book (depth 10, CRC32 checksum verified; resubscribe on mismatch),
// ohlc. REST: AssetPairs (symbol map + price/qty precision), OHLC (most recent 720 bars only), Trades.
// Measured schemas (AUDIT.md section 4): numbers are JSON numbers;
//   ticker data:[{symbol,bid,bid_qty,ask,ask_qty,last,volume,vwap,low,high,change,change_pct,timestamp}]
//   trade  data:[{symbol,side,price,qty,ord_type,trade_id,timestamp}]  (side = taker side; snapshot of 50 on subscribe)
//   book   snapshot {bids:[{price,qty}],asks,checksum}; update {bids,asks,checksum,timestamp}
//   ohlc   data:[{symbol,open,high,low,close,trades,volume,vwap,interval_begin,interval,timestamp}]
// v2 uses BTC and DOGE where REST AssetPairs uses XBT and XDG.
const EventEmitter = require('events');
const zlib = require('zlib');
const { Socket, SubscriptionSet } = require('../../net/ws');
const defaultHttp = require('../../net/http');
const defaultClock = require('../../net/clock');

const WS_URL = 'wss://ws.kraken.com/v2';
const REST = 'https://api.kraken.com';
const INTERVAL = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240, '1d': 1440 };
const TF_OF = Object.fromEntries(Object.entries(INTERVAL).map(([k, v]) => [v, k]));
const ALIAS = { XBT: 'BTC', XDG: 'DOGE' };
const v2Sym = (wsname) => wsname.split('/').map((x) => ALIAS[x] || x).join('/');

// CRC32 (zlib.crc32 exists from Node 20.15/22.2; table fallback otherwise).
let CRC_TABLE = null;
function crc32(str) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(str) >>> 0;
  if (!CRC_TABLE) { CRC_TABLE = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; CRC_TABLE[n] = c >>> 0; } }
  let c = 0xffffffff;
  const buf = Buffer.from(str, 'utf8');
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
// Kraken v2 book checksum over the top 10 asks (ascending) then top 10 bids (descending):
// each price and qty formatted to the pair's precision, '.' removed, leading zeros stripped.
function bookChecksum(asks, bids, pricePrec, qtyPrec) {
  const f = (v, p) => v.toFixed(p).replace('.', '').replace(/^0+/, '');
  let s = '';
  for (const [p, q] of asks.slice(0, 10)) s += f(p, pricePrec) + f(q, qtyPrec);
  for (const [p, q] of bids.slice(0, 10)) s += f(p, pricePrec) + f(q, qtyPrec);
  return crc32(s);
}

// Depth-10 book with checksum verification.
class KrakenBook {
  constructor(depth = 10) { this.depth = depth; this.bids = new Map(); this.asks = new Map(); this.t = null; }
  snapshot(d) { this.bids = new Map(d.bids.map((x) => [x.price, x.qty])); this.asks = new Map(d.asks.map((x) => [x.price, x.qty])); this._trim(); }
  update(d) {
    for (const x of d.bids || []) { if (x.qty === 0) this.bids.delete(x.price); else this.bids.set(x.price, x.qty); }
    for (const x of d.asks || []) { if (x.qty === 0) this.asks.delete(x.price); else this.asks.set(x.price, x.qty); }
    this._trim();
  }
  _trim() {
    this.b = [...this.bids].sort((a, b) => b[0] - a[0]).slice(0, this.depth);
    this.a = [...this.asks].sort((a, b) => a[0] - b[0]).slice(0, this.depth);
    this.bids = new Map(this.b); this.asks = new Map(this.a);
  }
  verify(checksum, pricePrec, qtyPrec) { return bookChecksum(this.a, this.b, pricePrec, qtyPrec) === checksum; }
}

function normTrade(x, r) {
  return { k: `kr:${x.symbol}`, v: 'kr', s: x.symbol, a: x.symbol.split('/')[0], p: x.price, q: x.qty, side: x.side === 'buy' ? 'buy' : 'sell', t: Date.parse(x.timestamp), r, id: x.trade_id };
}
function normOhlc(x) {
  return { t: Date.parse(x.interval_begin), o: x.open, h: x.high, l: x.low, c: x.close, v: x.volume, n: x.trades };
}

function createKraken({ registry, log = () => {}, http = defaultHttp, clock = defaultClock, WebSocket = null, url = WS_URL, staleMs = 30000, gapRetryMs = [1500, 4000, 8000] } = {}) {
  const ev = new EventEmitter();
  ev.setMaxListeners(0);
  const subs = new SubscriptionSet({
    key: (s) => `${s.channel}|${s.symbol}|${s.interval || ''}`, batchMs: 50,
    toMsgs: (list, kind) => {
      const by = new Map();
      for (const s of list) { const k = `${s.channel}|${s.interval || ''}`; if (!by.has(k)) by.set(k, { s, syms: [] }); by.get(k).syms.push(s.symbol); }
      return [...by.values()].map(({ s, syms }) => {
        const params = { channel: s.channel, symbol: syms };
        if (s.interval) params.interval = s.interval;
        if (s.channel === 'book') params.depth = 10;
        return { method: kind, params };
      });
    },
  });
  const pairs = new Map(); // v2 symbol -> { rest, pricePrec, qtyPrec, base, quote }
  const st = { tick: {}, books: {}, lastTrade: {}, checksumOk: 0, checksumFail: 0, resubs: 0, gaps: 0, gapFailures: 0, errors: 0, lastWsError: null, awaitSnap: new Set() };
  const tradeL = new Map(); const bookL = new Map(); const candleL = new Map();

  const sock = new Socket({
    id: 'kr-ws', name: 'Kraken WS v2', url, WebSocket, log, staleMs, pingMs: 20000,
    ping: () => ({ method: 'ping' }),
    // Kraken sends a channel heartbeat (~1/s) while subscriptions are active but quiet: it proves the
    // data stream is alive, so it counts for liveness (pong and acks do not).
    isData: (m) => !!m && (m.channel === 'ticker' || m.channel === 'trade' || m.channel === 'book' || m.channel === 'ohlc' || m.channel === 'heartbeat'),
    subscribe: (send) => { st.books = {}; for (const s of tradeL.keys()) st.awaitSnap.add(s); subs.replay(send); },
    extra: () => ({ subs: subs.size(), checksumOk: st.checksumOk, checksumFail: st.checksumFail, bookResubscribes: st.resubs, tradeGaps: st.gaps, gapFailures: st.gapFailures, wsErrors: st.errors, lastWsError: st.lastWsError }),
  });
  subs.socket = sock;

  sock.on('message', (m) => {
    const r = clock.serverNow();
    if (m.method === 'subscribe' || m.method === 'unsubscribe') {
      if (m.success === false) { st.errors++; st.lastWsError = `${m.method} ${m.error || ''}`.slice(0, 300); log('warn', `[kr ws] ${st.lastWsError}`); }
      return;
    }
    switch (m.channel) {
      case 'ticker': {
        for (const x of m.data || []) {
          const t = x.timestamp ? Date.parse(x.timestamp) : r;
          if (x.timestamp) sock.noteLag(r - t);
          st.tick[x.symbol] = { bid: x.bid, ask: x.ask, p: x.last, t, r, chgPct24h: x.change_pct, vol24h: x.volume, tSrc: x.timestamp ? 'exchange' : 'receive' };
          if ((x.symbol === 'USDT/USD' || x.symbol === 'USDC/USD') && x.bid && x.ask) registry.setFx(x.symbol.split('/')[0], 'kr', (x.bid + x.ask) / 2, t, `Kraken ${x.symbol}`);
          ev.emit('quote', quoteFor(x.symbol));
        }
        break;
      }
      case 'trade': {
        const by = new Map();
        for (const x of m.data || []) { if (!by.has(x.symbol)) by.set(x.symbol, []); by.get(x.symbol).push(normTrade(x, r)); }
        for (const [sym, list] of by) {
          list.sort((a, b) => a.id - b.id);
          sock.noteLag(r - list[list.length - 1].t);
          const ls = tradeL.get(sym);
          const lt = st.lastTrade[sym];
          if (m.type === 'snapshot' || st.awaitSnap.has(sym)) {
            st.awaitSnap.delete(sym);
            for (const tr of list) tr.snapshot = true;
            for (const l of ls || []) l.onSnapshot && l.onSnapshot(list);
          }
          // Trade ids are contiguous per pair: a jump means trades were missed (e.g. across a reconnect).
          const first = list.find((x) => !lt || x.id > lt.id);
          if (lt && first && first.id > lt.id + 1) fillGap(sym, lt, first);
          for (const tr of list) {
            const cur = st.lastTrade[sym];
            if (cur && tr.id <= cur.id) continue;
            st.lastTrade[sym] = { id: tr.id, t: tr.t };
            for (const l of ls || []) l.onTrade(tr);
          }
        }
        break;
      }
      case 'book': {
        for (const d of m.data || []) {
          const p = pairs.get(d.symbol);
          let b = st.books[d.symbol];
          if (m.type === 'snapshot') { b = new KrakenBook(10); b.snapshot(d); st.books[d.symbol] = b; }
          else if (!b) continue;
          else b.update(d);
          b.t = d.timestamp ? Date.parse(d.timestamp) : r;
          if (d.timestamp) sock.noteLag(r - b.t);
          if (p && d.checksum != null) {
            if (b.verify(d.checksum, p.pricePrec, p.qtyPrec)) st.checksumOk++;
            else {
              // The local book no longer matches Kraken's: drop it and take a fresh snapshot.
              st.checksumFail++; st.resubs++;
              delete st.books[d.symbol];
              log('warn', `[kr] book checksum mismatch ${d.symbol}; resubscribing`);
              subs.resend({ channel: 'book', symbol: d.symbol });
              continue;
            }
          }
          const book = { k: `kr:${d.symbol}`, bids: b.b.map(([px, q]) => [px, q]), asks: b.a.map(([px, q]) => [px, q]), t: b.t, r, verified: !!p };
          for (const fn of bookL.get(d.symbol) || []) fn(book);
        }
        break;
      }
      case 'ohlc': {
        const rows = m.data || [];
        // A snapshot carries recent history; only its newest bar per symbol/interval is a live update.
        const latest = new Map();
        for (const x of rows) { const k = `${x.symbol}|${x.interval}`; const cur = latest.get(k); if (!cur || Date.parse(x.interval_begin) >= Date.parse(cur.interval_begin)) latest.set(k, x); }
        for (const [k, x] of latest) {
          const bar = { ...normOhlc(x), closed: false };
          if (x.timestamp) sock.noteLag(r - Date.parse(m.timestamp || x.timestamp));
          const tf = TF_OF[x.interval];
          for (const fn of candleL.get(`${x.symbol}|${tf}`) || []) fn(bar);
          void k;
        }
        break;
      }
      case 'status': case 'heartbeat': default: break;
    }
  });

  // Recovers trade ids strictly between lt and first over REST (by time window; retried after
  // `gapRetryMs` while REST catches up), or reports the hole as a gap. Resolves { ok, recovered, error }.
  async function fillGap(sym, lt, first) {
    st.gaps++;
    const want = first.id - lt.id - 1;
    const have = new Set(); let err = null;
    for (let attempt = 0; attempt <= gapRetryMs.length && have.size < want; attempt++) {
      if (attempt > 0) await new Promise((r) => setTimeout(r, gapRetryMs[attempt - 1]));
      if (!tradeL.has(sym)) return { ok: false, recovered: have.size, error: 'unsubscribed' };
      try {
        const r = await fetchTrades(sym, { from: lt.t, to: first.t + 1 });
        const missing = r.trades.filter((x) => x.id > lt.id && x.id < first.id && !have.has(x.id));
        // `recovered` tells live bar series the hole of a feed outage is being filled (candles.js LiveSeries).
        for (const x of missing) { have.add(x.id); x.recovered = true; }
        for (const l of tradeL.get(sym) || []) for (const tr of missing) l.onTrade(tr);
        err = null;
      } catch (e) { err = e; }
    }
    if (have.size >= want) return { ok: true, recovered: have.size };
    const why = err ? err.message : `recovered ${have.size} of ${want} after ${gapRetryMs.length} retries`;
    st.gapFailures++;
    log('warn', `[kr] trade gap ${sym} ids ${lt.id + 1}-${first.id - 1}: ${why}`);
    for (const l of tradeL.get(sym) || []) l.onGap && l.onGap({ from: lt.t, to: first.t, reason: `Kraken trade ids ${lt.id + 1}-${first.id - 1} missing (${why})` });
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
    const [a, quote] = sym.split('/');
    return { k: `kr:${sym}`, v: 'kr', s: sym, a, p: q.p, bid: q.bid, ask: q.ask, t: q.t, r: q.r, quote, src: 'Kraken ticker' };
  }

  // ---------------------------------------------------------------- REST
  async function loadMarkets() {
    const j = await http.getJson(`${REST}/0/public/AssetPairs`);
    if (!j || (j.error && j.error.length) || !j.result) throw new Error(`Kraken AssetPairs: ${j && j.error ? j.error.join(', ') : 'bad response'}`);
    const list = [];
    pairs.clear();
    for (const [restKey, p] of Object.entries(j.result)) {
      if (!p.wsname) continue;
      const sym = v2Sym(p.wsname);
      const [base, quote] = sym.split('/');
      pairs.set(sym, { rest: p.altname || restKey, restKey, pricePrec: p.pair_decimals, qtyPrec: p.lot_decimals, base, quote });
      list.push({ market: sym, base, quote, status: p.status === 'online' ? 'online' : 'offline' });
    }
    registry.setVenueMarkets('kr', list);
    return list.length;
  }
  const restPair = (sym) => { const p = pairs.get(sym); if (!p) throw new Error(`Kraken: unknown pair ${sym}`); return p.rest; };
  const firstResult = (j) => { if (j.error && j.error.length) throw new Error(`Kraken: ${j.error.join(', ')}`); const k = Object.keys(j.result).find((x) => x !== 'last'); return { rows: j.result[k] || [], last: j.result.last }; };

  async function fetchBars(sym, tf, { start, end }) {
    const iv = INTERVAL[tf];
    if (!iv) throw new Error(`Kraken: ${tf} not native`);
    const j = await http.getJson(`${REST}/0/public/OHLC?pair=${restPair(sym)}&interval=${iv}&since=${Math.floor(start / 1000) - 1}`);
    const { rows } = firstResult(j);
    // [time(s), open, high, low, close, vwap, volume, count]; only the most recent 720 bars exist.
    return rows.map((x) => ({ t: x[0] * 1000, o: Number(x[1]), h: Number(x[2]), l: Number(x[3]), c: Number(x[4]), v: Number(x[6]), n: x[7] }))
      .filter((b) => b.t >= start && b.t <= end).sort((a, b) => a.t - b.t);
  }
  // Trades in [from, to): Kraken pages forward from a nanosecond `since`. When the span holds more
  // trades than the page budget, the start moves later (from the measured trade density) so the block
  // still ends at `to` and stays contiguous with what we already hold.
  async function fetchTrades(sym, { from, to = clock.serverNow(), maxPages = 8 } = {}) {
    const get = async (since) => firstResult(await http.getJson(`${REST}/0/public/Trades?pair=${restPair(sym)}&since=${since}&count=1000`));
    const conv = (rows, r) => rows.map((x) => ({ k: `kr:${sym}`, v: 'kr', s: sym, a: sym.split('/')[0], p: Number(x[0]), q: Number(x[1]), side: x[3] === 'b' ? 'buy' : 'sell', t: Math.floor(x[2] * 1000), r, id: x[6] }));
    let start = from;
    for (let attempt = 0; ; attempt++) {
      const out = []; let since = (BigInt(Math.floor(start)) * 1000000n).toString(); let pages = 0; let reached = false; let restart = null;
      while (pages < maxPages) {
        const { rows, last } = await get(since);
        pages++;
        const list = conv(rows, clock.serverNow());
        out.push(...list);
        if (!list.length || list[list.length - 1].t >= to || rows.length < 1000) { reached = true; break; }
        since = last;
        if (attempt === 0 && pages === 1 && maxPages > 1) {
          // Density check after the first page: will the remaining pages reach `to`?
          const span = list[list.length - 1].t - list[0].t || 1;
          const need = Math.ceil((to - list[list.length - 1].t) / span);
          if (need > maxPages - 1) {
            const later = Math.max(from, to - Math.floor(span * (maxPages - 1) * 0.9));
            if (later > start) { restart = later; break; }
          }
        }
      }
      if (restart != null) { start = restart; continue; }
      const trades = out.filter((x) => x.t >= start && x.t < to);
      const coveredTo = reached ? to : (out.length ? out[out.length - 1].t : start);
      return { trades, from: start, to: coveredTo, pages };
    }
  }
  async function recentTrades(sym) { const now = clock.serverNow(); return (await fetchTrades(sym, { from: now - 60e3, to: now, maxPages: 1 })).trades; }

  // ---------------------------------------------------------------- subscriptions
  function subscribeTrades(sym, onTrade, { onSnapshot, onGap } = {}) {
    const l = { onTrade, onSnapshot, onGap };
    if (!tradeL.has(sym)) tradeL.set(sym, new Set());
    tradeL.get(sym).add(l);
    if (subs.add({ channel: 'trade', symbol: sym })) st.awaitSnap.add(sym);
    else if (onSnapshot) setImmediate(() => onSnapshot([]));
    return () => {
      const s = tradeL.get(sym);
      if (!s || !s.delete(l)) return;
      subs.remove({ channel: 'trade', symbol: sym });
      if (!s.size) { tradeL.delete(sym); delete st.lastTrade[sym]; st.awaitSnap.delete(sym); }
    };
  }
  function subscribeCandles(sym, tf, fn) {
    const iv = INTERVAL[tf];
    if (!iv) throw new Error(`Kraken WS ohlc ${tf} not available`);
    const k = `${sym}|${tf}`;
    if (!candleL.has(k)) candleL.set(k, new Set());
    candleL.get(k).add(fn);
    subs.add({ channel: 'ohlc', symbol: sym, interval: iv });
    return () => { const s = candleL.get(k); if (s && s.delete(fn)) { subs.remove({ channel: 'ohlc', symbol: sym, interval: iv }); if (!s.size) candleL.delete(k); } };
  }
  function watchBook(sym, fn) {
    if (!bookL.has(sym)) bookL.set(sym, new Set());
    bookL.get(sym).add(fn);
    subs.add({ channel: 'book', symbol: sym });
    return () => { const s = bookL.get(sym); if (s && s.delete(fn)) { if (subs.remove({ channel: 'book', symbol: sym })) delete st.books[sym]; if (!s.size) bookL.delete(sym); } };
  }
  const tickerSet = new Set();
  function watchQuotes(symbols) {
    const next = new Set([...(symbols || []).filter((s) => registry.venueMarket('kr', s)), 'USDT/USD', 'USDC/USD']);
    for (const s of tickerSet) if (!next.has(s)) { subs.remove({ channel: 'ticker', symbol: s }); tickerSet.delete(s); delete st.tick[s]; }
    for (const s of next) if (!tickerSet.has(s)) { subs.add({ channel: 'ticker', symbol: s }); tickerSet.add(s); }
    return [...tickerSet];
  }

  return Object.assign(ev, {
    id: 'kr', name: 'Kraken', sockets: [sock], socket: sock,
    caps: { restTfs: Object.keys(INTERVAL), wsTfs: Object.keys(INTERVAL), restMax: 720, tradeRest: true, contiguousIds: true, historyNote: 'Kraken serves only the most recent 720 bars per interval' },
    start: () => { watchQuotes([]); sock.start(); }, stop: () => sock.stop(), isLive: () => sock.state === 'live',
    markets: () => [...registry.venueMarkets.kr.values()], pairs,
    loadMarkets, fetchBars, history: fetchBars, fetchTrades, recentTrades, fillTrades, seedLastTrade,
    subscribeTrades, subscribeCandles, watchBook, watchQuotes,
    quote: quoteFor, quotes: () => [...tickerSet].map(quoteFor).filter(Boolean), state: st,
  });
}

module.exports = { createKraken, bookChecksum, crc32, KrakenBook, normTrade, normOhlc, v2Sym, INTERVAL };

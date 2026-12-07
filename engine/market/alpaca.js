'use strict';
// Alpaca market data for US stocks (REST client and stream-message parsing). Paper only: AXIOM never
// calls Alpaca's order endpoints.
//
// Free (Basic) plan facts that shape this module (docs.alpaca.markets, checked 2026-12-05):
// - Real-time data is the IEX exchange only (a small share of US volume); history since 2016.
//   Requests for the full-market SIP feed inside the latest 15 minutes are refused, so this module asks
//   for feed=iex everywhere unless the user sets the SIP plan.
// - 200 REST calls per minute; one WebSocket connection with at most 30 symbols.
// - Trades carry no aggressor side: every stock trade is "unknown side" (never guessed).
// - History is requested split- and dividend-adjusted (adjustment=all) so old prices are comparable.
const http = require('../net/http');

const DATA = 'https://data.alpaca.markets';
const PAPER = 'https://paper-api.alpaca.markets';
const STREAM = (feed) => `wss://stream.data.alpaca.markets/v2/${feed}`;
const TF = { '1m': '1Min', '3m': '3Min', '5m': '5Min', '15m': '15Min', '30m': '30Min', '1h': '1Hour', '4h': '4Hour', '1d': '1Day' };

const tsMs = (s) => {
  if (typeof s === 'number') return s;
  const t = Date.parse(String(s).replace(/(\.\d{3})\d+/, '$1'));
  return Number.isFinite(t) ? t : NaN;
};
/** Alpaca bar {t,o,h,l,c,v,n,vw} -> AXIOM bar {t,o,h,l,c,v,n,vw}; null if malformed. */
function toBar(b) {
  const t = tsMs(b && b.t), o = +b.o, h = +b.h, l = +b.l, c = +b.c, v = +b.v;
  if (!Number.isFinite(t) || !(o > 0) || !(c > 0) || !(h >= l) || !(v >= 0)) return null;
  return { t, o, h, l, c, v, n: b.n != null ? +b.n : null, vw: b.vw != null ? +b.vw : null };
}
/** Stream trade {T:'t',S,i,x,p,s,c,t,z} -> AXIOM trade. Side is null: Alpaca does not report it. */
function toTrade(m) {
  const t = tsMs(m.t), p = +m.p, q = +m.s;
  if (!Number.isFinite(t) || !(p > 0) || !(q > 0)) return null;
  return { t, p, q, side: null, id: m.i != null ? `${m.x || ''}${m.i}` : null, cond: Array.isArray(m.c) ? m.c : [] };
}
function toQuote(m) {
  const bid = +m.bp, ask = +m.ap;
  if (!(bid > 0) || !(ask > 0) || ask < bid) return null;
  return { t: tsMs(m.t), bid, ask, bidSz: +m.bs || 0, askSz: +m.as || 0 };
}

class AlpacaClient {
  /**
   * @param {object} o
   * @param {() => ({key?:string, secret?:string})} o.getKeys
   * @param {string} [o.feed]   'iex' (free) | 'sip' (paid plan)
   */
  constructor({ getKeys, feed = 'iex', request = http.request, now = Date.now } = {}) {
    Object.assign(this, { getKeys, feed, request, now });
  }
  configured() { const k = this.getKeys ? this.getKeys() || {} : {}; return !!(k.key && k.secret); }
  headers() {
    const k = this.getKeys ? this.getKeys() || {} : {};
    if (!k.key || !k.secret) throw new Error('No Alpaca keys. Add the key ID and secret in Settings › API keys (a free Alpaca account is enough).');
    return { 'APCA-API-KEY-ID': k.key, 'APCA-API-SECRET-KEY': k.secret };
  }
  async get(base, path, params = {}, o = {}) {
    const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== ''));
    try {
      // net/http.request resolves to { data, status, headers, ... }: the payload is .data.
      const res = await this.request({ url: `${base}${path}${q.toString() ? `?${q}` : ''}`, headers: this.headers(), timeoutMs: o.timeoutMs || 15000, retries: o.retries ?? 2 });
      if (!res || typeof res !== 'object' || !('data' in res)) throw new Error('unexpected reply from the HTTP helper');
      return res.data;
    } catch (e) {
      const st = e.status;
      if (st === 401) throw new Error('Alpaca refused the keys (HTTP 401). Check them in Settings › API keys.');
      if (st === 403) throw new Error(`Alpaca's plan does not cover this request (HTTP 403)${this.feed === 'sip' ? '; the full-market feed needs a paid plan' : ''}.`);
      if (st === 429) throw new Error('Alpaca rate limit (200 requests a minute on the free plan); retrying later.');
      throw e;
    }
  }

  /** Bars for several symbols over [start, end], following pages. Returns { SYM: [bar...] }. */
  async bars(symbols, { tf = '1m', start, end, limitPerCall = 10000, maxPages = 50 } = {}) {
    const out = Object.fromEntries(symbols.map((s) => [s, []]));
    let page = null, pages = 0;
    do {
      if (!TF[tf]) throw new Error(`Alpaca bars: no timeframe mapping for ${tf}`);
      const r = await this.get(DATA, '/v2/stocks/bars', { symbols: symbols.join(','), timeframe: TF[tf], start: start && new Date(start).toISOString(), end: end && new Date(end).toISOString(), limit: limitPerCall, adjustment: 'all', feed: this.feed, sort: 'asc', page_token: page });
      for (const [sym, arr] of Object.entries((r && r.bars) || {})) for (const b of arr || []) { const x = toBar(b); if (x) (out[sym] || (out[sym] = [])).push(x); }
      page = r && r.next_page_token;
      pages++;
    } while (page && pages < maxPages);
    return out;
  }

  /** Latest trade, quote, minute and daily bars per symbol. */
  async snapshots(symbols) {
    const r = await this.get(DATA, '/v2/stocks/snapshots', { symbols: symbols.join(','), feed: this.feed });
    const out = {};
    for (const [sym, s] of Object.entries(r || {})) {
      if (!s) continue;
      out[sym] = {
        trade: s.latestTrade ? toTrade(s.latestTrade) : null, quote: s.latestQuote ? toQuote(s.latestQuote) : null,
        minute: s.minuteBar ? toBar(s.minuteBar) : null, day: s.dailyBar ? toBar(s.dailyBar) : null, prevDay: s.prevDailyBar ? toBar(s.prevDailyBar) : null,
      };
    }
    return out;
  }

  /** Active, tradable US equities (paper trading API, read-only listing). */
  async assets() {
    const r = await this.get(PAPER, '/v2/assets', { status: 'active', asset_class: 'us_equity' }, { timeoutMs: 30000 });
    return (Array.isArray(r) ? r : []).filter((a) => a && a.tradable && a.symbol && !/[^A-Z.]/.test(a.symbol)).map((a) => ({
      id: a.id || null, status: a.status || null, tradable: !!a.tradable, symbol: a.symbol, name: a.name || a.symbol, exchange: a.exchange, shortable: !!a.shortable, easyToBorrow: a.borrow_status ? a.borrow_status === 'easy_to_borrow' : !!a.easy_to_borrow, fractionable: !!a.fractionable,
    }));
  }
}

/**
 * Alpaca screener (market-wide, computed by Alpaca, not by AXIOM): top movers and most active by volume.
 * Returns rows with Alpaca's own last_updated time. Errors propagate (the caller shows the reason).
 */
AlpacaClient.prototype.movers = async function movers(top = 20) {
  const r = await this.get(DATA, '/v1beta1/screener/stocks/movers', { top }) || {};
  const row = (x) => ({ sym: x.symbol, p: x.price != null ? +x.price : null, change: x.change != null ? +x.change : null, pct: x.percent_change != null ? +x.percent_change : null });
  return { gainers: (r.gainers || []).map(row), losers: (r.losers || []).map(row), t: r.last_updated ? tsMs(r.last_updated) : null, src: 'Alpaca screener /movers' };
};
AlpacaClient.prototype.mostActive = async function mostActive(top = 20) {
  const r = await this.get(DATA, '/v1beta1/screener/stocks/most-actives', { by: 'volume', top }) || {};
  return { rows: (r.most_actives || []).map((x) => ({ sym: x.symbol, volume: x.volume != null ? +x.volume : null, trades: x.trade_count != null ? +x.trade_count : null })), t: r.last_updated ? tsMs(r.last_updated) : null, src: 'Alpaca screener /most-actives (by volume)' };
};

/** Splits one stream frame (array of messages) into typed events. */
function parseStream(frame) {
  const arr = Array.isArray(frame) ? frame : [frame];
  const ev = [];
  for (const m of arr) {
    if (!m || typeof m !== 'object') continue;
    switch (m.T) {
      case 't': { const x = toTrade(m); if (x) ev.push({ type: 'trade', sym: m.S, ...x }); break; }
      case 'q': { const x = toQuote(m); if (x) ev.push({ type: 'quote', sym: m.S, ...x }); break; }
      case 'b': case 'u': { const x = toBar(m); if (x) ev.push({ type: m.T === 'b' ? 'bar' : 'barUpdate', sym: m.S, ...x }); break; }
      case 'x': ev.push({ type: 'cancel', sym: m.S, id: m.i != null ? `${m.x || ''}${m.i}` : null, t: tsMs(m.t) }); break;
      case 's': ev.push({ type: 'status', sym: m.S, code: m.sc, msg: m.sm, reason: m.rm, t: tsMs(m.t) }); break;
      case 'success': ev.push({ type: 'success', msg: m.msg }); break;
      case 'subscription': ev.push({ type: 'subscription', trades: m.trades || [], quotes: m.quotes || [], bars: m.bars || [] }); break;
      case 'error': ev.push({ type: 'error', code: m.code, msg: m.msg }); break;
      default: break;
    }
  }
  return ev;
}
const STREAM_ERRORS = { 402: 'Alpaca refused the keys', 405: 'more than 30 symbols (free plan limit)', 406: 'another program is already using this Alpaca stream connection (free plan allows one)', 409: "the Alpaca plan doesn't include this feed" };

module.exports = { AlpacaClient, parseStream, toBar, toTrade, toQuote, tsMs, STREAM, STREAM_ERRORS, TF, DATA, PAPER };

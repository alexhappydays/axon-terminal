'use strict';
// Stock desk: the Alpaca venue, a watchlist, live prices and the stock paper book.
//
// Automatic trading is OFF for stocks and cannot be switched on from here: the crypto strategies were
// built and tested on 24/7 perpetual futures, and none has been retested on stocks. The agents'
// market pickers only see Hyperliquid perps, and stock orders only come through this desk's own ticket.
const { createAlpaca, MAX_SYMBOLS } = require('../market/venues/alpaca');
const { StockPaper, SYM_RE } = require('./paper');
const uscal = require('../market/uscal');
const { SecurityMaster } = require('./secmaster');

// Context strip: labelled ETF proxies (index levels themselves are licensed data AXIOM does not have).
const PROXIES = [
  ['SPY', 'S&P 500 (ETF proxy)'], ['QQQ', 'Nasdaq-100 (ETF proxy)'], ['DIA', 'Dow 30 (ETF proxy)'], ['IWM', 'Russell 2000 (ETF proxy)'],
  ['TLT', '20y+ Treasuries (ETF proxy)'], ['GLD', 'Gold (ETF proxy)'], ['USO', 'Crude oil (ETF proxy)'], ['UUP', 'US dollar (ETF proxy)'],
];

const DEFAULT_WATCH = ['SPY', 'QQQ', 'IWM', 'AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'META', 'TSLA'];

class StockDesk {
  constructor({ store, hub, getKeys, killed = () => false, log = () => {}, audit = () => {}, now = Date.now, venue = null, snapshotMs = 15000, edgar = null } = {}) {
    Object.assign(this, { store, hub, getKeys, log, audit, now, snapshotMs, edgar });
    this.secmaster = new SecurityMaster({ store, now });
    this.context = { rows: [], t: null, error: null };
    this.screener = { movers: null, active: null, error: null, t: null };
    this.venue = venue || createAlpaca({ registry: hub.registry, getKeys, log, now });
    hub.venues.us = this.venue;   // charts and the candle service find stocks under 'us:SYMBOL'
    this.cfg = store.load('stocks', null) || { watchlist: DEFAULT_WATCH.slice() };
    this.snap = {};
    this.err = null;
    this.listing = { ok: false, error: null, t: null };
    this.book = new StockPaper({ store, now, killed, price: (s) => this.price(s), asset: (s) => this.assetInfo(s) });
    this.timers = [];
  }

  configured() { return this.venue.configured(); }
  assetInfo(sym) { const r = this.hub.registry.venueMarket('us', sym); return r ? { shortable: !!r.shortable, easyToBorrow: !!r.easyToBorrow, name: r.name } : null; }
  /** Symbols that need prices: watchlist, positions and open orders (capped by the free-plan stream limit). */
  symbols() {
    const v = this.book.view();
    return [...new Set([...v.positions.map((p) => p.sym), ...v.orders.map((o) => o.sym), ...this.cfg.watchlist])].slice(0, MAX_SYMBOLS);
  }
  price(sym) {
    const s = this.snap[sym], q = this.venue.quote(sym);
    if (!s && !q) return null;
    const live = q && (!s || q.t >= (s.t || 0));
    return live ? { p: q.p, bid: q.bid, ask: q.ask, t: q.t } : { p: s.p, bid: s.bid, ask: s.ask, t: s.t };
  }

  start() {
    if (this.timers.length) return;
    this.timers.push(setInterval(() => this.pollSnapshots().catch(() => {}), this.snapshotMs));
    this.timers.push(setInterval(() => this.pollContext().catch(() => {}), 60000));
    this.timers.push(setInterval(() => this.pollScreener().catch(() => {}), 5 * 60000));
    this.timers.push(setInterval(() => { try { this.book.work(); } catch (e) { this.log('warn', `[stocks] matching: ${e.message}`); } }, 2000));
    for (const t of this.timers) if (t.unref) t.unref();
    this.connect();
  }
  stop() { for (const t of this.timers) clearInterval(t); this.timers = []; this.venue.stop(); }
  /** (Re)connects after keys change. */
  connect() {
    if (!this.configured()) { this.venue.stop(); return; }
    this.venue.restart();
    this.venue.watchQuotes(this.symbols());
    this.loadListing();
    this.pollSnapshots().catch(() => {});
    this.pollContext().catch(() => {});
    this.pollScreener().catch(() => {});
  }
  async loadListing() {
    try { const n = await this.venue.loadMarkets(); this.listing = { ok: true, count: n, error: null, t: this.now() }; this.log('info', `[stocks] ${n} US stocks listed`); }
    catch (e) { this.listing = { ok: false, error: e.message, t: this.now() }; this.log('warn', `[stocks] stock list failed: ${e.message}`); return; }
    try {
      const r = this.secmaster.ingestAlpaca(this.venue.lastAssets || []);
      if (r.renamed || r.reused || r.inactive) this.log('info', `[secmaster] ${r.total} instruments: ${r.added} new, ${r.renamed} renamed, ${r.reused} tickers reassigned, ${r.inactive} inactive`);
      if (this.edgar && this.edgar.configured()) {
        const map = await this.edgar.tickers();
        const plain = {};
        for (const [k, v] of Object.entries(map || {})) plain[k.replace('-', '.')] = v;
        this.secmaster.ingestSec(plain);
      }
      this.secmaster.save();
    } catch (e) { this.log('warn', `[secmaster] ${e.message}`); }
  }
  /** Benchmark ETF proxies (one REST call a minute). */
  async pollContext() {
    if (!this.configured()) return;
    try {
      const r = await this.venue.snapshots(PROXIES.map(([s]) => s));
      this.context = {
        rows: PROXIES.map(([sym, label]) => {
          const s = r[sym] || {};
          const p = s.trade ? s.trade.p : null, prev = s.prevDay ? s.prevDay.c : null;
          return { sym, label, p, t: s.trade ? s.trade.t : null, prevClose: prev, change: p != null && prev ? (p / prev - 1) * 100 : null };
        }), t: this.now(), error: null, src: 'Alpaca snapshots, IEX feed: last IEX trade vs previous daily close',
      };
    } catch (e) { this.context = { ...this.context, error: e.message }; }
  }
  /** Market-wide movers and most active, as computed by Alpaca's screener. */
  async pollScreener() {
    if (!this.configured()) return;
    const [m, a] = await Promise.allSettled([this.venue.movers(20), this.venue.mostActive(20)]);
    this.screener = {
      movers: m.status === 'fulfilled' ? m.value : null, active: a.status === 'fulfilled' ? a.value : null, t: this.now(),
      error: [m, a].filter((x) => x.status === 'rejected').map((x) => x.reason && x.reason.message).join('; ') || null,
    };
  }
  async pollSnapshots() {
    if (!this.configured()) return;
    const syms = this.symbols();
    if (!syms.length) return;
    try {
      const r = await this.venue.snapshots(syms);
      for (const [sym, s] of Object.entries(r)) {
        const tr = s.trade, q = s.quote;
        if (!tr && !q) continue;
        this.snap[sym] = { p: tr ? tr.p : (q.bid + q.ask) / 2, t: tr ? tr.t : q.t, bid: q ? q.bid : null, ask: q ? q.ask : null, quoteT: q ? q.t : null, prevClose: s.prevDay ? s.prevDay.c : null, day: s.day || null, at: this.now() };
      }
      this.err = null;
      this.book.work();
    } catch (e) { this.err = e.message; }
  }

  setWatchlist(list) {
    const clean = [...new Set((list || []).map((s) => String(s).trim().toUpperCase()).filter((s) => SYM_RE.test(s)))];
    if (clean.length > MAX_SYMBOLS) throw new Error(`at most ${MAX_SYMBOLS} stocks (Alpaca free-plan stream limit)`);
    this.cfg.watchlist = clean;
    this.store.save('stocks', this.cfg);
    this.venue.watchQuotes(this.symbols());
    this.pollSnapshots().catch(() => {});
    return clean;
  }

  /** Instrument search across the security master; also says when the same ticker is a crypto market. */
  search(q) {
    const rows = this.secmaster.search(q, 20);
    const s = String(q || '').trim().toUpperCase();
    const crypto = this.hub.registry && typeof this.hub.registry.isPerp === 'function' && this.hub.registry.isPerp(s) ? [{ key: `hl:${s}`, assetClass: 'CRYPTO', venue: 'hl', symbol: s, note: 'Hyperliquid perpetual: a different instrument with the same ticker' }] : [];
    return { q: s, equities: rows, crypto, listed: this.secmaster.status().total };
  }
  providers() {
    const v = this.venue.status();
    const e = this.edgar ? this.edgar.status() : { configured: false };
    const health = {
      alpaca: !v.configured ? { state: 'off', detail: 'No Alpaca keys' } : v.error ? { state: 'error', detail: v.error } : v.live ? { state: 'live', detail: `stream authenticated; ${v.symbols}/${v.maxSymbols} symbols; ${v.listed} listed` } : { state: 'connecting', detail: 'stream not authenticated yet' },
      'sec-edgar': !e.configured ? { state: 'off', detail: 'Add your SEC contact in Settings › API keys to enable EDGAR' } : e.lastError ? { state: 'error', detail: e.lastError } : { state: e.lastOkAt ? 'live' : 'idle', detail: e.lastOkAt ? `last reply ${new Date(e.lastOkAt).toISOString()}; ${e.requests} requests` : 'configured; no request yet' },
    };
    return { ...require('../market/providers').registry(health), secmaster: this.secmaster.status() };
  }
  async company(kind, sym) {
    if (!this.edgar) throw new Error('SEC EDGAR is not available in this build');
    const s = String(sym || '').toUpperCase();
    const ins = this.secmaster.get(s);
    const fn = { profile: 'profile', filings: 'filings', financials: 'financials' }[kind];
    if (!fn) throw new Error(`unknown company request ${kind}`);
    const data = await this.edgar[fn](s, ...(kind === 'filings' ? [arguments[2] || {}] : []));
    return { sym: s, instrument: ins ? { id: ins.id, name: ins.name, exchange: ins.exchange, assetType: ins.assetType, typeSource: ins.typeSource, cik: ins.cik || null } : null, data };
  }

  order(o) {
    const r = this.book.place(o);
    this.audit('stock-order', { ok: r.ok, sym: String(o.sym || '').toUpperCase(), side: o.side, qty: o.qty, type: o.type, reason: r.reason || null, id: r.order ? r.order.id : null });
    if (r.ok) this.venue.watchQuotes(this.symbols());
    return r;
  }
  cancel(id) { const r = this.book.cancel(id); this.audit('stock-cancel', { id, ok: r.ok }); return r; }
  close(sym) { const r = this.book.close(sym); this.audit('stock-close', { sym, ok: r.ok, reason: r.reason || null }); return r; }

  status() {
    const t = this.now();
    const rows = this.cfg.watchlist.map((sym) => {
      const p = this.price(sym), s = this.snap[sym], a = this.assetInfo(sym);
      return { sym, name: a ? a.name : null, p: p ? p.p : null, bid: p ? p.bid : null, ask: p ? p.ask : null, t: p ? p.t : null, prevClose: s ? s.prevClose : null, change: p && s && s.prevClose ? (p.p / s.prevClose - 1) * 100 : null, shortable: a ? a.shortable : null, easyToBorrow: a ? a.easyToBorrow : null };
    });
    return {
      configured: this.configured(), venue: this.venue.status(), listing: this.listing, error: this.err,
      session: uscal.status(t), nextSession: uscal.nextSession(t), watchlist: rows, book: this.book.view(),
      auto: { enabled: false, reason: 'This ticket is manual. Automatic stock trading runs in STOCK BOT (command SWING): two paper swing books with their own capital.' },
      limits: { maxSymbols: MAX_SYMBOLS }, context: this.context, screener: this.screener, secmaster: this.secmaster.status(),
    };
  }
}

module.exports = { StockDesk, DEFAULT_WATCH, PROXIES };

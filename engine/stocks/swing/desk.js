'use strict';
// STOCK SWING desk: two long-only paper books (CORE: large caps and ETFs; SMALL: smaller names), each
// with its own capital and limits. Daily bars, decisions once a day after the close, orders at the
// next open. Paper only: there is no live order path in this module (Trading 212 is read-only).
//
// Daily cycle (New York time):
//   16:20+  scan: top up daily bars (SIP, >15 min old), read the market regime, then for each book
//           1) exits for held positions (market sell for the open; trailing stops raised)
//           2) entries ranked by score, gated by risk.js, sized by risk.js; market buys for the open
//              (or proposals you approve, in APPROVE mode)
//   09:30   orders fill at the first prices after the open (gaps paid in full)
//   all day resting stop orders protect every position; prices from the IEX feed every 20 s
//
// Safety rules (see CLAUDE.md): one sell path per position (a stop that fills cancels the pending
// exit and vice versa; the paper book also refuses any sell larger than the shares held), entries
// that missed the open are cancelled rather than chased, and a scan never runs twice at once.
const path = require('path');
const { AlpacaClient } = require('../../market/alpaca');
const uscal = require('../../market/uscal');
const { StockPaper } = require('../paper');
const { Trading212 } = require('../t212');
const { BarCache } = require('./bars');
const S = require('./strategy');
const R = require('./risk');

const BOOKS = ['core', 'small'];
const ALWAYS = [...new Set(['SPY', 'IWM', ...S.CORE_ETFS])];
const EXCHANGES = new Set(['NYSE', 'NASDAQ', 'ARCA', 'AMEX', 'BATS', 'NYSEARCA']);
const NAME_SKIP = /\b(warrant|warrants|right|rights|unit|units|preferred|depositary|notes?|debenture|acquisition corp)\b/i;
const MAX_DECISIONS = 300;

function defaultConfig() {
  return {
    paused: false, mode: 'auto',               // 'auto' places paper orders; 'approve' waits for you
    t212Env: 'demo', t212Filter: true,         // only trade what Trading 212 lists (when connected)
    books: { core: { enabled: true, ...R.BOOK_RISK.core }, small: { enabled: true, ...R.BOOK_RISK.small } },
  };
}

/** Last New York session whose close has passed (date 'YYYY-MM-DD'). */
function lastCompletedSession(t) {
  let probe = t;
  for (let i = 0; i < 15; i++, probe -= 86400e3) {
    const d = uscal.nyParts(probe).date, s = uscal.session(d);
    if (s.open && t >= s.closeMs) return s;
  }
  return null;
}
const nyDate = (t) => uscal.nyParts(t).date;

class SwingDesk {
  /**
   * store; dataDir; getAlpacaKeys(); getT212Keys() -> {key, secret}; killed(); emit(type, data);
   * audit(what, data); log(level, msg). Injectable for tests: sip, iex (AlpacaClient-like), t212, now.
   */
  constructor({ store, dataDir = null, getAlpacaKeys = () => ({}), getT212Keys = () => ({}), killed = () => false, emit = () => {}, audit = () => {}, log = () => {}, now = Date.now, sip = null, iex = null, t212 = null, intervals = {} } = {}) {
    Object.assign(this, { store, dataDir, killed, emit, audit, log, now });
    this.sip = sip || new AlpacaClient({ getKeys: getAlpacaKeys, feed: 'sip', now });
    this.iex = iex || new AlpacaClient({ getKeys: getAlpacaKeys, feed: 'iex', now });
    const saved = store.load('swing', null);
    this.cfg = this.mergeCfg(defaultConfig(), saved || {});
    this.t212 = t212 || new Trading212({ getKeys: () => ({ ...getT212Keys(), env: this.cfg.t212Env }), now });
    this.cache = new BarCache({ client: this.sip, file: dataDir ? path.join(dataDir, 'stocks', 'swing-bars.json') : null, now, log });
    this.st = store.load('swing-state', null) || {};
    this.st.meta = this.st.meta || { core: {}, small: {} };
    this.st.pendingMeta = this.st.pendingMeta || {};      // sym -> { book, atr, signalT, score }
    this.st.peaks = this.st.peaks || {};
    this.st.newToday = this.st.newToday || {};
    this.st.trades = this.st.trades || [];
    this.st.decisions = Array.isArray(this.st.decisions) ? this.st.decisions.filter((d) => d && typeof d.t === 'number').slice(-MAX_DECISIONS) : [];
    this.st.proposals = Array.isArray(this.st.proposals) ? this.st.proposals : [];
    this.st.lastScan = this.st.lastScan || null;
    this.books = {};
    for (const b of BOOKS) this.books[b] = this.makeBook(b);
    this.snap = {};
    this.scanning = null;        // { startedAt, phase, done, total } while a scan runs
    this.t212Info = { summary: null, positions: null, error: null, at: null };
    this.regime = { core: null, small: null };
    this.timers = [];
    this.iv = { tickMs: 20000, ...intervals };
    this.dirty = false;
  }

  mergeCfg(base, c) {
    const o = { ...base, books: { core: { ...base.books.core }, small: { ...base.books.small } } };
    if (typeof c.paused === 'boolean') o.paused = c.paused;
    if (c.mode === 'auto' || c.mode === 'approve') o.mode = c.mode;
    if (c.t212Env === 'demo' || c.t212Env === 'live') o.t212Env = c.t212Env;
    if (typeof c.t212Filter === 'boolean') o.t212Filter = c.t212Filter;
    for (const b of BOOKS) {
      const src = (c.books && c.books[b]) || {};
      o.books[b] = { ...R.clampBook(b, { ...o.books[b], ...src }), enabled: typeof src.enabled === 'boolean' ? src.enabled : o.books[b].enabled };
    }
    return o;
  }
  makeBook(b) {
    const r = this.cfg.books[b];
    return new StockPaper({
      store: this.store, file: `swing-${b}`, now: this.now, killed: this.killed, price: (s) => this.price(s), asset: () => null,
      cfg: { startCash: r.capital, slipBps: r.slipBps, fxBps: r.fxBps, maxPositionPct: r.maxPosPct + 2, dailyLossPct: 100, longOnly: true },
    });
  }
  save() { this.store.save('swing-state', this.st); }
  saveCfg() { this.store.save('swing', this.cfg); }
  decide(entry) {
    this.st.decisions.push({ t: this.now(), ...entry });
    if (this.st.decisions.length > MAX_DECISIONS) this.st.decisions.splice(0, this.st.decisions.length - MAX_DECISIONS);
    this.dirty = true;
  }
  push() {
    if (this.pushPending) return;
    this.pushPending = true;
    const t = setTimeout(() => { this.pushPending = false; try { this.emit('swing', this.status()); } catch (e) { this.log('warn', `[swing] push: ${e.message}`); } }, 300);
    if (t.unref) t.unref();
  }

  /* -------------------------------------------------------------- prices */
  price(sym) {
    const s = this.snap[sym];
    if (s) return { p: s.p, bid: s.bid, ask: s.ask, t: s.t };
    // No live print yet (restart while closed): mark at the last daily close. It can never fill an
    // order: fills need a price printed after an open, and a daily bar is stamped at midnight New York.
    const t = this.cache.lastT(sym);
    if (t == null) return null;
    const r = this.cache.rows[sym];
    return { p: r[r.length - 1][4], bid: null, ask: null, t };
  }
  liveSymbols() {
    const set = new Set();
    for (const b of BOOKS) { const v = this.books[b].s; for (const s of Object.keys(v.positions)) set.add(s); for (const o of v.orders) if (o.status === 'open') set.add(o.sym); }
    return [...set];
  }
  async pollPrices() {
    const syms = this.liveSymbols();
    if (!syms.length || !this.sip.configured()) return;
    for (let i = 0; i < syms.length; i += 100) {
      const r = await this.iex.snapshots(syms.slice(i, i + 100));
      for (const [sym, s] of Object.entries(r)) {
        const tr = s.trade, q = s.quote;
        if (!tr && !q) continue;
        // A quote with a fresh trade is the mark; an old trade with a newer quote marks at the mid.
        const useQuote = q && (!tr || q.t > tr.t + 60e3);
        this.snap[sym] = { p: useQuote ? (q.bid + q.ask) / 2 : tr.p, t: useQuote ? q.t : tr.t, bid: q ? q.bid : null, ask: q ? q.ask : null, prevClose: s.prevDay ? s.prevDay.c : null };
      }
    }
  }

  /* -------------------------------------------------------------- lifecycle */
  start() {
    if (this.timers.length) return;
    const tick = () => this.tick().catch((e) => this.log('warn', `[swing] tick: ${e.message}`));
    this.timers.push(setInterval(tick, this.iv.tickMs));
    for (const t of this.timers) if (t.unref) t.unref();
    setTimeout(tick, 3000).unref?.();
  }
  stop() { for (const t of this.timers) clearInterval(t); this.timers = []; if (this.dirty) this.save(); }

  async tick() {
    if (this.ticking) return;                  // a slow price poll must not overlap the next tick
    this.ticking = true;
    try { await this.tickOnce(); } finally { this.ticking = false; }
  }
  async tickOnce() {
    const now = this.now();
    const st = uscal.status(now);
    // Prices every tick while the market is open; every 5 minutes otherwise (last trade for marks).
    if (st.state === 'open' || st.state === 'pre' || !this.lastPollAt || now - this.lastPollAt > 5 * 60e3) {
      this.lastPollAt = now;
      try { await this.pollPrices(); this.priceErr = null; } catch (e) { this.priceErr = e.message; }
    }
    for (const b of BOOKS) { try { this.books[b].work(); } catch (e) { this.log('warn', `[swing] ${b} matching: ${e.message}`); } }
    this.reconcile();
    this.expireMissed(st);
    // Daily scan after the close (once per completed session).
    const last = lastCompletedSession(now);
    if (last && (!this.st.lastScan || this.st.lastScan.session !== last.date) && now >= last.closeMs + 20 * 60e3 && st.state !== 'open' && !this.scanning && !(this.st.lastScanError && now - this.st.lastScanError.at < 10 * 60e3) && this.sip.configured()) {
      this.scan({ placeOrders: true }).catch((e) => this.log('warn', `[swing] scan: ${e.message}`));
    }
    if (this.t212.configured() && (!this.t212Info.at || now - this.t212Info.at > 5 * 60e3)) this.refreshT212().catch(() => {});
    if (this.dirty) { this.save(); this.dirty = false; }
    this.push();
  }

  /** Buys that did not fill within 30 minutes of the open are cancelled: the signal was for the open price. */
  expireMissed(st) {
    if (st.state !== 'open') return;
    const sess = uscal.session(nyDate(this.now()));
    if (this.now() < sess.openMs + 30 * 60e3) return;
    for (const b of BOOKS) for (const o of this.books[b].s.orders) {
      if (o.status !== 'open' || o.side !== 'buy' || o.by !== 'SWING') continue;
      this.books[b].cancel(o.id);
      delete this.st.pendingMeta[o.sym];
      this.decide({ book: b, sym: o.sym, kind: 'cancel', text: 'entry did not fill within 30 minutes of the open; not chased' });
    }
    // Proposals not approved before the open lapse.
    if (this.st.proposals.length) {
      for (const p of this.st.proposals) this.decide({ book: p.book, sym: p.sym, kind: 'lapsed', text: 'proposal not approved before the open' });
      this.st.proposals = [];
    }
  }

  /**
   * Keeps exactly one exit path per position and records closed trades.
   * - a sell order for a symbol with no position (a stop or exit already filled) is cancelled
   * - a newly filled entry gets its protective stop from the signal's ATR
   * - a position with neither a stop nor a pending exit gets its stop back (self-heal)
   * - a position that disappeared is booked as a closed trade
   */
  reconcile() {
    for (const b of BOOKS) {
      const bk = this.books[b], s = bk.s, meta = this.st.meta[b];
      for (const o of s.orders) if (o.status === 'open' && o.side === 'sell' && !s.positions[o.sym]) bk.cancel(o.id);
      for (const [sym, pos] of Object.entries(s.positions)) {
        if (pos.qty <= 0) continue;
        if (!meta[sym]) {
          const pm = this.st.pendingMeta[sym];
          const atr = pm && pm.book === b ? pm.atr : null;
          const k = b === 'core' ? S.CORE_DEFAULTS : S.SMALL_DEFAULTS;
          const stop = atr ? Math.max(0.01, +(pos.avg - k.stopAtr * atr).toFixed(2)) : +(pos.avg * 0.9).toFixed(2);
          meta[sym] = { stop, atr, highClose: pos.avg, entrySession: pos.openedSession, entryAt: pos.openedAt, entryPx: pos.avg, qty: pos.qty, cost: this.fillCost(bk, sym, 'buy'), score: pm ? pm.score : null };
          delete this.st.pendingMeta[sym];
          this.decide({ book: b, sym, kind: 'filled', text: `bought ${pos.qty} @ ${pos.avg.toFixed(2)}; stop ${stop.toFixed(2)}` });
          this.emit('alert', { kind: 'trade', title: `Swing ${b} entry: ${sym}`, body: `${pos.qty} @ $${pos.avg.toFixed(2)} (paper) · stop $${stop.toFixed(2)}` });
          this.dirty = true;
        }
        const m = meta[sym];
        const sells = s.orders.filter((o) => o.status === 'open' && o.side === 'sell' && o.sym === sym);
        if (!sells.length && m.stop > 0) {
          const r = bk.place({ sym, side: 'sell', qty: pos.qty, type: 'stop', stopPx: m.stop, tif: 'gtc', by: 'SWING' });
          if (!r.ok) this.log('warn', `[swing] ${b} ${sym}: could not place stop: ${r.reason}`);
        }
      }
      for (const sym of Object.keys(meta)) {
        if (s.positions[sym]) continue;
        const m = meta[sym];
        const proceeds = this.fillProceeds(bk, sym, m.entryAt);
        const pnl = proceeds != null && m.cost != null ? proceeds - m.cost : null;
        const tr = { book: b, sym, entryAt: m.entryAt, exitAt: this.now(), entryPx: m.entryPx, qty: m.qty, cost: m.cost, proceeds, pnl, ret: pnl != null && m.cost ? pnl / m.cost : null, reason: m.exitReason || 'stop' };
        this.st.trades.push(tr);
        if (this.st.trades.length > 1000) this.st.trades.splice(0, this.st.trades.length - 1000);
        delete meta[sym];
        this.decide({ book: b, sym, kind: 'closed', text: `${tr.reason}; ${pnl != null ? `${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)} (${(tr.ret * 100).toFixed(1)}%)` : 'P&L unknown'}` });
        this.emit('alert', { kind: 'trade', title: `Swing ${b} exit: ${sym}`, body: `${tr.reason} · ${pnl != null ? `${pnl >= 0 ? '+' : ''}$${pnl.toFixed(2)}` : ''} (paper)` });
        this.dirty = true;
      }
    }
  }
  fillCost(bk, sym) {
    const f = bk.s.fills.filter((x) => x.sym === sym && x.side === 'buy').slice(-1)[0];
    return f ? f.qty * f.px + (f.fees || 0) : null;
  }
  fillProceeds(bk, sym, since) {
    const fs = bk.s.fills.filter((x) => x.sym === sym && x.side === 'sell' && x.t >= (since || 0));
    if (!fs.length) return null;
    return fs.reduce((s, f) => s + f.qty * f.px - (f.fees || 0), 0);
  }

  /* -------------------------------------------------------------- scan */
  async universe() {
    const assets = await this.sip.assets();
    let list = assets.filter((a) => EXCHANGES.has(String(a.exchange || '').toUpperCase()) && /^[A-Z]{1,5}$/.test(a.symbol) && !NAME_SKIP.test(a.name || '')).map((a) => a.symbol);
    if (this.cfg.t212Filter && this.t212.configured()) {
      try { const set = await this.t212.usSymbols(); if (set.size > 500) list = list.filter((s) => set.has(s)); } catch (e) { this.log('warn', `[swing] Trading 212 instrument list: ${e.message}`); }
    }
    return list;
  }

  /**
   * Runs the daily decision cycle. placeOrders=false gives a preview (used for a manual scan while the
   * market is open: orders placed mid-session would fill at a price the strategy never tested).
   */
  async scan({ placeOrders = true, force = false } = {}) {
    if (this.scanning) return { ok: false, reason: 'a scan is already running' };
    const now = this.now();
    const st = uscal.status(now);
    if (st.state === 'open') placeOrders = false;   // pre-market is fine: orders still wait for the open
    const last = lastCompletedSession(now);
    this.scanning = { startedAt: now, phase: 'bars', done: 0, total: 0 };
    this.push();
    try {
      const prog = (d, t) => { this.scanning.done = d; this.scanning.total = t; if (d % 500 === 0) this.push(); };
      if (this.cache.needsFull() || force) { this.scanning.phase = 'full history (first run or weekly refresh)'; await this.cache.refreshAll(await this.universe(), { always: ALWAYS, onProgress: prog }); }
      else { this.scanning.phase = 'daily update'; await this.cache.update({ onProgress: prog }); }
      this.scanning.phase = 'signals';
      const spyBars = this.cache.bars('SPY'), iwmBars = this.cache.bars('IWM');
      const lastBarDate = spyBars && spyBars.length ? nyDate(spyBars[spyBars.length - 1].t) : null;
      const dataFresh = !!(last && lastBarDate === last.date);
      const spy = spyBars ? S.prepare(spyBars) : null, iwm = iwmBars ? S.prepare(iwmBars) : null;
      const tLast = spyBars && spyBars.length ? spyBars[spyBars.length - 1].t : now;
      this.lastCloseMs = last ? last.closeMs : null;
      this.regime = { core: S.regimeAt(spy, tLast), small: S.regimeAt(iwm, tLast) };
      let t212Listed = null;
      if (this.cfg.t212Filter && this.t212.configured()) { try { t212Listed = await this.t212.usSymbols(); } catch { t212Listed = null; } }
      const summary = { session: last ? last.date : null, at: now, lastBar: lastBarDate, dataFresh, placed: placeOrders, symbols: this.cache.symbols().length, books: {} };
      const heldBy = Object.fromEntries(BOOKS.map((b) => [b, new Set(Object.keys(this.books[b].s.positions))]));
      for (const b of BOOKS) summary.books[b] = this.scanBook(b, { placeOrders, dataFresh, t212Listed, heldBy, tLast });
      if (placeOrders) { this.st.lastScan = summary; this.st.preview = null; } else this.st.preview = summary;
      this.dirty = true;
      this.save();
      this.audit('swing-scan', { session: summary.session, placed: placeOrders, entries: BOOKS.map((b) => summary.books[b].entries.length), exits: BOOKS.map((b) => summary.books[b].exits.length) });
      return { ok: true, summary };
    } catch (e) {
      this.st.lastScanError = { at: now, error: e.message };
      throw e;
    } finally { this.scanning = null; this.push(); }
  }

  scanBook(b, { placeOrders, dataFresh, t212Listed, heldBy, tLast }) {
    const bk = this.books[b], r = this.cfg.books[b], meta = this.st.meta[b];
    const out = { exits: [], entries: [], proposals: [], candidates: [], scanned: 0, regime: this.regime[b] };
    // 1) exits on held positions
    for (const [sym, pos] of Object.entries(bk.s.positions)) {
      const bars = this.cache.bars(sym);
      const m = meta[sym];
      if (!bars || !m) continue;
      const P = S.prepare(bars), i = bars.length - 1;
      const entryIdx = Math.max(0, bars.findIndex((x) => nyDate(x.t) >= m.entrySession));
      const x = S.exitCheck(b, P, i, { entryPx: m.entryPx, entryIdx, stop: m.stop, highClose: m.highClose }, {});
      if (x.highClose != null) m.highClose = x.highClose;
      const stopMoved = x.stop != null && x.stop > m.stop + 0.005;
      if (x.stop != null) m.stop = +x.stop.toFixed(2);
      if (x.exit) {
        m.exitReason = x.reason;
        out.exits.push({ sym, reason: x.reason });
        this.decide({ book: b, sym, kind: 'exit', text: `${x.reason}${placeOrders ? ': selling at the next open' : ' (preview)'}` });
        if (placeOrders) {
          for (const o of bk.s.orders) if (o.status === 'open' && o.sym === sym && o.side === 'sell') bk.cancel(o.id);
          const res = bk.place({ sym, side: 'sell', qty: pos.qty, type: 'market', tif: 'day', by: 'SWING' });
          if (!res.ok) this.log('warn', `[swing] ${b} exit ${sym}: ${res.reason}`);
        }
      } else if (stopMoved && placeOrders) {
        for (const o of bk.s.orders) if (o.status === 'open' && o.sym === sym && o.side === 'sell' && o.type === 'stop') bk.cancel(o.id);
        bk.place({ sym, side: 'sell', qty: pos.qty, type: 'stop', stopPx: m.stop, tif: 'gtc', by: 'SWING' });
        this.decide({ book: b, sym, kind: 'stop', text: `trailing stop raised to ${m.stop.toFixed(2)}` });
      }
    }
    // 2) entries
    const reg = this.regime[b];
    const cands = [];
    for (const sym of this.cache.symbols()) {
      if (b === 'small' && S.CORE_ETFS.includes(sym)) continue;
      const bars = this.cache.bars(sym);
      if (!bars || bars.length < 210) continue;
      if (bars[bars.length - 1].t !== tLast) continue;       // stale or halted: no bar for the last session
      out.scanned++;
      const P = S.prepare(bars), i = bars.length - 1;
      const e = b === 'core' ? S.coreEntry(P, i, reg, {}, { isEtf: S.CORE_ETFS.includes(sym) }) : S.smallEntry(P, i, reg, {});
      if (e.pass) cands.push({ sym, score: e.score, f: e.f, P, i });
    }
    cands.sort((x, y) => y.score - x.score);
    const today = nyDate(this.now());
    const nt = this.st.newToday[b] && this.st.newToday[b].date === today ? this.st.newToday[b] : (this.st.newToday[b] = { date: today, n: 0 });
    const v = bk.view();
    if (!this.st.peaks[b] || v.equity > this.st.peaks[b]) this.st.peaks[b] = v.equity;
    let open = Object.keys(bk.s.positions).length + bk.s.orders.filter((o) => o.status === 'open' && o.side === 'buy').length;
    let freeCash = bk.freeCash() - bk.s.orders.filter((o) => o.status === 'open' && o.side === 'buy').reduce((s, o) => s + o.qty * (this.cache.bars(o.sym) || [{ c: 0 }]).slice(-1)[0].c, 0);
    const pendingSyms = new Set([...bk.s.orders.filter((o) => o.status === 'open' && o.side === 'buy').map((o) => o.sym), ...this.st.proposals.filter((p) => p.book === b).map((p) => p.sym)]);
    const other = BOOKS.find((x) => x !== b);
    for (const c of cands) {
      const entry = c.f.close;
      const stop = S.initialStop(b, c.P, c.i, entry, {});
      const shares = R.sharesFor({ equity: v.equity, freeCash, entry, stop }, r);
      const ctx = {
        killed: this.killed(), paused: this.cfg.paused, enabled: r.enabled, regimeKnown: !!reg, dataFresh, held: heldBy[b], pending: pendingSyms, otherBookHeld: heldBy[other],
        open, newToday: nt.n, equity: v.equity, freeCash, peakEquity: this.st.peaks[b], dayPnl: v.dayPnl, dayStartEquity: v.equity - v.dayPnl, t212Listed,
      };
      const g = R.evaluateEntry({ sym: c.sym, pass: true, f: c.f }, { shares }, ctx, r);
      const row = { sym: c.sym, score: +c.score.toFixed(2), close: entry, stop: stop ? +stop.toFixed(2) : null, shares, approved: g.approved, reasons: g.reasons, f: summarizeF(c.f) };
      if (out.candidates.length < 25) out.candidates.push(row);
      if (!g.approved) continue;
      const pm = { book: b, atr: c.P.atr14[c.i], signalT: c.P.bars[c.i].t, score: row.score };
      // The paper book needs a mark to accept an order. The signal close serves until live prices arrive;
      // it cannot fill anything, because fills need a price printed after the next open.
      if (!this.snap[c.sym]) this.snap[c.sym] = { p: entry, t: this.lastCloseMs || c.P.bars[c.i].t, bid: null, ask: null, seeded: true };
      if (!placeOrders) { out.entries.push(row); continue; }
      if (this.cfg.mode === 'approve') {
        const id = require('crypto').randomUUID();
        this.st.proposals.push({ id, book: b, sym: c.sym, shares, close: entry, stop: row.stop, score: row.score, createdAt: this.now(), pm });
        out.proposals.push(row);
        this.decide({ book: b, sym: c.sym, kind: 'proposal', text: `${shares} sh near $${entry.toFixed(2)}, stop ${row.stop}: approve before the open` });
        this.emit('alert', { kind: 'trade', title: `Swing ${b} proposal: ${c.sym}`, body: `${shares} shares · approve in STOCK BOT before the open (paper)` });
      } else {
        const res = this.books[b].place({ sym: c.sym, side: 'buy', qty: shares, type: 'market', tif: 'day', by: 'SWING' });
        if (!res.ok) { row.reasons = [res.reason]; this.decide({ book: b, sym: c.sym, kind: 'blocked', text: res.reason }); continue; }
        this.st.pendingMeta[c.sym] = pm;
        out.entries.push(row);
        this.decide({ book: b, sym: c.sym, kind: 'entry', text: `buy ${shares} at the open (signal close $${entry.toFixed(2)}, stop ~${row.stop})` });
      }
      pendingSyms.add(c.sym); open++; nt.n++; freeCash -= shares * entry;
    }
    if (!cands.length) this.decide({ book: b, sym: null, kind: 'scan', text: `no setups among ${out.scanned} symbols${reg ? (reg.up ? '' : ` (regime: ${b === 'core' ? 'SPY' : 'IWM'} below its 200-day average)`) : ''}` });
    return out;
  }

  /** Approve or reject an overnight proposal (APPROVE mode). Only the user may decide. */
  approve(id, yes, by) {
    if (by !== 'user') return { ok: false, reason: 'only you can approve entries' };
    const i = this.st.proposals.findIndex((p) => p.id === id);
    if (i < 0) return { ok: false, reason: 'proposal not found (it may have lapsed at the open)' };
    const p = this.st.proposals.splice(i, 1)[0];
    this.dirty = true;
    if (!yes) { this.decide({ book: p.book, sym: p.sym, kind: 'rejected', text: 'you rejected it' }); this.push(); return { ok: true }; }
    if (this.killed()) return { ok: false, reason: 'kill switch is tripped' };
    if (this.books[p.book].s.positions[p.sym]) return { ok: false, reason: 'already holding it' };
    if (!this.snap[p.sym]) this.snap[p.sym] = { p: p.close, t: p.createdAt, bid: null, ask: null, seeded: true };
    const res = this.books[p.book].place({ sym: p.sym, side: 'buy', qty: p.shares, type: 'market', tif: 'day', by: 'SWING' });
    if (!res.ok) return res;
    this.st.pendingMeta[p.sym] = p.pm;
    this.decide({ book: p.book, sym: p.sym, kind: 'entry', text: `approved: buy ${p.shares} at the open` });
    this.push();
    return { ok: true };
  }

  /** Closes every position of a book (market sells; they wait for the open when closed). */
  flatten(book, by) {
    if (by !== 'user') return { ok: false, reason: 'only you can flatten' };
    const bk = this.books[book];
    if (!bk) return { ok: false, reason: 'unknown book' };
    let n = 0;
    for (const o of bk.s.orders) if (o.status === 'open') bk.cancel(o.id);
    for (const [sym, pos] of Object.entries(bk.s.positions)) {
      if (pos.qty <= 0) continue;
      const m = this.st.meta[book][sym]; if (m) m.exitReason = 'flattened by you';
      const r = bk.place({ sym, side: 'sell', qty: pos.qty, type: 'market', tif: 'day', by: 'USER' });
      if (r.ok) n++;
    }
    for (const [s, pm] of Object.entries(this.st.pendingMeta)) if (pm.book === book) delete this.st.pendingMeta[s];
    this.st.proposals = this.st.proposals.filter((p) => p.book !== book);
    this.decide({ book, sym: null, kind: 'flatten', text: `you flattened the book: ${n} sell order(s)` });
    this.save();
    this.push();
    return { ok: true, orders: n };
  }
  /** Resets a book to its configured capital (destructive: positions and history of that book go). */
  reset(book, by) {
    if (by !== 'user') return { ok: false, reason: 'only you can reset a book' };
    if (!this.books[book]) return { ok: false, reason: 'unknown book' };
    this.books[book].reset(this.cfg.books[book].capital);
    this.st.meta[book] = {};
    this.st.peaks[book] = this.cfg.books[book].capital;
    for (const [s, pm] of Object.entries(this.st.pendingMeta)) if (pm.book === book) delete this.st.pendingMeta[s];
    this.st.trades = this.st.trades.filter((t) => t.book !== book);
    this.decide({ book, sym: null, kind: 'reset', text: `book reset to $${this.cfg.books[book].capital.toLocaleString('en-US')}` });
    this.save();
    this.push();
    return { ok: true };
  }

  configure(c, by) {
    if (by !== 'user') return { ok: false, reason: 'only you can change the swing desk settings' };
    const before = JSON.stringify(this.cfg);
    this.cfg = this.mergeCfg(this.cfg, c || {});
    for (const b of BOOKS) {
      const r = this.cfg.books[b], bc = this.books[b].cfg;
      Object.assign(bc, { slipBps: r.slipBps, fxBps: r.fxBps, maxPositionPct: r.maxPosPct + 2 });
    }
    if (c && c.t212Env) { this.t212.cache = {}; this.t212Info = { summary: null, positions: null, error: null, at: null }; }
    this.saveCfg();
    if (before !== JSON.stringify(this.cfg)) this.decide({ book: null, sym: null, kind: 'config', text: 'settings changed' });
    this.push();
    return { ok: true, cfg: this.cfg };
  }
  async refreshT212() {
    try {
      const summary = await this.t212.summary();
      const positions = await this.t212.positions();
      this.t212Info = { summary, positions, error: null, at: this.now() };
    } catch (e) { this.t212Info = { ...this.t212Info, error: e.message, at: this.now() }; }
    this.push();
    return this.t212Info;
  }
  onSecretChanged() { this.t212.cache = {}; this.t212Info = { summary: null, positions: null, error: null, at: null }; if (this.t212.configured()) this.refreshT212().catch(() => {}); }

  performance(b) {
    const tr = this.st.trades.filter((t) => t.book === b && t.pnl != null);
    const w = tr.filter((t) => t.pnl > 0), l = tr.filter((t) => t.pnl <= 0);
    const gw = w.reduce((s, t) => s + t.pnl, 0), gl = -l.reduce((s, t) => s + t.pnl, 0);
    return { trades: tr.length, wins: w.length, winRate: tr.length ? w.length / tr.length : null, pf: gl > 0 ? gw / gl : (gw > 0 ? null : null), net: gw - gl, avgRet: tr.length ? tr.reduce((s, t) => s + (t.ret || 0), 0) / tr.length : null };
  }

  status() {
    const now = this.now();
    const books = {};
    for (const b of BOOKS) {
      const v = this.books[b].view();
      const meta = this.st.meta[b];
      books[b] = {
        cfg: this.cfg.books[b], equity: v.equity, cash: v.cash, startCash: v.startCash, dayPnl: v.dayPnl, peak: this.st.peaks[b] || v.startCash,
        positions: v.positions.map((p) => ({ ...p, stop: meta[p.sym] ? meta[p.sym].stop : null, entrySession: meta[p.sym] ? meta[p.sym].entrySession : null, exitPending: !!(meta[p.sym] && meta[p.sym].exitReason) })),
        orders: v.orders, perf: this.performance(b), trades: this.st.trades.filter((t) => t.book === b).slice(-30).reverse(),
      };
    }
    const last = lastCompletedSession(now);
    const sess = uscal.status(now);
    return {
      mode: 'paper', strategy: S.STRATEGY, cfg: this.cfg, paused: this.cfg.paused, killed: this.killed(), configured: this.sip.configured(),
      session: sess, lastCompleted: last ? last.date : null, nextScanAfter: this.nextScanAt(now),
      scanning: this.scanning, lastScan: this.st.lastScan, preview: this.st.preview || null, lastScanError: this.st.lastScanError || null,
      data: { ...this.cache.meta, source: 'Alpaca daily bars, all US exchanges (SIP), adjusted; free plan, >15 min old', priceSource: 'IEX feed (free plan) for fills and marks', priceError: this.priceErr || null },
      regime: this.regime.core || this.regime.small ? this.regime : (this.st.lastScan && this.st.lastScan.books ? { core: this.st.lastScan.books.core.regime || null, small: this.st.lastScan.books.small.regime || null } : this.regime), books, proposals: this.st.proposals.map(({ pm, ...p }) => p), decisions: this.st.decisions.slice(-120).reverse(),
      t212: { ...this.t212.status(), ...this.t212Info },
      research: require('./research'),
    };
  }
  nextScanAt(now) {
    const last = lastCompletedSession(now);
    if (last && (!this.st.lastScan || this.st.lastScan.session !== last.date)) return Math.max(now, last.closeMs + 20 * 60e3);
    const n = uscal.nextSession(now);
    if (!n) return null;
    const s = uscal.session(n.date || n);
    return s && s.closeMs ? s.closeMs + 20 * 60e3 : null;
  }
}

function summarizeF(f) {
  const o = {};
  for (const [k, v] of Object.entries(f || {})) if (Number.isFinite(v)) o[k] = Math.abs(v) >= 1000 ? Math.round(v) : +v.toFixed(3);
  return o;
}

module.exports = { SwingDesk, defaultConfig, lastCompletedSession, BOOKS, ALWAYS };

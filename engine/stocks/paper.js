'use strict';
// Paper trading for US stocks. Separate from the crypto perp books: shares, not contracts; no leverage
// tiers, funding or liquidation; fills only while the market is open.
//
// Rules (shown in the app):
// - Orders fill only in the regular session (09:30–16:00 New York, 13:00 on early-close days). An order
//   placed while the market is closed waits; a market order then fills at the first price after the
//   open, so overnight gaps are paid in full. A stop that the open gaps through fills at that open
//   price, not at the stop.
// - Market buys fill at the ask, sells at the bid (last trade when no fresh quote), plus slippage.
//   Limits fill when the price reaches the limit, at the limit or better. DAY orders expire at the close.
// - Long positions are paid in cash (no margin). Shorts need a stock Alpaca marks shortable and
//   easy-to-borrow, 150% of the short's value set aside (Reg T), and pay a borrow fee daily.
// - Costs: commission 0 (Alpaca is commission-free); on sells, the SEC fee and FINRA TAF. The fee rates
//   and borrow rate are settings: regulators change them, so they are labelled as estimates.
// - Pattern day trading: under $25,000, a 4th day trade inside 5 sessions is allowed here but flagged,
//   because a live margin account would be restricted.
// - The global kill switch and the stock limits (position size, daily loss) block new opening orders;
//   closing and cancelling always work.
const uscal = require('../market/uscal');

const DEFAULTS = {
  startCash: 10000, slipBps: 5, quoteFreshMs: 60e3, maxPositionPct: 25, dailyLossPct: 3,
  secFeePerMillion: 27.8, tafPerShare: 0.000166, tafMax: 8.3, borrowPctYr: 0.3, pdtEquity: 25000,
  fxBps: 0,          // broker FX fee per side (Trading 212: 0.15% on a GBP account buying USD shares)
  longOnly: false,   // swing books: a sell may never exceed the shares held (no accidental shorts)
};
const round2 = (x) => Math.round(x * 100) / 100;
const SYM_RE = /^[A-Z]{1,5}(\.[A-Z])?$/;

class StockPaper {
  /**
   * @param {object} o
   * @param {object} o.store      { load(name, def), save(name, data) }
   * @param {string} [o.file]
   * @param {() => number} [o.now]
   * @param {(sym) => object|null} o.price   { p, bid, ask, t } latest market data for a symbol
   * @param {(sym) => object|null} [o.asset] { shortable, easyToBorrow }
   * @param {() => boolean} [o.killed]
   * @param {object} [o.cfg]
   */
  constructor({ store, file = 'paper-stocks', now = Date.now, price, asset = () => null, killed = () => false, cfg = {}, cal = uscal } = {}) {
    Object.assign(this, { store, file, now, price, asset, killed, cal });
    this.cfg = { ...DEFAULTS, ...cfg };
    this.s = store.load(file, null) || this.fresh(this.cfg.startCash);
    this.s.positions = this.s.positions || {}; this.s.orders = this.s.orders || []; this.s.fills = this.s.fills || []; this.s.dayTrades = this.s.dayTrades || [];
  }
  fresh(cash) { return { cash, startCash: cash, positions: {}, orders: [], fills: [], dayTrades: [], seq: 0, borrowPaidTo: null, dayStart: null, createdAt: this.now() }; }
  save() { this.store.save(this.file, this.s); }
  reset(cash = this.cfg.startCash) { this.s = this.fresh(cash); this.save(); }

  mark(sym) {
    const q = this.price(sym);
    if (!q) return null;
    const fresh = q.t && this.now() - q.t <= this.cfg.quoteFreshMs;
    return { p: q.p, bid: fresh && q.bid > 0 ? q.bid : null, ask: fresh && q.ask > 0 ? q.ask : null, t: q.t };
  }
  equity() {
    let eq = this.s.cash;
    for (const [sym, pos] of Object.entries(this.s.positions)) { const m = this.mark(sym); eq += pos.qty * (m ? m.p : pos.avg); }
    return eq;
  }
  /** Cash that is not set aside for shorts (150% of each short's current value). */
  freeCash() {
    let held = 0;
    for (const [sym, pos] of Object.entries(this.s.positions)) if (pos.qty < 0) { const m = this.mark(sym); held += 1.5 * -pos.qty * (m ? m.p : pos.avg); }
    return this.s.cash - held;
  }

  /** Places an order. Returns { ok, order?, reason?, warnings[] }. */
  place({ sym, side, qty, type = 'market', limitPx = null, stopPx = null, tif = 'day', by = 'USER' } = {}) {
    sym = String(sym || '').toUpperCase();
    const warnings = [];
    const fail = (reason) => ({ ok: false, reason, warnings });
    if (!SYM_RE.test(sym)) return fail(`"${sym}" is not a US stock symbol`);
    if (side !== 'buy' && side !== 'sell') return fail('side must be buy or sell');
    qty = Math.floor(Number(qty));
    if (!(qty >= 1)) return fail('quantity must be at least 1 whole share');
    if (!['market', 'limit', 'stop'].includes(type)) return fail('type must be market, limit or stop');
    if (type === 'limit' && !(limitPx > 0)) return fail('a limit order needs a limit price');
    if (type === 'stop' && !(stopPx > 0)) return fail('a stop order needs a stop price');
    if (tif !== 'day' && tif !== 'gtc') return fail('time in force must be day or gtc');
    const m = this.mark(sym);
    if (!m) return fail(`no price for ${sym} yet; add it to the stock watchlist first`);
    const pos = this.s.positions[sym];
    const have = pos ? pos.qty : 0;
    const signed = side === 'buy' ? qty : -qty;
    const after = have + signed;
    // Opening = the position grows, or flips to the other side. Going to exactly zero is a close.
    const opening = Math.abs(after) > Math.abs(have) || (have !== 0 && after !== 0 && Math.sign(after) !== Math.sign(have));
    if (opening) {
      if (this.killed()) return fail('the kill switch is on: only closing orders are accepted');
      const lim = this.limits();
      if (lim.dailyStop) return fail(`daily loss limit reached (${this.cfg.dailyLossPct}% of equity): only closing orders until tomorrow`);
      const px = type === 'limit' ? limitPx : m.p;
      const newQty = have + signed;
      const eq = this.equity();
      if (Math.abs(newQty) * px > (this.cfg.maxPositionPct / 100) * eq + 1e-6) return fail(`${sym} would be ${round2(Math.abs(newQty) * px / eq * 100)}% of equity; the limit is ${this.cfg.maxPositionPct}%`);
      if (newQty > 0 && side === 'buy' && qty * px > this.freeCash() + 1e-6) return fail(`not enough free cash: need ${round2(qty * px)}, have ${round2(this.freeCash())} (long stock is paid in cash; no margin)`);
      if (newQty < 0) {
        const a = this.asset(sym);
        if (!a || !a.shortable) return fail(`${sym} cannot be shorted (not marked shortable)`);
        if (!a.easyToBorrow) return fail(`${sym} is hard to borrow; shorting it is not simulated`);
        if (1.5 * qty * px > this.freeCash() + 1e-6) return fail(`a short needs 150% of its value set aside: need ${round2(1.5 * qty * px)}, free ${round2(this.freeCash())}`);
      }
    }
    if (this.wouldDayTrade(sym, side) && this.equity() < this.cfg.pdtEquity && this.dayTradesIn5() >= 3) warnings.push(`This is a 4th day trade in 5 sessions with equity under $${this.cfg.pdtEquity.toLocaleString('en-US')}: allowed in paper, but a live margin account would be flagged as a pattern day trader and restricted.`);
    const st = this.cal.status(this.now());
    if (st.state !== 'open') warnings.push(`The market is ${st.reason || st.state}; the order waits for the open${st.nextOpenMs ? ` (${new Date(st.nextOpenMs).toISOString().slice(0, 16)}Z)` : ''}${type === 'market' ? ' and fills at the first price then, gap included' : ''}.`);
    const o = { id: `S${++this.s.seq}`, sym, side, qty, type, limitPx: type === 'limit' ? +limitPx : null, stopPx: type === 'stop' ? +stopPx : null, tif, by, status: 'open', createdAt: this.now(), session: st.state === 'open' ? this.cal.nyParts(this.now()).date : null };
    this.s.orders.push(o);
    this.work();
    this.save();
    return { ok: true, order: { ...o }, warnings };
  }
  cancel(id) {
    const o = this.s.orders.find((x) => x.id === id && x.status === 'open');
    if (!o) return { ok: false, reason: 'no open order with that id' };
    o.status = 'cancelled'; o.closedAt = this.now();
    this.save();
    return { ok: true };
  }
  /** Closes a whole position with a market order. */
  close(sym) {
    const pos = this.s.positions[sym];
    if (!pos) return { ok: false, reason: `no ${sym} position` };
    return this.place({ sym, side: pos.qty > 0 ? 'sell' : 'buy', qty: Math.abs(pos.qty), type: 'market', tif: 'day' });
  }

  wouldDayTrade(sym, side) {
    const pos = this.s.positions[sym];
    if (!pos) return false;
    const today = this.cal.nyParts(this.now()).date;
    return pos.openedSession === today && ((pos.qty > 0 && side === 'sell') || (pos.qty < 0 && side === 'buy'));
  }
  dayTradesIn5() {
    const sessions = []; let t = this.now();
    for (let i = 0; i < 14 && sessions.length < 5; i++, t -= 86400e3) { const d = this.cal.nyParts(t).date; if (this.cal.session(d).open && !sessions.includes(d)) sessions.push(d); }
    return this.s.dayTrades.filter((d) => sessions.includes(d)).length;
  }
  limits() {
    const eq = this.equity();
    const dayStart = this.s.dayStart && this.s.dayStart.date === this.cal.nyParts(this.now()).date ? this.s.dayStart.equity : eq;
    const pnl = eq - dayStart;
    return { equity: eq, dayStartEquity: dayStart, dayPnl: pnl, dailyStop: pnl <= -(this.cfg.dailyLossPct / 100) * dayStart };
  }

  /** Runs the matching: called on every price update and on a timer. */
  work() {
    const now = this.now();
    const st = this.cal.status(now);
    const today = this.cal.nyParts(now).date;
    if (!this.s.dayStart || this.s.dayStart.date !== today) { this.s.dayStart = { date: today, equity: this.equity() }; }
    this.accrueBorrow();
    let changed = false;
    for (const o of this.s.orders) {
      if (o.status !== 'open') continue;
      // DAY orders placed in a session expire at its close; placed while closed, at the next close.
      if (o.tif === 'day' && o.session && o.session !== today) { o.status = 'expired'; o.closedAt = now; changed = true; continue; }
      if (o.tif === 'day' && o.session && st.state !== 'open' && now >= this.cal.session(o.session).closeMs) { o.status = 'expired'; o.closedAt = now; changed = true; continue; }
      if (st.state !== 'open') continue;
      if (!o.session) o.session = today;
      const m = this.mark(o.sym);
      // Only prices printed after the open count: a quote from before the open is not tradable.
      if (!m || !m.t || m.t < this.cal.session(today).openMs) continue;
      const px = this.fillPrice(o, m);
      if (px == null) continue;
      changed = this.fill(o, px) || changed;
    }
    if (changed) this.save();
    return changed;
  }
  fillPrice(o, m) {
    const slip = this.cfg.slipBps / 1e4;
    const buy = o.side === 'buy';
    const market = buy ? (m.ask || m.p) * (1 + slip) : (m.bid || m.p) * (1 - slip);
    if (o.type === 'market') return market;
    if (o.type === 'limit') {
      const touch = buy ? (m.ask || m.p) : (m.bid || m.p);
      if (buy ? touch <= o.limitPx : touch >= o.limitPx) return buy ? Math.min(o.limitPx, touch) : Math.max(o.limitPx, touch);
      return null;
    }
    // Stop: triggers when the last trade reaches it; then fills like a market order (gaps included).
    if (buy ? m.p >= o.stopPx : m.p <= o.stopPx) return market;
    return null;
  }
  fill(o, px) {
    const now = this.now();
    const signed = o.side === 'buy' ? o.qty : -o.qty;
    const pos = this.s.positions[o.sym] || { qty: 0, avg: 0, openedAt: now, openedSession: this.cal.nyParts(now).date, realized: 0 };
    // Re-check cash at fill time for buys (prices move between placing and filling).
    if (o.side === 'buy' && pos.qty >= 0 && o.qty * px > this.freeCash() + 1e-6) { o.status = 'rejected'; o.reason = 'not enough free cash at fill time'; o.closedAt = now; return true; }
    if (this.cfg.longOnly && o.side === 'sell' && o.qty > pos.qty) { o.status = 'rejected'; o.reason = `sell of ${o.qty} exceeds the ${pos.qty} shares held (long-only book)`; o.closedAt = now; return true; }
    const notional = o.qty * px;
    const fx = round2(notional * (this.cfg.fxBps || 0) / 1e4);
    const fees = fx + (o.side === 'sell' ? round2(notional * this.cfg.secFeePerMillion / 1e6 + Math.min(this.cfg.tafMax, o.qty * this.cfg.tafPerShare)) : 0);
    let realized = 0;
    const closing = pos.qty !== 0 && Math.sign(signed) !== Math.sign(pos.qty);
    if (closing) {
      const closed = Math.min(Math.abs(signed), Math.abs(pos.qty));
      realized = closed * (px - pos.avg) * Math.sign(pos.qty);
      if (pos.openedSession === this.cal.nyParts(now).date) this.s.dayTrades.push(pos.openedSession);
    }
    const newQty = pos.qty + signed;
    if (newQty === 0) delete this.s.positions[o.sym];
    else {
      if (!closing || Math.sign(newQty) !== Math.sign(pos.qty)) {
        // Adding to a position (or flipping through zero): new average for the open part.
        const keep = closing ? 0 : pos.qty;
        pos.avg = closing ? px : (keep * pos.avg + signed * px) / newQty;
        if (closing) { pos.openedAt = now; pos.openedSession = this.cal.nyParts(now).date; }
      }
      pos.qty = newQty; pos.realized = (pos.realized || 0) + realized;
      this.s.positions[o.sym] = pos;
    }
    this.s.cash += -signed * px - fees;
    o.status = 'filled'; o.fillPx = px; o.fees = fees; o.filledAt = now; o.realized = realized;
    this.s.fills.push({ id: o.id, sym: o.sym, side: o.side, qty: o.qty, px, fees, realized, t: now, by: o.by });
    if (this.s.fills.length > 2000) this.s.fills.splice(0, this.s.fills.length - 2000);
    if (this.s.orders.length > 500) this.s.orders = this.s.orders.filter((x) => x.status === 'open').concat(this.s.orders.filter((x) => x.status !== 'open').slice(-300));
    return true;
  }
  /** Borrow fee on shorts, charged once per calendar day on the short's value. */
  accrueBorrow() {
    const day = new Date(this.now()).toISOString().slice(0, 10);
    if (this.s.borrowPaidTo === day) return;
    const days = this.s.borrowPaidTo ? Math.max(0, Math.round((Date.parse(day) - Date.parse(this.s.borrowPaidTo)) / 86400e3)) : 0;
    if (days > 0) for (const [sym, pos] of Object.entries(this.s.positions)) {
      if (pos.qty >= 0) continue;
      const m = this.mark(sym);
      const fee = round2(-pos.qty * (m ? m.p : pos.avg) * (this.cfg.borrowPctYr / 100) * days / 360);
      this.s.cash -= fee; pos.borrowFees = round2((pos.borrowFees || 0) + fee);
    }
    this.s.borrowPaidTo = day;
  }

  view() {
    const positions = Object.entries(this.s.positions).map(([sym, p]) => {
      const m = this.mark(sym);
      const px = m ? m.p : null;
      return { sym, qty: p.qty, avg: p.avg, px, value: px != null ? p.qty * px : null, unrealized: px != null ? (px - p.avg) * p.qty : null, realized: p.realized || 0, borrowFees: p.borrowFees || 0, openedAt: p.openedAt, priceAt: m ? m.t : null };
    });
    const lim = this.limits();
    return {
      cash: this.s.cash, freeCash: this.freeCash(), equity: lim.equity, startCash: this.s.startCash, dayPnl: lim.dayPnl, dailyStop: lim.dailyStop,
      positions, orders: this.s.orders.filter((o) => o.status === 'open'), recent: this.s.orders.filter((o) => o.status !== 'open').slice(-30).reverse(),
      fills: this.s.fills.slice(-50).reverse(), dayTrades5: this.dayTradesIn5(), session: this.cal.status(this.now()), cfg: this.cfg,
    };
  }
}

module.exports = { StockPaper, DEFAULTS, SYM_RE };

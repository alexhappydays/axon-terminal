// Order manager (audit H1, TRD-11, TRD-13, TRD-15).
// Owns every order: client order ids (duplicates rejected), a per-instrument state machine
//   new -> working -> partially_filled -> filled | cancelled | rejected | expired
// and the ExecutionVenue interface:
//   { id, env, available() -> { ok, blockers }, place(order, quote) -> { ok, status, fill?, reason? },
//     cancel(order) -> { ok }, cancelAll() -> [orders], work(mids, now, cfg) -> events }
// PaperVenue wraps the Paper ledger (its cost model and fill rules are shared with backtests);
// LiveVenue is present but refuses everything with the exact blockers (no live adapter in this build).
const EventEmitter = require('events');
const clock = require('./net/clock');
const { TAKER, MAKER, SLIP, tickSize } = require('./paper');

const STATES = ['new', 'working', 'partially_filled', 'filled', 'cancelled', 'rejected', 'expired'];
const TERMINAL = new Set(['filled', 'cancelled', 'rejected', 'expired']);
const NEXT = {
  new: ['working', 'filled', 'rejected', 'cancelled'],
  working: ['partially_filled', 'filled', 'cancelled', 'expired', 'rejected'],
  partially_filled: ['partially_filled', 'filled', 'cancelled', 'expired'],
  filled: [], cancelled: [], rejected: [], expired: [],
};
const LIVE_BLOCKERS = [
  'no live exchange adapter is implemented in this build',
  'no exchange API credentials are configured',
  'no strategy has been validated through paper trading for live use',
  'explicit user authorization for live trading has not been given',
];

class OrderManager extends EventEmitter {
  constructor({ audit = null, now = clock.serverNow, keepTerminal = 1000 } = {}) {
    super();
    this.audit = audit; this.now = now; this.keepTerminal = keepTerminal;
    this.byId = new Map();      // cid -> order (working and recent terminal)
    this.seen = new Set();      // every client order id ever accepted or rejected this session (and restored)
    this.terminal = [];         // recent terminal orders, newest last
  }

  has(cid) { return this.seen.has(cid); }
  get(cid) { return this.byId.get(cid) || null; }

  // spec: { cid, intentId, strategyId, book, env, venue, asset, side, type: 'limit'|'market', px, sizeUsd, margin, lev, stopPx, targetPx, expiresAt, decisionMid, meta }
  create(spec) {
    if (!spec || !spec.cid) return { ok: false, reason: 'client order id required' };
    if (this.seen.has(spec.cid)) return { ok: false, reason: `duplicate client order id ${spec.cid}` };
    this.seen.add(spec.cid);
    const t = this.now();
    const o = {
      cid: spec.cid, intentId: spec.intentId || spec.cid, strategyId: spec.strategyId, book: spec.book, env: spec.env || 'paper', venue: spec.venue || 'paper',
      asset: spec.asset, side: spec.side, type: spec.type, px: spec.px ?? null, sizeUsd: spec.sizeUsd, margin: spec.margin, lev: spec.lev,
      stopPx: spec.stopPx ?? null, targetPx: spec.targetPx ?? null, expiresAt: spec.expiresAt ?? null, decisionMid: spec.decisionMid ?? null, tick: spec.tick ?? null,
      entrySlipBps: Number.isFinite(spec.entrySlipBps) ? spec.entrySlipBps : null,
      state: 'new', createdAt: t, updatedAt: t, fills: [], filledUsd: 0, avgPx: null, reason: '', history: [{ state: 'new', t }], meta: spec.meta || {},
    };
    this.byId.set(o.cid, o);
    return { ok: true, order: o };
  }

  // Validated transition; illegal transitions throw (they are bugs, caught by the stage guard).
  transition(o, to, reason = '', extra = {}) {
    if (!STATES.includes(to)) throw new Error(`unknown order state ${to}`);
    if (!NEXT[o.state].includes(to)) throw new Error(`illegal order transition ${o.state} -> ${to} for ${o.cid}`);
    const t = this.now();
    o.state = to; o.updatedAt = t; if (reason) o.reason = reason;
    o.history.push({ state: to, t, reason: reason || undefined });
    Object.assign(o, extra);
    if (TERMINAL.has(to)) {
      this.terminal.push(o);
      if (this.terminal.length > this.keepTerminal) { const old = this.terminal.shift(); if (this.byId.get(old.cid) === old) this.byId.delete(old.cid); }
    }
    if (this.audit) {
      const type = to === 'filled' || to === 'partially_filled' ? 'fill' : to === 'cancelled' || to === 'expired' ? 'cancel' : 'order';
      this.audit.write(type, { orderId: o.cid, intentId: o.intentId, strategyId: o.strategyId, asset: o.asset, side: o.side, state: to, reason, orderType: o.type, px: o.px, ...this.auditExtra(o, to, extra) });
    }
    this.emit('order', o);
    return o;
  }

  auditExtra(o, to, extra) {
    if (to !== 'filled' && to !== 'partially_filled') return { sizeUsd: o.sizeUsd, margin: o.margin, lev: o.lev, stopPx: o.stopPx, targetPx: o.targetPx, expiresAt: o.expiresAt };
    const f = o.fills[o.fills.length - 1] || {};
    return { fillPx: f.px, fillUsd: f.usd, fee: f.fee, liquidity: f.liquidity, decisionMid: o.decisionMid, slippageBps: f.slippageBps, latencyMs: f.latencyMs, timeToFillMs: f.timeToFillMs, fillModel: f.fillModel, positionId: extra.positionId };
  }

  addFill(o, fill) {
    o.fills.push(fill);
    o.filledUsd += fill.usd;
    const q = o.fills.reduce((a, f) => a + f.usd / f.px, 0);
    o.avgPx = q ? o.filledUsd / q : null;
  }

  working(filter = {}) {
    const out = [];
    for (const o of this.byId.values()) {
      if (TERMINAL.has(o.state)) continue;
      if (filter.book && o.book !== filter.book) continue;
      if (filter.asset && o.asset !== filter.asset) continue;
      out.push(o);
    }
    return out;
  }

  list({ state, book, asset, limit = 200 } = {}) {
    const all = [...this.byId.values()].filter((o) => (!state || o.state === state) && (!book || o.book === book) && (!asset || o.asset === asset));
    return all.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  }

  // Rebuilds working orders from the ledgers after a restart and remembers every known client id.
  restore(books, { auditIds = [] } = {}) {
    let n = 0;
    for (const [bookId, b] of Object.entries(books)) {
      for (const o of b.s.orders || []) {
        if (!o.cid) continue;
        this.seen.add(o.cid);
        if (this.byId.has(o.cid)) continue;
        const t = o.t || this.now();
        this.byId.set(o.cid, {
          cid: o.cid, intentId: o.intentId || o.cid, strategyId: o.strategyId || bookId, book: bookId, env: 'paper', venue: 'paper', asset: o.coin, side: o.side, type: 'limit',
          px: o.limit, sizeUsd: o.margin * o.lev, margin: o.margin, lev: o.lev, stopPx: o.stopPx ?? null, targetPx: o.tpPx ?? null, expiresAt: o.expires, decisionMid: o.decisionMid ?? null,
          state: 'working', createdAt: t, updatedAt: t, fills: [], filledUsd: 0, avgPx: null, reason: 'restored from ledger', history: [{ state: 'working', t, reason: 'restored from ledger' }], meta: o.meta || {},
        });
        n++;
      }
      for (const p of Object.values(b.s.positions || {})) if (p.cid) this.seen.add(p.cid);
      for (const t of b.s.trades || []) if (t.cid) this.seen.add(t.cid);
    }
    for (const id of auditIds) this.seen.add(id);
    return n;
  }
}

// ------------------------------------------------------------------ venues
class PaperVenue {
  // book: Paper; slip: market slippage fraction (default the ledger's SLIP)
  constructor({ book, id = 'paper', slip = SLIP } = {}) {
    this.book = book; this.id = id; this.env = 'paper'; this.slip = slip;
    this.fees = { maker: MAKER, taker: TAKER };
  }

  available() { return { ok: true, blockers: [] }; }

  // order: managed order; quote: { mid, now }. Market: fills now at mid +/- slippage (taker), where
  // the slippage is the larger of the flat floor and the risk engine's order-book walk for this
  // size (order.entrySlipBps), so a buy never fills below the touch.
  // Limit: a marketable limit (long at/above mid, short at/below) fills now as taker at the better of
  // the limit and that price; otherwise it rests and fills only on a trade-through of >= 1 tick.
  place(order, { mid, now }) {
    const b = this.book;
    const dir = order.side === 'long' ? 1 : -1;
    const common = { coin: order.asset, side: order.side, margin: order.margin, lev: order.lev, stopPx: order.stopPx, tpPx: order.targetPx, meta: order.meta, cid: order.cid };
    if (order.type === 'market' || (order.type === 'limit' && (order.px - mid) * dir >= 0)) {
      if (!(mid > 0)) return { ok: false, status: 'rejected', reason: 'no mid price' };
      const walk = Number.isFinite(order.entrySlipBps) ? order.entrySlipBps / 1e4 : null;
      let slip = walk != null ? Math.max(this.slip, walk) : this.slip;
      let model = walk != null && walk > this.slip ? `order-book walk ${(walk * 1e4).toFixed(1)} bps` : `flat ${(this.slip * 1e4).toFixed(1)} bps${walk != null ? ` floor (book walk ${(walk * 1e4).toFixed(1)} bps)` : ' (no book estimate)'}`;
      if (order.type === 'limit') {
        const cap = Math.max(0, (order.px / mid - 1) * dir);              // never worse than the limit
        if (cap < slip) { slip = cap; model += ', capped at the limit price'; }
      }
      const res = b.open({ ...common, slip, fillModel: `market fill at mid ${dir > 0 ? '+' : '-'} ${(slip * 1e4).toFixed(1)} bps (${model})` }, mid, now);
      if (!res.ok) return { ok: false, status: 'rejected', reason: res.reason };
      const p = res.position;
      return { ok: true, status: 'filled', position: p, fill: { px: p.entry, usd: p.notional, fee: p.feeIn, liquidity: 'taker', t: now, fillModel: p.fillModel } };
    }
    const res = b.place({ ...common, limit: order.px, expires: order.expiresAt, stopPct: null, tpPct: null, intentId: order.intentId, strategyId: order.strategyId, decisionMid: order.decisionMid, tick: order.tick || tickSize(order.px) }, now);
    if (!res.ok) return { ok: false, status: 'rejected', reason: res.reason };
    return { ok: true, status: 'working' };
  }

  cancel(order) { return { ok: !!this.book.cancelOrder(order.cid) }; }
  cancelAll() { return this.book.cancelAllOrders(); }
  // Marks the ledger (resting orders, stops, targets, liquidation). The ledger's fill gate is the risk engine.
  work(mids, now, cfg) { return this.book.mark(mids, cfg, now, true); }
}

class LiveVenue {
  constructor({ blockers = LIVE_BLOCKERS } = {}) { this.id = 'live'; this.env = 'live'; this.blockers = blockers.slice(); }
  available() { return { ok: false, blockers: this.blockers.slice() }; }
  place() { return { ok: false, status: 'rejected', reason: `live trading is locked: ${this.blockers.join('; ')}` }; }
  cancel() { return { ok: false, reason: 'live trading is locked' }; }
  cancelAll() { return []; }
  work() { const e = []; e.events = []; e.unpriced = []; return e; }
}

module.exports = { OrderManager, PaperVenue, LiveVenue, STATES, TERMINAL, NEXT, LIVE_BLOCKERS };

'use strict';
// SOL-denominated position book for the memecoin desk (one per environment: 'paper' and 'live').
// Persisted through the engine Store. Amounts are BigInt lamports / raw token units in memory and
// decimal strings on disk.
//
// Paper fills are priced from a REAL Jupiter executable quote at decision time, then made worse by a
// haircut (latency/MEV) and charged priority + signature fees and token-account rent. Positions are
// marked at their executable sell value, not a chart price. A token with no sell route is booked as
// a total loss. Paper results are still simulated results.
const crypto = require('crypto');

const PAPER_COSTS = Object.freeze({ haircutBps: 100, priorityLamports: 100000, sigLamports: 5000, rentLamports: 2039280 });
const MAX_CLOSED = 5000;
const haircut = (a, bps) => (a * BigInt(10000 - bps)) / 10000n;
const S = (b) => (b == null ? null : b.toString());
const B = (s) => (s == null ? null : BigInt(s));
const sol = (l) => Number(l) / 1e9;
const utcDay = (t) => { const d = new Date(t); d.setUTCHours(0, 0, 0, 0); return d.getTime(); };

function ser(p) { return { ...p, cost: S(p.cost), tokens: S(p.tokens), exit: S(p.exit), peak: S(p.peak), value: S(p.value) }; }
function de(p) { return { ...p, cost: B(p.cost), tokens: B(p.tokens), exit: B(p.exit), peak: B(p.peak), value: B(p.value) }; }

class SolBook {
  constructor({ store, env = 'paper', now = Date.now, startSol = 5, costs = PAPER_COSTS }) {
    Object.assign(this, { store, env, now, costs });
    this.name = env === 'live' ? 'meme-live' : 'meme-paper';
    const d = store.load(this.name, null);
    this.startSol = d && Number.isFinite(d.startSol) ? d.startSol : startSol;
    this.positions = (d && Array.isArray(d.positions) ? d.positions : []).map(de);
    this.closed = (d && Array.isArray(d.closed) ? d.closed : []).map(de);
    this.voids = d && Number.isFinite(d.voids) ? d.voids : 0;
    // A paper intent interrupted before its fill never filled.
    if (env === 'paper') { const n = this.positions.length; this.positions = this.positions.filter((p) => p.status !== 'PENDING'); this.voids += n - this.positions.length; }
  }
  save() { this.store.save(this.name, { startSol: this.startSol, positions: this.positions.map(ser), closed: this.closed.map(ser), voids: this.voids }); }

  open() { return this.positions.filter((p) => p.status === 'OPEN'); }
  pending() { return this.positions.filter((p) => p.status === 'PENDING' || p.status === 'UNKNOWN'); }
  get(id) { return this.positions.find((p) => p.id === id) || null; }

  /** Records the intent before anything is sent, so a crash leaves a record to reconcile. */
  intent({ mint, symbol, strategy, version, lamports, entryLiq, rationale, invalidation, score }) {
    const p = { id: crypto.randomUUID(), env: this.env, mint, symbol, strategy, version, status: 'PENDING', opened: this.now(), closedAt: null,
      cost: lamports, tokens: 0n, exit: null, peak: 0n, value: null, valuedAt: null, entryLiq, exitReason: null, rationale, invalidation, score, entrySig: null, exitSig: null };
    this.positions.push(p); this.save();
    return p;
  }
  filled(id, { cost, tokens, sig = null }) {
    const p = this.get(id); if (!p) return null;
    Object.assign(p, { status: 'OPEN', cost, tokens, entrySig: sig, peak: 0n }); this.save();
    return p;
  }
  void(id, reason) {
    const i = this.positions.findIndex((p) => p.id === id); if (i < 0) return;
    this.positions.splice(i, 1); this.voids++; this.save();
    return reason;
  }
  unknown(id) { const p = this.get(id); if (p) { p.status = 'UNKNOWN'; this.save(); } }
  mark(id, value) {
    const p = this.get(id); if (!p || value == null) return;
    p.value = value; p.valuedAt = this.now(); if (value > p.peak) p.peak = value; this.save();
  }
  close(id, { exit, reason, sig = null }) {
    const i = this.positions.findIndex((p) => p.id === id); if (i < 0) return null;
    const p = { ...this.positions[i], status: 'CLOSED', exit, exitReason: reason, exitSig: sig, closedAt: this.now() };
    this.positions.splice(i, 1);
    this.closed.unshift(p); if (this.closed.length > MAX_CLOSED) this.closed.length = MAX_CLOSED;
    this.save();
    return p;
  }

  // ------------------------------------------------------------ paper fill model
  paperBuy(lamports, quote) {
    if (quote.inAmount !== lamports) return { ok: false, error: 'quote size mismatch' };
    const tokens = haircut(quote.outAmount, this.costs.haircutBps);
    if (tokens <= 0n) return { ok: false, error: 'zero output' };
    return { ok: true, cost: lamports + BigInt(this.costs.priorityLamports + this.costs.sigLamports + this.costs.rentLamports), tokens };
  }
  /** Net SOL from selling at this quote under the paper cost model (also used to mark positions). */
  netSell(quote) {
    const g = haircut(quote.outAmount, this.costs.haircutBps), fee = BigInt(this.costs.priorityLamports + this.costs.sigLamports);
    return g > fee ? g - fee : 0n;
  }

  // ------------------------------------------------------------ accounting
  realizedSol(since = 0) { return this.closed.filter((p) => p.closedAt >= since).reduce((s, p) => s + sol(p.exit - p.cost), 0); }
  unrealizedSol() { return this.open().reduce((s, p) => s + (p.value != null ? sol(p.value - p.cost) : 0), 0); }
  equitySol() { return this.startSol + this.realizedSol(0) + this.unrealizedSol(); }
  todaySol(now = this.now()) { return this.realizedSol(utcDay(now)); }
  entriesSince(t) { return this.positions.filter((p) => p.opened >= t).length + this.closed.filter((p) => p.opened >= t).length; }
  lastExits(since) { const m = new Map(); for (const p of this.closed) if (p.closedAt >= since && !m.has(p.mint)) m.set(p.mint, p.closedAt); return m; }
  lossStreak(since) {
    let n = 0, last = null;
    for (const p of this.closed) { if (p.closedAt < since) break; if (p.exit < p.cost) { n++; last ??= p.closedAt; } else break; }
    return { n, last };
  }
  /** Net-of-cost track record for the live gate and the UI. */
  performance(filter = () => true) {
    const t = this.closed.filter(filter).slice().reverse();
    let gp = 0, gl = 0, w = 0, eq = this.startSol, peak = eq, dd = 0;
    for (const p of t) { const x = sol(p.exit - p.cost); if (x > 0) { gp += x; w++; } else gl -= x; eq += x; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
    const n = t.length;
    return { trades: n, wins: w, winRate: n ? w / n : null, netSol: gp - gl, grossProfit: gp, grossLoss: gl, pf: gl > 0 ? gp / gl : null, pfInfinite: gl === 0 && gp > 0,
      expectancySol: n ? (gp - gl) / n : null, maxDdSol: dd, maxDdPct: this.startSol ? (dd / this.startSol) * 100 : null };
  }
  view(limit = 60) {
    const v = (p) => ({ id: p.id, mint: p.mint, symbol: p.symbol, status: p.status, opened: p.opened, closedAt: p.closedAt, strategy: `${p.strategy} v${p.version}`,
      costSol: sol(p.cost), valueSol: p.value != null ? sol(p.value) : null, exitSol: p.exit != null ? sol(p.exit) : null,
      pnlSol: p.exit != null ? sol(p.exit - p.cost) : p.value != null ? sol(p.value - p.cost) : null,
      exitReason: p.exitReason, rationale: p.rationale, entrySig: p.entrySig, exitSig: p.exitSig, valuedAt: p.valuedAt, score: p.score });
    return { env: this.env, startSol: this.startSol, equitySol: this.equitySol(), realizedSol: this.realizedSol(0), todaySol: this.todaySol(), unrealizedSol: this.unrealizedSol(),
      voids: this.voids, positions: this.positions.map(v), closed: this.closed.slice(0, limit).map(v), perf: this.performance() };
  }
}

module.exports = { SolBook, PAPER_COSTS };

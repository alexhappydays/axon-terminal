'use strict';
// Adaptive layer for the memecoin strategy: learns from live market data, within fixed bounds.
//
// Every passing signal (whether or not it was traded) is scored by what the price actually did over the
// next HORIZON minutes, from the desk's own snapshots, net of an estimated round-trip cost. The median
// of the recent outcomes, plus market breadth (share of tracked tokens rising over 5 minutes), sets a
// level:
//   -1 HOT        recent signals paid well: relax momentum thresholds slightly (never the survivor or
//                 safety filters, never pair age)
//    0 NORMAL     base strategy
//    1 CAUTIOUS   recent signals lost, or breadth is weak: higher bar
//    2 DEFENSIVE  recent signals lost badly with weak breadth: much higher bar
// Deterministic, pure apart from its own state (serializable), and every change is logged with its
// numbers. It cannot loosen anything outside the bounds in TIGHTEN/RELAX below.
const HORIZON_MS = 10 * 60e3;
const COST_PCT = 3;            // paper round trip: 1% haircut each side + priority/fees, conservative
const MIN_OUTCOMES = 8;
const KEEP = 40;
const LEVEL_NAMES = Object.freeze({ '-1': 'HOT', 0: 'NORMAL', 1: 'CAUTIOUS', 2: 'DEFENSIVE' });

/** Strategy overrides per level, applied on top of the user's (clamped) settings. */
function overridesFor(level, base) {
  if (level <= -1) return { minVolAccel: Math.max(1.2, base.minVolAccel - 0.3), minM5ChgPct: Math.max(1, base.minM5ChgPct - 1), confirmSnapshots: Math.max(1, base.confirmSnapshots - 1) };
  if (level === 1) return { minScore: Math.max(base.minScore, 55), minR60Pct: Math.max(base.minR60Pct, 0.5), maxM5ChgPct: Math.min(base.maxM5ChgPct, 20), minM5BuySell: base.minM5BuySell + 0.25 };
  if (level >= 2) return { minScore: Math.max(base.minScore, 65), minR60Pct: Math.max(base.minR60Pct, 1.5), maxM5ChgPct: Math.min(base.maxM5ChgPct, 15), minM5BuySell: base.minM5BuySell + 0.5, minH1Buys: Math.round(base.minH1Buys * 1.5), maxDrawFromHighPct: Math.min(base.maxDrawFromHighPct, 5) };
  return {};
}

const median = (xs) => { if (!xs.length) return null; const a = [...xs].sort((x, y) => x - y); const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; };

class Adaptive {
  constructor(saved = null) {
    const s = saved && typeof saved === 'object' ? saved : {};
    this.pending = Array.isArray(s.pending) ? s.pending.filter(okSig) : [];
    this.outcomes = Array.isArray(s.outcomes) ? s.outcomes.filter((o) => o && Number.isFinite(o.t) && Number.isFinite(o.net)).slice(-KEEP) : [];
    this.level = Number.isInteger(s.level) && s.level >= -1 && s.level <= 2 ? s.level : 0;
    this.breadth = Number.isFinite(s.breadth) ? s.breadth : null;
    this.changedAt = Number.isFinite(s.changedAt) ? s.changedAt : null;
    this.lastSig = new Map();     // mint -> t of last recorded signal (one per mint per horizon)
  }
  toJSON() { return { pending: this.pending, outcomes: this.outcomes, level: this.level, breadth: this.breadth, changedAt: this.changedAt }; }

  /** A token passed the strategy at price p (priceNative). One sample per mint per horizon. */
  signal(mint, symbol, price, t) {
    if (!(price > 0)) return false;
    const last = this.lastSig.get(mint);
    if (last != null && t - last < HORIZON_MS) return false;
    if (this.pending.some((x) => x.mint === mint)) return false;
    this.lastSig.set(mint, t);
    this.pending.push({ mint, symbol, p0: price, t });
    if (this.pending.length > 200) this.pending.splice(0, this.pending.length - 200);
    return true;
  }

  /**
   * Resolves signals whose horizon has passed. history(mint) -> snapshots (oldest first) or null.
   * Outcome = price at the first snapshot at/after the horizon, vs the signal price, minus COST_PCT.
   * A token whose history is gone (dropped from tracking) resolves at its last known price.
   */
  resolve(history, now) {
    const keep = [];
    for (const s of this.pending) {
      if (now - s.t < HORIZON_MS) { keep.push(s); continue; }
      const h = history(s.mint) || [];
      let at = h.find((x) => x.t >= s.t + HORIZON_MS) || null;
      if (!at) { const last = h.filter((x) => x.t > s.t).slice(-1)[0]; if (last && now - s.t > HORIZON_MS * 2) at = last; }
      if (!at) { if (now - s.t < HORIZON_MS * 3) keep.push(s); continue; }
      let peak = s.p0;
      for (const x of h) if (x.t > s.t && x.t <= at.t) peak = Math.max(peak, x.priceNative);
      const ret = (at.priceNative / s.p0 - 1) * 100;
      this.outcomes.push({ mint: s.mint, symbol: s.symbol, t: s.t, ret: +ret.toFixed(2), peak: +((peak / s.p0 - 1) * 100).toFixed(2), net: +(ret - COST_PCT).toFixed(2) });
    }
    this.pending = keep;
    if (this.outcomes.length > KEEP) this.outcomes.splice(0, this.outcomes.length - KEEP);
  }

  /** Share of tracked tokens with a positive 5-minute change (null if too few). */
  setBreadth(snaps) {
    const xs = snaps.map((p) => p && p.chg && p.chg.m5).filter(Number.isFinite);
    this.breadth = xs.length >= 10 ? xs.filter((x) => x > 0).length / xs.length : null;
  }

  stats() {
    const recent = this.outcomes.slice(-20);
    const nets = recent.map((o) => o.net);
    return { n: recent.length, median: median(nets), winRate: nets.length ? nets.filter((x) => x > 0).length / nets.length : null, breadth: this.breadth };
  }

  /** Recomputes the level. Returns { changed, from, to, why } so the desk can log it. */
  update(now) {
    const st = this.stats();
    let to = 0;
    const why = [];
    if (st.n >= MIN_OUTCOMES && st.median != null) {
      if (st.median <= -6) { to = 2; why.push(`recent signals median ${st.median.toFixed(1)}% after costs`); }
      else if (st.median < -1.5) { to = 1; why.push(`recent signals median ${st.median.toFixed(1)}% after costs`); }
      else if (st.median >= 4 && st.winRate >= 0.55) { to = -1; why.push(`recent signals median +${st.median.toFixed(1)}% after costs, ${(st.winRate * 100).toFixed(0)}% positive`); }
    } else why.push(`learning: ${st.n}/${MIN_OUTCOMES} signal outcomes`);
    if (st.breadth != null && st.breadth < 0.3) { if (to < 1) { to = Math.max(to, 1); } else if (to === 1 && st.median != null && st.median < -3) to = 2; why.push(`weak breadth: ${(st.breadth * 100).toFixed(0)}% of tokens rising`); }
    if (to === -1 && st.breadth != null && st.breadth < 0.5) { to = 0; why.push('breadth not strong enough to relax'); }
    // Hysteresis: move at most one level per update, and not more often than every 3 minutes.
    let next = this.level;
    if (to !== this.level && (this.changedAt == null || now - this.changedAt >= 3 * 60e3)) next = this.level + Math.sign(to - this.level);
    const changed = next !== this.level;
    const from = this.level;
    if (changed) { this.level = next; this.changedAt = now; }
    return { changed, from, to: this.level, target: to, why };
  }

  apply(base) { return { ...base, ...overridesFor(this.level, base) }; }
  view() { return { level: this.level, name: LEVEL_NAMES[this.level], ...this.stats(), pending: this.pending.length, outcomes: this.outcomes.slice(-12).reverse(), changedAt: this.changedAt, horizonMin: HORIZON_MS / 60e3, costPct: COST_PCT, minOutcomes: MIN_OUTCOMES }; }
}
function okSig(x) { return x && typeof x.mint === 'string' && x.p0 > 0 && Number.isFinite(x.t); }

module.exports = { Adaptive, overridesFor, LEVEL_NAMES, HORIZON_MS, COST_PCT, MIN_OUTCOMES };

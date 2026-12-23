'use strict';
// Stock swing strategies: daily bars, long only, two separate books. Pure and deterministic; the app
// and scripts/swing_backtest.js run this same code, so what was tested is what trades.
//
// Signals are read at a daily close and acted on at the NEXT session's open (never the same close).
//
// CORE book: liquid large caps and ETFs. "Pullback in an uptrend" (Connors RSI(2) family):
//   trend: close above its 200-day average, and the market (SPY) above its own 200-day average
//   setup: 2-day RSI below a threshold (a sharp short dip)
//   exit:  close back above the 5-day average, or the time stop, or a wide ATR stop
// SMALL book: smaller, less liquid names. "52-week-high breakout" (George & Hwang 2004 family):
//   trend: close at a new 252-day closing high, above a rising 50-day average, small caps (IWM) above
//          their 200-day average
//   setup: volume at least N x its 50-day average and the close in the top part of the day's range
//   exit:  initial ATR stop (a resting stop order), close below the 10-day average once in profit,
//          a trailing ATR stop from the highest close, or the time stop
const STRATEGY = Object.freeze({ id: 'swing-2book', version: 1 });

const CORE_DEFAULTS = Object.freeze({
  minPrice: 10, minDollarVol: 100e6,      // 20-day average traded value, USD
  rsiEntry: 10, trendLen: 200, exitSma: 5, maxHoldDays: 10, stopAtr: 3, requireRegime: true,
});
const SMALL_DEFAULTS = Object.freeze({
  minPrice: 3, maxPrice: 1e9, minDollarVol: 5e6, maxDollarVol: 100e6,
  highLen: 252, volMult: 1.5, minRangePos: 0.6, stopAtr: 2, trailAtr: 3, exitSma: 10, maxHoldDays: 30, requireRegime: true,
  maxGapPct: 15,                          // skip if the signal day itself jumped this much (news gaps reverse often)
});

// Liquid ETFs the core book may trade even if they fall short of the stock filters.
const CORE_ETFS = Object.freeze(['SPY', 'QQQ', 'IWM', 'DIA', 'XLK', 'XLF', 'XLE', 'XLV', 'XLI', 'XLY', 'XLP', 'XLU', 'XLB', 'XLRE', 'XLC', 'SMH', 'GLD', 'TLT']);

/* ------------------------------------------------------------------ indicators (series) */

function smaSeries(x, n) {
  const out = new Array(x.length).fill(null);
  let s = 0;
  for (let i = 0; i < x.length; i++) {
    s += x[i];
    if (i >= n) s -= x[i - n];
    if (i >= n - 1) out[i] = s / n;
  }
  return out;
}
/** Wilder RSI. */
function rsiSeries(c, n) {
  const out = new Array(c.length).fill(null);
  if (c.length <= n) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) { const d = c[i] - c[i - 1]; if (d > 0) g += d; else l -= d; }
  g /= n; l /= n;
  out[n] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  for (let i = n + 1; i < c.length; i++) {
    const d = c[i] - c[i - 1];
    g = (g * (n - 1) + Math.max(d, 0)) / n;
    l = (l * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return out;
}
/** Wilder ATR. */
function atrSeries(b, n) {
  const out = new Array(b.length).fill(null);
  let a = null, s = 0;
  for (let i = 1; i < b.length; i++) {
    const tr = Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
    if (i <= n) { s += tr; if (i === n) a = s / n; } else a = (a * (n - 1) + tr) / n;
    if (a != null) out[i] = a;
  }
  return out;
}
/** Highest value of x over the n bars BEFORE i (excludes i). */
function priorMaxSeries(x, n) {
  const out = new Array(x.length).fill(null);
  const dq = [];
  for (let i = 0; i < x.length; i++) {
    while (dq.length && dq[0] < i - n) dq.shift();
    if (i >= n) out[i] = x[dq[0]];
    while (dq.length && x[dq[dq.length - 1]] <= x[i]) dq.pop();
    dq.push(i);
  }
  return out;
}

/**
 * Precomputes every indicator once per symbol. bars: [{t,o,h,l,c,v}] oldest first, adjusted.
 * Returns an object the per-bar functions read by index.
 */
function prepare(bars) {
  const c = bars.map((b) => b.c), v = bars.map((b) => b.v), dv = bars.map((b) => b.c * b.v);
  return {
    bars, c,
    sma5: smaSeries(c, 5), sma10: smaSeries(c, 10), sma50: smaSeries(c, 50), sma200: smaSeries(c, 200),
    rsi2: rsiSeries(c, 2), atr14: atrSeries(bars, 14), vol50: smaSeries(v, 50), dv20: smaSeries(dv, 20),
    hi252: priorMaxSeries(c, 252),
  };
}

/** Market regime at a date from a prepared index series (SPY for core, IWM for small). */
function regimeAt(ix, t) {
  if (!ix) return null;
  const i = indexAtOrBefore(ix.bars, t);
  if (i < 0 || ix.sma200[i] == null) return null;
  return { up: ix.c[i] > ix.sma200[i], close: ix.c[i], sma200: ix.sma200[i], t: ix.bars[i].t };
}
function indexAtOrBefore(bars, t) {
  let lo = 0, hi = bars.length - 1, r = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (bars[m].t <= t) { r = m; lo = m + 1; } else hi = m - 1; }
  return r;
}

const fix = (x, d = 2) => (x == null || !Number.isFinite(x) ? '–' : x.toFixed(d));

/* ------------------------------------------------------------------ entries */

/**
 * Core book entry check at bar i. Returns { pass, score, reasons[], f }.
 * isEtf: symbol is in the core ETF list (skips the stock liquidity floor but not the trend rules).
 */
function coreEntry(P, i, regime, cfg = {}, { isEtf = false } = {}) {
  const k = { ...CORE_DEFAULTS, ...cfg };
  const b = P.bars[i], why = [];
  const f = { close: b.c, sma200: P.sma200[i], sma5: P.sma5[i], rsi2: P.rsi2[i], atr: P.atr14[i], dv20: P.dv20[i] };
  if (f.sma200 == null || f.rsi2 == null || f.atr == null || f.dv20 == null) return { pass: false, score: 0, reasons: ['not enough history (needs 200 sessions)'], f };
  if (!isEtf) {
    if (b.c < k.minPrice) why.push(`price ${fix(b.c)} < ${k.minPrice}`);
    if (f.dv20 < k.minDollarVol) why.push(`traded value $${fix(f.dv20 / 1e6, 0)}M/day < $${fix(k.minDollarVol / 1e6, 0)}M`);
  }
  if (!(b.c > f.sma200)) why.push(`close ${fix(b.c)} not above 200-day avg ${fix(f.sma200)}`);
  if (!(f.rsi2 < k.rsiEntry)) why.push(`2-day RSI ${fix(f.rsi2, 1)} not below ${k.rsiEntry}`);
  if (k.requireRegime) {
    if (!regime) why.push('market regime unknown (no SPY history)');
    else if (!regime.up) why.push('SPY below its 200-day average');
  }
  // Deeper dips rank first; liquidity breaks ties.
  const score = why.length ? 0 : (k.rsiEntry - f.rsi2) + Math.log10(Math.max(f.dv20, 1)) / 100;
  return { pass: why.length === 0, score, reasons: why, f };
}

/** Small book entry check at bar i. */
function smallEntry(P, i, regime, cfg = {}) {
  const k = { ...SMALL_DEFAULTS, ...cfg };
  const b = P.bars[i], prev = P.bars[i - 1], why = [];
  const f = { close: b.c, hi252: P.hi252[i], sma50: P.sma50[i], sma200: P.sma200[i], vol50: P.vol50[i], atr: P.atr14[i], dv20: P.dv20[i] };
  if (f.hi252 == null || f.sma50 == null || f.sma200 == null || f.vol50 == null || f.atr == null || !prev) return { pass: false, score: 0, reasons: ['not enough history (needs 253 sessions)'], f };
  f.volRatio = f.vol50 > 0 ? b.v / f.vol50 : 0;
  f.rangePos = b.h > b.l ? (b.c - b.l) / (b.h - b.l) : 1;
  f.dayPct = (b.c / prev.c - 1) * 100;
  const sma50prev = P.sma50[i - 10];
  if (b.c < k.minPrice) why.push(`price ${fix(b.c)} < ${k.minPrice}`);
  if (b.c > k.maxPrice) why.push(`price ${fix(b.c)} > ${k.maxPrice}`);
  if (f.dv20 < k.minDollarVol) why.push(`traded value $${fix(f.dv20 / 1e6, 1)}M/day < $${fix(k.minDollarVol / 1e6, 0)}M`);
  if (f.dv20 > k.maxDollarVol) why.push(`traded value $${fix(f.dv20 / 1e6, 0)}M/day: large-cap liquidity (core book)`);
  if (!(b.c > f.hi252)) why.push(`close ${fix(b.c)} not a new 52-week closing high (${fix(f.hi252)})`);
  if (!(b.c > f.sma50 && f.sma50 > f.sma200)) why.push('trend not stacked (close > 50-day > 200-day)');
  if (sma50prev != null && !(f.sma50 > sma50prev)) why.push('50-day average not rising');
  if (!(f.volRatio >= k.volMult)) why.push(`volume ${fix(f.volRatio, 1)}x its 50-day avg < ${k.volMult}x`);
  if (!(f.rangePos >= k.minRangePos)) why.push(`closed in the lower part of the day's range (${fix(f.rangePos * 100, 0)}%)`);
  if (f.dayPct > k.maxGapPct) why.push(`jumped ${fix(f.dayPct, 1)}% in one day (> ${k.maxGapPct}%)`);
  if (k.requireRegime) {
    if (!regime) why.push('small-cap regime unknown (no IWM history)');
    else if (!regime.up) why.push('IWM below its 200-day average');
  }
  const score = why.length ? 0 : Math.min(f.volRatio, 10) + f.rangePos;
  return { pass: why.length === 0, score, reasons: why, f };
}

/** Initial protective stop for a new position, from the signal bar's ATR. */
function initialStop(book, P, i, entryPx, cfg = {}) {
  const k = book === 'core' ? { ...CORE_DEFAULTS, ...cfg } : { ...SMALL_DEFAULTS, ...cfg };
  const a = P.atr14[i];
  if (!(k.stopAtr > 0)) return entryPx * 0.75;   // stop switched off: a 25% disaster stop only
  return a ? Math.max(0.01, entryPx - k.stopAtr * a) : null;
}

/* ------------------------------------------------------------------ exits */

/**
 * Exit decision at the close of bar i for an open position.
 * pos: { book, entryPx, entryIdx (bar index of the fill), stop, highClose }
 * Returns { exit: bool, reason, stop } — stop is the (possibly raised) resting stop for the next session.
 * A resting stop that the next session trades through is handled by the book (fills at stop or gap open).
 */
function exitCheck(book, P, i, pos, cfg = {}) {
  const b = P.bars[i];
  const held = i - pos.entryIdx + 1;
  if (book === 'core') {
    const k = { ...CORE_DEFAULTS, ...cfg };
    const n = Math.max(2, Math.round(k.exitSma));
    const s5 = n === 5 ? P.sma5[i] : i >= n - 1 ? P.c.slice(i - n + 1, i + 1).reduce((s, x) => s + x, 0) / n : null;
    if (s5 != null && b.c > s5) return { exit: true, reason: `close ${fix(b.c)} back above the ${k.exitSma}-day avg ${fix(s5)}`, stop: pos.stop };
    if (held >= k.maxHoldDays) return { exit: true, reason: `time stop: ${held} sessions held`, stop: pos.stop };
    return { exit: false, reason: null, stop: pos.stop };
  }
  const k = { ...SMALL_DEFAULTS, ...cfg };
  const hc = Math.max(pos.highClose || pos.entryPx, b.c);
  let stop = pos.stop;
  const a = P.atr14[i];
  if (a) stop = Math.max(stop || 0, hc - k.trailAtr * a);
  const s = k.exitSma === 10 ? P.sma10[i] : null;
  if (s != null && b.c > pos.entryPx && b.c < s) return { exit: true, reason: `close ${fix(b.c)} below the 10-day avg ${fix(s)} after a gain`, stop, highClose: hc };
  if (held >= k.maxHoldDays) return { exit: true, reason: `time stop: ${held} sessions held`, stop, highClose: hc };
  return { exit: false, reason: null, stop, highClose: hc };
}

module.exports = {
  STRATEGY, CORE_DEFAULTS, SMALL_DEFAULTS, CORE_ETFS,
  smaSeries, rsiSeries, atrSeries, priorMaxSeries, prepare, regimeAt, indexAtOrBefore,
  coreEntry, smallEntry, initialStop, exitCheck,
};

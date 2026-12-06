'use strict';
// A04 Technical Analysis: deterministic multi-timeframe structure analysis.
//
// Pure functions. Same bars in -> same result out. Only CLOSED bars are used: a bar flagged
// `closed: false` (the forming bar) is always dropped, and a bar without a flag is kept only
// when its period has ended at `ctx.now`. Nothing here fetches data or invents prices; every
// level, trigger and target is derived from the supplied bars, and every hypothesis lists the
// numbers it was built from in `evidence`.
//
// Confidence values are a transparent heuristic score (documented in scoreHypothesis), not a
// calibrated probability.
//
// Input hygiene: rows with non-positive prices or an open/close outside the high-low range are
// dropped and counted; missing bars are counted; a timeframe whose last closed bar ended more than
// STALE_BARS bar lengths before ctx.now is flagged stale and produces no trade ideas.

const TF_MS = {
  '1m': 60e3, '3m': 180e3, '5m': 300e3, '15m': 900e3, '30m': 1800e3,
  '1h': 3600e3, '2h': 7200e3, '4h': 14400e3, '8h': 28800e3, '12h': 43200e3,
  '1d': 86400e3, '3d': 259200e3, '1w': 604800e3,
};
const ANALYSIS_TFS = ['1h', '4h', '1d'];
const TF_WEIGHT = { '1h': 0.5, '4h': 0.75, '1d': 1 };
const PIVOT_N = { '1h': 3, '4h': 3, '1d': 2 };   // bars each side for a confirmed swing
const MIN_BARS = 60;                              // below this a timeframe is reported as insufficient
const BREAKOUT_LOOKBACK = 3;                      // closed bars examined for fresh breakouts
const VOL_CONFIRM = 1.5;                          // breakout bar volume vs 20-bar mean
const STALE_BARS = 2;                             // last closed bar older than this many bar lengths = stale
const HTF_MISSING_PENALTY = 0.05;                 // per higher timeframe whose trend cannot be checked

// ---------------------------------------------------------------- indicators (aligned, null warm-up)
function sma(values, n) {
  const out = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i];
    if (i >= n) sum -= values[i - n];
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

// EMA seeded with the SMA of the first n values (the common convention, matches technicalindicators).
function ema(values, n) {
  const out = new Array(values.length).fill(null);
  if (values.length < n) return out;
  const k = 2 / (n + 1);
  let prev = 0;
  for (let i = 0; i < n; i++) prev += values[i];
  prev /= n;
  out[n - 1] = prev;
  for (let i = n; i < values.length; i++) { prev = values[i] * k + prev * (1 - k); out[i] = prev; }
  return out;
}

// Wilder RSI.
function rsi(closes, n = 14) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= n) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d; else loss -= d;
  }
  gain /= n; loss /= n;
  out[n] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = n + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (n - 1) + Math.max(d, 0)) / n;
    loss = (loss * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

function macd(closes, fast = 12, slow = 26, signal = 9) {
  const ef = ema(closes, fast), es = ema(closes, slow);
  const line = closes.map((_, i) => (ef[i] == null || es[i] == null ? null : ef[i] - es[i]));
  const start = line.findIndex((v) => v != null);
  const sig = new Array(closes.length).fill(null);
  if (start >= 0) {
    const tail = ema(line.slice(start), signal);
    for (let i = 0; i < tail.length; i++) sig[start + i] = tail[i];
  }
  const hist = line.map((v, i) => (v == null || sig[i] == null ? null : v - sig[i]));
  return { macd: line, signal: sig, hist };
}

// Wilder ATR (first value is the mean true range of the first n bars).
function atr(bars, n = 14) {
  const out = new Array(bars.length).fill(null);
  if (bars.length <= n) return out;
  const tr = bars.map((b, i) => (i === 0 ? b.h - b.l
    : Math.max(b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c))));
  let prev = 0;
  for (let i = 1; i <= n; i++) prev += tr[i];
  prev /= n;
  out[n] = prev;
  for (let i = n + 1; i < bars.length; i++) { prev = (prev * (n - 1) + tr[i]) / n; out[i] = prev; }
  return out;
}

// ---------------------------------------------------------------- bar hygiene
const num = (x) => (typeof x === 'number' ? x : Number(x));

// A real OHLCV bar: finite, positive prices, open and close inside [low, high], non-negative volume.
function validBar(b) {
  if (![b.t, b.o, b.h, b.l, b.c, b.v].every(Number.isFinite)) return false;
  if (!(b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0) || b.h < b.l || b.v < 0) return false;
  const eps = b.h * 1e-9;
  return b.o >= b.l - eps && b.o <= b.h + eps && b.c >= b.l - eps && b.c <= b.h + eps;
}

/**
 * Normalises bars (accepts the contract Bar shape or raw Hyperliquid candle rows with string
 * prices), sorts by open time, drops duplicates, invalid rows and every bar that is not closed.
 * Optional `stats` receives { rejected, duplicates, forming, gaps } (gaps = missing bars between
 * consecutive closed bars).
 */
function closedBars(bars, tf, now, stats = null) {
  const ms = TF_MS[tf];
  if (!ms) throw new TypeError(`unsupported timeframe ${tf}`);
  const seen = new Set();
  const out = [];
  let rejected = 0, duplicates = 0, forming = 0;
  for (const r of Array.isArray(bars) ? bars : []) {
    if (!r) { rejected++; continue; }
    const b = { t: num(r.t), o: num(r.o), h: num(r.h), l: num(r.l), c: num(r.c), v: num(r.v) };
    if (r.closed === false || (r.closed !== true && Number.isFinite(b.t) && !(b.t + ms <= now))) { forming++; continue; } // unflagged: closed only if its period ended
    if (!validBar(b)) { rejected++; continue; }
    if (seen.has(b.t)) { duplicates++; continue; }
    seen.add(b.t);
    out.push(b);
  }
  out.sort((a, b) => a.t - b.t);
  if (stats) {
    let gaps = 0;
    for (let i = 1; i < out.length; i++) { const d = Math.round((out[i].t - out[i - 1].t) / ms); if (d > 1) gaps += d - 1; }
    Object.assign(stats, { rejected, duplicates, forming, gaps });
  }
  return out;
}

// ---------------------------------------------------------------- structure
/** Confirmed swing pivots: a high strictly above the n bars before it and >= the n bars after it. */
function pivots(bars, n) {
  const out = [];
  for (let i = n; i < bars.length - n; i++) {
    let hi = true, lo = true;
    for (let j = 1; j <= n; j++) {
      if (!(bars[i].h > bars[i - j].h && bars[i].h >= bars[i + j].h)) hi = false;
      if (!(bars[i].l < bars[i - j].l && bars[i].l <= bars[i + j].l)) lo = false;
      if (!hi && !lo) break;
    }
    if (hi) out.push({ i, t: bars[i].t, price: bars[i].h, type: 'high' });
    if (lo) out.push({ i, t: bars[i].t, price: bars[i].l, type: 'low' });
  }
  return out;
}

/** HH/HL vs LH/LL from the last two swing highs and lows, invalidated when the close breaks the last swing. */
function structureOf(piv, close) {
  const highs = piv.filter((p) => p.type === 'high');
  const lows = piv.filter((p) => p.type === 'low');
  if (highs.length < 2 || lows.length < 2) return { state: 'range', detail: 'fewer than two swing highs/lows' };
  const [h1, h2] = highs.slice(-2), [l1, l2] = lows.slice(-2);
  const hh = h2.price > h1.price, hl = l2.price > l1.price;
  let state = 'range';
  if (hh && hl) state = close < l2.price ? 'range' : 'up';
  else if (!hh && !hl) state = close > h2.price ? 'range' : 'down';
  const tag = `${hh ? 'HH' : 'LH'}/${hl ? 'HL' : 'LL'}`;
  return { state, detail: tag + (state === 'range' && ((hh && hl) || (!hh && !hl)) ? ' broken by close' : ''), lastHigh: h2.price, lastLow: l2.price, prevHigh: h1.price, prevLow: l1.price };
}

/**
 * Clusters swing pivots into support/resistance levels. Pivots within `tol` of a cluster's
 * running mean merge. `touches` = number of confirmed swing reactions in the cluster.
 */
function clusterLevels(piv, tol, close, lastIndex, tf) {
  const sorted = [...piv].sort((a, b) => a.price - b.price);
  const clusters = [];
  for (const p of sorted) {
    const c = clusters[clusters.length - 1];
    if (c && Math.abs(p.price - c.sum / c.n) <= tol) { c.n++; c.sum += p.price; c.lastI = Math.max(c.lastI, p.i); c.members.push(p); }
    else clusters.push({ n: 1, sum: p.price, lastI: p.i, members: [p] });
  }
  const span = Math.max(1, lastIndex / 3);
  return clusters.map((c) => {
    const price = c.sum / c.n;
    const touchScore = Math.min(1, c.n / 4);
    const recency = Math.exp(-(lastIndex - c.lastI) / span);
    const strength = 0.5 * touchScore + 0.25 * recency + 0.25 * (TF_WEIGHT[tf] ?? 0.5);
    return {
      price: round(price), kind: price < close ? 'support' : 'resistance', touches: c.n,
      strength: Math.round(strength * 100) / 100, tf, lastTouchT: c.members.reduce((m, p) => Math.max(m, p.t), 0),
    };
  });
}

// Nearest `k` levels on each side of the close.
function nearestLevels(levels, close, k = 4) {
  const below = levels.filter((l) => l.price < close).sort((a, b) => b.price - a.price).slice(0, k);
  const above = levels.filter((l) => l.price >= close).sort((a, b) => a.price - b.price).slice(0, k);
  return [...below, ...above];
}

// ---------------------------------------------------------------- per-timeframe analysis
function analyzeTf(tf, bars) {
  const n = PIVOT_N[tf] ?? 3;
  const closes = bars.map((b) => b.c);
  const vols = bars.map((b) => b.v);
  const e20 = ema(closes, 20), e50 = ema(closes, 50), e200 = ema(closes, 200);
  const r = rsi(closes, 14), m = macd(closes), a = atr(bars, 14), v20 = sma(vols, 20);
  const last = bars.length - 1;
  const close = closes[last];
  const A = a[last];
  const piv = pivots(bars, n);
  const struct = structureOf(piv, close);

  let emaState = 0;
  if (e20[last] != null && e50[last] != null) {
    if (close > e20[last] && e20[last] > e50[last]) emaState = 1;
    else if (close < e20[last] && e20[last] < e50[last]) emaState = -1;
  }
  const structScore = struct.state === 'up' ? 1 : struct.state === 'down' ? -1 : 0;
  const score = structScore + emaState;
  const trend = score >= 1 ? 'up' : score <= -1 ? 'down' : 'range';

  // Indicator convergence in [-1, 1]: RSI regime, MACD histogram sign and slope, price vs EMA50, EMA20 vs EMA50.
  const parts = [];
  if (r[last] != null) parts.push(r[last] > 55 ? 1 : r[last] < 45 ? -1 : 0);
  const h0 = m.hist[last], h1 = m.hist[last - 1];
  if (h0 != null && h1 != null) parts.push(h0 > 0 && h0 >= h1 ? 1 : h0 < 0 && h0 <= h1 ? -1 : Math.sign(h0) * 0.5);
  if (e50[last] != null) parts.push(close > e50[last] ? 1 : -1);
  if (e20[last] != null && e50[last] != null) parts.push(e20[last] > e50[last] ? 1 : -1);
  const convergence = parts.length ? parts.reduce((s, x) => s + x, 0) / parts.length : 0;

  const tol = Math.max(0.5 * A, close * 0.002);
  const levels = clusterLevels(piv, tol, close, last, tf);

  return {
    tf, bars, close, atr: A, tol, piv, struct, emaState, trend, levels,
    breakouts: detectBreakouts(tf, bars, a, vols, v20, n),
    indicators: {
      close: round(close), ema20: round(e20[last]), ema50: round(e50[last]), ema200: round(e200[last]),
      rsi: r[last] == null ? null : Math.round(r[last] * 10) / 10,
      macdHist: round(h0), atr: round(A), atrPct: A == null ? null : Math.round((A / close) * 10000) / 100,
      volRatio: v20[last - 1] ? Math.round((vols[last] / v20[last - 1]) * 100) / 100 : null,
    },
    convergence: Math.round(convergence * 100) / 100,
    asOf: bars[last].t,
  };
}

/**
 * Breakouts in the last BREAKOUT_LOOKBACK closed bars. Levels are rebuilt from bars before the
 * breakout bar only (pivots confirmed by then), so there is no look-ahead.
 */
function detectBreakouts(tf, bars, a, vols, v20, n) {
  const out = [];
  for (let i = Math.max(n * 2 + 2, bars.length - BREAKOUT_LOOKBACK); i < bars.length; i++) {
    const A = a[i - 1];
    if (A == null) continue;
    const prefix = bars.slice(0, i);
    const piv = pivots(prefix, n);
    const prevClose = bars[i - 1].c, close = bars[i].c;
    const levels = clusterLevels(piv, Math.max(0.5 * A, prevClose * 0.002), prevClose, i - 1, tf);
    let best = null;
    for (const L of levels) {
      const up = prevClose <= L.price && close > L.price + 0.1 * A;
      const down = prevClose >= L.price && close < L.price - 0.1 * A;
      if (!up && !down) continue;
      if (!best || L.strength > best.L.strength) best = { L, dir: up ? 'up' : 'down' };
    }
    if (!best) continue;
    const base = v20[i - 1];
    const volRatio = base ? vols[i] / base : null;
    out.push({
      tf, dir: best.dir, level: best.L.price, touches: best.L.touches,
      volumeConfirmed: volRatio != null && volRatio >= VOL_CONFIRM,
      volRatio: volRatio == null ? null : Math.round(volRatio * 100) / 100,
      t: bars[i].t, close: round(close),
    });
  }
  return out;
}

// ---------------------------------------------------------------- hypotheses
function buildHypotheses(asset, per, coverage) {
  const out = [];
  for (const tf of ANALYSIS_TFS) {
    const T = per[tf];
    if (!T || T.atr == null || T.stale) continue; // stale data produces no trade ideas
    // Every higher timeframe is checked. One that exists but cannot be used (insufficient or stale
    // bars, or not supplied) is named in the evidence and costs confidence; it is never silently ignored.
    const highers = ANALYSIS_TFS.slice(ANALYSIS_TFS.indexOf(tf) + 1);
    const avail = highers.filter((h) => per[h] && !per[h].stale).map((h) => per[h]);
    const missing = highers.filter((h) => !(per[h] && !per[h].stale))
      .map((h) => `${h} trend unavailable: ${coverage[h] && coverage[h].note ? coverage[h].note : 'no closed bars supplied'}`);
    const H = avail[0] || null; // nearest usable higher timeframe, for scoring and targets
    for (const dir of ['long', 'short']) {
      const sgn = dir === 'long' ? 1 : -1;
      const want = dir === 'long' ? 'up' : 'down';
      const against = dir === 'long' ? 'down' : 'up';
      if (avail.some((x) => x.trend === against)) continue; // never fade any higher timeframe trend
      // Only the most recent breakout counts: a later break the other way supersedes it.
      const lastBrk = T.breakouts[T.breakouts.length - 1];
      const brk = lastBrk && lastBrk.dir === want ? lastBrk : null;
      let setup = null;
      if (brk) setup = breakoutSetup(T, brk, sgn);
      else if (T.trend === want) setup = pullbackSetup(T, sgn);
      else if (T.trend === 'range') setup = rangeSetup(T, sgn);
      if (!setup) continue;
      const hyp = finishHypothesis(asset, tf, dir, sgn, setup, T, H, brk, per, { avail, missing, highers });
      if (hyp) out.push(hyp);
    }
  }
  return out.sort((a, b) => b.confidence - a.confidence);
}

// Trend pullback: buy the nearest real support below (sell the nearest resistance above),
// falling back to the EMA20 when no mapped level lies within 3 ATR.
function pullbackSetup(T, sgn) {
  const A = T.atr, c = T.ref;
  const side = sgn > 0 ? T.levels.filter((l) => l.price < c) : T.levels.filter((l) => l.price > c);
  const near = side.filter((l) => Math.abs(c - l.price) <= 3 * A && l.touches >= 2)
    .sort((a, b) => Math.abs(c - a.price) - Math.abs(c - b.price))[0];
  if (near) {
    return { kind: 'trend-pullback', anchor: near.price, level: near, zone: [near.price - 0.25 * A, near.price + 0.25 * A],
      why: `${T.tf} ${sgn > 0 ? 'support' : 'resistance'} ${fmt(near.price)} (${plural(near.touches, 'swing touch', 'swing touches')}, strength ${near.strength})` };
  }
  const e20 = T.indicators.ema20;
  if (e20 != null && (sgn > 0 ? e20 < c : e20 > c) && Math.abs(c - e20) <= 3 * A) {
    return { kind: 'trend-pullback-ema', anchor: e20, level: null, zone: [e20 - 0.25 * A, e20 + 0.25 * A],
      why: `${T.tf} EMA20 ${fmt(e20)} (no mapped level with 2+ touches within 3 ATR)` };
  }
  return null;
}

// Breakout retest: enter on a retest of the broken level, invalidated by a close back through it.
function breakoutSetup(T, brk, sgn) {
  const A = T.atr;
  if (Math.abs(T.ref - brk.level) > 3 * A) return null; // already extended: no honest retest entry
  const zone = sgn > 0 ? [brk.level, brk.level + 0.5 * A] : [brk.level - 0.5 * A, brk.level];
  return { kind: 'breakout-retest', anchor: brk.level, level: { price: brk.level, touches: brk.touches, strength: 0.5 }, zone,
    why: `${T.tf} close ${fmt(brk.close)} broke ${sgn > 0 ? 'above' : 'below'} ${fmt(brk.level)} (${plural(brk.touches, 'touch', 'touches')}) on ${brk.volRatio ?? 'n/a'}x 20-bar volume` };
}

// Range: fade the range edge only when price is within 1 ATR of a tested level.
function rangeSetup(T, sgn) {
  const A = T.atr, c = T.ref;
  const edge = (sgn > 0 ? T.levels.filter((l) => l.price < c) : T.levels.filter((l) => l.price > c))
    .filter((l) => l.touches >= 2 && Math.abs(c - l.price) <= A)
    .sort((a, b) => Math.abs(c - a.price) - Math.abs(c - b.price))[0];
  if (!edge) return null;
  return { kind: 'range-edge', anchor: edge.price, level: edge, zone: [edge.price - 0.25 * A, edge.price + 0.25 * A],
    why: `${T.tf} range ${sgn > 0 ? 'support' : 'resistance'} ${fmt(edge.price)} (${plural(edge.touches, 'swing touch', 'swing touches')})` };
}

function finishHypothesis(asset, tf, dir, sgn, setup, T, H, brk, per, htf) {
  const A = T.atr;
  const low = Math.min(...setup.zone), high = Math.max(...setup.zone);
  const mid = (low + high) / 2;

  // Invalidation: beyond the zone by 0.75 ATR, or just beyond a nearer structural swing if one exists.
  let inv = sgn > 0 ? low - 0.75 * A : high + 0.75 * A;
  let invWhy = `0.75 ATR beyond the entry zone`;
  const swing = sgn > 0 ? T.struct.lastLow : T.struct.lastHigh;
  if (swing != null) {
    const beyond = sgn > 0 ? swing < low && swing > low - 2 * A : swing > high && swing < high + 2 * A;
    if (beyond) { inv = sgn > 0 ? swing - 0.25 * A : swing + 0.25 * A; invWhy = `0.25 ATR beyond the last swing ${sgn > 0 ? 'low' : 'high'} ${fmt(swing)}`; }
  }
  if (sgn > 0 && inv <= 0) return null;
  if (sgn > 0 ? T.ref <= inv : T.ref >= inv) return null; // already invalidated at the reference price

  // Targets: mapped opposing levels on this and the higher timeframe at least 0.5 ATR past the zone.
  const pool = [...T.levels, ...htf.avail.flatMap((x) => x.levels)];
  const beyondZone = (p) => (sgn > 0 ? p > high + 0.5 * A : p < low - 0.5 * A);
  const tgts = [...new Set(pool.map((l) => l.price).filter(beyondZone))].sort((a, b) => sgn * (a - b)).slice(0, 2);
  let targetNote = `mapped ${sgn > 0 ? 'resistance' : 'support'}`;
  if (!tgts.length) {
    const proj = mid + sgn * 3 * A;
    if (proj <= 0) return null;
    tgts.push(proj);
    targetNote = 'no mapped level beyond the zone: 3x ATR projection';
  }
  const risk = Math.abs(mid - inv);
  const rr = risk > 0 ? Math.abs(tgts[0] - mid) / risk : 0;
  if (!(rr >= 1)) return null;

  const { confidence, notes } = scoreHypothesis({ sgn, T, H, setup, brk, rr, missing: htf.missing });
  const evidence = [
    setup.why,
    `${tf} trend ${T.trend} (structure ${T.struct.state}${T.struct.detail ? ' ' + T.struct.detail : ''}, EMA ${T.emaState > 0 ? 'bull-aligned' : T.emaState < 0 ? 'bear-aligned' : 'mixed'})`,
    htf.highers.length ? [...htf.avail.map((x) => `${x.tf} trend ${x.trend}`), ...htf.missing].join('; ') : `no higher timeframe above ${tf}`,
    `${tf} RSI ${T.indicators.rsi ?? 'n/a'}, MACD hist ${fmtSigned(T.indicators.macdHist)}, ATR ${fmt(A)} (${T.indicators.atrPct}%)`,
    `invalidation ${fmt(inv)}: ${invWhy}`,
    `target ${tgts.map(fmt).join(' / ')} (${targetNote}), R:R ${rr.toFixed(2)}`,
    ...notes,
  ];
  return {
    asset, dir, tf, setup: setup.kind,
    entry: { low: round(low), high: round(high) },
    invalidation: { price: round(inv), rule: `${tf} close ${sgn > 0 ? 'below' : 'above'} ${fmt(inv)}` },
    targets: tgts.map(round), rr: Math.round(rr * 100) / 100, confidence,
    evidence, asOf: T.asOf,
  };
}

/**
 * Heuristic confidence (0.05..0.85), deterministic and explainable:
 *   0.30 base
 * + 0.10 timeframe trend agrees            + 0.10 higher-timeframe trend agrees (0.05 if it is a range)
 * + 0.10 x indicator convergence in the trade direction (0..1)
 * + 0.10 x level strength (0..1)          + 0.10 volume-confirmed breakout in the trade direction
 * - 0.10 reward:risk below 1.5             - 0.05 RSI already stretched in the trade direction (>70 long, <30 short)
 * - 0.05 for each higher timeframe whose trend could not be checked (insufficient, stale or missing bars)
 * ("higher timeframe" in the +0.10 line is the nearest usable one; every usable one must not oppose.)
 */
function scoreHypothesis({ sgn, T, H, setup, brk, rr, missing = [] }) {
  const want = sgn > 0 ? 'up' : 'down';
  const notes = [];
  let c = 0.3;
  if (T.trend === want) c += 0.1;
  if (H) { if (H.trend === want) c += 0.1; else if (H.trend === 'range') c += 0.05; }
  c += 0.1 * Math.max(0, Math.min(1, sgn * T.convergence));
  if (setup.level) c += 0.1 * Math.max(0, Math.min(1, setup.level.strength));
  if (brk && brk.volumeConfirmed) c += 0.1;
  else if (brk) notes.push(`breakout volume ${brk.volRatio ?? 'n/a'}x is below the ${VOL_CONFIRM}x confirmation threshold`);
  if (rr < 1.5) { c -= 0.1; notes.push(`R:R ${rr.toFixed(2)} is below the 1.5 risk minimum`); }
  const r = T.indicators.rsi;
  if (r != null && ((sgn > 0 && r > 70) || (sgn < 0 && r < 30))) { c -= 0.05; notes.push(`RSI ${r} already stretched in the trade direction`); }
  if (missing.length) { c -= HTF_MISSING_PENALTY * missing.length; notes.push(`confidence -${(HTF_MISSING_PENALTY * missing.length).toFixed(2)}: ${missing.length} higher timeframe trend(s) could not be checked`); }
  return { confidence: Math.round(Math.max(0.05, Math.min(0.85, c)) * 100) / 100, notes };
}

// ---------------------------------------------------------------- entry point
/**
 * analyze(asset, { '1h': bars, '4h': bars, '1d': bars }, ctx)
 * ctx: { now?: ms (server time; default Date.now()) }
 * Returns the contract shape plus `indicators`, `asOf`, `coverage` and `method` for transparency.
 */
function analyze(asset, barsByTf = {}, ctx = {}) {
  const now = Number.isFinite(ctx.now) ? ctx.now : Date.now();
  const per = {};
  const coverage = {};
  const trend = {};
  const warnings = [];
  for (const tf of ANALYSIS_TFS) {
    const st = {};
    const bars = closedBars(barsByTf[tf], tf, now, st);
    const last = bars[bars.length - 1];
    const ageMs = last ? now - (last.t + TF_MS[tf]) : null;
    const stale = ageMs != null && ageMs > STALE_BARS * TF_MS[tf];
    coverage[tf] = { closedBars: bars.length, from: bars[0]?.t ?? null, to: last?.t ?? null, ageMs, stale, rejected: st.rejected, gaps: st.gaps };
    const notes = [];
    if (barsByTf[tf] == null) notes.push('no bars supplied');
    else if (bars.length < MIN_BARS) notes.push(`insufficient closed bars (${bars.length} < ${MIN_BARS})`);
    if (stale) notes.push(`stale: last closed bar ended ${fmtAge(ageMs)} ago (more than ${STALE_BARS} bars); no trade ideas from ${tf}`);
    if (st.rejected) notes.push(`${st.rejected} invalid row(s) dropped`);
    if (st.gaps) notes.push(`${st.gaps} missing bar(s) in the series`);
    if (notes.length) { coverage[tf].note = notes.join('; '); if (barsByTf[tf] != null || bars.length) warnings.push(`${tf}: ${coverage[tf].note}`); }
    if (bars.length < MIN_BARS) continue;
    per[tf] = analyzeTf(tf, bars);
    per[tf].stale = stale;
    trend[tf] = per[tf].trend;
  }
  // Reference price = close of the most recently closed bar across timeframes (usually 1h), so a
  // daily level is classified and measured against where price is now, not where yesterday closed.
  let refPx = null, refEnd = -Infinity, refTf = null;
  for (const tf of Object.keys(per)) {
    const end = per[tf].asOf + TF_MS[tf];
    if (end > refEnd) { refEnd = end; refPx = per[tf].close; refTf = tf; }
  }
  for (const T of Object.values(per)) {
    T.ref = refPx;
    for (const l of T.levels) l.kind = l.price < refPx ? 'support' : 'resistance';
  }
  const levels = [], breakouts = [], indicators = {}, asOf = {};
  for (const tf of Object.keys(per)) {
    const T = per[tf];
    levels.push(...nearestLevels(T.levels, refPx).map(({ lastTouchT, ...l }) => l));
    breakouts.push(...T.breakouts.map(({ touches, ...b }) => b));
    indicators[tf] = { ...T.indicators, convergence: T.convergence, structure: T.struct.state, structureDetail: T.struct.detail };
    asOf[tf] = T.asOf;
  }
  // Nothing is proposed when even the freshest timeframe is stale: the reference price is old.
  const refStale = refTf != null && per[refTf].stale;
  if (refStale) warnings.push(`reference ${refTf} close is stale; no trade ideas`);
  return {
    asset, trend, levels, breakouts,
    hypotheses: refStale ? [] : buildHypotheses(asset, per, coverage),
    indicators, asOf, coverage, warnings, stale: refStale,
    ref: refPx == null ? null : { price: round(refPx), tf: refTf, barCloseT: refEnd, stale: refStale },
    method: 'deterministic: closed bars only; swing pivots, clustered S/R, HH/HL structure + EMA20/50 alignment, Wilder RSI/ATR, MACD 12/26/9; confidence is a heuristic score, not a calibrated probability',
  };
}

// ---------------------------------------------------------------- formatting
function round(x) {
  if (x == null || !Number.isFinite(x)) return null;
  return Number(x.toPrecision(6));
}
function plural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }
function fmtAge(ms) { const h = ms / 3600e3; return h >= 48 ? `${(h / 24).toFixed(1)} d` : `${h.toFixed(1)} h`; }
function fmt(x) { return x == null ? 'n/a' : String(round(x)); }
function fmtSigned(x) { return x == null ? 'n/a' : (x >= 0 ? '+' : '') + String(round(x)); }

module.exports = { analyze, closedBars, validBar, pivots, structureOf, clusterLevels, detectBreakouts, sma, ema, rsi, macd, atr, TF_MS, STALE_BARS };

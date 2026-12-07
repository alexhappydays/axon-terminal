// AXIOM chart indicators: pure functions, no DOM, no chart library.
//
// Every function returns arrays aligned 1:1 with its input (same length); positions where the
// indicator is not yet defined (warm-up) hold null. Nothing is extrapolated or back-filled.
//
// Conventions (these are the ones the tests pin against the `technicalindicators` package and
// hand-computed references):
//   - EMA is seeded with the SMA of the first n values (first value at index n-1), alpha = 2/(n+1).
//   - Wilder smoothing (RSI, ATR) is seeded with the simple mean of the first n inputs, alpha = 1/n.
//   - RSI: first value at index n. A window with no price change at all (avg gain = avg loss = 0)
//     has no defined RSI and yields null instead of an arbitrary 0/50/100.
//   - True range needs the previous close, so TR[0] is null and the first ATR is at index n.
//   - Bollinger bands use the POPULATION standard deviation (divide by n), like TradingView's
//     ta.stdev and `technicalindicators`; pass { sample: true } for the n-1 estimator.
//   - VWAP uses the typical price (H+L+C)/3 and resets at 00:00 UTC ('day'), Monday 00:00 UTC
//     ('week'), the 1st of the month UTC ('month') or never ('none').
//   - Ichimoku arrays are NOT shifted: element i is the value computed from bars up to i. The
//     plotting displacement is returned separately in `shift` (bars; + = forward in time).
//   - OBV starts at 0 on the first bar.
//   - Volume profile spreads each bar's volume evenly across its high-low range (the standard
//     OHLCV approximation; it is not tick-accurate and is labelled as such where it is shown).

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const nulls = (n) => new Array(n).fill(null);

// Index of the first finite number, or -1. Chained indicators (signal lines) start after
// the upstream warm-up.
function firstValid(values) {
  for (let i = 0; i < values.length; i++) if (isNum(values[i])) return i;
  return -1;
}

/** Price source for a bar: close | open | high | low | hl2 | hlc3 | ohlc4. */
export function source(bars, src = 'close') {
  switch (src) {
    case 'open': return bars.map((b) => b.o);
    case 'high': return bars.map((b) => b.h);
    case 'low': return bars.map((b) => b.l);
    case 'hl2': return bars.map((b) => (b.h + b.l) / 2);
    case 'hlc3': return bars.map((b) => (b.h + b.l + b.c) / 3);
    case 'ohlc4': return bars.map((b) => (b.o + b.h + b.l + b.c) / 4);
    default: return bars.map((b) => b.c);
  }
}

/** Simple moving average. A null inside the window makes that window's value null. */
export function sma(values, n) {
  const out = nulls(values.length);
  n = Math.max(1, Math.floor(n));
  let sum = 0, bad = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (isNum(v)) sum += v; else bad++;
    if (i >= n) { const old = values[i - n]; if (isNum(old)) sum -= old; else bad--; }
    if (i >= n - 1 && bad === 0) out[i] = sum / n;
  }
  return out;
}

/** Exponential moving average, seeded with the SMA of the first n valid values. */
export function ema(values, n) {
  const out = nulls(values.length);
  n = Math.max(1, Math.floor(n));
  const s = firstValid(values);
  if (s < 0 || values.length - s < n) return out;
  const a = 2 / (n + 1);
  let seed = 0;
  for (let i = s; i < s + n; i++) { if (!isNum(values[i])) return out; seed += values[i]; }
  let prev = seed / n;
  out[s + n - 1] = prev;
  for (let i = s + n; i < values.length; i++) {
    if (!isNum(values[i])) break;                 // a gap ends the series rather than bridging it
    prev = values[i] * a + prev * (1 - a);
    out[i] = prev;
  }
  return out;
}

/** Wilder's smoothing (RMA): seed = mean of first n valid values, then prev + (x - prev)/n. */
export function wilder(values, n) {
  const out = nulls(values.length);
  n = Math.max(1, Math.floor(n));
  const s = firstValid(values);
  if (s < 0 || values.length - s < n) return out;
  let seed = 0;
  for (let i = s; i < s + n; i++) { if (!isNum(values[i])) return out; seed += values[i]; }
  let prev = seed / n;
  out[s + n - 1] = prev;
  for (let i = s + n; i < values.length; i++) {
    if (!isNum(values[i])) break;
    prev = (prev * (n - 1) + values[i]) / n;
    out[i] = prev;
  }
  return out;
}

/** Rolling standard deviation (population by default). */
export function stdev(values, n, { sample = false } = {}) {
  const out = nulls(values.length);
  n = Math.max(1, Math.floor(n));
  if (sample && n < 2) return out;
  for (let i = n - 1; i < values.length; i++) {
    let sum = 0, ok = true;
    for (let j = i - n + 1; j <= i; j++) { if (!isNum(values[j])) { ok = false; break; } sum += values[j]; }
    if (!ok) continue;
    const mean = sum / n;
    let ss = 0;
    for (let j = i - n + 1; j <= i; j++) ss += (values[j] - mean) ** 2;
    out[i] = Math.sqrt(ss / (sample ? n - 1 : n));
  }
  return out;
}

/** Wilder RSI. First value at index n. */
export function rsi(closes, n = 14) {
  const len = closes.length, out = nulls(len);
  n = Math.max(1, Math.floor(n));
  if (len <= n) return out;
  let gain = 0, loss = 0;
  for (let i = 1; i <= n; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  gain /= n; loss /= n;
  const val = () => (loss === 0 ? (gain === 0 ? null : 100) : 100 - 100 / (1 + gain / loss));
  out[n] = val();
  for (let i = n + 1; i < len; i++) {
    const d = closes[i] - closes[i - 1];
    gain = (gain * (n - 1) + (d > 0 ? d : 0)) / n;
    loss = (loss * (n - 1) + (d < 0 ? -d : 0)) / n;
    out[i] = val();
  }
  return out;
}

/** MACD: EMA(fast) - EMA(slow), signal = EMA(macd, signal), hist = macd - signal. */
export function macd(closes, fast = 12, slow = 26, signal = 9) {
  const f = ema(closes, fast), s = ema(closes, slow);
  const line = closes.map((_, i) => (isNum(f[i]) && isNum(s[i]) ? f[i] - s[i] : null));
  const sig = ema(line, signal);
  const hist = line.map((v, i) => (isNum(v) && isNum(sig[i]) ? v - sig[i] : null));
  return { macd: line, signal: sig, hist };
}

/** Bollinger bands: SMA(n) +/- k * stdev(n). Population stdev unless { sample: true }. */
export function bollinger(closes, n = 20, k = 2, { sample = false } = {}) {
  const mid = sma(closes, n), sd = stdev(closes, n, { sample });
  const upper = nulls(closes.length), lower = nulls(closes.length);
  for (let i = 0; i < closes.length; i++) {
    if (!isNum(mid[i]) || !isNum(sd[i])) { mid[i] = null; continue; }
    upper[i] = mid[i] + k * sd[i];
    lower[i] = mid[i] - k * sd[i];
  }
  return { mid, upper, lower };
}

/** True range. TR[0] is null because it needs the previous close. */
export function trueRange(bars) {
  const out = nulls(bars.length);
  for (let i = 1; i < bars.length; i++) {
    const b = bars[i], pc = bars[i - 1].c;
    out[i] = Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
  }
  return out;
}

/** Wilder ATR. First value at index n. */
export function atr(bars, n = 14) {
  return wilder(trueRange(bars), n);
}

/**
 * Stochastic RSI: stoch = (RSI - min(RSI, stochN)) / (max - min) * 100, %K = SMA(stoch, k),
 * %D = SMA(%K, d). A window where RSI did not move (max = min) has no defined value (null).
 */
export function stochRsi(closes, rsiN = 14, stochN = 14, k = 3, d = 3) {
  const r = rsi(closes, rsiN), len = closes.length;
  const raw = nulls(len);
  stochN = Math.max(1, Math.floor(stochN));
  for (let i = stochN - 1; i < len; i++) {
    let lo = Infinity, hi = -Infinity, ok = true;
    for (let j = i - stochN + 1; j <= i; j++) {
      if (!isNum(r[j])) { ok = false; break; }
      if (r[j] < lo) lo = r[j];
      if (r[j] > hi) hi = r[j];
    }
    if (ok && hi > lo) raw[i] = ((r[i] - lo) / (hi - lo)) * 100;
  }
  // The rolling sums can leave the 0..100 range by a few ulps (e.g. -1e-14): clamp the rounding noise.
  const clamp = (arr) => arr.map((v) => (isNum(v) ? Math.min(100, Math.max(0, v)) : v));
  const kLine = clamp(sma(raw, k));
  return { k: kLine, d: clamp(sma(kLine, d)), raw };
}

// Start of the anchoring period (ms, UTC) that contains t.
function anchorStart(t, anchor) {
  if (anchor === 'none') return 0;
  const d = new Date(t);
  if (anchor === 'month') return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  if (anchor === 'week') return day - ((d.getUTCDay() + 6) % 7) * 86400000;   // Monday
  return day;
}

/** Volume-weighted average price of the typical price, reset at each UTC anchor boundary. */
export function vwap(bars, { anchor = 'day' } = {}) {
  const out = nulls(bars.length);
  let pv = 0, vol = 0, cur = null;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i], a = anchorStart(b.t, anchor);
    if (a !== cur) { cur = a; pv = 0; vol = 0; }
    pv += ((b.h + b.l + b.c) / 3) * b.v;
    vol += b.v;
    out[i] = vol > 0 ? pv / vol : null;          // no volume yet in this session: undefined
  }
  return out;
}

function midRange(bars, n) {
  const out = nulls(bars.length);
  n = Math.max(1, Math.floor(n));
  for (let i = n - 1; i < bars.length; i++) {
    let hi = -Infinity, lo = Infinity;
    for (let j = i - n + 1; j <= i; j++) { if (bars[j].h > hi) hi = bars[j].h; if (bars[j].l < lo) lo = bars[j].l; }
    out[i] = (hi + lo) / 2;
  }
  return out;
}

/**
 * Ichimoku Kinko Hyo. Arrays are unshifted (value computed at bar i). `shift` says where each
 * line is conventionally plotted, in bars relative to i: the spans are drawn disp-1 bars ahead
 * (the traditional count of `disp` periods includes the current bar; TradingView does the same)
 * and the chikou (the close) disp-1 bars back.
 */
export function ichimoku(bars, { conv = 9, base = 26, spanB = 52, disp = 26 } = {}) {
  const tenkan = midRange(bars, conv), kijun = midRange(bars, base), b = midRange(bars, spanB);
  const spanA = bars.map((_, i) => (isNum(tenkan[i]) && isNum(kijun[i]) ? (tenkan[i] + kijun[i]) / 2 : null));
  const chikou = bars.map((x) => x.c);
  const s = Math.max(0, Math.floor(disp) - 1);
  return { tenkan, kijun, spanA, spanB: b, chikou, shift: { tenkan: 0, kijun: 0, spanA: s, spanB: s, chikou: -s } };
}

/** On-balance volume, starting at 0. */
export function obv(bars) {
  const out = nulls(bars.length);
  let v = 0;
  for (let i = 0; i < bars.length; i++) {
    if (i > 0) {
      if (bars[i].c > bars[i - 1].c) v += bars[i].v;
      else if (bars[i].c < bars[i - 1].c) v -= bars[i].v;
    }
    out[i] = v;
  }
  return out;
}

/** Momentum: close - close n bars ago. */
export function momentum(closes, n = 10) {
  n = Math.max(1, Math.floor(n));
  return closes.map((c, i) => (i >= n && isNum(c) && isNum(closes[i - n]) ? c - closes[i - n] : null));
}

/** Rate of change in percent: (close / close n bars ago - 1) * 100. */
export function roc(closes, n = 10) {
  n = Math.max(1, Math.floor(n));
  return closes.map((c, i) => (i >= n && isNum(c) && isNum(closes[i - n]) && closes[i - n] !== 0 ? (c / closes[i - n] - 1) * 100 : null));
}

/**
 * Heikin-Ashi candles. haClose = (O+H+L+C)/4, haOpen = (prev haOpen + prev haClose)/2 seeded with
 * (O+C)/2, haHigh/haLow include haOpen/haClose. Derived candles: they are not traded prices.
 */
export function heikinAshi(bars) {
  const out = new Array(bars.length);
  for (let i = 0; i < bars.length; i++) out[i] = heikinAshiStep(i ? out[i - 1] : null, bars[i]);
  return out;
}

/** One Heikin-Ashi candle from the previous HA candle (null for the first bar) and the real bar. */
export function heikinAshiStep(prev, b) {
  const c = (b.o + b.h + b.l + b.c) / 4;
  const o = prev ? (prev.o + prev.c) / 2 : (b.o + b.c) / 2;
  return { t: b.t, o, h: Math.max(b.h, o, c), l: Math.min(b.l, o, c), c, v: b.v, closed: b.closed };
}

/**
 * Volume by price for a set of bars. Returns `rows` equal-height price rows from the lowest low
 * to the highest high (ascending): { low, high, vol, buyVol? }. buyVol is present only when every
 * bar with volume carries buyV (trade-built bars).
 */
export function volumeProfile(bars, { rows = 24 } = {}) {
  rows = Math.max(1, Math.min(500, Math.floor(rows)));
  if (!bars.length) return [];
  let lo = Infinity, hi = -Infinity;
  for (const b of bars) { if (b.l < lo) lo = b.l; if (b.h > hi) hi = b.h; }
  if (!isNum(lo) || !isNum(hi)) return [];
  const hasBuy = bars.every((b) => !(b.v > 0) || isNum(b.buyV));
  const step = (hi - lo) / rows;
  const out = [];
  for (let r = 0; r < rows; r++) {
    const row = { low: lo + r * step, high: r === rows - 1 ? hi : lo + (r + 1) * step, vol: 0 };
    if (hasBuy) row.buyVol = 0;
    out.push(row);
  }
  const idx = (p) => (step > 0 ? Math.max(0, Math.min(rows - 1, Math.floor((p - lo) / step))) : 0);
  for (const b of bars) {
    if (!(b.v > 0)) continue;
    const range = b.h - b.l;
    if (!(range > 0) || !(step > 0)) {            // single-price bar: all volume in one row
      const r = idx(b.c);
      out[r].vol += b.v;
      if (hasBuy) out[r].buyVol += b.buyV;
      continue;
    }
    const r0 = idx(b.l), r1 = idx(b.h);
    for (let r = r0; r <= r1; r++) {
      const overlap = Math.min(b.h, out[r].high) - Math.max(b.l, out[r].low);
      if (overlap <= 0) continue;
      const share = overlap / range;
      out[r].vol += b.v * share;
      if (hasBuy) out[r].buyVol += b.buyV * share;
    }
  }
  return out;
}

/**
 * Cumulative volume delta = running sum of (aggressor-buy volume - aggressor-sell volume).
 * Needs `buyV` on the bars (trade-built bars only). Bars without it give null; if no bar has
 * it the whole result is null (exchange candles do not carry aggressor side).
 */
export function cvd(bars) {
  const out = nulls(bars.length);
  let sum = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (!isNum(b.buyV) || !isNum(b.v)) continue;
    sum += 2 * b.buyV - b.v;
    out[i] = sum;
  }
  return out;
}

// ------------------------------------------------------------------ catalog
// Describes how the chart offers and renders each indicator. `calc(bars, params, ext)` returns
// one aligned array per plot key. `ext` carries externally sourced series (funding, open
// interest) already aligned to the bars by the chart.
const P = {
  n: (def, label = 'Length', max = 1000) => ({ key: 'n', label, type: 'int', def, min: 1, max }),
  src: { key: 'src', label: 'Source', type: 'select', def: 'close', options: ['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4'] },
};
const C = { amber: '#f5a623', white: '#e6e8ee', blue: '#4c9aff', purple: '#b48cff', cyan: '#35c9d6', green: '#16c784', red: '#ea3943', yellow: '#f0e442', orange: '#ff8c3a', grey: '#7a8089', pink: '#ff6fb0' };

export const INDICATORS = {
  sma: {
    name: 'SMA', title: 'Simple Moving Average', overlay: true, format: 'price',
    params: [P.n(20), P.src],
    plots: [{ key: 'v', label: 'SMA', kind: 'line', color: C.amber }],
    label: (p) => `SMA ${p.n}`,
    calc: (bars, p) => ({ v: sma(source(bars, p.src), p.n) }),
  },
  ema: {
    name: 'EMA', title: 'Exponential Moving Average', overlay: true, format: 'price',
    params: [P.n(20), P.src],
    plots: [{ key: 'v', label: 'EMA', kind: 'line', color: C.white }],
    label: (p) => `EMA ${p.n}`,
    calc: (bars, p) => ({ v: ema(source(bars, p.src), p.n) }),
  },
  bollinger: {
    name: 'BB', title: 'Bollinger Bands (population σ)', overlay: true, format: 'price',
    params: [P.n(20), { key: 'k', label: 'Std dev', type: 'float', def: 2, min: 0.1, max: 10, step: 0.1 }, P.src],
    plots: [
      { key: 'upper', label: 'Upper', kind: 'line', color: C.blue },
      { key: 'mid', label: 'Basis', kind: 'line', color: C.grey, style: 'dashed' },
      { key: 'lower', label: 'Lower', kind: 'line', color: C.blue },
    ],
    fill: { a: 'upper', b: 'lower', alpha: 0.07 },
    label: (p) => `BB ${p.n} ${p.k}`,
    calc: (bars, p) => bollinger(source(bars, p.src), p.n, p.k),
  },
  vwap: {
    name: 'VWAP', title: 'Volume-Weighted Average Price (UTC anchored)', overlay: true, format: 'price',
    params: [{ key: 'anchor', label: 'Anchor (UTC)', type: 'select', def: 'day', options: ['day', 'week', 'month', 'none'] }],
    plots: [{ key: 'v', label: 'VWAP', kind: 'line', color: C.purple }],
    label: (p) => `VWAP ${p.anchor}`,
    calc: (bars, p) => ({ v: vwap(bars, { anchor: p.anchor }) }),
  },
  ichimoku: {
    name: 'Ichimoku', title: 'Ichimoku Cloud', overlay: true, format: 'price',
    params: [
      { key: 'conv', label: 'Conversion', type: 'int', def: 9, min: 1, max: 500 },
      { key: 'base', label: 'Base', type: 'int', def: 26, min: 1, max: 500 },
      { key: 'spanB', label: 'Span B', type: 'int', def: 52, min: 1, max: 1000 },
      { key: 'disp', label: 'Displacement', type: 'int', def: 26, min: 1, max: 500 },
    ],
    plots: [
      { key: 'tenkan', label: 'Tenkan', kind: 'line', color: C.blue },
      { key: 'kijun', label: 'Kijun', kind: 'line', color: C.red },
      { key: 'spanA', label: 'Span A', kind: 'line', color: C.green },
      { key: 'spanB', label: 'Span B', kind: 'line', color: C.orange },
      { key: 'chikou', label: 'Chikou', kind: 'line', color: C.grey },
    ],
    fill: { a: 'spanA', b: 'spanB', alpha: 0.08, twoTone: true },
    label: (p) => `Ichimoku ${p.conv} ${p.base} ${p.spanB} ${p.disp}`,
    shift: (p) => { const s = Math.max(0, Math.floor(p.disp) - 1); return { spanA: s, spanB: s, chikou: -s }; },
    calc: (bars, p) => { const r = ichimoku(bars, p); return { tenkan: r.tenkan, kijun: r.kijun, spanA: r.spanA, spanB: r.spanB, chikou: r.chikou }; },
  },
  volume: {
    name: 'Volume', title: 'Volume (base units)', overlay: true, format: 'volume', scale: 'volume',
    params: [{ key: 'ma', label: 'MA length (0 = off)', type: 'int', def: 0, min: 0, max: 500 }],
    plots: [
      { key: 'v', label: 'Vol', kind: 'hist', color: C.grey, upDown: true },
      { key: 'ma', label: 'MA', kind: 'line', color: C.amber, enabled: (p) => p.ma > 0 },
    ],
    label: (p) => (p.ma > 0 ? `Vol · MA ${p.ma}` : 'Vol'),
    calc: (bars, p) => { const v = bars.map((b) => b.v); return { v, ma: p.ma > 0 ? sma(v, p.ma) : nulls(bars.length) }; },
  },
  volumeProfile: {
    name: 'VPVR', title: 'Volume Profile (visible range)', overlay: true, special: 'profile', format: 'volume',
    params: [{ key: 'rows', label: 'Rows', type: 'int', def: 24, min: 4, max: 200 }, { key: 'width', label: 'Width %', type: 'int', def: 22, min: 5, max: 60 }],
    plots: [{ key: 'v', label: 'Volume', kind: 'profile', color: C.blue }],
    label: (p) => `VPVR ${p.rows}`,
    note: 'bar volume spread evenly across each bar’s high–low range (approximation from OHLCV)',
    calc: () => ({}),
  },
  rsi: {
    name: 'RSI', title: 'Relative Strength Index (Wilder)', overlay: false, format: 'number',
    params: [P.n(14), P.src],
    plots: [{ key: 'v', label: 'RSI', kind: 'line', color: C.cyan }],
    guides: [{ value: 70, color: 'rgba(234,57,67,.55)' }, { value: 50, color: 'rgba(122,128,137,.35)' }, { value: 30, color: 'rgba(22,199,132,.55)' }],
    range: [0, 100],
    label: (p) => `RSI ${p.n}`,
    calc: (bars, p) => ({ v: rsi(source(bars, p.src), p.n) }),
  },
  macd: {
    name: 'MACD', title: 'MACD', overlay: false, format: 'price',
    params: [
      { key: 'fast', label: 'Fast', type: 'int', def: 12, min: 1, max: 500 },
      { key: 'slow', label: 'Slow', type: 'int', def: 26, min: 2, max: 1000 },
      { key: 'signal', label: 'Signal', type: 'int', def: 9, min: 1, max: 500 },
    ],
    plots: [
      { key: 'hist', label: 'Hist', kind: 'hist', color: C.grey, signed: true },
      { key: 'macd', label: 'MACD', kind: 'line', color: C.white },
      { key: 'signal', label: 'Signal', kind: 'line', color: C.amber },
    ],
    label: (p) => `MACD ${p.fast} ${p.slow} ${p.signal}`,
    calc: (bars, p) => macd(bars.map((b) => b.c), p.fast, p.slow, p.signal),
  },
  stochRsi: {
    name: 'Stoch RSI', title: 'Stochastic RSI', overlay: false, format: 'number',
    params: [
      { key: 'rsiN', label: 'RSI length', type: 'int', def: 14, min: 1, max: 500 },
      { key: 'stochN', label: 'Stoch length', type: 'int', def: 14, min: 1, max: 500 },
      { key: 'k', label: '%K smooth', type: 'int', def: 3, min: 1, max: 100 },
      { key: 'd', label: '%D smooth', type: 'int', def: 3, min: 1, max: 100 },
    ],
    plots: [{ key: 'k', label: '%K', kind: 'line', color: C.blue }, { key: 'd', label: '%D', kind: 'line', color: C.orange }],
    guides: [{ value: 80, color: 'rgba(234,57,67,.55)' }, { value: 20, color: 'rgba(22,199,132,.55)' }],
    range: [0, 100],
    label: (p) => `StochRSI ${p.rsiN} ${p.stochN} ${p.k} ${p.d}`,
    calc: (bars, p) => { const r = stochRsi(bars.map((b) => b.c), p.rsiN, p.stochN, p.k, p.d); return { k: r.k, d: r.d }; },
  },
  atr: {
    name: 'ATR', title: 'Average True Range (Wilder)', overlay: false, format: 'price',
    params: [P.n(14)],
    plots: [{ key: 'v', label: 'ATR', kind: 'line', color: C.orange }],
    label: (p) => `ATR ${p.n}`,
    calc: (bars, p) => ({ v: atr(bars, p.n) }),
  },
  obv: {
    name: 'OBV', title: 'On-Balance Volume (from first loaded bar)', overlay: false, format: 'volume',
    params: [],
    plots: [{ key: 'v', label: 'OBV', kind: 'line', color: C.blue }],
    label: () => 'OBV',
    note: 'cumulative from the first loaded bar; the level shifts when older history loads',
    calc: (bars) => ({ v: obv(bars) }),
  },
  momentum: {
    name: 'Momentum', title: 'Momentum', overlay: false, format: 'price',
    params: [P.n(10)],
    plots: [{ key: 'v', label: 'MOM', kind: 'line', color: C.yellow }],
    guides: [{ value: 0, color: 'rgba(122,128,137,.45)' }],
    label: (p) => `MOM ${p.n}`,
    calc: (bars, p) => ({ v: momentum(bars.map((b) => b.c), p.n) }),
  },
  roc: {
    name: 'ROC', title: 'Rate of Change (%)', overlay: false, format: 'percent',
    params: [P.n(10)],
    plots: [{ key: 'v', label: 'ROC', kind: 'line', color: C.pink }],
    guides: [{ value: 0, color: 'rgba(122,128,137,.45)' }],
    label: (p) => `ROC ${p.n}`,
    calc: (bars, p) => ({ v: roc(bars.map((b) => b.c), p.n) }),
  },
  cvd: {
    name: 'CVD', title: 'Cumulative Volume Delta (trade-built bars only)', overlay: false, format: 'volume', needs: 'buyV',
    params: [],
    plots: [{ key: 'v', label: 'CVD', kind: 'line', color: C.cyan }],
    guides: [{ value: 0, color: 'rgba(122,128,137,.45)' }],
    label: () => 'CVD',
    calc: (bars) => ({ v: cvd(bars) }),
  },
  funding: {
    name: 'Funding', title: 'Funding rate (settled, hourly)', overlay: false, format: 'funding', needs: 'funding',
    params: [{ key: 'days', label: 'History (days)', type: 'int', def: 30, min: 1, max: 365 }],
    plots: [{ key: 'v', label: 'Funding', kind: 'hist', color: C.grey, signed: true }],
    guides: [{ value: 0, color: 'rgba(122,128,137,.45)' }],
    label: () => 'Funding',
    calc: (bars, p, ext) => ({ v: ext && ext.funding ? ext.funding : nulls(bars.length) }),
  },
  oi: {
    name: 'Open Interest', title: 'Open interest (USD, recorded)', overlay: false, format: 'usd', needs: 'oi',
    params: [],
    plots: [{ key: 'v', label: 'OI', kind: 'line', color: C.amber }],
    label: () => 'Open Interest',
    calc: (bars, p, ext) => ({ v: ext && ext.oi ? ext.oi : nulls(bars.length) }),
  },
};

/** Default params for an indicator type, merged with (and clamped by) user params. */
export function indicatorParams(type, params = {}) {
  const def = INDICATORS[type];
  if (!def) throw new Error(`unknown indicator: ${type}`);
  const out = {};
  for (const p of def.params) {
    let v = params[p.key];
    if (p.type === 'select') { out[p.key] = p.options.includes(v) ? v : p.def; continue; }
    v = Number(v);
    if (!Number.isFinite(v)) v = p.def;
    if (p.type === 'int') v = Math.round(v);
    out[p.key] = Math.min(p.max, Math.max(p.min, v));
  }
  return out;
}

/**
 * Align an externally sourced series [{ t, value }] (ascending) to bars.
 * mode 'sum': every point is added to the bar whose [t, nextT) interval contains it (funding
 *   settlements per bar). mode 'last': a bar takes the last point inside its interval (levels
 *   such as open interest). Bars with no point inside stay null — nothing is carried forward.
 */
export function alignSeries(bars, points, tfMs, mode = 'last') {
  const out = nulls(bars.length);
  if (!points || !points.length || !bars.length) return out;
  let j = 0;
  for (let i = 0; i < bars.length; i++) {
    const from = bars[i].t, to = i + 1 < bars.length ? Math.min(bars[i + 1].t, from + tfMs) : from + tfMs;
    while (j < points.length && points[j].t < from) j++;
    let k = j, acc = null;
    while (k < points.length && points[k].t < to) {
      const v = points[k].value;
      if (isNum(v)) acc = mode === 'sum' ? (acc == null ? v : acc + v) : v;
      k++;
    }
    out[i] = acc;
    j = k;
  }
  return out;
}

// Signal maths, market regimes and rule-based strategies, shared by the live
// desk, the sandbox strategy books, the backtester, the model and the evolver.
//
// Rules that keep research honest (audit MD-12, QUANT-2, H6):
// - features() must only ever see CLOSED bars. Use closedBars()/featuresFromBars()
//   when the input may contain the still-forming candle.
// - A missing input is null, never 0. A score that needs a missing component is
//   null and the coin is skipped, rather than scored as if the input were neutral.
// - Backtests use fixed, versioned weights (FIXED_WEIGHTS), never weights learned
//   live from trades inside the tested window.
const clamp = (v, a, b) => Math.max(a, Math.min(b, Number.isFinite(+v) ? +v : a));

function stdev(a) {
  const m = a.reduce((x, y) => x + y, 0) / a.length;
  return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / a.length);
}

// Drops bars that have not closed yet. `bars` are { t, closed? } with t the bar
// open time; a bar is closed when the venue says so or when t + tfMs <= now.
function closedBars(bars, now, tfMs) {
  if (!Array.isArray(bars)) return [];
  return bars.filter((b) => b && (b.closed === true || (b.closed !== false && b.t + tfMs <= now)));
}

// Features from hourly closes (needs at least 30; regimes need about 120). The
// caller is responsible for passing closed bars only; see featuresFromBars().
function features(c) {
  const n = c.length;
  if (n < 30) return null;
  const rets = [];
  for (let i = 1; i < n; i++) rets.push(Math.log(c[i] / c[i - 1]));
  const last24 = rets.slice(-24);
  const vol = stdev(last24);
  let g = 0, l = 0;
  for (const r of rets.slice(-14)) r > 0 ? (g += r) : (l -= r);
  // Efficiency ratio over 48h: net move divided by the path travelled. Near 1 = clean trend, near 0.14 = random walk.
  const w = Math.min(48, n - 1);
  let path = 0;
  for (let i = n - w; i < n; i++) path += Math.abs(c[i] - c[i - 1]);
  const er = path ? Math.abs(c[n - 1] - c[n - 1 - w]) / path : 0;
  // Volatility now versus this coin's own normal (median of earlier 24h windows).
  let volRatio = 1;
  if (rets.length >= 120) {
    const hist = [];
    for (let e = rets.length - 24; e >= 24; e -= 24) hist.push(stdev(rets.slice(e - 24, e)));
    hist.sort((a, b) => a - b);
    const med = hist[Math.floor(hist.length / 2)];
    if (med) volRatio = vol / med;
  }
  const r48 = (c[n - 1] / c[n - 1 - w] - 1) * 100;
  const regime = volRatio > 1.8 ? 'high_vol' : er > 0.3 ? (r48 > 0 ? 'trend_up' : 'trend_down') : 'chop';
  return {
    r1h: (c[n - 1] / c[n - 2] - 1) * 100, r4h: (c[n - 1] / c[n - 5] - 1) * 100, r24h: (c[n - 1] / c[n - 25] - 1) * 100,
    vol1h: vol * 100, rsi: l === 0 ? 100 : 100 - 100 / (1 + g / l), er, volRatio, r48, regime,
  };
}

// Features from bars that may include the forming candle (MD-12): the forming
// candle is dropped first, and the result says which bar it was computed from.
function featuresFromBars(bars, { now = Date.now(), tfMs = 3600e3, max = 340 } = {}) {
  const closed = closedBars(bars, now, tfMs).slice(-max);
  const f = features(closed.map((b) => +b.c));
  return f ? { ...f, asOf: closed[closed.length - 1].t + tfMs, bars: closed.length } : null;
}

// The four signal components, each in [-1, 1]. Positive means bullish. Unknown inputs
// give null components, never 0:
// - `coin.fundingApr` null/undefined: funding unknown, fund is null;
// - `news` null/undefined: news unknown (feed down, hour not recorded), news is null. A
//   caller whose news feed is live and simply has no headlines for the coin passes 0;
// - no features and no `coin.chg24h`: momentum unknown, mom is null.
const known = (v) => v != null && v !== '' && Number.isFinite(+v);
function parts(f, coin, news) {
  const fa = coin ? coin.fundingApr : null;
  const chg = coin ? coin.chg24h : null;
  return {
    mom: f ? clamp(f.r4h / Math.max(0.5, f.vol1h * 5), -1, 1) : known(chg) ? clamp(+chg, -12, 12) / 12 * 0.5 : null,
    news: known(news) ? +news : null,
    fund: known(fa) ? clamp(-fa / 60, -1, 1) : null,
    // Without features RSI is unknown; with them, a non-extreme RSI is a real "no signal" (0).
    rsi: !f ? null : f.rsi > 72 || f.rsi < 28 ? clamp((50 - f.rsi) / 40, -1, 1) : 0,
  };
}

const MOM = { mom: 1, news: 0, fund: 0, rsi: 0 };
const REV = { mom: -0.25, news: 0, fund: 0.25, rsi: 0.5 };
// Fixed, versioned composite weights for research (QUANT-2). These are the desk's
// original defaults; live-learned weights are never fed into a backtest.
const FIXED_WEIGHTS = Object.freeze({ id: 'composite-default-v1', asOf: '2026-12-01', w: Object.freeze({ mom: 0.45, news: 0.3, fund: 0.15, rsi: 0.1 }) });
// kind 'weights': one fixed weighting. 'adaptive': momentum in trends, mean reversion in chop, flat in high volatility.
// 'model': trades the trained model's score. w: null means "use the weights passed in" (the desk's, or FIXED_WEIGHTS in research).
const PROFILES = {
  composite: { name: 'Composite rules', kind: 'weights', thr: 0.32, w: null },
  adaptive: { name: 'Regime-aware', kind: 'adaptive', thr: 0.45, trend: { mom: 0.8, news: 0.2, fund: 0, rsi: 0 }, chop: { mom: -0.2, news: 0.2, fund: 0.2, rsi: 0.4 } },
  momentum: { name: 'Momentum only', kind: 'weights', thr: 0.6, w: MOM },
  news: { name: 'News only', kind: 'weights', thr: 0.3, w: { mom: 0, news: 1, fund: 0, rsi: 0 } },
  meanrev: { name: 'Mean reversion', kind: 'weights', thr: 0.3, w: REV },
  model: { name: 'Trained model', kind: 'model', thr: 0.14 },
};
// Rule strategies research replays on every window (news needs recorded history).
const RULE_PROFILES = ['composite', 'adaptive', 'momentum', 'meanrev', 'news'];
const DRIVER = { mom: 'momentum', news: 'news flow', fund: 'funding', rsi: 'RSI extreme' };
// Rule-strategy pacing: wide stops and slow turnover lose far less to fees.
// rulesEveryMin is the decision clock: decisions happen at UTC multiples of it.
const PACE = { stopMult: 6, minStop: 2.5, maxHoldH: 96, cooldownH: 12, rulesEveryMin: 240 };
// Limit entries rest this fraction inside the market (live desk and backtests).
const LIMIT_OFFSET = 0.0002;

// Hyperliquid perp prices carry at most 5 significant figures, so one tick is
// about 1e-4 of the price's leading power of ten.
function tickSize(px) {
  if (!(px > 0)) return 0;
  return 10 ** (Math.floor(Math.log10(px)) - 4);
}

// Weighted score; null when a component with non-zero weight is unknown.
function score(p, w) {
  let s = 0;
  for (const k of ['mom', 'news', 'fund', 'rsi']) {
    const wk = w[k] || 0;
    if (!wk) continue;
    if (p[k] == null) return null;
    s += wk * p[k];
  }
  return s;
}

// Weights a profile uses for one coin, given that coin's regime. `gate` applies the
// regime filter to a plain weighting: no fresh entries in high volatility, momentum
// muted in chop, RSI fades muted in trends.
function weightsFor(P, weights, regime, gate) {
  if (P.kind === 'adaptive') return regime === 'high_vol' ? null : regime === 'chop' ? P.chop : P.trend;
  const w = P.w || weights;
  if (!gate || !regime) return w;
  if (regime === 'high_vol') return null;
  if (regime === 'chop') return { ...w, mom: w.mom * 0.25 };
  return { ...w, rsi: w.rsi * 0.25 };
}

// Score for one row. Returns null when the score cannot be computed (missing model
// prediction, missing input); 0 when the regime gate says "no view".
function scoreRow(P, weights, r, gate) {
  if (P.kind === 'model') return r.ms == null || !Number.isFinite(r.ms) ? null : r.ms;
  const w = weightsFor(P, weights, r.feat && r.feat.regime, gate);
  return w ? score(r.parts, w) : 0;
}

// rows: [{ coin, parts, feat, ms }]. positions: { coin: { coin, side, openedAt } }.
// P is a profile name or a profile object (evolved genomes are objects).
// Time stops apply to every position, scored or not (TRD-14).
function decide(P, weights, rows, positions, now = Date.now(), opt = {}) {
  if (typeof P === 'string') P = PROFILES[P];
  const o = { maxNew: 2, stopMult: 2.6, minStop: 0.8, maxHoldH: 36, tpMult: 2.5, blocked: null, gate: false, ...opt };
  for (const k of ['stopMult', 'minStop', 'maxHoldH', 'tpMult']) if (P[k] != null) o[k] = P[k];
  const gate = o.gate || P.gate;
  const sc = Object.fromEntries(rows.map((r) => [r.coin, scoreRow(P, weights, r, gate)]));
  const out = [];
  const blank = { margin_pct: 0, leverage: 1, stop_pct: 0, take_profit_pct: 0 };
  for (const p of Object.values(positions)) {
    const s = sc[p.coin];
    const dir = p.side === 'long' ? 1 : -1;
    const hours = (now - p.openedAt) / 3600e3;
    const timeUp = hours > o.maxHoldH;
    if (timeUp || (s != null && s * dir < -0.1)) {
      out.push({ coin: p.coin, action: 'close', confidence: 0.6, score: s ?? null, thesis: timeUp ? `Held ${o.maxHoldH}h without resolving` : 'Signal flipped against the position', drivers: [timeUp ? 'time stop' : 'score flip'], ...blank });
    }
  }
  const cands = rows.filter((r) => !positions[r.coin] && r.feat && sc[r.coin] != null && Math.abs(sc[r.coin]) > P.thr && !(o.blocked && o.blocked(r.coin)))
    .sort((a, b) => Math.abs(sc[b.coin]) - Math.abs(sc[a.coin]) || (a.coin < b.coin ? -1 : 1)).slice(0, o.maxNew);
  for (const r of cands) {
    const s = sc[r.coin];
    const stop = clamp(r.feat.vol1h * o.stopMult, o.minStop, 12);
    let top;
    if (P.kind === 'model') top = ['trained model'];
    else {
      const w = weightsFor(P, weights, r.feat.regime, gate) || {};
      top = Object.keys(w).filter((k) => w[k] !== 0).sort((a, b) => Math.abs(w[b] * (r.parts[b] || 0)) - Math.abs(w[a] * (r.parts[a] || 0))).slice(0, 2).map((k) => DRIVER[k]);
    }
    out.push({
      coin: r.coin, action: s > 0 ? 'open_long' : 'open_short', confidence: clamp(Math.abs(s) * 1.4, 0.3, 0.9), score: s,
      margin_pct: 6, leverage: 3, stop_pct: stop, take_profit_pct: stop * o.tpMult,
      thesis: `${P.name}: score ${s.toFixed(2)} in a ${String(r.feat.regime || 'unknown').replace('_', ' ')} market, led by ${top.join(' and ')}`, drivers: top,
    });
  }
  return out;
}

module.exports = {
  clamp, stdev, closedBars, features, featuresFromBars, parts, score, decide, weightsFor, scoreRow, tickSize,
  PROFILES, RULE_PROFILES, DRIVER, PACE, FIXED_WEIGHTS, LIMIT_OFFSET,
};

// A small trained model (logistic regression: will this coin be higher HORIZON
// hours from now?) plus the statistics research uses to judge it honestly.
//
// What changed from the first build (audit H6, QUANT-1, QUANT-3):
// - The dataset has a row for every coin at EVERY hourly close (the UTC decision
//   clock), so the simulator finds a prediction on whichever phase it decides on.
//   Coverage is measured and a gap is an error, not a score of 0.
// - Accuracy is compared with the base rate (majority class), not with 50%.
// - Information coefficient is cross-sectional per period (Spearman across coins
//   at one timestamp), reported with a t-statistic over non-overlapping periods
//   and a block-permutation null distribution from a seeded RNG.
// - Features without coverage in a fold (news before the recorder existed) are
//   dropped for that fold instead of being fitted on a thin slice.
const strategy = require('./strategy');
const { HOUR, DAY, featAt, rowsAt } = require('./backtest');

const clamp = strategy.clamp;
const HORIZON = 8;   // hours ahead the model predicts
const NAMES = ['Momentum 4h', 'Move 1h', 'Move 24h', 'RSI', 'Funding', 'Trend strength', 'Volatility vs normal', 'Bitcoin momentum', 'News score'];
const NEWS = 8, FUND = 4, BTC = 7;

// ------------------------------------------------------------------ statistics
// Seeded PRNG (mulberry32): every random choice in research is reproducible from its stored seed.
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  next.int = (n) => Math.floor(next() * n);
  next.range = (lo, hi) => lo + next() * (hi - lo);
  next.seed = seed >>> 0;
  return next;
}
const newSeed = () => (require('crypto').randomBytes(4).readUInt32LE(0) >>> 0) || 1;

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);
function sd(a) {
  if (a.length < 2) return NaN;
  const m = mean(a);
  return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / (a.length - 1));
}
function tStat(a) { const s = sd(a); return a.length > 1 && s > 0 ? mean(a) / (s / Math.sqrt(a.length)) : null; }

// Standard normal CDF (Abramowitz-Stegun 7.1.26 via erf) and inverse (Acklam).
function normCdf(x) {
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x / 2);
  return 0.5 * (1 + Math.sign(x) * y);
}
function normInv(p) {
  if (p <= 0) return -Infinity;
  if (p >= 1) return Infinity;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  if (p < pl) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - pl) { const q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

function ranks(a) {
  const idx = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]);
  const r = new Array(a.length);
  for (let i = 0; i < idx.length;) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2;
    i = j + 1;
  }
  return r;
}
function pearson(a, b) {
  const n = a.length;
  if (n < 3) return null;
  const ma = mean(a), mb = mean(b);
  let c = 0, va = 0, vb = 0;
  for (let i = 0; i < n; i++) { c += (a[i] - ma) * (b[i] - mb); va += (a[i] - ma) ** 2; vb += (b[i] - mb) ** 2; }
  return va > 0 && vb > 0 ? c / Math.sqrt(va * vb) : null;
}
const spearman = (a, b) => pearson(ranks(a), ranks(b));

// Moments of a return series (for the probabilistic / deflated Sharpe ratio).
function moments(r) {
  const m = mean(r), s = sd(r);
  if (!(s > 0)) return { mean: m, sd: s, skew: 0, kurt: 3 };
  let s3 = 0, s4 = 0;
  for (const x of r) { const z = (x - m) / s; s3 += z ** 3; s4 += z ** 4; }
  return { mean: m, sd: s, skew: s3 / r.length, kurt: s4 / r.length };
}

// Probabilistic Sharpe ratio: P(true per-period Sharpe > sr0) given n observations,
// skew and kurtosis (Bailey & Lopez de Prado). Returns null when undefined.
function psr(returns, sr0 = 0) {
  if (!returns || returns.length < 5) return null;
  const { mean: m, sd: s, skew, kurt } = moments(returns);
  if (!(s > 0)) return null;
  const sr = m / s;
  const den = Math.sqrt(Math.max(1e-12, 1 - skew * sr + (kurt - 1) / 4 * sr * sr));
  return normCdf((sr - sr0) * Math.sqrt(returns.length - 1) / den);
}

// Expected maximum Sharpe among `trials` unskilled strategies whose Sharpe
// estimates have variance srVar; the deflated Sharpe ratio tests against it.
function expectedMaxSharpe(trials, srVar) {
  if (trials <= 1 || !(srVar > 0)) return 0;
  const g = 0.5772156649;
  return Math.sqrt(srVar) * ((1 - g) * normInv(1 - 1 / trials) + g * normInv(1 - 1 / (trials * Math.E)));
}
function deflatedSharpe(returns, { trials, srVar }) {
  const sr0 = expectedMaxSharpe(trials, srVar);
  return { sr0, dsr: psr(returns, sr0) };
}

// ------------------------------------------------------------------ features
// Feature vector. Unknown inputs stay null (missing BTC features, unknown funding or news);
// predict() then gives no prediction for a model that uses that feature.
function vec(f, parts, btc) {
  const v = Math.max(0.3, f.vol1h);
  return [
    parts.mom ?? null, clamp(f.r1h / v / 3, -1, 1), clamp(f.r24h / v / 15, -1, 1), (f.rsi - 50) / 50, parts.fund ?? null,
    f.er * Math.sign(f.r48 || 0), clamp(f.volRatio - 1, -1, 2), btc ? clamp(btc.r4h / Math.max(0.5, btc.vol1h * 5), -1, 1) : null, parts.news ?? null,
  ];
}

// One row per coin at every hourly close D in [from + 1h, end]: features from bars
// closed by D, label = close at D + HORIZON vs close at D (null if not yet known).
// `inU` marks rows whose coin was in the point-in-time universe at D.
function dataset(data, { from = data.tradeFrom, to = data.end } = {}) {
  const coins = Object.keys(data.coins).sort();
  const out = [];
  const universeAt = require('./backtest').universeAt;
  for (let D = from + HOUR; D <= to; D += HOUR) {
    const U = new Set(universeAt(data, D));
    const rows = rowsAt(data, D, coins, null);
    const btc = featAt(data, 'BTC', D);
    for (const r of rows) {
      const cd = data.coins[r.coin];
      const i0 = (D - HOUR - cd.t0) / HOUR, i1 = i0 + HORIZON;
      const now = cd.c[i0], later = i1 < cd.n ? cd.c[i1] : NaN;
      // News is known only for hours the recorder captured for this coin; otherwise the
      // feature is missing (null), and a fold without enough coverage drops it (QUANT-3).
      const x = vec(r.feat, r.parts, btc);
      if (!r.newsKnown) x[NEWS] = null;
      out.push({ t: D, coin: r.coin, x, fwd: Number.isNaN(later) ? null : (later / now - 1) * 100, vol: r.feat.vol1h, inU: U.has(r.coin), newsKnown: r.newsKnown });
    }
  }
  return out;
}

// Logistic regression with fold-local scaling. `drop` lists feature indexes forced
// to zero (not covered in this training window). Standardised inputs are clipped.
function train(rows, { iters = 160, lr = 0.4, l2 = 0.02, drop = [] } = {}) {
  const d = NAMES.length, n = rows.length;
  const mu = new Array(d).fill(0), sdv = new Array(d).fill(0);
  for (const r of rows) for (let j = 0; j < d; j++) mu[j] += r.x[j] / n;
  for (const r of rows) for (let j = 0; j < d; j++) sdv[j] += (r.x[j] - mu[j]) ** 2 / n;
  for (let j = 0; j < d; j++) sdv[j] = Math.sqrt(sdv[j]) || 1;
  for (const j of drop) { mu[j] = 0; sdv[j] = 1; }
  const keep = new Array(d).fill(true);
  for (const j of drop) keep[j] = false;
  const X = rows.map((r) => r.x.map((v, j) => (keep[j] ? clamp((v - mu[j]) / sdv[j], -5, 5) : 0)));
  const y = rows.map((r) => (r.fwd > 0 ? 1 : 0));
  const w = new Array(d).fill(0);
  let b = 0;
  for (let it = 0; it < iters; it++) {
    const g = new Array(d).fill(0);
    let gb = 0;
    for (let i = 0; i < n; i++) {
      let z = b;
      for (let j = 0; j < d; j++) z += w[j] * X[i][j];
      const e = 1 / (1 + Math.exp(-z)) - y[i];
      for (let j = 0; j < d; j++) g[j] += e * X[i][j];
      gb += e;
    }
    for (let j = 0; j < d; j++) w[j] = keep[j] ? w[j] - lr * (g[j] / n + l2 * w[j]) : 0;
    b -= lr * gb / n;
  }
  return { w, b, mu, sd: sdv, dropped: drop.slice() };
}

function predict(m, x) {
  let z = m.b;
  for (let j = 0; j < x.length; j++) {
    if (!m.w[j]) continue;
    const v = x[j];
    if (v == null || !Number.isFinite(v)) return null;   // a needed input is missing: no prediction
    z += m.w[j] * clamp((v - m.mu[j]) / m.sd[j], -5, 5);
  }
  return 1 / (1 + Math.exp(-z));
}

const complete = (r, drop) => r.x.every((v, j) => drop.includes(j) || (v != null && Number.isFinite(v)));

// Which features have coverage in a set of training rows (QUANT-3): news counts only
// where the recorder actually captured it; funding where a settlement existed.
function droppedFeatures(rows) {
  const drop = [];
  const newsCov = rows.length ? rows.filter((r) => r.newsKnown).length / rows.length : 0;
  if (newsCov < 0.95) drop.push(NEWS);
  const fundCov = rows.length ? rows.filter((r) => r.x[FUND] != null).length / rows.length : 0;
  if (fundCov < 0.95) drop.push(FUND);
  const btcCov = rows.length ? rows.filter((r) => r.x[BTC] != null).length / rows.length : 0;
  if (btcCov < 0.95) drop.push(BTC);
  return { drop, coverage: { news: +newsCov.toFixed(4), funding: +fundCov.toFixed(4), btc: +btcCov.toFixed(4) } };
}

// Expanding-window walk-forward on UTC-day-anchored folds. Train on universe rows
// whose label ended before the fold (purge = HORIZON), predict every row of the fold.
function walkForward(rows, { trainDays = 75, testDays = 25, minTrain = 1000 } = {}) {
  const labelled = rows.filter((r) => r.fwd != null);
  if (labelled.length < minTrain * 2) throw new Error(`Not enough labelled history to train a model yet (${labelled.length} rows, need ${minTrain * 2})`);
  const t0 = Math.min(...rows.map((r) => r.t)), t1 = Math.max(...rows.map((r) => r.t));
  const oosFrom = Math.ceil((t0 + trainDays * DAY) / DAY) * DAY;
  const preds = new Map();
  const folds = [];
  for (let start = oosFrom; start <= t1; start += testDays * DAY) {
    const end = start + testDays * DAY;
    const trRaw = labelled.filter((r) => r.inU && r.t + HORIZON * HOUR <= start);
    const { drop, coverage } = droppedFeatures(trRaw);
    const tr = trRaw.filter((r) => complete(r, drop));
    if (tr.length < minTrain) throw new Error(`Fold starting ${new Date(start).toISOString().slice(0, 10)} has only ${tr.length} complete training rows`);
    const m = train(tr, { drop });
    let n = 0, missing = 0;
    for (const r of rows) {
      if (r.t < start || r.t >= end) continue;
      n++;
      const p = complete(r, drop) ? predict(m, r.x) : null;
      // null = "no prediction: an input this fold needs is missing" (a data gap the
      // simulator counts as an incomplete row). An absent key would be a clock error.
      if (p == null) { missing++; preds.set(r.coin + '|' + r.t, null); continue; }
      r.p = p; r.fold = folds.length;
      preds.set(r.coin + '|' + r.t, 2 * p - 1);
    }
    folds.push({ start, end: Math.min(end, t1 + HOUR), trainRows: tr.length, testRows: n, missing, dropped: drop.map((j) => NAMES[j]), coverage, w: m.w.map((x) => +x.toFixed(4)) });
  }
  return { preds, folds, oosFrom };
}

// Out-of-sample validation on universe rows with a known label and a prediction.
function validate(rows, { seed = 1, permutations = 200, blockH = 24, horizonH = HORIZON, minCoins = 5 } = {}) {
  const oos = rows.filter((r) => r.inU && r.fwd != null && r.p != null);
  if (!oos.length) return { samples: 0 };
  const up = oos.filter((r) => r.fwd > 0).length / oos.length;
  const acc = oos.filter((r) => (r.p > 0.5) === (r.fwd > 0)).length / oos.length;
  const majority = Math.max(up, 1 - up);
  // Per-period cross-sectional IC on a non-overlapping grid (labels span horizonH hours).
  const byT = new Map();
  for (const r of oos) (byT.get(r.t) || byT.set(r.t, []).get(r.t)).push(r);
  const grid = [...byT.keys()].filter((t) => (t / HOUR) % horizonH === 0).sort((a, b) => a - b);
  const icAt = (t, predOf) => {
    const g = byT.get(t);
    const ps = [], ys = [];
    for (const r of g) { const p = predOf(r); if (p == null) continue; ps.push(p); ys.push(r.fwd / Math.max(0.3, r.vol)); }
    return ps.length >= minCoins ? spearman(ps, ys) : null;
  };
  const ics = grid.map((t) => icAt(t, (r) => r.p)).filter((x) => x != null);
  const icMean = mean(ics), icT = tStat(ics);
  // Block-permutation null: whole blocks of time are shuffled jointly across coins, which
  // keeps the autocorrelation and cross-coin structure of the predictions but breaks
  // their alignment with what followed.
  const R = rng(seed);
  const blocks = [];
  for (const t of grid) { const k = Math.floor(t / (blockH * HOUR)); if (!blocks.length || blocks[blocks.length - 1].k !== k) blocks.push({ k, ts: [] }); blocks[blocks.length - 1].ts.push(t); }
  const predIndex = new Map(oos.map((r) => [r.coin + '|' + r.t, r.p]));
  const nullMeans = [];
  for (let i = 0; i < permutations && blocks.length > 1; i++) {
    const perm = blocks.map((_, j) => j);
    for (let j = perm.length - 1; j > 0; j--) { const k = R.int(j + 1); [perm[j], perm[k]] = [perm[k], perm[j]]; }
    // Map each timestamp to the timestamp at the same offset inside its permuted block.
    const map = new Map();
    blocks.forEach((b, j) => { const src = blocks[perm[j]]; b.ts.forEach((t, q) => map.set(t, src.ts[q % src.ts.length])); });
    const v = grid.map((t) => icAt(t, (r) => { const p = predIndex.get(r.coin + '|' + map.get(t)); return p == null ? null : p; })).filter((x) => x != null);
    if (v.length) nullMeans.push(mean(v));
  }
  const pPerm = nullMeans.length ? (1 + nullMeans.filter((x) => x >= icMean).length) / (nullMeans.length + 1) : null;
  const top = [...oos].sort((a, b) => Math.abs(b.p - 0.5) - Math.abs(a.p - 0.5)).slice(0, Math.ceil(oos.length / 5));
  const sortedNull = nullMeans.slice().sort((a, b) => a - b);
  const q = (p) => (sortedNull.length ? sortedNull[Math.min(sortedNull.length - 1, Math.floor(p * sortedNull.length))] : null);
  return {
    samples: oos.length, timestamps: byT.size, baseRateUp: up, majorityAccuracy: majority, accuracy: acc, accuracyEdge: acc - majority,
    topAccuracy: top.filter((r) => (r.p > 0.5) === (r.fwd > 0)).length / (top.length || 1),
    ic: { mean: icMean, sd: sd(ics), t: icT, periods: ics.length, gridH: horizonH, method: 'Spearman across coins per timestamp, non-overlapping 8h grid' },
    null: { method: `block permutation (${blockH}h blocks, joint across coins)`, permutations: nullMeans.length, seed: R.seed, p: pPerm, q05: q(0.05), q50: q(0.5), q95: q(0.95) },
  };
}

// The model gate. Every prong is stated so the UI can show which one failed.
function gate(v, sims, manifest = null) {
  const checks = [
    { name: 'accuracy beats the base rate', pass: v.accuracyEdge > 0, value: v.accuracyEdge, limit: '> 0' },
    { name: 'per-period IC t-stat', pass: v.ic.t != null && v.ic.t >= 2, value: v.ic.t, limit: '>= 2' },
    { name: 'block-permutation p-value', pass: v.null.p != null && v.null.p <= 0.05, value: v.null.p, limit: '<= 0.05' },
    { name: 'out-of-sample return (mean of phases)', pass: sims.returnPct > 0, value: sims.returnPct, limit: '> 0' },
    { name: 'phases profitable', pass: sims.positivePhases === sims.phaseCount, value: `${sims.positivePhases}/${sims.phaseCount}`, limit: 'all' },
    { name: 'trades per phase', pass: sims.trades >= 30, value: sims.trades, limit: '>= 30' },
  ];
  // H8: a model validated on a dataset with coverage gaps is not validated.
  if (manifest) checks.push({ name: 'dataset complete', pass: !!manifest.complete, value: manifest.complete ? 'complete' : `${(manifest.errors || []).length} load error(s), 1h ${((manifest.coverage && manifest.coverage.bars1h) * 100).toFixed(1)}%, funding ${((manifest.coverage && manifest.coverage.funding) * 100).toFixed(1)}%`, limit: 'no load errors, >= 99% coverage' });
  return { validated: checks.every((c) => c.pass), checks };
}

module.exports = {
  NAMES, HORIZON, vec, dataset, train, predict, walkForward, validate, gate, droppedFeatures,
  rng, newSeed, mean, sd, tStat, normCdf, normInv, spearman, pearson, ranks, moments, psr, expectedMaxSharpe, deflatedSharpe,
};

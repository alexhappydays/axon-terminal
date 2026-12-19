'use strict';
// TREND desk: time-series trend following on crypto perpetuals, the strategy with the strongest evidence
// we found (docs/TREND.md). Pure functions shared by the desk (./desk.js) and the backtest
// (scripts/trend_backtest.js), so the paper book, the in-app research and the recorded research use the
// same signal, sizing and cost rules.
//
// The rule, per coin, from CLOSED daily bars only (UTC days):
//   signal = average of five votes: close above its 20-, 50- and 100-day averages, and 30- and 90-day
//            returns above zero. Each vote is +1, or -1 (long/short) / 0 (long-only) when it fails.
//   size   = signal x (vol target / the coin's 30-day realised volatility) / number of coins,
//            then all coins scaled down together so gross exposure <= the leverage cap.
// Positions are rebalanced once a day after the UTC close; small changes are skipped to save fees.
//
// Units: returns and costs are fractions; money is USD; vol is annualised (365 days).

const SMA_N = Object.freeze([20, 50, 100]);
const MOM_N = Object.freeze([30, 90]);
const VOL_N = 30;
const MIN_BARS = 101;                      // enough closed bars for the 100-day average and 30-day vol
const LEV_MAX = 3;                         // hard ceiling on gross exposure (the NT desk's old ceiling)

// Pre-registered universes (2026-12-18). Majors: validated 2014-2026 (research.js). Memes: Hyperliquid's
// liquid memecoin perps; validated only in the app from Hyperliquid's own history (see the desk).
const SLEEVES = Object.freeze({
  majors: { label: 'Majors', coins: ['BTC', 'ETH', 'SOL'] },
  memes: { label: 'Memecoins', coins: ['DOGE', 'kPEPE', 'kBONK', 'WIF', 'FARTCOIN', 'POPCAT', 'PENGU', 'TRUMP', 'SPX'] },
});

// Hyperliquid costs: taker 0.045% + ~0.02% slippage per side. Funding: longs pay ~10%/yr on average
// (Hyperliquid's base rate is ~11%), shorts assumed to receive 5%. The desk charges the live hourly rate.
const COSTS = Object.freeze({ tradeFrac: 0.00065, fundLongApr: 0.10, fundShortApr: -0.05 });

const DEFAULTS = Object.freeze({
  majors: { enabled: true, longShort: true, volTarget: 0.6, maxGross: 2, minTradeFrac: 0.1, startCash: 10000 },
  // Memes: long/short at 1x gross (2026-12-19, Hyperliquid history run by the owner): after Jul 2025 long-only
  // lost 18.7%/yr, long/short made 5.9%/yr. Weak evidence, so half the majors' leverage (shorts can squeeze).
  memes: { enabled: true, longShort: true, volTarget: 0.6, maxGross: 1, minTradeFrac: 0.1, startCash: 10000 },
});

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, lo, hi, d) => Math.min(hi, Math.max(lo, num(v, d)));
/** Per-sleeve settings: bounded, unknown fields dropped. */
function clampCfg(c = {}, d = DEFAULTS.majors) {
  return {
    enabled: typeof c.enabled === 'boolean' ? c.enabled : d.enabled,
    longShort: typeof c.longShort === 'boolean' ? c.longShort : d.longShort,
    volTarget: clamp(c.volTarget, 0.1, 1.5, d.volTarget),
    maxGross: clamp(c.maxGross, 0.25, LEV_MAX, d.maxGross),
    minTradeFrac: clamp(c.minTradeFrac, 0, 0.5, d.minTradeFrac),
    startCash: clamp(c.startCash, 100, 10e6, d.startCash),
  };
}

/* ------------------------------------------------------------------ signal */
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
function sd(a) { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); }
/**
 * closes: daily closes, oldest first, the last one the most recent CLOSED day. Returns
 * { score -1..1, votes: { sma20, sma50, sma100, mom30, mom90 }, vol (annualised) } or null if too short.
 */
function signal(closes, longShort) {
  const n = closes.length;
  if (n < MIN_BARS) return null;
  const last = closes[n - 1];
  const no = longShort ? -1 : 0;
  const votes = {};
  for (const N of SMA_N) votes[`sma${N}`] = last > mean(closes.slice(n - N)) ? 1 : no;
  for (const N of MOM_N) votes[`mom${N}`] = last / closes[n - 1 - N] > 1 ? 1 : no;
  const rets = [];
  for (let k = n - VOL_N; k < n; k++) rets.push(closes[k] / closes[k - 1] - 1);
  const vol = sd(rets) * Math.sqrt(365);
  const score = Object.values(votes).reduce((a, b) => a + b, 0) / (SMA_N.length + MOM_N.length);
  return { score, votes, vol };
}
/**
 * Target weights (fraction of sleeve equity, + long / - short) from per-coin signals.
 * sigs: { coin: signal() | null }. Coins with no signal get 0.
 */
function targets(sigs, { volTarget, maxGross }) {
  const live = Object.entries(sigs).filter(([, s]) => s && s.vol > 0);
  const w = {};
  for (const [c] of Object.entries(sigs)) w[c] = 0;
  if (!live.length) return { weights: w, gross: 0, scale: 1 };
  for (const [c, s] of live) w[c] = (s.score * volTarget) / s.vol / live.length;
  const g = Object.values(w).reduce((a, b) => a + Math.abs(b), 0);
  const scale = g > maxGross ? maxGross / g : 1;
  for (const c of Object.keys(w)) w[c] *= scale;
  return { weights: w, gross: g * scale, scale };
}

/* ------------------------------------------------------------------ backtest */
/**
 * series: { coin: [{ t (day start ms) | date, c }] } daily, oldest first. Holds weights decided at the close
 * of day j over day j+1. Costs: trading on weight changes, funding on held weight. Returns daily net
 * sleeve returns with dates, stats and per-year results.
 */
function backtest(series, cfg, { from = null, to = null, costs = COSTS } = {}) {
  const C = clampCfg(cfg);
  const key = (b) => b.date || new Date(b.t).toISOString().slice(0, 10);
  const idx = {}, closes = {};
  for (const [coin, bars] of Object.entries(series)) { idx[coin] = new Map(bars.map((b, i) => [key(b), i])); closes[coin] = bars.map((b) => b.c); }
  const dates = [...new Set(Object.values(series).flatMap((bars) => bars.map(key)))].sort();
  let pos = {};
  const out = [];
  for (const d of dates) {
    const sigs = {};
    for (const coin of Object.keys(series)) {
      const i = idx[coin].get(d);
      sigs[coin] = i == null || i < MIN_BARS ? null : signal(closes[coin].slice(0, i), C.longShort);   // closes up to day i-1
    }
    const { weights } = targets(sigs, C);
    let r = 0;
    for (const coin of Object.keys(series)) {
      const i = idx[coin].get(d);
      const prev = pos[coin] || 0;
      let wt = weights[coin] || 0;
      if (Math.abs(wt - prev) < C.minTradeFrac * Math.abs(wt) && Math.sign(wt) === Math.sign(prev)) wt = prev;   // skip small changes
      if (i == null || i < 1) { pos[coin] = i == null ? prev : wt; continue; }
      const ret = closes[coin][i] / closes[coin][i - 1] - 1;
      const fund = wt > 0 ? costs.fundLongApr / 365 : costs.fundShortApr / 365;
      r += wt * ret - Math.abs(wt - prev) * costs.tradeFrac - Math.abs(wt) * fund;
      pos[coin] = wt;
    }
    if ((from && d < from) || (to && d > to)) continue;
    out.push({ date: d, r: Math.max(-1, r) });
  }
  const live = out.slice(out.findIndex((x) => x.r !== 0) >= 0 ? out.findIndex((x) => x.r !== 0) : 0);
  return { days: live, stats: stats(live.map((x) => x.r)), years: yearly(live) };
}
function stats(rets, perYear = 365) {
  const n = rets.length;
  if (!n) return null;
  let eq = 1, peak = 1, mdd = 0;
  for (const x of rets) { eq *= 1 + x; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq / peak - 1); }
  const m = mean(rets), s = sd(rets), years = n / perYear;
  return { n, total: eq - 1, cagr: eq > 0 ? eq ** (1 / years) - 1 : -1, vol: s * Math.sqrt(perYear), sharpe: s ? (m / s) * Math.sqrt(perYear) : null, maxDD: mdd };
}
function yearly(days) {
  const y = {};
  for (const d of days) { const k = d.date.slice(0, 4); y[k] = (y[k] ?? 1) * (1 + d.r); }
  return Object.fromEntries(Object.entries(y).map(([k, v]) => [k, v - 1]));
}
/** Daily CSV (Date + Close columns, any case) -> [{ date, c }]. */
function parseCsv(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim());
  const head = lines[0].split(',').map((x) => x.trim().toLowerCase().replace(/[^a-z]/g, ''));
  const di = ['date', 'timestamp', 'time'].map((k) => head.indexOf(k)).find((i) => i >= 0) ?? -1;
  const ci = ['close', 'adjclose', 'price'].map((k) => head.indexOf(k)).find((i) => i >= 0) ?? -1;
  if (di < 0 || ci < 0) throw new Error('the CSV needs Date and Close columns');
  const by = new Map();
  for (const l of lines.slice(1)) { const f = l.split(','); const date = String(f[di]).trim().slice(0, 10); const c = Number(f[ci]); if (/^\d{4}-\d{2}-\d{2}$/.test(date) && c > 0) by.set(date, { date, c }); }
  return [...by.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

module.exports = { SMA_N, MOM_N, VOL_N, MIN_BARS, LEV_MAX, SLEEVES, COSTS, DEFAULTS, clampCfg, signal, targets, backtest, stats, yearly, parseCsv };

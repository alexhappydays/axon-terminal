// MARKETS (F2): scanner, heatmaps, order flow, funding, whales, correlation, calendar.
// Everything shown is computed from hub data (ctx, mids, funding rows, universe, candles,
// book and trade streams) and labelled with its source, window and threshold. Nothing is
// estimated or filled in: a value that is not available is shown as unavailable.
import {
  h, mountKids, setText, fmtPx, fmtNum, fmtPct, fmtBps, fmtUsd, fmtBig, fmtAge, fmtTime, fmtDate, fmtDateTime,
  bus, state, invoke, select, uiGet, uiSet, registerView, showView, toast, logo, perFrame,
} from '../ui/core.js';
import { buildLiq, enterLiq, leaveLiq, pollLiq, renderLiq, buildFp, enterFp, leaveFp, pollFp, renderFp } from './liqflow.js';

export const HOUR = 3600e3;
const MIN = 60e3;

// =====================================================================================
// Pure analytics (exported for tests; no DOM access)
// =====================================================================================

// Squarified treemap (ported from the baseline charts.js). items: [{ v, ... }] with v > 0.
export function treemap(items, w, h) {
  const list = items.filter((i) => i.v > 0).sort((a, b) => b.v - a.v);
  const total = list.reduce((a, b) => a + b.v, 0);
  if (!total || w <= 0 || h <= 0) return [];
  let rest = list.map((i) => ({ ...i, a: (i.v / total) * w * h }));
  const out = [];
  let rx = 0, ry = 0, rw = w, rh = h;
  while (rest.length) {
    const short = Math.min(rw, rh);
    let row = [], best = Infinity, n = 0;
    while (n < rest.length) {
      const test = row.concat(rest[n]);
      const s = test.reduce((a, b) => a + b.a, 0);
      const mxA = Math.max(...test.map((t) => t.a)), mnA = Math.min(...test.map((t) => t.a));
      const worst = Math.max((short * short * mxA) / (s * s), (s * s) / (short * short * mnA));
      if (worst > best) break;
      best = worst; row = test; n++;
    }
    const s = row.reduce((a, b) => a + b.a, 0);
    if (rw >= rh) {
      const cw = s / rh; let cy = ry;
      for (const r of row) { const ch = r.a / cw; out.push({ ...r, x: rx, y: cy, w: cw, h: ch }); cy += ch; }
      rx += cw; rw -= cw;
    } else {
      const ch = s / rw; let cx = rx;
      for (const r of row) { const cw = r.a / ch; out.push({ ...r, x: cx, y: ry, w: cw, h: ch }); cx += cw; }
      ry += ch; rh -= ch;
    }
    rest = rest.slice(row.length);
  }
  return out;
}

// Two-level treemap (sector mode): groups [{ key, items: [{ v }] }] -> group rects with inner tiles.
export function nestTreemap(groups, w, h, head = 15) {
  const gs = treemap(groups.map((g) => ({ ...g, v: g.items.reduce((a, b) => a + (b.v > 0 ? b.v : 0), 0) })), w, h);
  return gs.map((g) => {
    const hh = g.h > head * 2.2 && g.w > 40 ? head : 0;
    const tiles = treemap(g.items, g.w, g.h - hh).map((t) => ({ ...t, x: t.x + g.x, y: t.y + g.y + hh }));
    return { ...g, head: hh, tiles };
  });
}

// Diverging colour for performance: v in [-1, 1] (already scaled). Red down, green up, dark at zero.
export function heatColor(v) {
  if (v == null || !Number.isFinite(v)) return '#15171b';
  const a = Math.min(1, Math.abs(v));
  const base = [24, 27, 32], to = v >= 0 ? [18, 170, 110] : [205, 44, 56];
  const c = base.map((b, i) => Math.round(b + (to[i] - b) * Math.pow(a, 0.7)));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}
// Diverging colour for funding (blue = shorts pay, orange = longs pay) so it never reads as price.
export function fundColor(v) {
  if (v == null || !Number.isFinite(v)) return '#15171b';
  const a = Math.min(1, Math.abs(v));
  const base = [24, 27, 32], to = v >= 0 ? [214, 120, 24] : [40, 120, 220];
  const c = base.map((b, i) => Math.round(b + (to[i] - b) * Math.pow(a, 0.7)));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}
// Sequential colour for volatility: dark -> amber -> white-hot.
export function seqColor(v) {
  if (v == null || !Number.isFinite(v)) return '#15171b';
  const a = Math.max(0, Math.min(1, v));
  const stops = [[24, 27, 32], [120, 70, 10], [245, 166, 35], [255, 236, 190]];
  const x = a * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(x)), f = x - i;
  const c = stops[i].map((s, k) => Math.round(s + (stops[i + 1][k] - s) * f));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

export function median(arr) {
  const a = arr.filter(Number.isFinite).slice().sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

export function ema(values, n) {
  const out = new Array(values.length).fill(null);
  if (values.length < n) return out;
  let e = mean(values.slice(0, n));
  out[n - 1] = e;
  const k = 2 / (n + 1);
  for (let i = n; i < values.length; i++) { e = values[i] * k + e * (1 - k); out[i] = e; }
  return out;
}

// Only bars that are closed: the hub marks the forming bar closed:false; also guard on time.
export function closedBars(bars, tfMs, now) {
  return (bars || []).filter((b) => b && b.closed !== false && b.t + tfMs <= now)
    .map((b) => ({ t: +b.t, o: +b.o, h: +b.h, l: +b.l, c: +b.c, v: +b.v }))
    .filter((b) => Number.isFinite(b.c) && b.c > 0);
}
const notional = (b) => b.v * ((b.h + b.l + b.c) / 3);

// Statistics over real 1h candles that the scanner, heatmap (1h/4h/volatility) and correlation use.
export function barStats(bars, now) {
  const c = closedBars(bars, HOUR, now);
  const n = c.length;
  if (n < 50) return { n, insufficient: true };
  const last = c[n - 1];
  const prior48 = c.slice(n - 49, n - 1);
  const medN = median(prior48.map(notional));
  const tr = c.map((b, i) => (i ? Math.max(b.h - b.l, Math.abs(b.h - c[i - 1].c), Math.abs(b.l - c[i - 1].c)) : b.h - b.l));
  const atr6 = mean(tr.slice(n - 6)), atr42 = mean(tr.slice(n - 48, n - 6));
  const closes = c.map((b) => b.c);
  const e9 = ema(closes, 9), e21 = ema(closes, 21);
  let cross = null;
  for (let k = 0; k < 3; k++) {
    const i = n - 1 - k;
    const d1 = e9[i] - e21[i], d0 = e9[i - 1] - e21[i - 1];
    if (Number.isFinite(d1) && Number.isFinite(d0) && Math.sign(d1) !== Math.sign(d0) && d1 !== 0) { cross = { dir: Math.sign(d1), barsAgo: k, t: c[i].t }; break; }
  }
  const ret = (k) => (n > k ? (closes[n - 1] / closes[n - 1 - k] - 1) * 100 : null);
  const hi48 = Math.max(...prior48.map((b) => b.h)), lo48 = Math.min(...prior48.map((b) => b.l));
  const n6 = c.slice(n - 6).reduce((a, b) => a + notional(b), 0);
  const prior42 = c.slice(n - 48, n - 6).reduce((a, b) => a + notional(b), 0) / 7;
  const lr = [];
  for (let i = n - 24; i < n; i++) lr.push(Math.log(closes[i] / closes[i - 1]));
  const m = mean(lr), sd = Math.sqrt(lr.reduce((a, x) => a + (x - m) ** 2, 0) / (lr.length - 1));
  return {
    n, lastT: last.t, last: last.c,
    lastNotional: notional(last), medNotional: medN, volRatio: medN > 0 ? notional(last) / medN : null,
    atr6, atr42, atrRatio: atr42 > 0 ? atr6 / atr42 : null,
    cross, roc4: ret(4), ret1h: ret(1), ret4h: ret(4), ret24h: ret(24),
    hi48, lo48,
    brkUp: last.c > hi48, brkDn: last.c < lo48,
    distHiPct: ((hi48 - last.c) / hi48) * 100, distLoPct: ((last.c - lo48) / lo48) * 100,
    n6, prior6: prior42, liqRatio: prior42 > 0 ? n6 / prior42 : null,
    rv24: sd * Math.sqrt(24 * 365) * 100,
  };
}

// Change of a sampled series over a window ending at its newest sample. series: [{ t, v }] ascending.
// Returns null when the newest sample is stale or the series does not cover the window.
export function windowChange(series, windowMs, now, maxAgeMs = 90e3) {
  if (!series || series.length < 2) return null;
  const last = series[series.length - 1];
  if (now - last.t > maxAgeMs) return null;
  const target = last.t - windowMs;
  if (series[0].t > target) return null;
  let lo = 0, hi = series.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (series[mid].t <= target) lo = mid; else hi = mid - 1; }
  const first = series[lo];
  if (!(first.v > 0)) return null;
  return { pct: (last.v / first.v - 1) * 100, t0: first.t, t1: last.t, v0: first.v, v1: last.v };
}

// Thresholds are shown verbatim in each scanner panel header.
export const THRESH = {
  volRatio: 3.0, move5: 1.0, move15: 2.0, atrRatio: 1.8, liqHi: 2.0, liqLo: 0.5, brkNear: 0.5,
  xexBps: 25, xexMaxAgeMs: 10e3, fundApr: 50, fundGap: 25, oiPct: 2.0, oiWindowMs: 15 * MIN,
};
export const SCAN = [
  { id: 'volume', title: 'Unusual volume', thr: `1h notional ≥ ${THRESH.volRatio.toFixed(1)}× median of prior 48 bars`, src: 'Hyperliquid 1h candles' },
  { id: 'move', title: 'Sudden moves', thr: `|Δ| ≥ ${THRESH.move5}% in 5m or ≥ ${THRESH.move15}% in 15m`, src: 'live mids sampled in this session' },
  { id: 'vol', title: 'Volatility expansion', thr: `ATR(6h) ≥ ${THRESH.atrRatio}× ATR(prior 42h)`, src: 'Hyperliquid 1h candles' },
  { id: 'mom', title: 'Momentum change', thr: 'EMA9/21 cross ≤ 3 bars ago, 4h ROC agrees', src: 'Hyperliquid 1h candles' },
  { id: 'liq', title: 'Liquidity change', thr: `6h notional ≥ ${THRESH.liqHi}× or ≤ ${THRESH.liqLo}× prior-42h 6h avg`, src: 'Hyperliquid 1h candles' },
  { id: 'brk', title: 'Breakout candidates', thr: `close beyond 48h high/low or within ${THRESH.brkNear}%`, src: 'Hyperliquid 1h candles' },
  { id: 'xex', title: 'Cross-exchange gaps', thr: `|spot − HL mid| ≥ ${THRESH.xexBps}bp, quotes < 10s`, src: 'hub quotes (Coinbase, Kraken, Binance.US vs HL)' },
  { id: 'fund', title: 'Funding abnormalities', thr: `|HL est| ≥ ${THRESH.fundApr}% APR or |HL − CEX| ≥ ${THRESH.fundGap} pts`, src: 'HL ctx estimate + predictedFundings' },
  { id: 'oi', title: 'Open interest change', thr: `|ΔOI| ≥ ${THRESH.oiPct}% of contracts in 15m`, src: 'HL ctx samples in this session' },
];

// Runs every scanner category. Inputs are plain data so this is testable:
//  ctx: { [coin]: ctx }, px: Map(asset -> [{t,v}]), oi: Map(asset -> [{t,v}]) (contracts),
//  stats: { [asset]: barStats }, basis: { [asset]: { refPx, spreads: [{ v, bps, t?, stale? }] } } | null,
//  funding: [{ coin, hl, bin, bybit }], basisError, now.
export function runScanner({ ctx = {}, px = new Map(), oi = new Map(), stats = {}, basis = null, basisError = null, basisWait = 'waiting for the first basis snapshot', funding = [], now = Date.now(), sessionStart = now }) {
  const out = {};
  const T = THRESH;
  const st = Object.entries(stats).filter(([, s]) => s && !s.insufficient);
  const barsNote = `${st.length} coins with ≥ 50 closed 1h bars`;
  const sortAbs = (rows) => rows.sort((a, b) => Math.abs(b.value) - Math.abs(a.value)).slice(0, 14);
  const barStatus = st.length ? 'ok' : 'warming';

  out.volume = { status: barStatus, note: barsNote, rows: sortAbs(st.filter(([, s]) => s.volRatio >= T.volRatio)
    .map(([a, s]) => ({ asset: a, value: s.volRatio, text: `${s.volRatio.toFixed(1)}×`, detail: `${fmtBig(s.lastNotional)} vs med ${fmtBig(s.medNotional)}`, dir: Math.sign(s.ret1h || 0), t: s.lastT + HOUR }))) };

  out.vol = { status: barStatus, note: barsNote, rows: sortAbs(st.filter(([, s]) => s.atrRatio >= T.atrRatio)
    .map(([a, s]) => ({ asset: a, value: s.atrRatio, text: `${s.atrRatio.toFixed(2)}×`, detail: `rv24 ${s.rv24.toFixed(0)}%`, dir: Math.sign(s.ret4h || 0), t: s.lastT + HOUR }))) };

  out.mom = { status: barStatus, note: barsNote, rows: sortAbs(st.filter(([, s]) => s.cross && Math.sign(s.roc4) === s.cross.dir)
    .map(([a, s]) => ({ asset: a, value: s.roc4, text: fmtPct(s.roc4, 2), detail: `${s.cross.dir > 0 ? 'bull' : 'bear'} cross ${s.cross.barsAgo}b ago`, dir: s.cross.dir, t: s.cross.t + HOUR }))) };

  out.liq = { status: barStatus, note: barsNote, rows: sortAbs(st.filter(([, s]) => s.liqRatio != null && (s.liqRatio >= T.liqHi || s.liqRatio <= T.liqLo))
    .map(([a, s]) => ({ asset: a, value: s.liqRatio >= 1 ? s.liqRatio : -1 / s.liqRatio, text: `${s.liqRatio.toFixed(2)}×`, detail: `${s.liqRatio >= 1 ? 'surge' : 'drying up'} ${fmtBig(s.n6)} / 6h`, dir: s.liqRatio >= 1 ? 1 : -1, t: s.lastT + HOUR }))) };

  const brk = [];
  for (const [a, s] of st) {
    if (s.brkUp) brk.push({ asset: a, value: 100 + (-s.distHiPct), text: 'BREAKOUT ↑', detail: `> 48h high ${fmtPx(s.hi48)}`, dir: 1, t: s.lastT + HOUR });
    else if (s.brkDn) brk.push({ asset: a, value: 100 + (-s.distLoPct), text: 'BREAKDOWN ↓', detail: `< 48h low ${fmtPx(s.lo48)}`, dir: -1, t: s.lastT + HOUR });
    else if (s.distHiPct <= T.brkNear) brk.push({ asset: a, value: T.brkNear - s.distHiPct, text: `${s.distHiPct.toFixed(2)}% ↑`, detail: `to 48h high ${fmtPx(s.hi48)}`, dir: 1, t: s.lastT + HOUR });
    else if (s.distLoPct <= T.brkNear) brk.push({ asset: a, value: T.brkNear - s.distLoPct, text: `${s.distLoPct.toFixed(2)}% ↓`, detail: `to 48h low ${fmtPx(s.lo48)}`, dir: -1, t: s.lastT + HOUR });
  }
  out.brk = { status: barStatus, note: barsNote, rows: brk.sort((a, b) => b.value - a.value).slice(0, 14) };

  // Sudden moves from live mid samples.
  // 'since' is when sampling began (the view subscribes when it is first opened), not app start.
  let cover = 0, firstPx = Infinity;
  const moves = [];
  for (const [a, s] of px) {
    if (!s.length) continue;
    cover = Math.max(cover, s[s.length - 1].t - s[0].t);
    firstPx = Math.min(firstPx, s[0].t);
    const c5 = windowChange(s, 5 * MIN, now), c15 = windowChange(s, 15 * MIN, now);
    if (c5 && Math.abs(c5.pct) >= T.move5) moves.push({ asset: a, value: c5.pct, text: fmtPct(c5.pct, 2), detail: `5m ${fmtPx(c5.v0)}→${fmtPx(c5.v1)}`, dir: Math.sign(c5.pct), t: c5.t1 });
    else if (c15 && Math.abs(c15.pct) >= T.move15) moves.push({ asset: a, value: c15.pct, text: fmtPct(c15.pct, 2), detail: `15m ${fmtPx(c15.v0)}→${fmtPx(c15.v1)}`, dir: Math.sign(c15.pct), t: c15.t1 });
  }
  out.move = cover < 5 * MIN
    ? { status: 'warming', note: `collecting mids since ${fmtTime(Number.isFinite(firstPx) ? firstPx : sessionStart)} UTC: ${Math.floor(cover / 1000)}s of 300s`, rows: [] }
    : { status: 'ok', note: `${px.size} assets sampled, ${Math.floor(cover / MIN)}m of history`, rows: sortAbs(moves) };

  // Open interest from ctx samples (contracts, so price moves do not masquerade as OI change).
  let oiCover = 0, firstOi = Infinity;
  const ois = [];
  for (const [a, s] of oi) {
    if (!s.length) continue;
    oiCover = Math.max(oiCover, s[s.length - 1].t - s[0].t);
    firstOi = Math.min(firstOi, s[0].t);
    const c = windowChange(s, T.oiWindowMs, now, 120e3);
    if (c && Math.abs(c.pct) >= T.oiPct) ois.push({ asset: a, value: c.pct, text: fmtPct(c.pct, 2), detail: `${fmtBig(c.v0)}→${fmtBig(c.v1)} contracts`, dir: Math.sign(c.pct), t: c.t1 });
  }
  out.oi = oiCover < T.oiWindowMs
    ? { status: 'warming', note: `ctx samples since ${fmtTime(Number.isFinite(firstOi) ? firstOi : sessionStart)} UTC: ${Math.floor(oiCover / MIN)}m of 15m`, rows: [] }
    : { status: 'ok', note: `${oi.size} perps, ${Math.floor(oiCover / MIN)}m of samples`, rows: sortAbs(ois) };

  // Funding: HL running estimate (ctx) and venue predictions relayed by Hyperliquid.
  const fr = [];
  const byCoin = Object.fromEntries((funding || []).map((r) => [r.coin, r]));
  for (const [coin, c] of Object.entries(ctx)) {
    if (!c || !Number.isFinite(c.fundingApr)) continue;
    const r = byCoin[coin];
    const others = r ? [r.bin, r.bybit].filter((v) => v != null && Number.isFinite(v)) : [];
    const gap = others.length ? c.fundingApr - mean(others) : null;
    if (Math.abs(c.fundingApr) >= T.fundApr) fr.push({ asset: coin, value: c.fundingApr, text: fmtPct(c.fundingApr, 0), detail: `HL est APR${gap != null ? `, gap ${gap >= 0 ? '+' : ''}${gap.toFixed(0)}` : ''}`, dir: -Math.sign(c.fundingApr), t: c.t });
    else if (gap != null && Math.abs(gap) >= T.fundGap) fr.push({ asset: coin, value: gap, text: `${gap >= 0 ? '+' : ''}${gap.toFixed(0)} pts`, detail: `HL ${fmtPct(c.fundingApr, 0)} vs CEX ${fmtPct(mean(others), 0)}`, dir: -Math.sign(gap), t: c.t });
  }
  out.fund = { status: Object.keys(ctx).length ? 'ok' : 'warming', note: `${Object.keys(ctx).length} perps, ${funding.length} with CEX predictions`, rows: sortAbs(fr) };

  // Cross-exchange discrepancies (needs the hub's quotes; unavailable is shown as such).
  if (basisError) out.xex = { status: 'error', note: basisError, rows: [] };
  else if (!basis) out.xex = { status: 'warming', note: basisWait, rows: [] };
  else {
    const xr = [];
    let nq = 0, nStale = 0, nRaw = 0;
    const suspect = [];
    for (const [a, b] of Object.entries(basis)) {
      if (!b || b.stale) { nStale += (b?.spreads || []).length; continue; }   // HL reference itself stale
      for (const s of b.spreads || []) {
        if (s.stale || !(s.t > 0) || now - s.t > T.xexMaxAgeMs || !Number.isFinite(s.bps)) { nStale++; continue; }
        // > 300bp from HL (hub flag) means the venue listing is almost certainly a different token: excluded, named in the note.
        if (s.suspect) { suspect.push(`${a}@${VENUE_NAME[s.v] || s.v}`); continue; }
        nq++;
        if (s.converted === false) nRaw++;
        if (Math.abs(s.bps) >= T.xexBps) {
          const conv = s.converted === false ? ` (${s.quote || '?'} not converted to USD)` : s.quote && s.quote !== 'USD' ? ` (${s.quote}→USD)` : '';
          xr.push({ asset: a, value: s.bps, text: fmtBps(s.bps, 1), detail: `${VENUE_NAME[s.v] || s.v}${s.market ? ' ' + s.market : ''} vs HL ${fmtPx(b.refPx)}${conv}`, dir: Math.sign(s.bps), t: s.t });
        }
      }
    }
    out.xex = { status: 'ok', note: `${Object.keys(basis).length} assets · ${nq} fresh venue quotes${nStale ? ` · ${nStale} stale skipped` : ''}${nRaw ? ` · ${nRaw} unconverted` : ''}${suspect.length ? ` · excluded as likely different tokens (> 300bp): ${suspect.join(', ')}` : ''}`, rows: sortAbs(xr), suspect };
  }
  return out;
}
export const VENUE_NAME = { hl: 'Hyperliquid', cb: 'Coinbase', kr: 'Kraken', bus: 'Binance.US' };

// Pearson correlation of 1h log returns over the last n closed bars, aligned on bar time.
export function corrMatrix(barsByCoin, n = 48, now = Date.now()) {
  const series = [];
  for (const [coin, bars] of Object.entries(barsByCoin)) {
    const c = closedBars(bars, HOUR, now);
    if (c.length < n + 1) continue;
    series.push({ coin, map: new Map(c.slice(-(n + 1)).map((b) => [b.t, b.c])) });
  }
  if (series.length < 2) return { coins: [], m: [], n: 0, from: null, to: null };
  // Common timestamps across all coins (illiquid perps can miss bars).
  let times = [...series[0].map.keys()];
  for (const s of series.slice(1)) times = times.filter((t) => s.map.has(t));
  times.sort((a, b) => a - b);
  if (times.length < 12) return { coins: [], m: [], n: 0, from: null, to: null };
  const rets = series.map((s) => times.slice(1).map((t, i) => Math.log(s.map.get(t) / s.map.get(times[i]))));
  const stat = rets.map((r) => { const m = mean(r); return { m, s: Math.sqrt(r.reduce((a, x) => a + (x - m) ** 2, 0)) }; });
  const m = rets.map((ri, i) => rets.map((rj, j) => {
    if (!stat[i].s || !stat[j].s) return null;
    let s = 0;
    for (let k = 0; k < ri.length; k++) s += (ri[k] - stat[i].m) * (rj[k] - stat[j].m);
    return s / (stat[i].s * stat[j].s);
  }));
  return { coins: series.map((s) => s.coin), m, n: times.length - 1, from: times[0], to: times[times.length - 1] };
}

// Order book statistics from a normalized Book { bids: [[px, qty]], asks: [[px, qty]] }.
export function bookStats(book, levels = 10) {
  const bids = (book?.bids || []).map(([p, q]) => [+p, +q]).filter(([p, q]) => p > 0 && q >= 0);
  const asks = (book?.asks || []).map(([p, q]) => [+p, +q]).filter(([p, q]) => p > 0 && q >= 0);
  if (!bids.length || !asks.length) return null;
  const bb = bids[0][0], ba = asks[0][0], mid = (bb + ba) / 2;
  const usd = (side, lim) => side.reduce((a, [p, q]) => a + (lim(p) ? p * q : 0), 0);
  const within = (pct) => ({ bid: usd(bids, (p) => p >= mid * (1 - pct / 100)), ask: usd(asks, (p) => p <= mid * (1 + pct / 100)) });
  const topB = bids.slice(0, levels).reduce((a, [p, q]) => a + p * q, 0), topA = asks.slice(0, levels).reduce((a, [p, q]) => a + p * q, 0);
  return {
    mid, bestBid: bb, bestAsk: ba, spreadBps: ((ba - bb) / mid) * 1e4,
    imbalance: topB + topA ? (topB - topA) / (topB + topA) : 0, topBidUsd: topB, topAskUsd: topA,
    w10: within(0.1), w50: within(0.5), w100: within(1), w200: within(2),
    bidLevels: bids.length, askLevels: asks.length, deepest: { bid: bids[bids.length - 1][0], ask: asks[asks.length - 1][0] },
  };
}

// Aggressor flow accumulated from the trade stream since subscription. Dedupes by trade id.
export class FlowTape {
  constructor(key, since = Date.now()) {
    this.key = key; this.since = since; this.seen = new Set(); this.order = [];
    this.buyUsd = 0; this.sellUsd = 0; this.buyN = 0; this.sellN = 0; this.firstT = null; this.lastT = null;
    this.trades = []; this.minutes = new Map();
  }
  add(list) {
    let n = 0;
    for (const t of list || []) {
      const p = +t.p, q = +t.q;
      if (!(p > 0) || !(q > 0) || (t.side !== 'buy' && t.side !== 'sell')) continue;
      const id = t.id != null ? String(t.id) : `${t.t}:${p}:${q}:${t.side}`;
      if (this.seen.has(id)) continue;
      this.seen.add(id); this.order.push(id);
      if (this.order.length > 50000) this.seen.delete(this.order.shift());
      const usd = p * q, tt = +t.t || +t.r || Date.now();
      if (t.side === 'buy') { this.buyUsd += usd; this.buyN++; } else { this.sellUsd += usd; this.sellN++; }
      this.firstT = this.firstT == null ? tt : Math.min(this.firstT, tt);
      this.lastT = this.lastT == null ? tt : Math.max(this.lastT, tt);
      const m = Math.floor(tt / MIN) * MIN;
      const b = this.minutes.get(m) || { t: m, buy: 0, sell: 0 };
      if (t.side === 'buy') b.buy += usd; else b.sell += usd;
      this.minutes.set(m, b);
      this.trades.push({ t: tt, p, q, usd, side: t.side, id });
      n++;
    }
    if (this.trades.length > 8000) this.trades.splice(0, this.trades.length - 8000);
    if (this.minutes.size > 240) for (const k of [...this.minutes.keys()].sort((a, b) => a - b).slice(0, this.minutes.size - 240)) this.minutes.delete(k);
    return n;
  }
  large(minUsd, k = 60) { return this.trades.filter((t) => t.usd >= minUsd).slice(-k).reverse(); }
  perMinute(n = 30, now = Date.now()) {
    const end = Math.floor(now / MIN) * MIN, out = [];
    for (let t = end - (n - 1) * MIN; t <= end; t += MIN) out.push(this.minutes.get(t) || { t, buy: 0, sell: 0 });
    return out;
  }
}

// Universe classification helpers (CoinGecko category ids as engine/market/global.js tags them, e.g.
// 'layer-1', 'meme-token'; chain ecosystems such as 'solana-ecosystem' when the hub provides them).
// Order matters: a coin in several categories goes to the most specific one listed first.
const SECTORS = [
  ['stablecoins', 'Stablecoin'], ['meme-token', 'Meme'], ['ai-agents', 'AI agents'], ['artificial-intelligence', 'AI'], ['real-world-assets-rwa', 'RWA'],
  ['decentralized-perpetuals', 'Perp DEX'], ['decentralized-exchange', 'DEX'], ['lending-borrowing', 'Lending'], ['liquid-staking', 'Liquid staking'],
  ['liquid-staking-tokens', 'Liquid staking'], ['decentralized-finance-defi', 'DeFi'], ['zero-knowledge-zk', 'ZK'], ['layer-2', 'Layer 2'], ['layer-1', 'Layer 1'],
  ['gaming', 'Gaming'], ['depin', 'DePIN'], ['oracle', 'Oracle'], ['privacy-coins', 'Privacy'], ['exchange-based-tokens', 'Exchange'], ['infrastructure', 'Infrastructure'],
];
export const SECTOR_NAMES = [...new Set(SECTORS.map((s) => s[1]))].concat('Unclassified');
const norm = (c) => String(c || '').toLowerCase().trim().replace(/\s*\(.*?\)\s*/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
export function sectorOf(categories) {
  const ids = new Set((categories || []).map(norm));
  for (const [id, name] of SECTORS) if (ids.has(id) || ids.has(norm(name))) return name;
  return 'Unclassified';
}
const CHAIN_ALIAS = { 'binance-smart-chain': 'BNB Chain', 'bnb-chain-ecosystem': 'BNB Chain' };
export function chainsOf(categories) {
  return [...new Set((categories || []).map(norm).filter((c) => c.endsWith('-ecosystem') || CHAIN_ALIAS[c])
    .map((c) => CHAIN_ALIAS[c] || c.replace(/-ecosystem$/, '').split('-').map((w) => (w.length <= 3 && w !== 'sui' ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1))).join(' ')))];
}
export const MCAP_BUCKETS = [['all', 'All caps'], ['mega', '> $10B'], ['large', '$1B–10B'], ['mid', '$100M–1B'], ['small', '< $100M'], ['none', 'No mcap data']];
export function mcapBucket(m) { return !(m > 0) ? 'none' : m >= 1e10 ? 'mega' : m >= 1e9 ? 'large' : m >= 1e8 ? 'mid' : 'small'; }
export const LIQ_BUCKETS = [['all', 'All liquidity'], ['deep', '24h vol ≥ $100M'], ['mid', '$10M–100M'], ['thin', '$1M–10M'], ['illiquid', '< $1M']];
export function liqBucket(v) { return v >= 1e8 ? 'deep' : v >= 1e7 ? 'mid' : v >= 1e6 ? 'thin' : 'illiquid'; }

// Funding table rows. ctx: HL running estimate; rows: predictedFundings rows ({ coin, hl, bin, bybit } APR %);
// settled: { [coin]: { t, rate } } last settled hourly rate (fraction).
export function fundingTable(ctx, rows, settled = {}) {
  const pred = Object.fromEntries((rows || []).map((r) => [r.coin, r]));
  const out = [];
  for (const [coin, c] of Object.entries(ctx || {})) {
    if (!c || !Number.isFinite(c.fundingApr)) continue;
    const r = pred[coin] || {};
    const s = settled[coin];
    const others = [r.bin, r.bybit].filter((v) => v != null && Number.isFinite(v));
    out.push({
      coin, estApr: c.fundingApr, estHr: c.fundingHr, settledApr: s && Number.isFinite(s.rate) ? s.rate * 24 * 365 * 100 : null, settledT: s ? s.t : null,
      bin: r.bin ?? null, bybit: r.bybit ?? null, gap: others.length ? c.fundingApr - mean(others) : null,
      perDay10k: Number.isFinite(c.fundingHr) ? c.fundingHr * 24 * 10000 : null, oiUsd: c.oiUsd, volUsd: c.volUsd, premium: c.premium, t: c.t,
    });
  }
  return out;
}

// =====================================================================================
// View
// =====================================================================================
const TABS = [['scan', 'Scanner'], ['heat', 'Heatmap'], ['flow', 'Order flow'], ['liq', 'Liquidity'], ['fp', 'Footprint'], ['fund', 'Funding'], ['whale', 'Whales'], ['corr', 'Correlation'], ['cal', 'Calendar']];
const BAR_COINS = 30;              // coins whose 1h candles are loaded for the bar-based scans
const BAR_TTL = 10 * MIN;
const BASIS_MAX = 25;
const PX = new Map(), OI = new Map();   // live sample buffers (2h)
const BARS = new Map();               // coin -> { bars, at, source, note }
let sessionStart = Date.now();

const V = {
  root: null, tab: 'scan', visible: false, dirty: new Set(), timers: [],
  heat: { mode: 'perf', tf: '24h', chain: 'all', cat: 'all', mcap: 'all', liq: 'all', ex: 'all' },
  flow: { venue: 'hl', asset: null, key: null, tradesKey: null, tape: null, book: null, bookAt: 0, big: 100000, subErr: null, hoverX: null },
  fund: { sort: 'oiUsd', dir: -1, settled: {}, settledAt: 0, loading: false, err: null },
  basis: null, basisErr: null, basisAt: 0,
  bars: { loading: false, done: 0, total: 0, errors: [], at: 0 },
  corrSrc: 'bars',
  els: {},
};

// Local invoke that does not toast (used for polled channels; errors are surfaced in the panel instead).
async function call(channel, arg) {
  if (!window.axon) throw new Error('engine bridge unavailable');
  try { return await window.axon.invoke(channel, arg); }
  catch (e) { throw new Error(String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
}

function panel(title, { cls = '', tools = null, pad = false } = {}) {
  const t = h('span.vp-t', title), meta = h('span.vp-meta'), body = h(`div.vp-b${pad ? '.pad' : ''}`);
  const el = h(`section.vp${cls ? '.' + cls.split(' ').join('.') : ''}`, h('header.vp-h', t, meta, tools ? h('span.vp-tools', tools) : null), body);
  return { el, body, meta, title: t };
}
function seg(options, value, onPick) {
  const btns = options.map(([v, label]) => h('button', { type: 'button', dataset: { v }, class: v === value ? 'on' : '', onclick: () => { set(v); onPick(v); } }, label));
  const el = h('span.vseg', btns);
  function set(v) { btns.forEach((b) => b.classList.toggle('on', b.dataset.v === v)); }
  return { el, set };
}
function selectEl(options, value, onPick) {
  const s = h('select', { onchange: () => onPick(s.value) }, options.map(([v, label]) => h('option', { value: v }, label)));
  s.value = value;
  return s;
}
function fit(canvas) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth, hh = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hh * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(hh * dpr); }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h: hh };
}
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'dn' : '');
const fmtIn = (ms) => fmtAge(Date.now() - ms);   // duration until a future time, same units as fmtAge
const td = (text, c = '') => h(`td${c ? '.' + c.split(' ').filter(Boolean).join('.') : ''}`, text);
const empty = (msg) => h('div.vempty', msg);
// Arrow-key navigation inside a table body; Enter activates the row.
function navRows(tbody, onEnter) {
  tbody.addEventListener('keydown', (e) => {
    const tr = e.target.closest('tr');
    if (!tr) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); (e.key === 'ArrowDown' ? tr.nextElementSibling : tr.previousElementSibling)?.focus(); }
    else if (e.key === 'Enter') onEnter(tr);
  });
}
const pickAsset = (asset) => { if (asset) select(asset); };
// Row selection on the primary-button press, not on click: live tables and tiles redraw while the
// pointer is down, and Chromium drops a click whose press and release land on different nodes.
// Clicks that do not come from a pointer (e.detail === 0: assistive technology, element.click()) still select.
function onPick(el, selector, fn) {
  const hit = (e) => { const t = e.target.closest(selector); if (t && el.contains(t)) fn(t, e); };
  el.addEventListener('mousedown', (e) => { if (e.button === 0) hit(e); });
  el.addEventListener('click', (e) => { if (e.detail === 0) hit(e); });
}

// Keyed in-place table update. Rows are reused by key and only their cell text/classes change, so
// live tables do not rebuild their DOM on every refresh. cells(x) -> [[content, className, title?]];
// string content is updated in place, node content is set when the row is created (it must be
// constant for that key, e.g. a logo plus the symbol). attrs(x) -> { cls, title, asset }.
export function syncRows(tbody, items, keyOf, cells, attrs = () => ({})) {
  const old = new Map();
  for (const tr of [...tbody.children]) { if (tr.dataset.rk != null) old.set(tr.dataset.rk, tr); else tr.remove(); }
  let prev = null;
  for (const x of items) {
    const k = String(keyOf(x)), cs = cells(x), a = attrs(x) || {};
    let tr = old.get(k);
    if (tr && tr.children.length !== cs.length) { tr.remove(); tr = null; }
    const fresh = !tr;
    if (fresh) { tr = document.createElement('tr'); tr.dataset.rk = k; cs.forEach(() => tr.appendChild(document.createElement('td'))); }
    else old.delete(k);
    cs.forEach(([content, c = '', title], i) => {
      const cell = tr.children[i];
      if (typeof content === 'string' || typeof content === 'number') setText(cell, content);
      else if (fresh) mountKids(cell, content);
      const cn = String(c).split(' ').filter(Boolean).join(' ');
      if (cell.className !== cn) cell.className = cn;
      if ((title || '') !== (cell.title || '')) cell.title = title || '';
    });
    const rc = a.cls || '';
    if (tr.className !== rc) tr.className = rc;
    if ((a.title || '') !== (tr.title || '')) tr.title = a.title || '';
    if (a.asset != null && tr.dataset.asset !== a.asset) tr.dataset.asset = a.asset;
    if (a.tab != null && tr.tabIndex !== a.tab) tr.tabIndex = a.tab;
    const want = prev ? prev.nextSibling : tbody.firstChild;
    if (want !== tr) tbody.insertBefore(tr, want);
    prev = tr;
  }
  for (const tr of old.values()) tr.remove();
}

// ------------------------------------------------------------------ data buffers
// Appends a live sample, keeping points at least minGap apart (2h buffer). Updates that arrive
// faster than minGap refresh the newest point (the "tip") so it always holds the latest value,
// but a new point is added once minGap has passed since the tip was created (s.tipT). Moving
// the creation time forward instead would starve fast streams (1-4 updates/s) of new points.
export function pushSample(map, asset, t, v, minGap = 2000) {
  if (!(v > 0) || !t) return;
  let s = map.get(asset);
  if (!s) { s = []; s.tipT = 0; map.set(asset, s); }
  const last = s[s.length - 1];
  if (last && t <= last.t) return;
  if (last && t - s.tipT < minGap) { last.t = t; last.v = v; return; }
  s.push({ t, v });
  s.tipT = t;
  const cut = t - 2 * HOUR;
  let i = 0;
  while (i < s.length && s[i].t < cut) i++;
  if (i) s.splice(0, i);
}
// Size and time span of the live sample buffers per asset (read by the views harness).
export function liveSampleStats(assets) {
  const span = (s) => (s && s.length > 1 ? Math.round((s[s.length - 1].t - s[0].t) / 1000) : 0);
  return Object.fromEntries(assets.map((a) => [a, { px: (PX.get(a) || []).length, pxSpanS: span(PX.get(a)), oi: (OI.get(a) || []).length, oiSpanS: span(OI.get(a)) }]));
}
function onCtx(ctx) {
  for (const [coin, c] of Object.entries(ctx || {})) {
    if (!c || c.stale || !(+c.t > 0)) continue;            // only fresh, timestamped observations become samples
    const t = +c.t;
    const p = +(c.midPx || c.markPx);
    pushSample(PX, coin, t, p);
    // Open interest in contracts (hub ctx `oi`), so a price move never reads as an OI change.
    const oi = Number.isFinite(+c.oi) && c.oi != null ? +c.oi : c.oiUsd > 0 && c.markPx > 0 ? c.oiUsd / c.markPx : null;
    if (oi > 0) pushSample(OI, coin, t, oi, 10000);
  }
  // The scanner is redrawn by its 2 s tick only: its windows are minutes long, and redrawing on
  // every ctx/mids event (5-6/s) only burns CPU and churns the rows under the pointer.
  mark('heat', 'fund');
}
function onMids(m) {
  for (const [a, x] of Object.entries(m || {})) if (x && +x.t > 0 && !x.stale) pushSample(PX, a, +x.t, +x.p);
}

function ctxList() {
  return Object.entries(state.ctx || {}).filter(([, c]) => c && (c.midPx || c.markPx) > 0).map(([coin, c]) => ({ coin, ...c }));
}
function topByVolume(n) { return ctxList().sort((a, b) => (b.volUsd || 0) - (a.volUsd || 0)).slice(0, n).map((c) => c.coin); }
// barStats only changes when a coin's candles are reloaded or another 1h bar closes, so it is cached
// per coin on (load time, current hour).
const STATS = new Map();   // coin -> { key, s }
function statsMap() {
  const now = Date.now(), hour = Math.floor(now / HOUR), out = {};
  for (const [coin, e] of BARS) {
    const key = `${e.at}|${hour}`;
    let c = STATS.get(coin);
    if (!c || c.key !== key) { c = { key, s: barStats(e.bars, now) }; STATS.set(coin, c); }
    out[coin] = c.s;
  }
  return out;
}

async function loadBars(force = false) {
  if (V.bars.loading) return;
  const coins = topByVolume(BAR_COINS);
  if (!coins.length) return;
  const now = Date.now();
  const todo = coins.filter((c) => force || !BARS.has(c) || now - BARS.get(c).at > BAR_TTL);
  if (!todo.length) return;
  V.bars = { loading: true, done: 0, total: todo.length, errors: [], at: V.bars.at };
  mark('scan', 'heat', 'corr');
  const queue = todo.slice();
  const worker = async () => {
    while (queue.length) {
      const coin = queue.shift();
      try {
        const r = await call('chart:history', { key: `hl:${coin}`, tf: '1h', limit: 72, bulk: true });
        if (!r || !Array.isArray(r.bars)) throw new Error('no bars returned');
        BARS.set(coin, { bars: r.bars, at: Date.now(), source: r.source, note: r.note });
      } catch (e) { V.bars.errors.push(`${coin}: ${e.message}`); }
      V.bars.done++;
      mark('scan');
    }
  };
  await Promise.all([worker(), worker()]);
  V.bars.loading = false; V.bars.at = Date.now();
  if (V.bars.errors.length) toast(`Markets: 1h candles failed for ${V.bars.errors.length} coin(s): ${V.bars.errors.slice(0, 3).join('; ')}`, 'error', 8000);
  mark('scan', 'heat', 'corr');
}

async function pollBasis() {
  // The hub streams spot quotes for at most ~30 assets at a time, so ask for the 25 most traded
  // Hyperliquid perps that are also listed on a spot venue.
  const assets = new Set((state.universe || []).filter((u) => u.hl && u.venues && Object.keys(u.venues).length).map((u) => u.asset));
  const list = assets.size ? topByVolume(250).filter((a) => assets.has(a)).slice(0, BASIS_MAX) : [];
  if (!list.length) {
    // Not an error yet: without the universe we do not know which assets trade on spot venues.
    V.basis = null; V.basisErr = state.universe ? 'no assets are listed on both Hyperliquid and a spot venue' : null;
    mark('scan'); return;
  }
  try { V.basis = await call('market:basis', { assets: list }); V.basisErr = null; V.basisAt = Date.now(); }
  catch (e) { V.basisErr = `market:basis unavailable: ${e.message}`; stopTimer('basis'); }
  mark('scan');
}

async function loadSettled(force = false) {
  const F = V.fund;
  if (F.loading) return;
  const hourStart = Math.floor(Date.now() / HOUR) * HOUR;
  if (!force && F.settledAt >= hourStart + 2 * MIN) return;          // settlements land on the hour
  const coins = ctxList().sort((a, b) => (b.oiUsd || 0) - (a.oiUsd || 0)).slice(0, 30).map((c) => c.coin);
  if (!coins.length) return;
  F.loading = true; F.err = null; mark('fund');
  const errs = [];
  const queue = coins.slice();
  const worker = async () => {
    while (queue.length) {
      const coin = queue.shift();
      try {
        const rows = await call('funding:history', { coin, days: 1 });
        const last = Array.isArray(rows) && rows.length ? rows[rows.length - 1] : null;
        if (last) F.settled[coin] = { t: +last.t, rate: +last.rate };
      } catch (e) { errs.push(`${coin}: ${e.message}`); }
      mark('fund');
    }
  };
  await Promise.all([worker(), worker()]);
  F.loading = false; F.settledAt = Date.now();
  if (errs.length) { F.err = `settled funding failed for ${errs.length}: ${errs.slice(0, 2).join('; ')}`; toast(`Funding: ${F.err}`, 'error', 8000); }
  mark('fund');
}

// ------------------------------------------------------------------ lifecycle
function mark(...tabs) { for (const t of tabs) V.dirty.add(t); if (V.visible) schedule(); }
const schedule = perFrame(() => {
  if (!V.visible) return;
  if (V.dirty.has(V.tab)) { V.dirty.delete(V.tab); try { RENDER[V.tab](); } catch (e) { console.error('[markets]', e); } }
});
function startTimer(name, fn, ms) { stopTimer(name); V.timers.push({ name, id: setInterval(fn, ms) }); }
function stopTimer(name) { V.timers = V.timers.filter((t) => (t.name === name ? (clearInterval(t.id), false) : true)); }
function stopAll() { V.timers.forEach((t) => clearInterval(t.id)); V.timers = []; }

// saved=true when restoring the last session's tab: never overrides a tab picked since mount.
function setTab(tab, saved = false) {
  if (!TABS.some(([id]) => id === tab)) return;
  if (saved && V.picked) return;
  if (!saved) V.picked = true;
  const prev = V.tab;
  V.tab = tab;
  V.els.tabs.forEach((b) => b.classList.toggle('on', b.dataset.v === tab));
  V.els.panes.forEach((p, id) => p.classList.toggle('on', id === tab));
  if (!saved) uiSet('view:markets:tab', tab);
  if (V.visible) { leaveTab(prev); enterTab(tab); }
  mark(tab);
}
function enterTab(tab) {
  if (tab === 'scan') { loadBars(); pollBasis(); startTimer('basis', pollBasis, 10000); startTimer('bars', () => loadBars(), 60000); }
  if (tab === 'heat' || tab === 'corr') { loadBars(); startTimer('bars', () => loadBars(), 60000); }
  if (tab === 'flow') flowSubscribe();
  if (tab === 'liq') { enterLiq(() => mark('liq')); startTimer('liqpoll', () => pollLiq().then(() => mark('liq')), 2000); }
  if (tab === 'fp') { enterFp(() => mark('fp')); startTimer('fppoll', () => pollFp().then(() => mark('fp')), 2000); }
  if (tab === 'fund') { loadSettled(); startTimer('settled', () => loadSettled(), MIN); }
  startTimer('tick', () => mark(V.tab), tab === 'flow' ? 1000 : 2000);
}
function leaveTab(tab) {
  if (tab === 'flow') flowUnsubscribe();
  if (tab === 'liq') { leaveLiq(); stopTimer('liqpoll'); }
  if (tab === 'fp') { leaveFp(); stopTimer('fppoll'); }
  stopTimer('basis'); stopTimer('bars'); stopTimer('settled');
}

function mount(root) {
  V.root = root;
  const wrap = h('div.vw.mk');  // own wrapper: never overrides the shell's show/hide of the section
  root.appendChild(wrap);
  const tabs = TABS.map(([id, label]) => h('button', { type: 'button', dataset: { v: id }, onclick: () => setTab(id) }, label));
  const note = h('span.vw-note');
  const body = h('div.vw-body');
  V.els = { tabs, note, panes: new Map() };
  mountKids(wrap, h('div.vw-bar', h('span.vw-code', 'MKTS'), h('nav.vw-tabs', tabs), note), body);
  for (const [id] of TABS) { const p = h(`div.vw-pane.mk-${id}`); V.els.panes.set(id, p); body.appendChild(p); }
  buildScan(); buildHeat(); buildFlow(); buildLiq(V.els.panes.get('liq'), () => mark('liq')); buildFp(V.els.panes.get('fp'), () => mark('fp')); buildFund(); buildWhale(); buildCorr(); buildCal();

  // Seed buffers from the snapshot, then follow live events.
  if (state.ctx) onCtx(state.ctx);
  bus.on('ctx', onCtx);
  bus.on('mids', onMids);
  bus.on('funding', () => mark('fund', 'scan', 'heat'));
  bus.on('universe', () => mark('heat', 'scan'));
  bus.on('whales', () => mark('whale'));
  bus.on('calendar', () => mark('cal'));
  bus.on('unlocks', () => mark('cal'));
  bus.on('global', () => renderNote());
  bus.on('book', onBook);
  bus.on('trades', onTrades);
  bus.on('selected', (s) => { if (s) setFlowAsset(s.asset); mark('heat'); });
  setTab(V.tab, true);
  uiGet('view:markets:tab', 'scan').then((t) => setTab(t, true));
  uiGet('view:markets:heat', null).then((h0) => { if (h0 && typeof h0 === 'object') { Object.assign(V.heat, h0); syncHeatControls(); mark('heat'); } });
  renderNote();
}
function show() {
  V.visible = true;
  enterTab(V.tab);
  renderNote();
  mark(V.tab);
}
function hide() {
  V.visible = false;
  leaveTab(V.tab);
  stopAll();
}

function renderNote() {
  const g = state.global;
  const n = V.els.note;
  if (!n) return;
  if (!g || g.mcapUsd == null) { setText(n, `CoinGecko global stats: ${g?.unavailable || 'waiting for the first response'}`); n.classList.toggle('warn', !!g); return; }
  setText(n, `MCAP ${fmtBig(g.mcapUsd, 2)} ${fmtPct(g.mcapChgPct24h, 2)} · VOL ${g.volUsd24h > 0 ? fmtBig(g.volUsd24h) : "n/a (source reported 0)"} · BTC.D ${fmtNum(g.btcDom, 1)}% · ETH.D ${fmtNum(g.ethDom, 1)}% · ${g.src || 'CoinGecko'} ${fmtAge(g.t)} ago${g.stale ? ' · STALE' : ''}`);
  n.classList.toggle('warn', !!g.stale);
}

// ------------------------------------------------------------------ SCANNER
function buildScan() {
  const pane = V.els.panes.get('scan');
  V.els.scan = {};
  for (const s of SCAN) {
    const p = panel(s.title);
    const thr = h('span.thr', s.thr);
    p.el.querySelector('.vp-h').appendChild(thr);
    const table = h('table.vt', h('thead', h('tr', h('th', 'Asset'), h('th', 'Signal'), h('th.l', 'Detail'), h('th', { title: 'Time since the observation: candle close for bar-based scans, sample time for live scans' }, 'Age'))));
    const tbody = h('tbody');
    table.appendChild(tbody);
    navRows(tbody, (tr) => pickAsset(tr.dataset.asset));
    onPick(tbody, 'tr[data-asset]', (tr) => pickAsset(tr.dataset.asset));
    const status = h('div.vempty');
    const foot = h('div.vp-foot', s.src);
    p.body.append(table, status);
    p.el.appendChild(foot);
    V.els.scan[s.id] = { p, tbody, status, foot, table };
    pane.appendChild(p.el);
  }
}
function renderScan() {
  const now = Date.now();
  const res = runScanner({ ctx: state.ctx || {}, px: PX, oi: OI, stats: statsMap(), basis: V.basis, basisError: V.basisErr, basisWait: state.universe ? 'waiting for the first basis snapshot' : 'needs the hub universe (which assets trade on spot venues)', funding: state.funding || [], now, sessionStart });
  const B = V.bars;
  for (const s of SCAN) {
    const r = res[s.id], E = V.els.scan[s.id];
    const barBased = ['volume', 'vol', 'mom', 'liq', 'brk'].includes(s.id);
    let meta = r.note;
    if (barBased && B.loading) meta = `loading 1h candles ${B.done}/${B.total}`;
    else if (barBased && B.at) meta += ` · candles ${fmtAge(B.at, now)} ago${B.errors.length ? ` · ${B.errors.length} failed` : ''}`;
    if (s.id === 'xex' && V.basisAt) meta += ` · ${fmtAge(V.basisAt, now)} ago`;
    setText(E.p.meta, meta);
    E.p.meta.classList.toggle('warn', r.status === 'error');
    // A scan can list an asset twice (e.g. a 5m and a 15m move); the key keeps both rows distinct.
    const seen = new Map();
    const keyOf = (x) => { const n = (seen.get(x.asset) || 0) + 1; seen.set(x.asset, n); return `${x.asset}#${n}`; };
    syncRows(E.tbody, r.rows, keyOf, (x) => [[x.asset, 'sym'], [x.text, `num ${cls(x.dir)}`], [x.detail, 'l mut'], [fmtAge(x.t, now), 'dim']],
      (x) => ({ cls: 'click', tab: 0, asset: x.asset, title: `${x.asset}: ${x.text} (${x.detail})` }));
    E.table.style.display = r.rows.length ? '' : 'none';
    // While candles are still loading an empty table only covers the coins loaded so far.
    const none = barBased && B.loading ? `Loading 1h candles (${B.done}/${B.total} coins): no asset among those loaded meets the threshold yet.` : 'No asset meets the threshold right now.';
    setText(E.status, r.status === 'error' ? `Unavailable: ${r.note}` : r.status === 'warming' ? `Warming up: ${r.note}` : r.rows.length ? '' : none);
    E.status.style.display = r.rows.length ? 'none' : '';
    E.status.classList.toggle('verr', r.status === 'error');
  }
}

// ------------------------------------------------------------------ HEATMAP
const HEAT_MODES = [['perf', 'Performance'], ['volume', 'Volume'], ['mcap', 'Market cap'], ['vola', 'Volatility'], ['funding', 'Funding'], ['sector', 'Sector']];
const HEAT_TF = [['1h', '1H'], ['4h', '4H'], ['24h', '24H']];
const EX_OPTS = [['all', 'All venues'], ['hlonly', 'Hyperliquid only'], ['cb', 'Also on Coinbase'], ['kr', 'Also on Kraken'], ['bus', 'Also on Binance.US']];
function buildHeat() {
  const pane = V.els.panes.get('heat');
  const H = V.heat;
  const save = () => { uiSet('view:markets:heat', { ...V.heat }); mark('heat'); };
  const mode = seg(HEAT_MODES, H.mode, (v) => { H.mode = v; save(); });
  const tf = seg(HEAT_TF, H.tf, (v) => { H.tf = v; save(); });
  const chain = selectEl([['all', 'All chains']], H.chain, (v) => { H.chain = v; save(); });
  const cat = selectEl([['all', 'All categories']], H.cat, (v) => { H.cat = v; save(); });
  const mcap = selectEl(MCAP_BUCKETS, H.mcap, (v) => { H.mcap = v; save(); });
  const liq = selectEl(LIQ_BUCKETS, H.liq, (v) => { H.liq = v; save(); });
  const ex = selectEl(EX_OPTS, H.ex, (v) => { H.ex = v; save(); });
  const p = panel('Heatmap', { tools: [mode.el] });
  const filters = h('div.vfilters', h('label', 'Timeframe', tf.el), h('label', 'Chain', chain), h('label', 'Category', cat), h('label', 'Mkt cap', mcap), h('label', 'Liquidity', liq), h('label', 'Exchange', ex));
  const box = h('div.heat-box');
  const legend = h('div.heat-legend');
  p.body.classList.add('noscroll');
  p.body.append(box, legend);
  pane.appendChild(p.el);
  p.el.insertBefore(filters, p.body);
  // Tiles are redrawn about once a second, so a press selects and a second press on the same asset
  // within 450 ms opens it in the terminal (a native dblclick would be lost when the tile is redrawn).
  let lastPress = { asset: null, t: 0 };
  onPick(box, '[data-asset]', (t) => {
    const asset = t.dataset.asset, now = Date.now();
    pickAsset(asset);
    if (lastPress.asset === asset && now - lastPress.t < 450) { lastPress = { asset: null, t: 0 }; showView('terminal'); }
    else lastPress = { asset, t: now };
  });
  new ResizeObserver(() => mark('heat')).observe(box);
  V.els.heat = { p, box, legend, mode, tf, chain, cat, mcap, liq, ex };
}
function syncHeatControls() {
  const E = V.els.heat, H = V.heat;
  if (!E) return;
  E.mode.set(H.mode); E.tf.set(H.tf);
  for (const k of ['chain', 'cat', 'mcap', 'liq', 'ex']) if ([...E[k].options].some((o) => o.value === H[k])) E[k].value = H[k];
}
function fillSelect(sel, first, values, cur) {
  const want = [first, ...values.map((v) => [v, v])];
  if (sel.options.length === want.length && [...sel.options].every((o, i) => o.value === want[i][0])) return;
  mountKids(sel, want.map(([v, l]) => h('option', { value: v }, l)));
  sel.value = want.some(([v]) => v === cur) ? cur : 'all';
}
function renderHeat() {
  const E = V.els.heat, H = V.heat, now = Date.now();
  const uni = Object.fromEntries((state.universe || []).map((u) => [u.asset, u]));
  const stats = statsMap();
  const chains = new Set(), cats = new Set();
  for (const u of Object.values(uni)) { chainsOf(u.cg?.categories).forEach((c) => chains.add(c)); cats.add(sectorOf(u.cg?.categories)); }
  fillSelect(E.chain, ['all', 'All chains'], [...chains].sort(), H.chain);
  fillSelect(E.cat, ['all', 'All categories'], SECTOR_NAMES.filter((s) => cats.has(s)), H.cat);
  const hasUni = Object.keys(uni).length > 0;
  const hasCg = Object.values(uni).some((u) => u.cg);
  [E.cat, E.mcap, E.ex].forEach((s) => { s.disabled = !hasUni; s.title = hasUni ? '' : 'needs the universe (CoinGecko categories and venue listings) from the hub'; });
  // Chain tags exist only when the hub's CoinGecko mapping includes '*-ecosystem' categories.
  E.chain.disabled = !chains.size;
  E.chain.title = chains.size ? '' : 'No chain data: the hub universe carries no CoinGecko chain-ecosystem tags for these perps';
  if (!chains.size && H.chain !== 'all') H.chain = 'all';
  E.cat.title = hasUni && !hasCg ? 'CoinGecko sector tags not loaded yet: every perp is Unclassified' : E.cat.title;

  let rows = ctxList();
  const total = rows.length;
  rows = rows.filter((c) => {
    const u = uni[c.coin];
    if (H.liq !== 'all' && liqBucket(c.volUsd || 0) !== H.liq) return false;
    if (!hasUni) return true;
    if (H.chain !== 'all' && !chainsOf(u?.cg?.categories).includes(H.chain)) return false;
    if (H.cat !== 'all' && sectorOf(u?.cg?.categories) !== H.cat) return false;
    if (H.mcap !== 'all' && mcapBucket(u?.cg?.mcapUsd) !== H.mcap) return false;
    if (H.ex === 'hlonly' && u && Object.keys(u.venues || {}).length) return false;
    if (['cb', 'kr', 'bus'].includes(H.ex) && !(u && u.venues && u.venues[H.ex])) return false;
    return true;
  });
  // Change for the timeframe: 24h from the ctx (rolling prevDayPx); 1h/4h from closed candles.
  const chg = (c) => (H.tf === '24h' ? c.chg24h : (stats[c.coin] && !stats[c.coin].insufficient ? stats[c.coin][H.tf === '1h' ? 'ret1h' : 'ret4h'] : null));
  const scaleChg = H.tf === '1h' ? 2 : H.tf === '4h' ? 4 : 8;
  let items, colour, label, legendTxt, excluded = 0;
  const base = (c, v) => ({ asset: c.coin, v, c });
  if (H.mode === 'mcap') {
    items = rows.map((c) => base(c, uni[c.coin]?.cg?.mcapUsd || 0));
    excluded = items.filter((i) => !(i.v > 0)).length;
  } else if (H.mode === 'volume') items = rows.map((c) => base(c, c.volUsd || 0));
  else items = rows.map((c) => base(c, Math.sqrt(c.volUsd || 0)));
  if (H.mode === 'vola') {
    colour = (i) => { const s = stats[i.asset]; return s && !s.insufficient ? seqColor(s.rv24 / 150) : null; };
    label = (i) => { const s = stats[i.asset]; return s && !s.insufficient ? `rv ${s.rv24.toFixed(0)}%` : 'no candles'; };
    legendTxt = ['0%', 'Realized vol, annualized, from the last 24 closed 1h candles', '150%+'];
  } else if (H.mode === 'funding') {
    colour = (i) => fundColor((i.c.fundingApr || 0) / 50);
    label = (i) => fmtPct(i.c.fundingApr, 0);
    legendTxt = ['−50% APR shorts pay', 'HL current-hour funding estimate, annualized', '+50% APR longs pay'];
  } else {
    colour = (i) => { const v = chg(i.c); return v == null ? null : heatColor(v / scaleChg); };
    label = (i) => { const v = chg(i.c); return v == null ? `no ${H.tf} data` : fmtPct(v, 2); };
    legendTxt = [`−${scaleChg}%`, `${H.tf} change${H.tf === '24h' ? ' (rolling, HL prevDayPx)' : ' (closed 1h candles)'} · size ${H.mode === 'volume' ? '24h volume' : H.mode === 'mcap' ? 'market cap (CoinGecko)' : '√ 24h volume'}`, `+${scaleChg}%`];
  }
  if (H.mode === 'vola') excluded = items.filter((i) => colour(i) == null).length;
  if (H.mode !== 'mcap' && H.mode !== 'vola' && H.mode !== 'funding' && H.tf !== '24h') excluded = items.filter((i) => chg(i.c) == null).length;

  const box = E.box, w = box.clientWidth, hh = box.clientHeight;
  const sel = state.selected?.asset;
  const tile = (r) => {
    const col = colour(r);
    const small = r.w < 46 || r.h < 26;
    const fsz = Math.max(9, Math.min(22, Math.min(r.w / 5, r.h / 2.6)));
    const el = h(`div.heat-tile${col == null ? '.nd' : ''}${r.c.stale ? '.stale' : ''}${r.asset === sel ? '.sel' : ''}`, {
      dataset: { asset: r.asset },
      title: `${r.asset}  ${label(r)}\n24h ${fmtPct(r.c.chg24h, 2)} · vol ${fmtUsd(r.c.volUsd, 0)} · OI ${fmtBig(r.c.oiUsd)} · funding ${fmtPct(r.c.fundingApr, 1)} APR\nHyperliquid ctx ${fmtAge(r.c.t, now)} ago${r.c.stale ? ' · STALE' : ''}`,
      style: { left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px`, background: col || '' },
    }, small ? null : h('b', { style: { fontSize: `${fsz}px` } }, r.asset), small || r.h < 38 ? null : h('small', label(r)));
    return el;
  };
  let kids = [];
  if (w > 0 && hh > 0) {
    if (H.mode === 'sector') {
      const groups = new Map();
      for (const i of items) { const s = sectorOf(uni[i.asset]?.cg?.categories); if (!groups.has(s)) groups.set(s, []); groups.get(s).push(i); }
      const laid = nestTreemap([...groups].map(([key, list]) => ({ key, items: list })), w, hh);
      for (const g of laid) {
        kids.push(h('div.heat-group', { style: { left: `${g.x}px`, top: `${g.y}px`, width: `${g.w}px`, height: `${g.h}px` } }, g.head ? h('span', `${g.key} · ${g.items.length}`) : null));
        kids.push(...g.tiles.map(tile));
      }
      if (!hasCg || !Object.values(uni).some((u) => (u.cg?.categories || []).length)) legendTxt[1] += ' · CoinGecko sector tags not received yet: perps without tags are Unclassified';
    } else kids = treemap(items, w, hh).map(tile);
  }
  mountKids(box, kids.length ? kids : [empty(total ? 'No markets match these filters.' : 'Waiting for Hyperliquid market contexts (metaAndAssetCtxs).')]);
  const grad = H.mode === 'vola' ? 'linear-gradient(90deg,#181b20,#784610,#f5a623,#ffecbe)' : H.mode === 'funding' ? 'linear-gradient(90deg,#2878dc,#181b20,#d67818)' : 'linear-gradient(90deg,#cd2c38,#181b20,#12aa6e)';
  mountKids(E.legend, h('span', legendTxt[0]), h('i', { style: { background: grad } }), h('span', legendTxt[2]), h('span.mut', legendTxt[1]));
  const ctxT = Math.max(0, ...rows.map((r) => r.t || 0));
  setText(E.p.meta, `${items.length - excluded} of ${total} perps${excluded ? ` · ${excluded} without ${H.mode === 'mcap' ? 'mcap' : H.mode === 'vola' ? 'candles' : `${H.tf} data`}` : ''} · Hyperliquid ctx ${ctxT ? fmtAge(ctxT, now) + ' ago' : '—'}${H.tf !== '24h' || H.mode === 'vola' ? ` · 1h candles for top ${BAR_COINS} by volume${V.bars.loading ? ` (loading ${V.bars.done}/${V.bars.total})` : ''}` : ''}`);
}

// ------------------------------------------------------------------ ORDER FLOW
let depthMod;
import('../chart/depth.js').then((m) => { depthMod = m; }).catch(() => { depthMod = null; });
function buildFlow() {
  const pane = V.els.panes.get('flow');
  const F = V.flow;
  const input = h('input', { type: 'text', value: state.selected?.asset || 'BTC', spellcheck: 'false', title: 'Asset (Hyperliquid name). Enter to apply.' });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') setFlowAsset(input.value.trim()); });
  const venue = seg([['hl', 'Hyperliquid'], ['cb', 'Coinbase'], ['kr', 'Kraken'], ['bus', 'Binance.US']], F.venue, (v) => { F.venue = v; flowSubscribe(); });
  const big = seg([['25000', '$25K'], ['100000', '$100K'], ['500000', '$500K'], ['1000000', '$1M']], String(F.big), (v) => { F.big = +v; mark('flow'); });
  const status = h('span.vp-meta');
  const bar = h('section.vp.fl-bar', h('div.fl-ctl', h('span.vp-t', 'Order flow'), h('label.mut', 'Asset ', input), venue.el, h('span.mut', 'Large print ≥'), big.el, status));
  const depth = panel('Depth', { cls: 'fl-depth' });
  const cv = h('canvas.vcv');
  depth.body.classList.add('noscroll');
  depth.body.appendChild(cv);
  const ladder = panel('Book ladder', { cls: 'fl-ladder' });
  const lt = h('table.vt.ladder', h('thead', h('tr', h('th', 'Cum $'), h('th', 'Size'), h('th', 'Price'))));
  const lb = h('tbody');
  lt.appendChild(lb);
  ladder.body.appendChild(lt);
  const agg = panel('Aggressor flow', { cls: 'fl-agg' });
  const aggStats = h('div.vstats');
  const aggCv = h('canvas.vcv');
  agg.body.classList.add('noscroll');
  agg.body.style.display = 'flex'; agg.body.style.flexDirection = 'column';
  const cvWrap = h('div', { style: { flex: '1', minHeight: '0', position: 'relative' } }, aggCv);
  agg.body.append(aggStats, cvWrap);
  const tape = panel('Large prints', { cls: 'fl-tape' });
  const tt = h('table.vt', h('thead', h('tr', h('th', 'Time UTC'), h('th', 'Side'), h('th', 'Price'), h('th', 'Size'), h('th', 'Notional'))));
  const tb = h('tbody');
  tt.appendChild(tb);
  tape.body.appendChild(tt);
  const tapeEmpty = h('div.vempty');
  tape.body.appendChild(tapeEmpty);
  pane.append(bar, depth.el, ladder.el, agg.el, tape.el);
  new ResizeObserver(() => mark('flow')).observe(cv);
  // Hover readout on the depth chart (cumulative size between the mid and the hovered price).
  cv.addEventListener('mousemove', (e) => { F.hoverX = e.clientX - cv.getBoundingClientRect().left; mark('flow'); });
  cv.addEventListener('mouseleave', () => { F.hoverX = null; mark('flow'); });
  V.els.flow = { input, venue, big, status, depth, cv, ladder, lb, agg, aggStats, aggCv, tape, tb, tapeEmpty };
}
function flowKey() {
  const F = V.flow, a = F.asset || state.selected?.asset || 'BTC';
  if (F.venue === 'hl') return `hl:${a}`;
  const u = (state.universe || []).find((x) => x.asset === a || x.asset === a.replace(/^k/, ''));
  const m = u?.venues?.[F.venue];
  return m ? `${F.venue}:${m}` : null;
}
function setFlowAsset(a) {
  if (!a) return;
  const asset = String(a).trim();
  if (!asset || asset === V.flow.asset) return;
  V.flow.asset = asset;
  if (V.els.flow) V.els.flow.input.value = asset;
  if (V.visible && V.tab === 'flow') flowSubscribe();
}
async function flowSubscribe() {
  const F = V.flow;
  if (!F.asset) F.asset = state.selected?.asset || 'BTC';
  const key = flowKey();
  // Already watching this market (show() again, or the active venue clicked again): exactly one
  // trades:sub per key is held, so every trades:unsub this view sends matches one of its own subs.
  // A failed subscribe is retried.
  if (key && F.key === key && !F.subErr) { mark('flow'); return; }
  if (F.key) flowUnsubscribe(false);
  F.book = null; F.subErr = null;
  if (!key) { F.key = null; F.subErr = `${F.asset} is not listed on ${VENUE_NAME[F.venue]} (per the hub universe)`; call('book:watch', { key: null }).catch(() => {}); mark('flow'); return; }
  F.key = key; F.tape = new FlowTape(key);
  mark('flow');
  try { await invoke('book:watch', { key }); } catch (e) { if (F.key === key) F.subErr = `book: ${e.message}`; }
  try {
    await invoke('trades:sub', { key });
    // Left this market while the subscribe was in flight: release it now.
    if (F.key !== key) call('trades:unsub', { key }).catch((e) => console.warn('[markets] trades:unsub', e.message));
    else F.tradesKey = key;
  } catch (e) { if (F.key === key) F.subErr = `${F.subErr ? F.subErr + ' · ' : ''}trades: ${e.message}`; }
  mark('flow');
}
// Releases this view's own trade subscription. The engine reference-counts trades:sub per key (the
// terminal charts subscribe the same keys through renderer/chart/datasource.js), so this never ends
// another view's stream. stopBook=false when switching markets: the next book:watch replaces the watch.
function flowUnsubscribe(stopBook = true) {
  const F = V.flow;
  if (!F.key) return;
  const key = F.key;
  F.key = null;
  if (F.tradesKey === key) { F.tradesKey = null; call('trades:unsub', { key }).catch((e) => console.warn('[markets] trades:unsub', e.message)); }
  if (stopBook) call('book:watch', { key: null }).catch((e) => console.warn('[markets] book:watch stop', e.message));
}
function onBook(b) {
  if (!b || b.k !== V.flow.key) return;
  V.flow.book = b; V.flow.bookAt = Date.now();
  mark('flow');
}
function onTrades(d) {
  if (!d || d.key !== V.flow.key || !V.flow.tape) return;
  V.flow.tape.add(d.list);
  mark('flow');
}
function drawDepthLocal(canvas, book) {
  const { ctx, w, h: hh } = fit(canvas);
  if (!w || !hh) return;
  ctx.clearRect(0, 0, w, hh);
  if (!book || !book.bids?.length || !book.asks?.length) return;
  const padB = 18, top = 16, ph = hh - padB - top;
  const cum = (side) => { let s = 0; return side.map(([p, q]) => [+p, (s += +p * +q)]); };
  const B = cum(book.bids), A = cum(book.asks);
  const mid = (B[0][0] + A[0][0]) / 2;
  const span = Math.max(mid - B[B.length - 1][0], A[A.length - 1][0] - mid) || mid * 0.001;
  const mx = Math.max(B[B.length - 1][1], A[A.length - 1][1]);
  const x = (p) => w / 2 + ((p - mid) / span) * (w / 2 - 6), y = (v) => top + ph - (v / mx) * ph;
  const area = (pts, rgb) => {
    ctx.beginPath(); ctx.moveTo(x(pts[0][0]), y(0));
    let py = y(0);
    for (const [p, v] of pts) { ctx.lineTo(x(p), py); py = y(v); ctx.lineTo(x(p), py); }
    ctx.strokeStyle = `rgb(${rgb})`; ctx.lineWidth = 1.2; ctx.stroke();
    ctx.lineTo(x(pts[pts.length - 1][0]), y(0)); ctx.closePath();
    ctx.fillStyle = `rgba(${rgb},.18)`; ctx.fill();
  };
  area(B, '22,199,132'); area(A, '234,57,67');
  ctx.fillStyle = '#f5a623'; ctx.fillRect(Math.round(w / 2), top, 1, ph);
  ctx.font = '10.5px "Cascadia Mono", Consolas, monospace'; ctx.textBaseline = 'middle'; ctx.fillStyle = '#8b929e';
  ctx.textAlign = 'center'; ctx.fillText(fmtPx(mid), w / 2, hh - 8);
  ctx.textAlign = 'left'; ctx.fillText(fmtPx(B[B.length - 1][0]), 4, hh - 8);
  ctx.textAlign = 'right'; ctx.fillText(fmtPx(A[A.length - 1][0]), w - 4, hh - 8);
  ctx.textAlign = 'left'; ctx.fillStyle = '#16c784'; ctx.fillText(`bids ${fmtUsd(B[B.length - 1][1], 0)}`, 4, 8);
  ctx.textAlign = 'right'; ctx.fillStyle = '#ea3943'; ctx.fillText(`asks ${fmtUsd(A[A.length - 1][1], 0)}`, w - 4, 8);
}
function drawDelta(canvas, mins) {
  const { ctx, w, h: hh } = fit(canvas);
  if (!w || !hh) return;
  ctx.clearRect(0, 0, w, hh);
  const mx = Math.max(1, ...mins.map((m) => Math.max(m.buy, m.sell)));
  const n = mins.length, bw = w / n, mid = hh / 2;
  ctx.fillStyle = '#2a2f37'; ctx.fillRect(0, Math.round(mid), w, 1);
  mins.forEach((m, i) => {
    const bh = (m.buy / mx) * (mid - 12), sh = (m.sell / mx) * (mid - 12);
    ctx.fillStyle = 'rgba(22,199,132,.75)'; ctx.fillRect(i * bw + 1, mid - bh, Math.max(1, bw - 2), bh);
    ctx.fillStyle = 'rgba(234,57,67,.75)'; ctx.fillRect(i * bw + 1, mid + 1, Math.max(1, bw - 2), sh);
  });
  ctx.font = '10px "Cascadia Mono", Consolas, monospace'; ctx.fillStyle = '#5a616d'; ctx.textBaseline = 'top';
  ctx.textAlign = 'left'; ctx.fillText(`aggressive buys per minute (max ${fmtBig(mx)})`, 4, 2);
  ctx.textBaseline = 'bottom'; ctx.fillText(`aggressive sells · last ${n} min · ${fmtTime(mins[0]?.t, false)}–${fmtTime(mins[n - 1]?.t, false)} UTC`, 4, hh - 2);
}
function renderFlow() {
  const E = V.els.flow, F = V.flow, now = Date.now();
  E.venue.set(F.venue);
  const st = F.book ? bookStats(F.book) : null;
  const bookAge = F.book ? now - (F.book.r || F.bookAt) : null;
  const lag = F.book && F.book.t && F.book.r ? F.book.r - F.book.t : null;
  const bookStale = !!F.book?.stale || (bookAge != null && bookAge > 15000);
  setText(E.status, F.subErr ? `⚠ ${F.subErr}` : F.key ? `${F.key} · book ${F.book ? `${fmtAge(F.book.r || F.bookAt, now)} ago${lag != null ? `, lag ${lag}ms` : ''}` : 'waiting for first update'}${bookStale ? ' · STALE' : ''}` : '—');
  E.status.classList.toggle('warn', !!F.subErr || bookStale);
  // depth
  const msg = F.subErr ? `Unavailable: ${F.subErr}` : F.key ? `Waiting for the first ${VENUE_NAME[F.venue]} book for ${F.key}` : 'Not subscribed';
  if (depthMod && typeof depthMod.drawDepth === 'function') { try { depthMod.drawDepth(E.cv, F.book, { hoverX: F.hoverX ?? null, message: msg }); } catch (e) { console.error('[markets] depth.js', e); drawDepthLocal(E.cv, F.book); } }
  else drawDepthLocal(E.cv, F.book);
  // Imbalance: the hub's value (top-10 levels by size) when the book event carries it. The depth chart's own
  // IMB figure covers only the price range it plots (±span), so the two can differ; both are labelled.
  const imb = F.book && Number.isFinite(F.book.imbalance) ? { v: F.book.imbalance, src: 'top 10 levels by size' } : st ? { v: st.imbalance, src: 'top 10 levels by $' } : null;
  setText(E.depth.meta, st ? `mid ${fmtPx(st.mid)} · spread ${fmtNum(st.spreadBps, 2)}bp · imb top-10 ${imb ? fmtPct(imb.v * 100, 1) : '—'} · bid/ask $ ±0.5% ${fmtBig(st.w50.bid)}/${fmtBig(st.w50.ask)} · ±1% ${fmtBig(st.w100.bid)}/${fmtBig(st.w100.ask)}` : F.key ? 'waiting for book' : '');
  E.depth.meta.title = st ? `Imbalance = (bid − ask) / (bid + ask) over the top 10 levels, ${imb?.src}. The chart's IMB covers only the plotted price range (±the shallower side's depth), so the two can differ.${typeof F.book?.src === 'string' ? `
Book source: ${F.book.src}` : ''}` : '';
  // ladder
  if (F.book) {
    const N = 16;
    const asks = (F.book.asks || []).slice(0, N).map(([p, q]) => [+p, +q]);
    const bids = (F.book.bids || []).slice(0, N).map(([p, q]) => [+p, +q]);
    let ca = 0; const aRows = asks.map(([p, q]) => ({ p, q, cum: (ca += p * q) })).reverse();
    let cb = 0; const bRows = bids.map(([p, q]) => ({ p, q, cum: (cb += p * q) }));
    const mx = Math.max(ca, cb, 1);
    const row = (r, side) => h(`tr.${side}`, td([h(`i.bar.${side === 'bid' ? 'b' : 's'}`, { style: { width: `${Math.round((r.cum / mx) * 60)}px`, marginRight: '4px' } }), fmtBig(r.cum)], 'num'), td(fmtNum(r.q, r.q >= 100 ? 0 : r.q >= 1 ? 2 : 4), 'num'), td(fmtPx(r.p), 'num px'));
    mountKids(E.lb, aRows.map((r) => row(r, 'ask')), h('tr.mid', h('td', { colspan: 3 }, st ? `spread ${fmtPx(st.bestAsk - st.bestBid)} · ${fmtNum(st.spreadBps, 2)}bp` : '')), bRows.map((r) => row(r, 'bid')));
    setText(E.ladder.meta, `${F.book.bids?.length || 0} bid / ${F.book.asks?.length || 0} ask levels · ${VENUE_NAME[F.venue]}`);
  } else { mountKids(E.lb); setText(E.ladder.meta, ''); }
  // aggressor flow
  const T = F.tape;
  if (T) {
    const tot = T.buyUsd + T.sellUsd;
    const cell = (k, v, sub, c = '') => h('div.vstat', h('span', k), h(`b${c ? '.' + c : ''}`, v), h('small', sub));
    mountKids(E.aggStats,
      cell('Aggressive buys', fmtBig(T.buyUsd), `${T.buyN} trades`, 'up'),
      cell('Aggressive sells', fmtBig(T.sellUsd), `${T.sellN} trades`, 'dn'),
      cell('Net (buy − sell)', `${T.buyUsd - T.sellUsd >= 0 ? '+' : '−'}${fmtBig(Math.abs(T.buyUsd - T.sellUsd))}`, tot ? `buy share ${((T.buyUsd / tot) * 100).toFixed(1)}%` : 'no trades yet', cls(T.buyUsd - T.sellUsd)),
      cell('Window', T.firstT ? `${Math.max(1, Math.round((now - T.firstT) / MIN))}m` : '—', `since ${fmtTime(T.since)} UTC subscribe`));
    drawDelta(E.aggCv, T.perMinute(30, now));
    setText(E.agg.meta, `every trade received on ${F.key} since ${fmtTime(T.since)} UTC (side = aggressor)`);
    const big = T.large(F.big);
    mountKids(E.tb, big.map((t) => h('tr', td(fmtTime(t.t), 'dim'), td(t.side.toUpperCase(), t.side === 'buy' ? 'up' : 'dn'), td(fmtPx(t.p), 'num'), td(fmtNum(t.q, t.q >= 100 ? 0 : 3), 'num'), td(fmtUsd(t.usd, 0), `num ${t.side === 'buy' ? 'up' : 'dn'}`))));
    setText(E.tapeEmpty, big.length ? '' : `No prints ≥ ${fmtUsd(F.big, 0)} since ${fmtTime(T.since)} UTC (${T.trades.length} trades seen).`);
    E.tapeEmpty.style.display = big.length ? 'none' : '';
    setText(E.tape.meta, `≥ ${fmtUsd(F.big, 0)} · ${big.length} shown`);
  } else { mountKids(E.aggStats); mountKids(E.tb); setText(E.tapeEmpty, F.subErr ? `Unavailable: ${F.subErr}` : 'Not subscribed.'); }
}

// ------------------------------------------------------------------ FUNDING
const FUND_COLS = [
  ['coin', 'Perp', 'l'], ['settledApr', 'HL settled (last hr)'], ['estApr', 'HL estimate (this hr)'], ['bin', 'Binance*'], ['bybit', 'Bybit*'],
  ['gap', 'HL − CEX avg'], ['payer', 'Who pays'], ['perDay10k', '$/day per $10k'], ['premium', 'Premium'], ['oiUsd', 'Open interest'], ['volUsd', '24h volume'],
];
function buildFund() {
  const pane = V.els.panes.get('fund');
  const p = panel('Funding · annualized (APR)', { tools: [h('button.vbtn', { type: 'button', onclick: () => loadSettled(true) }, 'Refresh settled')] });
  const head = h('tr', FUND_COLS.map(([k, label, c]) => h(`th.sort${c ? '.' + c : ''}`, { dataset: { k }, onclick: () => { const F = V.fund; if (k === 'payer') return; F.dir = F.sort === k ? -F.dir : -1; F.sort = k; mark('fund'); } }, label)));
  const tbody = h('tbody');
  navRows(tbody, (tr) => pickAsset(tr.dataset.asset));
  onPick(tbody, 'tr[data-asset]', (tr) => pickAsset(tr.dataset.asset));
  p.body.appendChild(h('table.vt', h('thead', head), tbody));
  const foot = h('div.vp-foot', '* predicted, relayed by Hyperliquid (predictedFundings). Binance and Bybit are geo-blocked from this machine; their rates are normalized to APR by each venue\'s funding interval. HL settled = last hourly settlement (fundingHistory); HL estimate = running estimate for the current hour (activeAssetCtx), noisy right after the hour.');
  foot.style.whiteSpace = 'normal';
  p.el.appendChild(foot);
  pane.appendChild(p.el);
  V.els.fund = { p, head, tbody };
}
function renderFund() {
  const E = V.els.fund, F = V.fund, now = Date.now();
  let rows = fundingTable(state.ctx || {}, state.funding || [], F.settled).filter((r) => (r.oiUsd || 0) > 0);
  const k = F.sort;
  // Rate columns sort by magnitude (the extremes are what matter); missing values always sink.
  const val = (r) => (['estApr', 'settledApr', 'bin', 'bybit', 'gap', 'perDay10k', 'premium'].includes(k) && r[k] != null ? Math.abs(r[k]) : r[k]);
  rows.sort((a, b) => {
    if (k === 'coin') return -F.dir * String(a.coin).localeCompare(String(b.coin));
    const x = val(a), y = val(b);
    if (x == null) return y == null ? 0 : 1;
    if (y == null) return -1;
    return F.dir === -1 ? y - x : x - y;
  });
  rows = rows.slice(0, 60);
  E.head.querySelectorAll('th').forEach((th) => th.classList.toggle('sorted', th.dataset.k === k));
  const pc = (v, d = 1) => [fmtPct(v, d), `num ${cls(-v)}`];
  const dash = ['—', 'dim'];
  if (rows.length) syncRows(E.tbody, rows, (r) => r.coin, (r) => [
    [[logo(r.coin, 13), r.coin], 'sym'],
    r.settledApr == null ? [F.loading ? '…' : '—', 'dim'] : [fmtPct(r.settledApr, 1), `num ${cls(-r.settledApr)}`, `settled ${fmtTime(r.settledT)} UTC`],
    pc(r.estApr), r.bin == null ? dash : pc(r.bin), r.bybit == null ? dash : pc(r.bybit),
    r.gap == null ? dash : [`${r.gap >= 0 ? '+' : ''}${r.gap.toFixed(1)}`, 'num'],
    [r.estApr > 0 ? 'longs → shorts' : r.estApr < 0 ? 'shorts → longs' : 'flat', r.estApr > 0 ? 'dn' : r.estApr < 0 ? 'up' : 'dim'],
    [r.perDay10k == null ? '—' : fmtUsd(Math.abs(r.perDay10k), 2), 'num'],
    [r.premium == null ? '—' : fmtBps(r.premium * 1e4, 1), 'num mut'],
    [fmtBig(r.oiUsd), 'num'], [fmtBig(r.volUsd), 'num'],
  ], (r) => ({ cls: 'click', tab: 0, asset: r.coin }));
  else mountKids(E.tbody, h('tr', h('td', { colspan: FUND_COLS.length }, 'Waiting for Hyperliquid market contexts.')));
  const ctxT = Math.max(0, ...rows.map((r) => r.t || 0));
  setText(E.p.meta, `${rows.length} perps by ${FUND_COLS.find((c) => c[0] === k)?.[1] || k} · HL ctx ${ctxT ? fmtAge(ctxT, now) + ' ago' : '—'} · settled for top 30 by OI ${F.loading ? 'loading…' : F.settledAt ? fmtAge(F.settledAt, now) + ' ago' : 'not loaded'}${F.err ? ' · ' + F.err : ''}`);
}

// ------------------------------------------------------------------ WHALES
function buildWhale() {
  const pane = V.els.panes.get('whale');
  const agg = panel('Net positioning of tracked wallets', { cls: 'wh-agg' });
  const at = h('tbody');
  agg.body.appendChild(h('table.vt', h('thead', h('tr', h('th', 'Perp'), h('th.l', 'Long vs short'), h('th', 'Long $'), h('th', 'Short $'), h('th', 'Net'), h('th', 'Wallets'))), at));
  onPick(at, 'tr[data-asset]', (tr) => pickAsset(tr.dataset.asset));
  navRows(at, (tr) => pickAsset(tr.dataset.asset));
  const ev = panel('Latest moves (≥ $250K)');
  const et = h('tbody');
  ev.body.appendChild(h('table.vt', h('thead', h('tr', h('th', 'Time UTC'), h('th.l', 'Move'), h('th', 'Perp'), h('th', 'Notional'), h('th', 'Wallet'))), et));
  const wl = panel('Tracked wallets');
  const wt = h('tbody');
  wl.body.appendChild(h('table.vt', h('thead', h('tr', h('th', 'Wallet'), h('th', 'Account value'), h('th', '30d PnL'), h('th.l', 'Largest positions'))), wt));
  pane.append(agg.el, ev.el, wl.el);
  V.els.whale = { agg, at, ev, et, wl, wt };
}
function renderWhale() {
  const E = V.els.whale, w = state.whales, now = Date.now();
  if (!w) {
    for (const [p, tb] of [[E.agg, E.at], [E.ev, E.et], [E.wl, E.wt]]) { mountKids(tb, h('tr', h('td', { colspan: 6 }, 'Waiting for the whale tracker (Hyperliquid leaderboard + clearinghouseState).'))); setText(p.meta, ''); }
    return;
  }
  const short = (a) => `${String(a).slice(0, 6)}…${String(a).slice(-4)}`;
  const updated = w.t || w.updated || null;
  const agg = w.agg || [];
  const mx = Math.max(1, ...agg.map((a) => a.long + a.short));
  mountKids(E.at, agg.length ? agg.map((a) => {
    const tot = a.long + a.short, net = a.long - a.short;
    return h('tr.click', { tabindex: 0, dataset: { asset: a.coin } }, td([logo(a.coin, 13), a.coin], 'sym'),
      h('td.l', h('span.wh-bar', { style: { width: `${Math.max(30, Math.round((tot / mx) * 220))}px` } }, h('i', { style: { width: `${tot ? (a.long / tot) * 100 : 0}%` } }))),
      td(fmtBig(a.long), 'num up'), td(fmtBig(a.short), 'num dn'), td(`${net >= 0 ? '+' : '−'}${fmtBig(Math.abs(net))}`, `num ${cls(net)}`), td(String(a.n ?? '—'), 'num'));
  }) : h('tr', h('td', { colspan: 6 }, 'No open positions among the tracked wallets.')));
  const cov = w.coverage;
  setText(E.agg.meta, `${cov ? `${cov.ok}/${cov.total} wallets polled` : `${(w.wallets || []).length} wallets`} · ${w.src || 'Hyperliquid clearinghouseState'}${updated ? ` · ${fmtAge(updated, now)} ago` : ''}${w.stale ? ' · STALE' : ''}`);
  E.agg.meta.classList.toggle('warn', !!w.stale || !!(cov && cov.failed && cov.failed.length));
  const evs = w.events || [];
  const VERB = { open: 'opened', add: 'added', reduce: 'reduced', flip: 'flipped to', close: 'closed' };
  mountKids(E.et, evs.length ? evs.slice(0, 60).map((e) => h('tr', { title: e.prevT ? `observed between snapshots ${fmtTime(e.prevT)} and ${fmtTime(e.t)} UTC` : '' },
    td(fmtTime(e.t), 'dim'), td(`${VERB[e.kind] || e.kind} ${e.side}${e.lev ? ` ${e.lev}x` : ''}`, `l ${e.side === 'long' ? 'up' : 'dn'}`), td(e.coin, 'sym'), td(fmtBig(e.usd), 'num'), td(short(e.addr), 'dim')))
    : h('tr', h('td', { colspan: 5 }, 'No moves yet. A move is recorded when a tracked wallet opens, adds 25%+, reduces 25%+, flips or closes a position of $250K or more between two polls.')));
  setText(E.ev.meta, `${evs.length} moves recorded since the tracker started`);
  const ws = (w.wallets || []).slice().sort((a, b) => (b.av || 0) - (a.av || 0));
  mountKids(E.wt, ws.length ? ws.map((x) => h('tr', h('td.mono', { title: x.addr }, `${x.rank ? '#' + x.rank + ' ' : ''}${short(x.addr)}${x.custom || x.name === 'custom' ? ' (yours)' : x.name ? ' ' + x.name : ''}`), td(fmtBig(x.av), 'num'), td(x.month ? fmtBig(x.month) : '—', `num ${cls(x.month)}`),
    td((x.positions || []).map((p) => `${p.side === 'long' ? 'L' : 'S'} ${p.coin} ${fmtBig(p.usd)}${p.lev ? ` ${p.lev}x` : ''}`).join(' · ') || 'flat', 'l mut')))
    : h('tr', h('td', { colspan: 4 }, 'No wallets tracked.')));
  const failed = cov?.failed || [];
  setText(E.wl.meta, `leaderboard top 30-day PnL, account > $2M, plus addresses you added in Settings${w.leaderboardAt ? ` · list ${fmtAge(w.leaderboardAt, now)} old` : ''}${failed.length ? ` · ${failed.length} failed: ${failed.slice(0, 2).map((f) => `${short(f.addr)} ${f.error}`).join('; ')}` : ''}`);
}

// ------------------------------------------------------------------ CORRELATION
function buildCorr() {
  const pane = V.els.panes.get('corr');
  const m = panel('Correlation matrix · 1h log returns');
  const grid = h('div.corr-grid');
  m.body.appendChild(grid);
  const side = panel('Most and least correlated pairs');
  const tb = h('tbody');
  side.body.appendChild(h('table.vt', h('thead', h('tr', h('th', 'Pair'), h('th', 'ρ'))), tb));
  pane.append(m.el, side.el);
  new ResizeObserver(() => mark('corr')).observe(m.body);
  V.els.corr = { m, grid, side, tb };
}
function renderCorr() {
  const E = V.els.corr, now = Date.now();
  const coins = topByVolume(20);
  const byCoin = {};
  for (const c of coins) if (BARS.has(c)) byCoin[c] = BARS.get(c).bars;
  // Only the view's own time-aligned, closed-bar matrix is shown. (The legacy engine 'corr' snapshot
  // aligns nothing and includes the forming candle, so it is deliberately not used as a fallback.)
  const C = corrMatrix(byCoin, 48, now), src = `Hyperliquid 1h candles, ${C.n} common closed bars ${C.from ? `${fmtDateTime(C.from)} → ${fmtDateTime(C.to + HOUR)} UTC` : ''}`;
  const n = C.coins.length;
  if (n < 2) {
    mountKids(E.grid, empty(V.bars.loading ? `Loading 1h candles ${V.bars.done}/${V.bars.total}…` : 'Needs at least two coins with 49 closed 1h candles.'));
    setText(E.m.meta, ''); mountKids(E.tb); return;
  }
  const bw = E.m.body.clientWidth - 16, bh = E.m.body.clientHeight - 16;
  const size = Math.floor(Math.max(16, Math.min(46, (bw - 60) / n, (bh - 20) / (n + 1))));
  E.grid.style.gridTemplateColumns = `60px repeat(${n}, ${size}px)`;
  E.grid.style.gridAutoRows = `${size}px`;
  const kids = [h('div.ax')].concat(C.coins.map((c) => h('div.ax', { title: c }, c.length > 5 ? c.slice(0, 5) : c)));
  C.m.forEach((row, i) => {
    kids.push(h('div.ax.r', C.coins[i]));
    row.forEach((v, j) => {
      const bg = i === j ? '#15171b' : v == null ? '#0b0c0e' : v >= 0 ? `rgba(245,166,35,${(Math.pow(v, 1.6) * 0.9).toFixed(3)})` : `rgba(59,156,255,${Math.min(0.9, -v * 1.3).toFixed(3)})`;
      kids.push(h('div.cc', { style: { background: bg }, title: `${C.coins[i]} / ${C.coins[j]}: ${v == null ? 'n/a' : v.toFixed(3)}` }, i !== j && size >= 30 && v != null ? v.toFixed(2).replace(/^(-?)0\./, '$1.') : ''));
    });
  });
  mountKids(E.grid, kids);
  // Of the 20 highest-volume perps, only those whose candles have loaded are in the matrix: say so.
  setText(E.m.meta, `${n} of the ${coins.length} highest-volume perps${V.bars.loading ? ` (1h candles loading ${V.bars.done}/${V.bars.total})` : n < coins.length ? ' (others lack 49 aligned closed 1h bars)' : ''} · ${src}`);
  const pairs = [];
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (C.m[i][j] != null) pairs.push([C.coins[i], C.coins[j], C.m[i][j]]);
  pairs.sort((a, b) => b[2] - a[2]);
  const show = pairs.slice(0, 15).concat(pairs.length > 30 ? [null] : [], pairs.slice(-15).filter((p) => !pairs.slice(0, 15).includes(p)));
  mountKids(E.tb, show.map((p) => (p ? h('tr', td(`${p[0]} / ${p[1]}`, 'sym'), td(p[2].toFixed(3), `num ${p[2] >= 0.8 ? 'amb' : p[2] < 0.3 ? 'mut' : ''}`)) : h('tr', h('td', { colspan: 2, class: 'dim' }, '…')))));
  setText(E.side.meta, 'ρ ≥ 0.8 is effectively the same bet');
}

// ------------------------------------------------------------------ CALENDAR
function buildCal() {
  const pane = V.els.panes.get('cal');
  const earn = panel('Earnings · market-moving companies', { cls: 'cal-earn' });
  const days = h('div.cal-days');
  earn.body.classList.add('noscroll');
  earn.body.appendChild(days);
  const econ = panel('US economic releases · this week', { cls: 'cal-econ' });
  const et = h('tbody');
  econ.body.appendChild(h('table.vt', h('thead', h('tr', h('th', 'Date'), h('th', 'Time UTC'), h('th.l', 'Release'), h('th', 'Impact'), h('th', 'Forecast'), h('th', 'Previous'), h('th', 'In'))), et));
  const unl = panel('Token unlocks · next 30 days', { cls: 'cal-unl' });
  const ut = h('tbody');
  unl.body.appendChild(h('table.vt', h('thead', h('tr', h('th', 'Token'), h('th', '30d % supply'), h('th', 'Tokens'), h('th', 'Largest day'), h('th', 'Type'), h('th', 'Data'))), ut));
  onPick(ut, 'tr[data-asset]', (tr) => pickAsset(tr.dataset.asset));
  pane.append(earn.el, econ.el, unl.el);
  V.els.cal = { earn, days, econ, et, unl, ut };
}
// Calendar snapshot (engine/intel/calendar.js) -> display model. Days keep their source status:
// 'ok' | 'none' (Nasdaq answered: no reports) | 'failed' (no good copy) | 'stale' (last good copy after a failure) | 'pending'.
export function calendarModel(cal, now = Date.now()) {
  if (!cal) return null;
  const today = new Date(now).toISOString().slice(0, 10);
  const days = (cal.days || []).map((d) => ({ ...d, today: d.date === today, past: d.date < today, status: d.status || (d.error ? 'failed' : (d.items || []).length ? 'ok' : 'none') }));
  const e = cal.econ;
  const econ = Array.isArray(e) ? { status: 'ok', items: e, fetchedAt: cal.t || null } : e || { status: 'pending', items: [] };
  const items = (econ.items || []).map((x) => ({ ...x, t: x.t ?? x.ts })).filter((x) => Number.isFinite(x.t)).sort((a, b) => a.t - b.t);
  return { days, econ: { ...econ, items }, t: cal.t || null, src: cal.src || 'Nasdaq earnings calendar', failedDays: days.filter((d) => d.status === 'failed').length, staleDays: days.filter((d) => d.status === 'stale').length };
}
// Unlocks view (engine/intel/unlocks.js): { events: rows, failed, t, src, horizonDays }.
export function unlockRows(u) {
  if (!u) return null;
  const rows = Array.isArray(u) ? u : u.events || [];
  return { upcoming: rows.filter((r) => !r.none && r.tokens30 > 0), none: rows.filter((r) => r.none), failed: Array.isArray(u) ? [] : u.failed || [], t: u.t || null, horizonDays: u.horizonDays || 30 };
}
function renderCal() {
  const E = V.els.cal, now = Date.now();
  const C = calendarModel(state.calendar, now);
  if (!C || !C.days.length) mountKids(E.days, empty(C ? 'The earnings calendar has no days to show.' : 'Waiting for the calendar (Nasdaq earnings, Forex Factory weekly US releases).'));
  else {
    const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    mountKids(E.days, C.days.map((d) => {
      const dt = new Date(d.date + 'T12:00:00Z');
      const maxCap = Math.max(1, ...(d.items || []).map((i) => i.cap || 0));
      const tiles = (d.items || []).slice(0, 9).map((i) => {
        const bg = i.surprise != null ? heatColor(i.surprise / 20) : d.past ? '#121418' : `rgba(59,156,255,${(0.1 + 0.35 * Math.sqrt((i.cap || 0) / maxCap)).toFixed(2)})`;
        const sub = i.surprise != null ? `${i.surprise >= 0 ? 'beat' : 'miss'} ${fmtPct(i.surprise, 0)}` : i.when === 'pre' ? 'pre-mkt' : i.when === 'post' ? 'post-mkt' : fmtBig(i.cap);
        return h(`div.cal-er${i.watch ? '.watch' : ''}`, { style: { background: bg, flexGrow: String(Math.max(1, Math.pow((i.cap || 0) / maxCap, 0.4) * 4).toFixed(2)) },
          title: `${i.name} · mcap ${fmtUsd(i.cap, 0)}${i.fiscalQuarter ? ` · quarter ending ${i.fiscalQuarter}` : ''}${i.epsF != null ? ` · EPS forecast ${i.epsF}` : ''}${i.eps != null ? ` · EPS ${i.eps}` : ''}${i.surprise != null ? ` · surprise ${fmtPct(i.surprise, 1)}` : ''}` }, h('b', i.sym), h('small', sub));
      });
      const status = d.status === 'failed' ? h('div.cal-none.dn', { title: d.error || '' }, 'FAILED: source error') : d.status === 'pending' ? h('div.cal-none', 'loading…') : d.status === 'none' ? h('div.cal-none', 'No reports') : null;
      return h(`div.cal-day${d.today ? '.today' : ''}${d.past ? '.past' : ''}`, h('header', h('span', d.today ? 'Today' : DOW[dt.getUTCDay()]), h('b', String(dt.getUTCDate())), d.status === 'stale' ? h('span.warn', { title: d.error || '' }, 'STALE') : null),
        tiles.length ? tiles : status, d.total > (d.items || []).length ? h('div.cal-none', `+${d.total - d.items.length} smaller`) : null);
    }));
  }
  setText(E.earn.meta, C ? `${C.src} · amber edge = crypto-linked · green beat / red miss${C.t ? ` · ${fmtAge(C.t, now)} ago` : ''}${C.failedDays ? ` · ${C.failedDays} day(s) failed` : ''}${C.staleDays ? ` · ${C.staleDays} stale` : ''}` : '');
  E.earn.meta.classList.toggle('warn', !!(C && (C.failedDays || C.staleDays)));
  const ec = C?.econ;
  mountKids(E.et, ec && ec.items.length ? ec.items.map((e) => h('tr', { class: e.t < now ? 'dim' : '' }, td(fmtDate(e.t), 'dim'), td(fmtTime(e.t, false), 'num'), td(e.title, 'l hi'),
    td(String(e.impact || '').toUpperCase(), e.impact === 'high' ? 'dn' : 'warn'), td(e.actual ? `${e.actual} (act)` : e.forecast || '—', 'num'), td(e.previous || '—', 'num mut'), td(e.t > now ? fmtIn(e.t - now) : 'done', 'num dim')))
    : h('tr', h('td', { colspan: 7, class: ec?.status === 'failed' ? 'dn' : '' }, !C ? 'Waiting for the calendar.' : ec.status === 'failed' ? `Unavailable: ${ec.error || 'Forex Factory feed failed'}` : ec.status === 'pending' ? 'Loading the Forex Factory weekly feed…' : 'No US high/medium-impact releases this week (Forex Factory feed).')));
  setText(E.econ.meta, `${ec?.src || 'Forex Factory weekly feed'}, USD high and medium impact${ec?.fetchedAt ? ` · ${fmtAge(ec.fetchedAt, now)} ago` : ''}${ec?.status === 'stale' ? ` · STALE (${ec.error || 'refresh failed'})` : ''}`);
  E.econ.meta.classList.toggle('warn', ec?.status === 'stale' || ec?.status === 'failed');
  const U = unlockRows(state.unlocks);
  const rows = U ? [...U.upcoming.slice(0, 40).map((u) => h('tr.click', { dataset: { asset: u.coin }, title: `${u.denominator ? `% of ${u.denominator.basis}` : 'no supply denominator'}${u.error ? ` · refresh failed: ${u.error}` : ''}` },
    td([logo(u.coin, 13), u.coin, u.onHyperliquid === false ? h('span.dim', ' (not on HL)') : null], 'sym'), td(u.pct30 == null ? '—' : fmtPct(u.pct30, 2, false), 'num dn'), td(fmtBig(u.tokens30), 'num'),
    td(`${fmtDate(u.cliffT)}${u.cliffPct != null ? ` (${fmtPct(u.cliffPct, 2, false)})` : ''}`, 'num'), td(u.isCliff ? 'cliff' : 'linear', u.isCliff ? 'warn' : 'mut'), td(u.stale ? 'STALE' : fmtAge(u.fetchedAt, now), u.stale ? 'warn' : 'dim'))),
  U.none.length ? h('tr', h('td', { colspan: 6, class: 'dim', title: U.none.map((u) => `${u.coin}: ${u.note || ''}`).join('\n') }, `No documented unlocks in ${U.horizonDays} days: ${U.none.map((u) => u.coin).join(', ')}`)) : null,
  U.failed.length ? h('tr', h('td', { colspan: 6, class: 'dn' }, `Failed: ${U.failed.map((f) => `${f.coin} (${f.error})`).join('; ')}`)) : null] : [];
  mountKids(E.ut, U ? rows : h('tr', h('td', { colspan: 6 }, 'Waiting for DefiLlama emissions data.')));
  setText(E.unl.meta, U ? `DefiLlama emissions · % of the stated supply denominator (hover a row)${U.t ? ` · ${fmtAge(U.t, now)} ago` : ''}` : '');
}

const RENDER = { scan: renderScan, heat: renderHeat, flow: renderFlow, liq: renderLiq, fp: renderFp, fund: renderFund, whale: renderWhale, corr: renderCorr, cal: renderCal };

registerView({ id: 'markets', title: 'MARKETS', key: 'F2', mount, show, hide, tab: setTab, tabs: TABS.map(([id]) => id) });

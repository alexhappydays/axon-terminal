'use strict';
// Solana memecoin strategy "survivor-momentum" v2. Pure functions, deterministic, tested.
//
// Calibrated from historical data, not intuition (details and sources: docs/SOLANA_MEMECOIN.md):
// - MELT/MemeTrans (41,470 Pump.fun migrations, Dec 2024 – Feb 2025): buying AT migration and selling
//   within the next hour returned a median of -68%; 63% lost more than half; 91% traded at least 12%
//   below the migration price within 20 minutes. -> Never enter young pairs (minPairAgeMin).
// - Same data: tokens whose price held >= 70% of the migration price for the first 20 minutes went on
//   to a positive median 1h return (+25% .. +58%), versus -82% for those that fell below 30%.
//   -> Require that the token has HELD UP since launch (survivor filter), using the change since
//   launch as an observable proxy for "never collapsed".
// - Same data: high-risk launches had fewer buy transactions, fewer holders, larger average buys and
//   more concentrated early holdings. -> Require broad participation (h1 buys) and leave holder
//   concentration to the safety checks.
// - Same data: having Twitter/website/Telegram links did NOT lower risk (with Twitter: 81.8% high-risk
//   vs 72.2% without). -> Socials are not used as a positive signal.
// - Same data: the SOL 24h trend at launch made no measurable difference; launch hour did (08–12 UTC
//   cohorts best) but from one 3-month window, so it is recorded as a feature, not used as a filter.
//
// v3 (2026-12-08): the same survivor filters, plus LIVE features from the desk's own price history
// (sampled every few seconds), so a fading 5-minute window no longer reads as momentum:
// - r60 / r180: price change over the last 1 and 3 minutes, from our own snapshots
// - drawFromHigh: how far the price sits below its own high of the last 5 minutes
// - liqTrend: liquidity change over the last 3 minutes (draining liquidity = exit risk)
// Exits gained a breakeven lock and a "momentum died" exit; thresholds can be tightened or relaxed by
// engine/solana/adaptive.js from the forward results of recent signals.
//
// The score is a ranking index (0..100), never a probability of profit.
const STRATEGY = Object.freeze({ id: 'survivor-momentum', version: 3 });

const DEFAULTS = Object.freeze({
  quotes: ['SOL', 'WSOL', 'USDC'],
  minLiqUsd: 40000, maxLiqUsd: 3000000,
  minPairAgeMin: 45, maxPairAgeH: 72,
  maxFdvToLiq: 25,
  minH1Buys: 150,           // participation (high-risk launches have fewer buys/holders)
  minM5Buys: 30,
  minM5BuySell: 1.25,
  minM5ChgPct: 2, maxM5ChgPct: 25,   // momentum, but not chasing a vertical candle
  minH1ChgPct: 0,
  minVolAccel: 1.5,          // (m5 volume * 12) / h1 volume
  maxDrawdownSinceLaunchPct: 30,     // survivor filter: since-launch change must be >= -30%
  confirmSnapshots: 2, confirmGapMs: 8000,
  // live features (own history)
  liveMinSpanMs: 45000,      // need at least this much own history before entering
  minR60Pct: 0,              // price over the last minute must not be falling
  maxDrawFromHighPct: 8,     // and must sit within 8% of its own 5-minute high (not a fading spike)
  minLiqTrendPct: -10,       // and liquidity must not be draining
  minScore: 0,               // raised by the adaptive layer when recent signals did badly
});

function clampCfg(c = {}) {
  const o = { ...DEFAULTS };
  const n = (k, lo, hi) => { if (Number.isFinite(+c[k])) o[k] = Math.min(hi, Math.max(lo, +c[k])); };
  n('minLiqUsd', 5000, 1e7); n('maxLiqUsd', 10000, 1e9); n('minPairAgeMin', 20, 1440); n('maxPairAgeH', 1, 720);
  n('maxFdvToLiq', 2, 500); n('minH1Buys', 0, 100000); n('minM5Buys', 0, 10000); n('minM5BuySell', 0.5, 10);
  n('minM5ChgPct', -50, 100); n('maxM5ChgPct', 0, 500); n('minH1ChgPct', -100, 500); n('minVolAccel', 0, 50);
  n('maxDrawdownSinceLaunchPct', 5, 90); n('confirmSnapshots', 1, 10); n('confirmGapMs', 0, 600000);
  n('liveMinSpanMs', 0, 600000); n('minR60Pct', -20, 50); n('maxDrawFromHighPct', 1, 90); n('minLiqTrendPct', -90, 50); n('minScore', 0, 100);
  return o;
}

/** Deterministic features from one snapshot. Unknown inputs stay null. */
function features(p, now) {
  const m5 = p.txns.m5 || null, h1 = p.txns.h1 || null;
  const ageMin = p.created ? (now - p.created) / 60000 : null;
  // Change since launch, observable from DexScreener windows that cover the whole pair life.
  let sinceLaunch = null;
  if (ageMin != null) {
    if (ageMin <= 360 && p.chg.h6 != null) sinceLaunch = p.chg.h6;
    else if (ageMin <= 1440 && p.chg.h24 != null) sinceLaunch = p.chg.h24;
  }
  const hour = new Date(now).getUTCHours();
  return {
    mint: p.mint, symbol: p.symbol, t: p.t, ageMs: now - p.t, quote: p.quote,
    liq: p.liq, ageMin, fdvToLiq: p.fdv != null && p.liq ? p.fdv / p.liq : null,
    m5Buys: m5 ? m5.buys : null, m5Sells: m5 ? m5.sells : null, h1Buys: h1 ? h1.buys : null,
    m5BuySell: !m5 || m5.buys + m5.sells === 0 ? null : m5.sells === 0 ? Math.min(m5.buys, 99) : m5.buys / m5.sells,
    m5Chg: p.chg.m5 ?? null, h1Chg: p.chg.h1 ?? null, sinceLaunch,
    volAccel: p.vol.m5 != null && p.vol.h1 > 0 ? (p.vol.m5 * 12) / p.vol.h1 : null,
    hourUtc: hour,
  };
}

/**
 * Live features from the desk's own snapshot history (oldest first). Price = priceNative (in the quote
 * token), so SOL moves do not leak in. Anything without enough history stays null.
 */
function liveFeatures(history, now) {
  const out = { spanMs: 0, r60: null, r180: null, drawFromHigh: null, liqTrend: null, samples: 0 };
  if (!history || !history.length) return out;
  const last = history[history.length - 1];
  out.spanMs = last.t - history[0].t;
  const back = (ms) => { for (let i = history.length - 1; i >= 0; i--) if (last.t - history[i].t >= ms) return history[i]; return null; };
  const chg = (a, b) => (a && b && a.priceNative > 0 ? (b.priceNative / a.priceNative - 1) * 100 : null);
  out.r60 = chg(back(Math.min(60e3, out.spanMs)), last);   // short history: change over what we have (the span gate decides if that is enough)
  out.r180 = chg(back(180e3), last);
  let hi = 0, n = 0;
  for (let i = history.length - 1; i >= 0 && last.t - history[i].t <= 300e3; i--) { hi = Math.max(hi, history[i].priceNative); n++; }
  out.samples = n;
  out.drawFromHigh = hi > 0 && n >= 3 ? (1 - last.priceNative / hi) * 100 : null;
  const l0 = back(180e3);
  out.liqTrend = l0 && l0.liq > 0 && last.liq != null ? (last.liq / l0.liq - 1) * 100 : null;
  return out;
}
function checkLive(L, c) {
  const r = [], fx = (v, d = 1) => (v == null ? 'n/a' : Number(v).toFixed(d));
  if (L.spanMs < c.liveMinSpanMs) { r.push(`awaiting live data (${Math.round(L.spanMs / 1000)}s of ${Math.round(c.liveMinSpanMs / 1000)}s)`); return r; }
  if (L.r60 == null) r.push('1-minute change unknown');
  else if (L.r60 < c.minR60Pct) r.push(`last minute ${fx(L.r60)}% < ${c.minR60Pct}% (momentum fading now)`);
  if (L.drawFromHigh != null && L.drawFromHigh > c.maxDrawFromHighPct) r.push(`${fx(L.drawFromHigh)}% below its 5-minute high (> ${c.maxDrawFromHighPct}%)`);
  if (L.liqTrend != null && L.liqTrend < c.minLiqTrendPct) r.push(`liquidity ${fx(L.liqTrend)}% in 3 minutes (draining)`);
  return r;
}

/** Filter reasons for one feature set (empty = pass). Missing inputs fail closed. */
function check(f, c) {
  const r = [];
  const fx = (v, d = 1) => (v == null ? 'n/a' : Number(v).toFixed(d));
  if (!c.quotes.includes(f.quote)) r.push(`quote ${f.quote || '?'} not allowed`);
  if (f.liq == null) r.push('liquidity unknown');
  else if (f.liq < c.minLiqUsd) r.push(`liquidity $${Math.round(f.liq)} < $${c.minLiqUsd}`);
  else if (f.liq > c.maxLiqUsd) r.push(`liquidity $${Math.round(f.liq)} > $${c.maxLiqUsd}`);
  if (f.ageMin == null) r.push('pair age unknown');
  else if (f.ageMin < c.minPairAgeMin) r.push(`pair ${fx(f.ageMin, 0)}m old < ${c.minPairAgeMin}m (post-migration dump window)`);
  else if (f.ageMin > c.maxPairAgeH * 60) r.push(`pair older than ${c.maxPairAgeH}h`);
  if (f.sinceLaunch == null) { if (f.ageMin != null && f.ageMin <= 1440) r.push('change since launch unknown'); }
  else if (f.sinceLaunch < -c.maxDrawdownSinceLaunchPct) r.push(`down ${fx(-f.sinceLaunch)}% since launch (not a survivor)`);
  if (f.fdvToLiq != null && f.fdvToLiq > c.maxFdvToLiq) r.push(`fdv/liq ${fx(f.fdvToLiq)} > ${c.maxFdvToLiq}`);
  if (f.h1Buys == null || f.h1Buys < c.minH1Buys) r.push(`h1 buys ${f.h1Buys ?? 'n/a'} < ${c.minH1Buys}`);
  if (f.m5Buys == null || f.m5Buys < c.minM5Buys) r.push(`m5 buys ${f.m5Buys ?? 'n/a'} < ${c.minM5Buys}`);
  if (f.m5BuySell == null || f.m5BuySell < c.minM5BuySell) r.push(`m5 buy/sell ${fx(f.m5BuySell, 2)} < ${c.minM5BuySell}`);
  if (f.m5Chg == null) r.push('m5 change unknown');
  else if (f.m5Chg < c.minM5ChgPct) r.push(`m5 ${fx(f.m5Chg)}% < ${c.minM5ChgPct}%`);
  else if (f.m5Chg > c.maxM5ChgPct) r.push(`m5 ${fx(f.m5Chg)}% > ${c.maxM5ChgPct}% (chasing)`);
  if (f.h1Chg == null || f.h1Chg < c.minH1ChgPct) r.push(`h1 ${fx(f.h1Chg)}% < ${c.minH1ChgPct}%`);
  if (f.volAccel == null || f.volAccel < c.minVolAccel) r.push(`vol accel ${fx(f.volAccel, 2)} < ${c.minVolAccel}`);
  return r;
}

/** Ranking index 0..100 (transparent weights). Not a probability. */
function score(f, c, L = null) {
  const cl = (x) => Math.max(0, Math.min(1, x));
  const bs = cl(((f.m5BuySell || 0) - 1) / 2);
  const acc = cl(((f.volAccel || 0) - 1) / 3);
  const mid = (c.minM5ChgPct + c.maxM5ChgPct) / 2, half = Math.max(1e-9, (c.maxM5ChgPct - c.minM5ChgPct) / 2);
  const mv = cl(1 - Math.abs((f.m5Chg ?? mid) - mid) / half);
  const part = cl(Math.log10(Math.max(1, (f.h1Buys || 0) / Math.max(1, c.minH1Buys))) / 1);
  const surv = f.sinceLaunch == null ? 0.5 : cl((f.sinceLaunch + c.maxDrawdownSinceLaunchPct) / (c.maxDrawdownSinceLaunchPct + 100));
  if (!L || L.r60 == null) return Math.round((0.3 * bs + 0.25 * acc + 0.15 * mv + 0.15 * part + 0.15 * surv) * 100);
  // With live data: the last minute's move and closeness to the recent high take weight from the
  // lagging 5-minute window.
  const live = cl((L.r60 + 2) / 8) * 0.6 + cl(1 - (L.drawFromHigh || 0) / Math.max(1, c.maxDrawFromHighPct)) * 0.4;
  return Math.round((0.25 * bs + 0.2 * acc + 0.1 * mv + 0.1 * part + 0.1 * surv + 0.25 * live) * 100);
}

/**
 * Evaluates a token from its snapshot history (oldest first). Needs `confirmSnapshots` snapshots at
 * least `confirmGapMs` apart, all passing. Returns { pass, score, reasons, invalidation, f }.
 */
function evaluate(history, cfg, now) {
  const c = cfg && cfg.__clamped ? cfg : clampCfg(cfg);
  const last = history && history[history.length - 1];
  if (!last) return null;
  const f = features(last, now);
  const base = { strategy: STRATEGY.id, version: STRATEGY.version, mint: f.mint, symbol: f.symbol, f, invalidation: '' };
  const r = check(f, c);
  if (r.length) return { ...base, pass: false, score: 0, reasons: r };
  const L = liveFeatures(history, now);
  base.f = { ...f, live: L };
  const picked = [last];
  for (let i = history.length - 2; i >= 0 && picked.length < c.confirmSnapshots; i--) {
    if (picked[picked.length - 1].t - history[i].t >= c.confirmGapMs) picked.push(history[i]);
  }
  const sc = score(f, c, L);
  if (picked.length < c.confirmSnapshots) return { ...base, pass: false, score: sc, reasons: [`awaiting confirmation (${picked.length}/${c.confirmSnapshots})`] };
  for (const h of picked.slice(1)) {
    const rr = check(features(h, h.t), c);
    if (rr.length) return { ...base, pass: false, score: sc, reasons: [`not confirmed: ${rr[0]}`] };
  }
  const lr = checkLive(L, c);
  if (lr.length) return { ...base, pass: false, score: sc, reasons: lr };
  if (sc < c.minScore) return { ...base, pass: false, score: sc, reasons: [`score ${sc} < ${c.minScore} (adaptive filter is stricter after recent weak signals)`] };
  return {
    ...base, pass: true, score: sc,
    reasons: [
      `m5 buy/sell ${f.m5BuySell.toFixed(2)} (${f.m5Buys}/${f.m5Sells}), h1 buys ${f.h1Buys}`,
      `m5 ${f.m5Chg.toFixed(1)}% · h1 ${f.h1Chg.toFixed(1)}% · since launch ${f.sinceLaunch == null ? 'n/a' : f.sinceLaunch.toFixed(1) + '%'}`,
      `vol accel ${f.volAccel.toFixed(2)}x · liq $${Math.round(f.liq)} · age ${Math.round(f.ageMin)}m`,
      `live: last minute ${L.r60.toFixed(1)}% · ${L.drawFromHigh == null ? 'n/a' : L.drawFromHigh.toFixed(1) + '%'} below 5m high · liq ${L.liqTrend == null ? 'n/a' : (L.liqTrend >= 0 ? '+' : '') + L.liqTrend.toFixed(1) + '%'} 3m`,
      `confirmed over ${picked.length} snapshots`,
    ],
    invalidation: 'stop-loss, trailing stop, liquidity collapse, max hold or no sell route (exit rules)',
  };
}

// ------------------------------------------------------------------ exits
// v3: breakeven lock (a trade that was +12% is not allowed to become a loss), "momentum died" exit
// (after 8 minutes, a 3-minute fall of 6%+ while not in profit), liquidity draining 25% in 3 minutes,
// and a shorter time stop. Most memecoin moves resolve within minutes.
const EXIT_DEFAULTS = Object.freeze({ stopPct: 15, takePct: 35, trailFromPct: 20, trailPct: 10, maxHoldMin: 30, liqCollapsePct: 50, noRouteChecks: 3,
  breakevenFromPct: 12, breakevenLockPct: 1, fadeAfterMin: 8, fadeR180Pct: -6, liqDrainPct: 25 });
function clampExits(c = {}) {
  const o = { ...EXIT_DEFAULTS };
  const n = (k, lo, hi) => { if (Number.isFinite(+c[k])) o[k] = Math.min(hi, Math.max(lo, +c[k])); };
  n('stopPct', 3, 60); n('takePct', 5, 1000); n('trailFromPct', 2, 500); n('trailPct', 2, 60); n('maxHoldMin', 5, 1440); n('liqCollapsePct', 10, 95); n('noRouteChecks', 1, 20);
  n('breakevenFromPct', 3, 500); n('breakevenLockPct', -5, 50); n('fadeAfterMin', 1, 240); n('fadeR180Pct', -50, 0); n('liqDrainPct', 5, 95);
  return o;
}
/**
 * pos: { cost (lamports BigInt), peak (lamports BigInt), opened (ms), entryLiq }
 * x:   { value (lamports BigInt|null = no sell route), liq, now, noRoute (consecutive failures), live (liveFeatures) }
 */
function decideExit(pos, x, cfg) {
  const c = clampExits(cfg);
  if (x.value == null) return x.noRoute >= c.noRouteChecks ? 'NO_SELL_ROUTE' : null;
  const cost = Number(pos.cost), v = Number(x.value);
  const pnl = ((v - cost) / cost) * 100;
  if (pnl <= -c.stopPct) return `STOP_LOSS ${pnl.toFixed(1)}%`;
  if (pnl >= c.takePct) return `TAKE_PROFIT ${pnl.toFixed(1)}%`;
  const peak = Math.max(Number(pos.peak || 0n), v);
  const peakPct = ((peak - cost) / cost) * 100;
  if (peakPct >= c.trailFromPct && ((peak - v) / peak) * 100 >= c.trailPct) return `TRAILING_STOP peak +${peakPct.toFixed(1)}% now ${pnl.toFixed(1)}%`;
  if (peakPct >= c.breakevenFromPct && pnl <= c.breakevenLockPct) return `BREAKEVEN_LOCK peak +${peakPct.toFixed(1)}% now ${pnl.toFixed(1)}%`;
  if (pos.entryLiq && x.liq != null && x.liq < pos.entryLiq * (1 - c.liqCollapsePct / 100)) return `LIQUIDITY_COLLAPSE $${Math.round(pos.entryLiq)} -> $${Math.round(x.liq)}`;
  const L = x.live || null;
  if (L && L.liqTrend != null && L.liqTrend <= -c.liqDrainPct) return `LIQUIDITY_DRAIN ${L.liqTrend.toFixed(1)}% in 3m`;
  const held = (x.now - pos.opened) / 60000;
  if (L && L.r180 != null && held >= c.fadeAfterMin && L.r180 <= c.fadeR180Pct && pnl < c.breakevenLockPct) return `MOMENTUM_DIED ${L.r180.toFixed(1)}% in 3m (${pnl.toFixed(1)}%)`;
  if (held >= c.maxHoldMin) return `TIME_STOP ${held.toFixed(0)}m (${pnl.toFixed(1)}%)`;
  return null;
}

module.exports = { STRATEGY, DEFAULTS, EXIT_DEFAULTS, clampCfg, clampExits, features, liveFeatures, checkLive, check, score, evaluate, decideExit };

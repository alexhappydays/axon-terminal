'use strict';
// Second memecoin setup: ESTABLISHED BREAKOUT (paper-only until it has its own record).
//
// Why: the survivor setup only sees tokens 45 min-72 h old in a $40k-$3M liquidity band and needs about a
// dozen momentum conditions at once, so it fires rarely. Older memecoins (> 72 h) with deep liquidity and
// ORGANIC trading (Jupiter's organic score filters out wash trading and bots) move less, but cost much less
// to trade (tighter quotes, lower price impact), so smaller moves can pay. There are many more of them at
// any moment, so this setup fires far more often.
//
// Entry: deep, organic, safe token (Jupiter audit + holders), positive 5-minute flow, and a live breakout:
// price at its own 10-minute high, rising over the last minute, liquidity not draining.
// Exits are tighter than the survivor setup (smaller moves, faster decisions).
// Pure functions; tested in test/meme-established.test.js.
const { features, liveFeatures } = require('./strategy');

const ESTABLISHED = Object.freeze({ id: 'established-breakout', version: 1 });

const EST_DEFAULTS = Object.freeze({
  quotes: ['SOL', 'WSOL', 'USDC'],
  minLiqUsd: 250000, maxLiqUsd: 50000000,
  minPairAgeH: 72,
  maxFdvToLiq: 60,
  minOrganicScore: 50, minHolders: 2000, maxTopHoldersPct: 35,
  minM5Buys: 40, minM5BuySell: 1.15,
  minM5ChgPct: 1, maxM5ChgPct: 12, minH1ChgPct: 0,
  minVolAccel: 1.3,
  breakoutLookbackMs: 10 * 60e3, minHistoryMs: 5 * 60e3, maxBelowHighPct: 0.5,
  minR60Pct: 0.3, maxDrawFromHighPct: 2.5, minLiqTrendPct: -5,
});
const EST_EXITS = Object.freeze({ stopPct: 6, takePct: 12, trailFromPct: 7, trailPct: 4, maxHoldMin: 40, liqCollapsePct: 40, noRouteChecks: 3,
  breakevenFromPct: 5, breakevenLockPct: 0.5, fadeAfterMin: 6, fadeR180Pct: -3, liqDrainPct: 15 });

const fx = (v, d = 1) => (v == null || !Number.isFinite(v) ? 'n/a' : Number(v).toFixed(d));

/**
 * history: own snapshots (oldest first); meta: Jupiter token info { organicScore, holderCount,
 * topHoldersPercentage, mintAuthorityDisabled, freezeAuthorityDisabled } or null.
 */
function evaluateEstablished(history, cfg, now, meta) {
  const c = { ...EST_DEFAULTS, ...(cfg || {}) };
  const last = history && history[history.length - 1];
  if (!last) return null;
  const f = features(last, now);
  const base = { strategy: ESTABLISHED.id, version: ESTABLISHED.version, setup: 'established', mint: f.mint, symbol: f.symbol, f, invalidation: '' };
  const r = [];
  if (!c.quotes.includes(f.quote)) r.push(`quote ${f.quote} not allowed`);
  if (!(f.ageMin != null && f.ageMin >= c.minPairAgeH * 60)) r.push(`pair younger than ${c.minPairAgeH} h (survivor setup's range)`);
  if (!(f.liq >= c.minLiqUsd)) r.push(`liquidity $${Math.round(f.liq || 0)} < $${c.minLiqUsd}`);
  if (f.liq > c.maxLiqUsd) r.push(`liquidity above $${c.maxLiqUsd}`);
  if (f.fdvToLiq != null && f.fdvToLiq > c.maxFdvToLiq) r.push(`FDV/liquidity ${fx(f.fdvToLiq)} > ${c.maxFdvToLiq}`);
  if (!meta) r.push('no Jupiter token data (organic score, holders, authorities)');
  else {
    if (!(meta.organicScore >= c.minOrganicScore)) r.push(`organic score ${fx(meta.organicScore, 0)} < ${c.minOrganicScore} (bot or wash trading)`);
    if (!(meta.holderCount >= c.minHolders)) r.push(`${meta.holderCount ?? 'unknown'} holders < ${c.minHolders}`);
    if (!(meta.topHoldersPercentage <= c.maxTopHoldersPct)) r.push(`top holders own ${fx(meta.topHoldersPercentage)}% > ${c.maxTopHoldersPct}%`);
    if (meta.mintAuthorityDisabled !== true) r.push('mint authority not revoked');
    if (meta.freezeAuthorityDisabled !== true) r.push('freeze authority not revoked');
  }
  if (!(f.m5Buys >= c.minM5Buys)) r.push(`5m buys ${f.m5Buys} < ${c.minM5Buys}`);
  if (!(f.m5BuySell >= c.minM5BuySell)) r.push(`5m buy/sell ${fx(f.m5BuySell, 2)} < ${c.minM5BuySell}`);
  if (!(f.m5Chg >= c.minM5ChgPct && f.m5Chg <= c.maxM5ChgPct)) r.push(`5m change ${fx(f.m5Chg)}% outside ${c.minM5ChgPct}..${c.maxM5ChgPct}%`);
  if (!(f.h1Chg >= c.minH1ChgPct)) r.push(`1h change ${fx(f.h1Chg)}% < ${c.minH1ChgPct}%`);
  if (!(f.volAccel >= c.minVolAccel)) r.push(`volume acceleration ${fx(f.volAccel, 2)}x < ${c.minVolAccel}x`);
  if (r.length) return { ...base, pass: false, score: 0, reasons: r };

  const L = liveFeatures(history, now);
  base.f = { ...f, live: L, meta };
  const span = last.t - history[0].t;
  if (span < c.minHistoryMs) return { ...base, pass: false, score: 0, reasons: [`awaiting live data (${Math.round(span / 1000)}s of ${Math.round(c.minHistoryMs / 1000)}s)`] };
  let hi = 0;
  for (let i = history.length - 1; i >= 0 && last.t - history[i].t <= c.breakoutLookbackMs; i--) hi = Math.max(hi, history[i].priceNative);
  const belowHigh = hi > 0 ? (1 - last.priceNative / hi) * 100 : null;
  const lr = [];
  if (!(belowHigh != null && belowHigh <= c.maxBelowHighPct)) lr.push(`not at its 10-minute high (${fx(belowHigh, 2)}% below)`);
  if (!(L.r60 != null && L.r60 >= c.minR60Pct)) lr.push(`last minute ${fx(L.r60, 2)}% < ${c.minR60Pct}%`);
  if (L.drawFromHigh != null && L.drawFromHigh > c.maxDrawFromHighPct) lr.push(`${fx(L.drawFromHigh)}% below its 5-minute high`);
  if (L.liqTrend != null && L.liqTrend < c.minLiqTrendPct) lr.push(`liquidity ${fx(L.liqTrend)}% in 3 minutes (draining)`);
  const cl = (x) => Math.max(0, Math.min(1, x));
  const score = Math.round((0.3 * cl((meta.organicScore - 50) / 50) + 0.25 * cl((f.m5BuySell - 1) / 1.5) + 0.2 * cl((f.volAccel - 1) / 3) + 0.25 * cl((L.r60 || 0) / 3)) * 100);
  if (lr.length) return { ...base, pass: false, score, reasons: lr };
  return {
    ...base, pass: true, score,
    invalidation: `stop ${EST_EXITS.stopPct}% · breakeven after +${EST_EXITS.breakevenFromPct}% · ${EST_EXITS.maxHoldMin} min`,
    reasons: [
      `established breakout: 10-minute high, last minute +${fx(L.r60, 2)}%`,
      `organic score ${fx(meta.organicScore, 0)} · ${meta.holderCount} holders · top holders ${fx(meta.topHoldersPercentage)}%`,
      `5m ${fx(f.m5Chg)}% · buy/sell ${fx(f.m5BuySell, 2)} · vol accel ${fx(f.volAccel, 2)}x · liq $${Math.round(f.liq)}`,
    ],
  };
}

/** Jupiter Tokens v2 record -> the fields used above (missing values stay null: they fail closed). */
function metaFromJupiter(x) {
  if (!x || typeof x.id !== 'string') return null;
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  const a = x.audit || {};
  return { mint: x.id, symbol: typeof x.symbol === 'string' ? x.symbol.slice(0, 20) : null, organicScore: n(x.organicScore), organicLabel: typeof x.organicScoreLabel === 'string' ? x.organicScoreLabel : null,
    holderCount: n(x.holderCount), topHoldersPercentage: n(a.topHoldersPercentage), mintAuthorityDisabled: a.mintAuthorityDisabled === true, freezeAuthorityDisabled: a.freezeAuthorityDisabled === true, liquidity: n(x.liquidity) };
}

module.exports = { ESTABLISHED, EST_DEFAULTS, EST_EXITS, evaluateEstablished, metaFromJupiter };

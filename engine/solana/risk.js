'use strict';
// Independent, deterministic, fail-closed pre-trade gate for the memecoin desk. Nothing upstream
// (strategy score, an agent, the UI) can override a rejection. Pure; tested.
const RISK_DEFAULTS = Object.freeze({
  sizeSol: 0.1, maxSizeSol: 0.25, maxSizePctEquity: 5, maxOpen: 3, maxDailyLossSol: 0.5, maxEntriesPerHour: 5,
  cooldownMin: 60, maxConsecutiveLosses: 4, lossPauseMin: 60, maxSnapshotAgeMs: 30000, maxQuoteAgeMs: 5000, minSolReserve: 0.05,
});
const RISK_BOUNDS = Object.freeze({
  sizeSol: [0.005, 5], maxSizeSol: [0.005, 5], maxSizePctEquity: [0.5, 25], maxOpen: [1, 10], maxDailyLossSol: [0.01, 50],
  maxEntriesPerHour: [1, 20], cooldownMin: [0, 1440], maxConsecutiveLosses: [1, 20], lossPauseMin: [0, 1440],
  maxSnapshotAgeMs: [5000, 120000], maxQuoteAgeMs: [1000, 30000], minSolReserve: [0.01, 5],
});
function clampRisk(c = {}) {
  const o = { ...RISK_DEFAULTS };
  for (const [k, [lo, hi]] of Object.entries(RISK_BOUNDS)) if (Number.isFinite(+c[k])) o[k] = Math.min(hi, Math.max(lo, +c[k]));
  if (o.sizeSol > o.maxSizeSol) o.sizeSol = o.maxSizeSol;
  return o;
}

/** Size in SOL: fixed size capped by absolute max, % of equity and (live) the live cap. */
function sizeFor(ctx, r) {
  let s = Math.min(r.sizeSol, r.maxSizeSol, (ctx.equitySol * r.maxSizePctEquity) / 100);
  if (ctx.mode === 'live') s = Math.min(s, ctx.liveCapSol || 0);
  return Math.floor(s * 1e6) / 1e6;
}

/**
 * decision: strategy.evaluate() result; safety: safety report|null; quote: entry quote|null
 * ctx: { mode, now, killed, paused, healthReady: {dexscreener,jupiter,rpc}, open: [{mint}], entriesLastHour,
 *        lastExit: Map(mint->t), realizedTodaySol, unrealizedSol, consecutiveLosses, lastLossAt,
 *        equitySol, liveCapSol, walletSol }
 */
function evaluateRisk(decision, safety, quote, ctx, cfg) {
  const r = clampRisk(cfg);
  const out = [];
  if (ctx.killed) out.push('kill switch is tripped');
  if (ctx.paused) out.push('memecoin desk is paused');
  if (!decision || !decision.pass) out.push('strategy did not pass');
  if (!safety) out.push('safety report missing');
  else if (!safety.passed) out.push(`unsafe: ${safety.reasons.join('; ')}`);
  if (!quote) out.push('no executable quote');
  else if (ctx.now - quote.t > r.maxQuoteAgeMs) out.push(`quote stale (${ctx.now - quote.t} ms)`);
  if (decision && decision.f && decision.f.ageMs > r.maxSnapshotAgeMs) out.push(`market snapshot stale (${decision.f.ageMs} ms)`);
  for (const k of ['dexscreener', 'jupiter', 'rpc']) if (!ctx.healthReady || ctx.healthReady[k] !== 'READY') out.push(`${k} feed ${ctx.healthReady ? ctx.healthReady[k] || 'missing' : 'missing'}`);
  const mint = decision && decision.mint;
  if (ctx.open.some((p) => p.mint === mint)) out.push('already holding this token');
  const maxOpen = ctx.mode === 'live' ? 1 : r.maxOpen; // live stage: one position at a time
  if (ctx.open.length >= maxOpen) out.push(`max open positions (${maxOpen}) reached`);
  if (ctx.entriesLastHour >= r.maxEntriesPerHour) out.push(`hourly entry cap (${r.maxEntriesPerHour}) reached`);
  const le = ctx.lastExit && ctx.lastExit.get(mint);
  if (le && ctx.now - le < r.cooldownMin * 60000) out.push('token in cooldown after a recent exit');
  const day = ctx.realizedTodaySol + Math.min(0, ctx.unrealizedSol);
  if (day <= -r.maxDailyLossSol) out.push(`daily loss limit hit (${day.toFixed(3)} SOL)`);
  if (ctx.consecutiveLosses >= r.maxConsecutiveLosses && ctx.lastLossAt != null && ctx.now - ctx.lastLossAt < r.lossPauseMin * 60000) out.push(`${ctx.consecutiveLosses} losses in a row: paused`);
  const size = sizeFor(ctx, r);
  if (ctx.mode === 'live') {
    if (!(ctx.liveCapSol > 0)) out.push('no live cap set');
    if (ctx.walletSol == null) out.push('wallet balance unknown');
    else if (ctx.walletSol - size < r.minSolReserve + 0.01) out.push(`wallet ${ctx.walletSol.toFixed(3)} SOL too low for ${size} SOL + reserve`);
  }
  if (!(size >= 0.001)) out.push(`size ${size} SOL too small`);
  if (quote && Number(quote.inAmount) / 1e9 > size + 1e-9) out.push('quote amount exceeds the approved size');
  return { approved: out.length === 0, sizeSol: size, reasons: out };
}

module.exports = { evaluateRisk, sizeFor, clampRisk, RISK_DEFAULTS, RISK_BOUNDS };

'use strict';
// Pre-trade gate for the stock swing desk: deterministic and fail-closed. Each book has its own
// limits; nothing upstream (the strategy score, the UI) can override a rejection. Pure; tested.
const BOOK_RISK = Object.freeze({
  core: Object.freeze({ capital: 10000, riskPct: 1.0, maxPosPct: 25, maxPositions: 6, maxNewPerDay: 3, dailyLossPct: 3, maxDrawdownPct: 15, slipBps: 5, fxBps: 15 }),
  small: Object.freeze({ capital: 5000, riskPct: 0.5, maxPosPct: 12, maxPositions: 6, maxNewPerDay: 2, dailyLossPct: 3, maxDrawdownPct: 15, slipBps: 15, fxBps: 15 }),
});
const BOUNDS = Object.freeze({
  capital: [500, 1e7], riskPct: [0.1, 2], maxPosPct: [2, 40], maxPositions: [1, 15], maxNewPerDay: [1, 10],
  dailyLossPct: [0.5, 10], maxDrawdownPct: [3, 40], slipBps: [0, 100], fxBps: [0, 100],
});
const INT = new Set(['maxPositions', 'maxNewPerDay']);

function clampBook(book, c = {}) {
  const o = { ...BOOK_RISK[book] };
  for (const [k, [lo, hi]] of Object.entries(BOUNDS)) if (c[k] != null && Number.isFinite(+c[k])) { const v = Math.min(hi, Math.max(lo, +c[k])); o[k] = INT.has(k) ? Math.round(v) : v; }
  return o;
}

/**
 * Shares to buy: risk a fixed % of book equity between entry and stop, capped by the max position
 * size and free cash (2% kept back for price drift between signal and fill).
 */
function sharesFor({ equity, freeCash, entry, stop }, r) {
  if (!(entry > 0) || !(stop > 0) || stop >= entry) return 0;
  const byRisk = (equity * r.riskPct / 100) / (entry - stop);
  const bySize = (equity * r.maxPosPct / 100) / entry;
  const byCash = (freeCash * 0.98) / entry;
  return Math.max(0, Math.floor(Math.min(byRisk, bySize, byCash)));
}

/**
 * decision: { sym, pass, f }  ctx: { killed, paused, enabled, regimeKnown, dataFresh, held:Set, pending:Set,
 * open, newToday, equity, freeCash, peakEquity, dayPnl, dayStartEquity, t212Listed:Set|null }
 */
function evaluateEntry(decision, plan, ctx, r) {
  const out = [];
  if (ctx.killed) out.push('kill switch is tripped');
  if (ctx.paused) out.push('swing desk is paused');
  if (!ctx.enabled) out.push('this book is switched off');
  if (!decision || !decision.pass) out.push('strategy did not pass');
  if (!ctx.dataFresh) out.push('daily bars are not up to date');
  if (!ctx.regimeKnown) out.push('market regime unknown');
  const sym = decision && decision.sym;
  if (ctx.held.has(sym)) out.push('already holding it');
  if (ctx.pending.has(sym)) out.push('an order for it is already waiting');
  if (ctx.otherBookHeld && ctx.otherBookHeld.has(sym)) out.push('held in the other book');
  if (ctx.open >= r.maxPositions) out.push(`max positions (${r.maxPositions}) reached`);
  if (ctx.newToday >= r.maxNewPerDay) out.push(`max new entries per day (${r.maxNewPerDay}) reached`);
  if (ctx.dayStartEquity > 0 && ctx.dayPnl <= -(r.dailyLossPct / 100) * ctx.dayStartEquity) out.push(`daily loss limit (${r.dailyLossPct}%) hit`);
  if (ctx.peakEquity > 0 && ctx.equity <= ctx.peakEquity * (1 - r.maxDrawdownPct / 100)) out.push(`book drawdown over ${r.maxDrawdownPct}% from its peak: new entries stop until you reset or raise it`);
  if (ctx.t212Listed && !ctx.t212Listed.has(sym)) out.push('not offered by Trading 212');
  if (!plan || !(plan.shares >= 1)) out.push('position size rounds to 0 shares');
  return { approved: out.length === 0, reasons: out };
}

module.exports = { BOOK_RISK, BOUNDS, clampBook, sharesFor, evaluateEntry };

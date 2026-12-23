'use strict';
// Paper track record: one row per paper book (the lead desk and each sandbox strategy) built from
// that book's own ledger, plus the go-live gate. The gate is the evidence test a strategy must
// pass on paper before live trading can even be considered; it is deliberately strict and every
// check shows the number it was judged on. Nothing here is estimated: a figure that cannot be
// computed from the ledger is null.
const perf = require('./perf');

const DAY = 86400e3;
// Go-live gate. All five must hold on the paper ledger, after fees, funding and slippage.
const GATE = Object.freeze({
  minDays: 30,            // days of continuous paper history
  minTrades: 30,          // closed trades (fewer is noise, not a record)
  minProfitFactor: 1.2,   // gross win / gross loss
  minReturnPct: 0,        // net return on starting balance must be above this
  maxDrawdownPct: 15,     // worst peak-to-trough fall of equity
});

/**
 * One book's record. book: a Paper ledger ({ s: { start, trades, curve, positions } }, equity(mids)).
 * Returns plain data for the renderer and for Discord.
 */
function recordFor(id, label, book, { now = Date.now(), mids = {}, gate = GATE } = {}) {
  const s = book.s || {};
  const curve = Array.isArray(s.curve) ? s.curve : [];
  const trades = Array.isArray(s.trades) ? s.trades : [];
  const sum = perf.summarize(trades, curve, { now });
  const startedAt = curve.length ? curve[0].t : null;
  const days = startedAt == null ? 0 : Math.max(0, (now - startedAt) / DAY);
  let equity = null;
  try { const e = book.equity(mids); if (Number.isFinite(e)) equity = e; } catch { /* unpriced position: fall back to the curve */ }
  if (equity == null) equity = sum.equity;
  const start = Number.isFinite(s.start) && s.start > 0 ? s.start : null;
  const returnPct = start && Number.isFinite(equity) ? (equity / start - 1) * 100 : null;
  const pf = sum.profitFactor;
  const checks = [
    { id: 'days', label: 'Paper history', need: `${gate.minDays}+ days`, have: `${days.toFixed(1)} days`, ok: days >= gate.minDays },
    { id: 'trades', label: 'Closed trades', need: `${gate.minTrades}+`, have: String(sum.trades), ok: sum.trades >= gate.minTrades },
    { id: 'pf', label: 'Profit factor', need: `${gate.minProfitFactor}+`, have: sum.profitFactorLabel, ok: pf != null && pf >= gate.minProfitFactor },
    { id: 'return', label: 'Net return after costs', need: `above ${gate.minReturnPct}%`, have: returnPct == null ? 'n/a' : `${returnPct >= 0 ? '+' : ''}${returnPct.toFixed(2)}%`, ok: returnPct != null && returnPct > gate.minReturnPct },
    { id: 'dd', label: 'Max drawdown', need: `${gate.maxDrawdownPct}% or less`, have: `${sum.maxDD.toFixed(2)}%`, ok: sum.maxDD <= gate.maxDrawdownPct },
  ];
  // The trade list is capped by the ledger (oldest dropped). Say so instead of presenting a
  // truncated count as the whole history.
  const cap = book.maxTrades || null;
  return {
    id, label, startedAt, days, start, equity, returnPct,
    netPnl: start && Number.isFinite(equity) ? equity - start : null,
    realized: sum.realized,
    trades: sum.trades, tradesCapped: !!(cap && trades.length >= cap),
    winRate: sum.winRate, avgWin: sum.avgWin, avgLoss: sum.avgLoss,
    profitFactor: pf === Infinity ? null : pf, profitFactorLabel: sum.profitFactorLabel,
    maxDD: sum.maxDD, sharpe: sum.sharpe,
    fees: sum.costs.fees, funding: sum.costs.funding, slippage: sum.costs.slippage,
    open: Object.keys(s.positions || {}).length,
    gate: { pass: checks.every((c) => c.ok), passed: checks.filter((c) => c.ok).length, of: checks.length, checks },
  };
}

/**
 * books: { id: Paper }, defs: [[id, file, label]]. Returns { asOf, gate, rows, passing }.
 */
function trackRecord(books, defs, opts = {}) {
  const now = opts.now ?? Date.now();
  const rows = [];
  // opts.gates: { bookId: gate } overrides for one book (the news trader uses a shorter record, by the owner's choice).
  for (const [id, , label] of defs) if (books[id]) rows.push(recordFor(id, label, books[id], { ...opts, now, gate: (opts.gates && opts.gates[id]) || opts.gate || GATE }));
  return { asOf: now, gate: { ...(opts.gate || GATE) }, rows, passing: rows.filter((r) => r.gate.pass).map((r) => r.id) };
}

module.exports = { GATE, recordFor, trackRecord };

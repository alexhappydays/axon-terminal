'use strict';
// A07 Execution Intelligence (60 s, deterministic).
//
// Watches the ExecutionEngine: every fill is recorded as an observation with its slippage vs the
// decision mid and its latency (observed facts from the paper venue's fill record) and as a memory
// 'trade' record; closes are recorded with their realized P&L. Every run reconciles positions,
// intents and orders (ExecutionEngine.reconcile) and reports order-lifecycle statistics; any
// inconsistency is logged, observed and raised as a 'risk' Intel item.
const { makeIntel } = require('../intel/sources');
const { forwardIntel } = require('./a01-market');

const r2 = (x) => (x == null || !Number.isFinite(Number(x)) ? null : Math.round(Number(x) * 100) / 100);
const errMsg = (e) => String((e && e.message) || e || 'unknown error').slice(0, 200);

function create(ctx) {
  const now = () => ctx.clock.serverNow();
  const st = { fills: [], lastStatsKey: '', lastIssuesKey: '', lastReconcile: null };
  const observe = (o) => { try { ctx.registry.observe('execution', { observed: true, source: 'ExecutionEngine (paper venue)', ...o }); } catch (e) { ctx.log('execution', 'error', `observation failed: ${errMsg(e)}`); } };

  if (ctx.execution && typeof ctx.execution.on === 'function') {
    ctx.execution.on('fill', ({ order, position }) => {
      const f = order && order.fills && order.fills[order.fills.length - 1];
      if (!f) return;
      const rec = { t: now(), cid: order.cid, book: order.book, asset: order.asset, side: order.side, type: order.type, px: f.px, slippageBps: r2(f.slippageBps), latencyMs: f.latencyMs ?? null, timeToFillMs: f.timeToFillMs ?? null };
      st.fills.unshift(rec); st.fills.length = Math.min(st.fills.length, 200);
      observe({ asset: order.asset, summary: `Filled ${order.side} ${order.asset} ${order.type} in ${order.book} at ${f.px}: slippage ${rec.slippageBps ?? 'n/a'} bps vs decision mid, latency ${rec.latencyMs ?? 'n/a'} ms`, evidence: [`order ${order.cid}`, f.fillModel ? `fill model: ${f.fillModel}` : 'fill model n/a'] });
      try {
        ctx.memory.add({
          kind: 'trade', source: 'ExecutionEngine (paper)', agent: 'A07', asset: order.asset, confidence: 1,
          text: `Paper ${order.type} ${order.side} ${order.asset} filled at ${f.px} in book ${order.book} (slippage ${rec.slippageBps ?? 'n/a'} bps)`,
          evidence: [`order ${order.cid}`, `intent ${order.intentId}`], conditions: { side: order.side, dir: order.side, book: order.book, strategyId: order.strategyId },
          verified: true, dedupeKey: `fill:${order.cid}`, links: [], provenance: { orderId: order.cid, intentId: order.intentId, positionId: position ? position.id : null },
        });
      } catch (e) { ctx.log('execution', 'error', `memory write failed: ${errMsg(e)}`); }
    });
    ctx.execution.on('closed', ({ book, trade }) => {
      if (!trade) return;
      observe({ asset: trade.coin, summary: `Closed ${trade.side} ${trade.coin} in ${book} (${trade.reason || 'close'}): P&L ${r2(trade.pnl)} USD (${r2(trade.pnlPct)}%)`, evidence: [`exit ${trade.exit ?? trade.px ?? 'n/a'}`, `fees ${r2(trade.fees)} USD, funding ${r2(trade.funding)} USD`] });
      rememberClose(book, trade);
    });
  }

  // AG-12: the realised close is an observed fact and goes to memory (the engine core only writes
  // it when this agent is not loaded). The decision that opened the position then gets its outcome,
  // and a decision whose trade made money is validated: the only path to "validated inference".
  // A losing decision keeps its outcome and stays an unverified inference.
  function rememberClose(book, trade) {
    if (!ctx.memory || typeof ctx.memory.add !== 'function') return;
    const meta = trade.meta || {};
    const intentId = meta.intent ? meta.intent.id : meta.intentId || null;
    const how = String(trade.reason || 'close').replace(/_/g, ' ');
    const win = trade.pnl > 0;
    const outcome = { result: win ? 'win' : 'loss', pnlPct: r2(trade.pnlPct), pnlUsd: r2(trade.pnl), summary: `closed by ${how}`, observed: true };
    try {
      ctx.memory.add({
        kind: 'trade', source: 'paper ledger', agent: 'A07', asset: trade.coin, confidence: 1,
        text: `${book}: closed ${String(trade.side).toUpperCase()} ${trade.coin} (${how}) ${trade.pnl >= 0 ? '+' : ''}$${Number(trade.pnl).toFixed(2)} (${Number(trade.pnlPct).toFixed(1)}% on margin)`,
        evidence: [`entry ${trade.entry}`, `exit ${trade.exit ?? trade.px ?? 'n/a'}`, `fees ${r2(trade.fees)} USD, funding ${r2(trade.funding)} USD`],
        conditions: { side: trade.side, dir: trade.side, book, reason: trade.reason || null, regime: meta.regime || null }, verified: true, outcome,
        dedupeKey: trade.id != null ? `close:${book}:${trade.id}:${trade.closedAt || ''}` : undefined, provenance: { intentId, positionId: trade.id ?? null },
      });
    } catch (e) { ctx.log('execution', 'error', `memory write failed: ${errMsg(e)}`); }
    if (!intentId || typeof ctx.memory.setOutcome !== 'function') return;
    try {
      const dec = ctx.memory.recent({ kind: 'decision', asset: trade.coin }, 200).find((r) => r.provenance && r.provenance.intentId === intentId && !r.outcome);
      if (!dec) return;
      ctx.memory.setOutcome(dec.id, outcome);
      if (win) ctx.memory.validate(dec.id, { by: 'A07 paper ledger', method: 'the paper position opened from this decision closed with a realised profit (an outcome check, not proof that the reasoning was right)', evidence: [`position ${trade.id ?? 'n/a'} closed by ${how}`, `P&L ${r2(trade.pnl)} USD (${r2(trade.pnlPct)}% on margin)`] });
    } catch (e) { ctx.log('execution', 'error', `decision outcome not stored in memory: ${errMsg(e)}`); }
  }

  async function run(t) {
    t.step('reconcile');
    const rc = ctx.execution.reconcile();
    st.lastReconcile = rc;
    const issuesKey = rc.issues.join('|');
    if (issuesKey !== st.lastIssuesKey) {
      if (rc.issues.length) {
        ctx.log('execution', 'warn', `reconcile found ${rc.issues.length} issue(s): ${rc.issues.slice(0, 3).join('; ')}`);
        observe({ summary: `Reconcile: ${rc.issues.length} inconsistency(ies) between positions, intents and orders`, evidence: rc.issues.slice(0, 10) });
        forwardIntel(ctx, makeIntel({ id: `reconcile:${rc.t}`, t: rc.t, kind: 'risk', title: `Execution reconcile found ${rc.issues.length} issue(s)`, body: rc.issues.slice(0, 5).join('; '), severity: 'notable', source: 'A07 Execution Intelligence', observed: true, agent: 'A07' }), 'execution');
      } else if (st.lastIssuesKey) observe({ summary: 'Reconcile clean again: positions, intents and orders agree' });
      st.lastIssuesKey = issuesKey;
    }
    t.step('order statistics');
    const s = ctx.execution.stats();
    const key = `${s.submitted}/${s.filled}/${s.rejected}/${s.cancelled}/${s.expired}/${s.working}`;
    if (key !== st.lastStatsKey) {
      st.lastStatsKey = key;
      observe({ summary: `Orders: ${s.submitted} submitted, ${s.filled} filled, ${s.rejected} rejected, ${s.cancelled} cancelled, ${s.expired} expired, ${s.working} working; avg slippage ${r2(s.avgSlippageBps) ?? 'n/a'} bps, avg latency ${r2(s.avgLatencyMs) ?? 'n/a'} ms` });
    }
    return `reconcile ${rc.ok ? 'clean' : `${rc.issues.length} issue(s)`}; ${s.working} working, ${s.filled}/${s.submitted} filled, ${s.rejected} rejected`;
  }

  return {
    def: {
      id: 'A07', key: 'execution', name: 'Execution Intelligence', llm: false,
      role: 'Order lifecycle, fills, slippage and latency on the paper venue; reconciles positions, intents and orders every minute.',
      sources: ['ExecutionEngine', 'Order manager', 'Paper ledgers'],
      freqMs: 60e3, minFreqMs: 15e3, run,
    },
    fills: () => st.fills.slice(), lastReconcile: () => st.lastReconcile,
  };
}

module.exports = { create };

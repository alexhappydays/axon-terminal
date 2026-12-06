'use strict';
// A06 Risk Intelligence (~30 s, deterministic, no LLM anywhere in the approval path).
//
// A06 is the deterministic RiskEngine seen as an agent. It holds the veto: every order from any
// agent goes through ExecutionEngine.submit -> RiskEngine.evaluate (and checkFill at fill time),
// and nothing here or in any prompt can change a limit. Each run reads risk.view() and reports
// what changed (kill-switch state, desk pause, circuit blockers, heartbeat, open breakers) as
// observations; rejections are recorded as observations as they happen; kill trips and opened
// breakers also become 'risk' Intel items.
const { makeIntel } = require('../intel/sources');
const { forwardIntel } = require('./a01-market');

const errMsg = (e) => String((e && e.message) || e || 'unknown error').slice(0, 200);

function create(ctx) {
  const now = () => ctx.clock.serverNow();
  const st = { prev: null, rejections: [], lastApproved: null };
  const observe = (o) => { try { ctx.registry.observe('risk', { observed: true, source: 'RiskEngine', ...o }); } catch (e) { ctx.log('risk', 'error', `observation failed: ${errMsg(e)}`); } };
  const intel = (id, title, body, severity, assets = []) => forwardIntel(ctx, makeIntel({ id, t: now(), kind: 'risk', title, body, assets, severity, source: 'A06 Risk Intelligence (RiskEngine)', observed: true, agent: 'A06' }), 'risk');

  if (ctx.execution && typeof ctx.execution.on === 'function') {
    ctx.execution.on('reject', (r) => {
      const rec = { t: now(), intentId: r.intentId, reason: String(r.reason || '').slice(0, 400) };
      st.rejections.unshift(rec); st.rejections.length = Math.min(st.rejections.length, 50);
      observe({ summary: `Rejected ${r.intentId}: ${rec.reason}`, evidence: [`intent ${r.intentId}`] });
    });
  }
  if (ctx.risk && typeof ctx.risk.on === 'function') {
    ctx.risk.on('kill', (e) => intel(`risk:kill:${now()}`, `Kill switch tripped by ${e.by || 'system'}: ${e.reason}`, 'All working orders were cancelled. A person must acknowledge and re-arm.', 'high'));
    ctx.risk.on('breaker', (e) => { if (e.open) intel(`risk:breaker:${e.stage}:${now()}`, `Risk stage ${e.stage} breaker opened`, e.error || 'consecutive failures', 'high'); });
    ctx.risk.on('halt', (e) => intel(`risk:halt:${e.book}:${now()}`, `Daily loss halt on book ${e.book}`, e.reason || '', 'high'));
  }

  async function run(t) {
    const v = ctx.risk.view();
    const T = now();
    const kill = v.kill && (v.kill.state || v.kill.killState) || ctx.risk.killState;
    const blockers = (v.circuit && v.circuit.blockers) || [];
    const hb = v.heartbeat || {};
    const cur = { kill, paused: !!v.paused, blockers: blockers.join(' | '), hbOk: !!hb.ok, breakers: (hb.breakersOpen || []).join(',') };
    const p = st.prev;
    if (!p || p.kill !== cur.kill) observe({ summary: `Kill switch ${cur.kill}${v.kill && v.kill.reason ? ` (${v.kill.reason})` : ''}` });
    if (!p || p.paused !== cur.paused) observe({ summary: cur.paused ? `Desk paused${v.control && v.control.pause && v.control.pause.reason ? `: ${v.control.pause.reason}` : ''}` : 'Desk not paused' });
    if (!p || p.blockers !== cur.blockers) observe({ summary: blockers.length ? `Circuit open: ${blockers.length} blocker(s)` : 'Circuit clear: new orders allowed', evidence: blockers.slice(0, 8) });
    if (p && p.hbOk !== cur.hbOk) observe({ summary: cur.hbOk ? 'Risk loop heartbeat healthy again' : `Risk loop heartbeat unhealthy (last pass ${hb.lastPassAgeMs == null ? 'never' : Math.round(hb.lastPassAgeMs / 1000) + ' s ago'})` });
    if (p && p.breakers !== cur.breakers && cur.breakers) observe({ summary: `Open risk-stage breakers: ${cur.breakers}` });
    if (v.lastChecks && v.lastChecks.approved && (!st.lastApproved || st.lastApproved !== v.lastChecks.intentId)) {
      st.lastApproved = v.lastChecks.intentId;
      observe({ summary: `Approved ${v.lastChecks.intentId} after all pre-trade checks` });
    }
    st.prev = cur;
    return `kill switch ${kill}; ${cur.paused ? 'paused; ' : ''}circuit ${blockers.length ? `${blockers.length} blocker(s)` : 'clear'}; heartbeat ${hb.lastPassAgeMs == null ? 'no pass yet' : `${Math.round(hb.lastPassAgeMs / 1000)} s`}${cur.breakers ? `; breakers open: ${cur.breakers}` : ''}; ${st.rejections.filter((r) => T - r.t < 3600e3).length} rejection(s) in the last hour`;
  }

  return {
    def: {
      id: 'A06', key: 'risk', name: 'Risk Intelligence', llm: false,
      role: 'The deterministic risk engine as an agent: kill switch, circuit breaker, heartbeat, pre-trade and fill-time checks. Holds the veto over every order.',
      sources: ['RiskEngine', 'Control plane (control.json)', 'Execution rejections'],
      freqMs: 30e3, minFreqMs: 5e3, run,
    },
    rejections: () => st.rejections.slice(),
  };
}

module.exports = { create };

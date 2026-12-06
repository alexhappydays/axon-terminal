'use strict';
// TEST-ONLY engine entry for test/harness/e2e-drive.js (passed as AXON_ENGINE_ENTRY, which main.js
// honours only in an unpackaged dev run; it is not part of the packaged app).
//
// It runs the real engine/host.js and the real Engine unchanged. The only addition: the product has
// no manual order ticket (the desk's agents create intents), so to prove the paper pipeline end to
// end the driver can ask for ONE paper TradeIntent with
//   window.axon.invoke('ui:set', { key: 'e2e:intent', value: { asset, side, type, offsetPct } })
// That intent goes through the real ExecutionEngine.submit: risk engine -> order manager -> paper
// fill -> audit journal -> portfolio push. Prices, stop and target are derived from the live mid and
// the engine's own 1h ATR; nothing is invented. The call returns the submit result and journal chain.
const { Engine } = require('../../engine/engine');
const clock = require('../../engine/net/clock');

const origInvoke = Engine.prototype.invoke;
Engine.prototype.invoke = async function e2eInvoke(ch, arg) {
  if (ch === 'ui:set' && arg && arg.key === 'e2e:intent') return submitIntent(this, arg.value || {});
  return origInvoke.call(this, ch, arg);
};

const round = (v) => +Number(v).toPrecision(6);

async function submitIntent(E, o) {
  const asset = String(o.asset || 'BTC');
  const side = o.side === 'short' ? 'short' : 'long';
  const type = o.type === 'limit' ? 'limit' : 'market';
  const mid = E.hub.mids()[asset];
  if (!mid || !(mid.p > 0)) return { ok: false, reason: `no live mid for ${asset}` };
  const atr = E.quant.atr1h(asset);
  if (!atr || !(atr.pct > 0)) return { ok: false, reason: `no 1h ATR for ${asset} yet` };
  const dir = side === 'long' ? 1 : -1;
  const offset = Number.isFinite(+o.offsetPct) ? +o.offsetPct : 0.3;          // limit: rest away from the mid
  const entry = type === 'limit' ? round(mid.p * (1 - dir * offset / 100)) : round(mid.p);
  const stopPct = Math.min(10, Math.max(1.5, 2.5 * atr.pct));
  const stop = round(entry * (1 - dir * stopPct / 100));
  const target = round(entry * (1 + dir * 3 * stopPct / 100));
  const intent = {
    id: `e2e-${type}-${Date.now()}`, t: clock.serverNow(), env: 'paper', strategyId: 'lead', agentIds: ['e2e'], asset, side,
    entry: { type, price: entry }, stop, targets: [target], invalidation: { price: stop, rule: 'e2e test stop' },
    lev: 2, confidence: 0.6, rationale: 'e2e harness paper intent', evidence: [`mid ${mid.p} at ${new Date(mid.t).toISOString()}`, `1h ATR ${atr.pct.toFixed(3)}%`], horizonH: 24,
  };
  const res = await E.exec.submit(intent);
  const order = E.exec.om && E.exec.om.get(intent.id);
  return {
    intent: { id: intent.id, asset, side, type, entry, stop, target, mid: mid.p },
    ok: !!res.ok, reason: res.reason || null, state: res.state || (order && order.state) || null,
    checks: (res.risk && res.risk.checks || []).map((c) => ({ name: c.name, pass: c.pass })),
    failed: (res.risk && res.risk.reasons) || [],
    chain: E.audit.chain(intent.id).map((r) => ({ type: r.type, state: r.state, approved: r.approved, px: r.px ?? r.price ?? r.fillPx })),
    position: E.books.lead.s.positions[asset] ? { side: E.books.lead.s.positions[asset].side, sz: E.books.lead.s.positions[asset].sz, entry: E.books.lead.s.positions[asset].entry } : null,
  };
}

require('../../engine/host');

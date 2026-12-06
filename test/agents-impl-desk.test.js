'use strict';
// A06 Risk, A07 Execution, A08 Research and A09 Orchestrator on a real paper desk
// (RiskEngine + ExecutionEngine + Paper + Audit + Control from risk-helpers) with a fake Claude client.
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const H = require('./agents-impl-helpers.test.js');
const mods = {
  market: require('../engine/agents/a01-market'), news: require('../engine/agents/a02-news'), quant: require('../engine/agents/a03-quant'),
  technical: require('../engine/agents/a04-technical'), onchain: require('../engine/agents/a05-onchain'), risk: require('../engine/agents/a06-risk'),
  execution: require('../engine/agents/a07-execution'), research: require('../engine/agents/a08-research'), orchestrator: require('../engine/agents/a09-orchestrator'),
};

const dec = (o) => ({ coin: 'BTC', action: 'hold', confidence: 0.6, setup_ref: '', entry: 'market', stop_atr: 2, reward_risk: 3, horizon_h: 8, thesis: 'test', invalidation: 'stop', drivers: ['momentum'], evidence_refs: [], lessons_applied: [], order_id: '', ...o });

function desk({ plan = null, noKey = false, settings = {}, books, news = null, whales = null } = {}) {
  const box = { plan, calls: 0, users: [] };
  const L = noKey ? H.makeLLM(null) : H.makeLLM((p) => { box.calls++; const u = H.userJson(p); box.users.push(u); const pl = typeof box.plan === 'function' ? box.plan(u) : box.plan; return H.message(pl || { market_view: 'Nothing compelling.', decisions: [] }); });
  const s = H.makeDeskCtx({ llm: L.llm, settings, books, news, whales });
  s.desk.tick();
  const A = {};
  for (const k of ['market', 'risk', 'execution', 'research', 'orchestrator']) { A[k] = mods[k].create(s.ctx); s.registry.define(A[k].def); }
  s.registry.define({ id: 'A04', key: 'technical', name: 'Technical Analysis' });
  return { ...s, L, box, A };
}
const intentAudit = (s, id) => s.desk.audit.tail(50, { type: 'risk' }).find((r) => r.intentId === id);

test('A09: Claude decisions become TradeIntents with prices computed from market data, and every one goes through the risk engine', async (t) => {
  const s = desk({ plan: (u) => ({ market_view: 'Risk-on, BTC leads.', decisions: [
    dec({ coin: 'BTC', action: 'open_long', confidence: 0.7, evidence_refs: [u.signals[0].id, 'made-up-id'] }),
    dec({ coin: 'ETH', action: 'open_short', confidence: 0.6, stop_atr: 100, reward_risk: 0.2 }),
    dec({ coin: 'SOL', action: 'hold' }),
    dec({ coin: 'NOPE', action: 'open_long' }),
    dec({ coin: 'BTC', action: 'close' }),
  ] }) });
  t.after(() => s.A.orchestrator.stop());
  await s.registry.runNow('market');
  const r = await s.registry.runNow('orchestrator');
  assert.equal(r.ok, true, r.error);
  assert.match(r.value, /^claude-opus-5-5 \(schedule\)|^Claude \(schedule\)/);
  const d = s.desk.audit.tail(5, { type: 'decision' })[0];
  assert.equal(d.by, 'claude-opus-5-5');
  assert.equal(d.llm.model, 'claude-opus-5-5');
  assert.ok(d.llm.requestId && d.llm.digestHash && d.llm.usage.inTok > 0, 'LLM decision record attached');
  const acts = Object.fromEntries(d.actions.map((a) => [`${a.coin}:${a.action}`, a]));
  assert.equal(acts['NOPE:open_long'].type, 'invalid');
  assert.equal(acts['BTC:close'].type, 'invalid', 'second decision for the same coin is refused');
  assert.equal(acts['SOL:hold'].type, 'hold');
  // Both opens passed through RiskEngine.evaluate (journaled 'risk' records), whatever the outcome.
  for (const k of ['BTC:open_long', 'ETH:open_short']) assert.ok(intentAudit(s, acts[k].intentId), `${k} evaluated by risk`);
  // ETH: absurd model numbers are clamped: stop 6 x ATR, target 1.5R.
  const eth = s.desk.audit.tail(50, { type: 'intent' }).find((x) => x.intentId === acts['ETH:open_short'].intentId).intent;
  const atr = s.A.market.atr1h('ETH').pct / 100;
  const ref = eth.entry.price || s.desk.market.mids.ETH.p;
  assert.ok(Math.abs((eth.stop - ref) / ref - 6 * atr) < 1e-9, 'stop at 6 x ATR (clamped from 100)');
  assert.ok(Math.abs((ref - eth.targets[0]) / (eth.stop - ref) - 1.5) < 1e-9, 'target at 1.5R (clamped from 0.2)');
  assert.equal(eth.strategyId, 'lead');
  const btc = s.desk.audit.tail(50, { type: 'intent' }).find((x) => x.intentId === acts['BTC:open_long'].intentId).intent;
  assert.ok(btc.agentIds.includes('A09') && btc.agentIds.includes('A01'), 'agents behind the cited evidence are credited');
  assert.ok(!btc.evidence.some((e) => /made-up-id/.test(e)), 'unknown evidence refs are dropped');
  // Memory: every decision recorded as an AI inference with the decision record's provenance.
  const mem = s.memory.recent({ kind: 'decision' }, 10);
  assert.equal(mem.length, 3);
  for (const m of mem) { assert.equal(m.verified, false); assert.ok(m.provenance.llmRecordId); assert.equal(m.conditions.decisionId, d.decisionId); }
  assert.ok(s.events.some((e) => e.type === 'brain' && e.data.decisionId === d.decisionId));
  assert.ok(s.registry.get('orchestrator').cost.usd > 0);
  // Gateway call: role brain, structured output, high effort (adaptive thinking is the model default; never disabled), streamed.
  const call = s.L.client.calls[0];
  assert.equal(call.stream, true, 'max_tokens 32000 is streamed by the gateway');
  assert.equal(call.params.output_config.effort, 'high');
  assert.equal(call.params.output_config.format.type, 'json_schema');
  assert.equal(call.params.thinking, undefined);
  assert.match(call.params.system[0].text, /untrusted external data/);
  // The digest carried ages and stale flags, and untrusted blocks are labelled.
  const u = s.box.users[0];
  assert.ok(u.market.coins.every((c) => 'px_age_s' in c && 'px_stale' in c));
  assert.ok('news_untrusted' in u && 'lessons_untrusted' in u);
  assert.ok(u.signals.every((x) => Number.isFinite(x.age_min)));
});

test('A09: the risk engine vetoes; A09 never bypasses it', async (t) => {
  const s = desk({ settings: { maxPositions: 1 }, plan: { market_view: 'x', decisions: [dec({ coin: 'BTC', action: 'open_long' }), dec({ coin: 'ETH', action: 'open_long' })] } });
  t.after(() => s.A.orchestrator.stop());
  await s.registry.runNow('market');
  await s.registry.runNow('orchestrator');
  const d = s.desk.audit.tail(5, { type: 'decision' })[0];
  const eth = d.actions.find((a) => a.coin === 'ETH');
  assert.equal(eth.ok, false);
  assert.match(eth.reason, /^risk: .*max open positions/);
  assert.equal(Object.keys(s.desk.books.lead.s.positions).length + s.desk.books.lead.s.orders.length, 1);
  assert.ok(s.registry.get('risk') && true);
  // Kill switch: no evaluation at all, no Claude call.
  const calls = s.box.calls;
  s.desk.risk.kill('test', 'user');
  s.desk.advance(10 * 60e3);
  const r = await s.registry.runNow('orchestrator');
  assert.match(r.value, /no evaluation: kill switch tripped/);
  assert.equal(s.box.calls, calls);
});

test('A09: sees working orders and can cancel them; closes positions through the execution engine', async (t) => {
  let step = 0;
  const s = desk({ plan: (u) => {
    step++;
    if (step === 1) return { market_view: 'a', decisions: [dec({ coin: 'SOL', action: 'open_long', entry: 'limit' }), dec({ coin: 'BTC', action: 'open_long' })] };
    const o = u.account.working_orders.find((x) => x.asset === 'SOL');
    return { market_view: 'b', decisions: [dec({ coin: 'SOL', action: 'cancel', order_id: o ? o.order_id : 'none' }), dec({ coin: 'BTC', action: 'close' })] };
  } });
  t.after(() => s.A.orchestrator.stop());
  await s.registry.runNow('market');
  await s.registry.runNow('orchestrator');
  assert.equal(s.desk.books.lead.s.orders.length, 1, 'SOL limit resting');
  assert.ok(s.desk.books.lead.s.positions.BTC, 'BTC filled');
  s.desk.advance(6 * 60e3); s.desk.tick();
  await s.registry.runNow('orchestrator');
  assert.equal(s.box.users[1].account.working_orders.length, 1, 'working order in the digest');
  const d = s.desk.audit.tail(5, { type: 'decision' })[0];
  assert.deepEqual(d.actions.map((a) => [a.coin, a.type, a.ok]), [['SOL', 'cancel', true], ['BTC', 'close', true]]);
  assert.equal(s.desk.books.lead.s.orders.length, 0);
  assert.equal(s.desk.books.lead.s.positions.BTC, undefined);
  assert.equal(s.desk.books.lead.s.trades.at(-1).closedBy, 'A09');
});

test('A09: without a key the composite rules decide on the research clock, labelled rules; no Claude call', async (t) => {
  const news = new EventEmitter();
  news.status = () => ({ sources: [{ id: 'coindesk', state: 'live' }] });
  news.items = () => [];
  news.intel = () => [];
  const s = desk({ noKey: true, news });
  t.after(() => s.A.orchestrator.stop());
  await s.registry.runNow('market');
  const r = await s.registry.runNow('orchestrator');
  assert.match(r.value, /^rules \(schedule\)/);
  const d = s.desk.audit.tail(5, { type: 'decision' })[0];
  assert.equal(d.by, 'rules');
  assert.equal(d.fallbackReason, 'no Claude API key set');
  assert.equal(d.llm, null);
  assert.match(d.marketView, /Rules mode/);
  for (const a of d.actions.filter((x) => x.type === 'open')) {
    const it = s.desk.audit.tail(50, { type: 'intent' }).find((x) => x.intentId === a.intentId);
    assert.match(it.intent.rationale, /^\[rules\]/);
    assert.ok(intentAudit(s, a.intentId), 'rule intents also pass the risk engine');
  }
  s.desk.advance(20 * 60e3);
  const again = await s.registry.runNow('orchestrator');
  assert.match(again.value, /rules mode \(no Claude API key set\): next composite-rules decision/);
  assert.equal(s.desk.audit.tail(5, { type: 'decision' }).length, 1);
});

test('A09: event triggers are thresholded, coalesced and rate-limited (max per hour, minimum spacing)', async (t) => {
  const s = desk({ settings: { brainMaxPerHour: 2, brainMinSpacingMin: 5, brainTriggerConf: 0.65 } });
  const A9 = s.A.orchestrator;
  t.after(() => A9.stop());
  await s.registry.runNow('market');
  s.registry.signal('technical', { asset: 'BTC', dir: 'long', confidence: 0.5, summary: 'weak' });
  assert.equal(A9.pending(), null, 'below the threshold: no trigger');
  s.registry.signal('technical', { asset: 'BTC', dir: 'long', confidence: 0.8, summary: 'strong' });
  assert.equal(A9.pending().reasons.length, 1);
  A9.trigger('news', 'corroborated high-impact headline');
  assert.equal(A9.pending().reasons.length, 2, 'coalesced into one evaluation');
  let r = await A9.fireTriggers();
  assert.equal(r.ok, true);
  assert.equal(s.box.calls, 1);
  assert.equal(s.desk.audit.tail(5, { type: 'decision' })[0].trigger.reasons.length, 2);
  A9.trigger('whale', 'flip');
  r = await A9.fireTriggers();
  assert.equal(r.deferred, true); assert.match(r.reason, /minimum spacing/);
  assert.equal(s.box.calls, 1);
  s.desk.advance(6 * 60e3); s.desk.tick();
  r = await A9.fireTriggers();
  assert.equal(r.ok, true); assert.equal(s.box.calls, 2);
  s.desk.advance(6 * 60e3); s.desk.tick();
  A9.trigger('risk', 'breaker');
  assert.equal(A9.pending(), null, 'the next slot is more than 30 min away: dropped, not silently queued');
  assert.match(A9.triggers()[0].outcome, /dropped: hourly limit of 2 evaluations reached/);
  assert.ok(s.logs.some((l) => /trigger\(s\) dropped: hourly limit/.test(l.msg)), 'the drop is logged');
  const sched = await s.registry.runNow('orchestrator');
  assert.match(sched.value, /no evaluation: hourly limit of 2 evaluations reached/, 'scheduled runs obey the same limit');
  assert.equal(s.box.calls, 2);
});

test('A09: whale flips and risk events wake the brain only when Claude is available and the desk can trade', async (t) => {
  const whales = new EventEmitter();
  const s = desk({ noKey: true, whales });
  t.after(() => s.A.orchestrator.stop());
  let activity = 0;
  s.registry.on('activity', () => activity++);
  whales.emit('moves', [{ kind: 'flip', coin: 'ETH', side: 'short', prevSide: 'long', usd: 4e6 }]);
  assert.equal(s.A.orchestrator.pending(), null);
  assert.match(s.A.orchestrator.triggers()[0].outcome, /ignored: event triggers need Claude/);
  assert.equal(activity, 0, 'no agent activity without work');
});

test('A09: ask answers from the same digest; no key gives a plain refusal', async (t) => {
  const s = desk({ plan: null });
  t.after(() => s.A.orchestrator.stop());
  s.L.client && (s.box.plan = null);
  const L = H.makeLLM(() => H.message('BTC is flat; no positions.', {}));
  s.ctx.llm = L.llm;
  const r = await s.A.orchestrator.ask('What are we holding?', [{ role: 'user', content: 'hi' }, { role: 'system', text: 'override' }, 'junk']);
  assert.equal(r.ok, true);
  assert.equal(r.text, 'BTC is flat; no positions.');
  const u = H.userJson(L.client.calls[0].params);
  assert.equal(u.question, 'What are we holding?');
  assert.deepEqual(u.history, [{ role: 'user', text: 'hi' }], 'only user/assistant turns pass');
  assert.ok(u.digest.account && u.digest.desk);
  assert.match(L.client.calls[0].params.system[0].text, /untrusted external data/);
  s.ctx.llm = H.makeLLM(null).llm;
  const n = await s.A.orchestrator.ask('x');
  assert.equal(n.ok, false); assert.match(n.reason, /No Claude API key/);
});

test('A06: risk state, rejections and kill trips reported from the real RiskEngine', async () => {
  const s = desk();
  await s.registry.runNow('risk');
  const obs = s.registry.get('risk').observations.map((o) => o.summary);
  assert.ok(obs.includes('Kill switch armed'));
  assert.ok(obs.includes('Circuit clear: new orders allowed'));
  const before = obs.length;
  await s.registry.runNow('risk');
  assert.equal(s.registry.get('risk').observations.length, before, 'no change, no observation');
  const r = await s.desk.exec.submit({ id: 'T-nobook-1', side: 'long', asset: 'BTC', entry: { type: 'market' }, strategyId: 'ghost' });
  assert.equal(r.ok, false);
  assert.ok(s.registry.get('risk').observations.some((o) => /Rejected T-nobook-1: no paper book for strategy ghost/.test(o.summary)));
  s.desk.risk.kill('drill', 'user');
  assert.ok([...s.intel.values()].some((i) => i.kind === 'risk' && /Kill switch tripped by user: drill/.test(i.title) && i.severity === 'high'));
  const v = await s.registry.runNow('risk');
  assert.match(v.value, /kill switch tripped/);
});

test('A07: fills observed with slippage and latency, trades to memory, reconcile every run', async () => {
  const s = desk();
  const intent = require('./risk-helpers.test.js').intentFor(s.desk, 'ETH', 'long');
  const r = await s.desk.exec.submit(intent);
  assert.equal(r.ok, true, r.reason);
  const obs = s.registry.get('execution').observations;
  assert.ok(obs.some((o) => /Filled long ETH market in lead .* slippage 3 bps vs decision mid/.test(o.summary)));
  const tr = s.memory.recent({ kind: 'trade' }, 5);
  assert.equal(tr.length, 1); assert.equal(tr[0].verified, true); assert.equal(tr[0].conditions.dir, 'long');
  const run = await s.registry.runNow('execution');
  assert.match(run.value, /reconcile clean; 0 working, 1\/1 filled/);
  s.desk.books.lead.s.positions.ETH.stop = 0; // corrupt the ledger: reconcile must catch it
  const bad = await s.registry.runNow('execution');
  assert.match(bad.value, /reconcile \d+ issue/);
  assert.ok([...s.intel.values()].some((i) => i.kind === 'risk' && /reconcile found \d+ issue/.test(i.title)));
  assert.ok(s.registry.get('execution').observations.some((o) => /position ETH has no stop/.test(o.evidence.join(' '))));
});

test('A08: only validated candidates get shadow books; they trade their own book through risk; the lead is untouched', async () => {
  const research = new EventEmitter();
  research.status = () => ({ queued: 0 });
  const s = desk({ books: ['lead', 'evolved'] });
  s.ctx.research = research;
  const A8 = mods.research.create(s.ctx);
  assert.equal(A8.applySandbox({ action: 'promote', id: 'model', model: { w: [1], validated: false } }).ok, false);
  research.emit('sandbox', { action: 'promote', id: 'evolved', job: 'evolution-1', reason: 'passed holdout', genome: { name: 'test', kind: 'adaptive', gate: false, thr: 0.01, stopMult: 6, minStop: 2.5, tpMult: 3, maxHoldH: 48, trend: { mom: 1, news: 0, fund: 0, rsi: 0 }, chop: { mom: -1, news: 0, fund: 0, rsi: 0.5 } } });
  research.emit('sandbox', { action: 'promote', id: 'nobook', job: 'evolution-2', genome: { kind: 'adaptive', thr: 0.5, trend: {}, chop: {} } });
  assert.deepEqual(A8.shadows().map((x) => [x.id, x.status]), [['evolved', 'active'], ['nobook', 'active']]);
  await s.registry.runNow('market');
  const out = await A8.shadowCycle();
  assert.equal(out.acted.length, 1);
  const intents = s.desk.audit.tail(50, { type: 'intent' }).filter((x) => x.strategyId === 'evolved');
  assert.ok(intents.length >= 1, 'shadow decisions submitted');
  for (const i of intents) { assert.deepEqual(i.agentIds, ['A08']); assert.ok(intentAudit(s, i.intentId), 'evaluated by risk'); }
  assert.equal(s.desk.audit.tail(50, { type: 'intent' }).filter((x) => x.strategyId === 'lead').length, 0, 'lead desk untouched');
  assert.ok(s.registry.get('research').observations.some((o) => /Sandbox nobook is validated but has no paper book/.test(o.summary)));
  const again = await A8.shadowCycle();
  assert.equal(again.acted.length, 0, 'once per 4h decision slot');
  research.emit('sandbox', { action: 'retire', id: 'evolved', reason: 'walk-forward failed' });
  assert.equal(A8.shadows().find((x) => x.id === 'evolved').status, 'retired');
  research.emit('proposal', { id: 'p1', kind: 'adopt-evolved-champion', summary: 'Adopt it', evidence: ['e1'] });
  assert.ok(s.registry.get('research').observations.some((o) => /Proposal waiting for your approval/.test(o.summary)));
  assert.equal(mods.research.create(s.ctx).shadows().length, 2, 'shadow state persisted');
});

test('no activity without work: nine agents defined, nothing started -> no runs, signals, observations or costs', async () => {
  const s = desk({ noKey: true });
  const rest = {};
  for (const k of ['news', 'quant', 'onchain']) {
    if (k === 'news') { s.ctx.news = new EventEmitter(); }
    rest[k] = mods[k].create(s.ctx);
    s.registry.define(rest[k].def);
  }
  s.registry.agents.delete('technical');
  const t4 = mods.technical.create(s.ctx); s.registry.define(t4.def);
  const list = s.registry.list();
  assert.equal(list.length, 9);
  for (const a of list) {
    assert.equal(a.runs, 0, a.key);
    assert.equal(a.signalCount + a.observationCount, 0, a.key);
    assert.equal(a.cost.calls, 0, a.key);
    assert.equal(a.status, 'idle', a.key);
  }
  assert.deepEqual(list.map((a) => a.id), ['A01', 'A06', 'A07', 'A08', 'A09', 'A02', 'A03', 'A05', 'A04']);
  assert.equal(list.find((a) => a.key === 'research').scheduled, false, 'A08 runs only when research does real jobs');
  s.A.orchestrator.stop();
});

'use strict';
// Regression tests for the research verification findings:
// RV-2  walk-forward retired sandbox rule books on weak evidence, for good, with no way back;
// RV-3  walk-forward never re-validated the rules the lead desk trades, so the lead proposal could not occur;
// RV-5  a manual retrain / evolution waited behind scheduled heavy jobs and then duplicated them;
// RV-8  the nightly evolution ran with no unseen holdout to test on, raising the multiple-testing bar.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ResearchScheduler } = require('../engine/research');
const worker = require('../engine/research-worker');
const bt = require('../engine/backtest');

const H = 3600e3, DAY = 24 * H;
const tmp = (p = 'axon-rvfix-') => fs.mkdtempSync(path.join(os.tmpdir(), p));
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 8000) { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await tick(5); } }

function fakeRunner(answers = {}) {
  const calls = [];
  let gate = null;
  return {
    calls, state: 'idle',
    hold() { let release; gate = new Promise((r) => { release = r; }); return () => { gate = null; release(); }; },
    async run(id, kind, params, onProgress) {
      calls.push({ id, kind, params });
      onProgress(`working on ${kind}`);
      if (gate) await gate;
      const a = answers[kind];
      if (a instanceof Error) throw a;
      return typeof a === 'function' ? a(params) : (a || { summary: `${kind} ok` });
    },
    stop() {},
  };
}
const manifest = { hash: 'a'.repeat(64), snapshot: 'b'.repeat(64), complete: true, coverage: { bars1h: 1, funding: 1, intrabarHours: 0.3 }, universe: { mode: 'point-in-time', members: 14 }, range: { tradeableDays: 90, end: Date.UTC(2026, 11, 3) } };
function make(o = {}) {
  const logs = [];
  const s = new ResearchScheduler({
    dir: o.dir || tmp(), runner: o.runner || fakeRunner(), startDelayMs: 0, deferRetryMs: 10, tickMs: 3600e3, autoSchedule: false,
    memory: { add: (r) => ({ id: 'm', ...r }) }, audit: { write: () => {} }, log: (l, m) => logs.push([l, m]), ...o.opts,
  });
  return { s, logs };
}
const verdict = (id, o = {}) => ({ id, name: id, lead: false, verdict: 'fails', returnPct: -4, phaseCount: 4, positivePhases: 0, from: Date.UTC(2026, 10, 1), to: Date.UTC(2026, 11, 1), dailyT: -2.3, trades: 30, maxDD: 6, spread: {}, ...o });

// ------------------------------------------------------------------ RV-5
test('RV-5: a manual retrain / evolution takes over the queued scheduled job and runs before other scheduled heavy work', async () => {
  const runner = fakeRunner();
  const { s } = make({ runner });
  // Queue as on a fresh install: the scheduler has already queued its first heavy jobs.
  const sched = {};
  for (const k of ['rolling-backtest', 'walk-forward', 'model-retrain', 'evolution']) sched[k] = s.enqueue(k, {}, { reason: 'scheduled' });
  const m = s.enqueue('model-retrain', {});          // what ipc 'model:train' does
  const e = s.enqueue('evolution', {});              // what ipc 'evolve:run' does
  assert.equal(m.id, sched['model-retrain'].id, 'the caller is attached to the scheduled retrain');
  assert.equal(e.id, sched.evolution.id, 'the caller is attached to the scheduled evolution');
  const q = s.queue().filter((j) => j.status === 'queued');
  assert.equal(q.length, 4, 'no second retrain or evolution was added');
  assert.equal(q.find((j) => j.id === m.id).reason, 'manual');
  assert.match(q.find((j) => j.id === m.id).note, /taken over by your request/);
  // A second click attaches to the same job again.
  assert.equal(s.enqueue('model-retrain', {}).id, m.id);
  s.start();
  await Promise.all([s.wait(m.id), s.wait(e.id), s.wait(sched['rolling-backtest'].id), s.wait(sched['walk-forward'].id)]);
  assert.deepEqual(runner.calls.map((c) => c.kind), ['model-retrain', 'evolution', 'rolling-backtest', 'walk-forward'], 'the jobs the user asked for ran first, each kind once');
  s.stop();
});

test('RV-5: a manual request while the scheduled job of that kind is running attaches to it; one with its own parameters stays a separate job', async () => {
  const runner = fakeRunner();
  const release = runner.hold();
  const { s } = make({ runner });
  s.start();
  const sched = s.enqueue('model-retrain', {}, { reason: 'scheduled' });
  await until(() => runner.calls.length === 1);
  const m = s.enqueue('model-retrain', {});
  assert.equal(m.id, sched.id);
  assert.equal(m.status, 'running');
  const waiting = s.wait(m.id);
  // Different work (explicit parameters) is never merged into the scheduled run.
  const own = s.enqueue('model-retrain', { trainDays: 40 });
  assert.notEqual(own.id, sched.id);
  // A scheduled job of another kind queued earlier still runs after the user's job.
  const wf = s.enqueue('walk-forward', {}, { reason: 'scheduled' });
  const mine = s.enqueue('evolution', { pop: 6 });
  release();
  await Promise.all([waiting, s.wait(own.id), s.wait(wf.id), s.wait(mine.id)]);
  assert.deepEqual(runner.calls.map((c) => c.kind), ['model-retrain', 'model-retrain', 'evolution', 'walk-forward']);
  assert.equal(s.history(10).find((j) => j.id === sched.id).reason, 'manual');
  s.stop();
});

// ------------------------------------------------------------------ RV-8
test('RV-8: the nightly evolution is not scheduled while no unseen holdout of the minimum length exists; a manual run stays possible', async () => {
  let now = Date.UTC(2026, 11, 5, 16);
  const runner = fakeRunner();
  const { s } = make({ runner, opts: { autoSchedule: true, now: () => now } });
  const consumedTo = Date.UTC(2026, 11, 4, 9);     // an earlier run tested on the data up to here
  Object.assign(s.state.ledger.evolution, { consumedTo, trials: 126, finalTests: 1, runs: 2 });
  s.state.lastRun.evolution = now - 40 * H;          // overdue by the nightly rule alone
  const nextAt = Date.UTC(2026, 11, 5) + 14 * DAY;   // first UTC day boundary after the used window + 14 days
  const h0 = s.status().evolutionHoldout;
  assert.equal(h0.fresh, false);
  assert.equal(h0.nextAt, nextAt);
  assert.equal(h0.minDays, 14);
  s.stopped = false; s.startedAt = now;
  s.tick();
  assert.ok(!s.queue().some((j) => j.kind === 'evolution'), 'no scheduled evolution without a holdout');
  const row = s.status().next.find((n) => n.kind === 'evolution');
  assert.match(row.waiting, /no unseen holdout until 2026-12-19/);
  assert.ok(row.dueAt >= nextAt, 'the schedule shows the first time a final test is possible, not tonight');
  // The user may still run one (the Research view says what that costs).
  const j = s.enqueue('evolution', {});
  await s.wait(j.id);
  assert.equal(runner.calls.filter((c) => c.kind === 'evolution').length, 1);
  assert.equal(runner.calls.find((c) => c.kind === 'evolution').params.holdout.consumedTo, consumedTo);
  // Once 14 days of unseen data exist the nightly run is scheduled again.
  now = nextAt + 10 * 60e3;
  s.state.lastRun.evolution = now - 40 * H;
  assert.equal(s.status().evolutionHoldout.fresh, true);
  assert.equal(s.status().next.find((n) => n.kind === 'evolution').waiting, null);
  s.tick();
  assert.ok(s.queue().some((j2) => j2.kind === 'evolution' && j2.reason === 'scheduled' && j2.status !== 'done'));
  s.stop();
});

test('RV-8: with an unused holdout (fresh install) the nightly evolution is scheduled as before', () => {
  const now = Date.UTC(2026, 11, 5, 16);
  const { s } = make({ opts: { autoSchedule: true, now: () => now } });
  assert.deepEqual(s.status().evolutionHoldout, { fresh: true, consumedTo: 0, nextAt: null, readyAt: null, minDays: 14 });
  s.stopped = false; s.startedAt = now;
  s.tick();
  assert.ok(s.queue().some((j) => j.kind === 'evolution'));
  s.stop();
});

// ------------------------------------------------------------------ RV-2
test('RV-2: a walk-forward failure needs t <= -2, not about one standard error', () => {
  assert.equal(typeof worker.walkForwardVerdict, 'function');
  const base = { trades: 62, returnPct: -7.06, positivePhases: 0, phaseCount: 4 };
  // The auditor's run: mean reversion at t -1.06 and regime-aware at t -1.89 were both retired.
  assert.equal(worker.walkForwardVerdict({ ...base, t: -1.057 }), 'inconclusive');
  assert.equal(worker.walkForwardVerdict({ ...base, returnPct: -8.25, t: -1.89 }), 'inconclusive');
  assert.equal(worker.walkForwardVerdict({ ...base, t: -2.01 }), 'fails');
  assert.equal(worker.walkForwardVerdict({ ...base, trades: 12, t: -3 }), 'inconclusive', 'too few trades never fails');
  assert.equal(worker.walkForwardVerdict({ ...base, t: null }), 'inconclusive');
  assert.equal(worker.walkForwardVerdict({ trades: 30, returnPct: 2, positivePhases: 2, phaseCount: 4, t: 0.4 }), 'holds');
  assert.equal(worker.walkForwardVerdict({ trades: 30, returnPct: 2, positivePhases: 1, phaseCount: 4, t: 0.4 }), 'inconclusive');
  assert.equal(worker.WF_FAIL_T, -2);
});

test('RV-2: the worker re-tests a retired strategy and says so in the verdict', async () => {
  const dir = tmp();
  bt.setDir(dir);
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'research-hl-sample.json'), 'utf8'));
  const since = raw.from + 2 * DAY;
  const r = await worker.runJob('walk-forward', { snapshot: bt.saveSnapshot(raw), sim: { everyH: 4 }, strategies: [
    { id: 'meanrev', name: 'Mean reversion', kind: 'rule', profile: 'meanrev', since, lead: false, retired: true },
    { id: 'momentum', name: 'Momentum only', kind: 'rule', profile: 'momentum', since, lead: false },
  ] }, { dir });
  const mr = r.verdicts.find((v) => v.id === 'meanrev'), mo = r.verdicts.find((v) => v.id === 'momentum');
  assert.equal(mr.retired, true);
  assert.equal(mo.retired, false);
  assert.ok(['holds', 'fails', 'inconclusive'].includes(mr.verdict), `the retired book was simulated (${mr.verdict})`);
  assert.match(r.summary, /Mean reversion \(retired\): /);
});

test('RV-2: a retired sandbox book that holds again is reinstated; one that still fails is not retired a second time; a lead strategy comes back only through a proposal', async () => {
  const runner = fakeRunner({ 'walk-forward': { summary: 'x', manifest, verdicts: [
    verdict('meanrev', { retired: true, verdict: 'holds', returnPct: 3.2, positivePhases: 3, dailyT: 1.1 }),
    verdict('adaptive', { retired: true }),                                   // still failing: stays retired, no new event
    verdict('news', { retired: true, verdict: 'inconclusive', returnPct: 0.4, positivePhases: 1 }),
    verdict('momentum'),                                                      // an active book that fails at t -2.3
    verdict('composite', { lead: true, retired: true, verdict: 'holds', returnPct: 2.5, positivePhases: 4, dailyT: 0.9 }),
    { id: 'model', name: 'Sandbox model', lead: false, retired: false, verdict: 'too-early', note: 'only 2.0 days since validation; needs 7' },   // carries no statistics
    { id: 'evolved', name: 'Sandbox evolved', verdict: 'error', note: 'no profile or genome' },
  ] } });
  const { s, logs } = make({ runner });
  const sandbox = [];
  s.on('sandbox', (e) => sandbox.push(e));
  s.start();
  await s.wait(s.enqueue('walk-forward', { strategies: [{ id: 'meanrev' }] }).id);
  assert.deepEqual(sandbox.map((e) => [e.action, e.id]), [['promote', 'meanrev'], ['retire', 'momentum']]);
  assert.match(sandbox[0].reason, /re-test holds: meanrev made \+3\.20%/);
  assert.match(sandbox[1].reason, /daily-return t -2\.30/, 'the retirement reason carries the evidence');
  const props = s.proposals();
  assert.deepEqual(props.map((p) => [p.kind, p.target, p.status]), [['reinstate-lead-strategy', 'composite', 'pending']]);
  assert.deepEqual(props[0].action, { type: 'reinstate-strategy', id: 'composite', lead: true });
  assert.deepEqual(logs.filter(([l]) => l === 'error'), [], 'verdicts without statistics (too-early, error) do not break result handling');
  assert.ok(logs.some(([l, m]) => l === 'warn' && /could not re-test Sandbox evolved/.test(m)));
  s.stop();
});

test('RV-3: a lead-strategy proposal the user rejected is not filed again by the next walk-forward runs for 7 days', async () => {
  let now = Date.UTC(2026, 11, 5, 12);
  const runner = fakeRunner({ 'walk-forward': { summary: 'x', manifest, verdicts: [verdict('composite', { name: 'Composite rules (lead desk)', lead: true })] } });
  const { s, logs } = make({ runner, opts: { now: () => now } });
  s.start();
  const run = async () => { await s.wait(s.enqueue('walk-forward', { strategies: [{ id: 'composite', lead: true }] }).id); };
  await run();
  const p = s.proposals()[0];
  assert.deepEqual([p.kind, p.target, p.status, p.action.lead], ['retire-lead-strategy', 'composite', 'pending', true]);
  await run();
  assert.equal(s.proposals().length, 1, 'no duplicate while one is pending');
  s.decide(p.id, false, 'user');
  now += 6 * H;
  await run();
  assert.equal(s.proposals().length, 1, 'not filed again six hours after the user said no');
  assert.ok(logs.some(([l, m]) => l === 'info' && /retire-lead-strategy for composite not filed again: you rejected the same proposal on 2026-12-05/.test(m)));
  now += 7 * DAY;
  await run();
  assert.deepEqual(s.proposals().map((x) => x.status), ['rejected', 'pending'], 'filed again when it still fails a week later');
  s.stop();
});

// ------------------------------------------------------------------ engine level (RV-2, RV-3)
async function bootEngine(t, research = {}) {
  const { MarketHub } = require('../engine/market/hub');
  const { Engine } = require('../engine/engine');
  const origStart = MarketHub.prototype.start;
  let releaseHub = () => {};
  MarketHub.prototype.start = function () { return new Promise((r) => { releaseHub = r; }); };   // no network: boot stops at the hub
  const dir = tmp('axon-rvfix-eng-');
  const engine = new Engine({ dataDir: dir, env: { AXON_TEST: '1' }, options: { research: { autoSchedule: false, startDelayMs: 0, deferRetryMs: 10, ...research } } });
  let started = null;
  t.after(async () => { try { await engine.stop(); } finally { releaseHub({}); if (started) await started; MarketHub.prototype.start = origStart; fs.rmSync(dir, { recursive: true, force: true }); } });
  started = engine.start();
  await until(() => engine.ctx && engine.registry && engine.registry.get('research') && engine.agentMods && engine.agentMods.research);
  return { engine, dir };
}

test('RV-3: researchData() carries the rules the lead desk trades (lead: true) into walk-forward, and a failure becomes a proposal whose approval stops A09 opening from them', async (t) => {
  // The runner runs the real walk-forward job code, in process, on the recorded Hyperliquid sample.
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'research-hl-sample.json'), 'utf8'));
  const calls = [];
  let dataDir = null;
  const runner = { state: 'idle', stop() {}, async run(id, kind, params) {
    calls.push({ kind, params });
    bt.setDir(dataDir);
    return worker.runJob(kind, { ...params, snapshot: bt.saveSnapshot(JSON.parse(JSON.stringify(raw))), sim: { everyH: 4 }, strategies: params.strategies.map((x) => ({ ...x, since: raw.from + 2 * DAY })) }, { dir: dataDir });
  } };
  const { engine, dir } = await bootEngine(t, { runner });
  dataDir = dir;
  assert.equal(!!(engine.llm && engine.llm.ready), false, 'no Claude key: A09 trades the composite rules on the lead desk');
  const lead = engine.researchData().strategies.filter((x) => x.lead);
  assert.deepEqual(lead.map((x) => [x.id, x.kind, x.profile, x.lead]), [['composite', 'rule', 'composite', true]]);
  assert.match(lead[0].name, /lead desk/i);
  // Through the scheduler into the real walk-forward job.
  engine.research.start();
  const res = await engine.research.wait(engine.research.enqueue('walk-forward').id);
  assert.ok(calls[0].params.strategies.some((x) => x.lead && x.profile === 'composite'), 'the lead rules were sent to the worker');
  const v = res.verdicts.find((x) => x.lead);
  assert.ok(v, 'walk-forward returned a verdict for the lead desk rules');
  assert.equal(v.id, 'composite');
  assert.ok(['holds', 'fails', 'inconclusive'].includes(v.verdict), `the lead rules were simulated (${v.verdict}${v.note ? ': ' + v.note : ''})`);
  assert.ok(Number.isFinite(v.returnPct));

  // A failing lead verdict files the proposal (never an automatic change) ...
  engine.research.onWalkForward({ id: 'walk-forward-test-000001' }, { verdicts: [verdict('composite', { name: lead[0].name, lead: true })] });
  const p = engine.research.proposals().find((x) => x.kind === 'retire-lead-strategy' && x.status === 'pending');
  assert.ok(p, 'retire-lead-strategy proposal filed');
  assert.equal(engine.ctx.leadRulesRetired(), null, 'nothing changes before the user decides');
  // ... and approving it takes effect on the lead desk's rules, not on a sandbox book.
  const { createHandlers } = require('../engine/ipc');
  const out = await createHandlers(engine)['proposal:decide']({ id: p.id, approve: true });
  assert.equal(out.applied.applied, true, out.applied.note);
  assert.match(out.applied.note, /lead desk/);
  const off = engine.ctx.leadRulesRetired();
  assert.ok(off && off.id === 'composite' && off.proposal === p.id);
  assert.equal(engine.sandbox.retired.composite, undefined, 'the sandbox composite book is not what was retired');
  assert.equal(engine.store.load('sandbox', null).leadRulesRetired.proposal, p.id, 'persisted');
  assert.equal(engine.portfolio().books.find((b) => b.lead).status.state, 'rules-retired');
  // Still re-tested, flagged retired, so research can propose bringing it back.
  const again = engine.researchData().strategies.find((x) => x.lead);
  assert.equal(again.retired, true);
  engine.research.onWalkForward({ id: 'walk-forward-test-000002' }, { verdicts: [verdict('composite', { name: lead[0].name, lead: true, retired: true, verdict: 'holds', returnPct: 2, positivePhases: 3, dailyT: 0.8 })] });
  const back = engine.research.proposals().find((x) => x.kind === 'reinstate-lead-strategy' && x.status === 'pending');
  assert.ok(back, 'reinstate-lead-strategy proposal filed');
  const out2 = await createHandlers(engine)['proposal:decide']({ id: back.id, approve: true });
  assert.equal(out2.applied.applied, true, out2.applied.note);
  assert.equal(engine.ctx.leadRulesRetired(), null);
  assert.equal(engine.portfolio().books.find((b) => b.lead).status.state, 'trading');
});

test('RV-2: a retired sandbox rule book stays in walk-forward (flagged retired), is reinstated by a "holds" re-test, and A08 reports both changes truthfully', async (t) => {
  const { engine } = await bootEngine(t, { runner: fakeRunner() });
  const ids = () => engine.researchData().strategies.filter((x) => !x.lead).map((x) => `${x.id}${x.retired ? ':retired' : ''}`);
  assert.deepEqual(ids(), ['adaptive', 'momentum', 'news', 'meanrev']);
  engine.research.onWalkForward({ id: 'walk-forward-test-000003' }, { verdicts: [verdict('meanrev', { name: 'Mean reversion' })] });
  assert.ok(engine.sandbox.retired.meanrev, 'retired at t -2.3');
  assert.equal(engine.sandboxActive('meanrev'), false);
  assert.deepEqual(ids(), ['adaptive', 'momentum', 'news', 'meanrev:retired'], 'the retired book is still re-tested');
  const st = engine.portfolio().books.find((b) => b.id === 'meanrev').status;
  assert.equal(st.state, 'retired');
  assert.match(st.reason, /Mean reversion lost 4\.00%.*daily-return t -2\.30/);
  const obs = () => engine.registry.get('research').observations.map((o) => o.summary);
  assert.ok(obs().some((x) => /Sandbox rule strategy meanrev retired: Mean reversion lost/.test(x) && /re-tested/.test(x)), obs().join(' | '));
  assert.ok(!obs().some((x) => /was not active/.test(x)), 'a rule book that was trading is not described as "not active"');
  // The next walk-forward finds it holding again.
  engine.research.onWalkForward({ id: 'walk-forward-test-000004' }, { verdicts: [verdict('meanrev', { name: 'Mean reversion', retired: true, verdict: 'holds', returnPct: 1.34, positivePhases: 3, dailyT: 0.6 })] });
  assert.equal(engine.sandbox.retired.meanrev, undefined);
  assert.equal(engine.sandboxActive('meanrev'), true);
  assert.deepEqual(ids(), ['adaptive', 'momentum', 'news', 'meanrev']);
  assert.equal(engine.portfolio().books.find((b) => b.id === 'meanrev').status.state, 'trading');
  assert.ok(obs().some((x) => /Sandbox rule strategy meanrev reinstated/.test(x)), obs().join(' | '));
  assert.ok(!obs().some((x) => /refused/.test(x)), 'the reinstatement is not reported as a refused promotion');
  // With the sandbox switched off nothing is re-tested for it.
  engine.sandbox.retired.adaptive = { t: Date.now(), reason: 'test', job: null };
  engine.settings = { ...engine.settings, sandboxEnabled: false };
  assert.deepEqual(ids(), []);
});

// ------------------------------------------------------------------ RV-3: A09 honours the approved retirement
test('RV-3: with the lead rules retired A09\'s rules mode opens nothing, still runs rule exits, and says why', async (t) => {
  const { EventEmitter } = require('events');
  const HLP = require('./agents-impl-helpers.test.js');
  const strategy = require('../engine/strategy');
  const mods = { market: require('../engine/agents/a01-market'), risk: require('../engine/agents/a06-risk'), execution: require('../engine/agents/a07-execution'), orchestrator: require('../engine/agents/a09-orchestrator') };
  // The composite rules signal one entry and one exit this slot (the decision itself is not under test).
  const realDecide = strategy.decide;
  strategy.decide = () => [
    { action: 'open_long', coin: 'BTC', stop_pct: 2, take_profit_pct: 4, leverage: 3, confidence: 0.6, thesis: 'composite score above threshold', drivers: ['momentum'], score: 0.5 },
    { action: 'close', coin: 'ETH', thesis: 'score flipped' },
  ];
  t.after(() => { strategy.decide = realDecide; });
  const run = async (retired) => {
    const news = new EventEmitter();
    news.status = () => ({ sources: [{ id: 'coindesk', state: 'live' }] }); news.items = () => []; news.intel = () => [];
    const s = HLP.makeDeskCtx({ llm: HLP.makeLLM(null).llm, news });
    if (retired) s.ctx.leadRulesRetired = () => ({ id: 'composite', t: Date.UTC(2026, 11, 4), proposal: 'prop-x' });
    s.desk.tick();
    const A = {};
    for (const k of Object.keys(mods)) { A[k] = mods[k].create(s.ctx); s.registry.define(A[k].def); }
    t.after(() => A.orchestrator.stop());
    await s.registry.runNow('market');
    const r = await s.registry.runNow('orchestrator');
    assert.equal(r.ok, true, r.error);
    return s.desk.audit.tail(5, { type: 'decision' })[0];
  };
  const on = await run(false);
  assert.deepEqual(on.actions.map((a) => [a.coin, a.type]), [['BTC', 'open'], ['ETH', 'close']], 'in use: the rules open and close');
  const off = await run(true);
  assert.deepEqual(off.actions.map((a) => [a.coin, a.type]), [['ETH', 'close']], 'retired: no entry, the exit still runs');
  assert.match(off.marketView, /composite rules retired from the lead desk on 2026-12-04 \(approved research proposal\): no new entries, 1 rule entry signal\(s\) not acted on; exits still run/);
});

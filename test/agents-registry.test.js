'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { AgentRegistry } = require('../engine/agents/registry');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function memStore() {
  const data = {};
  return { data, load: (k, d) => (k in data ? JSON.parse(JSON.stringify(data[k])) : d), save: (k, v) => { data[k] = JSON.parse(JSON.stringify(v)); } };
}
function deferred() { let resolve, reject; const p = new Promise((a, b) => { resolve = a; reject = b; }); return { p, resolve, reject }; }

const VIEW_KEYS = ['id', 'key', 'name', 'role', 'status', 'task', 'lastTask', 'freqMs', 'nextRunAt', 'runs', 'errors', 'latency', 'cost', 'signals', 'observations', 'sources', 'permissions', 'llm'];

test('define exposes the full AgentView contract', () => {
  const reg = new AgentRegistry();
  reg.define({ id: 'A01', key: 'market', name: 'Market Intelligence', role: 'regimes', sources: ['Hyperliquid'], freqMs: 30000, minFreqMs: 5000, llm: false, run: async () => 'ok' });
  const v = reg.get('market');
  for (const k of VIEW_KEYS) assert.ok(k in v, `missing ${k}`);
  assert.equal(v.status, 'idle');
  assert.deepEqual(v.permissions, { assets: 'all', strategies: 'all' });
  assert.deepEqual(v.latency, { last: null, p50: null });
  assert.deepEqual(v.cost, { calls: 0, inTok: 0, outTok: 0, usd: 0 });
  assert.equal(v.nextRunAt, null, 'not scheduled before start()');
  assert.throws(() => reg.define({ key: 'market' }), /already defined/);
  assert.equal(reg.list().length, 1);
});

test('task records success, latency, summary and returns to idle', async () => {
  const reg = new AgentRegistry();
  const acts = [];
  reg.on('activity', (a) => acts.push(a.kind));
  reg.define({ id: 'A04', key: 'technical', name: 'Technical' });
  const d = deferred();
  const p = reg.task('technical', 'analyze BTC', async (ctx) => { ctx.step('4h levels'); await d.p; return { summary: '3 hypotheses' }; });
  await sleep(5);
  let v = reg.get('technical');
  assert.equal(v.status, 'running');
  // Contract: task is the running task's name (plus its step); detail lives in taskInfo.
  assert.equal(v.task, 'analyze BTC · 4h levels');
  assert.equal(v.taskInfo.name, 'analyze BTC');
  assert.equal(v.taskInfo.step, '4h levels');
  assert.ok(v.taskInfo.startedAt > 0 && v.taskInfo.startedAt <= Date.now());
  assert.match(v.taskInfo.runId, /^A04-/);
  d.resolve();
  const res = await p;
  assert.equal(res.ok, true);
  assert.match(res.runId, /^A04-/);
  v = reg.get('technical');
  assert.equal(v.status, 'idle');
  assert.equal(v.task, null);
  assert.equal(v.taskInfo, null);
  assert.equal(v.lastTask.name, 'analyze BTC');
  assert.equal(v.lastTask.ok, true);
  assert.equal(v.lastTask.summary, '3 hypotheses');
  assert.ok(v.latency.last >= 0 && v.latency.p50 >= 0);
  assert.equal(v.runs, 1);
  assert.deepEqual(acts, ['start', 'end']);
});

test('overlapping work on one agent is skipped, never concurrent', async () => {
  const reg = new AgentRegistry();
  reg.define({ id: 'A02', key: 'news', name: 'News' });
  let concurrent = 0, maxConcurrent = 0;
  const work = async () => { concurrent++; maxConcurrent = Math.max(maxConcurrent, concurrent); await sleep(30); concurrent--; return 'done'; };
  const results = await Promise.all([reg.task('news', 'a', work), reg.task('news', 'b', work), reg.task('news', 'c', work)]);
  assert.equal(maxConcurrent, 1);
  assert.equal(results.filter((r) => r.ok).length, 1);
  const skipped = results.filter((r) => r.skipped);
  assert.equal(skipped.length, 2);
  assert.match(skipped[0].reason, /busy with a/);
  assert.equal(reg.get('news').skipped, 2);
});

test('errors are recorded (last 30), logged and shown in status', async () => {
  const logs = [];
  const reg = new AgentRegistry({ log: (level, msg, key) => logs.push({ level, msg, key }) });
  reg.define({ id: 'A05', key: 'onchain', name: 'On-Chain' });
  for (let i = 0; i < 35; i++) {
    const r = await reg.task('onchain', 'poll', async () => { throw new Error(`mempool HTTP 503 #${i}`); });
    assert.equal(r.ok, false);
  }
  const v = reg.get('onchain');
  assert.equal(v.status, 'error');
  assert.equal(v.errors.length, 30);
  assert.equal(v.errorCount, 35);
  assert.match(v.errors[0].msg, /#34/, 'newest first');
  assert.ok(v.errors[0].t > 0);
  assert.equal(v.lastTask.ok, false);
  assert.equal(logs.length, 35);
  assert.equal(logs[0].key, 'onchain');
  assert.equal(reg.list()[0].errors.length, 5, 'list() trims the error list');
  await reg.task('onchain', 'poll', async () => 'recovered');
  assert.equal(reg.get('onchain').status, 'idle');
  assert.equal(reg.get('onchain').lastError, null);
});

test('scheduled runs, runNow, pause and resume', async () => {
  const reg = new AgentRegistry();
  let runs = 0;
  reg.define({ id: 'A01', key: 'market', name: 'Market', freqMs: 1000, startDelayMs: 10, run: async (ctx) => { runs++; assert.equal(typeof ctx.runId, 'string'); return `run ${runs}`; } });
  reg.start();
  assert.ok(reg.get('market').nextRunAt > 0);
  await sleep(60);
  assert.equal(runs, 1);
  const v = reg.get('market');
  assert.equal(v.lastTask.summary, 'run 1');
  assert.equal(v.lastTask.reason, 'schedule');
  assert.ok(v.nextRunAt > Date.now() + 800, 'next run one period later');

  reg.pause('market');
  assert.equal(reg.get('market').status, 'paused');
  assert.equal(reg.get('market').nextRunAt, null);
  const skip = await reg.task('market', 'extra', async () => 'x');
  assert.equal(skip.skipped, true);
  assert.equal(skip.reason, 'paused');
  const manual = await reg.runNow('market');
  assert.equal(manual.ok, true, 'runNow is an explicit user action and runs while paused');
  assert.equal(runs, 2);
  assert.equal(reg.get('market').status, 'paused');

  reg.resume('market');
  assert.equal(reg.get('market').status, 'idle');
  assert.ok(reg.get('market').nextRunAt > 0);
  reg.stop();
  assert.equal(reg.get('market').nextRunAt, null);
});

test('a scheduled run and runNow never overlap', async () => {
  const reg = new AgentRegistry();
  let active = 0, peak = 0, runs = 0;
  reg.define({ id: 'A03', key: 'quant', name: 'Quant', freqMs: 1000, startDelayMs: 0, run: async () => { active++; peak = Math.max(peak, active); runs++; await sleep(80); active--; return 'ok'; } });
  reg.start();
  await sleep(10);
  const r = await reg.runNow('quant');
  assert.equal(r.skipped, true);
  await sleep(100);
  assert.equal(peak, 1);
  assert.equal(runs, 1);
  reg.stop();
});

test('pause, frequency and permissions persist through the store', () => {
  const store = memStore();
  const spec = { id: 'A07', key: 'execution', name: 'Execution', freqMs: 60000, minFreqMs: 10000, run: async () => 'ok' };
  const a = new AgentRegistry({ store });
  a.define(spec);
  a.pause('execution');
  a.setFreq('execution', 2000); // clamped to minFreqMs
  a.setPermissions('execution', { assets: ['BTC', 'kPEPE'], strategies: 'all' });
  assert.equal(a.get('execution').freqMs, 10000);
  assert.ok(store.data.agents.execution);

  const b = new AgentRegistry({ store });
  b.define(spec);
  const v = b.get('execution');
  assert.equal(v.status, 'paused');
  assert.equal(v.freqMs, 10000);
  assert.deepEqual(v.permissions, { assets: ['BTC', 'kPEPE'], strategies: 'all' });
  assert.equal(b.allowed('execution', { asset: 'kPEPE' }), true);
  assert.equal(b.allowed('execution', { asset: 'ETH' }), false);
  assert.throws(() => b.setPermissions('execution', { assets: 'some' }), /assets/);
  assert.throws(() => b.setFreq('execution', -5), /positive/);
});

test("'update' is throttled to the configured window", async () => {
  const reg = new AgentRegistry({ throttleMs: 100 });
  const emits = [];
  reg.on('update', (list) => emits.push({ t: Date.now(), n: list.length }));
  reg.define({ id: 'A06', key: 'risk', name: 'Risk' });
  for (let i = 0; i < 50; i++) reg.trackLLM('risk', { model: 'claude-opus-5-5', inTok: 10, outTok: 5, usd: 0.001 });
  await sleep(250);
  assert.ok(emits.length >= 1 && emits.length <= 3, `got ${emits.length} emits`);
  for (let i = 1; i < emits.length; i++) assert.ok(emits[i].t - emits[i - 1].t >= 90);
  const c = reg.get('risk').cost;
  assert.equal(c.calls, 50);
  assert.equal(c.inTok, 500);
  assert.equal(c.outTok, 250);
  assert.equal(c.usd, 0.05);
  assert.equal(c.lastModel, 'claude-opus-5-5');
});

test('signals and observations are validated, clamped and capped at 100', () => {
  const reg = new AgentRegistry();
  reg.define({ id: 'A04', key: 'technical', name: 'Technical' });
  assert.throws(() => reg.signal('technical', { asset: 'BTC', dir: 'up', confidence: 0.5 }), /dir/);
  assert.throws(() => reg.signal('technical', { dir: 'long', confidence: 0.5 }), /asset/);
  assert.throws(() => reg.observe('technical', { summary: 'x' }), /observed/);
  for (let i = 0; i < 120; i++) reg.signal('technical', { asset: 'BTC', dir: 'short', confidence: 1.7, horizon: '4h', summary: `s${i}`, evidence: ['4h close below 55170'], invalidation: { price: 56498.2, rule: '4h close above 56498.2' } });
  const v = reg.get('technical');
  assert.equal(v.signals.length, 100);
  assert.equal(v.signals[99].summary, 's119');
  assert.equal(v.signals[0].confidence, 1);
  assert.deepEqual(v.signals[0].invalidation, { price: 56498.2, rule: '4h close above 56498.2' });
  assert.equal(reg.list()[0].signals.length, 10);
  assert.equal(reg.list()[0].signalCount, 100);
  const o = reg.observe('technical', { asset: 'kPEPE', summary: 'kPEPE 4h broke 0.00329075', observed: true });
  assert.equal(o.observed, true);
});

test('timed-out work is reported but keeps the agent busy until it settles', async () => {
  const reg = new AgentRegistry();
  reg.define({ id: 'A08', key: 'research', name: 'Research' });
  let aborted = false;
  const p = reg.task('research', 'slow', async (ctx) => { ctx.signal.addEventListener('abort', () => { aborted = true; }); await sleep(150); return 'late'; }, { timeoutMs: 40 });
  const res = await p;
  assert.equal(res.ok, false);
  assert.match(res.error, /timed out/);
  assert.equal(aborted, true, 'ctx.signal is aborted on timeout');
  const mid = reg.get('research');
  assert.equal(mid.status, 'running');
  assert.equal(mid.task, 'slow');
  assert.equal(mid.taskInfo.overdue, true);
  const blocked = await reg.task('research', 'other', async () => 'x');
  assert.equal(blocked.skipped, true);
  await sleep(150);
  // AG-07: this work ignored the abort and completed, so the agent is slow, not in error.
  const after = reg.get('research');
  assert.equal(after.status, 'idle');
  assert.equal(after.task, null);
  const ok = await reg.task('research', 'other', async () => 'x');
  assert.equal(ok.ok, true);
});

test('disabled agents show the reason and run nothing', async () => {
  const reg = new AgentRegistry();
  let runs = 0;
  reg.define({ id: 'A09', key: 'orchestrator', name: 'Orchestrator', llm: true, freqMs: 60000, run: async () => { runs++; return 'x'; } });
  reg.setDisabled('orchestrator', 'No Claude API key set');
  const v = reg.get('orchestrator');
  assert.equal(v.status, 'disabled');
  assert.equal(v.disabledReason, 'No Claude API key set');
  const r = await reg.runNow('orchestrator');
  assert.equal(r.skipped, true);
  assert.match(r.reason, /No Claude API key/);
  assert.equal(runs, 0);
  reg.setDisabled('orchestrator', null);
  assert.equal(reg.get('orchestrator').status, 'idle');
});

test('the list() view is what the renderer consumes: string task, numeric start, counts, trimmed payload', async () => {
  const reg = new AgentRegistry({ throttleMs: 0 });
  reg.define({ id: 'A01', key: 'market', name: 'Market' });
  let seen = null;
  reg.on('update', (list) => { if (list[0].status === 'running') seen = list[0]; });
  const d = deferred();
  const p = reg.task('market', 'scan universe', async () => { await d.p; return 'ok'; });
  await sleep(10);
  assert.ok(seen, 'an update was pushed while running');
  // renderer/ui/execpanel.js renders `▶ ${r.task}`; renderer/views/agents.js reads the start time from an object.
  assert.equal(`▶ ${seen.task}`, '▶ scan universe');
  assert.equal(typeof seen.taskInfo.startedAt, 'number');
  d.resolve(); await p;
  for (let i = 0; i < 9; i++) await reg.task('market', 'poll', async () => { throw new Error(`HTTP 503 #${i}`); });
  const v = reg.list()[0];
  assert.equal(v.errors.length, 5);
  assert.equal(v.errorCount, 9, 'errorCount is the real count; errors is the newest few');
  // Evidence is trimmed in list() (6 x 200 chars) and kept whole in get().
  const ev = Array.from({ length: 12 }, (_, i) => `${i} ${'x'.repeat(290)}`);
  for (let i = 0; i < 100; i++) reg.signal('market', { asset: 'BTC', dir: 'long', confidence: 0.6, summary: 's'.repeat(400), evidence: ev });
  const lite = reg.list()[0].signals;
  assert.equal(lite.length, 10);
  assert.ok(lite.every((s) => s.evidence.length === 6 && s.evidence.every((e) => e.length <= 200)));
  assert.equal(reg.get('market').signals[0].evidence.length, 12);
  const bytes = JSON.stringify(Array.from({ length: 9 }, () => reg.list()[0])).length;
  assert.ok(bytes < 200000, `worst-case update payload for nine full agents is ${bytes} bytes`);
});

test('a throwing listener never wedges an agent or stops its schedule', async () => {
  const logs = [];
  const reg = new AgentRegistry({ log: (level, msg) => logs.push(`${level}: ${msg}`), throttleMs: 0 });
  let runs = 0;
  reg.define({ id: 'A02', key: 'news', name: 'News', freqMs: 1000, minFreqMs: 1, startDelayMs: 0, run: async () => { runs++; return 'ok'; } });
  reg.define({ id: 'A03', key: 'quant', name: 'Quant' });
  let throwOn = 'start';
  const boom = (ev) => { if (ev.kind === throwOn) throw new Error('Object has been destroyed'); };
  reg.on('activity', boom);
  reg.on('update', () => { throw new Error('push to closed window'); });
  reg.on('signal', () => { throw new Error('closed port'); });

  // Throw on 'start': the work still runs and the agent returns to idle.
  const r1 = await reg.task('quant', 'cycle', async (ctx) => { ctx.emitSignal({ asset: 'BTC', dir: 'long', confidence: 0.5 }); return 'done'; });
  assert.equal(r1.ok, true);
  assert.equal(reg.get('quant').status, 'idle');
  assert.equal((await reg.task('quant', 'cycle', async () => 'again')).ok, true, 'not stuck as busy');

  // Throw on 'end' of scheduled runs: the agent keeps being rescheduled.
  throwOn = 'end';
  reg.setFreq('news', 1); // clamped to minFreqMs 1 ms
  reg.start();
  await sleep(120);
  reg.stop();
  assert.ok(runs >= 3, `scheduled runs continued: ${runs}`);
  assert.equal(reg.get('news').status, 'idle');
  assert.ok(logs.some((l) => /'activity' listener failed: Object has been destroyed/.test(l)));
  assert.ok(logs.some((l) => /'signal' listener failed/.test(l)));
  assert.ok(logs.some((l) => /update listener failed/.test(l)));

  // An unknown agent resolves (skipped) instead of throwing.
  const r2 = await reg.task('nope', 'x', async () => 1);
  assert.deepEqual(r2, { ok: false, skipped: true, reason: 'unknown agent nope' });
});

test('frequencies and timeouts never overflow the 32-bit timer', async () => {
  const store = memStore();
  store.data.agents = { market: { paused: false, freqMs: 3e9 } }; // e.g. written by an older build
  const reg = new AgentRegistry({ store });
  reg.define({ id: 'A01', key: 'market', name: 'Market', freqMs: 60000, run: async () => 'ok' });
  assert.equal(reg.get('market').freqMs, 7 * 86400e3, 'a persisted value is clamped to 7 days');
  assert.throws(() => reg.setFreq('market', 3e9), /at most 7 days/);
  reg.define({ id: 'A08', key: 'research', name: 'Research', timeoutMs: 30 * 86400e3 });
  const r = await reg.task('research', 'long job', async () => { await sleep(30); return 'finished'; });
  assert.equal(r.ok, true, 'a 30-day timeout is clamped, not turned into a 1 ms timeout');
  const r2 = await reg.task('research', 'long job', async () => { await sleep(30); return 'finished'; }, { timeoutMs: 1e12 });
  assert.equal(r2.ok, true);
});

test('setDisabled(null) is a no-op unless disabled, and keeps a real error state', async () => {
  const reg = new AgentRegistry();
  reg.define({ id: 'A09', key: 'orchestrator', name: 'Orchestrator', llm: true, freqMs: 60000, startDelayMs: 60000, run: async () => { throw new Error('Claude 500'); } });
  reg.start();
  await reg.runNow('orchestrator');
  const before = reg.get('orchestrator');
  assert.equal(before.status, 'error');
  reg.setDisabled('orchestrator', null);
  const same = reg.get('orchestrator');
  assert.equal(same.status, 'error', 'error state is kept');
  assert.equal(same.nextRunAt, before.nextRunAt, 'no run pulled forward');
  reg.setDisabled('orchestrator', 'Daily Claude spend cap reached ($20.10/$20)');
  assert.equal(reg.get('orchestrator').status, 'disabled');
  reg.setDisabled('orchestrator', null);
  assert.equal(reg.get('orchestrator').status, 'error', 'the failed last run still shows after re-enabling');
  reg.stop();
});

test('only user-changed frequencies are persisted', () => {
  const store = memStore();
  const a = new AgentRegistry({ store });
  a.define({ id: 'A01', key: 'market', name: 'Market', freqMs: 60000, run: async () => 'ok' });
  a.define({ id: 'A02', key: 'news', name: 'News', freqMs: 120000, run: async () => 'ok' });
  a.pause('news');
  assert.equal(store.data.agents.market.freqMs, undefined, 'default frequency is not frozen into settings');
  a.setFreq('market', 30000);
  assert.equal(store.data.agents.market.freqMs, 30000);
  const b = new AgentRegistry({ store });
  b.define({ id: 'A01', key: 'market', name: 'Market', freqMs: 60000, run: async () => 'ok' });
  b.define({ id: 'A02', key: 'news', name: 'News', freqMs: 15000, run: async () => 'ok' }); // default changed in code
  assert.equal(b.get('market').freqMs, 30000);
  assert.equal(b.get('news').freqMs, 15000, 'a new code default applies');
  assert.equal(b.get('news').status, 'paused');
});

// ResearchScheduler: queue, deferral, memory/journal writes, proposals, persistence, and the real worker thread.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ResearchScheduler, KINDS } = require('../engine/research');
const bt = require('../engine/backtest');

const H = 3600e3;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'axon-sched-'));
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('timed out waiting'); await tick(5); } }

// A runner that records calls and answers from a table (stands in for the worker thread).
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
  const mem = [], aud = [], logs = [];
  const s = new ResearchScheduler({
    dir: o.dir || tmp(), runner: o.runner || fakeRunner(), startDelayMs: 0, deferRetryMs: 10, tickMs: 3600e3, autoSchedule: false,
    memory: { add: (r) => { mem.push(r); return { id: 'm' + mem.length, ...r }; }, ...(o.memory || {}) },
    audit: { write: (t, d) => aud.push({ type: t, ...d }) },
    log: (l, m) => logs.push([l, m]),
    ...o.opts,
  });
  return { s, mem, aud, logs };
}

test('a job runs, writes memory (verified research) and the journal, and stores its full result', async () => {
  const runner = fakeRunner({ 'rolling-backtest': { summary: '90d: composite -3.2%', manifest, windows: [] } });
  const { s, mem, aud } = make({ runner });
  s.start();
  const job = s.enqueue('rolling-backtest', { windows: [90] });
  assert.equal(job.status, 'queued');
  const res = await s.wait(job.id);
  assert.equal(res.summary, '90d: composite -3.2%');
  assert.equal(res.job.id, job.id);
  const q = s.queue();
  const done = q.find((j) => j.id === job.id);
  assert.equal(done.status, 'done');
  for (const k of ['id', 'kind', 'status', 't', 'startedAt', 'finishedAt', 'ms', 'result', 'error']) assert.ok(k in done, k);
  assert.equal(done.result.dataset.hash, manifest.hash);
  assert.equal(mem.length, 1);
  assert.equal(mem[0].kind, 'research');
  assert.equal(mem[0].verified, true);
  assert.match(mem[0].text, /composite -3\.2%/);
  assert.ok(mem[0].evidence.some((e) => e.includes(manifest.hash.slice(0, 12))));
  assert.ok(aud.some((a) => a.type === 'research' && a.status === 'done' && a.dataset === manifest.hash));
  assert.equal(runner.calls[0].params.windows[0], 90);
  assert.ok(runner.calls[0].params.settings, 'live settings are passed to the job');
  s.stop();
});

test('heavy jobs wait while the brain or an order is busy; light jobs still run', async () => {
  let busy = true;
  const runner = fakeRunner();
  const { s } = make({ runner, opts: { isBusy: () => busy } });
  s.start();
  const heavy = s.enqueue('model-retrain');
  await until(() => s.queue().find((j) => j.id === heavy.id).deferred);
  assert.match(s.queue().find((j) => j.id === heavy.id).deferred, /brain cycle or order/);
  const light = s.enqueue('news-study');
  await s.wait(light.id);
  assert.equal(s.queue().find((j) => j.id === heavy.id).status, 'queued');
  busy = false;
  await s.wait(heavy.id);
  assert.deepEqual(runner.calls.map((c) => c.kind), ['news-study', 'model-retrain']);
  s.stop();
});

test('heavy jobs pause on battery when the setting says so', async () => {
  const settings = { researchPauseOnBattery: true };
  const { s } = make({ opts: { onBattery: () => true, settings: () => settings } });
  s.start();
  const j = s.enqueue('walk-forward', { strategies: [] });
  await until(() => s.queue().find((x) => x.id === j.id).deferred);
  assert.match(s.queue().find((x) => x.id === j.id).deferred, /battery/);
  settings.researchPauseOnBattery = false;
  await s.wait(j.id);
  s.stop();
});

test('one job at a time', async () => {
  const runner = fakeRunner();
  const release = runner.hold();
  const { s } = make({ runner });
  s.start();
  const a = s.enqueue('news-study'), b = s.enqueue('memory-outcomes');
  await until(() => runner.calls.length === 1);
  await tick(30);
  assert.equal(runner.calls.length, 1);
  assert.equal(s.queue().filter((j) => j.status === 'running').length, 1);
  release();
  await Promise.all([s.wait(a.id), s.wait(b.id).catch(() => null)]);
  s.stop();
});

test('evolution: sandbox promotion is emitted, the lead desk change becomes a pending proposal, ledgers advance', async () => {
  const holdTo = Date.UTC(2026, 11, 3);
  const evo = { summary: 'promoted', verdict: 'promoted', promoted: true, genome: { kind: 'adaptive', thr: 0.5 }, seed: 77, rotation: 2, folds: [{}, {}, {}, {}], cumulativeTrials: 85, finalTests: 1,
    holdout: { from: holdTo - 30 * 864e5, to: holdTo, fresh: true, used: true }, checks: [{ name: 'x', pass: true, value: 1, limit: '>0' }], test: { returnPct: 3, spread: {}, trades: 40 }, baseTest: { returnPct: -1 }, deflated: { dsr: 0.97 }, manifest };
  const runner = fakeRunner({ evolution: evo });
  const { s, aud } = make({ runner });
  const sandbox = [], proposals = [], decided = [];
  s.on('sandbox', (e) => sandbox.push(e));
  s.on('proposal', (p) => proposals.push(p));
  s.on('proposal-decided', (p) => decided.push(p));
  s.start();
  const j = s.enqueue('evolution');
  await s.wait(j.id);
  const p = runner.calls[0].params;
  assert.ok(Number.isInteger(p.seed) && p.seed > 0, 'a seed is generated and stored');
  assert.deepEqual(p.holdout, { consumedTo: 0, holdDays: 30, minDays: 14 });
  assert.equal(p.priorTrials, 0);
  assert.equal(s.history(1)[0].params.seed, p.seed, 'the seed is kept with the job for an exact rerun');
  assert.deepEqual(sandbox.map((e) => [e.action, e.id]), [['promote', 'evolved']]);
  assert.equal(proposals.length, 1);
  assert.equal(proposals[0].status, 'pending');
  assert.equal(proposals[0].action.type, 'adopt-genome');
  const L = s.status().ledger.evolution;
  assert.deepEqual([L.consumedTo, L.trials, L.finalTests, L.rotation], [holdTo, 85, 1, 3]);
  // Next run starts from the updated ledger.
  const j2 = s.enqueue('evolution');
  await s.wait(j2.id);
  assert.equal(runner.calls[1].params.holdout.consumedTo, holdTo);
  assert.equal(runner.calls[1].params.priorTrials, 85);
  assert.equal(s.proposals().filter((x) => x.status === 'pending').length, 1, 'duplicate pending proposals are not created');
  // The user's decision.
  const d = s.decide(proposals[0].id, true, 'user');
  assert.equal(d.status, 'approved');
  assert.equal(decided.length, 1);
  assert.throws(() => s.decide(proposals[0].id, false), /already approved/);
  assert.deepEqual(aud.filter((a) => a.type === 'proposal').map((a) => a.status), ['pending', 'approved']);
  s.stop();
});

test('walk-forward failures: sandbox strategies retire, lead strategies become proposals', async () => {
  const v = (id, lead) => ({ id, name: id, lead, verdict: 'fails', returnPct: -4, phaseCount: 4, positivePhases: 0, from: Date.UTC(2026, 10, 1), to: Date.UTC(2026, 11, 1), dailyT: -2.1, trades: 30, maxDD: 6, spread: {} });
  const runner = fakeRunner({ 'walk-forward': { summary: 'x', verdicts: [v('evolved', false), v('composite', true), { id: 'model', verdict: 'holds' }], manifest } });
  const { s } = make({ runner, opts: { getData: () => ({ strategies: [{ id: 'evolved' }, { id: 'composite', lead: true }] }) } });
  const sandbox = [];
  s.on('sandbox', (e) => sandbox.push(e));
  s.start();
  await s.wait(s.enqueue('walk-forward').id);
  assert.equal(runner.calls[0].params.strategies.length, 2);
  assert.deepEqual(sandbox.map((e) => [e.action, e.id]), [['retire', 'evolved']]);
  assert.deepEqual(s.proposals().map((p) => [p.kind, p.target, p.status]), [['retire-lead-strategy', 'composite', 'pending']]);
  s.stop();
});

test('memory outcomes are attached through the memory store', async () => {
  const now = Date.now();
  const records = [
    { id: 'r1', kind: 'decision', asset: 'BTC', t: now - 30 * H, dir: 'long' },
    { id: 'r2', kind: 'research', asset: 'BTC', t: now - 30 * H },
    { id: 'r3', kind: 'observation', asset: 'ETH', t: now - 2 * H },
    { id: 'r4', kind: 'decision', asset: 'ETH', t: now - 40 * H, outcome: { done: true } },
  ];
  const set = [];
  const runner = fakeRunner({ 'memory-outcomes': (p) => ({ summary: 'ok', outcomes: p.records.map((r) => ({ id: r.id, outcome: { returnsPct: { '1h': 0.1 } } })) }) });
  const { s } = make({ runner, memory: { recent: () => records, setOutcome: (id, o) => set.push([id, o]) } });
  s.start();
  await s.wait(s.enqueue('memory-outcomes').id);
  assert.deepEqual(runner.calls[0].params.records.map((r) => r.id), ['r1'], 'only old, unresolved, non-research records');
  assert.deepEqual(set.map((x) => x[0]), ['r1']);
  s.stop();
});

test('lesson audit runs in-process and proposes retiring significantly losing lessons', async () => {
  const lessons = [{ lid: 1, uses: 20, wins: 4, sumR: -6, status: 'testing' }, { lid: 2, uses: 20, wins: 10, sumR: 0.5 }, { lid: 3, uses: 3, wins: 0, sumR: -3 }];
  const runner = fakeRunner();
  const { s } = make({ runner, opts: { getData: () => ({ lessons }) } });
  s.start();
  const r = await s.wait(s.enqueue('lesson-audit').id);
  assert.equal(runner.calls.length, 0, 'no worker needed');
  assert.deepEqual(r.retire, [1]);
  assert.deepEqual(s.proposals().map((p) => [p.kind, p.target]), [['retire-lesson', '1']]);
  s.stop();
});

test('failures are surfaced, logged and retried with backoff', async () => {
  const runner = fakeRunner({ 'news-study': new Error('api.hyperliquid.xyz: HTTP 429') });
  const { s, logs, aud } = make({ runner });
  const errs = [];
  s.on('job-error', (e) => errs.push(e));
  s.start();
  const j = s.enqueue('news-study');
  await assert.rejects(s.wait(j.id), /429/);
  assert.equal(s.history(1)[0].status, 'failed');
  assert.equal(errs.length, 1);
  assert.ok(logs.some(([l, m]) => l === 'error' && /news-study failed/.test(m)));
  assert.ok(aud.some((a) => a.type === 'research' && a.status === 'failed'));
  const due = s.dueAt('news-study');
  assert.ok(due - s.history(1)[0].finishedAt <= 30 * 60e3, 'retried within 30 minutes, not a full cadence later');
  s.stop();
});

test('periodic cadence: due kinds are queued, kinds without inputs wait with a stated reason', async () => {
  let now = Date.UTC(2026, 11, 3, 12);
  const runner = fakeRunner();
  const { s } = make({ runner, opts: { autoSchedule: true, now: () => now, getData: () => ({ recorder: { hours: 30 } }) } });
  s.stopped = false; s.startedAt = now;
  s.tick();
  const kinds = s.queue().filter((j) => j.status !== 'done').map((j) => j.kind).sort();
  assert.deepEqual(kinds, ['evolution', 'model-retrain', 'news-study', 'rolling-backtest']);
  const st = s.status();
  assert.match(st.next.find((n) => n.kind === 'recorded-replay').waiting, /7 days of recorder data \(30 hours/);
  assert.match(st.next.find((n) => n.kind === 'walk-forward').waiting, /no active strategies/);
  await until(() => s.queue().filter((j) => j.status === 'done').length === 4);
  now += H + 1000;
  s.tick();
  assert.deepEqual(s.queue().filter((j) => j.status === 'queued' || j.status === 'running').map((j) => j.kind), ['news-study']);
  s.stop();
});

test('queue, history, proposals and ledgers persist; a job interrupted mid-run is requeued; corrupt state is quarantined', async () => {
  const dir = tmp();
  const runner = fakeRunner();
  const release = runner.hold();
  const a = make({ dir, runner });
  a.s.start();
  const j = a.s.enqueue('rolling-backtest');
  await until(() => runner.calls.length === 1);
  a.s.state.ledger.evolution.trials = 123;
  a.s.stop();
  release();
  const b = make({ dir });
  const q = b.s.queue().find((x) => x.id === j.id);
  assert.equal(q.status, 'queued');
  assert.match(q.note, /interrupted/);
  assert.equal(b.s.status().ledger.evolution.trials, 123);
  b.s.start();
  await b.s.wait(j.id);
  b.s.stop();
  fs.writeFileSync(path.join(dir, 'research', 'state.json'), '{"queue": [tru');
  const c = make({ dir });
  assert.ok(c.logs.some(([l, m]) => l === 'error' && /corrupt/.test(m)));
  assert.ok(fs.readdirSync(path.join(dir, 'research')).some((f) => f.startsWith('state.json.corrupt-')));
  assert.equal(c.s.queue().length, 0);
});

test('pause holds scheduled jobs with a stated reason; jobs the user starts still run; resume releases the rest', async () => {
  const runner = fakeRunner();
  const { s } = make({ runner });
  s.start();
  s.pause();
  const j = s.enqueue('news-study', {}, { reason: 'scheduled' });
  await tick(40);
  assert.equal(runner.calls.length, 0);
  assert.match(s.queue().find((x) => x.id === j.id).deferred, /paused/);
  // A manual backtest is not silently stuck behind the pause.
  const m = s.enqueue('backtest', { days: 30 });
  await s.wait(m.id);
  assert.deepEqual(runner.calls.map((c) => c.kind), ['backtest']);
  assert.equal(s.queue().find((x) => x.id === j.id).status, 'queued');
  s.resume();
  await s.wait(j.id);
  assert.equal(s.history(1)[0].deferred, null);
  s.stop();
});

test('wait(): skipped jobs resolve the same way before and after they finish; unknown ids reject; stop rejects pending waiters', async () => {
  const runner = fakeRunner({ 'news-study': { skipped: true, reason: 'nothing to do', summary: 'skip' } });
  const release = runner.hold();
  const { s } = make({ runner });
  s.start();
  const j = s.enqueue('news-study');
  const during = s.wait(j.id);
  await until(() => runner.calls.length === 1);
  release();
  const a = await during;
  const b = await s.wait(j.id);
  assert.equal(a.skipped, true);
  assert.equal(b.skipped, true);
  assert.equal(s.history(1)[0].status, 'skipped');
  await assert.rejects(s.wait('backtest-nope-000000'), /not found/);
  // stop() settles waiters instead of leaving an IPC call hanging.
  const hold = runner.hold();
  const k = s.enqueue('model-retrain');
  const pending = s.wait(k.id);
  await until(() => runner.calls.length === 2);
  s.stop();
  await assert.rejects(pending, /research stopped/);
  hold();
});

test('a throwing isBusy() defers heavy work (logged once), a throwing settings getter is logged', async () => {
  const runner = fakeRunner();
  let broken = true;
  const { s, logs } = make({ runner, opts: { isBusy: () => { if (broken) throw new Error('brain state unavailable'); return false; }, settings: () => { throw new Error('settings store closed'); } } });
  s.start();
  const j = s.enqueue('rolling-backtest');
  await until(() => s.queue().find((x) => x.id === j.id).deferred);
  assert.match(s.queue().find((x) => x.id === j.id).deferred, /isBusy failed: brain state unavailable/);
  await tick(60);
  assert.equal(runner.calls.length, 0, 'heavy work waits while busy state is unknown');
  assert.equal(logs.filter(([, m]) => /isBusy\(\) threw/.test(m)).length, 1, 'logged once, not on every pump');
  broken = false;
  await s.wait(j.id);
  assert.ok(logs.some(([l, m]) => l === 'error' && /settings getter failed/.test(m)));
  s.stop();
});

test('snapshot pins keep the datasets of evolution, model and proposal jobs beyond the most recent few', async () => {
  const dir = tmp();
  bt.setDir(dir);
  const ds = path.join(dir, 'research', 'datasets');
  const mk = (i) => { const h = String(i).padStart(2, '0').repeat(32); fs.writeFileSync(path.join(ds, `${h}.json.gz`), 'x'); const t = new Date(Date.now() - (100 - i) * 60e3); fs.utimesSync(path.join(ds, `${h}.json.gz`), t, t); return h; };
  const hashes = Array.from({ length: 10 }, (_, i) => mk(i));
  const evoSnap = hashes[0];   // the oldest file: without a pin it would be pruned
  const runner = fakeRunner({ evolution: { summary: 'e', verdict: 'v', promoted: false, manifest: { ...manifest, snapshot: evoSnap }, folds: [] }, 'rolling-backtest': { summary: 'r', manifest: { ...manifest, snapshot: hashes[1] }, windows: [] } });
  const { s } = make({ dir, runner });
  s.start();
  await s.wait(s.enqueue('evolution').id);
  await s.wait(s.enqueue('rolling-backtest').id);
  const pins = JSON.parse(fs.readFileSync(path.join(ds, 'pins.json'), 'utf8')).pins;
  assert.deepEqual(pins.map((p) => [p.hash, p.kind]), [[evoSnap, 'evolution']], 'rolling backtests are not pinned');
  bt.pruneSnapshots(ds);
  const left = fs.readdirSync(ds).filter((f) => f.endsWith('.json.gz')).map((f) => f.slice(0, 64));
  assert.ok(left.includes(evoSnap), 'the pinned evolution snapshot survives');
  assert.ok(!left.includes(hashes[1]), 'an old unpinned snapshot is pruned');
  assert.equal(left.length, bt.SNAPSHOT_KEEP + 1);
  assert.match(s.status().snapshotRetention, /14 days/);
  // A rerun whose snapshot is gone says so up front instead of failing later in the worker.
  const rb = s.history(1)[0];
  assert.throws(() => s.rerun(rb.id), /no longer stored/);
  s.stop();
});

test('every periodic kind has a cadence', () => {
  for (const k of ['rolling-backtest', 'walk-forward', 'model-retrain', 'evolution', 'news-study', 'lesson-audit', 'memory-outcomes', 'recorded-replay']) assert.ok(KINDS[k] && KINDS[k].every > 0, k);
  assert.equal(KINDS['rolling-backtest'].every, 2 * H);
  assert.equal(KINDS['walk-forward'].every, 6 * H);
  assert.equal(KINDS.evolution.nightly, true);
});

// ---------------------------------------------------------------- real worker thread
test('jobs run in a worker thread on a stored dataset snapshot (exact rerun path)', async () => {
  const dir = tmp();
  bt.setDir(dir);
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'research-hl-sample.json'), 'utf8'));
  const hash = bt.saveSnapshot(raw);
  const expected = bt.buildDataset(raw).manifest.hash;
  const mem = [];
  const s = new ResearchScheduler({ dir, startDelayMs: 0, autoSchedule: false, memory: { add: (r) => mem.push(r) }, audit: { write() {} }, settings: { limitTimeoutMin: 20, entryMode: 'limit' } });
  const progress = [];
  s.on('progress', (p) => progress.push(p.msg));
  s.start();
  try {
    const j = s.enqueue('backtest', { snapshot: hash, profiles: ['composite', 'momentum'] });
    const r = await s.wait(j.id);
    assert.equal(r.manifest.hash, expected);
    assert.equal(r.manifest.snapshot, hash, 'a result computed on a snapshot names it');
    assert.match(r.fingerprint, /^[0-9a-f]{32}$/);
    assert.equal(r.results.length, 2);
    for (const x of r.results) assert.equal(x.phaseCount, 4);
    assert.equal(r.limitTimeoutMin, 20);
    assert.ok(r.http, 'worker reports its HTTP stats');
    const m = await s.wait(s.enqueue('model-retrain', { snapshot: hash, trainDays: 6, testDays: 3, minTrain: 150, permutations: 50 }).id);
    assert.ok(m.seed > 0);
    for (const ph of m.sims.model.phases) assert.equal(ph.coverage.predCoverage, 1);
    assert.equal(m.gate.checks.length, 7);
    assert.equal(m.gate.checks[6].name, 'dataset complete');
    assert.equal(typeof m.validation.majorityAccuracy, 'number');
    assert.equal(mem.length, 2);
    // Rerun reproduces the same numbers from the same snapshot and seed.
    const again = await s.wait(s.rerun(j.id).id);
    assert.deepEqual(again.results.map((x) => x.returnPct), r.results.map((x) => x.returnPct));
    assert.equal(again.fingerprint, r.fingerprint);
    assert.equal(again.reproduced, true);
    assert.match(again.summary, /reproduced exactly/);
    // The model run reproduces too (same snapshot and stored seed), and the rerun changes nothing.
    const sandbox = [];
    s.on('sandbox', (e) => sandbox.push(e));
    s.on('model', (e) => sandbox.push(e));
    const m2 = await s.wait(s.rerun(m.job.id).id);
    assert.equal(m2.seed, m.seed);
    assert.equal(m2.fingerprint, m.fingerprint);
    assert.equal(m2.reproduced, true);
    assert.deepEqual(sandbox, [], 'a reproduction never promotes, retires or swaps a model');
    // A damaged snapshot is refused, never silently rerun on other data.
    const f = path.join(dir, 'research', 'datasets', `${hash}.json.gz`);
    const zlib = require('zlib');
    const bad = JSON.parse(zlib.gunzipSync(fs.readFileSync(f)).toString());
    bad.coins.BTC.h1[5][4] *= 1.01;
    fs.writeFileSync(f, zlib.gzipSync(JSON.stringify(bad)));
    await assert.rejects(s.wait(s.rerun(j.id).id), /integrity check/);
  } finally { s.stop(); }
});

test('reruns reproduce, never act, and cannot reopen a used holdout', async () => {
  const holdTo = Date.UTC(2026, 11, 3);
  const evo = { summary: 'promoted', verdict: 'promoted', promoted: true, fingerprint: 'f'.repeat(32), genome: { kind: 'adaptive', thr: 0.5 }, seed: 77, rotation: 0, folds: [{}, {}, {}, {}], cumulativeTrials: 85, finalTests: 1,
    holdout: { from: holdTo - 30 * 864e5, to: holdTo, fresh: true, used: true }, checks: [], test: { returnPct: 3, spread: {}, trades: 40 }, baseTest: { returnPct: -1 }, deflated: { dsr: 0.97 }, manifest };
  const runner = fakeRunner({ evolution: (p) => ({ ...evo, seed: p.seed }), 'news-study': { summary: 'n' } });
  const settings = { riskPct: 1 };
  const dir = tmp();
  // The (fake) result names a stored snapshot; rerun() checks it is still on disk.
  fs.mkdirSync(path.join(dir, 'research', 'datasets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'research', 'datasets', `${manifest.snapshot}.json.gz`), 'x');
  const { s, aud } = make({ dir, runner, opts: { settings: () => settings } });
  const sandbox = [], proposals = [];
  s.on('sandbox', (e) => sandbox.push(e));
  s.on('proposal', (p) => proposals.push(p));
  s.start();
  const j = s.enqueue('evolution', { holdout: { consumedTo: 0, holdDays: 30 } });
  await s.wait(j.id);
  assert.equal(sandbox.length, 1);
  assert.equal(proposals.length, 1);
  // A caller cannot reopen a consumed holdout window through params.
  await s.wait(s.enqueue('evolution', { holdout: { consumedTo: 0, holdDays: 500 } }).id);
  assert.equal(runner.calls[1].params.holdout.consumedTo, holdTo);
  assert.equal(runner.calls[1].params.holdout.holdDays, 90, 'holdout length is clamped');
  // Rerun of the first job: original seed, settings, ledger counts and holdout; no action.
  settings.riskPct = 3;
  const before = { sandbox: sandbox.length, proposals: s.proposals().length, ledger: JSON.stringify(s.status().ledger), lastRun: s.state.lastRun.evolution };
  const rr = s.rerun(j.id);
  const res = await s.wait(rr.id);
  const p = runner.calls[2].params;
  assert.equal(p.reproductionOf, j.id);
  assert.equal(p.seed, runner.calls[0].params.seed);
  assert.equal(p.priorTrials, 0);
  assert.equal(p.holdout.consumedTo, 0);
  assert.equal(p.settings.riskPct, 1, 'the original settings, not the current ones');
  assert.equal(p.snapshot, manifest.snapshot);
  assert.equal(res.reproduced, true);
  assert.equal(sandbox.length, before.sandbox);
  assert.equal(s.proposals().length, before.proposals);
  assert.equal(JSON.stringify(s.status().ledger), before.ledger);
  assert.equal(s.state.lastRun.evolution, before.lastRun);
  assert.ok(aud.some((a) => a.type === 'research' && a.reproductionOf === j.id && a.reproduced === true));
  // Jobs on live state, and jobs whose dataset was not stored, cannot be rerun exactly.
  const n = s.enqueue('news-study');
  await s.wait(n.id);
  assert.throws(() => s.rerun(n.id), /cannot be rerun exactly/);
  s.stop();
});

// ---------------------------------------------------------------- A08 in the agent registry
test('A08 paused in the registry holds scheduled jobs; a manual job still runs and is tracked', async () => {
  const { AgentRegistry } = require('../engine/agents/registry');
  const reg = new AgentRegistry({ throttleMs: 0 });
  reg.define({ id: 'A08', key: 'research', name: 'Strategy Research' });
  reg.pause('research');
  const runner = fakeRunner({ 'news-study': { summary: 'news ok' }, 'rolling-backtest': { summary: 'bt ok', manifest } });
  const { s } = make({ runner, opts: { registry: reg } });
  s.start();
  const sched = s.enqueue('news-study', {}, { reason: 'scheduled' });
  await until(() => s.queue().find((j) => j.id === sched.id).deferred);
  assert.match(s.queue().find((j) => j.id === sched.id).deferred, /paused/);
  assert.equal(runner.calls.length, 0, 'nothing ran while A08 is paused');
  // A manual job wins the queue (lower priority number) and runs despite the pause.
  const manual = s.enqueue('backtest', {});
  await s.wait(manual.id);
  assert.equal(reg.get('research').lastTask.name, 'backtest');
  assert.equal(reg.get('research').lastTask.ok, true);
  reg.resume('research');
  await s.wait(sched.id);
  assert.equal(reg.get('research').lastTask.summary, 'news ok');
  s.stop();
});

test('a registry timeout never turns an unfinished job into a result', async () => {
  const { AgentRegistry } = require('../engine/agents/registry');
  const reg = new AgentRegistry({ throttleMs: 0 });
  reg.define({ id: 'A08', key: 'research', name: 'Strategy Research' });
  const runner = fakeRunner({ 'news-study': { summary: 'finished late' } });
  const release = runner.hold();
  const { s } = make({ runner, opts: { registry: reg } });
  const saved = KINDS['news-study'].timeoutMs;
  KINDS['news-study'].timeoutMs = -59990;            // registry timeout = timeoutMs + 60 s = 10 ms
  try {
    s.start();
    const j = s.enqueue('news-study');
    await until(() => reg.get('research').lastTask && reg.get('research').lastTask.ok === false);
    assert.equal(s.queue().find((x) => x.id === j.id).status, 'running', 'the job is still running');
    release();
    const r = await s.wait(j.id);
    assert.equal(r.summary, 'finished late');
  } finally { KINDS['news-study'].timeoutMs = saved; s.stop(); }
});

test('memory outcomes are flat, survive Memory.setOutcome, and unpriceable records stop being retried', async () => {
  const { Memory } = require('../engine/memory');
  const worker = require('../engine/research-worker');
  const dir = tmp();
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'research-hl-sample.json'), 'utf8'));
  const btc = raw.coins.BTC.h1;
  bt.setInfo(async (body) => {
    if (body.type !== 'candleSnapshot') throw new Error('unexpected');
    if (body.req.coin !== 'BTC') { const { HttpError } = require('../engine/net/http'); throw new HttpError('api.hyperliquid.xyz: HTTP 500', { status: 500 }); }
    return btc.filter((r) => r[0] >= body.req.startTime && r[0] <= body.req.endTime).map((r) => ({ t: r[0], o: String(r[1]), h: String(r[2]), l: String(r[3]), c: String(r[4]), v: String(r[5]), n: r[6] }));
  });
  try {
    const now = raw.end + 30 * 60e3;
    const t0 = raw.end - 48 * H + 10 * 60e3;
    const mem = new Memory(dir, { now: () => now });
    const a = mem.add({ kind: 'decision', source: 'test', agent: 'A09', asset: 'BTC', text: 'long BTC', conditions: { dir: 'long' }, verified: false, t: t0 });
    const b = mem.add({ kind: 'observation', source: 'test', agent: 'A01', asset: 'NOPE', text: 'x', verified: true, t: t0 });
    worker.setClockOffset(now - Date.now());
    const runner = { state: 'idle', stop() {}, async run(id, kind, params) { return worker.runJob(kind, { ...params, dir }, { dir }); } };
    const { s } = make({ dir, runner, opts: { now: () => now } });
    s.memory = mem;
    s.start();
    for (let i = 0; i < 4; i++) await s.wait(s.enqueue('memory-outcomes').id).catch(() => null);
    const rec = mem.get(a.id);
    assert.ok(rec.outcome, 'outcome attached');
    for (const k of ['ret1hPct', 'ret4hPct', 'ret24hPct', 'px0', 'px0At']) assert.equal(typeof rec.outcome[k], 'number', k);
    assert.equal(rec.outcome.dir, 'long');
    assert.equal(typeof rec.outcome.hit24h, 'boolean');
    const i0 = btc.findIndex((r) => r[0] + H > t0) - 1;
    assert.equal(rec.outcome.px0, btc[i0][4], 'priced from the last bar closed before the record');
    assert.ok(Math.abs(rec.outcome.ret24hPct - +((btc[i0 + 24][4] / btc[i0][4] - 1) * 100).toFixed(4)) < 1e-9);
    assert.equal(mem.get(b.id).outcome, undefined);
    assert.equal(s.state.outcomeTries[b.id], 3, 'gave up on the unpriceable record after 3 tries');
    assert.equal(s.history(1)[0].status, 'skipped', 'nothing left to price');
    s.stop();
  } finally { bt.setInfo(null); worker.setClockOffset(0); }
});

test('walk-forward on a dataset with coverage gaps never retires or confirms a strategy (H8)', async () => {
  const worker = require('../engine/research-worker');
  const dir = tmp();
  bt.setDir(dir);
  const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'research-hl-sample.json'), 'utf8'));
  const since = raw.from + 2 * 864e5;
  const strategies = [{ id: 'mr', name: 'Mean reversion', kind: 'rule', profile: 'meanrev', since }, { id: 'mo', name: 'Momentum', kind: 'rule', profile: 'momentum', since }];
  const full = await worker.runJob('walk-forward', { snapshot: bt.saveSnapshot(raw), strategies, sim: { everyH: 4 } }, { dir });
  assert.equal(full.manifest.complete, true);
  raw.coins.SOL.funding = raw.coins.SOL.funding.filter((f) => f[0] < raw.from + 5 * 864e5);
  const gap = await worker.runJob('walk-forward', { snapshot: bt.saveSnapshot(raw), strategies, sim: { everyH: 4 } }, { dir });
  assert.equal(gap.manifest.complete, false);
  for (const v of gap.verdicts) {
    assert.equal(v.verdict, 'inconclusive');
    const before = full.verdicts.find((x) => x.id === v.id).verdict;
    if (before !== 'inconclusive') assert.match(v.note, /coverage gaps/);
  }
});

// ---------------------------------------------------------------- worker lifecycle
// A stub worker (written to a temp folder): kinds 'hang' and 'backtest' never answer, anything else answers at once.
function stubWorker() {
  const file = path.join(tmp(), 'stub-worker.js');
  fs.writeFileSync(file, `const { parentPort } = require('worker_threads');
parentPort.postMessage({ type: 'ready' });
parentPort.on('message', (m) => {
  if (!m || m.type !== 'run') return;
  if (m.kind === 'hang' || m.kind === 'backtest') return;
  setTimeout(() => parentPort.postMessage({ type: 'done', id: m.id, result: { summary: 'ok ' + m.kind, manifest: null } }), 2);
});`);
  return file;
}

test('a timed-out worker exiting late never fails the job that started on its replacement', async () => {
  const { WorkerRunner } = require('../engine/research');
  const runner = new WorkerRunner({ dir: tmp(), workerPath: stubWorker() });
  try {
    for (let i = 0; i < 6; i++) {
      await assert.rejects(runner.run(`h${i}`, 'hang', {}, () => {}, 150), (e) => e.code === 'TIMEOUT');
      // The next job starts at once, before the terminated worker's 'exit' event arrives.
      const r = await runner.run(`ok${i}`, 'model-retrain', {}, () => {}, 5000);
      assert.equal(r.summary, 'ok model-retrain');
    }
  } finally { runner.stop(); }
});

test('scheduler: a job queued behind a timed-out heavy job runs to completion', async () => {
  const saved = KINDS.backtest.timeoutMs;
  KINDS.backtest.timeoutMs = 150;
  const s = new ResearchScheduler({ dir: tmp(), workerPath: stubWorker(), startDelayMs: 0, deferRetryMs: 10, autoSchedule: false, log: () => {} });
  try {
    s.start();
    for (let i = 0; i < 4; i++) {
      const a = s.enqueue('backtest');
      const b = s.enqueue('model-retrain');      // queued behind it; starts right after the timeout
      await assert.rejects(s.wait(a.id), /timed out/);
      const r = await s.wait(b.id);
      assert.equal(r.summary, 'ok model-retrain');
      assert.equal(s.history(1)[0].status, 'done');
    }
  } finally { KINDS.backtest.timeoutMs = saved; s.stop(); }
});

test('evolution holdout: the requested length is never below the required minimum; params cannot redirect the data folder', async () => {
  const runner = fakeRunner({ evolution: { summary: 'x', verdict: 'x', promoted: false, folds: [] } });
  const { s } = make({ runner });
  s.start();
  await s.wait(s.enqueue('evolution', { holdout: { holdDays: 14, minDays: 30 }, dir: 'C:/elsewhere' }).id);
  assert.deepEqual(runner.calls[0].params.holdout, { consumedTo: 0, holdDays: 30, minDays: 30 });
  assert.equal(runner.calls[0].params.dir, undefined);
  s.stop();
});

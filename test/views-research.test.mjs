// RESEARCH view helpers (renderer/views/research.js) on results the real research engine computes from
// recorded Hyperliquid data (test/fixtures/research-hl-sample.json): backtest phase dispersion, the
// dataset manifest and the evolution multiple-testing summary.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { btRow, manifestCoverage, multipleTesting, backtestViews, latestJob, researchJobs, isFullResult, memoryQuery } from '../renderer/views/research.js';

const require = createRequire(import.meta.url);
const bt = require('../engine/backtest.js');
const evolve = require('../engine/evolve.js');
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const RAW = JSON.parse(fs.readFileSync(path.join(dir, 'research-hl-sample.json'), 'utf8'));
const data = () => bt.buildDataset(JSON.parse(JSON.stringify(RAW)));
const DAY = 864e5;

let RESULT;
test.before(async () => { RESULT = await bt.run({ data: data(), profiles: ['composite', 'momentum'], everyH: 4, entry: 'limit' }); });

test('backtest rows report the mean across clock phases with the real spread', () => {
  const rows = RESULT.results.map(btRow);
  assert.equal(rows.length, 2);
  for (const [i, r] of rows.entries()) {
    const x = RESULT.results[i];
    assert.equal(r.legacy, false);
    assert.equal(r.nPhases, 4);
    assert.equal(r.returnPct, x.returnPct);
    assert.equal(r.min, x.spread.returnPct.min); assert.equal(r.max, x.spread.returnPct.max); assert.equal(r.sd, x.spread.returnPct.sd);
    const phaseMean = x.phases.reduce((a, p) => a + p.returnPct, 0) / x.phases.length;
    assert.ok(Math.abs(r.returnPct - phaseMean) < 1e-9, 'headline equals the mean of the phases');
    assert.equal(r.signFlips, r.min < 0 && r.max > 0);
    assert.ok(Array.isArray(r.curve) && r.curve.length > 1);
  }
  const legacy = btRow({ name: 'old single run', returnPct: 3.1, trades: 10 });
  assert.equal(legacy.legacy, true);
  assert.equal(legacy.nPhases, 0);
});

test('dataset manifest coverage lists every coin and keeps the engine complete flag and warnings', () => {
  const m = manifestCoverage(RESULT.manifest);
  assert.deepEqual(m.rows.map((r) => r.coin).sort(), Object.keys(RESULT.manifest.coins).sort());
  assert.equal(m.complete, RESULT.manifest.complete);
  assert.ok(m.warnings.some((w) => /News excluded/.test(w)), 'missing news is shown, not hidden');
  for (const r of m.rows) { const c = RESULT.manifest.coins[r.coin]; assert.equal(r.bars, c.bars1h); assert.equal(r.missing, c.missing1h); }
  assert.match(m.hash, /^[0-9a-f]{64}$/);
  assert.equal(manifestCoverage(null), null);
});

test('backtest views accept on-demand and rolling-backtest results', () => {
  const one = backtestViews(RESULT);
  assert.equal(one.length, 1);
  assert.equal(one[0].results.length, 2);
  const rolling = backtestViews({ windows: [{ windowDays: 30, days: 30, results: RESULT.results, btcHoldPct: 1 }, { windowDays: 90, days: 60, results: RESULT.results, btcHoldPct: 2 }], manifest: RESULT.manifest, params: RESULT.params });
  assert.deepEqual(rolling.map((v) => v.label), ['30D', '90D']);
  assert.equal(rolling[1].manifest, RESULT.manifest);
  assert.deepEqual(backtestViews(null), []);
});

test('evolution multiple-testing summary carries the engine deflated Sharpe and Bonferroni alpha', async () => {
  const e = await evolve.run({ data: data(), cfg: { everyH: 4, entry: 'limit', limitTimeoutMin: 20 }, seed: 1234, pop: 4, gens: 2, folds: 2, purgeH: 12, minTrades: 1, minHoldoutDays: 3,
    holdout: { from: RAW.end - 4 * DAY, to: RAW.end, fresh: true }, priorTrials: 40, priorFinalTests: 2 });
  const mt = multipleTesting(e);
  assert.equal(mt.cumulativeTrials, e.cumulativeTrials);
  assert.ok(mt.cumulativeTrials > 40, 'earlier trials are counted');
  assert.equal(mt.dsr, e.deflated.dsr);
  if (e.testP != null) { assert.ok(Math.abs(mt.alpha - 0.05 / 3) < 1e-12); assert.equal(mt.passesP, e.testP < e.alpha); }
  const champ = btRow({ ...e.train, name: 'train' });
  assert.equal(champ.returnPct, e.train.returnPct);
  assert.equal(multipleTesting(null), null);
});

test('latest finished job of a kind is picked from the scheduler queue', () => {
  const r = { queue: [
    { id: 'a', kind: 'model-retrain', status: 'done', finishedAt: 10, result: { summary: 'old' } },
    { id: 'b', kind: 'model-retrain', status: 'done', finishedAt: 20, result: { summary: 'new' } },
    { id: 'c', kind: 'model-retrain', status: 'failed', finishedAt: 30, error: 'x' },
    { id: 'd', kind: 'evolution', status: 'running' }] };
  assert.equal(latestJob(r, 'model-retrain').id, 'b');
  assert.equal(latestJob(r, 'evolution'), null);
  assert.equal(researchJobs([{ id: 1 }]).length, 1);
});

test('the scheduler queue carries compact results; research:result (scheduler.result) carries the full one', async () => {
  const { ResearchScheduler } = require('../engine/research.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-f2-rs-'));
  // Runner stand-in that returns the real backtest result computed above (no network in unit tests).
  const runner = { state: 'idle', run: async () => ({ ...RESULT, summary: 'fixture backtest' }), stop() {} };
  const s = new ResearchScheduler({ dir: tmp, runner, autoSchedule: false, startDelayMs: 0 });
  try {
    s.start();
    const job = s.enqueue('backtest', { days: 30 });
    const full = await s.wait(job.id);
    const q = { queue: s.queue(), status: s.status() };
    const j = latestJob(q, ['rolling-backtest', 'backtest']);
    assert.equal(j.id, job.id);
    assert.equal(isFullResult('backtest', j.result), false, 'queue() holds only the compact record');
    assert.equal(j.result.summary, 'fixture backtest');
    const stored = s.result(job.id);
    assert.equal(isFullResult('backtest', stored), true);
    assert.equal(isFullResult('backtest', full), true);
    assert.equal(backtestViews(stored)[0].results.length, RESULT.results.length);
    assert.equal(stored.manifest.hash, RESULT.manifest.hash);
    assert.equal(isFullResult('model-retrain', { summary: 'x', file: 'y' }), false);
    assert.equal(isFullResult('evolution', { checks: [] }), true);
    assert.equal(isFullResult('news-study', null), false);
  } finally { s.stop(); fs.rmSync(tmp, { recursive: true, force: true }); }
});

// 'verified only' must be applied by the engine: a client-side filter over the unfiltered top k misses
// verified records that rank lower. Records are built from the recorded Hyperliquid ctx (ETH funding).
test('memory search sends verifiedOnly so the engine finds verified records ranked below the top k', () => {
  const { Memory } = require('../engine/memory.js');
  const CTX = JSON.parse(fs.readFileSync(path.join(dir, 'f2-hl-ctx.json'), 'utf8'));
  const i = CTX.universe.findIndex((u) => u.name === 'ETH');
  const apr = (+CTX.ctxs[i].funding * 24 * 365 * 100).toFixed(2);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-f2-mem-'));
  try {
    const m = new Memory(tmp, { flushMs: 0 });
    // Inferred notes repeat the query terms (rank high); verified ones mention them once (rank low).
    for (let k = 0; k < 12; k++) m.add({ kind: 'observation', asset: 'ETH', verified: false, confidence: 0.4, text: `ETH funding flip ETH funding flip possible: funding ${apr}% APR, note ${k}`, t: CTX.capturedAt - k * 60e3 });
    for (let k = 0; k < 3; k++) m.add({ kind: 'observation', asset: 'ETH', verified: true, text: `Recorded Hyperliquid ETH funding ${apr}% APR at ${new Date(CTX.capturedAt).toISOString()}; sign flip check ${k}`, t: CTX.capturedAt - k * 3600e3 });
    const M = { q: 'funding flip ETH', asset: '', kind: '', k: 8, verifiedOnly: true };
    const arg = memoryQuery(M);
    assert.deepEqual(arg, { q: 'funding flip ETH', k: 8, verifiedOnly: true });
    assert.equal('verifiedOnly' in memoryQuery({ ...M, verifiedOnly: false }), false);
    // Old behaviour: top 8 unfiltered, then filter in the view.
    const clientSide = m.search(M.q, { k: 8 }).filter((x) => x.record.verified);
    const engine = m.search(arg.q, { k: arg.k, verifiedOnly: arg.verifiedOnly });
    assert.equal(clientSide.length, 0, 'the unfiltered top 8 are all inferred');
    assert.equal(engine.length, 3);
    assert.ok(engine.every((x) => x.record.verified));
    m.flushSync?.();
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

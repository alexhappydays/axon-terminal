// Evolution: seeded and reproducible, rotating validation, one-shot holdout, multiple-testing correction (EVO-1).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const bt = require('../engine/backtest');
const evolve = require('../engine/evolve');

const DAY = 864e5;
const RAW = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'research-hl-sample.json'), 'utf8'));
const data = () => bt.buildDataset(JSON.parse(JSON.stringify(RAW)));
const cfg = { everyH: 4, entry: 'limit', limitTimeoutMin: 20 };
const holdout = (fresh = true) => ({ from: RAW.end - 4 * DAY, to: RAW.end, fresh });
const opts = (o = {}) => ({ data: data(), cfg, pop: 4, gens: 2, folds: 2, purgeH: 12, minTrades: 1, minHoldoutDays: 3, holdout: holdout(), ...o });

test('same seed and dataset reproduce the run exactly; the seed is stored', async () => {
  const a = await evolve.run(opts({ seed: 1234 }));
  const b = await evolve.run(opts({ seed: 1234 }));
  assert.equal(a.seed, 1234);
  for (const k of ['genome', 'history', 'train', 'validationResult', 'test', 'baseTest', 'checks', 'deflated', 'trials']) assert.deepEqual(b[k], a[k], k);
  assert.equal(a.dataset.hash, data().manifest.hash, 'the dataset hash is stored with the result');
  const c = await evolve.run(opts({ seed: 99 }));
  assert.notDeepEqual(c.genome, a.genome, 'a different seed explores differently');
});

test('validation fold rotates and is purged from training; the holdout is outside the search', async () => {
  const r0 = await evolve.run(opts({ seed: 5, rotation: 0 }));
  const r1 = await evolve.run(opts({ seed: 5, rotation: 1 }));
  assert.notDeepEqual(r0.validation, r1.validation);
  for (const r of [r0, r1]) {
    for (const s of r.trainSegments) {
      assert.ok(s.to <= r.validation.from - 12 * 3600e3 || s.from >= r.validation.to + 12 * 3600e3, 'purge gap around validation');
      assert.ok(s.to <= r.holdout.from, 'training never touches the holdout');
    }
    assert.ok(r.validation.to <= r.holdout.from);
  }
});

test('multiple-testing correction counts every candidate across runs, and every final test', async () => {
  const r = await evolve.run(opts({ seed: 7, priorTrials: 500, priorFinalTests: 3 }));
  assert.equal(r.cumulativeTrials, 500 + r.trials + r.finalists);
  assert.equal(r.deflated.trials, r.cumulativeTrials);
  assert.equal(r.finalTests, 4);
  assert.equal(r.alpha, 0.05 / 4);
  const names = r.checks.map((c) => c.name);
  assert.ok(names.includes('deflated Sharpe of the training fit') && names.includes('holdout Sharpe significant (Bonferroni)'));
  assert.equal(r.promoted, r.checks.every((c) => c.pass));
  assert.ok(r.test && r.baseTest, 'one-shot final test ran on the fresh holdout');
  assert.equal(r.test.phaseCount, 4, 'final test is phase-averaged');
});

test('without an unseen holdout nothing can be promoted and the verdict says so', async () => {
  const r = await evolve.run(opts({ seed: 3, holdout: holdout(false) }));
  assert.equal(r.promoted, false);
  assert.equal(r.test, null);
  assert.match(r.verdict, /No unseen data/);
  assert.doesNotMatch(r.verdict, /never saw/);
  const none = await evolve.run(opts({ seed: 3, holdout: null }));
  assert.equal(none.promoted, false);
  assert.match(none.verdict, /No fresh holdout/);
});

test('a reproduction gives the same numbers but can never promote', async () => {
  const a = await evolve.run(opts({ seed: 1234 }));
  const b = await evolve.run(opts({ seed: 1234, reproductionOf: 'evolution-abc' }));
  for (const k of ['genome', 'train', 'test', 'baseTest', 'checks', 'deflated', 'cumulativeTrials']) assert.deepEqual(b[k], a[k], k);
  assert.equal(b.passedChecks, a.passedChecks);
  assert.equal(b.promoted, false);
  assert.equal(b.reproductionOf, 'evolution-abc');
  assert.match(b.verdict, /^Reproduction of evolution-abc/);
  assert.doesNotMatch(b.verdict, /no earlier run had tested/);
});

test('news weights stay at zero when the dataset has no news history (QUANT-2)', async () => {
  const r = await evolve.run(opts({ seed: 11 }));
  assert.equal(r.genome.trend.news, 0);
  assert.equal(r.genome.chop.news, 0);
  assert.match(r.newsWeights, /fixed at 0/);
});

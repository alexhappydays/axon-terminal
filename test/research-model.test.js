// Model: one decision clock with the simulator (H6), honest validation (QUANT-1), seeded statistics.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const bt = require('../engine/backtest');
const model = require('../engine/model');

const H = 3600e3;
const RAW = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'research-hl-sample.json'), 'utf8'));
const data = () => bt.buildDataset(JSON.parse(JSON.stringify(RAW)));
const WF = { trainDays: 6, testDays: 3, minTrain: 150 };

test('dataset has a row for every coin at every hourly close, labelled only when the horizon has closed', () => {
  const d = data();
  const rows = model.dataset(d);
  const ts = [...new Set(rows.map((r) => r.t))].sort((a, b) => a - b);
  for (let i = 1; i < ts.length; i++) assert.equal(ts[i] - ts[i - 1], H, 'no hour is skipped');
  assert.ok(ts.every((t) => t % H === 0));
  const last = Math.max(...ts);
  for (const r of rows) {
    if (r.t + model.HORIZON * H > d.end) assert.equal(r.fwd, null, 'label would need bars after the pinned end');
    else assert.equal(typeof r.fwd, 'number');
  }
  assert.equal(last, d.end);
});

test('walk-forward predictions cover every decision bar on every clock phase (H6)', () => {
  const d = data();
  const rows = model.dataset(d);
  const wf = model.walkForward(rows, WF);
  assert.ok(wf.folds.length >= 3);
  assert.equal(wf.oosFrom % 864e5, 0, 'folds are anchored to UTC days');
  for (const f of wf.folds) assert.ok(f.dropped.includes('News score'), 'news has no coverage, so it is dropped (QUANT-3)');
  const r = bt.runPhases('model', { everyH: 4, tradeFrom: wf.oosFrom }, d, wf.preds);
  assert.equal(r.phaseCount, 4);
  for (const ph of r.phases) assert.equal(ph.coverage.predCoverage, 1);
  // A dataset on a different clock (predictions only on even hours) is an error, not a silent 0 trades.
  const even = new Map([...wf.preds].filter(([k]) => (+k.split('|')[1] / H) % 2 === 0));
  assert.throws(() => bt.simulate('model', { everyH: 4, phase: 1, tradeFrom: wf.oosFrom }, d, even), (e) => e.code === 'PRED_COVERAGE');
});

test('training only sees labels that ended before each fold (no look-ahead)', () => {
  const d = data();
  const rows = model.dataset(d);
  const wf = model.walkForward(rows, WF);
  const X = wf.folds[1].start;
  const raw = JSON.parse(JSON.stringify(RAW));
  for (const c of Object.values(raw.coins)) for (const r of c.h1) if (r[0] >= X) for (const j of [1, 2, 3, 4]) r[j] *= 1.3;
  const rows2 = model.dataset(bt.buildDataset(raw));
  const wf2 = model.walkForward(rows2, WF);
  for (const [k, v] of wf.preds) if (+k.split('|')[1] < X) assert.equal(wf2.preds.get(k), v, k);
});

test('validation compares with the base rate and reports per-period IC and a seeded block-permutation null', () => {
  const d = data();
  const rows = model.dataset(d);
  model.walkForward(rows, WF);
  const v = model.validate(rows, { seed: 42, permutations: 100, minCoins: 3 });
  assert.ok(v.samples > 100);
  assert.ok(v.majorityAccuracy >= 0.5 && v.majorityAccuracy === Math.max(v.baseRateUp, 1 - v.baseRateUp));
  assert.equal(v.accuracyEdge, v.accuracy - v.majorityAccuracy);
  assert.ok(v.ic.periods > 5 && v.ic.gridH === 8);
  assert.equal(v.null.seed, 42);
  assert.ok(v.null.p > 0 && v.null.p <= 1);
  assert.deepEqual(model.validate(rows, { seed: 42, permutations: 100, minCoins: 3 }), v, 'same seed, same null distribution');
  const g = model.gate(v, { returnPct: 1, positivePhases: 4, phaseCount: 4, trades: 40 });
  assert.equal(g.checks.length, 6);
  assert.equal(g.validated, g.checks.every((c) => c.pass));
});

test('block-permutation null separates a real signal from noise', () => {
  const R = model.rng(9);
  const rows = [];
  for (let k = 0; k < 300; k++) {
    const t = Date.UTC(2026, 0, 1) + k * 8 * H;
    for (let c = 0; c < 10; c++) {
      const fwd = (R() - 0.5) * 4;
      rows.push({ t, coin: 'C' + c, fwd, vol: 1, inU: true, good: 1 / (1 + Math.exp(-(fwd + (R() - 0.5) * 3))), noise: R() });
    }
  }
  const good = model.validate(rows.map((r) => ({ ...r, p: r.good })), { seed: 1, permutations: 200 });
  const noise = model.validate(rows.map((r) => ({ ...r, p: r.noise })), { seed: 1, permutations: 200 });
  assert.ok(good.ic.mean > 0.5 && good.ic.t > 10 && good.null.p < 0.01, JSON.stringify(good.ic) + JSON.stringify(good.null));
  assert.ok(Math.abs(noise.ic.mean) < 0.05 && noise.null.p > 0.05);
});

test('statistics helpers', () => {
  assert.equal(model.spearman([1, 2, 3, 4], [10, 20, 30, 40]), 1);
  assert.equal(model.spearman([1, 2, 3, 4], [4, 3, 2, 1]), -1);
  for (const x of [-2.5, -1, 0, 0.7, 2]) assert.ok(Math.abs(model.normInv(model.normCdf(x)) - x) < 1e-3);
  const a = model.rng(123), b = model.rng(123);
  for (let i = 0; i < 5; i++) assert.equal(a(), b());
  assert.ok(model.expectedMaxSharpe(100, 0.01) > model.expectedMaxSharpe(10, 0.01));
  const up = Array.from({ length: 200 }, (_, i) => 0.002 + (i % 2 ? 0.01 : -0.01));
  const flat = Array.from({ length: 200 }, (_, i) => (i % 2 ? 0.01 : -0.01));
  assert.ok(model.psr(up) > 0.9 && Math.abs(model.psr(flat) - 0.5) < 0.05);
  const ds = model.deflatedSharpe(up, { trials: 1000, srVar: 0.05 });
  assert.ok(ds.sr0 > 0 && ds.dsr < model.psr(up), 'deflating for many trials lowers the probability');
});

test('predict returns null (no prediction) when a needed input is missing', () => {
  const rows = Array.from({ length: 300 }, (_, i) => ({ x: [i % 3 - 1, 0.1, 0.2, 0, (i % 5) / 10 - (i % 3 === 0 ? 0.2 : 0), 0.1, 0, 0, 0], fwd: i % 3 - 1 }));
  const m = model.train(rows, { drop: [8] });
  assert.equal(typeof model.predict(m, rows[0].x), 'number');
  const x = rows[0].x.slice(); x[4] = null;
  assert.equal(model.predict(m, x), null);
  const y = rows[0].x.slice(); y[8] = null;
  assert.equal(typeof model.predict(m, y), 'number', 'a dropped feature is not needed');
});

test('model features: missing BTC features are null (dropped when coverage is low), never 0', () => {
  const strategy = require('../engine/strategy');
  const f = { r1h: 0.2, r4h: 0.5, r24h: 1, vol1h: 0.4, rsi: 55, er: 0.3, volRatio: 1.1, r48: 2, regime: 'chop' };
  const x = model.vec(f, strategy.parts(f, { fundingApr: 5 }, 0.1), null);
  assert.equal(x[7], null);
  const rows = Array.from({ length: 100 }, (_, i) => ({ x: i < 10 ? x.map((v, j) => (j === 7 ? 0.1 : v)) : x, newsKnown: true }));
  const { drop, coverage } = model.droppedFeatures(rows);
  assert.ok(drop.includes(7));
  assert.equal(coverage.btc, 0.1);
  // A model that uses the BTC feature gives no prediction without it.
  const m = { b: 0, w: [0, 0, 0, 0, 0, 0, 0, 1, 0], mu: new Array(9).fill(0), sd: new Array(9).fill(1) };
  assert.equal(model.predict(m, x), null);
});

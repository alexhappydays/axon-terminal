'use strict';
// A01 Market, A03 Quant and A04 Technical on recorded Hyperliquid candles (real modules, fixture hub).
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./agents-impl-helpers.test.js');
const a01 = require('../engine/agents/a01-market');
const a03 = require('../engine/agents/a03-quant');
const a04 = require('../engine/agents/a04-technical');
const strategy = require('../engine/strategy');
const technical = require('../engine/technical');

function setup({ now = H.AG_NOW, ctxOf, settings = {} } = {}) {
  const clock = { t: now };
  const hub = H.fixtureHub({
    candles: H.AG.coins, now: () => clock.t, mids: () => ({}),
    ctxOf: ctxOf || ((c) => ({ chg24h: c === 'ETH' ? -2 : 1, fundingApr: c === 'kPEPE' ? 140 : 8, volUsd: { BTC: 3e9, ETH: 2e9, kPEPE: 1e8 }[c], oiUsd: 5e8, t: clock.t, stale: false })),
  });
  const c = H.makeCtx({ hub, now: () => clock.t, settings });
  const A1 = a01.create(c.ctx), A3 = a03.create(c.ctx), A4 = a04.create(c.ctx);
  for (const a of [A1, A3, A4]) c.registry.define(a.def);
  return { ...c, hub, clock, A1, A3, A4 };
}

test('BarCache: closed bars only, reused until a newer bar closes, then only the tail is fetched', async () => {
  const { hub, clock } = setup();
  const bc = new a01.BarCache({ hub, now: () => clock.t });
  const v = await bc.get('BTC', '1h', { min: 340 });
  assert.equal(v.bars.length, 342, 'min + 2 requested, all closed at 21:05Z');
  assert.ok(v.bars.every((b) => b.t + 3600e3 <= clock.t));
  assert.equal(hub.requests.length, 1);
  await bc.get('BTC', '1h', { min: 340 });
  assert.equal(hub.requests.length, 1, 'no refetch before the next bar closes');
  clock.t += 3600e3;
  await bc.get('BTC', '1h', { min: 340 });
  assert.equal(hub.requests.length, 2);
  assert.ok(hub.requests[1].limit <= 5, `tail fetch only (limit ${hub.requests[1].limit})`);
  // The recording ends at 20:00Z, so the venue had no newer bar: no refetch storm within a minute.
  await bc.get('BTC', '1h', { min: 340 });
  assert.equal(hub.requests.length, 2, 'a fetch that brought no newer bar is not repeated within 60 s');
  const f = await bc.get('BTC', '4h');
  assert.ok(f.bars.every((b) => b.t + 4 * 3600e3 <= clock.t), 'the forming 4h bar is dropped');
});

test('BarCache: a failed refresh keeps the cached bars but marks them stale with the error; nothing cached throws', async () => {
  const { hub, clock } = setup();
  const bc = new a01.BarCache({ hub, now: () => clock.t });
  await assert.rejects(bc.get('NOCOIN', '1h'), /NOCOIN 1h bars unavailable: HTTP 500/);
  await bc.get('ETH', '1h');
  hub.history = async () => { throw new Error('HTTP 429'); };
  clock.t += 2 * 3600e3;
  const v = await bc.get('ETH', '1h');
  assert.equal(v.stale, true);
  assert.match(v.error, /refresh failed: HTTP 429/);
  assert.ok(v.bars.length > 0);
});

test('A01: regimes, signals with evidence, anomalies as observed Intel, ATR and correlation from real bars', async () => {
  const s = setup();
  const r = await s.registry.runNow('market');
  assert.equal(r.ok, true, r.error);
  const view = s.registry.get('market');
  assert.equal(view.signals.length, 3, 'one signal per analysed coin on the first run');
  for (const sig of view.signals) {
    assert.ok(['long', 'short', 'neutral'].includes(sig.dir));
    assert.ok(sig.evidence.some((e) => /closed Hyperliquid 1h bars/.test(e)));
    assert.ok(sig.evidence.some((e) => /heuristic/.test(e)), 'confidence labelled as a heuristic');
  }
  // Features match strategy.featuresFromBars on the same closed bars.
  const snap = s.A1.snapshot();
  const bars = H.AG.coins.BTC['1h'].map(H.num).filter((b) => b.t + 3600e3 <= H.AG_NOW).slice(-342);
  const f = strategy.featuresFromBars(bars, { now: H.AG_NOW, tfMs: 3600e3 });
  assert.equal(snap.coins.BTC.feat.regime, f.regime);
  assert.equal(snap.coins.BTC.feat.r24h, f.r24h);
  // ATR = Wilder 14 from technical.atr
  const a = technical.atr(s.hub && (await new a01.BarCache({ hub: s.hub, now: () => H.AG_NOW }).get('BTC', '1h', { min: 340 })).bars, 14);
  assert.ok(Math.abs(s.A1.atr1h('BTC').pct - a[a.length - 1] / bars[bars.length - 1].c * 100) < 1e-9);
  const rho = s.A1.corr('BTC', 'ETH');
  assert.ok(rho > 0.5 && rho <= 1, `BTC/ETH 1h correlation ${rho}`);
  // kPEPE funding 140% APR -> one funding anomaly, observed fact, deduped per hour.
  const funding = [...s.intel.values()].filter((i) => /anomaly:kPEPE:funding/.test(i.id));
  assert.equal(funding.length, 1);
  assert.equal(funding[0].observed, true);
  assert.equal(funding[0].kind, 'anomaly');
  const n = s.intel.size;
  s.clock.t += 60e3;
  await s.registry.runNow('market');
  assert.equal(s.intel.size, n, 'no duplicate anomalies within the hour');
  assert.equal(s.registry.get('market').signals.length, 3, 'unchanged regimes are not re-signalled within the hour');
});

test('A01: no fresh asset contexts is an error, not an empty success', async () => {
  const s = setup({ ctxOf: (c) => ({ volUsd: 1e9, t: 0, stale: true }) });
  const r = await s.registry.runNow('market');
  assert.equal(r.ok, false);
  assert.match(r.error, /no fresh Hyperliquid asset contexts/);
  assert.equal(s.registry.get('market').status, 'error');
  assert.equal(s.registry.get('market').signals.length, 0);
});

test('A01 forwards macro Intel from the calendar (A01 owns macro)', () => {
  const { EventEmitter } = require('events');
  const calendar = new EventEmitter();
  const c = H.makeCtx({ hub: H.fixtureHub({ candles: H.AG.coins, now: () => H.AG_NOW, ctxOf: () => null, mids: () => ({}) }) });
  c.ctx.calendar = calendar;
  a01.create(c.ctx);
  calendar.emit('intel', [{ id: 'macro:cpi', t: H.AG_NOW, kind: 'macro', title: 'US CPI', assets: [], severity: 'notable', source: 'Forex Factory', observed: true }]);
  assert.ok(c.intel.has('macro:cpi'));
});

test('A03: regime statistics from real bars; no model means benched and no signals', async () => {
  const s = setup();
  await s.registry.runNow('market');
  const r = await s.registry.runNow('quant');
  assert.equal(r.ok, true, r.error);
  assert.match(r.value, /model benched: no trained model/);
  const snap = s.A3.snapshot();
  assert.ok(snap.regimeStats.points > 500);
  const pooled = Object.values(snap.regimeStats.pooled);
  assert.equal(pooled.reduce((a, x) => a + x.n, 0), snap.regimeStats.points);
  for (const p of pooled) assert.ok(p.pUp >= 0 && p.pUp <= 1);
  assert.match(snap.regimeStats.method, /in-sample/);
  assert.equal(s.registry.get('quant').signals.length, 0);
  assert.equal(s.memory.recent({ kind: 'research' }, 5).length, 1, 'computed statistics go to memory as research (verified)');
  assert.equal(s.memory.recent({ kind: 'research' }, 5)[0].verified, true);
});

test('A03: regimeHistory uses only bars up to each decision hour (no look-ahead in the regime label)', () => {
  const bars = H.AG.coins.BTC['1h'].map(H.num).slice(0, 400);
  const h = a03.regimeHistory(bars, { points: 5 });
  for (const row of h) {
    const i = bars.findIndex((b) => b.t === row.t);
    const f = strategy.features(bars.slice(Math.max(0, i - 339), i + 1).map((b) => b.c));
    assert.equal(row.regime, f.regime);
    assert.ok(Math.abs(row.fwd - (bars[i + 8].c / bars[i].c - 1) * 100) < 1e-9);
  }
});

test('A03: probabilities and signals only from a validated model; a failed model stays benched', async () => {
  const s = setup();
  await s.registry.runNow('market');
  const rec = { w: [0.8, 0.2, 0.1, -0.3, 0, 0.2, -0.1, 0.4, 0], b: 0.05, mu: new Array(9).fill(0), sd: new Array(9).fill(1), validated: false, trainedAt: H.AG_NOW - 3600e3, horizonH: 8, dropped: ['Funding', 'News score'] };
  assert.equal(s.A3.setModel(rec), true);
  let r = await s.registry.runNow('quant');
  assert.match(r.value, /failed the validation gate/);
  assert.equal(s.registry.get('quant').signals.length, 0);
  s.A3.setModel({ ...rec, validated: true });
  r = await s.registry.runNow('quant');
  assert.match(r.value, /model validated: 3 probabilities/);
  const probs = s.A3.snapshot().probs;
  for (const p of Object.values(probs)) assert.ok(p.pUp > 0 && p.pUp < 1);
  for (const sig of s.registry.get('quant').signals) assert.match(sig.summary, /Validated model: P\(/);
  // The model survives a restart (persisted), an outdated one is benched.
  const again = a03.create(s.ctx);
  assert.equal(again.model().validated, true);
  again.setModel({ ...rec, validated: true, trainedAt: H.AG_NOW - 8 * 86400e3 });
  assert.match(again.modelStatus().reason, /days old/);
});

test('A03: on-demand quant jobs go through the research scheduler', async () => {
  const s = setup();
  const jobs = [];
  s.ctx.research = { enqueue: (kind, params, o) => { const j = { id: `${kind}-1`, kind, params, reason: o.reason }; jobs.push(j); return j; }, wait: async () => ({ summary: 'backtest done' }), on() {} };
  assert.deepEqual(s.A3.runJob('rm -rf', {}), { ok: false, reason: 'unknown quant job rm -rf' });
  const r = s.A3.runJob('backtest', { days: 30 });
  assert.equal(r.ok, true);
  assert.equal(jobs[0].reason, 'manual');
  await new Promise((res) => setImmediate(res));
  assert.ok(s.registry.get('quant').observations.some((o) => /Quant job backtest finished: backtest done/.test(o.summary)));
});

test('A04: hypotheses from technical.analyze become signals once, strong ones become signal Intel (observed: false)', async () => {
  const s = setup({ settings: { brainTriggerConf: 0.65 } });
  const r = await s.registry.runNow('technical');
  assert.equal(r.ok, true, r.error);
  const hyps = s.A4.hypotheses();
  const sigs = s.registry.get('technical').signals;
  assert.equal(sigs.length, hyps.length, 'one signal per hypothesis');
  // Same analysis computed directly from the same closed bars.
  const direct = technical.analyze('BTC', {
    '1h': H.AG.coins.BTC['1h'].map(H.num).filter((b) => b.t + 3600e3 <= H.AG_NOW).slice(-302),
    '4h': H.AG.coins.BTC['4h'].map(H.num).filter((b) => b.t + 4 * 3600e3 <= H.AG_NOW).slice(-302),
    '1d': H.AG.coins.BTC['1d'].map(H.num).filter((b) => b.t + 86400e3 <= H.AG_NOW).slice(-302),
  }, { now: H.AG_NOW });
  assert.deepEqual(s.A4.analysis('BTC').hypotheses.map((h) => h.entry), direct.hypotheses.map((h) => h.entry));
  for (const sig of sigs) {
    assert.ok(sig.invalidation && Number.isFinite(sig.invalidation.price), 'invalidation price carried');
    assert.match(sig.summary, /entry .* invalidation .* target/);
  }
  const strong = hyps.filter((h) => h.confidence >= 0.65);
  const ta = [...s.intel.values()].filter((i) => i.kind === 'signal');
  assert.equal(ta.length, strong.length);
  for (const i of ta) { assert.equal(i.observed, false); assert.equal(i.agent, 'A04'); }
  const before = hyps.length;
  await s.registry.runNow('technical');
  assert.equal(s.registry.get('technical').signals.length, before, 'unchanged hypotheses are not re-signalled');
  assert.equal(s.hub.requests.length, 9, 'bars fetched once per coin and timeframe');
});

test('A04 -> A09: a hypothesis at or above the trigger threshold wakes the orchestrator (through the registry signal event)', async () => {
  const a09 = require('../engine/agents/a09-orchestrator');
  const s = setup({ settings: { brainTriggerConf: 0.65 } });
  s.ctx.llm = H.makeLLM(() => H.message({ market_view: 'x', decisions: [] })).llm;
  const A9 = a09.create(s.ctx);
  s.registry.define(A9.def);
  await s.registry.runNow('technical');
  const strong = s.A4.hypotheses().filter((h) => h.confidence >= 0.65);
  assert.ok(strong.length >= 1, 'the recorded BTC 4h breakout-retest scores 0.7');
  const p = A9.pending();
  assert.equal(p.reasons.length, strong.length);
  assert.ok(p.reasons.every((r) => r.kind === 'technical'));
  A9.stop();
});

test('A03: before A01 has produced any features it waits (ok, no error status)', async () => {
  const s = setup();
  const r = await s.registry.runNow('quant');
  assert.equal(r.ok, true, r.error);
  assert.match(r.value, /waiting for the first A01 market features/);
  const v = s.registry.get('quant');
  assert.notEqual(v.status, 'error');
  assert.equal(v.errors.length, 0);
  assert.equal(v.signals.length, 0);
});

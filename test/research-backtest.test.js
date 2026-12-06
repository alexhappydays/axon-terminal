// Backtester: dataset manifest, no look-ahead, UTC clock phases, fill rules, coverage gaps.
// Market data in the fixture tests is real Hyperliquid data recorded into
// test/fixtures/research-hl-sample.json. The fill-rule tests use small synthetic
// bar paths because they need exact, controlled price sequences.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bt = require('../engine/backtest');
const strategy = require('../engine/strategy');

const H = 3600e3, DAY = 864e5;
const RAW = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'research-hl-sample.json'), 'utf8'));
const clone = (x) => JSON.parse(JSON.stringify(x));
const fixture = () => bt.buildDataset(clone(RAW));

test('dataset carries a manifest with a content hash, range and per-coin coverage', () => {
  const d = fixture();
  const m = d.manifest;
  assert.match(m.hash, /^[0-9a-f]{64}$/);
  assert.equal(m.range.end, RAW.end);
  assert.equal(m.range.from, RAW.from);
  assert.deepEqual(Object.keys(m.coins).sort(), ['BTC', 'ETH', 'SOL']);
  for (const c of Object.values(m.coins)) {
    assert.ok(c.bars1h > 0 && c.expected1h > 0);
    assert.equal(typeof c.funding.coverage, 'number');
  }
  assert.ok(m.coverage.bars1h > 0.99);
  assert.ok(m.coverage.intrabarHours > 0, 'intrabar data from the fixture is used');
  assert.equal(m.news.used, false);
  assert.ok(m.warnings.some((w) => /News excluded/.test(w)), 'missing news is stated, not hidden');
  // Same inputs, same hash; one changed bar, a different hash.
  assert.equal(fixture().manifest.hash, m.hash);
  const raw2 = clone(RAW);
  raw2.coins.ETH.h1[500][4] *= 1.001;
  assert.notEqual(bt.buildDataset(raw2).manifest.hash, m.hash);
});

test('no look-ahead: changing bars after time X never changes decisions at or before X', () => {
  const cfg = { everyH: 1, entry: 'limit', record: true };
  const base = bt.simulate('composite', cfg, fixture());
  const X = RAW.from + 10 * DAY;
  const before = base.log.filter((d) => d.t <= X);
  assert.ok(before.length >= 5, `there are decisions before X (${before.length})`);
  const raw = clone(RAW);
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (const c of Object.values(raw.coins)) {
    for (const rows of [c.h1, c.ib['5m'], c.ib['15m']]) for (const r of rows) if (r[0] >= X) { const k = 0.8 + 0.4 * rnd(); for (const j of [1, 2, 3, 4]) r[j] *= k; r[5] *= 3; }
    for (const f of c.funding) if (f[0] >= X) f[1] = -f[1] * 5;
  }
  const mutated = bt.simulate('composite', cfg, bt.buildDataset(raw));
  assert.deepEqual(mutated.log.filter((d) => d.t <= X), before);
  assert.notDeepEqual(mutated.log, base.log, 'the mutation did change later decisions');
});

test('the forming candle is never used: an unclosed bar in the raw data changes nothing', () => {
  const raw = clone(RAW);
  const last = raw.coins.BTC.h1[raw.coins.BTC.h1.length - 1];
  raw.coins.BTC.h1.push([raw.end, last[4], last[4] * 1.2, last[4] * 0.8, last[4] * 1.15, 1, 1]);
  const a = bt.simulate('momentum', { everyH: 1, record: true }, fixture());
  const b = bt.simulate('momentum', { everyH: 1, record: true }, bt.buildDataset(raw));
  assert.deepEqual(b.log, a.log);
  assert.equal(b.returnPct, a.returnPct);
  // strategy helper used by live code drops it as well
  const bars = RAW.coins.BTC.h1.map((r) => ({ t: r[0], c: r[4] }));
  const withForming = [...bars, { t: RAW.end, c: bars[bars.length - 1].c * 1.5 }];
  assert.deepEqual(strategy.featuresFromBars(withForming, { now: RAW.end + 10 * 60e3 }), strategy.featuresFromBars(bars, { now: RAW.end + 10 * 60e3 }));
});

test('decisions run on UTC multiples of everyH and results cover every phase', () => {
  const d = fixture();
  const r = bt.runPhases('composite', { everyH: 4, record: true }, d);
  assert.equal(r.phaseCount, 4);
  assert.deepEqual(r.phases.map((p) => p.phase), [0, 1, 2, 3]);
  const sims = [0, 1, 2, 3].map((ph) => bt.simulate('composite', { everyH: 4, phase: ph, record: true }, d));
  const all = new Set();
  sims.forEach((s, ph) => {
    for (const x of s.log) { assert.equal(((x.t / H - ph) % 4 + 4) % 4, 0); all.add(x.t); }
  });
  // Mean and spread are computed over all phases.
  const rets = sims.map((s) => s.returnPct);
  assert.ok(Math.abs(r.returnPct - rets.reduce((a, b) => a + b, 0) / 4) < 1e-9);
  assert.equal(r.spread.returnPct.min, Math.min(...rets));
  assert.equal(r.spread.returnPct.max, Math.max(...rets));
  // Shifting the window start does not move the clock (H7): the same phase keeps the same decision hours.
  const shifted = bt.simulate('composite', { everyH: 4, phase: 0, record: true, tradeFrom: RAW.from + H }, d);
  for (const x of shifted.log) assert.equal((x.t / H) % 4, 0);
});

test('simulation is deterministic', () => {
  const d = fixture();
  const a = bt.runPhases('adaptive', { everyH: 4 }, d);
  const b = bt.runPhases('adaptive', { everyH: 4 }, fixture());
  assert.deepEqual(a, b);
});

test('run() returns phase-averaged results with the manifest attached', async () => {
  const res = await bt.run({ data: fixture(), profiles: ['composite', 'momentum', 'news'], everyH: 4 });
  assert.equal(res.manifest.hash, fixture().manifest.hash);
  assert.deepEqual(res.skippedProfiles, [{ profile: 'news', reason: 'no recorded news history for this window' }]);
  for (const r of res.results) {
    assert.equal(r.phaseCount, 4);
    assert.equal(r.phases.length, 4);
    assert.ok(r.spread.returnPct.n === 4);
  }
  assert.equal(res.limitTimeoutMin, 20);
  assert.equal(res.weights.id, strategy.FIXED_WEIGHTS.id, 'fixed, versioned weights (QUANT-2)');
});

test('missing funding is a counted coverage gap, never a zero', () => {
  const raw = clone(RAW);
  raw.coins.SOL.funding = raw.coins.SOL.funding.filter((f) => f[0] < RAW.from + 5 * DAY);
  const d = bt.buildDataset(raw);
  assert.equal(d.manifest.complete, false);
  assert.ok(d.manifest.coins.SOL.funding.coverage < 0.5);
  assert.ok(d.manifest.warnings.some((w) => /SOL: funding covers/.test(w)));
  const r = bt.simulate('composite', { everyH: 1 }, d);
  assert.ok(r.coverage.skippedIncompleteRows > 0, 'rows needing funding are skipped, not scored with funding = 0');
  // A profile that does not use funding is unaffected by the gap.
  const m = bt.simulate('momentum', { everyH: 1 }, d);
  assert.equal(m.coverage.skippedIncompleteRows, 0);
});

// ---------------------------------------------------------------- fill rules (synthetic paths)
const T_END = Date.UTC(2026, 0, 20, 0);
function synth({ bar341, bar342, subs341, szDecimals = null }) {
  const hours = 360, dataFrom = T_END - hours * H, from = dataFrom + 340 * H;
  const h1 = [];
  let p = 100;
  for (let i = 0; i < hours; i++) {
    const t = dataFrom + i * H;
    let row;
    if (i === 341 && bar341) row = [t, ...bar341(p)];
    else if (i === 342 && bar342) row = [t, ...bar342(p)];
    else { const o = p, c = p * (1 + 0.0012 + (i % 2 ? 0.0004 : -0.0004)); row = [t, o, Math.max(o, c) * 1.0004, Math.min(o, c) * 0.9996, c, 1000, 10]; }
    h1.push(row);
    p = row[4];
  }
  const P = h1[340][4];
  const ib = { '5m': subs341 ? subs341(P).map((s, j) => [dataFrom + 341 * H + j * 3e5, ...s, 10, 1]) : [] };
  return bt.buildDataset({
    v: 1, end: T_END, from, dataFrom, days: (T_END - from) / DAY, universe: { mode: 'fixed', coins: ['TST'] }, schedule: [{ t: dataFrom, coins: ['TST'] }],
    coins: { TST: { maxLev: 20, szDecimals, delisted: false, h1, ib, funding: h1.map((r) => [r[0], 0.00001]) } }, news: {}, newsHours: 0, errors: [],
  });
}
const PROF = { name: 'test long', kind: 'weights', thr: 0.01, w: { mom: 1, news: 0, fund: 0, rsi: 0 }, stopMult: 0.0001, minStop: 2, tpMult: 2, maxHoldH: 1000, cooldownH: 1000 };
const CFG = { everyH: 1, gate: false, mgmt: { breakeven: false, partial: false, trail: false }, record: true, limitTimeoutMin: 20 };

test('a gap through the stop fills at the open, not at the stop and not at the bar low', () => {
  let P;
  const d = synth({
    bar341: (p) => { P = p; return [p, p * 1.001, p * 0.995, p * 0.997, 1000, 10]; },
    bar342: (p) => [P * 0.95, P * 0.96, P * 0.94, P * 0.955, 1000, 10],
  });
  const r = bt.simulate(PROF, { ...CFG, entry: 'market', tradeTo: d.tradeFrom + 2 * H }, d);
  const tr = r.tradeLog[0];
  assert.equal(tr.reason, 'stop');
  assert.ok(Math.abs(tr.entry - P * 1.0003) < 1e-9, 'market entry at the next open plus slippage');
  assert.ok(Math.abs(tr.exit - P * 0.95 * (1 - 0.0003)) < 1e-9, `exit ${tr.exit} at the gap open less slippage`);
  assert.ok(tr.exit < tr.stop && tr.exit > P * 0.94);
  assert.equal(r.gapFills, 1);
  assert.ok(tr.pnl < 0);
});

test('limit entries need trade-through, and no take-profit is taken in the entry sub-bar', () => {
  let L;
  const subs = (P) => {
    L = P * (1 - strategy.LIMIT_OFFSET);
    const tick = strategy.tickSize(L);
    return [
      [P, P * 1.0005, L, P * 1.0001],                // touches the limit: no fill
      [P * 1.0001, P * 1.06, L - 3 * tick, P],        // trades through: fill; its high is above the target
      [P, P * 1.001, P * 0.999, P],
      [P, P * 1.05, P * 0.999, P * 1.045],            // target traded through: take profit here
      ...Array.from({ length: 8 }, () => [P * 1.045, P * 1.046, P * 1.044, P * 1.045]),
    ];
  };
  const d = synth({ subs341: subs, bar341: (p) => { const s = subs(p); return [s[0][0], Math.max(...s.map((x) => x[1])), Math.min(...s.map((x) => x[2])), s[11][3], 1000, 10]; } });
  const r = bt.simulate(PROF, { ...CFG, entry: 'limit', tradeTo: d.tradeFrom + H }, d);
  assert.equal(r.tradeLog.length, 1);
  const tr = r.tradeLog[0];
  const t0 = d.tradeFrom + H;
  assert.equal(tr.openedAt, t0 + 5 * 60e3, 'filled in the second sub-bar, not the touch');
  assert.equal(tr.entry, L);
  assert.equal(tr.maker, true);
  assert.equal(tr.reason, 'take_profit');
  assert.equal(tr.closedAt, t0 + 15 * 60e3, 'target taken in a later sub-bar, not the entry sub-bar');
  assert.ok(Math.abs(tr.exit - L * 1.04) < 1e-9);
  assert.equal(r.orders.filled, 1);
});

test('limit orders expire after the live limitTimeoutMin', () => {
  const subs = (P) => {
    const L = P * (1 - strategy.LIMIT_OFFSET), tick = strategy.tickSize(L);
    return Array.from({ length: 12 }, (_, j) => (j === 4 ? [P, P * 1.001, L - 5 * tick, P] : [P, P * 1.001, P * 0.99995, P]));
  };
  const d = synth({ subs341: subs, bar341: (p) => { const s = subs(p); return [p, p * 1.001, Math.min(...s.map((x) => x[2])), p, 1000, 10]; } });
  const r20 = bt.simulate(PROF, { ...CFG, entry: 'limit', tradeTo: d.tradeFrom + H }, d);
  assert.equal(r20.trades, 0, 'the trade-through at minute 20 came after a 20-minute expiry');
  assert.equal(r20.orders.missed, 1);
  const r30 = bt.simulate(PROF, { ...CFG, entry: 'limit', limitTimeoutMin: 30, tradeTo: d.tradeFrom + H }, d);
  assert.equal(r30.orders.filled, 1, 'with a 30-minute expiry the same path fills');
});

test('liquidation: triggered first only when closer than the stop, and the ledger records the same price', () => {
  // Wide stop (12%) at 20x: liquidation (about 2.6% away with maxLev 20) is reached first.
  let P;
  const wide = { ...PROF, minStop: 12 };
  const d = synth({
    bar341: (p) => { P = p; return [p, p * 1.001, p * 0.995, p * 0.997, 1000, 10]; },
    bar342: () => [P * 0.995, P * 0.996, P * 0.96, P * 0.97, 1000, 10],
  });
  const r = bt.simulate(wide, { ...CFG, entry: 'market', lev: 20, tradeTo: d.tradeFrom + 2 * H }, d);
  const tr = r.tradeLog[0];
  const E = P * 1.0003;
  const liq = (E - E / 20) / (1 - 0.5 / 20);
  assert.equal(tr.reason, 'liquidated');
  assert.ok(Math.abs(tr.exit - liq) < 1e-9, `liquidated at the isolated liquidation price ${liq}, got ${tr.exit}`);
  assert.equal(r.liquidations, 1);
  // Tight stop (2%) at 3x: the same kind of bar reaching far beyond both fills the stop, which comes first.
  const d2 = synth({
    bar341: (p) => { P = p; return [p, p * 1.001, p * 0.995, p * 0.997, 1000, 10]; },
    bar342: () => [P * 0.999, P * 1.0, P * 0.5, P * 0.6, 1000, 10],
  });
  const r2 = bt.simulate(PROF, { ...CFG, entry: 'market', lev: 3, tradeTo: d2.tradeFrom + 2 * H }, d2);
  assert.equal(r2.tradeLog[0].reason, 'stop');
  assert.equal(r2.liquidations, 0);
  assert.ok(Math.abs(r2.tradeLog[0].exit - r2.tradeLog[0].stop * (1 - 0.0003)) < 1e-9, 'stop fill at the trigger less slippage');
});

test('with recorded news in use, an hour the recorder missed is unknown (skipped), never 0', () => {
  const raw = clone(RAW);
  const hours = [];
  for (let t = RAW.from - H; t < RAW.end; t += H) hours.push(t);
  const miss = RAW.from + 5 * DAY;
  raw.news = {};
  for (const c of ['BTC', 'ETH', 'SOL']) raw.news[c] = hours.filter((t) => !(c === 'SOL' && t === miss)).map((t) => [t, 0.4]);
  raw.newsHours = hours.length;
  const d = bt.buildDataset(raw);
  assert.equal(d.newsUsed, true);
  const rows = bt.rowsAt(d, miss + H, ['BTC', 'SOL']);
  assert.equal(rows.find((r) => r.coin === 'BTC').parts.news, 0.4);
  assert.equal(rows.find((r) => r.coin === 'SOL').parts.news, null);
  assert.equal(strategy.scoreRow(strategy.PROFILES.news, null, rows.find((r) => r.coin === 'SOL'), false), null);
  const model = require('../engine/model');
  const mrow = model.dataset(d, { from: miss, to: miss + H }).find((r) => r.coin === 'SOL');
  assert.equal(mrow.newsKnown, false);
  assert.equal(mrow.x[8], null);
  const sim = bt.simulate('news', { everyH: 1 }, d);
  assert.ok(sim.coverage.skippedIncompleteRows >= 1, 'the unknown hour is a counted skip');
});

test('without sub-hour data a limit entry becomes a counted market entry', () => {
  let P;
  const d = synth({ bar341: (p) => { P = p; return [p, p * 1.002, p * 0.99, p * 1.001, 1000, 10]; } });
  const r = bt.simulate(PROF, { ...CFG, entry: 'limit', tradeTo: d.tradeFrom + H }, d);
  assert.equal(r.orders.coarseMarketEntries, 1);
  assert.equal(r.orders.filled, 0);
  assert.ok(Math.abs(r.tradeLog[0].entry - P * 1.0003) < 1e-9, 'taker fill at the open plus slippage');
  assert.equal(r.tradeLog[0].maker, false);
});

// ---------------------------------------------------------------- point-in-time universe
const DAILY = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'research-daily-universe.json'), 'utf8'));

test('point-in-time universe includes delisted coins while they traded and drops them after', () => {
  const sched = bt.universeSchedule(DAILY.daily, { from: DAILY.from + 35 * DAY, to: DAILY.to, topN: 12, rebalanceH: 168, lookbackDays: 30 });
  assert.ok(sched.length >= 8);
  const lastBar = (c) => DAILY.daily[c][DAILY.daily[c].length - 1][0];
  for (const coin of DAILY.delisted) {
    const inside = sched.filter((s) => s.coins.includes(coin));
    for (const s of inside) assert.ok(s.t <= lastBar(coin) + DAY, `${coin} selected at ${new Date(s.t).toISOString()} after its last bar`);
    if (lastBar(coin) > DAILY.from + 40 * DAY) assert.ok(inside.length > 0, `${coin} was selectable before it was delisted`);
  }
  const ton = sched.filter((s) => s.coins.includes('TON'));
  const after = sched.filter((s) => s.t > lastBar('TON') + DAY);
  assert.ok(ton.length > 0 && after.length > 0 && after.every((s) => !s.coins.includes('TON')));
});

test('universe selection uses only daily bars closed before the rebalance', () => {
  const opts = { from: DAILY.from + 35 * DAY, to: DAILY.to, topN: 4, rebalanceH: 168, lookbackDays: 30 };
  const base = bt.universeSchedule(DAILY.daily, opts);
  const R = base[5].t;
  const mutated = clone(DAILY.daily);
  for (const rows of Object.values(mutated)) for (const r of rows) if (r[0] + DAY > R) r[5] = Math.random() * 1e9;
  const again = bt.universeSchedule(mutated, opts);
  assert.deepEqual(again.slice(0, 6).map((s) => s.coins), base.slice(0, 6).map((s) => s.coins));
});

// ---------------------------------------------------------------- loaders (recorded API responses, no network)
const API = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'research-api-responses.json'), 'utf8'));

test('loaders keep closed bars only, floor funding to the hour, cache, and surface failures', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-research-'));
  bt.setDir(dir);
  let calls = 0;
  bt.setInfo(async (body) => {
    calls++;
    if (body.type === 'candleSnapshot') return API.candleSnapshot.res.filter((k) => k.t >= body.req.startTime && k.t <= body.req.endTime);
    if (body.type === 'fundingHistory') return API.fundingHistory.res.filter((r) => r.time >= body.startTime && r.time <= body.endTime);
    throw new Error('unexpected');
  });
  try {
    const end = API.end;
    const c = await bt.loadCandles('ETH', '1h', end - 30 * H, end);
    assert.ok(API.candleSnapshot.res.some((k) => k.t + H > end), 'the recorded response contains the forming bar');
    assert.ok(c.bars.length >= 29 && c.bars.every((b) => b[0] + H <= end), 'only closed bars are returned');
    assert.equal(c.bars[0].length, 7, 'rows keep the trade count (n)');
    const again = await bt.loadCandles('ETH', '1h', end - 30 * H, end);
    assert.equal(again.requests, 0, 'served from the cache');
    assert.deepEqual(again.bars, c.bars);
    const f = await bt.loadFunding('ETH', end - 30 * H, end);
    assert.ok(f.rows.length >= 29);
    assert.ok(f.rows.every(([t]) => t % H === 0), 'settlement times floored to the hour');
    assert.equal((await bt.loadFunding('ETH', end - 30 * H, end)).requests, 0);
    // A rate-limit failure surfaces as an error the dataset records, never as empty data.
    const { HttpError } = require('../engine/net/http');
    bt.setInfo(async () => { throw new HttpError('api.hyperliquid.xyz: HTTP 429', { status: 429 }); });
    await assert.rejects(bt.loadFunding('SOL', end - 30 * H, end), /429/);
    assert.ok(calls > 0);
  } finally { bt.setInfo(null); }
});

test('prepare() records per-coin failures in the manifest and marks it incomplete', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-research-'));
  bt.setDir(dir);
  const { HttpError } = require('../engine/net/http');
  const meta = [{ universe: ['BTC', 'ETH', 'SOL'].map((name) => ({ name, maxLeverage: RAW.coins[name].maxLev, szDecimals: 2 })) }, [{ dayNtlVlm: '1' }, { dayNtlVlm: '1' }, { dayNtlVlm: '1' }]];
  bt.setInfo(async (body) => {
    if (body.type === 'metaAndAssetCtxs') return meta;
    if (body.type === 'fundingHistory') {
      if (body.coin === 'SOL') throw new HttpError('api.hyperliquid.xyz: HTTP 429', { status: 429 });
      return RAW.coins[body.coin].funding.filter(([t]) => t >= body.startTime && t <= body.endTime).map(([t, r]) => ({ coin: body.coin, time: t + 41, fundingRate: String(r) }));
    }
    if (body.type === 'candleSnapshot') {
      const { coin, interval, startTime, endTime } = body.req;
      const rows = interval === '1h' ? RAW.coins[coin].h1 : RAW.coins[coin].ib[interval] || [];
      return rows.filter((r) => r[0] >= startTime && r[0] <= endTime).map((r) => ({ t: r[0], T: r[0] + bt.TF[interval] - 1, s: coin, i: interval, o: String(r[1]), h: String(r[2]), l: String(r[3]), c: String(r[4]), v: String(r[5]), n: r[6] }));
    }
    throw new Error('unexpected request ' + body.type);
  });
  try {
    const d = await bt.prepare({ coins: ['BTC', 'ETH', 'SOL'], days: RAW.days, end: RAW.end, saveSnapshot: true });
    assert.equal(d.manifest.complete, false);
    assert.deepEqual(d.manifest.errors.map((e) => [e.coin, e.what, e.status]), [['SOL', 'funding', 429]]);
    assert.equal(d.manifest.coins.SOL.funding.rows, 0);
    assert.equal(d.manifest.universe.mode, 'fixed');
    assert.match(d.manifest.snapshot, /^[0-9a-f]{64}$/);
    // The snapshot reproduces the dataset exactly ("re-run exactly").
    const again = await bt.prepare({ snapshot: d.manifest.snapshot });
    assert.equal(again.manifest.hash, d.manifest.hash);
    const r1 = bt.runPhases('composite', {}, d), r2 = bt.runPhases('composite', {}, again);
    assert.deepEqual(r1, r2);
  } finally { bt.setInfo(null); }
});

test('backtests accept only fixed, versioned weights (QUANT-2)', async () => {
  assert.throws(() => bt.simConfig({ weights: { mom: 0.9, news: 0, fund: 0.1, rsi: 0 } }), /versioned/);
  const res = await bt.run({ data: fixture(), profiles: ['composite'], everyH: 4, weights: { id: 'study-v2', w: { mom: 0.6, news: 0.2, fund: 0.2, rsi: 0 } } });
  assert.equal(res.weights.id, 'study-v2');
  assert.equal(res.weights.w.news, 0, 'news is zeroed without recorded news');
  assert.equal(res.weights.w.mom, 0.6);
  const def = await bt.run({ data: fixture(), profiles: ['composite'], everyH: 4 });
  assert.notEqual(def.results[0].returnPct, res.results[0].returnPct, 'the supplied weights were really used');
});

// ---------------------------------------------------------------- review fixes
test('limit fills use the paper venue rule: one full tick through fills, the tick follows szDecimals', () => {
  const { tickSize: paperTick } = require('../engine/paper');
  const run = (szDecimals) => {
    let L, tick;
    const subs = (P) => {
      L = P * (1 - strategy.LIMIT_OFFSET);
      tick = paperTick(L, null);
      // Exactly one (significant-figure) tick through the limit, then quiet.
      return [[P, P * 1.0005, L - tick, P], ...Array.from({ length: 11 }, () => [P, P * 1.0002, P * 0.9999, P])];
    };
    const d = synth({ szDecimals, subs341: subs, bar341: (p) => { const s = subs(p); return [s[0][0], Math.max(...s.map((x) => x[1])), Math.min(...s.map((x) => x[2])), s[11][3], 1000, 10]; } });
    return { r: bt.simulate(PROF, { ...CFG, entry: 'limit', tradeTo: d.tradeFrom + H }, d), L, tick };
  };
  const a = run(null);
  assert.equal(a.r.orders.filled, 1, '>= 1 tick through fills, as in PaperVenue');
  assert.equal(a.r.tradeLog[0].entry, a.L);
  // With 5 size decimals a price near 150 may only carry 1 decimal: the tick is 0.1, so 0.01 through is not a fill.
  const b = run(5);
  assert.ok(paperTick(b.L, 5) > b.tick);
  assert.equal(b.r.orders.filled, 0);
});

test('the dataset hash covers news coverage, load errors, venue parameters and the universe mode', () => {
  const base = bt.hashRaw(clone(RAW));
  const variants = [
    (r) => { r.newsHours = 480; },
    (r) => { r.errors = [{ coin: 'SOL', what: 'funding', message: 'HTTP 429', status: 429 }]; },
    (r) => { r.coins.SOL.delisted = true; },
    (r) => { r.coins.SOL.szDecimals = 2; },
    (r) => { r.universe = { ...r.universe, mode: 'point-in-time' }; },
  ];
  for (const v of variants) { const r = clone(RAW); v(r); assert.notEqual(bt.hashRaw(r), base, v.toString()); }
  // Two datasets that simulate differently never share a hash.
  const r = clone(RAW);
  r.newsHours = 480;
  assert.notEqual(bt.buildDataset(r).newsUsed, fixture().newsUsed);
  assert.notEqual(bt.buildDataset(r).manifest.hash, fixture().manifest.hash);
});

test('a universe member with no hourly bars is a coverage gap, not "fully covered"', () => {
  const r = clone(RAW);
  r.universe = { mode: 'fixed', coins: ['BTC', 'ETH', 'SOL', 'GONE'] };
  r.schedule = [{ t: r.dataFrom, coins: ['BTC', 'ETH', 'SOL', 'GONE'] }];
  r.coins.GONE = { maxLev: 3, delisted: false, h1: [], ib: {}, funding: [] };
  const d = bt.buildDataset(r);
  assert.equal(d.manifest.complete, false);
  assert.equal(d.manifest.coins.GONE.expected1h, d.manifest.coins.GONE.inUniverseHours);
  assert.equal(d.manifest.coins.GONE.missing1h, d.manifest.coins.GONE.expected1h);
  assert.ok(d.manifest.coverage.bars1h < 0.99);
  assert.ok(d.manifest.warnings.some((w) => /GONE was in the universe for \d+ hours but Hyperliquid returned no hourly bars/.test(w)));
  // A listed coin whose bars stop early: the in-universe hours after its last bar are missing.
  const r2 = clone(RAW);
  const cut = r2.end - 2 * DAY;
  r2.coins.SOL.h1 = r2.coins.SOL.h1.filter((x) => x[0] < cut);
  const m2 = bt.buildDataset(r2).manifest;
  assert.equal(m2.coins.SOL.inUniverseWithoutBars, 48);
  assert.equal(m2.complete, false);
  // A delisted perp after its last bar no longer trades: those hours are not a gap.
  r2.coins.SOL.delisted = true;
  r2.coins.SOL.funding = r2.coins.SOL.funding.filter((x) => x[0] < cut);
  const m3 = bt.buildDataset(r2).manifest;
  assert.equal(m3.coins.SOL.missing1h, 0);
  assert.equal(m3.coins.SOL.inUniverseWithoutBars, 0);
});

test('signal parts: unknown inputs are null, never 0', () => {
  const f = bt.featAt(fixture(), 'BTC', RAW.end);
  const p = strategy.parts(f, { fundingApr: null }, undefined);
  assert.equal(p.news, null, 'unknown news');
  assert.equal(p.fund, null, 'unknown funding');
  assert.equal(typeof p.mom, 'number');
  assert.equal(strategy.parts(f, { fundingApr: 10 }, 0).news, 0, 'a live feed with no headlines passes 0 explicitly');
  const none = strategy.parts(null, {}, 0.2);
  assert.equal(none.mom, null, 'no features and no 24h change: momentum unknown');
  assert.equal(none.rsi, null);
  assert.equal(strategy.parts(null, { chg24h: 6 }, 0).mom, 0.25);
  assert.equal(strategy.score(p, strategy.FIXED_WEIGHTS.w), null, 'a score that needs an unknown input is skipped');
});

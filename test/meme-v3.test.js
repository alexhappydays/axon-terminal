'use strict';
// Memecoin strategy v3: live features from the desk's own history, faster exits, the adaptive layer,
// faster discovery and refresh cadence, and Jupiter's budget following the key.
const test = require('node:test');
const assert = require('node:assert/strict');
const strat = require('../engine/solana/strategy');
const { Adaptive, overridesFor, HORIZON_MS } = require('../engine/solana/adaptive');
const { SolanaData } = require('../engine/solana/data');
const { MemeDesk } = require('../engine/solana/desk');
const { SolMock, token, trackOrders, memStore } = require('./harness/solana-mock');

const NOW = 1_800_000_000_000;
const snap = (o = {}, t = NOW) => ({
  pair: 'P', dex: 'pumpswap', mint: 'M', symbol: 'TKN', name: 'Token', quote: 'SOL', priceUsd: 0.01, priceNative: 0.0001, liq: 150000, fdv: 1.2e6, mcap: 1.2e6,
  created: t - 300 * 60000, txns: { m5: { buys: 120, sells: 60 }, h1: { buys: 900, sells: 700 } }, vol: { m5: 40000, h1: 150000 }, chg: { m5: 6, h1: 12, h6: 20, h24: 40 }, url: null, t, ...o,
});
/** History every 4 s over `secs`, price from fn(secondsAgo), liquidity from liq(secondsAgo). */
const series = (secs, price, liq = () => 150000) => {
  const out = [];
  for (let s = secs; s >= 0; s -= 4) out.push(snap({ priceNative: price(s), liq: liq(s) }, NOW - s * 1000));
  return out;
};

test('live features: 1- and 3-minute change, distance from the 5-minute high, liquidity trend', () => {
  const h = series(300, (s) => (s > 120 ? 0.0001 : 0.00012), (s) => (s >= 180 ? 200000 : 150000));
  const L = strat.liveFeatures(h, NOW);
  assert.ok(Math.abs(L.r60) < 1e-9, 'flat over the last minute');
  assert.ok(Math.abs(L.r180 - 20) < 1e-6, '+20% over 3 minutes');
  assert.equal(L.drawFromHigh, 0);
  assert.ok(Math.abs(L.liqTrend + 25) < 1e-6, 'liquidity -25% in 3 minutes');
  assert.equal(strat.liveFeatures([], NOW).r60, null);
});

test('entries: a fading spike, a falling last minute or draining liquidity are refused even when the 5-minute window looks great', () => {
  const ok = strat.evaluate(series(120, (s) => 0.0001 * (1 + (120 - s) / 2000)), {}, NOW);
  assert.equal(ok.pass, true, ok.reasons.join('; '));
  assert.ok(ok.reasons.some((r) => /^live:/.test(r)));
  const spike = strat.evaluate(series(120, (s) => (s <= 40 && s > 8 ? 0.00013 : s <= 8 ? 0.000115 : 0.0001)), {}, NOW);
  assert.equal(spike.pass, false);
  assert.match(spike.reasons.join(), /below its 5-minute high|last minute/);
  const falling = strat.evaluate(series(120, (s) => 0.0001 * (1 + s / 3000)), {}, NOW);
  assert.match(falling.reasons.join(), /momentum fading now/);
  const drain = strat.evaluate(series(200, (s) => 0.0001 * (1 + (200 - s) / 4000), (s) => (s > 150 ? 200000 : 150000)), {}, NOW);
  assert.match(drain.reasons.join(), /draining/);
  const young = strat.evaluate(series(20, () => 0.0001), { confirmGapMs: 0 }, NOW);
  assert.match(young.reasons.join(), /awaiting live data/);
});

test('exits v3: breakeven lock, momentum died, liquidity drain, 30-minute time stop', () => {
  const pos = { cost: 100_000_000n, peak: 100_000_000n, opened: NOW - 60000, entryLiq: 100000 };
  const e = (v, o = {}, x = {}) => strat.decideExit({ ...pos, ...o }, { value: v, liq: 100000, now: NOW, noRoute: 0, ...x }, {});
  assert.match(e(100_500_000n, { peak: 114_000_000n }), /BREAKEVEN_LOCK/);
  assert.equal(e(108_000_000n, { peak: 114_000_000n }), null);
  assert.match(e(97_000_000n, { opened: NOW - 9 * 60000 }, { live: { r180: -8, liqTrend: 0 } }), /MOMENTUM_DIED/);
  assert.equal(e(97_000_000n, { opened: NOW - 5 * 60000 }, { live: { r180: -8, liqTrend: 0 } }), null, 'not before 8 minutes');
  assert.match(e(101_000_000n, {}, { live: { r180: 0, liqTrend: -30 } }), /LIQUIDITY_DRAIN/);
  assert.match(e(101_000_000n, {}, { now: NOW + 31 * 60000 }), /TIME_STOP/);
});

test('adaptive: losing signals tighten one level at a time (3-minute hysteresis); winners in a strong tape relax; bounds hold', () => {
  const a = new Adaptive();
  const hist = new Map();
  for (let i = 0; i < 10; i++) {
    const m = `L${i}`, t0 = NOW + i * 1000;
    assert.equal(a.signal(m, m, 1, t0), true);
    assert.equal(a.signal(m, m, 1, t0 + 5000), false, 'one sample per mint per horizon');
    hist.set(m, [{ t: t0, priceNative: 1 }, { t: t0 + HORIZON_MS + 4000, priceNative: 0.9 }]);
  }
  a.resolve((m) => hist.get(m), NOW + HORIZON_MS + 20000);
  assert.equal(a.outcomes.length, 10);
  assert.equal(a.stats().median, -13);
  let u = a.update(NOW + HORIZON_MS + 20000);
  assert.equal(u.changed, true); assert.equal(a.level, 1, 'one step, not straight to DEFENSIVE');
  u = a.update(NOW + HORIZON_MS + 60000);
  assert.equal(a.level, 1, 'hysteresis');
  a.update(NOW + HORIZON_MS + 4 * 60000);
  assert.equal(a.level, 2);
  const base = strat.clampCfg({});
  const tight = strat.clampCfg(a.apply(base));
  assert.ok(tight.minScore >= 65 && tight.minR60Pct >= 1.5 && tight.minM5BuySell > base.minM5BuySell);
  assert.equal(tight.minPairAgeMin, base.minPairAgeMin, 'never touches pair age');
  assert.equal(tight.maxDrawdownSinceLaunchPct, base.maxDrawdownSinceLaunchPct, 'never touches the survivor filter');
  const relaxed = overridesFor(-1, base);
  assert.ok(!('minPairAgeMin' in relaxed) && !('maxDrawdownSinceLaunchPct' in relaxed) && !('minLiqUsd' in relaxed));
  const b = new Adaptive(JSON.parse(JSON.stringify(a)));
  assert.equal(b.level, 2); assert.equal(b.outcomes.length, 10);

  const w = new Adaptive();
  for (let i = 0; i < 10; i++) w.outcomes.push({ t: NOW, ret: 12, net: 9 });
  w.setBreadth(Array.from({ length: 20 }, (_, i) => ({ chg: { m5: i < 14 ? 3 : -1 } })));
  w.update(NOW);
  assert.equal(w.level, -1, 'HOT');
  const weak = new Adaptive();
  weak.setBreadth(Array.from({ length: 20 }, (_, i) => ({ chg: { m5: i < 3 ? 3 : -1 } })));
  weak.update(NOW);
  assert.equal(weak.level, 1, 'weak breadth alone is enough for CAUTIOUS');
});

test('discovery asks for what is trending NOW (5m) first, then 1h and 24h, one request per call', async () => {
  const urls = [];
  const d = new SolanaData({ request: async (o) => { urls.push(o.url); return { data: { data: [] } }; }, now: () => NOW });
  await d.trending(NOW);
  await d.trending(NOW + 2000);
  await d.trending(NOW + 11000);
  await d.trending(NOW + 22000);
  assert.deepEqual(urls.map((u) => new URL(u).searchParams.get('duration')), ['5m', '1h', '24h']);
  await d.trending(NOW + 61000);
  assert.equal(new URL(urls[3]).searchParams.get('duration'), '5m');
});

test('Jupiter budget follows the key: 55/min with a key (free key = 60), 28 without', () => {
  let key = null;
  const d = new SolanaData({ getConfig: () => ({ jupKey: key }), request: async () => ({ data: {} }) });
  d.syncJupBudget(); assert.equal(d.jupBudget, 28);
  key = 'k'; d.syncJupBudget(); assert.equal(d.jupBudget, 55);
});

test('desk: the hot set refreshes between full refreshes, and the adaptive level is visible', async () => {
  const store = memStore();
  store.save('meme', { strategy: { confirmGapMs: 0, liveMinSpanMs: 0 } });
  const cold = Array.from({ length: 5 }, (_, i) => token({ mint: `Cold${i}${'1'.repeat(39 - String(i).length)}`, symbol: `C${i}`, ageMin: 10 }));
  const mock = trackOrders(new SolMock([token(), ...cold]));
  const desk = new MemeDesk({ store, dataDir: null, getSecret: (n) => (n === 'solRpc' ? 'https://rpc.test' : null), emit: () => {}, audit: () => {}, log: () => {}, request: mock.request });
  await desk.probe(); await desk.discover();
  await desk.refresh();                       // full
  const fullCall = mock.calls.filter((c) => c.includes('/tokens/v1/')).length;
  assert.ok(fullCall >= 1);
  assert.ok(desk.hot.size >= 1 && desk.hot.size < desk.tracked.size, `hot ${desk.hot.size} of ${desk.tracked.size}`);
  const st = desk.status();
  assert.equal(st.adaptive.name, 'NORMAL');
  assert.equal(st.cadence.hotMs, 4000);
  assert.equal(st.cadence.fullMs, 12000);
  assert.equal(desk.configure({ adaptive: false }).ok, true);
  assert.equal(desk.status().adaptive.enabled, false);
});

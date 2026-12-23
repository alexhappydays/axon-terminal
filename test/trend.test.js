'use strict';
// TREND desk: signal, sizing, backtest, the paper book against a fake market hub, and the control-plane
// change (an unclean stop no longer freezes the paper books).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const L = require('../engine/trend/logic');
const { TrendDesk } = require('../engine/trend/desk');

const memStore = (init = {}) => { const m = { ...init }; return { load: (k, d) => (k in m ? JSON.parse(JSON.stringify(m[k])) : d), save: (k, v) => { m[k] = JSON.parse(JSON.stringify(v)); }, m }; };
const DAY = 86400e3;
/** n daily closes growing by g per day with a small wiggle (non-zero volatility). */
const series = (n, g, p0 = 100) => Array.from({ length: n }, (_, i) => p0 * (1 + g) ** i * (1 + (i % 2 ? 0.01 : -0.01)));

test('signal: five votes, long/short vs long-only, needs 101 closed days', () => {
  assert.equal(L.signal(series(100, 0.01), true), null);
  const up = L.signal(series(150, 0.01), true);
  assert.equal(up.score, 1); assert.deepEqual(Object.keys(up.votes), ['sma20', 'sma50', 'sma100', 'mom30', 'mom90']);
  assert.ok(up.vol > 0.2 && up.vol < 0.5);
  assert.equal(L.signal(series(150, -0.01), true).score, -1);
  assert.equal(L.signal(series(150, -0.01), false).score, 0);
});

test('targets: vol-scaled, split across coins, gross capped', () => {
  const s = { A: { score: 1, vol: 0.3 }, B: { score: -1, vol: 0.6 }, C: null };
  const t = L.targets(s, { volTarget: 0.6, maxGross: 2 });
  assert.ok(Math.abs(t.weights.A - 1) < 1e-12);          // 0.6/0.3/2 coins
  assert.ok(Math.abs(t.weights.B + 0.5) < 1e-12);
  assert.equal(t.weights.C, 0);
  const capped = L.targets({ A: { score: 1, vol: 0.1 } }, { volTarget: 0.6, maxGross: 2 });
  assert.equal(capped.weights.A, 2); assert.equal(capped.gross, 2);
  assert.equal(L.clampCfg({ maxGross: 10 }).maxGross, 3);
  assert.equal(L.clampCfg({ volTarget: 9 }).volTarget, 1.5);
});

test('backtest: trades a steady trend profitably and charges costs', () => {
  const mk = (g) => series(400, g).map((c, i) => ({ t: Date.UTC(2020, 0, 1) + i * DAY, c }));
  const up = L.backtest({ X: mk(0.004) }, { longShort: true, volTarget: 0.6, maxGross: 2, minTradeFrac: 0 });
  assert.ok(up.stats.total > 0.3, `trend up made ${up.stats.total}`);
  const free = L.backtest({ X: mk(0.004) }, { longShort: true, volTarget: 0.6, maxGross: 2, minTradeFrac: 0 }, { costs: { tradeFrac: 0, fundLongApr: 0, fundShortApr: 0 } });
  assert.ok(free.stats.total > up.stats.total, 'costs reduce the result');
  const down = L.backtest({ X: mk(-0.004) }, { longShort: false, volTarget: 0.6, maxGross: 2, minTradeFrac: 0 });
  assert.ok(Math.abs(down.stats.total) < 0.01, 'long-only stays out of a downtrend');
});

test('recorded research matches the backtest script on the stored settings', () => {
  const R = require('../engine/trend/research');
  assert.equal(R.majors.cfg, 'long/short · vol target 60% · gross <= 2x · skip changes < 10%');
  assert.deepEqual({ ...L.DEFAULTS.majors }, { enabled: true, longShort: true, volTarget: 0.6, maxGross: 2, minTradeFrac: 0.1, startCash: 10000 });
  assert.equal(L.DEFAULTS.memes.longShort, true); assert.equal(L.DEFAULTS.memes.maxGross, 1);
});

/* ------------------------------------------------------------------ desk */
function rig({ mids = { BTC: 100, ETH: 100, SOL: 100 }, days = 150, g = { BTC: 0.01, ETH: -0.01, SOL: 0.01 }, listed = ['BTC', 'ETH', 'SOL', 'DOGE'], killed = false, funding = 0.00001 } = {}) {
  let now = Date.parse('2026-12-18T00:10:00Z');
  const calls = [];
  const hub = {
    registry: { perp: (c) => (listed.includes(c) ? { coin: c } : null) },
    numericMids: () => ({ ...mids }),
    ctx: () => Object.fromEntries(Object.keys(mids).map((c) => [c, { fundingHr: funding }])),
    history: async (key, tf, o) => {
      calls.push({ key, tf, o });
      const coin = key.slice(3);
      const n = coin === 'DOGE' ? 40 : days;
      const closes = series(n, g[coin] ?? 0.01);
      const t0 = Date.parse('2026-12-18T00:00:00Z') - n * DAY;
      return { bars: [...closes.map((c, i) => ({ t: t0 + i * DAY, c, closed: true })), { t: Date.parse('2026-12-18T00:00:00Z'), c: 1, closed: false }] };
    },
  };
  const store = memStore();
  const alerts = [];
  const d = new TrendDesk({ store, hub, killed: () => killed, now: () => now, alert: (k, t, b) => alerts.push([t, b]) });
  return { d, store, calls, alerts, set: (t) => { now = t; }, get now() { return now; } };
}

test('desk: daily rebalance on closed candles builds long/short majors; memes too young here', async () => {
  const r = rig();
  await r.d.tick();
  const M = r.d.b.sleeves.majors;
  assert.equal(M.lastRebal, '2026-12-18');
  assert.ok(M.pos.BTC.qty > 0 && M.pos.SOL.qty > 0, 'longs in the uptrends');
  assert.ok(M.pos.ETH.qty < 0, 'short in the downtrend (long/short sleeve)');
  const gross = Object.values(M.pos).reduce((a, p) => a + Math.abs(p.qty * 100), 0);
  assert.ok(gross <= 2 * 10000 + 1e-6, `gross ${gross} within 2x`);
  for (const c of r.calls) assert.equal(c.tf, '1d');
  const Me = r.d.b.sleeves.memes;
  assert.deepEqual(Object.keys(Me.pos), [], 'DOGE has 40 days: too new, no position');
  assert.match(r.d.b.log.map((l) => l.msg).join('\n'), /not enough history: DOGE \(40 days\)/);
  // Fees charged; nothing more until tomorrow.
  assert.ok(M.feesPaid > 0);
  const n = M.trades.length;
  r.set(r.now + 3600e3); await r.d.tick();
  assert.equal(M.trades.length, n);
  assert.ok(r.alerts.length >= 1);
});

test('desk: funding accrues hourly at the live rate; longs pay, shorts receive', async () => {
  const r = rig();
  await r.d.tick();
  const M = r.d.b.sleeves.majors;
  const cash0 = M.cash, net = Object.values(M.pos).reduce((a, p) => a + p.qty * 100, 0);
  r.set(r.now + 3 * 3600e3); await r.d.tick();
  assert.ok(Math.abs((cash0 - M.cash) - net * 0.00001 * 3) < 1e-6);
});

test('desk: overlapping ticks rebalance once; kill switch skips the rebalance; settings user-only and clamped', async () => {
  const r = rig();
  await Promise.all([r.d.tick(), r.d.tick(), r.d.tick()]);
  const n = r.d.b.sleeves.majors.trades.length;
  assert.ok(n > 0 && n <= 3);
  const k = rig({ killed: true });
  await k.d.tick();
  assert.deepEqual(k.d.b.sleeves.majors.pos, {});
  assert.match(k.d.b.log.map((l) => l.msg).join('\n'), /kill switch/);
  assert.equal(r.d.configure({ majors: { maxGross: 9 } }, 'agent').ok, false);
  r.d.configure({ majors: { maxGross: 9, volTarget: 0.01 } }, 'user');
  assert.equal(r.d.cfg.majors.maxGross, 3); assert.equal(r.d.cfg.majors.volTarget, 0.1);
});

test('desk: research re-runs the backtest on Hyperliquid history for both sleeves', async () => {
  const r = rig();
  await r.d.tick();
  const R = r.d.research;
  assert.ok(R.at);
  assert.ok(R.sleeves.majors.stats && R.sleeves.majors.coins.BTC.days === 150);
  assert.ok(r.calls.some((c) => c.o.limit === 5000));
  const st = r.d.status();
  assert.equal(st.sleeves.majors.record.id, 'trend-majors');
  assert.ok(st.sleeves.majors.signals.sigs.BTC.score === 1);
});

/* ------------------------------------------------------------------ control plane */
test('control: with haltOnUncleanShutdown false an unclean stop does not pause, and an old unclean pause is cleared', () => {
  const Control = require('../engine/control');
  const { Store } = require('../engine/store');
  const C = Control.Control || Control;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axctl-'));
  const a = new C({ store: new Store(dir, null) });        // crash: no markCleanStop()
  void a;
  const b = new C({ store: new Store(dir, null) });         // default: halts
  assert.equal(b.paused, true);
  const c = new C({ store: new Store(dir, null), haltOnUncleanShutdown: false });
  assert.equal(c.paused, false, 'the leftover unclean pause is cleared');
  const userPause = new C({ store: new Store(dir, null), haltOnUncleanShutdown: false });
  userPause.pause('paused by the user', 'user');
  const d = new C({ store: new Store(dir, null), haltOnUncleanShutdown: false });
  assert.equal(d.paused, true, 'a pause a person set is kept');
});

test('review fixes: a data failure never closes a position; stale bars hold; a held coin without a live price keeps its mark', async () => {
  const r = rig();
  await r.d.tick();
  const M = r.d.b.sleeves.majors;
  const before = JSON.stringify(M.pos);
  // Next day: history for BTC fails, ETH is stale, SOL has no live mid.
  r.set(r.now + DAY);
  const orig = r.d.hub.history;
  r.d.hub.history = async (key, tf, o) => {
    if (key === 'hl:BTC') throw new Error('network');
    const x = await orig(key, tf, o);
    if (key === 'hl:ETH') x.bars = x.bars.slice(0, -3);
    return x;
  };
  const mids0 = r.d.hub.numericMids;
  r.d.hub.numericMids = () => { const m = mids0(); delete m.SOL; return m; };
  await r.d.tick();
  const after = JSON.parse(JSON.stringify(M.pos));
  assert.equal(after.BTC.qty, JSON.parse(before).BTC.qty, 'BTC kept on a history error');
  assert.equal(after.ETH.qty, JSON.parse(before).ETH.qty, 'ETH kept on stale bars');
  assert.equal(after.SOL.qty, JSON.parse(before).SOL.qty, 'SOL kept without a live price');
  assert.ok(r.d.equity('majors', r.d.hub.numericMids()) != null, 'equity still marked (last SOL mid)');
  assert.match(r.d.b.log.map((l) => l.msg).join('\n'), /BTC \(no data: left as is\).*ETH \(stale data: left as is\)/s);
});

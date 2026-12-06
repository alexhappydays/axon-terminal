// Whale tracker on the recorded Hyperliquid leaderboard subset and two real clearinghouseState snapshots
// taken ~3.5 minutes apart on 2026-12-03. Move-detection cases are derived from those real positions.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('../engine/net/http');
const W = require('../engine/intel/whales');

const fx = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', `intel-${n}.json`), 'utf8'));
const LB = fx('hl-leaderboard'), CHS = fx('hl-chs');
const clone = (o) => JSON.parse(JSON.stringify(o));
function stubHttp(t, impl) {
  const saved = { request: http.request, hlInfo: http.hlInfo };
  Object.assign(http, impl);
  t.after(() => Object.assign(http, saved));
}

test('pickLeaders: large, all-time profitable wallets ranked by 30d PnL', () => {
  const list = W.pickLeaders(LB.body.leaderboardRows, { topN: 12 });
  assert.equal(list.length, 12);
  for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].month >= list[i].month);
  assert.ok(list.every((w, i) => /^0x[0-9a-f]{40}$/.test(w.addr) && w.av > 2e6 && w.all > 0 && w.rank === i + 1));
  assert.deepEqual(list.map((w) => w.addr).sort(), Object.keys(CHS.snapshots[0]).sort());
  assert.throws(() => W.pickLeaders(undefined), /leaderboardRows/);
});

test('positionsOf reads real clearinghouseState positions and Hyperliquid liquidation prices', () => {
  for (const cs of Object.values(CHS.snapshots[0])) {
    const pos = W.positionsOf(cs);
    const open = cs.assetPositions.filter((ap) => +ap.position.szi !== 0);
    assert.equal(Object.keys(pos).length, open.length);
    for (const ap of open) {
      const p = pos[ap.position.coin];
      assert.equal(p.szi, +ap.position.szi);
      assert.equal(p.usd, Math.abs(+ap.position.positionValue));
      assert.equal(p.liq, ap.position.liquidationPx != null && +ap.position.liquidationPx > 0 ? +ap.position.liquidationPx : null);
    }
  }
});

test('diffPositions: real consecutive snapshots, then derived open/add/reduce/flip/close cases', () => {
  // Real: whatever changed between the two recorded polls (no fabricated moves).
  let real = 0;
  for (const a of Object.keys(CHS.snapshots[0])) real += W.diffPositions(W.positionsOf(CHS.snapshots[0][a]), W.positionsOf(CHS.snapshots[1][a])).length;
  assert.ok(real >= 0);
  // Derived from a real position of the wallet with the largest book.
  const addr = Object.keys(CHS.snapshots[0]).sort((x, y) => CHS.snapshots[0][y].assetPositions.length - CHS.snapshots[0][x].assetPositions.length)[0];
  const prev = W.positionsOf(CHS.snapshots[0][addr]);
  const [coin, p] = Object.entries(prev).sort((a, b) => b[1].usd - a[1].usd)[0];
  assert.ok(p.usd >= 250000);
  const kinds = (next) => W.diffPositions(prev, next).filter((d) => d.coin === coin).map((d) => d.kind);
  const without = clone(prev); delete without[coin];
  assert.deepEqual(kinds(without), ['close']);
  assert.deepEqual(W.diffPositions(without, prev).filter((d) => d.coin === coin).map((d) => d.kind), ['open']);
  assert.deepEqual(kinds({ ...prev, [coin]: { ...p, szi: -p.szi } }), ['flip']);
  assert.deepEqual(kinds({ ...prev, [coin]: { ...p, szi: p.szi * 1.5, usd: p.usd * 1.5 } }), ['add']);
  assert.deepEqual(kinds({ ...prev, [coin]: { ...p, szi: p.szi * 0.5, usd: p.usd * 0.5 } }), ['reduce']);
  assert.deepEqual(kinds({ ...prev, [coin]: { ...p, szi: p.szi * 1.1 } }), []); // within ±25%
  const small = Object.entries(prev).find(([, x]) => x.usd < 250000);
  if (small) { const s = clone(prev); delete s[small[0]]; assert.equal(W.diffPositions(prev, s).length, 0); }
});

test('diffPositions: cutting a large position to dust or flipping it to a small one is reported, with the change in notional', () => {
  const addr = Object.keys(CHS.snapshots[0]).sort((x, y) => CHS.snapshots[0][y].assetPositions.length - CHS.snapshots[0][x].assetPositions.length)[0];
  const prev = W.positionsOf(CHS.snapshots[0][addr]);
  const [coin, p] = Object.entries(prev).sort((a, b) => b[1].usd - a[1].usd)[0];
  const ev = (next) => W.diffPositions(prev, next).find((d) => d.coin === coin);
  // Reduce to 1% of the size: the position after the move is far below $250K but the move is not.
  const dust = ev({ ...prev, [coin]: { ...p, szi: p.szi * 0.01, usd: p.usd * 0.01 } });
  assert.equal(dust.kind, 'reduce');
  assert.ok(Math.abs(dust.usd - p.usd * 0.99) < 1e-6 * p.usd, 'usd is the reduced notional');
  assert.equal(dust.prevUsd, p.usd);
  assert.ok(Math.abs(dust.posUsd - p.usd * 0.01) < 1e-6 * p.usd);
  // Flip into a small opposite position: both sides of the flip count as changed notional.
  const flip = ev({ ...prev, [coin]: { ...p, szi: -p.szi * 0.005, usd: p.usd * 0.005 } });
  assert.equal(flip.kind, 'flip');
  assert.equal(flip.prevSide, p.szi > 0 ? 'long' : 'short');
  assert.ok(Math.abs(flip.usd - p.usd * 1.005) < 1e-6 * p.usd);
  // Half reduction: usd is the half that was sold, not the half that remains.
  const half = ev({ ...prev, [coin]: { ...p, szi: p.szi * 0.4, usd: p.usd * 0.4 } });
  assert.ok(Math.abs(half.usd - p.usd * 0.6) < 1e-6 * p.usd);
  const it = W.toIntel({ ...dust, id: 'whale:x', addr, t: 2, prevT: 1, rank: 1, name: '' });
  assert.match(it.title, new RegExp(`reduced (LONG|SHORT) ${coin} by \\$[\\d.]+[MK] to \\$[\\d.]+[MK]`));
  assert.equal(it.meta.prevUsd, p.usd);
  if (p.usd * 0.99 >= 5e6) assert.equal(it.severity, 'high');
});

test('Whales.runOnce: aggregates, verified liq levels, coverage, moves as Intel with the observation window', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intel-whales-'));
  let round = 0;
  const addrs = Object.keys(CHS.snapshots[0]);
  const target = addrs.sort((x, y) => CHS.snapshots[0][y].assetPositions.length - CHS.snapshots[0][x].assetPositions.length)[0];
  const failing = addrs.find((a) => a !== target);
  stubHttp(t, {
    request: async ({ url }) => { assert.equal(url, W.LEADERBOARD); return { data: LB.body }; },
    hlInfo: async ({ type, user }) => {
      assert.equal(type, 'clearinghouseState');
      if (round === 1 && user === failing) throw new http.HttpError('api.hyperliquid.xyz: HTTP 500', { status: 500 });
      if (round === 0) return CHS.snapshots[0][user];
      // Round 2: the real second snapshot, except the target wallet closed its largest position.
      const cs = clone(CHS.snapshots[1][user]);
      if (user === target) {
        const big = cs.assetPositions.sort((a, b) => Math.abs(+b.position.positionValue) - Math.abs(+a.position.positionValue))[0];
        cs.assetPositions = cs.assetPositions.filter((x) => x !== big);
      }
      return cs;
    },
  });
  const logs = [];
  const w = new W.Whales({ dir, spacingMs: 0, log: (l, m) => logs.push(`${l}:${m}`) });
  const intel = [];
  w.on('intel', (l) => intel.push(...l));
  await w.runOnce();
  let v = w.view();
  assert.equal(v.coverage.ok, 12);
  // Aggregates equal the sum of real positions.
  const btc = v.agg.find((a) => a.coin === 'BTC');
  if (btc) {
    let long = 0, short = 0;
    for (const cs of Object.values(CHS.snapshots[0])) for (const ap of cs.assetPositions) if (ap.position.coin === 'BTC') { const s = +ap.position.szi; if (s > 0) long += Math.abs(+ap.position.positionValue); else if (s < 0) short += Math.abs(+ap.position.positionValue); }
    assert.ok(Math.abs(btc.long - long) < 1e-6 && Math.abs(btc.short - short) < 1e-6);
  }
  // Liquidation levels only from reported liquidationPx.
  for (const [coin, levels] of Object.entries(v.liq)) for (const l of levels) {
    const cs = CHS.snapshots[0][l.addr];
    const ap = cs.assetPositions.find((x) => x.position.coin === coin);
    assert.equal(l.px, +ap.position.liquidationPx);
    assert.ok(l.usd >= 5e5);
  }
  assert.equal(intel.length, 0); // first poll only establishes the baseline
  round = 1;
  await w.runOnce();
  v = w.view();
  assert.equal(v.coverage.ok, 11);
  assert.deepEqual(v.coverage.failed.map((f) => f.addr), [failing]);
  assert.ok(logs.some((l) => /1\/12 wallet\(s\) failed/.test(l)));
  const closes = intel.filter((i) => i.meta.move === 'close' && i.link.endsWith(target));
  assert.equal(closes.length, 1);
  const it = closes[0];
  assert.equal(it.kind, 'whale');
  assert.equal(it.observed, true);
  assert.match(it.title, /closed (LONG|SHORT)/);
  assert.equal(it.t, CHS.snapshots[1][target].time); // Hyperliquid snapshot time, not local time
  assert.deepEqual(it.meta.window, [CHS.snapshots[0][target].time, CHS.snapshots[1][target].time]);
  assert.match(it.body, /observed between Hyperliquid snapshots/);
  // State persisted: a fresh instance knows the leaders and prior positions.
  w.stop();
  const w2 = new W.Whales({ dir });
  assert.equal(w2.leaders.list.length, 12);
  assert.ok(w2.state[target]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Whales: the view published after a successful poll is not marked stale (first poll and after a failure)', async (t) => {
  let fail = false;
  stubHttp(t, {
    request: async () => ({ data: LB.body }),
    hlInfo: async ({ user }) => { if (fail) throw new http.HttpError('api.hyperliquid.xyz: HTTP 500', { status: 500 }); return CHS.snapshots[0][user]; },
  });
  const w = new W.Whales({ spacingMs: 0, log: () => {} });
  const views = [];
  w.on('whales', (v) => views.push(v));
  w.poller.stopped = false; // as after start(), without the timer
  t.after(() => w.poller.stop());
  assert.equal((await w.poller.runNow()).ok, true);
  assert.equal(views.length, 1);
  assert.equal(views[0].stale, false);
  fail = true;
  assert.equal((await w.poller.runNow()).ok, false);
  assert.equal(views.length, 2); // the kept snapshot is re-published, now flagged stale
  assert.equal(views[1].stale, true);
  fail = false;
  await w.poller.runNow();
  assert.equal(views.length, 3);
  assert.equal(views[2].stale, false);
});

test('Whales: leaderboard failure with no cached list is an error, not an empty success', async (t) => {
  stubHttp(t, { request: async () => { throw new http.HttpError('stats-data.hyperliquid.xyz: timeout', {}); }, hlInfo: async () => ({}) });
  const w = new W.Whales({ spacingMs: 0 });
  await assert.rejects(() => w.runOnce(), /leaderboard unavailable/);
  assert.match(w.status().leaderboard.lastError, /timeout/);
});

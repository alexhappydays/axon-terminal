// LiquidityWatch (engine/market/liqwatch.js): one watch at a time, real feeds only, stale marking,
// footprint rebuilt from held trades, idle stop.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { LiquidityWatch, niceStep } = require('../engine/market/liqwatch');

function fakeHub({ live = true } = {}) {
  const tradeSubs = new Map();
  const venue = { isLive: () => live };
  return {
    venue,
    candles: { parseKey: (k) => { const [v, m] = k.split(':'); return { v, venue, market: m }; } },
    subscribeTrades: (k, fn) => { tradeSubs.set(k, fn); return () => tradeSubs.delete(k); },
    recentTrades: async () => ({ trades: [{ t: 1000, p: 100, q: 1, side: 'buy', id: 1, k: 'hl:BTC' }], from: 1000 }),
    watchBook: () => () => {},
    push: (k, tr) => tradeSubs.get(k)(tr),
    tradeSubs,
  };
}
const tick = () => new Promise((r) => setImmediate(r));

test('niceStep picks 1/2/2.5/5 x 10^k at or above the target', () => {
  assert.equal(niceStep(44000, 1), 5);       // 4.4 -> 5
  assert.equal(niceStep(1300, 1), 0.2);      // 0.13 -> 0.2
  assert.equal(niceStep(100, 1), 0.01);
  assert.equal(niceStep(0, 1), null);
});

test('Hyperliquid: aggregated REST book polled, marked stale when the venue is down, trades and seed reach the footprint', async () => {
  let t = 5000, live = true, calls = [];
  const hub = fakeHub();
  hub.venue.isLive = () => live;
  const w = new LiquidityWatch({ hub, now: () => t, pollMs: 1e9, info: async (body) => { calls.push(body); return { time: t, levels: [[{ px: '99', sz: '2' }], [{ px: '101', sz: '1' }]] }; } });
  w.watch({ key: 'hl:BTC', res: 'coarse' });
  await tick(); await tick();
  assert.deepEqual(calls[0], { type: 'l2Book', coin: 'BTC', nSigFigs: 3 });
  const h = w.heatmap('hl:BTC');
  assert.equal(h.ok, true);
  assert.equal(h.columns.length, 1);
  assert.equal(h.snapshot.mid, 100);
  hub.push('hl:BTC', { t: 6000, p: 100, q: 2, side: 'sell', id: 7, k: 'hl:BTC' });
  const f = w.footprint('hl:BTC', { tf: '1m' });
  assert.equal(f.ok, true);
  assert.equal(f.candles.length, 1);
  assert.equal(f.candles[0].buy, 1, 'the seeded trade'); assert.equal(f.candles[0].sell, 2, 'the live trade');
  // Venue down: the next book is kept but stale, and the summary still points at the last live one.
  live = false; t = 9000;
  w.stop();
  w.watch({ key: 'hl:BTC', res: 'coarse' });
  await tick(); await tick();
  assert.equal(w.heatmap('hl:BTC').columns[0].stale, true);
  assert.equal(w.heatmap('hl:BTC').snapshot.available, false);
  assert.equal(w.heatmap('hl:ETH').ok, false, 'only the watched market answers');
  w.stop();
});

test('a failed book request is reported, not hidden; switching markets replaces the watch', async () => {
  const hub = fakeHub();
  const w = new LiquidityWatch({ hub, pollMs: 1e9, info: async () => { throw new Error('HTTP 429'); } });
  w.watch({ key: 'hl:SOL' });
  await tick(); await tick();
  assert.match(w.status().error, /429/);
  assert.equal(w.heatmap('hl:SOL').columns.length, 0);
  w.watch({ key: 'hl:ETH' });
  assert.equal(w.status().key, 'hl:ETH');
  assert.equal(hub.tradeSubs.has('hl:SOL'), false, 'the old trade subscription is released');
  w.stop();
  assert.equal(w.status().watching, false);
});

test('the watch stops itself when nobody asks for it', async () => {
  let t = 0;
  const hub = fakeHub();
  const w = new LiquidityWatch({ hub, now: () => t, pollMs: 1, idleMs: 1000, info: async () => ({ time: t || 1, levels: [[{ px: '99', sz: '1' }], [{ px: '101', sz: '1' }]] }) });
  w.watch({ key: 'hl:BTC' });
  await tick();
  t = 5000;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(w.status().watching, false);
});

test('the hub can be supplied later (the engine builds it after the watcher)', async () => {
  let hub = null;
  const w = new LiquidityWatch({ hub: () => hub, pollMs: 1e9, info: async () => ({ time: 1, levels: [[{ px: '99', sz: '1' }], [{ px: '101', sz: '1' }]] }) });
  assert.throws(() => w.watch({ key: 'hl:BTC' }), /still starting/);
  hub = fakeHub();
  w.watch({ key: 'hl:BTC' });
  await tick(); await tick();
  assert.equal(w.heatmap('hl:BTC').columns.length, 1);
  w.stop();
});

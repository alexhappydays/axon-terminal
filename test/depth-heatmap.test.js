// LIQ heatmap (engine/market/depth.js): snapshot replay, gaps, crossed books, trades, bands and walls.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DepthHeatmap, bandDepth } = require('../engine/market/depth');

const book = (t, bids, asks, extra = {}) => ({ t, bids, asks, src: 'fixture', ...extra });

test('a known replay is reconstructed exactly: notional per level, mid, spread and band sums', () => {
  const h = new DepthHeatmap({ key: 'hl:BTC' });
  const c = h.addBook(book(1000, [[99, 2], [98, 1]], [[101, 1], [102, 3]]));
  assert.equal(c.mid, 100);
  assert.equal(c.spreadBps, 200);
  assert.deepEqual([...c.bids], [[99, 198], [98, 98]]);
  assert.deepEqual([...c.asks], [[101, 101], [102, 306]]);
  const b = bandDepth(c.bids, c.asks, 100, 150);          // ±1.5%: 99 and 101 only
  assert.equal(b.bidUsd, 198); assert.equal(b.askUsd, 101);
  assert.ok(Math.abs(b.imbalance - (198 - 101) / (198 + 101)) < 1e-12);
  const cols = h.columns();
  assert.deepEqual(cols[0].levels, [[98, 98, 0], [99, 198, 0], [101, 0, 101], [102, 0, 306]]);
  // Bucket sums equal the source sums.
  const src = 2 * 99 + 98 + 101 + 3 * 102;
  assert.equal(cols[0].levels.reduce((s, l) => s + l[1] + l[2], 0), src);
});

test('older, empty, malformed and crossed snapshots are refused, never stored', () => {
  const h = new DepthHeatmap();
  assert.ok(h.addBook(book(2000, [[99, 1]], [[101, 1]])));
  assert.equal(h.addBook(book(1999, [[99, 1]], [[101, 1]])), null, 'out of order');
  assert.equal(h.addBook(book(2000, [[99, 1]], [[101, 1]])), null, 'same time');
  assert.equal(h.addBook(book(2100, [], [[101, 1]])), null, 'one side empty');
  assert.equal(h.addBook(book(2200, [[100, 1]], [[100, 1]])), null, 'crossed');
  assert.equal(h.addBook(book(2300, [['x', 1], [99, -1]], [[101, 1]])), null, 'no usable bid level');
  assert.equal(h.cols.length, 1);
  assert.equal(h.stats.crossed, 1);
  assert.equal(h.stats.rejected, 5);
});

test('a pause longer than three intervals is a gap: no flow is computed across it and walls stop at it', () => {
  const h = new DepthHeatmap({ expectedMs: 1000, wallMinCols: 2 });
  h.addBook(book(1000, [[99, 1], [95, 50]], [[101, 1]]));
  const c2 = h.addBook(book(2000, [[99, 2], [95, 50]], [[101, 1]]));
  assert.equal(c2.gap, false);
  assert.equal(c2.flow.bid.addedUsd, 99);
  const c3 = h.addBook(book(9000, [[99, 2], [95, 50]], [[101, 1]]));
  assert.equal(c3.gap, true);
  assert.equal(c3.flow, null, 'no add/remove figures across a gap');
  assert.equal(h.stats.gaps, 1);
});

test('stale snapshots are kept, flagged, and left out of statistics and walls', () => {
  const h = new DepthHeatmap();
  h.addBook(book(1000, [[99, 1]], [[101, 1]]));
  h.addBook(book(2000, [[99, 9]], [[101, 1]], { stale: true }));
  const s = h.snapshot();
  assert.equal(s.t, 1000, 'the latest LIVE snapshot is reported');
  assert.equal(h.columns()[1].stale, true);
  const g = new DepthHeatmap();
  g.addBook(book(1000, [[99, 1]], [[101, 1]], { stale: true }));
  assert.equal(g.snapshot().available, false);
  assert.match(g.snapshot().reason, /stale/);
});

test('trades go to the interval that contains them, by aggressor side; unknown side stays unknown; late trades are refused', () => {
  const h = new DepthHeatmap();
  h.addBook(book(1000, [[99, 1]], [[101, 1]]));
  assert.equal(h.addTrade({ t: 900, p: 100, q: 1, side: 'buy' }), false, 'its interval is closed');
  h.addTrade({ t: 1500, p: 100, q: 2, side: 'buy' });
  h.addTrade({ t: 1600, p: 100, q: 1, side: 'sell' });
  h.addTrade({ t: 1700, p: 99, q: 1, side: null });
  h.addTrade({ t: 2500, p: 102, q: 1, side: 'buy' });     // after the next snapshot
  h.addBook(book(2000, [[99, 1]], [[101, 1]]));
  const col = h.columns().at(-1);
  assert.deepEqual(col.trades.sort((a, b) => a[0] - b[0]), [[99, 0, 0, 99], [100, 200, 100, 0]]);
  assert.equal(h.pendingTrades.length, 1);
  h.addBook(book(3000, [[99, 1]], [[101, 1]]));
  assert.deepEqual(h.columns().at(-1).trades, [[102, 102, 0, 0]]);
  assert.equal(h.stats.lateTrades, 1);
});

test('wall candidates need size AND persistence; a removed level is reported beside executed volume, not as a cancel', () => {
  const h = new DepthHeatmap({ wallMult: 4, wallMinCols: 3 });
  const bids = (big) => [[99, 1], [98, 1], [97, 1], [96, big]];
  h.addBook(book(1000, bids(1), [[101, 1], [102, 1]]));
  h.addBook(book(2000, bids(10), [[101, 1], [102, 1]]));
  assert.deepEqual(h.wallCandidates(), [], 'large but not yet persistent');
  h.addBook(book(3000, bids(10), [[101, 1], [102, 1]]));
  h.addBook(book(4000, bids(10), [[101, 1], [102, 1]]));
  const w = h.wallCandidates();
  assert.equal(w.length, 1);
  assert.equal(w[0].px, 96); assert.equal(w[0].side, 'bid'); assert.equal(w[0].snapshots, 3); assert.equal(w[0].persistedMs, 2000);
  h.addTrade({ t: 4500, p: 96, q: 4, side: 'sell' });
  const c = h.addBook(book(5000, bids(1), [[101, 1], [102, 1]]));
  assert.equal(c.flow.bid.removedUsd, 96 * 9);
  assert.equal(c.flow.executedUsd, 96 * 4, 'executions in the interval are shown next to removals');
  assert.deepEqual(h.wallCandidates(), []);
});

test('the buffer is bounded', () => {
  const h = new DepthHeatmap({ maxCols: 5 });
  for (let i = 1; i <= 20; i++) h.addBook(book(i * 1000, [[99, 1]], [[101, 1]]));
  assert.equal(h.cols.length, 5);
  assert.equal(h.columns(0).length, 5);
  assert.equal(h.columns(18).length, 2, 'only columns after the cursor');
});

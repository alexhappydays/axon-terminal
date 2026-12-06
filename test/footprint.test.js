// FLOW footprint (engine/market/footprint.js): hand-calculated buy/sell, delta, CVD, POC, value area,
// diagonal imbalances, duplicates, out-of-order trades, unknown side and zero denominators.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Footprint, valueArea, diagonalImbalances, stacked } = require('../engine/market/footprint');

const M = 60e3;
const T0 = Date.UTC(2026, 11, 5, 10, 0);

test('one candle: totals, delta, VWAP, OHLC and POC match a hand calculation', () => {
  const f = new Footprint({ tfMs: M, step: 1 });
  f.add({ t: T0 + 1000, p: 100, q: 2, side: 'buy', id: 1 });
  f.add({ t: T0 + 2000, p: 101, q: 3, side: 'buy', id: 2 });
  f.add({ t: T0 + 3000, p: 100, q: 1, side: 'sell', id: 3 });
  f.add({ t: T0 + 4000, p: 99, q: 4, side: 'sell', id: 4 });
  const [c] = f.series();
  assert.deepEqual([c.o, c.h, c.l, c.c], [100, 101, 99, 99]);
  assert.equal(c.buy, 5); assert.equal(c.sell, 5); assert.equal(c.delta, 0); assert.equal(c.volume, 10);
  assert.equal(c.vwap, (200 + 303 + 100 + 396) / 10);
  assert.deepEqual(c.levels.map((L) => [L.px, L.buy, L.sell, L.total]), [[99, 0, 4, 4], [100, 2, 1, 3], [101, 3, 0, 3]]);
  assert.equal(c.poc, 99);
});

test('POC ties go to the lower price; value area grows toward the larger neighbour', () => {
  const lv = [10, 30, 30, 20, 5].map((v, i) => ({ px: 100 + i, total: v }));
  const va = valueArea(lv, 0.7);   // total 95, need 66.5: POC 101 (30) + 102 (30) + 103 (20) = 80
  assert.equal(va.poc, 101);
  assert.equal(va.val, 101); assert.equal(va.vah, 103);
  assert.deepEqual(valueArea([], 0.7), { poc: null, vah: null, val: null });
});

test('CVD accumulates across candles and resets at 00:00 UTC', () => {
  const f = new Footprint({ tfMs: M, step: 1 });
  const late = Date.UTC(2026, 11, 5, 23, 58);
  f.add({ t: late, p: 100, q: 5, side: 'buy', id: 'a' });
  f.add({ t: late + M, p: 100, q: 2, side: 'sell', id: 'b' });
  f.add({ t: Date.UTC(2026, 11, 6, 0, 0, 5), p: 100, q: 1, side: 'sell', id: 'c' });
  const s = f.series();
  assert.deepEqual(s.map((c) => c.cvd), [5, 3, -1]);
});

test('duplicates are counted once; out-of-order trades land in the right candle with time-then-arrival order', () => {
  const f = new Footprint({ tfMs: M, step: 1 });
  f.add({ t: T0 + M + 1, p: 105, q: 1, side: 'buy', id: 'x' });
  f.add({ t: T0 + 10, p: 100, q: 1, side: 'buy', id: 'y' });        // arrives late, belongs to the first candle
  assert.equal(f.add({ t: T0 + 10, p: 100, q: 1, side: 'buy', id: 'y' }), false, 'same id twice');
  // Two trades in the same millisecond: the open is the one that arrived first, whatever the ids.
  f.add({ t: T0 + 5, p: 98, q: 1, side: 'sell', id: 9 });
  f.add({ t: T0 + 5, p: 99, q: 1, side: 'sell', id: 1 });
  const [a, b] = f.series();
  assert.equal(a.o, 98); assert.equal(a.c, 100); assert.equal(a.trades, 3);
  assert.equal(b.o, 105);
  assert.equal(f.stats.duplicates, 1); assert.ok(f.stats.outOfOrder >= 1);
});

test('unknown-side volume is tracked, kept out of delta, and never reassigned', () => {
  const f = new Footprint({ tfMs: M, step: 1 });
  f.add({ t: T0, p: 100, q: 3, side: null, id: 1 });
  f.add({ t: T0 + 1, p: 100, q: 1, side: 'buy', id: 2 });
  const [c] = f.series();
  assert.equal(c.unknown, 3); assert.equal(c.delta, 1); assert.equal(c.volume, 4);
  assert.equal(c.levels[0].unknown, 3);
  assert.equal(f.stats.unknownSide, 1);
});

test('diagonal imbalances: ratio against the level below / above, one-sided when the other side is zero, minimum volume respected', () => {
  const lv = [
    { px: 99, buy: 0, sell: 1 }, { px: 100, buy: 6, sell: 2 }, { px: 101, buy: 1, sell: 0 }, { px: 102, buy: 0, sell: 9 },
  ];
  const imb = diagonalImbalances(lv, 1, 3, 0);
  const find = (px, side) => imb.find((x) => x.px === px && x.side === side);
  assert.equal(find(100, 'buy').ratio, 6);             // 6 bought at 100 vs 1 sold at 99
  assert.equal(find(101, 'buy'), undefined);           // 1 bought at 101 vs 2 sold at 100: ratio 0.5
  const solo = diagonalImbalances([{ px: 50, buy: 4, sell: 0 }], 1, 3, 0);
  assert.deepEqual(solo, [{ px: 50, side: 'buy', ratio: null, oneSided: true }], 'nothing sold one level lower: one-sided, not an infinite ratio');
  assert.equal(find(102, 'sell').oneSided, true);      // no buying at 103
  assert.equal(find(100, 'sell'), undefined);           // 2 sold at 100 vs 1 bought at 101: ratio 2 < 3
  assert.equal(diagonalImbalances(lv, 1, 3, 10).length, 0, 'below the minimum volume nothing counts');
  assert.deepEqual(stacked([{ px: 1, side: 'buy' }, { px: 2, side: 'buy' }, { px: 3, side: 'buy' }, { px: 5, side: 'buy' }], 1, 3), [{ side: 'buy', from: 1, to: 3, levels: 3 }]);
});

test('a pause in the trade feed flags the next candle and its CVD; malformed trades are refused', () => {
  const f = new Footprint({ tfMs: M, step: 1, gapMs: 120e3 });
  f.add({ t: T0, p: 100, q: 1, side: 'buy', id: 1 });
  f.add({ t: T0 + 10 * M, p: 100, q: 1, side: 'buy', id: 2 });
  assert.equal(f.add({ t: T0, p: -1, q: 1, side: 'buy' }), false);
  assert.equal(f.add({ t: 'x', p: 1, q: 1 }), false);
  const s = f.series();
  assert.equal(s[1].gapBefore, true); assert.equal(s[1].cvdAfterGap, true);
  assert.equal(s[0].cvdAfterGap, false);
  assert.equal(f.stats.rejected, 2);
  assert.throws(() => new Footprint({ tfMs: 0, step: 1 }));
});

test('volume profile sums levels across candles; large trades are listed newest first', () => {
  const f = new Footprint({ tfMs: M, step: 1, largeUsd: 500 });
  f.add({ t: T0, p: 100, q: 2, side: 'buy', id: 1 });
  f.add({ t: T0 + M, p: 100, q: 6, side: 'sell', id: 2 });
  f.add({ t: T0 + M + 1, p: 101, q: 1, side: 'buy', id: 3 });
  const p = f.profile();
  assert.deepEqual(p.levels.map((L) => [L.px, L.buy, L.sell]), [[100, 2, 6], [101, 1, 0]]);
  assert.equal(p.poc, 100);
  assert.deepEqual(f.largeTrades().map((x) => x.usd), [600]);
});

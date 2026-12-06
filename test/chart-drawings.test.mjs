// Drawing-tool maths (Fibonacci levels, position / risk:reward statistics, range measure),
// stored-drawing validation and pixel hit testing, plus the depth-chart model on a real
// recorded Hyperliquid L2 book. All hand-computed references.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  TOOLS, DRAWING_TYPES, FIB_RETRACEMENT, FIB_EXTENSION, fibRetracement, fibExtension, positionStats, rangeStats,
  distToSegment, fmtSpan, simplifyPath, sanitizeDrawing, hitTest, handlesOf,
} from '../renderer/chart/drawings.js';
import { depthModel } from '../renderer/chart/depth.js';

const require = createRequire(import.meta.url);
const BOOK = require('./fixtures/chart-hl-BTC-l2book.json').book;
const near = (a, b, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);

test('the toolbar offers every drawing tool in the contract', () => {
  assert.deepEqual(DRAWING_TYPES.slice().sort(), ['arrow', 'channel', 'fib', 'fibext', 'free', 'hline', 'long', 'range', 'rect', 'rr', 'short', 'text', 'trend', 'vline', 'zone'].sort());
  assert.equal(TOOLS[0].id, 'cursor');
  for (const t of TOOLS) assert.ok(t.label && t.icon && t.icon.d, t.id);
});

test('Fibonacci retracement of a 50,000 -> 60,000 move', () => {
  const lv = fibRetracement(50000, 60000);
  assert.deepEqual(lv.map((x) => x.level), FIB_RETRACEMENT);
  const at = Object.fromEntries(lv.map((x) => [x.level, x.price]));
  assert.equal(at[0], 60000);                     // 0 = end of the move
  assert.equal(at[1], 50000);                     // 1 = start of the move
  near(at[0.5], 55000);
  near(at[0.618], 60000 - 0.618 * 10000);         // 53,820
  near(at[0.236], 57640);
  // A down move retraces upwards.
  near(fibRetracement(60000, 50000).find((x) => x.level === 0.382).price, 53820);
});

test('Fibonacci extension projects the A->B move from C', () => {
  const lv = fibExtension(100, 150, 120);
  const at = Object.fromEntries(lv.map((x) => [x.level, x.price]));
  assert.deepEqual(lv.map((x) => x.level), FIB_EXTENSION);
  assert.equal(at[0], 120);
  assert.equal(at[1], 170);
  near(at[1.618], 120 + 1.618 * 50);
  near(at[0.618], 150.9);
});

test('long and short position statistics: R:R, % and gross P&L at stop / target / last', () => {
  const L = positionStats({ entry: 100, stop: 95, target: 115, side: 'long', notional: 1000, last: 104 });
  assert.equal(L.valid, true);
  assert.equal(L.rr, 3);
  assert.equal(L.riskPct, 5); assert.equal(L.rewardPct, 15);
  assert.equal(L.qty, 10);
  assert.equal(L.pnlStop, -50); assert.equal(L.pnlTarget, 150); assert.equal(L.pnlLast, 40);
  const S = positionStats({ entry: 2000, stop: 2050, target: 1900, side: 'short', qty: 2, last: 2010 });
  assert.equal(S.rr, 2);
  assert.equal(S.pnlStop, -100); assert.equal(S.pnlTarget, 200); assert.equal(S.pnlLast, -20);
  // Side inferred from the target for the plain risk:reward measure; no size -> no money figures.
  const R = positionStats({ entry: 100, stop: 104, target: 90 });
  assert.equal(R.side, 'short'); assert.equal(R.rr, 2.5); assert.equal(R.pnlTarget, null);
  // Stop on the wrong side is flagged, not hidden.
  assert.equal(positionStats({ entry: 100, stop: 101, target: 110, side: 'long' }).valid, false);
  assert.equal(positionStats({ entry: 100, stop: NaN, target: 110 }), null);
});

test('price range measure, span formatting, distance to a segment', () => {
  assert.deepEqual(rangeStats({ t: 0, p: 200 }, { t: 5400e3, p: 150 }), { dPrice: -50, pct: -25, dtMs: 5400e3 });
  assert.equal(fmtSpan(45e3), '45s');
  assert.equal(fmtSpan(5400e3), '1h 30m');
  assert.equal(fmtSpan(-(2 * 86400e3 + 3 * 3600e3)), '-2d 3h');
  assert.equal(distToSegment(5, 5, 0, 0, 10, 0), 5);
  assert.equal(distToSegment(15, 0, 0, 0, 10, 0), 5);
});

test('freehand paths are decimated to a bounded size keeping both ends', () => {
  const pts = Array.from({ length: 5000 }, (_, i) => ({ t: i, p: i }));
  const s = simplifyPath(pts, 600);
  assert.equal(s.length, 600);
  assert.equal(s[0], pts[0]); assert.equal(s[599], pts[4999]);
  assert.equal(simplifyPath(pts.slice(0, 10)).length, 10);
});

test('stored drawings are validated before use', () => {
  const ok = sanitizeDrawing({ id: 'a1', type: 'trend', pts: [{ t: 1, p: 2 }, { t: 3, p: 4 }], color: '#ff0000', width: 2, text: 'x'.repeat(500), extra: 'dropped' });
  assert.deepEqual(Object.keys(ok).sort(), ['color', 'id', 'pts', 'text', 'type', 'width']);
  assert.equal(ok.text.length, 200);
  assert.equal(sanitizeDrawing({ type: 'trend', pts: [{ t: 1, p: 2 }] }), null);                 // wrong point count
  assert.equal(sanitizeDrawing({ type: 'nope', pts: [] }), null);
  assert.equal(sanitizeDrawing({ type: 'hline', pts: [{ t: 1, p: 'x' }] }), null);
  assert.equal(sanitizeDrawing({ type: 'hline', pts: [{ t: 1, p: 2 }], color: 'red;background:url(x)' }).color, '#f5a623');
  assert.equal(sanitizeDrawing({ type: 'free', pts: [{ t: 1, p: 1 }] }), null);
  assert.equal(sanitizeDrawing({ type: 'long', pts: [{ t: 1, p: 100 }, { t: 2, p: 95 }, { t: 2, p: 110 }], notional: 5e13 }).notional, 1e12);
});

test('hit testing in pane pixels: handles first, then bodies', () => {
  const trend = { type: 'trend' }, P = [{ x: 10, y: 10 }, { x: 110, y: 60 }];
  assert.deepEqual(hitTest(trend, P, 11, 9, { width: 500, height: 300 }), { part: 'handle', index: 0 });
  assert.deepEqual(hitTest(trend, P, 60, 35, { width: 500, height: 300 }), { part: 'body' });
  assert.equal(hitTest(trend, P, 60, 80, { width: 500, height: 300 }), null);
  const hline = { type: 'hline' };
  assert.deepEqual(hitTest(hline, [{ x: 250, y: 100 }], 3, 103, { width: 500, height: 300 }), { part: 'body' });
  assert.deepEqual(handlesOf(hline, [{ x: 250, y: 100 }]), []);
  const long = { type: 'long' }, Q = [{ x: 100, y: 150 }, { x: 250, y: 190 }, { x: 250, y: 70 }];
  assert.equal(handlesOf(long, Q).length, 4);
  assert.deepEqual(hitTest(long, Q, 180, 120, { width: 500, height: 300 }), { part: 'body' });
  assert.deepEqual(hitTest(long, Q, 250, 70, { width: 500, height: 300 }), { part: 'handle', index: 2 });
});

test('depth model on a real Hyperliquid L2 book: cumulative sums, clipping, imbalance', () => {
  const m = depthModel(BOOK, 'usd');
  const bb = BOOK.bids[0][0], ba = BOOK.asks[0][0];
  near(m.mid, (bb + ba) / 2);
  near(m.spread, ba - bb);
  near(m.spreadBps, ((ba - bb) / ((ba + bb) / 2)) * 1e4);
  // Span = the distance covered by the shallower side; nothing is drawn beyond either side's last level.
  const span = Math.min(m.mid - BOOK.bids.at(-1)[0], BOOK.asks.at(-1)[0] - m.mid);
  near(m.span, span);
  const inBids = BOOK.bids.filter(([px]) => px >= m.mid - span - 1e-9), inAsks = BOOK.asks.filter(([px]) => px <= m.mid + span + 1e-9);
  assert.equal(m.bids.length, inBids.length); assert.equal(m.asks.length, inAsks.length);
  near(m.bidTotal, inBids.reduce((s, [px, q]) => s + px * q, 0), 1e-6);
  near(m.askTotal, inAsks.reduce((s, [px, q]) => s + px * q, 0), 1e-6);
  for (let i = 1; i < m.bids.length; i++) assert.ok(m.bids[i].cum >= m.bids[i - 1].cum && m.bids[i].px < m.bids[i - 1].px);
  near(m.imbalance, (m.bidTotal - m.askTotal) / (m.bidTotal + m.askTotal));
  const base = depthModel(BOOK, 'base');
  near(base.bidTotal, inBids.reduce((s, [, q]) => s + q, 0), 1e-9);
  // Crossed, empty or malformed books draw nothing.
  assert.equal(depthModel({ bids: [[101, 1]], asks: [[100, 1]] }), null);
  assert.equal(depthModel({ bids: [], asks: [[100, 1]] }), null);
  assert.equal(depthModel(null), null);
});

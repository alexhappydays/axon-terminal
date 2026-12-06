// PORTFOLIO view helpers (renderer/views/portfolio.js) over real engine/perf.js output. The equity curve
// is a $10,000 book marked to recorded Hyperliquid BTC 1h closes (test/fixtures/f2-hl-candles-1h.json).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { perfDisplay, drawdownSeries, monthlyReturns, rangeFor } from '../renderer/views/portfolio.js';

const require = createRequire(import.meta.url);
const perf = require('../engine/perf.js');
const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const C = JSON.parse(fs.readFileSync(path.join(dir, 'f2-hl-candles-1h.json'), 'utf8')).candles.BTC.slice(0, -1);
const curve = C.map((k) => ({ t: k.T, v: 10000 * (+k.c / +C[0].c) }));

test('perf fractions become percent once; drawdown matches the engine on the full curve', () => {
  const s = perf.summarize([], curve, {});
  const d = perfDisplay(s);
  assert.equal(d.dailyReturns.length, s.dailyReturns.length);
  d.dailyReturns.forEach((x, i) => assert.ok(Math.abs(x.r - s.dailyReturns[i].r * 100) < 1e-9));
  if (s.returns.day != null) assert.ok(Math.abs(d.returns.day - s.returns.day * 100) < 1e-9);
  const dd = drawdownSeries(curve);
  assert.ok(Math.abs(Math.min(...dd.map((x) => x.dd)) + s.maxDD) < 1e-9, 'underwater minimum equals the engine max drawdown');
  assert.equal(d.pf.v, null); assert.equal(d.pf.text, '—');
});

test('profit factor "no losses" shows as infinity, never as 0', () => {
  const trades = [{ coin: 'BTC', side: 'long', pnl: 120, closedAt: curve[10].t, openedAt: curve[5].t }, { coin: 'ETH', side: 'short', pnl: 40, closedAt: curve[20].t, openedAt: curve[12].t }];
  const s = perf.summarize(trades, curve, {});
  assert.equal(s.profitFactor, Infinity);
  const d = perfDisplay(s);
  assert.equal(d.pf.text, '∞');
  const s2 = perf.summarize([...trades, { coin: 'SOL', side: 'long', pnl: -80, closedAt: curve[30].t, openedAt: curve[25].t }], curve, {});
  assert.ok(Math.abs(perfDisplay(s2).pf.v - 2) < 1e-12);
  assert.equal(perfDisplay(null), null);
});

test('monthly returns compound daily percent returns by UTC month', () => {
  const m = monthlyReturns([{ d: '2026-11-29', r: 1 }, { d: '2026-11-30', r: -2 }, { d: '2026-12-01', r: 0.5 }]);
  assert.equal(m.length, 2);
  assert.ok(Math.abs(m[0].r - ((1.01 * 0.98) - 1) * 100) < 1e-9);
  assert.equal(m[1].days, 1);
});

test('range presets map to UTC millisecond bounds', () => {
  const now = Date.UTC(2026, 11, 3, 12);
  assert.deepEqual(rangeFor('7d', '', '', now), { from: now - 7 * 864e5, to: undefined });
  assert.deepEqual(rangeFor('all', '', '', now), { from: undefined, to: undefined });
  const c = rangeFor('custom', '2026-12-01', '2026-12-02', now);
  assert.equal(c.from, Date.UTC(2026, 11, 1)); assert.equal(c.to, Date.UTC(2026, 11, 3) - 1);
});

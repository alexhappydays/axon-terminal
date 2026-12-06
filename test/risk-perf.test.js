// perf.js: hand-computed vectors for summarize() and attribute().
const test = require('node:test');
const assert = require('node:assert');
const { summarize, attribute, profitFactor } = require('../engine/perf');

const close = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} expected ${b}, got ${a}`);
const D = (d, h = 23) => Date.UTC(2026, 0, d, h, 0, 0);

// Equity: 1000 -> 1100 (+10%) -> 1045 (-5%) -> 1149.5 (+10%) -> 1034.55 (-10%), one close per UTC day.
const curve = [{ t: D(1, 0), v: 1000 }, { t: D(1), v: 1100 }, { t: D(2), v: 1045 }, { t: D(3), v: 1149.5 }, { t: D(4), v: 1034.55 }];
const trades = [
  { coin: 'BTC', side: 'long', pnl: 50, openedAt: D(1, 0), closedAt: D(1, 12), fees: 2, funding: 0.5, slippageUsd: 1, riskUsd0: 25, meta: { regime: 'trend_up', intent: { strategyId: 'composite', agentIds: ['A01', 'A09'] } } },
  { coin: 'ETH', side: 'short', pnl: -20, openedAt: D(2, 3), closedAt: D(2, 12), fees: 2, funding: -0.2, slippageUsd: 1, riskUsd0: 10, meta: { regime: 'chop', intent: { strategyId: 'composite', agentIds: ['A09'] } } },
  { coin: 'BTC', side: 'long', pnl: 30, openedAt: D(3, 3), closedAt: D(3, 12), fees: 2, funding: 0, slippageUsd: 1, riskUsd0: 15, meta: { intent: { strategyId: 'momentum', agentIds: ['A09'] } } },
  { coin: 'SOL', side: 'short', pnl: -10, openedAt: D(4, 0), closedAt: D(4, 12), feeIn: 1, feeOut: 1, funding: 0.1, slipIn: 0.5, slipOut: 0.5, riskUsd0: 10, meta: { intent: { strategyId: 'momentum', agentIds: ['A09'] } } },
];

test('summarize: daily returns, Sharpe and Sortino (sqrt 365), max drawdown, returns', () => {
  const s = summarize(trades, curve, { now: D(4) });
  assert.deepStrictEqual(s.dailyReturns.map((x) => x.d), ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04']);
  [0.1, -0.05, 0.1, -0.1].forEach((r, i) => close(s.dailyReturns[i].r, r, 1e-12));
  // mean 0.0125; sample sd sqrt(0.031875 / 3) = 0.1030776406; Sharpe = 0.0125 / 0.1030776406 * 19.1049731745 = 2.316818
  close(s.sharpe, 2.316818, 1e-6);
  // downside deviation sqrt((0.0025 + 0.01) / 4) = 0.0559016994; Sortino = 0.2236067977 * 19.1049731745 = 4.272002
  close(s.sortino, 4.272002, 1e-6);
  close(s.maxDD, 10, 1e-9);
  close(s.returns.day, -0.1, 1e-12);
  assert.strictEqual(s.returns.week, null, 'curve does not reach back a week: null, not 0');
  assert.strictEqual(s.equity, 1034.55);
});

test('summarize: trade statistics, profit factor and cost split', () => {
  const s = summarize(trades, curve, { now: D(4) });
  assert.strictEqual(s.trades, 4);
  close(s.realized, 50, 1e-12);
  close(s.profitFactor, 80 / 30, 1e-12);
  assert.strictEqual(s.winRate, 50);
  assert.strictEqual(s.avgWin, 40);
  assert.strictEqual(s.avgLoss, -15);
  close(s.costs.fees, 8, 1e-12);
  close(s.costs.funding, 0.4, 1e-12);
  close(s.costs.slippage, 4, 1e-12);
  close(s.tradesPerDay, 4 / ((D(4) - D(1, 0)) / 86400e3), 1e-12);
  const w = summarize(trades, curve, { from: D(3, 0), to: D(4) });
  assert.strictEqual(w.trades, 2);
});

test('profit factor: Infinity with no losses, null with no trades (never 0); unknown ratios are null', () => {
  assert.deepStrictEqual(profitFactor(0, 0, 0), { value: null, label: 'n/a' });
  assert.deepStrictEqual(profitFactor(10, 0, 2), { value: Infinity, label: 'no losses' });
  const s = summarize([trades[0]], [{ t: D(1, 0), v: 1000 }]);
  assert.strictEqual(s.profitFactor, Infinity);
  assert.strictEqual(s.sharpe, null);
  const e = summarize([], []);
  assert.strictEqual(e.profitFactor, null);
  assert.strictEqual(e.winRate, null);
  assert.strictEqual(e.equity, null);
});

test('summarize: unrealized P&L and exposure from open positions', () => {
  const s = summarize([], curve, { positions: [{ coin: 'BTC', side: 'long', entry: 100, size: 2 }, { coin: 'ETH', side: 'short', entry: 50, size: 4 }], mids: { BTC: 110, ETH: 55 } });
  close(s.unrealized, 20 - 20, 1e-12);
  assert.deepStrictEqual(s.exposure, { BTC: 220, ETH: -220 });
});

test('attribute: by strategy, agent (counted once per agent), asset, side, regime, hour', () => {
  assert.deepStrictEqual(attribute(trades, 'strategy'), [
    { key: 'composite', trades: 2, pnl: 30, winRate: 50, avgR: 0 },      // R: +2, -2
    { key: 'momentum', trades: 2, pnl: 20, winRate: 50, avgR: 0.5 },     // R: +2, -1
  ]);
  assert.deepStrictEqual(attribute(trades, 'agent'), [
    { key: 'A01', trades: 1, pnl: 50, winRate: 100, avgR: 2 },
    { key: 'A09', trades: 4, pnl: 50, winRate: 50, avgR: 0.25 },
  ]);
  assert.deepStrictEqual(attribute(trades, 'asset').map((r) => [r.key, r.pnl]), [['BTC', 80], ['SOL', -10], ['ETH', -20]]);
  assert.deepStrictEqual(attribute(trades, 'side').map((r) => [r.key, r.trades, r.pnl]), [['long', 2, 80], ['short', 2, -30]]);
  assert.deepStrictEqual(attribute(trades, 'regime').map((r) => r.key), ['trend_up', 'unknown', 'chop']);
  assert.deepStrictEqual(attribute(trades, 'hour').map((r) => [r.key, r.trades]), [['00', 2], ['03', 2]]);
  assert.throws(() => attribute(trades, 'colour'), /unknown attribution key/);
});

test('attribute and summarize also work on journal close records (full history beyond the ledger\'s kept trades)', () => {
  const rec = [
    { type: 'close', asset: 'BTC', side: 'long', pnl: 10, closedAt: D(1, 5), openedAt: D(1, 1), strategyId: 'lead', agentIds: ['A09'], regime: 'trend_up', fees: 1, funding: 0.2, slippageUsd: 0.3, riskUsd0: 5 },
    { type: 'close', asset: 'ETH', side: 'short', pnl: -5, closedAt: D(1, 6), openedAt: D(1, 2), strategyId: 'lead', agentIds: ['A04', 'A09'], regime: null, fees: 1, funding: 0, slippageUsd: 0.3, riskUsd0: 5 },
  ];
  assert.deepStrictEqual(attribute(rec, 'agent'), [{ key: 'A09', trades: 2, pnl: 5, winRate: 50, avgR: 0.5 }, { key: 'A04', trades: 1, pnl: -5, winRate: 0, avgR: -1 }]);
  assert.deepStrictEqual(attribute(rec, 'asset').map((r) => r.key), ['BTC', 'ETH']);
  assert.deepStrictEqual(attribute(rec, 'regime').map((r) => r.key), ['trend_up', 'unknown']);
  const s = summarize(rec, []);
  close(s.costs.fees, 2, 1e-12);
  close(s.profitFactor, 2, 1e-12);
});

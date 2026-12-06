// Paper ledger: verified cost arithmetic kept; TRD-5 (gap fills and gap-loss accounting), TRD-12 (full-history
// drawdown), TRD-17 (profit factor, full-history stats), TRD-18 / DATA-1/funding (settled funding with catch-up).
const test = require('node:test');
const assert = require('node:assert');
const { Paper, TAKER, MAKER, SLIP, HOUR } = require('../engine/paper');
const { FUNDING } = require('./risk-helpers.test.js');

const close = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} expected ${b}, got ${a}`);
const memStore = (saved = null) => ({ load: () => (saved ? JSON.parse(JSON.stringify(saved)) : null), save() {}, writeNow() {} });
const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);

test('cost arithmetic conserves: balance change equals the sum of trade P&L (fees, slippage, partials, funding)', () => {
  const b = new Paper(memStore(), 10000, 'p');
  b.open({ coin: 'BTC', side: 'long', margin: 1000, lev: 3, stopPct: 5, tpPct: 20 }, 50000, T0);
  const p = b.s.positions.BTC;
  close(p.entry, 50000 * (1 + SLIP), 1e-9);
  close(p.feeIn, 3000 * TAKER, 1e-12);
  b.fund({ BTC: 0.0000125 });
  b.mark({ BTC: 50000 * 1.08 }, { breakeven: true, partial: true, trail: true }, T0 + 1000, false);   // 1.6R: breakeven + half off
  assert.ok(p.part);
  b.open({ coin: 'ETH', side: 'short', margin: 500, lev: 2, stopPct: 4, tpPct: 8, maker: true }, 1600, T0);
  b.fund({ ETH: 0.0000125 });
  const t1 = b.close('BTC', 50500, 'manual', T0 + 2000);
  const t2 = b.close('ETH', 1500, 'take_profit', T0 + 3000);
  close(b.s.balance - 10000, t1.pnl + t2.pnl, 1e-6);
  close(t2.feeIn, 1000 * MAKER, 1e-12);
  close(t2.feeOut, 1500 * t2.size * MAKER, 1e-12);
  close(b.s.fundingPaid, 3000 * 0.0000125, 1e-12);   // mark x size = notional at the fill
  close(b.s.fundingRecv, t2.size * 1600 * 0.0000125, 1e-9);
  close(b.s.funding, b.s.fundingPaid - b.s.fundingRecv, 1e-12);
});

test('TRD-5: a stop gapped through fills at the observed price; the gap loss beyond the planned stop is recorded', () => {
  const b = new Paper(memStore(), 10000, 'p');
  b.open({ coin: 'SOL', side: 'long', margin: 1000, lev: 3, stopPct: 2, tpPct: 10, maker: true }, 100, T0);
  const p = b.s.positions.SOL;
  close(p.stop, 98, 1e-9);
  const [t] = b.mark({ SOL: 95 }, null, T0 + 1000, false);
  assert.strictEqual(t.reason, 'stop');
  close(t.exit, 95 * (1 - SLIP), 1e-9);
  const size = 30;
  const planned = (98 * (1 - SLIP) - 100) * size - 98 * (1 - SLIP) * size * TAKER;
  const actual = (95 * (1 - SLIP) - 100) * size - 95 * (1 - SLIP) * size * TAKER;
  close(t.gapLossUsd, planned - actual, 1e-9);
  assert.ok(-t.pnl > p.riskUsd, 'loss exceeds the planned stop loss');
  assert.strictEqual(t.triggerPx, 98);
  assert.strictEqual(t.observedPx, 95);
  close(b.stats().gapLoss, t.gapLossUsd, 1e-12);
});

test('TRD-5: a gap through the liquidation price loses the isolated margin, not more (baseline: -1256 on $1000 margin)', () => {
  const b = new Paper(memStore(), 10000, 'p');
  b.open({ coin: 'SOL', side: 'long', margin: 1000, lev: 5, stopPct: 5, tpPct: 10, maker: true }, 100, T0);
  const p = b.s.positions.SOL;
  close(p.liqPx, (100 - 20) / 0.9, 1e-9, 'fallback assumes max leverage = 5x');
  const [t] = b.mark({ SOL: 70 }, null, T0 + 1000, false);
  assert.strictEqual(t.reason, 'liquidated');
  close(t.pnl, -1000 - p.feeIn, 1e-9);
  assert.ok(t.gapLossUsd > 0);
});

test('TRD-12: max drawdown covers the full history even after the curve is compacted (baseline: last 4000 points only)', () => {
  const b = new Paper(memStore(), 10000, 'p', { maxCurve: 50 });
  b.s.curve = [{ t: T0, v: 10000 }];
  b.open({ coin: 'BTC', side: 'long', margin: 5000, lev: 2, stopPct: 50, tpPct: 1000, maker: true }, 100, T0);
  let t = T0;
  const path = [100, 90, 80, 90, 100, ...Array(195).fill(120)];
  for (const px of path) { t += 61000; b.mark({ BTC: px }, null, t, true); }
  assert.ok(b.s.curve.length <= 50);
  const trough = 10000 - 5000 * 2 * MAKER - 2000;
  const peak = 10000;                                  // equity before the entry fee
  close(b.stats().maxDrawdown, (peak - trough) / peak * 100, 1e-9);
  let pk = -Infinity, dd = 0;
  for (const c of b.s.curve) { pk = Math.max(pk, c.v); dd = Math.max(dd, (pk - c.v) / pk * 100); }
  assert.ok(dd < 1, 'the kept curve alone no longer shows the drawdown');
});

test('TRD-17: intrabar troughs (marks with track=false) count toward max drawdown', () => {
  const b = new Paper(memStore(), 10000, 'p');
  b.open({ coin: 'BTC', side: 'long', margin: 1000, lev: 2, stopPct: 50, tpPct: 1000, maker: true }, 100, T0);
  b.mark({ BTC: 90 }, null, T0 + 1000, false);
  b.mark({ BTC: 100 }, null, T0 + 120000, true);
  close(b.stats().maxDrawdown, (200 + 0.3) / 10000 * 100, 1e-9);
});

test('TRD-17: profit factor is Infinity with no losses and null with no trades (baseline: 0); stats cover more than maxTrades', () => {
  const b = new Paper(memStore(), 10000, 'p', { maxTrades: 5 });
  assert.strictEqual(b.stats().profitFactor, null);
  for (let i = 0; i < 8; i++) {
    b.open({ coin: 'X', side: 'long', margin: 100, lev: 1, stopPct: 5, tpPct: 5, maker: true }, 100, T0 + i);
    b.close('X', 110, 'take_profit', T0 + i + 1);
  }
  const s = b.stats();
  assert.strictEqual(s.trades, 8);
  assert.strictEqual(b.s.trades.length, 5);
  assert.strictEqual(s.profitFactor, Infinity);
  assert.strictEqual(s.profitFactorLabel, 'no losses');
  b.open({ coin: 'X', side: 'long', margin: 100, lev: 1, stopPct: 5, tpPct: 5, maker: true }, 100, T0 + 50);
  const loss = b.close('X', 95, 'manual', T0 + 51);
  close(b.stats().profitFactor, s.realized / -loss.pnl, 1e-9);
});

const rows = (coin) => FUNDING[coin].map((r) => ({ t: r.time, rate: Number(r.fundingRate) }));
const provider = (data) => async (coin, from) => data[coin].filter((r) => r.t >= Math.floor(from / HOUR) * HOUR);

test('DATA-1/funding + TRD-18: settled hourly funding from recorded fundingHistory, with catch-up of hours the app was down', async () => {
  const R = { BTC: rows('BTC') };
  const b = new Paper(memStore(), 10000, 'p');
  const opened = R.BTC[10].t - 30 * 60e3;               // half an hour before the 11th settlement
  b.open({ coin: 'BTC', side: 'long', margin: 1000, lev: 3, stopPct: 50, tpPct: 1000, maker: true }, 50000, opened);
  const p = b.s.positions.BTC;
  const now = R.BTC.at(-1).t + 5 * 60e3;
  const bal = b.s.balance;
  const res = await b.settleFunding(provider(R), now);
  assert.strictEqual(res.applied.length, R.BTC.length - 10, 'every settled hour since the open is charged once');
  assert.deepStrictEqual(res.missing, []);
  const expected = R.BTC.slice(10).reduce((a, r) => a + p.mark * p.size * r.rate, 0);
  close(bal - b.s.balance, expected, 1e-9);
  close(p.funding, expected, 1e-9);
  assert.strictEqual(p.fundedTo, Math.floor(R.BTC.at(-1).t / HOUR) * HOUR);
  const again = await b.settleFunding(provider(R), now);
  assert.strictEqual(again.applied.length, 0, 'no double charge');
});

test('DATA-1/funding: a missing settlement stops the catch-up and is reported, never treated as zero; receipts are split from payments', async () => {
  const full = rows('ETH');
  const gap = { ETH: full.filter((_, i) => i !== 20) };
  const b = new Paper(memStore(), 10000, 'p');
  b.open({ coin: 'ETH', side: 'short', margin: 500, lev: 2, stopPct: 50, tpPct: 90, maker: true }, 1600, full[0].t - 60e3);
  const now = full.at(-1).t + 5 * 60e3;
  const r1 = await b.settleFunding(provider(gap), now);
  assert.strictEqual(r1.applied.length, 20);
  assert.deepStrictEqual(r1.missing, [{ coin: 'ETH', hour: Math.floor(full[20].t / HOUR) * HOUR }]);
  const r2 = await b.settleFunding(provider({ ETH: full }), now);
  assert.strictEqual(r2.applied.length, full.length - 20);
  const p = b.s.positions.ETH;
  const net = full.reduce((a, r) => a + p.mark * p.size * r.rate, 0);   // short: receives positive rates
  close(-p.funding, net, 1e-9);
  close(b.s.fundingRecv - b.s.fundingPaid, net, 1e-9);
  const err = await b.settleFunding(async () => { throw new Error('HTTP 429'); }, now + 2 * HOUR);
  assert.deepStrictEqual(err.errors, [{ coin: 'ETH', error: 'HTTP 429' }]);
});

test('backtest compatibility: a store stub without loadInfo, limit orders by bar extremes, events shape', () => {
  const b = new Paper(memStore(), 10000, 'bt', { maxTrades: 1e7, maxCurve: 1e7 });
  assert.ok(b.place({ coin: 'ETH', side: 'long', margin: 200, lev: 3, stopPct: 3, tpPct: 9, meta: {}, limit: 1600, expires: T0 + HOUR }, T0).ok);
  const ev = b.mark({ ETH: 1599.95 }, null, T0 + 1000, false);      // not a full tick (0.1 at this price) through
  assert.strictEqual(b.s.orders.length, 1);
  const ev2 = b.mark({ ETH: 1599.9 }, null, T0 + 2000, false);
  assert.deepStrictEqual(ev2.events.map((e) => e.type), ['filled']);
  assert.strictEqual(ev.events.length, 0);
  assert.ok(b.s.positions.ETH);
});

test('old ledgers (pre-rebuild format) migrate and close cleanly', () => {
  const old = { start: 10000, balance: 9990, positions: { BTC: { id: 3, coin: 'BTC', side: 'long', lev: 3, margin: 1000, notional: 3000, size: 0.06, entry: 50000, stop: 48500, tp: 55000, openedAt: T0, mark: 50000, mfe: 0, mae: 0, meta: { thesis: 'x' } } },
    orders: [{ coin: 'ETH', side: 'long', margin: 100, lev: 2, limit: 1600, expires: T0 + 1e9, id: 4, t: T0 }], trades: [{ pnl: 5 }, { pnl: -3 }], curve: [{ t: T0, v: 10000 }, { t: T0 + 60000, v: 9900 }], fees: 10, funding: 2, seq: 5 };
  const b = new Paper(memStore(old), 10000, 'paper');
  assert.strictEqual(b.health.state, 'ok');
  assert.strictEqual(b.stats().trades, 2);
  close(b.stats().maxDrawdown, 1, 1e-9);
  assert.ok(b.s.positions.BTC.liqPx > 0);
  assert.strictEqual(b.s.orders[0].tick, 0.1);
  const t = b.close('BTC', 51000, 'manual', T0 + 1e6);
  assert.ok(Number.isFinite(t.pnl) && Number.isFinite(t.feeOut));
});

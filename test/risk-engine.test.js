// Risk engine checks: H3 (working orders in exposure), H4 (liquidation from marginTables),
// TRD-8 (stale feed), TRD-16 (sizing with costs, min R:R), circuit and auto-kill, plus every named check.
const test = require('node:test');
const assert = require('node:assert');
const { marginTiers, liqPrice, clampRiskSettings, RISK_DEFAULTS } = require('../engine/risk');
const { Paper } = require('../engine/paper');
const { META, makeDesk, intentFor } = require('./risk-helpers.test.js');

const close = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} expected ${b}, got ${a}`);
const check = (r, name) => r.checks.find((c) => c.name === name);

test('H4: margin tiers come from the recorded meta.marginTables (single-tier ids < 50, tiered ids >= 50)', () => {
  const op = marginTiers(META, 'OP');
  assert.deepStrictEqual(op, [{ lower: 0, maxLev: 5, mmr: 0.1, deduction: 0 }]);
  const btc = marginTiers(META, 'BTC');
  assert.strictEqual(btc.length, 2);
  assert.deepStrictEqual(btc[0], { lower: 0, maxLev: 40, mmr: 0.0125, deduction: 0 });
  assert.strictEqual(btc[1].lower, 150e6);
  assert.strictEqual(btc[1].maxLev, 20);
  close(btc[1].deduction, 150e6 * (0.025 - 0.0125), 1e-6, 'deduction');
  // maintenance margin is continuous across the tier boundary
  close(btc[1].mmr * 150e6 - btc[1].deduction, btc[0].mmr * 150e6, 1e-6, 'continuity');
});

test('H4: liquidation prices match the hand-computed Hyperliquid formula (baseline: flat 0.9*100/lev = 18% at 5x)', () => {
  const op = marginTiers(META, 'OP');
  // OP 5x on a 5x-max coin: long (100 - 20) / 0.9 = 88.889 (-11.1%), short (100 + 20) / 1.1 = 109.09 (+9.1%)
  close(liqPrice({ side: 'long', entry: 100, size: 50, marginUsd: 1000, tiers: op }).px, 80 / 0.9, 1e-9);
  close(liqPrice({ side: 'short', entry: 100, size: 50, marginUsd: 1000, tiers: op }).px, 120 / 1.1, 1e-9);
  // BTC 10x, $200M notional sits in the 20x tier: (50000 - (20M + 1.875M) / 4000) / 0.975 = 45673.077
  const btc = marginTiers(META, 'BTC');
  close(liqPrice({ side: 'long', entry: 50000, size: 4000, marginUsd: 20e6, tiers: btc }).px, 44531.25 / 0.975, 1e-6);
  // 1x long cannot be liquidated
  assert.strictEqual(liqPrice({ side: 'long', entry: 100, size: 10, marginUsd: 1000, tiers: op }).px, null);
});

test('H4: a stop beyond liquidation minus the buffer is rejected (baseline allowed a 14% stop at 5x on OP)', () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const mid = d.market.mids.OP.p;
  const r = d.risk.evaluate(intentFor(d, 'OP', 'long', { lev: 5, stop: mid * 0.86, targets: [mid * 1.6] }), d.books.lead);
  assert.strictEqual(r.approved, false);
  assert.strictEqual(check(r, 'liquidation buffer').pass, false);
  close(r.liqPx / mid, 0.8 / 0.9, 0.002, 'liquidation at about -11.1%');
  const ok = d.risk.evaluate(intentFor(d, 'OP', 'long', { lev: 5, stop: mid * 0.95, targets: [mid * 1.2] }), d.books.lead, { record: false });
  assert.strictEqual(check(ok, 'liquidation buffer').pass, true, check(ok, 'liquidation buffer').detail);
});

test('H4: the ledger liquidates at the margin-tier liquidation price (baseline: nothing closed at -12% with a 14% stop)', () => {
  const store = { load: () => null, save() {}, writeNow() {} };
  const tiers = marginTiers(META, 'OP');
  const book = new Paper(store, 10000, 'bt', { liq: (coin, side, entry, size, margin) => liqPrice({ side, entry, size, marginUsd: margin, tiers }).px });
  const res = book.open({ coin: 'OP', side: 'long', margin: 1000, lev: 5, stopPct: 14, tpPct: 30, maker: true }, 1);
  assert.ok(res.ok);
  close(res.position.liqPx, 0.8 / 0.9, 1e-9);
  const closed = book.mark({ OP: 0.88 }, null, Date.now() + 1000, false);
  assert.strictEqual(closed.length, 1);
  assert.strictEqual(closed[0].reason, 'liquidated');
  close(closed[0].pnl, -1000 - 5000 * 0.00015, 1e-9, 'isolated margin lost plus entry fee');
});

test('H3: correlation counts working orders by side at submit (baseline: 4 correlated limit longs all filled)', async () => {
  const d = makeDesk({ t0: Date.now(), corr: () => 0.9, settings: { maxCorrelated: 2 } });
  d.tick();
  assert.ok((await d.exec.submit(intentFor(d, 'BTC', 'long', { type: 'limit' }))).ok);
  assert.ok((await d.exec.submit(intentFor(d, 'ETH', 'long', { type: 'limit' }))).ok);
  // a short order does not add to long exposure
  assert.ok((await d.exec.submit(intentFor(d, 'HYPE', 'short', { type: 'limit' }))).ok);
  const r = await d.exec.submit(intentFor(d, 'SOL', 'long', { type: 'limit' }));
  assert.strictEqual(r.ok, false);
  const c = check(r.risk, 'correlated exposure');
  assert.strictEqual(c.pass, false);
  assert.match(c.detail, /BTC long order, ETH long order/);
});

test('H3: correlation is checked again at fill time', async () => {
  const d = makeDesk({ t0: Date.now(), corr: () => 0.9, settings: { maxCorrelated: 2 } });
  d.tick();
  const a = intentFor(d, 'BTC', 'long', { type: 'limit' });
  const b = intentFor(d, 'ETH', 'long', { type: 'limit' });
  assert.ok((await d.exec.submit(a)).ok && (await d.exec.submit(b)).ok);
  d.settings.maxCorrelated = 1;                        // limit tightened while the orders rest
  d.advance(2000);
  d.price('BTC', a.entry.price * 0.995);
  d.price('ETH', b.entry.price * 0.995);
  d.tick();
  const pos = Object.keys(d.books.lead.s.positions);
  assert.strictEqual(pos.length, 1, `expected one fill, got ${pos}`);
  const cancelled = d.exec.orders({ state: 'cancelled' });
  assert.strictEqual(cancelled.length, 1);
  assert.match(cancelled[0].reason, /correlated exposure/);
});

test('correlation: pairs without data are counted as correlated and the detail says so', async () => {
  const d = makeDesk({ t0: Date.now(), settings: { maxCorrelated: 1 } });
  d.tick();
  assert.ok((await d.exec.submit(intentFor(d, 'BTC', 'long'))).ok);
  const r = d.risk.evaluate(intentFor(d, 'ETH', 'long'), d.books.lead);
  const c = check(r, 'correlated exposure');
  assert.strictEqual(c.pass, false);
  assert.match(c.detail, /without correlation data counted as correlated/);
});

test('TRD-8: orders are refused while the price is stale or the feed is not live (baseline used 10-minute-old prices)', () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  d.market.mids.BTC = { p: d.market.mids.BTC.p, t: d.clock.t - 11000 };
  let r = d.risk.evaluate(intentFor(d, 'BTC', 'long'), d.books.lead, { record: false });
  assert.strictEqual(check(r, 'data freshness').pass, false);
  assert.match(check(r, 'data freshness').detail, /11\.0 s old/);
  d.setPrices();
  d.market.feeds[0].state = 'stale';
  r = d.risk.evaluate(intentFor(d, 'BTC', 'long'), d.books.lead, { record: false });
  assert.strictEqual(r.approved, false);
  assert.strictEqual(check(r, 'data freshness').pass, false);
  assert.match(check(r, 'circuit breaker').detail, /Hyperliquid WS stale/);
});

test('TRD-16: sizing includes round-trip fees and slippage, so a stop-out loses about the planned risk (baseline: +37.5% at a 0.4% stop)', async () => {
  const d = makeDesk({ t0: Date.now(), settings: { marginPct: 50, maxAssetPct: 500 } });
  // A quiet hour: the volatility check needs the 0.4% stop to be >= 1x hourly ATR (minStopAtr can
  // no longer be set below 1), so this scenario sets BTC's hourly ATR to 0.35%.
  d.market.atr.BTC = 0.35;
  d.tick();
  const mid = d.market.mids.BTC.p;
  const i = intentFor(d, 'BTC', 'long', { stop: mid * 0.996, targets: [mid * 1.015], confidence: 1, lev: 5 });
  const r = await d.exec.submit(i);
  assert.ok(r.ok, r.reason);
  close(r.risk.riskUsd, 100, 1e-9, 'risk budget: 1% of 10000 at confidence 1');
  d.advance(2000);
  d.price('BTC', i.stop);
  const { closed } = d.tick();
  assert.strictEqual(closed.length, 1);
  assert.strictEqual(closed[0].reason, 'stop');
  const loss = -closed[0].pnl;
  assert.ok(loss <= 100 + 1e-6 && loss >= 85, `stop-out lost ${loss}, planned 100`);
  // the baseline sized notional = riskUsd / stopFrac and ignored costs:
  const baselineLoss = (100 / 0.004) * (0.004 + 2 * 0.00045 + 2 * 0.0003);
  assert.ok(baselineLoss > 137, `baseline would have lost ${baselineLoss}`);
});

test('TRD-16: minimum reward:risk of 1.5 net of costs', () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const lo = d.risk.evaluate(intentFor(d, 'ETH', 'long', { rr: 1.3 }), d.books.lead, { record: false });
  assert.strictEqual(check(lo, 'min reward:risk').pass, false);
  assert.ok(check(lo, 'min reward:risk').value < 1.3);
  const hi = d.risk.evaluate(intentFor(d, 'ETH', 'long', { rr: 3 }), d.books.lead, { record: false });
  assert.strictEqual(check(hi, 'min reward:risk').pass, true);
  assert.strictEqual(hi.approved, true, hi.reasons.join('; '));
});

test('duplicate and near-duplicate intents, trade-rate cap', async () => {
  const d = makeDesk({ t0: Date.now(), settings: { maxTradesPerHour: 2, maxCorrelated: 10 } });
  d.tick();
  const a = intentFor(d, 'BTC', 'long');
  assert.ok((await d.exec.submit(a)).ok);
  const again = await d.exec.submit(a);
  assert.strictEqual(again.ok, false);
  assert.match(again.reason, /duplicate client order id/);
  assert.ok(d.exec.closePosition('lead', 'BTC', 'manual', 'user').ok);
  const near = await d.exec.submit(intentFor(d, 'BTC', 'long'));
  assert.strictEqual(near.ok, false);
  assert.match(check(near.risk, 'duplicate intent').detail, /same long BTC approved/);
  d.advance(130000); d.tick();
  assert.ok((await d.exec.submit(intentFor(d, 'ETH', 'long'))).ok);
  const third = await d.exec.submit(intentFor(d, 'SOL', 'long'));
  assert.strictEqual(third.ok, false);
  assert.strictEqual(check(third.risk, 'trade rate').pass, false);
});

test('liquidity: size is capped at 25% of visible top-10 depth and 0.5% of 24h volume', () => {
  const d = makeDesk({ t0: Date.now(), settings: { riskPct: 3, marginPct: 50, maxAssetPct: 500, maxLeverage: 5 } });
  d.tick();
  const r = d.risk.evaluate(intentFor(d, 'OP', 'long', { lev: 5, confidence: 1 }), d.books.lead, { record: false });
  const b = d.market.books.OP;
  const depth = Math.min(...[b.bids, b.asks].map((s) => s.slice(0, 10).reduce((a, [p, q]) => a + p * q, 0)));
  const vol = d.market.ctx.OP.volUsd;
  assert.ok(r.plannedSizeUsd <= Math.min(depth * 0.25, vol * 0.005) + 1e-6, `size ${r.plannedSizeUsd} depth ${depth} vol ${vol}`);
  assert.strictEqual(check(r, 'liquidity').pass, true, check(r, 'liquidity').detail);
  // without a book the check fails closed
  d.market.books.OP = null;
  const r2 = d.risk.evaluate(intentFor(d, 'OP', 'long', { lev: 5 }), d.books.lead, { record: false });
  assert.strictEqual(check(r2, 'liquidity').pass, false);
  assert.strictEqual(check(r2, 'estimated slippage').pass, false);
});

test('leverage is clamped to the coin max from meta and the settings cap', () => {
  const d = makeDesk({ t0: Date.now(), settings: { maxLeverage: 20 } });
  d.tick();
  const r = d.risk.evaluate(intentFor(d, 'OP', 'long', { lev: 20 }), d.books.lead, { record: false });
  assert.strictEqual(r.lev, 5);
  assert.match(check(r, 'leverage cap').detail, /requested 20x clamped to 5x/);
});

test('volatility: stop must be >= 1x hourly ATR and <= 15%; missing ATR fails closed', () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const tight = d.risk.evaluate(intentFor(d, 'BTC', 'long', { stopAtr: 0.5 }), d.books.lead, { record: false });
  assert.strictEqual(check(tight, 'volatility').pass, false);
  const i = intentFor(d, 'BTC', 'long');
  d.market.atr.BTC = null;
  const none = d.risk.evaluate(i, d.books.lead, { record: false });
  assert.match(check(none, 'volatility').detail, /ATR unavailable/);
});

test('market known: delisted and unknown assets are rejected; missing meta fails closed (TRD-9 spirit)', () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  d.market.mids.MATIC = { p: 0.2, t: d.clock.t };
  const r = d.risk.evaluate({ ...intentFor(d, 'BTC', 'long'), asset: 'MATIC', stop: 0.19, targets: [0.25] }, d.books.lead, { record: false });
  assert.match(check(r, 'market known').detail, /delisted/);
  d.market.meta = null;
  const r2 = d.risk.evaluate(intentFor(d, 'BTC', 'long'), d.books.lead, { record: false });
  assert.strictEqual(check(r2, 'market known').pass, false);
});

test('circuit: stale critical feeds block orders and, after 60 s, auto-kill and cancel working orders', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const w = intentFor(d, 'ETH', 'long', { type: 'limit' });
  assert.ok((await d.exec.submit(w)).ok);
  d.clock.t += 16000; d.tick();                        // prices now 16 s old
  const c = d.risk.circuit();
  assert.strictEqual(c.ok, false);
  assert.match(c.blockers.join(), /Hyperliquid prices stale 16 s/);
  assert.strictEqual(d.risk.killState, 'armed');
  d.clock.t += 61000; d.tick();
  assert.strictEqual(d.risk.killState, 'tripped');
  assert.match(d.risk.killReason, /critical feeds down/);
  assert.strictEqual(d.books.lead.s.orders.length, 0);
  assert.strictEqual(d.exec.orders().find((o) => o.cid === w.id).state, 'cancelled');
});

test('circuit: with no position and no order, a long feed outage holds new orders but does not trip the kill switch, and clears itself', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  assert.strictEqual(d.risk.isFlat(), true);
  d.clock.t += 77000; d.tick();                        // feeds stale well past the 60 s limit
  d.clock.t += 77000; d.tick();
  const c = d.risk.circuit();
  assert.strictEqual(c.ok, false, 'new orders stay blocked while the feed is down');
  assert.strictEqual(d.risk.killState, 'armed', 'nothing at risk: the kill switch is not tripped');
  assert.ok(d.risk.feedHold && /stale/.test(d.risk.feedHold.reason));
  const blocked = await d.exec.submit(intentFor(d, 'ETH', 'long'));
  assert.strictEqual(blocked.ok, false, 'an order during the outage is refused');
  // Fresh prices arrive: the hold clears without anyone re-arming anything.
  for (const k of Object.keys(d.market.mids)) d.market.mids[k] = { ...d.market.mids[k], t: d.clock.t };
  for (const k of Object.keys(d.market.ctx || {})) d.market.ctx[k] = { ...d.market.ctx[k], t: d.clock.t };
  d.tick();
  const c2 = d.risk.circuit();
  assert.deepStrictEqual(c2.blockers.filter((b) => /Hyperliquid/.test(b)), []);
  assert.strictEqual(d.risk.feedHold, null);
  assert.strictEqual(d.risk.killState, 'armed');
});

test('circuit: an open position during a long feed outage still trips the kill switch; unknown books count as exposure', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  assert.ok((await d.exec.submit(intentFor(d, 'ETH', 'long'))).ok);
  assert.ok(Object.keys(d.books.lead.s.positions).length === 1 || d.books.lead.s.orders.length === 1);
  assert.strictEqual(d.risk.isFlat(), false);
  d.clock.t += 77000; d.tick();
  d.clock.t += 77000; d.tick();
  assert.strictEqual(d.risk.killState, 'tripped');
  const R = require('../engine/risk');
  const Cls = R.RiskEngine || d.risk.constructor;
  assert.strictEqual(Cls.prototype.isFlat.call({ getBooks: null }), false);
  assert.strictEqual(Cls.prototype.isFlat.call({ getBooks: () => ({}) }), false);
  assert.strictEqual(Cls.prototype.isFlat.call({ getBooks: () => { throw new Error('x'); } }), false);
});

test('evaluate never throws: an exception rejects the intent and opens the circuit', () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const book = { s: { positions: {}, orders: [] }, name: 'broken', equity() { throw new Error('ledger exploded'); } };
  const r = d.risk.evaluate(intentFor(d, 'BTC', 'long'), book);
  assert.strictEqual(r.approved, false);
  assert.match(r.reasons[0], /ledger exploded/);
  assert.match(d.risk.circuit().blockers.join(), /risk engine exception/);
});

test('every contract check is present by name', () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const r = d.risk.evaluate(intentFor(d, 'BTC', 'long'), d.books.lead, { record: false });
  for (const n of ['kill switch', 'environment allowed', 'data freshness', 'daily loss limit', 'drawdown kill threshold', 'max open positions', 'asset concentration',
    'correlated exposure', 'liquidity', 'volatility', 'estimated slippage', 'leverage cap', 'margin cap', 'min reward:risk', 'duplicate intent', 'trade rate', 'liquidation buffer']) {
    assert.ok(check(r, n), `missing check ${n}`);
  }
  assert.strictEqual(r.approved, true, r.reasons.join('; '));
});

test('DATA-2/kill: user limits are clamped to tighter bounds and changes are listed for the audit', () => {
  const { settings, changes } = clampRiskSettings(RISK_DEFAULTS, { killPct: 90, dailyLossPct: 50, riskPct: 'x' });
  assert.strictEqual(settings.killPct, 40);
  assert.strictEqual(settings.dailyLossPct, 20);
  assert.strictEqual(settings.riskPct, RISK_DEFAULTS.riskPct);
  assert.deepStrictEqual(changes.map((c) => c.key).sort(), ['dailyLossPct', 'killPct']);
});

test('walkBook: average fill vs mid for a notional, Infinity beyond visible depth', () => {
  const { walkBook, tickSize } = require('../engine/risk');
  const asks = [[101, 1], [102, 1]];
  // 101 for 1 unit, then 50.5 USD at 102 (0.4950980 units): avg 151.5 / 1.4950980 = 101.33115 -> 133.115 bps
  close(walkBook(asks, 100, 151.5).bps, (151.5 / (1 + 50.5 / 102) / 100 - 1) * 1e4, 1e-9);
  assert.strictEqual(walkBook(asks, 100, 1000).bps, Infinity);
  assert.strictEqual(walkBook(asks, 100, 0).bps, 0);
  // Hyperliquid ticks: 5 significant figures, integer prices always allowed
  assert.strictEqual(tickSize(52485), 1);
  assert.strictEqual(tickSize(123456), 1);
  assert.strictEqual(tickSize(1604.9), 0.1);
  assert.strictEqual(tickSize(0.07154, 1), Math.pow(10, -5));   // OP: szDecimals 1 -> at most 5 decimals (book shows 0.07154)
});

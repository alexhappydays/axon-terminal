// Execution and order management: TRD-3 (atomic reversals), TRD-11 (orphans), TRD-13 (trade-through
// limit fills), TRD-15 (linked journal incl. manual closes), client order ids, state machine, venues.
const test = require('node:test');
const assert = require('node:assert');
const { Store } = require('../engine/store');
const { Paper, MAKER, TAKER } = require('../engine/paper');
const { OrderManager, LiveVenue } = require('../engine/orders');
const { ExecutionEngine } = require('../engine/execution');
const { makeDesk, intentFor } = require('./risk-helpers.test.js');

const close = (a, b, eps, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} expected ${b}, got ${a}`);

test('TRD-3: a rejected reversal leaves the existing position untouched (baseline: closed it, then logged "rejected")', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  assert.ok((await d.exec.submit(intentFor(d, 'BTC', 'long'))).ok);
  const before = JSON.stringify(d.books.lead.s.positions.BTC);
  const bal = d.books.lead.s.balance;
  const r = await d.exec.submit(intentFor(d, 'BTC', 'short', { rr: 1.1 }));   // fails min reward:risk
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /min reward:risk/);
  assert.strictEqual(JSON.stringify(d.books.lead.s.positions.BTC), before);
  assert.strictEqual(d.books.lead.s.balance, bal);
  assert.strictEqual(d.books.lead.s.trades.length, 0);
});

test('TRD-3: an approved reversal closes the old leg and opens the new one in one step, linked in the journal', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const a = intentFor(d, 'ETH', 'long');
  assert.ok((await d.exec.submit(a)).ok);
  d.advance(1000); d.tick();
  const b = intentFor(d, 'ETH', 'short');
  const r = await d.exec.submit(b);
  assert.ok(r.ok, r.reason);
  assert.strictEqual(d.books.lead.s.positions.ETH.side, 'short');
  const t = d.books.lead.s.trades.at(-1);
  assert.strictEqual(t.reason, 'reversed');
  assert.strictEqual(t.reversedBy, b.id);
  const risk = d.audit.tail(5, { type: 'risk', intentId: b.id })[0];
  assert.strictEqual(risk.reversal, true);
  const cl = d.audit.tail(5, { type: 'close' })[0];
  assert.strictEqual(cl.intentId, a.id);
  assert.strictEqual(cl.reversedBy, b.id);
});

test('TRD-11: no market order while a limit order works on the asset, and the ledger refuses it too (baseline: orphan filled later)', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  assert.ok((await d.exec.submit(intentFor(d, 'SOL', 'long', { type: 'limit' }))).ok);
  const r = await d.exec.submit(intentFor(d, 'SOL', 'long'));
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /existing exposure: an order on SOL is already working/);
  const direct = d.books.lead.open({ coin: 'SOL', side: 'long', margin: 100, lev: 2, stopPct: 3, tpPct: 9 }, d.market.mids.SOL.p);
  assert.deepStrictEqual(direct, { ok: false, reason: 'an order is working on this coin' });
});

test('TRD-13: a limit fills only when price trades through it by at least one tick, at maker fee, with the queue caveat recorded', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const i = intentFor(d, 'BTC', 'long', { type: 'limit' });
  const lim = i.entry.price;
  assert.ok((await d.exec.submit(i)).ok);
  const tick = d.books.lead.s.orders[0].tick;
  assert.strictEqual(tick, 1, 'BTC tick at ~52k is 1 (5 significant figures)');
  d.advance(1000); d.price('BTC', lim); d.tick();                     // touch: no fill
  assert.strictEqual(d.books.lead.s.orders.length, 1);
  d.advance(1000); d.price('BTC', lim - tick * 0.5); d.tick();        // half a tick through: no fill
  assert.strictEqual(d.books.lead.s.orders.length, 1);
  d.advance(1000); d.price('BTC', lim - tick); d.tick();              // one full tick through: fill at the limit
  const p = d.books.lead.s.positions.BTC;
  assert.ok(p);
  assert.strictEqual(p.entry, lim);
  close(p.feeIn, p.notional * MAKER, 1e-9);
  assert.match(p.fillModel, /queue position is not modelled/);
  const o = d.exec.orders().find((x) => x.cid === i.id);
  assert.strictEqual(o.state, 'filled');
  assert.deepStrictEqual(o.history.map((h) => h.state), ['new', 'working', 'filled']);
});

test('market fills record decision mid, fill price, slippage bps and latency', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const i = intentFor(d, 'ETH', 'short');
  d.clock.t += 250;                                    // 250 ms between decision and submit
  d.setPrices();
  const r = await d.exec.submit(i);
  assert.ok(r.ok, r.reason);
  close(r.fill.slippageBps, 3, 1e-6);
  close(r.fill.px, d.market.mids.ETH.p * (1 - 0.0003), 1e-9);
  assert.strictEqual(r.fill.decisionMid, d.market.mids.ETH.p);
  assert.strictEqual(r.fill.latencyMs, 250);
  const st = d.exec.stats();
  assert.strictEqual(st.filled, 1);
  close(st.avgSlippageBps, 3, 1e-6);
  assert.strictEqual(st.avgLatencyMs, 250);
  const p = d.books.lead.s.positions.ETH;
  assert.strictEqual(p.meta.intent.id, i.id);
  assert.strictEqual(p.meta.risk.approved, true);
  assert.ok(p.meta.risk.checks.length >= 17);
});

test('TRD-15: the journal links intent -> risk -> order -> fill -> close, including manual closes with exit fee, funding and slippage', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const i = intentFor(d, 'HYPE', 'long');
  assert.ok((await d.exec.submit(i)).ok);
  d.books.lead.payFunding(d.books.lead.s.positions.HYPE, 0.0000125);
  d.advance(5000); d.tick();
  const r = d.exec.closePosition('lead', 'HYPE', 'manual', 'user');
  assert.ok(r.ok);
  const chain = d.audit.chain(i.id).map((x) => `${x.type}:${x.state || ''}`);
  assert.deepStrictEqual(chain, ['intent:', 'risk:', 'order:new', 'fill:filled', 'close:']);
  const c = d.audit.chain(i.id).at(-1);
  assert.strictEqual(c.reason, 'manual');
  assert.strictEqual(c.by, 'user');
  for (const k of ['feeIn', 'feeOut', 'fees', 'funding', 'slipIn', 'slipOut', 'slippageUsd', 'pnl', 'entry', 'exit']) assert.ok(Number.isFinite(c[k]), `close record lacks ${k}`);
  close(c.feeOut, c.exit * c.size * TAKER, 1e-9);
  assert.ok(c.funding > 0);
});

test('client order ids: duplicates are rejected, including after a restart (restored from ledger and journal)', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const w = intentFor(d, 'DOGE', 'long', { type: 'limit' });
  assert.ok((await d.exec.submit(w)).ok);
  const f = intentFor(d, 'BTC', 'long');
  assert.ok((await d.exec.submit(f)).ok);
  d.store.flushAll();
  // restart: new ledger objects and execution engine on the same folder
  const store2 = new Store(d.dir, null);
  const lead2 = new Paper(store2, 10000, 'paper');
  const exec2 = new ExecutionEngine({ risk: d.risk, audit: d.audit, getMids: () => d.market.mids, books: { lead: lead2 }, now: d.now });
  const restored = exec2.orders({ state: 'working' });
  assert.deepStrictEqual(restored.map((o) => o.cid), [w.id]);
  for (const id of [w.id, f.id]) {
    const r = await exec2.submit({ ...intentFor(d, 'ETH', 'long'), id });
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /duplicate client order id/);
  }
});

test('order state machine rejects illegal transitions', () => {
  const om = new OrderManager({ now: () => 1 });
  const { order } = om.create({ cid: 'x1', asset: 'BTC', side: 'long', type: 'limit', px: 1 });
  om.transition(order, 'working');
  om.transition(order, 'cancelled', 'test');
  assert.throws(() => om.transition(order, 'filled'), /illegal order transition cancelled -> filled/);
  assert.strictEqual(om.create({ cid: 'x1' }).ok, false);
});

test('LiveVenue refuses everything with the exact blockers', () => {
  const v = new LiveVenue();
  assert.strictEqual(v.available().ok, false);
  const r = v.place({});
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /no live exchange adapter.*no exchange API credentials.*not been validated|no strategy has been validated/);
});

test('flattenAll cancels orders and closes every position; positions without a price are reported, not skipped', async () => {
  const d = makeDesk({ t0: Date.now(), books: ['lead', 'composite'], settings: { maxCorrelated: 10 } });
  d.tick();
  assert.ok((await d.exec.submit(intentFor(d, 'BTC', 'long'))).ok);
  assert.ok((await d.exec.submit(intentFor(d, 'ETH', 'short', { strategyId: 'composite' }))).ok);
  assert.ok((await d.exec.submit(intentFor(d, 'SOL', 'long', { type: 'limit' }))).ok);
  delete d.market.mids.ETH;
  d.market.mids.ETH = { fixed: true, p: 0, t: d.clock.t };
  const r = d.exec.flattenAll('operator flatten', 'user');
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.cancelled, 1);
  assert.deepStrictEqual(r.closed, ['BTC (lead)']);
  assert.deepStrictEqual(r.failed.map((x) => x.asset), ['ETH']);
  assert.ok(d.audit.tail(5, { type: 'incident' }).some((x) => x.what === 'flatten-incomplete'));
});

test('reconcile finds ledger/order-manager inconsistencies and unlinked positions', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  assert.ok((await d.exec.submit(intentFor(d, 'BTC', 'long'))).ok);
  assert.deepStrictEqual(d.exec.reconcile().issues, []);
  d.books.lead.s.orders.push({ coin: 'ETH', side: 'long', margin: 50, lev: 2, limit: 1, expires: d.clock.t + 1e6 });
  d.books.lead.s.positions.DOGE = { coin: 'DOGE', side: 'long', entry: 1, stop: 0, size: 1, margin: 1, lev: 1, meta: {} };
  const rec = d.exec.reconcile();
  assert.strictEqual(rec.ok, false);
  const txt = rec.issues.join('\n');
  assert.match(txt, /order on ETH has no client order id/);
  assert.match(txt, /position DOGE has no linked intent/);
  assert.match(txt, /position DOGE has no stop/);
});

test('cancel by client order id (brain/UI) is journaled', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const w = intentFor(d, 'ATOM', 'long', { type: 'limit', lev: 2 });
  const s = await d.exec.submit(w);
  assert.ok(s.ok, s.reason);
  assert.deepStrictEqual(d.exec.cancel(w.id, 'thesis invalidated', 'A09'), { ok: true });
  assert.strictEqual(d.books.lead.s.orders.length, 0);
  assert.strictEqual(d.exec.cancel(w.id).ok, false);
  assert.ok(d.audit.tail(5, { type: 'cancel', orderId: w.id }).some((x) => /thesis invalidated \(by A09\)/.test(x.reason)));
});

test('limit orders expire at the configured timeout (server time)', async () => {
  const d = makeDesk({ t0: Date.now(), settings: { limitTimeoutMin: 2 } });
  d.tick();
  const w = intentFor(d, 'BTC', 'long', { type: 'limit' });
  assert.ok((await d.exec.submit(w)).ok);
  d.advance(119000); d.tick();
  assert.strictEqual(d.books.lead.s.orders.length, 1);
  d.advance(2000); d.tick();
  assert.strictEqual(d.books.lead.s.orders.length, 0);
  assert.strictEqual(d.exec.orders().find((o) => o.cid === w.id).state, 'expired');
});

test('TRD-13: the trade-through tick uses the coin\'s szDecimals from meta (OP: 0.00001, not 0.000001)', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const i = intentFor(d, 'OP', 'long', { type: 'limit', lev: 2 });
  i.entry.price = Math.round(d.market.mids.OP.p * 0.9995 * 1e5) / 1e5;
  const r = await d.exec.submit(i);
  assert.ok(r.ok, r.reason);
  close(d.books.lead.s.orders[0].tick, 1e-5, 1e-15);
  d.advance(1000); d.price('OP', i.entry.price - 0.000005); d.tick();
  assert.strictEqual(d.books.lead.s.orders.length, 1, 'half a tick through must not fill');
  d.advance(1000); d.price('OP', i.entry.price - 0.00001); d.tick();
  assert.ok(d.books.lead.s.positions.OP);
});

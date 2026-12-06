// H2 / REL-1 / TRD-9: stage isolation, failure logging and counting, breaker, heartbeat
// separate from last price, stops checked regardless of the universe.
const test = require('node:test');
const assert = require('node:assert');
const { Paper } = require('../engine/paper');
const { makeDesk, intentFor } = require('./risk-helpers.test.js');

test('H2: a throwing stage is logged, counted and returned, never swallowed (baseline: 60 ticks, 0 logs, 0 alerts)', () => {
  const d = makeDesk({ t0: Date.now() });
  const logs = [];
  d.risk.log = (level, msg) => logs.push({ level, msg });
  d.tick();
  const lastPass = d.risk.heartbeat().lastPass;
  d.books.lead.mark = () => { throw new Error('mark exploded'); };
  d.advance(3000);
  const r = d.tick();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(logs.length, 1);
  assert.match(logs[0].msg, /risk stage book:lead failed \(1 in a row\): mark exploded/);
  const hb = d.risk.heartbeat();
  assert.strictEqual(hb.lastPass, lastPass, 'a failed pass must not refresh the heartbeat');
  assert.ok(hb.lastPrice > lastPass, 'prices kept arriving and are tracked separately');
  assert.strictEqual(hb.stages['book:lead'].errors, 1);
});

test('H2: N consecutive failures open the breaker, block orders and (critical stage) trip the kill switch, cancelling orders elsewhere', async () => {
  const d = makeDesk({ t0: Date.now(), books: ['lead', 'composite'], settings: { breakerN: 3 } });
  d.tick();
  const w = intentFor(d, 'ETH', 'long', { type: 'limit', strategyId: 'composite' });
  assert.ok((await d.exec.submit(w)).ok);
  d.books.lead.mark = () => { throw new Error('bad ledger'); };
  for (let i = 0; i < 3; i++) { d.advance(3000); d.tick(); }
  const hb = d.risk.heartbeat();
  assert.deepStrictEqual(hb.breakersOpen, ['book:lead']);
  assert.strictEqual(hb.ok, false);
  assert.match(d.risk.circuit().blockers.join(), /risk stage book:lead breaker open/);
  assert.strictEqual(d.risk.killState, 'tripped');
  assert.match(d.risk.killReason, /book:lead failed 3 times in a row/);
  assert.strictEqual(d.books.composite.s.orders.length, 0, 'working order in the healthy book survived');
  const inc = d.audit.tail(20, { type: 'incident' });
  assert.ok(inc.some((x) => x.what === 'breaker-open' && x.stage === 'book:lead'));
});

test('H2: stage isolation: one failing book does not stop stops in another book', async () => {
  const d = makeDesk({ t0: Date.now(), books: ['lead', 'composite'] });
  d.tick();
  const i = intentFor(d, 'BTC', 'long', { strategyId: 'composite' });
  assert.ok((await d.exec.submit(i)).ok);
  d.books.lead.mark = () => { throw new Error('lead broken'); };
  d.advance(3000);
  d.price('BTC', i.stop * 0.999);
  const r = d.tick();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.closed.length, 1);
  assert.strictEqual(r.closed[0].reason, 'stop');
  assert.ok(!d.books.composite.s.positions.BTC);
});

test('H2: a breaker closes again when the stage recovers (the tripped kill switch does not re-arm itself)', () => {
  const d = makeDesk({ t0: Date.now(), settings: { breakerN: 2 } });
  d.tick();
  const real = d.books.lead.mark.bind(d.books.lead);
  d.books.lead.mark = () => { throw new Error('flaky'); };
  d.advance(3000); d.tick(); d.advance(3000); d.tick();
  assert.deepStrictEqual(d.risk.heartbeat().breakersOpen, ['book:lead']);
  d.books.lead.mark = real;
  d.advance(3000);
  assert.ok(d.tick().ok);
  assert.deepStrictEqual(d.risk.heartbeat().breakersOpen, []);
  assert.strictEqual(d.risk.killState, 'tripped');
});

test('H2: the persistent real trigger (ledger with an empty equity curve) no longer throws (baseline: TypeError on every tick)', () => {
  const saved = { start: 10000, balance: 10000, positions: {}, orders: [], trades: [], curve: [], fees: 0, funding: 0, seq: 1 };
  const store = { load: () => JSON.parse(JSON.stringify(saved)), save() {}, writeNow() {} };
  const p = new Paper(store, 10000, 'paper');
  assert.doesNotThrow(() => p.mark({ BTC: 50000 }, null, Date.now() + 120000, true));
  assert.ok(p.s.curve.length >= 1);
});

test('H2: async stages are guarded too', async () => {
  const d = makeDesk({ t0: Date.now() });
  const r = await d.risk.guard('funding:lead', async () => { throw new Error('fundingHistory 429'); });
  assert.strictEqual(r.ok, false);
  assert.match(r.error, /429/);
  assert.strictEqual(d.risk.heartbeat().stages['funding:lead'].consecutive, 1);
  const ok = await d.risk.guard('funding:lead', async () => 7);
  assert.deepStrictEqual(ok, { ok: true, value: 7 });
});

test('heartbeat: no orders before the risk loop has completed a pass; a stale heartbeat blocks orders', async () => {
  const d = makeDesk({ t0: Date.now() });
  let r = await d.exec.submit(intentFor(d, 'BTC', 'long'));
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /risk loop has not completed a pass yet/);
  d.tick();
  d.clock.t += 16000; d.setPrices();                   // fresh prices, but the loop has not run for 16 s
  r = await d.exec.submit(intentFor(d, 'BTC', 'long'));
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /risk loop heartbeat stale 16 s/);
});

test('TRD-9: stops are enforced even when the universe/meta failed to load (baseline: tick returned early)', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const i = intentFor(d, 'SOL', 'short');
  assert.ok((await d.exec.submit(i)).ok);
  d.market.meta = null;                                // universe failed to load
  d.advance(3000);
  d.price('SOL', i.stop * 1.001);
  const r = d.tick();
  assert.strictEqual(r.closed.length, 1);
  assert.strictEqual(r.closed[0].reason, 'stop');
});

test('DATA-3/sanity: a position without a usable price is reported and blocks new orders (baseline: silently skipped)', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  assert.ok((await d.exec.submit(intentFor(d, 'DOGE', 'long'))).ok);
  delete d.market.mids.DOGE;
  d.market.mids.DOGE = { fixed: true, p: NaN, t: d.clock.t };
  d.advance(3000);
  const r = d.tick();
  assert.deepStrictEqual(r.unpriced, ['DOGE (lead)']);
  assert.match(d.risk.circuit().blockers.join(), /no usable price for open position\(s\): DOGE \(lead\)/);
});

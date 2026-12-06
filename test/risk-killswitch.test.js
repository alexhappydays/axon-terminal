// H1 / TRD-1 / REL-2 / TRD-7 / DATA-2/kill / REL-3: kill switch, pause, halts and the persisted control plane.
// Each test names the baseline behaviour it would have caught.
const test = require('node:test');
const assert = require('node:assert');
const { Store } = require('../engine/store');
const { Control } = require('../engine/control');
const { makeDesk, intentFor } = require('./risk-helpers.test.js');

async function restingLong(d, coin, o = {}) {
  const i = intentFor(d, coin, 'long', { type: 'limit', ...o });
  const r = await d.exec.submit(i);
  assert.ok(r.ok, r.reason);
  assert.strictEqual(r.state, 'working');
  return { i, r, limit: i.entry.price };
}

test('H1: kill cancels resting orders at once and a later trade-through cannot fill them (baseline: order filled after kill)', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const { i, limit } = await restingLong(d, 'ETH');
  d.risk.kill('manual test kill', 'user');
  assert.strictEqual(d.books.lead.s.orders.length, 0, 'ledger still holds a working order after kill');
  assert.strictEqual(d.exec.orders().find((o) => o.cid === i.id).state, 'cancelled');
  d.advance(3000);
  d.price('ETH', limit * 0.99);                       // trades well through the limit
  d.tick();
  assert.deepStrictEqual(Object.keys(d.books.lead.s.positions), [], 'a position opened after the kill switch');
  const cancels = d.audit.tail(50, { type: 'cancel' });
  assert.ok(cancels.some((r) => r.orderId === i.id && /kill switch/.test(r.reason)), 'cancel not journaled with its reason');
});

test('H1: the fill-time re-check refuses a fill even if the cancel listener never ran', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const { i, limit } = await restingLong(d, 'SOL');
  d.risk.removeAllListeners('kill');                  // simulate a missed cancel
  d.risk.kill('kill without listener', 'user');
  assert.strictEqual(d.books.lead.s.orders.length, 1);
  d.advance(3000);
  d.price('SOL', limit * 0.99);
  d.tick();
  assert.deepStrictEqual(Object.keys(d.books.lead.s.positions), []);
  const o = d.exec.orders().find((x) => x.cid === i.id);
  assert.strictEqual(o.state, 'cancelled');
  assert.match(o.reason, /fill-time risk check: kill switch/);
});

test('H1: pause cancels working orders in every book atomically; resume does not re-arm a tripped kill switch (TRD-7)', async () => {
  const d = makeDesk({ t0: Date.now(), books: ['lead', 'composite'] });
  d.tick();
  await restingLong(d, 'ETH');
  await restingLong(d, 'SOL', { strategyId: 'composite' });
  assert.strictEqual(d.books.lead.s.orders.length + d.books.composite.s.orders.length, 2);
  d.control.pause('operator pause', 'user');
  assert.strictEqual(d.books.lead.s.orders.length + d.books.composite.s.orders.length, 0);
  assert.strictEqual(d.exec.orders({ state: 'working' }).length, 0);
  d.risk.kill('trip while paused', 'user');
  d.control.resume('user');
  assert.strictEqual(d.control.paused, false);
  assert.strictEqual(d.risk.killState, 'tripped', 'resume silently re-armed the kill switch');
  const r = await d.exec.submit(intentFor(d, 'BTC', 'long'));
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /kill switch/);
});

test('H1: the daily-loss halt cancels that book\'s working orders on the tick that crosses it', async () => {
  const d = makeDesk({ t0: Date.now(), settings: { dailyLossPct: 0.5 } });
  d.tick();
  const pos = await d.exec.submit(intentFor(d, 'BTC', 'long', { lev: 5 }));
  assert.ok(pos.ok, pos.reason);
  const { i } = await restingLong(d, 'ETH');
  // BTC drops just enough for the day to cross -0.5% while staying above its stop (~0.9% of equity away).
  const p = d.books.lead.s.positions.BTC;
  const drop = 60 / p.size;                           // ~0.6% of equity
  d.advance(3000);
  d.price('BTC', p.entry - drop);
  d.tick();
  assert.ok(d.books.lead.s.positions.BTC, 'stop should not have been hit');
  assert.ok(d.control.halted('lead'), 'daily halt not set');
  assert.strictEqual(d.books.lead.s.orders.length, 0, 'working order survived the daily-loss halt');
  assert.strictEqual(d.exec.orders().find((o) => o.cid === i.id).state, 'cancelled');
});

test('kill state machine: armed -> tripped -> acknowledged -> armed, only by a person, with the high-water mark re-based', () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  assert.strictEqual(d.control.killState, 'armed');
  d.risk.kill('test', 'user');
  assert.strictEqual(d.control.killState, 'tripped');
  assert.strictEqual(d.control.acknowledge('system').ok, false);
  assert.strictEqual(d.control.rearm('user').ok, false, 'rearm must require acknowledgement first');
  assert.strictEqual(d.control.acknowledge('user').ok, true);
  assert.strictEqual(d.control.killState, 'acknowledged');
  const r = d.control.rearm('user', { lead: 9000 });
  assert.ok(r.ok);
  assert.strictEqual(d.control.killState, 'armed');
  assert.strictEqual(d.control.book('lead').hwm, 9000);
  const kills = d.audit.tail(10, { type: 'kill' }).map((x) => x.action);
  assert.deepStrictEqual(kills, ['rearm', 'acknowledge', 'trip']);
});

test('risk.reset refuses to re-arm while the circuit is open', () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  d.risk.kill('test', 'user');
  d.clock.t += 20000;                                  // prices now 20 s old
  const r = d.risk.reset('user');
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /circuit/);
  d.setPrices(); d.tick();
  assert.ok(d.risk.reset('user').ok);
  assert.strictEqual(d.risk.killState, 'armed');
});

test('DATA-2/kill: drawdown is measured from the high-water mark, not the starting balance', () => {
  const d = makeDesk({ t0: Date.now(), settings: { killPct: 15 } });
  const c = d.control;
  c.updateEquity('lead', 10000, { killPct: 15, killBook: true });
  c.updateEquity('lead', 12000, { killPct: 15, killBook: true });
  // 10150 is +1.5% vs the start (the baseline rule never trips) but -15.4% from the 12000 peak.
  const r = c.updateEquity('lead', 10150, { killPct: 15, killBook: true });
  assert.ok(r.killedNow, 'kill switch did not trip on a 15.4% drawdown from the high-water mark');
  assert.strictEqual(c.killState, 'tripped');
  assert.match(c.killReason, /high-water mark 12000/);
});

test('REL-3: pause, kill state, high-water mark and the daily baseline survive a restart (baseline: all reset)', () => {
  const d = makeDesk({ t0: Date.UTC(2026, 11, 3, 9, 0, 0) });
  const c = d.control;
  c.updateEquity('lead', 10000, { dailyLossPct: 5 });
  c.updateEquity('lead', 9400, { dailyLossPct: 5 });
  assert.ok(c.halted('lead'));
  c.pause('operator', 'user');
  c.kill('test', 'user');
  c.markCleanStop();
  const store2 = new Store(d.dir, null);
  const c2 = new Control({ store: store2, now: () => Date.UTC(2026, 11, 3, 15, 0, 0) });
  assert.strictEqual(c2.paused, true);
  assert.strictEqual(c2.killState, 'tripped');
  assert.strictEqual(c2.book('lead').hwm, 10000);
  assert.strictEqual(c2.book('lead').day.startEq, 10000, 'daily baseline reset to the reduced equity after restart');
  assert.ok(c2.halted('lead'));
  // Same UTC day: the baseline stays; next UTC day: re-based and the daily halt clears (audited).
  const r = c2.updateEquity('lead', 9400, { dailyLossPct: 5 });
  assert.strictEqual(r.dayStartEq, 10000);
  const c3 = new Control({ store: new Store(d.dir, null), now: () => Date.UTC(2026, 11, 4, 0, 0, 5) });
  const r3 = c3.updateEquity('lead', 9400, { dailyLossPct: 5 });
  assert.strictEqual(r3.dayStartEq, 9400);
  assert.strictEqual(c3.halted('lead'), false);
});

test('REL-3: an unclean shutdown starts the desk paused until a person resumes it', () => {
  const d = makeDesk({ t0: Date.now() });
  assert.strictEqual(d.control.paused, false);
  // no markCleanStop(): simulate a crash
  const c2 = new Control({ store: new Store(d.dir, null), now: d.now });
  assert.strictEqual(c2.paused, true);
  assert.match(c2.s.pause.reason, /did not shut down cleanly/);
  c2.resume('user');
  c2.markCleanStop();
  const c3 = new Control({ store: new Store(d.dir, null), now: d.now });
  assert.strictEqual(c3.paused, false);
});

test('REL-3: a corrupt control.json starts paused and is quarantined, not replaced by defaults silently', () => {
  const fs = require('fs');
  const path = require('path');
  const d = makeDesk({ t0: Date.now() });
  d.control.markCleanStop();
  // remove backups so there is nothing to restore from
  for (const f of fs.readdirSync(d.dir)) if (/^control\.json\.bak/.test(f)) fs.unlinkSync(path.join(d.dir, f));
  fs.writeFileSync(path.join(d.dir, 'control.json'), '{"pause": {"on": tr');
  const store = new Store(d.dir, null);
  const errs = [];
  store.onError = (n, e) => errs.push(e.message);
  const c = new Control({ store, now: d.now });
  assert.strictEqual(c.paused, true);
  assert.match(c.s.pause.reason, /unreadable/);
  assert.ok(fs.readdirSync(d.dir).some((f) => /^control\.json\.corrupt-\d+$/.test(f)));
  assert.ok(errs.length >= 1);
});

test('live environment is refused with the exact blockers', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const r = await d.exec.submit(intentFor(d, 'BTC', 'long', { env: 'live' }));
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /no live exchange adapter/);
  const ls = d.exec.liveStatus();
  assert.strictEqual(ls.available, false);
  assert.strictEqual(ls.blockers.length, 4);
  assert.strictEqual(d.control.setEnv('live', 'user').ok, false);
});

test('REL-3 + H1: restarting into a tripped kill switch cancels working orders restored from the ledger', async () => {
  const { Paper } = require('../engine/paper');
  const { ExecutionEngine } = require('../engine/execution');
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const { i } = await restingLong(d, 'ETH');
  d.risk.removeAllListeners('kill');                  // the crash happens before the cancel ran
  d.risk.kill('tripped just before a crash', 'system');
  assert.strictEqual(d.books.lead.s.orders.length, 1);
  const lead2 = new Paper(new Store(d.dir, null), 10000, 'paper');
  assert.strictEqual(lead2.s.orders.length, 1);
  const exec2 = new ExecutionEngine({ risk: d.risk, audit: d.audit, getMids: () => d.market.mids, books: { lead: lead2 }, now: d.now });
  assert.strictEqual(lead2.s.orders.length, 0);
  assert.strictEqual(exec2.orders().find((o) => o.cid === i.id).state, 'cancelled');
});

// Regression tests for the trading verification pass:
//   TRD-V1  an order cancelled by an auto-kill inside Paper.mark must not come back into the ledger
//   TRD-V2  switching auto-trading off while submit() waits on its market fetch stops that order
//   TRD-V6  a shadow book past the drawdown limit is marked halted and a person can re-base it
//   REL-2   a kill-switch trip that could not be saved is reported, and restored from the journal
//   TRD-V5  the trade-rate and near-duplicate windows survive an engine restart
//   UPG-4   positions carried over from the previous build are not a recurring reconcile issue
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const H = require('./risk-helpers.test.js');
const { Store } = require('../engine/store');
const { Audit } = require('../engine/audit');
const { Control } = require('../engine/control');
const { RiskEngine } = require('../engine/risk');
const { ExecutionEngine } = require('../engine/execution');
const { createHandlers } = require('../engine/ipc');

const T0 = Date.UTC(2026, 11, 3, 12, 0, 0);

// ------------------------------------------------------------------ TRD-V1
test('TRD-V1: an auto-kill that fires inside the ledger loop leaves no order behind, and nothing fills after re-arm', async () => {
  const d = H.makeDesk({ t0: T0 });
  d.tick();
  assert.ok((await d.exec.submit(H.intentFor(d, 'SOL', 'long', { type: 'limit' }))).ok);
  assert.ok((await d.exec.submit(H.intentFor(d, 'DOGE', 'long', { type: 'limit' }))).ok);
  assert.deepEqual(d.books.lead.s.orders.map((o) => o.coin), ['SOL', 'DOGE']);
  // The Hyperliquid WS drops while the mids stay fresh: the circuit opens at this tick.
  d.market.feeds[0].state = 'reconnecting';
  d.advance(1000); d.tick();
  assert.equal(d.control.killState, 'armed');
  // 61 s later both limits trade through: the fill-time re-check of the first order trips the auto-kill.
  d.advance(61000);
  const sol = d.books.lead.s.orders.find((o) => o.coin === 'SOL'), doge = d.books.lead.s.orders.find((o) => o.coin === 'DOGE');
  d.price('SOL', sol.limit - sol.tick * 2); d.price('DOGE', doge.limit - doge.tick * 2);
  d.tick();
  assert.equal(d.control.killState, 'tripped');
  assert.deepEqual(d.books.lead.s.orders, [], 'the kill cancelled every ledger order, none came back');
  assert.deepEqual(d.exec.orders().map((o) => o.state).sort(), ['cancelled', 'cancelled']);
  assert.equal(d.exec.om.working().length, 0);
  assert.deepEqual(d.exec.reconcile().issues, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(d.dir, 'paper.json'), 'utf8')).orders, [], 'and the saved ledger agrees');
  // A person re-arms after the feed recovers; price trades through again.
  d.market.feeds[0].state = 'live';
  d.advance(1000); d.tick();
  assert.equal(d.risk.reset('user').state, 'armed');
  d.advance(1000); d.price('SOL', sol.limit - sol.tick * 2); d.price('DOGE', doge.limit - doge.tick * 2);
  const r = d.tick();
  assert.deepEqual(r.events.filter((e) => e.type === 'filled'), []);
  assert.deepEqual(Object.keys(d.books.lead.s.positions), []);
  assert.equal(d.audit.tail(50, { type: 'fill' }).filter((x) => x.unmanaged).length, 0, 'no unmanaged fill was journaled');
});

test('TRD-V1: orders removed from the ledger while a fill gate runs are not worked or written back', () => {
  const d = H.makeDesk({ t0: T0 });
  const book = d.books.lead;
  const mk = (coin, limit) => book.place({ coin, side: 'long', margin: 100, lev: 2, limit, expires: T0 + 600e3, stopPx: limit * 0.9, tpPx: limit * 1.3, cid: `c-${coin}` }, T0).order;
  const a = mk('SOL', 100), b = mk('DOGE', 1), c = mk('ETH', 2000);
  const seen = [];
  // The gate of the first order cancels everything (what the kill listener does), then asks to wait.
  book.setFillGate((o) => { seen.push(o.coin); if (o === a) { book.cancelAllOrders(); return { ok: false, defer: true, reason: 'circuit open' }; } return { ok: false, defer: false, reason: 'kill switch tripped' }; });
  const res = book.mark({ SOL: 99, DOGE: 0.9, ETH: 2500 }, null, T0 + 1000);
  assert.deepEqual(seen, ['SOL'], 'orders already cancelled are not offered to the gate');
  assert.deepEqual(res.events, []);
  assert.deepEqual(book.s.orders, []);
  assert.ok(b && c);
  // The ordinary cases still behave: a deferred order stays, a refused one goes, an untouched one stays.
  const x = mk('SOL', 100), y = mk('DOGE', 1), z = mk('ETH', 2000);
  book.setFillGate((o) => (o === x ? { ok: false, defer: true, reason: 'stale' } : { ok: false, defer: false, reason: 'refused' }));
  const r2 = book.mark({ SOL: 99, DOGE: 0.9, ETH: 2500 }, null, T0 + 2000);
  assert.deepEqual(r2.events.map((e) => `${e.type}:${e.coin}`), ['deferred:SOL', 'cancelled:DOGE']);
  assert.deepEqual(book.s.orders.map((o) => o.coin), ['SOL', 'ETH']);
  assert.ok(y && z);
});

// ------------------------------------------------------------------ TRD-V7
test('TRD-V7: a target fills on a one-tick trade-through (not on a touch), and the trade records that fill rule', () => {
  const { tickSize } = require('../engine/paper');
  const d = H.makeDesk({ t0: T0 });
  const book = d.books.lead;
  book.setFillGate(null);
  const p = book.open({ coin: 'BTC', side: 'long', margin: 1000, lev: 3, stopPx: 49000, tpPx: 52000, slip: 0 }, 50000, T0).position;
  assert.equal(book.mark({ BTC: p.tp }, null, T0 + 1000).length, 0, 'a touch of the target does not fill');
  const closed = book.mark({ BTC: p.tp + tickSize(p.tp) }, null, T0 + 2000);
  assert.equal(closed.length, 1);
  assert.equal(closed[0].reason, 'take_profit');
  assert.equal(closed[0].exit, p.tp);
  assert.match(closed[0].exitSlipModel, /trade-through of >= 1 tick/);
});

// ------------------------------------------------------------------ TRD-V2
test('TRD-V2: auto-trading switched off during the market fetch refuses the order (market and limit); a manual order still goes', async () => {
  const d = H.makeDesk({ t0: T0 });
  d.tick();
  const held = () => { let release; const gate = new Promise((r) => { release = r; }); d.exec.market = { ensureBook: () => gate }; return release; };
  let release = held();
  const p = d.exec.submit(H.intentFor(d, 'BTC', 'long'));
  d.settings.autoTrade = false;
  assert.deepEqual(d.exec.onSettingsChanged('user'), { autoTrade: false, cancelled: 0 });
  release();
  const r = await p;
  assert.equal(r.ok, false);
  assert.match(r.reason, /auto-trading is off/);
  assert.deepEqual(Object.keys(d.books.lead.s.positions), []);

  d.settings.autoTrade = true; d.exec.onSettingsChanged('user');
  release = held();
  const p2 = d.exec.submit(H.intentFor(d, 'ETH', 'long', { type: 'limit' }));
  d.settings.autoTrade = false; d.exec.onSettingsChanged('user');
  release();
  const r2 = await p2;
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /auto-trading is off/);
  assert.deepEqual(d.books.lead.s.orders, []);
  assert.equal(d.exec.om.working().length, 0);
  const rej = d.audit.tail(10, { type: 'order' }).filter((x) => x.state === 'rejected');
  assert.equal(rej.length, 2, 'both refusals are journaled');

  // The switch governs the agents only: an order the user places by hand during the same window goes through.
  release = held();
  const p3 = d.exec.submit(H.intentFor(d, 'SOL', 'long'), { manual: true });
  release();
  assert.equal((await p3).ok, true);
});

// ------------------------------------------------------------------ TRD-V6
test('TRD-V6: a shadow book past the drawdown limit is marked halted, and only a person can re-base it', async () => {
  const d = H.makeDesk({ t0: T0, books: ['lead', 'momentum'], settings: { dailyLossPct: 20 } });
  d.tick();
  d.books.momentum.s.balance -= 1600; d.advance(1000); d.tick();        // 16% drawdown in the shadow book
  assert.equal(d.control.killState, 'armed', 'a shadow book never trips the desk kill switch');
  const cb = () => d.control.s.books.momentum;
  assert.equal(cb().ddHalt.on, true);
  assert.match(cb().ddHalt.reason, /drawdown 16\.00% .* 15% limit/);
  assert.ok(!(d.control.s.books.lead.ddHalt && d.control.s.books.lead.ddHalt.on));
  assert.equal(d.audit.tail(20, { type: 'control' }).filter((x) => x.action === 'drawdown-halt' && x.book === 'momentum').length, 1, 'journaled once');
  d.advance(26 * 3600e3); d.tick();                                      // a day later it is still frozen
  const r = await d.exec.submit(H.intentFor(d, 'BTC', 'long', { strategyId: 'momentum' }));
  assert.equal(r.ok, false);
  assert.match(r.reason, /drawdown kill threshold/);
  assert.equal(d.audit.tail(50, { type: 'control' }).filter((x) => x.action === 'drawdown-halt').length, 1, 'still journaled once');

  assert.equal(d.exec.rebaseBook('momentum', 'A09').ok, false, 'an agent cannot re-base');
  assert.equal(d.exec.rebaseBook('momentum', 'system').ok, false);
  assert.equal(d.exec.rebaseBook('lead', 'user').ok, false, 'the lead desk is re-based only by re-arming the kill switch');
  assert.equal(d.exec.rebaseBook('nope', 'user').ok, false);
  assert.equal(cb().hwm, 10000);
  const rb = d.exec.rebaseBook('momentum', 'user');
  assert.equal(rb.ok, true);
  assert.equal(rb.from, 10000);
  assert.equal(rb.to, 8400);
  assert.equal(cb().hwm, 8400);
  assert.equal(cb().ddHalt.on, false);
  assert.equal(d.control.s.books.lead.hwm, 10000, 'the lead desk is untouched');
  assert.equal(d.audit.tail(20, { type: 'control' }).filter((x) => x.action === 'rebase-book' && x.book === 'momentum' && x.by === 'user').length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(d.dir, 'control.json'), 'utf8')).books.momentum.hwm, 8400, 'saved at once');
  const r2 = await d.exec.submit(H.intentFor(d, 'ETH', 'long', { strategyId: 'momentum' }));
  assert.equal(r2.ok, true, r2.reason);
});

test('TRD-V6: the drawdown halt clears by itself when the book recovers, and re-basing is refused while the kill switch is not armed', () => {
  const d = H.makeDesk({ t0: T0, books: ['lead', 'momentum'], settings: { dailyLossPct: 20 } });
  d.tick();
  d.books.momentum.s.balance -= 1600; d.advance(1000); d.tick();
  assert.equal(d.control.s.books.momentum.ddHalt.on, true);
  d.risk.kill('test', 'user');
  assert.match(d.exec.rebaseBook('momentum', 'user').reason, /kill switch/);
  d.books.momentum.s.balance += 200; d.advance(1000); d.tick();          // 14% now
  assert.equal(d.control.s.books.momentum.ddHalt.on, false);
  assert.equal(d.audit.tail(20, { type: 'control' }).filter((x) => x.action === 'drawdown-halt-cleared').length, 1);
});

test('TRD-V6: risk:rebase is a user-only channel, and the engine reports a halted book as halted, not active', () => {
  const d = H.makeDesk({ t0: T0, books: ['lead', 'momentum'], settings: { dailyLossPct: 20 } });
  d.tick();
  d.books.momentum.s.balance -= 1600; d.advance(1000); d.tick();
  const { Engine } = require('../engine/engine');
  const { validateInvoke, CHANNELS } = require('../main.js');
  const fake = { control: d.control, sandbox: { retired: { news: { t: 1, reason: 'failed its review' } } }, sandboxActive: (id) => id === 'momentum' };
  const status = (id) => Engine.prototype.bookStatus.call(fake, id);
  assert.equal(status('lead').state, 'trading');
  assert.equal(status('lead').canRebase, false);
  const st = status('momentum');
  assert.equal(st.state, 'halted-drawdown');
  assert.equal(st.enabled, true);
  assert.equal(st.canRebase, true);
  assert.match(st.reason, /drawdown 16\.00%/);
  assert.equal(status('news').state, 'retired');
  assert.equal(status('news').reason, 'failed its review');
  assert.equal(status('funding').state, 'off');

  assert.ok(CHANNELS.includes('risk:rebase'));
  assert.deepEqual(validateInvoke({ ch: 'risk:rebase', arg: { book: 'momentum', by: 'A09' } }).arg, { book: 'momentum' }, 'the caller cannot name who is acting');
  assert.equal(validateInvoke({ ch: 'risk:rebase', arg: {} }).ok, false);
  const pushed = [];
  const E = { exec: d.exec, risk: d.risk, control: d.control, books: d.books, store: d.store, push: (t) => pushed.push(t), riskView: () => ({}), portfolio: () => ({}), log: () => {} };
  const Hh = createHandlers(E);
  assert.throws(() => Hh['risk:rebase']({ book: 'nope' }), /unknown book/);
  assert.throws(() => Hh['risk:rebase']({}), /book/);
  assert.equal(Hh['risk:rebase']({ book: 'lead' }).ok, false);
  const r = Hh['risk:rebase']({ book: 'momentum' });
  assert.equal(r.ok, true);
  assert.equal(r.persisted, true);
  assert.equal(r.to, 8400);
  assert.deepEqual(pushed.slice(-2), ['risk', 'portfolio']);
  assert.equal(status('momentum').state, 'trading');
  assert.equal(d.audit.tail(5, { type: 'control' }).find((x) => x.action === 'rebase-book').by, 'user');
});

// ------------------------------------------------------------------ REL-2
function controlOn(dir, now) {
  const store = new Store(dir, null, { backupEveryMs: 0 });
  const audit = new Audit(dir, { now });
  const logs = [];
  const control = new Control({ store, audit, now, log: (lvl, msg) => logs.push(`${lvl}: ${msg}`) });
  return { store, audit, control, logs };
}
// Makes every write of one store file fail the way a read-only or locked file does.
function blockWrites(store, name) {
  const orig = store.writeNow.bind(store);
  let blocked = true;
  store.writeNow = (n, data) => { if (blocked && n === name) { store.fail(n, new Error("EPERM: operation not permitted, rename 'C:\\data\\control.json.tmp' -> 'C:\\data\\control.json'")); return false; } return orig(n, data); };
  return () => { blocked = false; };
}

test('REL-2: a kill-switch trip that cannot be saved says so, and the next start restores it from the journal', (t) => {
  const dir = H.tmpDir();
  const clock = { t: T0 };
  const now = () => clock.t;
  const a = controlOn(dir, now);
  assert.equal(a.control.killState, 'armed');
  const unblock = blockWrites(a.store, 'control');
  const origErr = console.error; console.error = () => {};
  t.after(() => { console.error = origErr; });
  clock.t += 5000;
  const r = a.control.kill('manual kill', 'user');
  assert.equal(r.ok, true);
  assert.equal(r.state, 'tripped');
  assert.equal(r.persisted, false, 'the caller is told the trip was not saved');
  assert.equal(a.control.snapshot().persisted, false);
  assert.deepEqual(a.store.health().unsaved.map((u) => u.name), ['control']);
  // Tripping again retries the save and still reports the truth.
  assert.equal(a.control.kill('manual kill', 'user').persisted, false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'control.json'), 'utf8')).kill.state, 'armed', 'the file on disk is stale');
  a.control.markCleanStop();                                             // cannot be saved either
  void unblock;

  // Restart on the same folder (write access is back): the saved file says armed, the journal says tripped.
  clock.t += 60000;
  const b = controlOn(dir, now);
  assert.equal(b.control.killState, 'tripped', 'fails safe to tripped');
  assert.equal(b.control.killed, true);
  assert.match(b.control.killReason, /not saved|never saved/);
  assert.match(b.control.killReason, /manual kill/);
  assert.equal(b.control.snapshot().persisted, true);
  assert.deepEqual(b.store.health().unsaved, []);
  assert.equal(b.audit.tail(10, { type: 'incident' }).filter((x) => x.what === 'control-kill-unsaved').length, 1);
  // Resuming the unclean-shutdown pause must not re-arm it.
  b.control.resume('user');
  assert.equal(b.control.killed, true);
  // A person acknowledges and re-arms; that state is saved and the next start trusts it.
  assert.equal(b.control.acknowledge('user').ok, true);
  const ra = b.control.rearm('user', {});
  assert.equal(ra.ok, true);
  assert.equal(ra.persisted, true);
  b.control.markCleanStop();
  clock.t += 60000;
  const c = controlOn(dir, now);
  assert.equal(c.control.killState, 'armed');
  assert.equal(c.control.paused, false);
});

test('REL-2: a saved kill state is trusted as before (no false trip from old journal records)', () => {
  const dir = H.tmpDir();
  const clock = { t: T0 };
  const now = () => clock.t;
  const a = controlOn(dir, now);
  assert.equal(a.control.kill('one', 'user').persisted, true);
  a.control.acknowledge('user'); a.control.rearm('user', {});
  a.control.markCleanStop();
  clock.t += 1000;
  const b = controlOn(dir, now);
  assert.equal(b.control.killState, 'armed');
  b.control.kill('two', 'user');
  b.control.markCleanStop();
  clock.t += 1000;
  const c = controlOn(dir, now);
  assert.equal(c.control.killState, 'tripped');
  assert.equal(c.control.killReason, 'two');
  assert.equal(c.audit.tail(20, { type: 'incident' }).filter((x) => x.what === 'control-kill-unsaved').length, 0);
});

test('REL-2: the store reports files it could not write, and clears them once a write succeeds', () => {
  const dir = H.tmpDir();
  const store = new Store(dir, null, { backupEveryMs: 0 });
  const seen = [];
  store.onError = (name) => seen.push(name);
  const origErr = console.error; console.error = () => {};
  try {
    fs.mkdirSync(store.file('blocked'));                                 // a rename onto a directory fails on every platform
    assert.equal(store.writeNow('blocked', { a: 1 }), false);
    assert.equal(store.writeNow('fine', { a: 1 }), true);
    const h = store.health();
    assert.deepEqual(h.unsaved.map((u) => u.name), ['blocked']);
    assert.ok(h.unsaved[0].error && h.unsaved[0].t > 0);
    assert.deepEqual(seen, ['blocked']);
    fs.rmdirSync(store.file('blocked'));
    assert.equal(store.flushAll().ok, true);
    assert.deepEqual(store.health().unsaved, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(store.file('blocked'), 'utf8')), { a: 1 });
  } finally { console.error = origErr; }
});

test('REL-2: risk:kill and risk:reset tell the window when the state was not saved', () => {
  const d = H.makeDesk({ t0: T0 });
  d.tick();
  const pushed = [];
  const E = { exec: d.exec, risk: d.risk, control: d.control, push: (t) => pushed.push(t), riskView: () => ({}), portfolio: () => ({}), store: d.store, log: () => {} };
  const Hh = createHandlers(E);
  const origErr = console.error; console.error = () => {};
  try {
    const unblock = blockWrites(d.store, 'control');
    const r = Hh['risk:kill']({ reason: 'disk test' });
    assert.equal(r.ok, true);
    assert.equal(r.state, 'tripped');
    assert.equal(r.persisted, false);
    assert.match(r.warning, /could not be saved/i);
    assert.match(r.warning, /\(EPERM: operation not permitted\)\. If the app closes/, 'the cause without file paths, so the advice fits a toast');
    const again = Hh['risk:kill']({ reason: 'disk test' });
    assert.equal(again.persisted, false, 'already tripped, still not saved');
    unblock();
    const ok = Hh['risk:reset']({});
    assert.equal(ok.ok, true);
    assert.equal(ok.persisted, true);
    assert.equal(ok.warning, undefined);
    const k2 = Hh['risk:kill']({ reason: 'saved this time' });
    assert.equal(k2.persisted, true);
    assert.equal(k2.warning, undefined);
  } finally { console.error = origErr; }
});

// ------------------------------------------------------------------ TRD-V5
test('TRD-V5: the trade-rate limit and the near-duplicate window survive an engine restart', async () => {
  const d = H.makeDesk({ t0: T0, settings: { maxTradesPerHour: 2, maxCorrelated: 10 } });
  d.tick();
  assert.equal((await d.exec.submit(H.intentFor(d, 'BTC', 'long'))).ok, true);
  assert.equal((await d.exec.submit(H.intentFor(d, 'ETH', 'long'))).ok, true);
  const third = await d.exec.submit(H.intentFor(d, 'SOL', 'long'));
  assert.match(third.reason, /trade rate: 2 approved in the last hour/);
  // Restart on the same data folder: a new risk engine and execution engine over the same journal and ledgers.
  const restart = () => {
    const risk = new RiskEngine({ getSettings: () => d.settings, getMarket: d.risk.getMarket, audit: d.audit, control: d.control, now: d.now, getBooks: () => d.books });
    const exec = new ExecutionEngine({ risk, audit: d.audit, getMids: () => d.market.mids, books: d.books, settings: () => d.settings, leadId: 'lead', now: d.now });
    return { risk, exec };
  };
  d.advance(5000);
  const e2 = restart();
  e2.exec.tick();
  assert.deepEqual(e2.risk.recent.filter((x) => x.approved).map((x) => `${x.asset}:${x.side}:${x.strategyId}`), ['BTC:long:lead', 'ETH:long:lead']);
  const r4 = await e2.exec.submit(H.intentFor(d, 'DOGE', 'short'));
  assert.equal(r4.ok, false);
  assert.match(r4.reason, /trade rate: 2 approved in the last hour/);
  assert.equal(Object.keys(d.books.lead.s.positions).length, 2, 'no more than the hourly limit was opened');
  // Near-duplicate: the same side on the same asset inside the 120 s window is recognised after a restart.
  const dup = e2.risk.evaluate(H.intentFor(d, 'BTC', 'long'), d.books.lead, { bookId: 'lead', record: false });
  assert.ok(dup.reasons.some((x) => /duplicate intent: same long BTC approved \d+ s ago/.test(x)), dup.reasons.join(' | '));
  // An hour later the window has rolled off, as it does without a restart.
  d.advance(3601e3);
  const e3 = restart();
  e3.exec.tick();
  assert.deepEqual(e3.risk.recent, []);
  const r5 = await e3.exec.submit(H.intentFor(d, 'DOGE', 'short'));
  assert.ok(!/trade rate/.test(r5.reason || ''), r5.reason);
});

// ------------------------------------------------------------------ UPG-4
test('UPG-4: positions carried over from the previous build are reported once as information, not as a recurring reconcile issue', async () => {
  const d = H.makeDesk({ t0: T0 });
  d.tick();
  const book = d.books.lead;
  const mid = d.market.mids.BTC.p;
  // What the previous build saved: no intent, no funding cursor, no stop0 / liquidation price.
  book.s.positions.BTC = { id: 7, coin: 'BTC', side: 'long', lev: 3, margin: 500, margin0: 500, notional: 1500, size: 1500 / mid, entry: mid, stop: mid * 0.97, tp: mid * 1.09, risk: mid * 0.03, riskUsd: 45,
    openedAt: T0 - 5 * 3600e3, mark: mid, best: mid, mfe: 0, mae: 0, feeIn: 0.675, realized: 0, be: false, part: false, trail: false, maker: false, meta: { thesis: 'old build' } };
  book.migrate(T0);
  assert.equal(book.s.positions.BTC.meta.legacy, true);
  const r1 = d.exec.reconcile();
  assert.equal(r1.ok, true, r1.issues.join('; '));
  assert.deepEqual(r1.issues, []);
  assert.deepEqual(r1.legacy, ['lead: BTC']);
  const info = () => d.audit.tail(50, { type: 'reconcile' });
  assert.equal(info().length, 1);
  assert.equal(info()[0].ok, true);
  assert.match(info()[0].info, /previous build/);
  d.exec.reconcile(); d.exec.reconcile();
  assert.equal(info().length, 1, 'reported once, not on every reconcile');
  // A second load of the same ledger (the mark is saved with the position) keeps it legacy.
  book.flush();
  const { Paper } = require('../engine/paper');
  const again = new Paper(d.store, 10000, 'paper');
  assert.equal(again.s.positions.BTC.meta.legacy, true);
  // A position of THIS build without an intent is still an issue (something bypassed the execution engine).
  book.open({ coin: 'ETH', side: 'long', margin: 100, lev: 2, stopPct: 3, tpPct: 9 }, d.market.mids.ETH.p, T0);
  book.migrate(T0);
  assert.ok(!book.s.positions.ETH.meta.legacy);
  const r2 = d.exec.reconcile();
  assert.equal(r2.ok, false);
  assert.deepEqual(r2.issues, ['lead: position ETH has no linked intent']);
});

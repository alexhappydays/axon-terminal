// Regression tests for the review of the risk track. Each test reproduces a reviewer's scenario
// on the real recorded fixtures and asserts the fixed behaviour.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Store } = require('../engine/store');
const { Control } = require('../engine/control');
const { Audit } = require('../engine/audit');
const { Paper, HOUR, SLIP } = require('../engine/paper');
const { RISK_BOUNDS, clampRiskSettings, effectiveRiskSettings } = require('../engine/risk');
const { summarize, attribute } = require('../engine/perf');
const { makeDesk, intentFor, tmpDir, FUNDING, BOOKS } = require('./risk-helpers.test.js');

const check = (r, name) => r.checks.find((c) => c.name === name);

async function restingLong(d, coin, o = {}) {
  const i = intentFor(d, coin, 'long', { type: 'limit', ...o });
  const r = await d.exec.submit(i);
  assert.ok(r.ok, r.reason);
  assert.strictEqual(r.state, 'working');
  return i;
}

// Pins a price so setPrices() (called by advance) keeps it.
const pin = (d, coin, p) => { d.market.mids[coin] = { p, t: d.clock.t, fixed: true }; };
const unpinAll = (d) => { for (const v of Object.values(d.market.mids)) delete v.fixed; };

test('TRD-7: after a drawdown kill, risk.reset("user") re-bases the book-id high-water mark and stays armed on the next tick', async () => {
  const d = makeDesk({ t0: Date.now(), settings: { killPct: 15 } });
  d.tick();
  assert.strictEqual(d.books.lead.name, 'paper', 'the ledger file name differs from the book id, as in the real wiring');
  d.books.lead.s.balance = 8000;                       // 20% below the 10000 high-water mark
  d.advance(1000); d.tick();
  assert.strictEqual(d.risk.killState, 'tripped');
  assert.match(d.risk.killReason, /drawdown 20\.00%/);
  const r = d.risk.reset('user');
  assert.ok(r.ok, r.reason);
  assert.deepStrictEqual(Object.keys(r.rebased), ['lead']);
  assert.deepStrictEqual(Object.keys(d.control.s.books), ['lead'], 'a phantom book entry was created');
  assert.strictEqual(d.control.s.books.lead.hwm, 8000);
  d.advance(1000); d.tick();
  assert.strictEqual(d.risk.killState, 'armed', 'the kill switch re-tripped on the tick after the re-arm');
  const s = d.risk.evaluate(intentFor(d, 'ETH', 'long'), d.books.lead, { record: false });
  assert.strictEqual(check(s, 'kill switch').pass, true);
  assert.strictEqual(check(s, 'drawdown kill threshold').pass, true);
  assert.strictEqual(check(s, 'daily loss limit').pass, false, 'the -20% day still halts this book (separate limit)');
});

test('evaluate(intent, book) without opts.bookId resolves the book id from getBooks(); an unknown book fails closed', () => {
  const d = makeDesk({ t0: Date.now(), settings: { dailyLossPct: 5 } });
  d.tick();
  d.books.lead.s.balance = 9000;                       // -10% on the day
  d.advance(1000); d.tick();
  assert.ok(d.control.halted('lead'));
  const r = d.risk.evaluate(intentFor(d, 'ETH', 'long'), d.books.lead, { record: false });
  assert.strictEqual(r.approved, false);
  assert.strictEqual(check(r, 'daily loss limit').pass, false);
  assert.match(check(r, 'daily loss limit').detail, /daily loss -10\.00%/);
  // A ledger the control plane has never seen: no baseline means reject, not "no baseline yet: pass".
  const stray = new Paper(d.store, 10000, 'paper-stray');
  const u = d.risk.evaluate(intentFor(d, 'ETH', 'long'), stray, { record: false });
  assert.strictEqual(check(u, 'daily loss limit').pass, false);
  assert.strictEqual(check(u, 'drawdown kill threshold').pass, false);
  assert.match(check(u, 'drawdown kill threshold').detail, /book id unknown/);
});

test('H1: a resting limit does not fill on the tick that crosses the daily-loss limit (baseline: filled, then halted)', async () => {
  const d = makeDesk({ t0: Date.now(), settings: { dailyLossPct: 0.5 }, corr: () => 0 });
  d.tick();
  const a = await d.exec.submit(intentFor(d, 'BTC', 'long'));
  assert.ok(a.ok, a.reason);
  d.advance(1000); d.tick();
  const i = await restingLong(d, 'ETH');
  d.advance(1000); d.tick();
  const btc = d.market.mids.BTC.p;
  d.advance(1000);
  pin(d, 'BTC', btc * 0.97);                           // -3%: the BTC stop (~4.5%) is not hit
  pin(d, 'ETH', i.entry.price * 0.97);                 // trades well through the ETH limit
  const start = d.control.s.books.lead.day.startEq;
  assert.ok(d.books.lead.equity({ BTC: btc * 0.97 }) / start - 1 < -0.005, 'scenario must cross the limit');
  const r = d.tick();
  assert.ok(!r.events.some((e) => e.type === 'filled'), `filled on the crossing tick: ${r.events.map((e) => e.type).join(',')}`);
  assert.strictEqual(d.books.lead.s.positions.ETH, undefined);
  assert.ok(d.books.lead.s.positions.BTC, 'BTC stop should not have been hit');
  assert.ok(d.control.halted('lead'));
  assert.strictEqual(d.exec.orders().find((o) => o.cid === i.id).state, 'cancelled');
});

test('H1: the fill-time re-check computes the day P&L live, even before the halt flag is set', async () => {
  const d = makeDesk({ t0: Date.now(), settings: { dailyLossPct: 0.5 }, corr: () => 0 });
  d.tick();
  assert.ok((await d.exec.submit(intentFor(d, 'BTC', 'long'))).ok);
  d.advance(1000); d.tick();
  const i = await restingLong(d, 'ETH');
  const btc = d.market.mids.BTC.p;
  d.advance(1000);
  pin(d, 'BTC', btc * 0.97);
  const o = d.books.lead.s.orders[0];
  const g = d.risk.checkFill(o, d.books.lead, o.limit, { bookId: 'lead' });
  assert.strictEqual(d.control.halted('lead'), false, 'the flag is not set yet');
  assert.strictEqual(g.ok, false);
  assert.strictEqual(g.defer, false);
  assert.match(g.reason, /daily loss limit \(live\)/);
  assert.ok(i);
});

test('H1: switching auto-trading off cancels working orders, refuses new entries, and the fill gate refuses fills', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const i = await restingLong(d, 'BTC');
  d.settings.autoTrade = false;
  const r = d.exec.onSettingsChanged('user');
  assert.deepStrictEqual(r, { autoTrade: false, cancelled: 1 });
  assert.strictEqual(d.books.lead.s.orders.length, 0);
  assert.strictEqual(d.exec.orders().find((o) => o.cid === i.id).state, 'cancelled');
  const s = await d.exec.submit(intentFor(d, 'ETH', 'long'));
  assert.strictEqual(s.ok, false);
  assert.match(s.reason, /auto-trading is off/);
  assert.ok(d.audit.tail(20, { type: 'control' }).some((x) => x.action === 'auto-trading-off' && x.by === 'user'));
  // Back on: orders allowed again.
  d.settings.autoTrade = true;
  d.advance(1000); d.tick();
  const j = await restingLong(d, 'SOL');
  // The cancel path is missed (switch flipped but never noticed): the fill gate still refuses.
  d.settings.autoTrade = false;
  d.exec.autoTradeWas = false;
  d.advance(1000);
  pin(d, 'SOL', j.entry.price * 0.98);
  d.tick();
  assert.strictEqual(d.books.lead.s.positions.SOL, undefined, 'filled with auto-trading off');
  assert.match(d.exec.orders().find((o) => o.cid === j.id).reason, /auto-trading: auto-trading is off/);
});

test('H1: tick() notices auto-trading switched off and cancels before any fill', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const i = await restingLong(d, 'ETH');
  d.settings.autoTrade = false;
  d.advance(1000);
  pin(d, 'ETH', i.entry.price * 0.98);
  const r = d.tick();
  assert.ok(!r.events.some((e) => e.type === 'filled'));
  assert.strictEqual(d.exec.orders().find((o) => o.cid === i.id).state, 'cancelled');
  assert.match(d.exec.orders().find((o) => o.cid === i.id).reason, /auto-trading switched off/);
});

test('TRD-15: partials and stop moves are journaled with linking ids; attribution counts the trade once with a finite P&L', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const i = intentFor(d, 'BTC', 'long', { rr: 3 });
  assert.ok((await d.exec.submit(i)).ok);
  const p = d.books.lead.s.positions.BTC;
  const e = p.entry, tp = p.tp;
  let trade = null;
  for (const f of [0.6, 0.9, 0.4]) {                   // breakeven + partial + trail, then the trailing stop
    d.advance(1000);
    pin(d, 'BTC', e + (tp - e) * f);
    const r = d.tick();
    if (r.closed.length) trade = r.closed[0];
  }
  unpinAll(d);
  assert.ok(trade, 'the trade did not close');
  assert.strictEqual(trade.reason, 'trailing_stop');
  const closes = d.audit.query({ type: 'close', limit: 1000 }).items;
  assert.strictEqual(closes.length, 1, 'the partial must not be a close record');
  const partials = d.audit.query({ type: 'partial' }).items;
  assert.strictEqual(partials.length, 1);
  assert.strictEqual(partials[0].intentId, i.id);
  assert.strictEqual(partials[0].positionId, p.id);
  assert.ok(partials[0].fee > 0 && Number.isFinite(partials[0].net));
  close(closes[0].partialNet, partials[0].net, 1e-9);
  const moves = d.audit.query({ type: 'order', intentId: i.id }).items.filter((x) => x.action);
  assert.deepStrictEqual(moves.map((x) => x.action).sort(), ['stop moved to breakeven', 'trailing stop engaged']);
  const chain = d.audit.chain(i.id).map((x) => x.type);
  for (const t of ['intent', 'risk', 'order', 'fill', 'partial', 'close']) assert.ok(chain.includes(t), `chain lacks ${t}: ${chain.join(',')}`);
  // Attribution over the journal, including the partial record by mistake: still one trade, finite P&L.
  const all = [...closes, ...partials];
  for (const by of ['asset', 'strategy', 'agent', 'hour']) {
    const rows = attribute(all, by);
    assert.ok(rows.every((x) => Number.isFinite(x.pnl)), `${by}: ${JSON.stringify(rows)}`);
    assert.ok(rows.every((x) => x.trades === 1));
  }
  close(attribute(all, 'asset')[0].pnl, d.books.lead.stats().realized, 1e-6);
  const sm = summarize(all, d.books.lead.s.curve);
  assert.strictEqual(sm.trades, 1);
  assert.strictEqual(sm.skipped, 1);
  close(sm.realized, d.books.lead.stats().realized, 1e-6);
});

function close(a, b, tol, msg) { assert.ok(Math.abs(a - b) <= tol, `${msg || ''} ${a} vs ${b}`); }

test('DATA-2/kill: the engine clamps whatever the settings provider holds, and the bounds hold the contract floors', () => {
  const legacy = { killPct: 90, dailyLossPct: 50, riskPct: 5, minRR: 0, priceMaxAgeMs: 600000, liqBufferFrac: 0, heartbeatMaxMs: 1e9, slippageBps: 0, maxVolPct: 2, minStopAtr: 0, dupWindowMs: 0, breakerN: 'x' };
  const { settings: e, clamped } = effectiveRiskSettings(legacy);
  assert.deepStrictEqual(
    { killPct: e.killPct, dailyLossPct: e.dailyLossPct, riskPct: e.riskPct, minRR: e.minRR, priceMaxAgeMs: e.priceMaxAgeMs, liqBufferFrac: e.liqBufferFrac, heartbeatMaxMs: e.heartbeatMaxMs, slippageBps: e.slippageBps, maxVolPct: e.maxVolPct, minStopAtr: e.minStopAtr, dupWindowMs: e.dupWindowMs, breakerN: e.breakerN },
    { killPct: 40, dailyLossPct: 20, riskPct: 3, minRR: 1.5, priceMaxAgeMs: 10000, liqBufferFrac: 0.05, heartbeatMaxMs: 15000, slippageBps: SLIP * 1e4, maxVolPct: 0.5, minStopAtr: 1, dupWindowMs: 120000, breakerN: 5 });
  assert.strictEqual(clamped.length, Object.keys(legacy).length);
  const c = clampRiskSettings({}, { minRR: 1, minStopAtr: 0, maxStopPct: 25, priceMaxAgeMs: 60000, maxVolPct: 2, maxDepthPct: 50 }).settings;
  assert.deepStrictEqual(c, { minRR: 1.5, minStopAtr: 1, maxStopPct: 15, priceMaxAgeMs: 10000, maxVolPct: 0.5, maxDepthPct: 25 });
  assert.deepStrictEqual(RISK_BOUNDS.minRR, [1.5, 10]);
  // Through the live engine: an old settings.json with a 90% kill is used as 40%, and audited once.
  const d = makeDesk({ t0: Date.now(), settings: { killPct: 90 } });
  assert.strictEqual(d.risk.settings().killPct, 40);
  d.risk.settings();
  assert.strictEqual(d.audit.tail(10, { type: 'config' }).filter((x) => x.what === 'risk-limit-clamped' && x.key === 'killPct').length, 1);
  d.tick();
  d.books.lead.s.balance = 5500;                       // 45% drawdown
  d.advance(1000); d.tick();
  assert.strictEqual(d.risk.killState, 'tripped');
});

test('only an allowlisted person can acknowledge, re-arm, or clear a system pause', () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  d.risk.kill('test', 'user');
  for (const by of ['A09', 'brain', 'scheduler', 'llm', 'System ', 'auto-rearm', 'tester', '', null]) {
    assert.strictEqual(d.risk.reset(by).ok, false, `reset by ${JSON.stringify(by)}`);
    assert.strictEqual(d.control.acknowledge(by).ok, false);
  }
  assert.strictEqual(d.risk.killState, 'tripped');
  assert.ok(d.risk.reset('user').ok);
  // A 'system' pause (unclean shutdown, unreadable state) needs a person.
  d.control.pause('previous session did not shut down cleanly; confirm to resume', 'system');
  assert.strictEqual(d.control.resume('system').ok, false);
  assert.strictEqual(d.control.resume('A09').ok, false);
  assert.strictEqual(d.control.paused, true);
  assert.ok(d.control.resume('user').ok);
  // A component that paused itself may resume itself; nobody else but a person may.
  d.control.pause('brain self-pause', 'A09');
  assert.strictEqual(d.control.resume('A06').ok, false);
  assert.ok(d.control.resume('A09').ok);
  d.control.pause('operator pause', 'user');
  assert.strictEqual(d.control.resume('A09').ok, false);
});

test('REL-3: control.json restored from a backup starts with the kill switch tripped (kill state unknown)', () => {
  const dir = tmpDir();
  let t = Date.UTC(2026, 11, 3, 10, 0, 0);
  const now = () => t;
  // Every write rotates a backup, so bak1 is the state just before the kill (armed).
  const store = new Store(dir, null, { backupEveryMs: 0 });
  const c = new Control({ store, now });
  c.updateEquity('lead', 10000, {});
  t += 30000; c.kill('tripped after the last backup', 'user');
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'control.json.bak1'), 'utf8')).kill.state, 'armed');
  assert.ok(fs.readdirSync(dir).some((f) => /^control\.json\.bak1$/.test(f)));
  fs.writeFileSync(path.join(dir, 'control.json'), '{"kill": {"state": "tri');
  const c2 = new Control({ store: new Store(dir, null), now });
  assert.strictEqual(c2.loadState, 'restored');
  assert.strictEqual(c2.killState, 'tripped');
  assert.match(c2.killReason, /restored from backup control\.json\.bak1.*kill state unknown/);
  assert.strictEqual(c2.paused, true);
  c2.resume('user');
  assert.strictEqual(c2.killState, 'tripped', 'resume re-armed a kill switch of unknown state');
  assert.strictEqual(c2.book('lead').hwm, 10000, 'baselines from the backup are kept');
});

test('REL-3: a control.json with the wrong shape is treated as unreadable, never throws', () => {
  for (const bad of ['{"pause":null}', '{"books":null}', '{"kill":{"state":"tripped","reason":"x","history":[]},"pause":null}', '{"books":{"lead":{"hwm":"abc"}}}', '[]', '{"session":5}']) {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'control.json'), bad);
    const c = new Control({ store: new Store(dir, null), now: () => Date.UTC(2026, 11, 3) });
    assert.strictEqual(c.killState, 'tripped', bad);
    assert.strictEqual(c.paused, true, bad);
    assert.doesNotThrow(() => { c.updateEquity('lead', 10000, { dailyLossPct: 5, killPct: 15, killBook: true }); c.snapshot(); c.halted('lead'); }, bad);
    assert.strictEqual(c.loadState, 'invalid', bad);
  }
});

test('TRD-18: a position saved by the previous build is not charged again for hours it already paid', async () => {
  const store = { loadInfo: () => ({ state: 'ok', data: null }), save() {}, writeNow() { return true; } };
  const rows = FUNDING.ETH.map((r) => ({ t: r.time, rate: Number(r.fundingRate) }));
  const last = rows[rows.length - 1].t;
  const b = new Paper(store, 10000, 'legacy');
  b.s.positions.ETH = { id: 1, coin: 'ETH', side: 'long', lev: 3, margin: 300, notional: 900, size: 0.5, entry: 1800, stop: 1700, tp: 2100, openedAt: rows[0].t - 1000, funding: 1.234 };
  b.migrate(last + 60000);                             // the upgrade happens a minute after the last settlement
  const p = b.s.positions.ETH;
  assert.strictEqual(p.fundedTo, Math.floor((last + 60000) / HOUR) * HOUR);
  assert.match(p.fundingNote, /previous build/);
  const r = await b.settleFunding(async () => rows, last + 60000);
  assert.strictEqual(r.applied.length, 0, `re-charged ${r.applied.length} hours`);
  assert.strictEqual(p.funding, 1.234);
});

test('TRD-18: overlapping settleFunding calls charge each settled hour once', async () => {
  const store = { loadInfo: () => ({ state: 'ok', data: null }), save() {}, writeNow() { return true; } };
  const rows = FUNDING.BTC.map((r) => ({ t: r.time, rate: Number(r.fundingRate) }));
  const b = new Paper(store, 10000, 'f');
  const t0 = rows[rows.length - 6].t - 1000;
  assert.ok(b.open({ coin: 'BTC', side: 'long', margin: 1000, lev: 2, stopPx: 40000, tpPx: 90000 }, 60000, t0).ok);
  const slow = (coin, from) => new Promise((res) => setTimeout(() => res(rows.filter((x) => x.t >= from)), 20));
  const now = rows[rows.length - 1].t + 1000;
  const [a, c] = await Promise.all([b.settleFunding(slow, now), b.settleFunding(slow, now)]);
  assert.strictEqual(a, c, 'the second call should share the first run');
  assert.strictEqual(a.applied.length, 6);
  const pos = b.s.positions.BTC;
  const expected = rows.slice(-6).reduce((s, x) => s + pos.entry * pos.size * x.rate, 0);
  close(b.s.positions.BTC.funding, expected, 1e-9);
  const again = await b.settleFunding(slow, now);
  assert.strictEqual(again.applied.length, 0);
});

test('caller meta cannot overwrite the audit trail on the position', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const i = intentFor(d, 'ETH', 'long');
  i.meta = { intent: { id: 'FORGED' }, risk: { approved: true, checks: [] }, orderId: 'X', regime: 'trend' };
  const r = await d.exec.submit(i);
  assert.ok(r.ok, r.reason);
  const m = d.books.lead.s.positions.ETH.meta;
  assert.strictEqual(m.intent.id, i.id);
  assert.ok(m.risk.checks.length > 10);
  assert.strictEqual(m.orderId, i.id);
  assert.strictEqual(m.regime, 'trend', 'non-reserved meta is still copied');
});

test('a marketable limit is evaluated at its expected fill: a stop between the mid and the limit is rejected', () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const mid = d.market.mids.ETH.p;
  const bad = intentFor(d, 'ETH', 'long', { type: 'limit', limit: mid * 1.045, stop: mid * 1.0085, targets: [mid * 1.2] });
  const r = d.risk.evaluate(bad, d.books.lead, { record: false });
  assert.strictEqual(r.approved, false);
  assert.match(check(r, 'order sanity').detail, /not on the loss side of the expected fill/);
  const ok = intentFor(d, 'ETH', 'long', { type: 'limit', limit: mid * 1.002, stop: mid * 0.955, targets: [mid * 1.15] });
  const r2 = d.risk.evaluate(ok, d.books.lead, { record: false });
  assert.strictEqual(r2.marketableLimit, true);
  assert.ok(r2.entryPx < ok.entry.price && r2.entryPx >= mid, `entry ${r2.entryPx} should be the expected fill near mid ${mid}`);
});

test('paper market fills use the order-book walk: a buy never fills below the best ask on a wide book', async () => {
  const d = makeDesk({ t0: Date.now(), corr: () => 0 });
  d.tick();
  const r = await d.exec.submit(intentFor(d, 'OP', 'long'));
  assert.ok(r.ok, r.reason);
  const bestAsk = Number(BOOKS.OP.levels[1][0].px);
  assert.ok(r.fill.px >= bestAsk - 1e-12, `fill ${r.fill.px} below the best ask ${bestAsk}`);
  assert.match(r.fill.fillModel, /order-book walk/);
  assert.ok(r.risk.costs.entrySlipBps > SLIP * 1e4);
  // Exits walk the bids when a fresh book exists.
  d.advance(1000); d.tick();
  const c = d.exec.closePosition('lead', 'OP', 'manual', 'user');
  assert.ok(c.ok);
  assert.match(c.trade.exitSlipModel, /order-book walk|floor/);
  const bestBid = Number(BOOKS.OP.levels[0][0].px);
  assert.ok(c.trade.exit <= bestBid + 1e-12, `exit ${c.trade.exit} above the best bid ${bestBid}`);
});

test('contract H1: a daily-loss halt cancels every working order in every book', async () => {
  const d = makeDesk({ t0: Date.now(), books: ['lead', 'composite'], settings: { dailyLossPct: 5 } });
  d.tick();
  await restingLong(d, 'ETH');
  await restingLong(d, 'SOL', { strategyId: 'composite' });
  d.books.lead.s.balance = 9000;
  d.advance(1000); d.tick();
  assert.ok(d.control.halted('lead'));
  assert.strictEqual(d.books.lead.s.orders.length + d.books.composite.s.orders.length, 0);
});

test('the equity curve is thinned, not cut: 400 days of 1-minute marks keep 400 days of daily returns', () => {
  const store = { loadInfo: () => ({ state: 'ok', data: null }), save() {}, writeNow() { return true; } };
  const t0 = Date.UTC(2025, 0, 1);
  const b = new Paper(store, 10000, 'c', { maxCurve: 4000 });
  b.s.curve = [{ t: t0, v: 10000 }];
  const days = 400;
  for (let m = 1; m <= days * 1440; m++) { b.s.curve.push({ t: t0 + m * 60000, v: 10000 + Math.sin(m / 5000) * 500 }); if (b.s.curve.length > 4000) b.compactCurve(); }
  const c = b.s.curve;
  assert.ok(c.length <= 4000);
  assert.ok((c[c.length - 1].t - c[0].t) / 86400e3 >= days - 0.01, `span kept ${(c[c.length - 1].t - c[0].t) / 86400e3} days`);
  const sm = summarize([], c);
  assert.ok(sm.dailyReturns.length >= days, `daily returns ${sm.dailyReturns.length}`);
  const info = b.curveInfo();
  assert.strictEqual(info.cutBefore, null);
  assert.ok(info.dailyBefore > c[0].t);
});

test('H2: a throwing price provider is caught by the "prices" stage, counted, and trips the kill switch after N failures', () => {
  const d = makeDesk({ t0: Date.now(), settings: { breakerN: 3 } });
  d.tick();
  d.exec.getMids = () => { throw new Error('hub not ready'); };
  for (let k = 0; k < 3; k++) {
    let r;
    assert.doesNotThrow(() => { r = d.tick(); });
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /hub not ready/);
  }
  const hb = d.risk.heartbeat();
  assert.strictEqual(hb.stages.prices.errors, 3);
  assert.ok(hb.breakersOpen.includes('prices'));
  assert.strictEqual(d.risk.killState, 'tripped');
});

test('audit: tail(n) honours n beyond the 1000 page cap; pages are read backwards with byte cursors', () => {
  const a = new Audit(tmpDir(), { now: () => Date.UTC(2026, 11, 3) });
  for (let k = 0; k < 1500; k++) a.write('intent', { intentId: `I${k}`, pad: 'é'.repeat(k % 37) });
  assert.strictEqual(a.tail(5000, { type: 'intent' }).length, 1500);
  const p1 = a.query({ limit: 50 });
  assert.match(p1.nextCursor, /^audit-2026-12\.jsonl@\d+$/);
  const p2 = a.query({ limit: 50, cursor: p1.nextCursor });
  assert.strictEqual(p1.items[49].intentId, 'I1450');
  assert.strictEqual(p2.items[0].intentId, 'I1449');
  // A duplicate attempt journaled later does not hide the original chain.
  a.write('risk', { intentId: 'I3', approved: true });
  a.write('intent', { intentId: 'I3', duplicate: true, rejected: true });
  assert.deepStrictEqual(a.chain('I3').map((r) => r.type), ['intent', 'risk', 'intent']);
});

test('Paper.view() pushes trades without the full intent and risk checks (they stay in the ledger and the journal)', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const i = intentFor(d, 'ETH', 'long');
  assert.ok((await d.exec.submit(i)).ok);
  d.advance(1000); d.tick();
  d.exec.closePosition('lead', 'ETH', 'manual', 'user');
  const v = d.books.lead.view({});
  assert.strictEqual(v.trades[0].meta.intent, undefined);
  assert.strictEqual(v.trades[0].meta.intentId, i.id);
  assert.strictEqual(v.trades[0].meta.risk.checks, undefined);
  assert.ok(d.books.lead.s.trades[0].meta.intent, 'the ledger keeps the full record');
  assert.ok(v.curveInfo && v.curveInfo.points >= 1);
});

test('a paper close is refused at a stale price instead of filling at it', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  assert.ok((await d.exec.submit(intentFor(d, 'ETH', 'long'))).ok);
  d.market.mids.ETH = { p: d.market.mids.ETH.p, t: d.clock.t - 600000 };   // 10 minutes old
  const r = d.exec.closePosition('lead', 'ETH', 'manual', 'user');
  assert.strictEqual(r.ok, false);
  assert.match(r.reason, /600 s old/);
  assert.ok(d.books.lead.s.positions.ETH, 'the position must stay open');
  assert.ok(d.audit.tail(5, { type: 'incident' }).some((x) => x.what === 'close-refused-stale-price'));
  d.setPrices();
  assert.ok(d.exec.closePosition('lead', 'ETH', 'manual', 'user').ok);
});

test('TRD-18: overlapping ExecutionEngine.settleFunding calls journal each settled hour once', async () => {
  const rows = FUNDING.ETH.map((r) => ({ t: r.time, rate: Number(r.fundingRate) }));
  const last = rows[rows.length - 1].t;
  const d = makeDesk({ t0: last + 120000 });
  d.tick();
  assert.ok((await d.exec.submit(intentFor(d, 'ETH', 'long'))).ok);
  const p = d.books.lead.s.positions.ETH;
  p.openedAt = p.fundedTo = rows[rows.length - 5].t - 1000;            // 5 settled hours to catch up
  const slow = (coin, from) => new Promise((res) => setTimeout(() => res(rows.filter((x) => x.t >= from)), 20));
  const [a, b] = await Promise.all([d.exec.settleFunding(slow), d.exec.settleFunding(slow)]);
  assert.strictEqual(a, b);
  assert.strictEqual(a.applied, 5);
  assert.strictEqual(d.audit.query({ type: 'funding' }).items.length, 5);
});

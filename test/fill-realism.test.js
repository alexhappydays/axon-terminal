// Fill realism: funding owed at close is charged to the closed trade, and take-profit targets need a
// trade-through of one tick (the same rule as entry limits).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Paper, HOUR, tickSize } = require('../engine/paper');

const store = { load: () => null, loadInfo: () => ({ state: 'missing', data: null }), save() {}, writeNow() {} };
const T0 = Math.floor(1796000000000 / HOUR) * HOUR + 10 * 60e3;   // ten minutes past an hour

function openLong(book, now = T0) {
  return book.open({ coin: 'BTC', side: 'long', margin: 1000, lev: 3, stopPx: 49000, tpPx: 52000, slip: 0 }, 50000, now).position;
}

test('funding for settled hours not yet charged at close is charged to the closed trade', async () => {
  const book = new Paper(store, 10000, 'paper');
  const p = openLong(book);
  assert.ok(p && p.size > 0);
  const closeAt = T0 + 5 * HOUR + 40 * 60e3;                       // held 5 h 40 m: five settled hours owed
  const t = book.close('BTC', 50000, 'manual', closeAt);
  assert.equal(t.funding, 0, 'nothing was settled before the close');
  assert.equal(book.s.fundingTail.length, 1);
  const balBefore = book.s.balance, pnlBefore = t.pnl;
  const hour0 = Math.floor(T0 / HOUR) * HOUR;
  const rows = [];
  for (let i = 1; i <= 8; i++) rows.push({ t: hour0 + i * HOUR + 30, rate: 0.0001 });   // includes hours after the close
  const out = await book.settleFunding(async () => rows, closeAt + 10 * 60e3);
  assert.equal(out.applied.length, 5, 'exactly the five hours the position was open across');
  assert.ok(out.applied.every((a) => a.afterClose === true && a.positionId === p.id));
  const owed = 5 * 50000 * p.size * 0.0001;
  const rec = book.s.trades[0];
  assert.ok(Math.abs(rec.funding - owed) < 1e-9);
  assert.ok(Math.abs((pnlBefore - rec.pnl) - owed) < 1e-9, 'the trade P&L now includes the funding');
  assert.ok(Math.abs((balBefore - book.s.balance) - owed) < 1e-9);
  assert.ok(Math.abs(book.s.funding - owed) < 1e-9);
  assert.equal(book.s.fundingTail.length, 0, 'the tail is cleared once paid');
  const again = await book.settleFunding(async () => rows, closeAt + 20 * 60e3);
  assert.equal(again.applied.length, 0, 'never charged twice');
});

test('a short receives funding at close, and a missing hour is reported, not treated as zero', async () => {
  const book = new Paper(store, 10000, 'paper');
  const p = book.open({ coin: 'ETH', side: 'short', margin: 500, lev: 2, stopPx: 1700, tpPx: 1400, slip: 0 }, 1600, T0).position;
  const closeAt = T0 + 2 * HOUR;
  book.close('ETH', 1600, 'manual', closeAt);
  const hour0 = Math.floor(T0 / HOUR) * HOUR;
  const out = await book.settleFunding(async () => [{ t: hour0 + HOUR, rate: 0.0002 }], closeAt + 30 * 60e3);
  assert.equal(out.applied.length, 1);
  assert.ok(out.applied[0].pay < 0, 'short is paid when the rate is positive');
  assert.deepEqual(out.missing.map((m) => [m.coin, m.hour, m.afterClose]), [['ETH', hour0 + 2 * HOUR, true]]);
  assert.equal(book.s.fundingTail.length, 1, 'kept for a later retry');
  assert.ok(Math.abs(book.s.trades[0].funding + 1600 * p.size * 0.0002) < 1e-9);
});

test('no tail when nothing is owed, and none for backtest books', () => {
  const live = new Paper(store, 10000, 'paper');
  openLong(live);
  live.close('BTC', 50000, 'manual', T0 + 20 * 60e3);            // closed inside the opening hour
  assert.equal((live.s.fundingTail || []).length, 0);
  const bt = new Paper(store, 10000, 'bt', { fundingTail: false });
  openLong(bt);
  bt.close('BTC', 50000, 'manual', T0 + 9 * HOUR);
  assert.equal((bt.s.fundingTail || []).length, 0);
});

test('a take-profit target fills only on a one-tick trade-through, at the target price', () => {
  const book = new Paper(store, 10000, 'paper');
  const p = openLong(book);
  const tick = tickSize(p.tp);
  assert.ok(tick > 0);
  let r = book.mark({ BTC: p.tp }, null, T0 + 1000);
  assert.equal(r.length, 0, 'a touch does not fill');
  assert.ok(book.s.positions.BTC);
  r = book.mark({ BTC: p.tp + tick / 2 }, null, T0 + 2000);
  assert.equal(r.length, 0, 'less than one tick through does not fill');
  r = book.mark({ BTC: p.tp + tick }, null, T0 + 3000);
  assert.equal(r.length, 1);
  assert.equal(r[0].reason, 'take_profit');
  assert.equal(r[0].exit, p.tp, 'filled at the resting target, not better');

  const sb = new Paper(store, 10000, 'paper');
  const s = sb.open({ coin: 'BTC', side: 'short', margin: 1000, lev: 3, stopPx: 51000, tpPx: 48000, slip: 0 }, 50000, T0).position;
  assert.equal(sb.mark({ BTC: s.tp }, null, T0 + 1000).length, 0);
  const c = sb.mark({ BTC: s.tp - tickSize(s.tp) }, null, T0 + 2000);
  assert.equal(c.length, 1); assert.equal(c[0].reason, 'take_profit');
});

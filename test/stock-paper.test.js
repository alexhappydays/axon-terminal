// Stock paper book (engine/stocks/paper.js): session-only fills, gaps at the open, cash-only longs,
// short rules, fees, DAY expiry, kill switch and limits, pattern-day-trade flag.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { StockPaper } = require('../engine/stocks/paper');

const memStore = () => { const d = {}; return { load: (n, def) => (n in d ? JSON.parse(JSON.stringify(d[n])) : def), save: (n, x) => { d[n] = JSON.parse(JSON.stringify(x)); }, d }; };
const MON_OPEN = Date.parse('2026-12-07T14:30:00Z');       // Monday 09:30 New York
const SAT = Date.parse('2026-12-05T18:00:00Z');
function rig({ t = MON_OPEN + 60e3, px = { AAPL: 100 }, assets = { AAPL: { shortable: true, easyToBorrow: true } }, killed = false, cfg = {} } = {}) {
  const R = { t, px: { ...px }, quotes: {}, killed };
  R.book = new StockPaper({
    store: memStore(), now: () => R.t, killed: () => R.killed, asset: (s) => assets[s] || null, cfg: { slipBps: 0, ...cfg },
    price: (s) => (R.px[s] != null ? { p: R.px[s], t: R.t, ...(R.quotes[s] || {}) } : null),
  });
  return R;
}

test('market buy in session fills at the ask plus slippage; cash and position follow', () => {
  const R = rig({ cfg: { slipBps: 10 } });
  R.quotes.AAPL = { bid: 99.9, ask: 100.1 };
  const r = R.book.place({ sym: 'AAPL', side: 'buy', qty: 10 });
  assert.equal(r.ok, true);
  const v = R.book.view();
  assert.equal(v.positions[0].qty, 10);
  assert.ok(Math.abs(v.positions[0].avg - 100.1 * 1.001) < 1e-9);
  assert.ok(Math.abs(v.cash - (10000 - 10 * 100.1 * 1.001)) < 1e-9);
  assert.equal(v.orders.length, 0);
});

test('an order placed on the weekend waits, then fills at the first price after Monday open, gap included', () => {
  const R = rig({ t: SAT, px: { AAPL: 100 } });
  const r = R.book.place({ sym: 'AAPL', side: 'buy', qty: 5 });
  assert.equal(r.ok, true);
  assert.match(r.warnings.join(' '), /waits for the open/);
  assert.equal(R.book.view().orders.length, 1, 'not filled while closed');
  R.t = MON_OPEN - 60e3; R.px.AAPL = 103; R.book.work();
  assert.equal(R.book.view().orders.length, 1, 'pre-market prints do not fill');
  R.t = MON_OPEN + 1000; R.px.AAPL = 108; R.book.work();
  assert.equal(R.book.view().positions[0].avg, 108, 'pays the gap');
});

test('a stop the open gaps through fills at the open price, not at the stop', () => {
  const R = rig({ px: { AAPL: 100 } });
  R.book.place({ sym: 'AAPL', side: 'buy', qty: 10 });
  R.book.place({ sym: 'AAPL', side: 'sell', qty: 10, type: 'stop', stopPx: 95, tif: 'gtc' });
  R.t = Date.parse('2026-12-08T03:00:00Z'); R.px.AAPL = 96; R.book.work();     // overnight: nothing happens
  R.t = Date.parse('2026-12-08T14:30:05Z'); R.px.AAPL = 90; R.book.work();     // opens at 90
  const v = R.book.view();
  assert.equal(v.positions.length, 0);
  assert.equal(v.fills[0].px, 90);
  assert.equal(v.fills[0].realized, -100);
});

test('limits fill at the limit or better; DAY orders expire at the close; GTC survive', () => {
  const R = rig({ px: { AAPL: 100 } });
  R.book.place({ sym: 'AAPL', side: 'buy', qty: 1, type: 'limit', limitPx: 95 });
  R.book.place({ sym: 'AAPL', side: 'buy', qty: 1, type: 'limit', limitPx: 90, tif: 'gtc' });
  R.px.AAPL = 94; R.book.work();
  assert.equal(R.book.view().fills[0].px, 94, 'better than the limit');
  R.t = Date.parse('2026-12-07T21:05:00Z'); R.book.place({ sym: 'AAPL', side: 'buy', qty: 1, type: 'limit', limitPx: 50 }); R.book.work();
  R.t = Date.parse('2026-12-08T15:00:00Z'); R.book.work();
  const v = R.book.view();
  assert.equal(v.orders.length, 2, 'the GTC order and the after-hours DAY order (its session is the next one) remain');
  R.t = Date.parse('2026-12-08T21:30:00Z'); R.book.work();
  assert.deepEqual(R.book.view().orders.map((o) => o.tif), ['gtc']);
});

test('longs are cash-only; position size limit; kill switch blocks opening but not closing', () => {
  const R = rig({ px: { AAPL: 100 } });
  assert.match(R.book.place({ sym: 'AAPL', side: 'buy', qty: 30 }).reason, /25% of equity|limit is 25%/);
  assert.equal(R.book.place({ sym: 'AAPL', side: 'buy', qty: 20 }).ok, true);
  R.killed = true;
  assert.match(R.book.place({ sym: 'AAPL', side: 'buy', qty: 1 }).reason, /kill switch/);
  assert.equal(R.book.place({ sym: 'AAPL', side: 'sell', qty: 20 }).ok, true, 'closing is always allowed');
  assert.equal(R.book.view().positions.length, 0);
});

test('shorts: need shortable + easy to borrow and 150% set aside; sells pay SEC fee and TAF; borrow fee accrues', () => {
  const R = rig({ px: { AAPL: 100, GME: 20 }, assets: { AAPL: { shortable: true, easyToBorrow: true }, GME: { shortable: true, easyToBorrow: false } }, cfg: { secFeePerMillion: 27.8, tafPerShare: 0.000166, borrowPctYr: 3.6 } });
  assert.match(R.book.place({ sym: 'GME', side: 'sell', qty: 10 }).reason, /hard to borrow/);
  assert.match(R.book.place({ sym: 'TSLA', side: 'sell', qty: 1 }).reason, /no price/);
  const r = R.book.place({ sym: 'AAPL', side: 'sell', qty: 20 });
  assert.equal(r.ok, true);
  const f = R.book.view().fills[0];
  assert.equal(f.fees, Math.round((2000 * 27.8 / 1e6 + 20 * 0.000166) * 100) / 100);
  assert.ok(Math.abs(R.book.freeCash() - (10000 + 2000 - f.fees - 3000)) < 1e-9);
  R.t += 86400e3 * 2; R.book.work();
  assert.equal(R.book.view().positions[0].borrowFees, Math.round(2000 * 0.036 * 2 / 360 * 100) / 100);
});

test('daily loss limit stops new opening orders; a 4th day trade under $25k is flagged, not blocked', () => {
  const R = rig({ px: { AAPL: 100, MSFT: 100 } });
  R.book.place({ sym: 'AAPL', side: 'buy', qty: 20 });
  R.px.AAPL = 80; R.book.work();          // -400 = -4% of 10,000
  assert.match(R.book.place({ sym: 'MSFT', side: 'buy', qty: 1 }).reason, /daily loss limit/);
  const R2 = rig({ px: { AAPL: 100 } });
  for (let i = 0; i < 3; i++) { R2.book.place({ sym: 'AAPL', side: 'buy', qty: 1 }); R2.book.place({ sym: 'AAPL', side: 'sell', qty: 1 }); }
  R2.book.place({ sym: 'AAPL', side: 'buy', qty: 1 });
  const r = R2.book.place({ sym: 'AAPL', side: 'sell', qty: 1 });
  assert.equal(r.ok, true);
  assert.match(r.warnings.join(' '), /pattern day trader/);
});

test('bad input is refused with a reason', () => {
  const R = rig();
  assert.match(R.book.place({ sym: 'aapl!', side: 'buy', qty: 1 }).reason, /not a US stock symbol/);
  assert.match(R.book.place({ sym: 'AAPL', side: 'buy', qty: 0.5 }).reason, /whole share/);
  assert.match(R.book.place({ sym: 'AAPL', side: 'buy', qty: 1, type: 'limit' }).reason, /limit price/);
});

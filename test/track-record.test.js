'use strict';
// Track record and go-live gate: rows come from real paper ledgers, the gate needs all five
// checks, and a short or losing record never passes.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../engine/store');
const { Paper } = require('../engine/paper');
const { GATE, recordFor, trackRecord } = require('../engine/trackrecord');

const DAY = 86400e3;
function withBook(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-track-'));
  try { return fn(new Paper(new Store(dir, null), 10000, 'paper')); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const check = (r, id) => r.gate.checks.find((c) => c.id === id);

test('a fresh book has no record and fails every evidence check except drawdown', () => withBook((book) => {
  const r = recordFor('lead', 'Lead desk', book, { now: Date.now() });
  assert.equal(r.trades, 0);
  assert.equal(r.winRate, null);
  assert.equal(r.avgWin, null);
  assert.equal(r.gate.pass, false);
  assert.equal(check(r, 'days').ok, false);
  assert.equal(check(r, 'trades').ok, false);
  assert.equal(check(r, 'pf').ok, false);
  assert.equal(check(r, 'return').ok, false, 'a flat book has not made money');
  assert.equal(check(r, 'dd').ok, true);
}));

test('real ledger trades produce the row; costs are counted; a few lucky trades do not pass', () => withBook((book) => {
  const t0 = Date.UTC(2026, 9, 1);
  book.s.curve = [{ t: t0, v: 10000 }];
  book.open({ coin: 'BTC', side: 'long', margin: 500, lev: 4, stopPct: 2, tpPct: 5 }, 100000, t0);
  book.close('BTC', 104000, 'tp', t0 + DAY);
  book.open({ coin: 'ETH', side: 'short', margin: 500, lev: 4, stopPct: 2, tpPct: 5 }, 2000, t0 + 2 * DAY);
  book.close('ETH', 2030, 'stop', t0 + 3 * DAY);
  book.s.curve.push({ t: t0 + 3 * DAY, v: book.equity({}) });
  const now = t0 + 45 * DAY;
  const r = recordFor('lead', 'Lead desk', book, { now });
  assert.equal(r.trades, 2);
  assert.equal(r.winRate, 50);
  assert.ok(r.avgWin > 0 && r.avgLoss < 0);
  assert.ok(r.fees > 0, 'fees are part of the record');
  assert.ok(Math.abs(r.netPnl - (book.equity({}) - 10000)) < 1e-9);
  assert.ok(Math.abs(r.days - 45) < 1e-9);
  assert.equal(check(r, 'days').ok, true);
  assert.equal(check(r, 'trades').ok, false);
  assert.equal(r.gate.pass, false, 'two trades are not a track record');
}));

test('the gate passes only when all five checks hold, and a deep drawdown fails it', () => withBook((book) => {
  const t0 = Date.UTC(2026, 8, 1);
  const trades = [];
  let eq = 10000;
  const curve = [{ t: t0, v: eq }];
  for (let i = 0; i < 40; i++) {
    const pnl = i % 3 === 2 ? -40 : 60;
    eq += pnl;
    const t = t0 + (i + 1) * DAY;
    trades.push({ coin: 'BTC', side: 'long', pnl, pnlPct: pnl / 5, fees: 2, funding: 0, openedAt: t - 3600e3, closedAt: t });
    curve.push({ t, v: eq });
  }
  book.s.trades = trades; book.s.curve = curve; book.s.balance = eq;
  const now = t0 + 41 * DAY;
  const r = recordFor('lead', 'Lead desk', book, { now });
  assert.equal(r.trades, 40);
  assert.ok(r.profitFactor > GATE.minProfitFactor);
  assert.deepEqual(r.gate.checks.map((c) => c.ok), [true, true, true, true, true]);
  assert.equal(r.gate.pass, true);

  // Same trades, but equity once fell 20% from its peak.
  book.s.curve = [...curve.slice(0, 10), { t: curve[9].t + 1000, v: curve[9].v * 0.8 }, ...curve.slice(10)];
  const bad = recordFor('lead', 'Lead desk', book, { now });
  assert.equal(check(bad, 'dd').ok, false);
  assert.equal(bad.gate.pass, false);

  const all = trackRecord({ lead: book }, [['lead', 'paper', 'Lead desk (A09)'], ['missing', 'x', 'Missing']], { now });
  assert.equal(all.rows.length, 1);
  assert.deepEqual(all.passing, []);
  assert.equal(all.gate.minDays, 30);
}));

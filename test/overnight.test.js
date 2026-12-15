'use strict';
// Overnight Nasdaq desk: calendar, costs, sizing, backtest, paper book, and the gated IBKR live path.
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../engine/overnight/logic');
const { OvernightTrader, OVERNIGHT_GATE } = require('../engine/overnight/trader');
const { IbkrError } = require('../engine/ibkr/gateway');

const memStore = (init = {}) => { const m = { ...init }; return { load: (k, d) => (k in m ? JSON.parse(JSON.stringify(m[k])) : d), save: (k, v) => { m[k] = JSON.parse(JSON.stringify(v)); }, m }; };

/* ------------------------------------------------------------------ logic */
test('settings are clamped: 2x leverage ceiling, $6,000 cap ceiling, known venues only', () => {
  const c = L.clampCfg({ lev: 5, capUsd: 50000, venue: 'nope', rateApr: -3, ibkrPort: 80 });
  assert.equal(c.lev, 2); assert.equal(c.capUsd, 6000); assert.equal(c.venue, 'mnq'); assert.equal(c.rateApr, 0); assert.equal(c.ibkrPort, 1024);
  assert.equal(L.clampCfg({ capUsd: '' }).capUsd, null);
  assert.equal(L.clampCfg({ capUsd: 0 }).capUsd, null);
  assert.equal(L.LEV_MAX, 2); assert.equal(L.CAP_MAX_USD, 6000); assert.equal(L.MAX_CONTRACTS, 1);
});

test('holds: weekday one night, Friday over the weekend, early close before Christmas', () => {
  const mon = L.holdFor('2026-12-14');
  assert.equal(mon.nextDate, '2026-12-15'); assert.equal(mon.nights, 1);
  assert.equal(new Date(mon.closeMs).toISOString(), '2026-12-14T21:00:00.000Z');    // 16:00 New York (EST)
  assert.equal(new Date(mon.openMs).toISOString(), '2026-12-15T14:30:00.000Z');     // 09:30 New York
  assert.equal(mon.hours, 17.5);
  const fri = L.holdFor('2026-12-18');
  assert.equal(fri.nextDate, '2026-12-21'); assert.equal(fri.nights, 3);
  const xmasEve = L.holdFor('2026-12-24');
  assert.ok(xmasEve.early); assert.equal(new Date(xmasEve.closeMs).toISOString(), '2026-12-24T18:00:00.000Z');
  assert.equal(xmasEve.nextDate, '2026-12-28'); assert.equal(xmasEve.nights, 4);
  assert.equal(L.holdFor('2026-12-25'), null);           // holiday
  assert.equal(L.nextHold(Date.parse('2026-12-14T20:00:00Z')).date, '2026-12-14');
  assert.equal(L.nextHold(Date.parse('2026-12-14T21:00:01Z')).date, '2026-12-15');
});

test('costs: futures carry by the hour; spread bet funding by the night; QQQ none', () => {
  const span = { nights: 1, hours: 17.5 };
  assert.ok(Math.abs(L.holdCost('mnq', span, 3.7) - (0.5e-4 + 0.03 * 17.5 / 8760)) < 1e-12);
  assert.ok(Math.abs(L.holdCost('qqq', span, 3.7) - 0.3e-4) < 1e-12);
  const fee = L.VENUES.spreadbet.tradeBp / 1e4;
  assert.ok(Math.abs((L.holdCost('spreadbet', { nights: 3, hours: 65.5 }, 3.7) - fee) - 3 * (L.holdCost('spreadbet', span, 3.7) - fee)) < 1e-12);
  assert.equal(L.holdCost('mnq', span, 0), 0.5e-4);       // no negative financing when rates are below the dividend yield
});

test('live size: whole contracts within 2x, one at most, and the 10%-gap loss within the cap', () => {
  const small = L.liveContracts({ netLiq: 20000, lev: 2, price: 25000, capUsd: 6000 });
  assert.equal(small.contracts, 0); assert.match(small.why, /too small for one contract at 2x \(needs \$25,000\)/);
  const ok = L.liveContracts({ netLiq: 30000, lev: 2, price: 25000, capUsd: 6000 });
  assert.equal(ok.contracts, 1); assert.equal(ok.notional, 50000); assert.equal(ok.stress, 5000);
  assert.equal(L.liveContracts({ netLiq: 1e6, lev: 2, price: 25000, capUsd: 6000 }).contracts, 1);
  const capped = L.liveContracts({ netLiq: 60000, lev: 2, price: 25000, capUsd: 4000 });
  assert.equal(capped.contracts, 0); assert.match(capped.why, /above your \$4,000 cap/);
  assert.equal(L.liveContracts({ netLiq: 60000, lev: 9, price: 25000, capUsd: 6000 }).contracts, 1);  // lev clamped to 2
  assert.match(L.liveContracts({ netLiq: 60000, lev: 2, price: 25000, capUsd: null }).why, /no live cap/);
});

test('contract roll: skips a front month within 8 days of expiry', () => {
  const list = [{ conid: 1, expirationDate: '20261218' }, { conid: 2, expirationDate: '20270319' }, { conid: 3, expirationDate: '20270618' }];
  assert.equal(L.pickContract(list, '2026-12-15').conid, 2);
  assert.equal(L.pickContract(list, '2026-12-01').conid, 1);
  assert.equal(L.pickContract([], '2026-12-15'), null);
});

test('backtest and CSV parsing', () => {
  const csv = 'Date,Open,High,Low,Close,Adj Close,Volume\n2026-12-14,100,1,1,100,100,1\n2026-12-15,101,1,1,101,101,1\n2026-12-15,101,1,1,101,101,1\n2026-12-16,102.01,1,1,100,100,1\nbad,row\n';
  const rows = L.parseCsv(csv);
  assert.equal(rows.length, 3);
  const g = L.backtest(rows, { gross: true });
  assert.equal(g.holds.length, 2);
  assert.ok(Math.abs(g.holds[0].r - 0.01) < 1e-12 && Math.abs(g.holds[1].r - 0.01) < 1e-12);
  const net = L.backtest(rows, { venue: 'qqq', lev: 2 });
  assert.ok(Math.abs(net.holds[0].net - 2 * (0.01 - 0.3e-4)) < 1e-12);
  assert.throws(() => L.parseCsv('a,b\n1,2'), /Date, Open and Close/);
});

/* ------------------------------------------------------------------ paper book */
const MON = L.holdFor('2026-12-14');
function paperRig({ alpaca = true, cfg = {} } = {}) {
  let now = MON.closeMs - 60e3;
  const calls = [];
  const fake = {
    configured: () => alpaca,
    bars: async (syms, o) => {
      calls.push(o);
      const out = [];
      if (o.start <= MON.closeMs - 60e3 && o.end >= MON.closeMs - 60e3) out.push({ t: MON.closeMs - 60e3, o: 499, c: 500 });
      if (o.start <= MON.openMs && o.end >= MON.openMs) out.push({ t: MON.openMs, o: 505, c: 506 });
      return { QQQ: out };
    },
  };
  const store = memStore({ overnight: { strategy: { lev: 1, venue: 'mnq', rateApr: 3.7, ...cfg } } });
  const tr = new OvernightTrader({ store, alpaca: fake, ibkr: null, liveAllowed: false, now: () => now });
  return { tr, store, calls, set: (t) => { now = t; } };
}

test('paper: commits at the close, fills from SIP minute bars 20 min later, settles after the open', async () => {
  const r = paperRig();
  await r.tr.tick();
  assert.ok(r.tr.b.pending, 'committed at the close');
  assert.equal(r.tr.b.pending.notional, 30000);
  r.set(MON.closeMs + 10 * 60e3); await r.tr.tick();
  assert.equal(r.tr.b.pending.entry, null, 'no fill before the data delay');
  r.set(MON.closeMs + 21 * 60e3); await r.tr.tick();
  assert.equal(r.tr.b.pending.entry, 500);
  r.set(MON.openMs + 21 * 60e3); await r.tr.tick();
  assert.equal(r.tr.b.pending, null);
  const t = r.tr.b.trades[0];
  assert.equal(t.exit, 505); assert.equal(t.retPct, 1);
  const cost = 30000 * L.holdCost('mnq', { nights: 1, hours: 17.5 }, 3.7);
  assert.ok(Math.abs(t.pnl - (300 - cost)) < 0.02);
  assert.ok(Math.abs(r.tr.b.cash - (30000 + t.pnl)) < 1e-6);
  assert.equal(r.tr.b.done['2026-12-14'], 'held');
  for (const c of r.calls) assert.ok(c.end <= c.start + 10 * 60e3 && c.end > 0);
  // Nothing new until the next close.
  await r.tr.tick(); assert.equal(r.tr.b.trades.length, 1);
  const rec = r.tr.record();
  assert.equal(rec.trades, 1); assert.equal(rec.gate.of, 5);
});

test('paper: paused or killed nights are skipped and logged, never back-filled', async () => {
  const r = paperRig();
  r.tr.configure({ paused: true }, 'user');
  await r.tr.tick();
  assert.equal(r.tr.b.pending, null);
  assert.match(r.tr.b.done['2026-12-14'], /skipped: paused/);
  r.tr.configure({ paused: false }, 'user');
  await r.tr.tick();
  assert.equal(r.tr.b.pending, null);
});

test('paper: no Alpaca keys -> holds wait with a clear reason and are dropped after 4 days, not guessed', async () => {
  const r = paperRig({ alpaca: false });
  await r.tr.tick();
  r.set(MON.closeMs + 30 * 60e3); await r.tr.tick();
  assert.match(r.tr.data.error, /Alpaca keys/);
  assert.equal(r.tr.b.pending.entry, null);
  r.set(MON.openMs + 5 * 86400e3); await r.tr.tick();
  assert.equal(r.tr.b.pending, null);
  assert.equal(r.tr.b.trades.length, 0);
});

/* ------------------------------------------------------------------ live (IBKR) */
function liveRig({ acctId = 'DU123', netLiq = 60000, placeImpl = null, track = false } = {}) {
  let now = MON.closeMs - 30 * 60e3;
  const st = { positions: [], orders: [], placed: [] };
  const ibkr = {
    tickle: async () => ({}),
    account: async () => ({ id: acctId, paper: /^DU/.test(acctId), netLiq, currency: 'USD', positions: st.positions.slice(), asOf: now }),
    futures: async () => [{ conid: 11, expirationDate: '20261218' }, { conid: 22, expirationDate: '20270319' }],
    price: async () => 25000,
    marginFor: async () => 3500,
    placeOrder: async (acct, o) => { st.placed.push({ acct, ...o }); if (placeImpl) return placeImpl(acct, o, st); st.orders.push({ orderId: String(st.placed.length), cOID: o.cOID, status: 'Filled', conid: o.conid, side: o.side, filled: o.qty }); return { orderId: String(st.placed.length), status: 'Filled', messages: [] }; },
    orders: async () => st.orders.slice(),
    resolveUnknown: async (cOID) => st.orders.find((x) => x.cOID === cOID) || null,
  };
  const store = memStore({ overnight: { mode: 'live', strategy: { lev: 2, capUsd: 6000 } }, 'ibkr-validation': { ok: true, at: now - 86400e3, account: 'DU123' } });
  const alerts = [];
  const tr = new OvernightTrader({ store, alpaca: null, ibkr, liveAllowed: true, getSettings: () => ({ liveAuthorized: true }), now: () => now, alert: (k, t, b) => alerts.push(t) });
  if (track) { tr.record = () => ({ id: 'overnight', label: 'x', gate: { pass: true, passed: 5, of: 5, checks: [] } }); }
  return { tr, st, alerts, set: (t) => { now = t; } };
}

test('live on an IBKR paper account: proposal, user-only approval, one buy before the close, automatic sell at the open', async () => {
  const r = liveRig();
  await r.tr.tick();
  const pr = r.tr.live.proposal;
  assert.ok(pr, `proposal created (${r.tr.live.note})`);
  assert.equal(pr.qty, 1); assert.equal(pr.conid, 22, 'rolled past the December contract'); assert.equal(pr.stress, 5000); assert.ok(pr.paperAccount);
  assert.equal((await r.tr.decideLive(pr.id, true, 'agent')).ok, false);
  assert.equal(r.st.placed.length, 0);
  assert.equal((await r.tr.decideLive(pr.id, true, 'user')).ok, true);
  assert.equal(r.st.placed.length, 0, 'approval sends nothing by itself');
  r.set(pr.deadline);
  await Promise.all([r.tr.tick(), r.tr.tick(), r.tr.tick()]);   // overlapping ticks
  assert.equal(r.st.placed.length, 1);
  assert.deepEqual({ side: r.st.placed[0].side, qty: r.st.placed[0].qty, type: r.st.placed[0].type, cOID: r.st.placed[0].cOID }, { side: 'BUY', qty: 1, type: 'MKT', cOID: 'axovn-2026-12-14-in' });
  assert.ok(r.tr.live.pos);
  r.st.positions.push({ conid: 22, qty: 1, desc: 'MNQ MAR27' });
  r.set(MON.closeMs + 3600e3); await r.tr.tick();
  assert.equal(r.st.placed.length, 1, 'nothing more during the night');
  r.set(MON.openMs + 5e3); await r.tr.tick();
  assert.equal(r.st.placed.length, 2);
  assert.equal(r.st.placed[1].side, 'SELL'); assert.equal(r.st.placed[1].qty, 1); assert.equal(r.st.placed[1].cOID, 'axovn-2026-12-14-out-0');
  r.st.positions.length = 0;
  r.set(MON.openMs + 40e3); await r.tr.tick();
  assert.equal(r.tr.live.pos, null);
  assert.equal(r.st.placed.length, 2);
});

test('live: an unknown order outcome is resolved by client order id, never re-sent', async () => {
  const r = liveRig({ placeImpl: (acct, o, st) => { st.orders.push({ orderId: '77', cOID: o.cOID, status: 'Filled', conid: o.conid, side: o.side, filled: o.qty }); throw new IbkrError('timeout', { definite: false }); } });
  await r.tr.tick();
  const pr = r.tr.live.proposal;
  await r.tr.decideLive(pr.id, true, 'user');
  r.set(pr.deadline); await r.tr.tick();
  r.set(pr.deadline + 5e3); await r.tr.tick();
  assert.equal(r.st.placed.length, 1);
  assert.equal(r.tr.live.pos.orderId, '77');
});

test('live: the exit sells only what the desk bought, even if IBKR shows more', async () => {
  const r = liveRig();
  await r.tr.tick();
  const pr = r.tr.live.proposal;
  await r.tr.decideLive(pr.id, true, 'user');
  r.set(pr.deadline); await r.tr.tick();
  r.st.positions.push({ conid: 22, qty: 3, desc: 'MNQ MAR27' });   // 2 of them are the user's own
  r.set(MON.openMs + 6e3); await r.tr.tick();
  assert.equal(r.st.placed[1].qty, 1);
});

test('live: not approved by the deadline -> nothing sent; a real-money account needs the paper record', async () => {
  const r = liveRig();
  await r.tr.tick();
  r.set(r.tr.live.proposal.deadline + 1); await r.tr.tick();
  assert.equal(r.st.placed.length, 0); assert.equal(r.tr.live.proposal, null);
  assert.equal(r.tr.live.decided['2026-12-14'], 'not approved in time');

  const real = liveRig({ acctId: 'U999' });
  await real.tr.tick();
  assert.equal(real.tr.live.proposal, null);
  assert.match(real.tr.live.note, /live locked: no strategy has passed/);
  const withRecord = liveRig({ acctId: 'U999', track: true });
  await withRecord.tr.tick();
  assert.ok(withRecord.tr.live.proposal, withRecord.tr.live.note);
  assert.equal(withRecord.tr.live.proposal.paperAccount, false);
});

test('live: too small an account or a cap below one contract never proposes', async () => {
  const r = liveRig({ netLiq: 20000 });
  await r.tr.tick();
  assert.equal(r.tr.live.proposal, null);
  assert.match(r.tr.live.note, /too small for one contract/);
});

test('headless: live cannot be switched on; the go-live gate is the owner-chosen one', () => {
  const tr = new OvernightTrader({ store: memStore(), liveAllowed: false });
  assert.equal(tr.configure({ mode: 'live' }, 'user').ok, false);
  assert.equal(tr.configure({ mode: 'live' }, 'agent').ok, false);
  assert.equal(tr.cfg.mode, 'paper');
  assert.deepEqual({ ...OVERNIGHT_GATE }, { minDays: 30, minTrades: 20, minProfitFactor: 1.0, minReturnPct: 0, maxDrawdownPct: 15 });
  const stored = new OvernightTrader({ store: memStore({ overnight: { mode: 'live' } }), liveAllowed: false });
  assert.equal(stored.cfg.mode, 'paper');
});

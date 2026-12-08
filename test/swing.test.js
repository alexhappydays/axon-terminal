'use strict';
// Stock swing desk: strategy rules, risk gate, and the full daily cycle on a fake clock with mocked
// Alpaca clients (no network).
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../engine/stocks/swing/strategy');
const R = require('../engine/stocks/swing/risk');
const uscal = require('../engine/market/uscal');
const { SwingDesk, lastCompletedSession } = require('../engine/stocks/swing/desk');
const { usSymbol } = require('../engine/stocks/t212');

/* ------------------------------------------------------------------ fixtures */
function sessionsUpTo(endDate, n) {
  const out = [];
  let t = Date.parse(`${endDate}T17:00:00Z`);
  while (out.length < n) { const d = uscal.nyParts(t).date; if (uscal.session(d).open && !out.includes(d)) out.unshift(d); t -= 86400e3; }
  return out;
}
const dayT = (d) => { const [y, m, dd] = d.split('-').map(Number); return uscal.nyToUtc(y, m, dd, 0); };
/** closes -> bars with a small range around each close. */
function barsFrom(dates, closes, { vol = 1e6, lastVol = null, top = false } = {}) {
  return dates.map((d, i) => {
    const c = closes[i], prev = i ? closes[i - 1] : c;
    const isLast = i === dates.length - 1;
    const h = Math.max(c, prev) * 1.005, l = Math.min(c, prev) * 0.995;
    return { t: dayT(d), o: prev, h: isLast && top ? c : h, l, c, v: isLast && lastVol ? lastVol : vol };
  });
}
const ramp = (n, a, b) => Array.from({ length: n }, (_, i) => a + (b - a) * (i / (n - 1)));
const memStore = () => { const m = new Map(); return { load: (k, d) => (m.has(k) ? JSON.parse(JSON.stringify(m.get(k))) : d), save: (k, v) => m.set(k, JSON.parse(JSON.stringify(v))), _m: m }; };

const END = '2026-12-07';                     // a Monday
const DATES = sessionsUpTo(END, 300);
function universeBars() {
  const n = DATES.length;
  const up = ramp(n, 100, 160);
  const dip = up.slice(); dip[n - 3] = up[n - 4] * 0.97; dip[n - 2] = dip[n - 3] * 0.97; dip[n - 1] = dip[n - 2] * 0.97;   // three sharp down days in an uptrend
  const brk = ramp(n, 10, 20); brk[n - 1] = brk[n - 2] * 1.06;                // new 52-week closing high
  return {
    SPY: barsFrom(DATES, up, { vol: 8e7 }), IWM: barsFrom(DATES, ramp(n, 180, 220), { vol: 3e7 }),
    DIPX: barsFrom(DATES, dip, { vol: 3e6 }),                                   // ~$400M a day: core
    BRKO: barsFrom(DATES, brk, { vol: 1e6, lastVol: 4e6, top: true }),         // ~$15–20M a day: small
    FLAT: barsFrom(DATES, ramp(n, 30, 30.5), { vol: 2e6 }),
  };
}
function mockClients(all, prices) {
  const sip = {
    feed: 'sip', calls: 0, fail: false, configured: () => true,
    assets: async () => Object.keys(all).map((s) => ({ symbol: s, name: `${s} Inc`, exchange: 'NYSE', tradable: true })),
    bars: async (syms, { start, end }) => { sip.calls++; if (sip.fail) { const e = new Error('Alpaca rate limit'); e.status = 429; throw e; } const o = {}; for (const s of syms) o[s] = (all[s] || []).filter((b) => b.t >= start && b.t <= end); return o; },
  };
  const iex = { configured: () => true, snapshots: async (syms) => { const o = {}; for (const s of syms) if (prices[s]) o[s] = { trade: { p: prices[s].p, t: prices[s].t }, quote: null, prevDay: null }; return o; } };
  return { sip, iex };
}
function makeDesk({ store = memStore(), at, mode = 'auto', killed = () => false } = {}) {
  const clock = { t: at };
  const all = universeBars(), prices = {};
  const { sip, iex } = mockClients(all, prices);
  const events = [];
  const t212 = { configured: () => false, status: () => ({ configured: false }), usSymbols: async () => new Set(), cache: {} };
  const d = new SwingDesk({ store, now: () => clock.t, sip, iex, t212, killed, emit: (type, x) => events.push([type, x]) });
  if (mode !== 'auto') d.configure({ mode }, 'user');
  return { d, clock, all, prices, sip, events, store };
}
const ET = (date, hh, mm = 0) => { const [y, m, dd] = date.split('-').map(Number); return uscal.nyToUtc(y, m, dd, hh, mm); };

/* ------------------------------------------------------------------ indicators and rules */
test('indicators: SMA, Wilder RSI and the prior-max window exclude the current bar where they should', () => {
  assert.deepEqual(S.smaSeries([1, 2, 3, 4], 2), [null, 1.5, 2.5, 3.5]);
  const r = S.rsiSeries([1, 2, 3, 4, 5, 6], 2);
  assert.equal(r[5], 100);                                   // only gains
  const d = S.rsiSeries([6, 5, 4, 3, 2, 1], 2);
  assert.equal(d[5], 0);                                     // only losses
  assert.deepEqual(S.priorMaxSeries([1, 3, 2, 5, 4], 2), [null, null, 3, 3, 5]);
});

test('core entry: a sharp dip inside an uptrend passes; the same dip with SPY below its 200-day average does not', () => {
  const all = universeBars();
  const P = S.prepare(all.DIPX), i = all.DIPX.length - 1;
  const spy = S.prepare(all.SPY);
  const reg = S.regimeAt(spy, all.SPY[i].t);
  assert.equal(reg.up, true);
  const e = S.coreEntry(P, i, reg);
  assert.equal(e.pass, true, e.reasons.join('; '));
  assert.ok(e.f.rsi2 < 10);
  const bad = S.coreEntry(P, i, { up: false });
  assert.equal(bad.pass, false);
  assert.match(bad.reasons.join(';'), /SPY below/);
  assert.equal(S.coreEntry(P, i, null).pass, false, 'unknown regime fails closed');
});

test('small entry: a 52-week closing high on 4x volume passes; on normal volume it does not', () => {
  const all = universeBars();
  const i = all.BRKO.length - 1, reg = { up: true };
  const e = S.smallEntry(S.prepare(all.BRKO), i, reg);
  assert.equal(e.pass, true, e.reasons.join('; '));
  const quiet = all.BRKO.map((b) => ({ ...b, v: 1e6 }));
  const q = S.smallEntry(S.prepare(quiet), i, reg);
  assert.equal(q.pass, false);
  assert.match(q.reasons.join(';'), /volume/);
  assert.equal(S.smallEntry(S.prepare(all.DIPX), i, reg).pass, false, 'a falling, large-cap name is not a small breakout');
});

test('exits: core sells when the close is back above the 5-day average; small trails its stop up and never lowers it', () => {
  const n = 220, closes = ramp(n, 50, 60);
  closes[n - 2] = 55; closes[n - 1] = 61;
  const P = S.prepare(barsFrom(DATES.slice(-n), closes));
  const x = S.exitCheck('core', P, n - 1, { entryPx: 55, entryIdx: n - 2, stop: 50 });
  assert.equal(x.exit, true);
  assert.match(x.reason, /5-day/);
  const sm = S.exitCheck('small', P, n - 1, { entryPx: 40, entryIdx: n - 5, stop: 58, highClose: 61 });
  assert.ok(sm.stop >= 58, 'trailing stop never moves down');
  const down = S.prepare(barsFrom(DATES.slice(-n), ramp(n, 60, 50)));
  const t = S.exitCheck('core', down, n - 1, { entryPx: 70, entryIdx: n - 15, stop: 40 });
  assert.equal(t.exit, true);
  assert.match(t.reason, /time stop/);
});

test('risk: size = risk budget / stop distance, capped by position size and cash; every block has a reason', () => {
  const r = R.clampBook('core', {});
  assert.equal(R.sharesFor({ equity: 10000, freeCash: 10000, entry: 100, stop: 95 }, r), 20);   // 1% = $100 / $5
  assert.equal(R.sharesFor({ equity: 10000, freeCash: 10000, entry: 100, stop: 99.9 }, r), 25); // capped at 25% of equity
  assert.equal(R.sharesFor({ equity: 10000, freeCash: 500, entry: 100, stop: 95 }, r), 4);       // cash
  assert.equal(R.sharesFor({ equity: 10000, freeCash: 10000, entry: 100, stop: 101 }, r), 0);
  assert.equal(R.clampBook('small', { riskPct: 99, maxPositions: 2.6 }).riskPct, 2);
  assert.equal(R.clampBook('small', { maxPositions: 2.6 }).maxPositions, 3);
  const base = { killed: false, paused: false, enabled: true, regimeKnown: true, dataFresh: true, held: new Set(), pending: new Set(), open: 0, newToday: 0, equity: 10000, freeCash: 10000, peakEquity: 10000, dayPnl: 0, dayStartEquity: 10000, t212Listed: null };
  assert.equal(R.evaluateEntry({ sym: 'A', pass: true }, { shares: 5 }, base, r).approved, true);
  const cases = [[{ killed: true }, /kill/], [{ dataFresh: false }, /not up to date/], [{ equity: 8400 }, /drawdown/], [{ dayPnl: -400 }, /daily loss/], [{ t212Listed: new Set(['B']) }, /Trading 212/], [{ held: new Set(['A']) }, /already/], [{ open: 6 }, /max positions/]];
  for (const [over, re] of cases) { const g = R.evaluateEntry({ sym: 'A', pass: true }, { shares: 5 }, { ...base, ...over }, r); assert.equal(g.approved, false); assert.match(g.reasons.join(';'), re); }
});

test('Trading 212 tickers map to US symbols and nothing else', () => {
  assert.equal(usSymbol('AAPL_US_EQ'), 'AAPL');
  assert.equal(usSymbol('BRK_B_US_EQ'), 'BRK.B');
  assert.equal(usSymbol('VODl_EQ'), null);
  assert.equal(usSymbol(undefined), null);
});

test('lastCompletedSession waits for the close and skips weekends', () => {
  assert.equal(lastCompletedSession(ET('2026-12-07', 15, 59)).date, '2026-12-04');   // Monday before the close -> Friday
  assert.equal(lastCompletedSession(ET('2026-12-07', 16, 1)).date, '2026-12-07');
  assert.equal(lastCompletedSession(ET('2026-12-06', 12)).date, '2026-12-04');       // Sunday
});

/* ------------------------------------------------------------------ the daily cycle */
test('daily cycle: scan after the close queues entries for the open, fills place stops, a stop exit books the trade once', async () => {
  const { d, clock, prices, events } = makeDesk({ at: ET(END, 16, 40) });
  const r = await d.scan({ placeOrders: true });
  assert.equal(r.ok, true);
  const s1 = d.status();
  assert.equal(s1.lastScan.session, END);
  assert.equal(s1.lastScan.dataFresh, true);
  const coreBuys = d.books.core.s.orders.filter((o) => o.status === 'open' && o.side === 'buy');
  const smallBuys = d.books.small.s.orders.filter((o) => o.status === 'open' && o.side === 'buy');
  assert.deepEqual(coreBuys.map((o) => o.sym), ['DIPX']);
  assert.deepEqual(smallBuys.map((o) => o.sym), ['BRKO']);
  assert.ok(!d.books.core.s.orders.some((o) => o.sym === 'BRKO'), 'books stay separate');

  // Next session: prices arrive after the open, orders fill, stops are placed.
  const next = '2026-12-08';
  clock.t = ET(next, 9, 31);
  prices.DIPX = { p: 147, t: clock.t }; prices.BRKO = { p: 21.3, t: clock.t };
  await d.tick();
  const pos = d.books.core.s.positions.DIPX;
  assert.ok(pos && pos.qty > 0, 'core entry filled');
  const stops = d.books.core.s.orders.filter((o) => o.status === 'open' && o.sym === 'DIPX' && o.type === 'stop');
  assert.equal(stops.length, 1, 'exactly one protective stop');
  assert.ok(stops[0].stopPx < 147);
  assert.ok(events.some(([t, x]) => t === 'alert' && /entry: DIPX/.test(x.title)));

  // Also queue a pending market exit for the same position: two sell paths at once.
  d.books.core.place({ sym: 'DIPX', side: 'sell', qty: pos.qty, type: 'market', tif: 'day', by: 'SWING' });
  d.st.meta.core.DIPX.exitReason = 'test exit';
  clock.t = ET(next, 10, 5);
  prices.DIPX = { p: stops[0].stopPx - 1, t: clock.t };
  await d.tick();
  await d.tick();
  assert.equal(d.books.core.s.positions.DIPX, undefined, 'flat, not short');
  const sells = d.books.core.s.fills.filter((f) => f.sym === 'DIPX' && f.side === 'sell');
  assert.equal(sells.reduce((s, f) => s + f.qty, 0), pos.qty, 'sold exactly the shares held, once');
  assert.equal(d.books.core.s.orders.filter((o) => o.status === 'open' && o.sym === 'DIPX').length, 0, 'leftover sell orders cancelled');
  const tr = d.status().books.core.trades;
  assert.equal(tr.length, 1);
  assert.ok(tr[0].pnl < 0);
});

test('a scan during market hours is a preview: no orders', async () => {
  const { d } = makeDesk({ at: ET('2026-12-08', 11, 0) });
  const r = await d.scan({ placeOrders: true });
  assert.equal(r.summary.placed, false);
  assert.equal(d.books.core.s.orders.length + d.books.small.s.orders.length, 0);
  assert.ok(d.status().preview);
});

test('APPROVE mode: entries wait for you; nobody else can approve; unapproved proposals lapse at the open', async () => {
  const { d, clock } = makeDesk({ at: ET(END, 17, 0), mode: 'approve' });
  await d.scan({ placeOrders: true });
  assert.equal(d.books.core.s.orders.length, 0);
  const props = d.status().proposals;
  assert.equal(props.length, 2);
  assert.equal(d.approve(props[0].id, true, 'agent').ok, false);
  assert.equal(d.approve(props[0].id, true, 'user').ok, true);
  assert.equal(d.status().proposals.length, 1);
  clock.t = ET('2026-12-08', 10, 1);
  await d.tick();
  assert.equal(d.status().proposals.length, 0, 'lapsed after the open');
  assert.ok(d.status().decisions.some((x) => x.kind === 'lapsed'));
});

test('an entry that did not fill within 30 minutes of the open is cancelled, not chased', async () => {
  const { d, clock } = makeDesk({ at: ET(END, 16, 40) });
  await d.scan({ placeOrders: true });
  clock.t = ET('2026-12-08', 10, 5);           // no prices arrived at all
  await d.tick();
  assert.equal(d.books.core.s.orders.filter((o) => o.status === 'open' && o.side === 'buy').length, 0);
  assert.ok(d.status().decisions.some((x) => x.kind === 'cancel' && /not chased/.test(x.text)));
});

test('a data failure places nothing and is reported; the kill switch blocks entries', async () => {
  const a = makeDesk({ at: ET(END, 16, 40) });
  a.sip.fail = true;
  await assert.rejects(() => a.d.scan({ placeOrders: true }), /rate limit/);
  assert.equal(a.d.books.core.s.orders.length, 0);
  assert.ok(a.d.status().lastScanError);
  const b = makeDesk({ at: ET(END, 16, 40), killed: () => true });
  const r = await b.d.scan({ placeOrders: true });
  assert.equal(b.d.books.core.s.orders.length, 0);
  assert.match(r.summary.books.core.candidates[0].reasons.join(';'), /kill/);
});

test('the tick runs the scan by itself once per session after the close, and state survives a restart', async () => {
  const store = memStore();
  const { d, clock, sip } = makeDesk({ store, at: ET(END, 16, 10) });
  await d.tick();
  assert.equal(d.st.lastScan, null, 'too early: the close was 10 minutes ago');
  clock.t = ET(END, 16, 25);
  await d.tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(d.st.lastScan.session, END);
  const calls = sip.calls;
  await d.tick();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(sip.calls, calls, 'no second scan for the same session');
  d.stop();
  const again = makeDesk({ store, at: ET(END, 18, 0) });
  assert.equal(again.d.st.lastScan.session, END);
  assert.ok(again.d.status().decisions.length > 0);
  assert.equal(again.d.books.core.s.orders.filter((o) => o.status === 'open').length, 1, 'queued order persisted');
});

test('settings are clamped, and only you can change them, flatten or reset', () => {
  const { d } = makeDesk({ at: ET(END, 18) });
  assert.equal(d.configure({ paused: true }, 'agent').ok, false);
  const r = d.configure({ books: { small: { riskPct: 50, enabled: false } } }, 'user');
  assert.equal(r.cfg.books.small.riskPct, 2);
  assert.equal(r.cfg.books.small.enabled, false);
  assert.equal(d.flatten('core', 'agent').ok, false);
  assert.equal(d.reset('core', 'agent').ok, false);
  assert.equal(d.reset('core', 'user').ok, true);
});

// MARKETS view analytics (renderer/views/markets.js) on real recorded data:
// Hyperliquid 1h candles, metaAndAssetCtxs + predictedFundings, WS l2Book + trades (test/fixtures/f2-hl-*.json),
// and real engine-module outputs captured from the live harness (test/fixtures/f2-engine-*.json).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  treemap, nestTreemap, barStats, closedBars, windowChange, runScanner, corrMatrix, bookStats, FlowTape, fundingTable,
  sectorOf, chainsOf, mcapBucket, liqBucket, calendarModel, unlockRows, THRESH, HOUR, pushSample,
} from '../renderer/views/markets.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const fx = (n) => JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
const CANDLES = fx('f2-hl-candles-1h.json');
const CTX = fx('f2-hl-ctx.json');
const WS = fx('f2-hl-ws-btc.json');
const ENGINE = fx('f2-engine-snapshot.json');

// Hyperliquid candleSnapshot rows -> contract Bar shape; the last REST bar is always forming.
const bars = (coin) => {
  const rows = CANDLES.candles[coin];
  return rows.map((k, i) => ({ t: k.t, o: +k.o, h: +k.h, l: +k.l, c: +k.c, v: +k.v, closed: i < rows.length - 1 }));
};
// metaAndAssetCtxs -> hub ctx shape (the contract's field derivations).
const ctxMap = () => {
  const out = {};
  CTX.universe.forEach((u, i) => {
    const c = CTX.ctxs[i], mark = +c.markPx, mid = c.midPx != null ? +c.midPx : null, prev = +c.prevDayPx, f = +c.funding;
    out[u.name] = { markPx: mark, midPx: mid, prevDayPx: prev, chg24h: ((mid || mark) / prev - 1) * 100, fundingHr: f, fundingApr: f * 24 * 365 * 100,
      premium: +c.premium, oi: +c.openInterest, oiUsd: +c.openInterest * mark, volUsd: +c.dayNtlVlm, t: CTX.capturedAt };
  });
  return out;
};
const predRows = (ctx) => CTX.predictedFundings.map(([coin, venues]) => {
  const apr = {};
  for (const [v, x] of venues) if (x) apr[v] = (Number(x.fundingRate) / (x.fundingIntervalHours || 1)) * 24 * 365 * 100;
  return { coin, hl: apr.HlPerp, bin: apr.BinPerp ?? null, bybit: apr.BybitPerp ?? null, volUsd: ctx[coin]?.volUsd };
});

test('squarified treemap tiles fill the box exactly, proportional to value, without overlap', () => {
  const ctx = ctxMap();
  const items = Object.entries(ctx).map(([coin, c]) => ({ asset: coin, v: Math.sqrt(c.volUsd) }));
  const W = 1200, H = 700;
  const t = treemap(items, W, H);
  assert.equal(t.length, items.length);
  const area = t.reduce((a, r) => a + r.w * r.h, 0);
  assert.ok(Math.abs(area - W * H) < 1e-6 * W * H, 'areas sum to the box');
  const total = items.reduce((a, b) => a + b.v, 0);
  for (const r of t) {
    assert.ok(r.x >= -1e-9 && r.y >= -1e-9 && r.x + r.w <= W + 1e-6 && r.y + r.h <= H + 1e-6, `${r.asset} inside the box`);
    assert.ok(Math.abs((r.w * r.h) / (W * H) - r.v / total) < 1e-9, `${r.asset} area proportional`);
  }
  for (let i = 0; i < t.length; i++) for (let j = i + 1; j < t.length; j++) {
    const a = t[i], b = t[j];
    const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    assert.ok(!(ox > 1e-6 && oy > 1e-6), `${a.asset} and ${b.asset} do not overlap`);
  }
  assert.deepEqual(treemap([{ v: 0 }, { v: -1 }], 100, 100), [], 'non-positive values are not drawn');
  const nested = nestTreemap([{ key: 'A', items: items.slice(0, 5) }, { key: 'B', items: items.slice(5, 9) }], W, H);
  assert.equal(nested.length, 2);
  for (const g of nested) for (const r of g.tiles) assert.ok(r.x >= g.x - 1e-6 && r.x + r.w <= g.x + g.w + 1e-6 && r.y >= g.y - 1e-6 && r.y + r.h <= g.y + g.h + 1e-6);
});

test('barStats uses closed 1h candles only and matches a hand computation on real BTC bars', () => {
  const b = bars('BTC');
  const now = CANDLES.capturedAt;
  const c = closedBars(b, HOUR, now);
  assert.equal(c.length, b.length - 1, 'the forming bar is excluded');
  const s = barStats(b, now);
  assert.equal(s.insufficient, undefined);
  assert.equal(s.lastT, c[c.length - 1].t);
  const notional = (x) => x.v * ((x.h + x.l + x.c) / 3);
  const prior = c.slice(c.length - 49, c.length - 1).map(notional).sort((x, y) => x - y);
  const med = (prior[23] + prior[24]) / 2;
  assert.ok(Math.abs(s.medNotional - med) / med < 1e-12);
  assert.ok(Math.abs(s.volRatio - notional(c[c.length - 1]) / med) < 1e-9);
  assert.ok(Math.abs(s.ret1h - (c.at(-1).c / c.at(-2).c - 1) * 100) < 1e-9);
  assert.ok(s.rv24 > 0 && s.rv24 < 1000);
  assert.equal(s.hi48, Math.max(...c.slice(c.length - 49, c.length - 1).map((x) => x.h)));
  assert.equal(barStats(b.slice(0, 30), now).insufficient, true, 'fewer than 50 closed bars is reported, not guessed');
});

test('windowChange needs a fresh newest sample and full window coverage', () => {
  const s = [{ t: 0, v: 100 }, { t: 60e3, v: 101 }, { t: 300e3, v: 103 }, { t: 360e3, v: 104 }];
  const r = windowChange(s, 300e3, 370e3);
  assert.equal(r.v0, 101); assert.equal(r.v1, 104);
  assert.ok(Math.abs(r.pct - (104 / 101 - 1) * 100) < 1e-12);
  assert.equal(windowChange(s, 600e3, 370e3), null, 'window not covered');
  assert.equal(windowChange(s, 300e3, 360e3 + 91e3), null, 'stale newest sample');
});

test('scanner: funding abnormalities follow the stated threshold; sample-based scans report warming, not empty', () => {
  const ctx = ctxMap(), funding = predRows(ctx);
  const now = CTX.capturedAt + 1000;
  const res = runScanner({ ctx, funding, now, sessionStart: now - 60e3 });
  const expected = Object.entries(ctx).filter(([, c]) => Math.abs(c.fundingApr) >= THRESH.fundApr).length;
  assert.ok(res.fund.rows.length >= Math.min(expected, 14));
  for (const r of res.fund.rows) {
    const c = ctx[r.asset];
    const others = [funding.find((f) => f.coin === r.asset)?.bin, funding.find((f) => f.coin === r.asset)?.bybit].filter((v) => v != null);
    const gap = others.length ? c.fundingApr - others.reduce((a, b) => a + b, 0) / others.length : null;
    assert.ok(Math.abs(c.fundingApr) >= THRESH.fundApr || Math.abs(gap) >= THRESH.fundGap, `${r.asset} meets a stated threshold`);
  }
  assert.equal(res.move.status, 'warming');
  assert.equal(res.oi.status, 'warming');
  assert.equal(res.xex.status, 'warming');
  assert.equal(res.volume.status, 'warming', 'no candles loaded yet');
  const err = runScanner({ ctx, now, basisError: 'market:basis unavailable: blocked channel' });
  assert.equal(err.xex.status, 'error');
});

test('scanner: bar-based scans and the cross-exchange scan on real candles and a real hub basis snapshot', () => {
  const now = CANDLES.capturedAt;
  const stats = Object.fromEntries(Object.keys(CANDLES.candles).map((c) => [c, barStats(bars(c), now)]));
  const res = runScanner({ ctx: ctxMap(), stats, now });
  for (const id of ['volume', 'vol', 'mom', 'liq', 'brk']) assert.equal(res[id].status, 'ok');
  for (const r of res.volume.rows) assert.ok(stats[r.asset].volRatio >= THRESH.volRatio);
  for (const r of res.vol.rows) assert.ok(stats[r.asset].atrRatio >= THRESH.atrRatio);
  // Real hub.basis() output captured from the live engine; quotes are re-timed relative to the capture.
  const basis = ENGINE.basis;
  const t = Math.max(...Object.values(basis).flatMap((b) => b.spreads.map((s) => s.t)));
  const x = runScanner({ basis, now: t + 1000 });
  assert.equal(x.xex.status, 'ok');
  const fresh = Object.values(basis).flatMap((b) => (b.stale ? [] : b.spreads.filter((s) => !s.stale && t + 1000 - s.t <= THRESH.xexMaxAgeMs)));
  assert.equal(x.xex.rows.length, Math.min(14, fresh.filter((s) => !s.suspect && Math.abs(s.bps) >= THRESH.xexBps).length));
  assert.equal(x.xex.suspect.length, fresh.filter((s) => s.suspect).length, 'listing mismatches (> 300bp) are excluded and named, not shown as gaps');
  assert.ok(x.xex.rows.every((r) => Math.abs(r.value) < 300));
  const late = runScanner({ basis, now: t + 60e3 });
  assert.equal(late.xex.rows.length, 0, 'quotes older than 10 s never count');
  assert.match(late.xex.note, /stale skipped/);
});

test('correlation matrix on real 1h returns is symmetric with a unit diagonal', () => {
  const by = Object.fromEntries(Object.keys(CANDLES.candles).map((c) => [c, bars(c)]));
  const C = corrMatrix(by, 48, CANDLES.capturedAt);
  assert.equal(C.coins.length, 6);
  assert.equal(C.n, 48);
  for (let i = 0; i < 6; i++) {
    assert.ok(Math.abs(C.m[i][i] - 1) < 1e-9);
    for (let j = 0; j < 6; j++) { assert.ok(Math.abs(C.m[i][j] - C.m[j][i]) < 1e-12); assert.ok(C.m[i][j] <= 1 + 1e-9 && C.m[i][j] >= -1 - 1e-9); }
  }
  const btc = C.coins.indexOf('BTC'), eth = C.coins.indexOf('ETH');
  assert.ok(C.m[btc][eth] > 0.5, 'BTC/ETH hourly returns are strongly correlated in the recorded window');
});

test('order book statistics from a real Hyperliquid l2Book message', () => {
  const m = WS.messages.find((x) => x.m.channel === 'l2Book').m.data;
  const book = { bids: m.levels[0].map((l) => [+l.px, +l.sz]), asks: m.levels[1].map((l) => [+l.px, +l.sz]) };
  const s = bookStats(book);
  assert.equal(s.bestBid, book.bids[0][0]); assert.equal(s.bestAsk, book.asks[0][0]);
  assert.ok(s.spreadBps > 0 && s.spreadBps < 50);
  const tb = book.bids.slice(0, 10).reduce((a, [p, q]) => a + p * q, 0), ta = book.asks.slice(0, 10).reduce((a, [p, q]) => a + p * q, 0);
  assert.ok(Math.abs(s.imbalance - (tb - ta) / (tb + ta)) < 1e-12);
  assert.ok(s.w50.bid <= s.w100.bid && s.w100.bid <= s.w200.bid);
  assert.equal(bookStats({ bids: [], asks: book.asks }), null, 'a one-sided book is not summarised');
});

test('aggressor flow tape dedupes real Hyperliquid trades by id and sums notional by side', () => {
  const trades = [];
  for (const { m, r } of WS.messages) if (m.channel === 'trades') for (const t of m.data) trades.push({ k: 'hl:BTC', p: +t.px, q: +t.sz, side: t.side === 'B' ? 'buy' : 'sell', t: t.time, r, id: String(t.tid) });
  const tape = new FlowTape('hl:BTC', WS.capturedAt);
  const n1 = tape.add(trades);
  const n2 = tape.add(trades);
  const uniq = new Map(trades.map((t) => [t.id, t]));
  assert.equal(n1, uniq.size); assert.equal(n2, 0, 'replayed trades are not counted twice');
  const buy = [...uniq.values()].filter((t) => t.side === 'buy').reduce((a, t) => a + t.p * t.q, 0);
  assert.ok(Math.abs(tape.buyUsd - buy) < 1e-6);
  const big = tape.large(50000);
  assert.ok(big.every((t) => t.usd >= 50000));
  const mins = tape.perMinute(5, Math.max(...trades.map((t) => t.t)));
  assert.equal(mins.length, 5);
  assert.ok(Math.abs(mins.reduce((a, m) => a + m.buy + m.sell, 0) - (tape.buyUsd + tape.sellUsd)) < 1e-6);
});

test('funding table: HL estimate and settled rate as APR; CEX columns from predictedFundings', () => {
  const ctx = ctxMap(), rows = predRows(ctx);
  const t = fundingTable(ctx, rows, { BTC: { t: 1796245200000, rate: 0.0000125 } });
  const btc = t.find((r) => r.coin === 'BTC');
  assert.ok(Math.abs(btc.settledApr - 0.0000125 * 24 * 365 * 100) < 1e-9);
  assert.ok(Math.abs(btc.estApr - ctx.BTC.fundingApr) < 1e-12);
  const p = rows.find((r) => r.coin === 'BTC');
  assert.equal(btc.bin, p.bin);
  assert.ok(Math.abs(btc.perDay10k - ctx.BTC.fundingHr * 24 * 10000) < 1e-9);
  assert.equal(t.find((r) => r.coin !== 'BTC').settledApr, null, 'no settlement loaded means no settled value');
});

test('classification helpers use CoinGecko category ids as the hub tags them', () => {
  assert.equal(sectorOf(['layer-1', 'meme-token']), 'Meme');
  assert.equal(sectorOf(['decentralized-finance-defi', 'decentralized-perpetuals']), 'Perp DEX');
  assert.equal(sectorOf([]), 'Unclassified');
  assert.deepEqual(chainsOf(['solana-ecosystem', 'binance-smart-chain', 'layer-1']).sort(), ['BNB Chain', 'Solana']);
  assert.equal(mcapBucket(2e10), 'mega'); assert.equal(mcapBucket(null), 'none');
  assert.equal(liqBucket(5e6), 'thin');
});

test('calendar and unlock models keep the engine source status (failed days are never "no reports")', () => {
  const now = ENGINE.capturedAt;
  const C = calendarModel(ENGINE.calendar, now);
  assert.equal(C.days.length, ENGINE.calendar.days.length);
  assert.ok(C.days.some((d) => d.today));
  assert.ok(C.econ.items.every((e, i, a) => i === 0 || a[i - 1].t <= e.t), 'econ releases sorted by time');
  const failed = calendarModel({ ...ENGINE.calendar, days: [{ date: '2026-12-03', status: 'failed', items: [], total: null, error: 'HTTP 503' }], econ: { status: 'failed', items: [], error: 'timeout' } }, now);
  assert.equal(failed.failedDays, 1);
  assert.equal(failed.days[0].status, 'failed');
  assert.equal(failed.econ.status, 'failed');
  const U = unlockRows(ENGINE.unlocks);
  assert.equal(U.upcoming.length + U.none.length, ENGINE.unlocks.events.length);
  assert.ok(U.upcoming.every((r) => r.tokens30 > 0 && r.denominator && r.denominator.basis));
  assert.equal(unlockRows(null), null);
});

// Live sample buffers must fill at every hub cadence: allMids/REST (~every few s), activeAssetCtx on
// watched coins (~1/s) and bbo mids on the focus coin (~4/s). The timing is the variable under test,
// so the stream here is a clock-driven ramp from BTC's last recorded 1h close (+3% over 10 minutes).
test('live samples accumulate at 4/s, 1/s and slow cadences; the newest point keeps the latest value', () => {
  const p0 = bars('BTC').at(-2).c, t0 = CTX.capturedAt, span = 10 * 60e3;
  for (const [cadence, minGap] of [[250, 2000], [1000, 2000], [1900, 2000], [2000, 2000], [5000, 2000], [1000, 10000]]) {
    const map = new Map();
    let last = 0;
    for (let t = t0; t <= t0 + span; t += cadence) { last = p0 * (1 + 0.03 * (t - t0) / span); pushSample(map, 'BTC', t, last, minGap); }
    const s = map.get('BTC');
    // A new point starts with the first update at least minGap after the previous point was created.
    const step = Math.ceil(minGap / cadence) * cadence;
    const expected = Math.floor(span / step) + 1;
    assert.ok(Math.abs(s.length - expected) <= 1, `cadence ${cadence} ms / gap ${minGap}: ${s.length} points, expected about ${expected}`);
    for (let i = 1; i < s.length; i++) assert.ok(s[i].t > s[i - 1].t, 'strictly increasing times');
    assert.equal(s.at(-1).v, last, 'the newest point carries the latest value');
    const w = windowChange(s, 5 * 60e3, t0 + span);
    assert.ok(w, `5m change available at cadence ${cadence} ms`);
    assert.ok(Math.abs(w.pct - 1.5) < 0.1, `5m change ${w.pct.toFixed(3)}% ≈ 1.5% at cadence ${cadence} ms`);
  }
});
test('live samples ignore out-of-order, zero and missing values and keep a 2 h window', () => {
  const map = new Map(), t0 = CTX.capturedAt, p = bars('ETH').at(-2).c;
  pushSample(map, 'ETH', t0, p);
  pushSample(map, 'ETH', t0 - 1000, p);          // older than the newest point
  pushSample(map, 'ETH', t0 + 5000, 0);           // no price
  pushSample(map, 'ETH', 0, p);                   // no timestamp
  assert.equal(map.get('ETH').length, 1);
  for (let t = t0 + 3000; t <= t0 + 3 * HOUR; t += 3000) pushSample(map, 'ETH', t, p);
  const s = map.get('ETH');
  assert.ok(s[0].t >= s.at(-1).t - 2 * HOUR, 'older than 2 h is dropped');
});

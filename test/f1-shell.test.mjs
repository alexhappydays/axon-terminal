// Track F1 (terminal shell): pure logic of the loading screen, layout, keyboard/command line,
// top bar, watchlist, intelligence stream and execution panel, tested against data recorded
// live from Hyperliquid / Coinbase / Kraken / Binance.US / CoinGecko / RSS (test/fixtures/f1-*.json,
// captured with the shell harness data layer) and a real engine/paper.js ledger.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { applyBoot, summarize, STEP_LABELS } from '../renderer/boot.js';
import { normalizeSizes, dragBoundary, freshness, actionOutcome, mergeCapture, ctxStale, midStale } from '../renderer/ui/layout.js';
import { parseCommand, searchSymbols, resolveAsset, viewForKey, COMMANDS, TIMEFRAMES, parseTimeframe, flattenScope, flattenReport } from '../renderer/ui/keys.js';
import { sessionState, zoneParts, CLOCKS, aggregateFunding, realizedVol, feedSummary, agentSummary, breadth, pushFreshness } from '../renderer/ui/topbar.js';
import { MidHistory, latestSignals, crossStats, unusualFlags, filterRows } from '../renderer/ui/watchlist.js';
import { mergeIntel, filterIntel } from '../renderer/ui/intel.js';
import { books, normPositions, normOrders, normTrades, exposure, riskRows } from '../renderer/ui/execpanel.js';
import { assetOfKey, GRIDS, GRID_ORDER, normGroups, normPaneState, monitorRows, mapGroups, sectorOf } from '../renderer/ui/terminal.js';
import { rng, statusColor, squarify, heatColor } from '../renderer/viz.js';
import { mergeCtx } from '../renderer/app.js';
import { listViews } from '../renderer/ui/core.js';

const require = createRequire(import.meta.url);
const EV = require('./fixtures/f1-shell-events.json');
const MC = require('./fixtures/f1-hl-meta-ctx.json');
const C1H = require('./fixtures/f1-hl-btc-1h.json');
const { Paper } = require('../engine/paper.js');

// Contract-shaped ctx and universe built from the recorded metaAndAssetCtxs response.
const CTX = {};
const UNIVERSE = [];
MC.meta.universe.forEach((u, i) => {
  if (u.isDelisted) return;
  const c = MC.ctxs[i];
  const mark = +c.markPx, prev = +c.prevDayPx, f = +c.funding;
  if (!(mark > 0)) return;
  CTX[u.name] = { markPx: mark, oraclePx: +c.oraclePx, midPx: c.midPx == null ? null : +c.midPx, prevDayPx: prev, chg24h: prev ? (mark / prev - 1) * 100 : null,
    fundingHr: f, fundingApr: f * 24 * 365 * 100, premium: c.premium == null ? null : +c.premium, oiUsd: +c.openInterest * +c.oraclePx, volUsd: +c.dayNtlVlm, t: MC.capturedAt };
  UNIVERSE.push({ asset: u.name, hl: { coin: u.name, maxLev: u.maxLeverage, szDecimals: u.szDecimals }, venues: {} });
});
const btc = UNIVERSE.find((u) => u.asset === 'BTC');
btc.venues = { cb: 'BTC-USD', kr: 'BTC/USD', bus: 'BTCUSDT' };

// ------------------------------------------------------------------ loading screen
test('boot: recorded engine boot events fold into one row per step; summary is ready only when nothing is pending', () => {
  const steps = new Map();
  let applied = 0;
  for (const ev of EV.boot) if (applyBoot(steps, ev)) applied++;
  assert.equal(applied, EV.boot.length, 'every recorded event changes state once');
  const ids = new Set(EV.boot.map((e) => e.step));
  assert.equal(steps.size, ids.size);
  const s = summarize(steps);
  assert.equal(s.total, ids.size);
  assert.equal(s.pending, 0);
  assert.equal(s.ready, true);
  assert.equal(s.ok + s.warn + s.fail, s.total);
  // ms is measured from the step's first (pending) event to its resolution.
  const md = steps.get('market-data');
  const first = EV.boot.find((e) => e.step === 'market-data'), last = EV.boot.filter((e) => e.step === 'market-data').pop();
  assert.equal(md.ms, last.t - first.t);
  assert.equal(md.label, STEP_LABELS['market-data']);
  // Halfway through the recording the same fold reports pending steps and is not ready.
  const half = new Map();
  EV.boot.slice(0, 8).forEach((e) => applyBoot(half, e));
  assert.equal(summarize(half).ready, false);
  assert.ok(summarize(half).pending > 0);
});

test('boot: duplicates, older replays, markers and malformed events are ignored', () => {
  const steps = new Map();
  const t = 1_796_000_000_000;
  assert.equal(applyBoot(steps, { step: 'global', status: 'pending', detail: 'x', t }), true);
  assert.equal(applyBoot(steps, { step: 'global', status: 'pending', detail: 'x', t: t + 5 }), false, 'duplicate');
  assert.equal(applyBoot(steps, { step: 'global', status: 'ok', detail: 'y', t: t - 10 }), false, 'older than current');
  assert.equal(applyBoot(steps, { step: 'ready', status: 'ok', t }), false, 'marker');
  assert.equal(applyBoot(steps, { step: 'global', status: 'great', t }), false, 'unknown status');
  assert.equal(applyBoot(steps, { status: 'ok', t }), false, 'no step');
  assert.equal(applyBoot(steps, { step: 'global', status: 'fail', detail: 'HTTP 429', t: t + 900 }), true);
  assert.equal(steps.get('global').ms, 900);
  assert.equal(summarize(steps).fail, 1);
  // Only renderer-local steps: not "ready" (engine telemetry is required).
  const local = new Map();
  applyBoot(local, { step: 'ui-snapshot', status: 'ok', local: true, t });
  assert.equal(summarize(local).ready, false);
});

// ------------------------------------------------------------------ layout
test('layout: split sizes normalise and drag respects minimums and keeps the total', () => {
  assert.deepEqual(normalizeSizes([2, 1, 1], 3), [0.5, 0.25, 0.25]);
  assert.deepEqual(normalizeSizes([1, -1], 2), [0.5, 0.5]);
  assert.deepEqual(normalizeSizes(null, 4), [0.25, 0.25, 0.25, 0.25]);
  const px = [300, 600, 200];
  const a = dragBoundary(px, 0, 120, [250, 380, 230]);
  assert.deepEqual(a, [420, 480, 200]);
  const b = dragBoundary(px, 0, 500, [250, 380, 230]);
  assert.deepEqual(b, [520, 380, 200], 'clamped at the right pane minimum');
  const c = dragBoundary(px, 1, -900, [250, 380, 230]);
  assert.equal(c[1], 380);
  assert.equal(c.reduce((x, y) => x + y, 0), 1100);
});

test('layout: freshness classes', () => {
  const now = 1_000_000;
  assert.equal(freshness(now - 1000, 10000, now), 'live');
  assert.equal(freshness(now - 6000, 10000, now), 'aging');
  assert.equal(freshness(now - 11000, 10000, now), 'stale');
  assert.equal(freshness(null, 10000, now), 'none');
});

// ------------------------------------------------------------------ keyboard / command line
test('keys: command line resolves symbols, venues, commands and glued shorthand against the real registry', () => {
  assert.deepEqual(parseCommand('btc', UNIVERSE), { kind: 'symbol', asset: 'BTC', key: 'hl:BTC' });
  assert.deepEqual(parseCommand('BTC CB', UNIVERSE), { kind: 'symbol', asset: 'BTC', key: 'cb:BTC-USD' });
  assert.deepEqual(parseCommand('btc kr', UNIVERSE), { kind: 'symbol', asset: 'BTC', key: 'kr:BTC/USD' });
  assert.equal(parseCommand('ETH CB', UNIVERSE).kind, 'unknown', 'ETH is not tagged on Coinbase in this registry');
  const bad = parseCommand('BTC XX', UNIVERSE);
  assert.equal(bad.kind, 'unknown'); assert.match(bad.reason, /unknown venue XX/);
  const hm = parseCommand('HM', UNIVERSE);
  assert.equal(hm.kind, 'command'); assert.equal(hm.cmd.code, 'HM');
  const ws = parseCommand('ws  Night Desk', UNIVERSE);
  assert.equal(ws.cmd.code, 'WS'); assert.equal(ws.arg, 'Night Desk');
  const g = parseCommand('GRID4', UNIVERSE);
  assert.equal(g.cmd.code, 'GRID'); assert.equal(g.arg, '4');
  const tf = parseCommand('TF15m', UNIVERSE);
  assert.equal(tf.cmd.code, 'TF'); assert.equal(tf.arg, '15m');
  assert.equal(parseCommand('WSL DEFAULT', UNIVERSE).cmd.code, 'WSL', 'longest exact code wins');
  assert.equal(parseCommand('KILL', UNIVERSE).cmd.danger, true);
  assert.equal(parseCommand('NOPE123', UNIVERSE).kind, 'unknown');
  assert.equal(parseCommand('   ', UNIVERSE).kind, 'empty');
  // kPEPE style names resolve case-insensitively to the registry spelling.
  if (UNIVERSE.some((u) => u.asset === 'kPEPE')) assert.equal(resolveAsset('KPEPE', UNIVERSE), 'kPEPE');
  // Every command has a code and a description; codes are unique.
  assert.equal(new Set(COMMANDS.map((c) => c.code)).size, COMMANDS.length);
  assert.ok(TIMEFRAMES.includes('1s') && TIMEFRAMES.includes('1M'));
});

test('keys: symbol search ranks exact, then prefix matches', () => {
  const r = searchSymbols('ETH', UNIVERSE, 5).map((u) => u.asset);
  assert.equal(r[0], 'ETH');
  assert.ok(r.slice(1).every((a) => a.toUpperCase().includes('ETH')));
  const p = searchSymbols('SO', UNIVERSE, 8).map((u) => u.asset);
  assert.ok(p.includes('SOL'));
  assert.ok(p.every((a) => a.toUpperCase().startsWith('SO') || a.toUpperCase().includes('SO')));
  assert.deepEqual(searchSymbols('', UNIVERSE), []);
});

test('keys: F-keys map to registered views (registered key first, then defaults, F8 help)', () => {
  const views = [{ id: 'terminal', key: 'F1' }, { id: 'markets', key: 'F2' }, { id: 'agents', key: 'F4' }, { id: 'custom', key: 'F3' }];
  assert.equal(viewForKey('F1', views), 'terminal');
  assert.equal(viewForKey('F3', views), 'custom');
  assert.equal(viewForKey('F5', views), null, 'portfolio not registered');
  assert.equal(viewForKey('F8', views), '__help');
  // terminal.js registered itself on import.
  assert.ok(listViews().some((v) => v.id === 'terminal' && v.key === 'F1'));
});

// ------------------------------------------------------------------ top bar
test('topbar: exchange sessions from local exchange time', () => {
  const ny = CLOCKS.find((c) => c.id === 'ny'), hk = CLOCKS.find((c) => c.id === 'hk'), utc = CLOCKS.find((c) => c.id === 'utc');
  const thu = Date.UTC(2026, 11, 3);           // Thursday 3 Dec 2026 (EST = UTC-5, HKT = UTC+8)
  assert.equal(sessionState(ny, thu + 15 * 3600e3), 'open');     // 10:00 New York
  assert.equal(sessionState(ny, thu + 21.5 * 3600e3), 'closed'); // 16:30 New York
  assert.equal(sessionState(hk, thu + 4.5 * 3600e3), 'break');   // 12:30 Hong Kong lunch
  assert.equal(sessionState(hk, thu + 2 * 3600e3), 'open');      // 10:00 Hong Kong
  assert.equal(sessionState(ny, Date.UTC(2026, 11, 5, 15)), 'closed', 'Saturday');
  assert.equal(sessionState(utc, thu), '24/7');
  assert.deepEqual(zoneParts('Asia/Tokyo', thu), { hh: '09', mm: '00', ss: '00', wd: 'Thu' });
});

test('topbar: OI-weighted aggregate funding equals an independent computation over the recorded contexts', () => {
  const agg = aggregateFunding(CTX);
  let num = 0, den = 0, n = 0;
  for (const c of Object.values(CTX)) if (Number.isFinite(c.fundingHr) && c.oiUsd > 0) { num += c.fundingHr * c.oiUsd; den += c.oiUsd; n++; }
  assert.equal(agg.n, n);
  assert.ok(Math.abs(agg.apr - (num / den) * 24 * 365 * 100) < 1e-9);
  assert.ok(Math.abs(agg.oiUsd - den) < 1e-3);
  assert.equal(aggregateFunding({}), null);
});

test('topbar: realised volatility from recorded BTC 1h candles skips the forming bar', () => {
  const bars = C1H.candles.map((c) => ({ t: c.t, c: +c.c, closed: true }));
  bars[bars.length - 1].closed = false; // the last REST candle is forming
  const v = realizedVol(bars);
  const closed = bars.slice(0, -1).slice(-25);
  const r = closed.slice(1).map((b, i) => Math.log(b.c / closed[i].c));
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  const sd = Math.sqrt(r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1));
  assert.ok(Math.abs(v - sd * Math.sqrt(365 * 24) * 100) < 1e-9);
  assert.equal(realizedVol(bars.slice(0, 5)), null, 'too few bars -> unavailable, not a number');
});

test('topbar: connectivity, agents and breadth summaries', () => {
  const fs = feedSummary(EV.feeds);
  assert.equal(fs.total, EV.feeds.filter((f) => f.kind === 'ws').length);
  assert.deepEqual(fs.venues.map((v) => v.venue).sort(), ['BUS', 'CB', 'HL', 'KR']);
  const down = feedSummary(EV.feeds.map((f) => (f.id === 'ws-kraken' ? { ...f, state: 'down' } : f)));
  assert.equal(down.live, fs.live - 1);
  assert.equal(down.venues.find((v) => v.venue === 'KR').state, 'down');
  assert.equal(agentSummary([]), null);
  assert.deepEqual(agentSummary([{ status: 'running' }, { status: 'error' }, { status: 'idle' }, { status: 'paused' }]), { total: 4, running: 1, error: 1, paused: 1, idle: 1 });
  const b = breadth(CTX);
  const liquid = Object.values(CTX).filter((c) => c.volUsd > 1e6 && Number.isFinite(c.chg24h));
  assert.equal(b.n, liquid.length);
  assert.equal(b.up + b.dn + b.flat, b.n);
  assert.equal(b.best.chg, Math.max(...liquid.map((c) => c.chg24h)));
});

// ------------------------------------------------------------------ watchlist
test('watchlist: momentum needs real history covering the window', () => {
  const mids = EV.mids.flatMap((m) => Object.entries(m)).filter(([a]) => a === 'BTC').map(([, v]) => v);
  assert.ok(mids.length >= 2, 'recorded BTC mids');
  const h = new MidHistory({ stepMs: 5000 });
  const t0 = mids[0].t;
  h.push('BTC', t0, mids[0].p);
  h.push('BTC', t0 + 60e3, mids[1].p);
  assert.equal(h.change('BTC', 5 * 60e3, t0 + 60e3).pct, null, 'only 60 s observed');
  h.push('BTC', t0 + 301e3, mids[mids.length - 1].p);
  const c = h.change('BTC', 5 * 60e3, t0 + 301e3);
  assert.ok(Math.abs(c.pct - (mids[mids.length - 1].p / mids[0].p - 1) * 100) < 1e-9);
  h.push('BTC', t0 + 302e3, 1); // within stepMs: replaces the last sample instead of adding
  assert.equal(h.m.get('BTC').length, 3);
});

test('watchlist: flags, outlier stats, AI bias and filters', () => {
  const chgs = Object.values(CTX).map((c) => c.chg24h);
  const cs = crossStats(chgs);
  assert.ok(cs && cs.n === chgs.filter(Number.isFinite).length);
  const row = { fundingApr: -120, premium: 0.004, mom: 2, chg: cs.med + 100 * cs.mad + 1 };
  assert.deepEqual(unusualFlags(row, cs, 2).map((f) => f[0]), ['F', 'B', 'M', 'Z', 'A']);
  assert.deepEqual(unusualFlags({ fundingApr: 10, premium: 0, mom: 0.1, chg: cs.med }, cs, 0), []);
  const sig = latestSignals([
    { id: 'A04', name: 'Technical Analysis', signals: [{ asset: 'BTC', dir: 'short', confidence: 0.4, t: 100 }, { asset: 'ETH', dir: 'long', confidence: 0.6, t: 200 }] },
    { id: 'A03', name: 'Quantitative Analysis', signals: [{ asset: 'BTC', dir: 'long', confidence: 0.7, t: 300 }] },
  ]);
  assert.equal(sig.BTC.dir, 'long'); assert.equal(sig.BTC.agentId, 'A03');
  assert.equal(sig.ETH.agentId, 'A04');
  const rows = UNIVERSE.map((u) => ({ asset: u.asset }));
  assert.equal(filterRows(rows, { list: 'PINNED', pins: ['BTC', 'ETH'] }).length, 2);
  assert.deepEqual(filterRows(rows, { list: 'MINE', lists: { MINE: ['SOL'] } }).map((r) => r.asset), ['SOL']);
  assert.ok(filterRows(rows, { q: 'bt' }).every((r) => r.asset.toUpperCase().includes('BT')));
});

// ------------------------------------------------------------------ intelligence
test('intel: recorded items merge newest-first, dedupe by id, and filter by kind/severity/asset/observed', () => {
  const items = EV.intel;
  assert.ok(items.length > 5);
  let list = mergeIntel([], items.slice(0, 10));
  list = mergeIntel(list, items); // overlapping batch
  assert.equal(list.length, new Set(items.map((i) => i.id)).size);
  for (let i = 1; i < list.length; i++) assert.ok(list[i - 1].t >= list[i].t);
  assert.equal(mergeIntel(list, [{ id: 'bad', t: 'x' }]).length, list.length, 'items without a timestamp are dropped');
  const news = filterIntel(list, { kinds: new Set(['news']) });
  assert.ok(news.every((i) => i.kind === 'news'));
  const ai = { id: 'ai1', t: Date.now(), kind: 'analysis', severity: 'high', assets: ['BTC'], observed: false, title: 'x', source: 'A09' };
  const l2 = mergeIntel(list, ai);
  assert.deepEqual(filterIntel(l2, { observed: 'ai' }).map((i) => i.id), ['ai1']);
  assert.ok(filterIntel(l2, { minSev: 'high' }).every((i) => i.severity === 'high'));
  assert.ok(filterIntel(l2, { asset: 'BTC' }).every((i) => i.assets.includes('BTC')));
});

// ------------------------------------------------------------------ execution panel (real paper ledger)
test('execpanel: positions, orders, trades and exposure from a real engine/paper.js ledger at recorded prices', () => {
  const memStore = { load: () => null, save() {}, writeNow() {} };
  const book = new Paper(memStore, 10000, 'lead');
  const btcPx = CTX.BTC.markPx, ethPx = CTX.ETH.markPx;
  assert.equal(book.open({ coin: 'BTC', side: 'long', margin: 1000, lev: 3, stopPct: 3, tpPct: 6 }, btcPx).ok, true);
  assert.equal(book.open({ coin: 'ETH', side: 'short', margin: 500, lev: 2, stopPct: 4, tpPct: 8 }, ethPx).ok, true);
  book.close('ETH', ethPx * 0.99, 'manual');
  const view = book.view({ BTC: btcPx, ETH: ethPx });
  const live = { BTC: { p: btcPx * 1.01, t: Date.now() } };
  const pos = normPositions(view, live);
  assert.equal(pos.length, 1);
  const p = pos[0];
  assert.equal(p.asset, 'BTC'); assert.equal(p.lead, true);
  const raw = view.positions[0];
  assert.ok(Math.abs(p.upnl - (btcPx * 1.01 - raw.entry) * raw.size) < 1e-6, 'UPNL at the live mark with the ledger formula');
  assert.ok(Math.abs(p.upnlPct - (p.upnl / raw.margin) * 100) < 1e-9);
  // Without a live mid the engine's own values are used.
  const pos2 = normPositions(view, {});
  assert.ok(Math.abs(pos2[0].upnl - raw.upnl) < 1e-9);
  const trades = normTrades(view);
  assert.equal(trades.length, 1);
  assert.equal(trades[0].asset, 'ETH');
  assert.ok(trades[0].pnl > 0, 'short closed 1% lower');
  assert.ok(trades[0].fees > 0);
  const ex = exposure(pos, [{ asset: 'SOL', side: 'short', notional: 250 }], view.equity);
  assert.equal(ex.total.long, p.notional);
  assert.equal(ex.total.wShort, 250);
  assert.ok(Math.abs(ex.total.pctEq - (p.notional / view.equity) * 100) < 1e-9);
  // Multi-book portfolios: only the lead desk's rows are closable from the panel.
  const multi = { books: [{ id: 'lead', lead: true, ...view }, { id: 'sbx-1', positions: [{ ...raw, coin: 'SOL' }] }] };
  const mp = normPositions(multi, {});
  assert.deepEqual(mp.map((r) => [r.asset, r.lead]), [['BTC', true], ['SOL', false]]);
  assert.equal(books(null).length, 0);
  assert.equal(normOrders(null, [{ coin: 'BTC', side: 'long', limit: 1, t: 1 }])[0].type, 'limit');
});

// ------------------------------------------------------------------ terminal / viz
test('terminal: market keys map to assets; grid layouts are defined', () => {
  assert.equal(assetOfKey('hl:BTC'), 'BTC');
  assert.equal(assetOfKey('hl:kPEPE'), 'kPEPE');
  assert.equal(assetOfKey('cb:ETH-USD'), 'ETH');
  assert.equal(assetOfKey('kr:SOL/USD'), 'SOL');
  assert.equal(assetOfKey('bus:BTCUSDT'), 'BTC');
  assert.equal(assetOfKey('xx:BTC'), null);
  assert.deepEqual(GRID_ORDER.map((id) => GRIDS[id].n), [1, 2, 2, 3, 4, 3]);
  assert.equal(GRIDS.N.norm, true);
  assert.deepEqual([...GRID_ORDER].sort(), Object.keys(GRIDS).sort());
});

test('viz: deterministic layout PRNG; status colours never show green without a successful task', () => {
  const a = rng('x'), b = rng('x');
  for (let i = 0; i < 5; i++) assert.equal(a(), b());
  assert.notEqual(statusColor('idle', undefined), statusColor('idle', true));
  assert.equal(statusColor('idle', undefined), statusColor('disabled'));
  assert.notEqual(statusColor('error'), statusColor('idle', true));
});

// ------------------------------------------------------------------ real engine output (recorded)
// f1-engine-capture.json was recorded from the real engine modules on live data through
// test/harness/shell-data.js: MarketHub boot events and ctx pushes, RiskEngine.view(), AgentRegistry.list().
const CAP = require('./fixtures/f1-engine-capture.json');
const MEME = require('./fixtures/intel-cg-sector-meme.json').body; // CoinGecko /coins/markets?category=meme-token

test('app: ctx pushes from the hub are deltas and merge into one full map', () => {
  const [first, ...later] = CAP.ctxDeltas;
  assert.ok(later.length >= 1 && later.every((d) => Object.keys(d).length < Object.keys(first).length), 'recorded pushes after the first carry only changed coins');
  const all = mergeCtx({}, first);
  const n = Object.keys(all).length;
  for (const d of later) mergeCtx(all, d);
  assert.equal(Object.keys(all).length, n, 'a delta never drops coins');
  const lastDelta = later[later.length - 1];
  for (const [coin, c] of Object.entries(lastDelta)) assert.equal(all[coin], c, 'newest values win');
  assert.equal(mergeCtx(all, null), all);
});

test('boot: the real MarketHub boot sequence resolves every step; local steps never make the screen ready alone', () => {
  const steps = new Map();
  for (const ev of CAP.hubBoot) applyBoot(steps, ev);
  const s = summarize(steps);
  assert.equal(s.pending, 0);
  assert.ok(s.total >= 7, 'market-data, 4 venue sockets, global, history');
  for (const id of ['market-data', 'ws-hyperliquid', 'ws-coinbase', 'ws-kraken', 'ws-binanceus', 'global', 'history']) assert.ok(steps.has(id), id);
  for (const st of steps.values()) assert.notEqual(st.label, st.step, `step ${st.step} has a human label`);
  const local = new Map();
  applyBoot(local, { step: 'ui-snapshot', status: 'ok', detail: 'x', local: true, t: 1 });
  assert.equal(summarize(local).ready, false, 'renderer-only steps are not engine telemetry');
});

test('execpanel: risk rows from the real RiskEngine.view() summary and from full check lists', () => {
  assert.ok(CAP.risk.heartbeat && CAP.risk.heartbeat.lastPass > 0, 'recorded view has a heartbeat');
  assert.deepEqual(riskRows({ lastChecks: null }), []);
  assert.equal(CAP.risk.lastChecks, null, 'a fresh engine has evaluated no intent');
  assert.deepEqual(riskRows(CAP.risk), [], 'nothing is shown that was not evaluated');
  const rej = riskRows({ lastChecks: { t: 1, intentId: 'i1', approved: false, reasons: ['data freshness: BTC price 14 s old > 10 s', 'min reward:risk 1.2 < 1.5'] } });
  assert.equal(rej.length, 2);
  assert.ok(rej.every((x) => x.pass === false));
  assert.equal(rej[0].name, 'data freshness');
  const ok = riskRows({ lastChecks: { t: 1, intentId: 'i2', approved: true, reasons: [] } });
  assert.equal(ok.length, 1); assert.equal(ok[0].pass, true);
  const full = riskRows({ lastChecks: { checks: [{ name: 'leverage cap', pass: true, value: 3, limit: 5 }] } });
  assert.equal(full[0].name, 'leverage cap');
});

test('topbar: agent summary and feed summary from the real registry and hub output', () => {
  const ag = agentSummary(CAP.agents);
  assert.equal(ag.total, 9);
  assert.equal(ag.running + ag.idle + ag.error + ag.paused, 9);
  const fs = feedSummary(CAP.feeds);
  assert.equal(fs.total, 4, 'HL, Coinbase, Kraken, Binance.US sockets');
  assert.deepEqual(fs.venues.map((v) => v.venue).sort(), ['BUS', 'CB', 'HL', 'KR']);
});

test('viz: squarify fills the rectangle with areas proportional to the values', () => {
  // The worked example from Bruls et al.: values 6,6,4,3,2,2,1 in a 6 x 4 rectangle.
  const r = squarify([6, 6, 4, 3, 2, 2, 1].map((v, i) => ({ v, i })), 0, 0, 6, 4);
  assert.equal(r.length, 7);
  const area = r.reduce((a, t) => a + t.w * t.h, 0);
  assert.ok(Math.abs(area - 24) < 1e-9);
  for (const t of r) {
    assert.ok(Math.abs(t.w * t.h - t.v) < 1e-9, 'area equals value at scale 1');
    assert.ok(t.x >= -1e-9 && t.y >= -1e-9 && t.x + t.w <= 6 + 1e-9 && t.y + t.h <= 4 + 1e-9, 'inside the rectangle');
  }
  // Non-overlapping.
  for (let i = 0; i < r.length; i++) for (let j = i + 1; j < r.length; j++) {
    const a = r[i], b = r[j];
    const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    assert.ok(ox <= 1e-9 || oy <= 1e-9, `tiles ${i} and ${j} overlap`);
  }
  assert.deepEqual(squarify([{ v: 0 }, { v: -1 }, { v: NaN }], 0, 0, 10, 10), []);
  assert.equal(heatColor(null), heatColor(NaN));
  assert.notEqual(heatColor(0.5), heatColor(-0.5));
});

test('terminal: market monitor rows, sector groups and NORM groups from recorded contexts and real CoinGecko categories', () => {
  const memeIds = new Set(MEME.map((c) => String(c.symbol).toUpperCase()));
  // Tag the recorded HL universe with the real meme-token membership (as the hub's cg.categories would).
  const uni = UNIVERSE.map((u) => ({ ...u, cg: memeIds.has(u.asset.replace(/^k(?=[A-Z])/, '')) ? { id: u.asset.toLowerCase(), categories: ['meme-token'] } : { id: u.asset.toLowerCase(), categories: [] } }));
  const rows = monitorRows(CTX, {}, uni, MC.capturedAt);
  assert.equal(rows.length, Object.keys(CTX).length);
  const b = rows.find((r) => r.asset === 'BTC');
  assert.ok(Math.abs(b.chg - CTX.BTC.chg24h) < 1e-9 || Math.abs(b.chg - ((CTX.BTC.midPx ?? CTX.BTC.markPx) / CTX.BTC.prevDayPx - 1) * 100) < 1e-9);
  assert.equal(b.vol, CTX.BTC.volUsd);
  const mg = mapGroups(rows, 'vol', 60);
  assert.equal(mg.total, Math.min(60, rows.filter((r) => r.vol > 0).length));
  assert.ok(mg.groups.some((g) => g.key === 'MEME'), 'meme coins grouped');
  assert.ok(mg.groups.some((g) => g.key === 'UNCLASSIFIED'));
  const doge = mg.groups.find((g) => g.key === 'MEME').items.find((i) => i.id === 'DOGE');
  if (doge) assert.equal(doge.v, CTX.DOGE.volUsd);
  // Group change is volume-weighted over its own tiles.
  const g = mg.groups.find((x) => x.key === 'MEME');
  const w = g.items.filter((i) => Number.isFinite(i.chg)).reduce((a, i) => a + i.v, 0);
  assert.ok(Math.abs(g.chg - g.items.filter((i) => Number.isFinite(i.chg)).reduce((a, i) => a + i.v * i.chg, 0) / w) < 1e-9);
  assert.ok(mg.range >= 2 && mg.range <= 15);
  // Without any category tags the map is one honest, ungrouped set.
  const flat = mapGroups(monitorRows(CTX, {}, UNIVERSE, MC.capturedAt), 'oi');
  assert.equal(flat.flat, true); assert.equal(flat.groups.length, 1);
  assert.equal(sectorOf(['layer-1', 'meme-token']), 'MEME', 'most specific category first');
  assert.equal(sectorOf([]), 'UNCLASSIFIED');
  // NORM groups: majors, then the three most traded others, then three big movers; no duplicates.
  const ng = normGroups(CTX, MC.capturedAt);
  assert.deepEqual(ng[0].assets, ['BTC', 'ETH', 'SOL']);
  const others = Object.entries(CTX).filter(([a]) => !['BTC', 'ETH', 'SOL'].includes(a)).sort((x, y) => y[1].volUsd - x[1].volUsd).slice(0, 3).map(([a]) => a);
  assert.deepEqual(ng[1].assets, others);
  const all = ng.flatMap((x) => x.assets);
  assert.equal(new Set(all).size, all.length);
  for (const x of ng) { assert.equal(x.state.type, 'line'); assert.equal(x.state.key, `hl:${x.assets[0]}`); assert.deepEqual(x.state.compares, x.assets.slice(1).map((a) => `hl:${a}`)); }
});

// ------------------------------------------------------------------ review fixes (round 2)
test('actions: refusals returned by the real RiskEngine and ExecutionEngine are recognised, never reported as success', async () => {
  const fs = require('fs'), os = require('os'), path = require('path');
  const { Store } = require('../engine/store.js'); const { Audit } = require('../engine/audit.js'); const { Control } = require('../engine/control.js');
  const { RiskEngine, RISK_DEFAULTS } = require('../engine/risk.js'); const { ExecutionEngine } = require('../engine/execution.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'f1-actions-'));
  try {
    const store = new Store(dir, null), audit = new Audit(dir, {}), control = new Control({ store, audit });
    const lead = new Paper(store, 10000, 'lead');
    const risk = new RiskEngine({ control, audit, getSettings: () => RISK_DEFAULTS, getMarket: () => ({ mids: {}, ctx: {}, feeds: [] }), getBooks: () => ({ lead }) });
    const kill = risk.kill('manual: test', 'user');
    assert.equal(actionOutcome(kill).ok, true);
    // Re-arm with the circuit open: RiskEngine.reset returns { ok: false, reason } without throwing.
    const reset = risk.reset('user', { lead: 10000 });
    const o = actionOutcome(reset);
    assert.equal(o.ok, false);
    assert.match(o.reason, /circuit is open/);
    assert.equal(control.killState, 'tripped', 'the switch really stayed tripped');
    // Close / flatten with one stale price: refused close, partial flatten listed per asset.
    const now = Date.now();
    lead.open({ coin: 'BTC', side: 'long', margin: 500, lev: 2, stopPct: 3, tpPct: 6 }, CTX.BTC.markPx);
    lead.open({ coin: 'ETH', side: 'short', margin: 500, lev: 2, stopPct: 3, tpPct: 6 }, CTX.ETH.markPx);
    const mids = { BTC: { p: CTX.BTC.markPx, t: now - 20000 }, ETH: { p: CTX.ETH.markPx, t: now - 500 } };
    const ex = new ExecutionEngine({ risk, audit, getMids: () => mids, books: { lead }, now: () => Date.now() });
    const portfolio = { books: [{ id: 'lead', lead: true, ...lead.view({ BTC: CTX.BTC.markPx, ETH: CTX.ETH.markPx }) }] };
    assert.deepEqual(flattenScope(portfolio, {}), { n: 2, books: [{ id: 'lead', n: 2 }] }, 'the FLAT dialog counts the { books } format');
    const close = ex.closePosition('lead', 'BTC');
    assert.equal(actionOutcome(close).ok, false);
    assert.match(actionOutcome(close).reason, /stale price/);
    const flat = ex.flattenAll('test', 'user');
    const rep = flattenReport(flat);
    assert.equal(rep.ok, false);
    assert.match(rep.text, /INCOMPLETE \(1 closed, 0 orders cancelled\): 1 not closed: BTC \(lead\): price for BTC is \d+ s old/);
    assert.deepEqual(flattenReport({ ok: true, cancelled: 2, closed: ['ETH (lead)'], failed: [] }), { ok: true, text: 'Flatten complete: 1 closed, 2 orders cancelled' });
    // The legacy main.js position:close handler returns false on failure.
    assert.equal(actionOutcome(false).ok, false);
    assert.equal(actionOutcome(true).ok, true);
    assert.equal(actionOutcome({ ok: true, state: 'armed', note: 'already armed' }).ok, true);
    try { store.flushAll?.(); } catch { /* temp */ }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('execpanel: a live mark keeps its time; old or flagged mids show the position (and UPNL) as stale', () => {
  const memStore = { load: () => null, save() {}, writeNow() {} };
  const book = new Paper(memStore, 10000, 'lead');
  book.open({ coin: 'BTC', side: 'long', margin: 1000, lev: 3, stopPct: 3, tpPct: 6 }, CTX.BTC.markPx);
  const pf = { books: [{ id: 'lead', lead: true, ...book.view({ BTC: CTX.BTC.markPx }) }] };
  const now = Date.now();
  const old = normPositions(pf, { BTC: { p: CTX.BTC.markPx * 1.01, t: now - 600000 } }, now)[0];
  assert.equal(old.markT, now - 600000);
  assert.equal(old.markSrc, 'live');
  assert.equal(old.markStale, true);
  const fresh = normPositions(pf, { BTC: { p: CTX.BTC.markPx * 1.01, t: now - 1000 } }, now)[0];
  assert.equal(fresh.markStale, false);
  assert.equal(normPositions(pf, { BTC: { p: CTX.BTC.markPx, t: now - 1000, stale: true } }, now)[0].markStale, true, 'hub stale flag');
  const ledger = normPositions(pf, {}, now)[0];
  assert.equal(ledger.markSrc, 'ledger'); assert.equal(ledger.markT, null); assert.equal(ledger.markStale, false);
});

test('watchlist: 5m momentum is null when the stream stopped or the window start falls in a gap', () => {
  const h = new MidHistory({ stepMs: 5000 });
  const t0 = 1_700_000_000_000;
  for (let t = t0; t <= t0 + 6 * 60e3; t += 5000) h.push('X', t, 100);
  h.push('X', t0 + 6 * 60e3 + 5000, 102);
  const last = t0 + 6 * 60e3 + 5000;
  assert.ok(Math.abs(h.change('X', 5 * 60e3, last).pct - 2) < 1e-9, 'continuous stream: real 5m change');
  const later = h.change('X', 5 * 60e3, last + 14 * 60e3);
  assert.equal(later.pct, null); assert.equal(later.reason, 'stale');
  // Samples until -15 min, then the stream resumes: the base would be 10 minutes off target.
  const g = new MidHistory({ stepMs: 5000 });
  const T = t0 + 3600e3;
  for (let t = T - 19 * 60e3; t <= T - 15 * 60e3; t += 5000) g.push('Y', t, 100);
  g.push('Y', T, 101.6);
  const gap = g.change('Y', 5 * 60e3, T);
  assert.equal(gap.pct, null); assert.equal(gap.reason, 'gap');
  assert.ok(gap.gapMs >= 9 * 60e3);
  // Flags are not raised from stale inputs.
  assert.deepEqual(unusualFlags({ fundingApr: -120, premium: 0.004, mom: null, chg: 50, cStale: true }, null, 0), []);
});

test('keys: TF 1M is the month and 1m the minute; FLAT counts every book', () => {
  assert.equal(parseTimeframe('1M'), '1M');
  assert.equal(parseTimeframe('1m'), '1m');
  assert.equal(parseTimeframe('1H'), '1h');
  assert.equal(parseTimeframe('2h'), null);
  const p = parseCommand('TF1M', UNIVERSE);
  assert.equal(p.kind, 'command'); assert.equal(parseTimeframe(p.arg), '1M');
  const sc = flattenScope({ books: [{ id: 'lead', lead: true, positions: [{ coin: 'BTC', side: 'long', size: 1 }, { coin: 'ETH', side: 'short', size: 1 }] }, { id: 'sbx-1', positions: [{ coin: 'SOL', side: 'long', size: 1 }] }] });
  assert.deepEqual(sc, { n: 3, books: [{ id: 'lead', n: 2 }, { id: 'sbx-1', n: 1 }] });
  assert.deepEqual(flattenScope(null), { n: 0, books: [] });
});

test('layout: saving a workspace merges into the stored one; unmounted panels keep their state', () => {
  const stored = { splits: { 'term-h': [0.2, 0.6, 0.2], 'term-v': [0.7, 0.3] }, collapsed: { intel: true }, maximized: 'chart', view: 'terminal',
    extra: { charts: { layout: '4' }, monitor: { mode: 'map', sizeBy: 'vol' }, watchlist: { active: 'MINE' } } };
  // Only the MARKETS view is mounted: its own split and provider, nothing from the terminal.
  const live = { splits: { 'mk-h': [0.5, 0.5] }, collapsed: { 'mk-scan': false }, extra: { markets: { tab: 'fund' } }, maximized: null, view: 'markets', savedAt: 1, panelIds: ['mk-scan'] };
  const ws = mergeCapture(stored, live);
  assert.deepEqual(ws.splits, { 'term-h': [0.2, 0.6, 0.2], 'term-v': [0.7, 0.3], 'mk-h': [0.5, 0.5] });
  assert.deepEqual(ws.extra.charts, { layout: '4' }); assert.deepEqual(ws.extra.monitor, { mode: 'map', sizeBy: 'vol' });
  assert.deepEqual(ws.extra.markets, { tab: 'fund' });
  assert.equal(ws.collapsed.intel, true); assert.equal(ws.maximized, 'chart'); assert.equal(ws.view, 'markets');
  // A mounted panel that was restored and then un-maximized / expanded is recorded as such.
  const ws2 = mergeCapture(stored, { ...live, collapsed: { intel: false }, panelIds: ['intel', 'chart'], extra: { charts: { layout: '1' } } });
  assert.equal(ws2.collapsed.intel, undefined); assert.equal(ws2.maximized, null); assert.deepEqual(ws2.extra.charts, { layout: '1' });
  assert.deepEqual(mergeCapture(null, live).splits, { 'mk-h': [0.5, 0.5] });
});

test('terminal: staleness is derived from the age of merged ctx/mids, NORM groups never substitute symbols, saved panes keep only preferences', () => {
  const T = MC.capturedAt;
  // The merged map keeps the hub's push-time stale=false; age decides.
  assert.equal(ctxStale(CTX.BTC, T + 10e3), false);
  assert.equal(ctxStale({ ...CTX.BTC, stale: false }, T + 61e3), true);
  assert.equal(midStale({ p: 1, t: T }, T + 31e3), true);
  assert.equal(midStale({ p: 1, t: T, stale: true }, T), true);
  const rowsOld = monitorRows(CTX, { BTC: { p: CTX.BTC.markPx, t: T } }, UNIVERSE, T + 5 * 60e3);
  assert.ok(rowsOld.every((r) => r.stale), 'every row stale five minutes after the last push');
  const mg = mapGroups(rowsOld, 'vol');
  assert.ok(mg.groups.every((g) => g.items.every((i) => i.chg == null)), 'stale tiles are not coloured');
  assert.ok(monitorRows(CTX, {}, UNIVERSE, T + 1000).every((r) => !r.stale));
  // No fresh contexts: data-driven groups are unavailable, never HYPE / DOGE stand-ins.
  for (const ng of [normGroups({}, T), normGroups(CTX, T + 5 * 60e3)]) {
    assert.deepEqual(ng[0].assets, ['BTC', 'ETH', 'SOL']);
    assert.deepEqual(ng[1].assets, []); assert.equal(ng[1].state, null); assert.match(ng[1].unavailable, /no fresh Hyperliquid asset contexts/);
    assert.deepEqual(ng[2].assets, []); assert.equal(ng[2].state, null);
  }
  const ng = normGroups(CTX, T);
  assert.equal(ng[2].asOf, T);
  // A saved pane from an earlier session contributes its display preferences, never its symbols.
  const saved = { key: 'hl:OLDCOIN', compares: ['hl:OLD2'], tf: '1h', type: 'candles', log: true, indicators: [{ type: 'ema', params: { period: 20 } }] };
  const st = normPaneState(ng[2], saved);
  assert.equal(st.key, ng[2].state.key); assert.deepEqual(st.compares, ng[2].state.compares);
  assert.equal(st.tf, '1h'); assert.equal(st.type, 'candles'); assert.equal(st.log, true); assert.equal(st.indicators.length, 1);
  assert.equal(normPaneState(normGroups({}, T)[1], saved), null);
});

test('topbar: connectivity from the startup snapshot alone ages, then goes stale without pushes', () => {
  const m = 1_000_000;
  assert.equal(pushFreshness(0, m, 5000, m + 1000), 'aging');
  assert.equal(pushFreshness(0, m, 5000, m + 6000), 'stale');
  assert.equal(pushFreshness(m + 5000, m, 5000, m + 6000), null);
  assert.equal(pushFreshness(m + 5000, m, 5000, m + 11000), 'stale');
});

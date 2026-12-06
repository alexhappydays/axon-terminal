'use strict';
// Regression tests for the "ui" audit findings, engine and shell side
// (AG-03, AG-04, AG-08, AG-09, UPG-1, UI-3, UI-4, REL-1, RV-1, RV-6, DATA-STALE-WINDOW).
// No network, no real key; every data folder is a temp folder. The renderer side of the same
// findings is in ui-fixes-ui.test.mjs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const H = require('./agents-impl-helpers.test.js');
const RH = require('./risk-helpers.test.js');
const { AgentRegistry } = require('../engine/agents/registry');
const perf = require('../engine/perf');
const { perfQuery, ledgerOnlyCloses, createHandlers } = require('../engine/ipc');

const DAY = 864e5, HOUR = 36e5, MIN = 6e4;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('condition not reached'); await sleep(10); } };

// ------------------------------------------------------------------ AG-03
test('AG-03: a signal for an asset outside the agent\'s allowed assets is not published, and the agent says so', () => {
  const logs = [];
  const reg = new AgentRegistry({ throttleMs: 0, log: (level, msg, key) => logs.push({ level, msg, key }) });
  reg.define({ id: 'A04', key: 'technical', name: 'Technical Analysis' });
  const seen = [];
  reg.on('signal', (s) => seen.push(s.asset));
  reg.setPermissions('technical', { assets: ['BTC'] });
  const ok = reg.signal('technical', { asset: 'BTC', dir: 'long', confidence: 0.6, evidence: ['x'] });
  assert.equal(ok.asset, 'BTC');
  assert.ok(!ok.blocked);
  for (let i = 0; i < 3; i++) {
    const no = reg.signal('technical', { asset: 'ETH', dir: 'long', confidence: 0.9, evidence: ['x'] });
    assert.equal(no.blocked, true);
    assert.match(no.reason, /signal for ETH not published: outside this agent's allowed assets \(BTC\)/);
  }
  const v = reg.get('technical');
  assert.deepEqual(v.signals.map((s) => s.asset), ['BTC'], 'the blocked signal is not stored');
  assert.deepEqual(seen, ['BTC'], 'and never reaches the orchestrator');
  assert.equal(v.blocked.signals, 3, 'every blocked signal is counted');
  assert.equal(v.blocked.last.what, 'ETH');
  assert.equal(logs.filter((l) => /not published/.test(l.msg)).length, 1, 'logged once per asset, not on every cycle');
});

test('AG-03: intentBlock names the agent, the asset or the strategy, and ignores ids that are not agents', () => {
  const reg = new AgentRegistry({ throttleMs: 0 });
  reg.define({ id: 'A09', key: 'orchestrator', name: 'Orchestrator' });
  reg.define({ id: 'A06', key: 'risk', name: 'Risk' });
  reg.setPermissions('orchestrator', { assets: ['BTC'], strategies: ['lead'] });
  assert.equal(reg.intentBlock({ agentIds: ['A09', 'A06'], asset: 'BTC', strategyId: 'lead' }), null);
  assert.match(reg.intentBlock({ agentIds: ['A09', 'A06'], asset: 'ETH', strategyId: 'lead' }), /^agent permissions: A09 Orchestrator is not allowed to act on ETH \(allowed assets: BTC\)/);
  assert.match(reg.intentBlock({ agentIds: ['orchestrator'], asset: 'BTC', strategyId: 'momentum' }), /^agent permissions: A09 Orchestrator is not allowed to trade strategy momentum \(allowed strategies: lead\)/);
  assert.equal(reg.intentBlock({ agentIds: ['USER'], asset: 'ETH', strategyId: 'momentum' }), null, 'a manual order carries no agent permissions');
  assert.equal(reg.intentBlock({ asset: 'ETH' }), null);
  assert.equal(reg.get('orchestrator').blocked.intents, 2);
});

test('AG-03: the execution engine refuses an agent order the permissions do not allow, before risk and before any fill; manual orders are not affected', async () => {
  const d = RH.makeDesk();
  const reg = new AgentRegistry({ throttleMs: 0 });
  reg.define({ id: 'A09', key: 'orchestrator', name: 'Orchestrator' });
  reg.setPermissions('orchestrator', { assets: ['ETH'] });
  d.exec.permit = (intent) => reg.intentBlock(intent);
  const r = await d.exec.submit(RH.intentFor(d, 'BTC', 'long'));
  assert.equal(r.ok, false);
  assert.match(r.reason, /agent permissions: A09 Orchestrator is not allowed to act on BTC/);
  assert.equal(Object.keys(d.books.lead.s.positions).length, 0, 'no position was opened');
  // An allowed asset passes the permission gate (whatever risk then decides, the reason is not a permission).
  const ok = await d.exec.submit(RH.intentFor(d, 'ETH', 'long'));
  assert.ok(ok.ok || !/agent permissions/.test(ok.reason || ''), ok.reason);
  // A manual order is the user's own and is never blocked by an agent's permissions.
  const man = await d.exec.submit(RH.intentFor(d, 'BTC', 'long', { agentIds: ['USER'] }), { manual: true });
  assert.ok(man.ok || !/agent permissions/.test(man.reason || ''), man.reason);
  // A permission check that throws refuses the order instead of letting it through.
  d.exec.permit = () => { throw new Error('boom'); };
  const bad = await d.exec.submit(RH.intentFor(d, 'SOL', 'long'));
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /agent permissions could not be checked .*order refused/);
});

test('AG-03: A04 does no analysis on assets it is not allowed to act on, and reports how many it excluded', async () => {
  const a04 = require('../engine/agents/a04-technical');
  const clock = { t: H.AG_NOW };
  const hub = H.fixtureHub({ candles: H.AG.coins, now: () => clock.t, mids: () => ({}), ctxOf: (c) => ({ chg24h: 1, fundingApr: 8, volUsd: { BTC: 3e9, ETH: 2e9, kPEPE: 1e8 }[c], oiUsd: 5e8, t: clock.t, stale: false }) });
  const c = H.makeCtx({ hub, now: () => clock.t, settings: {} });
  const A4 = a04.create(c.ctx);
  c.registry.define(A4.def);
  c.registry.setPermissions('technical', { assets: ['BTC'] });
  const r = await c.registry.runNow('technical');
  assert.equal(r.ok, true, r.error);
  assert.match(r.value, /^1\/1 coins analysed \(\d+ excluded by this agent's asset permissions\)/);
  assert.ok(A4.hypotheses().every((h) => h.asset === 'BTC'), 'hypotheses only for the allowed asset');
  assert.ok(c.registry.get('technical').signals.every((s) => s.asset === 'BTC'));
});

// ------------------------------------------------------------------ AG-04
test('AG-04: the answer to a question carries what the call cost, for the Ask panel', async (t) => {
  const mods = { market: require('../engine/agents/a01-market'), risk: require('../engine/agents/a06-risk'), execution: require('../engine/agents/a07-execution'), research: require('../engine/agents/a08-research'), orchestrator: require('../engine/agents/a09-orchestrator') };
  const L = H.makeLLM(() => H.message('BTC is flat; no positions.', {}));
  const s = H.makeDeskCtx({ llm: L.llm });
  s.desk.tick();
  const A9 = mods.orchestrator.create(s.ctx);
  for (const k of ['market', 'risk', 'execution', 'research']) s.registry.define(mods[k].create(s.ctx).def);
  s.registry.define(A9.def);
  t.after(() => A9.stop());
  const r = await A9.ask('What are we holding?');
  assert.equal(r.ok, true, r.reason);
  assert.equal(r.text, 'BTC is flat; no positions.');
  assert.ok(Object.prototype.hasOwnProperty.call(r, 'usd'), 'the reply states the cost of the call');
  assert.ok(r.usd === null || (Number.isFinite(r.usd) && r.usd >= 0));
});

// ------------------------------------------------------------------ AG-08
test('AG-08: the whale-positioning score depends on how many positions back it, is capped, and is described as a score', () => {
  const { whaleConfidence } = require('../engine/agents/a05-onchain');
  assert.equal(whaleConfidence(1, 1), 0.33, 'one wallet all on one side is weak evidence, not 0.60');
  assert.equal(whaleConfidence(1, 10), 0.6);
  assert.equal(whaleConfidence(1, 50), 0.6, 'capped');
  assert.ok(whaleConfidence(1, 2) < whaleConfidence(1, 6));
  assert.equal(whaleConfidence(-1, 10), whaleConfidence(1, 10), 'the direction does not change the score');
  const src = fs.readFileSync(path.join(__dirname, '..', 'engine', 'agents', 'a05-onchain.js'), 'utf8');
  assert.match(src, /it is not a probability/);
});

// ------------------------------------------------------------------ AG-09 + AG-03 + RV-1 through the real engine
async function bootEngine(t) {
  const { MarketHub } = require('../engine/market/hub');
  const { Engine } = require('../engine/engine');
  const origStart = MarketHub.prototype.start;
  let releaseHub = () => {};
  MarketHub.prototype.start = function () { return new Promise((r) => { releaseHub = r; }); };   // no network: boot stops at the hub
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-uifix-eng-'));
  const engine = new Engine({ dataDir: dir, env: { AXON_TEST: '1' }, options: { research: { autoSchedule: false, startDelayMs: 0 } } });
  let started = null;
  t.after(async () => { try { await engine.stop(); } finally { releaseHub({}); if (started) await started; MarketHub.prototype.start = origStart; fs.rmSync(dir, { recursive: true, force: true }); } });
  started = engine.start();
  await until(() => engine.registry && engine.registry.get('orchestrator') && engine.registry.get('news') && engine.agentMods && engine.agentMods.research && engine.exec);
  return engine;
}

test('AG-09: the cycle settings re-schedule A09 and A02 at once, a frequency set on the agent is written back to Settings; AG-03 and RV-1 are wired in the engine', async (t) => {
  const engine = await bootEngine(t);
  const Hh = createHandlers(engine);
  const freq = (k) => engine.registry.get(k).freqMs;
  // At start the setting and the running schedule agree.
  assert.equal(freq('orchestrator'), engine.settings.brainEveryMin * MIN);
  assert.equal(freq('news'), engine.settings.newsEveryMin * MIN);
  // Settings -> agent: in effect now, not after a restart.
  engine.setSettings({ brainEveryMin: 30, newsEveryMin: 90 });
  assert.equal(freq('orchestrator'), 30 * MIN);
  assert.equal(freq('news'), 90 * MIN, 'a news cycle above 60 min is honoured');
  // Agent -> Settings: the Settings screen shows the cadence that is really running.
  await Hh['agent:control']({ key: 'news', action: 'setFreq', value: 10 * MIN });
  assert.equal(freq('news'), 10 * MIN);
  assert.equal(engine.settings.newsEveryMin, 10);
  assert.equal(engine.publicSettings().newsEveryMin, 10);
  engine.store.flushAll();
  assert.equal(engine.store.load('settings', {}).newsEveryMin, 10, 'persisted');
  assert.equal(engine.settings.brainEveryMin, 30, 'the other cycle is untouched');

  // AG-03: the execution engine asks the registry before every agent order.
  assert.equal(typeof engine.exec.permit, 'function');
  engine.registry.setPermissions('orchestrator', { assets: ['BTC'] });
  assert.match(engine.exec.permit({ agentIds: ['A09'], asset: 'ETH', strategyId: 'lead' }), /agent permissions: A09 .* is not allowed to act on ETH/);
  assert.equal(engine.exec.permit({ agentIds: ['A09'], asset: 'BTC', strategyId: 'lead' }), null);
  const refused = await engine.exec.submit({ id: 'T-uifix-1', t: Date.now(), env: 'paper', strategyId: 'lead', agentIds: ['A09'], asset: 'ETH', side: 'long', entry: { type: 'market', price: null }, stop: 1, targets: [3], lev: 2, confidence: 0.8, rationale: 'test', evidence: ['x'], horizonH: 8 });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /agent permissions/);
  engine.registry.setPermissions('orchestrator', { assets: 'all' });

  // RV-1: approving a proposal whose action this build cannot apply is stored as "recorded only".
  const p = engine.research.propose({ kind: 'signal-evidence', target: 'whale-bias', summary: 'The recorded whale-bias signal predicted 4h moves.', evidence: ['x'], action: { type: 'review-signal-weight', key: 'whale-bias' } });
  const out = await Hh['proposal:decide']({ id: p.id, approve: true });
  assert.equal(out.applied.applied, false, 'nothing was changed automatically');
  const stored = engine.research.proposals().find((x) => x.id === p.id);
  assert.equal(stored.status, 'approved');
  assert.ok(stored.applied, 'the outcome is stored on the proposal, so the Agents view can show it after a restart');
  assert.equal(stored.applied.applied, false);
  assert.equal(stored.applied.note, out.applied.note);
});

test('AG-09: A02 accepts the same 2-120 minute range Settings does', () => {
  const a02 = require('../engine/agents/a02-news');
  const f = (v) => a02.create({ settings: () => ({ newsEveryMin: v }) }).def.freqMs;
  assert.equal(f(90), 90 * MIN, 'above 60 min no longer falls back to a default');
  assert.equal(f(120), 120 * MIN);
  assert.equal(f(2), 2 * MIN);
  assert.equal(f(1), 5 * MIN, 'out of range falls back to the Settings default (5)');
  assert.equal(f(undefined), 5 * MIN);
});

// ------------------------------------------------------------------ UPG-1
const legacyTrade = (i, o = {}) => ({ id: `P${i}`, coin: i % 2 ? 'ETH' : 'BTC', side: 'long', entry: 100, exit: 101, size: 1, notional: 100, lev: 2, pnl: i % 3 ? 4 : -3, pnlPct: i % 3 ? 4 : -3, reason: 'target', openedAt: 1e12 + i * HOUR, closedAt: 1e12 + i * HOUR + 30 * MIN, feeIn: 0.05, ...o });
function fakeDesk(trades, journal) {
  const curve = [{ t: 1e12 - HOUR, v: 10000 }, { t: 1e12 + 20 * HOUR, v: 10030 }];
  const book = { s: { positions: {}, curve, trades }, equity: () => 10030, curveInfo: () => ({ points: curve.length }) };
  return { books: { lead: book }, hub: { numericMids: () => ({}) }, audit: { tail: () => journal }, research: { history: () => [] } };
}

test('UPG-1: closed trades that exist only in the ledger (from an earlier build) are counted in performance and attribution, and the reply says where they came from', () => {
  const trades = Array.from({ length: 13 }, (_, i) => legacyTrade(i));
  const r = perfQuery(fakeDesk(trades, []), { env: 'paper', strategy: 'lead' });
  assert.equal(r.ledgerOnlyTrades, 13);
  assert.equal(r.trades, 13, 'the summary no longer says 0 trades next to a moved equity curve');
  assert.match(r.note, /13 closed trade\(s\) come from the lead ledger and have no journal record/);
  assert.match(r.source, /journal close records \(0\) \+ 13 ledger trade\(s\) without a journal record/);
  assert.equal(r.realized, trades.reduce((a, x) => a + x.pnl, 0), 'their realized P&L is in the summary');
  assert.deepEqual(r.attribution.asset.map((x) => [x.key, x.trades]).sort(), [['BTC', 7], ['ETH', 6]], 'and in the attribution');
  assert.deepEqual(r.options.assets.sort(), ['BTC', 'ETH']);
});

test('UPG-1: a trade with a journal record is never counted twice', () => {
  const trades = Array.from({ length: 4 }, (_, i) => legacyTrade(i));
  const j = (t, o = {}) => ({ type: 'close', t: t.closedAt, book: 'lead', positionId: t.id, strategyId: 'lead', agentIds: ['A09'], asset: t.coin, side: t.side, pnl: t.pnl, pnlPct: t.pnlPct, openedAt: t.openedAt, closedAt: t.closedAt, notional: t.notional, ...o });
  const journal = [j(trades[0]), j(trades[1], { positionId: null })];   // matched by id, and by asset + close time
  const only = ledgerOnlyCloses({ s: { trades } }, 'lead', journal);
  assert.deepEqual(only.map((x) => x.positionId), ['P2', 'P3']);
  assert.ok(only.every((x) => x.source === 'ledger' && x.type === 'close'));
  const r = perfQuery(fakeDesk(trades, journal), { env: 'paper', strategy: 'lead' });
  assert.equal(r.ledgerOnlyTrades, 2);
  assert.equal(r.trades, 4);
  // With every trade journaled nothing is added and no note is shown.
  const full = perfQuery(fakeDesk(trades, trades.map((x) => j(x))), { env: 'paper', strategy: 'lead' });
  assert.equal(full.ledgerOnlyTrades, 0);
  assert.equal(full.note, undefined);
  assert.equal(full.trades, 4);
  // A journal record of another book does not hide this book's trade.
  assert.equal(ledgerOnlyCloses({ s: { trades } }, 'lead', [j(trades[0], { book: 'momentum' })]).length, 4);
});

// ------------------------------------------------------------------ UI-3
test('UI-3: calendar returns are measured from the UTC day, Monday and 1st of the month, not from a rolling window', () => {
  const now = Date.UTC(2026, 11, 2, 15, 0, 0);            // Wednesday 2 December 2026, 15:00 UTC
  const curve = [
    { t: Date.UTC(2026, 10, 20), v: 10000 },
    { t: Date.UTC(2026, 10, 30, 23), v: 10500 },          // Monday 30 November
    { t: Date.UTC(2026, 11, 1, 23, 30), v: 10600 },
    { t: Date.UTC(2026, 11, 2, 10), v: 10700 },
  ];
  const c = perf.calendarReturns(curve, now, 10700);
  assert.ok(Math.abs(c.day.r - (10700 / 10600 - 1)) < 1e-12);
  assert.equal(c.day.boundary, Date.UTC(2026, 11, 2));
  assert.equal(c.day.partial, false);
  assert.ok(Math.abs(c.day.days - 15 / 24) < 1e-9, 'the day row covers 15 hours so far, not 24');
  assert.equal(c.week.boundary, Date.UTC(2026, 10, 30), 'weeks start on Monday 00:00 UTC');
  assert.ok(Math.abs(c.week.r - (10700 / 10000 - 1)) < 1e-12);
  assert.equal(c.month.boundary, Date.UTC(2026, 11, 1));
  assert.ok(Math.abs(c.month.r - (10700 / 10500 - 1)) < 1e-12);
  // A curve that starts after the boundary is measured from its first point and flagged partial.
  const young = perf.calendarReturns(curve.slice(3).concat([{ t: now - HOUR, v: 10807 }]), now, 10807);
  for (const k of ['day', 'week', 'month']) { assert.equal(young[k].partial, true, k); assert.equal(young[k].from, curve[3].t); assert.ok(Math.abs(young[k].r - 0.01) < 1e-12); }
  assert.deepEqual(perf.calendarReturns([], now), { day: null, week: null, month: null });
  // summarize() carries both: the calendar rows for the Returns table and the rolling ones for RET 1D/1W/1M.
  const s = perf.summarize([], curve, { now });
  assert.ok(s.calendar && s.calendar.day && s.returns, 'calendar and rolling returns are both present');
  assert.equal(s.calendar.asOf, now);
  assert.ok(Math.abs(s.calendar.day.r - (10700 / 10600 - 1)) < 1e-12);
});

// ------------------------------------------------------------------ RV-6
test('RV-6: with the whole holdout already tested, the verdict says no days are left (never a negative length) and a fresh run reports when the next window starts', async () => {
  const bt = require('../engine/backtest');
  const evolve = require('../engine/evolve');
  const worker = require('../engine/research-worker');
  const RAW = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'research-hl-sample.json'), 'utf8'));
  const data = bt.buildDataset(JSON.parse(JSON.stringify(RAW)));
  const r = await evolve.run({ data, cfg: { everyH: 4, entry: 'limit', limitTimeoutMin: 20 }, pop: 4, gens: 1, folds: 2, purgeH: 12, minTrades: 1, minHoldoutDays: 3, seed: 7,
    holdout: { from: RAW.end + 0.2 * DAY, to: RAW.end, fresh: false, reason: 'used' } });
  assert.match(r.verdict, /no days follow the window an earlier run already tested/);
  assert.ok(!/-\d/.test(r.verdict.replace(/\d{4}-\d{2}-\d{2}/g, '')), `no negative number in: ${r.verdict}`);
  const chk = r.checks.find((x) => x.name === 'fresh holdout window');
  assert.equal(chk.pass, false);
  assert.equal(chk.value, 'none left, all already tested');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-uifix-evo-'));
  try {
    bt.setDir(dir);
    const snap = bt.saveSnapshot(JSON.parse(JSON.stringify(RAW)));
    const fresh = await worker.runJob('evolution', { snapshot: snap, seed: 5, pop: 4, gens: 1, folds: 2, sim: { everyH: 4 }, holdout: { consumedTo: 0, holdDays: 1, minDays: 1 } }, { dir });
    assert.equal(fresh.holdout.fresh, true);
    assert.equal(fresh.holdout.nextAt, Math.ceil(RAW.end / DAY) * DAY + 1 * DAY, 'a run that uses the window up says when the next one exists');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ------------------------------------------------------------------ UI-4 + REL-1 (shell)
test('UI-4: the window and its minimum size fit the work area of a 1366x768 laptop', () => {
  const { windowBounds, WINDOW_DEFAULT } = require('../main.js');
  assert.deepEqual(windowBounds({ width: 1366, height: 728 }), { width: 1366, height: 728, minWidth: 1280, minHeight: 728 });
  assert.deepEqual(windowBounds({ width: 1280, height: 680 }), { width: 1280, height: 680, minWidth: 1280, minHeight: 680 });
  assert.deepEqual(windowBounds({ width: 2560, height: 1400 }), { ...WINDOW_DEFAULT });
  assert.deepEqual(windowBounds(null), { ...WINDOW_DEFAULT });
  for (const wa of [{ width: 1366, height: 728 }, { width: 1024, height: 600 }, { width: 3840, height: 2100 }]) {
    const b = windowBounds(wa);
    assert.ok(b.width <= wa.width && b.height <= wa.height && b.minWidth <= b.width && b.minHeight <= b.height, JSON.stringify(b));
  }
});

test('REL-1: the shell reports the engine process state to the window, and "restart" is an accepted engine action', () => {
  const { shellEngineState, ENGINE_ACTIONS, validate } = require('../main.js');
  assert.ok(ENGINE_ACTIONS.includes('restart'));
  const stopped = shellEngineState({ gaveUp: true, lastExit: { code: 1, t: 5 }, restarts: { n: 5, max: 5 }, detail: 'The engine stopped 5 times in 10 minutes and was not restarted again.' }, 10);
  assert.deepEqual([stopped.engine, stopped.canRestart, stopped.lastExit.code, stopped.t], ['stopped', true, 1, 10]);
  assert.match(stopped.detail, /stopped 5 times/);
  assert.deepEqual([shellEngineState({ ready: true, child: {} }).engine, shellEngineState({ ready: true }).canRestart], ['running', false]);
  assert.equal(shellEngineState({ child: {} }).engine, 'starting');
  const re = shellEngineState({ restartTimer: {}, lastExit: { code: 3, t: 1 } });
  assert.equal(re.engine, 'restarting');
  assert.match(re.detail, /exit code 3/);
  assert.equal(shellEngineState(null).engine, 'down');
  if (typeof validate === 'function') assert.doesNotThrow(() => validate('engine:control', { action: 'restart' }));
});

// ------------------------------------------------------------------ DATA-STALE-WINDOW
test('DATA-STALE-WINDOW: when the Hyperliquid socket drops, mids and ctx are pushed once more with stale: true', () => {
  const { MarketHub } = require('../engine/market/hub');
  let now = 1_000_000;
  const mids = { BTC: { p: 50000, t: now - 100, src: 'hl-ws bbo' }, ETH: { p: 3000, t: now - 100, src: 'hl-rest allMids' } };
  const ctxs = { BTC: { fundingApr: 8, t: now - 100, src: 'hl-ws activeAssetCtx' }, ETH: { fundingApr: 5, t: now - 100, src: 'hl-rest metaAndAssetCtxs' } };
  const sock = { state: 'live' };
  const out = [];
  const hub = Object.create(MarketHub.prototype);
  Object.assign(hub, {
    opt: { midStaleMs: 30000, ctxStaleMs: 60000, wsDownGraceMs: 2000 }, now: () => now, _lastMids: {}, _ctxDirty: new Set(['BTC', 'ETH']), _ctxStaleSent: new Set(),
    registry: { perps: () => [{ coin: 'BTC', maxLev: 40 }, { coin: 'ETH', maxLev: 25 }], perp: (c) => ({ coin: c, maxLev: 40 }) },
    hl: { socket: sock, mid: (c) => mids[c], ctx: (c) => ctxs[c] }, emit: (type, data) => out.push([type, data]),
  });
  hub._emitMids(); hub._emitCtx();
  assert.deepEqual(out.map((x) => x[0]), ['mids', 'ctx']);
  assert.equal(out[0][1].BTC.stale, false);
  assert.equal(out[1][1].BTC.stale, false);
  hub._emitMids(); hub._emitCtx();
  assert.equal(out.length, 2, 'unchanged values are not pushed again');
  // The socket dies; no new message arrives. After the grace period the engine knows the values are stale.
  sock.state = 'down'; now += 3000;
  hub._emitMids(); hub._emitCtx();
  assert.deepEqual(out.slice(2).map((x) => x[0]), ['mids', 'ctx'], 'pushed again although price and time are unchanged');
  assert.deepEqual(out[2][1], { BTC: { p: 50000, t: mids.BTC.t, src: 'hl', feed: 'hl-ws bbo', stale: true } }, 'only the stream-sourced value is re-pushed');
  assert.deepEqual(Object.keys(out[3][1]), ['BTC']);
  assert.equal(out[3][1].BTC.stale, true);
  hub._emitMids(); hub._emitCtx();
  assert.equal(out.length, 4, 'the stale flag is pushed once, not on every tick');
  // A fresh value after the reconnect is pushed as live again.
  sock.state = 'live'; now += 1000; mids.BTC = { p: 50010, t: now, src: 'hl-ws bbo' }; ctxs.BTC = { ...ctxs.BTC, t: now }; hub._ctxDirty.add('BTC');
  hub._emitMids(); hub._emitCtx();
  assert.equal(out[4][1].BTC.stale, false);
  assert.equal(out[5][1].BTC.stale, false);
});

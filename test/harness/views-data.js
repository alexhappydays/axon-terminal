// Real-data backend for the views harness (track F2). It runs the REAL engine modules the product
// uses, against the live public endpoints, and shapes their output into the push events and invoke
// channels the F2 views consume (the exact mapping is listed in the F2 integration notes):
//   MarketHub (+ GlobalStats inside it)  -> ctx, mids, global, universe, feeds, book, trades, chart:history,
//                                           funding:history, market:basis
//   Whales / Calendar / Unlocks / OnChain -> whales, calendar, unlocks, onchain
//   predictedFundings (same maths as the engine's runFunding) -> funding
//   AgentRegistry, Memory, Control + RiskEngine, perf.summarize, LIVE_BLOCKERS -> agents, memory:search,
//                                           risk, perf:query, env:status
//   ResearchScheduler + its real worker thread -> research, btProgress, proposals, model, evolution,
//                                           backtest, research:result, model:train, evolve:run
// Engine-only state is what a fresh install really has: agents defined with no run loop of their own (only
// A08 does real work, through the research scheduler), an empty memory until research writes to it, no
// proposals, a $10,000 paper book with no trades. The only stand-in is a minimal risk loop (circuit check +
// equity/HWM update + heartbeat every 3 s on that empty book), which is what the real risk loop does for a
// book with no positions.
// CommonJS, Node 20+. Not used by the product.
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const http = require('../../engine/net/http');
const { MarketHub } = require('../../engine/market/hub');
const { OnChain } = require('../../engine/market/onchain');
const { Whales } = require('../../engine/intel/whales');
const { Calendar } = require('../../engine/intel/calendar');
const { Unlocks } = require('../../engine/intel/unlocks');
const { AgentRegistry } = require('../../engine/agents/registry');
const { ResearchScheduler } = require('../../engine/research');
const { Memory } = require('../../engine/memory');
const { Store } = require('../../engine/store');
const { Audit } = require('../../engine/audit');
const { Control } = require('../../engine/control');
const { RiskEngine, RISK_DEFAULTS, clampRiskSettings } = require('../../engine/risk');
const { LIVE_BLOCKERS } = require('../../engine/orders');
const perf = require('../../engine/perf');

const DAY = 864e5;
const WATCH = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'HYPE'];
const THROTTLE = { ctx: 1000, onchain: 1000, agents: 500, research: 500 };

// The nine agents as the contract defines them. No run functions: the harness has no engine loop, so
// runNow returns the registry's own "no runnable cycle" answer and nothing pretends to have run.
const AGENTS = [
  ['A01', 'market', 'Market Intelligence', 'Regimes, momentum, breadth, volatility, correlations, scanner (deterministic)', ['MarketHub ctx + candles', 'cross-venue quotes'], 60e3, 15e3, false],
  ['A02', 'news', 'News Intelligence', 'Feeds, dedupe, credibility, verified vs rumor, Claude scoring', ['RSS wires', 'CryptoPanic (key)', 'CoinGecko trending'], 300e3, 120e3, true],
  ['A03', 'quant', 'Quantitative Analysis', 'Model, regime stats, probability estimates, backtests on demand', ['Hyperliquid candles', 'recorder history'], 600e3, 300e3, true],
  ['A04', 'technical', 'Technical Analysis', 'Multi-timeframe structure to hypotheses with invalidation (deterministic)', ['Hyperliquid 1h/4h/1d candles'], 900e3, 300e3, false],
  ['A05', 'onchain', 'On-Chain Intelligence', 'Large transfers, stablecoin supply, chain TVL, whale positions', ['blockchain.info / mempool.space', 'DefiLlama', 'Hyperliquid clearinghouseState'], 240e3, 60e3, false],
  ['A06', 'risk', 'Risk Intelligence', 'Risk engine checks, circuit breakers, veto', ['RiskEngine', 'feed status'], 3e3, 1e3, false],
  ['A07', 'execution', 'Execution Intelligence', 'Paper order management, slippage and latency', ['ExecutionEngine', 'Hyperliquid bbo'], 3e3, 1e3, false],
  ['A08', 'research', 'Strategy Research', 'Evolution, retraining, proposals that need approval', ['research scheduler', 'research worker'], 3600e3, 600e3, true],
  ['A09', 'orchestrator', 'Orchestrator', 'Aggregates agents into decisions; cannot override risk', ['all agents'], 900e3, 120e3, true],
];

function freshSettings() {
  const risk = {};
  for (const k of ['riskPct', 'maxPositions', 'maxLeverage', 'marginPct', 'maxMarginPct', 'dailyLossPct', 'killPct', 'maxCorrelated', 'corrThreshold', 'maxAssetPct',
    'maxVolPct', 'maxDepthPct', 'maxSlippageBps', 'minRR', 'minStopAtr', 'maxStopPct', 'maxTradesPerHour']) risk[k] = RISK_DEFAULTS[k];
  return {
    ...risk, name: '', entryMode: 'limit', limitTimeoutMin: 20, regimeFilter: true, mgmtBreakeven: true, mgmtPartial: true, mgmtTrail: true, startEquity: 10000, autoTrade: true,
    brainEveryMin: 15, newsEveryMin: 5, keepAwake: true, background: true, autoStart: false, pauseOnBattery: true, briefHour: 8, whaleAddrs: '', tgChat: '', xQuery: '', xAccounts: '',
    alerts: { desktop: true, trade: true, stop: true, news: true, risk: true, whale: true, briefing: true },
    llmDailyCapUsd: 5, roleModels: { orchestrator: 'claude-opus-5-5', news: 'claude-opus-5-5', research: 'claude-opus-5-5', review: 'claude-opus-5-5', briefing: 'claude-opus-5-5' },
    models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'], keys: { anthropic: false, x: false, cryptopanic: false, telegram: false, discord: false },
    llmUsage: { day: new Date().toISOString().slice(0, 10), dayCost: 0, cost: 0, calls: 0, capHit: false },
  };
}

class HarnessData extends EventEmitter {
  constructor({ dir, log = console.log } = {}) {
    super();
    if (!dir) throw new Error('HarnessData needs a temp data folder');
    this.dir = dir; this.logFn = log;
    this.ui = new Map(); this.alerts = []; this.alertSeq = 0; this.timers = [];
    this.funding = []; this.fundingT = 0; this.fundingErr = null;
    this.tradeSubs = new Map(); this.tradeRefs = new Map(); this.tradeBuf = new Map(); this.book = null;
    this.settings = freshSettings();
    this.startedAt = Date.now();
    this.last = {};
  }
  log(level, msg) { if (level !== 'debug') this.logFn(`${level} ${msg}`); }

  // ---------------------------------------------------------------- lifecycle
  async start() {
    const log = (l, m) => this.log(l, m);
    this.store = new Store(this.dir, null);
    this.audit = new Audit(this.dir, { log });
    this.hub = new MarketHub({ dir: this.dir, log });
    this.whales = new Whales({ dir: this.dir, log, getCustomAddrs: () => this.settings.whaleAddrs });
    this.calendar = new Calendar({ dir: this.dir, log });
    this.unlocks = new Unlocks({ dir: this.dir, log, getAssets: () => this.hub.registry.perps().map((p) => p.coin) });
    this.onchain = new OnChain({ dir: this.dir, log, getPrice: (a) => { const m = this.hub.mids()[a]; return m && !m.stale ? { p: m.p, t: m.t, src: 'Hyperliquid mid' } : null; } });
    this.registry = new AgentRegistry({ store: this.store, log });
    for (const [id, key, name, role, sources, freqMs, minFreqMs, llm] of AGENTS) this.registry.define({ id, key, name, role, sources, freqMs, minFreqMs, llm });
    this.memory = new Memory(this.dir, { log });
    // The real research scheduler with its real worker thread (engine/research-worker.js), on the product
    // cadence: on a fresh install the light jobs run first and heavy ones wait for the start-up delay.
    this.research = new ResearchScheduler({ dir: this.dir, registry: this.registry, memory: this.memory, audit: this.audit, log, settings: () => this.settings,
      getData: () => ({ settings: this.settings, strategies: [], recorder: { since: null, hours: 0 }, model: null }) });
    this.control = new Control({ store: this.store, audit: this.audit, log });
    this.risk = new RiskEngine({ control: this.control, audit: this.audit, log, getSettings: () => this.settings,
      getMarket: () => ({ mids: this.hub.mids(), ctx: this.hub.ctx(), feeds: this.hub.feeds() }) });

    // Events
    this.hub.on('mids', (d) => this.emit('evt', 'mids', d));
    this.hub.on('ctx', () => this.throttle('ctx', () => this.emit('evt', 'ctx', this.hub.ctx())));
    this.hub.on('global', (g) => this.emit('evt', 'global', g));
    this.hub.on('boot', (b) => this.emit('evt', 'boot', b));
    // Whales publishes view() from the poller's onSuccess/onFailure, after the run is recorded, so the
    // event's own copy carries a current stale flag.
    this.whales.on('whales', (v) => this.emit('evt', 'whales', v));
    this.calendar.on('calendar', (v) => this.emit('evt', 'calendar', v));
    this.unlocks.on('unlocks', (v) => this.emit('evt', 'unlocks', v));
    for (const ev of ['onchain', 'stablecoins', 'tvl', 'fees']) this.onchain.on(ev, () => this.throttle('onchain', () => this.emit('evt', 'onchain', this.onchainView())));
    this.registry.on('update', (list) => this.emit('evt', 'agents', list));
    this.control.on('change', () => this.emit('evt', 'risk', this.risk.view()));
    const R = this.research;
    for (const ev of ['queue', 'job', 'result']) R.on(ev, () => this.throttle('research', () => this.emit('evt', 'research', this.researchView())));
    R.on('progress', (p) => { this.emit('evt', 'btProgress', p.msg); this.throttle('research', () => this.emit('evt', 'research', this.researchView())); });
    R.on('proposals', (list) => this.emit('evt', 'proposals', list));
    R.on('model', (m) => this.emit('evt', 'model', m));
    R.on('evolution', (e) => this.emit('evt', 'evolution', e));

    await this.hub.start();
    this.emit('evt', 'universe', this.hub.universe());
    this.hub.watchSpot(this.topSpot(25));
    // Watchlist and focus as the terminal sets them: these coins get activeAssetCtx (~1/s) and bbo
    // mids (~4/s), the fast cadences the live-sample scanners must handle.
    this.hub.watch(WATCH);
    this.hub.focus(['BTC']);
    for (const m of [this.whales, this.calendar, this.unlocks, this.onchain]) m.start();
    this.research.start();
    this.every(1000, () => this.emit('evt', 'feeds', this.feeds()));
    this.every(200, () => this.flushTrades());
    this.every(30000, () => this.emit('evt', 'universe', this.hub.universe())); // CoinGecko mapping arrives after boot
    this.every(3000, () => this.riskPass());
    this.loadFunding().catch((e) => this.log('warn', `funding: ${e.message}`));
    this.every(600000, () => this.loadFunding());
  }
  stop() {
    this.timers.forEach(clearInterval); this.timers = [];
    for (const u of this.tradeSubs.values()) { try { u(); } catch { /* stopping */ } }
    try { this.book?.unsub(); } catch { /* stopping */ }
    for (const m of [this.research, this.whales, this.calendar, this.unlocks, this.onchain, this.hub]) { try { m?.stop(); } catch (e) { this.log('warn', `stop: ${e.message}`); } }
    try { this.registry?.stop(); } catch { /* stopping */ }
    try { this.store?.flushAll?.(); } catch { /* stopping */ }
  }
  every(ms, fn) { this.timers.push(setInterval(() => { Promise.resolve().then(fn).catch((e) => this.log('warn', e.message)); }, ms)); }
  throttle(name, fn) {
    const ms = THROTTLE[name] || 500, now = Date.now(), last = this.last[name] || 0;
    if (now - last >= ms) { this.last[name] = now; fn(); return; }
    if (this.last[name + ':t']) return;
    this.last[name + ':t'] = setTimeout(() => { this.last[name + ':t'] = null; this.last[name] = Date.now(); fn(); }, ms - (now - last));
  }
  topSpot(n) {
    const ctx = this.hub.ctx();
    return this.hub.universe().filter((u) => Object.keys(u.venues || {}).length && ctx[u.asset]).sort((a, b) => (ctx[b.asset].volUsd || 0) - (ctx[a.asset].volUsd || 0)).slice(0, n).map((u) => u.asset);
  }

  // A fresh install's risk loop on an empty $10,000 paper book: check the circuit, update the HWM and
  // UTC-day baseline, record the pass.
  riskPass() {
    const c = this.risk.circuit();
    this.control.updateEquity('lead', this.settings.startEquity, { dailyLossPct: this.settings.dailyLossPct, killPct: this.settings.killPct, killBook: true });
    if (c.ok || c.blockers.every((b) => /risk loop/.test(b))) this.risk.markPass();
    this.emit('evt', 'risk', this.riskView());
  }
  riskView() {
    const v = this.risk.view();
    const b = v.control.books.lead || null;
    const eq = this.settings.startEquity;
    return { ...v, t: Date.now(), books: { lead: b ? { equity: eq, hwm: b.hwm, drawdownPct: b.hwm ? (1 - eq / b.hwm) * 100 : 0, day: b.day, dailyPct: b.day && b.day.startEq ? (eq / b.day.startEq - 1) * 100 : 0, halted: b.halted } : null } };
  }

  feeds() {
    const out = this.hub.feeds();
    for (const m of [this.whales, this.calendar, this.unlocks]) { try { const s = m.status(); out.push({ id: s.id, name: s.name, kind: s.kind || 'rest', state: s.state, since: s.since, lastMsgAt: s.lastMsgAt, msgs: s.msgs, rate: s.rate, reconnects: s.reconnects || 0, lastError: s.lastError, lagMs: null }); } catch { /* module not started */ } }
    try { out.push(...this.onchain.status().feeds); } catch { /* not started */ }
    out.push({ id: 'hl-predicted-fundings', name: 'Hyperliquid predictedFundings', kind: 'rest', state: this.fundingT ? (Date.now() - this.fundingT < 25 * 60e3 ? 'live' : 'stale') : this.fundingErr ? 'down' : 'connecting', since: this.startedAt, lastMsgAt: this.fundingT || null, msgs: this.fundingN || 0, rate: null, reconnects: 0, lastError: this.fundingErr, lagMs: null });
    return out;
  }

  researchView() { return { queue: this.research.queue(), status: this.research.status() }; }

  // On-demand backtest through the scheduler (same path as the product): the job runs in the worker
  // thread and the full result is returned when it finishes.
  async backtest(arg) {
    const days = [30, 90, 180].includes(Number(arg?.days)) ? Number(arg.days) : 90;
    const entryMode = arg?.entry === 'market' ? 'market' : 'limit';
    const job = this.research.enqueue('backtest', { days, settings: { entryMode } });
    return this.research.wait(job.id);
  }

  // The on-chain snapshot event: items, stablecoins, chain TVL, fees and module status in one object.
  onchainView() {
    const o = this.onchain;
    return { items: o.items(200), stablecoins: o.stablecoins(), tvl: o.chainTvl(), fees: o.fees(), status: o.status(), explanations: [], t: Date.now() };
  }

  // Same maths as the engine's runFunding: venue rates normalised by each venue's interval, as APR %.
  async loadFunding() {
    try {
      const d = await http.hlInfo({ type: 'predictedFundings' });
      const ctx = this.hub.ctx(), rows = [];
      for (const [coin, venues] of d) {
        const c = ctx[coin];
        if (!c || !(c.volUsd >= 2e6)) continue;
        const apr = {};
        for (const [v, x] of venues) if (x) apr[v] = (Number(x.fundingRate) / (x.fundingIntervalHours || (v === 'HlPerp' ? 1 : 8))) * 24 * 365 * 100;
        if (apr.HlPerp == null) continue;
        const others = [apr.BinPerp, apr.BybitPerp].filter((v) => v != null);
        rows.push({ coin, hl: apr.HlPerp, bin: apr.BinPerp ?? null, bybit: apr.BybitPerp ?? null, spread: others.length ? apr.HlPerp - others.reduce((a, b) => a + b, 0) / others.length : null, volUsd: c.volUsd, oiUsd: c.oiUsd, t: Date.now(), src: 'Hyperliquid predictedFundings' });
      }
      this.funding = rows.sort((a, b) => Math.abs(b.hl) - Math.abs(a.hl));
      this.fundingT = Date.now(); this.fundingErr = null; this.fundingN = (this.fundingN || 0) + 1;
      this.emit('evt', 'funding', this.funding);
    } catch (e) { this.fundingErr = e.message; throw e; }
  }

  // ---------------------------------------------------------------- streams
  // trades:sub / trades:unsub are reference-counted per key: the terminal charts (datasource.js) and the
  // Markets order-flow tab can hold the same key, and one releasing it must not end the other's stream.
  subTrades(key, on) {
    const n = this.tradeRefs.get(key) || 0;
    if (on) {
      if (!n) {
        this.hub.candles.parseKey(key); // throws on an unknown venue/market
        this.tradeSubs.set(key, this.hub.subscribeTrades(key, (tr) => { if (!this.tradeBuf.has(key)) this.tradeBuf.set(key, []); this.tradeBuf.get(key).push(tr); }));
      }
      this.tradeRefs.set(key, n + 1);
      return { ok: true, refs: n + 1 };
    }
    if (n > 1) { this.tradeRefs.set(key, n - 1); return { ok: true, refs: n - 1 }; }
    const u = this.tradeSubs.get(key); if (u) u();
    this.tradeSubs.delete(key); this.tradeBuf.delete(key); this.tradeRefs.delete(key);
    return { ok: true, refs: 0 };
  }
  flushTrades() { for (const [key, list] of this.tradeBuf) if (list.length) { this.emit('evt', 'trades', { key, list }); this.tradeBuf.set(key, []); } }
  watchBook(key) {
    if (this.book) { try { this.book.unsub(); } catch { /* replaced */ } this.book = null; }
    if (!key) return { ok: true };
    const unsub = this.hub.watchBook(key, (b) => this.emit('evt', 'book', { ...b, k: key }));
    this.book = { key, unsub };
    return { ok: true };
  }
  basis(assets) {
    const out = {};
    for (const a of assets.slice(0, 25)) { try { out[a] = this.hub.basis(a); } catch (e) { out[a] = { asset: a, refPx: null, spreads: [], note: e.message }; } }
    return out;
  }

  // ---------------------------------------------------------------- snapshot and invoke router
  snapshot() {
    return {
      settings: this.settings, ctx: this.hub.ctx(), mids: this.hub.mids(), global: this.hub.global(), universe: this.hub.universe(), feeds: this.feeds(), funding: this.funding,
      whales: this.whales.view(), calendar: this.calendar.snapshot(), unlocks: this.unlocks.view(), onchain: this.onchainView(),
      agents: this.registry.list(), proposals: this.research.proposals(), research: this.researchView(), risk: this.riskView(),
      model: null, evolution: null, intel: [], logs: [],
    };
  }
  async invoke(channel, arg) {
    const str = (v, n = 60) => { if (typeof v !== 'string' || !v || v.length > n) throw new Error(`${channel}: invalid argument`); return v; };
    switch (channel) {
      case 'state:get': return this.snapshot();
      case 'chart:history': return this.hub.history(str(arg?.key, 40), str(arg?.tf, 4), { limit: Math.max(1, Math.min(5000, Number(arg?.limit) || 300)) });
      case 'funding:history': return this.hub.fundingHistory(str(arg?.coin, 20), Date.now() - Math.max(1, Math.min(30, Number(arg?.days) || 1)) * DAY);
      case 'oi:history': return [];                                                // the recorder is empty on a fresh install
      case 'book:watch': return this.watchBook(arg?.key == null ? null : str(arg.key, 40));
      case 'trades:sub': return this.subTrades(str(arg?.key, 40), true);
      case 'trades:unsub': return this.subTrades(str(arg?.key, 40), false);
      case 'market:basis': return this.basis(Array.isArray(arg?.assets) ? arg.assets.filter((a) => typeof a === 'string' && a.length < 20) : []);
      case 'ui:get': return this.ui.has(str(arg?.key, 120)) ? this.ui.get(arg.key) : null;
      case 'ui:set': { const k = str(arg?.key, 120); if (JSON.stringify(arg.value ?? null).length > 512 * 1024) throw new Error('ui:set value too large'); this.ui.set(k, arg.value); return true; }
      case 'alerts:list': return this.alerts;
      case 'alerts:add': {
        const price = Number(arg?.price);
        if (!(price > 0) || !['above', 'below'].includes(arg?.dir)) throw new Error('alerts:add: invalid price or direction');
        const a = { id: String(++this.alertSeq), key: str(arg.key, 40), price, dir: arg.dir, note: String(arg.note || '').slice(0, 120), t: Date.now() };
        this.alerts.push(a); return a;
      }
      case 'alerts:remove': { const n = this.alerts.length; this.alerts = this.alerts.filter((a) => a.id !== String(arg?.id)); if (this.alerts.length === n) throw new Error('alerts:remove: unknown id'); return true; }
      case 'agent:control': return this.agentControl(arg);
      case 'proposal:decide': if (typeof arg?.id !== 'string' || typeof arg?.approve !== 'boolean') throw new Error('proposal:decide: invalid argument'); return this.research.decide(arg.id, arg.approve, 'user');
      case 'risk:kill': { const r = this.risk.kill(str(arg?.reason, 200), 'user'); this.emit('evt', 'risk', this.riskView()); return { ...r, cancelled: 0 }; }
      case 'risk:reset': { const r = this.risk.reset('user', { lead: this.settings.startEquity }); if (!r.ok) throw new Error(r.reason); this.emit('evt', 'risk', this.riskView()); return r; }
      case 'exec:flatten': return { ok: true, closed: 0 };                         // fresh install: no positions
      case 'env:status': return { env: 'paper', live: { available: false, blockers: LIVE_BLOCKERS.slice() } };
      case 'memory:search': return this.memory.search(str(arg?.q, 300), { asset: arg?.asset || undefined, kind: arg?.kind || undefined, verifiedOnly: arg?.verifiedOnly === true, k: Math.max(1, Math.min(50, Number(arg?.k) || 8)) });
      // Only 'resume' is served here: a person clearing the desk pause through Control.resume('user'),
      // which never re-arms the kill switch.
      case 'engine:control': {
        if (arg !== 'resume') throw new Error(`engine:control: the harness serves only 'resume'`);
        const r = this.control.resume('user');
        this.emit('evt', 'risk', this.riskView());
        return { ok: r.ok !== false, reason: r.reason || null, paused: r.paused };
      }
      case 'perf:query': return this.perf(arg);
      case 'settings:set': return this.setSettings(arg || {});
      case 'keys:set': { const name = str(arg?.name, 20); if (!(name in this.settings.keys)) throw new Error('unknown key'); this.settings = { ...this.settings, keys: { ...this.settings.keys, [name]: !!String(arg.value || '').trim() } }; this.emit('evt', 'settings', this.settings); return true; }
      case 'open:external': return false;                                          // the harness never opens a browser
      case 'backtest': return this.backtest(arg);
      case 'research:result': { const id = str(arg?.id, 80); if (!/^[\w-]+$/.test(id)) throw new Error('research:result: invalid id'); return this.research.result(id); }
      case 'model:train': return this.research.wait(this.research.enqueue('model-retrain', {}).id);
      case 'evolve:run': return this.research.wait(this.research.enqueue('evolution', {}).id);
      default: throw new Error(`blocked channel ${channel}`);
    }
  }
  async agentControl(arg) {
    const key = str2(arg?.key);
    const R = this.registry;
    switch (arg?.action) {
      case 'pause': return R.pause(key);
      case 'resume': return R.resume(key);
      case 'runNow': return R.runNow(key);
      case 'setFreq': return R.setFreq(key, Number(arg.value));
      case 'setPermissions': return R.setPermissions(key, arg.value || {});
      default: throw new Error(`unknown agent action ${String(arg?.action).slice(0, 20)}`);
    }
  }
  setSettings(p) {
    const { settings: risk } = clampRiskSettings(this.settings, p);
    const s = { ...this.settings, ...risk };
    const num = (k, a, b) => { if (p[k] != null && Number.isFinite(+p[k])) s[k] = Math.min(b, Math.max(a, +p[k])); };
    num('limitTimeoutMin', 2, 240); num('startEquity', 100, 1e8); num('brainEveryMin', 2, 240); num('newsEveryMin', 2, 120); num('briefHour', 0, 23); num('llmDailyCapUsd', 0, 1000);
    for (const k of ['autoTrade', 'mgmtBreakeven', 'mgmtPartial', 'mgmtTrail', 'keepAwake', 'background', 'autoStart', 'regimeFilter', 'pauseOnBattery']) if (typeof p[k] === 'boolean') s[k] = p[k];
    for (const k of ['name', 'xQuery', 'xAccounts', 'whaleAddrs', 'tgChat']) if (typeof p[k] === 'string') s[k] = p[k].slice(0, 600);
    if (p.entryMode === 'limit' || p.entryMode === 'market') s.entryMode = p.entryMode;
    if (p.roleModels && typeof p.roleModels === 'object') { s.roleModels = { ...s.roleModels }; for (const [r, m] of Object.entries(p.roleModels)) if (r in s.roleModels && s.models.includes(m)) s.roleModels[r] = m; }
    if (p.alerts && typeof p.alerts === 'object') { s.alerts = { ...s.alerts }; for (const k of Object.keys(s.alerts)) if (typeof p.alerts[k] === 'boolean') s.alerts[k] = p.alerts[k]; }
    this.settings = s;
    this.emit('evt', 'settings', s);
    return s;
  }
  // perf:query on a fresh install: the real summarize() over no trades and the book's equity curve.
  perf(arg) {
    if (!arg || !['paper', 'backtest'].includes(arg.env)) throw new Error('perf:query: env must be paper or backtest');
    if (arg.env === 'backtest') return null;                                     // no backtest has run on a fresh install
    const curve = [{ t: this.startedAt, v: this.settings.startEquity }, { t: Date.now(), v: this.settings.startEquity }].filter((p) => (arg.from == null || p.t >= arg.from) && (arg.to == null || p.t <= arg.to));
    const s = perf.summarize([], curve, { from: arg.from, to: arg.to, positions: [], mids: {} });
    const attribution = {};
    for (const by of ['strategy', 'agent', 'asset', 'side', 'regime', 'hour']) attribution[by] = perf.attribute([], by);
    return { env: 'paper', asOf: Date.now(), ...s, curve, attribution, options: { strategies: [], agents: [], assets: [] }, unsupported: { exchange: 'all paper fills are simulated on Hyperliquid prices', timeframe: 'trade records do not carry a timeframe yet' } };
  }
}
function str2(v) { if (typeof v !== 'string' || !v || v.length > 40) throw new Error('agent:control: invalid key'); return v; }

module.exports = { HarnessData, freshSettings, AGENTS };

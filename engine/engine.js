'use strict';
// AXIOM engine core. Composes every engine module, runs the risk loop and the housekeeping
// timers, builds the agent context, loads the nine agent modules, and answers the invoke channels
// (engine/ipc.js). It runs inside an Electron utilityProcess (engine/host.js) and in plain Node
// (tests): nothing here touches Electron.
//
// Rules carried through every part of this file:
// - Paper only for perps, stocks and agents. Live trading there is locked by LiveVenue with its exact blockers;
//   env changes are refused. The Solana memecoin desk (engine/solana/) has its own live gate (engine/solana/livegate.js).
// - Every order goes through ExecutionEngine.submit -> RiskEngine.evaluate (and checkFill at fill
//   time). Nothing here, and nothing an agent or model writes, bypasses that path.
// - No fabricated data: values carry their source and time; unknown stays null; failures are
//   logged, journaled where they matter, and shown in status. Nothing is silently swallowed.
// - Secrets live only in this process (from main over the parent port); they are never pushed to
//   the renderer, never written to the log, never journaled.
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const clock = require('./net/clock');
const http = require('./net/http');
const { Account } = require('./account');
const livegate = require('./livegate');
const { Store } = require('./store');
const { Audit } = require('./audit');
const { importLegacy } = require('./legacy');
const { Control } = require('./control');
const { RiskEngine, RISK_DEFAULTS, RISK_BOUNDS, clampRiskSettings } = require('./risk');
const { ExecutionEngine } = require('./execution');
const { LIVE_BLOCKERS } = require('./orders');
const { Paper } = require('./paper');
const { MarketHub } = require('./market/hub');
const { OnChain } = require('./market/onchain');
const { News } = require('./intel/news');
const { Whales } = require('./intel/whales');
const { Calendar } = require('./intel/calendar');
const { Unlocks } = require('./intel/unlocks');
const { GlobalNews } = require('./intel/globalnews');
const { AgentRegistry } = require('./agents/registry');
const { Memory } = require('./memory');
const { LLM } = require('./llm');
const { ResearchScheduler } = require('./research');
const strategy = require('./strategy');
const { IntelStream } = require('./intelstream');
const { Recorder } = require('./recorder');
const { Alerts } = require('./alerts');
const { Lessons } = require('./lessons');
const { Briefing } = require('./briefing');
const { createHandlers } = require('./ipc');

const HOUR = 3600e3;
const MIN = 60e3;
const SECRET_NAMES = ['anthropic', 'x', 'cryptopanic', 'telegram', 'discord', 'databento', 'alpacaKey', 'alpacaSecret', 'secContact', 'solRpc', 'jupiter', 'solWallet', 'tgApiId', 'tgApiHash', 'tgSession'];
const MODEL_CHOICES = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-fable-5-2'];
const ROLE_KEYS = ['orchestrator', 'news', 'research', 'review', 'lesson', 'briefing', 'ask', 'analysis'];
const ALERT_KINDS = ['desktop', 'trade', 'stop', 'news', 'risk', 'whale', 'briefing', 'price'];
// Events main also needs (tray, power settings, notifications, crash reporting).
const MAIN_TYPES = new Set(['settings', 'alert', 'risk', 'brain', 'boot']);
// Coalescing windows (ms) for pushes that can arrive in bursts; the latest payload wins.
const COALESCE = { meme: 500, swing: 500, newstrade: 500, overnight: 500, trend: 500, risk: 250, orders: 250, execStats: 1000, research: 500, onchain: 1000, universe: 5000, settings: 100, agents: 0, portfolio: 0 };

// The nine agents (contract). Used for modules that fail to load: the slot is shown disabled with
// the load error, so the AI Command Center never claims an agent that is not running.
const AGENT_SLOTS = [
  ['A01', 'market', 'Market Intelligence', 'Regimes, momentum, breadth, volatility, correlations, scanner (deterministic)', false],
  ['A02', 'news', 'News Intelligence', 'Feeds, dedupe, credibility, verified vs rumor, Claude scoring', true],
  ['A03', 'quant', 'Quantitative Analysis', 'Model, regime stats, probability estimates, backtests on demand', true],
  ['A04', 'technical', 'Technical Analysis', 'Multi-timeframe structure to hypotheses with invalidation (deterministic)', false],
  ['A05', 'onchain', 'On-Chain Intelligence', 'Large transfers, stablecoin supply, chain TVL, whale positions', false],
  ['A06', 'risk', 'Risk Intelligence', 'Risk engine checks, circuit breakers, veto', false],
  ['A07', 'execution', 'Execution Intelligence', 'Paper order management, slippage and latency', false],
  ['A08', 'research', 'Strategy Research', 'Evolution, retraining, proposals that need approval', true],
  ['A09', 'orchestrator', 'Orchestrator', 'Aggregates agents into decisions; cannot override risk', true],
];

// Paper books: the lead desk (traded by A09 through the risk engine) and the sandbox strategy books.
// Store names keep the baseline's file names so an existing ledger carries over.
const BOOK_DEFS = [
  ['lead', 'paper', 'Lead desk (A09)'],
  ['composite', 'paper-composite', 'Composite rules'],
  ['adaptive', 'paper-adaptive', 'Regime-aware'],
  ['momentum', 'paper-momentum', 'Momentum only'],
  ['news', 'paper-news', 'News only'],
  ['meanrev', 'paper-meanrev', 'Mean reversion'],
  ['newsflash', 'paper-newsflash', 'News trader (Claude + price)'],
  ['model', 'paper-model', 'Trained model'],
  ['evolved', 'paper-evolved', 'Evolved champion'],
];
const SANDBOX_RULES = ['composite', 'adaptive', 'momentum', 'news', 'meanrev'];
// The rule profile A09 trades on the lead desk when Claude is unavailable (a09-orchestrator fromRules).
const LEAD_RULES = 'composite';

function defaultSettings(userName = '') {
  const risk = {};
  for (const k of Object.keys(RISK_BOUNDS)) risk[k] = RISK_DEFAULTS[k];
  return {
    name: String(userName || '').slice(0, 24),
    ...risk,
    brainEveryMin: 15, newsEveryMin: 5,
    entryMode: 'limit', limitTimeoutMin: 20, regimeFilter: true, mgmtBreakeven: true, mgmtPartial: true, mgmtTrail: true,
    startEquity: 10000, autoTrade: true,
    keepAwake: true, background: true, autoStart: false, pauseOnBattery: true,
    briefHour: 8, whaleAddrs: '', hlAddress: '', liveCapUsd: 0, liveAuthorized: false, tgChat: '', discordTradesOnly: true,
    xQuery: '(bitcoin OR ethereum OR solana OR hyperliquid OR $BTC OR $ETH OR $SOL OR $HYPE) lang:en -is:retweet -is:reply', xAccounts: '',
    alerts: Object.fromEntries(ALERT_KINDS.map((k) => [k, true])),
    llmDailyCapUsd: 20, llmConcurrency: 2,
    roleModels: Object.fromEntries(ROLE_KEYS.map((r) => [r, 'claude-opus-5-5'])),
    researchEnabled: true, sandboxEnabled: true, onchainMinBtc: 100,
    // Read by the agent modules (A09 trigger limits and effort, A05 optional explanations, A01/A04 watchlist).
    brainMaxPerHour: 6, brainMinSpacingMin: 5, brainTriggerConf: 0.65, brainEffort: 'high', onchainExplain: false,
    modelInDigest: false, watchlist: [],
  };
}

// AG-09: the settings that are an agent's schedule, and the range Settings accepts for each (minutes).
const CYCLE_AGENTS = { brainEveryMin: 'orchestrator', newsEveryMin: 'news' };
const CYCLE_BOUNDS = { brainEveryMin: [2, 240], newsEveryMin: [2, 120] };

// Validates a settings patch. Returns { settings, changes, rejected }. Never throws.
function validateSettings(current, patch) {
  const rejected = [];
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { settings: current, changes: [], rejected: ['patch must be an object'] };
  const { settings: s, changes } = clampRiskSettings(current, patch);
  const known = new Set(Object.keys(RISK_BOUNDS));
  const set = (k, v) => { if (s[k] !== v) changes.push({ key: k, from: current[k], to: v, requested: patch[k] }); s[k] = v; };
  const NUM = { brainEveryMin: [...CYCLE_BOUNDS.brainEveryMin, true], newsEveryMin: [...CYCLE_BOUNDS.newsEveryMin, true], limitTimeoutMin: [2, 240, true], startEquity: [100, 1e8, false], briefHour: [0, 23, true], llmDailyCapUsd: [0, 1000, false], llmConcurrency: [1, 8, true], onchainMinBtc: [1, 100000, false], liveCapUsd: [0, livegate.CAP_MAX_USD, false],
    brainMaxPerHour: [1, 30, true], brainMinSpacingMin: [0.5, 120, false], brainTriggerConf: [0.3, 0.95, false] };
  known.add('brainEffort');
  if (patch.brainEffort != null) { if (['low', 'medium', 'high', 'xhigh', 'max'].includes(patch.brainEffort)) set('brainEffort', patch.brainEffort); else rejected.push('brainEffort: must be low, medium, high, xhigh or max'); }
  // The validated model reaches the orchestrator only through an approved research proposal; a person
  // can always switch it off again here.
  known.add('modelInDigest');
  if (patch.modelInDigest != null) { if (patch.modelInDigest === false) set('modelInDigest', false); else rejected.push('modelInDigest: can only be turned on by approving the research proposal'); }
  for (const [k, [lo, hi, int]] of Object.entries(NUM)) {
    known.add(k);
    if (patch[k] == null) continue;
    const n = Number(patch[k]);
    if (!Number.isFinite(n) || (typeof patch[k] !== 'number' && typeof patch[k] !== 'string')) { rejected.push(`${k}: not a number`); continue; }
    const v = Math.min(hi, Math.max(lo, int ? Math.round(n) : n));
    set(k, v);
  }
  for (const k of ['autoTrade', 'mgmtBreakeven', 'mgmtPartial', 'mgmtTrail', 'keepAwake', 'background', 'autoStart', 'regimeFilter', 'pauseOnBattery', 'researchEnabled', 'sandboxEnabled', 'onchainExplain', 'discordTradesOnly', 'liveAuthorized']) {
    known.add(k);
    if (patch[k] == null) continue;
    if (typeof patch[k] !== 'boolean') { rejected.push(`${k}: not a boolean`); continue; }
    set(k, patch[k]);
  }
  const TEXT = { hlAddress: [42, /^(0x[0-9a-fA-F]{40})?$/], name: [24, null], xQuery: [600, null], xAccounts: [600, /^[\w@,\s]*$/], whaleAddrs: [900, /^[\s,0-9a-fA-Fx]*$/], tgChat: [40, /^(-?\d{0,20}|@[A-Za-z0-9_]{0,40})$/] };
  for (const [k, [max, re]] of Object.entries(TEXT)) {
    known.add(k);
    if (patch[k] == null) continue;
    if (typeof patch[k] !== 'string') { rejected.push(`${k}: not text`); continue; }
    // Never truncate into a valid-looking address: anything longer (a private key, say) is refused whole.
    if (k === 'hlAddress' && patch[k].trim().length > max) { rejected.push('hlAddress: must be a public 0x wallet address (42 characters); never paste a private key'); continue; }
    const v = patch[k].replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, max);
    if (re && !re.test(v)) { rejected.push(`${k}: invalid format`); continue; }
    set(k, v);
  }
  known.add('entryMode');
  if (patch.entryMode != null) { if (patch.entryMode === 'limit' || patch.entryMode === 'market') set('entryMode', patch.entryMode); else rejected.push("entryMode: must be 'limit' or 'market'"); }
  known.add('alerts');
  if (patch.alerts != null) {
    if (typeof patch.alerts !== 'object' || Array.isArray(patch.alerts)) rejected.push('alerts: must be an object');
    else {
      const next = { ...current.alerts };
      for (const [k, v] of Object.entries(patch.alerts)) { if (!ALERT_KINDS.includes(k)) rejected.push(`alerts.${k}: unknown kind`); else if (typeof v !== 'boolean') rejected.push(`alerts.${k}: not a boolean`); else next[k] = v; }
      if (JSON.stringify(next) !== JSON.stringify(current.alerts)) { changes.push({ key: 'alerts', from: current.alerts, to: next }); s.alerts = next; }
    }
  }
  known.add('roleModels');
  if (patch.roleModels != null) {
    if (typeof patch.roleModels !== 'object' || Array.isArray(patch.roleModels)) rejected.push('roleModels: must be an object');
    else {
      const next = { ...current.roleModels };
      for (const [r, m] of Object.entries(patch.roleModels)) { if (!ROLE_KEYS.includes(r)) rejected.push(`roleModels.${r}: unknown role`); else if (!MODEL_CHOICES.includes(m)) rejected.push(`roleModels.${r}: unknown model`); else next[r] = m; }
      if (JSON.stringify(next) !== JSON.stringify(current.roleModels)) { changes.push({ key: 'roleModels', from: current.roleModels, to: next }); s.roleModels = next; }
    }
  }
  for (const k of Object.keys(patch)) if (!known.has(k)) rejected.push(`${String(k).slice(0, 40)}: unknown setting`);
  return { settings: s, changes, rejected };
}

// ------------------------------------------------------------------ quant cache
// Closed 1h bars per coin from the hub (Hyperliquid candleSnapshot): features (strategy.js),
// hourly ATR (Wilder 14, % of the last close) for the risk engine's volatility check, and pairwise
// correlation of the last 48 aligned hourly log returns. Values older than maxAgeMs are not served.
function wilderAtrPct(bars, n = 14) {
  if (bars.length < n + 2) return null;
  const tr = [];
  for (let i = 1; i < bars.length; i++) {
    const h = +bars[i].h, l = +bars[i].l, pc = +bars[i - 1].c;
    tr.push(Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc)));
  }
  let atr = tr.slice(0, n).reduce((a, b) => a + b, 0) / n;
  for (let i = n; i < tr.length; i++) atr = (atr * (n - 1) + tr[i]) / n;
  const last = +bars[bars.length - 1].c;
  return last > 0 && Number.isFinite(atr) ? atr / last * 100 : null;
}

class QuantCache {
  constructor({ hub, log, now, maxAgeMs = 3 * HOUR }) {
    Object.assign(this, { hub, log, now, maxAgeMs });
    this.map = new Map();      // coin -> { feat, atr: { pct, t }, closes: [[t, c]], at, source }
    this.errors = new Map();   // coin -> { t, error }
    this.corrCache = new Map();
    this.loading = new Map();
    this.lastRefresh = null;
  }
  async load(coin) {
    if (this.loading.has(coin)) return this.loading.get(coin);
    const p = (async () => {
      const h = await this.hub.history(`hl:${coin}`, '1h', { limit: 340 });
      const now = this.now();
      const closed = strategy.closedBars(h.bars || [], now, HOUR);
      if (closed.length < 30) throw new Error(`only ${closed.length} closed 1h bars for ${coin}`);
      const f = strategy.features(closed.map((b) => +b.c));
      const asOf = closed[closed.length - 1].t + HOUR;
      const atr = wilderAtrPct(closed.slice(-60));
      this.map.set(coin, { feat: f ? { ...f, asOf, bars: closed.length } : null, atr: atr == null ? null : { pct: atr, t: asOf }, closes: closed.slice(-60).map((b) => [b.t, +b.c]), at: now, source: h.source || null });
      this.errors.delete(coin);
      this.corrCache.clear();
    })().catch((e) => { this.errors.set(coin, { t: this.now(), error: String(e.message || e).slice(0, 200) }); throw e; }).finally(() => this.loading.delete(coin));
    this.loading.set(coin, p);
    return p;
  }
  async refresh(coins) {
    let ok = 0;
    const failed = [];
    for (const c of coins) {
      try { await this.load(c); ok++; } catch (e) { failed.push(`${c}: ${e.message}`); }
    }
    this.lastRefresh = { t: this.now(), ok, failed: failed.length, coins: coins.length };
    if (failed.length) this.log('warn', `quant: ${failed.length}/${coins.length} coins failed to load 1h bars (${failed.slice(0, 3).join('; ')})`);
    return { ok, failed };
  }
  async ensure(coin) {
    const e = this.map.get(coin);
    if (e && this.now() - e.at < HOUR) return;
    await this.load(coin);
  }
  fresh(coin) { const e = this.map.get(coin); return e && this.now() - (e.feat ? e.feat.asOf : e.at) <= this.maxAgeMs ? e : null; }
  features(coin) { const e = this.fresh(coin); return e ? e.feat : null; }
  atr1h(coin) { const e = this.fresh(coin); return e && e.atr ? e.atr : null; }
  corr(a, b) {
    if (a === b) return 1;
    const key = a < b ? `${a}|${b}` : `${b}|${a}`;
    if (this.corrCache.has(key)) return this.corrCache.get(key);
    const A = this.fresh(a), B = this.fresh(b);
    let out = null;
    if (A && B) {
      const mb = new Map(B.closes);
      const common = A.closes.filter(([t]) => mb.has(t)).slice(-49);
      if (common.length >= 25) {
        const ra = [], rb = [];
        for (let i = 1; i < common.length; i++) {
          ra.push(Math.log(common[i][1] / common[i - 1][1]));
          rb.push(Math.log(mb.get(common[i][0]) / mb.get(common[i - 1][0])));
        }
        const m = (x) => x.reduce((s, v) => s + v, 0) / x.length;
        const ma = m(ra), mbb = m(rb);
        let num = 0, da = 0, db = 0;
        for (let i = 0; i < ra.length; i++) { num += (ra[i] - ma) * (rb[i] - mbb); da += (ra[i] - ma) ** 2; db += (rb[i] - mbb) ** 2; }
        out = da > 0 && db > 0 ? num / Math.sqrt(da * db) : null;
      }
    }
    this.corrCache.set(key, out);
    return out;
  }
  matrix(coins) {
    const list = coins.filter((c) => this.fresh(c));
    return { coins: list, m: list.map((a) => list.map((b) => { const v = this.corr(a, b); return v == null ? null : +v.toFixed(3); })), t: this.now(), src: 'Hyperliquid 1h closes (48 aligned hourly log returns)' };
  }
  status() { return { coins: this.map.size, fresh: [...this.map.keys()].filter((c) => this.fresh(c)).length, errors: [...this.errors.entries()].slice(0, 20).map(([coin, e]) => ({ coin, ...e })), lastRefresh: this.lastRefresh }; }
}

// ------------------------------------------------------------------ engine
class Engine extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dataDir
   * @param {object} [o.secrets]   { anthropic, x, cryptopanic, telegram, discord } plaintext (from main)
   * @param {string} [o.userName]
   * @param {object} [o.env]       { AXON_TEST }
   * @param {object} [o.options]   test overrides: { tickMs, hub: {...}, research: {...}, agentsDir }
   */
  constructor({ dataDir, secrets = {}, secretStates = {}, secretReasons = {}, userName = '', env = {}, options = {} } = {}) {
    super();
    if (!dataDir) throw new Error('Engine needs a data folder');
    this.dataDir = dataDir;
    this.env = { test: !!(env && env.AXON_TEST), headless: !!(env && env.AXON_HEADLESS) };
    this.opt = { tickMs: 2000, agentsDir: path.join(__dirname, 'agents'), ...options };
    this.secretsMap = {};
    for (const k of SECRET_NAMES) if (typeof secrets[k] === 'string' && secrets[k]) this.secretsMap[k] = secrets[k];
    // 'unreadable': stored by main but not decryptable on this machine (audit SEC-2); shown as such.
    this.secretUnreadable = new Set(SECRET_NAMES.filter((k) => secretStates && secretStates[k] === 'unreadable' && !this.secretsMap[k]));
    // Why each unreadable key could not be decrypted (AG-11), as main reported it: the exception class
    // and message and whether safeStorage was available. Never a key value. Shown in Settings.
    this.secretReasons = {};
    for (const k of this.secretUnreadable) {
      const r = secretReasons && Object.prototype.hasOwnProperty.call(secretReasons, k) && typeof secretReasons[k] === 'string' ? secretReasons[k].trim().slice(0, 300) : '';
      this.secretReasons[k] = r || 'the shell did not report a reason';
    }
    fs.mkdirSync(dataDir, { recursive: true });
    this.store = new Store(dataDir, null);
    const saved = this.store.loadInfo('settings', null);
    const base = defaultSettings(userName);
    const s = saved.data && typeof saved.data === 'object' ? saved.data : {};
    this.settings = { ...base, ...s, alerts: { ...base.alerts, ...(s.alerts || {}) }, roleModels: { ...base.roleModels, ...(s.roleModels || {}) } };
    this.settingsLoad = saved.state;
    this.logs = [];
    this.bootLog = [];
    this.timers = [];
    this.started = false; this.stopped = false;
    this.idleMs = 0; this.onBattery = false;
    this.pend = new Map(); this.pendTimers = new Map();
    this.tradeSubs = new Map(); this.tradeBuf = new Map();
    this.barSubs = new Map();
    this.bookWatch = null;
    this.liq = new (require('./market/liqwatch').LiquidityWatch)({ hub: () => this.hub, log: (lvl, msg) => this.log(lvl, msg) });
    this.databento = new (require('./market/databento').Databento)({ dir: dataDir, getKey: () => this.secretsMap.databento, log: (lvl, msg) => this.log(lvl, msg), audit: (what, d) => { if (this.audit) this.audit.write('config', { what, ...d }); } });
    this.restBooks = new Map();
    this.fundingRows = []; this.fundingFeed = { t: 0, error: null, msgs: 0 };
    this.lastFocus = '';
    this.agentMods = {}; this.agentLoad = [];
    this.handlers = createHandlers(this);
    this.logHealth = { writeErrors: 0, lastError: null };
    this.lastStoreAlert = 0;
  }

  // ---------------------------------------------------------------- logging and pushes
  scrub(msg) {
    let s = String(msg == null ? '' : msg);
    for (const v of Object.values(this.secretsMap)) if (v && v.length > 6) s = s.split(v).join('[secret]');
    return s;
  }

  log(level, msg, agent = null) {
    const lv = ['debug', 'info', 'warn', 'error'].includes(level) ? level : 'info';
    const m = /^\[([\w-]+)\]\s*(.*)$/s.exec(String(msg));
    const e = { t: Date.now(), level: lv, msg: this.scrub(m ? m[2] : msg).slice(0, 400), src: m ? m[1] : 'engine', agent: agent || null };
    if (lv === 'debug') return e;
    this.logs.push(e);
    if (this.logs.length > 600) this.logs.splice(0, this.logs.length - 600);
    this.push('log', e);
    this.emit('logline', e);
    const line = `${new Date(e.t).toISOString()} [${e.agent || e.src}] ${lv}: ${e.msg}\n`;
    const dir = path.join(this.dataDir, 'logs');
    fs.mkdir(dir, { recursive: true }, () => fs.appendFile(path.join(dir, `log-${new Date(e.t).toISOString().slice(0, 10)}.txt`), line, (err) => {
      if (err) { this.logHealth.writeErrors++; this.logHealth.lastError = { t: Date.now(), error: err.message }; }
    }));
    return e;
  }

  // Pushes an event to the renderer (and main for MAIN_TYPES). Bursty types are coalesced.
  push(type, data) {
    const ms = COALESCE[type];
    if (!ms) return this.emitEvt(type, data);
    this.pend.set(type, data);
    if (this.pendTimers.has(type)) return;
    const t = setTimeout(() => { this.pendTimers.delete(type); const d = this.pend.get(type); this.pend.delete(type); this.emitEvt(type, typeof d === 'function' ? d() : d); }, ms);
    if (t.unref) t.unref();
    this.pendTimers.set(type, t);
  }
  emitEvt(type, data) {
    try { this.emit('evt', type, data, MAIN_TYPES.has(type)); } catch (e) { if (type !== 'log') this.log('error', `push ${type} failed: ${e.message}`); }
  }

  boot(step, status, detail, label) {
    const ev = { step, status, detail: this.scrub(detail).slice(0, 300), t: clock.serverNow() };
    if (label) ev.label = label;
    this.bootLog.push(ev);
    if (this.bootLog.length > 400) this.bootLog.splice(0, 100);
    this.emitEvt('boot', ev);
    if (status === 'fail' || status === 'warn') this.log(status === 'fail' ? 'error' : 'warn', `boot ${step}: ${detail}`);
  }

  notify(title, body) { this.emit('notify', { title: this.scrub(title).slice(0, 120), body: this.scrub(body).slice(0, 300) }); }

  every(ms, name, fn) {
    const t = setInterval(() => {
      Promise.resolve().then(fn).catch((e) => this.log('error', `${name}: ${e && e.message || e}`));
    }, ms);
    if (t.unref) t.unref();
    this.timers.push(t);
    return t;
  }

  // ---------------------------------------------------------------- start
  async start() {
    if (this.started) return;
    this.started = true;
    this.startedAt = Date.now();
    const log =(src) => (level, msg) => this.log(level === 'debug' ? 'debug' : level, `[${src}] ${msg}`);
    const S = () => this.settings;
    if (this.settingsLoad === 'corrupt' || this.settingsLoad === 'restored') this.log('warn', `settings.json was ${this.settingsLoad}; using ${this.settingsLoad === 'restored' ? 'the backup' : 'defaults'} (see store health)`);

    // --- persistence, journal, control plane
    this.boot('store', 'pending', 'opening the data folder');
    this.store.onError = (name, e) => {
      // REL-3: a file that could not be READ (corrupt on load) is not a failed save.
      const load = !!(e && e.kind === 'load');
      this.log('error', `could not ${load ? 'read' : 'save'} ${name}: ${String(e && e.message || e).slice(0, 160)}`);
      if (Date.now() - this.lastStoreAlert > 10 * MIN) { this.lastStoreAlert = Date.now(); this.alerts && this.alerts.send('risk', load ? 'Unreadable file' : 'Save failed', load ? `AXIOM could not read ${name}; the damaged file was kept aside (see the system log).` : `AXIOM could not save ${name} to disk.`); }
      // REL-2: the window shows unsaved files (risk view -> store.unsaved), not only the SYSTEM LOG.
      if (this.risk) this.push('risk', () => this.riskView());
    };
    this.store.onCorrupt = (info) => { this.audit && this.audit.write('incident', { what: 'store-corrupt', name: info.name, state: info.state, quarantined: info.quarantined, restoredFrom: info.restoredFrom, error: info.error }); };
    this.audit = new Audit(this.dataDir, { now: clock.serverNow, onError: (e) => this.log('error', `journal write failed: ${e.message}`) });
    // UPG-3 / AG-13: state files of the previous build are reported once, never dropped silently.
    try { const lg = importLegacy({ dir: this.dataDir, store: this.store, audit: this.audit }); if (lg.line) this.log('info', lg.line); }
    catch (e) { this.log('warn', `earlier-build files could not be checked: ${String(e && e.message || e).slice(0, 160)}`); }
    http.configureHost('api.hyperliquid.xyz', { perMin: 600 });
    this.boot('store', 'ok', `data folder ready · journal ${this.audit.files().length} month file(s)`);

    // --- persistent knowledge
    this.boot('memory', 'pending', 'loading memory');
    this.memory = new Memory(this.dataDir, { log: log('memory') });
    this.memory.onError = (msg) => this.log('error', `memory: ${msg}`);
    const ms = this.memory.stats();
    this.boot('memory', ms.health.corruptLines || ms.health.unloadedFiles.length ? 'warn' : 'ok', `memory loaded: ${ms.records} records (${ms.verified} verified, ${ms.inferred} inferred) · ${ms.retrieval}${ms.health.corruptLines ? ` · ${ms.health.corruptLines} unreadable line(s) preserved` : ''}`, 'Persistent knowledge');

    // --- market hub (constructed now, started below)
    this.hub = new MarketHub({ dir: this.dataDir, log: log('market'), ...(this.opt.hub || {}) });

    // --- risk infrastructure
    this.boot('risk', 'pending', 'control plane + risk engine');
    // haltOnUncleanShutdown: false. This plane gates the paper books only (live is locked in execution);
    // each live desk (memecoins, overnight, news) has its own gate and per-trade approval.
    this.control = new Control({ store: this.store, audit: this.audit, log: log('control'), haltOnUncleanShutdown: false });
    this.books = {};
    for (const [id, file] of BOOK_DEFS) this.books[id] = new Paper(this.store, this.settings.startEquity, file);
    this.quant = new QuantCache({ hub: this.hub, log: log('quant'), now: clock.serverNow });
    this.risk = new RiskEngine({ getSettings: S, getMarket: () => this.marketView(), getBooks: () => this.books, audit: this.audit, control: this.control, log: log('risk') });
    // --- US stocks (Alpaca data, paper only; separate from the crypto books). SEC EDGAR for company research:
    // the User-Agent carries the contact the user entered (SEC fair-access rule); without it EDGAR stays off.
    this.edgar = new (require('./stocks/edgar').Edgar)({
      dir: require('path').join(this.dataDir || this.store.dir || '.', 'edgar'),
      getUserAgent: () => { const c = this.secretsMap.secContact; return c ? `AXIOM-Terminal ${String(c).trim()}` : null; },
      log: (lvl, msg) => this.log(lvl, msg),
    });
    this.stocks = new (require('./stocks/desk').StockDesk)({ store: this.store, hub: this.hub, edgar: this.edgar, getKeys: () => ({ key: this.secretsMap.alpacaKey, secret: this.secretsMap.alpacaSecret }), killed: () => !!this.control.killed, log: (lvl, msg) => this.log(lvl, msg), audit: (what, d) => { if (this.audit) this.audit.write('decision', { what, ...d }); } });
    // STOCK SWING desk: two long-only paper books on daily bars; Trading 212 read-only (engine/stocks/swing/).
    this.swing = new (require('./stocks/swing/desk').SwingDesk)({
      store: this.store, dataDir: this.dataDir, killed: () => !!this.control.killed,
      getAlpacaKeys: () => ({ key: this.secretsMap.alpacaKey, secret: this.secretsMap.alpacaSecret }),
      getT212Keys: () => ({ key: this.secretsMap.t212Key, secret: this.secretsMap.t212Secret }),
      emit: (type, d) => { if (type === 'alert') { if (this.alerts) this.alerts.send(d.kind, d.title, d.body); } else this.push(type, d); },
      audit: (what, d) => { if (this.audit) this.audit.write('decision', { what, ...d }); }, log: (lvl, msg) => this.log(lvl, msg),
    });
    // MEMECOIN desk (Solana, via Jupiter): paper by default; live only through engine/solana/livegate.js.
    this.meme = new (require('./solana/desk').MemeDesk)({
      store: this.store, dataDir: this.dataDir, getSecret: (n) => this.secretsMap[n] || null, killed: () => !!this.control.killed,
      emit: (type, d) => { if (type === 'alert') { if (this.alerts) this.alerts.send(d.kind, d.title, d.body); } else this.push(type, d); },
      audit: (what, d) => { if (this.audit) this.audit.write('decision', { what, ...d }); }, log: (lvl, msg) => this.log(lvl, msg),
    });
    // CALLOUT SNIPER: buys tokens posted in Telegram channels you pick; paper by default, live only in a
    // session you arm (engine/solana/callouts.js). Telegram is read as you (engine/solana/telegram.js).
    this.sniper = new (require('./solana/callouts').CalloutSniper)({
      store: this.store, desk: this.meme, killed: () => !!this.control.killed, liveAllowed: !this.env.headless,
      emit: (type, d) => { if (type === 'alert') { if (this.alerts) this.alerts.send(d.kind, d.title, d.body); } else this.push('snipe', { ...d, tg: this.tg ? this.tg.status() : null }); },
      audit: (what, d) => { if (this.audit) this.audit.write('decision', { what, ...d }); }, log: (lvl, msg) => this.log(lvl, msg),
    });
    // COPY DESK: copies wallets that buy early and are proven profitable on live on-chain data (the wallet
    // scout) plus wallets you add; paper by default, live only in a session you arm (engine/solana/copy.js).
    this.copy = new (require('./solana/copy').CopyDesk)({
      store: this.store, desk: this.meme, killed: () => !!this.control.killed, liveAllowed: !this.env.headless,
      emit: (type, d) => { if (type === 'alert') { if (this.alerts) this.alerts.send(d.kind, d.title, d.body); } else this.push('copy', d); },
      audit: (what, d) => { if (this.audit) this.audit.write('decision', { what, ...d }); }, log: (lvl, msg) => this.log(lvl, msg),
    });
    this.tg = new (require('./solana/telegram').TgListener)({
      getSecret: (n) => this.secretsMap[n] || null,
      watch: () => new Set(this.sniper.cfg.channels.map((c) => c.id)),
      onMessage: (m) => this.sniper.onMessage(m),
      // The session is a login to the user's Telegram account: it goes to main only (safeStorage), never to the renderer.
      saveSession: (value) => this.emit('savesecret', { name: 'tgSession', value: String(value || '') }),
      emit: () => this.sniper.push(), log: (lvl, msg) => this.log(lvl, msg),
    });
    const cs = this.control.snapshot();
    this.boot('risk', cs.kill.state === 'armed' && !cs.paused ? 'ok' : 'warn', `control plane ${cs.loadState === 'missing' ? 'created' : cs.loadState} · kill switch ${cs.kill.state}${cs.paused ? ` · desk paused (${cs.pause.reason})` : ''} · heartbeat starts with the risk loop (every ${this.opt.tickMs / 1000} s)`, 'Risk infrastructure');

    // --- execution environment
    this.exec = new ExecutionEngine({ risk: this.risk, audit: this.audit, getMids: () => this.hub.mids(), books: this.books, settings: S, market: { ensureBook: (a) => this.ensureMarket(a) }, leadId: 'lead', log: log('exec') });
    this.exec.liveReadiness = () => this.liveReadiness();
    const health = Object.entries(this.books).filter(([, b]) => b.health && b.health.state !== 'ok' && b.health.state !== 'new');
    this.boot('execution', health.length ? 'warn' : 'ok', `paper · ${BOOK_DEFS.length} books (lead ${fmtUsd(this.books.lead.equity({}))}) · live locked: ${LIVE_BLOCKERS.join('; ')}${health.length ? ` · ledger issues: ${health.map(([id, b]) => `${id} ${b.health.state}`).join(', ')}` : ''}`, 'Execution environment');

    // --- AI gateway
    // Every request the gateway sent ends here, failures included. A failed call (refusal, cut off,
    // invalid JSON, broken stream) can be billed but its caller only sees an exception, so it is
    // booked to its agent here (AG-05); successful calls are booked by their callers.
    this.llm = new LLM({ store: this.store, getSettings: () => this.llmSettings(), onRecord: (rec) => {
      try { if (this.registry) this.registry.trackFailedLLM(rec); } catch (e) { this.log('error', `failed LLM call could not be booked to its agent: ${e.message}`); }
      this.audit.write('llm', { ...rec, output: undefined });
    }, log: log('llm') });
    this.llm.setKey(this.secretsMap.anthropic || '');
    this.boot('llm', 'ok', this.llm.ready ? `Claude key present · ${this.settings.llmDailyCapUsd > 0 ? `daily cap $${this.settings.llmDailyCapUsd}` : 'daily cap $0: LLM calls are off, deterministic fallbacks only'} · no call made at startup` : 'no Claude API key: deterministic fallbacks only (no API calls)', 'AI gateway');

    // --- intelligence modules
    this.intel = new IntelStream({ memory: this.memory, log: log('intel') });
    this.news = new News({ dir: this.dataDir, log: log('news'), getAssets: () => this.hub.registry.perps().map((p) => p.coin), getSecrets: () => ({ cryptopanic: this.secretsMap.cryptopanic, xBearer: this.secretsMap.x }), getSettings: () => ({ xQuery: this.settings.xQuery, xAccounts: this.settings.xAccounts }), rssMs: 45e3, cryptopanicMs: 60e3 });
    // Hyperliquid order adapter (the venue under Axiom's perps). API-wallet keys per network; validated on testnet.
    this.hlLive = new (require('./hl/live').HyperliquidLive)({
      getKey: (net) => this.secretsMap[net === 'mainnet' ? 'hlAgentKey' : 'hlAgentKeyTestnet'] || null,
      getAccount: () => this.settings.hlAddress, request: require('./net/http').request, log: (lvl, msg) => this.log(lvl, msg),
    });
    // News trader: Claude reads each headline, the price must confirm, then the 'newsflash' paper book trades.
    this.newstrade = new (require('./newstrade/trader').NewsTrader)({
      hl: this.hlLive, liveReady: () => this.liveReadiness(),
      news: this.news, llm: this.llm, hub: this.hub, exec: this.exec, book: this.books.newsflash, store: this.store, killed: () => !!this.control.killed,
      getModel: () => (this.settings.llmModels && this.settings.llmModels.newsTrade) || 'claude-sonnet-5-5',
      audit: (what, d) => { if (this.audit) this.audit.write('decision', { what, ...d }); }, emit: (type, d) => this.push(type, d),
      alert: (kind, title, body) => { if (this.alerts) this.alerts.send(kind, title, body); }, log: (lvl, msg) => this.log(lvl, msg), now: () => clock.serverNow(),
    });
    // NT desk since 2026-12-15: overnight Nasdaq (buy the close, sell the open). Paper book from Alpaca SIP
    // minute bars; live only on IBKR micro futures through its own gate and your approval of each night.
    // The headless server never trades live. The headline trader above is kept but no longer started.
    const { AlpacaClient } = require('./market/alpaca');
    this.overnight = new (require('./overnight/trader').OvernightTrader)({
      store: this.store, liveAllowed: !this.env.headless,
      alpaca: new AlpacaClient({ getKeys: () => ({ key: this.secretsMap.alpacaKey, secret: this.secretsMap.alpacaSecret }), feed: 'sip' }),
      ibkr: new (require('./ibkr/gateway').IbkrGateway)({ getPort: () => (this.overnight ? this.overnight.cfg.strategy.ibkrPort : 5000), log: (lvl, msg) => this.log(lvl, msg) }),
      getSettings: () => this.settings, killed: () => !!this.control.killed,
      audit: (what, d) => { if (this.audit) this.audit.write('decision', { what, ...d }); }, emit: (type, d) => this.push(type, d),
      alert: (kind, title, body) => { if (this.alerts) this.alerts.send(kind, title, body); }, log: (lvl, msg) => this.log(lvl, msg), now: () => clock.serverNow(),
    });
    // TREND desk (2026-12-18): daily trend following on Hyperliquid perps, majors and memecoin sleeves.
    // Paper only; the strategy with the best out-of-sample evidence (docs/TREND.md).
    this.trend = new (require('./trend/desk').TrendDesk)({
      store: this.store, hub: this.hub, killed: () => !!this.control.killed,
      audit: (what, d) => { if (this.audit) this.audit.write('decision', { what, ...d }); }, emit: (type, d) => this.push(type, d),
      alert: (kind, title, body) => { if (this.alerts) this.alerts.send(kind, title, body); }, log: (lvl, msg) => this.log(lvl, msg), now: () => clock.serverNow(),
    });
    this.account = new Account({ getAddress: () => this.settings.hlAddress, log: log('account') });
    this.whales = new Whales({ dir: this.dataDir, log: log('whales'), getCustomAddrs: () => this.settings.whaleAddrs });
    this.calendar = new Calendar({ dir: this.dataDir, log: log('calendar') });
    this.globalNews = new GlobalNews({ dir: this.dataDir, log: log('globalnews') });
    this.unlocks = new Unlocks({ dir: this.dataDir, log: log('unlocks'), getAssets: () => this.hub.registry.perps().map((p) => p.coin) });
    this.onchain = new OnChain({ dir: this.dataDir, log: log('onchain'), thresholdBtc: this.settings.onchainMinBtc, getPrice: (a) => { const m = this.hub.mids()[a]; return m && !m.stale ? { p: m.p, t: m.t, src: 'Hyperliquid mid' } : null; } });
    this.recorder = new Recorder({ dir: this.dataDir, store: this.store, sample: () => this.recorderSample(), now: clock.serverNow, log: log('recorder') });
    this.alerts = new Alerts({ getSettings: S, getSecrets: () => this.secretsMap, notify: (t, b) => this.notify(t, b), emit: (type, d) => this.push(type, d), audit: this.audit, store: this.store, log: log('alerts') });

    // --- agents and research
    this.registry = new AgentRegistry({ store: this.store, log: (level, msg, key) => this.log(level, msg, key || null) });
    // AG-03: every agent order is checked against the owner's per-agent permissions before risk.
    this.exec.permit = (intent) => this.registry.intentBlock(intent);
    this.research = new ResearchScheduler({
      dir: this.dataDir, registry: this.registry, memory: this.memory, audit: this.audit, settings: () => ({ ...this.settings, researchPauseOnBattery: this.settings.pauseOnBattery }), log: log('research'),
      isIdle: () => this.idleMs >= 300e3, isBusy: () => this.isBusy(), onBattery: () => this.onBattery, hlPerMin: 600, getData: () => this.researchData(),
      handlers: { 'lesson-audit': async () => { const r = await this.lessons.consolidate(); return r && r.summary ? { summary: r.summary } : { summary: r && r.skipped ? `LLM consolidation skipped: ${r.skipped}` : '' }; } },
      ...(this.opt.research || {}),
    });
    this.lessons = new Lessons({ store: this.store, llm: this.llm, memory: this.memory, audit: this.audit, emit: (t, d) => this.push(t, d), log: log('lessons'), trackLLM: (u) => this.registry.trackLLM('orchestrator', u), now: clock.serverNow });
    this.briefing = new Briefing({ store: this.store, llm: this.llm, getFacts: () => this.briefingFacts(), getSettings: S, alert: (k, t, b) => this.alerts.send(k, t, b), emit: (t, d) => this.push(t, d), log: log('briefing'), trackLLM: (u) => this.registry.trackLLM('orchestrator', u) });
    this.sandbox = { lastSlot: 0, model: null, evolved: null, retired: {}, lastExit: {}, ...(this.store.load('sandbox', null) || {}) };

    this.wire();
    this.ctx = this.buildCtx();
    this.loadAgents();

    // --- risk loop starts before the feeds, so the heartbeat and circuit report from the first second
    this.every(this.opt.tickMs, 'risk loop', () => this.riskPass());
    this.riskPass();
    // Feed status, portfolio and trade batches stream from the start: the hub's sockets report
    // connecting -> live as they come up, instead of the renderer holding the pre-start snapshot
    // (every socket 'stopped') until the slower boot steps (quant bars) have finished.
    this.startStreams();

    // --- market data (hub emits market-data, ws-*, global, history)
    try { this.stocks.start(); } catch (e) { this.log('warn', `stocks: ${e.message}`); }
    try { this.meme.start(); } catch (e) { this.log('warn', `meme: ${e.message}`); }
    try { this.copy.start(); } catch (e) { this.log('warn', `copy desk: ${e.message}`); }
    try { this.sniper.start(); if (!this.env.test) this.tg.connect().catch((e) => this.log('warn', `telegram: ${e.message}`)); } catch (e) { this.log('warn', `sniper: ${e.message}`); }
    try { this.swing.start(); } catch (e) { this.log('warn', `swing: ${e.message}`); }
    // The headline news trader is retired (owner's choice, 2026-12-15): its code and records are kept, it is not started.
    try { this.overnight.start(); } catch (e) { this.log('warn', `overnight desk: ${e.message}`); }
    try { this.trend.start(); } catch (e) { this.log('warn', `trend desk: ${e.message}`); }
    try { await this.hub.start(); } catch (e) { this.boot('market-data', 'fail', `market hub failed to start: ${e.message}`); }
    if (this.stopped) return;   // quit arrived during boot: start nothing more
    this.push('universe', this.hub.universe());
    this.push('clock', clock.status());
    this.boot('clock', clock.status().syncedAt ? 'ok' : 'warn', clock.status().syncedAt ? `offset ${clock.status().offsetMs} ms via ${clock.status().source}` : 'exchange clock not synced; using the local clock');

    // --- intelligence network
    for (const m of [this.news, this.whales, this.calendar, this.unlocks, this.globalNews, this.onchain]) { try { m.start(); } catch (e) { this.log('error', `start ${m.constructor.name}: ${e.message}`); } }
    this.boot('news', 'ok', `${this.news.status().sources.filter((x) => !x.disabled && x.configured !== false).length} news sources polling (CryptoPanic ${this.secretsMap.cryptopanic ? 'configured' : 'not configured'}, X ${this.secretsMap.x ? 'configured' : 'not configured'})`);
    this.boot('onchain', 'ok', `mempool.space WS + DefiLlama pollers started (threshold ${this.onchain.thresholdBtc} BTC)`);

    // --- quant engine (features, ATR, correlations)
    this.boot('quant', 'pending', 'loading 1h bars for the most active coins');
    const q = await this.refreshQuant();
    if (this.stopped) return;
    this.boot('quant', q.ok ? (q.failed.length ? 'warn' : 'ok') : 'fail', q.ok ? `features, hourly ATR and correlations ready for ${q.ok} coins${q.failed.length ? ` (${q.failed.length} failed: ${q.failed.slice(0, 2).join('; ')})` : ''}` : `no 1h bars loaded (${q.failed.slice(0, 2).join('; ') || 'no coins listed'}); the risk volatility check fails closed until they load`, 'Quant engine');

    // --- research scheduler
    try {
      this.research.start();
      if (!this.settings.researchEnabled) this.research.pause();
      const rs = this.research.status();
      this.boot('research', 'ok', `${rs.queued} job(s) queued · ${rs.paused ? 'paused (setting)' : 'running'} · worker thread on demand · ${this.research.proposals().filter((p) => p.status === 'pending').length} pending proposal(s)`, 'Research scheduler');
    } catch (e) { this.boot('research', 'fail', `research scheduler did not start: ${e.message}`, 'Research scheduler'); }

    this.registry.start();
    this.startTimers();
    this.settleFunding('startup');
    this.loadFunding().catch((e) => this.log('warn', `predictedFundings: ${e.message}`));
    const fails = this.bootLog.filter((b) => b.status === 'fail').map((b) => b.step);
    this.boot('ready', fails.length ? 'warn' : 'ok', fails.length ? `engine started with failures: ${[...new Set(fails)].join(', ')}` : 'engine started');
  }

  startStreams() {
    this.every(200, 'trades flush', () => this.flushTrades());
    this.every(1000, 'feeds', () => this.push('feeds', this.feeds()));
    this.every(2000, 'portfolio', () => this.push('portfolio', this.portfolio()));
  }

  startTimers() {
    this.every(60e3, 'clock', () => this.push('clock', clock.status()));
    this.every(60e3, 'macro', () => this.push('macro', this.macro()));
    this.every(5 * MIN, 'funding settlement', () => this.settleFunding('timer'));
    this.every(10 * MIN, 'reconcile', () => { const r = this.exec.reconcile(); if (!r.ok) this.log('warn', `reconcile: ${r.issues.length} issue(s): ${r.issues.slice(0, 3).join('; ')}`); });
    this.every(10 * MIN, 'quant refresh', () => this.refreshQuant());
    this.every(10 * MIN, 'predictedFundings', () => this.loadFunding());
    this.every(60e3, 'sandbox strategies', () => this.sandboxTick());
    this.every(5 * MIN, 'briefing', () => this.briefing.check());
    this.every(24 * HOUR, 'memory compaction', async () => { const r = await this.memory.compact({ archiveBefore: Date.now() - 180 * 24 * HOUR }); this.log('info', `memory compacted: ${JSON.stringify(r).slice(0, 200)}`); });
    this.recorder.start(60e3);
    this.push('macro', this.macro());
  }

  // ---------------------------------------------------------------- wiring
  wire() {
    const H = this.hub;
    H.on('boot', (b) => { this.bootLog.push(b); this.emitEvt('boot', b); });
    H.on('mids', (d) => { this.push('mids', d); this.evalAlertsSoon(); });
    H.on('ctx', (d) => { this.push('ctx', d); if (Date.now() - (this.listingsAt || 0) > 60e3) { this.listingsAt = Date.now(); try { this.trackListings(); } catch (e) { this.log('warn', `listings: ${e.message}`); } } });
    H.on('global', (g) => this.push('global', g));
    for (const ev of ['markets', 'sectors']) H.on(ev, () => this.push('universe', () => this.hub.universe()));
    // Intel items are forwarded by the agent that owns their kind (A02 news, A01 macro, A05 on-chain,
    // whale and unlock items). When that agent module is not loaded, the core forwards them itself so
    // observed facts still reach the stream (the stream dedupes by id either way).
    const intelFrom = (owner) => (items) => { if (!this.agentMods[owner]) this.intel.add(items); };
    this.news.on('intel', (items) => {
      intelFrom('news')(items);
      // A02 writes the news-reaction study lines; without it the recorder does.
      if (!this.agentMods.news) { try { this.recorder.recordNews(items); } catch (e) { this.log('warn', `recorder news: ${e.message}`); } }
      for (const it of items || []) if (it && it.severity === 'high' && it.observed && clock.serverNow() - it.t < HOUR) this.alerts.send('news', 'High-impact news', it.title);
    });
    this.whales.on('intel', (items) => { intelFrom('onchain')(items); for (const it of items || []) if (it && it.severity === 'high') this.alerts.send('whale', it.title, it.source); });
    this.whales.on('whales', (v) => this.push('whales', v));
    this.calendar.on('intel', intelFrom('market'));
    this.calendar.on('calendar', (v) => this.push('calendar', v));
    this.unlocks.on('intel', intelFrom('onchain'));
    // Security incidents and ETF flows go straight to the stream (no agent owns them); a large incident also alerts.
    this.globalNews.on('intel', (items) => { this.intel.add(items); for (const it of items || []) if (it && it.severity === 'high' && it.kind === 'risk') this.alerts.send('news', it.title, it.source); });
    this.unlocks.on('unlocks', (v) => this.push('unlocks', v));
    this.onchain.on('intel', intelFrom('onchain'));
    for (const ev of ['onchain', 'stablecoins', 'tvl', 'fees']) this.onchain.on(ev, () => this.push('onchain', () => this.onchainView()));
    this.intel.on('intel', (batch) => this.push('intel', batch));

    this.registry.on('update', (list) => this.push('agents', list));   // the registry logs task failures itself

    this.control.on('change', () => this.push('risk', () => this.riskView()));
    this.control.on('kill', (e) => {
      this.alerts.send('risk', 'Kill switch tripped', `${e.reason} (by ${e.by})`);
      // A06 publishes kill trips as 'risk' Intel items; without it the core does.
      if (!this.agentMods.risk) this.intel.add({ id: `risk:kill:${e.t}`, t: e.t, kind: 'risk', title: `Kill switch tripped: ${e.reason}`, assets: [], severity: 'high', source: 'AXIOM risk engine', observed: true, agent: 'A06' });
    });
    // TRD-V6: a sandbox book frozen by the drawdown limit is announced, not silent.
    this.control.on('ddhalt', (e) => {
      if (e.on) {
        this.log('warn', `sandbox book ${e.book} halted: ${e.reason}`, 'risk');
        this.alerts.send('risk', 'Sandbox book halted by drawdown', `${e.book}: ${e.reason}. Re-base it in PORTFOLIO > Track record to let it trade again.`);
      } else this.log('info', `sandbox book ${e.book}: drawdown halt cleared`, 'risk');
      this.push('portfolio', this.portfolio());
    });
    this.control.on('halt', (e) => this.alerts.send('risk', 'Daily loss limit hit', `${e.book}: ${e.reason}. New entries in that book are blocked until the next UTC day.`));
    this.risk.on('breaker', (b) => { this.push('risk', () => this.riskView()); if (b.open) this.alerts.send('risk', `Risk stage ${b.stage} breaker open`, b.error || ''); });
    this.risk.on('stageError', (s) => { this.push('risk', () => this.riskView()); if (s.consecutive === 1) this.alerts.send('risk', `Risk stage ${s.stage} failed`, s.error); });

    this.exec.on('orders', (o) => { this.push('orders', o); this.push('execStats', o.stats); });
    this.exec.on('fill', ({ order, position, book }) => {
      const p = position;
      if (!p) return;
      const bk = book || (order && order.book) || 'lead';
      this.log('info', `${bk}: ${p.side.toUpperCase()} ${p.coin} ${p.lev}x filled at ${+p.entry.toPrecision(6)} (margin $${p.margin.toFixed(0)})`, bk === 'lead' ? 'execution' : null);
      if (bk === 'lead') {
        // Discord gets the full trade card; desktop and Telegram keep the one-line alert.
        const card = this.alerts.tradeCard('open', p, { book: bk });
        this.alerts.send('trade', `Opened ${p.side.toUpperCase()} ${p.coin} ${p.lev}x`, `Filled at ${+p.entry.toPrecision(6)}. ${(p.meta && p.meta.thesis) || ''}`, { discord: !card.sent });
      }
      this.updateFocus(true);
    });
    this.exec.on('closed', ({ book, trade }) => this.onClosed(book, trade));
    this.exec.on('partial', ({ book, position, ev }) => { if (book === 'lead' && position) this.alerts.tradeCard('partial', { position, ev }, { book }); });
    this.exec.on('reject', (r) => this.log('info', `order ${r.intentId} rejected: ${String(r.reason).slice(0, 200)}`, 'risk'));

    const R = this.research;
    for (const ev of ['queue', 'job', 'result']) R.on(ev, () => this.push('research', () => this.researchView()));
    R.on('progress', (p) => { this.push('btProgress', p.msg); this.push('research', () => this.researchView()); });
    R.on('proposals', (list) => this.push('proposals', list));
    R.on('proposal', (p) => { this.log('info', `research proposal: ${p.summary}`, 'research'); this.alerts.send('risk', 'Research proposal needs your decision', p.summary); });
    R.on('model', (m) => { this.lastModel = m; this.push('model', m); });
    R.on('evolution', (e) => { this.lastEvolution = e; this.push('evolution', e); });
    R.on('sandbox', (ev) => this.applySandbox(ev));
    R.on('job-error', (e) => this.log('warn', `research job ${e.job && e.job.kind} failed: ${e.error}`, 'research'));
    R.on('result', (r) => { if (r && r.job) this.push('researchResult', { job: { id: r.job.id, kind: r.job.kind }, result: r.result }); });

    this.llm.on('budget', (b) => {
      // Cap set to 0 by the owner: Claude is switched off on purpose. Not a breach, so no alert.
      if (b.off) { this.log('info', 'Claude calls are off: the daily LLM spend cap is $0. Deterministic fallbacks continue.'); this.push('settings', () => this.publicSettings()); return; }
      this.log('warn', `Claude daily spend cap reached ($${b.dayCost.toFixed(2)} of $${b.cap}); LLM work paused until 00:00 UTC or until the cap is raised`);
      this.alerts.send('risk', 'Claude spend cap reached', `$${b.dayCost.toFixed(2)} of $${b.cap} today. LLM work is paused; deterministic fallbacks continue.`);
      this.push('settings', () => this.publicSettings());
    });
    this.llm.on('budget-cleared', () => this.push('settings', () => this.publicSettings()));
  }

  // Optional agent hooks (a09.cycle, a06.tick, a07.tick, a02.ingest). Errors are logged, never thrown.
  hook(key, method, arg, { minGapMs = 0 } = {}) {
    const m = this.agentMods[key];
    if (!m || typeof m[method] !== 'function') return undefined;
    if (minGapMs) {
      const k = `${key}.${method}`;
      this.hookAt = this.hookAt || {};
      if (Date.now() - (this.hookAt[k] || 0) < minGapMs) return undefined;
      this.hookAt[k] = Date.now();
    }
    try {
      const r = m[method](arg);
      if (r && typeof r.catch === 'function') r.catch((e) => this.log('error', `${key}.${method} failed: ${e && e.message || e}`, key));
      return r;
    } catch (e) { this.log('error', `${key}.${method} failed: ${e && e.message || e}`, key); return undefined; }
  }

  // ---------------------------------------------------------------- agent context and modules
  buildCtx() {
    const self = this;
    const ctx = {
      dataDir: this.dataDir,
      settings: () => self.settings,
      setSettings: (patch) => self.setSettings(patch, 'agent'),
      secrets: () => ({ ...self.secretsMap }),
      emit: (type, data) => self.push(String(type), data),
      notify: (title, body) => self.alerts.send('agent', title, body),
      log: (agentKey, level, msg) => self.log(level, msg, agentKey),
      intel: (item) => self.intel.add(item),
      hub: this.hub, onchain: this.onchain, news: this.news, whales: this.whales, calendar: this.calendar, unlocks: this.unlocks,
      registry: this.registry, memory: this.memory, audit: this.audit, control: this.control, risk: this.risk, execution: this.exec,
      orders: this.exec.om, books: this.books, research: this.research, llm: this.llm, clock, http,
      isIdle: () => self.idleMs >= 300e3, isBusy: () => self.isBusy(), recorder: this.recorder,
      // Extras beyond the fixed contract (read-only helpers the agents may use):
      quant: this.quant, lessons: this.lessons, alerts: this.alerts, intelStream: this.intel,
      coinSentiment: (coin) => self.coinSentiment(coin), leadBookId: 'lead',
      // RV-3: set when the user approved a research proposal to stop using the lead desk's rules.
      leadRulesRetired: () => self.sandbox.leadRulesRetired || null,
    };
    Object.defineProperty(ctx, 'global', { enumerable: true, get: () => self.hub._global || null });
    return ctx;
  }

  loadAgents() {
    const dir = this.opt.agentsDir;
    let files = [];
    try { files = fs.readdirSync(dir).filter((f) => /^a0[1-9]-[\w-]+\.js$/.test(f)).sort(); } catch (e) { this.log('error', `agents folder unreadable: ${e.message}`); }
    const loaded = [], failed = [];
    for (const f of files) {
      try {
        const mod = require(path.join(dir, f));
        if (!mod || typeof mod.create !== 'function') throw new Error('module does not export create(ctx)');
        const inst = mod.create(this.ctx);
        if (!inst || !inst.def || !inst.def.key) throw new Error('create(ctx) did not return { def } with a key');
        this.registry.define(inst.def);
        this.agentMods[inst.def.key] = inst;
        loaded.push({ file: f, id: inst.def.id, key: inst.def.key });
      } catch (e) {
        const msg = String(e && e.message || e).split('\n')[0].slice(0, 200);
        failed.push({ file: f, error: msg });
        this.boot(`agent-${f.replace(/\.js$/, '')}`, 'fail', `${f}: ${msg}`, `Agent module ${f}`);
      }
    }
    const have = new Set(loaded.map((x) => x.id));
    const missing = [];
    for (const [id, key, name, role, llm] of AGENT_SLOTS) {
      if (have.has(id) || this.registry.agents.has(key)) continue;
      const f = failed.find((x) => x.file.startsWith(`${id.toLowerCase()}-`));
      const why = f ? `module ${f.file} failed to load: ${f.error}` : `no engine/agents/${id.toLowerCase()}-*.js module`;
      this.registry.define({ id, key, name, role, sources: [], freqMs: null, llm, run: null });
      // A08's work comes from the research scheduler (registry.task), so its slot stays usable.
      if (key !== 'research') this.registry.setDisabled(key, why);
      missing.push(`${id} (${why})`);
    }
    this.agentLoad = { loaded, failed, missing };
    // AG-09: a frequency saved earlier in the AI Command Center is the one in force; Settings shows it.
    for (const key of Object.values(CYCLE_AGENTS)) { try { this.syncCycleSetting(key, 'system'); } catch (e) { this.log('warn', `cycle setting for ${key}: ${e.message}`); } }
    const n = loaded.length;
    this.boot('agents', failed.length || missing.length ? (n ? 'warn' : 'fail') : 'ok',
      `${this.registry.agents.size} agents defined · ${n}/${AGENT_SLOTS.length} modules loaded${failed.length ? ` · ${failed.length} failed` : ''}${missing.length ? ` · unavailable: ${missing.map((m) => m.split(' ')[0]).join(', ')}` : ''}`, 'Intelligence network');
  }

  isBusy() {
    const o = this.registry && this.registry.agents.get('orchestrator');
    return !!((this.exec && this.exec.inFlight.size) || (o && o.busy));
  }

  // ---------------------------------------------------------------- market view for risk
  marketView() {
    const now = Date.now();
    if (this._mk && now - this._mk.at < 200) return this._mk.v;
    const v = {
      meta: this.hub.meta(), mids: this.hub.mids(), ctx: this.hub.ctx(), feeds: this.hub.feeds(),
      book: (a) => this.bookFor(a), corr: (a, b) => this.quant.corr(a, b), atr1h: (a) => this.quant.atr1h(a),
    };
    this._mk = { at: now, v };
    return v;
  }

  bookFor(asset) {
    const b = this.hub.book(asset);
    if (b) return b;
    const c = this.restBooks.get(asset);
    return c && clock.serverNow() - c.t <= 30e3 ? c : null;
  }

  // Called by ExecutionEngine.submit before the risk check: a fresh order book (REST l2Book when the
  // coin is not streaming) and 1h bars for the volatility check. Failures are reported, never faked.
  async ensureMarket(asset) {
    const errs = [];
    await Promise.all([
      (async () => {
        if (this.hub.book(asset)) return;
        const c = this.restBooks.get(asset);
        if (c && clock.serverNow() - c.t < 5000) return;
        const d = await http.hlInfo({ type: 'l2Book', coin: asset }, { timeoutMs: 6000, retries: 1 });
        if (!d || !Array.isArray(d.levels)) throw new Error('l2Book returned no levels');
        const lv = (side) => (side || []).map((l) => [+l.px, +l.sz]).filter(([p, q]) => p > 0 && q > 0);
        this.restBooks.set(asset, { k: `hl:${asset}`, bids: lv(d.levels[0]), asks: lv(d.levels[1]), t: Number(d.time) || clock.serverNow(), r: Date.now(), src: 'hl-rest l2Book' });
        this._mk = null;
      })().catch((e) => errs.push(`book: ${e.message}`)),
      this.quant.ensure(asset).catch((e) => errs.push(`1h bars: ${e.message}`)),
    ]);
    if (errs.length) throw new Error(errs.join('; '));
  }

  // ---------------------------------------------------------------- risk loop
  riskPass() {
    let res;
    try { res = this.exec.tick(); }
    catch (e) {
      // exec.tick never throws by design; if it ever does, it is a failed pass (no heartbeat).
      this.log('error', `risk loop exception: ${e.stack || e.message}`);
      this.risk.noteRiskError(e);
      res = { ok: false, error: e.message, closed: [], unpriced: [] };
    }
    this.push('risk', () => this.riskView());
    this.updateFocus(false);
    return res;
  }

  // Selected coin + open positions + working orders stream bbo/l2Book (fresh prices for stops and the
  // risk engine's depth checks).
  updateFocus(force) {
    if (!this.hub || !this.hub.started) return;
    const set = new Set(this.focusSel || ['BTC']);
    for (const b of Object.values(this.books)) { for (const c of Object.keys(b.s.positions)) set.add(c); for (const o of b.s.orders || []) set.add(o.coin); }
    const list = [...set].slice(0, 30);
    const key = list.sort().join(',');
    if (!force && key === this.lastFocus) return;
    this.lastFocus = key;
    try { this.hub.focus(list); } catch (e) { this.log('warn', `focus: ${e.message}`); }
  }

  setFocus(assets) { this.focusSel = assets.slice(0, 5); this.updateFocus(true); return { ok: true, focus: this.lastFocus.split(',').filter(Boolean) }; }
  setWatch(assets) {
    const held = new Set();
    for (const b of Object.values(this.books)) for (const c of Object.keys(b.s.positions)) held.add(c);
    const list = [...new Set([...assets, ...held])].slice(0, 80);
    const set = this.hub.watch(list);
    // A01/A04 include the on-screen watchlist in their scope (settings.watchlist).
    const wl = assets.slice(0, 60);
    if (JSON.stringify(wl) !== JSON.stringify(this.settings.watchlist || [])) { this.settings = { ...this.settings, watchlist: wl }; this.store.save('settings', this.settings); }
    return { ok: true, watched: Array.isArray(set) ? set.length : list.length };
  }

  settleFunding(why) {
    if (!this.exec) return;
    this.exec.settleFunding((coin, from) => this.hub.fundingHistory(coin, from)).then((s) => {
      if (s.applied) this.log('info', `funding: ${s.applied} settled hour(s) charged (${why})`);
    }).catch((e) => this.log('error', `funding settlement failed: ${e.message}`));
  }

  async refreshQuant() {
    const ctx = this.hub.ctx();
    const top = Object.entries(ctx).filter(([, c]) => !c.stale).sort((a, b) => (b[1].volUsd || 0) - (a[1].volUsd || 0)).slice(0, 18).map(([c]) => c);
    const held = new Set();
    for (const b of Object.values(this.books)) { for (const c of Object.keys(b.s.positions)) held.add(c); for (const o of b.s.orders || []) held.add(o.coin); }
    const coins = [...new Set(['BTC', ...top, ...held, ...(this.focusSel || [])])];
    const r = await this.quant.refresh(coins);
    this.push('corr', this.quant.matrix(top.slice(0, 16)));
    this._mk = null;
    return r;
  }

  // ---------------------------------------------------------------- closed trades
  onClosed(book, t) {
    if (!t) return;
    this.sandbox.lastExit[`${book}:${t.coin}`] = Date.now();
    this.saveSandbox();
    const how = String(t.reason || '').replace(/_/g, ' ');
    const line = `${book}: closed ${t.side.toUpperCase()} ${t.coin} (${how}) ${t.pnl >= 0 ? '+' : ''}$${t.pnl.toFixed(2)} (${t.pnlPct.toFixed(1)}% on margin)${t.gapLossUsd > 0 ? `, gap loss $${t.gapLossUsd.toFixed(2)}` : ''}`;
    this.log(t.pnl >= 0 ? 'info' : 'warn', line, book === 'lead' ? 'execution' : null);
    // A07 records closes in memory; without it the core does.
    if (!this.agentMods.execution) try {
      this.memory.add({ kind: 'trade', source: 'paper ledger', agent: book === 'lead' ? 'A09' : 'A08', asset: t.coin, text: line, evidence: [`entry ${t.entry}`, `exit ${t.exit}`, `fees ${(t.fees || 0).toFixed(2)}`], conditions: { side: t.side, book, reason: t.reason, regime: (t.meta && t.meta.regime) || null }, verified: true, outcome: { result: t.pnl > 0 ? 'win' : 'loss', pnlPct: t.pnlPct, summary: how }, provenance: { intentId: t.meta && t.meta.intent ? t.meta.intent.id : null, positionId: t.id } });
    } catch (e) { this.log('warn', `trade not stored in memory: ${e.message}`); }
    if (book !== 'lead') return;
    const card = this.alerts.tradeCard('close', t, { book });
    this.alerts.send(['stop', 'liquidated', 'breakeven', 'trailing_stop'].includes(t.reason) ? 'stop' : 'trade', `${t.pnl >= 0 ? 'Win' : 'Loss'}: ${t.side} ${t.coin} ${t.pnl >= 0 ? '+' : ''}$${t.pnl.toFixed(2)}`, `Closed by ${how}.`, { discord: !card.sent });
    this.lessons.credit(t);
    if (t.reason !== 'reversed') this.lessons.review(t, { bookId: book }).catch((e) => this.log('error', `trade review failed: ${e.message}`));
  }

  // ---------------------------------------------------------------- sandbox strategy books
  // Two kinds of sandbox books, never the lead desk:
  // - the rule strategies (composite, adaptive, momentum, news, meanrev) trade here, in the core, on
  //   the research decision clock so they can be ranked like for like with the backtests;
  // - validated research candidates (books 'model' and 'evolved') are traded by A08's shadowCycle(),
  //   which the core calls every minute (it gates itself per 4-hour slot).
  // Research can retire a rule strategy (walk-forward, on a loss at t <= -2); it then stops opening
  // positions, and its open positions keep their stops and targets. A retired book stays in the
  // walk-forward list (researchData) and is reinstated when a later re-test holds again (RV-2).
  saveSandbox() { this.store.save('sandbox', this.sandbox); }

  applySandbox(ev) {
    if (!ev || !ev.id || !SANDBOX_RULES.includes(ev.id)) return;   // candidates are A08's
    const id = ev.id;
    if (ev.action === 'retire') {
      this.sandbox.retired[id] = { t: Date.now(), reason: String(ev.reason || '').slice(0, 300), job: ev.job || null };
      const c = this.exec.cancelAll(`sandbox ${id} retired by research`, 'A08', { book: id });
      this.log('info', `sandbox rule strategy ${id} retired: ${String(ev.reason || '').slice(0, 160)}${c.cancelled ? ` (${c.cancelled} working order(s) cancelled)` : ''}`, 'research');
    } else if (ev.action === 'promote') {
      delete this.sandbox.retired[id];
      this.log('info', `sandbox rule strategy ${id} reinstated: ${String(ev.reason || '').slice(0, 160)}`, 'research');
    } else return;
    this.saveSandbox();
    this.push('portfolio', this.portfolio());
  }

  // Whether a sandbox book is trading. Rule books: on unless retired or disabled in settings; the
  // composite book only with a Claude key (without one, A09 trades the composite rules on the lead
  // desk and a second identical book would add nothing). Candidate books: A08 decides.
  sandboxActive(id) {
    if (id === 'lead') return true;
    if (SANDBOX_RULES.includes(id)) return this.ruleBookEnabled(id) && !this.sandbox.retired[id];
    const a08 = this.agentMods.research;
    if (!a08 || typeof a08.shadows !== 'function') return false;
    try { return a08.shadows().some((s) => s.id === id && s.status === 'active'); } catch { return false; }
  }

  // A rule book that would trade if research had not retired it (settings and the composite rule).
  ruleBookEnabled(id) {
    return SANDBOX_RULES.includes(id) && !!this.settings.sandboxEnabled && (id !== 'composite' || !!(this.llm && this.llm.ready));
  }

  async sandboxTick() {
    this.hook('research', 'shadowCycle');
    const every = strategy.PACE.rulesEveryMin * MIN;
    const slot = Math.floor(clock.serverNow() / every);
    if (slot === this.sandbox.lastSlot) return null;
    // The first slot after a fresh install waits for the next UTC boundary (same clock as the backtests).
    const first = !this.sandbox.lastSlot;
    this.sandbox.lastSlot = slot;
    this.saveSandbox();
    return first ? null : this.runRules(slot);
  }

  async runRules(slot) {
    const mids = this.hub.mids(), ctx = this.hub.ctx();
    const newsLive = this.newsLive();
    const top = Object.entries(ctx).filter(([, c]) => !c.stale).sort((a, b) => (b[1].volUsd || 0) - (a[1].volUsd || 0)).slice(0, 18).map(([c]) => c);
    const rows = top.map((coin) => {
      const f = this.quant.features(coin);
      const c = ctx[coin];
      return { coin, parts: strategy.parts(f, { fundingApr: c.fundingApr ?? null, chg24h: c.chg24h ?? null }, newsLive ? this.coinSentiment(coin) : null), feat: f, ms: null };
    }).filter((r) => r.feat);
    const summary = [];
    if (!rows.length) { this.log('warn', 'sandbox rule strategies: no coin has fresh 1h features; no decisions this slot', 'research'); return ['no fresh features']; }
    for (const id of SANDBOX_RULES) {
      if (!this.books[id] || !this.sandboxActive(id)) continue;
      if (id === 'news' && !newsLive) { summary.push('news: skipped (no news source live)'); continue; }
      const book = this.books[id];
      const cool = strategy.PACE.cooldownH * HOUR;
      let decisions;
      try {
        decisions = strategy.decide(id, strategy.FIXED_WEIGHTS.w, rows, book.s.positions, Date.now(), { stopMult: strategy.PACE.stopMult, minStop: strategy.PACE.minStop, maxHoldH: strategy.PACE.maxHoldH, gate: this.settings.regimeFilter, blocked: (c) => Date.now() - (this.sandbox.lastExit[`${id}:${c}`] || 0) < cool });
      } catch (e) { this.log('error', `sandbox ${id}: decide failed: ${e.message}`, 'research'); continue; }
      let placed = 0, closed = 0;
      const refused = [];
      for (const d of decisions) {
        if (d.action === 'close') {
          const r = this.exec.closePosition(id, d.coin, 'rule', 'rules', { ruleThesis: d.thesis });
          if (r.ok) closed++; else refused.push(`${d.coin} close: ${r.reason}`);
          continue;
        }
        const m = mids[d.coin];
        if (!m || m.stale || !(m.p > 0)) { refused.push(`${d.coin}: no fresh price`); continue; }
        const side = d.action === 'open_long' ? 'long' : 'short', dir = side === 'long' ? 1 : -1;
        const limit = this.settings.entryMode !== 'market';
        const ref = limit ? m.p * (1 - dir * strategy.LIMIT_OFFSET) : m.p;
        const stop = +(ref * (1 - dir * d.stop_pct / 100)).toPrecision(6);
        const intent = {
          id: `rule-${id}-${slot}-${d.coin}`, t: clock.serverNow(), env: 'paper', strategyId: id, agentIds: ['rules'], asset: d.coin, side,
          entry: limit ? { type: 'limit', price: +ref.toPrecision(6) } : { type: 'market', price: null },
          stop, targets: [+(ref * (1 + dir * d.take_profit_pct / 100)).toPrecision(6)], invalidation: { price: stop, rule: `stop ${d.stop_pct.toFixed(2)}% (volatility-scaled)` },
          lev: d.leverage, confidence: d.confidence, rationale: `[rules ${id}] ${d.thesis}`, evidence: [...(d.drivers || []).map((x) => `driver: ${x}`), d.score != null ? `score ${Number(d.score).toFixed(3)}` : null].filter(Boolean),
          horizonH: strategy.PACE.maxHoldH, meta: { decidedBy: 'rules', profile: id, regime: (rows.find((r) => r.coin === d.coin) || {}).feat?.regime || null },
        };
        const r = await this.exec.submit(intent);
        if (r.ok) placed++; else refused.push(`${d.coin}: ${String(r.reason).slice(0, 120)}`);
      }
      summary.push(`${id}: ${decisions.length} decision(s), ${placed} accepted, ${closed} closed${refused.length ? `, ${refused.length} refused` : ''}`);
    }
    this.log('info', `sandbox rule strategies (UTC ${new Date(slot * strategy.PACE.rulesEveryMin * MIN).toISOString().slice(11, 16)} decision): ${summary.join('; ') || 'no active rule books'}`);
    return summary;
  }

  // ---------------------------------------------------------------- new listings
  // Perps that appear in Hyperliquid meta after the first run. The time is when AXIOM first saw the
  // listing (Hyperliquid meta has no listing date), and the item says so (audit MD-5).
  trackListings() {
    const perps = this.hub.registry.perps().map((p) => p.coin);
    if (!perps.length) return [];
    const L = this.listings || (this.listings = { seen: {}, seeded: false, ...(this.store.load('listings', null) || {}) });
    const fresh = [];
    const now = clock.serverNow();
    for (const c of perps) if (!(c in L.seen)) { L.seen[c] = L.seeded ? now : 0; if (L.seeded) fresh.push(c); }
    if (!L.seeded || fresh.length) { L.seeded = true; this.store.save('listings', L); }
    for (const c of fresh.slice(0, 10)) {
      this.intel.add({ id: `listing:${c}`, t: now, kind: 'anomaly', title: `New Hyperliquid perp listed: ${c}`, body: `First seen in Hyperliquid meta at ${new Date(now).toISOString().slice(0, 16)} UTC (meta carries no listing time).`, assets: [c], severity: 'notable', source: 'Hyperliquid meta', observed: true, agent: 'A01' });
      this.alerts.send('news', `New listing: ${c}`, 'A new perpetual appeared in Hyperliquid meta.');
      this.log('info', `new Hyperliquid listing: ${c}`, 'market');
    }
    return fresh;
  }
  newListings() {
    const cut = clock.serverNow() - 14 * 24 * HOUR;
    return Object.entries((this.listings && this.listings.seen) || {}).filter(([, t]) => t > cut).map(([coin, t]) => ({ coin, firstSeenAt: t })).sort((a, b) => b.firstSeenAt - a.firstSeenAt);
  }

  // ---------------------------------------------------------------- news sentiment per coin
  newsLive() {
    try { return this.news.status().sources.some((s) => !s.disabled && s.configured !== false && s.state === 'live'); } catch { return false; }
  }
  // Decayed sentiment x impact of scored stories in the last 8 h; null when no news source is live
  // (unknown), 0 when live with no scored story for the coin.
  coinSentiment(coin) {
    if (!this.newsLive()) return null;
    const now = clock.serverNow();
    let s = 0;
    for (const it of this.intel.list(400, { kind: 'news', asset: coin, since: now - 8 * HOUR })) {
      const sc = it.meta && it.meta.score;
      if (!sc || !Number.isFinite(sc.sentiment) || !Number.isFinite(sc.impact)) continue;
      const age = Math.max(0, (now - it.t) / HOUR);
      s += sc.sentiment * sc.impact * Math.pow(0.5, age / 2);
    }
    return Math.max(-1, Math.min(1, s));
  }

  // ---------------------------------------------------------------- recorder sample
  recorderSample() {
    const mids = this.hub.mids(), ctx = this.hub.ctx(), now = clock.serverNow();
    const top = Object.entries(ctx).filter(([, c]) => !c.stale).sort((a, b) => (b[1].volUsd || 0) - (a[1].volUsd || 0)).slice(0, 30).map(([c]) => c);
    const newsLive = this.newsLive();
    return top.map((coin) => {
      const m = mids[coin], c = ctx[coin], f = this.quant.features(coin);
      const wb = this.whales.bias(coin);
      const bk = this.bookFor(coin);
      let imb = null;
      if (bk && bk.bids && bk.asks) { const top10 = (side) => side.slice(0, 10).reduce((a, [p, q]) => a + p * q, 0); const b = top10(bk.bids), a = top10(bk.asks); imb = b + a > 0 ? (b - a) / (b + a) : null; }
      const parts = f ? strategy.parts(f, { fundingApr: c.fundingApr, chg24h: c.chg24h }, newsLive ? this.coinSentiment(coin) : null) : null;
      return {
        coin, px: m && !m.stale ? m.p : null, pxT: m ? m.t : null, fundingApr: c.fundingApr ?? null, oiUsd: c.oiUsd ?? null, ctxT: c.t,
        news: parts ? parts.news : null, newsT: newsLive ? now : null, whale: wb ? wb.value : null, whaleT: wb ? wb.t : null,
        imbalance: imb, bookT: bk ? bk.t : null, score: parts ? strategy.score(parts, strategy.FIXED_WEIGHTS.w) : null, regime: f ? f.regime : null, featT: f ? f.asOf : null,
      };
    });
  }

  // ---------------------------------------------------------------- research data
  researchData() {
    const strategies = [];
    // Sandbox rule books: the ones trading, and the ones research retired (RV-2: still re-tested,
    // flagged retired, so a book that holds again is reinstated instead of staying off for good).
    for (const id of SANDBOX_RULES) {
      if (!this.ruleBookEnabled(id)) continue;
      strategies.push({ id, name: strategy.PROFILES[id].name, kind: 'rule', profile: id, since: null, lead: false, ...(this.sandbox.retired[id] ? { retired: true } : {}) });
    }
    // RV-3: the rules the lead desk itself trades. Without a Claude key A09 decides with the
    // composite rules (LEAD_RULES), so they are re-validated as the lead strategy: a failure files a
    // 'retire-lead-strategy' proposal. Once the user has retired them they stay in the list (also
    // with a key, where they are only A09's fallback) so research can propose bringing them back.
    const leadOff = this.sandbox.leadRulesRetired || null;
    if (leadOff || !(this.llm && this.llm.ready)) strategies.push({ id: LEAD_RULES, name: `${strategy.PROFILES[LEAD_RULES].name} (lead desk)`, kind: 'rule', profile: LEAD_RULES, since: null, lead: true, ...(leadOff ? { retired: true } : {}) });
    const a08 = this.agentMods.research;
    if (a08 && typeof a08.strategies === 'function') { try { strategies.push(...a08.strategies()); } catch (e) { this.log('warn', `A08 strategies(): ${e.message}`); } }
    const a03 = this.agentMods.quant;
    let model = null;
    try { model = a03 && typeof a03.model === 'function' ? a03.model() : null; } catch { model = null; }
    const rs = this.recorder.status();
    return { settings: this.settings, strategies, recorder: { since: rs.since, hours: rs.hours }, lessons: this.lessons.stats(), model: model || this.lastModel || null };
  }

  // Applies an approved proposal's action. Returns what changed; approvals with no automatic effect
  // in this build say so rather than claiming a change.
  applyProposal(p) {
    const a = p && p.action;
    if (!a || !a.type) return { applied: false, note: 'proposal carries no action' };
    const keep = (k, v) => { this.sandbox.approved = this.sandbox.approved || {}; this.sandbox.approved[k] = { ...v, proposal: p.id, approvedAt: Date.now() }; this.saveSandbox(); };
    switch (a.type) {
      case 'retire-lesson': { const r = this.lessons.retire(a.lid, `research proposal ${p.id} approved`, 'user'); return { applied: !!r.ok, note: r.reason || `lesson #${a.lid} retired` }; }
      case 'retire-strategy':
        // RV-3: a proposal about the lead desk's own rules changes the lead desk (A09 stops opening
        // positions from them), never a sandbox book that happens to share the profile's name.
        if (a.lead === true || p.kind === 'retire-lead-strategy') {
          if (a.id !== LEAD_RULES) { keep(`retire:${a.id}`, { id: a.id }); return { applied: false, note: `approval recorded; ${String(a.id).slice(0, 40)} is not the rule set the lead desk trades, so nothing was changed automatically` }; }
          this.sandbox.leadRulesRetired = { id: a.id, t: Date.now(), reason: String(p.summary || '').slice(0, 300), proposal: p.id, job: p.job || null };
          this.store.writeNow('sandbox', this.sandbox);   // a decision about the lead desk is written at once, not debounced
          this.log('warn', `lead desk: the ${strategy.PROFILES[a.id].name} are retired (proposal ${p.id} approved); A09 opens no new positions from them`, 'research');
          this.push('portfolio', this.portfolio());
          return { applied: true, note: `the lead desk no longer opens positions from the ${strategy.PROFILES[a.id].name}; open positions keep their stops, targets and rule exits. Research keeps re-testing the rules and files a proposal when they hold again` };
        }
        if (SANDBOX_RULES.includes(a.id)) { this.applySandbox({ action: 'retire', id: a.id, reason: `proposal ${p.id} approved`, job: p.job }); return { applied: true, note: `rule strategy ${a.id} retired` }; }
        keep(`retire:${a.id}`, { id: a.id });
        return { applied: false, note: `approval recorded; ${a.id} is not a book the core trades, so nothing was changed automatically` };
      case 'reinstate-strategy':
        if (a.lead === true || p.kind === 'reinstate-lead-strategy') {
          const was = this.sandbox.leadRulesRetired;
          if (!was || was.id !== a.id) return { applied: false, note: `the lead desk's rules were not retired, so there was nothing to reinstate` };
          delete this.sandbox.leadRulesRetired;
          this.store.writeNow('sandbox', this.sandbox);
          this.log('info', `lead desk: the ${strategy.PROFILES[a.id] ? strategy.PROFILES[a.id].name : a.id} are in use again (proposal ${p.id} approved)`, 'research');
          this.push('portfolio', this.portfolio());
          return { applied: true, note: 'the lead desk may open positions from its rules again' };
        }
        if (SANDBOX_RULES.includes(a.id)) { this.applySandbox({ action: 'promote', id: a.id, reason: `proposal ${p.id} approved`, job: p.job }); return { applied: true, note: `rule strategy ${a.id} reinstated` }; }
        return { applied: false, note: `approval recorded; ${String(a.id).slice(0, 40)} is not a book the core trades, so nothing was changed automatically` };
      case 'use-model-in-digest':
        keep('modelInDigest', { model: a.model || null });
        this.settings = { ...this.settings, modelInDigest: true };
        this.store.save('settings', this.settings);
        this.audit.write('config', { what: 'settings', by: 'user', changes: [{ key: 'modelInDigest', from: false, to: true }], proposal: p.id });
        this.push('settings', () => this.publicSettings());
        return { applied: true, note: 'the orchestrator digest now includes the validated model score (A03 still serves it only while it passes validation)' };
      case 'adopt-genome': keep('leadGenome', { genome: a.genome }); return { applied: false, note: 'approval recorded (sandbox.approved.leadGenome); this build does not change the lead desk\'s parameters automatically' };
      case 'review-signal-weight': keep(`signal:${a.signal}`, { signal: a.signal }); return { applied: false, note: `approval recorded for signal ${a.signal}; weights are not changed automatically` };
      default: return { applied: false, note: `unknown action ${String(a.type).slice(0, 40)}` };
    }
  }

  // ---------------------------------------------------------------- settings and secrets
  llmSettings() {
    const s = this.settings;
    return { llmDailyCapUsd: s.llmDailyCapUsd, llmConcurrency: s.llmConcurrency, llmModels: { ...s.roleModels, brain: s.roleModels.orchestrator, default: s.roleModels.orchestrator } };
  }

  publicSettings() {
    const u = this.llm ? this.llm.status() : null;
    return {
      ...this.settings, models: MODEL_CHOICES.slice(), roles: ROLE_KEYS.slice(),
      keys: Object.fromEntries(SECRET_NAMES.map((k) => [k, !!this.secretsMap[k]])),
      keyStates: Object.fromEntries(SECRET_NAMES.map((k) => [k, this.secretsMap[k] ? 'set' : this.secretUnreadable.has(k) ? 'unreadable' : 'missing'])),
      // One entry per 'unreadable' key: the cause of the decrypt failure (AG-11). No key values.
      keyReasons: Object.fromEntries(SECRET_NAMES.filter((k) => !this.secretsMap[k] && this.secretUnreadable.has(k)).map((k) => [k, this.secretReasons[k]])),
      llmUsage: u ? { day: u.spend.day, dayCost: u.spend.dayCost, cost: u.spend.total, calls: u.spend.calls, capHit: u.spend.capReached, callsOff: !!u.spend.callsOff, reserved: u.spend.reserved, cap: u.spend.cap } : null,
    };
  }

  setSettings(patch, by = 'user') {
    const { settings, changes, rejected } = validateSettings(this.settings, patch);
    if (rejected.length && !changes.length) throw new Error(`settings:set: ${rejected.join('; ')}`);
    if (rejected.length) this.log('warn', `settings: ignored ${rejected.join('; ')}`);
    const prev = this.settings;
    this.settings = settings;
    if (changes.length) {
      this.store.save('settings', this.settings);
      const riskKeys = new Set(Object.keys(RISK_BOUNDS));
      const rc = changes.filter((c) => riskKeys.has(c.key));
      if (this.risk) this.risk.auditConfig(rc, by);
      const other = changes.filter((c) => !riskKeys.has(c.key));
      if (other.length && this.audit) this.audit.write('config', { what: 'settings', by, changes: other.map((c) => ({ key: c.key, from: typeof c.from === 'object' ? undefined : c.from, to: typeof c.to === 'object' ? undefined : c.to })) });
      if (this.exec) this.exec.onSettingsChanged(by);
      if (this.llm) this.llm.checkBudget();
      if (this.onchain && prev.onchainMinBtc !== settings.onchainMinBtc) this.onchain.setThreshold(settings.onchainMinBtc);
      if (this.research && prev.researchEnabled !== settings.researchEnabled) settings.researchEnabled ? this.research.resume() : this.research.pause();
      if (this.news && (prev.xQuery !== settings.xQuery || prev.xAccounts !== settings.xAccounts)) this.news.reconfigure().catch((e) => this.log('warn', `news reconfigure: ${e.message}`));
      this.applyCycleSettings(prev, settings);
      this.push('settings', () => this.publicSettings());
    }
    return this.publicSettings();
  }

  // AG-09: 'Orchestrator cycle' and 'News cycle' ARE the schedules of A09 and A02. One value is in
  // force at a time, the one changed last: a change in Settings re-schedules the agent at once
  // (applyCycleSettings), and a frequency set in the AI Command Center is written back to the
  // setting (syncCycleSetting), so both screens show the cadence that is really running.
  applyCycleSettings(prev, next) {
    if (!this.registry) return;
    for (const [k, key] of Object.entries(CYCLE_AGENTS)) {
      if (prev[k] === next[k]) continue;
      const a = this.registry.agents.get(key);
      if (!a || !a.defaultFreqMs) continue;
      try { this.registry.setFreq(key, next[k] * MIN); }
      catch (e) { this.log('warn', `${k} saved, but the ${a.name} schedule could not be changed: ${e.message}`); }
    }
  }
  syncCycleSetting(agentKey, by = 'user') {
    const k = Object.keys(CYCLE_AGENTS).find((x) => CYCLE_AGENTS[x] === agentKey);
    const a = k && this.registry ? this.registry.agents.get(agentKey) : null;
    if (!a || !a.freqMs) return null;
    const [lo, hi] = CYCLE_BOUNDS[k];
    const v = Math.min(hi, Math.max(lo, Math.round(a.freqMs / MIN)));
    const from = this.settings[k];
    if (from === v) return null;
    this.settings = { ...this.settings, [k]: v };
    this.store.save('settings', this.settings);
    if (this.audit) this.audit.write('config', { what: 'settings', by, changes: [{ key: k, from, to: v }], note: `follows the ${a.name} frequency (${Math.round(a.freqMs / 1000)} s) set in the AI Command Center` });
    this.push('settings', () => this.publicSettings());
    return { key: k, from, to: v };
  }

  setSecret(name, value) {
    if (!SECRET_NAMES.includes(name)) throw new Error(`unknown secret ${String(name).slice(0, 20)}`);
    if (typeof value !== 'string' || value.length > 4096) throw new Error('secret value must be a string up to 4096 characters');
    const v = value.trim();
    if (v) this.secretsMap[name] = v; else delete this.secretsMap[name];
    this.secretUnreadable.delete(name);
    delete this.secretReasons[name];
    if (this.audit) this.audit.write('config', { what: 'secret', name, set: !!v, by: 'user' });
    this.log('info', `${name} key ${v ? 'saved' : 'removed'}`);
    if (name === 'anthropic' && this.llm) this.llm.setKey(v);
    if ((name === 'alpacaKey' || name === 'alpacaSecret') && this.stocks) this.stocks.connect();
    if (name === 'secContact' && this.stocks && v) this.stocks.loadListing().catch(() => {});
    if ((name === 't212Key' || name === 't212Secret') && this.swing) this.swing.onSecretChanged();
    if ((name === 'solWallet' || name === 'solRpc' || name === 'jupiter') && this.meme) this.meme.onSecretChanged(name);
    if (name === 'solWallet' && this.sniper) this.sniper.disarm('wallet key changed');
    if (name === 'solWallet' && this.copy) this.copy.disarm('wallet key changed');
    if ((name === 'tgApiId' || name === 'tgApiHash' || name === 'tgSession') && this.tg && !this.env.test) this.tg.connect().catch((e) => this.log('warn', `telegram: ${e.message}`));
    if ((name === 'x' || name === 'cryptopanic') && this.news) this.news.reconfigure().catch((e) => this.log('warn', `news reconfigure: ${e.message}`));
    this.push('settings', () => this.publicSettings());
    return { ok: true, name, set: !!v };
  }

  setIdle(ms, onBattery) {
    if (Number.isFinite(ms) && ms >= 0) this.idleMs = ms;
    if (typeof onBattery === 'boolean') this.onBattery = onBattery;
  }

  // REL-2: a pause / resume that could not be saved says so (same wording as the kill switch replies).
  saveWarning(r, what) {
    if (r.persisted !== false) return r;
    const u = this.store.health().unsaved.find((x) => x.name === 'control');
    return { ...r, warning: `${what} is in force for this session, but it could not be saved to disk${u ? ` (${require('./ipc').shortErr(u.error)})` : ''}. If the app closes before the disk problem is fixed, this change is lost.` };
  }

  // ---------------------------------------------------------------- engine:control
  control_(action) {
    switch (action) {
      case 'pause': { const s = this.control.pause('paused by the user', 'user'); return this.saveWarning({ ok: true, paused: s.paused, persisted: s.persisted !== false }, 'The pause'); }
      case 'resume': { const r = this.control.resume('user'); this.push('risk', () => this.riskView()); return this.saveWarning({ ok: r.ok !== false, reason: r.reason || null, paused: r.paused, persisted: r.persisted !== false }, 'The resume'); }
      case 'brain': {
        const a = this.registry.agents.get('orchestrator');
        if (!a || !a.run) return { ok: false, reason: a && a.disabledReason ? `A09 unavailable: ${a.disabledReason}` : 'the A09 orchestrator module is not loaded' };
        if (a.busy) return { ok: false, reason: `A09 is busy (${a.busyTask})` };
        // Runs in the background; the outcome arrives as agent/brain events and in the log.
        this.registry.runNow('orchestrator').then((r) => { if (r && r.ok === false && !r.skipped) this.log('warn', `manual A09 cycle failed: ${r.error && r.error.message || r.error}`, 'orchestrator'); })
          .catch((e) => this.log('error', `orchestrator run: ${e.message}`, 'orchestrator'));
        return { ok: true, started: 'A09 cycle' };
      }
      case 'briefing': { const p = this.briefing.make(); p.catch((e) => this.log('error', `briefing: ${e.message}`)); return { ok: true, started: 'briefing' }; }
      case 'reset': {
        const f = this.exec.flattenAll('paper accounts reset', 'user');
        if (!f.ok) return { ok: false, reason: `reset refused: could not close ${f.failed.map((x) => `${x.asset} (${x.book}): ${x.reason}`).join('; ')}` };
        for (const [id, b] of Object.entries(this.books)) { b.reset(this.settings.startEquity); this.control.resetBook(id, this.settings.startEquity, 'user'); }
        this.audit.write('config', { what: 'paper-reset', by: 'user', startEquity: this.settings.startEquity });
        this.log('info', `paper accounts reset to $${this.settings.startEquity}`);
        this.push('portfolio', this.portfolio());
        return { ok: true };
      }
      default: throw new Error(`engine:control: unknown action ${String(action).slice(0, 30)}`);
    }
  }

  // ---------------------------------------------------------------- streams
  subTrades(key, on) {
    const e = this.tradeSubs.get(key);
    if (on) {
      if (e) { e.n++; return { ok: true, refs: e.n }; }
      const unsub = this.hub.subscribeTrades(key, (tr) => { const b = this.tradeBuf.get(key) || []; b.push(tr); if (b.length > 2000) b.splice(0, b.length - 2000); this.tradeBuf.set(key, b); });
      this.tradeSubs.set(key, { n: 1, unsub });
      return { ok: true, refs: 1 };
    }
    if (!e) return { ok: true, refs: 0 };
    if (--e.n > 0) return { ok: true, refs: e.n };
    try { e.unsub(); } catch (err) { this.log('warn', `trades unsub ${key}: ${err.message}`); }
    this.tradeSubs.delete(key); this.tradeBuf.delete(key);
    return { ok: true, refs: 0 };
  }
  flushTrades() { for (const [key, list] of this.tradeBuf) if (list.length) { this.emitEvt('trades', { key, list }); this.tradeBuf.set(key, []); } }

  subBars(key, tf, on) {
    const k = `${key}|${tf}`;
    const e = this.barSubs.get(k);
    if (on) {
      if (e) { e.n++; return { ok: true, refs: e.n }; }
      const s = { n: 1, pending: null, timer: null };
      const flush = () => { s.timer = null; if (s.pending) { const bar = s.pending; s.pending = null; this.emitEvt('bar', { key, tf, bar }); } };
      s.flush = flush;
      s.unsub = this.hub.subscribe(key, tf, (bar) => {
        if (bar.closed || bar.corrected || bar.gap) {
          if (s.pending && s.pending.t !== bar.t) flush();
          else s.pending = null;
          this.emitEvt('bar', { key, tf, bar });
          return;
        }
        s.pending = bar;
        if (!s.timer) { s.timer = setTimeout(flush, 250); if (s.timer.unref) s.timer.unref(); }
      });
      this.barSubs.set(k, s);
      return { ok: true, refs: 1 };
    }
    if (!e) return { ok: true, refs: 0 };
    if (--e.n > 0) return { ok: true, refs: e.n };
    clearTimeout(e.timer);
    try { e.unsub(); } catch (err) { this.log('warn', `chart unsub ${k}: ${err.message}`); }
    this.barSubs.delete(k);
    return { ok: true, refs: 0 };
  }

  watchBook(key) {
    if (this.bookWatch) { try { this.bookWatch.unsub(); } catch { /* replaced */ } this.bookWatch = null; }
    if (!key) return { ok: true, key: null };
    const unsub = this.hub.watchBook(key, (b) => this.emitEvt('book', { ...b, k: key }));
    this.bookWatch = { key, unsub };
    return { ok: true, key };
  }

  // The renderer reloaded (new port): its subscriptions are gone, so release ours.
  resetRendererSubs() {
    for (const [k, e] of this.tradeSubs) { try { e.unsub(); } catch (err) { this.log('warn', `trades unsub ${k}: ${err.message}`); } }
    this.tradeSubs.clear(); this.tradeBuf.clear();
    for (const [k, e] of this.barSubs) { clearTimeout(e.timer); try { e.unsub(); } catch (err) { this.log('warn', `chart unsub ${k}: ${err.message}`); } }
    this.barSubs.clear();
    this.watchBook(null);
    if (this.liq) this.liq.stop();
  }

  // ---------------------------------------------------------------- alerts on prices
  evalAlertsSoon() {
    if (this.alertTimer || !this.alerts) return;
    this.alertTimer = setTimeout(() => {
      this.alertTimer = null;
      try {
        const mids = this.hub.mids();
        this.alerts.evaluate((key) => {
          const [v, m] = [key.slice(0, key.indexOf(':')), key.slice(key.indexOf(':') + 1)];
          if (v === 'hl') { const x = mids[m]; return x && !x.stale ? { p: x.p, t: x.t, src: x.feed || 'hl' } : null; }
          const venue = this.hub.venues[v];
          const q = venue && typeof venue.quote === 'function' ? venue.quote(m) : null;
          return q && q.p > 0 ? { p: q.p, t: q.t, src: q.src || v } : null;
        });
      } catch (e) { this.log('error', `price alerts: ${e.message}`); }
    }, 1000);
    if (this.alertTimer.unref) this.alertTimer.unref();
  }

  // ---------------------------------------------------------------- views
  feeds() {
    const out = this.hub.feeds();
    try {
      for (const s of this.news.status().sources) out.push({ id: `news-${s.id}`, name: s.name, kind: 'rest', state: s.state, since: s.since ?? null, lastMsgAt: s.lastMsgAt ?? null, msgs: s.msgs ?? 0, rate: null, reconnects: 0, lastError: s.lastError || null, lagMs: null, reason: s.reason, disabled: s.disabled || undefined, configured: s.configured });
    } catch (e) { this.log('warn', `news status: ${e.message}`); }
    for (const m of [this.whales, this.calendar, this.unlocks]) {
      try { const s = m.status(); out.push({ id: s.id, name: s.name, kind: 'rest', state: s.state, since: s.since, lastMsgAt: s.lastMsgAt, msgs: s.msgs, rate: null, reconnects: 0, lastError: s.lastError, lagMs: null }); } catch (e) { this.log('warn', `feed status: ${e.message}`); }
    }
    try { for (const s of this.globalNews.status()) out.push({ id: s.id, name: s.name, kind: 'rest', state: s.state, since: s.since, lastMsgAt: s.lastMsgAt, msgs: s.msgs, rate: null, reconnects: 0, lastError: s.lastError, lagMs: null }); } catch (e) { this.log('warn', `global news status: ${e.message}`); }
    try { out.push(...this.onchain.status().feeds); } catch (e) { this.log('warn', `onchain status: ${e.message}`); }
    const f = this.fundingFeed;
    out.push({ id: 'hl-predicted-fundings', name: 'Hyperliquid predictedFundings', kind: 'rest', state: f.t ? (Date.now() - f.t < 25 * MIN ? (f.error ? 'stale' : 'live') : 'stale') : f.error ? 'down' : 'connecting', since: this.startedAt || null, lastMsgAt: f.t || null, msgs: f.msgs, rate: null, reconnects: 0, lastError: f.error, lagMs: null });
    return out;
  }

  // What a paper book is doing right now (TRD-V6). 'trading' | 'off' | 'retired' | 'halted-drawdown'
  // | 'halted-daily'. A sandbox book frozen by the drawdown limit is not reported as active.
  bookStatus(id) {
    const lead = id === 'lead';
    const enabled = lead || this.sandboxActive(id);
    const cb = this.control ? this.control.s.books[id] : null;
    const dd = !lead && cb && cb.ddHalt && cb.ddHalt.on ? cb.ddHalt : null;
    const daily = cb && cb.halted && cb.halted.on ? cb.halted : null;
    // RV-3: without Claude the lead desk trades its rules; once the user retired them it opens nothing.
    const rulesOff = lead && this.sandbox.leadRulesRetired && !(this.llm && this.llm.ready) ? this.sandbox.leadRulesRetired : null;
    const state = !enabled ? (this.sandbox.retired[id] ? 'retired' : 'off') : dd ? 'halted-drawdown' : daily ? 'halted-daily' : rulesOff ? 'rules-retired' : 'trading';
    const reason = state === 'halted-drawdown' ? dd.reason : state === 'halted-daily' ? daily.reason : state === 'retired' ? String((this.sandbox.retired[id] && this.sandbox.retired[id].reason) || '') : state === 'rules-retired' ? String(rulesOff.reason || '') : '';
    return { state, enabled, reason: reason.slice(0, 300), since: state === 'halted-drawdown' ? dd.t : state === 'halted-daily' ? daily.t : null, hwm: cb ? cb.hwm : null, canRebase: state === 'halted-drawdown' && !!this.control && this.control.killState === 'armed' };
  }

  portfolio() {
    const mids = this.hub ? this.hub.numericMids() : {};
    const out = [];
    for (const [id, file, name] of BOOK_DEFS) {
      const b = this.books[id];
      if (!b) continue;
      const v = b.view(mids);
      // The pushed curve is thinned (first and last points kept); the full curve stays in the ledger
      // and perf:query serves it.
      const c = v.curve, step = Math.max(1, Math.floor(c.length / (id === 'lead' ? 1500 : 200)));
      if (step > 1) v.curve = c.filter((_, i) => i % step === 0 || i === c.length - 1);
      if (id !== 'lead') v.trades = v.trades.slice(0, 50);
      const status = this.bookStatus(id);
      out.push({ id, name, file, lead: id === 'lead', active: status.enabled && status.state !== 'halted-drawdown', status, retired: this.sandbox.retired[id] || null, ...v });
    }
    const lead = out.find((x) => x.lead);
    return { t: Date.now(), equity: lead ? lead.equity : null, books: out, execStats: this.exec ? this.exec.stats() : null };
  }

  riskView() {
    const v = this.risk.view();
    const mids = this.hub ? this.hub.numericMids() : {};
    const books = {};
    for (const [id, b] of Object.entries(this.books)) {
      const cb = v.control.books[id];
      const eq = b.equity(mids);
      books[id] = { equity: eq, hwm: cb ? cb.hwm : null, drawdownPct: cb && cb.hwm ? (1 - eq / cb.hwm) * 100 : null, day: cb ? cb.day : null, dailyPct: cb && cb.day && cb.day.startEq ? (eq / cb.day.startEq - 1) * 100 : null, halted: cb ? cb.halted : null, ddHalt: cb && cb.ddHalt ? cb.ddHalt : null };
    }
    return { ...v, t: Date.now(), books, store: this.store.health(), reconcile: null };
  }

  brainView() {
    const u = this.llm ? this.llm.status() : null;
    return { t: Date.now(), paused: this.control ? this.control.paused : false, kill: this.control ? this.control.killState : null, mode: this.llm && this.llm.ready ? 'claude' : 'rules', usage: u ? { day: u.spend.day, dayCost: u.spend.dayCost, cost: u.spend.total, calls: u.spend.calls, capHit: u.spend.capReached } : null };
  }

  envStatus() { return { env: 'paper', live: this.exec ? this.exec.liveStatus() : { available: false, blockers: LIVE_BLOCKERS.slice() } }; }
  // Go-live checklist from the paper track record, the last read of the exchange account and the
  // user's settings. There is no live order adapter in this build, so it can never report available.
  liveReadiness() {
    const now = Date.now();
    const acct = this.account && this.account.cache ? this.account.cache.value : null;
    const val = this.store.load('hl-validation', null);
    const key = `${acct ? acct.asOf : 0}|${this.settings.liveCapUsd}|${this.settings.liveAuthorized}|${this.settings.hlAddress}|${val ? val.at : 0}|${!!this.secretsMap.hlAgentKey}`;
    if (this._live && this._live.key === key && now - this._live.at < 15000) return this._live.value;
    const track = require('./trackrecord').trackRecord(this.books, BOOK_DEFS, { mids: this.hub.numericMids(), now, gates: { newsflash: require('./newstrade/trader').NEWS_GATE } });
    // Adapter: validated end to end on Hyperliquid TESTNET (place, find, cancel) within 30 days, and a mainnet key present.
    const fresh = val && val.ok && now - val.at < 30 * 86400e3;
    const adapter = { ready: !!(fresh && this.secretsMap.hlAgentKey), detail: fresh ? `validated on Hyperliquid testnet ${new Date(val.at).toISOString().slice(0, 10)} (placed, found and cancelled an order)${this.secretsMap.hlAgentKey ? '' : '; add your MAINNET API wallet key to trade live'}` : null };
    const address = String(this.settings.hlAddress || '');
    const value = livegate.readiness({ track, account: address && acct ? acct : (address ? { configured: true, error: 'not read yet', address: '' } : null), settings: this.settings, adapter: adapter.ready || fresh ? adapter : null });
    this._live = { key, at: now, value };
    return value;
  }

  researchView() { return { queue: this.research.queue(), status: this.research.status() }; }

  onchainView() {
    const o = this.onchain;
    return { items: o.items(200), stablecoins: o.stablecoins(), tvl: o.chainTvl(), fees: o.fees(), status: o.status(), explanations: this.intel.list(50, { kind: 'onchain', observed: false }).map((x) => ({ id: x.id, refId: x.meta && x.meta.refId || null, text: x.body || x.title, agent: x.agent, confidence: x.confidence, t: x.t, observed: false })), t: Date.now() };
  }

  macro() {
    const ctx = this.hub ? this.hub.ctx() : {};
    const rows = Object.values(ctx).filter((c) => !c.stale && Number.isFinite(c.chg24h)).sort((a, b) => (b.volUsd || 0) - (a.volUsd || 0)).slice(0, 50);
    const f = rows.filter((c) => Number.isFinite(c.fundingApr));
    return {
      fng: null, fngNote: 'Fear & Greed index not available: alternative.me is not one of the approved data sources',
      breadth: rows.length ? rows.filter((c) => c.chg24h > 0).length / rows.length * 100 : null, breadthN: rows.length,
      avgFundingApr: f.length ? f.reduce((a, c) => a + c.fundingApr, 0) / f.length : null,
      t: rows.length ? Math.max(...rows.map((c) => c.t || 0)) : null, src: 'Hyperliquid asset contexts (top 50 by 24h volume)',
    };
  }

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
        rows.push({ coin, hl: apr.HlPerp, bin: apr.BinPerp ?? null, bybit: apr.BybitPerp ?? null, spread: others.length ? apr.HlPerp - others.reduce((a, b) => a + b, 0) / others.length : null, volUsd: c.volUsd, oiUsd: c.oiUsd, t: Date.now(), src: 'Hyperliquid predictedFundings (Binance/Bybit columns are predicted rates relayed by Hyperliquid)' });
      }
      this.fundingRows = rows.sort((a, b) => Math.abs(b.hl) - Math.abs(a.hl));
      Object.assign(this.fundingFeed, { t: Date.now(), error: null, msgs: this.fundingFeed.msgs + 1 });
      this.push('funding', this.fundingRows);
    } catch (e) { this.fundingFeed.error = e.message; throw e; }
  }

  briefingFacts() {
    const now = clock.serverNow(), since = now - 12 * HOUR;
    const mids = this.hub.numericMids();
    const pv = this.books.lead.view(mids);
    const unpriced = pv.positions.some((p) => !(mids[p.coin] > 0));
    const past = [...pv.curve].reverse().find((c) => c.t <= since);
    const ctx = this.hub.ctx();
    const movers = Object.entries(ctx).filter(([, c]) => !c.stale && Number.isFinite(c.chg24h) && c.volUsd > 5e6).sort((a, b) => b[1].chg24h - a[1].chg24h);
    const wv = this.whales.view();
    const uv = this.unlocks.view();
    return {
      asOf: now,
      equity: unpriced ? null : +pv.equity.toFixed(2), change_12h: unpriced || !past ? null : +(pv.equity - past.v).toFixed(2),
      closed_overnight: pv.trades.filter((t) => t.closedAt > since).map((t) => ({ coin: t.coin, side: t.side, pnl: +t.pnl.toFixed(2), closed_by: t.reason })),
      open: pv.positions.map((p) => ({ coin: p.coin, side: p.side, pnl_pct: mids[p.coin] > 0 ? +p.upnlPct.toFixed(1) : null })),
      top_gainers: movers.slice(0, 3).map(([c, x]) => `${c} ${x.chg24h.toFixed(1)}%`), top_losers: movers.slice(-3).reverse().map(([c, x]) => `${c} ${x.chg24h.toFixed(1)}%`),
      news: this.intel.list(200, { kind: 'news', since, observed: true }).sort((a, b) => ((b.meta && b.meta.score && b.meta.score.impact) || 0) - ((a.meta && a.meta.score && a.meta.score.impact) || 0)).slice(0, 5).map((x) => ({ title: x.title, source: x.source, coins: x.assets })),
      catalysts: this.calendar.upcoming(24, now),
      unlocks_soon: ((uv && uv.events) || []).filter((u) => !u.none && u.cliffT && u.cliffT > now && u.cliffT - now < 4 * 24 * HOUR).slice(0, 6).map((u) => `${u.coin} ${u.cliffPct != null ? u.cliffPct.toFixed(1) + '% of ' + (u.denominator ? 'supply' : 'documented supply') : `${Math.round(u.cliffTokens).toLocaleString('en-US')} tokens`} on ${new Date(u.cliffT).toISOString().slice(0, 10)}`),
      whale_moves: (wv.events || []).filter((e) => e.t > since).slice(0, 5).map((e) => `${e.kind} ${e.side} ${e.coin} $${((e.usd || 0) / 1e6).toFixed(1)}M`),
      // A book halted by a loss limit stays in the briefing (its loss is the news), labelled as halted.
      books: this.portfolio().books.filter((b) => b.status.enabled).map((b) => `${b.name} ${b.pnlPct >= 0 ? '+' : ''}${b.pnlPct.toFixed(2)}%${b.status.state === 'halted-drawdown' ? ' (halted: drawdown limit)' : b.status.state === 'halted-daily' ? ' (halted: daily loss limit)' : ''}`),
    };
  }

  snapshot() {
    const H = this.hub;
    return {
      t: Date.now(), clock: clock.status(), settings: this.publicSettings(), env: this.envStatus(),
      universe: H ? H.universe() : [], mids: H ? H.mids() : {}, ctx: H ? H.ctx() : {}, global: H ? H.global() : null, macro: H ? this.macro() : null,
      feeds: H ? this.feeds() : [], agents: this.registry ? this.registry.list() : [], agentModules: this.agentLoad,
      portfolio: this.books ? this.portfolio() : null, orders: this.exec ? { working: this.exec.om.working(), recent: this.exec.om.list({ limit: 50 }), stats: this.exec.stats() } : null,
      execStats: this.exec ? this.exec.stats() : null, risk: this.risk ? this.riskView() : null,
      research: this.research ? this.researchView() : null, proposals: this.research ? this.research.proposals() : [],
      intel: this.intel ? this.intel.list(200) : [], logs: this.logs.slice(-300), boot: this.bootLog.slice(),
      whales: this.whales ? this.whales.view() : null, calendar: this.calendar ? this.calendar.snapshot() : null, unlocks: this.unlocks ? this.unlocks.view() : null,
      onchain: this.onchain ? this.onchainView() : null, funding: this.fundingRows,
      model: this.lastModel || null, evolution: this.lastEvolution || null,
      listings: this.newListings(), lessons: this.lessons ? this.lessons.view() : [], briefings: this.briefing ? this.briefing.view() : [],
      corr: this.quant ? this.quant.matrix(Object.entries(H.ctx()).filter(([, c]) => !c.stale).sort((a, b) => (b[1].volUsd || 0) - (a[1].volUsd || 0)).slice(0, 16).map(([c]) => c)) : null,
      history: this.recorder ? this.recorder.status() : null, llm: this.llm ? this.llm.status() : null, alerts: this.alerts ? this.alerts.list() : [],
      desk: this.control ? this.brainView() : null, quant: this.quant ? this.quant.status() : null,
      memory: this.memory ? (({ records, verified, inferred, retrieval }) => ({ records, verified, inferred, retrieval }))(this.memory.stats()) : null,
      storeHealth: this.store.health(), logHealth: this.logHealth, sandbox: this.sandbox ? { active: Object.keys(this.books || {}).filter((id) => id !== 'lead' && this.sandboxActive(id)), retired: this.sandbox.retired, lastSlot: this.sandbox.lastSlot, approved: this.sandbox.approved || {} } : null,
    };
  }

  // ---------------------------------------------------------------- invoke
  async invoke(ch, arg) {
    const h = typeof ch === 'string' && Object.prototype.hasOwnProperty.call(this.handlers, ch) ? this.handlers[ch] : null;
    if (!h) throw new Error(`unknown channel ${String(ch).slice(0, 40)}`);
    if (!this.started && ch !== 'state:get' && ch !== 'env:status') throw new Error(`${ch}: the engine has not started yet`);
    return h(arg);
  }

  // ---------------------------------------------------------------- stop
  async stop() {
    if (this.stopped) return { ok: true, already: true };
    this.stopped = true;
    const problems = [];
    const step = (name, fn) => { try { const r = fn(); if (r && r.catch) r.catch((e) => problems.push(`${name}: ${e.message}`)); } catch (e) { problems.push(`${name}: ${e.message}`); } };
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const t of this.pendTimers.values()) clearTimeout(t);
    this.pendTimers.clear();
    clearTimeout(this.alertTimer);
    if (!this.started) { const f = this.store.flushAll(); return { ok: f.ok, flushed: f.written, failed: f.failed }; }
    step('renderer subs', () => this.resetRendererSubs());
    step('registry', () => this.registry.stop());
    for (const m of Object.values(this.agentMods)) if (m && typeof m.stop === 'function') step(`agent ${m.def && m.def.key}`, () => m.stop());
    step('research', () => this.research.stop());
    step('llm', () => this.llm.abortAll('engine stopping'));
    for (const m of ['news', 'whales', 'calendar', 'unlocks', 'globalNews', 'onchain']) step(m, () => this[m].stop());
    step('recorder', () => this.recorder.stop());
    step('intel', () => this.intel.stop());
    step('stocks', () => this.stocks.stop());
    step('meme', () => this.meme.stop());
    step('copy', () => { if (this.copy) this.copy.stop(); });
    step('sniper', () => { if (this.sniper) this.sniper.stop(); if (this.tg) this.tg.disconnect(); });
    step('swing', () => this.swing.stop());
    step('newstrade', () => this.newstrade && this.newstrade.stop());
    step('overnight', () => this.overnight && this.overnight.stop());
    step('trend', () => this.trend && this.trend.stop());
    step('hub', () => this.hub.stop());
    step('clock', () => clock.stop());
    step('books', () => { for (const b of Object.values(this.books)) b.flush(); });
    step('sandbox', () => this.store.writeNow('sandbox', this.sandbox));
    step('control', () => this.control.markCleanStop());
    step('memory', () => this.memory.flushSync());
    const f = this.store.flushAll();
    if (!f.ok) problems.push(`store: could not write ${f.failed.join(', ')}`);
    if (problems.length) this.log('error', `stop: ${problems.join('; ')}`);
    return { ok: problems.length === 0, flushed: f.written, problems };
  }
}

function fmtUsd(v) { return Number.isFinite(v) ? `$${v.toLocaleString('en-US', { maximumFractionDigits: 2 })}` : 'n/a'; }

module.exports = { Engine, defaultSettings, validateSettings, QuantCache, wilderAtrPct, AGENT_SLOTS, BOOK_DEFS, SECRET_NAMES, MODEL_CHOICES, ROLE_KEYS, MAIN_TYPES };

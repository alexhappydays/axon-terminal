// DEV HARNESS ONLY (not used by the product). Backs the renderer shell with the REAL engine modules
// running against the live public endpoints, and speaks the contract's push events and invoke
// channels, so the shell is exercised and screenshotted against real engine output:
//   MarketHub (Hyperliquid REST/WS, Coinbase, Kraken, Binance.US, CoinGecko inside it)
//        -> boot, mids, ctx (deltas, exactly as the hub emits them), global, universe, feeds,
//           chart:history / chart:sub -> bar, trades:sub -> trades, book:watch -> book, funding:history
//   News (RSS wires, dedupe, clustering)       -> intel (kind 'news')
//   AgentRegistry with the nine agents defined  -> agents (only A06 has a run function here: the risk pass)
//   Control + RiskEngine                        -> risk (kill switch, circuit, heartbeat)
//   Paper ledger (fresh $10,000 book)           -> portfolio, env (LIVE_BLOCKERS from engine/orders.js)
//   engine log lines                            -> log
// Harness-only extras, each from a real fetch: the Fear & Greed index (alternative.me) as 'macro', and
// funding anomalies computed from the hub's own asset contexts (observed, source named).
// What a fresh install does not have (completed agent runs, trades, research results) stays empty.
'use strict';
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const http = require('../../engine/net/http');
const clock = require('../../engine/net/clock');
const { MarketHub } = require('../../engine/market/hub');
const { News } = require('../../engine/intel/news');
const { AgentRegistry } = require('../../engine/agents/registry');
const { Store } = require('../../engine/store');
const { Audit } = require('../../engine/audit');
const { Control } = require('../../engine/control');
const { RiskEngine, RISK_DEFAULTS } = require('../../engine/risk');
const { Paper } = require('../../engine/paper');
const { LIVE_BLOCKERS } = require('../../engine/orders');
const perf = require('../../engine/perf');

const AGENTS = [
  ['A01', 'market', 'Market Intelligence', 'Regimes, momentum, breadth, volatility, correlations, scanner', ['MarketHub ctx + candles'], 60e3, false],
  ['A02', 'news', 'News Intelligence', 'Feeds, dedupe, credibility, verified vs rumor, Claude scoring', ['RSS wires'], 300e3, true],
  ['A03', 'quant', 'Quantitative Analysis', 'Model, regime stats, probability estimates', ['Hyperliquid candles'], 600e3, true],
  ['A04', 'technical', 'Technical Analysis', 'Multi-timeframe structure with invalidation', ['Hyperliquid 1h/4h/1d candles'], 900e3, false],
  ['A05', 'onchain', 'On-Chain Intelligence', 'Large transfers, stablecoins, TVL, whale positions', ['mempool.space', 'DefiLlama'], 240e3, false],
  ['A06', 'risk', 'Risk Intelligence', 'Risk engine checks, circuit breakers, veto', ['RiskEngine', 'feed status'], 3e3, false],
  ['A07', 'execution', 'Execution Intelligence', 'Paper order management, slippage and latency', ['ExecutionEngine'], 3e3, false],
  ['A08', 'research', 'Strategy Research', 'Evolution, retraining, proposals that need approval', ['research scheduler'], 3600e3, true],
  ['A09', 'orchestrator', 'Orchestrator', 'Aggregates agents into decisions; cannot override risk', ['all agents'], 900e3, true],
];
const START_EQUITY = 10000;

class ShellData extends EventEmitter {
  constructor({ dir }) {
    super();
    this.dir = dir;
    this.uiFile = path.join(dir, 'ui.json');
    this.ui = {};
    this.bootLog = []; this.logs = []; this.intel = [];
    this.macro = null; this.fng = { state: 'connecting', lastMsgAt: null, lastError: null, msgs: 0 };
    this.timers = []; this.barSubs = new Map(); this.tradeSubs = new Map(); this.tradeBuf = new Map(); this.book = null;
    this.fundSeen = new Set(); this.alerts = []; this.alertSeq = 0;
    this.settings = { ...RISK_DEFAULTS, name: process.env.AXON_HARNESS_NAME || 'Operator', startEquity: START_EQUITY, harness: true };
    this.startedAt = Date.now();
  }

  emitEvt(type, data) { this.emit('evt', { type, data }); }
  boot(step, status, detail) {
    const ev = { step, status, detail, t: clock.serverNow() };
    this.bootLog.push(ev);
    this.emitEvt('boot', ev);
  }
  // Engine modules log through here; every line also goes to the renderer's system log.
  log(level, msg) {
    const m = /^\[([\w-]+)\]\s*(.*)$/.exec(String(msg));
    const l = { t: Date.now(), level: level === 'error' ? 'error' : level === 'warn' ? 'warn' : level === 'debug' ? 'debug' : 'info', src: m ? m[1] : 'engine', msg: (m ? m[2] : String(msg)).slice(0, 400) };
    this.logs.push(l); if (this.logs.length > 800) this.logs.splice(0, 200);
    this.emitEvt('log', l);
  }
  addIntel(items) {
    const list = (items || []).filter((i) => i && i.id != null && Number.isFinite(+i.t));
    if (!list.length) return;
    const byId = new Map(this.intel.map((x) => [x.id, x]));
    for (const i of list) byId.set(i.id, i);
    this.intel = [...byId.values()].sort((a, b) => b.t - a.t).slice(0, 400);
    this.emitEvt('intel', list);
  }
  every(ms, fn) { this.timers.push(setInterval(() => { Promise.resolve().then(fn).catch((e) => this.log('warn', `[harness] ${e.message}`)); }, ms)); }

  async start() {
    try { this.ui = JSON.parse(fs.readFileSync(this.uiFile, 'utf8')); } catch { this.ui = {}; }
    const log = (l, m) => this.log(l, m);

    // Persistence, journal, control plane and risk engine (what the engine host builds first).
    this.boot('store', 'pending', 'opening data folder');
    this.store = new Store(this.dir, null);
    this.audit = new Audit(this.dir, { log });
    this.boot('store', 'ok', `temp data folder · journal ${path.basename(this.dir)}/audit`);
    this.boot('risk', 'pending', 'control plane + risk engine');
    this.control = new Control({ store: this.store, audit: this.audit, log });
    this.paper = new Paper(this.store, START_EQUITY, 'lead');
    this.hub = new MarketHub({ dir: this.dir, log });
    this.risk = new RiskEngine({ control: this.control, audit: this.audit, log, getSettings: () => this.settings,
      getMarket: () => ({ mids: this.hub.mids(), ctx: this.hub.ctx(), feeds: this.hub.feeds() }) });
    this.boot('risk', 'ok', `kill switch ${this.control.killState} · ${this.control.loadState || 'fresh'} control state`);
    this.boot('execution', 'ok', `paper ledger $${START_EQUITY.toLocaleString('en-US')} · live locked (${LIVE_BLOCKERS.length} blockers)`);

    this.registry = new AgentRegistry({ store: this.store, log });
    for (const [id, key, name, role, sources, freqMs, llm] of AGENTS) {
      // Only the risk agent runs in the harness: its run IS the risk pass below (a real code path).
      this.registry.define({ id, key, name, role, sources, freqMs, minFreqMs: Math.min(freqMs, 1000), llm, run: key === 'risk' ? () => this.riskPass() : null });
    }
    this.boot('agents', 'ok', '9 agents defined · 1 runnable in the dev harness (A06 risk pass)');

    // Events
    this.hub.on('boot', (b) => { this.bootLog.push(b); this.emitEvt('boot', b); });
    this.hub.on('mids', (d) => this.emitEvt('mids', d));
    this.hub.on('ctx', (d) => { this.emitEvt('ctx', d); this.fundingAnomalies(d); });
    this.hub.on('global', (g) => this.emitEvt('global', g));
    for (const ev of ['markets', 'sectors']) this.hub.on(ev, () => { this.uniDirty = true; });
    this.registry.on('update', (list) => this.emitEvt('agents', list));
    this.control.on('change', () => this.emitEvt('risk', this.riskView()));

    this.news = new News({ dir: this.dir, log, getAssets: () => this.hub.registry.perps().map((p) => p.coin) });
    this.news.on('intel', (items) => this.addIntel(items));

    const hubStart = this.hub.start().then(() => {
      this.emitEvt('universe', this.hub.universe());
      this.emitEvt('clock', clock.status());
      this.hub.watchSpot(['BTC', 'ETH', 'SOL']);
    });
    this.boot('news', 'pending', 'RSS wires');
    this.news.start();
    const newsStep = new Promise((resolve) => {
      const t0 = Date.now();
      const done = (status, detail) => { clearInterval(poll); this.boot('news', status, detail); resolve(); };
      const poll = setInterval(() => {
        const st = this.news.status().sources.filter((s) => s.state !== 'disabled');
        const live = st.filter((s) => s.state === 'live');
        const settled = st.filter((s) => s.lastMsgAt || s.lastError);
        if (this.intel.length && (settled.length >= Math.min(3, st.length) || Date.now() - t0 > 8000)) done(live.length ? 'ok' : 'warn', `${this.intel.length} stories from ${live.length}/${st.length} wires`);
        else if (Date.now() - t0 > 8000) done(this.intel.length ? 'ok' : 'warn', `${this.intel.length} stories after 8 s; still polling in the background`);
      }, 500);
    });
    const fngStep = this.loadFng();

    this.every(1000, () => this.emitEvt('feeds', this.feeds()));
    this.every(200, () => this.flushTrades());
    this.every(2000, () => { this.emitEvt('portfolio', this.portfolio()); if (this.uniDirty) { this.uniDirty = false; this.emitEvt('universe', this.hub.universe()); } });
    this.every(3600e3, () => this.loadFng());
    this.registry.start();
    await Promise.allSettled([hubStart, newsStep, fngStep]);
    this.emitEvt('boot', { step: 'ready', status: 'ok', detail: 'dev harness engine modules started', t: clock.serverNow() });
  }

  stop() {
    this.timers.forEach(clearInterval); this.timers = [];
    for (const u of [...this.barSubs.values(), ...this.tradeSubs.values()]) { try { u.unsub(); } catch { /* stopping */ } }
    try { this.book?.unsub(); } catch { /* stopping */ }
    for (const m of [this.registry, this.news, this.hub]) { try { m?.stop(); } catch (e) { console.error('stop', e.message); } }
    try { this.store?.flushAll?.(); } catch { /* stopping */ }
    clock.stop();
  }

  // A06's run: the real circuit check plus equity / high-water-mark bookkeeping for the lead book.
  riskPass() {
    const mids = this.hub.numericMids();
    const eq = this.paper.equity(mids);
    const c = this.risk.circuit();
    this.control.updateEquity('lead', eq, { dailyLossPct: this.settings.dailyLossPct, killPct: this.settings.killPct, killBook: true });
    // The only blocker before the first pass is "no pass yet"; a pass that found nothing else completes.
    const pass = c.ok || c.blockers.every((b) => /risk loop/.test(b));
    if (pass) this.risk.markPass();
    this.emitEvt('risk', this.riskView());
    return pass ? `pass · equity $${eq.toFixed(2)}` : `circuit open: ${c.blockers.join('; ')}`;
  }
  riskView() { return { ...this.risk.view(), t: Date.now() }; }
  // ExecutionEngine.closePosition's rules on the lead paper book: a fill needs a fresh price.
  closeLead(asset, reason) {
    if (!this.paper.s.positions[asset]) return { ok: false, reason: `no ${asset} position` };
    const m = this.hub.mids()[asset];
    if (!m || !(m.p > 0)) return { ok: false, reason: `no price for ${asset}` };
    const age = clock.serverNow() - m.t, maxAge = this.settings.priceMaxAgeMs;
    if (m.stale || age > maxAge) return { ok: false, reason: `price for ${asset} is ${(age / 1000).toFixed(0)} s old (max ${maxAge / 1000} s); cannot fill a paper close at a stale price` };
    const t = this.paper.close(asset, m.p, reason, Date.now(), { closedBy: 'user', priceAgeMs: age });
    return t ? { ok: true, trade: t } : { ok: false, reason: `${asset} close not filled by the ledger` };
  }
  portfolio() { return { books: [{ id: 'lead', lead: true, ...this.paper.view(this.hub.numericMids()) }] }; }

  feeds() {
    const out = this.hub.feeds();
    try { for (const s of this.news.status().sources) if (s.state !== 'disabled') out.push({ id: `news-${s.id}`, name: s.name, kind: 'rest', state: s.state, since: s.since ?? null, lastMsgAt: s.lastMsgAt ?? null, msgs: s.msgs ?? 0, rate: null, reconnects: 0, lastError: s.lastError || null, lagMs: null }); } catch { /* not started */ }
    out.push({ id: 'rest-fng', name: 'alternative.me Fear & Greed', kind: 'rest', state: this.fng.state, since: this.startedAt, lastMsgAt: this.fng.lastMsgAt, msgs: this.fng.msgs, rate: null, reconnects: 0, lastError: this.fng.lastError, lagMs: null });
    return out;
  }

  async loadFng() {
    this.boot('sentiment', 'pending', 'alternative.me Fear & Greed');
    try {
      const j = await http.getJson('https://api.alternative.me/fng/?limit=1', { retries: 1, timeoutMs: 8000 });
      const d = j.data[0];
      this.macro = { fng: { value: +d.value, label: d.value_classification, t: +d.timestamp * 1000, source: 'alternative.me' }, t: Date.now() };
      Object.assign(this.fng, { state: 'live', lastMsgAt: Date.now(), lastError: null, msgs: this.fng.msgs + 1 });
      this.emitEvt('macro', this.macro);
      this.boot('sentiment', 'ok', `Fear & Greed ${d.value} (${d.value_classification})`);
    } catch (e) {
      Object.assign(this.fng, { state: 'down', lastError: e.message });
      this.boot('sentiment', 'fail', e.message);
    }
  }

  // Funding outliers from the hub's own asset contexts (observed facts; source named in the item).
  fundingAnomalies(delta) {
    const hour = Math.floor(clock.serverNow() / 3600e3);
    const items = [];
    for (const [coin, c] of Object.entries(delta || {})) {
      if (!c || c.stale || !(c.volUsd > 5e6) || !Number.isFinite(c.fundingApr) || Math.abs(c.fundingApr) < 100) continue;
      const id = `fund:${coin}:${hour}`;
      if (this.fundSeen.has(id)) continue;
      this.fundSeen.add(id);
      items.push({ id, t: c.t, kind: 'anomaly', title: `${coin} funding ${c.fundingApr > 0 ? '+' : ''}${c.fundingApr.toFixed(0)}% APR (current-hour estimate)`,
        body: `Hourly rate ${(c.fundingHr * 100).toFixed(4)}% on $${(c.volUsd / 1e6).toFixed(1)}M 24h volume; threshold |APR| >= 100% with volume > $5M.`,
        assets: [coin], severity: Math.abs(c.fundingApr) >= 300 ? 'high' : 'notable', source: 'Hyperliquid asset contexts', observed: true });
    }
    if (items.length) this.addIntel(items);
  }

  flushTrades() { for (const [key, list] of this.tradeBuf) if (list.length) { this.emitEvt('trades', { key, list }); this.tradeBuf.set(key, []); } }

  // ------------------------------------------------------------------ snapshot and invoke
  snapshot() {
    return {
      settings: this.settings, universe: this.hub.universe(), mids: this.hub.mids(), ctx: this.hub.ctx(), global: this.hub.global(), macro: this.macro,
      feeds: this.feeds(), intel: this.intel, logs: this.logs, boot: this.bootLog, clock: clock.status(), agents: this.registry.list(),
      portfolio: this.portfolio(), risk: this.riskView(), env: { env: 'paper', live: { available: false, blockers: LIVE_BLOCKERS.slice() } },
    };
  }

  async invoke(ch, arg) {
    const key = (n = 40) => { const k = arg?.key; if (typeof k !== 'string' || !k || k.length > n) throw new Error(`${ch}: invalid key`); return k; };
    switch (ch) {
      case 'state:get': return this.snapshot();
      case 'ui:get': return this.ui[String(arg?.key)] ?? null;
      case 'ui:set': {
        const json = JSON.stringify(arg?.value ?? null);
        if (json.length > 512 * 1024) throw new Error('ui:set value over 512 KB');
        this.ui[String(arg.key)] = arg.value; fs.writeFileSync(this.uiFile, JSON.stringify(this.ui)); return true;
      }
      case 'env:status': return { env: 'paper', live: { available: false, blockers: LIVE_BLOCKERS.slice() } };
      case 'chart:history': return this.hub.history(key(), String(arg.tf), { before: arg.before, limit: Math.max(1, Math.min(5000, Number(arg.limit) || 500)) });
      case 'chart:sub': {
        const k = `${key()}|${arg.tf}`;
        if (!this.barSubs.has(k)) {
          // Coalesce to at most 4 pushes/s per key/tf, as the contract asks; closed bars go out at once.
          const s = { pending: null, timer: null };
          const flush = () => { s.timer = null; if (s.pending) { this.emitEvt('bar', { key: arg.key, tf: arg.tf, bar: s.pending }); s.pending = null; } };
          s.unsub = this.hub.subscribe(arg.key, arg.tf, (bar) => {
            if (bar.closed) { if (s.pending && s.pending.t !== bar.t) flush(); s.pending = null; this.emitEvt('bar', { key: arg.key, tf: arg.tf, bar }); return; }
            s.pending = bar; if (!s.timer) s.timer = setTimeout(flush, 250);
          });
          this.barSubs.set(k, s);
        }
        return { ok: true };
      }
      case 'chart:unsub': { const k = `${key()}|${arg.tf}`; const s = this.barSubs.get(k); if (s) { s.unsub(); clearTimeout(s.timer); this.barSubs.delete(k); } return { ok: true }; }
      case 'trades:sub': { const k = key(); if (!this.tradeSubs.has(k)) this.tradeSubs.set(k, { unsub: this.hub.subscribeTrades(k, (tr) => { if (!this.tradeBuf.has(k)) this.tradeBuf.set(k, []); this.tradeBuf.get(k).push(tr); }) }); return { ok: true }; }
      case 'trades:unsub': { const k = key(); const s = this.tradeSubs.get(k); if (s) { s.unsub(); this.tradeSubs.delete(k); this.tradeBuf.delete(k); } return { ok: true }; }
      case 'book:watch': {
        if (this.book) { try { this.book.unsub(); } catch { /* replaced */ } this.book = null; }
        if (arg?.key == null) return { ok: true };
        const k = key();
        this.book = { unsub: this.hub.watchBook(k, (b) => this.emitEvt('book', { ...b, k })) };
        return { ok: true };
      }
      case 'funding:history': return this.hub.fundingHistory(String(arg.coin), Date.now() - Math.max(1, Math.min(90, Number(arg.days) || 7)) * 864e5);
      case 'oi:history': return [];
      case 'market:basis': {
        const out = {};
        for (const a of (Array.isArray(arg?.assets) ? arg.assets : []).filter((x) => typeof x === 'string' && x.length < 20).slice(0, 25)) {
          try { out[a] = this.hub.basis(a); } catch (e) { out[a] = { refPx: null, spreads: [], note: e.message }; }
        }
        return out;
      }
      case 'alerts:list': return this.alerts;
      case 'alerts:add': {
        const price = Number(arg?.price);
        if (!(price > 0) || !['above', 'below'].includes(arg?.dir)) throw new Error('alerts:add: invalid price or direction');
        const a = { id: String(++this.alertSeq), key: key(), price, dir: arg.dir, note: String(arg.note || '').slice(0, 120), t: Date.now() };
        this.alerts.push(a); return a;
      }
      case 'alerts:remove': this.alerts = this.alerts.filter((a) => a.id !== String(arg?.id)); return true;
      case 'risk:kill': { const r = this.risk.kill(String(arg?.reason || 'manual').slice(0, 200), 'user'); this.emitEvt('risk', this.riskView()); return { ...r, cancelled: 0 }; }
      // Refusals are returned as values ({ ok: false, reason }), exactly as RiskEngine.reset and
      // ExecutionEngine.closePosition / flattenAll do; the shell must report them itself.
      case 'risk:reset': { const r = this.risk.reset('user', { lead: this.paper.equity(this.hub.numericMids()) }); this.emitEvt('risk', this.riskView()); return r; }
      case 'exec:flatten': {
        const closed = [], failed = [];
        for (const asset of Object.keys(this.paper.s.positions)) { const r = this.closeLead(asset, 'flatten'); if (r.ok) closed.push(`${asset} (lead)`); else failed.push({ asset, book: 'lead', reason: r.reason }); }
        this.emitEvt('portfolio', this.portfolio());
        return { ok: failed.length === 0, cancelled: 0, closed, failed };
      }
      case 'position:close': { const r = this.closeLead(String(arg).slice(0, 20), 'manual'); this.emitEvt('portfolio', this.portfolio()); return r; }
      case 'perf:query': {
        const p = this.paper.view(this.hub.numericMids());
        return { env: 'paper', asOf: Date.now(), ...perf.summarize(p.trades, p.curve, { positions: p.positions, mids: this.hub.numericMids() }), curve: p.curve };
      }
      case 'agent:control': {
        const R = this.registry, k = String(arg?.key || '');
        if (!['pause', 'resume', 'runNow', 'setFreq', 'setPermissions'].includes(arg?.action)) throw new Error('agent:control: unknown action');
        return arg.action === 'setFreq' ? R.setFreq(k, Number(arg.value)) : arg.action === 'setPermissions' ? R.setPermissions(k, arg.value || {}) : R[arg.action](k);
      }
      case 'open:external': this.log('info', `[harness] open:external requested (the dev harness never launches a browser): ${String(arg).slice(0, 200)}`); return true;
      case 'win': return true;
      default: throw new Error(`dev harness: ${ch} is not served (no engine host running it)`);
    }
  }
}

module.exports = { ShellData, AGENTS };

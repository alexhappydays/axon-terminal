'use strict';
// MEMECOIN desk: Solana memecoins (the markets Axiom's Pulse shows), traded directly on-chain through
// Jupiter. Paper by default. Live only through engine/solana/livegate.js: hard SOL cap, one position,
// your approval on every entry, exits automatic.
//
// Pipeline per refresh: discover (DexScreener) -> best pair per token -> survivor-momentum v2
// (engine/solana/strategy.js) -> cheap risk pre-check -> safety (authorities, holder concentration,
// executable round trip) -> fresh executable quote -> independent risk gate -> paper fill, or a live
// proposal you approve -> exits every few seconds from a real sell quote.
//
// Rules: every decision is recorded with its reasons; nothing is filled from a chart price; the global
// kill switch blocks entries (exits keep running); a live send with an unknown outcome is reconciled
// from chain state and never re-sent; snapshots are recorded to disk for later backtests.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { SolanaData, SOL_MINT } = require('./data');
const strategy = require('./strategy');
const { runSafety, SAFETY_DEFAULTS } = require('./safety');
const { evaluateRisk, sizeFor, clampRisk } = require('./risk');
const { SolBook } = require('./book');
const { LiveSwap } = require('./live');
const livegate = require('./livegate');
const { Adaptive, LEVEL_NAMES } = require('./adaptive');
const EST = require('./established');
const { loadWallet } = require('./signer');

const MIN = 60e3;
/** True when an order error is a definite statement about the token (no route), not a transport problem. */
function isDefiniteNoRoute(e) {
  const st = e && e.status;
  if (st && st >= 400 && st < 500 && st !== 408 && st !== 429) return true;
  return /no route|no routes|could not find any route/i.test(String(e && e.message));
}
const DISCOVERY = ['token-profiles', 'token-boosts-latest', 'token-boosts-top'];

function defaultConfig() {
  return { running: false, paused: false, env: 'paper', strategy: {}, exits: {}, risk: {}, safety: {}, liveCapSol: 0, liveAuthorized: false, maxTracked: 220, trackTtlMin: 90, recordSnapshots: true, established: true };
}

class MemeDesk {
  /**
   * store, dataDir: engine store and data folder; getSecret(name); killed(): global kill switch;
   * emit(type, data); audit(what, data); log(level, msg); request: injectable HTTP (tests)
   */
  constructor({ store, dataDir, getSecret = () => null, killed = () => false, emit = () => {}, audit = () => {}, log = () => {}, request, now = Date.now, intervals = {} }) {
    Object.assign(this, { store, dataDir, getSecret, killed, emit, audit, log, now });
    // Hot set (held, signalling, near-signal, trending in the last 5 minutes) every 4 s; everything
    // tracked every 3rd tick (12 s). Positions every 3 s. DexScreener budget: ~40 of 55 calls/min.
    // 220 tracked tokens = 8 DexScreener calls per full refresh; full every 4th tick (16 s) keeps the total
    // (full ~30/min + hot ~15/min + discovery ~3/min) under the 55/min budget.
    this.iv = { probe: 30e3, discover: 20e3, refresh: 4e3, fullEvery: 4, positions: 3e3, ...intervals };
    this.funnel = { at: 0, evaluated: 0, passed: 0, bySetup: {}, reasons: {} };
    this.hot = new Set(); this.refreshN = 0; this.lastDexDiscover = 0;
    this.adaptive = new Adaptive(store.load('meme-adaptive', null));
    const saved = store.load('meme', null);
    this.cfg = { ...defaultConfig(), ...(saved && typeof saved === 'object' ? saved : {}) };
    if (this.cfg.env !== 'live') this.cfg.env = 'paper';
    this.data = new SolanaData({ getConfig: () => ({ rpcUrl: getSecret('solRpc'), jupKey: getSecret('jupiter') }), request, now });
    this.books = { paper: new SolBook({ store, env: 'paper', now }), live: new SolBook({ store, env: 'live', now }) };
    this.history = new Map(); this.tracked = new Map(); this.candidates = new Map();
    this.safetyCache = new Map(); this.noRoute = new Map();
    // The decision log is persisted (debounced) so the reasons behind open positions survive a restart.
    const savedDec = store.load('meme-decisions', null);
    this.decisions = Array.isArray(savedDec) ? savedDec.filter((d) => d && Number.isFinite(d.t) && typeof d.symbol === 'string').slice(0, 300) : [];
    this.proposals = new Map();
    this.inflight = new Set();   // position ids with a live send in progress: reconcile must not touch them
    this.exiting = new Set();    // position ids being exited: never sell the same position twice
    this.timers = []; this.busy = {}; this.lastTick = {};
    this.walletState = { set: false, address: null, error: null }; this.wallet = null; this.walletLamports = null;
    this.adapter = null;
    this.snapDir = dataDir ? path.join(dataDir, 'solana') : null;
    this.loadWallet();
  }

  // ------------------------------------------------------------------ config
  saveCfg() { this.store.save('meme', this.cfg); }
  get book() { return this.books[this.cfg.env]; }
  /** Base settings (yours, clamped), then the adaptive level's overrides, clamped again. */
  baseStrat() { return strategy.clampCfg(this.cfg.strategy); }
  strat() { return this.cfg.adaptive === false ? this.baseStrat() : strategy.clampCfg(this.adaptive.apply(this.baseStrat())); }
  exits() { return strategy.clampExits(this.cfg.exits); }
  risk() { return clampRisk(this.cfg.risk); }
  safetyCfg() { return { ...SAFETY_DEFAULTS, ...this.cfg.safety }; }

  /** Patch from the UI (by a person). Values are clamped; env 'live' is only accepted when the gate is open. */
  configure(patch = {}, by = 'user') {
    if (by !== 'user') return { ok: false, reason: 'only a person can change the memecoin desk' };
    const changes = [];
    const set = (k, v) => { if (JSON.stringify(this.cfg[k]) !== JSON.stringify(v)) { changes.push(k); this.cfg[k] = v; } };
    if (patch.strategy && typeof patch.strategy === 'object') set('strategy', { ...this.cfg.strategy, ...patch.strategy });
    if (patch.exits && typeof patch.exits === 'object') set('exits', { ...this.cfg.exits, ...patch.exits });
    if (patch.risk && typeof patch.risk === 'object') set('risk', { ...this.cfg.risk, ...patch.risk });
    if (patch.liveCapSol != null) { const c = Number(patch.liveCapSol); if (!(c >= 0 && c <= livegate.HARD_CAP_SOL)) return { ok: false, reason: `live cap must be 0..${livegate.HARD_CAP_SOL} SOL` }; set('liveCapSol', c); }
    if (patch.liveAuthorized != null) set('liveAuthorized', patch.liveAuthorized === true);
    if (patch.env != null) {
      if (patch.env === 'live') { const r = this.readiness(); if (!r.available) return { ok: false, reason: `live is locked: ${r.blockers[0]}` }; }
      if (patch.env !== 'paper' && patch.env !== 'live') return { ok: false, reason: 'env must be paper or live' };
      set('env', patch.env);
    }
    if (patch.running != null) { set('running', patch.running === true); if (this.cfg.running) this.start(); else this.stopTimers(); }
    if (patch.paused != null) set('paused', patch.paused === true);
    if (patch.adaptive != null) set('adaptive', patch.adaptive !== false);
    if (patch.established != null) set('established', patch.established !== false);
    this.saveCfg();
    if (changes.length) this.audit('meme-config', { by, changes, env: this.cfg.env });
    this.push();
    return { ok: true, changes, cfg: this.publicCfg() };
  }
  publicCfg() { const { strategy: s, exits: e, risk: r, ...rest } = this.cfg; return { ...rest, strategy: this.strat(), exits: this.exits(), risk: this.risk(), safety: this.safetyCfg() }; }

  // ------------------------------------------------------------------ wallet (secret stays in this process)
  loadWallet() {
    const sec = this.getSecret('solWallet');
    this.wallet = null; this.adapter = null; this.walletLamports = null;
    if (!sec) { this.walletState = { set: false, address: null, error: null }; return; }
    try { this.wallet = loadWallet(sec); this.walletState = { set: true, address: this.wallet.address, error: null }; }
    catch (e) { this.walletState = { set: true, address: null, error: e.message }; }
  }
  onSecretChanged(name) { if (name === 'solWallet') { this.loadWallet(); if (this.cfg.env === 'live') { this.cfg.env = 'paper'; this.saveCfg(); this.audit('meme-config', { by: 'system', changes: ['env'], note: 'wallet key changed: back to paper' }); } } this.push(); }
  async refreshWallet() {
    if (!this.wallet) return;
    try { this.walletLamports = await this.data.balance(this.wallet.address); } catch (e) { this.log('warn', `[meme] wallet balance: ${e.message}`); }
  }
  async selfTest() {
    if (!this.wallet) return { ok: false, reason: 'no valid wallet key stored' };
    await this.refreshWallet();
    this.adapter = await new LiveSwap({ data: this.data, wallet: this.wallet }).selfTest();
    this.audit('meme-selftest', { ready: this.adapter.ready, detail: this.adapter.detail });
    this.push();
    return { ok: this.adapter.ready, adapter: this.adapter };
  }
  readiness() {
    const perf = this.books.paper.performance((p) => p.strategy === strategy.STRATEGY.id && p.version === strategy.STRATEGY.version);
    return livegate.readiness({ perf, wallet: this.walletState, balanceSol: this.walletLamports == null ? null : Number(this.walletLamports) / 1e9, cfg: this.cfg, adapter: this.adapter, killed: this.killed(), now: this.now() });
  }

  // ------------------------------------------------------------------ lifecycle
  start() {
    if (this.timers.length || !this.cfg.running) return;
    const every = (name, ms, fn) => {
      const run = async () => {
        if (this.busy[name]) return;
        this.busy[name] = true;
        try { await fn(); this.lastTick[name] = this.now(); } catch (e) { this.log('warn', `[meme] ${name}: ${e.message}`); }
        finally { this.busy[name] = false; this.push(); }
      };
      run();
      const t = setInterval(run, ms); if (t.unref) t.unref(); this.timers.push(t);
    };
    every('probe', this.iv.probe, () => this.probe());
    every('discover', this.iv.discover, () => this.discover());
    every('refresh', this.iv.refresh, () => this.refresh());
    every('positions', this.iv.positions, () => this.managePositions());
    this.log('info', `[meme] desk started (${this.cfg.env})`);
  }
  stopTimers() { for (const t of this.timers) clearInterval(t); this.timers = []; }
  stop() { this.stopTimers(); clearTimeout(this.decSaveTimer); this.decSaveTimer = null; this.store.save('meme-decisions', this.decisions); this.store.save('meme-adaptive', this.adaptive); for (const b of Object.values(this.books)) b.save(); }

  push() {
    if (this.pushPending) return;
    this.pushPending = true;
    setTimeout(() => { this.pushPending = false; try { this.emit('meme', this.status()); } catch (e) { this.log('warn', `[meme] push: ${e.message}`); } }, 300).unref?.();
  }

  // ------------------------------------------------------------------ ticks
  async probe() { await this.data.probe(); if (this.wallet) await this.refreshWallet(); }

  async discover() {
    const t = this.now();
    // GeckoTerminal trending first: actively traded tokens. DexScreener profiles/boosts mostly list
    // promoted tokens, many old or dead, which starved the strategy of candidates.
    const trending = await this.data.trending(t);
    // DexScreener's promoted lists change slowly: once a minute is enough (saves budget for refreshes).
    let dex = [];
    if (t - this.lastDexDiscover >= 60e3) { this.lastDexDiscover = t; dex = await this.data.discover(DISCOVERY); }
    const jup = this.cfg.established === false ? [] : await this.data.jupiterLists(t);
    for (const m of [...trending, ...dex, ...jup]) if (!this.tracked.has(m)) this.tracked.set(m, t);
    for (const m of trending) this.tracked.set(m, t);   // still trending: keep it from expiring
    const held = new Set([...this.books.paper.positions, ...this.books.live.positions].map((p) => p.mint));
    const drop = (m) => { this.tracked.delete(m); this.history.delete(m); this.candidates.delete(m); };
    for (const [m, at] of this.tracked) if (!held.has(m) && t - at > this.cfg.trackTtlMin * MIN) drop(m);
    const over = this.tracked.size - this.cfg.maxTracked;
    if (over > 0) [...this.tracked.entries()].filter(([m]) => !held.has(m)).sort((a, b) => a[1] - b[1]).slice(0, over).forEach(([m]) => drop(m));
  }

  /** One append per refresh (not per token). */
  /**
   * Snapshot recorder for later replay/backtests. Compact rows (only the fields the strategies read), each
   * token at most once a minute, 7 days kept and at most 1 GB in total (oldest days go first). Writes are
   * asynchronous and serialized so the engine never blocks on disk.
   * (The previous version wrote every full refresh in full: about 600 MB a day at 220 tracked tokens.)
   */
  record(snaps) {
    if (!this.cfg.recordSnapshots || !this.snapDir || !snaps.length) return;
    this.lastRec = this.lastRec || new Map();
    const rows = [];
    for (const x of snaps) {
      if (now0(this.lastRec.get(x.mint)) > x.t - 60e3) continue;
      this.lastRec.set(x.mint, x.t);
      rows.push(JSON.stringify(compactSnap(x)));
    }
    if (this.lastRec.size > 5000) for (const [k, t] of this.lastRec) if (t < snaps[0].t - 3600e3) this.lastRec.delete(k);
    if (!rows.length) return;
    const day = new Date(snaps[0].t).toISOString().slice(0, 10);
    const file = path.join(this.snapDir, `snap-${day}.jsonl`);
    this.recQ = (this.recQ || Promise.resolve()).then(async () => {
      await fs.promises.mkdir(this.snapDir, { recursive: true });
      await fs.promises.appendFile(file, rows.join('\n') + '\n');
      if (this.lastPrune !== day) { this.lastPrune = day; await pruneSnaps(this.snapDir, snaps[0].t); }
    }).catch((e) => this.log('warn', `[meme] snapshot record: ${e.message}`));
  }


  async refresh() {
    const held = [...this.books.paper.positions, ...this.books.live.positions].map((p) => p.mint);
    const full = this.refreshN++ % this.iv.fullEvery === 0;
    const hot = new Set([...held, ...this.hot, ...(this.data.gt.by['5m'] || [])].filter((m) => this.tracked.has(m) || held.includes(m)));
    const mints = full ? [...new Set([...this.tracked.keys(), ...held])] : [...hot].slice(0, 60);
    if (!mints.length) return;
    const pairs = await this.data.bestPairs(mints, this.baseStrat().quotes);
    const now = this.now();
    const sc = { ...this.strat(), __clamped: true };
    const passing = [], fresh = [];
    const fun = { at: now, evaluated: 0, passed: 0, bySetup: { survivor: 0, established: 0 }, reasons: {} };
    for (const [mint, snap] of pairs) {
      const h = this.history.get(mint) || [];
      if (!h.length || snap.t > h[h.length - 1].t) { h.push(snap); if (h.length > 360) h.splice(0, h.length - 360); this.history.set(mint, h); fresh.push(snap); }
      // Two setups: survivor (young pairs) and established breakout (older, deep, organic). The first that
      // passes wins; otherwise keep the decision that got furthest (fewest reasons) for the view.
      const d1 = strategy.evaluate(h, sc, now);
      const d2 = this.cfg.established === false ? null : EST.evaluateEstablished(h, null, now, this.data.jupMeta(mint));
      const d = (d1 && d1.pass) ? d1 : (d2 && d2.pass) ? d2 : [d1, d2].filter(Boolean).sort((a, b) => a.reasons.length - b.reasons.length)[0];
      if (!d) continue;
      fun.evaluated++;
      if (d.pass) { fun.passed++; fun.bySetup[d.setup || 'survivor']++; }
      else { const k = String(d.reasons[0] || '').replace(/[\d.$%,]+/g, '#').replace(/\s+/g, ' ').slice(0, 60); fun.reasons[k] = (fun.reasons[k] || 0) + 1; }
      const holding = held.includes(mint);
      // Hot: passing, or failing on at most two counts that are not structural (age, quote, liquidity).
      const structural = (d.reasons || []).some((r) => /^pair |^quote |liquidity \$|older than|not a survivor|unknown/.test(r));
      if (holding || d.pass || (!structural && d.reasons.length <= 2)) this.hot.add(mint); else this.hot.delete(mint);
      if (d.pass && !holding) this.adaptive.signal(mint, d.symbol, snap.priceNative, now);
      const prev = this.candidates.get(mint);
      const keepStage = prev && ['UNSAFE', 'PROPOSED'].includes(prev.stage) && d.pass;
      this.candidates.set(mint, { mint, symbol: d.symbol, setup: d.setup || 'survivor', score: d.score, pass: d.pass, f: d.f, snap, t: now,
        stage: holding ? 'HOLDING' : keepStage ? prev.stage : d.pass ? 'SIGNAL' : 'FILTERED', reasons: holding ? ['position open: managed by exit rules'] : keepStage ? prev.reasons : d.reasons });
      if (d.pass && !holding) passing.push(d);
    }
    if (full) { this.record(fresh); this.adaptive.setBreadth([...pairs.values()]); this.funnel = fun; }
    for (const m of this.hot) if (!this.tracked.has(m) && !held.includes(m)) this.hot.delete(m);
    this.adaptive.resolve((m) => this.history.get(m), now);
    const lv = this.adaptive.update(now);
    if (lv.changed) {
      const name = LEVEL_NAMES[lv.to];
      this.note('', 'ADAPTIVE', 'ADAPT', true, [`level ${LEVEL_NAMES[lv.from]} -> ${name}`, ...lv.why]);
      this.emit('alert', { kind: 'info', title: `Memecoin strategy: ${name}`, body: lv.why[0] || '' });
    }
    if (!this.adaptSaveT || now - this.adaptSaveT > 30e3) { this.adaptSaveT = now; this.store.save('meme-adaptive', this.adaptive); }
    passing.sort((a, b) => b.score - a.score);
    for (const d of passing) { const r = await this.tryEnter(d); if (r !== 'SKIP') break; }
    // expire stale live proposals
    for (const [id, p] of this.proposals) if (now - p.t > 90e3) { this.proposals.delete(id); this.note(p.mint, p.symbol, 'PROPOSAL', false, ['expired without approval'], p.score); }
  }

  riskCtx(env = this.cfg.env) {
    const now = this.now(), b = this.books[env], r = this.risk();
    const streak = b.lossStreak(now - 24 * 3600e3);
    const hv = this.data.health.view(120e3, now);
    return {
      mode: env, now, killed: this.killed(), paused: !!this.cfg.paused,
      healthReady: Object.fromEntries(Object.entries(hv).map(([k, v]) => [k, v.status])),
      open: [...b.open(), ...b.pending()].map((p) => ({ mint: p.mint })), entriesLastHour: b.entriesSince(now - 3600e3),
      lastExit: b.lastExits(now - r.cooldownMin * MIN), realizedTodaySol: b.todaySol(now), unrealizedSol: b.unrealizedSol(),
      consecutiveLosses: streak.n, lastLossAt: streak.last,
      equitySol: env === 'live' ? (this.walletLamports == null ? 0 : Number(this.walletLamports) / 1e9) : b.equitySol(),
      liveCapSol: this.cfg.liveCapSol, walletSol: this.walletLamports == null ? null : Number(this.walletLamports) / 1e9,
    };
  }

  note(mint, symbol, stage, approved, reasons, score = null) {
    this.decisions.unshift({ t: this.now(), env: this.cfg.env, mint, symbol, stage, approved, reasons, score });
    if (this.decisions.length > 300) this.decisions.length = 300;
    if (!this.decSaveTimer) {
      this.decSaveTimer = setTimeout(() => { this.decSaveTimer = null; this.store.save('meme-decisions', this.decisions); }, 2000);
      if (this.decSaveTimer.unref) this.decSaveTimer.unref();
    }
    this.audit('meme-decision', { env: this.cfg.env, mint, symbol, stage, approved, reasons: reasons.slice(0, 6), score });
  }
  setStage(mint, stage, reasons) { const c = this.candidates.get(mint); if (c) { c.stage = stage; c.reasons = reasons; } }

  /** 'SKIP' = rejected before any expensive call (try the next candidate); 'REJECTED' / 'ENTERED' / 'PROPOSED' otherwise. */
  async tryEnter(d) {
    const env = this.cfg.env, now = this.now(), r = this.risk();
    if (env === 'live' && d.strategy !== strategy.STRATEGY.id) { this.setStage(d.mint, 'RISK_BLOCKED', [`${d.strategy} is paper-only until it has its own paper record`]); return 'SKIP'; }
    if (env === 'live' && [...this.proposals.values()].some((p) => p.mint === d.mint)) return 'SKIP';
    let safety = this.safetyCache.get(d.mint);
    if (safety && !safety.passed && now - safety.t < 10 * MIN) { this.setStage(d.mint, 'UNSAFE', safety.reasons); return 'SKIP'; }
    const ctx0 = this.riskCtx(env);
    const pre = evaluateRisk(d, { passed: true, reasons: [] }, { t: now, inAmount: 0n }, ctx0, r);
    if (!pre.approved) { this.setStage(d.mint, 'RISK_BLOCKED', pre.reasons); return 'SKIP'; }
    const lamports = BigInt(Math.floor(sizeFor(ctx0, r) * 1e9));
    if (!safety || now - safety.t >= 10 * MIN) {
      safety = (await runSafety(this.data, d.mint, lamports, this.safetyCfg())).report;
      // A transient failure (network, rate limit, 5xx) says nothing about the token: don't blacklist it.
      if (safety.transient) { this.setStage(d.mint, 'RISK_BLOCKED', ['safety check could not complete (feed error); will retry', ...safety.reasons]); return 'REJECTED'; }
      this.safetyCache.set(d.mint, safety);
      if (!safety.passed) { this.note(d.mint, d.symbol, 'SAFETY', false, safety.reasons, d.score); this.setStage(d.mint, 'UNSAFE', safety.reasons); return 'REJECTED'; }
    }
    let quote = null;
    try { quote = await this.data.order(SOL_MINT, d.mint, lamports); } catch (e) { this.log('warn', `[meme] entry quote ${d.symbol}: ${e.message}`); }
    if (env === 'live') await this.refreshWallet();
    const risk = evaluateRisk(d, safety, quote, this.riskCtx(env), r);
    this.note(d.mint, d.symbol, 'RISK', risk.approved, risk.approved ? d.reasons : risk.reasons, d.score);
    if (!risk.approved || !quote) { this.setStage(d.mint, 'RISK_REJECTED', risk.reasons); return 'REJECTED'; }

    if (env === 'live') {
      const id = crypto.randomUUID();
      this.proposals.set(id, { id, t: this.now(), mint: d.mint, symbol: d.symbol, score: d.score, lamports, quote, decision: d, safety });
      this.setStage(d.mint, 'PROPOSED', ['waiting for your approval (60 s)', ...d.reasons]);
      this.emit('alert', { kind: 'trade', title: `Memecoin entry proposed: ${d.symbol}`, body: `${Number(lamports) / 1e9} SOL · approve in MEMECOINS within 60 s` });
      return 'PROPOSED';
    }
    return this.enter('paper', d, lamports, quote);
  }

  async enter(env, d, lamports, quote) {
    const b = this.books[env];
    const p = b.intent({ mint: d.mint, symbol: d.symbol, strategy: d.strategy, version: d.version, lamports, entryLiq: d.f.liq, rationale: d.reasons.join('; '), invalidation: d.invalidation, score: d.score });
    if (env === 'paper') {
      const fill = b.paperBuy(lamports, quote);
      if (!fill.ok) { b.void(p.id); this.note(d.mint, d.symbol, 'FILL', false, [fill.error], d.score); return 'REJECTED'; }
      b.filled(p.id, { cost: fill.cost, tokens: fill.tokens });
    } else {
      const before = this.walletLamports;
      this.inflight.add(p.id);
      let res;
      try { res = await new LiveSwap({ data: this.data, wallet: this.wallet, log: this.log }).buy(d.mint, lamports, quote); }
      finally { this.inflight.delete(p.id); }
      this.audit('meme-live-buy', { id: p.id, mint: d.mint, ok: res.ok, uncertain: res.uncertain, sig: res.sig, error: res.error || null });
      if (!res.ok) {
        if (res.uncertain) { b.unknown(p.id); this.log('error', `[meme] LIVE BUY OUTCOME UNKNOWN ${d.symbol}: reconciling from chain`); }
        else { b.void(p.id); this.note(d.mint, d.symbol, 'LIVE_BUY', false, [res.error], d.score); }
        return 'REJECTED';
      }
      await this.refreshWallet();
      const cost = before != null && this.walletLamports != null && before > this.walletLamports ? before - this.walletLamports : res.inAmount + 105000n;
      b.filled(p.id, { cost, tokens: res.outAmount, sig: res.sig });
    }
    this.setStage(d.mint, 'ENTERED', d.reasons);
    this.log('info', `[meme] ENTER ${env} ${d.symbol} ${(Number(b.get(p.id).cost) / 1e9).toFixed(4)} SOL`);
    this.emit('alert', { kind: 'trade', title: `Memecoin ${env} entry: ${d.symbol}`, body: d.reasons[0] });
    return 'ENTERED';
  }

  /** A person approves or rejects a live proposal. */
  async decide(id, approve, by = 'user') {
    if (by !== 'user') return { ok: false, reason: 'only a person can approve a live trade' };
    const pr = this.proposals.get(id);
    if (!pr) return { ok: false, reason: 'proposal not found or expired' };
    this.proposals.delete(id);
    if (!approve) { this.note(pr.mint, pr.symbol, 'PROPOSAL', false, ['rejected by you'], pr.score); this.setStage(pr.mint, 'FILTERED', ['rejected by you']); this.push(); return { ok: true, rejected: true }; }
    const approvalT = this.now();
    await this.refreshWallet();
    // Re-quote and re-run the full risk gate at approval time.
    let quote = null;
    try { quote = await this.data.order(SOL_MINT, pr.mint, pr.lamports, { priority: 'high' }); } catch (e) { return { ok: false, reason: `re-quote failed: ${e.message}` }; }
    // Re-run the strategy on the current snapshot history: the signal must still hold now.
    const d = strategy.evaluate(this.history.get(pr.mint) || [], { ...this.strat(), __clamped: true }, this.now());
    if (!d || !d.pass) { const why = d ? d.reasons : ['no current market data']; this.note(pr.mint, pr.symbol, 'APPROVAL', false, ['signal no longer holds', ...why], pr.score); this.push(); return { ok: false, reason: `signal no longer holds: ${why[0]}` }; }
    const risk = evaluateRisk(d, pr.safety, quote, this.riskCtx('live'), this.risk());
    const guard = livegate.guardEntry({ sizeSol: Number(pr.lamports) / 1e9, approved: true, approvalT, quoteT: pr.t }, { ready: this.readiness(), livePositions: this.books.live.open().length + this.books.live.pending().length, now: this.now() });
    this.audit('meme-approve', { id, mint: pr.mint, by, risk: risk.reasons, guard: guard.reason });
    if (!risk.approved) { this.note(pr.mint, pr.symbol, 'APPROVAL', false, risk.reasons, pr.score); this.push(); return { ok: false, reason: risk.reasons[0] }; }
    if (!guard.ok) { this.note(pr.mint, pr.symbol, 'APPROVAL', false, [guard.reason], pr.score); this.push(); return { ok: false, reason: guard.reason }; }
    const r = await this.enter('live', d, pr.lamports, quote);
    this.push();
    return { ok: r === 'ENTERED', result: r };
  }

  async managePositions() {
    if (this.wallet && this.books.live.pending().length) await this.reconcile();
    for (const env of ['paper', 'live']) {
      const b = this.books[env];
      if (env === 'live' && b.open().length && !this.wallet) { this.log('error', '[meme] LIVE positions are open but no valid wallet key is loaded: exits cannot be sent'); continue; }
      for (const p of b.open()) {
        let quote = null, value = null;
        try { quote = await this.data.order(p.mint, SOL_MINT, p.tokens, { priority: 'high' }); value = env === 'paper' ? b.netSell(quote) : quote.outAmount; this.noRoute.set(p.id, 0); }
        catch (e) {
          // Only a definite answer ("no route" / 4xx about this token) counts toward NO_SELL_ROUTE. A rate
          // limit, timeout or outage says nothing about the token: hold and try again next check.
          if (isDefiniteNoRoute(e)) this.noRoute.set(p.id, (this.noRoute.get(p.id) || 0) + 1);
          else this.log('warn', `[meme] ${p.symbol}: sell quote unavailable (${String(e.message).slice(0, 80)}); holding`);
        }
        if (value != null) b.mark(p.id, value);
        const snap = (this.history.get(p.mint) || []).slice(-1)[0];
        const live = strategy.liveFeatures(this.history.get(p.mint) || [], this.now());
        const exitCfg = p.strategy === EST.ESTABLISHED.id ? EST.EST_EXITS : this.cfg.exits;
        const why = strategy.decideExit({ cost: p.cost, peak: p.peak, opened: p.opened, entryLiq: p.entryLiq }, { value, liq: snap ? snap.liq : null, now: this.now(), noRoute: this.noRoute.get(p.id) || 0, live }, exitCfg);
        if (why) await this.exit(env, p, why, quote);
      }
    }
  }

  async exit(env, p, reason, quote) {
    if (this.exiting.has(p.id)) return;
    this.exiting.add(p.id);
    try { await this.exitOnce(env, p, reason, quote); } finally { this.exiting.delete(p.id); }
  }
  async exitOnce(env, p, reason, quote) {
    const b = this.books[env];
    if (!b.get(p.id) || b.get(p.id).status !== 'OPEN') return;   // already closed by another path
    let q = quote;
    if (!q || this.now() - q.t > 3000) { try { q = await this.data.order(p.mint, SOL_MINT, p.tokens, { priority: 'high' }); } catch { q = null; } }
    if (!q) {
      if (reason === 'NO_SELL_ROUTE' && env === 'paper') { const c = b.close(p.id, { exit: 0n, reason: 'NO_SELL_ROUTE (booked as a total loss)' }); this.onClosed(env, c); }
      else if (env === 'live') this.log('error', `[meme] LIVE ${p.symbol}: no sell route; position stays open and retries`);
      return;
    }
    if (env === 'paper') { const c = b.close(p.id, { exit: b.netSell(q), reason }); this.onClosed(env, c); return; }
    const before = this.walletLamports;
    const res = await new LiveSwap({ data: this.data, wallet: this.wallet, log: this.log }).sell(p.mint, p.tokens, q);
    this.audit('meme-live-sell', { id: p.id, mint: p.mint, reason, ok: res.ok, uncertain: res.uncertain, sig: res.sig, error: res.error || null });
    if (!res.ok) { if (res.uncertain) b.unknown(p.id); this.log('error', `[meme] LIVE exit ${p.symbol} failed: ${res.error}`); return; }
    await this.refreshWallet();
    const got = before != null && this.walletLamports != null && this.walletLamports > before ? this.walletLamports - before : res.outAmount;
    this.onClosed(env, b.close(p.id, { exit: got, reason, sig: res.sig }));
  }
  onClosed(env, c) {
    if (!c) return;
    const pnl = Number(c.exit - c.cost) / 1e9;
    this.log('info', `[meme] EXIT ${env} ${c.symbol} ${c.exitReason} ${pnl >= 0 ? '+' : ''}${pnl.toFixed(4)} SOL`);
    this.audit('meme-close', { env, id: c.id, mint: c.mint, reason: c.exitReason, pnlSol: pnl });
    this.emit('alert', { kind: 'trade', title: `Memecoin ${env} exit: ${c.symbol}`, body: `${c.exitReason} · ${pnl >= 0 ? '+' : ''}${pnl.toFixed(4)} SOL` });
  }

  /** Live only: resolve PENDING/UNKNOWN from on-chain balances. Never re-sends. */
  async reconcile() {
    const b = this.books.live;
    for (const p of b.pending()) {
      if (this.inflight.has(p.id)) continue;                       // a send is still in progress
      if (this.now() - p.opened < 20e3 && p.status === 'PENDING') continue;
      try {
        const bal = await this.data.tokenBalance(this.wallet.address, p.mint);
        if (bal > 0n) { b.filled(p.id, { cost: p.cost, tokens: bal, sig: p.entrySig }); this.audit('meme-reconcile', { id: p.id, result: 'open', tokens: bal.toString() }); }
        else if (p.tokens === 0n) { b.void(p.id); this.audit('meme-reconcile', { id: p.id, result: 'entry never landed' }); }
        else { this.onClosed('live', b.close(p.id, { exit: 0n, reason: 'RECONCILED: tokens gone, exit value unknown (check the explorer)' })); }
      } catch (e) { this.log('warn', `[meme] reconcile ${p.symbol}: ${e.message}`); }
    }
  }

  /** Person-initiated: exit every open position in an environment now. */
  async flatten(env = this.cfg.env, by = 'user') {
    if (by !== 'user') return { ok: false, reason: 'only a person can flatten' };
    const list = this.books[env].open();
    this.audit('meme-flatten', { env, by, count: list.length });
    for (const p of list) await this.exit(env, p, 'MANUAL_FLATTEN', null);
    this.push();
    return { ok: true, count: list.length };
  }

  status() {
    const now = this.now();
    const cands = [...this.candidates.values()]
      .sort((a, b) => ({ HOLDING: 0, PROPOSED: 0, ENTERED: 1, SIGNAL: 1 }[a.stage] ?? 2) - ({ HOLDING: 0, PROPOSED: 0, ENTERED: 1, SIGNAL: 1 }[b.stage] ?? 2) || b.score - a.score || (b.snap.liq || 0) - (a.snap.liq || 0))
      .slice(0, 100)
      .map((c) => ({ mint: c.mint, symbol: c.symbol, setup: c.setup || 'survivor', name: c.snap.name, score: c.score, pass: c.pass, stage: c.stage, reasons: c.reasons, t: c.snap.t,
        priceUsd: c.snap.priceUsd, liq: c.snap.liq, fdv: c.snap.fdv, m5: c.snap.chg.m5 ?? null, h1: c.snap.chg.h1 ?? null, sinceLaunch: c.f.sinceLaunch,
        ageMin: c.f.ageMin, buys: c.f.m5Buys, sells: c.f.m5Sells, h1Buys: c.f.h1Buys, volAccel: c.f.volAccel, url: c.snap.url, dex: c.snap.dex,
        spark: (this.history.get(c.mint) || []).slice(-60).map((s) => [s.t, s.priceUsd]) }));
    return {
      t: now, cfg: this.publicCfg(), running: this.timers.length > 0, killed: this.killed(),
      strategy: strategy.STRATEGY, health: this.data.health.view(120e3, now), quarantined: this.data.quarantined, lastTick: this.lastTick,
      tracked: this.tracked.size, funnel: this.funnel, setups: { established: this.cfg.established !== false, establishedPerf: this.books.paper.performance((p) => p.strategy === EST.ESTABLISHED.id) },
      discovery: { jupiter: this.data.jl ? { counts: this.data.jl.counts, error: this.data.jl.lastErr, okAt: this.data.jl.lastOk, known: this.data.jl.meta.size } : null, trending: this.data.gt.cache.length, trending5m: this.data.gt.by['5m'].length, trendingOkAt: this.data.gt.lastOk, trendingError: this.data.gt.lastErr, hot: this.hot.size },
      adaptive: { enabled: this.cfg.adaptive !== false, ...this.adaptive.view() }, cadence: { hotMs: this.iv.refresh, fullMs: this.iv.refresh * this.iv.fullEvery, positionsMs: this.iv.positions }, candidates: cands, decisions: this.decisions.slice(0, 80),
      proposals: [...this.proposals.values()].map((p) => ({ id: p.id, t: p.t, mint: p.mint, symbol: p.symbol, score: p.score, sizeSol: Number(p.lamports) / 1e9, reasons: p.decision.reasons, expiresIn: Math.max(0, 60e3 - (now - p.t)) })),
      paper: this.books.paper.view(), live: this.books.live.view(),
      wallet: { ...this.walletState, balanceSol: this.walletLamports == null ? null : Number(this.walletLamports) / 1e9 },
      readiness: this.readiness(),
    };
  }
}

const now0 = (v) => (Number.isFinite(v) ? v : -Infinity);
/** Fields the strategies and a replay need; drops names, URLs and other display-only text. */
function compactSnap(x) {
  return { t: x.t, mint: x.mint, symbol: x.symbol, quote: x.quote, pair: x.pair, dex: x.dex, priceNative: x.priceNative, priceUsd: x.priceUsd, liq: x.liq, fdv: x.fdv, created: x.created,
    txns: { m5: x.txns && x.txns.m5, h1: x.txns && x.txns.h1 }, vol: { m5: x.vol && x.vol.m5, h1: x.vol && x.vol.h1 }, chg: x.chg };
}
const SNAP_KEEP_DAYS = 7, SNAP_MAX_BYTES = 1024 ** 3;
async function pruneSnaps(dir, t) {
  const cutoff = new Date(t - SNAP_KEEP_DAYS * 86400e3).toISOString().slice(0, 10);
  const files = (await fs.promises.readdir(dir)).map((f) => [f, /^snap-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f)]).filter(([, m]) => m).sort((a, b) => (a[1][1] < b[1][1] ? -1 : 1));
  let total = 0;
  const sized = [];
  for (const [f, m] of files) { const st = await fs.promises.stat(path.join(dir, f)); sized.push({ f, day: m[1], size: st.size }); total += st.size; }
  for (const x of sized) {
    if (x.day < cutoff || total > SNAP_MAX_BYTES) { await fs.promises.unlink(path.join(dir, x.f)); total -= x.size; }
  }
}

module.exports = { MemeDesk, compactSnap, pruneSnaps, defaultConfig, isDefiniteNoRoute };

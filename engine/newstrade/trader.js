'use strict';
// NEWS TRADER: reads headlines as they arrive, asks Claude what each means for BTC/ETH/SOL, waits for the
// price to confirm, then trades Hyperliquid perps through the execution engine (paper book 'newsflash';
// live only through the engine's live gate, which this module cannot open).
//
// Every headline gets a pipeline record the view shows: prefilter -> Claude read -> watching (price) ->
// traded / rejected / expired, with the numbers. Every analysed read is also scored afterwards (price
// +5/+15/+60 min vs the read, net of costs) so the record shows whether Claude's reads are worth trading.
//
// Safety: kill switch, pause and the engine's risk checks apply to every order; one position per coin;
// cooldown per coin; a daily trade cap; conflicting reads cancel each other; never trades against the move;
// time stop closes positions after their horizon. Claude's text is untrusted: only the validated schema
// fields are used, and none of them can change a limit.
const L = require('./logic');
const crypto = require('crypto');
const livegate = require('../livegate');
const { cloidFrom } = require('../hl/sign');

// Live on Hyperliquid mainnet, by the owner's choice, unlocks with a SHORTER paper record than the general
// gate (7 days and 20 closed trades instead of 30 and 30); profit factor, return and drawdown rules are the same.
const NEWS_GATE = Object.freeze({ minDays: 7, minTrades: 20, minProfitFactor: 1.2, minReturnPct: 0, maxDrawdownPct: 15 });
const PROPOSAL_TTL_MS = 90e3;     // a live proposal must be approved within 90 s: news trades go stale fast
const MAX_DRIFT_FRAC = 0.5;       // refuse at approval if the price ran more than half the stop distance either way

const BOOK = 'newsflash';
const SAMPLE_MS = 2000, KEEP_MS = 3 * 3600e3, MAX_PIPE = 300, MAX_OUTCOMES = 400;
const OUTCOME_AT = [5, 15, 60];
const COST_PCT = 0.12;   // taker in + out + slippage, % of notional (Hyperliquid base tier), for the read study

class NewsTrader {
  /**
   * news (EventEmitter 'articles'), llm ({ json, status? }), hub ({ mids(), history(key, tf, opts) }),
   * exec ({ submit, closePosition }), book (Paper for BOOK), store, killed(), audit(what, data), emit(type, data),
   * alert(kind, title, body), log(level, msg), now(), getModel() -> model id or null.
   */
  constructor({ news, llm, hub, exec, book, store, killed = () => false, audit = () => {}, emit = () => {}, alert = () => {}, log = () => {}, now = Date.now, getModel = () => null, hl = null, liveReady = () => null } = {}) {
    Object.assign(this, { news, llm, hub, exec, book, store, killed, audit, emit, alert, log, now, getModel, hl, liveReady });
    const saved = store.load('newstrade', null) || {};
    this.cfg = { enabled: saved.enabled !== false, paused: !!saved.paused, strategy: L.clampCfg(saved.strategy || {}), mode: saved.mode === 'live' ? 'live' : 'paper', liveRiskPct: clampRisk(saved.liveRiskPct) };
    const lv = store.load('newstrade-live', null) || {};
    // Proposals never survive a restart (prices moved); live positions are re-read from the exchange.
    this.live = { proposals: [], trades: Array.isArray(lv.trades) ? lv.trades.slice(-200) : [], open: lv.open && typeof lv.open === 'object' ? lv.open : {}, account: null, error: null, busy: false, lastAcctAt: 0 };
    const st = store.load('newstrade-state', null) || {};
    this.pipe = Array.isArray(st.pipe) ? st.pipe.slice(-MAX_PIPE) : [];
    // Work in flight does not survive a restart (the price wait is in memory, and the news has aged).
    for (const r of this.pipe) if (['queued', 'analysing', 'watching'].includes(r.stage)) { r.stage = 'expired'; r.reasons = ['app restarted before it finished']; for (const w of r.watch || []) if (w.state === 'watching') { w.state = 'expired'; w.reasons = ['app restarted']; } }
    this.outcomes = Array.isArray(st.outcomes) ? st.outcomes.slice(-MAX_OUTCOMES) : [];
    this.trades = Array.isArray(st.trades) ? st.trades.slice(-200) : [];
    this.cooldown = st.cooldown && typeof st.cooldown === 'object' ? st.cooldown : {};
    this.day = st.day && typeof st.day === 'object' ? st.day : { date: null, n: 0 };
    this.open = st.open && typeof st.open === 'object' ? st.open : {};   // coin -> { pipeId, openedAt, holdMin }
    this.series = Object.fromEntries(L.COINS.map((c) => [c, []]));
    this.watch = [];             // reads waiting for price confirmation (in memory: a restart drops stale waits)
    this.queue = [];             // articles waiting for Claude
    this.analysing = 0;
    this.llmState = { ok: null, error: null, at: null, calls: 0 };
    this.timer = null; this.dirty = false; this.seeded = false;
    this.onArticles = (arr) => this.ingest(arr);
  }

  /* ------------------------------------------------------------------ lifecycle */
  start() {
    if (this.timer) return;
    this.news.on('articles', this.onArticles);
    this.timer = setInterval(() => this.tick().catch((e) => this.log('warn', `[news-trader] tick: ${e.message}`)), SAMPLE_MS);
    if (this.timer.unref) this.timer.unref();
    this.seed().catch((e) => this.log('warn', `[news-trader] price seed: ${e.message}`));
  }
  stop() { clearInterval(this.timer); this.timer = null; this.news.off('articles', this.onArticles); this.save(); }
  save() {
    this.store.save('newstrade-state', { pipe: this.pipe.slice(-MAX_PIPE), outcomes: this.outcomes.slice(-MAX_OUTCOMES), trades: this.trades.slice(-200), cooldown: this.cooldown, day: this.day, open: this.open });
    this.dirty = false;
  }

  /** One hour of 1-minute closes per coin, so noise can be measured right after a restart. */
  async seed() {
    for (const c of L.COINS) {
      const bars = await this.hub.history(`hl:${c}`, '1m', { limit: 120 });
      const rows = (bars && bars.bars) || bars || [];
      const pts = rows.filter((b) => b && b.c > 0 && Number.isFinite(b.t)).map((b) => ({ t: b.t + 60e3, p: b.c }));
      const s = this.series[c];
      this.series[c] = [...pts.filter((x) => !s.length || x.t < s[0].t), ...s];
    }
    this.seeded = true;
  }

  sample(now) {
    const mids = this.hub.mids();
    for (const c of L.COINS) {
      const m = mids[c];
      if (!m || m.stale || !(m.p > 0)) continue;
      const s = this.series[c];
      if (!s.length || now - s[s.length - 1].t >= SAMPLE_MS - 50) s.push({ t: now, p: m.p });
      while (s.length && now - s[0].t > KEEP_MS) s.shift();
    }
  }

  /* ------------------------------------------------------------------ headlines */
  ingest(arr) {
    const now = this.now();
    for (const a of Array.isArray(arr) ? arr : []) {
      if (!a || !a.id || this.pipe.some((p) => p.id === a.id)) continue;
      const f = L.prefilter(a, this.cfg.strategy, now);
      const rec = { id: a.id, t: a.t || a.firstSeenAt, seenAt: a.firstSeenAt || now, timeBasis: a.timeBasis || null, source: a.source, tier: a.tier, title: a.title, link: a.link || null, coins: f.coins, stage: f.pass ? 'queued' : 'filtered', reasons: f.reasons, read: null, watch: [] };
      this.pipe.push(rec);
      if (f.pass) this.queue.push({ a, rec });
    }
    if (this.pipe.length > MAX_PIPE) this.pipe.splice(0, this.pipe.length - MAX_PIPE);
    this.dirty = true;
    this.pump();
  }

  /** Claude reads queued headlines, up to 3 at once, newest first. */
  pump() {
    while (this.analysing < 3 && this.queue.length) {
      this.queue.sort((x, y) => (y.a.t || 0) - (x.a.t || 0));
      const job = this.queue.shift();
      this.analysing++;
      this.analyse(job).catch((e) => { job.rec.stage = 'error'; job.rec.reasons = [String(e.message || e).slice(0, 200)]; })
        .finally(() => { this.analysing--; this.dirty = true; this.pump(); });
    }
  }
  async analyse({ a, rec }) {
    if (!this.cfg.enabled) { rec.stage = 'skipped'; rec.reasons = ['news trader is switched off']; return; }
    if (this.now() - (a.t || a.firstSeenAt) > this.cfg.strategy.maxAgeMin * 60e3) { rec.stage = 'filtered'; rec.reasons = ['too old by the time it was analysed']; return; }
    rec.stage = 'analysing';
    let ans;
    const t0 = this.now();
    try {
      ans = await this.llm.json({ role: 'news', model: this.getModel() || undefined, system: L.SYSTEM, user: L.userPrompt(a), schema: L.SCHEMA, effort: 'low', maxTokens: 800, untrusted: true, agent: 'NEWS-T', purpose: 'news trade read', priority: 5, deadlineMs: 20000 });
      this.llmState = { ok: true, error: null, at: this.now(), calls: this.llmState.calls + 1, latencyMs: this.now() - t0 };
    } catch (e) {
      this.llmState = { ...this.llmState, ok: false, error: String(e.message || e).slice(0, 160), at: this.now() };
      rec.stage = 'error'; rec.reasons = [`Claude: ${this.llmState.error}`];
      return;
    }
    rec.read = { novelty: ans.novelty, verification: ans.verification, eventType: ans.eventType, summary: String(ans.summary || '').slice(0, 240), coins: (ans.coins || []).slice(0, 3).map((c) => ({ coin: c.coin, direction: c.direction, magnitude: c.magnitude, confidence: Math.max(0, Math.min(1, Number(c.confidence) || 0)), horizonMin: c.horizonMin })), latencyMs: this.now() - t0 };
    this.recordReads(rec);
    const { reads, why } = L.readsFrom(ans, this.cfg.strategy);
    if (!reads.length) { rec.stage = 'no-trade'; rec.reasons = [why || 'no tradeable read']; return; }
    const now = this.now();
    for (const r of reads) {
      if (L.conflicting(this.watch, r.coin, r.side, now, this.cfg.strategy.confirmWindowMin * 60e3)) {
        for (const w of this.watch) if (w.coin === r.coin && w.side !== r.side) { w.state = 'rejected'; w.reasons = ['conflicting headline in the other direction']; }
        rec.watch.push({ ...r, state: 'rejected', reasons: ['conflicting headline in the other direction'] });
        continue;
      }
      const w = { ...r, pipeId: rec.id, t0: rec.t, createdAt: now, state: 'watching', reasons: [], m: null };
      this.watch.push(w);
      rec.watch.push(w);
    }
    rec.stage = rec.watch.some((w) => w.state === 'watching') ? 'watching' : 'no-trade';
  }

  /* ------------------------------------------------------------------ the loop */
  /** One tick at a time: the timer fires every 2 s, but a tick can wait longer on the network. */
  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try { await this.tickOnce(); } finally { this.ticking = false; }
  }
  async tickOnce() {
    const now = this.now();
    this.sample(now);
    this.manageOpen(now);
    await this.manageLive(now).catch((e) => { this.live.error = e.message; });
    for (const w of this.watch) if (w.state === 'watching') await this.check(w, now);
    this.watch = this.watch.filter((w) => w.state === 'watching' || now - w.createdAt < 3600e3);
    for (const rec of this.pipe) if (rec.stage === 'watching' && !rec.watch.some((w) => w.state === 'watching')) rec.stage = rec.watch.some((w) => w.state === 'traded') ? 'traded' : rec.watch[0] ? rec.watch[0].state : 'no-trade';
    this.scoreOutcomes(now);
    if (this.dirty) { this.save(); this.emit('newstrade', this.status()); }
  }

  async check(w, now) {
    const cfg = this.cfg.strategy;
    const c = L.confirm(w, this.series[w.coin], w.t0, now, cfg);
    w.m = c.m; w.reasons = c.reasons;
    if (c.state === 'waiting') return;
    this.dirty = true;
    if (c.state !== 'confirmed') { w.state = c.state; return; }
    w.state = 'sending';                       // claimed before any await: nothing else may act on this read
    const block = this.blockers(w.coin, now);
    if (block.length) { w.state = 'rejected'; w.reasons = block; return; }
    const p = this.series[w.coin][this.series[w.coin].length - 1].p;
    const pl = L.plan(w, p, c.m.sigma1m, c.m.movePct, cfg);
    const intent = {
      id: `news-${w.pipeId.slice(0, 12)}-${w.coin}`, t: now, env: 'paper', strategyId: BOOK, agentIds: ['NEWS-T'], asset: w.coin, side: w.side,
      entry: { type: 'market', price: null }, stop: pl.stop, targets: [pl.tp], invalidation: { price: pl.stop, rule: `stop ${pl.stopPct}% (noise and move-scaled)` },
      lev: pl.lev, confidence: w.confidence, horizonH: pl.holdMin / 60,
      rationale: `[news] ${(this.pipe.find((r) => r.id === w.pipeId) || {}).title || ''}`.slice(0, 600),
      evidence: [`Claude: ${w.side} ${w.coin}, ${w.magnitude}, confidence ${w.confidence.toFixed(2)}`, c.reasons[0], `stop ${pl.stopPct}% · take ${pl.takePct}% (${pl.R}R) · ${pl.lev}x · max hold ${pl.holdMin} min`],
    };
    if (this.cfg.mode === 'live') await this.proposeLive(w, pl, p, now, intent.rationale.slice(7, 200)).catch((e) => { w.liveNote = `live: ${e.message}`; });
    let r;
    try { r = await this.exec.submit(intent); } catch (e) { r = { ok: false, reason: e.message }; }
    if (!r || !r.ok) { w.state = 'rejected'; w.reasons = [`risk/execution refused: ${String(r && r.reason || 'unknown').slice(0, 200)}`]; return; }
    w.state = 'traded'; w.plan = pl;
    this.cooldown[w.coin] = now;
    this.day.n++;
    this.open[w.coin] = { pipeId: w.pipeId, openedAt: now, holdMin: pl.holdMin, side: w.side };
    this.trades.push({ t: now, coin: w.coin, side: w.side, lev: pl.lev, stopPct: pl.stopPct, takePct: pl.takePct, confidence: w.confidence, pipeId: w.pipeId, title: intent.rationale.slice(7, 160) });
    this.audit('news-trade', { coin: w.coin, side: w.side, lev: pl.lev, stop: pl.stop, tp: pl.tp, confidence: w.confidence, move: c.m.movePct, sigmas: c.m.sigmas, pipeId: w.pipeId });
    this.alert('trade', `News trade: ${w.side.toUpperCase()} ${w.coin} ${pl.lev}x (paper)`, `${intent.rationale.slice(7, 140)} · stop ${pl.stopPct}% · take ${pl.takePct}%`);
  }

  blockers(coin, now) {
    const cfg = this.cfg.strategy, out = [];
    if (this.killed()) out.push('kill switch is tripped');
    if (!this.cfg.enabled) out.push('news trader is switched off');
    if (this.cfg.paused) out.push('news trader is paused');
    const today = new Date(now).toISOString().slice(0, 10);
    if (this.day.date !== today) this.day = { date: today, n: 0 };
    if (this.day.n >= cfg.maxTradesPerDay) out.push(`daily trade cap (${cfg.maxTradesPerDay}) reached`);
    if (this.book && this.book.s && this.book.s.positions && this.book.s.positions[coin]) out.push(`already in a ${coin} position`);
    if (this.cooldown[coin] && now - this.cooldown[coin] < cfg.cooldownMin * 60e3) out.push(`${coin} cooldown (${cfg.cooldownMin} min after a trade)`);
    return out;
  }

  /** Time stop: close after the read's horizon. Stops and take-profits are handled by the book itself. */
  manageOpen(now) {
    for (const [coin, o] of Object.entries(this.open)) {
      const pos = this.book && this.book.s && this.book.s.positions ? this.book.s.positions[coin] : null;
      if (!pos) { delete this.open[coin]; this.dirty = true; continue; }
      if (now - o.openedAt >= o.holdMin * 60e3) {
        const r = this.exec.closePosition(BOOK, coin, 'time', 'news-trader', { reason: `time stop after ${o.holdMin} min` });
        if (r && r.ok !== false) { delete this.open[coin]; this.dirty = true; }
      }
    }
  }

  /* ------------------------------------------------------------------ live (Hyperliquid mainnet) */
  async liveAccount(force = false) {
    if (!this.hl) throw new Error('no Hyperliquid adapter');
    if (!force && this.live.account && this.now() - this.live.lastAcctAt < 10e3) return this.live.account;
    try { this.live.account = await this.hl.account('mainnet'); this.live.lastAcctAt = this.now(); this.live.error = null; }
    catch (e) { this.live.error = e.message; throw e; }
    return this.live.account;
  }
  /** Size a live order inside the cap: risk liveRiskPct of account value, margin (isolated) <= cap. */
  liveSize(pl, px, acct, capUsd) {
    let risk = Math.min(capUsd, acct.accountValue * this.cfg.liveRiskPct / 100);
    let notional = risk / (pl.stopPct / 100);
    if (notional / pl.lev > capUsd) { notional = capUsd * pl.lev; risk = notional * pl.stopPct / 100; }
    return { notional, margin: notional / pl.lev, risk, sz: notional / px };
  }
  async proposeLive(w, pl, px, now, title) {
    const ready = this.liveReady();
    if (!ready || !ready.available) { w.liveNote = `live locked: ${ready && ready.blockers[0] || 'readiness unknown'}`; return; }
    const acct = await this.liveAccount(true);
    const z = this.liveSize(pl, px, acct, ready.limits.capUsd);
    const g = livegate.guardOrder({ strategyId: BOOK, notionalUsd: z.notional, marginUsd: z.margin, riskUsd: z.risk }, { ready, livePositions: acct.positions.length, liveOrders: this.live.proposals.length, approved: true });
    if (!g.ok) { w.liveNote = `live: ${g.reason}`; return; }
    const pr = { id: crypto.randomUUID(), coin: w.coin, side: w.side, lev: pl.lev, refPx: px, stop: pl.stop, tp: pl.tp, stopPct: pl.stopPct, takePct: pl.takePct, holdMin: pl.holdMin, notional: +z.notional.toFixed(2), margin: +z.margin.toFixed(2), risk: +z.risk.toFixed(2), sz: z.sz, confidence: w.confidence, title, pipeId: w.pipeId, createdAt: now, expiresAt: now + PROPOSAL_TTL_MS };
    this.live.proposals.push(pr);
    w.liveNote = 'live proposal waiting for your approval';
    this.alert('trade', `APPROVE? LIVE ${pr.side.toUpperCase()} ${pr.coin} ${pr.lev}x`, `$${pr.notional} notional, $${pr.risk} at the stop · ${title} · expires in 90 s`);
    this.dirty = true;
  }
  /** Approve or reject a live proposal. Only the user; main.js also requires a native confirmation. */
  async decideLive(id, yes, by) {
    if (by !== 'user') return { ok: false, reason: 'only you can approve a live trade' };
    const i = this.live.proposals.findIndex((x) => x.id === id);
    if (i < 0) return { ok: false, reason: 'proposal not found (expired or already decided)' };
    const pr = this.live.proposals.splice(i, 1)[0];
    this.dirty = true;
    if (!yes) { this.audit('news-live-reject', { id, coin: pr.coin }); return { ok: true }; }
    if (this.now() > pr.expiresAt) return { ok: false, reason: 'proposal expired: news trades go stale fast' };
    if (this.killed()) return { ok: false, reason: 'kill switch is tripped' };
    if (this.live.busy) return { ok: false, reason: 'another live order is being sent' };
    this.live.busy = true;
    try {
      const s = this.series[pr.coin], px = s.length ? s[s.length - 1].p : null;
      if (!(px > 0)) return { ok: false, reason: 'no current price' };
      const drift = Math.abs(px / pr.refPx - 1) * 100;
      if (drift > pr.stopPct * MAX_DRIFT_FRAC) return { ok: false, reason: `price moved ${drift.toFixed(2)}% since the proposal (limit ${(pr.stopPct * MAX_DRIFT_FRAC).toFixed(2)}%): not sent` };
      const ready = this.liveReady();
      const acct = await this.liveAccount(true);
      const g = livegate.guardOrder({ strategyId: BOOK, notionalUsd: pr.notional, marginUsd: pr.margin, riskUsd: pr.risk }, { ready, livePositions: acct.positions.length, liveOrders: 0, approved: true });
      if (!g.ok) return { ok: false, reason: g.reason };
      const cloid = cloidFrom(`newsflash-${pr.id}`);
      const lev = await this.hl.setLeverage('mainnet', pr.coin, pr.lev);
      let res;
      try {
        res = await this.hl.placeBracket('mainnet', { coin: pr.coin, side: pr.side, sz: pr.notional / px, refPx: px, slippagePct: 0.5, stopPx: pr.stop, tpPx: pr.tp, cloid });
      } catch (e) {
        if (e.definite !== false) throw e;
        // Unknown outcome: NEVER re-send. Resolve by client order id.
        const u = await this.hl.resolveUnknown('mainnet', cloid, e.expiresAfter || this.now() + 30e3);
        res = { status: u.order ? 'unknown-resolved' : 'not-placed', entry: u.order || null, cloid };
      }
      const rec = { t: this.now(), id: pr.id, coin: pr.coin, side: pr.side, lev, status: res.status, avgPx: res.entry && res.entry.avgPx || null, sz: res.entry && res.entry.sz || res.sz || null, stop: res.stop || pr.stop, tp: res.tp || pr.tp, notional: pr.notional, risk: pr.risk, title: pr.title, cloid };
      this.live.trades.push(rec);
      if (res.status === 'filled' || res.status === 'unknown-resolved') this.live.open[pr.coin] = { openedAt: this.now(), holdMin: pr.holdMin, cloid };
      this.audit('news-live-order', rec);
      this.alert('trade', `LIVE ${pr.side.toUpperCase()} ${pr.coin}: ${res.status}`, `${rec.sz ?? ''} @ ${rec.avgPx ?? '—'} · stop ${rec.stop} · take ${rec.tp}`);
      this.saveLive();
      return { ok: res.status === 'filled' || res.status === 'unknown-resolved', status: res.status, reason: res.status === 'rejected' ? String(res.entry && res.entry.error || 'rejected') : undefined };
    } catch (e) {
      this.live.error = e.message;
      return { ok: false, reason: e.message };
    } finally { this.live.busy = false; this.emit('newstrade', this.status()); }
  }
  /** Expire stale proposals; time stop for live positions (their stop and take-profit live on the exchange). */
  async manageLive(now) {
    const before = this.live.proposals.length;
    this.live.proposals = this.live.proposals.filter((p) => now <= p.expiresAt);
    if (this.live.proposals.length !== before) this.dirty = true;
    if (!this.hl || !Object.keys(this.live.open).length || this.live.busy) return;
    if (now - this.live.lastAcctAt < 10e3) return;
    const acct = await this.liveAccount(true);
    for (const [coin, o] of Object.entries(this.live.open)) {
      const has = acct.positions.some((p) => p.coin === coin);
      if (!has) { delete this.live.open[coin]; this.dirty = true; continue; }    // stop or take-profit filled on the exchange
      if (now - o.openedAt >= o.holdMin * 60e3) {
        this.live.busy = true;
        try { await this.hl.closePosition('mainnet', coin); delete this.live.open[coin]; this.alert('trade', `LIVE ${coin} closed: time stop`, `after ${o.holdMin} min`); this.audit('news-live-close', { coin, reason: 'time' }); }
        catch (e) { this.live.error = `time stop ${coin}: ${e.message}`; }
        finally { this.live.busy = false; this.dirty = true; }
      }
    }
    this.saveLive();
  }
  saveLive() { this.store.save('newstrade-live', { trades: this.live.trades.slice(-200), open: this.live.open }); }

  /* ------------------------------------------------------------------ read study */
  recordReads(rec) {
    for (const c of rec.read.coins) {
      if (c.direction === 'none') continue;
      const s = this.series[c.coin];
      const p0 = L.priceAt(s, rec.t) || (s.length ? s[s.length - 1].p : null);
      if (!(p0 > 0)) continue;
      this.outcomes.push({ id: rec.id, coin: c.coin, dir: c.direction === 'up' ? 1 : -1, conf: c.confidence, mag: c.magnitude, novelty: rec.read.novelty, verification: rec.read.verification, t0: rec.t, p0, r: {} });
    }
    if (this.outcomes.length > MAX_OUTCOMES) this.outcomes.splice(0, this.outcomes.length - MAX_OUTCOMES);
  }
  scoreOutcomes(now) {
    for (const o of this.outcomes) {
      for (const m of OUTCOME_AT) {
        if (o.r[m] != null || now < o.t0 + m * 60e3) continue;
        const p = L.priceAt(this.series[o.coin], o.t0 + m * 60e3);
        if (p > 0) { o.r[m] = +(((p / o.p0 - 1) * o.dir * 100) - COST_PCT).toFixed(3); this.dirty = true; }
        else if (now > o.t0 + (m + 30) * 60e3) o.r[m] = 'n/a';
      }
    }
  }
  study() {
    const row = (xs, m) => { const v = xs.map((o) => o.r[m]).filter(Number.isFinite); if (!v.length) return null; const s = [...v].sort((a, b) => a - b); return { n: v.length, hit: v.filter((x) => x > 0).length / v.length, median: s[s.length >> 1], mean: v.reduce((a, b) => a + b, 0) / v.length }; };
    const all = this.outcomes, strong = all.filter((o) => o.conf >= this.cfg.strategy.minConfidence && o.mag !== 'small');
    return { costPct: COST_PCT, all: Object.fromEntries(OUTCOME_AT.map((m) => [m, row(all, m)])), tradeable: Object.fromEntries(OUTCOME_AT.map((m) => [m, row(strong, m)])) };
  }

  /* ------------------------------------------------------------------ control + view */
  configure(patch, by) {
    if (by !== 'user') return { ok: false, reason: 'only you can change the news trader' };
    const p = patch || {};
    if (typeof p.enabled === 'boolean') this.cfg.enabled = p.enabled;
    if (typeof p.paused === 'boolean') this.cfg.paused = p.paused;
    if (p.strategy && typeof p.strategy === 'object') this.cfg.strategy = L.clampCfg({ ...this.cfg.strategy, ...p.strategy });
    if (p.mode === 'paper' || p.mode === 'live') this.cfg.mode = p.mode;
    if (p.liveRiskPct != null) this.cfg.liveRiskPct = clampRisk(p.liveRiskPct);
    if (this.cfg.mode === 'paper') this.live.proposals = [];
    this.store.save('newstrade', this.cfg);
    this.emit('newstrade', this.status());
    return { ok: true, cfg: this.cfg };
  }
  status() {
    const pos = this.book && typeof this.book.view === 'function' ? this.book.view(this.hub.numericMids ? this.hub.numericMids() : {}) : null;
    const last = (c) => { const s = this.series[c]; return s.length ? s[s.length - 1] : null; };
    return {
      book: BOOK, cfg: this.cfg, killed: this.killed(), llm: { ...this.llmState, model: this.getModel() || 'default for role news' },
      prices: Object.fromEntries(L.COINS.map((c) => [c, { p: last(c) ? last(c).p : null, t: last(c) ? last(c).t : null, history: this.series[c].length, sigma1m: L.sigma1m(this.series[c], this.now(), 60) }])),
      queue: this.queue.length, analysing: this.analysing, watching: this.watch.filter((w) => w.state === 'watching').length,
      pipe: this.pipe.slice(-120).reverse(), trades: this.trades.slice(-50).reverse(), day: this.day, open: this.open,
      live: { mode: this.cfg.mode, liveRiskPct: this.cfg.liveRiskPct, proposals: this.live.proposals, trades: this.live.trades.slice(-30).reverse(), open: this.live.open, account: this.live.account, error: this.live.error, busy: this.live.busy, gate: NEWS_GATE },
      position: pos ? { equity: pos.equity, start: pos.start, pnl: pos.pnl, positions: pos.positions, stats: pos.stats } : null, study: this.study(),
    };
  }
}

function clampRisk(v) { const n = Number(v); return Number.isFinite(n) ? Math.min(2, Math.max(0.1, n)) : 0.5; }

module.exports = { NewsTrader, BOOK, NEWS_GATE, PROPOSAL_TTL_MS };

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
  constructor({ news, llm, hub, exec, book, store, killed = () => false, audit = () => {}, emit = () => {}, alert = () => {}, log = () => {}, now = Date.now, getModel = () => null } = {}) {
    Object.assign(this, { news, llm, hub, exec, book, store, killed, audit, emit, alert, log, now, getModel });
    const saved = store.load('newstrade', null) || {};
    this.cfg = { enabled: saved.enabled !== false, paused: !!saved.paused, strategy: L.clampCfg(saved.strategy || {}) };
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
    rec.read = { novelty: ans.novelty, verification: ans.verification, eventType: ans.eventType, summary: String(ans.summary || '').slice(0, 240), coins: (ans.coins || []).map((c) => ({ coin: c.coin, direction: c.direction, magnitude: c.magnitude, confidence: c.confidence, horizonMin: c.horizonMin })), latencyMs: this.now() - t0 };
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
  async tick() {
    const now = this.now();
    this.sample(now);
    this.manageOpen(now);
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
      position: pos ? { equity: pos.equity, start: pos.start, pnl: pos.pnl, positions: pos.positions, stats: pos.stats } : null, study: this.study(),
    };
  }
}

module.exports = { NewsTrader, BOOK };

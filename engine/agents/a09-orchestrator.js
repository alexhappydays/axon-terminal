'use strict';
// A09 Orchestrator: the desk's Claude brain.
//
// When it runs: on its schedule (settings.brainEveryMin, default 15 min) and on event triggers:
// an A04 hypothesis at or above settings.brainTriggerConf, high-impact verified news scored by
// Claude, a whale flip, and risk-state changes (daily-loss halt, breaker, desk resumed or re-armed).
// Every evaluation counts against settings.brainMaxPerHour (default 6) and settings.brainMinSpacingMin
// (default 5 min); triggers inside those limits are coalesced into one later evaluation, never lost
// silently (dropped ones are logged with the reason).
//
// What it does: builds a digest from the registry's signals and observations (with ages), live
// market data (with ages and stale flags), A04 setups, scored news (untrusted), measured news
// reactions, memory retrieval for the assets in play (labelled observed vs inferred), lessons with
// provenance, working orders, positions and risk state. Claude (role 'brain', adaptive thinking via
// the gateway's effort setting, structured output) returns decisions; they become TradeIntents whose
// prices are computed from market data (an A04 setup's levels, or ATR multiples) and are submitted
// through ExecutionEngine.submit, where the risk engine decides. Claude may also close positions
// and cancel working orders. Without a key or when the daily spend cap is hit, the composite rule
// strategy decides instead, on the research decision clock, labelled 'rules'. Every decision goes
// to memory and the audit journal with the LLM decision record.
const crypto = require('crypto');
const strategy = require('../strategy');
const { makeIntel } = require('../intel/sources');
const { BRAIN_SYSTEM, BRAIN_SCHEMA, ASK_SYSTEM } = require('./prompts');
const { sharedFor, forwardIntel } = require('./a01-market');
const { ruleIntent, SLOT_MS } = require('./a08-research');

const HOUR = 3600e3;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number.isFinite(Number(v)) ? Number(v) : lo));
const r2 = (x) => (x == null || !Number.isFinite(Number(x)) ? null : Math.round(Number(x) * 100) / 100);
const r4 = (x) => (x == null || !Number.isFinite(Number(x)) ? null : Math.round(Number(x) * 1e4) / 1e4);
const ageMin = (T, t) => (t ? Math.round((T - t) / 6e3) / 10 : null);
const errMsg = (e) => String((e && e.message) || e || 'unknown error').slice(0, 240);
const safeId = (s) => String(s).replace(/[^\w.:-]/g, '').slice(0, 70);
const GOOD_NEWS = new Set(['corroborated', 'attributed', 'multi-source']);

function create(ctx) {
  const sh = sharedFor(ctx);
  const now = sh.now;
  const control = ctx.control || (ctx.risk && ctx.risk.control);
  const leadId = () => (ctx.execution && ctx.execution.leadId) || 'lead';
  const st = { evals: [], lastEvalAt: 0, busy: false, pending: null, timer: null, triggers: [], history: [], lastRulesSlot: null, seenNews: new Set(), noted: new Set(), awaitMarket: null, marketTimer: null };
  const S = () => { try { return ctx.settings() || {}; } catch { return {}; } };
  const limits = () => {
    const s = S();
    return {
      maxPerHour: Math.round(clamp(s.brainMaxPerHour ?? 6, 1, 30)),
      spacingMs: clamp(s.brainMinSpacingMin ?? 5, 0.5, 120) * 60e3,
      threshold: clamp(s.brainTriggerConf ?? 0.65, 0.3, 0.95),
    };
  };
  const noteOnce = (key, level, msg) => { if (st.noted.has(key)) return; st.noted.add(key); ctx.log('orchestrator', level, msg); };

  function llmState() {
    if (!ctx.llm || !ctx.llm.ready) return { ok: false, reason: 'no Claude API key set' };
    let s;
    try { s = ctx.llm.status(); } catch (e) { return { ok: false, reason: `Claude gateway status unavailable: ${errMsg(e)}` }; }
    if (s.spend && s.spend.callsOff) return { ok: false, reason: 'Claude calls are off (daily spend cap is $0)' };
    if (s.spend && s.spend.capReached) return { ok: false, reason: `daily Claude spend cap reached ($${Number(s.spend.dayCost).toFixed(2)} of $${Number(s.spend.cap).toFixed(2)})` };
    return { ok: true };
  }

  function rateCheck(T) {
    const L = limits();
    st.evals = st.evals.filter((t) => T - t < HOUR);
    if (st.evals.length >= L.maxPerHour) return { ok: false, reason: `hourly limit of ${L.maxPerHour} evaluations reached`, retryAt: st.evals[0] + HOUR };
    if (st.lastEvalAt && T - st.lastEvalAt < L.spacingMs) return { ok: false, reason: `minimum spacing ${r2(L.spacingMs / 60e3)} min since the last evaluation`, retryAt: st.lastEvalAt + L.spacingMs };
    return { ok: true };
  }

  // ---------------------------------------------------------------- event triggers
  function trigger(kind, detail) {
    const T = now();
    const L = llmState();
    const rec = { t: T, kind, detail: String(detail).slice(0, 240), outcome: null };
    st.triggers.unshift(rec); st.triggers.length = Math.min(st.triggers.length, 60);
    if (!L.ok) { rec.outcome = `ignored: event triggers need Claude (${L.reason}); rules run on the schedule`; noteOnce(`trig-nollm:${L.reason}`, 'info', `A09 event triggers are ignored while Claude is unavailable (${L.reason}); the rule strategy runs on its schedule`); return { ok: false, reason: rec.outcome }; }
    if (control && (control.killed || control.paused)) { rec.outcome = `ignored: desk ${control.killed ? `kill switch ${control.killState}` : 'paused'}`; return { ok: false, reason: rec.outcome }; }
    if (st.pending) { st.pending.reasons.push({ kind, detail: rec.detail, t: T }); rec.outcome = 'coalesced with a pending evaluation'; return { ok: true, coalesced: true }; }
    st.pending = { t: T, reasons: [{ kind, detail: rec.detail, t: T }] };
    rec.outcome = 'evaluation queued';
    schedulePending();
    return { ok: true };
  }

  function schedulePending(delayMs = null) {
    clearTimeout(st.timer); st.timer = null;
    if (!st.pending) return;
    const T = now();
    let wait = delayMs;
    if (wait == null) {
      const rc = rateCheck(T);
      wait = rc.ok ? 0 : rc.retryAt - T;
      if (wait > 30 * 60e3) {
        const why = `${st.pending.reasons.length} trigger(s) dropped: ${rc.reason}, next slot in ${Math.round(wait / 60e3)} min`;
        ctx.log('orchestrator', 'warn', why);
        for (const r of st.triggers) if (r.outcome === 'evaluation queued' || r.outcome === 'coalesced with a pending evaluation') r.outcome = `dropped: ${rc.reason}`;
        st.pending = null;
        return;
      }
    }
    st.timer = setTimeout(() => { st.timer = null; fireTriggers().catch((e) => ctx.log('orchestrator', 'error', `triggered evaluation failed: ${errMsg(e)}`)); }, Math.max(0, wait) + 25);
    if (st.timer.unref) st.timer.unref();
  }

  /** Runs the pending triggered evaluation now if the rate limits allow (also used by tests and the core). */
  async function fireTriggers() {
    const p = st.pending;
    if (!p) return { ok: false, reason: 'nothing pending' };
    const rc = rateCheck(now());
    if (!rc.ok) { schedulePending(); return { ok: false, reason: rc.reason, deferred: true }; }
    st.pending = null;
    const kinds = [...new Set(p.reasons.map((r) => r.kind))].join('+');
    const res = await ctx.registry.task('orchestrator', `cycle (trigger: ${kinds})`, (t) => cycle(t, { kind: 'trigger', reasons: p.reasons }), { reason: 'trigger' });
    if (res.skipped) {
      if (/^busy/.test(res.reason || '')) { st.pending = st.pending ? { ...st.pending, reasons: [...p.reasons, ...st.pending.reasons] } : p; schedulePending(30e3); }
      else ctx.log('orchestrator', 'info', `triggered evaluation not run: ${res.reason}`);
    }
    return res;
  }

  // Subscriptions: only real events wake the brain.
  if (ctx.registry && typeof ctx.registry.on === 'function') {
    ctx.registry.on('signal', (s) => {
      if (s.agent === 'technical' && s.dir !== 'neutral' && s.confidence >= limits().threshold) trigger('technical', `${s.asset} ${s.dir} setup, confidence ${s.confidence}: ${s.summary}`);
    });
  }
  if (ctx.news && typeof ctx.news.on === 'function') {
    ctx.news.on('intel', (items) => {
      for (const it of items || []) {
        const sc = it && it.meta && it.meta.score;
        const ver = it && it.meta && it.meta.verification ? it.meta.verification.status : null;
        if (!sc || sc.by === 'keywords' || it.severity !== 'high' || sc.impact < 0.7 || !GOOD_NEWS.has(ver) || st.seenNews.has(it.id)) continue;
        st.seenNews.add(it.id);
        if (st.seenNews.size > 2000) st.seenNews = new Set([...st.seenNews].slice(-1000));
        trigger('news', `${ver} high-impact news (${(it.assets || []).join(', ') || 'market'}): ${it.title}`);
      }
    });
  }
  if (ctx.whales && typeof ctx.whales.on === 'function') {
    ctx.whales.on('moves', (moves) => { for (const m of moves || []) if (m.kind === 'flip' && m.usd >= 1e6) trigger('whale', `top wallet flipped ${m.coin} ${m.prevSide || ''}→${m.side}, $${(m.usd / 1e6).toFixed(1)}M changed`); });
  }
  if (ctx.risk && typeof ctx.risk.on === 'function') {
    ctx.risk.on('halt', (e) => trigger('risk', `daily loss halt on ${e.book}: ${e.reason || ''}`));
    ctx.risk.on('breaker', (e) => trigger('risk', `risk stage ${e.stage} breaker ${e.open ? 'opened' : 'closed'}`));
  }
  if (control && typeof control.on === 'function') {
    control.on('resume', () => trigger('risk', 'desk resumed'));
    control.on('rearm', () => trigger('risk', 'kill switch re-armed'));
  }

  // ---------------------------------------------------------------- digest
  function newsSentiment(coin, T) {
    if (!ctx.news) return null;
    let live = 0;
    try { live = (ctx.news.status().sources || []).filter((s) => s.state === 'live').length; } catch { live = 0; }
    if (!live) return null; // feed down: unknown, never 0
    let w = 0, s = 0;
    for (const a of ctx.news.items(300)) {
      if (T - a.t > 6 * HOUR || !a.score || !(a.assets || []).includes(coin)) continue;
      w += a.score.impact; s += a.score.impact * a.score.sentiment;
    }
    return w > 0 ? s / w : 0;
  }

  function latestNewsStudy() {
    if (!ctx.research || typeof ctx.research.history !== 'function') return null;
    try {
      const j = ctx.research.history(100).find((x) => x.kind === 'news-study' && x.status === 'done');
      const r = j ? ctx.research.result(j.id) : null;
      return r && r.horizons ? { as_of: j.finishedAt, horizons: r.horizons, sources: (r.sources || []).slice(0, 6), method: r.method } : null;
    } catch { return null; }
  }

  async function buildDigest(T) {
    const s = S();
    const lead = ctx.books[leadId()];
    const mids = ctx.hub.mids() || {};
    const cctx = ctx.hub.ctx() || {};
    const numMids = {}; for (const [k, v] of Object.entries(mids)) if (v && v.p > 0 && !v.stale) numMids[k] = v.p;
    const positions = Object.values(lead.s.positions || {}).map((p) => {
      const m = mids[p.coin];
      return {
        coin: p.coin, side: p.side, entry: p.entry, mark: m ? m.p : null, mark_age_s: m ? Math.round((T - m.t) / 1000) : null, mark_stale: m ? !!m.stale : true,
        upnl_pct_of_margin: m ? r2(((m.p - p.entry) * p.size * (p.side === 'long' ? 1 : -1)) / p.margin * 100) : null,
        stop: p.stop, target: p.tp, opened_h_ago: r2((T - p.openedAt) / HOUR), intent_id: p.meta && p.meta.intent ? p.meta.intent.id : null,
        thesis_at_entry_ai: p.meta && p.meta.thesis ? String(p.meta.thesis).slice(0, 200) : null,
      };
    });
    const working = ctx.execution.orders({ state: 'working' }).filter((o) => o.book === leadId()).map((o) => ({
      order_id: o.cid, asset: o.asset, side: o.side, type: o.type, px: o.px, stop: o.stopPx, target: o.targetPx, age_min: ageMin(T, o.createdAt), expires_in_min: o.expiresAt ? r2((o.expiresAt - T) / 60e3) : null,
    }));
    const rv = ctx.risk.view();
    const lim = rv.limits || {};

    // Agent outputs with ages (the orchestrator's own are excluded).
    const views = ctx.registry.list({ full: true }).filter((a) => a.key !== 'orchestrator');
    const signals = [], observations = [];
    for (const a of views) {
      if (a.key === 'quant' && s.modelInDigest !== true) continue; // the model reaches the brain only after the user approves it
      for (const x of a.signals.filter((x) => T - x.t <= 3 * HOUR).slice(-12)) signals.push({ id: x.id, agent: a.id, asset: x.asset, dir: x.dir, confidence: x.confidence, horizon: x.horizon, summary: x.summary, evidence: x.evidence.slice(0, 3), invalidation: x.invalidation, age_min: ageMin(T, x.t) });
      for (const x of a.observations.filter((x) => T - x.t <= 2 * HOUR).slice(-8)) observations.push({ id: x.id, agent: a.id, asset: x.asset, summary: x.summary, observed: x.observed, age_min: ageMin(T, x.t) });
    }
    signals.sort((a, b) => a.age_min - b.age_min); observations.sort((a, b) => a.age_min - b.age_min);

    const setups = Object.values(sh.tech).filter((x) => !x.stale && T - x.t <= 30 * 60e3).flatMap((x) => x.hypotheses)
      .sort((a, b) => b.confidence - a.confidence).slice(0, 20)
      .map((h) => ({ ref: h.ref, asset: h.asset, dir: h.dir, tf: h.tf, setup: h.setup, entry_zone: h.entry, invalidation: h.invalidation, targets: h.targets, rr: h.rr, confidence: h.confidence, bar_closed_min_ago: ageMin(T, h.asOf) }));

    const inPlay = new Set([...positions.map((p) => p.coin), ...working.map((o) => o.asset)]);
    for (const x of signals) { if (inPlay.size >= 12) break; if (x.dir !== 'neutral') inPlay.add(x.asset); }
    for (const x of setups) { if (inPlay.size >= 14) break; inPlay.add(x.asset); }
    const mk = sh.market;
    if (mk) for (const c of Object.keys(mk.coins).slice(0, 10)) { if (inPlay.size >= 18) break; inPlay.add(c); }
    const coins = [...inPlay].map((coin) => {
      const m = mids[coin], c = cctx[coin], f = mk && mk.coins[coin];
      const wb = ctx.whales && typeof ctx.whales.bias === 'function' ? ctx.whales.bias(coin) : null;
      return {
        coin, px: m ? m.p : null, px_age_s: m ? Math.round((T - m.t) / 1000) : null, px_stale: m ? !!m.stale : true,
        chg24h_pct: c ? r2(c.chg24h) : null, funding_apr_pct: c ? r2(c.fundingApr) : null, oi_usd_m: c && c.oiUsd != null ? r2(c.oiUsd / 1e6) : null, vol24h_usd_m: c && c.volUsd != null ? r2(c.volUsd / 1e6) : null, ctx_age_s: c ? Math.round((T - c.t) / 1000) : null, ctx_stale: c ? !!c.stale : true,
        regime: f ? f.feat.regime : null, r1h: f ? r2(f.feat.r1h) : null, r4h: f ? r2(f.feat.r4h) : null, r24h: f ? r2(f.feat.r24h) : null, vol1h_pct: f ? r2(f.feat.vol1h) : null, rsi14: f ? r2(f.feat.rsi) : null,
        atr1h_pct: f ? r2(f.atrPct) : null, features_bar_closed_min_ago: f ? ageMin(T, f.featAsOf) : null,
        whale_bias: wb ? { value: r2(wb.value), long_usd_m: r2(wb.long / 1e6), short_usd_m: r2(wb.short / 1e6), age_min: ageMin(T, wb.t) } : null,
        news_sentiment_6h: r2(newsSentiment(coin, T)),
        model_p_up: s.modelInDigest === true && sh.quant && sh.quant.model.status === 'validated' && sh.quant.probs[coin] ? sh.quant.probs[coin].pUp : undefined,
      };
    });

    const news = ctx.news ? ctx.news.intel(60).filter((i) => T - i.t <= 12 * HOUR && i.meta && i.meta.score)
      .sort((a, b) => b.meta.score.impact - a.meta.score.impact).slice(0, 12)
      .map((i) => ({ id: i.id, title: i.title, source: i.source, verification: i.meta.verification ? i.meta.verification.status : null, sentiment: r2(i.meta.score.sentiment), impact: r2(i.meta.score.impact), scored_by: i.meta.score.by, assets: i.assets, age_min: ageMin(T, i.t) })) : [];

    const memory = [];
    if (ctx.memory) {
      for (const coin of [...inPlay].slice(0, 6)) {
        try {
          const r = ctx.memory.retrieve(`${coin} trade decision outcome`, { asset: coin, k: 4, kinds: ['decision', 'trade', 'research', 'news', 'anomaly', 'review', 'observation'] });
          for (const it of ctx.memory.forPrompt(r.items, { maxText: 240 })) memory.push(it);
        } catch (e) { noteOnce(`mem:${errMsg(e)}`, 'warn', `memory retrieval failed: ${errMsg(e)}`); }
      }
    }
    let lessons = [];
    try {
      // Each lesson carries its measured track record from the lesson book (AG-12): how often the
      // orchestrator said it applied it and how those trades ended. Without one it says so.
      const book = ctx.lessons && typeof ctx.lessons.trackRecord === 'function' ? ctx.lessons : null;
      lessons = ctx.memory ? ctx.memory.recent({ kind: 'lesson' }, 8).map((rec) => {
        let tr = null;
        if (book) { try { tr = book.trackRecord(rec.id); } catch { tr = null; } }
        return { ...ctx.memory.forPrompt([rec], { maxText: 240 })[0], provenance: rec.provenance || null, track_record: tr || { record: 'no track record available' } };
      }) : [];
    } catch (e) { noteOnce(`lessons:${errMsg(e)}`, 'warn', `lessons unavailable: ${errMsg(e)}`); }

    let catalysts = [];
    try { catalysts = ctx.calendar ? ctx.calendar.upcoming(48, T) : []; } catch (e) { catalysts = [`calendar unavailable: ${errMsg(e)}`]; }
    let unlocks = [];
    try { unlocks = ctx.unlocks ? (ctx.unlocks.view(T).events || []).filter((u) => !u.none && u.cliffT && u.cliffT - T <= 7 * 86400e3 && u.cliffT > T).slice(0, 8).map((u) => ({ coin: u.coin, at: new Date(u.cliffT).toISOString().slice(0, 16) + 'Z', pct_of_supply: r2(u.cliffPct) })) : []; } catch { unlocks = []; }

    const tradesLastHour = Object.values(lead.s.positions || {}).filter((p) => T - p.openedAt < HOUR).length + (lead.s.trades || []).filter((tr) => T - tr.openedAt < HOUR).length;
    const st0 = typeof lead.stats === 'function' ? lead.stats() : null;
    return {
      t: new Date(T).toISOString(), env: 'paper (live trading locked)',
      desk: { kill_switch: control ? control.killState : null, paused: control ? control.paused : null, auto_trade: s.autoTrade !== false, circuit_ok: rv.circuit ? rv.circuit.ok : null, circuit_blockers: rv.circuit ? rv.circuit.blockers.slice(0, 6) : [],
        limits: { risk_pct_per_trade: lim.riskPct, max_positions: lim.maxPositions, max_leverage: lim.maxLeverage, min_reward_risk: lim.minRR, max_trades_per_hour: lim.maxTradesPerHour, daily_loss_pct: lim.dailyLossPct } },
      account: { equity: r2(lead.equity(numMids)), start: lead.s.start, positions, working_orders: working, track_record: st0 ? { trades: st0.trades, win_rate: r2(st0.winRate), profit_factor: r2(st0.profitFactor), max_drawdown_pct: r2(st0.maxDrawdown) } : null },
      trade_frequency: { trades_opened_last_hour: tradesLastHour, soft_target_per_hour: '1-5 when there is real edge; never a quota' },
      market: { breadth: mk ? mk.breadth : null, regimes: mk ? mk.regimes : null, features_age_min: mk ? ageMin(T, mk.t) : null, global: mk ? mk.global : null, coins,
        // AG-07: at start-up the brain may be asked before A01 has loaded every coin; it is told so.
        features_coverage: mk && mk.partial ? `partial: ${mk.analysed} of ${mk.total} coins analysed so far, most traded first (first A01 cycle still loading); breadth and regimes cover only those` : undefined },
      technical_setups: setups, signals: signals.slice(0, 50), observations: observations.slice(0, 30),
      news_untrusted: news, news_reaction_stats: latestNewsStudy(),
      memory: { retrieval: 'lexical BM25 plus filters (no embeddings); each item says observed fact, validated inference, AI inference, or external report (published text, not a fact)', items: memory },
      lessons_untrusted: lessons, catalysts_next_48h: catalysts, token_unlocks_next_7d: unlocks,
      model: s.modelInDigest === true && sh.quant ? sh.quant.model : { status: 'not in digest', reason: 'the trained model is shown to the brain only after the user approves the research proposal' },
    };
  }

  // ---------------------------------------------------------------- decisions -> actions
  function fromBrain(plan, dg, decisionId, T) {
    const actions = [];
    const universe = ctx.hub.ctx() || {};
    const mids = ctx.hub.mids() || {};
    const lead = ctx.books[leadId()];
    const setups = new Map(dg.technical_setups.map((x) => [x.ref, x]));
    const refs = new Map([...dg.signals.map((x) => [x.id, x]), ...dg.observations.map((x) => [x.id, x]), ...dg.memory.items.map((x) => [x.id, x]), ...dg.technical_setups.map((x) => [x.ref, x])]);
    const lessonIds = new Set(dg.lessons_untrusted.map((l) => l.id));
    const working = new Map(dg.account.working_orders.map((o) => [o.order_id, o]));
    const maxLev = Math.max(1, Math.min(3, Number(dg.desk.limits.max_leverage) || 3));
    const entryMode = S().entryMode === 'market' ? 'market' : 'limit';
    const seen = new Set();
    for (const d of (plan.decisions || []).slice(0, 12)) {
      const coin = String(d.coin || '').trim();
      const base = { coin, action: d.action, thesis: String(d.thesis || '').slice(0, 300), confidence: clamp(d.confidence, 0, 1) };
      if (!coin || seen.has(coin)) { actions.push({ ...base, type: 'invalid', reason: coin ? 'duplicate decision for this coin' : 'no coin' }); continue; }
      seen.add(coin);
      if (!universe[coin]) { actions.push({ ...base, type: 'invalid', reason: 'not a listed Hyperliquid perp' }); continue; }
      if (d.action === 'hold') { actions.push({ ...base, type: 'hold' }); continue; }
      if (d.action === 'close') {
        if (!lead.s.positions[coin]) { actions.push({ ...base, type: 'invalid', reason: 'no lead position to close' }); continue; }
        actions.push({ ...base, type: 'close' }); continue;
      }
      if (d.action === 'cancel') {
        const o = working.get(String(d.order_id || ''));
        if (!o || o.asset !== coin) { actions.push({ ...base, type: 'invalid', reason: `order ${String(d.order_id || '').slice(0, 60)} is not a working lead order on ${coin}` }); continue; }
        actions.push({ ...base, type: 'cancel', cid: o.order_id }); continue;
      }
      if (d.action !== 'open_long' && d.action !== 'open_short') { actions.push({ ...base, type: 'invalid', reason: `unknown action ${d.action}` }); continue; }
      const dir = d.action === 'open_long' ? 1 : -1;
      const side = dir > 0 ? 'long' : 'short';
      const m = mids[coin];
      if (!m || !(m.p > 0) || m.stale) { actions.push({ ...base, type: 'invalid', reason: 'no fresh price' }); continue; }
      const mid = m.p;
      const setup = d.setup_ref ? setups.get(String(d.setup_ref)) : null;
      if (d.setup_ref && (!setup || setup.asset !== coin || setup.dir !== side)) { actions.push({ ...base, type: 'invalid', reason: `setup ${String(d.setup_ref).slice(0, 60)} not found for ${coin} ${side}` }); continue; }
      const market = d.entry === 'market' || entryMode === 'market';
      let entryPx, stop, targets, how;
      if (setup) {
        entryPx = market ? null : dir > 0 ? Math.min(mid * (1 - strategy.LIMIT_OFFSET), setup.entry_zone.high) : Math.max(mid * (1 + strategy.LIMIT_OFFSET), setup.entry_zone.low);
        stop = setup.invalidation.price; targets = setup.targets.slice(0, 3);
        how = `levels from A04 setup ${setup.ref}`;
      } else {
        const f = sh.market && sh.market.coins[coin];
        const atr = f ? f.atrPct : null;
        if (!(atr > 0)) { actions.push({ ...base, type: 'invalid', reason: 'no 1h ATR available to place the stop' }); continue; }
        const ref = market ? mid : mid * (1 - dir * strategy.LIMIT_OFFSET);
        const k = clamp(d.stop_atr, 1.5, 6), rr = clamp(d.reward_risk, 1.5, 5);
        const dist = ref * atr / 100 * k;
        entryPx = market ? null : ref; stop = ref - dir * dist; targets = [ref + dir * rr * dist];
        how = `stop ${r2(k)} x 1h ATR (${r2(atr)}%), target ${r2(rr)}R`;
      }
      const evRefs = (d.evidence_refs || []).map(String).filter((id) => refs.has(id)).slice(0, 8);
      const agents = new Set(['A09']);
      for (const id of evRefs) { const x = refs.get(id); if (x && x.agent && /^A0\d$/.test(x.agent)) agents.add(x.agent); }
      const intent = {
        id: safeId(`A09-${decisionId}-${coin}`), t: T, env: 'paper', strategyId: leadId(), agentIds: [...agents], asset: coin, side,
        entry: { type: market ? 'market' : 'limit', price: entryPx }, stop, targets,
        invalidation: { price: stop, rule: String(d.invalidation || '').slice(0, 200) || 'stop level' },
        lev: maxLev, confidence: base.confidence, rationale: base.thesis,
        evidence: [how, ...(d.drivers || []).slice(0, 3).map((x) => `driver: ${String(x).slice(0, 120)}`), ...evRefs.map((id) => `ref ${id}: ${String((refs.get(id).summary || refs.get(id).text || refs.get(id).setup || '')).slice(0, 120)}`)].slice(0, 10),
        horizonH: clamp(d.horizon_h, 1, 168), decisionId,
        meta: { decidedBy: 'claude', lessons: (d.lessons_applied || []).map(String).filter((id) => lessonIds.has(id)), evidenceRefs: evRefs },
      };
      actions.push({ ...base, type: 'open', intent });
    }
    return actions;
  }

  function fromRules(decisionId, T, slot) {
    const mk = sh.market;
    if (!mk || T - mk.t > 10 * 60e3) return { actions: [], note: 'no fresh A01 market features; rules cannot decide' };
    // The composite rules rank the whole universe: a partial first-cycle market (AG-07) is not traded on.
    if (mk.partial) return { actions: [], note: `A01 market features incomplete (${mk.analysed} of ${mk.total} coins so far); rules cannot decide` };
    const s = S();
    const lead = ctx.books[leadId()];
    const mids = ctx.hub.mids() || {};
    const rows = Object.entries(mk.coins).map(([coin, c]) => ({ coin, feat: c.feat, parts: strategy.parts(c.feat, c.ctx && !c.ctx.stale ? c.ctx : null, newsSentiment(coin, T)) }));
    const positions = {};
    for (const p of Object.values(lead.s.positions || {})) positions[p.coin] = { coin: p.coin, side: p.side, openedAt: p.openedAt };
    const all = strategy.decide('composite', strategy.FIXED_WEIGHTS.w, rows, positions, T, { maxNew: 2, gate: s.regimeFilter !== false, ...strategy.PACE });
    // RV-3: when the user approved research's proposal to stop using these rules on the lead desk,
    // they open nothing more. Their exits still run, so open positions are not left unmanaged.
    let off = null;
    try { off = typeof ctx.leadRulesRetired === 'function' ? ctx.leadRulesRetired() : null; } catch (e) { ctx.log('orchestrator', 'error', `could not read whether the lead rules are retired (${errMsg(e)}); treating them as in use`); }
    const out = off ? all.filter((d) => d.action === 'close') : all;
    const retiredNote = off ? `composite rules retired from the lead desk${off.t ? ` on ${new Date(off.t).toISOString().slice(0, 10)}` : ''} (approved research proposal): no new entries${all.length - out.length ? `, ${all.length - out.length} rule entry signal(s) not acted on` : ''}; exits still run` : null;
    const unknown = rows.filter((r) => strategy.score(r.parts, strategy.FIXED_WEIGHTS.w) == null).length;
    if (retiredNote) noteOnce('lead-rules-retired', 'warn', `A09 rules mode: ${retiredNote}`);
    const actions = out.map((d) => {
      const base = { coin: d.coin, action: d.action, thesis: d.thesis, confidence: d.confidence };
      if (d.action === 'close') return { ...base, type: 'close' };
      const m = mids[d.coin];
      if (!m || m.stale || !(m.p > 0)) return { ...base, type: 'invalid', reason: 'no fresh price' };
      return { ...base, type: 'open', intent: ruleIntent(d, { id: `A09-${decisionId}-${d.coin}`, strategyId: leadId(), agentIds: ['A09'], mid: m.p, entryMode: s.entryMode === 'market' ? 'market' : 'limit', now: T, decisionId, by: 'rules', evidence: [`composite rules ${strategy.FIXED_WEIGHTS.id}, decision slot ${new Date(slot * SLOT_MS).toISOString().slice(0, 13)}:00Z`], horizonH: strategy.PACE.maxHoldH }) };
    });
    return { actions, note: [retiredNote, unknown ? `${unknown} coin(s) not scored (missing input, e.g. news feed down)` : null].filter(Boolean).join('; ') || null };
  }

  async function execute(actions, decisionId) {
    for (const a of actions) {
      try {
        if (a.type === 'open') {
          const r = await ctx.execution.submit(a.intent);
          a.ok = !!r.ok; a.reason = r.ok ? null : r.reason; a.intentId = a.intent.id; a.orderState = r.state || null;
          a.risk = r.risk ? { approved: r.risk.approved, sizeUsd: r2(r.risk.sizeUsd), rr: r2(r.risk.rr), reasons: (r.risk.reasons || []).slice(0, 4) } : null;
        } else if (a.type === 'close') {
          const r = ctx.execution.closePosition(leadId(), a.coin, 'brain', 'A09', { decisionId });
          a.ok = !!r.ok; a.reason = r.ok ? null : r.reason;
        } else if (a.type === 'cancel') {
          const r = ctx.execution.cancel(a.cid, `A09 decision ${decisionId}: ${a.thesis}`.slice(0, 200), 'A09');
          a.ok = !!r.ok; a.reason = r.ok ? null : r.reason;
        }
      } catch (e) { a.ok = false; a.reason = `execution error: ${errMsg(e)}`; ctx.log('orchestrator', 'error', `${a.type} ${a.coin} failed: ${errMsg(e)}`); }
    }
    return actions;
  }

  function record(T, decisionId, trig, by, marketView, actions, llmRec, fallbackReason, digestHash) {
    const lite = actions.map((a) => ({ coin: a.coin, action: a.action, type: a.type, ok: a.ok ?? null, reason: a.reason || null, intentId: a.intentId || null, confidence: a.confidence, thesis: a.thesis }));
    const llm = llmRec ? { id: llmRec.id, model: llmRec.model, modelRequested: llmRec.modelRequested, requestId: llmRec.requestId, digestHash: llmRec.digestHash, usage: llmRec.usage, usd: llmRec.usd, latencyMs: llmRec.latencyMs, stopReason: llmRec.stopReason, fallbackUsed: llmRec.fallbackUsed } : null;
    try { ctx.audit.write('decision', { decisionId, agent: 'A09', by, trigger: trig, marketView, actions: lite, llm, fallbackReason, digestHash: llm ? llm.digestHash : digestHash }); }
    catch (e) { ctx.log('orchestrator', 'error', `audit write failed: ${errMsg(e)}`); }
    const lead = ctx.books[leadId()];
    for (const a of actions) {
      if (a.type === 'invalid') continue;
      const pos = lead.s.positions[a.coin];
      const dir = a.type === 'open' ? a.intent.side : pos ? pos.side : null;
      const f = sh.market && sh.market.coins[a.coin];
      try {
        ctx.memory.add({
          kind: 'decision', source: by === 'rules' ? 'composite rules' : `Claude ${llm ? llm.model : ''}`.trim(), agent: 'A09', asset: a.coin, confidence: a.confidence,
          text: `${a.action} ${a.coin} (${by}): ${a.thesis}${a.ok === false ? ` — not executed: ${a.reason}` : ''}`,
          evidence: a.intent ? a.intent.evidence.slice(0, 6) : [],
          conditions: { dir, side: dir, action: a.action, regime: f ? f.feat.regime : null, by, decisionId, executed: a.ok === true },
          verified: false, links: [], tags: ['decision', by === 'rules' ? 'rules' : 'claude'],
          provenance: { decisionId, llmRecordId: llm ? llm.id : null, digestHash: llm ? llm.digestHash : digestHash, intentId: a.intentId || null },
        });
      } catch (e) { ctx.log('orchestrator', 'error', `memory write failed: ${errMsg(e)}`); }
    }
    const entry = { t: T, decisionId, by, trigger: trig, marketView, actions: lite, llm: llm ? { model: llm.model, usd: llm.usd } : null, fallbackReason };
    st.history.unshift(entry); st.history.length = Math.min(st.history.length, 50);
    try { ctx.emit('brain', entry); } catch (e) { ctx.log('orchestrator', 'error', `brain event failed: ${errMsg(e)}`); }
    const acted = lite.filter((a) => a.ok === true);
    if (acted.length) {
      forwardIntel(ctx, makeIntel({ id: `brain:${decisionId}`, t: T, kind: 'analysis', title: `A09 (${by}): ${acted.map((a) => `${a.action} ${a.coin}`).join(', ')}`, body: `${marketView || ''} ${acted.map((a) => `${a.coin}: ${a.thesis}`).join(' ')}`.trim(), assets: acted.map((a) => a.coin), severity: 'notable', source: by === 'rules' ? 'A09 composite rules' : `A09 Claude brain (${llm ? llm.model : 'claude'})`, observed: false, agent: 'A09' }), 'orchestrator');
    }
    return entry;
  }

  // ---------------------------------------------------------------- waiting for A01 (AG-06)
  // Runs the evaluation that was held back because A01 had no features yet. Called when A01 ends a
  // run and by a 15 s poll (a run that finished after its timeout emits no 'end' event).
  async function marketReady() {
    const w = st.awaitMarket;
    if (!w || !sh.market) return { ok: false, reason: w ? 'A01 has not produced market features yet' : 'not waiting' };
    st.awaitMarket = null;
    clearInterval(st.marketTimer); st.marketTimer = null;
    const trig = w.reasons.length ? { kind: 'trigger', reasons: w.reasons } : { kind: 'schedule' };
    const res = await ctx.registry.task('orchestrator', `cycle (${trig.kind}: A01 features ready)`, (t) => cycle(t, trig), { reason: trig.kind });
    if (res.skipped) {
      if (/^busy/.test(res.reason || '')) { st.awaitMarket = st.awaitMarket || w; armMarketWait(); }
      else ctx.log('orchestrator', 'info', `evaluation held for A01 features not run: ${res.reason}`);
    }
    return res;
  }
  function armMarketWait() {
    if (st.marketTimer) return;
    st.marketTimer = setInterval(() => { if (st.awaitMarket && sh.market) marketReady().catch((e) => ctx.log('orchestrator', 'error', `evaluation after A01 features failed: ${errMsg(e)}`)); }, 15e3);
    if (st.marketTimer.unref) st.marketTimer.unref();
  }
  if (ctx.registry && typeof ctx.registry.on === 'function') {
    ctx.registry.on('activity', (e) => {
      if (st.awaitMarket && e && e.key === 'market' && e.kind === 'end' && sh.market) marketReady().catch((err) => ctx.log('orchestrator', 'error', `evaluation after A01 features failed: ${errMsg(err)}`));
    });
  }

  // ---------------------------------------------------------------- one evaluation
  async function cycle(t, trig) {
    const T = now();
    const s = S();
    if (control && control.killed) return `no evaluation: kill switch ${control.killState}`;
    if (control && control.paused) return 'no evaluation: desk paused';
    if (s.autoTrade === false) return 'no evaluation: auto-trading is off';
    const L = llmState();
    const slot = Math.floor(T / SLOT_MS);
    if (!L.ok) {
      if (trig.kind !== 'schedule') return `no evaluation: event triggers need Claude (${L.reason})`;
      if (st.lastRulesSlot === slot) return `rules mode (${L.reason}): next composite-rules decision at ${new Date((slot + 1) * SLOT_MS).toISOString().slice(11, 16)}Z`;
    }
    // AG-06: no paid Claude call before A01 has produced market features in this session. At
    // launch A01's first cycle (closed 1h bars for ~30 coins) outlasts A09's first slot; a brain
    // call then has no regime, ATR or momentum input and can only hold. That is a wait, not an
    // evaluation: nothing is sent, no rate-limit slot is used, and the evaluation runs as soon as
    // A01 completes (marketReady below).
    if (L.ok && !sh.market) {
      const w = st.awaitMarket || (st.awaitMarket = { since: T, reasons: [] });
      if (trig.kind === 'trigger') for (const r of trig.reasons || []) if (w.reasons.length < 20) w.reasons.push(r);
      armMarketWait();
      noteOnce('await-market', 'info', 'A09 is waiting for the first A01 market features before its first Claude evaluation (no call made)');
      return 'waiting for the first A01 market features (A01 cycle not finished yet): no Claude call made; the evaluation runs as soon as A01 completes';
    }
    const rc = rateCheck(T);
    if (!rc.ok) return `no evaluation: ${rc.reason}`;
    st.evals.push(T); st.lastEvalAt = T; st.busy = true;
    try {
      const decisionId = `D${T.toString(36)}${crypto.randomBytes(2).toString('hex')}`;
      t.step('building digest');
      const dg = await buildDigest(T);
      const digestHash = crypto.createHash('sha256').update(JSON.stringify(dg)).digest('hex');
      let plan = null, llmRec = null, fallbackReason = L.ok ? null : L.reason, by = 'rules';
      if (L.ok) {
        t.step('Claude brain');
        try {
          const r = await ctx.llm.call({
            role: 'brain', system: BRAIN_SYSTEM, schema: BRAIN_SCHEMA, user: dg, effort: ['low', 'medium', 'high', 'xhigh', 'max'].includes(s.brainEffort) ? s.brainEffort : 'high',
            // Room for adaptive thinking at high effort (AGT-7: no truncation); above 16k the gateway streams.
            maxTokens: 32000, deadlineMs: 15 * 60e3, agent: 'A09', purpose: `brain cycle (${trig.kind})`, runId: t.runId, correlationId: decisionId, priority: 5, signal: t.signal,
          });
          plan = r.json; llmRec = r.record; by = (r.record && r.record.model) || ctx.llm.modelFor('brain');
          if (r.record) t.trackLLM({ model: r.record.model || r.record.modelRequested, inTok: r.record.usage ? r.record.usage.inTok : 0, outTok: r.record.usage ? r.record.usage.outTok : 0, usd: r.record.usd });
        } catch (e) {
          fallbackReason = `Claude call failed (${e.code || 'error'}): ${errMsg(e)}`;
          ctx.log('orchestrator', 'warn', `${fallbackReason}; ${trig.kind === 'schedule' ? 'composite rules decide this cycle' : 'no decision this time'}`);
          if (trig.kind !== 'schedule') {
            record(T, decisionId, trig, 'none', null, [], null, fallbackReason, digestHash);
            return `evaluation failed: ${fallbackReason}`;
          }
        }
      }
      let actions, note = null, marketView = null;
      if (plan) {
        marketView = String(plan.market_view || '').slice(0, 600);
        actions = fromBrain(plan, dg, decisionId, T);
      } else {
        st.lastRulesSlot = slot;
        ({ actions, note } = fromRules(decisionId, T, slot));
        marketView = `Rules mode (${fallbackReason})${note ? `; ${note}` : ''}`;
      }
      t.step(`submitting ${actions.filter((a) => a.type === 'open').length} intent(s) to risk`);
      await execute(actions, decisionId);
      const entry = record(T, decisionId, trig, by, marketView, actions, llmRec, fallbackReason, digestHash);
      t.observe({ summary: `${by === 'rules' ? 'Rules' : 'Brain'} (${trig.kind}): ${marketView || 'no market view'}`.slice(0, 580), evidence: entry.actions.map((a) => `${a.action} ${a.coin}: ${a.ok === true ? 'done' : a.ok === false ? `refused (${String(a.reason).slice(0, 120)})` : a.type}`).slice(0, 10), observed: false, source: by });
      const opened = entry.actions.filter((a) => a.type === 'open');
      return `${by === 'rules' ? 'rules' : 'Claude'} (${trig.kind}): ${opened.filter((a) => a.ok).length}/${opened.length} intent(s) accepted by risk, ${entry.actions.filter((a) => a.type === 'close' && a.ok).length} close(s), ${entry.actions.filter((a) => a.type === 'cancel' && a.ok).length} cancel(s), ${entry.actions.filter((a) => a.type === 'hold').length} hold(s)${entry.actions.some((a) => a.type === 'invalid') ? `, ${entry.actions.filter((a) => a.type === 'invalid').length} invalid` : ''}`;
    } finally { st.busy = false; }
  }

  // ---------------------------------------------------------------- ask
  async function ask(q, history = []) {
    const question = typeof q === 'string' ? q.trim().slice(0, 2000) : '';
    if (!question) return { ok: false, reason: 'empty question' };
    const hist = (Array.isArray(history) ? history : []).slice(-8)
      .map((h) => (h && typeof h === 'object' ? { role: h.role, text: typeof h.text === 'string' ? h.text : typeof h.content === 'string' ? h.content : null } : null))
      .filter((h) => h && (h.role === 'user' || h.role === 'assistant') && h.text)
      .map((h) => ({ role: h.role, text: h.text.slice(0, 2000) }));
    if (!ctx.llm || !ctx.llm.ready) return { ok: false, reason: 'No Claude API key set: add one in Settings to ask the brain.' };
    const s = ctx.llm.status();
    if (s.spend && s.spend.callsOff) return { ok: false, reason: 'Claude calls are off: the daily spend cap is $0. Raise it in Settings to ask the brain.' };
    if (s.spend && s.spend.capReached) return { ok: false, reason: `Daily Claude spend cap reached ($${Number(s.spend.dayCost).toFixed(2)} of $${Number(s.spend.cap).toFixed(2)}).` };
    const T = now();
    try {
      const dg = await buildDigest(T);
      const r = await ctx.llm.call({ role: 'ask', system: ASK_SYSTEM, user: { digest: dg, history: hist, question }, effort: 'medium', maxTokens: 8000, agent: 'A09', purpose: 'ask', priority: 3 });
      if (r.record) ctx.registry.trackLLM('orchestrator', { model: r.record.model || r.record.modelRequested, inTok: r.record.usage ? r.record.usage.inTok : 0, outTok: r.record.usage ? r.record.usage.outTok : 0, usd: r.record.usd });
      return { ok: true, text: r.text, model: r.record ? r.record.model : null, t: T, digestAt: dg.t, usd: r.record && Number.isFinite(r.record.usd) ? r.record.usd : null };
    } catch (e) {
      ctx.log('orchestrator', 'warn', `ask failed: ${errMsg(e)}`);
      return { ok: false, reason: errMsg(e) };
    }
  }

  function freq() { const v = Number(S().brainEveryMin); return (v >= 2 && v <= 240 ? v : 15) * 60e3; }

  return {
    def: {
      id: 'A09', key: 'orchestrator', name: 'Orchestrator', llm: true,
      role: 'Claude brain: aggregates every agent into a digest, decides trades, closes and cancels; every order goes through the risk engine. Composite rules (labelled) without a key or past the spend cap.',
      sources: ['Agent signals and observations', 'Memory (BM25)', 'Positions and working orders', 'Risk state', `Claude (role brain)`],
      freqMs: freq(), minFreqMs: 2 * 60e3, startDelayMs: 120e3, timeoutMs: 17 * 60e3,
      run: (t) => cycle(t, { kind: 'schedule' }),
    },
    trigger, fireTriggers, ask, isBusy: () => st.busy, history: () => st.history.slice(), triggers: () => st.triggers.slice(),
    pending: () => (st.pending ? { ...st.pending } : null), buildDigest: () => buildDigest(now()),
    marketReady, awaitingMarket: () => (st.awaitMarket ? { since: st.awaitMarket.since, reasons: st.awaitMarket.reasons.slice() } : null),
    stop: () => { clearTimeout(st.timer); st.timer = null; clearInterval(st.marketTimer); st.marketTimer = null; },
  };
}

module.exports = { create };

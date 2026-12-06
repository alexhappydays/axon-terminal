'use strict';
// A08 Strategy Research.
//
// The research scheduler (engine/research.js) runs every job under registry.task('research', kind),
// so A08 has no cycle of its own (no run function): its status, latency and errors are those of
// real research jobs. This module adds:
// - observations for every proposal that needs the user's approval and every sandbox action;
// - the shadow (sandbox) books: only candidates research validated (an evolved champion that
//   passed its one-shot holdout, a model that passed the validation gate) are registered, persisted,
//   and traded on their own paper book on the research decision clock (UTC multiples of 4 h),
//   through the execution engine and therefore the risk engine. The lead desk is never touched
//   here: anything that would change it stays a proposal.
const fs = require('fs');
const path = require('path');
const strategy = require('../strategy');
const model = require('../model');
const { sharedFor } = require('./a01-market');

const SLOT_MS = (strategy.PACE.rulesEveryMin || 240) * 60e3;
const errMsg = (e) => String((e && e.message) || e || 'unknown error').slice(0, 200);
const safeId = (s) => String(s).replace(/[^\w.:-]/g, '').slice(0, 70);

/**
 * TradeIntent for a rule decision from strategy.decide(): stop and target come from the decision's
 * volatility-based percentages applied to the live mid, never from a model's free-form numbers.
 */
function ruleIntent(d, { id, strategyId, agentIds, mid, entryMode = 'limit', lev = 3, decisionId = null, now, evidence = [], by = 'rules', horizonH = 24 }) {
  const dir = d.action === 'open_long' ? 1 : -1;
  const limit = entryMode !== 'market';
  const ref = limit ? mid * (1 - dir * strategy.LIMIT_OFFSET) : mid;
  const stop = ref * (1 - dir * d.stop_pct / 100);
  const target = ref * (1 + dir * d.take_profit_pct / 100);
  return {
    id: safeId(id), t: now, env: 'paper', strategyId, agentIds, asset: d.coin, side: dir > 0 ? 'long' : 'short',
    entry: { type: limit ? 'limit' : 'market', price: limit ? ref : null }, stop, targets: [target],
    invalidation: { price: stop, rule: `stop ${d.stop_pct.toFixed(2)}% from entry (${by}: volatility-scaled)` },
    lev, confidence: d.confidence, rationale: `[${by}] ${d.thesis}`.slice(0, 600),
    evidence: [...(d.drivers || []).map((x) => `driver: ${x}`), d.score != null ? `score ${Number(d.score).toFixed(3)}` : null, ...evidence].filter(Boolean).slice(0, 10),
    horizonH, decisionId, meta: { decidedBy: by },
  };
}

function create(ctx) {
  const sh = sharedFor(ctx);
  const now = sh.now;
  const file = ctx.dataDir ? path.join(ctx.dataDir, 'agents', 'a08-shadows.json') : null;
  const st = { shadows: {}, lastSlot: {}, missingBook: new Set(), log: [] };
  if (file) {
    try { const s = JSON.parse(fs.readFileSync(file, 'utf8')); st.shadows = s.shadows || {}; st.lastSlot = s.lastSlot || {}; }
    catch (e) { if (e.code !== 'ENOENT') ctx.log('research', 'error', `shadow book state unreadable (${errMsg(e)}); no sandbox candidates are traded until research promotes one again`); }
  }
  const save = () => {
    if (!file) return;
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(`${file}.tmp`, JSON.stringify({ shadows: st.shadows, lastSlot: st.lastSlot })); fs.renameSync(`${file}.tmp`, file); }
    catch (e) { ctx.log('research', 'error', `shadow book state could not be saved: ${errMsg(e)}`); }
  };
  const observe = (o) => { try { ctx.registry.observe('research', { observed: true, source: 'research scheduler', ...o }); } catch (e) { ctx.log('research', 'error', `observation failed: ${errMsg(e)}`); } };

  // Only validated candidates get a shadow book.
  function applySandbox(ev) {
    if (!ev || !ev.action || !ev.id) return { ok: false, reason: 'malformed sandbox event' };
    const id = safeId(ev.id);
    // RV-2: the rule strategy books (composite, adaptive, ...) are traded and switched by the engine
    // core, not by a shadow record here. A08 reports the change as it is: such a book was trading
    // when it was retired, and its reinstatement is not a refused candidate promotion.
    if (strategy.RULE_PROFILES.includes(id) && (ev.action === 'retire' || ev.action === 'promote')) {
      const why = String(ev.reason || '').slice(0, 300);
      observe({ summary: ev.action === 'retire' ? `Sandbox rule strategy ${id} retired: ${why}. It opens no new positions; it is re-tested at every walk-forward run and reinstated when it holds again.` : `Sandbox rule strategy ${id} reinstated: ${why}`, evidence: [`job ${ev.job || 'n/a'}`] });
      return { ok: true, core: true };
    }
    if (ev.action === 'retire') {
      const had = !!st.shadows[id] && st.shadows[id].status === 'active';
      if (st.shadows[id]) Object.assign(st.shadows[id], { status: 'retired', retiredAt: now(), retireReason: String(ev.reason || '').slice(0, 300) });
      save();
      observe({ summary: `Sandbox ${id} retired${had ? '' : ' (was not active)'}: ${String(ev.reason || '').slice(0, 300)}`, evidence: [`job ${ev.job || 'n/a'}`] });
      return { ok: true };
    }
    if (ev.action !== 'promote') return { ok: false, reason: `unknown sandbox action ${ev.action}` };
    let kind, spec;
    if (ev.genome && typeof ev.genome === 'object' && (ev.genome.kind === 'adaptive' || ev.genome.kind === 'weights')) { kind = 'genome'; spec = ev.genome; }
    else if (ev.model && Array.isArray(ev.model.w)) {
      if (ev.model.validated !== true) { observe({ summary: `Sandbox promotion of ${id} refused: the model is not validated` }); return { ok: false, reason: 'model not validated' }; }
      kind = 'model'; spec = ev.model;
    } else { observe({ summary: `Sandbox promotion of ${id} refused: no genome or model attached` }); return { ok: false, reason: 'no genome or model' }; }
    st.shadows[id] = { id, kind, spec, status: 'active', since: now(), job: ev.job || null, seed: ev.seed ?? null, reason: String(ev.reason || '').slice(0, 400) };
    save();
    observe({ summary: `Sandbox ${id} promoted (validated ${kind}); it trades its own paper book only`, evidence: [`job ${ev.job || 'n/a'}`, String(ev.reason || '').slice(0, 280)] });
    return { ok: true };
  }

  if (ctx.research && typeof ctx.research.on === 'function') {
    ctx.research.on('sandbox', (ev) => { try { applySandbox(ev); } catch (e) { ctx.log('research', 'error', `sandbox event failed: ${errMsg(e)}`); } });
    ctx.research.on('proposal', (p) => observe({ summary: `Proposal waiting for your approval (${p.kind}): ${p.summary}`, evidence: (p.evidence || []).slice(0, 6) }));
    ctx.research.on('proposal-decided', (p) => observe({ summary: `Proposal ${p.kind} ${p.status} by ${p.decidedBy}`, evidence: [`proposal ${p.id}`] }));
  }

  function newsFor() { return null; } // shadow candidates are validated without news weights unless the recorder covered it; unknown stays null

  /**
   * Trades every active shadow candidate once per research decision slot (UTC multiples of 4 h).
   * Returns { slot, acted: [{ id, submitted, closed, skipped }] }.
   */
  async function shadowCycle({ force = false } = {}) {
    const T = now();
    const slot = Math.floor(T / SLOT_MS);
    const out = { slot, acted: [] };
    const active = Object.values(st.shadows).filter((s) => s.status === 'active');
    if (!active.length) return out;
    const mk = sh.market;
    if (!mk || T - mk.t > 10 * 60e3) { out.reason = 'no fresh A01 market features'; return out; }
    // Strategies rank the whole universe: a partial first-cycle market (AG-07) is not traded on.
    if (mk.partial) { out.reason = `A01 market features incomplete (${mk.analysed} of ${mk.total} coins so far)`; return out; }
    const S = (() => { try { return ctx.settings() || {}; } catch { return {}; } })();
    const mids = ctx.hub.mids() || {};
    const btc = mk.coins.BTC ? mk.coins.BTC.feat : null;
    for (const sd of active) {
      if (!force && st.lastSlot[sd.id] === slot) continue;
      const book = ctx.books && ctx.books[sd.id];
      if (!book) {
        if (!st.missingBook.has(sd.id)) { st.missingBook.add(sd.id); observe({ summary: `Sandbox ${sd.id} is validated but has no paper book to trade (the engine must create book '${sd.id}')` }); }
        continue;
      }
      st.lastSlot[sd.id] = slot;
      const rows = Object.entries(mk.coins).map(([coin, c]) => {
        const parts = strategy.parts(c.feat, c.ctx && !c.ctx.stale ? c.ctx : null, newsFor(coin));
        let ms = null;
        if (sd.kind === 'model') { const p = model.predict(sd.spec, model.vec(c.feat, parts, btc)); ms = p == null ? null : 2 * p - 1; }
        return { coin, parts, feat: c.feat, ms };
      });
      const positions = {};
      for (const p of Object.values(book.s.positions || {})) positions[p.coin] = { coin: p.coin, side: p.side, openedAt: p.openedAt };
      const P = sd.kind === 'model' ? 'model' : sd.spec;
      const decisions = strategy.decide(P, strategy.FIXED_WEIGHTS.w, rows, positions, T, { maxNew: 2, gate: S.regimeFilter !== false });
      const res = { id: sd.id, submitted: 0, closed: 0, rejected: [] };
      for (const d of decisions) {
        if (d.action === 'close') {
          const r = ctx.execution.closePosition(sd.id, d.coin, 'shadow-rule', 'A08');
          if (r.ok) res.closed++; else res.rejected.push(`${d.coin} close: ${r.reason}`);
          continue;
        }
        const m = mids[d.coin];
        if (!m || m.stale || !(m.p > 0)) { res.rejected.push(`${d.coin}: no fresh price`); continue; }
        const intent = ruleIntent(d, { id: `A08-${sd.id}-${slot}-${d.coin}`, strategyId: sd.id, agentIds: ['A08'], mid: m.p, entryMode: S.entryMode === 'market' ? 'market' : 'limit', now: T, by: `shadow ${sd.kind}`, evidence: [`validated candidate since ${new Date(sd.since).toISOString().slice(0, 10)}`], horizonH: sd.spec.maxHoldH || 36 });
        const r = await ctx.execution.submit(intent);
        if (r.ok) res.submitted++; else res.rejected.push(`${d.coin}: ${r.reason}`);
      }
      observe({ summary: `Shadow ${sd.id}: ${decisions.length} rule decision(s), ${res.submitted} order(s) accepted, ${res.closed} closed${res.rejected.length ? `, ${res.rejected.length} refused` : ''}`, evidence: res.rejected.slice(0, 6) });
      out.acted.push(res);
    }
    save();
    return out;
  }

  function status() {
    let s = null;
    try { s = ctx.research ? ctx.research.status() : null; } catch (e) { s = { error: errMsg(e) }; }
    return { scheduler: s, shadows: Object.values(st.shadows).map(({ spec, ...x }) => ({ ...x, hasBook: !!(ctx.books && ctx.books[x.id]) })) };
  }

  return {
    def: {
      id: 'A08', key: 'research', name: 'Strategy Research', llm: false, run: null, freqMs: null,
      role: 'Continuous research: rolling backtests, walk-forward re-validation, model retraining, evolution, news study, lesson audit, memory outcomes. Changes to the lead desk become proposals; validated candidates trade their own sandbox books.',
      sources: ['Research scheduler (worker thread)', 'Hyperliquid history', 'Recorder', 'Memory'],
    },
    applySandbox, shadowCycle, status, shadows: () => Object.values(st.shadows).map(({ spec, ...x }) => x),
    strategies: () => Object.values(st.shadows).filter((s) => s.status === 'active').map((s) => ({ id: s.id, name: `Sandbox ${s.id}`, kind: s.kind === 'model' ? 'model' : 'evolved', ...(s.kind === 'model' ? { model: s.spec } : { genome: s.spec }), since: s.since, lead: false })),
  };
}

module.exports = { create, ruleIntent, SLOT_MS };

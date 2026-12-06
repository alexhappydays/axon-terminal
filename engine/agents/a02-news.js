'use strict';
// A02 News Intelligence (~3 min).
//
// The News module (engine/intel/news.js) polls the wires, CryptoPanic and X itself, dedupes,
// clusters and scores new items with the keyword lexicon (labelled 'keywords'). Each A02 run:
// 1. reports source health changes as observations;
// 2. re-scores unscored or keyword-scored items with Claude (role 'news', untrusted-data system
//    prompt, structured output) through news.scoreItems; without a key, or once the daily spend cap
//    is reached, the keyword scores stay and are labelled 'keywords' with the reason;
// 3. records each scored story once for the news-reaction study (DATA/history/news-YYYY-MM.jsonl),
//    writes the scored inference to memory (kind 'news', verified: false, with the direction for the
//    memory-outcomes job), and raises signals for high-impact items that are not rumours or opinion.
// A02 also forwards the News module's Intel items (it owns kind 'news').
const fs = require('fs');
const path = require('path');
const { NEWS_SYSTEM, NEWS_SCHEMA } = require('./prompts');
const { forwardIntel } = require('./a01-market');

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r2 = (x) => Math.round(x * 100) / 100;
const errMsg = (e) => String((e && e.message) || e || 'unknown error').slice(0, 200);
const WEAK = new Set(['rumor', 'opinion', 'unverified-social']);
const BATCH = 20, MAX_PER_RUN = 40, MAX_AGE_MS = 12 * 3600e3;

function create(ctx) {
  const now = () => ctx.clock.serverNow();
  const stateFile = ctx.dataDir ? path.join(ctx.dataDir, 'agents', 'a02-state.json') : null;
  const st = { tried: new Set(), recorded: new Set(), memorized: new Set(), signalled: new Set(), sources: new Map(), lastScore: null };
  if (stateFile) {
    try {
      const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      for (const id of s.recorded || []) st.recorded.add(id);
    } catch (e) { if (e.code !== 'ENOENT') ctx.log('news', 'warn', `A02 state unreadable (${errMsg(e)}); stories may be recorded again for the news study`); }
  }
  const saveState = () => {
    if (!stateFile) return;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify({ recorded: [...st.recorded].slice(-3000) }));
      fs.renameSync(`${stateFile}.tmp`, stateFile);
    } catch (e) { ctx.log('news', 'error', `A02 state could not be saved: ${errMsg(e)}`); }
  };

  if (ctx.news && typeof ctx.news.on === 'function') ctx.news.on('intel', (items) => forwardIntel(ctx, items, 'news'));

  function llmState() {
    if (!ctx.llm || !ctx.llm.ready) return { ok: false, reason: 'no Claude API key set' };
    let s;
    try { s = ctx.llm.status(); } catch (e) { return { ok: false, reason: `Claude gateway status unavailable: ${errMsg(e)}` }; }
    if (s.spend && s.spend.callsOff) return { ok: false, reason: 'Claude calls are off (daily spend cap is $0)' };
    if (s.spend && s.spend.capReached) return { ok: false, reason: `daily Claude spend cap reached ($${Number(s.spend.dayCost).toFixed(2)} of $${Number(s.spend.cap).toFixed(2)})` };
    return { ok: true };
  }

  function universe() {
    const c = ctx.hub && typeof ctx.hub.ctx === 'function' ? ctx.hub.ctx() : {};
    return Object.entries(c || {}).sort((a, b) => (Number(b[1].volUsd) || 0) - (Number(a[1].volUsd) || 0)).slice(0, 150).map(([coin]) => coin);
  }

  // The Claude scorer handed to news.scoreItems. Items are untrusted external text, passed as JSON data.
  let runCtx = null;
  const scorer = async (payload) => {
    const out = [];
    let lastErr = null;
    const uni = universe();
    for (let i = 0; i < payload.length; i += BATCH) {
      const chunk = payload.slice(i, i + BATCH);
      try {
        const { json, record } = await ctx.llm.call({
          role: 'news', system: NEWS_SYSTEM, schema: NEWS_SCHEMA, user: { universe: uni, items: chunk },
          effort: 'low', maxTokens: 6000, agent: 'A02', purpose: 'news-scoring', priority: 1,
          runId: runCtx ? runCtx.runId : undefined, signal: runCtx ? runCtx.signal : undefined,
        });
        if (record) ctx.registry.trackLLM('news', { model: record.model || record.modelRequested, inTok: record.usage ? record.usage.inTok : 0, outTok: record.usage ? record.usage.outTok : 0, usd: record.usd });
        const ids = new Set(chunk.map((c) => c.id));
        for (const r of (json && json.items) || []) if (r && ids.has(r.id)) out.push(r);
      } catch (e) {
        lastErr = e;
        ctx.log('news', 'warn', `Claude news scoring failed for ${chunk.length} item(s): ${errMsg(e)}`);
        if (e && (e.code === 'budget' || e.code === 'no_key' || e.code === 'aborted')) break;
      }
    }
    if (!out.length && lastErr) throw lastErr;
    return out;
  };
  Object.defineProperty(scorer, 'label', { get: () => (ctx.llm && typeof ctx.llm.modelFor === 'function' ? ctx.llm.modelFor('news') : 'claude') });

  function recordForStudy(item) {
    if (!ctx.dataDir) return false;
    const sc = item.meta && item.meta.score;
    const t = item.t;
    const line = { t, id: item.id, src: item.source, title: item.title, assets: item.assets, s: r2(sc.sentiment), i: r2(sc.impact), cat: item.meta.category || null, by: sc.by, verification: item.meta.verification ? item.meta.verification.status : null };
    const file = path.join(ctx.dataDir, 'history', `news-${new Date(t).toISOString().slice(0, 7)}.jsonl`);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.appendFileSync(file, JSON.stringify(line) + '\n');
      return true;
    } catch (e) { ctx.log('news', 'error', `news study record could not be written: ${errMsg(e)}`); return false; }
  }

  async function run(t) {
    const T = now();
    // 1. source health
    t.step('source health');
    const status = ctx.news.status();
    const sources = status.sources || [];
    const live = sources.filter((s) => s.state === 'live').length;
    for (const s of sources) {
      const prev = st.sources.get(s.id);
      if (prev && prev !== s.state && !s.disabled) {
        t.observe({ summary: `News source ${s.name} is now ${s.state}${s.reason ? ` (${s.reason})` : s.lastError ? ` (${String(s.lastError).slice(0, 120)})` : ''}`, observed: true, source: s.name });
      }
      st.sources.set(s.id, s.state);
    }

    // 2. Claude scoring of items that only have keyword scores
    const L = llmState();
    let scored = 0, attempted = 0;
    const pending = ctx.news.items(200).filter((a) => (!a.score || a.score.by === 'keywords') && !st.tried.has(a.id) && T - a.t <= MAX_AGE_MS).slice(0, MAX_PER_RUN);
    if (L.ok && pending.length) {
      t.step(`Claude scoring ${pending.length} item(s)`);
      for (const a of pending) st.tried.add(a.id);
      if (st.tried.size > 5000) st.tried = new Set([...st.tried].slice(-3000));
      attempted = pending.length;
      runCtx = t;
      ctx.news.setScorer(scorer);
      try { await ctx.news.rescore(pending.map((a) => a.id)); }
      finally { ctx.news.setScorer(null); runCtx = null; }
      const ids = new Set(pending.map((a) => a.id));
      scored = ctx.news.items(400).filter((a) => ids.has(a.id) && a.score && a.score.by !== 'keywords').length;
      st.lastScore = { t: T, attempted, scored };
    }

    // 3. record, remember and signal scored stories
    t.step('memory, study records and signals');
    let recorded = 0, remembered = 0, signals = 0;
    for (const item of ctx.news.intel(80)) {
      const sc = item.meta && item.meta.score;
      if (!sc || !item.assets || !item.assets.length) continue;
      const final = sc.by !== 'keywords' || !L.ok || !!sc.fallbackReason;
      if (final && !st.recorded.has(item.id) && recordForStudy(item)) { st.recorded.add(item.id); recorded++; }
      const ver = item.meta.verification ? item.meta.verification.status : 'unknown';
      const dir = sc.sentiment >= 0.15 ? 'long' : sc.sentiment <= -0.15 ? 'short' : null;
      if (final && dir && sc.impact >= 0.3) {
        for (const asset of item.assets.slice(0, 3)) {
          const key = `${item.id}:${asset}`;
          if (st.memorized.has(key)) continue;
          st.memorized.add(key);
          try {
            ctx.memory.add({
              kind: 'news', source: item.source, agent: 'A02', asset, confidence: sc.confidence ?? null,
              text: `News sentiment ${sc.sentiment >= 0 ? '+' : ''}${r2(sc.sentiment)} (impact ${r2(sc.impact)}, scored by ${sc.by}) for ${asset}: ${item.title}`,
              evidence: [`source ${item.source} (tier ${item.meta.tier || 'n/a'})`, `verification: ${ver}`, sc.takeaway ? `model takeaway (inference): ${sc.takeaway}` : 'no model takeaway'],
              conditions: { dir, sentiment: sc.sentiment, impact: sc.impact, scoredBy: sc.by, verification: ver, intelId: item.id },
              verified: false, dedupeKey: `a02:${key}`, tags: ['news', item.meta.category || 'uncategorised'],
              provenance: { by: sc.by, intelId: item.id, observedHeadline: true, scoreIsInference: true },
            });
            remembered++;
          } catch (e) { ctx.log('news', 'error', `memory write failed: ${errMsg(e)}`); }
        }
      }
      if (sc.by !== 'keywords' && dir && sc.impact >= 0.6 && Math.abs(sc.sentiment) >= 0.3 && !WEAK.has(ver) && !st.signalled.has(item.id)) {
        st.signalled.add(item.id);
        const cred = item.meta.credibility && Number.isFinite(item.meta.credibility.weight) ? item.meta.credibility.weight : 0.5;
        const conf = r2(clamp(sc.impact * (sc.confidence ?? 0.6) * (0.5 + 0.5 * cred), 0.1, 0.85));
        for (const asset of item.assets.slice(0, 2)) {
          t.emitSignal({
            asset, dir, confidence: conf, horizon: '1-24h',
            summary: `${dir === 'long' ? 'Bullish' : 'Bearish'} ${ver} news (impact ${r2(sc.impact)}): ${item.title}`.slice(0, 380),
            evidence: [`${item.source}; verification ${ver}${item.meta.verification && item.meta.verification.reasons ? ` (${item.meta.verification.reasons.join('; ')})` : ''}`,
              `sentiment ${r2(sc.sentiment)}, impact ${r2(sc.impact)} scored by ${sc.by} (AI inference)`, `intel ${item.id}`,
              'confidence = impact x model confidence x source credibility (heuristic)'],
            invalidation: { price: null, rule: 'story denied, corrected or not confirmed by a second outlet' },
          });
          signals++;
        }
      }
    }
    if (st.memorized.size > 5000) st.memorized = new Set([...st.memorized].slice(-3000));
    if (st.signalled.size > 3000) st.signalled = new Set([...st.signalled].slice(-1500));
    if (recorded) saveState();

    const scoring = L.ok
      ? (attempted ? `Claude scored ${scored}/${attempted}` : 'nothing new to score')
      : `keyword scores only (labelled 'keywords'): ${L.reason}`;
    return `${live}/${sources.filter((s) => !s.disabled).length} sources live; ${scoring}; ${recorded} recorded for the news study, ${remembered} to memory, ${signals} signal(s)`;
  }

  // AG-09: the same range Settings accepts (2-120 min, default 5). It used to accept 1-60 and fall
  // back to 3, so a saved 'News cycle' above 60 min silently ran every 3 min after a restart.
  function freq() { let m = 5; try { const v = Number(ctx.settings().newsEveryMin); if (v >= 2 && v <= 120) m = v; } catch { /* default */ } return m * 60e3; }

  return {
    def: {
      id: 'A02', key: 'news', name: 'News Intelligence', llm: true,
      role: 'Wires, CryptoPanic and X: dedupe, clustering, credibility and verified-vs-rumour labels, Claude scoring (keyword fallback, labelled), memory and news-reaction study records.',
      sources: ['RSS newswires', 'CryptoPanic (needs token)', 'X API (needs bearer token)', 'Claude (role news)'],
      freqMs: freq(), minFreqMs: 60e3, run,
    },
    status: () => ({ lastScore: st.lastScore, recorded: st.recorded.size }),
  };
}

module.exports = { create };

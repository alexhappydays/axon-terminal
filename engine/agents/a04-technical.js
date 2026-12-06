'use strict';
// A04 Technical Analysis (~5 min, deterministic).
//
// For the watched and most-traded coins: technical.analyze on closed Hyperliquid 1h/4h/1d bars
// (fetched through the shared bar cache, refreshed only when a new bar has closed). Every
// hypothesis (entry zone, invalidation, targets, R:R, heuristic confidence, evidence) becomes a
// registry signal once per distinct setup; hypotheses at or above the orchestrator's trigger
// threshold are also published as 'signal' Intel items (observed: false: a hypothesis, not a fact)
// and wake the orchestrator through the registry's 'signal' event. Coverage problems (stale or
// short series) are reported as observations, never filled in.
const technical = require('../technical');
const { makeIntel } = require('../intel/sources');
const { sharedFor, forwardIntel } = require('./a01-market');

const HORIZON = { '1h': '4-24h', '4h': '1-4d', '1d': '3-14d' };
const errMsg = (e) => String((e && e.message) || e || 'unknown error').slice(0, 200);
const fmt = (x) => (x == null ? 'n/a' : Number(x).toPrecision(6).replace(/\.?0+$/, ''));

function hypRef(h) { return `TA-${h.asset}-${h.tf}-${h.setup || 'setup'}-${h.dir}`; }

function create(ctx) {
  const sh = sharedFor(ctx);
  const now = sh.now;
  const st = { seen: new Map(), warn: new Map() };
  const settings = () => { try { return ctx.settings() || {}; } catch { return {}; } };

  function coins() {
    const S = settings();
    const n = Math.max(3, Math.min(25, Math.round(Number(S.a04Coins) || 10)));
    const c = ctx.hub.ctx() || {};
    const out = new Set(Object.entries(c).filter(([, v]) => v && !v.stale).sort((a, b) => (Number(b[1].volUsd) || 0) - (Number(a[1].volUsd) || 0)).slice(0, n).map(([k]) => k));
    if (Array.isArray(S.watchlist)) for (const k of S.watchlist.slice(0, 15)) if (c[k]) out.add(k);
    const lead = ctx.books && ctx.books[(ctx.execution && ctx.execution.leadId) || 'lead'];
    if (lead && lead.s) for (const k of Object.keys(lead.s.positions || {})) out.add(k);
    return [...out];
  }

  async function run(t) {
    const T = now();
    const list = coins();
    if (!list.length) throw new Error('no fresh Hyperliquid asset contexts; no coins to analyse');
    const threshold = Math.max(0.3, Math.min(0.95, Number(settings().brainTriggerConf) || 0.65));
    let nHyp = 0, nSig = 0, nStrong = 0, nBlocked = 0;
    const failed = [];
    for (const asset of list) {
      if (t.signal && t.signal.aborted) throw new Error('aborted');
      // AG-03: an asset the owner excluded for this agent is not analysed at all: no setup reaches
      // the brain digest, no signal is emitted and no Intel item is published for it.
      if (typeof t.allowed === 'function' && !t.allowed({ asset })) { delete sh.tech[asset]; nBlocked++; continue; }
      t.step(`${asset}: 1h/4h/1d closed bars`);
      const bars = {};
      const notes = [];
      for (const tf of ['1h', '4h', '1d']) {
        try {
          const v = await sh.bars.get(asset, tf, { min: 300 });
          bars[tf] = v.bars;
          if (v.error) notes.push(`${tf}: ${v.error}`);
        } catch (e) { notes.push(`${tf}: ${errMsg(e)}`); }
      }
      if (!Object.keys(bars).length) { failed.push(`${asset}: ${notes.join('; ')}`); continue; }
      const a = technical.analyze(asset, bars, { now: T });
      const hyps = a.hypotheses.map((h) => ({ ...h, ref: hypRef(h) }));
      sh.tech[asset] = { t: T, trend: a.trend, ref: a.ref, stale: a.stale, warnings: [...a.warnings, ...notes], levels: a.levels.slice(0, 8), breakouts: a.breakouts, hypotheses: hyps, coverage: a.coverage };
      nHyp += hyps.length;

      const warnKey = [...a.warnings, ...notes].join('|');
      if (warnKey && st.warn.get(asset) !== warnKey) t.observe({ asset, summary: `${asset} technical coverage: ${[...a.warnings, ...notes].join('; ').slice(0, 500)}`, observed: true, source: 'Hyperliquid candleSnapshot' });
      st.warn.set(asset, warnKey);

      for (const h of hyps) {
        const key = `${h.ref}|${h.asOf}|${h.entry.low}|${h.entry.high}`;
        if (st.seen.has(key)) continue;
        st.seen.set(key, T);
        const text = `${asset} ${h.dir} ${h.tf} ${h.setup}: entry ${fmt(h.entry.low)}-${fmt(h.entry.high)}, invalidation ${fmt(h.invalidation.price)}, target ${h.targets.map(fmt).join(' / ')}, R:R ${h.rr}`;
        t.emitSignal({ asset, dir: h.dir, confidence: h.confidence, horizon: HORIZON[h.tf] || h.tf, summary: `${text} [${h.ref}]`, evidence: [...h.evidence.slice(0, 10), 'confidence is a heuristic score, not a calibrated probability'], invalidation: h.invalidation });
        nSig++;
        if (h.confidence >= threshold) {
          nStrong++;
          forwardIntel(ctx, makeIntel({
            id: `ta:${h.ref}:${h.asOf}`, t: T, kind: 'signal', title: `Technical setup: ${text}`, body: h.evidence.slice(0, 4).join('. '),
            assets: [asset], severity: 'notable', source: 'A04 Technical Analysis (closed Hyperliquid bars)', observed: false, confidence: h.confidence, agent: 'A04',
            meta: { ref: h.ref, tf: h.tf, setup: h.setup, entry: h.entry, invalidation: h.invalidation, targets: h.targets, rr: h.rr, asOf: h.asOf },
          }), 'technical');
        }
      }
    }
    for (const [k, tt] of st.seen) if (T - tt > 3 * 86400e3) st.seen.delete(k);
    const tried = list.length - nBlocked;
    if (tried > 0 && failed.length === tried) throw new Error(`no bars for any coin (${failed.slice(0, 2).join('; ')})`);
    return `${tried - failed.length}/${tried} coins analysed${nBlocked ? ` (${nBlocked} excluded by this agent's asset permissions)` : ''}; ${nHyp} live hypothesis(es), ${nSig} new signal(s), ${nStrong} at or above the brain trigger ${threshold}`;
  }

  return {
    def: {
      id: 'A04', key: 'technical', name: 'Technical Analysis', llm: false,
      role: 'Deterministic multi-timeframe structure (closed 1h/4h/1d bars): levels, breakouts and hypotheses with entry zone, invalidation and targets.',
      sources: ['Hyperliquid candleSnapshot (closed 1h, 4h, 1d bars)'],
      // AG-07: a cold start loads 1h, 4h and 1d history for every coin under the shared Hyperliquid
      // budget; later cycles only fetch newly closed bars. Each coin's analysis is published as it completes.
      freqMs: 5 * 60e3, minFreqMs: 60e3, firstTimeoutMs: 15 * 60e3, run,
    },
    analysis: (asset) => sh.tech[asset] || null, hypotheses: () => Object.values(sh.tech).flatMap((x) => x.hypotheses),
  };
}

module.exports = { create, hypRef };

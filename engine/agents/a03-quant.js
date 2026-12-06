'use strict';
// A03 Quantitative Analysis (~15 min).
//
// - Regime statistics: for every coin A01 analysed, the regime at each of the last ~240 closed
//   hours (strategy.features on the trailing window, closed bars only) and the forward 8h return
//   that followed. Pooled per regime: count, mean, hit rate. These are in-sample frequencies over
//   overlapping windows and are labelled as such; they are not validated predictions.
// - Probability estimates from the trained model only when research validated it (model gate in
//   engine/model.js). A missing, failed or outdated model is reported as benched with the reason,
//   and no signals are emitted.
// - On-demand quant jobs (backtests, retrains, walk-forward) go through the research scheduler.
const fs = require('fs');
const path = require('path');
const strategy = require('../strategy');
const model = require('../model');
const { sharedFor } = require('./a01-market');

const HOUR = 3600e3;
const MAX_MODEL_AGE_MS = 7 * 86400e3;
const JOB_KINDS = new Set(['backtest', 'rolling-backtest', 'walk-forward', 'model-retrain', 'evolution', 'news-study', 'recorded-replay']);
const r3 = (x) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 1000) / 1000);
const errMsg = (e) => String((e && e.message) || e || 'unknown error').slice(0, 200);

/** Regime and forward return at each of the last `points` closed hours of one coin's bars. */
function regimeHistory(bars, { points = 240, horizon = model.HORIZON, window = 340, minBars = 150 } = {}) {
  const c = bars.map((b) => b.c);
  const out = [];
  const end = c.length - 1 - horizon;
  for (let i = Math.max(minBars, end - points + 1); i <= end; i++) {
    const f = strategy.features(c.slice(Math.max(0, i - window + 1), i + 1));
    if (!f) continue;
    out.push({ t: bars[i].t, regime: f.regime, fwd: (c[i + horizon] / c[i] - 1) * 100 });
  }
  return out;
}

function poolStats(rows) {
  const by = {};
  for (const r of rows) (by[r.regime] || (by[r.regime] = [])).push(r.fwd);
  const out = {};
  for (const [k, v] of Object.entries(by)) {
    const n = v.length, mean = v.reduce((a, b) => a + b, 0) / n;
    out[k] = { n, meanFwdPct: r3(mean), pUp: r3(v.filter((x) => x > 0).length / n) };
  }
  return out;
}

function create(ctx) {
  const sh = sharedFor(ctx);
  const now = sh.now;
  const file = ctx.dataDir ? path.join(ctx.dataDir, 'agents', 'a03-model.json') : null;
  const st = { model: null, prev: new Map(), lastMemAt: 0, jobs: [] };
  if (file) {
    try { st.model = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (e) { if (e.code !== 'ENOENT') ctx.log('quant', 'error', `stored model unreadable (${errMsg(e)}); A03 stays benched until the next retrain`); }
  }

  function setModel(rec) {
    if (!rec || typeof rec !== 'object' || !Array.isArray(rec.w)) return false;
    st.model = rec;
    if (file) {
      try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(`${file}.tmp`, JSON.stringify(rec)); fs.renameSync(`${file}.tmp`, file); }
      catch (e) { ctx.log('quant', 'error', `model record could not be saved: ${errMsg(e)}`); }
    }
    return true;
  }
  if (ctx.research && typeof ctx.research.on === 'function') ctx.research.on('model', (rec) => setModel(rec));

  function modelStatus(T) {
    const m = st.model;
    if (!m) return { status: 'benched', reason: 'no trained model yet (research model-retrain has not produced one)' };
    if (!m.validated) return { status: 'benched', reason: `latest model (trained ${new Date(m.trainedAt).toISOString().slice(0, 16)}Z) failed the validation gate`, trainedAt: m.trainedAt };
    if (T - m.trainedAt > MAX_MODEL_AGE_MS) return { status: 'benched', reason: `validated model is ${Math.round((T - m.trainedAt) / 86400e3)} days old (limit 7)`, trainedAt: m.trainedAt };
    return { status: 'validated', reason: null, trainedAt: m.trainedAt, horizonH: m.horizonH || model.HORIZON, dropped: m.dropped || [] };
  }

  async function run(t) {
    const T = now();
    const mk = sh.market;
    // At start-up A01's first cycle (closed 1h bars for ~30 coins under the Hyperliquid budget) can
    // outlast A03's first slot: that is a wait, not a failure. Features that went stale are an error.
    // A partial first-cycle market (AG-07) is also a wait: the pooled statistics need every coin in scope.
    if (!mk || mk.partial) { t.step('waiting for A01'); return 'waiting for the first A01 market features (A01 cycle not finished yet); nothing computed'; }
    if (T - mk.t > 10 * 60e3) throw new Error(`A01 market features are ${Math.round((T - mk.t) / 60e3)} min old; waiting for a fresh A01 run`);
    const coins = Object.keys(mk.coins);

    t.step(`regime history for ${coins.length} coins`);
    const rows = [], perCoin = {};
    for (const coin of coins) {
      const v = sh.bars.peek(coin, '1h');
      if (!v || v.bars.length < 160) continue;
      const h = regimeHistory(v.bars);
      rows.push(...h);
      perCoin[coin] = h.length;
      await new Promise((r) => setImmediate(r)); // yield between coins
    }
    const pooled = poolStats(rows);
    const current = {};
    for (const coin of coins) {
      const reg = mk.coins[coin].feat.regime;
      const p = pooled[reg];
      current[coin] = { regime: reg, empiricalPUp8h: p ? p.pUp : null, n: p ? p.n : 0 };
    }
    const regStats = { t: T, horizonH: model.HORIZON, pooled, coins: Object.keys(perCoin).length, points: rows.length, method: 'in-sample frequency over overlapping 8h windows of the last ~240 closed 1h bars per coin; not a validated forecast' };
    if (rows.length) {
      const parts = Object.entries(pooled).map(([k, s]) => `${k.replace('_', ' ')} n=${s.n} mean ${s.meanFwdPct}% P(up) ${s.pUp}`);
      t.observe({ summary: `Regime statistics (8h forward, ${rows.length} coin-hours, ${regStats.coins} coins): ${parts.join('; ')}`, evidence: [regStats.method], observed: true, source: 'Hyperliquid closed 1h bars' });
      if (T - st.lastMemAt > 6 * HOUR && ctx.memory) {
        st.lastMemAt = T;
        try {
          ctx.memory.add({ kind: 'research', source: 'A03 Quantitative Analysis', agent: 'A03', text: `Regime statistics, 8h forward returns: ${parts.join('; ')}`, evidence: [regStats.method], conditions: { horizonH: model.HORIZON, points: rows.length }, verified: true, tags: ['regime-stats'], dedupeKey: `a03:regstats:${Math.floor(T / (6 * HOUR))}` });
        } catch (e) { ctx.log('quant', 'error', `memory write failed: ${errMsg(e)}`); }
      }
    }

    t.step('model');
    const ms = modelStatus(T);
    const probs = {};
    let nSig = 0, unscored = 0;
    if (ms.status === 'validated') {
      const btc = mk.coins.BTC ? mk.coins.BTC.feat : null;
      for (const coin of coins) {
        const c = mk.coins[coin];
        // News is unknown here (null): a model that uses the news feature gives no prediction.
        const p = model.predict(st.model, model.vec(c.feat, strategy.parts(c.feat, c.ctx && !c.ctx.stale ? c.ctx : null, null), btc));
        if (p == null) { unscored++; continue; }
        probs[coin] = { pUp: r3(p), score: r3(2 * p - 1) };
        const dir = p >= 0.55 ? 'long' : p <= 0.45 ? 'short' : 'neutral';
        const prev = st.prev.get(coin);
        if (prev && prev.dir === dir && T - prev.t < HOUR) continue;
        st.prev.set(coin, { dir, t: T });
        if (dir === 'neutral' && !prev) continue;
        t.emitSignal({
          asset: coin, dir, confidence: r3(Math.max(p, 1 - p)), horizon: `${ms.horizonH}h`,
          summary: `Validated model: P(${coin} higher in ${ms.horizonH}h) = ${r3(p)}`,
          evidence: [`logistic model trained ${new Date(ms.trainedAt).toISOString().slice(0, 16)}Z, passed the research validation gate`,
            `features as of the 1h bar closed ${Math.round((T - c.featAsOf) / 60e3)} min ago`, ms.dropped.length ? `features dropped for coverage: ${ms.dropped.join(', ')}` : 'all features used'],
        });
        nSig++;
      }
    }
    sh.quant = { t: T, model: ms, probs, regimeStats: regStats, current };
    const modelText = ms.status === 'validated' ? `model validated: ${Object.keys(probs).length} probabilities${unscored ? `, ${unscored} without a prediction (missing inputs)` : ''}, ${nSig} signal(s)` : `model benched: ${ms.reason}`;
    return `regime stats over ${rows.length} coin-hours; ${modelText}`;
  }

  /** Queues a quant job with the research scheduler. Returns { ok, jobId } or { ok: false, reason }. */
  function runJob(kind, params = {}) {
    if (!JOB_KINDS.has(kind)) return { ok: false, reason: `unknown quant job ${String(kind).slice(0, 40)}` };
    if (!ctx.research) return { ok: false, reason: 'research scheduler unavailable' };
    let job;
    try { job = ctx.research.enqueue(kind, params, { reason: 'manual' }); } catch (e) { return { ok: false, reason: errMsg(e) }; }
    st.jobs.unshift({ id: job.id, kind, t: now(), status: 'queued' });
    st.jobs.length = Math.min(st.jobs.length, 30);
    ctx.research.wait(job.id).then((res) => {
      const j = st.jobs.find((x) => x.id === job.id); if (j) j.status = res && res.skipped ? 'skipped' : 'done';
      try { ctx.registry.observe('quant', { summary: `Quant job ${kind} finished: ${String((res && res.summary) || 'done').slice(0, 300)}`, evidence: [`research job ${job.id}`], observed: true, source: 'research scheduler' }); } catch { /* registry optional */ }
    }, (e) => {
      const j = st.jobs.find((x) => x.id === job.id); if (j) j.status = 'failed';
      ctx.log('quant', 'warn', `quant job ${kind} (${job.id}) did not finish: ${errMsg(e)}`);
    });
    return { ok: true, jobId: job.id };
  }

  return {
    def: {
      id: 'A03', key: 'quant', name: 'Quantitative Analysis', llm: false,
      role: 'Regime statistics, probability estimates from the validated model (benched otherwise), quant jobs on demand.',
      sources: ['Closed Hyperliquid 1h bars (via A01)', 'Trained model from research (validation gate)', 'Research scheduler'],
      freqMs: 15 * 60e3, minFreqMs: 5 * 60e3, startDelayMs: 90e3, run,
    },
    setModel, model: () => st.model, modelStatus: () => modelStatus(now()), runJob, jobs: () => st.jobs.slice(), snapshot: () => sh.quant,
  };
}

module.exports = { create, regimeHistory, poolStats };

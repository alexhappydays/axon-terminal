// Research worker: runs the heavy research jobs (backtests, model training,
// evolution, studies) on a worker_threads thread so the engine's event loop and
// the live risk loop never stall. The scheduler (engine/research.js) sends one job
// at a time; every result carries the dataset manifest it was computed on.
//
// Protocol (parent -> worker): { type: 'run', id, kind, params } | { type: 'clock', offsetMs }
// Protocol (worker -> parent): { type: 'progress', id, msg } | { type: 'log', level, msg }
//                              | { type: 'done', id, result } | { type: 'error', id, error: { message, code, stack } }
// The module can also be required directly (tests): runJob(kind, params, ctx).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parentPort, workerData, isMainThread } = require('worker_threads');
const http = require('./net/http');
const backtest = require('./backtest');
const model = require('./model');
const evolve = require('./evolve');
const strategy = require('./strategy');
const { readJsonFile } = require('./store');

const { HOUR, DAY } = backtest;
let clockOffsetMs = 0;
const now = () => Date.now() + clockOffsetMs;
const pinnedEnd = (t = now()) => Math.floor((t - 60e3) / HOUR) * HOUR;

// One prepared dataset is kept for 30 minutes so a model run or evolution that
// follows a rolling backtest reuses the same pinned data (same manifest hash).
let cached = null;
async function getDataset(opts, ctx) {
  const end = opts.end || pinnedEnd(ctx.now());
  const key = JSON.stringify({ days: opts.days, end, universe: opts.universe || null, coins: opts.coins || null, snapshot: opts.snapshot || null, intrabar: opts.intrabar !== false });
  if (cached && cached.key === key && ctx.now() - cached.at < 30 * 60e3) return cached.data;
  const data = await backtest.prepare({ ...opts, end, now: ctx.now() }, ctx.progress);
  cached = { key, at: ctx.now(), data };
  return data;
}

// Walk-forward verdict for one re-tested strategy (pure; tested).
// 'fails' needs a loss that is statistically distinguishable from noise: at least 20 trades per
// phase, a negative mean return and a daily-return t-statistic of WF_FAIL_T or lower (about a
// 2.5% one-sided false-positive rate per test). RV-2: the old limit of t <= -1 (about one standard
// error, a 16% rate) retired sound sandbox books on a single 30-day window.
const WF_FAIL_T = -2;
function walkForwardVerdict({ trades, returnPct, positivePhases, phaseCount, t }) {
  if (trades >= 20 && returnPct < 0 && t != null && t <= WF_FAIL_T) return 'fails';
  return returnPct > 0 && positivePhases >= Math.ceil(phaseCount / 2) ? 'holds' : 'inconclusive';
}

const lite = (r) => { if (!r) return r; const { dailyReturns, ...rest } = r; return rest; };
const settingsCfg = (p) => backtest.simConfig({ ...(p.settings || {}), ...(p.sim || {}) });

// ------------------------------------------------------------------ jobs
const JOBS = {
  // On-demand backtest (Research view). params: { days, profiles, settings, sim, universe, coins, snapshot }
  async backtest(p, ctx) {
    const data = await getDataset({ days: p.days || 90, universe: p.universe, coins: p.coins, snapshot: p.snapshot }, ctx);
    const res = await backtest.run({ ...settingsCfg(p), data, profiles: p.profiles }, ctx.progress);
    return { ...res, summary: summaryLine(res) };
  },

  // Every rule strategy on the latest 30/90/200-day windows, all clock phases.
  async 'rolling-backtest'(p, ctx) {
    const windows = (p.windows || [30, 90, 200]).map(Number).filter((d) => d > 0).sort((a, b) => a - b);
    const data = await getDataset({ days: windows[windows.length - 1], universe: p.universe, coins: p.coins, snapshot: p.snapshot }, ctx);
    const cfg = settingsCfg(p);
    const out = [];
    for (const w of windows) {
      ctx.progress(`Rolling backtest: ${w}-day window`);
      const res = await backtest.run({ ...cfg, data, windowDays: w, profiles: p.profiles || strategy.RULE_PROFILES }, ctx.progress);
      out.push({ windowDays: w, days: res.days, btcHoldPct: res.btcHoldPct, skippedProfiles: res.skippedProfiles, results: res.results });
    }
    const best = out.map((w) => ({ windowDays: w.windowDays, best: w.results[0] ? { profile: w.results[0].profile, returnPct: w.results[0].returnPct, sd: w.results[0].spread.returnPct.sd } : null }));
    return {
      windows: out, manifest: data.manifest, params: cfg, weights: strategy.FIXED_WEIGHTS,
      summary: out.map((w) => `${w.windowDays}d: ${w.results.map((r) => `${r.profile} ${fmtPct(r.returnPct)}±${(r.spread.returnPct.sd || 0).toFixed(1)}`).join(', ')} (BTC ${fmtPct(w.btcHoldPct)})`).join(' | '),
      best,
    };
  },

  // Re-validates active strategies on data after they were validated or promoted.
  // params.strategies: [{ id, name, kind: 'rule'|'evolved'|'model', profile?, genome?, model?, since, lead?, retired? }]
  // A retired strategy is re-tested like any other (retired: true is carried into its verdict) so
  // the scheduler can bring it back when it holds again.
  async 'walk-forward'(p, ctx) {
    const strategies = Array.isArray(p.strategies) ? p.strategies : [];
    if (!strategies.length) return { skipped: true, reason: 'no active strategies to re-validate', summary: 'Nothing to re-validate.' };
    const end = pinnedEnd(ctx.now());
    const oldest = Math.min(...strategies.map((s) => +s.since || end - 30 * DAY));
    const days = Math.min(200, Math.max(30, Math.ceil((end - oldest) / DAY)));
    const data = await getDataset({ days, universe: p.universe, coins: p.coins, snapshot: p.snapshot }, ctx);
    const cfg = settingsCfg(p);
    const verdicts = [];
    for (const s of strategies) {
      const from = Math.max(data.tradeFrom, Math.ceil((+s.since || data.end - 30 * DAY) / HOUR) * HOUR);
      const v = { id: s.id, name: s.name || s.id, kind: s.kind, lead: !!s.lead, retired: !!s.retired, since: s.since, from, to: data.end };
      if (data.end - from < 7 * DAY) { verdicts.push({ ...v, verdict: 'too-early', note: `only ${((data.end - from) / DAY).toFixed(1)} days since validation; needs 7` }); continue; }
      let P = s.profile || s.genome, preds = null;
      if (s.kind === 'model') {
        if (!s.model || !Array.isArray(s.model.w)) { verdicts.push({ ...v, verdict: 'error', note: 'model parameters missing' }); continue; }
        P = 'model';
        preds = new Map();
        for (const r of model.dataset(data, { from: from - HOUR })) { const q = model.predict(s.model, r.x); preds.set(r.coin + '|' + r.t, q == null ? null : 2 * q - 1); }
      }
      if (!P) { verdicts.push({ ...v, verdict: 'error', note: 'no profile or genome' }); continue; }
      ctx.progress(`Walk-forward: re-testing ${v.name} since ${new Date(from).toISOString().slice(0, 10)}`);
      let r;
      // One strategy that cannot be simulated (unknown profile, bad genome) is reported, not fatal to the rest.
      try { r = backtest.runPhases(P, { ...cfg, tradeFrom: from }, data, preds); }
      catch (e) { verdicts.push({ ...v, verdict: 'error', note: String(e.message).slice(0, 200) }); continue; }
      const t = model.tStat(r.dailyReturns);
      let verdict = walkForwardVerdict({ trades: r.trades, returnPct: r.returnPct, positivePhases: r.positivePhases, phaseCount: r.phaseCount, t });
      // H8: coverage gaps can change the result, so an incomplete dataset never retires or confirms anything.
      let note = null;
      if (!data.manifest.complete && verdict !== 'inconclusive') { note = `would read "${verdict}", but the dataset has coverage gaps`; verdict = 'inconclusive'; }
      verdicts.push({ ...v, verdict, note, returnPct: r.returnPct, spread: r.spread.returnPct, trades: r.trades, positivePhases: r.positivePhases, phaseCount: r.phaseCount, dailyT: t, maxDD: r.maxDD, btcHoldPct: backtest.btcHold(data, from) });
      await backtest.idle();
    }
    return { verdicts, manifest: data.manifest, params: cfg, summary: verdicts.map((x) => `${x.name}${x.retired ? ' (retired)' : ''}: ${x.verdict}${x.returnPct != null ? ` (${fmtPct(x.returnPct)})` : ''}`).join('; ') };
  },

  // Walk-forward model training and the full validation battery.
  async 'model-retrain'(p, ctx) {
    const seed = (p.seed >>> 0) || model.newSeed();
    const data = await getDataset({ days: p.days || 200, universe: p.universe, coins: p.coins, snapshot: p.snapshot }, ctx);
    ctx.progress('Building the model dataset on the hourly UTC clock');
    await backtest.idle();
    const rows = model.dataset(data);
    const trainDays = p.trainDays || 75, testDays = p.testDays || 25;
    ctx.progress('Training walk-forward folds');
    const wf = model.walkForward(rows, { trainDays, testDays, minTrain: p.minTrain || 1000 });
    ctx.progress('Validating against the base rate, per-period IC and a block-permutation null');
    await backtest.idle();
    const v = model.validate(rows, { seed, permutations: p.permutations || 200 });
    const cfg = settingsCfg(p);
    const oosCfg = { ...cfg, tradeFrom: wf.oosFrom };
    ctx.progress('Simulating the model out of sample on every clock phase');
    const sims = { model: backtest.runPhases('model', oosCfg, data, wf.preds), composite: backtest.runPhases('composite', oosCfg, data), adaptive: backtest.runPhases('adaptive', oosCfg, data) };
    const g = model.gate(v, sims.model, data.manifest);
    const labelled = rows.filter((r) => r.inU && r.fwd != null);
    const { drop, coverage } = model.droppedFeatures(labelled);
    const fin = model.train(labelled.filter((r) => r.x.every((x, j) => drop.includes(j) || (x != null && Number.isFinite(x)))), { drop });
    const record = {
      ...fin, names: model.NAMES, horizonH: model.HORIZON, trainedAt: now(), trainedThrough: data.end, validated: g.validated, seed,
      featureCoverage: coverage, dropped: drop.map((j) => model.NAMES[j]),
    };
    return {
      model: record, validation: v, gate: g, folds: wf.folds, oosFrom: wf.oosFrom, seed,
      sims: Object.fromEntries(Object.entries(sims).map(([k, r]) => [k, lite(r)])), btcHoldPct: backtest.btcHold(data, wf.oosFrom),
      manifest: data.manifest, params: { ...oosCfg, trainDays, testDays, horizonH: model.HORIZON },
      summary: `Model out of sample: accuracy ${(v.accuracy * 100).toFixed(1)}% vs base rate ${(v.majorityAccuracy * 100).toFixed(1)}%, IC ${fmt(v.ic.mean, 4)} (t ${fmt(v.ic.t, 2)}, permutation p ${fmt(v.null.p, 3)}), simulated ${fmtPct(sims.model.returnPct)} mean of ${sims.model.phaseCount} phases. ${g.validated ? 'Validated.' : 'Not validated.'}`,
    };
  },

  // Seeded evolution with rotating validation and a one-shot holdout.
  // params: { seed, pop, gens, rotation, priorTrials, priorFinalTests, holdout: { consumedTo, holdDays, minDays } }
  async evolution(p, ctx) {
    const seed = (p.seed >>> 0) || model.newSeed();
    const data = await getDataset({ days: p.days || 200, universe: p.universe, coins: p.coins, snapshot: p.snapshot }, ctx);
    const h = p.holdout || {};
    const holdDays = h.holdDays || 30, minDays = h.minDays || 14;
    const consumedTo = Math.max(0, +h.consumedTo || 0);
    // The holdout is the latest holdDays, cut short where an earlier run's holdout ended.
    const natural = Math.floor((data.end - holdDays * DAY) / DAY) * DAY;
    const afterUsed = Math.ceil(consumedTo / DAY) * DAY;
    const hFrom = Math.max(afterUsed, natural);
    const fresh = hFrom >= consumedTo && data.end - hFrom >= minDays * DAY;
    // Why it is not usable: 'used' = an earlier run already tested the rest of the window;
    // 'short' = the requested window itself is shorter than the minimum.
    const reason = fresh ? null : afterUsed > natural ? 'used' : 'short';
    // RV-6: nextAt is when the next unseen window exists. A run that uses this window up (fresh) says
    // when the one after it starts, instead of leaving "Next fresh holdout" blank.
    const holdout = { from: hFrom, to: data.end, fresh, reason, minDays, nextAt: fresh ? Math.ceil(data.end / DAY) * DAY + minDays * DAY : consumedTo ? afterUsed + minDays * DAY : null };
    const cfg = settingsCfg(p);
    const res = await evolve.run({
      data, cfg, seed, pop: p.pop, gens: p.gens, rotation: p.rotation || 0, folds: p.folds || 4, holdout, minHoldoutDays: minDays,
      priorTrials: p.priorTrials || 0, priorFinalTests: p.priorFinalTests || 0, baseline: p.baseline || 'composite',
      reproductionOf: p.reproductionOf || null,
    }, ctx.progress);
    return { ...res, manifest: data.manifest, params: cfg, summary: res.verdict };
  },

  // Headline reactions measured from the headline's own timestamp (MD-11).
  async 'news-study'(p, ctx) { return newsStudy(p, ctx); },
  // Backtests the recorded news, funding, whale and order-book signals.
  async 'recorded-replay'(p, ctx) { return recordedReplay(p, ctx); },
  // Realised outcomes for past memory records.
  async 'memory-outcomes'(p, ctx) { return memoryOutcomes(p, ctx); },
};

const fmt = (x, d) => (x == null || !Number.isFinite(x) ? 'n/a' : x.toFixed(d));
const fmtPct = (x) => (x == null || !Number.isFinite(x) ? 'n/a' : `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`);
function summaryLine(res) {
  return `${res.days}d, ${res.manifest.universe.members} coins: ` + res.results.map((r) => `${r.profile} ${fmtPct(r.returnPct)} (sd ${fmt(r.spread.returnPct.sd, 2)}, ${r.phaseCount} phases)`).join(', ');
}

// ------------------------------------------------------------------ news study
function readJsonl(dir, re) {
  const out = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => re.test(f)).sort(); } catch { return out; }
  for (const f of files) for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* damaged line skipped */ }
  }
  return out;
}

// Price path helper over cached intrabar candles: open of the first bar starting at or after t.
function openAtOrAfter(bars, step, t) {
  let lo = 0, hi = bars.length - 1, k = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (bars[m][0] >= t) { k = m; hi = m - 1; } else lo = m + 1; }
  if (k < 0 || bars[k][0] - t >= step) return null;   // no bar inside the next interval: a gap
  return { t: bars[k][0], px: bars[k][1] };
}

// A headline-coin pair that cannot be measured is retried at most NEWS_MAX_TRIES times,
// then recorded as unmeasurable (with the reason) so it never blocks newer headlines.
const NEWS_MAX_TRIES = 3;

async function newsStudy(p, ctx) {
  // Always the worker's own data folder: job params never choose where files are read or written.
  const dir = path.join(ctx.dir, 'history');
  const measuredFile = path.join(ctx.dir, 'research', 'news-reactions.jsonl');
  const triesFile = path.join(ctx.dir, 'research', 'news-study-tries.json');
  const end = pinnedEnd(ctx.now());
  const done = new Set(readJsonl(path.dirname(measuredFile), /^news-reactions\.jsonl$/).map((m) => m.key));
  const gaps = [];
  let tries = {};
  // REL-3: unparseable attempt counts are moved aside and reported in the job's gaps.
  const tr = readJsonFile(triesFile);
  if (tr.state === 'ok') tries = tr.data || {};
  else if (tr.state !== 'missing') gaps.push({ coin: null, tf: 'state', message: `attempt counts unreadable (${tr.error})${tr.quarantined ? '; moved to ' + path.basename(tr.quarantined) : ''}; counting from zero` });
  const H4 = 4 * HOUR;
  const heads = readJsonl(dir, /^news-.*\.jsonl$/).map((n) => ({
    id: String(n.id || ''), t: +(n.t ?? n.ts), src: String(n.src || n.source || '').slice(0, 60), cat: String(n.cat || '').slice(0, 40), by: String(n.by || '').slice(0, 20),
    s: Number.isFinite(+(n.s ?? n.sentiment)) ? +(n.s ?? n.sentiment) : null, i: Number.isFinite(+(n.i ?? n.impact)) ? +(n.i ?? n.impact) : null,
    coins: (Array.isArray(n.coins) ? n.coins : Array.isArray(n.assets) ? n.assets : []).map(String).slice(0, 6),
  })).filter((n) => n.id && Number.isFinite(n.t) && n.coins.length && n.t + H4 + HOUR <= end && n.t >= end - 50 * DAY);
  const todo = [];
  for (const n of heads) for (const c of n.coins) { const key = `${n.id}|${c}`; if (!done.has(key)) todo.push({ ...n, coin: c, key }); }
  // Fewest attempts first (never-tried pairs lead), oldest first within that: a backlog of
  // pairs that keep failing can never hold back newer headlines, even when the perp list
  // is unavailable.
  const triedN = (x) => (tries[x.key] && tries[x.key].n) || 0;
  todo.sort((a, b) => triedN(a) - triedN(b) || a.t - b.t || (a.key < b.key ? -1 : 1));
  const terminal = [];   // pairs given up on in this run: { key, reason }
  // Tags Hyperliquid does not list (USDT, stocks, ...) can never be priced: no API calls for them.
  let listed = null;
  if (todo.length) {
    try { listed = new Set((await backtest.loadMeta()).map((m) => m.coin)); }
    catch (e) { gaps.push({ coin: null, tf: 'meta', message: e.message }); }
  }
  const pending = [];
  for (const x of todo) {
    if (listed && !listed.has(x.coin)) terminal.push({ x, reason: 'not a Hyperliquid perp' });
    else pending.push(x);
  }
  const batch = pending.slice(0, p.maxPerRun || 600);
  const coins = [...new Set([...batch.map((x) => x.coin), 'BTC'])];
  const paths = {};
  const loadErr = {};
  for (const c of coins) {
    const minT = Math.min(...batch.filter((x) => x.coin === c || c === 'BTC').map((x) => x.t), end);
    paths[c] = {};
    for (const tf of ['5m', '15m']) {
      try { paths[c][tf] = (await backtest.loadCandles(c, tf, Math.max(minT - HOUR, end - (tf === '5m' ? 17 : 51) * DAY), end)).bars; }
      catch (e) { gaps.push({ coin: c, tf, message: e.message, status: e.status || null }); paths[c][tf] = []; (loadErr[c] || (loadErr[c] = [])).push(e); }
    }
  }
  // When even BTC could not be loaded the venue or the network is down: nothing is
  // counted against the pairs. A load error without an HTTP status (timeout, DNS) is not
  // counted either; an HTTP error answer from the server is.
  const outage = (loadErr.BTC || []).length === 2;
  const measured = [];
  for (const x of batch) {
    let m = null;
    for (const tf of ['5m', '15m']) {
      const step = backtest.TF[tf];
      const bars = paths[x.coin] && paths[x.coin][tf], btc = paths.BTC && paths.BTC[tf];
      if (!bars || !bars.length) continue;
      const a = openAtOrAfter(bars, step, x.t);
      if (!a) continue;
      const r = {};
      let ok = true;
      for (const [k, h] of [['15m', 15 * 60e3], ['1h', HOUR], ['4h', H4]]) {
        const b = openAtOrAfter(bars, step, a.t + h);
        if (!b) { ok = false; break; }
        r[k] = (b.px / a.px - 1) * 100;
        if (x.coin !== 'BTC') {
          const ba = openAtOrAfter(btc || [], step, a.t), bb = openAtOrAfter(btc || [], step, a.t + h);
          r['abn' + k] = ba && bb ? r[k] - (bb.px / ba.px - 1) * 100 : null;
        } else r['abn' + k] = r[k];
      }
      if (ok) { m = { key: x.key, id: x.id, t: x.t, coin: x.coin, src: x.src, cat: x.cat, by: x.by, s: x.s, i: x.i, tf, lagMs: a.t - x.t, ...r }; break; }
    }
    if (m) { measured.push(m); delete tries[x.key]; continue; }
    if (outage) continue;
    const errs = loadErr[x.coin] || [];
    if (errs.length === 2 && errs.some((e) => !e.status)) continue;   // network trouble for this coin: not the pair's fault
    const reason = errs.length === 2 ? `candles unavailable: ${String(errs[0].message).slice(0, 120)}` : 'no 5m/15m bars at the headline time and +15m/+1h/+4h';
    const n = (tries[x.key] && tries[x.key].n || 0) + 1;
    tries[x.key] = { n, reason, last: end };
    if (n >= NEWS_MAX_TRIES) terminal.push({ x, reason: `${reason} (${n} attempts)` });
  }
  const lines = [
    ...measured,
    ...terminal.map(({ x, reason }) => ({ key: x.key, id: x.id, t: x.t, coin: x.coin, src: x.src, unmeasurable: true, reason })),
  ];
  if (lines.length) {
    fs.mkdirSync(path.dirname(measuredFile), { recursive: true });
    fs.appendFileSync(measuredFile, lines.map((m) => JSON.stringify(m)).join('\n') + '\n');
  }
  // Attempt counts: given-up pairs and pairs older than the study window are dropped.
  for (const { x } of terminal) delete tries[x.key];
  const live = new Set(todo.map((x) => x.key));
  for (const k of Object.keys(tries)) if (!live.has(k)) delete tries[k];
  try {
    fs.mkdirSync(path.dirname(triesFile), { recursive: true });
    fs.writeFileSync(`${triesFile}.tmp`, JSON.stringify(tries));
    fs.renameSync(`${triesFile}.tmp`, triesFile);
  } catch (e) { gaps.push({ coin: null, tf: 'state', message: `attempt counts not saved: ${e.message}` }); }
  // Aggregate over everything measured so far: sentiment-signed abnormal returns.
  const all = readJsonl(path.dirname(measuredFile), /^news-reactions\.jsonl$/).filter((m) => !m.unmeasurable);
  const signed = all.filter((m) => m.s != null && Math.abs(m.s) >= 0.1);
  const stat = (arr, k) => {
    const v = arr.map((m) => (m['abn' + k] == null ? null : m['abn' + k] * Math.sign(m.s))).filter((x) => x != null && Number.isFinite(x));
    return { n: v.length, mean: v.length ? model.mean(v) : null, t: model.tStat(v), hitRate: v.length ? v.filter((x) => x > 0).length / v.length : null };
  };
  const horizons = Object.fromEntries(['15m', '1h', '4h'].map((k) => [k, stat(signed, k)]));
  const bySource = {};
  for (const m of signed) (bySource[m.src || 'unknown'] || (bySource[m.src || 'unknown'] = [])).push(m);
  const sources = Object.entries(bySource).map(([src, arr]) => ({ src, ...stat(arr, '1h') })).filter((x) => x.n >= 10).sort((a, b) => b.n - a.n).slice(0, 12);
  const h1 = horizons['1h'];
  const failedNow = outage ? 0 : batch.length - measured.length;
  const givenUp = terminal.length;
  return {
    headlines: heads.length, measuredNow: measured.length, unmeasurable: failedNow, givenUp, pending: pending.length - batch.length, totalMeasured: all.length, signedSample: signed.length,
    outage: outage || undefined, horizons, sources, gaps,
    method: `Price at the open of the first 5m (else 15m) bar starting at or after the headline time; returns to +15m/+1h/+4h; abnormal = coin minus BTC; signed by the recorded sentiment (|s| >= 0.1). A pair that cannot be priced is retried up to ${NEWS_MAX_TRIES} times, then recorded as unmeasurable with its reason; tags Hyperliquid does not list are recorded at once.`,
    summary: (outage ? 'News study: Hyperliquid candles could not be loaded (BTC included); nothing was counted against the headlines. ' : '')
      + (h1.n ? `News reactions: ${h1.n} sentiment-signed headline-coin pairs, mean abnormal 1h move ${fmt(h1.mean, 3)}% in the sentiment's direction (t ${fmt(h1.t, 2)}, hit rate ${fmt(h1.hitRate * 100, 1)}%).` : `News reactions: ${measured.length} newly measured; not enough sentiment-signed pairs yet.`)
      + (givenUp ? ` ${givenUp} pair(s) recorded as unmeasurable.` : ''),
  };
}

// ------------------------------------------------------------------ recorded replay
async function recordedReplay(p, ctx) {
  const snaps = backtest.recordedSnapshots();
  const hours = snaps.length;
  if (hours < (p.minHours || 168)) return { skipped: true, reason: `recorder has ${hours} hours; needs ${p.minHours || 168}`, hours, summary: `Recorded replay waits for 7 days of recorder data (${hours} hours so far).` };
  const seed = (p.seed >>> 0) || model.newSeed();
  const byT = new Map(snaps.map((s) => [Math.floor(s.t / HOUR) * HOUR, s.c]));
  const horizon = 4;
  // Recorder columns: [px, fundingApr, oiM, news, whale, imbalance, score, regime]. Older recorders
  // wrote 0 for unknown news/whale/imbalance (MD-4), so an exact 0 counts as missing for those.
  const SIG = { funding: { i: 1, sign: -1, zeroIsMissing: false }, news: { i: 3, sign: 1, zeroIsMissing: true }, whale: { i: 4, sign: 1, zeroIsMissing: true }, imbalance: { i: 5, sign: 1, zeroIsMissing: true }, composite: { i: 6, sign: 1, zeroIsMissing: false } };
  const grid = [...byT.keys()].filter((t) => (t / HOUR) % horizon === 0 && byT.has(t + horizon * HOUR)).sort((a, b) => a - b);
  const R = model.rng(seed);
  const out = {};
  for (const [name, sg] of Object.entries(SIG)) {
    const per = [];
    const pairsAt = (t, tPred) => {
      const now0 = byT.get(t), later = byT.get(t + horizon * HOUR), src = byT.get(tPred);
      const xs = [], ys = [];
      if (!now0 || !later || !src) return null;
      for (const [coin, v] of Object.entries(now0)) {
        const w = src[coin], l = later[coin];
        if (!Array.isArray(v) || !Array.isArray(l) || !Array.isArray(w) || !(v[0] > 0) || !(l[0] > 0)) continue;
        const x = w[sg.i] == null || w[sg.i] === "" ? NaN : +w[sg.i];   // null = unknown, never 0 (MD-4)
        if (!Number.isFinite(x) || (sg.zeroIsMissing && x === 0)) continue;
        xs.push(sg.sign * x); ys.push(l[0] / v[0] - 1);
      }
      return xs.length >= 5 ? model.spearman(xs, ys) : null;
    };
    for (const t of grid) { const ic = pairsAt(t, t); if (ic != null) per.push({ t, ic }); }
    const ics = per.map((x) => x.ic);
    const icMean = ics.length ? model.mean(ics) : null;
    // Block-permutation null over 24h blocks of the grid.
    const blocks = [];
    for (const t of per.map((x) => x.t)) { const k = Math.floor(t / DAY); if (!blocks.length || blocks[blocks.length - 1].k !== k) blocks.push({ k, ts: [] }); blocks[blocks.length - 1].ts.push(t); }
    const nulls = [];
    for (let i = 0; i < (p.permutations || 200) && blocks.length > 2; i++) {
      const perm = blocks.map((_, j) => j);
      for (let j = perm.length - 1; j > 0; j--) { const k = R.int(j + 1); [perm[j], perm[k]] = [perm[k], perm[j]]; }
      const v = [];
      blocks.forEach((b, j) => { const s = blocks[perm[j]]; b.ts.forEach((t, q) => { const ic = pairsAt(t, s.ts[q % s.ts.length]); if (ic != null) v.push(ic); }); });
      if (v.length) nulls.push(model.mean(v));
    }
    const pv = nulls.length && icMean != null ? (1 + nulls.filter((x) => x >= icMean).length) / (nulls.length + 1) : null;
    out[name] = { periods: ics.length, icMean, icT: model.tStat(ics), permP: pv, pBonferroni: pv == null ? null : Math.min(1, pv * Object.keys(SIG).length) };
  }
  const sig = Object.entries(out).filter(([, v]) => v.pBonferroni != null && v.pBonferroni < 0.05 && v.icMean > 0 && v.periods >= 100).map(([k]) => k);
  return {
    hours, from: snaps[0].t, to: snaps[snaps.length - 1].t, horizonH: horizon, seed, signals: out, significant: sig,
    method: 'Cross-sectional Spearman IC between each recorded signal and the next 4h move of the recorded price, on a non-overlapping 4h grid; block-permutation null (24h blocks); Bonferroni across 5 signals. Recorded prices are mids at record time, not bar closes.',
    summary: `Recorded replay over ${hours}h: ` + Object.entries(out).map(([k, v]) => `${k} IC ${fmt(v.icMean, 3)} (p ${fmt(v.pBonferroni, 3)})`).join(', ') + (sig.length ? `. Significant: ${sig.join(', ')}.` : '. Nothing significant after correction.'),
  };
}

// ------------------------------------------------------------------ memory outcomes
// params.records: [{ id, asset, t, dir? }]. Prices are closes of bars that had
// closed by the record time and by each horizon (Hyperliquid 1h candles).
async function memoryOutcomes(p, ctx) {
  const recs = (Array.isArray(p.records) ? p.records : []).filter((r) => r && r.id && r.asset && Number.isFinite(+r.t)).slice(0, 500);
  const end = pinnedEnd(ctx.now());
  const horizons = [['1h', HOUR], ['4h', 4 * HOUR], ['24h', 24 * HOUR]];
  const byAsset = {};
  for (const r of recs) (byAsset[r.asset] || (byAsset[r.asset] = [])).push(r);
  const outcomes = [], failed = [];
  for (const [asset, list] of Object.entries(byAsset)) {
    let bars = [];
    try {
      const minT = Math.min(...list.map((r) => +r.t));
      bars = (await backtest.loadCandles(asset, '1h', Math.floor(minT / HOUR) * HOUR - 2 * HOUR, end)).bars;
    } catch (e) { for (const r of list) failed.push({ id: r.id, reason: `price history unavailable: ${e.message}` }); continue; }
    const closeBy = (t) => { // close of the last bar that closed at or before t
      let k = -1, lo = 0, hi = bars.length - 1;
      while (lo <= hi) { const m = (lo + hi) >> 1; if (bars[m][0] + HOUR <= t) { k = m; lo = m + 1; } else hi = m - 1; }
      return k >= 0 && t - (bars[k][0] + HOUR) < 2 * HOUR ? { t: bars[k][0] + HOUR, px: bars[k][4] } : null;
    };
    for (const r of list) {
      const t0 = +r.t;
      if (t0 + 24 * HOUR > end) continue;          // not all horizons have elapsed yet
      const a = closeBy(t0);
      if (!a) { failed.push({ id: r.id, reason: 'no closed bar near the record time' }); continue; }
      // Flat keys: Memory.setOutcome keeps only scalar fields.
      const dir = r.dir === 'long' || r.dir === 'up' || r.dir === 'buy' ? 1 : r.dir === 'short' || r.dir === 'down' || r.dir === 'sell' ? -1 : 0;
      const o = { t: now(), src: 'Hyperliquid 1h candles (closed bars)', asset, px0: a.px, px0At: a.t, observed: true };
      if (dir) o.dir = dir > 0 ? 'long' : 'short';
      for (const [k, h] of horizons) {
        const b = closeBy(t0 + h);
        const v = b ? +((b.px / a.px - 1) * 100).toFixed(4) : null;
        o[`ret${k}Pct`] = v;
        if (dir) o[`hit${k}`] = v == null ? null : v * dir > 0;
      }
      o.summary = `${asset} ${['1h', '4h', '24h'].map((k) => `${k} ${o[`ret${k}Pct`] == null ? 'n/a' : `${o[`ret${k}Pct`] >= 0 ? '+' : ''}${o[`ret${k}Pct`].toFixed(2)}%`}`).join(', ')} after the record${dir ? ` (${o.dir} call)` : ''}`;
      outcomes.push({ id: r.id, outcome: o });
    }
  }
  return { outcomes, failed, summary: `Attached outcomes to ${outcomes.length} memory record(s)${failed.length ? `, ${failed.length} without price history` : ''}.` };
}

// ------------------------------------------------------------------ entry points
async function runJob(kind, params = {}, ctx = {}) {
  const job = JOBS[kind];
  if (!job) throw Object.assign(new Error(`unknown research job ${kind}`), { code: 'UNKNOWN_JOB' });
  // The data folder comes from the worker (workerData) or the direct caller, never from job params.
  const c = { now, progress: () => {}, ...ctx };
  if (c.dir) backtest.setDir(c.dir);
  const t0 = Date.now();
  const result = await job(params, c);
  return { ...result, fingerprint: fingerprint(result), kind, ms: Date.now() - t0, http: http.stats() };
}

// Content fingerprint of a result, without run-time fields (timestamps, timings, HTTP
// counters, wording that says whether this run is a reproduction). Two runs on the same
// dataset snapshot, seed and settings must have the same fingerprint (REPRO-1).
const VOLATILE = new Set(['ran', 'ms', 'http', 'job', 'kind', 'summary', 'verdict', 'promoted', 'reproductionOf', 'reproduced', 'fingerprint']);
function fingerprint(result) {
  const top = {};
  for (const [k, v] of Object.entries(result || {})) if (!VOLATILE.has(k)) top[k] = v;
  if (top.model && typeof top.model === 'object') top.model = { ...top.model, trainedAt: undefined };
  return crypto.createHash('sha256').update(JSON.stringify(top)).digest('hex').slice(0, 32);
}

function wire() {
  const wd = workerData || {};
  if (wd.dir) backtest.setDir(wd.dir);
  clockOffsetMs = +wd.clockOffsetMs || 0;
  // The engine shares Hyperliquid's per-IP budget; research takes only part of it.
  if (wd.hlPerMin) http.configureHost('api.hyperliquid.xyz', { perMin: wd.hlPerMin, conc: 2 });
  backtest.setLogger((level, msg) => parentPort.postMessage({ type: 'log', level, msg }));
  let last = 0;
  parentPort.on('message', async (m) => {
    if (!m || typeof m !== 'object') return;
    if (m.type === 'clock') { clockOffsetMs = +m.offsetMs || 0; return; }
    if (m.type !== 'run') return;
    const progress = (msg) => { const t = Date.now(); if (t - last < 400) return; last = t; parentPort.postMessage({ type: 'progress', id: m.id, msg: String(msg).slice(0, 240) }); };
    try {
      const result = await runJob(m.kind, m.params || {}, { dir: wd.dir, progress });
      parentPort.postMessage({ type: 'done', id: m.id, result });
    } catch (e) {
      parentPort.postMessage({ type: 'error', id: m.id, error: { message: String(e && e.message || e), code: e && e.code || null, status: e && e.status || null, stack: String(e && e.stack || '').slice(0, 2000) } });
    }
  });
  parentPort.postMessage({ type: 'ready' });
}

if (!isMainThread && parentPort && workerData && workerData.axonResearch) wire();

module.exports = { runJob, JOBS, pinnedEnd, walkForwardVerdict, WF_FAIL_T, setClockOffset: (ms) => { clockOffsetMs = +ms || 0; } };

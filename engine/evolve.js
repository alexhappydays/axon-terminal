// Strategy tournament with the safeguards the audit asked for (EVO-1, REPRO-1):
// - Seeded RNG: the seed is stored, so the same seed on the same dataset (manifest
//   hash) reproduces the run exactly.
// - Rotating validation: the search period is cut into UTC-day folds; each run
//   trains on all folds but one (purged around it) and picks the champion on the
//   held-out fold, which rotates from run to run.
// - One-shot final test: the caller passes a holdout window that no earlier run
//   has tested (the scheduler keeps that ledger). If no fresh window exists, the
//   run says so and cannot promote anything.
// - Multiple-testing correction: the champion's training Sharpe is deflated for
//   every candidate tried in this and earlier runs, and the final-test p-value is
//   Bonferroni-corrected for every final test ever run.
// - Every evaluation uses all phases of the decision clock (mean of phases).
const { runPhases, idle, HOUR, DAY } = require('./backtest');
const { rng, newSeed, mean, sd, psr, deflatedSharpe } = require('./model');

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const BOUNDS = { thr: [0.2, 0.8], stopMult: [3, 9], tpMult: [1.5, 4], cooldownH: [4, 36], maxHoldH: [24, 168] };

function randomGenome(R, { news = false } = {}) {
  return {
    name: 'Evolved champion', kind: 'adaptive', gate: true,
    trend: { mom: R.range(0.3, 1), news: news ? R.range(0, 0.3) : 0, fund: R.range(-0.2, 0.3), rsi: R.range(-0.2, 0.2) },
    chop: { mom: R.range(-0.5, 0.3), news: news ? R.range(0, 0.3) : 0, fund: R.range(0, 0.4), rsi: R.range(0, 0.6) },
    thr: R.range(0.3, 0.7), stopMult: R.range(4, 8), minStop: 2.5, tpMult: R.range(1.8, 3.5), cooldownH: Math.round(R.range(6, 24)), maxHoldH: Math.round(R.range(36, 120)),
  };
}

function mutate(g, R, { news = false } = {}) {
  const c = JSON.parse(JSON.stringify(g));
  for (const set of ['trend', 'chop']) for (const k of Object.keys(c[set])) {
    if (k === 'news' && !news) { c[set][k] = 0; continue; }
    if (R() < 0.4) c[set][k] = clamp(c[set][k] + R.range(-0.2, 0.2), -1, 1);
  }
  for (const [k, [lo, hi]] of Object.entries(BOUNDS)) if (R() < 0.35) c[k] = clamp(c[k] * R.range(0.8, 1.25), lo, hi);
  c.cooldownH = Math.round(c.cooldownH); c.maxHoldH = Math.round(c.maxHoldH);
  return c;
}

function cross(a, b, R) {
  const c = JSON.parse(JSON.stringify(a));
  if (R() < 0.5) c.chop = { ...b.chop };
  for (const k of Object.keys(BOUNDS)) if (R() < 0.5) c[k] = b[k];
  return c;
}

const round = (g) => JSON.parse(JSON.stringify(g, (k, v) => (typeof v === 'number' ? +v.toFixed(6) : v)));

// Return matters, drawdown is punished, and a strategy needs enough trades to mean anything.
const fitness = (r, minTrades) => (r.trades < minTrades ? -999 : r.returnPct - 0.6 * r.maxDD);
const sharpeOf = (dr) => { const s = sd(dr); return dr.length > 2 && s > 0 ? mean(dr) / s : 0; };

// Splits [from, to) into n UTC-day-aligned folds.
function foldsOf(from, to, n) {
  const days = Math.floor((to - from) / DAY);
  const per = Math.max(1, Math.floor(days / n));
  const out = [];
  for (let i = 0; i < n; i++) out.push({ from: from + i * per * DAY, to: i === n - 1 ? to : from + (i + 1) * per * DAY });
  return out;
}

async function run(opts, onProgress = () => {}) {
  const { data, cfg, baseline = 'composite' } = opts;
  const seed = (opts.seed >>> 0) || newSeed();
  const R = rng(seed);
  const pop = opts.pop || 14, gens = opts.gens || 5, nFolds = opts.folds || 4;
  const rotation = ((opts.rotation || 0) % nFolds + nFolds) % nFolds;
  const purgeH = opts.purgeH != null ? opts.purgeH : 96;
  const minTrades = opts.minTrades || 25;
  const news = !!data.newsUsed;
  const holdout = opts.holdout || null;
  const searchTo = Math.floor(((holdout ? holdout.from : data.end) - purgeH * HOUR) / HOUR) * HOUR;
  if (searchTo - data.tradeFrom < nFolds * 7 * DAY) throw new Error(`Search period too short for ${nFolds} folds (${((searchTo - data.tradeFrom) / DAY).toFixed(1)} days)`);
  const folds = foldsOf(data.tradeFrom, searchTo, nFolds);
  const val = folds[rotation];
  // Training segments: the folds before and after the validation fold, purged around it.
  const segs = [];
  if (rotation > 0) segs.push({ from: folds[0].from, to: val.from - purgeH * HOUR });
  if (rotation < nFolds - 1) segs.push({ from: val.to + purgeH * HOUR, to: searchTo });
  const segCfg = (s) => ({ ...cfg, tradeFrom: s.from, tradeTo: s.to - HOUR });

  const cache = new Map();
  const trialSharpes = [];
  let trials = 0;
  const evalTrain = async (genome) => {
    const key = JSON.stringify(round(genome));
    if (cache.has(key)) return cache.get(key);
    const parts = [];
    for (const s of segs) { parts.push(runPhases(genome, segCfg(s), data)); await idle(); }
    const span = parts.reduce((a, p) => a + p.days, 0);
    const res = {
      returnPct: parts.reduce((a, p) => a + p.returnPct * p.days, 0) / span, maxDD: Math.max(...parts.map((p) => p.maxDD)),
      trades: parts.reduce((a, p) => a + p.trades, 0), days: span, dailyReturns: parts.flatMap((p) => p.dailyReturns),
      segments: parts.map((p) => ({ from: p.from, to: p.to, returnPct: p.returnPct, trades: p.trades, maxDD: p.maxDD, spread: p.spread.returnPct })),
    };
    res.fit = fitness(res, minTrades);
    res.sharpe = sharpeOf(res.dailyReturns);
    trials++;
    trialSharpes.push(res.sharpe);
    cache.set(key, res);
    return res;
  };

  let people = Array.from({ length: pop }, () => randomGenome(R, { news }));
  let ranked = [];
  const history = [];
  for (let g = 0; g < gens; g++) {
    ranked = [];
    for (const genome of people) ranked.push({ genome, train: await evalTrain(genome) });
    ranked.sort((a, b) => b.train.fit - a.train.fit);
    history.push({ gen: g + 1, bestFit: ranked[0].train.fit, bestReturnPct: Math.max(...ranked.map((x) => x.train.returnPct)), medianReturnPct: ranked[Math.floor(ranked.length / 2)].train.returnPct });
    onProgress(`Evolution: generation ${g + 1} of ${gens}, ${trials} candidates tried, best training fitness ${ranked[0].train.fit.toFixed(1)}`);
    const elite = ranked.slice(0, Math.max(3, Math.floor(pop / 4))).map((x) => x.genome);
    people = [...elite];
    while (people.length < pop) {
      const a = elite[R.int(elite.length)], b = elite[R.int(elite.length)];
      people.push(R() < 0.15 ? randomGenome(R, { news }) : mutate(cross(a, b, R), R, { news }));
    }
  }
  // Champion: the best of the top five (by training fitness) on the rotating validation fold.
  const finalists = [];
  const seen = new Set();
  for (const x of ranked) {
    const k = JSON.stringify(round(x.genome));
    if (seen.has(k)) continue;
    seen.add(k);
    finalists.push(x);
    if (finalists.length === 5) break;
  }
  for (const f of finalists) { f.val = runPhases(f.genome, { ...cfg, tradeFrom: val.from, tradeTo: val.to - HOUR }, data); f.valFit = fitness(f.val, Math.ceil(minTrades / 2)); await idle(); }
  finalists.sort((a, b) => b.valFit - a.valFit);
  const champ = finalists[0];
  const totalTrials = (opts.priorTrials || 0) + trials + finalists.length;
  const srVar = trialSharpes.length > 1 ? sd(trialSharpes) ** 2 : 0;
  const ds = deflatedSharpe(champ.train.dailyReturns, { trials: totalTrials, srVar });
  const strip = (r) => r && { returnPct: r.returnPct, trades: r.trades, winRate: r.winRate ?? null, profitFactor: r.profitFactor ?? null, maxDD: r.maxDD, sharpe: r.sharpe ?? null, spread: r.spread ? r.spread.returnPct : undefined, positivePhases: r.positivePhases, phaseCount: r.phaseCount, curve: r.curve };

  // One-shot final test on the fresh holdout window, if there is one.
  let test = null, baseTest = null, testP = null, alpha = null;
  const finalTests = (opts.priorFinalTests || 0) + 1;
  const minHoldDays = opts.minHoldoutDays || 14;
  const holdoutUsable = holdout && holdout.fresh && (holdout.to - holdout.from) >= minHoldDays * DAY;
  if (holdoutUsable) {
    const hc = { ...cfg, tradeFrom: holdout.from, tradeTo: Math.min(holdout.to, data.end) - HOUR };
    test = runPhases(champ.genome, hc, data);
    baseTest = runPhases(baseline, hc, data);
    const ps = psr(test.dailyReturns, 0);
    testP = ps == null ? null : 1 - ps;
    alpha = 0.05 / finalTests;
  }
  // Why the holdout is unusable. 'used': the data after the last tested window is too short
  // (or the caller said it was already tested); 'short': the window asked for is shorter
  // than the minimum, nothing to do with earlier runs.
  // RV-6: never negative. After an earlier run tested up to the end of the data, the window's start
  // (the next UTC day) lies past its end; that is "no days left", not "-0.2 days".
  const holdLen = holdout ? Math.max(0, (holdout.to - holdout.from) / DAY) : 0;
  const holdLeft = holdLen > 0 ? `only ${holdLen.toFixed(1)} days follow` : 'no days follow';
  const holdReason = !holdout || holdoutUsable ? null
    : holdout.fresh ? 'short'
      : holdout.reason === 'short' ? 'short' : 'used';
  const checks = [
    { name: 'dataset complete', pass: !!(data.manifest && data.manifest.complete), value: data.manifest && data.manifest.complete, limit: 'true' },
    { name: 'fresh holdout window', pass: !!holdoutUsable, value: holdout ? (holdReason === 'used' && !(holdLen > 0) ? 'none left, all already tested' : `${holdLen.toFixed(1)} days, ${holdReason === 'used' ? 'rest already tested' : 'unseen'}`) : 'none', limit: `unseen, >= ${minHoldDays} days` },
    { name: 'holdout return (mean of phases)', pass: !!test && test.returnPct > 0, value: test ? test.returnPct : null, limit: '> 0' },
    { name: 'holdout phases profitable', pass: !!test && test.positivePhases >= Math.ceil(test.phaseCount * 0.75), value: test ? `${test.positivePhases}/${test.phaseCount}` : null, limit: '>= 75%' },
    { name: 'beats baseline on holdout', pass: !!test && test.returnPct > baseTest.returnPct, value: test ? test.returnPct - baseTest.returnPct : null, limit: '> 0' },
    { name: 'holdout trades per phase', pass: !!test && test.trades >= 30, value: test ? test.trades : null, limit: '>= 30' },
    { name: 'holdout Sharpe significant (Bonferroni)', pass: testP != null && testP < alpha, value: testP, limit: alpha != null ? `< ${alpha.toPrecision(2)} (0.05 / ${finalTests} final tests)` : 'n/a' },
    { name: 'deflated Sharpe of the training fit', pass: ds.dsr != null && ds.dsr >= 0.95, value: ds.dsr, limit: `>= 0.95 (${totalTrials} candidates tried in total)` },
  ];
  const passed = checks.every((c) => c.pass);
  // A reproduction re-tests a holdout its original run already consumed: it can never promote.
  const reproduction = opts.reproductionOf ? String(opts.reproductionOf) : null;
  const promoted = passed && !reproduction;
  const fmt = (x) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`;
  const nextAt = holdout && holdout.nextAt ? ` The next one is available from ${new Date(holdout.nextAt).toISOString().slice(0, 10)}.` : '';
  let verdict;
  if (!holdoutUsable) verdict = holdReason === 'used'
    ? `No unseen data was available for a final test: ${holdLeft} the window an earlier run already tested (needs ${minHoldDays}), so nothing can be promoted from this run.${nextAt}`
    : `No fresh holdout window of at least ${minHoldDays} days was available${holdout ? ` (the window was ${holdLen.toFixed(1)} days)` : ''}, so nothing can be promoted from this run.${holdReason === 'short' ? '' : nextAt}`;
  else if (reproduction) verdict = `Reproduction of ${reproduction} on its stored dataset, seed and holdout (already used by that run, so nothing is promoted). Champion on that holdout: ${fmt(test.returnPct)} (mean of ${test.phaseCount} phases; baseline ${fmt(baseTest.returnPct)}); the original run ${passed ? 'passed' : 'failed'} its checks.`;
  else if (promoted) verdict = `On a window no earlier run had tested, the champion returned ${fmt(test.returnPct)} (mean of ${test.phaseCount} clock phases, ${test.trades.toFixed(0)} trades per phase) against ${fmt(baseTest.returnPct)} for the baseline, and passed the significance and multiple-testing checks. It may trade its own sandbox paper account; the lead desk changes only with your approval.`;
  else {
    const failed = checks.filter((c) => !c.pass).map((c) => c.name);
    verdict = `Not promoted. On the unseen window the champion returned ${fmt(test.returnPct)} (mean of ${test.phaseCount} phases; baseline ${fmt(baseTest.returnPct)}). Failed: ${failed.join('; ')}.`;
  }
  return {
    ran: Date.now(), seed, pop, gens, trials, finalists: finalists.length, cumulativeTrials: totalTrials, finalTests: holdoutUsable ? finalTests : finalTests - 1,
    folds: folds.map((f, i) => ({ ...f, role: i === rotation ? 'validation' : 'train' })), rotation, purgeH,
    trainSegments: segs, validation: val, holdout: holdout ? { ...holdout, used: !!holdoutUsable } : null,
    newsWeights: news ? 'searched' : 'fixed at 0 (no recorded news history for this window)',
    history, genome: round(champ.genome), promoted, passedChecks: passed, reproductionOf: reproduction, checks, verdict,
    train: { ...strip(champ.train), segments: champ.train.segments, fitness: champ.train.fit },
    validationResult: strip(champ.val), test: strip(test), baseTest: strip(baseTest),
    deflated: { sr0: ds.sr0, dsr: ds.dsr, trials: totalTrials, srVar }, testP, alpha,
    dataset: data.manifest ? { hash: data.manifest.hash, snapshot: data.manifest.snapshot, complete: data.manifest.complete } : null,
  };
}

module.exports = { run, randomGenome, mutate, cross, fitness, foldsOf, BOUNDS };

'use strict';
// Runs the long-history study from the command line:
//   node --max-old-space-size=8000 scripts/long-history.js <cache-dir> [out.json] [--sim]
const fs = require('fs');
const path = require('path');
const H = require('../engine/history');
const backtest = require('../engine/backtest');

(async () => {
  const dir = process.argv[2];
  if (!dir) { console.error('usage: long-history.js <cache-dir> [out.json] [--sim]'); process.exit(2); }
  const outFile = process.argv[3] && !process.argv[3].startsWith('--') ? process.argv[3] : path.join(dir, 'long-history.json');
  const t0 = Date.now();
  const say = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`);
  let lastCoin = '';
  const hist = await H.loadHistory({ dir, onProgress: (m) => { const c = m.split(' ')[0]; if (c !== lastCoin) { lastCoin = c; say(`downloading ${c}`); } } });
  for (const [c, rows] of Object.entries(hist.coins)) say(`${c}: ${rows.length} hourly bars from ${new Date(rows[0][0]).toISOString().slice(0, 10)}${hist.missing[c] ? ` (missing months: ${hist.missing[c].join(', ')})` : ''}`);
  const flow = H.flowStudy(hist);
  say('buy/sell and liquidity study done');
  const { data, preds, result } = H.study(hist, { onProgress: say });
  result.flow = flow;
  if (process.argv.includes('--sim')) {
    say('simulating trades after the cutoff');
    const cfg = backtest.simConfig({});
    const sim = backtest.runPhases('model', cfg, data, preds);
    result.simulation = { returnPct: sim.returnPct, positivePhases: sim.positivePhases, phaseCount: sim.phaseCount, trades: sim.trades, maxDD: sim.maxDD, winRate: sim.winRate, profitFactor: sim.profitFactor, fees: sim.fees, startEquity: cfg.startEquity, phases: sim.phases.map((p) => p.returnPct), note: 'Hourly bars only, no funding, spot prices standing in for perpetuals.' };
    say(`simulation: ${JSON.stringify(result.simulation)}`);
    // The verdict needs both: a statistical signal AND money made after costs on every clock phase.
    result.statsPass = result.passes;
    result.passes = result.statsPass && sim.returnPct > 0 && sim.positivePhases === sim.phaseCount;
  }
  result.ranAt = Date.now();
  fs.writeFileSync(outFile, JSON.stringify(result, null, 1));
  const v = result.validation;
  console.log(JSON.stringify({ trainRows: result.trainRows, testRows: result.testRows, weights: result.model.w.map((x) => +x.toFixed(3)), dropped: result.model.dropped, inSample: result.inSample,
    accuracy: v.accuracy, baseRate: v.majorityAccuracy, edge: v.accuracyEdge, ic: v.ic.mean, icT: v.ic.t, p: v.null.p, passes: result.passes, years: result.years, flow }, null, 1));
})().catch((e) => { console.error(e); process.exit(1); });

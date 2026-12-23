#!/usr/bin/env node
'use strict';
// Overnight Nasdaq backtest: buy QQQ at the close, sell at the next open, net of each venue's costs.
// Uses engine/overnight/logic.js, the same rules the desk runs.
//
//   node scripts/overnight_backtest.js --csv QQQ.csv [--from 2009-12-14] [--to 2026-12-14] [--lev 1] [--json]
//
// The CSV is a daily OHLC export with Date, Open and Close columns (dividend-adjusted preferred: "Adj
// Open"/"Adj Close" are used when present). Price data is not shipped with the app (data terms): export
// QQQ daily history from your broker or a data site and point --csv at it.
const fs = require('fs');
const L = require('../engine/overnight/logic');

function args(argv) {
  const o = { lev: 1, json: false };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--csv') o.csv = argv[++i];
    else if (k === '--from') o.from = argv[++i];
    else if (k === '--to') o.to = argv[++i];
    else if (k === '--lev') o.lev = Number(argv[++i]);
    else if (k === '--json') o.json = true;
    else throw new Error(`unknown argument ${k}`);
  }
  if (!o.csv) throw new Error('--csv <file> is required');
  return o;
}

function run(rows, o) {
  const lastDate = rows[rows.length - 1].date;
  const to = o.to || lastDate;
  const from = o.from || `${String(+to.slice(0, 4) - 17)}${to.slice(4)}`;
  const g = L.backtest(rows, { from, to, gross: true });
  const res = { from: g.holds[0] && g.holds[0].date, to: g.holds.length ? g.holds[g.holds.length - 1].exitDate : null, holds: g.holds.length, gross: g.stats, venues: {} };
  // Comparison: buy and hold, and the daytime session alone (open -> close), same window.
  const win = rows.filter((r, i) => i > 0 && rows[i - 1].date >= from && r.date <= to);
  const bh = [], day = [];
  for (const r of win) { const p = rows[rows.indexOf(r) - 1]; bh.push(r.c / p.c - 1); day.push(r.c / r.o - 1); }
  res.buyHold = L.stats(bh); res.daytime = L.stats(day);
  for (const v of Object.keys(L.VENUES)) {
    res.venues[v] = { label: L.VENUES[v].label };
    for (const lev of v === 'qqq' ? [1] : [1, 2]) {   // QQQ at 2x would also pay margin interest: not modelled, so not shown
      const b = L.backtest(rows, { from, to, lev, venue: v });
      const avgCost = b.holds.reduce((a, h) => a + h.cost, 0) / b.holds.length;
      res.venues[v][`${lev}x`] = { ...b.stats, costBp: avgCost * 1e4 };
    }
  }
  const half = Math.floor(g.holds.length / 2);
  res.halves = [L.stats(g.holds.slice(0, half).map((h) => h.r)), L.stats(g.holds.slice(half).map((h) => h.r))];
  const mnq = L.backtest(rows, { from, to, lev: o.lev, venue: 'mnq' });
  res.yearsMnq = mnq.years;
  res.worst = g.holds.slice().sort((a, b) => a.r - b.r).slice(0, 5).map((h) => ({ date: h.date, pct: +(h.r * 100).toFixed(2) }));
  res.breakEvenBp = g.stats.avgBp;
  return res;
}

function print(r) {
  const p = (x, d = 1) => (x == null ? '—' : `${(x * 100).toFixed(d)}%`);
  const line = (k, s) => console.log(`${k.padEnd(44)} CAGR ${p(s.cagr, 2).padStart(8)}  Sharpe ${s.sharpe.toFixed(2).padStart(5)}  maxDD ${p(s.maxDD).padStart(7)}  win ${p(s.winRate)}  avg ${s.avgBp.toFixed(2)} bp`);
  console.log(`Overnight QQQ, ${r.from} close -> ${r.to} open, ${r.holds} holds\n`);
  line('Overnight, before costs', r.gross);
  line('Buy and hold (close to close)', r.buyHold);
  line('Daytime only (open to close)', r.daytime);
  console.log('\nNet of costs:');
  for (const v of Object.values(r.venues)) for (const k of ['1x', '2x']) if (v[k]) line(`${v.label.split(' (')[0].slice(0, 26)} ${k} (${v[k].costBp.toFixed(2)} bp)`, v[k]);
  console.log('\nHalves (gross):'); line('first half', r.halves[0]); line('second half', r.halves[1]);
  console.log('\nBy year, MNQ costs:', Object.entries(r.yearsMnq).map(([y, v]) => `${y} ${p(v)}`).join('  '));
  console.log('Worst nights:', r.worst.map((w) => `${w.date} ${w.pct}%`).join(', '));
  console.log(`Break-even cost per round trip: ${r.breakEvenBp.toFixed(2)} bp`);
}

if (require.main === module) {
  try {
    const o = args(process.argv);
    const rows = L.parseCsv(fs.readFileSync(o.csv, 'utf8'));
    const r = run(rows, o);
    if (o.json) console.log(JSON.stringify(r, null, 2)); else print(r);
  } catch (e) { console.error(`overnight_backtest: ${e.message}`); process.exit(1); }
}

module.exports = { run, args };

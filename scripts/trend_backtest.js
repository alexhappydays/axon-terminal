#!/usr/bin/env node
'use strict';
// TREND backtest: engine/trend/logic.js rules on daily closes, net of Hyperliquid costs.
//
//   node scripts/trend_backtest.js --csv BTC=btc.csv --csv ETH=eth.csv --csv SOL=sol.csv [--long-only]
//        [--vol 0.6] [--gross 2] [--min-trade 0.1] [--from 2014-01-01] [--to 2026-12-18] [--split 2022-01-01] [--json]
//   node scripts/trend_backtest.js --hyperliquid DOGE,kPEPE,WIF ...   (downloads Hyperliquid daily candles;
//        needs internet access to api.hyperliquid.xyz, e.g. on your own computer)
//
// --split reports the periods before and after that date separately (in-sample / out-of-sample).
const fs = require('fs');
const https = require('https');
const L = require('../engine/trend/logic');

function args(argv) {
  const o = { csv: {}, hl: [], longShort: true, volTarget: 0.6, maxGross: 2, minTradeFrac: 0.1, json: false };
  for (let i = 2; i < argv.length; i++) {
    const k = argv[i], v = () => argv[++i];
    if (k === '--csv') { const [coin, file] = v().split('='); o.csv[coin] = file; }
    else if (k === '--hyperliquid') o.hl.push(...v().split(',').filter(Boolean));
    else if (k === '--long-only') o.longShort = false;
    else if (k === '--vol') o.volTarget = Number(v());
    else if (k === '--gross') o.maxGross = Number(v());
    else if (k === '--min-trade') o.minTradeFrac = Number(v());
    else if (k === '--from') o.from = v();
    else if (k === '--to') o.to = v();
    else if (k === '--split') o.split = v();
    else if (k === '--json') o.json = true;
    else throw new Error(`unknown argument ${k}`);
  }
  if (!Object.keys(o.csv).length && !o.hl.length) throw new Error('give --csv COIN=file or --hyperliquid COINS');
  return o;
}

/** Hyperliquid daily candles since listing (one request per coin, at most 5000 days). */
function hlDaily(coin) {
  const body = JSON.stringify({ type: 'candleSnapshot', req: { coin, interval: '1d', startTime: 0, endTime: Date.now() } });
  return new Promise((resolve, reject) => {
    const req = https.request({ host: 'api.hyperliquid.xyz', path: '/info', method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout: 20000 }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        try {
          const bars = JSON.parse(raw).map((k) => ({ t: k.t, c: Number(k.c) })).filter((b) => b.c > 0);
          resolve(bars.filter((b) => b.t + 86400e3 <= Date.now()));          // closed days only
        } catch (e) { reject(new Error(`${coin}: ${e.message}`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${coin}: timeout`)));
    req.on('error', reject);
    req.end(body);
  });
}

async function run(o) {
  const series = {};
  for (const [coin, file] of Object.entries(o.csv)) series[coin] = L.parseCsv(fs.readFileSync(file, 'utf8'));
  for (const coin of o.hl) series[coin] = await hlDaily(coin);
  const cfg = { longShort: o.longShort, volTarget: o.volTarget, maxGross: o.maxGross, minTradeFrac: o.minTradeFrac };
  const all = L.backtest(series, cfg, { from: o.from, to: o.to });
  const res = { cfg, coins: Object.fromEntries(Object.entries(series).map(([k, v]) => [k, { bars: v.length, from: v[0] && (v[0].date || new Date(v[0].t).toISOString().slice(0, 10)) }])), all: all.stats, years: all.years };
  if (o.split) {
    res.before = L.backtest(series, cfg, { from: o.from, to: prevDay(o.split) }).stats;
    res.after = L.backtest(series, cfg, { from: o.split, to: o.to }).stats;
  }
  res.buyHold = buyHold(series, o);   // benchmark: equal-weight buy and hold, no costs
  return res;
}
const prevDay = (d) => new Date(Date.parse(`${d}T00:00:00Z`) - 86400e3).toISOString().slice(0, 10);
/** Equal-weight daily-rebalanced buy and hold over the dates each coin trades (no costs). */
function buyHold(series, o) {
  const key = (b) => b.date || new Date(b.t).toISOString().slice(0, 10);
  const by = {};
  for (const [coin, bars] of Object.entries(series)) for (let i = 1; i < bars.length; i++) { const d = key(bars[i]); if ((o.from && d < o.from) || (o.to && d > o.to)) continue; (by[d] = by[d] || []).push(bars[i].c / bars[i - 1].c - 1); }
  const days = Object.keys(by).sort().map((d) => ({ date: d, r: by[d].reduce((a, b) => a + b, 0) / by[d].length }));
  const out = { all: L.stats(days.map((x) => x.r)) };
  if (o.split) { out.before = L.stats(days.filter((x) => x.date < o.split).map((x) => x.r)); out.after = L.stats(days.filter((x) => x.date >= o.split).map((x) => x.r)); }
  return out;
}

function print(r) {
  const p = (x) => (x == null ? '—' : `${(x * 100).toFixed(1)}%`);
  const line = (k, s) => s && console.log(`${k.padEnd(28)} CAGR ${p(s.cagr).padStart(8)}  Sharpe ${(s.sharpe ?? 0).toFixed(2).padStart(5)}  maxDD ${p(s.maxDD).padStart(7)}  days ${s.n}`);
  console.log(`TREND ${r.cfg.longShort ? 'long/short' : 'long-only'} · vol target ${r.cfg.volTarget} · gross <= ${r.cfg.maxGross}x · skip changes < ${r.cfg.minTradeFrac * 100}%`);
  console.log('Coins:', Object.entries(r.coins).map(([k, v]) => `${k} (${v.bars} days from ${v.from})`).join(', '));
  line('Strategy, all', r.all); line('Strategy, before split', r.before); line('Strategy, after split', r.after);
  line('Buy & hold, all', r.buyHold.all); line('Buy & hold, before split', r.buyHold.before); line('Buy & hold, after split', r.buyHold.after);
  console.log('By year:', Object.entries(r.years).map(([y, v]) => `${y} ${p(v)}`).join('  '));
}

if (require.main === module) {
  (async () => {
    try { const o = args(process.argv); const r = await run(o); if (o.json) console.log(JSON.stringify(r, null, 2)); else print(r); }
    catch (e) { console.error(`trend_backtest: ${e.message}`); process.exit(1); }
  })();
}
module.exports = { run, args };

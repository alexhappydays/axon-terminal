#!/usr/bin/env node
'use strict';
// Backtest of the two stock swing books (engine/stocks/swing/strategy.js) on daily CSVs
// (Date,Open,High,Low,Close,Volume[,...], adjusted), one file per symbol, found recursively.
//
//   node scripts/swing_backtest.js <csv-dir> [--from 2010-01-01] [--json out.json] [--grid]
//
// Simulation rules (same as the paper book):
// - Signals at a close; entries and signalled exits at the NEXT open, with slippage.
// - Resting stops: an open at or below the stop fills at the open; otherwise a low through the stop
//   fills at the stop. Both pay slippage.
// - Costs per side: slippage (bps of the book) + FX fee (Trading 212 charges 0.15% on a GBP account
//   trading USD shares).
// - Sizing: risk a fixed % of book equity between entry and stop, capped by a max % of equity per
//   position and by free cash (no margin, long only).
// Caveats printed with the results: survivorship (only symbols listed today), proxy regime filters.
const fs = require('fs');
const path = require('path');
const S = require('../engine/stocks/swing/strategy');

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const DIR = args[0];
if (!DIR || !fs.existsSync(DIR)) { console.error('usage: swing_backtest.js <csv-dir> [--from YYYY-MM-DD] [--json out] [--grid]'); process.exit(2); }
const FROM = Date.parse(opt('--from', '2010-01-01'));
const WARM = FROM - 400 * 86400e3;
const SPLIT = Date.parse('2020-01-01');

function walk(d, out = []) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) { if (e.name !== '.git') walk(p, out); } else if (e.name.endsWith('.csv')) out.push(p); } return out; }

function load(file) {
  const txt = fs.readFileSync(file, 'utf8').split('\n');
  const h = txt[0].split(',').map((s) => s.trim().toLowerCase());
  const ix = (n) => h.indexOf(n);
  const [id, io, ih, il, ic, iv] = ['date', 'open', 'high', 'low', 'close', 'volume'].map(ix);
  if ([id, io, ih, il, ic, iv].some((x) => x < 0)) return null;
  const bars = [];
  for (let r = 1; r < txt.length; r++) {
    const a = txt[r].split(',');
    if (a.length < 6) continue;
    const t = Date.parse(a[id]);
    if (!(t >= WARM)) continue;
    const b = { t, o: +a[io], h: +a[ih], l: +a[il], c: +a[ic], v: +a[iv] };
    if (!(b.o > 0 && b.c > 0 && b.h >= b.l && b.v >= 0)) continue;
    if (bars.length && t <= bars[bars.length - 1].t) continue;
    bars.push(b);
  }
  return bars.length > 260 ? bars : null;
}

console.error('loading…');
const files = walk(DIR);
const data = new Map();
for (const f of files) {
  const sym = path.basename(f, '.csv').toUpperCase();
  if (!/^[A-Z]{1,5}$/.test(sym)) continue;      // skip units, warrants, preferreds (suffix tickers)
  const bars = load(f);
  if (bars) data.set(sym, { P: S.prepare(bars), pos: new Map(bars.map((b, i) => [b.t, i])) });
}
console.error(`${data.size} symbols with enough history`);

// Trading dates: dates present for at least 30% of symbols (drops stray holiday rows).
const cnt = new Map();
for (const { P } of data.values()) for (const b of P.bars) cnt.set(b.t, (cnt.get(b.t) || 0) + 1);
const dates = [...cnt.entries()].filter(([, n]) => n >= data.size * 0.3).map(([t]) => t).sort((a, b) => a - b);

// Proxy indices: equal-weight daily return of the top 500 by 20-day traded value (≈ large caps, "SPY")
// and of ranks 1000–2500 (≈ small caps, "IWM"). Rebuilt each day from that day's ranks.
function proxy(rankLo, rankHi) {
  const bars = []; let lvl = 100;
  for (let d = 1; d < dates.length; d++) {
    const t = dates[d], tp = dates[d - 1];
    const rows = [];
    for (const { P, pos } of data.values()) {
      const i = pos.get(t), j = pos.get(tp);
      if (i == null || j == null || P.dv20[j] == null) continue;
      rows.push([P.dv20[j], P.c[i] / P.c[j] - 1]);
    }
    rows.sort((a, b) => b[0] - a[0]);
    const sl = rows.slice(rankLo, rankHi).map((r) => Math.max(-0.5, Math.min(0.5, r[1])));
    const r = sl.length ? sl.reduce((s, x) => s + x, 0) / sl.length : 0;
    lvl *= 1 + r;
    bars.push({ t, o: lvl, h: lvl, l: lvl, c: lvl, v: 0 });
  }
  return S.prepare(bars);
}
console.error('building proxy indices…');
const SPYp = proxy(0, 500), IWMp = proxy(1000, 2500);

const BOOK = {
  core: { slipBps: 5, fxBps: 15, riskPct: 1.0, maxPosPct: 25, maxPositions: 6, start: 10000 },
  small: { slipBps: 15, fxBps: 15, riskPct: 0.75, maxPosPct: 15, maxPositions: 6, start: 10000 },
};

function simulate(book, scfg = {}, bcfg = {}) {
  const B = { ...BOOK[book], ...bcfg };
  const costIn = (px) => px * (1 + (B.slipBps + B.fxBps) / 1e4);
  const costOut = (px) => px * (1 - (B.slipBps + B.fxBps) / 1e4);
  let cash = B.start;
  const open = new Map();   // sym -> { shares, entryPx, entryIdx, stop, highClose, entryT, pendingExit, reason }
  let pending = [];         // [{ sym, sigIdx }]
  const trades = [], curve = [];
  for (const t of dates) {
    if (t < FROM) continue;
    // 1) next-open actions: signalled exits, resting stops, then entries
    for (const [sym, p] of open) {
      const d = data.get(sym), i = d.pos.get(t);
      if (i == null) continue;
      const b = d.P.bars[i];
      let px = null, why = null;
      if (p.pendingExit) { px = b.o; why = p.reason; }
      else if (p.stop != null && b.o <= p.stop) { px = b.o; why = 'stop (gapped through at the open)'; }
      else if (p.stop != null && b.l <= p.stop) { px = p.stop; why = 'stop'; }
      if (px != null) {
        const out = costOut(px) * p.shares;
        cash += out;
        trades.push({ sym, entryT: p.entryT, exitT: t, entry: p.cost, exit: out, ret: out / p.cost - 1, days: i - p.entryIdx + 1, why });
        open.delete(sym);
      }
    }
    const eqOpen = cash + [...open.entries()].reduce((s, [sym, p]) => { const d = data.get(sym), i = d.pos.get(t); return s + p.shares * (i != null ? d.P.bars[i].o : p.entryPx); }, 0);
    for (const q of pending) {
      if (open.has(q.sym) || open.size >= B.maxPositions) continue;
      const d = data.get(q.sym), i = d.pos.get(t);
      if (i == null) continue;
      const px = costIn(d.P.bars[i].o);
      const stop = S.initialStop(book, d.P, q.sigIdx, px, scfg);
      if (!stop || stop >= px) continue;
      const riskAmt = eqOpen * B.riskPct / 100;
      const shares = Math.floor(Math.min(riskAmt / (px - stop), eqOpen * B.maxPosPct / 100 / px, cash / px));
      if (shares < 1) continue;
      cash -= shares * px;
      open.set(q.sym, { shares, entryPx: px, cost: shares * px, entryIdx: i, entryT: t, stop, highClose: px });
    }
    pending = [];
    // 2) close: exits for tomorrow, then new signals
    for (const [sym, p] of open) {
      const d = data.get(sym), i = d.pos.get(t);
      if (i == null) continue;
      const x = S.exitCheck(book, d.P, i, p, scfg);
      p.stop = x.stop; if (x.highClose != null) p.highClose = x.highClose;
      if (x.exit) { p.pendingExit = true; p.reason = x.reason; }
    }
    const reg = S.regimeAt(book === 'core' ? SPYp : IWMp, t);
    const slots = B.maxPositions - open.size;
    if (slots > 0) {
      const cands = [];
      for (const [sym, d] of data) {
        if (open.has(sym)) continue;
        const i = d.pos.get(t);
        if (i == null || i < 253) continue;
        const e = book === 'core' ? S.coreEntry(d.P, i, reg, scfg) : S.smallEntry(d.P, i, reg, scfg);
        if (e.pass) cands.push({ sym, sigIdx: i, score: e.score });
      }
      cands.sort((a, b) => b.score - a.score);
      pending = cands.slice(0, slots);
    }
    const eq = cash + [...open.entries()].reduce((s, [sym, p]) => { const d = data.get(sym), i = d.pos.get(t); return s + p.shares * (i != null ? d.P.bars[i].c : p.entryPx); }, 0);
    curve.push({ t, eq, n: open.size });
  }
  return { trades, curve };
}

function stats(res, lo, hi) {
  const tr = res.trades.filter((x) => x.entryT >= lo && x.entryT < hi);
  const cv = res.curve.filter((x) => x.t >= lo && x.t < hi);
  if (!cv.length) return null;
  const wins = tr.filter((x) => x.ret > 0), loss = tr.filter((x) => x.ret <= 0);
  const gw = wins.reduce((s, x) => s + (x.exit - x.entry), 0), gl = -loss.reduce((s, x) => s + (x.exit - x.entry), 0);
  let peak = -Infinity, mdd = 0;
  for (const p of cv) { peak = Math.max(peak, p.eq); mdd = Math.min(mdd, p.eq / peak - 1); }
  const yrs = (cv[cv.length - 1].t - cv[0].t) / (365.25 * 86400e3);
  const rets = []; for (let i = 1; i < cv.length; i++) rets.push(cv[i].eq / cv[i - 1].eq - 1);
  const m = rets.reduce((s, x) => s + x, 0) / rets.length, sd = Math.sqrt(rets.reduce((s, x) => s + (x - m) ** 2, 0) / rets.length);
  return {
    trades: tr.length, winRate: tr.length ? wins.length / tr.length : 0, avgRet: tr.length ? tr.reduce((s, x) => s + x.ret, 0) / tr.length : 0,
    pf: gl > 0 ? gw / gl : null, cagr: (cv[cv.length - 1].eq / cv[0].eq) ** (1 / yrs) - 1, maxDD: mdd, sharpe: sd > 0 ? (m / sd) * Math.sqrt(252) : 0,
    exposure: cv.filter((p) => p.n > 0).length / cv.length, avgDays: tr.length ? tr.reduce((s, x) => s + x.days, 0) / tr.length : 0,
  };
}
function benchStats(ix, lo, hi) {
  const b = ix.bars.filter((x) => x.t >= lo && x.t < hi);
  let peak = -Infinity, mdd = 0; for (const x of b) { peak = Math.max(peak, x.c); mdd = Math.min(mdd, x.c / peak - 1); }
  const yrs = (b[b.length - 1].t - b[0].t) / (365.25 * 86400e3);
  return { cagr: (b[b.length - 1].c / b[0].c) ** (1 / yrs) - 1, maxDD: mdd };
}
const pct = (x) => (x == null ? '   –  ' : `${(x * 100).toFixed(1).padStart(6)}%`);
const line = (name, s) => s ? `${name.padEnd(34)} trades ${String(s.trades).padStart(4)}  win ${pct(s.winRate)}  avg ${pct(s.avgRet)}  PF ${s.pf == null ? ' –  ' : s.pf.toFixed(2)}  CAGR ${pct(s.cagr)}  maxDD ${pct(s.maxDD)}  Sharpe ${s.sharpe.toFixed(2)}  exp ${pct(s.exposure)}  hold ${s.avgDays.toFixed(1)}d` : `${name}: no data`;

const END = dates[dates.length - 1] + 1;
const PERIODS = [['in-sample ', FROM, SPLIT], ['out-sample', SPLIT, END], ['all       ', FROM, END]];
const out = { generated: new Date().toISOString(), symbols: data.size, from: new Date(FROM).toISOString().slice(0, 10), to: new Date(dates[dates.length - 1]).toISOString().slice(0, 10), books: {} };

function report(book, label, scfg, bcfg) {
  const r = simulate(book, scfg, bcfg);
  const rows = {};
  for (const [p, lo, hi] of PERIODS) { rows[p.trim()] = stats(r, lo, hi); console.log(line(`${book} ${label} ${p}`, rows[p.trim()])); }
  return { r, rows };
}

console.log(`\n${data.size} symbols, ${out.from} → ${out.to}. Split at 2020-01-01. Costs: core 5 bps + FX 15 bps, small 15 bps + FX 15 bps, per side.`);
for (const [p, lo, hi] of PERIODS) {
  const a = benchStats(SPYp, lo, hi), b = benchStats(IWMp, lo, hi);
  console.log(`benchmark ${p}: large-cap EW proxy CAGR ${pct(a.cagr)} maxDD ${pct(a.maxDD)} | small EW proxy CAGR ${pct(b.cagr)} maxDD ${pct(b.maxDD)}`);
}
console.log('');
const J = (k) => { const v = opt(k, null); return v ? JSON.parse(v) : {}; };
const core = args.includes('--rotation') ? { r: { trades: [] }, rows: null } : report('core', 'default', J('--core'), J('--bcore'));
const small = args.includes('--rotation') ? { r: { trades: [] }, rows: null } : report('small', 'default', J('--small'), J('--bsmall'));
out.books.core = core.rows; out.books.small = small.rows;

// Exit reasons for the defaults.
for (const [n, r] of [['core', core.r], ['small', small.r]]) {
  const by = {};
  for (const t of r.trades) { const k = (t.why || '').replace(/[\d.]+/g, '#').replace(/close # back above.*/, 'close back above exit avg').replace(/close # below.*/, 'close below 10-day avg after a gain'); (by[k] || (by[k] = { n: 0, r: 0 })).n++; by[k].r += t.ret; }
  console.log(`\n${n} exits: ` + Object.entries(by).map(([k, v]) => `${k}: ${v.n} (avg ${(v.r / v.n * 100).toFixed(2)}%)`).join(' | '));
}

// ---- Monthly rotation variant (momentum for core, 52-week-high nearness for small) --------------
function rankScore(book, P, i, k) {
  const c = P.c[i];
  if (i < 260 || P.sma200[i] == null || P.dv20[i] == null) return null;
  if (!(c > P.sma200[i])) return null;
  if (book === 'core') {
    if (c < 10 || P.dv20[i] < k.minDv) return null;
    return P.c[i - k.skip] / P.c[i - k.look] - 1;               // 6-month return, skipping the last month
  }
  if (c < 3 || P.dv20[i] < 5e6 || P.dv20[i] > 100e6) return null;
  const hi = Math.max(P.hi252[i] || 0, c);
  const near = c / hi;
  return near >= k.minNear ? near + (P.c[i] / P.c[i - 126] - 1) * 0.01 : null;  // ties: stronger trend
}
function simulateRotation(book, rc = {}, bcfg = {}) {
  const k = { n: 6, keep: 15, look: 147, skip: 21, minDv: 100e6, minNear: 0.9, ...rc };
  const B = { ...BOOK[book], ...bcfg };
  const cIn = (px) => px * (1 + (B.slipBps + B.fxBps) / 1e4), cOut = (px) => px * (1 - (B.slipBps + B.fxBps) / 1e4);
  let cash = B.start; const open = new Map(); let todo = null; const trades = [], curve = [];
  for (let di = 0; di < dates.length; di++) {
    const t = dates[di]; if (t < FROM) continue;
    const pxAt = (sym, f) => { const d = data.get(sym), i = d.pos.get(t); return i == null ? null : d.P.bars[i][f]; };
    if (todo) {
      for (const sym of todo.sell) { const p = open.get(sym), o = pxAt(sym, 'o'); if (!p || o == null) continue; const out = cOut(o) * p.shares; cash += out; trades.push({ sym, entryT: p.entryT, exitT: t, entry: p.cost, exit: out, ret: out / p.cost - 1, days: Math.round((t - p.entryT) / 86400e3), why: 'rotation' }); open.delete(sym); }
      const eq = cash + [...open].reduce((s, [sym, p]) => s + p.shares * (pxAt(sym, 'o') ?? p.px), 0);
      for (const sym of todo.buy) { if (open.size >= k.n) break; const o = pxAt(sym, 'o'); if (o == null) continue; const px = cIn(o); const sh = Math.floor(Math.min(eq / k.n, cash) / px); if (sh < 1) continue; cash -= sh * px; open.set(sym, { shares: sh, px, cost: sh * px, entryT: t }); }
      todo = null;
    }
    // disaster stop: close 25% under entry -> sell next open
    const next = dates[di + 1];
    const monthEnd = !next || new Date(next).getUTCMonth() !== new Date(t).getUTCMonth();
    if (monthEnd) {
      const reg = S.regimeAt(book === 'core' ? SPYp : IWMp, t);
      const ranked = [];
      if (reg && reg.up) for (const [sym, d] of data) { const i = d.pos.get(t); if (i == null) continue; const sc = rankScore(book, d.P, i, k); if (sc != null) ranked.push([sym, sc]); }
      ranked.sort((a, b) => b[1] - a[1]);
      const keepSet = new Set(ranked.slice(0, k.keep).map((r) => r[0]));
      const sell = [...open.keys()].filter((s) => !keepSet.has(s));
      const hold = open.size - sell.length;
      const buy = ranked.map((r) => r[0]).filter((s) => !open.has(s)).slice(0, Math.max(0, k.n - hold));
      todo = { sell, buy };
    } else {
      const sell = [...open].filter(([sym, p]) => { const c = pxAt(sym, 'c'); return c != null && c < p.px * 0.75; }).map(([s]) => s);
      if (sell.length) todo = { sell, buy: [] };
    }
    curve.push({ t, eq: cash + [...open].reduce((s, [sym, p]) => s + p.shares * (pxAt(sym, 'c') ?? p.px), 0), n: open.size });
  }
  return { trades, curve };
}
if (args.includes('--rotation')) {
  const RC = J('--rot');
  for (const book of ['core', 'small']) {
    const r = simulateRotation(book, RC, J(book === 'core' ? '--bcore' : '--bsmall'));
    const rows = {};
    for (const [p, lo, hi] of PERIODS) { rows[p.trim()] = stats(r, lo, hi); console.log(line(`${book} rotation ${p}`, rows[p.trim()])); }
    out.books[`${book}Rotation`] = rows;
  }
  const jf = opt('--json', null); if (jf) fs.writeFileSync(jf, JSON.stringify(out, null, 1));
  process.exit(0);
}
if (args.includes('--only')) process.exit(0);
if (args.includes('--grid')) {
  console.log('\nRobustness (neighbouring settings; we keep the default unless the whole neighbourhood agrees):');
  out.grid = {};
  for (const rsi of [5, 15]) out.grid[`core rsi<${rsi}`] = report('core', `rsi<${rsi}`, { rsiEntry: rsi }, {}).rows;
  out.grid['core no-regime'] = report('core', 'no regime', { requireRegime: false }, {}).rows;
  out.grid['core hold5'] = report('core', 'max hold 5', { maxHoldDays: 5 }, {}).rows;
  for (const vm of [1.2, 2]) out.grid[`small vol${vm}`] = report('small', `vol x${vm}`, { volMult: vm }, {}).rows;
  out.grid['small trail2'] = report('small', 'trail 2 ATR', { trailAtr: 2 }, {}).rows;
  out.grid['small trail4'] = report('small', 'trail 4 ATR', { trailAtr: 4 }, {}).rows;
  out.grid['small no-regime'] = report('small', 'no regime', { requireRegime: false }, {}).rows;
  out.grid['small hold15'] = report('small', 'max hold 15', { maxHoldDays: 15 }, {}).rows;
  out.grid['small all-liquidity'] = report('small', 'no $vol cap', { maxDollarVol: 1e12 }, {}).rows;
}
const jf = opt('--json', null);
if (jf) fs.writeFileSync(jf, JSON.stringify(out, null, 1));

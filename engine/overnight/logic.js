'use strict';
// OVERNIGHT NASDAQ: buy the Nasdaq-100 at the US close, sell it at the next open. Nothing else.
//
// Pure functions shared by the desk (engine/overnight/trader.js) and the backtest
// (scripts/overnight_backtest.js), so the paper book, the live sizing and the research all use the same
// calendar, cost and sizing rules. Research: docs/OVERNIGHT.md, results in ./research.js.
//
// Units: returns and costs are fractions (0.0005 = 5 bp); money is USD.
const uscal = require('../market/uscal');

const DAY = 86400e3;
const SYMBOL = 'QQQ';                     // the paper book's price reference (official close / open auction prints)
const LEV_MAX = 2;                        // owner's choice (2026-12-15): never more than 2x
const STRESS_GAP = 0.10;                  // live risk is measured as the loss on a 10% overnight gap (worst night 2009-2026: -9.5%)
const CAP_MAX_USD = 6000;                 // owner's choice: hard cap on that stress loss (one MNQ contract)
const MAX_CONTRACTS = 1;                  // owner's choice: one micro contract at most
const MNQ = Object.freeze({ symbol: 'MNQ', multiplier: 2, tick: 0.25, exchange: 'CME', rollDays: 8 });

/**
 * Cost of one hold (close -> next open) as a fraction of notional, by venue. Estimates, labelled as such
 * in the app; every number is a setting or listed here with its source.
 *  - mnq: IBKR micro Nasdaq future. Commission + exchange fees ~ $0.62/side on ~$50k (~0.25 bp round
 *    trip) + one tick of slippage (~0.25 bp): 0.5 bp. Futures are priced off spot plus financing
 *    (rate - dividend yield ~0.7%), which accrues by the hour while the position is held. Interest the
 *    cash collateral earns at the broker is NOT credited (conservative).
 *  - qqq: QQQ through a US broker with no commission: SEC fee + half-spread ~0.3 bp. Not sold to UK
 *    retail clients (PRIIPs), shown for comparison.
 *  - spreadbet: IG US Tech 100: 1 point spread (~0.4 bp) + 0.5 bp slippage, funding (benchmark + 3%)/360
 *    per night, three nights on Fridays.
 *  - xyz100: Hyperliquid trade.xyz Nasdaq perp in growth mode: ~0.9 bp taker per side + 0.5 bp slippage,
 *    funding ~5.5% a year paid hourly. Standard HIP-3 fees are ten times higher.
 */
const VENUES = Object.freeze({
  mnq: { label: 'Nasdaq micro futures (MNQ via IBKR)', tradeBp: 0.5, cost: (n, rate) => Math.max(0, rate - 0.007) * n.hours / 8760 },
  qqq: { label: 'QQQ via a US broker (not available to UK retail)', tradeBp: 0.3, cost: () => 0 },
  spreadbet: { label: 'Spread bet US Tech 100 (IG)', tradeBp: 1.0, cost: (n, rate) => (rate + 0.03) * n.nights / 360 },
  xyz100: { label: 'Hyperliquid XYZ100 perp (growth-mode fees)', tradeBp: 2.3, cost: (n) => 0.055 * n.hours / 8760 },
});

// Approximate average US overnight policy rate by calendar year (effective fed funds, % a year), used to
// charge financing in the backtest. 2026 is an estimate; the live desk uses the rate in its settings.
const RATE_BY_YEAR = Object.freeze({ 2006: 4.97, 2007: 5.02, 2008: 1.93, 2009: 0.16, 2010: 0.18, 2011: 0.10, 2012: 0.14, 2013: 0.11, 2014: 0.09, 2015: 0.13, 2016: 0.40, 2017: 1.00, 2018: 1.83, 2019: 2.16, 2020: 0.38, 2021: 0.08, 2022: 1.68, 2023: 5.02, 2024: 5.14, 2025: 4.20, 2026: 3.70 });

const DEFAULTS = Object.freeze({
  lev: 1,                 // paper and live leverage: notional = equity x lev (max 2)
  venue: 'mnq',           // cost model for the paper book
  rateApr: 3.7,           // US short rate, % a year (futures financing); check the current fed funds rate
  startCash: 30000,       // paper book start: enough for one MNQ contract at 2x
  capUsd: null,           // live: hard cap on the 10%-gap loss (<= CAP_MAX_USD); null = not set (live stays locked)
  approvalLeadMin: 60,    // live: the night's trade is proposed this long before the close
  entryLeadSec: 20,       // live: the buy goes in this many seconds before the close
  exitDelaySec: 5,        // live: the sell goes in this many seconds after the open
  ibkrPort: 5000,         // Client Portal Gateway on this machine
});

const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp = (v, lo, hi, d) => Math.min(hi, Math.max(lo, num(v, d)));
/** Settings from the store or the renderer: every field bounded, unknown fields dropped. */
function clampCfg(c = {}) {
  return {
    lev: clamp(c.lev, 0.25, LEV_MAX, DEFAULTS.lev),
    venue: VENUES[c.venue] ? c.venue : DEFAULTS.venue,
    rateApr: clamp(c.rateApr, 0, 15, DEFAULTS.rateApr),
    startCash: clamp(c.startCash, 1000, 10e6, DEFAULTS.startCash),
    capUsd: c.capUsd == null || c.capUsd === '' || !(Number(c.capUsd) > 0) ? null : clamp(c.capUsd, 100, CAP_MAX_USD, null),
    approvalLeadMin: Math.round(clamp(c.approvalLeadMin, 5, 360, DEFAULTS.approvalLeadMin)),
    entryLeadSec: Math.round(clamp(c.entryLeadSec, 5, 120, DEFAULTS.entryLeadSec)),
    exitDelaySec: Math.round(clamp(c.exitDelaySec, 0, 120, DEFAULTS.exitDelaySec)),
    ibkrPort: Math.round(clamp(c.ibkrPort, 1024, 65535, DEFAULTS.ibkrPort)),
  };
}

/* ------------------------------------------------------------------ calendar */
const nyDate = (t) => uscal.nyParts(t).date;
/** Calendar nights and hours between a close and the next open (weekends and holidays included). */
function holdSpan(closeMs, openMs, closeDate, openDate) {
  const nights = Math.max(1, Math.round((Date.parse(`${openDate}T00:00:00Z`) - Date.parse(`${closeDate}T00:00:00Z`)) / DAY));
  return { nights, hours: Math.max(0, (openMs - closeMs) / 3600e3) };
}
/**
 * The overnight hold that starts at the close of New York date `date` (a trading day):
 * { date, closeMs, early, nextDate, openMs, nights, hours } or null if `date` is not a trading day.
 */
function holdFor(date) {
  const s = uscal.session(date);
  if (!s.open) return null;
  const n = uscal.nextSession(s.closeMs + 1);
  if (!n) return null;
  return { date, closeMs: s.closeMs, early: !!s.early, nextDate: n.date, openMs: n.openMs, ...holdSpan(s.closeMs, n.openMs, date, n.date) };
}
/** The hold whose close is next (today's if the close is still ahead, else the next trading day's). */
function nextHold(now) {
  const s = uscal.nextSession(now);
  return s ? holdFor(s.date) : null;
}

/* ------------------------------------------------------------------ costs and sizing */
/** Cost of one hold as a fraction of notional. span: { nights, hours }; rateApr in %. */
function holdCost(venue, span, rateApr) {
  const v = VENUES[venue] || VENUES.mnq;
  return v.tradeBp / 1e4 + v.cost(span, Math.max(0, num(rateApr, 0)) / 100);
}
/** Paper: the whole book at `lev`. */
const paperNotional = (equity, lev) => Math.max(0, equity) * clamp(lev, 0.25, LEV_MAX, 1);
/**
 * Live futures size: whole contracts with notional <= account x lev, at most MAX_CONTRACTS, and the 10%-gap
 * loss within the cap. Returns { contracts, notional, stress, perContract, needUsd, why }.
 */
function liveContracts({ netLiq, lev, price, capUsd, multiplier = MNQ.multiplier, maxContracts = MAX_CONTRACTS }) {
  const L = clamp(lev, 0.25, LEV_MAX, 1);
  const perContract = price * multiplier;
  const out = { contracts: 0, notional: 0, stress: 0, perContract, needUsd: perContract / L, why: '' };
  if (!(price > 0) || !(netLiq > 0)) { out.why = 'no price or account value'; return out; }
  let n = Math.min(maxContracts, Math.floor((netLiq * L) / perContract + 1e-9));
  if (n < 1) { out.why = `account ${usd(netLiq)} is too small for one contract at ${L}x (needs ${usd(perContract / L)})`; return out; }
  const cap = Number(capUsd);
  if (!(cap > 0)) { out.why = 'no live cap set'; return out; }
  while (n > 0 && n * perContract * STRESS_GAP > cap + 1e-9) n--;
  if (n < 1) { out.why = `one contract loses ${usd(perContract * STRESS_GAP)} on a 10% gap, above your ${usd(cap)} cap`; return out; }
  return { ...out, contracts: n, notional: n * perContract, stress: n * perContract * STRESS_GAP };
}
const usd = (v) => `$${Math.round(v).toLocaleString('en-US')}`;

/**
 * Front MNQ contract to trade tonight: the nearest expiry more than rollDays calendar days away (the
 * desk holds nothing during the day, so a roll is just a different contract the next evening).
 * list: [{ conid, expirationDate: 20270319 | '20270319', ... }]
 */
function pickContract(list, todayYmd, rollDays = MNQ.rollDays) {
  const t0 = Date.parse(`${todayYmd}T00:00:00Z`);
  const ok = (Array.isArray(list) ? list : []).map((c) => {
    const e = String(c.expirationDate || c.ltd || '');
    const t = /^\d{8}$/.test(e) ? Date.parse(`${e.slice(0, 4)}-${e.slice(4, 6)}-${e.slice(6, 8)}T00:00:00Z`) : NaN;
    return { c, t };
  }).filter((x) => Number.isFinite(x.t) && (x.t - t0) / DAY > rollDays).sort((a, b) => a.t - b.t);
  return ok.length ? ok[0].c : null;
}

/* ------------------------------------------------------------------ backtest */
/**
 * Daily rows [{ date: 'YYYY-MM-DD', o, c }] (adjusted, oldest first) -> overnight returns net of venue
 * costs at `lev`. Holds are close of row i-1 to open of row i (consecutive trading days in the data).
 * rate: number (% a year, constant) or the RATE_BY_YEAR table (default).
 */
function backtest(rows, { lev = 1, venue = 'mnq', from = null, to = null, rate = RATE_BY_YEAR, gross = false } = {}) {
  const out = [];
  for (let i = 1; i < rows.length; i++) {
    const a = rows[i - 1], b = rows[i];
    if (from && a.date < from) continue;
    if (to && b.date > to) break;
    if (!(a.c > 0) || !(b.o > 0)) continue;
    const span = holdSpan(0, 0, a.date, b.date);
    span.hours = span.nights * 24 - 6.5;
    const r = b.o / a.c - 1;
    const rApr = typeof rate === 'number' ? rate : num(rate[+a.date.slice(0, 4)], 0);
    const cost = gross ? 0 : holdCost(venue, span, rApr);
    out.push({ date: a.date, exitDate: b.date, r, cost, net: lev * (r - cost), nights: span.nights });
  }
  return { holds: out, stats: stats(out.map((x) => x.net)), years: yearly(out) };
}
/** Daily-return statistics (252 sessions a year). */
function stats(rets) {
  const n = rets.length;
  if (!n) return null;
  let eq = 1, peak = 1, mdd = 0, gw = 0, gl = 0, wins = 0;
  for (const x of rets) { eq *= 1 + x; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq / peak - 1); if (x > 0) { gw += x; wins++; } else gl -= x; }
  const m = rets.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(rets.reduce((a, b) => a + (b - m) ** 2, 0) / n);
  const years = n / 252;
  return { n, total: eq - 1, cagr: eq ** (1 / years) - 1, vol: sd * Math.sqrt(252), sharpe: sd ? (m / sd) * Math.sqrt(252) : null, maxDD: mdd, winRate: wins / n, avgBp: m * 1e4, profitFactor: gl ? gw / gl : null };
}
function yearly(holds) {
  const y = {};
  for (const h of holds) { const k = h.date.slice(0, 4); y[k] = (y[k] ?? 1) * (1 + h.net); }
  return Object.fromEntries(Object.entries(y).map(([k, v]) => [k, v - 1]));
}

/**
 * Parses a daily OHLC CSV (Yahoo, Stooq, Alpaca exports): needs Date/Open/Close columns, any case.
 * Prefers "Adj Open"/"Adj Close" when present. Returns [{ date, o, c }] sorted, de-duplicated.
 */
function parseCsv(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new Error('the CSV has no rows');
  const head = lines[0].split(',').map((x) => x.trim().toLowerCase().replace(/[^a-z]/g, ''));
  const col = (...names) => names.map((n) => head.indexOf(n)).find((i) => i >= 0) ?? -1;
  const di = col('date', 'timestamp', 'time'), oi = col('adjopen', 'open'), ci = col('adjclose', 'close');
  if (di < 0 || oi < 0 || ci < 0) throw new Error(`the CSV needs Date, Open and Close columns (found: ${lines[0].slice(0, 80)})`);
  const by = new Map();
  for (const l of lines.slice(1)) {
    const f = l.split(',');
    const date = String(f[di] || '').trim().slice(0, 10);
    const o = Number(f[oi]), c = Number(f[ci]);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && o > 0 && c > 0) by.set(date, { date, o, c });
  }
  return [...by.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

module.exports = {
  SYMBOL, LEV_MAX, STRESS_GAP, CAP_MAX_USD, MAX_CONTRACTS, MNQ, VENUES, RATE_BY_YEAR, DEFAULTS,
  clampCfg, nyDate, holdSpan, holdFor, nextHold, holdCost, paperNotional, liveContracts, pickContract,
  backtest, stats, yearly, parseCsv,
};

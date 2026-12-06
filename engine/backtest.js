// Backtester: replays strategies over hourly Hyperliquid history with the same
// ledger (engine/paper.js), fees, funding, sizing and trade management as the
// paper desk. Built to the research rules in the architecture contract:
//
// - Data: every request goes through engine/net/http.js (weight budget, 429
//   backoff). A coin or funding range that cannot be loaded is a coverage gap in
//   the dataset manifest, never a silent zero (H8). Only closed bars are used:
//   the dataset is pinned to a UTC hour and the forming candle is excluded (MD-12).
// - Universe: point-in-time. At each weekly UTC rebalance the top N perps by
//   trailing 30-day notional volume are picked from every perp Hyperliquid lists,
//   delisted ones included, using only daily bars closed before that moment (BT-3).
// - Clock: decisions happen at bar closes on UTC multiples of everyH (phase p
//   means close times where (t/1h - p) % everyH == 0). Results are reported for
//   every phase with their mean and spread (H6, H7).
// - Fills (BT-4, BT-5): bars are resolved with the finest real intrabar data
//   cached (5m, then 15m; Hyperliquid serves the latest 5000 bars per interval and
//   the cache keeps what it has seen). Within a (sub-)bar the open is checked for
//   gaps first, then the adverse extreme, then the favourable one. Stops and
//   liquidations fill at the worse of the trigger and the open; partials at the
//   trigger; take-profits need price to trade at least one tick through the target
//   and are never taken in the bar the entry filled. Limit entries rest for the live
//   setting (limitTimeoutMin) and fill on the paper venue's rule (a trade-through of
//   >= 1 tick, tick from the coin's szDecimals) inside sub-bars fully within that window. Where no sub-hour data exists for the decision hour, the
//   limit entry is executed as a market order at the next open (taker fee and
//   slippage) and counted, because a fill cannot be verified at hourly resolution.
// - Funding: charged at each settlement hour on positions held at that instant,
//   on notional at that hour's open. Hours without a settled rate are counted.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const http = require('./net/http');
const { Paper, TAKER, tickSize: paperTick } = require('./paper');
const strategy = require('./strategy');
const { readJsonFile } = require('./store');

const HOUR = 3600e3;
const DAY = 864e5;
const TF = { '5m': 3e5, '15m': 9e5, '1h': HOUR, '1d': DAY };
// How far back Hyperliquid serves each interval (latest 5000 bars), with a margin.
const API_DEPTH_DAYS = { '5m': 17, '15m': 51, '1h': 206, '1d': 5000 };
const INTRABAR_TIERS = ['5m', '15m'];
const WARMUP_H = 340;              // closes kept for features (regime needs ~120)
const PAGE_BARS = 4000;            // stay under the 5000-bar response cap
const SLIP_EST = 0.0003;           // paper.js market-fill slippage, used for cost-aware sizing
const FUND_PAGE = 500;

const idle = () => new Promise((r) => setImmediate(r));

// ------------------------------------------------------------------ storage
let baseDir = null;
function setDir(d) {
  baseDir = d;
  for (const sub of ['history', path.join('research', 'cache'), path.join('research', 'datasets')]) fs.mkdirSync(path.join(d, sub), { recursive: true });
}
function needDir() { if (!baseDir) throw new Error('backtest.setDir(dataDir) has not been called'); return baseDir; }
const safeName = (coin) => String(coin).replace(/[^\w]/g, '_');
// Case-insensitive file systems: keep coins that differ only in case apart.
const cacheKey = (coin) => `${safeName(coin)}-${crypto.createHash('sha1').update(String(coin)).digest('hex').slice(0, 6)}`;

function readJson(file) {
  let txt;
  try { txt = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  try { return JSON.parse(txt); } catch (e) {
    // A damaged cache file is moved aside and reported, then rebuilt from the API.
    const q = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, q); } catch { /* best effort */ }
    log('warn', `Cache file ${path.basename(file)} was unreadable (${e.message}); moved to ${path.basename(q)} and refetching`);
    return null;
  }
}
function writeJsonAtomic(file, obj) {
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, typeof obj === 'string' ? obj : JSON.stringify(obj));
  fs.renameSync(tmp, file);
}

let logFn = () => {};
function setLogger(fn) { logFn = typeof fn === 'function' ? fn : () => {}; }
function log(level, msg) { try { logFn(level, msg); } catch { /* logging must not break research */ } }

// The Hyperliquid info call. Replaceable in tests; production always uses http.js.
let info = (body, opts) => http.hlInfo(body, opts);
function setInfo(fn) { info = fn || ((body, opts) => http.hlInfo(body, opts)); }

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); }
  });
  await Promise.all(workers);
  return out;
}

// ------------------------------------------------------------------ loaders
async function loadMeta() {
  const res = await info({ type: 'metaAndAssetCtxs' }, { weight: 20 });
  if (!Array.isArray(res) || !res[0] || !Array.isArray(res[0].universe)) throw new Error('Hyperliquid metaAndAssetCtxs returned an unexpected shape');
  const [meta, ctxs] = res;
  return meta.universe.map((u, i) => ({ coin: u.name, delisted: !!u.isDelisted, maxLev: +u.maxLeverage || 0, szDecimals: u.szDecimals, volUsd: ctxs && ctxs[i] ? +ctxs[i].dayNtlVlm || 0 : 0 }));
}

// Closed candles for [from, to) from the disk cache, topping it up from the API.
// Rows are [t, o, h, l, c, v, n]; a bar is included only when t + step <= to.
async function loadCandles(coin, tf, from, to, { refresh = true } = {}) {
  const step = TF[tf];
  if (!step) throw new Error(`unsupported interval ${tf}`);
  from = Math.floor(from / step) * step;
  to = Math.floor(to / step) * step;
  const file = path.join(needDir(), 'research', 'cache', `candles-${cacheKey(coin)}-${tf}.json`);
  const cache = readJson(file) || { v: 1, coin, tf, coveredFrom: null, coveredTo: null, bars: [] };
  const ranges = [];
  if (cache.coveredFrom == null) ranges.push([from, to]);
  else {
    if (from < cache.coveredFrom) ranges.push([from, cache.coveredFrom]);
    if (refresh && to > cache.coveredTo) ranges.push([cache.coveredTo, to]);
  }
  let requests = 0;
  if (ranges.length) {
    const got = new Map(cache.bars.map((b) => [b[0], b]));
    for (const [a, b] of ranges) {
      for (let s = a; s < b; s += PAGE_BARS * step) {
        const e = Math.min(b, s + PAGE_BARS * step);
        const raw = await info({ type: 'candleSnapshot', req: { coin, interval: tf, startTime: s, endTime: e - 1 } }, { weight: 20 + Math.ceil((e - s) / step / 60) });
        requests++;
        if (!Array.isArray(raw)) throw new Error(`candleSnapshot ${coin} ${tf}: unexpected response`);
        for (const k of raw) {
          const t = +k.t;
          if (t >= s && t + step <= e && t + step <= to) got.set(t, [t, +k.o, +k.h, +k.l, +k.c, +k.v, +k.n || 0]);
        }
      }
    }
    cache.bars = [...got.values()].sort((x, y) => x[0] - y[0]);
    cache.coveredFrom = cache.coveredFrom == null ? from : Math.min(cache.coveredFrom, from);
    cache.coveredTo = cache.coveredTo == null ? to : Math.max(cache.coveredTo, refresh ? to : cache.coveredTo);
    cache.fetchedAt = Date.now();
    writeJsonAtomic(file, cache);
  }
  const bars = cache.bars.filter((b) => b[0] >= from && b[0] + step <= to);
  return { bars, requests, coveredFrom: cache.coveredFrom, coveredTo: cache.coveredTo, firstBar: cache.bars.length ? cache.bars[0][0] : null, lastBar: cache.bars.length ? cache.bars[cache.bars.length - 1][0] : null };
}

// Settled hourly funding for [from, to). The rows file keeps the pre-existing
// shared format (array of [t, rate]); a sidecar records which range was fetched.
async function loadFunding(coin, from, to) {
  from = Math.floor(from / HOUR) * HOUR;
  to = Math.floor(to / HOUR) * HOUR;
  const dir = needDir();
  const file = path.join(dir, 'history', `funding-${safeName(coin)}.json`);
  const side = path.join(dir, 'research', 'cache', `funding-${cacheKey(coin)}.meta.json`);
  const rows = readJson(file) || [];
  const meta = readJson(side) || { coveredFrom: null, coveredTo: null };
  const ranges = [];
  if (meta.coveredFrom == null) ranges.push([from, to]);
  else {
    if (from < meta.coveredFrom) ranges.push([from, meta.coveredFrom]);
    if (to > meta.coveredTo) ranges.push([meta.coveredTo, to]);
  }
  let requests = 0;
  if (ranges.length) {
    const byHour = new Map(rows.map(([t, r]) => [Math.floor(t / HOUR) * HOUR, +r]));
    for (const [a, b] of ranges) {
      let start = a;
      while (start < b) {
        const page = await info({ type: 'fundingHistory', coin, startTime: start, endTime: b - 1 }, { weight: 20 + Math.ceil(FUND_PAGE / 20) });
        requests++;
        if (!Array.isArray(page)) throw new Error(`fundingHistory ${coin}: unexpected response`);
        for (const r of page) { const t = Math.floor(+r.time / HOUR) * HOUR; if (t >= a && t < b) byHour.set(t, +r.fundingRate); }
        if (page.length < FUND_PAGE) break;
        start = +page[page.length - 1].time + 1;
      }
    }
    // Merge with whatever another process may have written meanwhile.
    for (const [t, r] of readJson(file) || []) { const h = Math.floor(t / HOUR) * HOUR; if (!byHour.has(h)) byHour.set(h, +r); }
    writeJsonAtomic(file, [...byHour.entries()].sort((x, y) => x[0] - y[0]));
    writeJsonAtomic(side, { coveredFrom: meta.coveredFrom == null ? from : Math.min(meta.coveredFrom, from), coveredTo: meta.coveredTo == null ? to : Math.max(meta.coveredTo, to), fetchedAt: Date.now() });
    const out = [];
    for (const [t, r] of byHour) if (t >= from && t < to) out.push([t, r]);
    return { rows: out.sort((x, y) => x[0] - y[0]), requests };
  }
  const out = [];
  for (const [t, r] of rows) { const h = Math.floor(t / HOUR) * HOUR; if (h >= from && h < to) out.push([h, +r]); }
  return { rows: out.sort((x, y) => x[0] - y[0]), requests };
}

// News scores the desk recorded itself (history/snap-*.jsonl, one line per hour:
// { t, c: { coin: [px, fundingApr, oiM, news, whale, imbalance, score, regime] } }).
function recordedSnapshots(from = 0, to = Infinity) {
  const dir = path.join(needDir(), 'history');
  const out = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((x) => /^snap-.*\.jsonl$/.test(x)).sort(); } catch { return out; }
  let bad = 0;
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line) continue;
      try { const s = JSON.parse(line); if (s.t >= from && s.t < to && s.c) out.push(s); } catch { bad++; }
    }
  }
  if (bad) log('warn', `Recorder history: ${bad} damaged line(s) skipped`);
  return out.sort((a, b) => a.t - b.t);
}

// ------------------------------------------------------------------ universe
// Point-in-time universe from daily bars. daily: { coin: [[t,o,h,l,c,v,n]] }.
// At each rebalance R (UTC multiples of rebalanceH) the top N by notional volume
// (base volume x close) over the lookback days that closed before R, among coins
// that traded on the day before R and have at least minDays bars in the lookback.
function universeSchedule(daily, { from, to, topN = 12, rebalanceH = 168, lookbackDays = 30, minDays = 7 }) {
  const stepMs = rebalanceH * HOUR;
  const sched = [];
  for (let R = Math.floor(from / stepMs) * stepMs; R < to; R += stepMs) {
    const lo = R - lookbackDays * DAY;
    const ranked = [];
    for (const [coin, bars] of Object.entries(daily)) {
      let ntl = 0, n = 0, tradedYesterday = false;
      for (const b of bars) {
        if (b[0] < lo || b[0] + DAY > R) continue;
        ntl += b[5] * b[4]; n++;
        if (b[0] === R - DAY && b[5] > 0) tradedYesterday = true;
      }
      if (n >= minDays && tradedYesterday && ntl > 0) ranked.push([coin, ntl]);
    }
    ranked.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    sched.push({ t: R, coins: ranked.slice(0, topN).map((x) => x[0]), ntlUsd: ranked.slice(0, topN).map((x) => Math.round(x[1])) });
  }
  return sched;
}

function universeAt(data, t) {
  const s = data.schedule;
  let lo = 0, hi = s.length - 1, k = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (s[m].t <= t) { k = m; lo = m + 1; } else hi = m - 1; }
  return k < 0 ? [] : s[k].coins;
}

// ------------------------------------------------------------------ dataset
// prepare(): loads (or reloads from a snapshot) everything a simulation needs and
// returns the built dataset. opts:
//   days (tradeable days), end (pinned close time, UTC hour; default last closed hour),
//   universe { topN, rebalanceH, lookbackDays } (default point-in-time top 12) or coins [fixed list],
//   intrabar (default true), funding (default true), snapshot (hash to rerun exactly),
//   saveSnapshot (default true), now (server time), onProgress(msg)
async function prepare(opts = {}, onProgress = () => {}) {
  if (typeof opts.onProgress === 'function') onProgress = opts.onProgress;
  if (opts.snapshot) {
    const raw = loadSnapshot(opts.snapshot);
    // The file name is the content hash: a damaged or edited snapshot is refused, not rerun.
    const h = hashRaw(raw);
    if (!h.startsWith(String(opts.snapshot))) throw Object.assign(new Error(`Dataset snapshot ${String(opts.snapshot).slice(0, 12)} failed its integrity check (content hash ${h.slice(0, 12)})`), { code: 'SNAPSHOT_HASH' });
    raw.snapshot = h;
    onProgress(`Loaded dataset snapshot ${h.slice(0, 12)}`);
    return buildDataset(raw);
  }
  const now = opts.now || Date.now();
  const end = opts.end ? Math.floor(opts.end / HOUR) * HOUR : Math.floor((now - 60e3) / HOUR) * HOUR;
  const days = Math.max(1, +opts.days || 90);
  const from = end - days * DAY;
  const dataFrom = from - WARMUP_H * HOUR;
  const errors = [];
  const req = { meta: 0, daily: 0, h1: 0, intrabar: 0, funding: 0 };
  const fail = (coin, what, e) => { errors.push({ coin, what, message: String(e && e.message || e).slice(0, 200), status: e && e.status || null }); };

  onProgress('Loading the Hyperliquid perp list (live and delisted)');
  const meta = await loadMeta();
  req.meta++;
  const metaBy = Object.fromEntries(meta.map((m) => [m.coin, m]));
  let schedule, universe;
  if (Array.isArray(opts.coins) && opts.coins.length) {
    const coins = opts.coins.filter((c) => metaBy[c]);
    for (const c of opts.coins) if (!metaBy[c]) fail(c, 'meta', 'not listed on Hyperliquid');
    schedule = [{ t: dataFrom, coins }];
    universe = { mode: 'fixed', coins, bias: 'Fixed coin list supplied by the caller: survivorship and selection bias are NOT addressed for this run.' };
  } else {
    const u = { topN: 12, rebalanceH: 168, lookbackDays: 30, ...(opts.universe || {}) };
    const dFrom = Math.floor((from - (u.lookbackDays + 2) * DAY) / DAY) * DAY;
    const dTo = Math.floor(end / DAY) * DAY;
    const daily = {};
    let n = 0;
    await pool(meta, 4, async (m) => {
      try {
        // A delisted perp whose cache already ends well before `dTo` will not trade again: no top-up.
        const file = path.join(needDir(), 'research', 'cache', `candles-${cacheKey(m.coin)}-1d.json`);
        let refresh = true;
        if (m.delisted) { const c = readJson(file); if (c && c.coveredTo && c.coveredTo >= dFrom && (c.bars.length ? c.bars[c.bars.length - 1][0] < c.coveredTo - 3 * DAY : true)) refresh = false; }
        const r = await loadCandles(m.coin, '1d', dFrom, dTo, { refresh });
        req.daily += r.requests;
        if (r.bars.length) daily[m.coin] = r.bars;
      } catch (e) { fail(m.coin, 'daily candles', e); }
      if (++n % 25 === 0) onProgress(`Ranking the point-in-time universe: daily volume ${n}/${meta.length} perps`);
    });
    schedule = universeSchedule(daily, { from, to: end, ...u });
    universe = {
      mode: 'point-in-time', topN: u.topN, rebalanceH: u.rebalanceH, lookbackDays: u.lookbackDays,
      candidates: meta.length, candidatesDelisted: meta.filter((m) => m.delisted).length, candidatesWithHistory: Object.keys(daily).length,
      bias: 'Candidates are every perp in the current Hyperliquid meta list, which still names delisted perps; perps removed from that list, and delisted perps whose candles Hyperliquid no longer serves, cannot be included. Volume is daily base volume x close (an approximation of notional).',
    };
  }
  const union = [...new Set(schedule.flatMap((s) => s.coins))].sort();
  const coins = {};
  let n = 0;
  await pool(union, 4, async (coin) => {
    const m = metaBy[coin] || {};
    const entry = { maxLev: m.maxLev || null, szDecimals: Number.isInteger(m.szDecimals) ? m.szDecimals : null, delisted: !!m.delisted, h1: [], ib: {}, funding: [] };
    coins[coin] = entry;
    try { const r = await loadCandles(coin, '1h', dataFrom, end); entry.h1 = r.bars; req.h1 += r.requests; } catch (e) { fail(coin, '1h candles', e); }
    if (opts.intrabar !== false) {
      for (const tf of INTRABAR_TIERS) {
        try {
          // Only ask the API for what it can still serve (the latest 5000 bars, counted from the
          // coin's last trade for delisted perps); older cached bars are kept and used.
          const ref = m.delisted && entry.h1.length ? Math.min(end, entry.h1[entry.h1.length - 1][0] + HOUR) : end;
          const apiFrom = Math.max(from, ref - API_DEPTH_DAYS[tf] * DAY);
          const r = await loadCandles(coin, tf, apiFrom, end, { refresh: !m.delisted || !entry.h1.length || entry.h1[entry.h1.length - 1][0] > end - 2 * DAY });
          req.intrabar += r.requests;
          const cached = await loadCandles(coin, tf, Math.max(from, r.coveredFrom ?? from), end, { refresh: false });
          entry.ib[tf] = cached.bars;
        } catch (e) { fail(coin, `${tf} candles`, e); }
      }
    }
    if (opts.funding !== false) {
      try { const r = await loadFunding(coin, from - 2 * HOUR, end); entry.funding = r.rows; req.funding += r.requests; } catch (e) { fail(coin, 'funding', e); }
    }
    onProgress(`Loading price and funding history ${++n}/${union.length}: ${coin}`);
  });

  const news = {};
  let newsHours = 0;
  // An hour counts as covered only if the recorder stored at least one real news value
  // (null = unknown, never 0: MD-4).
  for (const s of recordedSnapshots(from - HOUR, end)) {
    let any = false;
    for (const [coin, v] of Object.entries(s.c)) {
      if (!Array.isArray(v) || v[3] == null || v[3] === '' || !Number.isFinite(+v[3])) continue;
      (news[coin] || (news[coin] = [])).push([Math.floor(s.t / HOUR) * HOUR, +v[3]]);
      any = true;
    }
    if (any) newsHours++;
  }

  const raw = {
    v: 1, createdAt: Date.now(), end, from, dataFrom, days,
    source: 'Hyperliquid info API (metaAndAssetCtxs, candleSnapshot 1d/1h/15m/5m, fundingHistory) via engine/net/http.js; news from the desk recorder',
    universe, schedule, coins: sortKeys(coins), news: sortKeys(news), newsHours, errors, requests: req,
  };
  if (opts.saveSnapshot !== false) {
    try { raw.snapshot = saveSnapshot(raw); } catch (e) { log('warn', `Dataset snapshot not saved: ${e.message}`); }
  }
  return buildDataset(raw);
}

function sortKeys(o) { return Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]])); }

// Content hash over everything that drives a simulation or its verdicts: bars, funding,
// venue parameters (max leverage, size decimals, delisted), the universe and how it was
// chosen, recorded news and its coverage (decides whether news is used), and the load
// errors (decide manifest.complete, and with it every gate).
function hashRaw(raw) {
  const h = crypto.createHash('sha256');
  const u = raw.universe || {};
  h.update(JSON.stringify({
    end: raw.end, from: raw.from, dataFrom: raw.dataFrom, schedule: raw.schedule.map((s) => [s.t, s.coins]),
    universe: [u.mode || null, u.topN ?? null, u.rebalanceH ?? null, u.lookbackDays ?? null],
    newsHours: raw.newsHours || 0,
    errors: (raw.errors || []).map((e) => [e.coin ?? null, e.what ?? null, e.status ?? null]),
  }));
  for (const coin of Object.keys(raw.coins).sort()) {
    const c = raw.coins[coin];
    h.update(coin);
    h.update(JSON.stringify(c.h1));
    for (const tf of Object.keys(c.ib || {}).sort()) h.update(tf + JSON.stringify(c.ib[tf]));
    h.update(JSON.stringify(c.funding));
    h.update(JSON.stringify([c.maxLev ?? null, c.szDecimals ?? null, !!c.delisted]));
  }
  for (const coin of Object.keys(raw.news || {}).sort()) h.update('n' + coin + JSON.stringify(raw.news[coin]));
  return h.digest('hex');
}

// Retention (each snapshot is several MB): the SNAPSHOT_KEEP most recently used ones,
// plus those the scheduler pins in datasets/pins.json (jobs that must stay reproducible),
// newest pin first, up to SNAPSHOT_PIN_BUDGET_MB.
const SNAPSHOT_KEEP = 6;
const SNAPSHOT_PIN_BUDGET_MB = 600;

function readPins(dir) {
  // REL-3: an unparseable pin list is moved aside (not left to fail on every read) and reported.
  const r = readJsonFile(path.join(dir, 'pins.json'));
  if (r.state === 'ok') { const j = r.data; return j && Array.isArray(j.pins) ? j.pins.filter((p) => p && /^[0-9a-f]{16,64}$/.test(String(p.hash))) : []; }
  if (r.state !== 'missing') log('warn', `Snapshot pin list unreadable (${r.error})${r.quarantined ? '; moved to ' + path.basename(r.quarantined) : ''}; only the most recent snapshots are protected`);
  return [];
}

function pruneSnapshots(dir, { keep = SNAPSHOT_KEEP, budgetMb = SNAPSHOT_PIN_BUDGET_MB, protect = null } = {}) {
  const all = fs.readdirSync(dir).filter((f) => f.endsWith('.json.gz')).map((f) => {
    const st = fs.statSync(path.join(dir, f));
    return { f, hash: f.slice(0, -'.json.gz'.length), m: st.mtimeMs, size: st.size };
  }).sort((a, b) => b.m - a.m);
  const keepSet = new Set(all.slice(0, keep).map((x) => x.f));
  if (protect) for (const x of all) if (x.hash === protect) keepSet.add(x.f);
  const pinT = new Map();
  for (const p of readPins(dir)) pinT.set(p.hash, Math.max(pinT.get(p.hash) || 0, +p.t || 0));
  let used = 0;
  for (const x of all.filter((y) => pinT.has(y.hash)).sort((a, b) => pinT.get(b.hash) - pinT.get(a.hash))) {
    if (used + x.size > budgetMb * 1048576) continue;
    used += x.size; keepSet.add(x.f);
  }
  const removed = [];
  for (const x of all) if (!keepSet.has(x.f)) { try { fs.unlinkSync(path.join(dir, x.f)); removed.push(x.hash); } catch { /* ignore */ } }
  return removed;
}

function saveSnapshot(raw, keep = SNAPSHOT_KEEP) {
  const hash = hashRaw(raw);
  const dir = path.join(needDir(), 'research', 'datasets');
  const file = path.join(dir, `${hash}.json.gz`);
  if (!fs.existsSync(file)) {
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify({ ...raw, snapshot: undefined })));
    fs.renameSync(tmp, file);
  } else {
    // Reused: it counts as recent again.
    try { const t = new Date(); fs.utimesSync(file, t, t); } catch { /* best effort */ }
  }
  pruneSnapshots(dir, { keep, protect: hash });
  return hash;
}

function loadSnapshot(hash) {
  if (!/^[0-9a-f]{16,64}$/.test(String(hash))) throw new Error('invalid snapshot hash');
  const dir = path.join(needDir(), 'research', 'datasets');
  const f = fs.readdirSync(dir).find((x) => x.startsWith(hash) && x.endsWith('.json.gz'));
  if (!f) throw new Error(`Dataset snapshot ${hash.slice(0, 12)} is no longer stored`);
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, f))).toString('utf8'));
}

function series(rows, step, t0, n) {
  const o = new Float64Array(n).fill(NaN), h = new Float64Array(n).fill(NaN), l = new Float64Array(n).fill(NaN), c = new Float64Array(n).fill(NaN), v = new Float64Array(n).fill(NaN);
  for (const r of rows) {
    const i = Math.round((r[0] - t0) / step);
    if (i < 0 || i >= n) continue;
    o[i] = r[1]; h[i] = r[2]; l[i] = r[3]; c[i] = r[4]; v[i] = r[5];
  }
  return { t0, n, step, o, h, l, c, v };
}

// Builds the in-memory dataset and its manifest from raw inputs (fresh or snapshot).
function buildDataset(raw) {
  const { end, from, dataFrom } = raw;
  const nH = Math.max(0, Math.round((end - dataFrom) / HOUR));
  const coins = {};
  const manifestCoins = {};
  const hash = hashRaw(raw);
  const schedule = raw.schedule.slice().sort((a, b) => a.t - b.t);
  const data = { schedule };
  // Hours each coin spends in the universe during the trading window (bar index i = the
  // bar that closes at the decision time where the coin is a member).
  const inUHours = {};
  const inUIdx = {};
  for (let t = from; t < end; t += HOUR) {
    const i = Math.round((t - dataFrom) / HOUR);
    for (const c of universeAt(data, t + HOUR)) {
      inUHours[c] = (inUHours[c] || 0) + 1;
      (inUIdx[c] || (inUIdx[c] = new Uint8Array(nH)))[i] = 1;
    }
  }

  for (const [coin, rc] of Object.entries(raw.coins)) {
    const s = series(rc.h1 || [], HOUR, dataFrom, nH);
    // Compact closes (present bars only) with a position map, for fast feature windows.
    const cpos = new Int32Array(nH).fill(-1);
    const closes = [];
    for (let i = 0; i < nH; i++) if (!Number.isNaN(s.c[i])) { cpos[i] = closes.length; closes.push(s.c[i]); }
    const ib = [];
    for (const tf of INTRABAR_TIERS) {
      const rows = (rc.ib && rc.ib[tf]) || [];
      if (!rows.length) continue;
      const step = TF[tf];
      const t0 = Math.floor(rows[0][0] / HOUR) * HOUR;
      const n = Math.round((end - t0) / step);
      ib.push({ tf, ...series(rows, step, t0, n), first: rows[0][0], last: rows[rows.length - 1][0], count: rows.length });
    }
    const fund = new Map((rc.funding || []).map(([t, r]) => [t, r]));
    coins[coin] = { coin, ...s, cpos, closes: Float64Array.from(closes), ib, fund, maxLev: rc.maxLev, szDecimals: rc.szDecimals ?? null, delisted: rc.delisted, feat: new Array(nH) };

    // Coverage over the trading window. Expected: every hour from the coin's first to last
    // available bar, and every hour the coin was in the universe outside that span (a
    // universe member with no bars there is a gap, not "fully covered"). The one exception
    // is a delisted perp after its last bar: it no longer trades.
    const present = [];
    for (let i = 0; i < nH; i++) if (!Number.isNaN(s.c[i])) present.push(i);
    const firstI = present.length ? present[0] : -1, lastI = present.length ? present[present.length - 1] : -1;
    const trI0 = Math.round((from - dataFrom) / HOUR);
    const uIdx = inUIdx[coin];
    let exp1h = 0, got1h = 0, expF = 0, gotF = 0, uncoveredU = 0;
    for (let i = trI0; i < nH; i++) {
      const inSpan = firstI >= 0 && i >= firstI && i <= lastI;
      const inU = !!(uIdx && uIdx[i]);
      if (!inSpan && !(inU && !(rc.delisted && lastI >= 0 && i > lastI))) continue;
      exp1h++;
      if (!Number.isNaN(s.c[i])) got1h++;
      else if (inU && !inSpan) uncoveredU++;
      const t = dataFrom + i * HOUR;
      if (rc.funding) { expF++; if (fund.has(t)) gotF++; }
    }
    const ibCov = {};
    for (const x of ib) ibCov[x.tf] = { bars: x.count, from: x.first, to: x.last + x.step };
    manifestCoins[coin] = {
      bars1h: present.length, expected1h: exp1h, missing1h: exp1h - got1h, first: firstI >= 0 ? dataFrom + firstI * HOUR : null, last: lastI >= 0 ? dataFrom + lastI * HOUR : null,
      warmupBars: present.filter((i) => i < trI0).length, intrabar: ibCov,
      funding: { rows: gotF, expected: expF, coverage: expF ? +(gotF / expF).toFixed(4) : null },
      inUniverseHours: inUHours[coin] || 0, inUniverseWithoutBars: uncoveredU, delisted: !!rc.delisted, maxLev: rc.maxLev, szDecimals: rc.szDecimals ?? null,
    };
  }
  // Recorded news: used only when it covers essentially the whole trading window.
  const news = {};
  for (const [coin, rows] of Object.entries(raw.news || {})) news[coin] = new Map(rows);
  const tradeHours = Math.round((end - from) / HOUR);
  const newsCov = tradeHours ? Math.min(1, (raw.newsHours || 0) / tradeHours) : 0;
  const newsUsed = newsCov >= 0.95;

  const warnings = [];
  const uCoins = Object.keys(inUHours);
  let exp = 0, got = 0, fExp = 0, fGot = 0;
  const noBars = [];
  for (const c of uCoins) {
    const m = manifestCoins[c];
    if (!m) { warnings.push(`${c} was in the universe but has no hourly data`); noBars.push(c); continue; }
    exp += m.expected1h; got += m.expected1h - m.missing1h;
    fExp += m.funding.expected; fGot += m.funding.rows;
    if (m.expected1h && m.expected1h === m.missing1h) { noBars.push(c); warnings.push(`${c} was in the universe for ${m.inUniverseHours} hours but Hyperliquid returned no hourly bars for the window`); }
    else if (m.inUniverseWithoutBars) warnings.push(`${c}: ${m.inUniverseWithoutBars} in-universe hours fall outside the span of bars Hyperliquid returned`);
    if (m.expected1h && m.missing1h / m.expected1h > 0.01) warnings.push(`${c}: ${m.missing1h} of ${m.expected1h} hourly bars missing`);
    if (m.funding.expected && m.funding.coverage < 0.99) warnings.push(`${c}: funding covers ${(m.funding.coverage * 100).toFixed(1)}% of hours`);
    if (m.warmupBars < 120 && m.first != null && m.first < from) warnings.push(`${c}: only ${m.warmupBars} warm-up bars before the window`);
  }
  if (!newsUsed) warnings.push(`News excluded: the recorder covers ${(newsCov * 100).toFixed(1)}% of the window's hours (needs 95%). News weights are zeroed in every profile for this run.`);
  if (raw.universe && raw.universe.mode === 'fixed') warnings.push(raw.universe.bias);
  const errors = raw.errors || [];
  const ibHours = (() => {
    let tot = 0, have = 0;
    for (const c of uCoins) {
      const cd = coins[c];
      if (!cd) continue;
      for (let t = from; t < end; t += HOUR) { tot++; if (hasSubBars(cd, t)) have++; }
    }
    return tot ? +(have / tot).toFixed(4) : 0;
  })();
  const coverage = { bars1h: exp ? +(got / exp).toFixed(4) : 0, funding: fExp ? +(fGot / fExp).toFixed(4) : 0, intrabarHours: ibHours };
  const complete = errors.length === 0 && noBars.length === 0 && coverage.bars1h >= 0.99 && coverage.funding >= 0.99;

  const T = [];
  for (let i = 0; i < nH; i++) T.push(dataFrom + i * HOUR);
  const manifest = {
    v: 1, hash, snapshot: raw.snapshot || null, createdAt: raw.createdAt, source: raw.source,
    range: { dataFrom, from, end, tradeableDays: +((end - from) / DAY).toFixed(2), warmupH: WARMUP_H, pinned: true },
    universe: { ...(raw.universe || {}), rebalances: schedule.length, members: uCoins.length, schedule: schedule.map((s) => ({ t: s.t, coins: s.coins })) },
    coins: manifestCoins, coverage, news: { hours: raw.newsHours || 0, coverage: +newsCov.toFixed(4), used: newsUsed },
    errors, warnings, complete, requests: raw.requests || null,
  };
  return Object.assign(data, {
    manifest, coins, T, dataFrom, tradeFrom: from, tradeTo: end - HOUR, end, news, newsUsed, schedule,
  });
}

// ------------------------------------------------------------------ bar access
function barAt(cd, t) {
  const i = (t - cd.t0) / HOUR;
  if (i < 0 || i >= cd.n || Number.isNaN(cd.c[i])) return null;
  return { t, o: cd.o[i], h: cd.h[i], l: cd.l[i], c: cd.c[i] };
}
function lastCloseAt(cd, t) {
  for (let i = Math.min(cd.n - 1, Math.floor((t - cd.t0) / HOUR)); i >= 0; i--) if (!Number.isNaN(cd.c[i])) return cd.c[i];
  return null;
}
function hasSubBars(cd, t) {
  for (const x of cd.ib) {
    const i0 = (t - x.t0) / x.step, k = HOUR / x.step;
    if (i0 < 0 || i0 + k > x.n) continue;
    let ok = true;
    for (let j = 0; j < k; j++) if (Number.isNaN(x.c[i0 + j])) { ok = false; break; }
    if (ok) return true;
  }
  return false;
}
// The finest complete set of real sub-bars covering hour t, or null.
function subBars(cd, t) {
  for (const x of cd.ib) {
    const i0 = (t - x.t0) / x.step;
    const k = HOUR / x.step;
    if (i0 < 0 || i0 + k > x.n) continue;
    let ok = true;
    for (let j = 0; j < k; j++) if (Number.isNaN(x.c[i0 + j])) { ok = false; break; }
    if (!ok) continue;
    const out = new Array(k);
    for (let j = 0; j < k; j++) out[j] = { t: t + j * x.step, o: x.o[i0 + j], h: x.h[i0 + j], l: x.l[i0 + j], c: x.c[i0 + j], step: x.step };
    return out;
  }
  return null;
}

// Features at decision time D from the bar that closed at D (open D - 1h). Cached per coin and hour.
function featAt(data, coin, D) {
  const cd = data.coins[coin];
  if (!cd) return null;
  const i = (D - HOUR - cd.t0) / HOUR;
  if (i < 0 || i >= cd.n || cd.cpos[i] < 0) return null;
  let f = cd.feat[i];
  if (f === undefined) {
    const p = cd.cpos[i];
    f = strategy.features(cd.closes.subarray(Math.max(0, p - WARMUP_H + 1), p + 1));
    cd.feat[i] = f;
  }
  return f;
}

// Signal rows at decision time D for the given coins. Funding is the last
// settlement known at D (stamped D - 1h); missing funding stays null. When the
// dataset uses recorded news, an hour the recorder did not capture for this coin
// is unknown (parts.news null, so a news-weighted score is skipped), never 0.
// Without usable news history every profile has its news weight zeroed.
function rowsAt(data, D, coins, preds = null) {
  const rows = [];
  for (const coin of coins) {
    const f = featAt(data, coin, D);
    if (!f) continue;
    const cd = data.coins[coin];
    const fr = cd.fund.has(D - HOUR) ? cd.fund.get(D - HOUR) : null;
    const known = !!(data.news[coin] && data.news[coin].has(D - HOUR));
    // An hour without a recorded news value is unknown (null). Without usable news history
    // every news weight is zeroed, so the unknown value never enters a score.
    const parts = strategy.parts(f, { chg24h: f.r24h, fundingApr: fr == null ? null : fr * 24 * 365 * 100 }, known ? data.news[coin].get(D - HOUR) : null);
    rows.push({ coin, feat: f, parts, newsKnown: known, ms: preds && preds.has(coin + '|' + D) ? preds.get(coin + '|' + D) : undefined });
  }
  return rows;
}

// News weights are zeroed when the dataset has no usable news history (QUANT-2).
function withoutNews(P) {
  if (P.kind === 'adaptive') return { ...P, trend: { ...P.trend, news: 0 }, chop: { ...P.chop, news: 0 } };
  if (P.w) return { ...P, w: { ...P.w, news: 0 } };
  return P;
}

const onClock = (D, every, phase) => (((D / HOUR - phase) % every) + every) % every === 0;

// ------------------------------------------------------------------ simulator
const DEFAULT_CFG = {
  mgmt: { breakeven: true, partial: true, trail: true }, riskPct: 1, marginPct: 10, maxPositions: 5, lev: 3, startEquity: 10000,
  everyH: strategy.PACE.rulesEveryMin / 60, phase: 0, cooldownH: strategy.PACE.cooldownH, stopMult: strategy.PACE.stopMult, minStop: strategy.PACE.minStop,
  maxHoldH: strategy.PACE.maxHoldH, tpMult: 2.5, entry: 'limit', limitTimeoutMin: 20, gate: true, maxMarginFrac: 0.8,
};

const nullStore = { load: () => null, save() {}, writeNow() {} };

// Replays one profile on one clock phase. cfg as DEFAULT_CFG plus tradeFrom/tradeTo
// (bar open times), weights, record (keep the decision log).
function simulate(P, cfgIn, data, preds = null) {
  if (typeof P === 'string') {
    if (!strategy.PROFILES[P]) throw new Error(`unknown profile ${P}`);
    P = strategy.PROFILES[P];
  }
  const cfg = { ...DEFAULT_CFG, ...cfgIn, mgmt: { ...DEFAULT_CFG.mgmt, ...(cfgIn && cfgIn.mgmt) } };
  if (!data.newsUsed) P = withoutNews(P);
  let weights = cfg.weights || strategy.FIXED_WEIGHTS.w;
  if (!data.newsUsed) weights = { ...weights, news: 0 };
  const every = Math.max(1, Math.round(cfg.everyH));
  const phase = (((cfg.phase || 0) % every) + every) % every;
  const from = Math.max(cfg.tradeFrom != null ? Math.ceil(cfg.tradeFrom / HOUR) * HOUR : data.tradeFrom, data.tradeFrom);
  const to = Math.min(cfg.tradeTo != null ? Math.floor(cfg.tradeTo / HOUR) * HOUR : data.tradeTo, data.tradeTo);
  if (to < from) throw new Error('empty simulation window');
  // Isolated-margin liquidation price with the coin's maintenance rate (half of 1 / max
  // leverage, Hyperliquid's base tier): the ledger records the same price the simulator triggers on.
  const liq = (coin, side, entry, size, margin, lev) => {
    const ml = (data.coins[coin] && data.coins[coin].maxLev) || lev;
    const l = 0.5 / ml, dir = side === 'long' ? 1 : -1;
    const px = (entry - dir * margin / size) / (1 - dir * l);
    return px > 0 ? px : null;
  };
  const tickOf = (coin, px) => paperTick(px, data.coins[coin] ? data.coins[coin].szDecimals : null) || 0;
  const book = new Paper(nullStore, cfg.startEquity, 'bt', { maxTrades: 1e9, maxCurve: 1e9, liq, fundingTail: false });
  book.s.curve = [{ t: from, v: cfg.startEquity }];
  const mgmt = cfg.mgmt;
  const cool = (P.cooldownH != null ? P.cooldownH : cfg.cooldownH || 0) * HOUR;
  const lastExit = {};
  const mids = {};
  const st = { decisions: 0, ordersPlaced: 0, filled: 0, missed: 0, unresolved: 0, coarseMarketEntries: 0, marketEntries: 0, positionHours: 0, missingFundingHours: 0,
    coarseHours: 0, intrabarHours: 0, skippedIncomplete: 0, predRows: 0, predMissing: 0, gapFills: 0, liquidations: 0, exits: {} };
  const log = cfg.record ? [] : null;
  const curve = [[from, cfg.startEquity]];
  let peak = cfg.startEquity, maxDD = 0, maxDDClose = 0, inMarket = 0, hours = 0;
  let pending = [];         // market actions executed at the next bar open
  const meta = new Map();   // per position: liquidation price and entry sub-bar

  const closePos = (coin, px, reason, t) => {
    const tr = book.close(coin, px, reason, t);
    if (tr) { lastExit[coin] = t; st.exits[reason] = (st.exits[reason] || 0) + 1; meta.delete(coin); }
    return tr;
  };
  const opened = (coin, pos, t, viaSub) => {
    meta.set(coin, { liq: pos.liqPx || null, openedSub: viaSub });
  };

  // Manages one position through one (sub-)bar. entrySub: the position was opened
  // inside this sub-bar, so only the adverse side is checked (no TP in the entry bar).
  const manage = (p, s, entrySub) => {
    const coin = p.coin, long = p.side === 'long', dir = long ? 1 : -1;
    const mm = meta.get(coin);
    const m = mm && mm.liq > 0 ? mm : null;   // no liquidation check without a valid price
    const adverse = long ? s.l : s.h, fav = long ? s.h : s.l;
    const beyond = (px, lvl) => (long ? px <= lvl : px >= lvl);
    const stopReason = p.trail ? 'trailing_stop' : p.be ? 'breakeven' : 'stop';
    if (!entrySub && m && beyond(s.o, m.liq)) { st.gapFills++; st.liquidations++; return closePos(coin, s.o, 'liquidated', s.t); }
    if (!entrySub && beyond(s.o, p.stop)) { st.gapFills++; return closePos(coin, s.o, stopReason, s.t); }
    // Intrabar: whichever level price reaches first. Liquidation comes first only when it
    // sits closer to the price than the stop does.
    if (m && beyond(p.stop, m.liq) && beyond(adverse, m.liq)) { st.liquidations++; return closePos(coin, m.liq, 'liquidated', s.t); }
    if (beyond(adverse, p.stop)) return closePos(coin, p.stop, stopReason, s.t);
    p.mae = Math.min(p.mae, (adverse / p.entry - 1) * 100 * dir);
    if (entrySub) { p.mark = s.c; return null; }
    p.mfe = Math.max(p.mfe, (fav / p.entry - 1) * 100 * dir);
    const lvl = (k) => p.entry + dir * k * p.risk;
    const reach = (k) => (fav - lvl(k)) * dir >= 0;
    if (mgmt.breakeven && !p.be && reach(1)) { p.be = true; const ns = p.entry * (1 + dir * 0.001); if ((ns - p.stop) * dir > 0) p.stop = ns; }
    if (mgmt.partial && !p.part && reach(1.5)) { p.part = true; book.reduce(coin, 0.5, lvl(1.5)); }
    if ((fav - (p.best || p.entry)) * dir > 0) p.best = fav;
    if (mgmt.trail && reach(2)) {
      const ts = p.best - dir * p.risk * 1.2;
      if ((ts - p.stop) * dir > 0) p.stop = ts;
      p.trail = true;
    }
    // Targets rest on the book: filled only when price trades at least one tick through them
    // (stricter than the live paper book, which takes the touch; a bar extreme is one print).
    const tick = tickOf(coin, p.tp);
    if (!p.trail && (long ? fav >= p.tp + tick : fav <= p.tp - tick)) return closePos(coin, p.tp, 'take_profit', s.t);
    p.mark = s.c;
    return null;
  };

  for (let t = from; t <= to; t += HOUR) {
    const held = Object.keys(book.s.positions);
    // 1. funding settles at t on positions held at that instant, valued at this hour's open
    for (const coin of held) {
      const cd = data.coins[coin];
      const bar = barAt(cd, t);
      const p = book.s.positions[coin];
      if (bar) p.mark = bar.o;
      st.positionHours++;
      if (cd.fund.has(t)) book.fund({ [coin]: cd.fund.get(t) });
      else st.missingFundingHours++;
    }
    // 2. market actions decided at the previous close execute at this open
    const still = [];
    for (const a of pending) {
      const bar = barAt(data.coins[a.coin], t);
      if (!bar) { if (a.kind === 'close') still.push(a); continue; } // no trades this hour: try the next one
      if (a.kind === 'close') { if (book.s.positions[a.coin]) closePos(a.coin, bar.o, a.reason, t); }
      else if (!book.s.positions[a.coin]) {
        const r = book.open(a.order, bar.o, t);
        if (r.ok) { opened(a.coin, r.position, t, t); st.marketEntries++; if (a.coarse) st.coarseMarketEntries++; }
      }
    }
    pending = still;
    // 3. intrabar: resting orders and open positions, coin by coin
    const active = new Set([...Object.keys(book.s.positions), ...book.s.orders.map((o) => o.coin)]);
    for (const coin of [...active].sort()) {
      const cd = data.coins[coin];
      const bar = barAt(cd, t);
      if (!bar) {
        // no trades in this coin this hour: orders that expire within it lapse unfilled
        book.s.orders = book.s.orders.filter((o) => { if (o.coin === coin && o.expires <= t + HOUR) { st.missed++; return false; } return true; });
        continue;
      }
      let subs = subBars(cd, t);
      const coarse = !subs;
      if (coarse) { subs = [{ t, o: bar.o, h: bar.h, l: bar.l, c: bar.c, step: HOUR }]; st.coarseHours++; } else st.intrabarHours++;
      for (const s of subs) {
        const oi = book.s.orders.findIndex((o) => o.coin === coin);
        if (oi >= 0) {
          const o = book.s.orders[oi];
          const dropOrder = () => book.s.orders.splice(oi, 1);
          if (s.t >= o.expires) { dropOrder(); st.missed++; }
          else if (coarse) {
            dropOrder();
            if (o.placedAt === t) {
              // No sub-hour data: a limit fill cannot be verified, so take the conservative market fill.
              const r = book.open({ ...o, maker: false }, s.o, t);
              if (r.ok) { opened(coin, r.position, t, s.t); st.coarseMarketEntries++; st.marketEntries++; }
            } else st.unresolved++;
          } else if (s.t + s.step > o.expires) { dropOrder(); st.missed++; } // straddles expiry: cannot prove the fill came in time
          else if (s.t >= o.placedAt) {
            // The paper venue's rule (engine/paper.js): a trade-through of >= 1 tick, with the
            // coin's tick from its szDecimals.
            const tick = tickOf(coin, o.limit);
            if (o.side === 'long' ? s.l <= o.limit - tick : s.h >= o.limit + tick) {
              dropOrder();
              const r = book.open({ ...o, maker: true }, o.limit, s.t);
              if (r.ok) { opened(coin, r.position, s.t, s.t); st.filled++; }
            }
          }
        }
        const p = book.s.positions[coin];
        // The sub-bar an entry filled in (limit fill, or the open of a market entry) is the entry bar.
        if (p) manage(p, s, (meta.get(coin) || {}).openedSub === s.t);
      }
    }
    // 4. bar close: marks, equity, intrabar trough for drawdown
    const D = t + HOUR;
    for (const coin of Object.keys(data.coins)) { const b = barAt(data.coins[coin], t); if (b) mids[coin] = b.c; }
    for (const p of Object.values(book.s.positions)) if (mids[p.coin] == null) mids[p.coin] = lastCloseAt(data.coins[p.coin], t) ?? p.entry;
    const eq = book.equity(mids);
    let trough = book.s.balance;
    for (const p of Object.values(book.s.positions)) {
      const b = barAt(data.coins[p.coin], t);
      trough += book.upnl(p, b ? (p.side === 'long' ? b.l : b.h) : mids[p.coin]);
    }
    hours++;
    if (Object.keys(book.s.positions).length) inMarket++;
    peak = Math.max(peak, eq);
    maxDD = Math.max(maxDD, (peak - Math.min(eq, trough)) / peak * 100);
    maxDDClose = Math.max(maxDDClose, (peak - eq) / peak * 100);
    curve.push([D, eq]);
    // 5. decisions at the close on the UTC clock (none on the last bar: nothing left to execute them)
    if (t >= to || !onClock(D, every, phase)) continue;
    st.decisions++;
    const U = universeAt(data, D);
    const rowCoins = [...new Set([...U, ...Object.keys(book.s.positions)])].filter((c) => data.coins[c]);
    const rows = rowsAt(data, D, rowCoins, preds);
    if (P.kind === 'model') {
      // undefined: no prediction exists for this decision bar (clock mismatch, an error);
      // null: the model had no prediction because an input was missing (a counted data gap).
      for (const r of rows) { if (r.ms === null) { st.skippedIncomplete++; continue; } st.predRows++; if (r.ms === undefined) st.predMissing++; }
    } else {
      for (const r of rows) if (strategy.scoreRow(P, weights, r, cfg.gate || P.gate) == null) st.skippedIncomplete++;
    }
    const opt = { stopMult: cfg.stopMult, minStop: cfg.minStop, maxHoldH: cfg.maxHoldH, tpMult: cfg.tpMult, gate: cfg.gate, blocked: (c) => D - (lastExit[c] ?? -Infinity) < cool };
    const decisions = strategy.decide(P, weights, rows, book.s.positions, D, opt);
    let slots = book.slots() + pending.filter((a) => a.kind === 'open').length;
    let marginUsed = book.marginUsed() + pending.filter((a) => a.kind === 'open').reduce((x, a) => x + a.order.margin, 0);
    for (const d of decisions) {
      if (log) log.push({ t: D, coin: d.coin, action: d.action, score: d.score == null ? null : +d.score.toFixed(6) });
      if (d.action === 'close') { if (!pending.some((a) => a.coin === d.coin)) pending.push({ kind: 'close', coin: d.coin, reason: d.drivers[0] === 'time stop' ? 'time_stop' : 'signal' }); continue; }
      if (slots >= cfg.maxPositions) continue;
      if (book.s.orders.some((o) => o.coin === d.coin) || pending.some((a) => a.coin === d.coin)) continue;
      const px = mids[d.coin];
      if (!px) continue;
      const cd = data.coins[d.coin];
      const lev = Math.max(1, Math.min(cfg.lev, cd.maxLev || cfg.lev));
      const riskUsd = eq * cfg.riskPct / 100 * (0.5 + 0.5 * d.confidence);
      // Cost-aware sizing (TRD-16): the stop distance plus round-trip fees and slippage.
      const lossFrac = d.stop_pct / 100 + 2 * TAKER + 2 * SLIP_EST;
      const margin = Math.min(riskUsd / lossFrac / lev, eq * cfg.marginPct / 100);
      if (margin < 10 || marginUsed + margin > eq * cfg.maxMarginFrac) continue;
      const side = d.action === 'open_long' ? 'long' : 'short';
      const order = { coin: d.coin, side, margin, lev, stopPct: d.stop_pct, tpPct: d.take_profit_pct, meta: { score: d.score, D } };
      if (cfg.entry === 'limit') {
        const dir = side === 'long' ? 1 : -1;
        book.s.orders.push({ ...order, limit: px * (1 - dir * strategy.LIMIT_OFFSET), placedAt: D, expires: D + cfg.limitTimeoutMin * 60e3, id: book.s.seq++, t: D });
        st.ordersPlaced++;
      } else pending.push({ kind: 'open', coin: d.coin, order });
      slots++; marginUsed += margin;
    }
  }
  // End of window: unfilled orders lapse, positions close at the last close.
  st.missed += book.s.orders.length;
  book.s.orders = [];
  const endT = to + HOUR;
  for (const p of Object.values(book.s.positions)) closePos(p.coin, mids[p.coin] ?? p.entry, 'end_of_test', endT);
  curve[curve.length - 1] = [endT, book.s.balance];

  if (P.kind === 'model' && st.predRows) {
    st.predCoverage = 1 - st.predMissing / st.predRows;
    if (st.predCoverage < 0.995 && !cfg.allowMissingPreds) {
      const e = new Error(`Model prediction coverage ${(st.predCoverage * 100).toFixed(1)}% of ${st.predRows} decision rows (needs 99.5%): the dataset and the simulator are not on the same clock`);
      e.code = 'PRED_COVERAGE';
      throw e;
    }
  }
  return summarize(P, cfg, book, curve, { ...st, maxDD, maxDDClose, inMarket, hours, from, to: endT, phase, every, log });
}

function dailyReturns(curve) {
  const byDay = new Map();
  for (const [t, v] of curve) byDay.set(Math.floor((t - 1) / DAY), v);   // equity at each UTC day's last close
  const vals = [...byDay.entries()].sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  const out = [];
  let prev = curve.length ? curve[0][1] : null;
  for (const v of vals) { if (prev) out.push(v / prev - 1); prev = v; }
  return out;
}

function summarize(P, cfg, book, curve, st) {
  const trades = book.s.trades;
  const wins = trades.filter((x) => x.pnl > 0), losses = trades.filter((x) => x.pnl <= 0);
  const sum = (a) => a.reduce((x, y) => x + y.pnl, 0);
  const dr = dailyReturns(curve);
  const mean = dr.reduce((a, b) => a + b, 0) / (dr.length || 1);
  const sd = Math.sqrt(dr.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, dr.length - 1));
  let hold = 0;
  for (const tr of trades) hold += tr.closedAt - tr.openedAt;
  const step = Math.max(1, Math.floor(curve.length / 300));
  const placed = st.ordersPlaced;
  return {
    name: P.name, phase: st.phase, everyH: st.every, from: st.from, to: st.to, days: +((st.to - st.from) / DAY).toFixed(2),
    returnPct: (book.s.balance / cfg.startEquity - 1) * 100, endEquity: book.s.balance,
    trades: trades.length, winRate: trades.length ? wins.length / trades.length * 100 : null,
    profitFactor: losses.length && sum(losses) !== 0 ? Math.abs(sum(wins) / sum(losses)) : null,
    avgWin: wins.length ? sum(wins) / wins.length : null, avgLoss: losses.length ? sum(losses) / losses.length : null,
    maxDD: st.maxDD, maxDDClose: st.maxDDClose, sharpe: sd ? mean / sd * Math.sqrt(365) : null, dailyReturnDays: dr.length,
    fees: book.s.fees, funding: book.s.funding || 0,
    orders: { placed, filled: st.filled, missed: st.missed, unresolved: st.unresolved, fillRate: placed ? st.filled / placed : null, coarseMarketEntries: st.coarseMarketEntries, marketEntries: st.marketEntries },
    missed: st.missed, avgHoldH: trades.length ? hold / trades.length / HOUR : null, exposurePct: st.hours ? st.inMarket / st.hours * 100 : 0,
    decisions: st.decisions, exits: st.exits, gapFills: st.gapFills, liquidations: st.liquidations,
    coverage: { positionHours: st.positionHours, missingFundingHours: st.missingFundingHours, intrabarHours: st.intrabarHours, coarseHours: st.coarseHours, skippedIncompleteRows: st.skippedIncomplete, predCoverage: st.predCoverage ?? null },
    curve: curve.filter((_, i) => i % step === 0 || i === curve.length - 1).map(([t, v]) => [t, +v.toFixed(2)]),
    dailyReturns: dr,
    ...(st.log ? { log: st.log, tradeLog: trades.map((x) => ({ coin: x.coin, side: x.side, entry: x.entry, exit: x.exit, stop: x.stop, tp: x.tp, openedAt: x.openedAt, closedAt: x.closedAt, reason: x.reason, pnl: x.pnl, maker: x.maker })) } : {}),
  };
}

// Runs one profile on every phase of its decision clock and reports the mean and
// spread (H7). A single phase is never presented as "the" result.
const SUMMARY_KEYS = ['returnPct', 'trades', 'winRate', 'profitFactor', 'maxDD', 'sharpe', 'fees', 'funding', 'exposurePct', 'avgHoldH'];
function describe(vals) {
  const v = vals.filter((x) => x != null && Number.isFinite(x));
  if (!v.length) return { mean: null, sd: null, min: null, max: null, n: 0 };
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  const sd = v.length > 1 ? Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / (v.length - 1)) : 0;
  return { mean, sd, min: Math.min(...v), max: Math.max(...v), n: v.length };
}

function runPhases(P, cfg, data, preds = null) {
  const every = Math.max(1, Math.round((cfg && cfg.everyH) || DEFAULT_CFG.everyH));
  const phases = [];
  for (let ph = 0; ph < every; ph++) phases.push(simulate(P, { ...cfg, phase: ph }, data, preds));
  return combinePhases(phases);
}

function combinePhases(phases) {
  const spread = {};
  for (const k of SUMMARY_KEYS) spread[k] = describe(phases.map((r) => r[k]));
  // Mean equity curve: every phase shares the same hourly marks, so this averages real outputs.
  const len = Math.min(...phases.map((r) => r.curve.length));
  const curve = [];
  for (let i = 0; i < len; i++) curve.push([phases[0].curve[i][0], +(phases.reduce((a, r) => a + r.curve[i][1], 0) / phases.length).toFixed(2)]);
  const dr = [];
  const n = Math.min(...phases.map((r) => r.dailyReturns.length));
  for (let i = 0; i < n; i++) dr.push(phases.reduce((a, r) => a + r.dailyReturns[i], 0) / phases.length);
  const sumCov = (k) => phases.reduce((a, r) => a + (r.coverage[k] || 0), 0);
  const sumOrd = (k) => phases.reduce((a, r) => a + (r.orders[k] || 0), 0);
  return {
    name: phases[0].name, everyH: phases[0].everyH, from: phases[0].from, to: phases[0].to, days: phases[0].days, phaseCount: phases.length,
    // Headline numbers are means across phases; spread carries sd/min/max.
    returnPct: spread.returnPct.mean, trades: spread.trades.mean, winRate: spread.winRate.mean, profitFactor: spread.profitFactor.mean,
    maxDD: spread.maxDD.mean, sharpe: spread.sharpe.mean, fees: spread.fees.mean, funding: spread.funding.mean, exposurePct: spread.exposurePct.mean, avgHoldH: spread.avgHoldH.mean,
    spread, positivePhases: phases.filter((r) => r.returnPct > 0).length,
    orders: { placed: sumOrd('placed'), filled: sumOrd('filled'), missed: sumOrd('missed'), unresolved: sumOrd('unresolved'), coarseMarketEntries: sumOrd('coarseMarketEntries'), fillRate: sumOrd('placed') ? sumOrd('filled') / sumOrd('placed') : null },
    coverage: { positionHours: sumCov('positionHours'), missingFundingHours: sumCov('missingFundingHours'), intrabarHours: sumCov('intrabarHours'), coarseHours: sumCov('coarseHours'), skippedIncompleteRows: sumCov('skippedIncompleteRows') },
    phases: phases.map((r) => ({ phase: r.phase, returnPct: r.returnPct, trades: r.trades, winRate: r.winRate, profitFactor: r.profitFactor, maxDD: r.maxDD, sharpe: r.sharpe, fees: r.fees, funding: r.funding, exits: r.exits, orders: r.orders, coverage: r.coverage })),
    curve, dailyReturns: dr,
  };
}

function btcHold(data, from = data.tradeFrom, to = data.tradeTo) {
  const cd = data.coins.BTC;
  if (!cd) return null;
  const a = barAt(cd, from), b = barAt(cd, to);
  return a && b ? (b.c / a.o - 1) * 100 : null;
}

// Research backtest job: every requested profile on every clock phase.
// cfg: prepare() options + simulate() options + profiles.
async function run(cfg = {}, onProgress = () => {}) {
  const data = cfg.data || await prepare(cfg, onProgress);
  const profiles = (cfg.profiles || strategy.RULE_PROFILES).filter((p) => p !== 'news' || data.newsUsed);
  const skippedProfiles = (cfg.profiles || strategy.RULE_PROFILES).filter((p) => !profiles.includes(p)).map((p) => ({ profile: p, reason: p === 'news' ? 'no recorded news history for this window' : 'unknown' }));
  const simCfg = simConfig(cfg);
  if (cfg.tradeFrom == null && cfg.windowDays) simCfg.tradeFrom = Math.max(data.tradeFrom, data.end - cfg.windowDays * DAY);
  const results = [];
  for (const p of profiles) {
    onProgress(`Simulating ${strategy.PROFILES[p].name} on all ${Math.round(simCfg.everyH)} clock phases`);
    await idle();
    const r = runPhases(p, simCfg, data);
    delete r.dailyReturns;
    results.push({ profile: p, ...r });
  }
  const from = simCfg.tradeFrom || data.tradeFrom;
  return {
    ran: Date.now(), days: +((data.end - from) / DAY).toFixed(2), entry: simCfg.entry, everyH: simCfg.everyH, limitTimeoutMin: simCfg.limitTimeoutMin,
    weights: weightsUsed(simCfg, data),
    btcHoldPct: btcHold(data, from), manifest: data.manifest, skippedProfiles,
    results: results.sort((a, b) => b.returnPct - a.returnPct),
    params: simCfg,
  };
}

// Simulation settings from desk settings (live values: limitTimeoutMin, entry mode, risk).
function simConfig(s = {}) {
  const out = { ...DEFAULT_CFG };
  for (const k of ['riskPct', 'marginPct', 'maxPositions', 'startEquity', 'everyH', 'cooldownH', 'stopMult', 'minStop', 'maxHoldH', 'tpMult', 'limitTimeoutMin', 'tradeFrom', 'tradeTo']) if (s[k] != null && Number.isFinite(+s[k])) out[k] = +s[k];
  if (s.maxLeverage != null) out.lev = Math.min(3, +s.maxLeverage);
  if (s.lev != null) out.lev = +s.lev;
  if (s.entry === 'market' || s.entry === 'limit') out.entry = s.entry; else if (s.entryMode === 'market' || s.entryMode === 'limit') out.entry = s.entryMode;
  if (typeof s.gate === 'boolean') out.gate = s.gate; else if (typeof s.regimeFilter === 'boolean') out.gate = s.regimeFilter;
  if (s.mgmt) out.mgmt = { ...out.mgmt, ...s.mgmt };
  for (const [k, sk] of [['breakeven', 'mgmtBreakeven'], ['partial', 'mgmtPartial'], ['trail', 'mgmtTrail']]) if (typeof s[sk] === 'boolean') out.mgmt = { ...out.mgmt, [k]: s[sk] };
  // QUANT-2: a backtest only ever uses a fixed, versioned weight set, never weights the
  // live desk learned from trades (they may come from inside the tested window).
  if (s.weights != null) {
    const W = s.weights;
    const ok = W && typeof W === 'object' && typeof W.id === 'string' && W.id && W.w && typeof W.w === 'object'
      && ['mom', 'news', 'fund', 'rsi'].every((k) => W.w[k] == null || Number.isFinite(+W.w[k]));
    if (!ok) throw new Error('Backtest weights must be a fixed, versioned set { id, w: { mom, news, fund, rsi } }; live-learned weights are not accepted (QUANT-2)');
    out.weights = { mom: +W.w.mom || 0, news: +W.w.news || 0, fund: +W.w.fund || 0, rsi: +W.w.rsi || 0 };
    out.weightsId = W.id;
  }
  return out;
}

// The composite weights a run actually used, as reported with its results.
function weightsUsed(cfg, data) {
  const base = cfg.weights ? { id: cfg.weightsId || 'caller-supplied', w: cfg.weights } : { id: strategy.FIXED_WEIGHTS.id, asOf: strategy.FIXED_WEIGHTS.asOf, w: strategy.FIXED_WEIGHTS.w };
  return data.newsUsed ? { ...base, w: { ...base.w } } : { ...base, w: { ...base.w, news: 0 }, note: 'news weight zeroed: no recorded news history for this window' };
}

module.exports = {
  HOUR, DAY, TF, WARMUP_H, INTRABAR_TIERS, DEFAULT_CFG,
  setDir, setInfo, setLogger, idle, loadMeta, loadCandles, loadFunding, recordedSnapshots,
  universeSchedule, universeAt, prepare, buildDataset, hashRaw, saveSnapshot, loadSnapshot, pruneSnapshots, readPins, SNAPSHOT_KEEP, SNAPSHOT_PIN_BUDGET_MB,
  barAt, subBars, featAt, rowsAt, onClock, simulate, runPhases, combinePhases, describe, dailyReturns, btcHold, run, simConfig,
};

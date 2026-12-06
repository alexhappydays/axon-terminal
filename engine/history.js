'use strict';
// Long-history study: train the model on old market data only, then test it on data it never saw.
//
// What exists, honestly:
// - Crypto did not trade before 2009. Hourly Bitcoin prices start in 2012 (Bitstamp public API).
// - Hourly prices WITH the buy/sell split (taker-buy volume) and trade counts start in August 2017
//   (Binance public data archive, data.binance.vision). Those are spot markets, used here as a stand-in
//   for the perpetuals this desk trades; funding is therefore unknown and that feature is dropped.
// - No free, timestamped news archive or order-book history covers 2000-2020, so neither is used.
//   Liquidity is measured from traded volume (an illiquidity ratio), not from order books.
// - The coin list is today's survivors that already traded by 2019: a survivorship bias, stated in the result.
//
// Method: fit on rows up to the cutoff (default end of 2020), score every later row with the frozen
// model, and judge it with the same statistics the research desk uses (accuracy vs base rate, per-period
// rank IC, block-permutation p-value). Nothing here trades or changes the lead desk.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const backtest = require('./backtest');
const model = require('./model');

const HOUR = 3600e3, DAY = 86400e3;
const UA = 'axon-terminal/0.2';
const BINANCE = 'https://data.binance.vision/data/spot/monthly/klines';
const BITSTAMP = 'https://www.bitstamp.net/api/v2/ohlc/btcusd/';
const BINANCE_START = Date.UTC(2017, 7, 1);
const BITSTAMP_START = Date.UTC(2012, 0, 1);
// Coins that trade on Hyperliquid today and were listed on Binance spot by the end of 2019.
const COINS = ['BTC', 'ETH', 'BNB', 'LTC', 'XRP', 'ADA', 'TRX', 'XLM', 'LINK', 'ETC', 'NEO', 'DOGE', 'ATOM', 'BCH'];
const CUTOFF = Date.UTC(2021, 0, 1);

// ---------------------------------------------------------------- pure helpers
/** The single file inside a zip archive, as a Buffer (stored or deflated). */
function unzipSingle(buf) {
  let e = buf.length - 22;
  while (e >= 0 && buf.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('zip: end record not found');
  const cd = buf.readUInt32LE(e + 16);
  if (buf.readUInt32LE(cd) !== 0x02014b50) throw new Error('zip: directory not found');
  const method = buf.readUInt16LE(cd + 10), size = buf.readUInt32LE(cd + 20), local = buf.readUInt32LE(cd + 42);
  if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error('zip: file header not found');
  const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
  const body = buf.subarray(start, start + size);
  if (method === 0) return Buffer.from(body);
  if (method === 8) return zlib.inflateRawSync(body);
  throw new Error(`zip: unsupported compression ${method}`);
}
/** Binance kline CSV → [[t, o, h, l, c, baseVol, quoteVol, trades, takerBuyBase]] (t in ms; 2025+ files use microseconds). */
function parseKlines(csv) {
  const out = [];
  for (const line of String(csv).split('\n')) {
    const p = line.split(',');
    if (p.length < 10) continue;
    let t = Number(p[0]);
    if (!Number.isFinite(t)) continue;          // header row
    if (t > 1e14) t = Math.floor(t / 1000);
    const r = [t, +p[1], +p[2], +p[3], +p[4], +p[5], +p[7], +p[8], +p[9]];
    if (r.every(Number.isFinite) && r[4] > 0) out.push(r);
  }
  return out;
}
/** Bitstamp OHLC reply → the same row shape; the buy/sell split is unknown there (null). */
function parseBitstamp(j) {
  const rows = j && j.data && Array.isArray(j.data.ohlc) ? j.data.ohlc : null;
  if (!rows) throw new Error('bitstamp: unexpected reply');
  return rows.map((r) => [Number(r.timestamp) * 1000, +r.open, +r.high, +r.low, +r.close, +r.volume, null, null, null]).filter((r) => Number.isFinite(r[0]) && r[4] > 0);
}
const months = (from, to) => {
  const out = [];
  const d = new Date(from);
  for (let y = d.getUTCFullYear(), m = d.getUTCMonth(); Date.UTC(y, m, 1) < to; m === 11 ? (y++, m = 0) : m++) out.push([y, m + 1]);
  return out;
};

// ---------------------------------------------------------------- download (cached on disk)
async function get(url, kind) {
  let last;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(60000) });
      if (r.status === 404) return null;
      if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status} from ${new URL(url).host}`), { status: r.status });
      return kind === 'json' ? await r.json() : Buffer.from(await r.arrayBuffer());
    } catch (e) { last = e; await new Promise((res) => setTimeout(res, 1500 * (i + 1))); }
  }
  throw last;
}
async function loadBinance(coin, to, onProgress = () => {}) {
  const rows = [], missing = [];
  let seen = false;
  for (const [y, m] of months(BINANCE_START, to)) {
    const tag = `${y}-${String(m).padStart(2, '0')}`;
    const buf = await get(`${BINANCE}/${coin}USDT/1h/${coin}USDT-1h-${tag}.zip`);
    if (!buf) { if (seen) missing.push(tag); continue; }   // before listing: not a gap
    seen = true;
    rows.push(...parseKlines(unzipSingle(buf).toString('utf8')));
    onProgress(`${coin} ${tag}`);
  }
  // Trailing months the archive has not published yet are not gaps.
  while (missing.length && rows.length && Date.UTC(+missing[missing.length - 1].slice(0, 4), +missing[missing.length - 1].slice(5) - 1, 1) > rows[rows.length - 1][0]) missing.pop();
  return { rows, missing };
}
async function loadBitstamp(from, to, onProgress = () => {}) {
  const rows = [];
  for (let t = from; t < to;) {
    const j = await get(`${BITSTAMP}?step=3600&limit=1000&start=${Math.floor(t / 1000)}`, 'json');
    const got = parseBitstamp(j).filter((r) => r[0] >= t && r[0] < to);
    if (!got.length) break;
    rows.push(...got);
    t = got[got.length - 1][0] + HOUR;
    onProgress(`BTC (Bitstamp) ${new Date(t).toISOString().slice(0, 7)}`);
  }
  return rows;
}
/** Hourly history per coin, from the cache in `dir` or downloaded. Returns { coins: { BTC: rows }, sources, missing, to }. */
async function loadHistory({ dir, to = Date.now(), coins = COINS, onProgress = () => {}, refresh = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const end = Date.UTC(new Date(to).getUTCFullYear(), new Date(to).getUTCMonth(), 1);   // whole months only
  const out = { coins: {}, missing: {}, to: end, sources: ['Binance public data archive (spot 1h klines, from 2017-08)', 'Bitstamp public API (BTC/USD 1h, 2012-01 to 2017-08)'] };
  for (const coin of coins) {
    const file = path.join(dir, `${coin}-1h.json`);
    let c = null;
    if (!refresh && fs.existsSync(file)) { try { c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { c = null; } }
    if (!c || c.to !== end) {
      const b = await loadBinance(coin, end, onProgress);
      let rows = b.rows;
      if (coin === 'BTC') {
        const first = rows.length ? rows[0][0] : end;
        rows = (await loadBitstamp(BITSTAMP_START, first, onProgress)).concat(rows);
      }
      c = { v: 1, coin, to: end, missing: b.missing, rows };
      fs.writeFileSync(file, JSON.stringify(c));
    }
    out.coins[coin] = c.rows;
    if (c.missing && c.missing.length) out.missing[coin] = c.missing;
  }
  return out;
}

// ---------------------------------------------------------------- study (pure given history)
/** The dataset object the backtester and model already understand, built from long history. */
function toDataset(hist, { cutoff = CUTOFF } = {}) {
  let first = Infinity;
  for (const rows of Object.values(hist.coins)) if (rows.length) first = Math.min(first, rows[0][0]);
  const coins = {};
  for (const [coin, rows] of Object.entries(hist.coins)) coins[coin] = { maxLev: 3, szDecimals: null, delisted: false, h1: rows.map((r) => r.slice(0, 6)), ib: {}, funding: null };
  const raw = {
    v: 1, createdAt: 0, end: hist.to, from: cutoff, dataFrom: first, days: (hist.to - cutoff) / DAY, source: hist.sources.join('; '),
    universe: { mode: 'fixed', bias: 'Fixed list of coins that still trade today (survivorship bias): results flatter the past.' },
    schedule: [{ t: first, coins: Object.keys(coins).sort() }], coins, news: {}, newsHours: 0, errors: [], requests: null,
  };
  return backtest.buildDataset(raw);
}

/** Buy/sell pressure and liquidity measures per coin and hour, from bars closed by the decision time. */
function flowFeatures(rows, i) {
  if (i < 720) return null;
  let v24 = 0, tb24 = 0, v4 = 0, tb4 = 0, ill24 = 0, n24 = 0, ill720 = 0, n720 = 0, v720 = 0;
  for (let k = i - 719; k <= i; k++) {
    const r = rows[k], p = rows[k - 1];
    if (r[8] == null || r[6] == null) return null;       // no buy/sell split in this source
    const ret = p ? Math.abs(r[4] / p[4] - 1) : 0;
    if (r[6] > 0) { ill720 += ret / r[6]; n720++; }
    v720 += r[5];
    if (k > i - 24) { v24 += r[5]; tb24 += r[8]; if (r[6] > 0) { ill24 += ret / r[6]; n24++; } }
    if (k > i - 4) { v4 += r[5]; tb4 += r[8]; }
  }
  if (!(v24 > 0) || !(v4 > 0) || !n24 || !n720 || !(ill720 > 0) || !(ill24 > 0)) return null;
  return {
    buyShare4h: tb4 / v4 - 0.5, buyShare24h: tb24 / v24 - 0.5,
    illiquidity: Math.log((ill24 / n24) / (ill720 / n720)), volumeSurge: Math.log(v24 / (v720 / 30)),
  };
}
const FLOW_NAMES = { buyShare4h: 'Buy share of volume, 4h', buyShare24h: 'Buy share of volume, 24h', illiquidity: 'Illiquidity vs 30-day normal', volumeSurge: 'Volume vs 30-day normal' };

/** Per-period rank IC of each buy/sell and liquidity measure against the next 8 hours, before and after the cutoff. */
function flowStudy(hist, { cutoff = CUTOFF, horizonH = model.HORIZON, minCoins = 5 } = {}) {
  const byT = new Map();
  for (const [coin, rows] of Object.entries(hist.coins)) {
    for (let i = 720; i + horizonH < rows.length; i++) {
      const D = rows[i][0] + HOUR;
      if ((D / HOUR) % horizonH !== 0) continue;
      if (rows[i + horizonH][0] !== rows[i][0] + horizonH * HOUR || rows[i - 719][0] !== rows[i][0] - 719 * HOUR) continue;   // a gap: skip
      const f = flowFeatures(rows, i);
      if (!f) continue;
      (byT.get(D) || byT.set(D, []).get(D)).push({ coin, f, fwd: rows[i + horizonH][4] / rows[i][4] - 1 });
    }
  }
  const out = {};
  for (const k of Object.keys(FLOW_NAMES)) {
    const a = [], b = [];
    for (const [t, g] of byT) {
      if (g.length < minCoins) continue;
      const ic = model.spearman(g.map((x) => x.f[k]), g.map((x) => x.fwd));
      if (Number.isFinite(ic)) (t < cutoff ? a : b).push(ic);
    }
    const s = (v) => ({ periods: v.length, ic: v.length ? model.mean(v) : null, t: model.tStat(v) });
    out[k] = { name: FLOW_NAMES[k], train: s(a), test: s(b) };
  }
  return out;
}

/** Train on rows before `cutoff`, score the rest with the frozen model, validate. */
function study(hist, { cutoff = CUTOFF, seed = 20201231, permutations = 200, onProgress = () => {} } = {}) {
  onProgress('Building features for every coin and hour');
  const data = toDataset(hist, { cutoff });
  const rows = model.dataset(data, { from: data.dataFrom + 340 * HOUR, to: data.end });
  const H = model.HORIZON * HOUR;
  const trRaw = rows.filter((r) => r.fwd != null && r.t + H <= cutoff);
  const { drop, coverage } = model.droppedFeatures(trRaw);
  const ok = (r) => r.x.every((v, j) => drop.includes(j) || (v != null && Number.isFinite(v)));
  const tr = trRaw.filter(ok);
  onProgress(`Training on ${tr.length.toLocaleString('en-US')} rows up to ${new Date(cutoff).toISOString().slice(0, 10)}`);
  const m = model.train(tr, { drop });
  const test = rows.filter((r) => r.t >= cutoff);
  const preds = new Map();
  for (const r of test) { const p = ok(r) ? model.predict(m, r.x) : null; r.p = p; preds.set(r.coin + '|' + r.t, p == null ? null : 2 * p - 1); }
  onProgress(`Testing on ${test.length.toLocaleString('en-US')} later rows the model never saw`);
  const validation = model.validate(test, { seed, permutations });
  // The same test by calendar year, so one good year cannot carry the result.
  const byYear = {};
  for (const r of test) { const y = new Date(r.t).getUTCFullYear(); (byYear[y] || (byYear[y] = [])).push(r); }
  const years = Object.entries(byYear).map(([y, rs]) => { const v = model.validate(rs, { seed, permutations: 0 }); return { year: +y, samples: v.samples, accuracy: v.accuracy, baseRate: v.majorityAccuracy, edge: v.accuracyEdge, ic: v.ic ? v.ic.mean : null, icT: v.ic ? v.ic.t : null }; });
  // In-sample fit, for comparison only (a model always looks better on what it was fitted to).
  for (const r of tr) r.p = model.predict(m, r.x);
  const inSample = model.validate(tr, { seed, permutations: 0 });
  const span = (rs) => { let lo = Infinity, hi = -Infinity; for (const r of rs) { if (r.t < lo) lo = r.t; if (r.t > hi) hi = r.t; } return rs.length ? [lo, hi] : [null, null]; };
  const passes = validation.accuracyEdge > 0 && validation.ic.t != null && validation.ic.t >= 2 && validation.null.p != null && validation.null.p <= 0.05;
  return {
    data, preds,
    result: {
      v: 1, cutoff, seed, coins: Object.keys(hist.coins), sources: hist.sources, missingMonths: hist.missing,
      trainRows: tr.length, trainSpan: span(tr), testRows: validation.samples, testSpan: [cutoff, data.end],
      model: { ...m, names: model.NAMES, horizonH: model.HORIZON, trainedThrough: cutoff, dropped: drop.map((j) => model.NAMES[j]), featureCoverage: coverage },
      inSample: { accuracy: inSample.accuracy, baseRate: inSample.majorityAccuracy, ic: inSample.ic.mean, icT: inSample.ic.t },
      validation, years, passes,
      limits: [
        'No crypto market existed before 2009; Bitcoin hourly prices start in 2012 and the other coins in 2017-2019.',
        'Spot prices stand in for perpetuals; funding is unknown for this period and is not used.',
        'No free timestamped news archive or order-book history covers the period; neither is used.',
        'The coin list is coins that still trade today, which flatters the past (survivorship bias).',
      ],
    },
  };
}

module.exports = { COINS, CUTOFF, unzipSingle, parseKlines, parseBitstamp, loadHistory, toDataset, flowFeatures, flowStudy, study, FLOW_NAMES };

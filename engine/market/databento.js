'use strict';
// CME 1-minute history from Databento (dataset GLBX.MDP3, schema ohlcv-1m): CME crypto futures and the
// macro markets crypto trades against. Databento has no crypto-exchange data; GLBX.MDP3 starts June 2010.
//
// Money: Databento bills downloads per byte on the user's account. Nothing is downloaded until
//   1. a cost check (metadata.get_cost) has priced the exact request, and
//   2. the person has approved that price in the app (approvedUsd >= the quoted total).
// The API key lives in the engine's secret store and is only sent to hist.databento.com, never logged.
//
// Continuous contracts use the volume roll (ROOT.v.0 = the most traded contract that day). Prices are
// NOT back-adjusted across rolls (Databento convention), so roll days show the gap between contracts;
// every bar keeps the actual contract it came from. A minute with no trades has no bar.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const BASE = 'https://hist.databento.com/v0';
const DATASET = 'GLBX.MDP3';
const SCHEMA = 'ohlcv-1m';
const DATASET_START = '2010-06-06';

// root, label, first day worth asking for (product launch; earlier days would return nothing).
const SET = [
  { root: 'BTC', label: 'CME Bitcoin futures', from: '2017-12-17', group: 'crypto' },
  { root: 'MBT', label: 'CME Micro Bitcoin futures', from: '2021-05-02', group: 'crypto' },
  { root: 'ETH', label: 'CME Ether futures', from: '2021-02-07', group: 'crypto' },
  { root: 'MET', label: 'CME Micro Ether futures', from: '2021-12-05', group: 'crypto' },
  { root: 'ES', label: 'E-mini S&P 500', from: DATASET_START, group: 'macro' },
  { root: 'NQ', label: 'E-mini Nasdaq-100', from: DATASET_START, group: 'macro' },
  { root: 'ZN', label: '10-year Treasury note', from: DATASET_START, group: 'macro' },
  { root: 'ZB', label: '30-year Treasury bond', from: DATASET_START, group: 'macro' },
  { root: '6E', label: 'Euro FX (dollar proxy; the dollar index trades on ICE, not CME)', from: DATASET_START, group: 'macro' },
  { root: 'GC', label: 'Gold', from: DATASET_START, group: 'macro' },
  { root: 'CL', label: 'WTI crude oil', from: DATASET_START, group: 'macro' },
];
const symbolOf = (root) => `${root}.v.0`;
const QUOTE_TTL_MS = 60 * 60e3;

/** Error text from Databento (plain text or JSON), without anything that looks like a key. */
function cleanError(status, text) {
  let msg = String(text || '').trim();
  try { const j = JSON.parse(msg); msg = j.detail ? (typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail)) : msg; } catch { /* plain text */ }
  msg = msg.replace(/db-[A-Za-z0-9]{8,}/g, 'db-…').split('\n').filter(Boolean).slice(0, 2).join(' ').slice(0, 240);
  const hint = status === 401 || /auth/i.test(msg) ? 'The Databento key was refused. Check it in Settings › API keys.'
    : status === 402 ? 'Databento reports a payment issue on the account.'
      : status === 403 ? 'This Databento key is not allowed to make this request.'
        : status === 429 ? 'Databento rate limit; try again shortly.' : null;
  return `HTTP ${status}${msg ? `: ${msg}` : ''}${hint ? ` (${hint})` : ''}`;
}

/** Splits one CSV line (Databento CSV has no embedded commas in these schemas, but quotes are handled). */
function splitCsv(line) {
  if (!line.includes('"')) return line.split(',');
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
    else if (ch === '"') q = true; else if (ch === ',') { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** Timestamp in ms from either nanoseconds since epoch or an ISO string with up to 9 decimals. */
function parseTs(s) {
  if (/^\d{16,20}$/.test(s)) return Number(BigInt(s) / 1000000n);
  const iso = s.replace(/(\.\d{3})\d+/, '$1');
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : NaN;
}
/** Price from either Databento fixed precision (1 unit = 1e-9) or a plain decimal. */
function parsePx(s) {
  if (s === '' || s == null) return NaN;
  const v = Number(s);
  if (!Number.isFinite(v)) return NaN;
  // Raw fixed-precision integers are price x 1e9; none of these markets trades anywhere near 1e8.
  return /^-?\d+$/.test(s) && Math.abs(v) >= 1e8 ? v / 1e9 : v;
}

/** Parses ohlcv-1m CSV into rows [tMs, o, h, l, c, v, contract]. Reads the header it is given. */
function parseOhlcvCsv(text) {
  const lines = String(text).split(/\r?\n/).filter((l) => l.length);
  if (!lines.length) return { rows: [], rejected: 0 };
  const head = splitCsv(lines[0]).map((x) => x.trim());
  const col = (n) => head.indexOf(n);
  const ix = { t: col('ts_event'), o: col('open'), h: col('high'), l: col('low'), c: col('close'), v: col('volume'), s: col('symbol') };
  for (const k of ['t', 'o', 'h', 'l', 'c', 'v']) if (ix[k] < 0) throw new Error(`unexpected CSV header from Databento: ${lines[0].slice(0, 160)}`);
  const rows = []; let rejected = 0;
  for (let i = 1; i < lines.length; i++) {
    const f = splitCsv(lines[i]);
    const r = [parseTs(f[ix.t]), parsePx(f[ix.o]), parsePx(f[ix.h]), parsePx(f[ix.l]), parsePx(f[ix.c]), Number(f[ix.v]), ix.s >= 0 ? f[ix.s] : ''];
    if (!Number.isFinite(r[0]) || !(r[1] > 0) || !(r[2] >= r[3]) || !(r[4] > 0) || !(r[5] >= 0)) { rejected++; continue; }
    rows.push(r);
  }
  rows.sort((a, b) => a[0] - b[0]);
  return { rows, rejected };
}

/** Calendar-year chunks of [from, to) as ISO dates. */
function yearChunks(from, to) {
  const out = [];
  let a = from;
  while (a < to) {
    const y = Number(a.slice(0, 4));
    const b = `${y + 1}-01-01` < to ? `${y + 1}-01-01` : to;
    out.push([a, b, y]);
    a = b;
  }
  return out;
}

class Databento {
  /**
   * @param {object} o
   * @param {string} o.dir                data folder; files go to <dir>/history/databento/<root>/<year>.csv.gz
   * @param {() => string|undefined} o.getKey
   * @param {Function} [o.fetch]
   * @param {Function} [o.now]
   * @param {Function} [o.log]
   * @param {Function} [o.audit]          (what, detail) journal entry
   */
  constructor({ dir, getKey, fetch: f = globalThis.fetch, now = Date.now, log = () => {}, audit = () => {} } = {}) {
    if (!dir) throw new Error('Databento needs a data folder');
    Object.assign(this, { root: path.join(dir, 'history', 'databento'), getKey, fetch: f, now, log, audit });
    this.quote = null;
    this.job = null;
    this.lastError = null;
  }

  key() {
    const k = this.getKey && this.getKey();
    if (!k) throw new Error('No Databento API key. Add it in Settings › API keys.');
    return k;
  }

  async get(method, params, { timeoutMs = 60000 } = {}) {
    const url = `${BASE}/${method}?${new URLSearchParams(params)}`;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    if (this.job) this.job.abort = () => ctl.abort();
    try {
      const r = await this.fetch(url, { headers: { Authorization: `Basic ${Buffer.from(`${this.key()}:`).toString('base64')}`, Accept: 'text/csv, application/json, text/plain' }, signal: ctl.signal });
      const text = await r.text();
      if (!r.ok) throw new Error(cleanError(r.status, text));
      return text;
    } catch (e) {
      if (e.name === 'AbortError') throw new Error(this.job && this.job.cancelled ? 'cancelled' : `Databento did not answer within ${Math.round(timeoutMs / 1000)} s`);
      throw e;
    } finally { clearTimeout(timer); }
  }

  /** Last day Databento has for the dataset (exclusive end, ISO date). Falls back to today (UTC). */
  async availableEnd() {
    const today = new Date(this.now()).toISOString().slice(0, 10);
    try {
      const j = JSON.parse(await this.get('metadata.get_dataset_range', { dataset: DATASET }, { timeoutMs: 20000 }));
      const end = (j.schema && j.schema[SCHEMA] && j.schema[SCHEMA].end) || j.end;
      if (typeof end === 'string' && /^\d{4}-\d{2}-\d{2}/.test(end)) return end.slice(0, 10) < today ? end.slice(0, 10) : today;
    } catch (e) {
      if (/key|HTTP 40[123]/.test(e.message)) throw e;
      this.log('warn', `[databento] dataset range unavailable (${e.message}); using today as the end`);
    }
    return today;
  }

  /** Prices the full request, per market. Asking for the price does not download data. */
  async estimate() {
    this.key();
    const end = await this.availableEnd();
    const items = [];
    for (const m of SET) {
      const params = { dataset: DATASET, symbols: symbolOf(m.root), schema: SCHEMA, stype_in: 'continuous', start: m.from, end };
      try {
        const usd = Number(String(await this.get('metadata.get_cost', params, { timeoutMs: 30000 })).trim());
        if (!Number.isFinite(usd) || usd < 0) throw new Error('Databento returned an unreadable price');
        items.push({ ...m, symbol: symbolOf(m.root), end, usd, have: this.haveYears(m.root) });
      } catch (e) {
        if (/No Databento API key|key was refused/.test(e.message)) throw e;
        items.push({ ...m, symbol: symbolOf(m.root), end, usd: null, error: e.message });
      }
    }
    const priced = items.filter((x) => x.usd != null);
    this.quote = { at: this.now(), end, items, totalUsd: priced.reduce((s, x) => s + x.usd, 0), unpriced: items.length - priced.length };
    this.audit('databento-quote', { totalUsd: +this.quote.totalUsd.toFixed(2), markets: priced.length, end });
    return this.quote;
  }

  haveYears(root) {
    try { return fs.readdirSync(path.join(this.root, root)).filter((f) => /^\d{4}\.csv\.gz$/.test(f)).map((f) => Number(f.slice(0, 4))).sort(); } catch { return []; }
  }

  /**
   * Downloads every priced market, one calendar year per request, skipping years already on disk
   * (except the current, still-open year). Needs an approval at or above the quoted total.
   */
  download({ approvedUsd } = {}) {
    if (this.job && this.job.running) throw new Error('A Databento download is already running.');
    const q = this.quote;
    if (!q) throw new Error('Check the price first.');
    if (this.now() - q.at > QUOTE_TTL_MS) throw new Error('The price check is more than an hour old. Check the price again.');
    if (!(Number(approvedUsd) >= q.totalUsd - 1e-9)) throw new Error(`Approval ($${Number(approvedUsd) || 0}) is below the quoted price ($${q.totalUsd.toFixed(2)}).`);
    const items = q.items.filter((x) => x.usd != null);
    const thisYear = new Date(this.now()).getUTCFullYear();
    const plan = [];
    for (const m of items) for (const [a, b, y] of yearChunks(m.from, q.end)) {
      if (y !== thisYear && fs.existsSync(path.join(this.root, m.root, `${y}.csv.gz`))) continue;
      plan.push({ root: m.root, symbol: m.symbol, start: a, end: b, year: y });
    }
    const job = this.job = { running: true, cancelled: false, startedAt: this.now(), total: plan.length, done: 0, rows: 0, rejected: 0, current: null, errors: [], approvedUsd: Number(approvedUsd), quotedUsd: q.totalUsd };
    this.audit('databento-download', { on: true, approvedUsd: job.approvedUsd, quotedUsd: +q.totalUsd.toFixed(2), chunks: plan.length });
    this.log('info', `[databento] download approved at $${job.approvedUsd} (quoted $${q.totalUsd.toFixed(2)}); ${plan.length} year-chunks`);
    (async () => {
      for (const c of plan) {
        if (job.cancelled) break;
        job.current = `${c.root} ${c.year}`;
        try {
          const text = await this.get('timeseries.get_range', { dataset: DATASET, symbols: c.symbol, schema: SCHEMA, stype_in: 'continuous', start: c.start, end: c.end, encoding: 'csv', compression: 'none', pretty_px: 'true', pretty_ts: 'true', map_symbols: 'true' }, { timeoutMs: 10 * 60e3 });
          const { rows, rejected } = parseOhlcvCsv(text);
          this.write(c.root, c.year, rows);
          job.rows += rows.length; job.rejected += rejected;
        } catch (e) {
          if (job.cancelled) break;
          job.errors.push({ chunk: `${c.root} ${c.year}`, error: e.message });
          this.log('warn', `[databento] ${c.root} ${c.year}: ${e.message}`);
          if (/key was refused|payment|not allowed/.test(e.message)) break;   // the rest would fail the same way
        }
        job.done++;
      }
      job.running = false; job.current = null; job.finishedAt = this.now();
      this.writeManifest();
      this.audit('databento-download', { on: false, done: job.done, total: job.total, rows: job.rows, errors: job.errors.length, cancelled: job.cancelled });
      this.log('info', `[databento] download ${job.cancelled ? 'cancelled' : 'finished'}: ${job.done}/${job.total} chunks, ${job.rows} bars, ${job.errors.length} errors`);
    })();
    return this.status();
  }

  cancel() {
    if (!this.job || !this.job.running) return this.status();
    this.job.cancelled = true;
    if (this.job.abort) this.job.abort();
    return this.status();
  }

  write(root, year, rows) {
    const dir = path.join(this.root, root);
    fs.mkdirSync(dir, { recursive: true });
    const body = 't_ms,open,high,low,close,volume,contract\n' + rows.map((r) => r.join(',')).join('\n') + (rows.length ? '\n' : '');
    const file = path.join(dir, `${year}.csv.gz`);
    fs.writeFileSync(`${file}.tmp`, zlib.gzipSync(body));
    fs.renameSync(`${file}.tmp`, file);
  }

  /** Reads stored bars for one market: [tMs, o, h, l, c, v, contract], oldest first. */
  read(root, { from = 0, to = Infinity } = {}) {
    const out = [];
    for (const y of this.haveYears(root)) {
      const text = zlib.gunzipSync(fs.readFileSync(path.join(this.root, root, `${y}.csv.gz`))).toString('utf8');
      const lines = text.split('\n');
      for (let i = 1; i < lines.length; i++) {
        if (!lines[i]) continue;
        const f = lines[i].split(',');
        const t = Number(f[0]);
        if (t >= from && t < to) out.push([t, +f[1], +f[2], +f[3], +f[4], +f[5], f[6]]);
      }
    }
    return out;
  }

  writeManifest() {
    const m = { dataset: DATASET, schema: SCHEMA, roll: 'volume (ROOT.v.0), not back-adjusted', updatedAt: this.now(), markets: SET.map((x) => ({ root: x.root, label: x.label, years: this.haveYears(x.root) })) };
    try { fs.mkdirSync(this.root, { recursive: true }); fs.writeFileSync(path.join(this.root, 'manifest.json'), JSON.stringify(m, null, 1)); } catch (e) { this.log('warn', `[databento] manifest: ${e.message}`); }
  }

  status() {
    const j = this.job;
    return {
      configured: !!(this.getKey && this.getKey()), dataset: DATASET, schema: SCHEMA, folder: this.root,
      markets: SET.map((x) => ({ ...x, symbol: symbolOf(x.root), have: this.haveYears(x.root) })),
      quote: this.quote ? { ...this.quote, ageMs: this.now() - this.quote.at, expired: this.now() - this.quote.at > QUOTE_TTL_MS } : null,
      job: j ? { running: j.running, cancelled: j.cancelled, total: j.total, done: j.done, rows: j.rows, rejected: j.rejected, current: j.current, errors: j.errors.slice(-20), startedAt: j.startedAt, finishedAt: j.finishedAt || null, approvedUsd: j.approvedUsd, quotedUsd: j.quotedUsd } : null,
    };
  }
}

module.exports = { Databento, parseOhlcvCsv, parseTs, parsePx, yearChunks, cleanError, SET, DATASET, SCHEMA };

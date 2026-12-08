'use strict';
// Daily-bar cache for the swing desk.
//
// Source: Alpaca /v2/stocks/bars, timeframe 1Day, split- and dividend-adjusted, feed=sip (all US
// exchanges). The free plan serves SIP data older than 15 minutes, so every request ends at least
// 20 minutes in the past; the daily scan runs after the close, when the last bar is complete.
//
// Kept on disk as compact rows [t, o, h, l, c, v] (one JSON file), so a restart does not refetch
// 300 sessions for thousands of symbols. Only symbols that passed a liquidity floor at the last
// full refresh are updated daily; the whole universe is re-screened weekly.
const fs = require('fs');
const path = require('path');

const KEEP = 320;                      // sessions kept per symbol (252-day high + warm-up)
const FLOOR = Object.freeze({ price: 2, dollarVol: 2e6 });

const r4 = (x) => Math.round(x * 1e4) / 1e4;
const toRow = (b) => [b.t, r4(b.o), r4(b.h), r4(b.l), r4(b.c), Math.round(b.v)];
const toBar = (r) => ({ t: r[0], o: r[1], h: r[2], l: r[3], c: r[4], v: r[5] });

class BarCache {
  /**
   * @param {object} o
   * @param {object} o.client   AlpacaClient with feed 'sip' ({ bars(symbols, {tf,start,end}) })
   * @param {string|null} o.file  JSON file path (null = memory only, for tests)
   */
  constructor({ client, file = null, now = Date.now, log = () => {}, chunk = 100 } = {}) {
    Object.assign(this, { client, file, now, log, chunk });
    this.rows = {};                  // sym -> [[t,o,h,l,c,v], ...] oldest first
    this.meta = { fullAt: null, updatedAt: null, universe: 0, kept: 0 };
    this.load();
  }
  load() {
    if (!this.file) return;
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (j && j.v === 1 && j.rows && typeof j.rows === 'object') {
        for (const [s, rows] of Object.entries(j.rows)) if (Array.isArray(rows) && rows.every((r) => Array.isArray(r) && r.length === 6 && r.every(Number.isFinite))) this.rows[s] = rows;
        this.meta = { ...this.meta, ...(j.meta || {}) };
      }
    } catch { /* first run or unreadable cache: refetch */ }
  }
  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, meta: this.meta, rows: this.rows }));
    fs.renameSync(tmp, this.file);
  }
  symbols() { return Object.keys(this.rows); }
  bars(sym) { const r = this.rows[sym]; return r ? r.map(toBar) : null; }
  lastT(sym) { const r = this.rows[sym]; return r && r.length ? r[r.length - 1][0] : null; }

  merge(sym, bars) {
    const have = this.rows[sym] || [];
    const by = new Map(have.map((r) => [r[0], r]));
    for (const b of bars) by.set(b.t, toRow(b));   // a refetched day replaces the stored one (late corrections)
    const rows = [...by.values()].sort((a, b) => a[0] - b[0]);
    this.rows[sym] = rows.slice(-KEEP);
  }

  /** Passes the liquidity floor on its stored history (last 20 sessions). */
  liquid(sym) {
    const r = this.rows[sym];
    if (!r || r.length < 20) return false;
    const last = r.slice(-20);
    const dv = last.reduce((s, x) => s + x[4] * x[5], 0) / 20;
    return last[last.length - 1][4] >= FLOOR.price && dv >= FLOOR.dollarVol;
  }

  async fetch(symbols, startMs, onProgress) {
    const end = this.now() - 20 * 60e3;
    let done = 0;
    for (let i = 0; i < symbols.length; i += this.chunk) {
      const part = symbols.slice(i, i + this.chunk);
      const got = await this.client.bars(part, { tf: '1d', start: startMs, end, maxPages: 200 });
      for (const [sym, bars] of Object.entries(got)) if (bars && bars.length) this.merge(sym, bars);
      done += part.length;
      if (onProgress) onProgress(done, symbols.length);
    }
  }

  /**
   * Full refresh: ~15 months of bars for the whole universe, then drop what fails the liquidity floor.
   * `always` symbols (SPY, IWM, ETFs) are kept regardless.
   */
  async refreshAll(universe, { always = [], onProgress } = {}) {
    const start = this.now() - 460 * 86400e3;
    this.rows = {};
    await this.fetch([...new Set([...always, ...universe])], start, onProgress);
    const keep = new Set(always);
    for (const s of Object.keys(this.rows)) if (!keep.has(s) && !this.liquid(s)) delete this.rows[s];
    this.meta = { ...this.meta, fullAt: this.now(), updatedAt: this.now(), universe: universe.length, kept: Object.keys(this.rows).length };
    this.save();
    return this.meta;
  }
  /** Daily top-up: the last ~10 calendar days for every kept symbol (replaces late-corrected bars). */
  async update({ onProgress } = {}) {
    const start = this.now() - 10 * 86400e3;
    await this.fetch(this.symbols(), start, onProgress);
    this.meta = { ...this.meta, updatedAt: this.now(), kept: Object.keys(this.rows).length };
    this.save();
    return this.meta;
  }
  needsFull(maxAgeDays = 7) { return !this.meta.fullAt || this.now() - this.meta.fullAt > maxAgeDays * 86400e3 || !this.symbols().length; }
}

module.exports = { BarCache, KEEP, FLOOR, toRow, toBar };

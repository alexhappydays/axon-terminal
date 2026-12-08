'use strict';
// History recorder: one line per UTC hour with what the desk could see for its top coins, so the
// news, funding, whale and order-book signals can be backtested later (research 'recorded-replay',
// 'model-retrain'), and the source of oi:history for the charts.
//
// dir/history/snap-YYYY-MM.jsonl:
//   { t: hourMs, c: { COIN: [px, fundingApr, oiUsdM, news, whale, imbalance, score, regime] },
//     a: { COIN: [pxAgeS, ctxAgeS, newsAgeS, whaleAgeS, bookAgeS, featAgeS] }, r: recordedAt }
// Unknown values are null, never 0 (audit MD-4). `a` carries the age in seconds of each input at
// recording time (null when the input is missing), so a reader can tell fresh from stale values.
// dir/history/news-YYYY-MM.jsonl: { t, id, src, title, coins, s, i, cat, by } per scored story, once.
const fs = require('fs');
const path = require('path');

const HOUR = 3600e3;
const monthOf = (t) => new Date(t).toISOString().slice(0, 7);
const fin = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const round = (v, d) => { const n = fin(v); return n == null ? null : +n.toFixed(d); };
const ageS = (now, t) => { const n = fin(t); return n == null ? null : Math.max(0, Math.round((now - n) / 1000)); };

class Recorder {
  /**
   * @param {object} o
   * @param {string} o.dir                 data folder (files under dir/history)
   * @param {object} o.store               engine/store.js (status in 'recorder')
   * @param {() => Array} o.sample         rows [{ coin, px, pxT, fundingApr, oiUsd, ctxT, news, newsT, whale, whaleT, imbalance, bookT, score, regime, featT }]
   * @param {() => number} [o.now]         server time
   * @param {(level,msg)=>void} [o.log]
   * @param {number} [o.maxCoins=30]
   */
  constructor({ dir, store, sample, now = Date.now, log = () => {}, maxCoins = 30 } = {}) {
    if (!dir) throw new Error('Recorder needs a data folder');
    this.dir = path.join(dir, 'history');
    fs.mkdirSync(this.dir, { recursive: true });
    this.store = store; this.sample = sample; this.now = now; this.log = log; this.maxCoins = maxCoins;
    const st = store ? store.load('recorder', null) : null;
    this.state = { since: 0, hours: 0, headlines: 0, lastHour: 0, lastError: null, ...(st && typeof st === 'object' ? st : {}) };
    this.newsSeen = new Set();
    this.loadNewsSeen();
    this.oiCache = null;          // { key, rows }
    this.timer = null;
  }

  start(everyMs = 60e3) {
    this.stop();
    this.timer = setInterval(() => { try { this.tick(); } catch (e) { this.fail(e); } }, everyMs);
    if (this.timer.unref) this.timer.unref();
  }
  stop() { clearInterval(this.timer); this.timer = null; }

  fail(e) {
    this.state.lastError = { t: this.now(), error: String(e && e.message || e).slice(0, 200) };
    this.log('error', `recorder: ${this.state.lastError.error}`);
    this.save();
  }
  save() { if (this.store) this.store.save('recorder', this.state); }

  /** Writes the snapshot for the current hour if it has not been written yet. Returns the line or null. */
  tick() {
    const now = this.now();
    const hour = Math.floor(now / HOUR) * HOUR;
    if (hour === this.state.lastHour) return null;
    let rows;
    try { rows = this.sample() || []; } catch (e) { this.fail(e); return null; }
    const c = {}, a = {};
    for (const r of rows.slice(0, this.maxCoins)) {
      if (!r || !r.coin) continue;
      const px = fin(r.px);
      if (px == null) continue;                       // a row without a price is not recorded
      c[r.coin] = [px, round(r.fundingApr, 2), r.oiUsd == null ? null : round(r.oiUsd / 1e6, 2), round(r.news, 3), round(r.whale, 3), round(r.imbalance, 3), round(r.score, 3), r.regime || null];
      a[r.coin] = [ageS(now, r.pxT), ageS(now, r.ctxT), ageS(now, r.newsT), ageS(now, r.whaleT), ageS(now, r.bookT), ageS(now, r.featT)];
    }
    if (!Object.keys(c).length) {
      // Nothing priced this hour (feeds down): no line is written and the gap stays visible.
      if (this.state.lastSkip !== hour) { this.state.lastSkip = hour; this.log('warn', `recorder: no priced coins for ${new Date(hour).toISOString().slice(0, 13)}h; hour not recorded`); this.save(); }
      return null;
    }
    const line = { t: hour, c, a, r: now };
    try {
      fs.appendFileSync(path.join(this.dir, `snap-${monthOf(hour)}.jsonl`), JSON.stringify(line) + '\n');
    } catch (e) { this.fail(e); return null; }
    if (!this.state.since) this.state.since = hour;
    this.state.lastHour = hour; this.state.hours++; this.state.lastError = null;
    this.oiCache = null;
    this.save();
    return line;
  }

  // ---------------------------------------------------------------- news lines
  loadNewsSeen() {
    try {
      const f = path.join(this.dir, `news-${monthOf(this.now())}.jsonl`);
      if (!fs.existsSync(f)) return;
      const lines = fs.readFileSync(f, 'utf8').split('\n').slice(-5000);
      for (const l of lines) { if (!l) continue; try { const j = JSON.parse(l); if (j.id) this.newsSeen.add(j.id); } catch { /* torn line */ } }
    } catch (e) { this.log('warn', `recorder: could not read this month's news log (${e.message}); duplicates possible`); }
  }

  /** Records scored news Intel items (kind 'news' with meta.score) once per story id. */
  recordNews(items) {
    const lines = [];
    for (const it of items || []) {
      if (!it || it.kind !== 'news' || !it.meta || !it.meta.score || this.newsSeen.has(it.id)) continue;
      const sc = it.meta.score;
      this.newsSeen.add(it.id);
      lines.push(JSON.stringify({ t: it.t, id: it.id, src: it.source, title: String(it.title || '').slice(0, 200), coins: it.assets || [], s: round(sc.sentiment, 3), i: round(sc.impact, 3), cat: it.meta.category || null, by: sc.by || null }));
    }
    if (this.newsSeen.size > 20000) this.newsSeen = new Set([...this.newsSeen].slice(-10000));
    if (!lines.length) return 0;
    try { fs.appendFileSync(path.join(this.dir, `news-${monthOf(this.now())}.jsonl`), lines.join('\n') + '\n'); }
    catch (e) { this.fail(e); return 0; }
    this.state.headlines += lines.length;
    this.save();
    return lines.length;
  }

  // ---------------------------------------------------------------- readers
  snapFiles() {
    try { return fs.readdirSync(this.dir).filter((f) => /^snap-\d{4}-\d{2}\.jsonl$/.test(f)).sort(); } catch { return []; }
  }

  /** Open interest recorded for a coin: [{ t, oiUsd, src }] oldest first (only hours with a value). */
  oiHistory(coin, { since = 0 } = {}) {
    const key = `${this.state.lastHour}|${this.snapFiles().join(',')}`;
    if (!this.oiCache || this.oiCache.key !== key) {
      const byCoin = new Map();
      for (const f of this.snapFiles()) {
        let txt;
        try { txt = fs.readFileSync(path.join(this.dir, f), 'utf8'); } catch (e) { this.log('warn', `recorder: cannot read ${f}: ${e.message}`); continue; }
        for (const l of txt.split('\n')) {
          if (!l) continue;
          let j; try { j = JSON.parse(l); } catch { continue; }
          for (const [cn, v] of Object.entries(j.c || {})) {
            const oiM = Array.isArray(v) ? fin(v[2]) : null;
            if (oiM == null) continue;
            if (!byCoin.has(cn)) byCoin.set(cn, []);
            byCoin.get(cn).push({ t: j.t, oiUsd: oiM * 1e6, src: 'AXIOM recorder (Hyperliquid metaAndAssetCtxs, hourly)' });
          }
        }
      }
      for (const rows of byCoin.values()) rows.sort((x, y) => x.t - y.t);
      this.oiCache = { key, byCoin };
    }
    return (this.oiCache.byCoin.get(coin) || []).filter((r) => r.t >= since);
  }

  status() {
    return { since: this.state.since || null, hours: this.state.hours, headlines: this.state.headlines, lastHour: this.state.lastHour || null, lastError: this.state.lastError || null,
      label: this.state.since ? `recorded hourly since ${new Date(this.state.since).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'nothing recorded yet' };
  }
}

module.exports = { Recorder };

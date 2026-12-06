// Token unlock calendar from DefiLlama's emissions datasets (ported from baseline extras.js runUnlocks).
// Changes from the baseline (MD-14): HYPE is mapped ('hyperliquid'); past days are dropped at read time, not
// only at fetch time; the denominator is CoinGecko circulating supply when the caller provides it, otherwise
// the sum of DefiLlama-documented unlocked tokens — and the item says which; per-token failures are reported;
// coins with no documented upcoming unlocks are listed as such (with where the documented schedule ends).
const path = require('path');
const { EventEmitter } = require('events');
const http = require('../net/http');
const { Poller, loadJson, saveJson, defaultLog, clean, makeIntel } = require('./sources');

const UNLOCK_SLUGS = {
  HYPE: 'hyperliquid',
  ARB: 'arbitrum-foundation', OP: 'optimism-foundation', APT: 'aptos', SUI: 'sui-foundation', TIA: 'celestia', ENA: 'ethena', JUP: 'jupiter',
  ZRO: 'layerzero', WLD: 'worldcoin', PYTH: 'pyth', ONDO: 'ondo-finance', AVAX: 'avalanche', SEI: 'sei', DYDX: 'dydx', IMX: 'immutablex',
  ZK: 'zksync-era', SOL: 'solana', AAVE: 'aave', UNI: 'uniswap', PENDLE: 'pendle', JTO: 'jito', PUMP: 'pump', NEAR: 'near-protocol',
  TAO: 'bittensor', BERA: 'berachain', MOVE: 'movement', TRUMP: 'official-trump', XPL: 'plasma', ASTER: 'aster', LIT: 'lighter',
};
const DAY = 86400e3;

/**
 * Analyses one emissions dataset (pure). Returns future daily unlock amounts within the horizon, the documented
 * unlocked total now, where the documented schedule ends, and upcoming scheduled events from metadata.
 */
function analyzeEmissions(d, now, horizonDays = 30) {
  const sections = d && d.documentedData && Array.isArray(d.documentedData.data) ? d.documentedData.data : null;
  if (!sections || !sections.length) throw new Error('emissions dataset has no documentedData');
  const nowS = now / 1000, endS = nowS + horizonDays * 86400;
  const byDay = new Map(), bySection = new Map();
  let documentedNow = 0, docEnd = 0;
  for (const sec of sections) {
    const pts = Array.isArray(sec.data) ? sec.data : [];
    let prev = null, atNow = 0;
    for (const pt of pts) {
      if (!Number.isFinite(pt.timestamp) || !Number.isFinite(pt.unlocked)) continue;
      docEnd = Math.max(docEnd, pt.timestamp);
      if (pt.timestamp <= nowS) atNow = pt.unlocked;
      else if (pt.timestamp <= endS && prev != null && pt.unlocked > prev) {
        const v = pt.unlocked - prev;
        byDay.set(pt.timestamp, (byDay.get(pt.timestamp) || 0) + v);
        const key = `${pt.timestamp}`;
        if (!bySection.has(key)) bySection.set(key, []);
        bySection.get(key).push(clean(sec.label, 40));
      }
      prev = pt.unlocked;
    }
    documentedNow += atNow;
  }
  const daily = [...byDay.entries()].sort((a, b) => a[0] - b[0]).map(([t, tokens]) => ({ t: t * 1000, tokens, sections: [...new Set(bySection.get(`${t}`))].slice(0, 4) }));
  const events = ((d.metadata && d.metadata.events) || [])
    .filter((e) => Number.isFinite(e.timestamp) && e.timestamp > nowS && e.timestamp <= endS)
    .map((e) => ({ t: e.timestamp * 1000, type: clean(e.unlockType, 12) || null, category: clean(e.category, 24) || null,
      tokens: Array.isArray(e.noOfTokens) ? e.noOfTokens.filter(Number.isFinite) : [],
      text: clean(String(e.description || '').replace(/\{tokens\[(\d)\]\}/g, (m, i) => (Number.isFinite(e.noOfTokens && e.noOfTokens[i]) ? Math.round(e.noOfTokens[i]).toLocaleString('en-US') : '?'))
        .replace('{timestamp}', new Date(e.timestamp * 1000).toISOString().slice(0, 10)), 160) }));
  const sm = d.supplyMetrics || {};
  return { daily, events, documentedNow, docEnd: docEnd ? docEnd * 1000 : null, maxSupply: Number.isFinite(sm.maxSupply) ? sm.maxSupply : null,
    tbdTokens: Number.isFinite(sm.tbdAmount) && sm.tbdAmount > 0 ? sm.tbdAmount : null, geckoId: d.gecko_id ? String(d.gecko_id) : null };
}

/**
 * Summary row for one coin at `now`: keeps only days in (now, now + horizonDays] (the dataset is analysed with a
 * day of slack at fetch time, and past days are dropped at read time), computes the window's % of circulating
 * with the stated basis.
 */
function summarize(coin, slug, a, now, circ, horizonDays = 30) {
  const end = now + horizonDays * DAY;
  const inWindow = (x) => x.t > now && x.t <= end;
  const days = a.daily.filter(inWindow);
  const events = a.events.filter(inWindow);
  const tokens30 = days.reduce((s, x) => s + x.tokens, 0);
  const denom = circ && circ.value > 0 ? { value: circ.value, basis: circ.src || 'CoinGecko circulating supply' }
    : a.documentedNow > 0 ? { value: a.documentedNow, basis: 'sum of DefiLlama-documented unlocked tokens (excludes undocumented supply)' } : null;
  const base = { coin, slug, geckoId: a.geckoId, source: 'DefiLlama emissions', link: `https://defillama.com/unlocks/${slug}`, docEnd: a.docEnd, tbdTokens: a.tbdTokens, denominator: denom, horizonDays };
  if (!days.length) {
    const ends = a.docEnd && a.docEnd < end ? `; documented schedule ends ${new Date(a.docEnd).toISOString().slice(0, 10)}` : '';
    return { ...base, none: true, tokens30: 0, pct30: 0, days: [], events,
      note: `No documented unlocks in the next ${horizonDays} days${ends}${a.tbdTokens ? `; ${Math.round(a.tbdTokens / 1e6).toLocaleString('en-US')}M tokens have no published schedule (TBD)` : ''}` };
  }
  const cliff = days.reduce((m, x) => (x.tokens > m.tokens ? x : m));
  const pctOf = (v) => (denom ? (v / denom.value) * 100 : null);
  return { ...base, none: false, tokens30, pct30: pctOf(tokens30), cliffT: cliff.t, cliffTokens: cliff.tokens, cliffPct: pctOf(cliff.tokens),
    isCliff: cliff.tokens / tokens30 > 0.5, days: days.map((x) => ({ ...x, pct: pctOf(x.tokens) })), events };
}

class Unlocks extends EventEmitter {
  /**
   * @param {object} o
   * @param {()=>Iterable<string>} [o.getAssets]     listed Hyperliquid coins (rows are flagged onHyperliquid)
   * @param {(coin, geckoId)=>({value, src}|null)} [o.getCirculating]  e.g. from GlobalStats.assetMap()[coin].circulating
   */
  constructor({ dir, log = defaultLog, getAssets, getCirculating, everyMs = 12 * 3600e3, horizonDays = 30, spacingMs = 300, slugs = UNLOCK_SLUGS } = {}) {
    super();
    Object.assign(this, { dir, log, getAssets, getCirculating, horizonDays, spacingMs, slugs });
    this.file = dir ? path.join(dir, 'cache', 'unlocks.json') : null;
    const c = this.file ? loadJson(this.file, {}, log) : {};
    this.good = c.good || {};   // slug → { a: analysis, fetchedAt }   (successes only)
    this.errors = {};
    this.flagged = new Set(c.flagged || []);
    this.poller = new Poller({ id: 'unlocks', name: 'DefiLlama token unlocks', everyMs, firstDelayMs: 30000, staleMs: everyMs * 2.5, log, run: () => this.runOnce() });
  }
  start() { this.poller.start(); }
  stop() { this.poller.stop(); this._persist(); }

  async runOnce(now = Date.now()) {
    let ok = 0;
    for (const [coin, slug] of Object.entries(this.slugs)) {
      try {
        const d = await http.getJson(`https://defillama-datasets.llama.fi/emissions/${slug}`, { timeoutMs: 30000, retries: 2 });
        // One day of slack so the cached analysis still covers the full window as `now` advances between fetches;
        // summarize() cuts to exactly horizonDays at read time.
        this.good[slug] = { a: analyzeEmissions(d, now, this.horizonDays + 1), fetchedAt: Date.now() };
        delete this.errors[coin];
        ok++;
      } catch (e) { this.errors[coin] = { slug, error: String(e.message || e).slice(0, 160), at: Date.now() }; }
      if (this.spacingMs) await new Promise((r) => setTimeout(r, this.spacingMs));
    }
    this._persist();
    const failed = Object.keys(this.errors).length;
    if (failed) this.log('warn', `Unlocks: ${failed}/${Object.keys(this.slugs).length} dataset(s) failed: ${Object.entries(this.errors).slice(0, 3).map(([c, e]) => `${c} ${e.error}`).join('; ')}`);
    if (!ok) throw new Error(`all ${Object.keys(this.slugs).length} emissions datasets failed`);
    const v = this.view(now);
    this.emit('unlocks', v);
    const intel = this._intel(v, now);
    if (intel.length) this.emit('intel', intel);
    return `${ok} datasets, ${v.events.filter((e) => !e.none).length} with upcoming unlocks`;
  }

  _persist() { if (this.file) saveJson(this.file, { good: this.good, flagged: [...this.flagged].slice(-300) }, this.log); }

  /** { events: [rows sorted by pct30 desc; rows with none:true last], failed: [{coin, slug, error}], t } — past days always dropped. */
  view(now = Date.now()) {
    let listed = null;
    try { listed = this.getAssets ? new Set(this.getAssets()) : null; } catch { listed = null; }
    const rows = [];
    for (const [coin, slug] of Object.entries(this.slugs)) {
      const g = this.good[slug];
      if (!g) continue;
      let circ = null;
      try { circ = this.getCirculating ? this.getCirculating(coin, g.a.geckoId) : null; } catch { circ = null; }
      const row = summarize(coin, slug, g.a, now, circ, this.horizonDays);
      row.fetchedAt = g.fetchedAt; row.stale = !!this.errors[coin]; row.onHyperliquid = listed ? listed.has(coin) : null;
      if (this.errors[coin]) row.error = this.errors[coin].error;
      rows.push(row);
    }
    rows.sort((a, b) => (a.none - b.none) || ((b.pct30 ?? -1) - (a.pct30 ?? -1)));
    const failed = Object.entries(this.errors).filter(([coin]) => !this.good[this.slugs[coin]]).map(([coin, e]) => ({ coin, slug: e.slug, error: e.error }));
    return { events: rows, failed, t: Date.now(), src: 'DefiLlama emissions datasets', horizonDays: this.horizonDays };
  }

  // Cliff unlocks ≥ 1% of circulating within 7 days become Intel items (once per coin+day).
  _intel(v, now) {
    const out = [];
    for (const r of v.events) {
      if (r.none || !r.cliffPct || r.cliffPct < 1 || r.cliffT - now > 7 * DAY) continue;
      const id = `unlock:${r.coin}:${new Date(r.cliffT).toISOString().slice(0, 10)}`;
      if (this.flagged.has(id)) continue;
      this.flagged.add(id);
      out.push(makeIntel({ id, t: r.fetchedAt, kind: 'risk', severity: r.cliffPct >= 3 ? 'high' : 'notable', observed: true, agent: 'A05', assets: [r.coin],
        title: `${r.coin} unlock ${new Date(r.cliffT).toISOString().slice(0, 10)}: ${Math.round(r.cliffTokens).toLocaleString('en-US')} tokens (${r.cliffPct.toFixed(2)}% of ${r.denominator.basis.startsWith('CoinGecko') ? 'circulating' : 'documented unlocked'})`,
        body: `30-day total ${r.pct30.toFixed(2)}%. Denominator: ${r.denominator.basis}.`, source: 'DefiLlama emissions', link: r.link, meta: { cliffT: r.cliffT } }));
    }
    if (out.length) this._persist();
    return out;
  }

  status() { return { ...this.poller.status(), datasets: Object.keys(this.good).length, errors: { ...this.errors } }; }
}

module.exports = { Unlocks, analyzeEmissions, summarize, UNLOCK_SLUGS };

// CoinGecko market-wide statistics (free public API, polled through http.js's per-host budget):
// - /global: total market cap, 24h change, volume, BTC/ETH dominance; `t` is CoinGecko's own updated_at.
// - /coins/markets top 250: id, symbol, rank, market cap, volume, mapped to Hyperliquid coins only when the
//   symbol match is unambiguous (and, when a Hyperliquid price is available, the prices agree).
// - /coins/categories + per-sector /coins/markets?category=: sector heatmap tiles and per-coin sector tags.
// Nothing is interpolated: on failure the last good snapshot is kept with its own timestamp and `stale: true`.
const path = require('path');
const { EventEmitter } = require('events');
const http = require('../net/http');
const clock = require('../net/clock');
const { Poller, loadJson, saveJson, defaultLog } = require('../intel/sources');

const API = 'https://api.coingecko.com/api/v3';
// Curated sector set for the heatmap. Ids verified against /coins/categories on 2026-12-03.
const SECTORS = [
  'layer-1', 'layer-2', 'decentralized-finance-defi', 'decentralized-exchange', 'decentralized-perpetuals', 'lending-borrowing',
  'meme-token', 'artificial-intelligence', 'ai-agents', 'real-world-assets-rwa', 'gaming', 'exchange-based-tokens',
  'privacy-coins', 'depin', 'oracle', 'liquid-staking', 'infrastructure', 'zero-knowledge-zk',
];
const num = (v) => (v == null || v === '' ? null : Number.isFinite(+v) ? +v : null);

// Hyperliquid prefixes 1000x-denominated contracts with "k" (kPEPE = 1000 PEPE).
function hlBase(coin) {
  if (/^k[A-Z0-9]{2,}$/.test(coin)) return { sym: coin.slice(1), mult: 1000 };
  return { sym: coin, mult: 1 };
}

/**
 * Maps Hyperliquid coins to CoinGecko ids. A coin maps only if exactly one candidate survives:
 * candidates share the symbol; when an HL price is known, candidates whose price disagrees by >10%
 * (after the k-multiplier) are removed. Returns { map: {coin: {...}}, unmapped: [{coin, reason}] }.
 */
function mapToHyperliquid(hlCoins, cgCoins, hlPx = {}) {
  const bySym = new Map();
  for (const c of cgCoins) {
    const s = String(c.symbol || '').toUpperCase();
    if (!s) continue;
    if (!bySym.has(s)) bySym.set(s, new Map());
    bySym.get(s).set(c.id, c); // unique by id (top-250 and sector lists overlap)
  }
  const map = {}, unmapped = [];
  for (const coin of hlCoins) {
    const { sym, mult } = hlBase(coin);
    let cands = [...(bySym.get(sym.toUpperCase())?.values() || [])];
    if (!cands.length) { unmapped.push({ coin, reason: 'no CoinGecko coin with this symbol in the fetched set' }); continue; }
    const px = num(hlPx[coin]);
    let match = 'symbol';
    if (px && px > 0) {
      const ok = cands.filter((c) => num(c.current_price) > 0 && Math.abs((px / mult) / c.current_price - 1) <= 0.10);
      if (!ok.length) { unmapped.push({ coin, reason: `symbol matches ${cands.map((c) => c.id).join(', ')} but price disagrees with Hyperliquid` }); continue; }
      cands = ok; match = 'symbol+price';
    }
    // Wrapped/bridged/pegged copies (e.g. binance-peg-dogecoin) share the symbol and price of the native coin.
    const WRAPPED = /binance-peg|bridged|wrapped|-peg-|wormhole|-bsc$/;
    if (cands.length > 1) { const native = cands.filter((c) => !WRAPPED.test(c.id)); if (native.length) cands = native; }
    if (cands.length !== 1) { unmapped.push({ coin, reason: `ambiguous: ${cands.map((c) => c.id).join(', ')}` }); continue; }
    const c = cands[0];
    map[coin] = { id: c.id, symbol: sym, mult, rank: num(c.market_cap_rank), mcapUsd: num(c.market_cap), volUsd24h: num(c.total_volume),
      circulating: num(c.circulating_supply), match };
  }
  return { map, unmapped };
}

function parseGlobal(j, fetchedAt) {
  const d = j && j.data;
  if (!d || !d.total_market_cap || !Number.isFinite(d.updated_at)) throw new Error('CoinGecko /global: unexpected body');
  const mcap = num(d.total_market_cap.usd), vol = num(d.total_volume && d.total_volume.usd);
  if (!(mcap > 0)) throw new Error('CoinGecko /global: missing total_market_cap.usd');
  const fng = d.fear_and_greed_index && Number.isFinite(+d.fear_and_greed_index.value)
    ? { value: +d.fear_and_greed_index.value, label: String(d.fear_and_greed_index.sentiment || '').replace(/_/g, ' ').slice(0, 30), src: 'CoinGecko /global' } : null;
  return {
    mcapUsd: mcap, mcapChgPct24h: num(d.market_cap_change_percentage_24h_usd), volUsd24h: vol,
    btcDom: num(d.market_cap_percentage && d.market_cap_percentage.btc), ethDom: num(d.market_cap_percentage && d.market_cap_percentage.eth),
    activeCoins: num(d.active_cryptocurrencies), fng,
    t: d.updated_at * 1000, fetchedAt, src: 'CoinGecko',
  };
}

function parseMarkets(arr) {
  if (!Array.isArray(arr)) throw new Error('CoinGecko /coins/markets: expected an array');
  return arr.filter((c) => c && c.id && c.symbol).map((c) => ({
    id: String(c.id), symbol: String(c.symbol).toUpperCase(), name: String(c.name || '').slice(0, 60),
    rank: num(c.market_cap_rank), mcapUsd: num(c.market_cap), volUsd24h: num(c.total_volume), priceUsd: num(c.current_price),
    chgPct24h: num(c.price_change_percentage_24h), circulating: num(c.circulating_supply),
    t: Date.parse(c.last_updated) || null,
  }));
}

function parseCategories(arr) {
  if (!Array.isArray(arr)) throw new Error('CoinGecko /coins/categories: expected an array');
  return arr.filter((c) => c && c.id).map((c) => ({
    id: String(c.id), name: String(c.name || c.id).slice(0, 60), mcapUsd: num(c.market_cap), chgPct24h: num(c.market_cap_change_24h),
    volUsd24h: num(c.volume_24h), top3: Array.isArray(c.top_3_coins_id) ? c.top_3_coins_id.slice(0, 3).map(String) : [],
    t: Date.parse(c.updated_at) || null,
  }));
}

class GlobalStats extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir            data folder (cache under dir/cache)
   * @param {(level,msg)=>void} o.log
   * @param {()=>string[]} [o.getHlCoins]   live Hyperliquid coins (falls back to HL `meta` via http.js)
   * @param {()=>object}   [o.getHlMids]    { coin: px } for the price cross-check (falls back to HL `allMids`)
   * @param {string}       [o.apiKey]       optional CoinGecko demo key (x-cg-demo-api-key)
   */
  constructor({ dir, log = defaultLog, getHlCoins, getHlMids, apiKey, globalMs = 90e3, marketsMs = 5 * 60e3, categoriesMs = 30 * 60e3, sectorsMs = 6 * 3600e3, staleMs = 10 * 60e3 } = {}) {
    super();
    this.dir = dir; this.log = log; this.getHlCoins = getHlCoins; this.getHlMids = getHlMids; this.apiKey = apiKey; this.staleMs = staleMs;
    this.file = dir ? path.join(dir, 'cache', 'coingecko.json') : null;
    const c = this.file ? loadJson(this.file, {}, log) : {};
    this.g = c.global || null;
    this.mkts = c.markets || null;            // { list, t, fetchedAt }
    this.cats = c.categories || null;         // { list, t, fetchedAt }
    this.sectorMembers = c.sectorMembers || {}; // { sectorId: { ids:[cgId], coins:[cg rows], fetchedAt } }
    this.mapping = c.mapping || { map: {}, unmapped: [], t: 0 };
    this.sectorsMs = sectorsMs;
    // Snapshots are published from the pollers' onSuccess/onFailure hooks, i.e. after the run's outcome is
    // recorded, so the `stale` flag in what consumers receive matches the poller state.
    const pub = (ev, view) => () => { const v = view(); if (v) this.emit(ev, v); };
    const mk = (o, ev, view) => new Poller({ log, ...o, onSuccess: pub(ev, view), onFailure: pub(ev, view) });
    this.pollers = [
      mk({ id: 'cg-global', name: 'CoinGecko /global', everyMs: globalMs, run: () => this.refreshGlobal() }, 'global', () => this.global()),
      mk({ id: 'cg-markets', name: 'CoinGecko /coins/markets', everyMs: marketsMs, firstDelayMs: 2500, run: () => this.refreshMarkets() }, 'markets', () => this.markets()),
      mk({ id: 'cg-categories', name: 'CoinGecko /coins/categories', everyMs: categoriesMs, firstDelayMs: 5000, run: () => this.refreshCategories() }, 'sectors', () => this.sectors()),
      // Sector membership changes slowly: on start, wait until the oldest cached member list is due (min 20 s)
      // so a restart does not spend ~18 keyless CoinGecko requests competing with /global and /coins/markets.
      mk({ id: 'cg-sectors', name: 'CoinGecko sector members', everyMs: sectorsMs, firstDelayMs: this._sectorsDueInMs(Date.now()), run: () => this.refreshSectors() },
        'sectors', () => this.sectors()),
    ];
  }

  // ms until the oldest cached sector member list is older than sectorsMs (20 s minimum).
  _sectorsDueInMs(now) {
    const ages = SECTORS.map((id) => (this.sectorMembers[id] && this.sectorMembers[id].fetchedAt) || 0);
    return Math.max(20000, Math.min(...ages) + this.sectorsMs - now);
  }

  start() { for (const p of this.pollers) p.start(); }
  stop() { for (const p of this.pollers) p.stop(); this._persist(); }

  async _get(urlPath, retries = 3) {
    const headers = { Accept: 'application/json' };
    if (this.apiKey) headers['x-cg-demo-api-key'] = this.apiKey;
    return http.request({ url: API + urlPath, headers, timeoutMs: 20000, retries });
  }

  // refresh* functions update state and return a summary; the pollers publish the views afterwards.
  async refreshGlobal() {
    const r = await this._get('/global');
    this.g = parseGlobal(r.data, Date.now());
    this._persist();
    const v = this.g;
    return `mcap ${(v.mcapUsd / 1e12).toFixed(3)}T, BTC dom ${v.btcDom?.toFixed(1)}%, updated ${new Date(v.t).toISOString().slice(11, 19)}Z`;
  }

  async refreshMarkets() {
    const r = await this._get('/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=250&page=1&sparkline=false');
    const list = parseMarkets(r.data);
    if (list.length < 50) throw new Error(`CoinGecko /coins/markets returned only ${list.length} coins`);
    const ts = list.map((c) => c.t).filter(Boolean);
    this.mkts = { list, t: ts.length ? Math.max(...ts) : null, fetchedAt: Date.now() };
    await this._remap();
    this._persist();
    return `${list.length} coins, ${Object.keys(this.mapping.map).length} mapped to Hyperliquid`;
  }

  async refreshCategories() {
    const r = await this._get('/coins/categories');
    const list = parseCategories(r.data);
    if (!list.length) throw new Error('CoinGecko /coins/categories returned no categories');
    const ts = list.map((c) => c.t).filter(Boolean);
    this.cats = { list, t: ts.length ? Math.max(...ts) : null, fetchedAt: Date.now() };
    this._persist();
    return `${list.length} categories`;
  }

  /**
   * Sector membership changes slowly: one request per sector, spaced 3 s apart. Lists fetched less than half a
   * cycle ago are kept (so a retry only fetches what is missing). On HTTP 429 the loop stops instead of
   * queueing the rest behind CoinGecko's block; the run then fails so the poller retries with backoff, and
   * the sectors already fetched are kept.
   */
  async refreshSectors({ spacingMs = 3000 } = {}) {
    const failed = [], now = Date.now();
    let fetched = 0, kept = 0, limited = null;
    for (const id of SECTORS) {
      const c = this.sectorMembers[id];
      if (c && now - c.fetchedAt < this.sectorsMs / 2) { kept++; continue; }
      try {
        const r = await this._get(`/coins/markets?vs_currency=usd&category=${encodeURIComponent(id)}&order=market_cap_desc&per_page=100&page=1&sparkline=false`, 1);
        const coins = parseMarkets(r.data);
        this.sectorMembers[id] = { ids: coins.map((x) => x.id), coins: coins.map((x) => ({ id: x.id, symbol: x.symbol, priceUsd: x.priceUsd })), fetchedAt: Date.now() };
        fetched++;
      } catch (e) {
        failed.push(`${id}: ${e.message}`);
        if (e.status === 429) { limited = e.message; break; }
      }
      if (spacingMs) await new Promise((res) => setTimeout(res, spacingMs));
    }
    if (fetched) { await this._remap(); this._persist(); }
    const missing = SECTORS.length - fetched - kept;
    if (limited) throw new Error(`rate limited after ${fetched} sector(s) this run (${kept} fresh in cache, ${missing} pending; will retry): ${limited}`);
    if (!fetched && !kept) throw new Error(`all sector requests failed (${failed[0]})`);
    if (failed.length) this.log('warn', `CoinGecko sectors: ${failed.length}/${SECTORS.length} failed: ${failed.slice(0, 3).join('; ')}`);
    return `${fetched} fetched, ${kept} fresh in cache, ${failed.length} failed of ${SECTORS.length} sectors`;
  }

  async _hlCoins() {
    if (this.getHlCoins) { const c = this.getHlCoins(); if (c && c.length) return c; }
    const meta = await http.hlInfo({ type: 'meta' });
    return (meta.universe || []).filter((u) => !u.isDelisted).map((u) => u.name);
  }
  async _hlMids() {
    if (this.getHlMids) { const m = this.getHlMids(); if (m && Object.keys(m).length) return m; }
    try { return await http.hlInfo({ type: 'allMids' }); } catch (e) { this.log('warn', `HL allMids for CoinGecko mapping unavailable (${e.message}); mapping by symbol only`); return {}; }
  }

  async _remap() {
    if (!this.mkts) return;
    let coins;
    try { coins = await this._hlCoins(); } catch (e) { this.log('warn', `CoinGecko→Hyperliquid mapping skipped: ${e.message}`); return; }
    const mids = await this._hlMids();
    const cg = [...this.mkts.list.map((c) => ({ id: c.id, symbol: c.symbol, current_price: c.priceUsd, market_cap_rank: c.rank, market_cap: c.mcapUsd, total_volume: c.volUsd24h, circulating_supply: c.circulating }))];
    const known = new Set(cg.map((c) => c.id));
    for (const s of Object.values(this.sectorMembers)) for (const c of s.coins || []) if (!known.has(c.id)) { known.add(c.id); cg.push({ id: c.id, symbol: c.symbol, current_price: c.priceUsd }); }
    const { map, unmapped } = mapToHyperliquid(coins, cg, mids);
    // Sector tags per mapped coin.
    for (const m of Object.values(map)) m.categories = SECTORS.filter((s) => this.sectorMembers[s] && this.sectorMembers[s].ids.includes(m.id));
    this.mapping = { map, unmapped, t: Date.now() };
  }

  _persist() {
    if (!this.file) return;
    saveJson(this.file, { global: this.g, markets: this.mkts, categories: this.cats, sectorMembers: this.sectorMembers, mapping: this.mapping }, this.log);
  }

  _stale(t, fetchedAt, pollerId) {
    if (!t) return true;
    const now = clock.serverNow();
    const p = this.pollers.find((x) => x.id === pollerId);
    const st = p ? p.status().state : 'live';
    return now - t > this.staleMs || (fetchedAt && now - fetchedAt > (p ? p.staleMs : this.staleMs)) || st === 'down' || st === 'stale';
  }

  /** Contract shape for MarketHub.global(): { mcapUsd, mcapChgPct24h, volUsd24h, btcDom, ethDom, t, src, stale } (+ fng, ageMs). null until first success. */
  global() {
    if (!this.g) return null;
    return { ...this.g, stale: this._stale(this.g.t, this.g.fetchedAt, 'cg-global'), ageMs: clock.serverNow() - this.g.t };
  }

  /** Top-250 list with Hyperliquid mapping attached. */
  markets() {
    if (!this.mkts) return null;
    const rev = {};
    for (const [coin, m] of Object.entries(this.mapping.map)) rev[m.id] = coin;
    return { list: this.mkts.list.map((c) => ({ ...c, hl: rev[c.id] || null })), t: this.mkts.t, fetchedAt: this.mkts.fetchedAt, src: 'CoinGecko /coins/markets',
      stale: this._stale(this.mkts.t, this.mkts.fetchedAt, 'cg-markets') };
  }

  /** { [hlCoin]: { id, mcapUsd, rank, categories, mult, match } } for MarketHub.universe()'s `cg` field. */
  assetMap() { return this.mapping.map; }
  unmapped() { return this.mapping.unmapped; }

  /** Sector heatmap tiles: CoinGecko's own category aggregates, plus which Hyperliquid coins belong to each. */
  sectors() {
    if (!this.cats) return null;
    const byId = new Map(this.cats.list.map((c) => [c.id, c]));
    const hlBy = {};
    for (const [coin, m] of Object.entries(this.mapping.map)) for (const s of m.categories || []) (hlBy[s] || (hlBy[s] = [])).push(coin);
    const tiles = SECTORS.map((id) => {
      const c = byId.get(id);
      if (!c) return { id, name: id, missing: true };
      return { ...c, hlCoins: hlBy[id] || [], membersFetchedAt: this.sectorMembers[id]?.fetchedAt || null };
    });
    return { tiles, all: this.cats.list.filter((c) => c.mcapUsd != null).sort((a, b) => b.mcapUsd - a.mcapUsd).slice(0, 120),
      t: this.cats.t, fetchedAt: this.cats.fetchedAt, src: 'CoinGecko /coins/categories', stale: this._stale(this.cats.t, this.cats.fetchedAt, 'cg-categories') };
  }

  /** Feed-status rows for every CoinGecko poller. */
  status() { return this.pollers.map((p) => p.status()); }
}

module.exports = { GlobalStats, mapToHyperliquid, parseGlobal, parseMarkets, parseCategories, hlBase, SECTORS };

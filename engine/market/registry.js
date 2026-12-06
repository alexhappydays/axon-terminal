// Symbol registry: which instruments exist, on which venue, in which quote currency.
// - Hyperliquid perps from `meta` (maxLeverage, szDecimals, marginTables kept for the risk engine,
//   delisted flagged) and spot pairs from `spotMeta` (so `@nnn` allMids keys can be named).
// - allMids keys are classified: perp coin, spot (`@nnn` or `PURR/USDC`), outcome market (`#nnnn`).
// - Spot venue listings (Coinbase, Kraken, Binance.US) map an asset to its best USD-like market,
//   preferring a USD quote over USDT over USDC, each tagged { venue, type, base, quote }.
// - Stablecoin conversion: live USDT/USD and USDC/USD quotes from the venues; conversions report the
//   rate, its source and age, and are marked stale rather than silently reused.
const VENUES = {
  hl: { name: 'Hyperliquid', type: 'perp' },
  cb: { name: 'Coinbase', type: 'spot' },
  kr: { name: 'Kraken', type: 'spot' },
  bus: { name: 'Binance.US', type: 'spot' },
  us: { name: 'US stocks (Alpaca)', type: 'stock' },
};
const QUOTE_PREF = ['USD', 'USDT', 'USDC'];
const FX_STALE_MS = 120e3;

// HL lists some low-priced tokens in thousands: kPEPE = 1000 PEPE.
function hlBase(coin) {
  const m = /^k([A-Z0-9]{2,})$/.exec(coin);
  return m ? { base: m[1], scale: 1000 } : { base: coin, scale: 1 };
}

class Registry {
  constructor({ now = Date.now } = {}) {
    this._now = now;
    this.perpsByCoin = new Map();   // coin -> perp record
    this.marginTables = new Map();  // id -> { description, tiers: [{ lowerBound, maxLeverage }] }
    this.spotByKey = new Map();     // '@107' | 'PURR/USDC' -> { key, name, base, quote, index }
    this.venueMarkets = { cb: new Map(), kr: new Map(), bus: new Map(), us: new Map() }; // market -> { market, base, quote, status, ... }
    this.byBase = { cb: new Map(), kr: new Map(), bus: new Map(), us: new Map() };       // base -> [market rec]
    this.fxQuotes = new Map();      // `${quote}|${venue}` -> { quote, venue, rate, t, src }
    this.hlLoadedAt = null;
    this.collateral = 'USDC';
  }

  // ------------------------------------------------------------------ Hyperliquid
  setHlMeta(meta, spotMeta) {
    if (!meta || !Array.isArray(meta.universe)) throw new Error('registry: meta.universe missing');
    const tables = new Map();
    for (const row of meta.marginTables || []) {
      const [id, tbl] = row;
      tables.set(id, {
        description: tbl.description || '',
        tiers: (tbl.marginTiers || []).map((x) => ({ lowerBound: Number(x.lowerBound), maxLeverage: Number(x.maxLeverage) })),
      });
    }
    const perps = new Map();
    meta.universe.forEach((u, index) => {
      const { base, scale } = hlBase(u.name);
      perps.set(u.name, {
        coin: u.name, index, base, scale, quote: 'USDC', type: 'perp', venue: 'hl',
        szDecimals: u.szDecimals, maxLev: u.maxLeverage, marginTableId: u.marginTableId ?? null,
        delisted: !!u.isDelisted, onlyIsolated: !!u.onlyIsolated, marginMode: u.marginMode || null,
      });
    });
    this.perpsByCoin = perps;
    this.marginTables = tables;
    if (spotMeta) this.setHlSpotMeta(spotMeta);
    this.hlLoadedAt = this._now();
  }

  setHlSpotMeta(spotMeta) {
    const tokens = new Map((spotMeta.tokens || []).map((t) => [t.index, t]));
    const spot = new Map();
    for (const u of spotMeta.universe || []) {
      const [b, q] = u.tokens || [];
      const base = tokens.get(b)?.name ?? null;
      const quote = tokens.get(q)?.name ?? null;
      // allMids keys a spot pair by its name when it has a canonical one (PURR/USDC), else by @index.
      const key = u.name && !u.name.startsWith('@') ? u.name : `@${u.index}`;
      spot.set(key, { key, name: base && quote ? `${base}/${quote}` : u.name, base, quote, index: u.index, type: 'spot', venue: 'hl' });
    }
    this.spotByKey = spot;
  }

  perp(coin) { return this.perpsByCoin.get(coin) || null; }
  isPerp(coin) { const p = this.perpsByCoin.get(coin); return !!p && !p.delisted; }
  perps({ includeDelisted = false } = {}) { return [...this.perpsByCoin.values()].filter((p) => includeDelisted || !p.delisted); }

  // Margin tiers for a coin, needed for liquidation prices (maintenance margin = 1 / (2 * tier maxLeverage)).
  marginTiers(coin) {
    const p = this.perp(coin);
    if (!p) return null;
    const t = p.marginTableId != null ? this.marginTables.get(p.marginTableId) : null;
    // Ids below 50 are plain tables whose id equals the max leverage (HL convention); fall back to maxLev.
    return t ? t.tiers : [{ lowerBound: 0, maxLeverage: p.maxLev }];
  }
  // Max leverage allowed for a position notional (USD) on a coin, by tier.
  maxLeverageFor(coin, notionalUsd) {
    const tiers = this.marginTiers(coin);
    if (!tiers) return null;
    let lev = tiers[0].maxLeverage;
    for (const t of tiers) if (notionalUsd >= t.lowerBound) lev = t.maxLeverage;
    return lev;
  }

  // 'perp' | 'spot' | 'outcome' | 'unknown' for an allMids key.
  classifyMidKey(k) {
    if (k.startsWith('#')) return 'outcome';
    if (k.startsWith('@') || this.spotByKey.has(k)) return 'spot';
    if (this.perpsByCoin.has(k)) return 'perp';
    return 'unknown';
  }
  // Keeps only live perp coins from an allMids map; reports what was filtered.
  filterPerpMids(mids) {
    const out = {}; const dropped = { spot: 0, outcome: 0, unknown: 0, delisted: 0 };
    for (const [k, v] of Object.entries(mids || {})) {
      const c = this.classifyMidKey(k);
      if (c !== 'perp') { dropped[c]++; continue; }
      if (!this.isPerp(k)) { dropped.delisted++; continue; }
      const p = Number(v);
      if (Number.isFinite(p) && p > 0) out[k] = p;
    }
    return { mids: out, dropped };
  }
  spotName(k) { return this.spotByKey.get(k)?.name || null; }

  // ------------------------------------------------------------------ spot venues
  // list: [{ market, base, quote, status: 'online'|'offline', ...extra }]
  setVenueMarkets(venue, list) {
    if (!this.venueMarkets[venue]) throw new Error(`registry: unknown venue ${venue}`);
    const m = new Map(); const by = new Map();
    for (const x of list) {
      const rec = { ...x, venue, type: VENUES[venue].type === 'stock' ? 'stock' : 'spot', key: `${venue}:${x.market}` };
      m.set(x.market, rec);
      if (!by.has(x.base)) by.set(x.base, []);
      by.get(x.base).push(rec);
    }
    this.venueMarkets[venue] = m; this.byBase[venue] = by;
  }
  venueMarket(venue, market) { return this.venueMarkets[venue]?.get(market) || null; }
  hasVenue(venue) { return !!this.venueMarkets[venue] && this.venueMarkets[venue].size > 0; }

  // Best USD-like market for a HL asset on a spot venue: { market, base, quote, scale, key } or null.
  marketFor(venue, asset) {
    const { base, scale } = this.perpsByCoin.has(asset) ? hlBase(asset) : { base: asset, scale: 1 };
    const list = (this.byBase[venue]?.get(base) || []).filter((r) => r.status === 'online');
    for (const q of QUOTE_PREF) {
      const r = list.find((x) => x.quote === q);
      if (r) return { market: r.market, base: r.base, quote: r.quote, scale, key: r.key, venue, type: 'spot' };
    }
    return null;
  }
  venuesFor(asset) {
    const out = {};
    for (const v of ['cb', 'kr', 'bus']) { const m = this.marketFor(v, asset); if (m) out[v] = m.market; }
    return out;
  }

  // Every instrument known, tagged { venue, type, base, quote, market, key }.
  instruments() {
    const out = [];
    for (const p of this.perps()) out.push({ venue: 'hl', type: 'perp', base: p.base, quote: 'USDC', market: p.coin, key: `hl:${p.coin}`, scale: p.scale });
    for (const r of this.venueMarkets.us.values()) out.push({ venue: 'us', type: 'stock', base: r.base, quote: 'USD', market: r.market, key: r.key, status: r.status, name: r.name });
    for (const v of ['cb', 'kr', 'bus']) for (const r of this.venueMarkets[v].values()) out.push({ venue: v, type: 'spot', base: r.base, quote: r.quote, market: r.market, key: r.key, status: r.status });
    return out;
  }

  // HL-perp-centred universe (contract shape) with venue mappings. `cg` attaches CoinGecko data when supplied.
  universe(cgBySymbol = null) {
    return this.perps().map((p) => {
      const entry = { asset: p.coin, hl: { coin: p.coin, maxLev: p.maxLev, szDecimals: p.szDecimals, marginTableId: p.marginTableId, onlyIsolated: p.onlyIsolated }, venues: this.venuesFor(p.coin) };
      if (p.scale !== 1) entry.scale = p.scale;
      const cg = cgBySymbol && cgBySymbol.get(p.base.toUpperCase());
      if (cg) entry.cg = cg;
      return entry;
    });
  }

  // ------------------------------------------------------------------ stablecoin FX
  // Records a live stablecoin/USD observation (mid of bid/ask preferred).
  setFx(quote, venue, rate, t, src) {
    if (!Number.isFinite(rate) || rate <= 0.5 || rate >= 1.5) return; // not a stablecoin price; ignore obviously wrong data
    this.fxQuotes.set(`${quote}|${venue}`, { quote, venue, rate, t, src });
  }
  // { rate, t, src, stale, sources } for converting `quote` to USD, or null when no observation exists.
  fx(quote, now = this._now()) {
    if (quote === 'USD') return { rate: 1, t: now, src: 'identity', stale: false, sources: 0 };
    const obs = [...this.fxQuotes.values()].filter((x) => x.quote === quote);
    if (!obs.length) return null;
    const fresh = obs.filter((x) => now - x.t <= FX_STALE_MS);
    const use = fresh.length ? fresh : obs;
    const rates = use.map((x) => x.rate).sort((a, b) => a - b);
    const mid = rates.length % 2 ? rates[(rates.length - 1) / 2] : (rates[rates.length / 2 - 1] + rates[rates.length / 2]) / 2;
    const t = Math.max(...use.map((x) => x.t));
    return { rate: mid, t, src: use.map((x) => x.src).join('+'), stale: !fresh.length, sources: use.length };
  }
  // Converts a price in `quote` to USD: { usd, fx } or null if no rate is known.
  toUsd(px, quote, now) {
    const f = this.fx(quote, now);
    if (!f || !Number.isFinite(px)) return null;
    return { usd: px * f.rate, fx: f };
  }
}

module.exports = { Registry, VENUES, hlBase, QUOTE_PREF };

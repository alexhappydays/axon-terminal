'use strict';
// Provider capability registry: what each data source AXIOM uses can and cannot supply, on which plan, and
// whether it is working right now. The static part is a declaration checked against provider docs (dates
// below); the live part comes from the engine (`health`). Anything AXIOM has not integrated says so.
//
// Capability values: 'yes' | 'partial' | 'no' | 'not integrated' | 'needs plan' plus a note. A capability
// is 'yes' only when AXIOM actually uses it in this build.

const C = (v, note = '') => ({ v, note });

const PROVIDERS = [
  {
    id: 'alpaca', name: 'Alpaca Market Data (free plan)', modes: ['STOCKS', 'GLOBAL'], secrets: ['alpacaKey', 'alpacaSecret'],
    feed: 'IEX (single exchange, about 2–3% of US volume). Not consolidated (SIP).', checked: '2026-12-05',
    limits: '200 REST calls/min; 1 stream connection; 30 streamed symbols', redistribution: 'Personal use; no redistribution of IEX/SIP data',
    caps: {
      liveTrades: C('partial', 'IEX prints only; no aggressor side'), liveQuotes: C('partial', 'IEX top of book only'),
      consolidated: C('needs plan', 'SIP needs Alpaca Algo Trader Plus'), historicalBars: C('yes', '2016 onward, split- and dividend-adjusted (adjustment=all)'),
      rawBars: C('not integrated', 'unadjusted bars available via adjustment=raw; not wired yet'), corporateActions: C('not integrated', 'Alpaca corporate-actions endpoint not wired yet'),
      symbolLifecycle: C('partial', 'active listing + stable asset id; delisted names not loaded'), exchangeStatus: C('partial', 'AXIOM calendar (holidays, early closes); halts only via stream status messages'),
      depth: C('no', 'no depth on any Alpaca stock feed'), auctions: C('no'), options: C('needs plan', 'options data needs an Alpaca options subscription; not integrated'),
      fundamentals: C('no'), news: C('not integrated'), paperOrders: C('no', 'AXIOM uses its own simulator; Alpaca paper orders are never sent'), live: C('no', 'disabled: no live adapter exists'),
    },
  },
  {
    id: 'sec-edgar', name: 'SEC EDGAR (public APIs)', modes: ['STOCKS'], secrets: ['secContact'],
    feed: 'data.sec.gov submissions + XBRL company facts; www.sec.gov archives', checked: '2026-12-05',
    limits: 'At most 10 requests/second with a declared User-Agent (AXIOM spaces requests ≥150 ms)', redistribution: 'Public domain US government data',
    caps: {
      filings: C('yes', 'filing index with accession, form, acceptance time, links'), fundamentals: C('yes', 'as-reported XBRL facts; restatements kept'),
      filingText: C('not integrated', 'document text/diff not built yet'), ownership13F: C('not integrated'), insiderForm4: C('not integrated'),
      estimates: C('no', 'consensus estimates are licensed data; none connected'),
    },
  },
  {
    id: 'databento', name: 'Databento (CME Globex, pay per download)', modes: ['GLOBAL', 'CRYPTO'], secrets: ['databento'],
    feed: 'GLBX.MDP3 ohlcv-1m continuous front month (history only)', checked: '2026-12-04',
    limits: 'Each download priced by Databento and confirmed by you in the app', redistribution: 'Per Databento licence; personal research',
    caps: { historicalBars: C('yes', 'after you buy the download'), live: C('no', 'live CME data not subscribed') },
  },
  {
    id: 'hyperliquid', name: 'Hyperliquid', modes: ['CRYPTO'], secrets: [], feed: 'Public info API + WebSocket', checked: '2026-12-01',
    limits: '1200 weight/min per IP', redistribution: 'Public API',
    caps: { liveTrades: C('yes', 'with aggressor side'), liveQuotes: C('yes'), depth: C('yes', 'L2, 20 levels a side'), historicalBars: C('yes', '5000 bars per timeframe'), funding: C('yes'), paperOrders: C('yes', 'AXIOM simulator'), live: C('no', 'live gate locked') },
  },
  { id: 'coinbase', name: 'Coinbase Exchange', modes: ['CRYPTO'], secrets: [], feed: 'Public REST + WebSocket', checked: '2026-12-01', limits: 'Public rate limits', redistribution: 'Public API', caps: { liveTrades: C('yes'), depth: C('yes', 'L2'), historicalBars: C('yes') } },
  { id: 'kraken', name: 'Kraken (spot)', modes: ['CRYPTO'], secrets: [], feed: 'Public REST + WebSocket', checked: '2026-12-01', limits: 'Public rate limits', redistribution: 'Public API', caps: { liveTrades: C('yes'), depth: C('yes', 'L2'), historicalBars: C('partial', '720 bars per request') } },
  { id: 'binanceus', name: 'Binance.US', modes: ['CRYPTO'], secrets: [], feed: 'Public REST + WebSocket', checked: '2026-12-01', limits: 'Public rate limits', redistribution: 'Public API', caps: { liveTrades: C('yes'), depth: C('yes', 'L2'), historicalBars: C('yes') } },
  { id: 'coingecko', name: 'CoinGecko (free)', modes: ['CRYPTO', 'GLOBAL'], secrets: [], feed: 'Market caps, dominance, sectors', checked: '2026-12-03', limits: '~30 calls/min', redistribution: 'Attribution required', caps: { marketCaps: C('yes'), sectors: C('yes') } },
];

/** Not connected at all yet: listed so the gaps are visible rather than implied. */
const MISSING = [
  { what: 'Consolidated US quotes/trades (SIP)', why: 'needs a paid plan (Alpaca Algo Trader Plus, Databento, Massive/Polygon)' },
  { what: 'Index levels (S&P 500, Nasdaq-100, Dow, Russell, VIX)', why: 'index data is separately licensed; AXIOM shows labelled ETF proxies instead' },
  { what: 'Options chains, OI, IV, Greeks (OPRA)', why: 'needs a licensed options feed' },
  { what: 'Consensus estimates, analyst changes, transcripts', why: 'licensed data; none connected' },
  { what: 'Short interest (FINRA) and borrow fees', why: 'not integrated; Alpaca gives easy/hard-to-borrow only' },
  { what: 'Macro series with vintages (FRED/ALFRED)', why: 'not integrated yet (free API key needed)' },
  { what: 'Sector classification for every stock', why: 'SEC SIC codes are fetched per company on demand only' },
];

function registry(health = {}) {
  return {
    providers: PROVIDERS.map((p) => ({ ...p, health: health[p.id] || { state: 'unknown', detail: 'no live status reported' } })),
    missing: MISSING,
  };
}

module.exports = { PROVIDERS, MISSING, registry };

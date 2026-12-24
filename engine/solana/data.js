'use strict';
// Solana memecoin data adapters: DexScreener (discovery + pair stats), Jupiter Swap V2 (executable
// quotes, and in live mode the swap), Solana JSON-RPC (mint authorities, holder concentration,
// balances). All requests go through engine/net/http.js (per-host budgets, retries on 429/5xx).
//
// Rules: amounts that touch money are BigInt raw units; a malformed record is dropped (quarantined)
// and counted, never repaired with a guess; a missing value stays null. Health comes only from real
// request outcomes. A 4xx about one token ("no route") means the source answered: it does not
// degrade the source for everything else. Tests inject `request`.
const http = require('../net/http');

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const LAMPORTS = 1_000_000_000n;

const DEX = 'https://api.dexscreener.com';
const JUP = 'https://api.jup.ag/swap/v2';
const { metaFromJupiter } = require('./established');

// Budgets from the providers' published limits, kept below them: DexScreener profiles/boosts
// 60/min, pairs/tokens 300/min; Jupiter keyless 0.5 req/s (key: higher); public RPC is strict.
http.configureHost('api.dexscreener.com', { perMin: 55, conc: 2 });
http.configureHost('api.jup.ag', { perMin: 28, conc: 1 });
// GeckoTerminal keyless public API: ~10 calls/min shared per IP (CoinGecko docs). Stay well below.
http.configureHost('api.geckoterminal.com', { perMin: 6, conc: 1 });
const GT = 'https://api.geckoterminal.com/api/v2';

class Health {
  constructor(sources) { this.s = {}; for (const k of sources) this.s[k] = { source: k, status: 'UNKNOWN', lastOk: null, lastErrAt: null, lastErr: null, errors: 0, ms: null }; }
  ok(k, ms) { Object.assign(this.s[k], { status: 'READY', lastOk: Date.now(), errors: 0, ms }); }
  fail(k, e) { const h = this.s[k]; h.errors++; h.lastErrAt = Date.now(); h.lastErr = String((e && e.message) || e).slice(0, 200); h.status = h.errors >= 3 ? 'OFFLINE' : 'DEGRADED'; }
  /** READY only while the last success is recent. */
  view(maxAgeMs = 120e3, now = Date.now()) {
    const out = {};
    for (const [k, v] of Object.entries(this.s)) out[k] = { ...v, status: v.status === 'READY' && (!v.lastOk || now - v.lastOk > maxAgeMs) ? 'DEGRADED' : v.status };
    return out;
  }
  allReady(now = Date.now()) { return Object.values(this.view(120e3, now)).every((h) => h.status === 'READY'); }
}

const num = (v) => { const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN; return Number.isFinite(n) ? n : null; };
const big = (v) => (typeof v === 'string' && /^\d+$/.test(v) ? BigInt(v) : null);
function windows(src, valid) {
  const out = {};
  if (src && typeof src === 'object') for (const k of ['m5', 'h1', 'h6', 'h24']) if (src[k] !== undefined && valid(src[k])) out[k] = src[k];
  return out;
}

/** One raw DexScreener pair -> normalized snapshot, or null (quarantined). */
function normalizePair(raw, observedAt) {
  if (!raw || raw.chainId !== 'solana' || !raw.baseToken || typeof raw.baseToken.address !== 'string' || !raw.pairAddress) return null;
  const priceNative = num(raw.priceNative);
  if (priceNative == null || priceNative <= 0) return null;
  return {
    pair: String(raw.pairAddress), dex: String(raw.dexId || ''), mint: raw.baseToken.address,
    symbol: String(raw.baseToken.symbol || '').slice(0, 24), name: String(raw.baseToken.name || '').slice(0, 64),
    quote: String((raw.quoteToken && raw.quoteToken.symbol) || '').toUpperCase(),
    priceUsd: num(raw.priceUsd), priceNative,
    liq: num(raw.liquidity && raw.liquidity.usd), fdv: num(raw.fdv), mcap: num(raw.marketCap),
    created: num(raw.pairCreatedAt),
    txns: windows(raw.txns, (v) => v && Number.isFinite(v.buys) && Number.isFinite(v.sells)),
    vol: windows(raw.volume, Number.isFinite),
    chg: windows(raw.priceChange, Number.isFinite),
    url: typeof raw.url === 'string' && raw.url.startsWith('https://dexscreener.com/') ? raw.url : null,
    t: observedAt,
  };
}

/** Jupiter /order response -> quote. `priceImpact` is read as percent (documented in docs/SOLANA_MEMECOIN.md). */
function parseOrder(raw, inputMint, outputMint, t) {
  if (!raw || typeof raw !== 'object') throw new Error('jupiter: empty order response');
  if (raw.errorCode && !raw.outAmount) throw new Error(`jupiter: ${raw.errorMessage || 'error ' + raw.errorCode}`);
  const inAmount = big(raw.inAmount), outAmount = big(raw.outAmount);
  if (inAmount == null || outAmount == null) throw new Error('jupiter: order missing inAmount/outAmount');
  let impact = null;
  if (Number.isFinite(raw.priceImpact)) impact = Math.abs(raw.priceImpact);
  else if (raw.priceImpactPct != null && Number.isFinite(Number(raw.priceImpactPct))) impact = Math.abs(Number(raw.priceImpactPct) * 100);
  return {
    inputMint, outputMint, inAmount, outAmount, impactPct: impact,
    feeBps: Number.isFinite(raw.feeBps) ? raw.feeBps : null, router: raw.router || null,
    requestId: typeof raw.requestId === 'string' ? raw.requestId : null,
    tx: typeof raw.transaction === 'string' && raw.transaction ? raw.transaction : null, t,
  };
}

class SolanaData {
  /**
   * getConfig(): { rpcUrl, jupKey } — read each call so a key change applies without restart.
   * request: injectable (tests); defaults to engine/net/http.request.
   */
  constructor({ getConfig = () => ({}), request = http.request, now = Date.now } = {}) {
    this.getConfig = getConfig; this.req = request; this.now = now;
    this.health = new Health(['dexscreener', 'jupiter', 'rpc']);
    this.gt = { lastAt: 0, at: {}, by: { '5m': [], '1h': [], '24h': [] }, lastOk: null, lastErr: null, cache: [] };
    this.quarantined = 0;
    this.rpcId = 0;
  }

  async call(source, opts) {
    const t0 = Date.now();
    try {
      const r = await this.req(opts);
      this.health.ok(source, Date.now() - t0);
      return r.data;
    } catch (e) {
      const st = e && e.status;
      // A 4xx about this request (not auth, not rate limit) means the source is up.
      if (st && st >= 400 && st < 500 && st !== 401 && st !== 403 && st !== 429 && st !== 408) this.health.ok(source, Date.now() - t0);
      else this.health.fail(source, e);
      throw e;
    }
  }

  // ------------------------------------------------------------------ DexScreener
  async discover(sources = ['token-profiles', 'token-boosts-latest', 'token-boosts-top']) {
    const paths = { 'token-profiles': '/token-profiles/latest/v1', 'token-boosts-latest': '/token-boosts/latest/v1', 'token-boosts-top': '/token-boosts/top/v1' };
    const seen = new Set();
    for (const s of sources) {
      if (!paths[s]) continue;
      try {
        const data = await this.call('dexscreener', { url: DEX + paths[s], retries: 2 });
        if (Array.isArray(data)) for (const r of data) if (r && r.chainId === 'solana' && typeof r.tokenAddress === 'string' && r.tokenAddress.length <= 44) seen.add(r.tokenAddress);
      } catch { /* recorded in health; the other feeds continue */ }
    }
    return [...seen];
  }

  /**
   * Actively traded Solana tokens from GeckoTerminal's trending pools (discovery only: every number the
   * strategy uses still comes from DexScreener). Three rankings: 5m (what is moving now), 1h and 24h.
   * GeckoTerminal's public cache is 60 s, so each ranking is fetched at most once a minute (24h every
   * 5 minutes), one request per call. Failures never affect the trading feeds' health.
   */
  async trending(now = this.now()) {
    const due = [['5m', 60e3], ['1h', 60e3], ['24h', 300e3]]
      .map(([d, every]) => ({ d, late: now - (this.gt.at[d] || 0) - every }))
      .filter((x) => x.late >= 0).sort((a, b) => b.late - a.late)[0];
    if (due && now - this.gt.lastAt >= 10e3) {
      const d = due.d;
      this.gt.lastAt = now; this.gt.at[d] = now;
      try {
        const r = await this.req({ url: `${GT}/networks/solana/trending_pools?page=1&duration=${d}`, retries: 1, headers: { accept: 'application/json' } });
        const out = new Set();
        for (const p of (r.data && Array.isArray(r.data.data) ? r.data.data : [])) {
          const id = p && p.relationships && p.relationships.base_token && p.relationships.base_token.data && p.relationships.base_token.data.id;
          if (typeof id === 'string' && id.startsWith('solana_')) { const m = id.slice(7); if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m)) out.add(m); }
        }
        this.gt.by[d] = [...out]; this.gt.lastOk = now; this.gt.lastErr = null;
      } catch (e) { this.gt.lastErr = String(e.message || e).slice(0, 160); }
      this.gt.cache = [...new Set([...this.gt.by['5m'], ...this.gt.by['1h'], ...this.gt.by['24h']])];
    }
    return this.gt.cache;
  }

  /** Deepest allowed-quote pair per mint, 30 mints per request. */
  async bestPairs(mints, quotes = ['SOL', 'WSOL', 'USDC']) {
    const out = new Map();
    for (let i = 0; i < mints.length; i += 30) {
      const chunk = mints.slice(i, i + 30);
      const data = await this.call('dexscreener', { url: `${DEX}/tokens/v1/solana/${chunk.join(',')}`, retries: 2 });
      const t = this.now();
      for (const raw of Array.isArray(data) ? data : []) {
        const p = normalizePair(raw, t);
        if (!p) { this.quarantined++; continue; }
        if (!chunk.includes(p.mint) || !quotes.includes(p.quote)) continue;
        const cur = out.get(p.mint);
        if (!cur || (p.liq || 0) > (cur.liq || 0)) out.set(p.mint, p);
      }
    }
    return out;
  }

  // ------------------------------------------------------------------ Jupiter Swap V2
  jupHeaders() { const k = this.getConfig().jupKey; return k ? { 'x-api-key': k } : {}; }

  /** Quote-only without taker (transaction: null). With taker: an unsigned transaction to sign. */
  /**
   * Jupiter Tokens v2 rankings (free with your Jupiter key): most traded, most organic and trending over
   * the last 5 minutes, 100 tokens each. One list per call, each at most once a minute. Also returns the
   * token data the established setup needs (organic score, holders, audit). No key: no lists (skipped).
   */
  async jupiterLists(now = this.now()) {
    this.jl = this.jl || { at: {}, meta: new Map(), lastErr: null, lastOk: null, counts: {} };
    if (!this.getConfig().jupKey) { this.jl.lastErr = 'add your free Jupiter API key for wider discovery'; return []; }
    const due = ['toptraded', 'toporganicscore', 'toptrending'].map((c) => ({ c, late: now - (this.jl.at[c] || 0) - 60e3 })).filter((x) => x.late >= 0).sort((a, b) => b.late - a.late)[0];
    if (!due || now - (this.jl.lastAt || 0) < 15e3) return [];
    this.jl.lastAt = now; this.jl.at[due.c] = now;
    this.syncJupBudget();
    try {
      const r = await this.req({ url: `https://api.jup.ag/tokens/v2/${due.c}/5m?limit=100`, headers: this.jupHeaders(), retries: 1 });
      const out = [];
      for (const x of Array.isArray(r.data) ? r.data : []) {
        const m = metaFromJupiter(x);
        if (!m || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(m.mint)) continue;
        this.jl.meta.set(m.mint, { ...m, t: now });
        out.push(m.mint);
      }
      if (this.jl.meta.size > 2000) { const old = [...this.jl.meta.entries()].sort((a, b) => a[1].t - b[1].t).slice(0, this.jl.meta.size - 1500); for (const [k] of old) this.jl.meta.delete(k); }
      this.jl.counts[due.c] = out.length; this.jl.lastOk = now; this.jl.lastErr = null;
      return out;
    } catch (e) { this.jl.lastErr = String(e.message || e).slice(0, 160); return []; }
  }
  jupMeta(mint) { const m = this.jl && this.jl.meta.get(mint); return m && this.now() - m.t < 30 * 60e3 ? m : null; }

  /** Jupiter's free key allows 1 request/s (60/min); keyless 0.5/s. Budget follows the key, kept below. */
  syncJupBudget() {
    const want = this.getConfig().jupKey ? 55 : 28;
    if (this.jupBudget !== want) { http.configureHost('api.jup.ag', { perMin: want, conc: want > 30 ? 2 : 1 }); this.jupBudget = want; }
  }
  async order(inputMint, outputMint, amount, { taker, slippageBps, priorityFeeLamports, priority } = {}) {
    this.syncJupBudget();
    const q = new URLSearchParams({ inputMint, outputMint, amount: amount.toString() });
    if (taker) q.set('taker', taker);
    if (slippageBps != null) q.set('slippageBps', String(slippageBps));
    if (priorityFeeLamports != null) q.set('priorityFeeLamports', String(priorityFeeLamports));
    const data = await this.call('jupiter', { url: `${JUP}/order?${q}`, headers: this.jupHeaders(), retries: 1, priority: priority || 'normal' });
    return parseOrder(data, inputMint, outputMint, this.now());
  }

  /**
   * Jupiter Price API v3: USD prices for up to 50 mints in one request. Tokens without a reliable
   * price are simply missing from the result. Returns Map(mint -> { usd, decimals }).
   */
  async prices(mints, { priority } = {}) {
    this.syncJupBudget();
    const out = new Map();
    for (let i = 0; i < mints.length; i += 50) {
      const chunk = mints.slice(i, i + 50);
      const data = await this.call('jupiter', { url: `https://api.jup.ag/price/v3?ids=${chunk.join(',')}`, headers: this.jupHeaders(), retries: 1, priority: priority || 'normal' });
      for (const m of chunk) {
        const x = data && data[m];
        const usd = x && Number(x.usdPrice);
        if (Number.isFinite(usd) && usd > 0) out.set(m, { usd, decimals: Number.isInteger(x.decimals) ? x.decimals : null });
      }
    }
    return out;
  }

  /** Never retried: a resend after a timeout could double-execute. */
  execute(signedTransaction, requestId) {
    return this.call('jupiter', { url: `${JUP}/execute`, method: 'POST', body: { signedTransaction, requestId }, headers: this.jupHeaders(), retries: 0, timeoutMs: 30000, priority: 'high' });
  }

  // ------------------------------------------------------------------ RPC
  async rpc(method, params) {
    const url = this.getConfig().rpcUrl;
    if (!url) { const e = new Error('no Solana RPC URL set (Settings › API keys › Solana RPC)'); this.health.fail('rpc', e); throw e; }
    const data = await this.call('rpc', { url, method: 'POST', body: { jsonrpc: '2.0', id: ++this.rpcId, method, params }, retries: 2 });
    if (data && data.error) { const e = new Error(`rpc ${method}: ${data.error.message || data.error.code}`); this.health.fail('rpc', e); throw e; }
    if (!data || data.result === undefined) throw new Error(`rpc ${method}: no result`);
    return data.result;
  }

  async mintInfo(mint) {
    const r = await this.rpc('getAccountInfo', [mint, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    const p = r && r.value && r.value.data && r.value.data.parsed;
    if (!p || p.type !== 'mint' || !p.info) return null;
    return { decimals: p.info.decimals, supply: BigInt(p.info.supply), mintAuthority: p.info.mintAuthority || null, freezeAuthority: p.info.freezeAuthority || null };
  }
  async largestAccounts(mint) {
    const r = await this.rpc('getTokenLargestAccounts', [mint, { commitment: 'confirmed' }]);
    return (r && Array.isArray(r.value) ? r.value : []).map((a) => BigInt(a.amount));
  }
  async balance(address) { const r = await this.rpc('getBalance', [address, { commitment: 'confirmed' }]); return BigInt(r.value); }
  async tokenBalance(owner, mint) {
    const r = await this.rpc('getTokenAccountsByOwner', [owner, { mint }, { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    return (r && r.value ? r.value : []).reduce((s, a) => s + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
  }

  /** Real probes so health reflects reachability even when nothing else is being asked. */
  /** Recent signatures touching `address`, newest first (copy desk: watched wallets, early buyers of a mint). */
  async signatures(address, { limit = 100, until, before } = {}) {
    const opt = { limit: Math.max(1, Math.min(1000, limit | 0)), commitment: 'confirmed' };
    if (until) opt.until = until;
    if (before) opt.before = before;
    const r = await this.rpc('getSignaturesForAddress', [address, opt]);
    return Array.isArray(r) ? r : [];
  }
  /** One parsed transaction (null if the node does not have it yet). */
  async tx(signature) {
    return this.rpc('getTransaction', [signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]);
  }

  async probe() {
    await Promise.allSettled([this.rpc('getSlot', [{ commitment: 'confirmed' }]), this.order(SOL_MINT, USDC_MINT, 10_000_000n)]);
  }
}

module.exports = { SolanaData, Health, normalizePair, parseOrder, SOL_MINT, USDC_MINT, LAMPORTS };

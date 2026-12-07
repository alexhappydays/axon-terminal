'use strict';
// Deterministic fake DexScreener + Jupiter Swap V2 + Solana RPC for the memecoin desk tests.
// FIXTURE DATA ONLY: it never represents a market. Plugs into SolanaData via its `request` option.
const crypto = require('crypto');
const { b58encode, b58decode } = require('../../engine/solana/signer');

const SOL = 'So11111111111111111111111111111111111111112';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

function token(over = {}) {
  return {
    mint: 'GoodMint1111111111111111111111111111111111', symbol: 'GOOD', solPerToken: 0.0001, liq: 150000, ageMin: 300,
    m5: { buys: 120, sells: 60 }, h1: { buys: 900, sells: 700 }, m5Chg: 6, h1Chg: 12, h6Chg: 20, h24Chg: 40, volM5: 40000, volH1: 150000,
    mintAuthority: null, freezeAuthority: null, sellable: true, taxPct: 0, top10ExPool: 18, ...over,
  };
}

/** A fresh ed25519 keypair as the 64-byte base58 secret Phantom exports. */
function newSecret() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const seed = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32), pub = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { secret: b58encode(Buffer.concat([seed, pub])), address: b58encode(pub) };
}

/** Minimal valid wire transaction (legacy or v0) with `payer` as the single required signer, unsigned. */
function unsignedTx(payer, { v0 = true, data = [2, 0, 0, 0] } = {}) {
  const msg = Buffer.concat([
    v0 ? Buffer.from([0x80]) : Buffer.alloc(0),
    Buffer.from([1, 0, 1]),                       // 1 required signer, 0 ro-signed, 1 ro-unsigned
    Buffer.from([2]), Buffer.from(b58decode(payer)), Buffer.alloc(32),   // keys: payer, system program
    Buffer.alloc(32, 7),                          // recent blockhash
    Buffer.from([1, 1, 1, 0, data.length]), Buffer.from(data),           // 1 ix: program idx 1, accounts [0], data
    v0 ? Buffer.from([0]) : Buffer.alloc(0),      // v0: no address table lookups
  ]);
  return Buffer.concat([Buffer.from([1]), Buffer.alloc(64), msg]).toString('base64');
}

class SolMock {
  constructor(tokens = [token()]) {
    this.tokens = new Map(tokens.map((t) => [t.mint, t]));
    this.calls = []; this.fail = {}; this.walletLamports = 2_000_000_000n; this.walletTokens = new Map(); this.executeMode = 'ok'; this.executed = [];
    this.request = this.request.bind(this);
  }
  err(status, msg) { const e = new Error(msg || `HTTP ${status}`); e.status = status; return e; }

  async request({ url, method = 'GET', body }) {
    const u = new URL(url);
    this.calls.push(`${u.host}${u.pathname}`);
    if (this.fail[u.host]) throw this.err(this.fail[u.host], 'mock outage');
    const ok = (data) => ({ data, status: 200 });
    if (u.host === 'api.dexscreener.com') {
      if (/^\/token-(profiles|boosts)/.test(u.pathname)) return ok([...this.tokens.values()].filter((t) => !t.trendingOnly).map((t) => ({ chainId: 'solana', tokenAddress: t.mint })).concat([{ chainId: 'ethereum', tokenAddress: '0xabc' }]));
      if (u.pathname.startsWith('/tokens/v1/solana/')) {
        const mints = u.pathname.split('/').pop().split(',');
        return ok(mints.map((m) => this.tokens.get(m)).filter(Boolean).map((t) => this.pair(t)).concat([{ chainId: 'solana', pairAddress: 'X', baseToken: { address: mints[0] }, priceNative: 'bad' }]));
      }
    }
    if (u.host === 'api.geckoterminal.com' && u.pathname === '/api/v2/networks/solana/trending_pools') {
      return ok({ data: [...this.tokens.values()].filter((t) => t.trending).map((t) => ({ id: `solana_P${t.mint}`, type: 'pool', relationships: { base_token: { data: { id: `solana_${t.mint}`, type: 'token' } } } }))
        .concat([{ id: 'eth_x', relationships: { base_token: { data: { id: 'eth_0xabc' } } } }, { id: 'bad' }]) });
    }
    if (u.host === 'api.jup.ag' && u.pathname === '/swap/v2/order') {
      const inM = u.searchParams.get('inputMint'), outM = u.searchParams.get('outputMint'), amt = BigInt(u.searchParams.get('amount')), taker = u.searchParams.get('taker');
      const tx = taker ? unsignedTx(taker) : null;
      if (inM === SOL && outM === USDC) return ok({ inAmount: amt.toString(), outAmount: ((amt * 150n) / 1000n).toString(), priceImpact: 0, requestId: 'probe', transaction: tx });
      if (inM === SOL) {
        const t = this.tokens.get(outM); if (!t) return ok({ errorCode: 1, errorMessage: 'no route' });
        const out = BigInt(Math.floor((Number(amt) / 1e9 / t.solPerToken) * 1e6 * 0.995));
        return ok({ inAmount: amt.toString(), outAmount: out.toString(), priceImpact: 0.3, feeBps: 0, requestId: crypto.randomUUID(), transaction: tx });
      }
      const t = this.tokens.get(inM); if (!t) return ok({ errorCode: 1, errorMessage: 'no route' });
      if (!t.sellable) throw this.err(400, 'No routes found');
      const out = BigInt(Math.floor((Number(amt) / 1e6) * t.solPerToken * 1e9 * 0.995 * (1 - t.taxPct / 100)));
      return ok({ inAmount: amt.toString(), outAmount: out.toString(), priceImpact: 0.3, feeBps: 0, requestId: crypto.randomUUID(), transaction: tx });
    }
    if (u.host === 'api.jup.ag' && u.pathname === '/swap/v2/execute') {
      if (this.executeMode === 'throw') throw this.err(undefined, 'socket hang up');
      if (this.executeMode === 'slow') await new Promise((r) => { this.releaseExecute = r; });
      if (this.executeMode === 'expired') return ok({ status: 'Failed', code: -1005, error: 'expired' });
      this.executed.push(body);
      // Settle the swap in the mock wallet so balance-delta accounting can be tested.
      const last = this.lastOrder;
      if (last) {
        if (last.side === 'buy') { this.walletLamports -= last.inAmount + 105000n; this.walletTokens.set(last.mint, (this.walletTokens.get(last.mint) || 0n) + last.outAmount); }
        else { this.walletLamports += last.outAmount - 105000n; this.walletTokens.set(last.mint, 0n); }
      }
      return ok({ status: 'Success', code: 0, signature: '5'.repeat(88), totalInputAmount: last ? last.inAmount.toString() : '0', totalOutputAmount: last ? last.outAmount.toString() : '0' });
    }
    if (u.host === 'rpc.test') {
      const { method: m, params, id } = body;
      const res = (result) => ok({ jsonrpc: '2.0', id, result });
      const t = this.tokens.get(params[0]);
      if (m === 'getSlot') return res(300000000);
      if (m === 'getAccountInfo') return res(t ? { value: { data: { parsed: { type: 'mint', info: { decimals: 6, supply: '1000000000000000', mintAuthority: t.mintAuthority, freezeAuthority: t.freezeAuthority } } } } } : { value: null });
      if (m === 'getTokenLargestAccounts') {
        const each = BigInt(Math.floor(t.top10ExPool * 1e13)) / 10n;   // top10ExPool % of 1e15 supply over 10 accounts
        return res({ value: [{ amount: '300000000000000' }, ...Array.from({ length: 12 }, (_, i) => ({ amount: (i < 10 ? each : 1000n).toString() }))] });
      }
      if (m === 'getBalance') return res({ value: Number(this.walletLamports) });
      if (m === 'getTokenAccountsByOwner') { const bal = this.walletTokens.get(params[1].mint) || 0n; return res({ value: bal > 0n ? [{ account: { data: { parsed: { info: { tokenAmount: { amount: bal.toString() } } } } } }] : [] }); }
    }
    throw this.err(404, 'not found');
  }

  pair(t) {
    return {
      chainId: 'solana', dexId: 'pumpswap', url: `https://dexscreener.com/solana/${t.mint}`, pairAddress: 'P' + t.mint.slice(1),
      baseToken: { address: t.mint, name: `${t.symbol} token`, symbol: t.symbol }, quoteToken: { address: SOL, symbol: 'SOL' },
      priceNative: String(t.solPerToken), priceUsd: String(t.solPerToken * 150),
      txns: { m5: t.m5, h1: t.h1, h6: { buys: 4000, sells: 3500 }, h24: { buys: 9000, sells: 8000 } },
      volume: { m5: t.volM5, h1: t.volH1, h6: 500000, h24: 1500000 },
      priceChange: { m5: t.m5Chg, h1: t.h1Chg, h6: t.h6Chg, h24: t.h24Chg },
      liquidity: { usd: t.liq, base: 1, quote: 1 }, fdv: t.liq * 8, marketCap: t.liq * 8, pairCreatedAt: Date.now() - t.ageMin * 60000,
    };
  }
}

/** Wraps SolMock.request so live orders are remembered for settlement in /execute. */
function trackOrders(mock) {
  const inner = mock.request;
  mock.request = async (opts) => {
    const r = await inner(opts);
    const u = new URL(opts.url);
    if (u.pathname === '/swap/v2/order' && u.searchParams.get('taker') && r.data.outAmount) {
      const inM = u.searchParams.get('inputMint');
      mock.lastOrder = inM === SOL ? { side: 'buy', mint: u.searchParams.get('outputMint'), inAmount: BigInt(r.data.inAmount), outAmount: BigInt(r.data.outAmount) }
        : { side: 'sell', mint: inM, inAmount: BigInt(r.data.inAmount), outAmount: BigInt(r.data.outAmount) };
    }
    return r;
  };
  return mock;
}

const memStore = () => { const d = {}; return { load: (n, def) => (n in d ? JSON.parse(JSON.stringify(d[n])) : def), save: (n, x) => { d[n] = JSON.parse(JSON.stringify(x)); }, d }; };

module.exports = { SolMock, token, newSecret, unsignedTx, trackOrders, memStore, SOL, USDC };

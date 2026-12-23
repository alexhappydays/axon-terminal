'use strict';
// Live swap adapter: Jupiter Swap V2 /order (with taker) -> local signature -> /execute.
// Constructed by the desk only; every call is guarded by engine/solana/livegate.js before it gets here.
//
// - Aborts (no send) when the fresh order is worse than the approved quote by more than the tolerance.
// - A send whose outcome is unknown (network error after signing) returns uncertain: true. The desk
//   reconciles from on-chain balances and NEVER re-sends.
// - selfTest() builds and signs a real order for a tiny amount and verifies the signature, without
//   sending it: proves the key, the signer and the order path work before live can unlock.
const { SOL_MINT } = require('./data');
const { verifySlot } = require('./signer');

// Jupiter execute codes that mean the swap definitely did not land.
const DEFINITE_FAIL = new Set([-1000, -1002, -1003, -1004, -1005]);

class LiveSwap {
  constructor({ data, wallet, slippageBps = 300, priorityLamports = 100000, log = () => {} }) {
    Object.assign(this, { data, wallet, slippageBps, priorityLamports, log });
  }

  async swap(inputMint, outputMint, amount, approved, minOutRatio) {
    const fail = (error, uncertain = false, sig = null) => ({ ok: false, error, uncertain, sig, inAmount: 0n, outAmount: 0n });
    let order;
    try { order = await this.data.order(inputMint, outputMint, amount, { taker: this.wallet.address, slippageBps: this.slippageBps, priorityFeeLamports: this.priorityLamports, priority: 'high' }); }
    catch (e) { return fail(`order failed: ${e.message}`); }
    if (!order.tx || !order.requestId) return fail('order returned no transaction');
    if (order.inAmount !== amount) return fail('order amount mismatch');
    const floor = (approved.outAmount * BigInt(Math.round(minOutRatio * 10000))) / 10000n;
    if (order.outAmount < floor) return fail(`price moved against the approved quote (out ${order.outAmount} < floor ${floor})`);
    let signed;
    try { signed = this.wallet.signBase64(order.tx); } catch (e) { return fail(`sign failed: ${e.message}`); }
    let res;
    try { res = await this.data.execute(signed, order.requestId); }
    catch (e) { return fail(`execute outcome unknown: ${e.message}`, true); }
    if (!res || res.status !== 'Success' || res.code !== 0) {
      const code = res && res.code;
      return fail(`execute ${res && res.status} code ${code}: ${(res && res.error) || ''}`.trim(), !DEFINITE_FAIL.has(code), (res && res.signature) || null);
    }
    const inAmt = BigInt(res.totalInputAmount || res.inputAmountResult || '0');
    const outAmt = BigInt(res.totalOutputAmount || res.outputAmountResult || '0');
    this.log('info', `[meme] swap landed ${res.signature}`);
    return { ok: true, uncertain: false, sig: res.signature || null, inAmount: inAmt, outAmount: outAmt, impactPct: order.impactPct };
  }
  buy(mint, lamports, approved) { return this.swap(SOL_MINT, mint, lamports, approved, 0.97); }
  // Exits accept more movement than entries: getting out matters more than the price.
  sell(mint, tokens, approved) { return this.swap(mint, SOL_MINT, tokens, approved, 0.9); }

  async selfTest(mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v') {
    const t = Date.now();
    try {
      const o = await this.data.order(SOL_MINT, mint, 1_000_000n, { taker: this.wallet.address, slippageBps: this.slippageBps });
      if (!o.tx) return { ready: false, t, detail: 'Jupiter returned no transaction for the wallet' };
      const signed = this.wallet.signBase64(o.tx);
      if (!verifySlot(signed, this.wallet.address)) return { ready: false, t, detail: 'signature did not verify' };
      return { ready: true, t, detail: `order built and signed for ${this.wallet.address.slice(0, 4)}…${this.wallet.address.slice(-4)} (not sent)` };
    } catch (e) { return { ready: false, t, detail: `self-test failed: ${String(e.message).slice(0, 160)}` }; }
  }
}

module.exports = { LiveSwap, DEFINITE_FAIL };

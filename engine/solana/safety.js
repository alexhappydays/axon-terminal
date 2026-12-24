'use strict';
// Pre-trade safety checks for one Solana token. Unknown = fail closed.
// - Mint authority revoked (supply cannot be inflated) and freeze authority revoked (your tokens
//   cannot be frozen).
// - Holder concentration: top-10 token accounts EXCLUDING the single largest (normally the pool /
//   bonding-curve vault). MELT: high-risk launches' first 10 buyers held ~17 points more supply, and
//   bundling lifted top-10 share by ~24 points. This is a concentration signal, not proof of ownership.
// - Executable round trip: quote buying `lamports`, then quote selling all of it back. Unit-free;
//   catches transfer taxes, honeypots (no sell route) and thin books.
const { SOL_MINT } = require('./data');

// A transport failure (network, timeout, rate limit, 5xx) is not evidence about the token.
const isTransient = (e) => { const st = e && e.status; return !st || st === 408 || st === 429 || st >= 500; };

const SAFETY_DEFAULTS = Object.freeze({ requireMintRevoked: true, requireFreezeRevoked: true, maxTop10ExLargestPct: 30, maxRoundTripLossPct: 6, maxImpactPct: 2 });

function roundTripLossPct(inLamports, backLamports) {
  if (inLamports <= 0n) return 100;
  return Number(((inLamports - backLamports) * 1_000_000n) / inLamports) / 10_000;
}

/** Top-n share of supply in percent, after dropping the `skip` largest accounts. */
function topShare(balances, supply, n = 10, skip = 1) {
  if (!(supply > 0n)) return null;
  const sorted = [...balances].sort((a, b) => (a > b ? -1 : a < b ? 1 : 0)).slice(skip, skip + n);
  return Number((sorted.reduce((s, x) => s + x, 0n) * 1_000_000n) / supply) / 10_000;
}

async function runSafety(data, mint, lamports, cfg = SAFETY_DEFAULTS) {
  const c = { ...SAFETY_DEFAULTS, ...cfg };
  const reasons = [];
  let transient = false;
  const rep = { mint, t: Date.now(), mintRevoked: null, freezeRevoked: null, top10ExLargest: null, roundTripLoss: null, impact: null, decimals: null, passed: false, reasons };
  try {
    const info = await data.mintInfo(mint);
    if (!info) reasons.push('not an SPL mint (account missing)');
    else {
      rep.decimals = info.decimals;
      rep.mintRevoked = info.mintAuthority === null;
      rep.freezeRevoked = info.freezeAuthority === null;
      if (c.requireMintRevoked && !rep.mintRevoked) reasons.push('mint authority NOT revoked (supply can be inflated)');
      if (c.requireFreezeRevoked && !rep.freezeRevoked) reasons.push('freeze authority NOT revoked (your tokens can be frozen)');
      if (!c.skipHolders) try {
        rep.top10ExLargest = topShare(await data.largestAccounts(mint), info.supply, 10, 1);
        if (rep.top10ExLargest == null) reasons.push('holder concentration unknown');
        else if (rep.top10ExLargest > c.maxTop10ExLargestPct) reasons.push(`top-10 holders (ex-pool) own ${rep.top10ExLargest.toFixed(1)}% > ${c.maxTop10ExLargestPct}%`);
      } catch (e) { if (isTransient(e)) transient = true; reasons.push(`holder check failed: ${String(e.message).slice(0, 80)}`); }
    }
  } catch (e) { if (isTransient(e)) transient = true; reasons.push(`mint check failed: ${String(e.message).slice(0, 80)}`); }

  let entry = null;
  if (!reasons.length) {
    try {
      entry = await data.order(SOL_MINT, mint, lamports);
      rep.impact = entry.impactPct;
      if (entry.impactPct != null && entry.impactPct > c.maxImpactPct) reasons.push(`entry price impact ${entry.impactPct.toFixed(2)}% > ${c.maxImpactPct}%`);
      const back = await data.order(mint, SOL_MINT, entry.outAmount);
      rep.roundTripLoss = roundTripLossPct(lamports, back.outAmount);
      if (rep.roundTripLoss > c.maxRoundTripLossPct) reasons.push(`round-trip loss ${rep.roundTripLoss.toFixed(2)}% > ${c.maxRoundTripLossPct}% (tax/honeypot/thin)`);
    } catch (e) {
      if (isTransient(e) && !/no route/i.test(String(e.message))) { transient = true; reasons.push(`quote unavailable: ${String(e.message).slice(0, 80)}`); }
      else reasons.push(`no executable route: ${String(e.message).slice(0, 80)}`);
    }
  }
  rep.passed = reasons.length === 0;
  rep.transient = !rep.passed && transient;
  return { report: rep, entry };
}

module.exports = { runSafety, roundTripLossPct, topShare, SAFETY_DEFAULTS };

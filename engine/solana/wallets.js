'use strict';
// Wallet helpers for the copy desk: read a wallet's swaps from parsed transactions, turn them into
// round trips, and score a wallet on what COPYING it would have earned (late entry, worse exit, fees),
// for the "Check first" button. Also pulls a wallet address out of whatever the user pastes.
//
// Rules: chain data is untrusted (only mints and amounts are read). An RPC error is not evidence about
// a wallet: the check reports "try again", never a score.
const { SOL_MINT, USDC_MINT } = require('./data');
const { isAddress } = require('./signer');

const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const QUOTES = new Set([SOL_MINT, USDC_MINT, USDT_MINT]);
const MIN = 60e3, HOUR = 3600e3, DAY = 24 * HOUR;

// ------------------------------------------------------------------ parsing (pure)
const big = (x) => { try { return BigInt(x); } catch { return 0n; } };
function keyOf(k) { return typeof k === 'string' ? k : k && k.pubkey; }

/**
 * One wallet's swap in a parsed transaction (getTransaction jsonParsed), or null when it is not a clean
 * SOL <-> token swap by that wallet: failed, a transfer, an airdrop, or more than one token moved.
 * Returns { sig, t, mint, side: 'buy'|'sell', tokens, lamports, preTokens, postTokens, decimals }.
 * `lamports` is the SOL (plus wrapped SOL) the wallet paid or received, fees included.
 */
function parseSwap(tx, wallet, minLamports = 1_000_000n) {
  if (!tx || !tx.meta || tx.meta.err || !tx.transaction || !tx.transaction.message) return null;
  const keys = (tx.transaction.message.accountKeys || []).map(keyOf);
  const i = keys.indexOf(wallet);
  if (i < 0) return null;
  let solDelta = big(tx.meta.postBalances && tx.meta.postBalances[i]) - big(tx.meta.preBalances && tx.meta.preBalances[i]);
  const tok = new Map();   // mint -> { pre, post, decimals }
  const add = (list, field) => {
    for (const b of list || []) {
      if (!b || b.owner !== wallet || !b.uiTokenAmount) continue;
      const m = tok.get(b.mint) || { pre: 0n, post: 0n, decimals: b.uiTokenAmount.decimals };
      m[field] += big(b.uiTokenAmount.amount);
      tok.set(b.mint, m);
    }
  };
  add(tx.meta.preTokenBalances, 'pre'); add(tx.meta.postTokenBalances, 'post');
  const wsol = tok.get(SOL_MINT);
  if (wsol) solDelta += wsol.post - wsol.pre;
  const moved = [...tok.entries()].filter(([m, v]) => !QUOTES.has(m) && v.post !== v.pre);
  if (moved.length !== 1) return null;
  if ([USDC_MINT, USDT_MINT].some((q) => tok.has(q) && tok.get(q).post !== tok.get(q).pre)) return null;   // stablecoin-quoted: not copied
  const [mint, v] = moved[0];
  const dTok = v.post - v.pre;
  const sig = tx.transaction.signatures && tx.transaction.signatures[0];
  const t = Number(tx.blockTime) * 1000;
  if (dTok > 0n && solDelta < -minLamports) return { sig, t, mint, side: 'buy', tokens: dTok, lamports: -solDelta, preTokens: v.pre, postTokens: v.post, decimals: v.decimals };
  if (dTok < 0n && solDelta > minLamports) return { sig, t, mint, side: 'sell', tokens: -dTok, lamports: solDelta, preTokens: v.pre, postTokens: v.post, decimals: v.decimals };
  return null;
}

// ------------------------------------------------------------------ round trips + score (pure)
/**
 * Swaps (any order) -> closed round trips per mint, average-cost basis. Sells of tokens bought before
 * the window are ignored (no known cost). A trip closes when under 1% of the peak holding is left.
 */
function roundTrips(swaps) {
  const by = new Map(), trips = [];
  for (const s of [...swaps].sort((a, b) => a.t - b.t)) {
    let p = by.get(s.mint);
    if (s.side === 'buy') {
      if (!p) { p = { mint: s.mint, opened: s.t, tokens: 0n, peak: 0n, cost: 0n, costTotal: 0n, proceeds: 0n, buys: 0 }; by.set(s.mint, p); }
      p.tokens += s.tokens; p.cost += s.lamports; p.costTotal += s.lamports; p.buys++;
      if (p.tokens > p.peak) p.peak = p.tokens;
    } else if (p && p.tokens > 0n) {
      const sold = s.tokens > p.tokens ? p.tokens : s.tokens;
      p.cost -= (p.cost * sold) / p.tokens;
      p.tokens -= sold; p.proceeds += s.lamports;
      if (p.tokens * 100n <= p.peak) {
        trips.push({ mint: s.mint, opened: p.opened, closed: s.t, holdSec: (s.t - p.opened) / 1000, cost: Number(p.costTotal) / 1e9, proceeds: Number(p.proceeds) / 1e9, pnl: Number(p.proceeds - p.costTotal) / 1e9, ret: Number(p.proceeds) / Number(p.costTotal) - 1 });
        by.delete(s.mint);
      }
    }
  }
  return trips;
}

// What a follower gets compared with the leader: it buys seconds later (paying more on a token that is
// moving), sells a little after the leader, and pays fees on both sides. Trips held under fastSec are
// counted as follower losses: a copier cannot get in and out in time.
const COPY_MODEL = Object.freeze({ entryWorsePct: 8, exitWorsePct: 4, feePct: 1, fastSec: 45, fastLossPct: 15 });
function copyReturn(trip, m = COPY_MODEL) {
  if (trip.holdSec < m.fastSec) return -m.fastLossPct / 100;
  const r = (1 + trip.ret) * (1 - m.exitWorsePct / 100) / (1 + m.entryWorsePct / 100) * (1 - m.feePct / 100) ** 2 - 1;
  return Math.max(-1, r);
}

const GATES = Object.freeze({ minTrips: 8, minNetSol: 2, minWinRate: 0.35, minCopyRetPct: 10, maxTopShare: 0.6, minMedianHoldSec: 60, maxBuysPerDay: 60, minEarlyShare: 0.5, earlyMin: 60, windowDays: 14 });
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const k = s.length >> 1; return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2; };

/**
 * Scores a wallet from its swaps. createdAt: Map mint -> pair creation time (ms) for the early check.
 * Returns { stats, score, pass, fails[] }. score ranks passing wallets: copy return per trade x sqrt(trips).
 */
function scoreWallet(swaps, createdAt = new Map(), now = Date.now(), g = GATES) {
  const from = now - g.windowDays * DAY;
  const inWin = swaps.filter((s) => s.t >= from);
  const trips = roundTrips(inWin);
  const n = trips.length;
  const wins = trips.filter((t) => t.pnl > 0);
  const net = trips.reduce((a, t) => a + t.pnl, 0);
  const grossWin = wins.reduce((a, t) => a + t.pnl, 0);
  const top = wins.length ? Math.max(...wins.map((t) => t.pnl)) : 0;
  const copy = trips.map((t) => copyReturn(t));
  const copyAvg = n ? copy.reduce((a, b) => a + b, 0) / n : null;
  const cw = copy.filter((r) => r > 0).reduce((a, b) => a + b, 0), cl = -copy.filter((r) => r <= 0).reduce((a, b) => a + b, 0);
  const firstBuys = new Map();
  for (const s of inWin) if (s.side === 'buy' && !firstBuys.has(s.mint)) firstBuys.set(s.mint, s.t);
  const aged = [...firstBuys.entries()].filter(([m]) => createdAt.has(m));
  const early = aged.filter(([m, t]) => (t - createdAt.get(m)) / MIN <= g.earlyMin).length;
  const buys = inWin.filter((s) => s.side === 'buy');
  const spanDays = buys.length ? Math.max(1, (now - Math.min(...buys.map((s) => s.t))) / DAY) : 1;
  const stats = {
    trips: n, netSol: net, winRate: n ? wins.length / n : null, topShare: grossWin > 0 ? top / grossWin : null,
    medianHoldSec: median(trips.map((t) => t.holdSec)), buysPerDay: buys.length / spanDays,
    earlyShare: aged.length ? early / aged.length : null, earlyKnown: aged.length,
    copyRetPct: copyAvg == null ? null : copyAvg * 100, copyPf: cl > 0 ? cw / cl : (cw > 0 ? Infinity : null),
    biggestWinSol: top, lastTrade: inWin.length ? Math.max(...inWin.map((s) => s.t)) : null,
  };
  const fails = [];
  if (n < g.minTrips) fails.push(`${n} closed trades in ${g.windowDays} days (needs ${g.minTrips})`);
  if (net < g.minNetSol) fails.push(`net ${net.toFixed(2)} SOL (needs ${g.minNetSol})`);
  if (stats.winRate != null && stats.winRate < g.minWinRate) fails.push(`win rate ${(stats.winRate * 100).toFixed(0)}%`);
  if (stats.copyRetPct == null || stats.copyRetPct < g.minCopyRetPct) fails.push(`a copier would make ${stats.copyRetPct == null ? '?' : stats.copyRetPct.toFixed(1)}% a trade (needs ${g.minCopyRetPct}%)`);
  if (stats.topShare != null && stats.topShare > g.maxTopShare) fails.push(`one trade is ${(stats.topShare * 100).toFixed(0)}% of the profit`);
  if (stats.medianHoldSec != null && stats.medianHoldSec < g.minMedianHoldSec) fails.push(`median hold ${Math.round(stats.medianHoldSec)} s (too fast to copy)`);
  if (stats.buysPerDay > g.maxBuysPerDay) fails.push(`${Math.round(stats.buysPerDay)} buys a day (bot)`);
  if (stats.earlyShare == null || stats.earlyShare < g.minEarlyShare) fails.push(`early in ${stats.earlyShare == null ? '?' : Math.round(stats.earlyShare * 100)}% of tokens (needs ${g.minEarlyShare * 100}% within ${g.earlyMin} min)`);
  const score = n && copyAvg != null ? copyAvg * 100 * Math.sqrt(n) : 0;
  return { stats, score, pass: fails.length === 0, fails };
}

// ------------------------------------------------------------------ input + on-demand check
/**
 * The wallet address in what the user pasted: a bare address, or a profile/explorer link that contains
 * one (Axiom, GMGN, Solscan, Birdeye, DexScreener, Photon, BullX...). Axiom usernames and referral codes
 * cannot be turned into a wallet: Axiom publishes no lookup, so they are refused with a hint.
 * Returns { address } or { error }.
 */
function extractAddress(input) {
  const s = String(input || '').trim();
  if (!s) return { error: 'paste a Solana wallet address' };
  const found = (s.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/g) || []).filter((x) => isAddress(x));
  const uniq = [...new Set(found)];
  if (uniq.length === 1) return { address: uniq[0] };
  if (uniq.length > 1) return { error: 'that contains more than one address: paste just the trader\'s wallet' };
  if (/^@?[A-Za-z0-9_.-]{2,32}$/.test(s) || /axiom\.trade\/@/i.test(s)) return { error: 'that looks like a username or referral code; copy trading needs the trader\'s Solana wallet address (on Axiom: open their trade, click the wallet, copy the address)' };
  return { error: 'no Solana wallet address found in that' };
}

/** Scores one wallet from its last `limit` transactions. Null when the RPC could not be read. */
async function evaluateWallet(data, addr, { now = Date.now(), limit = 150 } = {}) {
  try {
    const sigs = (await data.signatures(addr, { limit })).filter((s) => !s.err);
    const swaps = [];
    for (const s of sigs) {
      const sw = parseSwap(await data.tx(s.signature), addr);
      if (sw) swaps.push(sw);
    }
    const createdAt = new Map();
    try { for (const [m, p] of await data.bestPairs([...new Set(swaps.map((x) => x.mint))])) if (p.created) createdAt.set(m, p.created); } catch { /* early share then reads "?" */ }
    return { ...scoreWallet(swaps, createdAt, now), txRead: sigs.length, swaps: swaps.length };
  } catch { return null; }
}

module.exports = { parseSwap, roundTrips, copyReturn, scoreWallet, extractAddress, evaluateWallet, GATES, COPY_MODEL };

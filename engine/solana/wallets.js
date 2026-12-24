'use strict';
// WALLET SCOUT for the copy desk: finds Solana wallets that buy tokens EARLY and are proven profitable
// on live on-chain data, using only free sources (your Solana RPC plus DexScreener).
//
// 1. Early buyers: tokens under maxTokenAgeMin minutes old (DexScreener discovery feeds) are scanned
//    once. Their first buyers are read from the chain. Buyers in the creation second are skipped
//    (deployer bundles and bots are not copyable).
// 2. Outcomes: 6 h and 24 h later the token's price is compared with the price at the scan. A token
//    that reached runMultiple x is a "hit" for its early buyers.
// 3. Backfill: a wallet early in at least minHits winners has its last ~150 transactions parsed into
//    round trips and scored on what COPYING it would have earned (late entry, worse exit, fees), not
//    on its own PnL.
// 4. Promotion: wallets passing every gate are offered to the copy desk, best score first. The desk
//    then tracks each copied wallet's paper results and demotes wallets that lose (forward proof).
//
// Rules: chain data is untrusted (only mints and amounts are read). An RPC or DexScreener error is not
// evidence about a wallet or token: the item is retried later, never scored as a loss.
const { SOL_MINT, USDC_MINT } = require('./data');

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

/** Fee payer (first signer) of a parsed transaction. */
function feePayer(tx) {
  const k = tx && tx.transaction && tx.transaction.message && tx.transaction.message.accountKeys;
  return k && k.length ? keyOf(k[0]) : null;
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

// ------------------------------------------------------------------ scout (I/O)
const SCOUT = Object.freeze({ maxTokenAgeMin: 45, minLiqUsd: 5000, tokensPerCycle: 4, tokensPerDay: 60, earlyTx: 60, runMultiple: 3, minHits: 2, backfillTx: 150, rescoreHours: 24, cycleMin: 5 });

/** Token-bucket limiter: at most `perMin` RPC calls a minute. */
class Limiter {
  constructor(perMin, now = Date.now) { this.perMin = perMin; this.now = now; this.t = []; }
  async take(sleep = (ms) => new Promise((r) => setTimeout(r, ms))) {
    for (;;) {
      const n = this.now(); this.t = this.t.filter((x) => n - x < MIN);
      if (this.t.length < this.perMin) { this.t.push(n); return; }
      await sleep(Math.max(50, MIN - (n - this.t[0])));
    }
  }
}

class WalletScout {
  constructor({ store, data, log = () => {}, now = Date.now, rpcPerMin = () => 120, sleep }) {
    Object.assign(this, { store, data, log, now, rpcPerMin });
    this.sleep = sleep;
    const d = store.load('copyscout', null) || {};
    this.tokens = d.tokens && typeof d.tokens === 'object' ? d.tokens : {};       // mint -> { scannedAt, created, px, buyers:[w], outcome:{h6,h24}, ran }
    this.wallets = d.wallets && typeof d.wallets === 'object' ? d.wallets : {};   // wallet -> { hits, seen:[mint], scoredAt, result }
    this.day = d.day || { d: null, n: 0 };
    this.busy = false; this.lastCycle = 0; this.lastErr = null;
    this.limiter = new Limiter(rpcPerMin(), now);
  }
  save() { this.store.save('copyscout', { tokens: this.tokens, wallets: this.wallets, day: this.day }); }
  async rpc(fn) { this.limiter.perMin = this.rpcPerMin(); await this.limiter.take(this.sleep); return fn(); }

  /** Passing wallets, best first. */
  promoted() {
    return Object.entries(this.wallets).filter(([, w]) => w.result && w.result.pass)
      .map(([address, w]) => ({ address, score: w.result.score, stats: w.result.stats, hits: w.hits, scoredAt: w.scoredAt }))
      .sort((a, b) => b.score - a.score);
  }

  /** One discovery + outcome + scoring pass. Safe to call often: it runs at most every cycleMin. */
  async cycle(force = false) {
    if (this.busy || (!force && this.now() - this.lastCycle < SCOUT.cycleMin * MIN)) return;
    this.busy = true; this.lastCycle = this.now();
    try {
      await this.scanYoungTokens();
      await this.checkOutcomes();
      await this.scoreCandidates();
      this.prune();
      this.lastErr = null;
    } catch (e) { this.lastErr = String(e.message || e).slice(0, 160); this.log('warn', `[copy] scout: ${this.lastErr}`); }
    finally { this.busy = false; this.save(); }
  }

  async scanYoungTokens() {
    const today = new Date(this.now()).toISOString().slice(0, 10);
    if (this.day.d !== today) this.day = { d: today, n: 0 };
    if (this.day.n >= SCOUT.tokensPerDay) return;
    let mints = [];
    try { mints = [...new Set([...(await this.data.discover()), ...(await this.data.trending())])]; } catch { return; }
    mints = mints.filter((m) => !this.tokens[m]).slice(0, 90);
    if (!mints.length) return;
    let pairs;
    try { pairs = await this.data.bestPairs(mints); } catch { return; }
    const young = [...pairs.values()]
      .filter((p) => p.created && this.now() - p.created <= SCOUT.maxTokenAgeMin * MIN && (p.liq || 0) >= SCOUT.minLiqUsd && p.priceUsd > 0)
      .sort((a, b) => (b.vol && b.vol.h1 || 0) - (a.vol && a.vol.h1 || 0))
      .slice(0, Math.min(SCOUT.tokensPerCycle, SCOUT.tokensPerDay - this.day.n));
    for (const p of young) {
      const buyers = await this.earlyBuyers(p.mint, p.created);
      if (buyers == null) continue;                    // RPC trouble: try again next cycle
      this.tokens[p.mint] = { scannedAt: this.now(), created: p.created, px: p.priceUsd, symbol: p.symbol, buyers, outcome: {}, ran: null };
      this.day.n++;
      for (const w of buyers) {
        const r = this.wallets[w] || (this.wallets[w] = { hits: 0, seen: [] });
        if (!r.seen.includes(p.mint)) r.seen.push(p.mint);
        if (r.seen.length > 50) r.seen = r.seen.slice(-50);
      }
    }
  }

  /** Distinct first buyers of a young token (fee payers of its earliest swaps), or null on RPC trouble. */
  async earlyBuyers(mint, created) {
    try {
      const sigs = await this.rpc(() => this.data.signatures(mint, { limit: 1000 }));
      const oldest = sigs.filter((s) => !s.err).reverse().slice(0, SCOUT.earlyTx);
      const out = [];
      for (const s of oldest) {
        if (s.blockTime != null && s.blockTime * 1000 <= created + 2000) continue;   // creation bundle / bots
        const tx = await this.rpc(() => this.data.tx(s.signature));
        const w = feePayer(tx);
        if (!w || out.includes(w)) continue;
        const sw = parseSwap(tx, w);
        if (sw && sw.side === 'buy' && sw.mint === mint) out.push(w);
      }
      return out;
    } catch (e) { this.log('warn', `[copy] early buyers of ${mint.slice(0, 6)}: ${String(e.message).slice(0, 80)}`); return null; }
  }

  async checkOutcomes() {
    const due = Object.entries(this.tokens).filter(([, t]) => t.ran == null && ((!t.outcome.h6 && this.now() - t.scannedAt >= 6 * HOUR) || (!t.outcome.h24 && this.now() - t.scannedAt >= DAY)));
    if (!due.length) return;
    let pairs;
    try { pairs = await this.data.bestPairs(due.map(([m]) => m)); } catch { return; }   // no evidence: retry later
    for (const [m, t] of due) {
      const p = pairs.get(m);
      const mult = p && p.priceUsd > 0 && t.px > 0 ? p.priceUsd / t.px : 0;   // delisted / rugged -> 0
      if (!t.outcome.h6 && this.now() - t.scannedAt >= 6 * HOUR) t.outcome.h6 = mult;
      if (this.now() - t.scannedAt >= DAY) t.outcome.h24 = mult;
      const best = Math.max(t.outcome.h6 || 0, t.outcome.h24 || 0);
      if (best >= SCOUT.runMultiple) t.ran = true;
      else if (t.outcome.h24 != null) t.ran = false;
      if (t.ran) for (const w of t.buyers) if (this.wallets[w]) this.wallets[w].hits = (this.wallets[w].hits || 0) + 1;
    }
  }

  async scoreCandidates() {
    const due = Object.entries(this.wallets)
      .filter(([, w]) => (w.hits || 0) >= SCOUT.minHits && (!w.scoredAt || this.now() - w.scoredAt >= SCOUT.rescoreHours * HOUR))
      .sort((a, b) => b[1].hits - a[1].hits).slice(0, 2);
    for (const [addr, w] of due) {
      const r = await this.evaluate(addr);
      if (r) { w.result = r; w.scoredAt = this.now(); this.log('info', `[copy] scored ${addr.slice(0, 6)}: ${r.pass ? `PASS score ${r.score.toFixed(1)}` : `no (${r.fails[0]})`}`); }
    }
  }

  /** Full evaluation of one wallet from its recent history (also used for manual wallets). Null on RPC trouble. */
  async evaluate(addr) {
    try {
      const sigs = (await this.rpc(() => this.data.signatures(addr, { limit: SCOUT.backfillTx }))).filter((s) => !s.err);
      const swaps = [];
      for (const s of sigs) {
        const tx = await this.rpc(() => this.data.tx(s.signature));
        const sw = parseSwap(tx, addr);
        if (sw) swaps.push(sw);
      }
      const mints = [...new Set(swaps.map((s) => s.mint))];
      const createdAt = new Map();
      try { for (const [m, p] of await this.data.bestPairs(mints)) if (p.created) createdAt.set(m, p.created); } catch { /* early check then reads '?' */ }
      const r = scoreWallet(swaps, createdAt, this.now());
      return { ...r, txRead: sigs.length };
    } catch (e) { this.log('warn', `[copy] evaluate ${addr.slice(0, 6)}: ${String(e.message).slice(0, 80)}`); return null; }
  }

  prune() {
    const cut = this.now() - 14 * DAY;
    for (const [m, t] of Object.entries(this.tokens)) if (t.scannedAt < cut) delete this.tokens[m];
    const ws = Object.entries(this.wallets);
    if (ws.length > 5000) {
      ws.sort((a, b) => (a[1].hits || 0) - (b[1].hits || 0));
      for (const [w, r] of ws.slice(0, ws.length - 5000)) if (!(r.result && r.result.pass)) delete this.wallets[w];
    }
  }

  status() {
    const tokens = Object.values(this.tokens);
    return {
      busy: this.busy, lastCycle: this.lastCycle, lastErr: this.lastErr, scannedToday: this.day.n, perDay: SCOUT.tokensPerDay,
      tokens: tokens.length, ran: tokens.filter((t) => t.ran).length, pending: tokens.filter((t) => t.ran == null).length,
      candidates: Object.values(this.wallets).filter((w) => (w.hits || 0) >= SCOUT.minHits).length,
      tracked: Object.keys(this.wallets).length, promoted: this.promoted().slice(0, 30), gates: GATES, model: COPY_MODEL, scout: SCOUT,
    };
  }
}

module.exports = { parseSwap, feePayer, roundTrips, copyReturn, scoreWallet, WalletScout, Limiter, GATES, COPY_MODEL, SCOUT };

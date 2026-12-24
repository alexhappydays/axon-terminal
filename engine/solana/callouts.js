'use strict';
// CALLOUT SNIPER: buys a Solana token the moment a Telegram channel you chose posts its contract
// address, then sells at your take-profit / stop-loss (optionally half at the target, the rest on a
// trailing stop). Swaps go through Jupiter from the memecoin desk's hot wallet (engine/solana/live.js).
//
// Rules (see CLAUDE.md, memecoin desk):
// - A Telegram post is untrusted text. Only a Solana address is read from it; nothing else in a post
//   can change a setting, a size or a limit.
// - Paper by default. LIVE buys happen only while YOU have armed a session in the app (native
//   confirmation in main.js): a per-trade size, a total budget and a trade count, all capped here.
//   The session is kept in memory only, so a restart, the kill switch or a spent budget disarms it.
// - Exits never wait for a person. One sell path per position (per-position lock).
// - A live swap whose outcome is unknown is marked UNKNOWN and reconciled from chain balances: never re-sent.
// - Only a definite answer is evidence about a token: a rate limit or outage never marks it unsafe.
const crypto = require('crypto');
const { SOL_MINT, USDC_MINT } = require('./data');
const { runSafety } = require('./safety');
const { LiveSwap } = require('./live');
const { isAddress } = require('./signer');
const { HARD_CAP_SOL } = require('./livegate');
const { PAPER_COSTS } = require('./book');

const MIN = 60e3;
const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const IGNORE = new Set([SOL_MINT, USDC_MINT, USDT_MINT, '11111111111111111111111111111111']);
const sol = (l) => Number(l) / 1e9;
const S = (b) => (b == null ? null : b.toString());
const B = (s) => (s == null ? null : BigInt(s));

// ------------------------------------------------------------------ settings (clamped, never trusted)
const BOUNDS = Object.freeze({
  sizeSol: [0.005, HARD_CAP_SOL], tpPct: [5, 2000], slPct: [3, 90], partialPct: [0, 100], trailPct: [5, 80],
  maxOpen: [1, 5], maxAgeSec: [10, 600], slippageBps: [50, 2500], maxTop10Pct: [10, 100],
  maxRoundTripLossPct: [1, 30], maxImpactPct: [0.5, 20], pollSec: [2, 30],
});
const DEFAULTS = Object.freeze({
  enabled: false, env: 'paper', channels: [], sizeSol: 0.05, tpPct: 50, slPct: 25, partialPct: 50, trailPct: 20,
  maxOpen: 3, maxAgeSec: 90, slippageBps: 800, maxTop10Pct: 50, maxRoundTripLossPct: 10, maxImpactPct: 5, pollSec: 3,
  requireMintRevoked: true, requireFreezeRevoked: true,
});
const clamp = (v, [lo, hi]) => Math.min(hi, Math.max(lo, v));

/** Returns { cfg, changes, rejected }. Unknown keys and bad values are rejected, numbers are clamped. */
function clampCfg(cur, patch = {}) {
  const cfg = { ...DEFAULTS, ...cur, channels: Array.isArray(cur && cur.channels) ? cur.channels.slice() : [] };
  const changes = [], rejected = [];
  for (const [k, v] of Object.entries(patch || {})) {
    if (BOUNDS[k]) {
      const n = Number(v);
      if (typeof v !== 'number' || !Number.isFinite(n)) { rejected.push(`${k}: not a number`); continue; }
      const c = clamp(n, BOUNDS[k]);
      if (c !== cfg[k]) { cfg[k] = c; changes.push(k); }
    } else if (k === 'enabled' || k === 'requireMintRevoked' || k === 'requireFreezeRevoked') {
      if (typeof v !== 'boolean') { rejected.push(`${k}: not true/false`); continue; }
      if (cfg[k] !== v) { cfg[k] = v; changes.push(k); }
    } else if (k === 'env') {
      if (v !== 'paper' && v !== 'live') { rejected.push('env: paper or live'); continue; }
      if (cfg.env !== v) { cfg.env = v; changes.push('env'); }
    } else if (k === 'channels') {
      if (!Array.isArray(v) || v.length > 20) { rejected.push('channels: a list of up to 20'); continue; }
      const list = [];
      for (const c of v) {
        if (!c || typeof c !== 'object' || !/^-?\d{1,20}$/.test(String(c.id))) { rejected.push('channels: each needs a numeric id'); continue; }
        if (!list.some((x) => x.id === String(c.id))) list.push({ id: String(c.id), title: String(c.title || '').replace(/[\x00-\x1f]/g, '').slice(0, 64) });
      }
      cfg.channels = list; changes.push('channels');
    } else rejected.push(`${String(k).slice(0, 30)}: unknown setting`);
  }
  return { cfg, changes, rejected };
}

// ------------------------------------------------------------------ parsing (pure)
const B58 = /[1-9A-HJ-NP-Za-km-z]{32,44}/g;
/**
 * Distinct Solana token addresses in a post (text plus link URLs). Program/system addresses and
 * stablecoins are ignored. A post naming more than one token is ambiguous: the caller skips it.
 */
function extractMints(text, urls = []) {
  const src = [String(text || ''), ...urls.map(String)].join(' ').slice(0, 8000);
  const out = [];
  for (const m of src.match(B58) || []) {
    if (IGNORE.has(m) || out.includes(m)) continue;
    if (!isAddress(m)) continue;
    out.push(m);
    if (out.length > 5) break;
  }
  return out;
}

// ------------------------------------------------------------------ exits (pure)
/**
 * p: { cost, tokens, peakValue, tpDone }   value: current value of the REMAINING tokens in lamports.
 * `cost` is the cost basis of the remaining tokens. Returns null or { reason, fraction } (fraction of
 * the remaining tokens to sell).
 */
function decideExit(p, value, cfg) {
  if (value == null || !(p.cost > 0n)) return null;
  const pnlPct = (Number(value) / Number(p.cost) - 1) * 100;
  if (pnlPct <= -cfg.slPct) return { reason: 'STOP_LOSS', fraction: 1, pnlPct };
  if (!p.tpDone && pnlPct >= cfg.tpPct) {
    if (cfg.partialPct > 0 && cfg.partialPct < 100) return { reason: 'TAKE_PROFIT_PARTIAL', fraction: cfg.partialPct / 100, pnlPct };
    return { reason: 'TAKE_PROFIT', fraction: 1, pnlPct };
  }
  if (p.tpDone && p.peakValue != null && Number(value) <= Number(p.peakValue) * (1 - cfg.trailPct / 100)) return { reason: 'TRAILING_STOP', fraction: 1, pnlPct };
  return null;
}

/** Value in lamports of `tokens` raw units at a USD price, given SOL's USD price. */
function valueLamports(tokens, decimals, usd, solUsd) {
  if (tokens == null || decimals == null || !(usd > 0) || !(solUsd > 0)) return null;
  const v = (Number(tokens) / 10 ** decimals) * usd / solUsd * 1e9;
  return Number.isFinite(v) ? BigInt(Math.floor(v)) : null;
}

// ------------------------------------------------------------------ live session (pure)
/**
 * Arming needs: live env, a loaded wallet, the desk's swap self-test within 24 h, the kill switch armed,
 * a per-trade size within the hard cap and the budget, and funds for one trade plus fees and reserve.
 */
function armCheck({ cfg, wallet, adapter, killed, balanceLamports, req, now = Date.now() }) {
  const why = [];
  if (cfg.env !== 'live') why.push('switch the sniper to LIVE first');
  if (!wallet) why.push('no valid hot wallet key (Settings › API keys › Solana hot wallet)');
  if (!adapter || !adapter.ready || now - adapter.t > 24 * 3600e3) why.push('run the swap self-test on the MEMECOINS screen (needed within 24 h)');
  if (killed) why.push('the kill switch is tripped');
  const budget = Number(req && req.budgetSol), trades = Number(req && req.maxTrades);
  if (!(budget > 0) || budget > 10) why.push('budget must be more than 0 and at most 10 SOL');
  if (!Number.isInteger(trades) || trades < 1 || trades > 50) why.push('max trades must be 1 to 50');
  if (cfg.sizeSol > HARD_CAP_SOL) why.push(`trade size is above the ${HARD_CAP_SOL} SOL hard cap`);
  if (budget > 0 && cfg.sizeSol > budget) why.push('trade size is larger than the budget');
  if (balanceLamports == null) why.push('wallet balance not read yet');
  else if (sol(balanceLamports) < cfg.sizeSol + 0.06) why.push(`wallet holds ${sol(balanceLamports).toFixed(4)} SOL; it needs the trade size plus 0.06 SOL for fees and reserve`);
  return why;
}
function sessionAllows(sess, cfg, now = Date.now()) {
  if (!sess) return 'live is not armed';
  if (now > sess.expiresAt) return 'the armed session expired';
  if (sess.trades >= sess.maxTrades) return `trade limit reached (${sess.maxTrades})`;
  const size = BigInt(Math.floor(cfg.sizeSol * 1e9));
  if (sess.spent + size > sess.budget) return `budget used (${sol(sess.spent).toFixed(3)} of ${sol(sess.budget).toFixed(3)} SOL)`;
  return null;
}

// ------------------------------------------------------------------ the sniper
const ser = (p) => ({ ...p, cost: S(p.cost), costTotal: S(p.costTotal), tokens: S(p.tokens), proceeds: S(p.proceeds), peakValue: S(p.peakValue), value: S(p.value) });
const de = (p) => ({ ...p, cost: B(p.cost), costTotal: B(p.costTotal), tokens: B(p.tokens), proceeds: B(p.proceeds), peakValue: B(p.peakValue), value: B(p.value) });

class CalloutSniper {
  /**
   * desk: the MemeDesk (shares its SolanaData, hot wallet, swap self-test and balance).
   */
  constructor({ store, desk, killed = () => false, emit = () => {}, audit = () => {}, log = () => {}, now = Date.now, swapFactory = null, liveAllowed = true, kind = 'snipe', clampFn = clampCfg }) {
    // kind names this trader's store key, audit records, log tag and push channel (the copy desk reuses this class).
    Object.assign(this, { store, desk, killed, emit, audit, log, now, liveAllowed, kind, clampFn });
    this.swapFactory = swapFactory || ((o) => new LiveSwap(o));
    const d = store.load(kind, null) || {};
    this.cfg = clampFn(d.cfg || {}, {}).cfg;
    this.positions = (Array.isArray(d.positions) ? d.positions : []).map(de);
    this.closed = (Array.isArray(d.closed) ? d.closed : []).slice(0, 500).map(de);
    this.seen = new Map(Object.entries(d.seen || {}));       // mint -> t first called
    this.feed = Array.isArray(d.feed) ? d.feed.slice(0, 200) : [];
    this.session = null;                                       // armed live session (memory only)
    this.exiting = new Set(); this.inflight = new Set(); this.buying = false;
    this.lastQuoteCheck = new Map();
    this.timer = null; this.ticking = false; this.saveT = null;
  }

  get data() { return this.desk.data; }
  save() {
    if (this.saveT) return;
    this.saveT = setTimeout(() => {
      this.saveT = null;
      const cut = this.now() - 7 * 24 * 3600e3;
      for (const [m, t] of this.seen) if (t < cut) this.seen.delete(m);
      this.store.save(this.kind, { cfg: this.cfg, positions: this.positions.map(ser), closed: this.closed.slice(0, 500).map(ser), seen: Object.fromEntries(this.seen), feed: this.feed.slice(0, 200) });
    }, 500);
    if (this.saveT.unref) this.saveT.unref();
  }
  flush() { if (this.saveT) { clearTimeout(this.saveT); this.saveT = null; } this.store.save(this.kind, { cfg: this.cfg, positions: this.positions.map(ser), closed: this.closed.slice(0, 500).map(ser), seen: Object.fromEntries(this.seen), feed: this.feed.slice(0, 200) }); }
  push() { this.emit(this.kind, this.status()); }

  configure(patch, by = 'user') {
    if (by !== 'user') return { ok: false, reason: 'only a person can change sniper settings' };
    const { cfg, changes, rejected } = this.clampFn(this.cfg, patch);
    if (changes.includes('env') && cfg.env === 'paper') this.disarm('switched to paper');
    this.cfg = cfg;
    if (changes.length) this.audit(`${this.kind}-config`, { by, changes });
    this.save(); this.push();
    return { ok: rejected.length === 0, changes, rejected, reason: rejected[0] };
  }

  // ---------------------------------------------------------------- live session
  async arm(req, by = 'user') {
    if (by !== 'user') return { ok: false, reason: 'only a person can arm live sniping' };
    if (!this.liveAllowed) return { ok: false, reason: 'live sniping is not available in this runner (paper only)' };
    await this.desk.refreshWallet();
    const why = armCheck({ cfg: this.cfg, wallet: this.desk.wallet, adapter: this.desk.adapter, killed: this.killed(), balanceLamports: this.desk.walletLamports, req, now: this.now() });
    if (why.length) return { ok: false, reason: why[0], blockers: why };
    this.session = { armedAt: this.now(), expiresAt: this.now() + 12 * 3600e3, budget: BigInt(Math.floor(Number(req.budgetSol) * 1e9)), spent: 0n, trades: 0, maxTrades: Number(req.maxTrades) };
    this.audit(`${this.kind}-arm`, { by, budgetSol: Number(req.budgetSol), maxTrades: Number(req.maxTrades), sizeSol: this.cfg.sizeSol });
    this.log('info', `[${this.kind}] LIVE armed: ${req.budgetSol} SOL budget, ${req.maxTrades} trades, ${this.cfg.sizeSol} SOL each`);
    this.push();
    return { ok: true };
  }
  disarm(why = 'by you') {
    if (!this.session) return { ok: true };
    this.session = null;
    this.audit(`${this.kind}-disarm`, { why });
    this.log('info', `[${this.kind}] live disarmed (${why})`);
    this.push();
    return { ok: true };
  }

  // ---------------------------------------------------------------- callouts
  note(entry) {
    this.feed.unshift({ t: this.now(), ...entry });
    if (this.feed.length > 200) this.feed.length = 200;
    this.save(); this.push();
  }

  /** msg: { chatId, chatTitle, id, date (ms), text, urls } from the Telegram listener. */
  async onMessage(msg) {
    if (!msg || !this.cfg.channels.some((c) => c.id === String(msg.chatId))) return 'IGNORED';
    const mints = extractMints(msg.text, msg.urls || []);
    if (!mints.length) return 'NO_ADDRESS';
    const ch = this.cfg.channels.find((c) => c.id === String(msg.chatId));
    const src = { channel: String((ch && ch.title) || msg.chatTitle || msg.chatId).slice(0, 64), text: String(msg.text || '').replace(/\s+/g, ' ').slice(0, 140) };
    if (mints.length > 1) { this.note({ ...src, mint: mints[0], stage: 'SKIPPED', reason: `post names ${mints.length} tokens; not guessing which one` }); return 'AMBIGUOUS'; }
    const mint = mints[0];
    if (this.seen.has(mint)) return 'DUPLICATE';
    this.seen.set(mint, this.now());
    const ageSec = (this.now() - Number(msg.date || this.now())) / 1000;
    const skip = (reason) => { this.note({ ...src, mint, stage: 'SKIPPED', reason }); return 'SKIPPED'; };
    if (!this.cfg.enabled) return skip('sniper is off');
    if (ageSec > this.cfg.maxAgeSec) return skip(`post is ${Math.round(ageSec)} s old (limit ${this.cfg.maxAgeSec} s)`);
    if (this.killed()) return skip('kill switch is tripped');
    const env = this.cfg.env;
    if (this.positions.filter((p) => p.env === env).length >= this.cfg.maxOpen) return skip(`already ${this.cfg.maxOpen} open positions`);
    if (env === 'live') {
      const no = sessionAllows(this.session, this.cfg, this.now());
      if (no) { if (this.session && /expired|limit|budget/.test(no)) this.disarm(no); return skip(no); }
      if (this.buying) return skip('another live buy is in progress');
      const held = this.desk.books && this.desk.books.live && this.desk.books.live.open().some((p) => p.mint === mint);
      if (held) return skip('the memecoin desk already holds this token');
    }
    return this.buy(env, mint, src);
  }

  safetyCfg() {
    const c = this.cfg;
    return { requireMintRevoked: c.requireMintRevoked, requireFreezeRevoked: c.requireFreezeRevoked, maxTop10ExLargestPct: c.maxTop10Pct, maxRoundTripLossPct: c.maxRoundTripLossPct, maxImpactPct: c.maxImpactPct };
  }

  async buy(env, mint, src) {
    const lamports = BigInt(Math.floor(this.cfg.sizeSol * 1e9));
    if (env === 'live') this.buying = true;
    try {
      const t0 = this.now();
      const { report, entry } = await runSafety(this.data, mint, lamports, this.safetyCfg());
      if (!report.passed || !entry) {
        // A feed error says nothing about the token: allow the next post about it to try again.
        if (report.transient) this.seen.delete(mint);
        this.note({ ...src, mint, stage: report.transient ? 'RETRY' : 'UNSAFE', reason: report.reasons.slice(0, 2).join('; ') || 'no quote', ms: this.now() - t0 });
        return report.transient ? 'TRANSIENT' : 'UNSAFE';
      }
      const symbol = await this.symbolFor(mint);
      const p = { id: crypto.randomUUID(), env, mint, symbol, channel: src.channel, opened: this.now(), status: 'PENDING', cost: lamports, costTotal: lamports, tokens: 0n, decimals: report.decimals, proceeds: 0n, tpDone: false, peakValue: null, value: null, sigs: [], exits: [] };
      if (env === 'paper') {
        const c = PAPER_COSTS;
        p.tokens = (entry.outAmount * BigInt(10000 - c.haircutBps)) / 10000n;
        p.cost = lamports + BigInt(c.priorityLamports + c.sigLamports + c.rentLamports); p.costTotal = p.cost;
        p.status = 'OPEN';
        this.positions.push(p);
      } else {
        const sess = this.session;
        const no = sessionAllows(sess, this.cfg, this.now());
        if (no) { this.note({ ...src, mint, stage: 'SKIPPED', reason: no }); return 'SKIPPED'; }
        sess.trades++; sess.spent += lamports;                     // claimed before the send
        this.positions.push(p); this.inflight.add(p.id); this.flush();
        const before = this.desk.walletLamports;
        let res;
        try { res = await this.swapFactory({ data: this.data, wallet: this.desk.wallet, slippageBps: this.cfg.slippageBps, log: this.log }).buy(mint, lamports, entry); }
        finally { this.inflight.delete(p.id); }
        this.audit(`${this.kind}-live-buy`, { id: p.id, mint, ok: res.ok, uncertain: res.uncertain, sig: res.sig, error: res.error || null });
        if (!res.ok) {
          if (res.uncertain) { p.status = 'UNKNOWN'; this.log('error', `[${this.kind}] LIVE BUY OUTCOME UNKNOWN ${symbol}: reconciling from chain, never re-sending`); }
          else { this.positions = this.positions.filter((x) => x.id !== p.id); sess.trades--; sess.spent -= lamports; }
          this.note({ ...src, mint, symbol, stage: res.uncertain ? 'UNKNOWN' : 'FAILED', reason: res.error });
          this.save();
          return res.uncertain ? 'UNKNOWN' : 'FAILED';
        }
        await this.desk.refreshWallet();
        const after = this.desk.walletLamports;
        p.cost = before != null && after != null && before > after ? before - after : res.inAmount + 105000n; p.costTotal = p.cost;
        p.tokens = res.outAmount; p.status = 'OPEN'; p.sigs.push(res.sig);
      }
      this.note({ ...src, mint, symbol, stage: 'BOUGHT', reason: `${env} ${sol(p.cost).toFixed(4)} SOL in ${((this.now() - t0) / 1000).toFixed(1)} s`, env });
      this.emit('alert', { kind: 'trade', title: `Sniper ${env} buy: ${symbol}`, body: `${sol(p.cost).toFixed(4)} SOL · from ${src.channel}` });
      this.log('info', `[${this.kind}] BUY ${env} ${symbol} ${sol(p.cost).toFixed(4)} SOL`);
      this.save();
      return 'BOUGHT';
    } finally { if (env === 'live') this.buying = false; }
  }

  async symbolFor(mint) {
    try { const m = await this.data.bestPairs([mint]); const p = m.get(mint); if (p && p.symbol) return p.symbol.replace(/[^\w$.-]/g, '').slice(0, 16) || mint.slice(0, 6); } catch { /* label only */ }
    return mint.slice(0, 4) + '…' + mint.slice(-4);
  }

  // ---------------------------------------------------------------- position management
  start() {
    if (this.timer) return;
    const loop = async () => {
      if (!this.ticking) { this.ticking = true; try { await this.tick(); } catch (e) { this.log('warn', `[${this.kind}] tick: ${e.message}`); } finally { this.ticking = false; } }
      this.timer = setTimeout(loop, this.cfg.pollSec * 1000);
      if (this.timer.unref) this.timer.unref();
    };
    this.timer = setTimeout(loop, 1000);
    if (this.timer.unref) this.timer.unref();
  }
  stop() { if (this.timer) clearTimeout(this.timer); this.timer = null; this.flush(); }

  async tick() {
    if (this.session && (this.killed() || this.now() > this.session.expiresAt)) this.disarm(this.killed() ? 'kill switch' : 'session expired');
    if (this.positions.some((p) => p.env === 'live' && p.status === 'UNKNOWN')) await this.reconcile();
    const open = this.positions.filter((p) => p.status === 'OPEN');
    if (!open.length) return;
    let prices = null;
    try { prices = await this.data.prices([...new Set(open.map((p) => p.mint)), SOL_MINT], { priority: 'high' }); } catch (e) { this.log('warn', `[${this.kind}] prices unavailable (${String(e.message).slice(0, 80)}); holding`); }
    const solUsd = prices && prices.get(SOL_MINT) ? prices.get(SOL_MINT).usd : null;
    for (const p of open) {
      if (p.env === 'live' && !this.desk.wallet) { this.log('error', `[${this.kind}] LIVE positions are open but no wallet key is loaded: exits cannot be sent`); continue; }
      const px = prices && prices.get(p.mint);
      let value = px ? valueLamports(p.tokens, p.decimals != null ? p.decimals : px.decimals, px.usd, solUsd) : null;
      // No price from the API (new tokens often have none yet): use an executable sell quote, at most every 10 s.
      if (value == null && this.now() - (this.lastQuoteCheck.get(p.id) || 0) > 10e3) {
        this.lastQuoteCheck.set(p.id, this.now());
        try { value = (await this.data.order(p.mint, SOL_MINT, p.tokens, { priority: 'high' })).outAmount; } catch { /* hold */ }
      }
      if (value == null) continue;
      p.value = value;
      if (p.peakValue == null || value > p.peakValue) p.peakValue = value;
      const why = decideExit(p, value, this.cfg);
      if (why) await this.exit(p, why);
    }
    this.save(); this.push();
  }

  async exit(p, why, { manual = false } = {}) {
    if (this.exiting.has(p.id)) return { ok: false, reason: 'a sell for this position is already in progress' };
    this.exiting.add(p.id);
    try { return await this.exitOnce(p, why, manual); } finally { this.exiting.delete(p.id); }
  }

  async exitOnce(p, why, manual) {
    if (!this.positions.includes(p) || p.status !== 'OPEN') return { ok: false, reason: 'position is not open' };
    const amount = why.fraction >= 1 ? p.tokens : (p.tokens * BigInt(Math.round(why.fraction * 10000))) / 10000n;
    if (!(amount > 0n)) return { ok: false, reason: 'nothing to sell' };
    let q;
    try { q = await this.data.order(p.mint, SOL_MINT, amount, { priority: 'high' }); }
    catch (e) { this.log('warn', `[${this.kind}] ${p.symbol}: sell quote failed (${String(e.message).slice(0, 80)}); retrying next check`); return { ok: false, reason: 'no sell quote yet' }; }
    // A take-profit is confirmed on the executable quote before selling (the price feed can lag).
    const costPart = (p.cost * amount) / p.tokens;
    if (!manual && why.reason.startsWith('TAKE_PROFIT') && Number(q.outAmount) < Number(costPart) * (1 + this.cfg.tpPct / 100) * 0.97) return { ok: false, reason: 'target not met on the executable quote' };
    let got;
    if (p.env === 'paper') {
      const c = PAPER_COSTS;
      got = (q.outAmount * BigInt(10000 - c.haircutBps)) / 10000n - BigInt(c.priorityLamports + c.sigLamports);
      if (got < 0n) got = 0n;
    } else {
      const before = this.desk.walletLamports;
      p.status = 'SELLING'; this.flush();
      const res = await this.swapFactory({ data: this.data, wallet: this.desk.wallet, slippageBps: this.cfg.slippageBps, log: this.log }).sell(p.mint, amount, q);
      this.audit(`${this.kind}-live-sell`, { id: p.id, mint: p.mint, reason: why.reason, ok: res.ok, uncertain: res.uncertain, sig: res.sig, error: res.error || null });
      if (!res.ok) {
        p.status = res.uncertain ? 'UNKNOWN' : 'OPEN';
        if (res.uncertain) { p.unknownSell = { amount: S(amount), reason: why.reason, t: this.now() }; this.log('error', `[${this.kind}] LIVE SELL OUTCOME UNKNOWN ${p.symbol}: reconciling from chain, never re-sending`); }
        else this.log('error', `[${this.kind}] LIVE sell ${p.symbol} failed: ${res.error}`);
        this.save();
        return { ok: false, reason: res.error };
      }
      await this.desk.refreshWallet();
      const after = this.desk.walletLamports;
      got = before != null && after != null && after > before ? after - before : res.outAmount;
      p.status = 'OPEN'; p.sigs.push(res.sig);
    }
    this.booked(p, amount, costPart, got, why.reason);
    return { ok: true };
  }

  /** Books a (partial) sale of `amount` tokens with cost basis `costPart`, for `got` lamports. */
  booked(p, amount, costPart, got, reason) {
    const fraction = p.tokens > 0n ? Number(amount) / Number(p.tokens) : 1;
    p.tokens -= amount; p.cost -= costPart; p.proceeds += got;
    p.exits.push({ t: this.now(), reason, sol: sol(got), fraction });
    if (reason === 'TAKE_PROFIT_PARTIAL') { p.tpDone = true; p.peakValue = p.value != null ? (p.value * p.tokens) / (p.tokens + amount) : null; }
    const pnlPart = sol(got - costPart);
    this.log('info', `[${this.kind}] SELL ${p.env} ${p.symbol} ${reason} ${pnlPart >= 0 ? '+' : ''}${pnlPart.toFixed(4)} SOL`);
    this.emit('alert', { kind: 'trade', title: `Sniper ${p.env} sell: ${p.symbol}`, body: `${reason} · ${pnlPart >= 0 ? '+' : ''}${pnlPart.toFixed(4)} SOL` });
    if (p.tokens <= 0n) this.close(p, reason);
    this.save(); this.push();
  }

  close(p, reason) {
    this.positions = this.positions.filter((x) => x.id !== p.id);
    const c = { ...p, status: 'CLOSED', closedAt: this.now(), exitReason: reason, pnlSol: sol(p.proceeds - p.costTotal) };
    this.closed.unshift(c);
    if (this.closed.length > 500) this.closed.length = 500;
    this.audit(`${this.kind}-close`, { env: p.env, id: p.id, mint: p.mint, reason, pnlSol: c.pnlSol });
  }

  /** Live only: resolve UNKNOWN buys and sells from the wallet's token balance. Never re-sends. */
  async reconcile() {
    if (!this.desk.wallet) return;
    for (const p of this.positions.filter((x) => x.env === 'live' && x.status === 'UNKNOWN')) {
      if (this.inflight.has(p.id)) continue;
      let bal;
      try { bal = await this.data.tokenBalance(this.desk.wallet.address, p.mint); } catch (e) { this.log('warn', `[${this.kind}] reconcile ${p.symbol}: ${e.message}`); continue; }
      if (!p.unknownSell) {
        if (bal > 0n) { p.tokens = bal; p.status = 'OPEN'; this.audit(`${this.kind}-reconcile`, { id: p.id, result: 'buy landed', tokens: bal.toString() }); }
        else if (this.now() - p.opened > 90e3) {
          this.positions = this.positions.filter((x) => x.id !== p.id);
          if (this.session) { this.session.trades = Math.max(0, this.session.trades - 1); this.session.spent -= p.costTotal; if (this.session.spent < 0n) this.session.spent = 0n; }
          this.audit(`${this.kind}-reconcile`, { id: p.id, result: 'buy never landed' });
        }
      } else {
        const sold = B(p.unknownSell.amount);
        if (bal <= p.tokens - sold + sold / 100n) {
          // The sell landed; its proceeds are not known exactly (check the explorer), so they are booked as 0.
          const gone = p.tokens - bal;
          const costPart = (p.cost * gone) / p.tokens;
          const reason = `${p.unknownSell.reason} (reconciled)`;
          delete p.unknownSell; p.status = 'OPEN';
          this.booked(p, gone, costPart, 0n, reason);
        } else if (this.now() - p.unknownSell.t > 90e3) { delete p.unknownSell; p.status = 'OPEN'; p.tokens = bal; this.audit(`${this.kind}-reconcile`, { id: p.id, result: 'sell never landed' }); }
      }
    }
    this.save();
  }

  /** Person-initiated sells. */
  async sellNow(id, by = 'user') {
    if (by !== 'user') return { ok: false, reason: 'only a person can sell manually' };
    const p = this.positions.find((x) => x.id === id);
    if (!p) return { ok: false, reason: 'position not found' };
    return this.exit(p, { reason: 'MANUAL', fraction: 1 }, { manual: true });
  }
  async flatten(env, by = 'user') {
    if (by !== 'user') return { ok: false, reason: 'only a person can flatten' };
    const list = this.positions.filter((p) => p.env === env && p.status === 'OPEN');
    for (const p of list) await this.exit(p, { reason: 'MANUAL_FLATTEN', fraction: 1 }, { manual: true });
    return { ok: true, count: list.length };
  }

  perf(env) {
    const c = this.closed.filter((x) => x.env === env);
    const wins = c.filter((x) => x.pnlSol > 0);
    const gw = wins.reduce((s, x) => s + x.pnlSol, 0), gl = -c.filter((x) => x.pnlSol <= 0).reduce((s, x) => s + x.pnlSol, 0);
    return { trades: c.length, wins: wins.length, winRate: c.length ? wins.length / c.length : null, netSol: c.reduce((s, x) => s + x.pnlSol, 0), pf: gl > 0 ? gw / gl : null };
  }

  status() {
    const pos = (p) => ({ id: p.id, env: p.env, mint: p.mint, symbol: p.symbol, channel: p.channel, opened: p.opened, status: p.status, costSol: sol(p.cost), costTotalSol: sol(p.costTotal), valueSol: p.value != null ? sol(p.value) : null, proceedsSol: sol(p.proceeds), pnlPct: p.value != null && p.cost > 0n ? (Number(p.value) / Number(p.cost) - 1) * 100 : null, tpDone: p.tpDone, exits: p.exits });
    const s = this.session;
    return {
      cfg: this.cfg, bounds: BOUNDS, hardCapSol: HARD_CAP_SOL,
      session: s ? { armedAt: s.armedAt, expiresAt: s.expiresAt, budgetSol: sol(s.budget), spentSol: sol(s.spent), trades: s.trades, maxTrades: s.maxTrades } : null,
      wallet: { address: this.desk.wallet ? this.desk.wallet.address : null, balanceSol: this.desk.walletLamports != null ? sol(this.desk.walletLamports) : null, selfTest: this.desk.adapter || null },
      killed: !!this.killed(),
      positions: this.positions.map(pos),
      closed: this.closed.slice(0, 100).map((c) => ({ ...pos(c), closedAt: c.closedAt, exitReason: c.exitReason, pnlSol: c.pnlSol })),
      perf: { paper: this.perf('paper'), live: this.perf('live') },
      feed: this.feed.slice(0, 60),
    };
  }
}

module.exports = { CalloutSniper, extractMints, decideExit, valueLamports, clampCfg, armCheck, sessionAllows, DEFAULTS, BOUNDS };

'use strict';
// COPY DESK: copies the Solana wallets YOU add. Axiom (and GMGN, Photon...) traders are copied by their
// wallet address: Axiom publishes no username lookup, so paste the address or any profile link that
// contains it.
//
// Speed: a live WebSocket stream (engine/solana/stream.js) reports each watched wallet's transactions
// as they land; a 2 s poll of the same wallets runs as a backstop. When a wallet buys a token, the desk
// buys it with YOUR size (paper by default); when it sells part or all of its holding, the desk sells the
// same share. The sniper's take-profit, stop loss and trailing stop stay on as a backstop.
//
// Execution, live sessions, paper costs, exits and reconciliation are the callout sniper's
// (engine/solana/callouts.js), so the same rules hold (CLAUDE.md):
// - A wallet's transaction is untrusted data: only the mint and amounts are read.
// - Start from now: a wallet's trades from before you added (or resumed) it are never copied.
// - Live buys only inside a session you armed (native confirmation in main.js), within the hard cap.
// - One sell path per position; a live swap with an unknown outcome is reconciled, never re-sent.
// - An RPC error is not evidence: nothing is bought or sold, and the transaction is retried.
const { CalloutSniper, clampCfg, sessionAllows, DEFAULTS: SNIPE_DEFAULTS } = require('./callouts');
const { parseSwap, extractAddress, evaluateWallet } = require('./wallets');
const { WalletStream } = require('./stream');

const sol = (l) => Number(l) / 1e9;
const EXTRA_BOUNDS = Object.freeze({ minLeaderSol: [0.01, 50] });
const DEFAULTS = Object.freeze({
  ...SNIPE_DEFAULTS, sizeSol: 0.25, tpPct: 150, slPct: 30, partialPct: 50, trailPct: 25, maxOpen: 4, maxAgeSec: 20, pollSec: 2,
  wallets: [], minLeaderSol: 0.2,
});
const MAX_WALLETS = 15;               // one stream subscription each; the free Helius plan handles this
const DONE_KEEP = 3000;
const TX_RETRY_MS = [250, 500, 1000, 2000];
// The owner chose: copy everything that can actually be sold. Only the honeypot check stays: a buy quote,
// a sell-back quote, and a sell-back that keeps at least half the value (a 90% "tax" token is a honeypot
// in practice). Mint/freeze authority, holder concentration and price impact are not checked.
const HONEYPOT_ONLY = Object.freeze({ requireMintRevoked: false, requireFreezeRevoked: false, skipHolders: true, maxTop10ExLargestPct: 100, maxRoundTripLossPct: 50, maxImpactPct: 100 });
const cleanLabel = (s) => String(s || '').replace(/[\x00-\x1f<>]/g, '').trim().slice(0, 32);

/** Settings for the copy desk: the sniper's rules for shared keys, plus the copy-only keys. */
function copyClamp(cur, patch = {}) {
  const base = { ...DEFAULTS, ...(cur || {}) };
  const own = {}, shared = {};
  for (const [k, v] of Object.entries(patch || {})) (k in EXTRA_BOUNDS || k === 'wallets' ? own : shared)[k] = v;
  delete shared.channels;   // no Telegram channels here
  const r = clampCfg(base, shared);
  const cfg = { ...r.cfg, wallets: Array.isArray(base.wallets) ? base.wallets.slice() : [] };
  for (const k of Object.keys(cfg)) if (!(k in DEFAULTS)) delete cfg[k];   // drops channels and retired keys
  const changes = r.changes.filter((c) => c in DEFAULTS), rejected = r.rejected.slice();
  for (const [k, v] of Object.entries(own)) {
    if (EXTRA_BOUNDS[k]) {
      if (typeof v !== 'number' || !Number.isFinite(v)) { rejected.push(`${k}: not a number`); continue; }
      const [lo, hi] = EXTRA_BOUNDS[k]; const c = Math.min(hi, Math.max(lo, v));
      if (c !== cfg[k]) { cfg[k] = c; changes.push(k); }
    } else if (k === 'wallets') {
      if (!Array.isArray(v) || v.length > MAX_WALLETS) { rejected.push(`wallets: a list of up to ${MAX_WALLETS}`); continue; }
      const list = [];
      for (const w of v) {
        const got = extractAddress(w && w.address);
        if (!got.address) { rejected.push('wallets: not a Solana address'); continue; }
        if (list.some((x) => x.address === got.address)) continue;
        list.push({ address: got.address, label: cleanLabel(w.label) || `${got.address.slice(0, 4)}…${got.address.slice(-4)}`, enabled: w.enabled !== false, since: Number.isFinite(w.since) ? w.since : Date.now() });
      }
      cfg.wallets = list; changes.push('wallets');
    }
  }
  return { cfg, changes, rejected };
}

class CopyDesk extends CalloutSniper {
  constructor(opts) {
    super({ ...opts, kind: 'copy', clampFn: copyClamp });
    this.cfg = copyClamp(this.cfg, {}).cfg;   // drop settings from the retired auto-scout version
    const w = opts.store.load('copywatch', null) || {};
    this.done = new Set(Array.isArray(w.done) ? w.done.slice(-DONE_KEEP) : []);   // signatures already handled
    this.q = Promise.resolve();               // leader trades are handled one at a time, in order
    this.sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.stream = opts.stream || new WalletStream({ url: () => this.data.getConfig().rpcUrl, onSig: (a, s) => this.enqueue(a, s, 'stream'), log: this.log });
    this.watchErr = null; this.lastWatch = 0; this.latency = [];   // seconds from the leader's tx to our handling
    this.scores = new Map();
  }

  safetyCfg() { return HONEYPOT_ONLY; }

  saveWatch() { this.store.save('copywatch', { done: [...this.done].slice(-DONE_KEEP) }); }
  flush() { super.flush(); this.saveWatch(); }
  start() { super.start(); this.stream.start(); this.syncStream(); }
  stop() { this.stream.stop(); super.stop(); }
  syncStream() { this.stream.set(this.watched().map((w) => w.address)); }

  /** Your enabled wallets. */
  watched() { return this.cfg.wallets.filter((w) => w.enabled); }

  perfByLeader() {
    const out = {};
    for (const c of this.closed) {
      if (!c.leader) continue;
      const r = out[c.leader] || (out[c.leader] = { trades: 0, wins: 0, netSol: 0 });
      r.trades++; if (c.pnlSol > 0) r.wins++; r.netSol += c.pnlSol;
    }
    return out;
  }

  // ---------------------------------------------------------------- watching
  async tick() {
    try { await this.poll(); } catch (e) { this.watchErr = String(e.message || e).slice(0, 160); }
    this.syncStream();
    await super.tick();
  }

  /** Backstop for the stream: the newest signatures of every watched wallet. */
  async poll() {
    this.lastWatch = this.now();
    let err = null;
    for (const w of this.watched()) {
      let sigs;
      try { sigs = await this.data.signatures(w.address, { limit: 10 }); }
      catch (e) { err = `${w.label}: ${String(e.message).slice(0, 80)}`; continue; }     // no evidence: next tick
      for (const s of [...sigs].reverse()) {
        if (s.err || this.done.has(s.signature)) continue;
        if (s.blockTime != null && s.blockTime * 1000 < w.since - 1000) continue;        // before you added it
        await this.enqueue(w.address, s.signature, 'poll');
      }
    }
    this.watchErr = err;
  }

  enqueue(address, sig, via) {
    const run = this.q.then(() => this.handle(address, sig, via)).catch((e) => { this.watchErr = `${via}: ${String(e.message).slice(0, 100)}`; });
    this.q = run;
    return run;
  }

  async handle(address, sig, via) {
    if (this.done.has(sig)) return 'DONE';
    const w = this.cfg.wallets.find((x) => x.address === address && x.enabled);
    if (!w) return 'NOT_WATCHED';
    let tx = null;
    for (let i = 0; ; i++) {
      try { tx = await this.data.tx(sig); } catch (e) { this.watchErr = `${w.label}: ${String(e.message).slice(0, 80)}`; return 'RETRY'; }   // poll retries it
      if (tx || via !== 'stream' || i >= TX_RETRY_MS.length) break;
      await this.sleep(TX_RETRY_MS[i]);                     // the node has not served it yet
    }
    if (!tx) return 'RETRY';
    this.done.add(sig);
    if (this.done.size > DONE_KEEP + 500) this.done = new Set([...this.done].slice(-DONE_KEEP));
    this.saveWatch();
    if (Number(tx.blockTime) * 1000 < w.since - 1000) return 'HISTORY';
    const sw = parseSwap(tx, address);
    if (!sw) return 'NOT_A_SWAP';
    this.latency.unshift(Math.max(0, (this.now() - sw.t) / 1000)); this.latency.length = Math.min(this.latency.length, 50);
    return this.onLeaderTrade({ address, label: w.label }, sw);
  }

  /** A watched wallet bought or sold. Only the mint and amounts are read from it. */
  async onLeaderTrade(w, sw) {
    const src = { channel: w.label, text: `${w.label} ${sw.side === 'buy' ? 'bought' : 'sold'} ${sol(sw.lamports).toFixed(3)} SOL` };
    if (sw.side === 'sell') return this.mirrorSell(w, sw, src);
    const mint = sw.mint;
    const skip = (reason) => { this.note({ ...src, mint, stage: 'SKIPPED', reason }); return 'SKIPPED'; };
    if (sol(sw.lamports) < this.cfg.minLeaderSol) return skip(`leader bought only ${sol(sw.lamports).toFixed(3)} SOL (min ${this.cfg.minLeaderSol})`);
    if (this.positions.some((p) => p.mint === mint)) return skip('already holding this token');
    if (!this.cfg.enabled) return skip('copy desk is off');
    const ageSec = (this.now() - sw.t) / 1000;
    if (ageSec > this.cfg.maxAgeSec) return skip(`seen ${Math.round(ageSec)} s after the leader (limit ${this.cfg.maxAgeSec} s)`);
    if (this.killed()) return skip('kill switch is tripped');
    const env = this.cfg.env;
    if (env === 'live') {
      const no = sessionAllows(this.session, this.cfg, this.now());
      if (no) { if (this.session && /expired|limit|budget/.test(no)) this.disarm(no); return skip(no); }
      if (this.buying) return skip('another live buy is in progress');
      const held = this.desk.books && this.desk.books.live && this.desk.books.live.open().some((p) => p.mint === mint);
      if (held) return skip('the memecoin desk already holds this token');
    }
    this.seen.set(mint, this.now());
    const before = new Set(this.positions.map((p) => p.id));
    const r = await this.buy(env, mint, src);
    for (const p of this.positions) if (!before.has(p.id) && p.mint === mint) p.leader = w.address;
    this.save();
    return r;
  }

  /** Sell the same share of our position that the leader sold of its holding. */
  async mirrorSell(w, sw, src) {
    const mine = this.positions.filter((p) => p.leader === w.address && p.mint === sw.mint);
    if (!mine.length) return 'NOT_HELD';
    let fraction = sw.preTokens > 0n ? Number(sw.tokens) / Number(sw.preTokens) : 1;
    if (fraction >= 0.9) fraction = 1;
    if (fraction < 0.05) { this.note({ ...src, mint: sw.mint, stage: 'SKIPPED', reason: `leader sold ${(fraction * 100).toFixed(1)}% (under 5%)` }); return 'TINY'; }
    for (const p of mine) {
      if (p.status !== 'OPEN') { this.note({ ...src, mint: sw.mint, symbol: p.symbol, stage: 'SKIPPED', reason: `leader sold; our position is ${p.status} (the backstop exits still apply)` }); continue; }
      const res = await this.exit(p, { reason: fraction >= 1 ? 'LEADER_SOLD' : 'LEADER_SOLD_PART', fraction });
      this.note({ ...src, mint: sw.mint, symbol: p.symbol, stage: res.ok ? 'MIRRORED' : 'RETRY', reason: res.ok ? `sold ${(fraction * 100).toFixed(0)}% like the leader` : res.reason });
    }
    return 'MIRRORED';
  }

  // ---------------------------------------------------------------- your wallets
  setWallet({ action, address, label }, by = 'user') {
    if (by !== 'user') return { ok: false, reason: 'only a person can change copied wallets' };
    const got = extractAddress(address);
    if (!got.address) return { ok: false, reason: got.error };
    const a = got.address;
    let list = this.cfg.wallets.slice();
    if (action === 'add') {
      if (list.some((w) => w.address === a)) return { ok: false, reason: 'already in your list' };
      if (list.length >= MAX_WALLETS) return { ok: false, reason: `at most ${MAX_WALLETS} wallets` };
      list.push({ address: a, label: cleanLabel(label), enabled: true, since: this.now() });
    } else if (action === 'remove') list = list.filter((w) => w.address !== a);
    else if (action === 'toggle') list = list.map((w) => (w.address === a ? { ...w, enabled: !w.enabled, since: w.enabled ? w.since : this.now() } : w));   // resuming starts from now
    else return { ok: false, reason: 'action must be add, remove or toggle' };
    const r = this.configure({ wallets: list }, by);
    this.syncStream();
    return r;
  }

  /** Score any wallet on its recent history (before or after adding it). */
  async evaluateWallet(address, by = 'user') {
    if (by !== 'user') return { ok: false, reason: 'only a person can request a check' };
    const got = extractAddress(address);
    if (!got.address) return { ok: false, reason: got.error };
    const r = await evaluateWallet(this.data, got.address, { now: this.now() });
    if (!r) return { ok: false, reason: 'could not read the wallet right now (RPC busy or unreachable); try again' };
    this.scores.set(got.address, { ...r, at: this.now() });
    this.push();
    return { ok: true, address: got.address, result: r };
  }

  status() {
    const perf = this.perfByLeader();
    const lat = this.latency.slice().sort((a, b) => a - b);
    const wallets = this.cfg.wallets.map((w) => {
      const sc = this.scores.get(w.address);
      return { ...w, perf: perf[w.address] || null, score: sc ? { pass: sc.pass, score: sc.score, stats: sc.stats, fails: sc.fails, at: sc.at } : null };
    });
    const s = super.status();
    const lead = new Map([...this.positions, ...this.closed].map((x) => [x.id, x.leader || null]));
    s.positions = s.positions.map((p) => ({ ...p, leader: lead.get(p.id) || null }));
    s.closed = s.closed.map((c) => ({ ...c, leader: lead.get(c.id) || null }));
    return {
      ...s, wallets, watched: this.watched().map((w) => ({ address: w.address, label: w.label })),
      stream: this.stream.status(), watchErr: this.watchErr, lastWatch: this.lastWatch,
      latencySec: lat.length ? lat[Math.floor(lat.length / 2)] : null,
      limits: { maxWallets: MAX_WALLETS }, extraBounds: EXTRA_BOUNDS,
    };
  }
}

module.exports = { CopyDesk, copyClamp, DEFAULTS, EXTRA_BOUNDS, MAX_WALLETS, HONEYPOT_ONLY };

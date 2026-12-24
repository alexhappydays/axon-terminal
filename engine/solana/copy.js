'use strict';
// COPY DESK: copies Solana wallets that buy tokens early and are proven profitable.
//
// Wallets come from two places: ones you add by hand (Settings on the COPY screen), and ones the
// wallet scout (engine/solana/wallets.js) promotes after scoring them on live on-chain data. Each
// watched wallet is polled through your Solana RPC. When it buys a token, the desk buys the same token
// with YOUR size (paper by default); when it sells part or all of its holding, the desk sells the same
// fraction. The sniper's take-profit, stop-loss and trailing stop stay on as a backstop.
//
// Execution, live sessions, paper costs, exits and reconciliation are the callout sniper's
// (engine/solana/callouts.js), so the same rules hold (CLAUDE.md, callout sniper + memecoin desk):
// - A wallet's transaction is untrusted data: only the mint and amounts are read. Our size, limits and
//   settings never come from it.
// - Live buys only inside a session you armed (native confirmation in main.js), within the hard cap.
// - One sell path per position; a live swap with an unknown outcome is reconciled, never re-sent.
// - An RPC error is not evidence about a wallet or a token: the poll is retried, nothing is sold.
// - Auto-copied wallets are demoted when their copied trades lose (forward proof); manual wallets are
//   never demoted automatically, only shown.
const { CalloutSniper, clampCfg, sessionAllows, DEFAULTS: SNIPE_DEFAULTS } = require('./callouts');
const { WalletScout, parseSwap } = require('./wallets');
const { isAddress } = require('./signer');

const sol = (l) => Number(l) / 1e9;
const EXTRA_BOUNDS = Object.freeze({ maxAuto: [1, 15], minLeaderSol: [0.01, 50], rpcPerMin: [30, 600] });
const DEFAULTS = Object.freeze({
  ...SNIPE_DEFAULTS, sizeSol: 0.25, tpPct: 150, slPct: 30, partialPct: 50, trailPct: 25, maxOpen: 4, maxAgeSec: 30, pollSec: 4,
  wallets: [], autoCopy: true, maxAuto: 8, minLeaderSol: 0.2, scout: true, rpcPerMin: 120,
});
const MAX_WALLETS = 30, MAX_WATCHED = 15;
const DEMOTE = Object.freeze({ minTrades: 6, maxNetSol: 0 });
const cleanLabel = (s) => String(s || '').replace(/[\x00-\x1f<>]/g, '').trim().slice(0, 32);

/** Settings for the copy desk: the sniper's rules for shared keys, plus the copy-only keys. */
function copyClamp(cur, patch = {}) {
  const base = { ...DEFAULTS, ...(cur || {}) };
  const own = {}, shared = {};
  for (const [k, v] of Object.entries(patch || {})) (k in EXTRA_BOUNDS || k === 'wallets' || k === 'autoCopy' || k === 'scout' ? own : shared)[k] = v;
  if ('channels' in shared) delete shared.channels;   // no Telegram channels here
  const r = clampCfg(base, shared);
  const cfg = { ...r.cfg, wallets: Array.isArray(base.wallets) ? base.wallets.slice() : [] };
  delete cfg.channels;
  const changes = r.changes.filter((c) => c !== 'channels'), rejected = r.rejected.slice();
  for (const [k, v] of Object.entries(own)) {
    if (EXTRA_BOUNDS[k]) {
      if (typeof v !== 'number' || !Number.isFinite(v)) { rejected.push(`${k}: not a number`); continue; }
      const [lo, hi] = EXTRA_BOUNDS[k]; const c = Math.min(hi, Math.max(lo, v));
      if (c !== cfg[k]) { cfg[k] = c; changes.push(k); }
    } else if (k === 'autoCopy' || k === 'scout') {
      if (typeof v !== 'boolean') { rejected.push(`${k}: not true/false`); continue; }
      if (cfg[k] !== v) { cfg[k] = v; changes.push(k); }
    } else if (k === 'wallets') {
      if (!Array.isArray(v) || v.length > MAX_WALLETS) { rejected.push(`wallets: a list of up to ${MAX_WALLETS}`); continue; }
      const list = [];
      for (const w of v) {
        const a = w && typeof w.address === 'string' ? w.address.trim() : '';
        if (!isAddress(a)) { rejected.push('wallets: not a Solana address'); continue; }
        if (list.some((x) => x.address === a)) continue;
        list.push({ address: a, label: cleanLabel(w.label) || `${a.slice(0, 4)}…${a.slice(-4)}`, enabled: w.enabled !== false, added: Number.isFinite(w.added) ? w.added : Date.now() });
      }
      cfg.wallets = list; changes.push('wallets');
    }
  }
  return { cfg, changes, rejected };
}

class CopyDesk extends CalloutSniper {
  constructor(opts) {
    super({ ...opts, kind: 'copy', clampFn: copyClamp });
    this.scout = opts.scout || new WalletScout({ store: opts.store, data: this.desk.data, log: this.log, now: this.now, rpcPerMin: () => this.cfg.rpcPerMin, sleep: opts.sleep });
    const w = opts.store.load('copywatch', null) || {};
    this.cursor = new Map(Object.entries(w.cursor || {}));     // wallet -> newest signature already seen
    this.watchErr = null; this.lastWatch = 0;
  }

  saveWatch() { this.store.save('copywatch', { cursor: Object.fromEntries(this.cursor) }); }
  flush() { super.flush(); this.saveWatch(); }

  // ---------------------------------------------------------------- who is copied
  /** Paper + live results of copying each wallet. */
  perfByLeader() {
    const out = {};
    for (const c of this.closed) {
      if (!c.leader) continue;
      const r = out[c.leader] || (out[c.leader] = { trades: 0, wins: 0, netSol: 0 });
      r.trades++; if (c.pnlSol > 0) r.wins++; r.netSol += c.pnlSol;
    }
    return out;
  }
  isDemoted(addr, perf = this.perfByLeader()) { const r = perf[addr]; return !!(r && r.trades >= DEMOTE.minTrades && r.netSol <= DEMOTE.maxNetSol); }

  /** Wallets polled now: your enabled ones first, then the scout's best that are not demoted. */
  watched() {
    const perf = this.perfByLeader();
    const list = this.cfg.wallets.filter((w) => w.enabled).map((w) => ({ address: w.address, label: w.label, source: 'manual' }));
    if (this.cfg.autoCopy) {
      let n = 0;
      for (const p of this.scout.promoted()) {
        if (n >= this.cfg.maxAuto) break;
        if (list.some((x) => x.address === p.address) || this.cfg.wallets.some((x) => x.address === p.address) || this.isDemoted(p.address, perf)) continue;
        list.push({ address: p.address, label: `auto ${p.address.slice(0, 4)}…${p.address.slice(-4)}`, source: 'auto', score: p.score });
        n++;
      }
    }
    return list.slice(0, MAX_WATCHED);
  }

  // ---------------------------------------------------------------- watching
  async tick() {
    try { await this.watch(); } catch (e) { this.watchErr = String(e.message || e).slice(0, 160); }
    await super.tick();
    if (this.cfg.scout && !this.scout.busy) this.scout.cycle().catch(() => {});
  }

  async watch() {
    const list = this.watched();
    this.lastWatch = this.now();
    let err = null;
    for (const w of list) {
      let sigs;
      try { sigs = await this.data.signatures(w.address, { limit: 15, until: this.cursor.get(w.address) }); }
      catch (e) { err = `${w.label}: ${String(e.message).slice(0, 80)}`; continue; }        // no evidence: poll again next tick
      if (!sigs.length) continue;
      if (!this.cursor.has(w.address)) { this.cursor.set(w.address, sigs[0].signature); this.saveWatch(); continue; }   // start from now, never act on history
      for (const s of [...sigs].reverse()) {
        if (s.err) continue;
        let tx;
        try { tx = await this.data.tx(s.signature); } catch (e) { err = `${w.label}: ${String(e.message).slice(0, 80)}`; break; }
        if (tx === null) break;                       // node not caught up yet: retry from here next tick
        this.cursor.set(w.address, s.signature);
        const sw = parseSwap(tx, w.address);
        if (sw) await this.onLeaderTrade(w, sw);
      }
      this.saveWatch();
    }
    this.watchErr = err;
  }

  /** A watched wallet bought or sold. Only the mint and amounts are read from it. */
  async onLeaderTrade(w, sw) {
    const src = { channel: w.label, text: `${w.label} ${sw.side === 'buy' ? 'bought' : 'sold'} ${sol(sw.lamports).toFixed(3)} SOL` };
    if (sw.side === 'sell') return this.mirrorSell(w, sw, src);
    const mint = sw.mint;
    const skip = (reason) => { this.note({ ...src, mint, stage: 'SKIPPED', reason }); return 'SKIPPED'; };
    if (sol(sw.lamports) < this.cfg.minLeaderSol) return skip(`leader bought only ${sol(sw.lamports).toFixed(3)} SOL (min ${this.cfg.minLeaderSol})`);
    if (this.positions.some((p) => p.mint === mint)) return skip('already holding this token');
    if (this.seen.has(mint)) return skip('copied this token already in the last 7 days');
    const ageSec = (this.now() - sw.t) / 1000;
    if (!this.cfg.enabled) return skip('copy desk is off');
    if (ageSec > this.cfg.maxAgeSec) return skip(`seen ${Math.round(ageSec)} s after the leader (limit ${this.cfg.maxAgeSec} s)`);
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
    this.seen.set(mint, this.now());
    const before = new Set(this.positions.map((p) => p.id));
    const r = await this.buy(env, mint, src);
    for (const p of this.positions) if (!before.has(p.id) && p.mint === mint) { p.leader = w.address; p.leaderSource = w.source; }
    this.save();
    return r;
  }

  /** Sell the same fraction of our position that the leader sold of its holding. */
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
    const a = String(address || '').trim();
    if (!isAddress(a)) return { ok: false, reason: 'not a Solana wallet address' };
    let list = this.cfg.wallets.slice();
    if (action === 'add') {
      if (list.some((w) => w.address === a)) return { ok: false, reason: 'already in your list' };
      if (list.length >= MAX_WALLETS) return { ok: false, reason: `at most ${MAX_WALLETS} wallets` };
      list.push({ address: a, label: cleanLabel(label), enabled: true, added: this.now() });
    } else if (action === 'remove') list = list.filter((w) => w.address !== a);
    else if (action === 'toggle') list = list.map((w) => (w.address === a ? { ...w, enabled: !w.enabled } : w));
    else return { ok: false, reason: 'action must be add, remove or toggle' };
    return this.configure({ wallets: list }, by);
  }

  /** Score any wallet on demand (your candidates before you add them). */
  async evaluateWallet(address, by = 'user') {
    if (by !== 'user') return { ok: false, reason: 'only a person can request an evaluation' };
    const a = String(address || '').trim();
    if (!isAddress(a)) return { ok: false, reason: 'not a Solana wallet address' };
    const r = await this.scout.evaluate(a);
    if (!r) return { ok: false, reason: 'could not read the wallet right now (RPC busy or unreachable); try again' };
    const rec = this.scout.wallets[a] || (this.scout.wallets[a] = { hits: 0, seen: [] });
    rec.manualResult = r; rec.manualAt = this.now(); this.scout.save();
    this.push();
    return { ok: true, result: r };
  }

  status() {
    const perf = this.perfByLeader();
    const promoted = this.scout.promoted();
    const watched = this.watched().map((w) => ({ ...w, perf: perf[w.address] || null }));
    const wallets = this.cfg.wallets.map((w) => {
      const rec = this.scout.wallets[w.address];
      const r = rec && (rec.manualResult || rec.result);
      return { ...w, perf: perf[w.address] || null, score: r ? { pass: r.pass, score: r.score, stats: r.stats, fails: r.fails, at: rec.manualAt || rec.scoredAt } : null, demotedLike: this.isDemoted(w.address, perf) };
    });
    const leaders = promoted.slice(0, 30).map((p) => ({ ...p, perf: perf[p.address] || null, demoted: this.isDemoted(p.address, perf), watching: watched.some((w) => w.address === p.address) }));
    const s = super.status();
    const lead = new Map([...this.positions, ...this.closed].map((x) => [x.id, x.leader || null]));
    s.positions = s.positions.map((p) => ({ ...p, leader: lead.get(p.id) || null }));
    s.closed = s.closed.map((c) => ({ ...c, leader: lead.get(c.id) || null }));
    return { ...s, watched, wallets, leaders, scout: this.scout.status(), watchErr: this.watchErr, lastWatch: this.lastWatch, limits: { maxWallets: MAX_WALLETS, maxWatched: MAX_WATCHED, demote: DEMOTE }, extraBounds: EXTRA_BOUNDS };
  }
}

module.exports = { CopyDesk, copyClamp, DEFAULTS, EXTRA_BOUNDS, DEMOTE, MAX_WATCHED };

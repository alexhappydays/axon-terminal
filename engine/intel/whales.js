// Hyperliquid top-wallet tracker (ported from the baseline extras.js runWhales/diffWhale).
// - Wallet list: Hyperliquid's public leaderboard (stats-data), refreshed daily, filtered to large,
//   all-time-profitable accounts ranked by 30-day PnL; plus user-supplied addresses.
// - Positions: `clearinghouseState` per wallet through http.js (weight 2). Each poll is diffed against the
//   previous snapshot: open / add / reduce / flip / close. Event time is Hyperliquid's snapshot `time`,
//   and every event carries the observation window (previous snapshot → this snapshot).
// - Aggregates: long/short notional per coin across tracked wallets, with coverage (wallets ok / total).
// - Liquidation levels: only Hyperliquid-reported `liquidationPx` of real positions (no estimates).
const path = require('path');
const { EventEmitter } = require('events');
const http = require('../net/http');
const clock = require('../net/clock');
const { Poller, loadJson, saveJson, defaultLog, makeIntel } = require('./sources');

const LEADERBOARD = 'https://stats-data.hyperliquid.xyz/Mainnet/leaderboard';
const ADDR = /^0x[0-9a-f]{40}$/;
const shortAddr = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const fmtM = (usd) => (usd >= 1e6 ? `$${(usd / 1e6).toFixed(1)}M` : `$${Math.round(usd / 1e3)}K`);
const fmtPx = (p) => (p >= 1000 ? p.toLocaleString('en-US', { maximumFractionDigits: 0 }) : p >= 1 ? p.toFixed(3) : p.toPrecision(4));
const hhmmss = (t) => new Date(t).toISOString().slice(11, 19);

// Leaderboard rows → ranked wallet list (pure).
function pickLeaders(rows, { topN = 12, minAccountUsd = 2e6 } = {}) {
  if (!Array.isArray(rows)) throw new Error('leaderboard: leaderboardRows missing');
  const perf = (r, w) => Number(((r.windowPerformances || []).find((x) => x[0] === w) || [])[1]?.pnl) || 0;
  const seen = new Set();
  return rows
    .filter((r) => { const a = String(r && r.ethAddress || '').toLowerCase(); if (seen.has(a)) return false; seen.add(a); return true; }) // one entry per wallet
    .map((r) => ({ addr: String(r.ethAddress || '').toLowerCase(), av: +r.accountValue || 0, month: perf(r, 'month'), all: perf(r, 'allTime'),
      name: r.displayName ? String(r.displayName).replace(/[^\w .-]/g, '').slice(0, 24) : '' }))
    .filter((r) => ADDR.test(r.addr) && r.av > minAccountUsd && r.all > 0)
    .sort((a, b) => b.month - a.month)
    .slice(0, topN)
    .map((r, i) => ({ ...r, rank: i + 1 }));
}

// clearinghouseState → { coin: { szi, usd, entry, lev, levType, liq, upnl } } (pure).
function positionsOf(cs) {
  const pos = {};
  for (const ap of (cs && cs.assetPositions) || []) {
    const p = ap && ap.position;
    if (!p || !p.coin) continue;
    const szi = +p.szi;
    if (!szi) continue;
    pos[p.coin] = { szi, usd: Math.abs(+p.positionValue) || 0, entry: +p.entryPx || null, lev: p.leverage ? +p.leverage.value || null : null,
      levType: p.leverage ? p.leverage.type : null, liq: p.liquidationPx != null && +p.liquidationPx > 0 ? +p.liquidationPx : null, upnl: +p.unrealizedPnl || 0 };
  }
  return pos;
}

// USD per unit of size from a position (Hyperliquid positionValue / |szi|), or null.
const unitPx = (p) => (p && p.szi && p.usd > 0 ? p.usd / Math.abs(p.szi) : null);

/**
 * Diffs two position maps into move events (pure). A move qualifies on a ±25% size change (baseline rule)
 * when the position was at least `moveMinUsd` before OR after the move, so cutting $18M to $180K or flipping
 * an $18M long into a small short is reported. Each event carries:
 *   prevUsd  position notional at the previous snapshot (0 for an open)
 *   posUsd   position notional now (0 for a close)
 *   usd      notional that changed hands = |Δsize| × current mark (for a flip: the old and the new side together)
 */
function diffPositions(prev, pos, { moveMinUsd = 250000 } = {}) {
  const out = [];
  for (const coin of new Set([...Object.keys(prev), ...Object.keys(pos)])) {
    const a = prev[coin], b = pos[coin];
    const prevUsd = a ? a.usd : 0, posUsd = b ? b.usd : 0;
    if (Math.max(prevUsd, posUsd) < moveMinUsd) continue;
    let kind = null;
    if (!a && b) kind = 'open';
    else if (a && !b) kind = 'close';
    else if (Math.sign(a.szi) !== Math.sign(b.szi)) kind = 'flip';
    else if (Math.abs(b.szi) > Math.abs(a.szi) * 1.25) kind = 'add';
    else if (Math.abs(b.szi) < Math.abs(a.szi) * 0.75) kind = 'reduce';
    if (!kind) continue;
    const cur = b || a;
    const px = unitPx(b) || unitPx(a);
    const dSz = Math.abs((b ? b.szi : 0) - (a ? a.szi : 0));
    const usd = px ? dSz * px : Math.abs(posUsd - prevUsd);
    out.push({ coin, kind, side: cur.szi > 0 ? 'long' : 'short', prevSide: a ? (a.szi > 0 ? 'long' : 'short') : null, usd, prevUsd, posUsd,
      prevSzi: a ? a.szi : 0, szi: b ? b.szi : 0, entry: cur.entry, lev: cur.lev, levType: cur.levType, liq: b ? b.liq : null });
  }
  return out;
}

class Whales extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir
   * @param {(level,msg)=>void} o.log
   * @param {()=>string|string[]} [o.getCustomAddrs]  user-supplied wallets (settings.whaleAddrs)
   */
  constructor({ dir, log = defaultLog, getCustomAddrs, pollMs = 240e3, topN = 12, minAccountUsd = 2e6, moveMinUsd = 250e3, alertMinUsd = 5e6,
    liqMinUsd = 5e5, leaderboardMaxAgeMs = 24 * 3600e3, spacingMs = 250 } = {}) {
    super();
    Object.assign(this, { dir, log, getCustomAddrs, pollMs, topN, minAccountUsd, moveMinUsd, alertMinUsd, liqMinUsd, leaderboardMaxAgeMs, spacingMs });
    this.file = dir ? path.join(dir, 'cache', 'whales.json') : null;
    const c = this.file ? loadJson(this.file, {}, log) : {};
    this.leaders = c.leaders || { list: [], updated: 0 };
    this.state = c.state || {};      // addr → { t, pos }
    this.events = Array.isArray(c.events) ? c.events : [];
    this.snap = c.snap || null;      // last aggregate view
    // The view is published from onSuccess (after the poller records the run) so its `stale` flag is current.
    this.poller = new Poller({ id: 'hl-whales', name: 'Hyperliquid top wallets', everyMs: pollMs, firstDelayMs: 3000, staleMs: pollMs * 3, log,
      run: () => this.runOnce(), onSuccess: () => this.emit('whales', this.view()), onFailure: () => { if (this.snap) this.emit('whales', this.view()); } });
    this.lbStatus = { lastOkAt: c.leaders ? c.leaders.updated : 0, lastError: null };
  }

  start() { this.poller.start(); }
  stop() { this.poller.stop(); this._persist(); }

  async refreshLeaderboard() {
    const r = await http.request({ url: LEADERBOARD, timeoutMs: 90000, retries: 2 });
    const list = pickLeaders(r.data && r.data.leaderboardRows, { topN: this.topN, minAccountUsd: this.minAccountUsd });
    if (!list.length) throw new Error('leaderboard returned no qualifying wallets');
    this.leaders = { list, updated: Date.now(), rows: Array.isArray(r.data.leaderboardRows) ? r.data.leaderboardRows.length : null };
    this.lbStatus = { lastOkAt: Date.now(), lastError: null };
    return list;
  }

  _custom() {
    let v = this.getCustomAddrs ? this.getCustomAddrs() : [];
    if (typeof v === 'string') v = v.split(/[\s,]+/);
    return (v || []).map((a) => String(a).trim().toLowerCase()).filter((a) => ADDR.test(a)).slice(0, 10)
      .map((addr) => ({ addr, av: null, month: null, all: null, name: 'custom', rank: null, custom: true }));
  }

  async runOnce() {
    if (!this.leaders.list.length || Date.now() - this.leaders.updated > this.leaderboardMaxAgeMs) {
      try { await this.refreshLeaderboard(); } catch (e) {
        this.lbStatus.lastError = e.message;
        if (!this.leaders.list.length) throw new Error(`leaderboard unavailable: ${e.message}`);
        this.log('warn', `Hyperliquid leaderboard refresh failed, using list from ${new Date(this.leaders.updated).toISOString()}: ${e.message}`);
      }
    }
    const custom = this._custom().filter((c) => !this.leaders.list.some((w) => w.addr === c.addr));
    const list = [...this.leaders.list, ...custom];
    const agg = {}, liq = {}, wallets = [], failed = [], moves = [];
    let newestT = 0;
    for (const w of list) {
      try {
        const cs = await http.hlInfo({ type: 'clearinghouseState', user: w.addr });
        if (!cs || !Array.isArray(cs.assetPositions)) throw new Error('unexpected clearinghouseState body');
        // Hyperliquid stamps every clearinghouseState with `time`; the corrected local clock is only a fallback.
        const t = Number.isFinite(cs.time) ? cs.time : clock.serverNow();
        newestT = Math.max(newestT, t);
        const pos = positionsOf(cs);
        const prev = this.state[w.addr];
        // Re-baseline instead of diffing across a long gap (e.g. app was closed): the window would be meaningless.
        if (prev && t - prev.t <= this.pollMs * 3) {
          for (const d of diffPositions(prev.pos, pos, { moveMinUsd: this.moveMinUsd })) moves.push({ ...d, addr: w.addr, wallet: w, t, prevT: prev.t });
        }
        this.state[w.addr] = { t, pos };
        for (const [coin, p] of Object.entries(pos)) {
          const a = agg[coin] || (agg[coin] = { coin, long: 0, short: 0, n: 0 });
          if (p.szi > 0) a.long += p.usd; else a.short += p.usd;
          a.n++;
          if (p.liq && p.usd >= this.liqMinUsd) (liq[coin] || (liq[coin] = [])).push({ px: p.liq, usd: p.usd, side: p.szi > 0 ? 'long' : 'short', addr: w.addr, lev: p.lev, levType: p.levType, t });
        }
        wallets.push({ addr: w.addr, name: w.name, rank: w.rank, custom: !!w.custom, av: +(cs.marginSummary && cs.marginSummary.accountValue) || null, month: w.month, t,
          positions: Object.entries(pos).sort((a, b) => b[1].usd - a[1].usd).slice(0, 6).map(([coin, p]) => ({ coin, side: p.szi > 0 ? 'long' : 'short', usd: p.usd, entry: p.entry, lev: p.lev, liq: p.liq })) });
      } catch (e) { failed.push({ addr: w.addr, error: String(e.message || e).slice(0, 160) }); }
      if (this.spacingMs) await new Promise((r) => setTimeout(r, this.spacingMs));
    }
    const tracked = new Set(list.map((w) => w.addr));
    for (const a of Object.keys(this.state)) if (!tracked.has(a)) delete this.state[a]; // wallet left the list
    if (!wallets.length) throw new Error(`all ${list.length} wallet requests failed (${failed[0] ? failed[0].error : 'no wallets'})`);
    if (failed.length) this.log('warn', `Whales: ${failed.length}/${list.length} wallet(s) failed this round; aggregates cover ${wallets.length}`);
    for (const a of Object.values(agg)) { a.net = a.long - a.short; a.bias = a.long + a.short > 0 ? (a.long - a.short) / (a.long + a.short) : null; }
    for (const arr of Object.values(liq)) arr.sort((a, b) => a.px - b.px);
    moves.sort((a, b) => b.usd - a.usd);
    const fresh = moves.map((m) => this._event(m));
    this.events = [...fresh, ...this.events].slice(0, 200);
    this.snap = { wallets, agg, liq, t: newestT || Date.now(), coverage: { ok: wallets.length, total: list.length, failed }, leaderboardAt: this.leaders.updated };
    this._persist();
    if (fresh.length) { this.emit('moves', fresh); this.emit('intel', fresh.map((e) => toIntel(e, this.alertMinUsd))); }
    // 'whales' (the view) is emitted by the poller's onSuccess once this run is recorded.
    return `${wallets.length}/${list.length} wallets, ${fresh.length} move(s)`;
  }

  _event(m) {
    return { id: `whale:${m.addr}:${m.coin}:${m.t}`, t: m.t, prevT: m.prevT, addr: m.addr, rank: m.wallet.rank, name: m.wallet.name, custom: !!m.wallet.custom,
      coin: m.coin, kind: m.kind, side: m.side, prevSide: m.prevSide, usd: m.usd, prevUsd: m.prevUsd, posUsd: m.posUsd, prevSzi: m.prevSzi, szi: m.szi, entry: m.entry, lev: m.lev, levType: m.levType, liq: m.liq };
  }

  _persist() {
    if (!this.file) return;
    saveJson(this.file, { leaders: { list: this.leaders.list, updated: this.leaders.updated }, state: this.state, events: this.events.slice(0, 200), snap: this.snap }, this.log);
  }

  /** { wallets, events, agg: [sorted by notional], liq: {coin: [levels]}, coverage, t, leaderboardAt, stale, src } */
  view({ universe } = {}) {
    const s = this.snap;
    if (!s) return { wallets: [], events: this.events.slice(0, 50), agg: [], liq: {}, coverage: null, t: null, stale: true, src: 'Hyperliquid clearinghouseState' };
    const set = universe ? new Set(universe) : null;
    return {
      wallets: s.wallets, events: this.events.slice(0, 50), liq: s.liq, coverage: s.coverage, t: s.t, leaderboardAt: s.leaderboardAt,
      agg: Object.values(s.agg).filter((a) => !set || set.has(a.coin)).sort((a, b) => b.long + b.short - a.long - a.short).slice(0, 30),
      stale: this.poller.status().state !== 'live', src: 'Hyperliquid clearinghouseState',
      liqNote: 'Hyperliquid-reported liquidationPx of tracked positions ≥ $' + Math.round(this.liqMinUsd / 1e3) + 'K; cross-margin levels move with the whole account.',
    };
  }

  /** Long/short bias in [-1, 1] for a coin, or null when tracked notional is below $1M. */
  bias(coin) {
    const a = this.snap && this.snap.agg[coin];
    if (!a || a.long + a.short < 1e6) return null;
    return { value: (a.long - a.short) / (a.long + a.short), long: a.long, short: a.short, wallets: a.n, t: this.snap.t, coverage: this.snap.coverage.ok + '/' + this.snap.coverage.total };
  }

  status() {
    return { ...this.poller.status(), leaderboard: { updatedAt: this.leaders.updated || null, wallets: this.leaders.list.length, lastError: this.lbStatus.lastError },
      coverage: this.snap ? this.snap.coverage : null };
  }
}

// Title wording states both the size of the change and the resulting position, e.g.
// "reduced LONG BTC by $17.8M to $180K", "flipped LONG $18.0M → SHORT $90K".
function moveText(e) {
  const S = e.side.toUpperCase(), P = (e.prevSide || e.side).toUpperCase();
  const prevUsd = e.prevUsd ?? null, posUsd = e.posUsd ?? null;
  switch (e.kind) {
    case 'open': return `opened ${S} ${e.coin} ${fmtM(e.usd)}`;
    case 'close': return `closed ${S} ${e.coin} ${fmtM(prevUsd ?? e.usd)}`;
    case 'add': return `added ${fmtM(e.usd)} to ${S} ${e.coin}${posUsd != null ? ` (now ${fmtM(posUsd)})` : ''}`;
    case 'reduce': return `reduced ${S} ${e.coin} by ${fmtM(e.usd)}${posUsd != null ? ` to ${fmtM(posUsd)}` : ''}`;
    case 'flip': return prevUsd != null && posUsd != null ? `flipped ${e.coin} ${P} ${fmtM(prevUsd)} → ${S} ${fmtM(posUsd)}` : `flipped to ${S} ${e.coin}`;
    default: return `${e.kind} ${S} ${e.coin} ${fmtM(e.usd)}`;
  }
}
function toIntel(e, alertMinUsd = 5e6) {
  const who = e.custom ? `Watched wallet ${shortAddr(e.addr)}` : `Top wallet ${shortAddr(e.addr)}${e.name ? ` (${e.name})` : ''}${e.rank ? ` #${e.rank} by 30d PnL` : ''}`;
  const lev = e.lev && e.kind !== 'close' ? `, ${e.lev}x ${e.levType || ''}`.trimEnd() : '';
  const title = `${who} ${moveText(e)}${e.entry && e.kind !== 'close' ? ` @ ${fmtPx(e.entry)}` : ''}${lev}`;
  const body = `Size ${e.prevSzi} → ${e.szi}; notional changed ${fmtM(e.usd)}. Change observed between Hyperliquid snapshots at ${hhmmss(e.prevT)} and ${hhmmss(e.t)} UTC.`
    + (e.liq ? ` Hyperliquid-reported liquidation price ${fmtPx(e.liq)}.` : '');
  // Severity follows the notional that changed hands (an $18M de-risking is as material as an $18M open).
  const severity = e.usd >= alertMinUsd ? 'high' : e.usd >= 1e6 ? 'notable' : 'info';
  return makeIntel({ id: e.id, t: e.t, kind: 'whale', title, body, assets: [e.coin], severity, source: 'Hyperliquid clearinghouseState', observed: true, agent: 'A05',
    link: `https://app.hyperliquid.xyz/explorer/address/${e.addr}`,
    meta: { move: e.kind, side: e.side, prevSide: e.prevSide ?? null, usd: e.usd, prevUsd: e.prevUsd ?? null, posUsd: e.posUsd ?? null, window: [e.prevT, e.t] } });
}

module.exports = { Whales, pickLeaders, positionsOf, diffPositions, toIntel, LEADERBOARD };

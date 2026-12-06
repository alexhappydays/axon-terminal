'use strict';
// LIQ (Task 01): resting-liquidity heatmap from real order-book snapshots plus executed trades.
//
// What it is, and is not:
// - Each column is one order-book snapshot as the venue published it (time = the venue's book time),
//   with resting quote notional per price level. Nothing is interpolated between snapshots and a
//   missing snapshot stays missing: a pause longer than 3 expected intervals is recorded as a gap.
// - Trades are real executions from the venue's trade feed, assigned to the snapshot interval that
//   contains their time, split by aggressor side as the venue reports it.
// - L2 data cannot identify who placed an order, and it cannot tell a cancel from a fill. "Wall
//   candidates" are large levels that persisted; they are hypotheses, not findings of intent, and
//   "removed" liquidity is reported next to the executed volume at that price, never as cancels.
// - A snapshot taken while the venue's feed was down is kept but marked stale and left out of every
//   statistic.
const DEFAULTS = { maxCols: 1800, bandsBps: [10, 25, 50, 100], wallMult: 4, wallMinCols: 5, expectedMs: 2000 };

const median = (a) => {
  if (!a.length) return null;
  const s = a.slice().sort((x, y) => x - y), m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const finitePos = (x) => Number.isFinite(x) && x > 0;

/** Book [[px, qty]...] → Map(px → quote notional), ignoring malformed levels. */
function levelsToNotional(side) {
  const m = new Map();
  for (const l of side || []) {
    const px = Number(l && l[0]), q = Number(l && l[1]);
    if (!finitePos(px) || !finitePos(q)) continue;
    m.set(px, (m.get(px) || 0) + px * q);
  }
  return m;
}

/** Depth within ±bps of mid on each side and the imbalance (bid - ask) / (bid + ask); null when empty. */
function bandDepth(bids, asks, mid, bps) {
  const lo = mid * (1 - bps / 1e4), hi = mid * (1 + bps / 1e4);
  let b = 0, a = 0;
  for (const [px, n] of bids) if (px >= lo) b += n;
  for (const [px, n] of asks) if (px <= hi) a += n;
  return { bps, bidUsd: b, askUsd: a, imbalance: b + a > 0 ? (b - a) / (b + a) : null };
}

class DepthHeatmap {
  /** opts: { key, maxCols, bandsBps, wallMult, wallMinCols, expectedMs } */
  constructor(opts = {}) {
    this.o = { ...DEFAULTS, ...opts };
    this.key = opts.key || null;
    this.cols = [];               // oldest first
    this.pendingTrades = [];      // trades newer than the last snapshot, waiting for the next one
    this.seq = 0;
    this.stats = { books: 0, rejected: 0, stale: 0, gaps: 0, trades: 0, lateTrades: 0, crossed: 0 };
  }

  /**
   * Adds one snapshot { t, bids:[[px,qty]], asks:[[px,qty]], src, stale }.
   * Returns the stored column, or null when the snapshot is refused (older than the last one, no
   * usable levels, or a crossed book: best bid >= best ask).
   */
  addBook(b) {
    const t = Number(b && b.t);
    const last = this.cols[this.cols.length - 1];
    if (!Number.isFinite(t) || (last && t <= last.t)) { this.stats.rejected++; return null; }
    const bids = levelsToNotional(b.bids), asks = levelsToNotional(b.asks);
    if (!bids.size || !asks.size) { this.stats.rejected++; return null; }
    const bid = Math.max(...bids.keys()), ask = Math.min(...asks.keys());
    if (bid >= ask) { this.stats.crossed++; this.stats.rejected++; return null; }
    const mid = (bid + ask) / 2;
    const gap = !!(last && t - last.t > 3 * this.o.expectedMs);
    if (gap) this.stats.gaps++;
    const stale = !!b.stale;
    if (stale) this.stats.stale++;
    // Trades up to this snapshot's time belong to it; later ones wait.
    const mine = [], later = [];
    for (const tr of this.pendingTrades) (tr.t <= t ? mine : later).push(tr);
    this.pendingTrades = later;
    const exec = new Map();
    for (const tr of mine) {
      const e = exec.get(tr.p) || [0, 0, 0];   // buy-aggressor, sell-aggressor, side unknown
      e[tr.side === 'buy' ? 0 : tr.side === 'sell' ? 1 : 2] += tr.p * tr.q;
      exec.set(tr.p, e);
    }
    const prev = this._lastLive();
    const col = {
      seq: ++this.seq, t, src: b.src || null, stale, gap, mid, bid, ask, spreadBps: ((ask - bid) / mid) * 1e4,
      bids, asks, exec,
      bands: this.o.bandsBps.map((bps) => bandDepth(bids, asks, mid, bps)),
      flow: prev && !gap ? this._flow(prev, { bids, asks }, exec) : null,
    };
    this.cols.push(col);
    if (this.cols.length > this.o.maxCols) this.cols.splice(0, this.cols.length - this.o.maxCols);
    this.stats.books++;
    return col;
  }

  /** Adds an executed trade { t, p, q, side:'buy'|'sell'|null }. Unknown side is kept as unknown. */
  addTrade(tr) {
    const t = Number(tr && tr.t), p = Number(tr && tr.p), q = Number(tr && tr.q);
    if (!Number.isFinite(t) || !finitePos(p) || !finitePos(q)) return false;
    const last = this.cols[this.cols.length - 1];
    if (last && t <= last.t) { this.stats.lateTrades++; return false; }   // its interval is already closed
    this.pendingTrades.push({ t, p, q, side: tr.side === 'buy' || tr.side === 'sell' ? tr.side : null });
    if (this.pendingTrades.length > 50000) this.pendingTrades.splice(0, this.pendingTrades.length - 50000);
    this.stats.trades++;
    return true;
  }

  _lastLive() {
    for (let i = this.cols.length - 1; i >= 0; i--) if (!this.cols[i].stale) return this.cols[i];
    return null;
  }

  // Resting notional added and removed between two snapshots, per side. Removal can be a cancel or a
  // fill: the executed notional in the same interval is reported beside it, not subtracted from it.
  _flow(prev, cur, exec) {
    const side = (a, b) => {
      let add = 0, rem = 0;
      const keys = new Set([...a.keys(), ...b.keys()]);
      for (const k of keys) { const d = (b.get(k) || 0) - (a.get(k) || 0); if (d > 0) add += d; else rem -= d; }
      return { addedUsd: add, removedUsd: rem };
    };
    let execUsd = 0;
    for (const [, e] of exec) execUsd += e[0] + e[1] + e[2];
    return { bid: side(prev.bids, cur.bids), ask: side(prev.asks, cur.asks), executedUsd: execUsd };
  }

  /**
   * Large resting levels in the latest live snapshot: notional >= wallMult x the median level on that
   * side, present at >= half that size in each of the last wallMinCols live snapshots without a gap.
   * Each carries how long it has persisted. These are candidates, not evidence of intent.
   */
  wallCandidates() {
    const live = this.cols.filter((c) => !c.stale);
    const cur = live[live.length - 1];
    if (!cur) return [];
    const out = [];
    for (const sideName of ['bids', 'asks']) {
      const m = median([...cur[sideName].values()]);
      if (!m) continue;
      for (const [px, n] of cur[sideName]) {
        if (n < this.o.wallMult * m) continue;
        let k = 0, since = cur.t;
        for (let i = live.length - 1; i >= 0; i--) {
          const c = live[i];
          if ((c[sideName].get(px) || 0) < n / 2) break;
          k++; since = c.t;
          if (c.gap) break;
        }
        if (k >= this.o.wallMinCols) out.push({ side: sideName === 'bids' ? 'bid' : 'ask', px, usd: n, timesMedian: n / m, snapshots: k, persistedMs: cur.t - since, distBps: ((px - cur.mid) / cur.mid) * 1e4 });
      }
    }
    return out.sort((a, b) => b.usd - a.usd);
  }

  /** Latest live snapshot summary for agents and the side panel. */
  snapshot() {
    const live = this.cols.filter((c) => !c.stale);
    const c = live[live.length - 1];
    if (!c) return { key: this.key, available: false, reason: this.cols.length ? 'every recent snapshot is stale' : 'no order-book snapshot yet', stats: { ...this.stats } };
    return {
      key: this.key, available: true, t: c.t, src: c.src, mid: c.mid, bid: c.bid, ask: c.ask, spreadBps: c.spreadBps,
      bands: c.bands, walls: this.wallCandidates(), flow: c.flow, columns: this.cols.length,
      from: this.cols[0].t, stats: { ...this.stats },
    };
  }

  /** Columns after `sinceSeq`, compact for IPC: levels as [px, bidUsd, askUsd], trades as [px, buyUsd, sellUsd, unknownSideUsd]. */
  columns(sinceSeq = 0, limit = 900) {
    const out = [];
    for (const c of this.cols) {
      if (c.seq <= sinceSeq) continue;
      const lv = new Map();
      for (const [px, n] of c.bids) lv.set(px, [px, n, 0]);
      for (const [px, n] of c.asks) { const r = lv.get(px) || [px, 0, 0]; r[2] = n; lv.set(px, r); }
      out.push({ seq: c.seq, t: c.t, mid: c.mid, bid: c.bid, ask: c.ask, stale: c.stale, gap: c.gap, src: c.src,
        levels: [...lv.values()].sort((a, b) => a[0] - b[0]), trades: [...c.exec].map(([px, e]) => [px, e[0], e[1], e[2]]) });
    }
    return out.slice(-limit);
  }
}

module.exports = { DepthHeatmap, bandDepth, levelsToNotional, median };

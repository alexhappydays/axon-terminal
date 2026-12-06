'use strict';
// FLOW (Task 03): footprint candles, delta, CVD, volume profile, value area and the tape, built only
// from real executions with the aggressor side the venue reports.
//
// Conventions (shown in the UI):
// - "Buy" volume = trades where the buyer was the aggressor (lifted the offer); "sell" = the seller was
//   the aggressor (hit the bid). A trade whose side the venue did not report is counted as UNKNOWN,
//   never guessed, and is excluded from delta.
// - delta = buy - sell volume (base units). CVD = running sum of delta that resets at 00:00 UTC each
//   day; a candle that follows a gap in the trade feed is flagged and CVD is marked "after gap".
// - Open/close follow trade time, then arrival order inside one millisecond (not the trade id).
// - POC = price level with the most volume (ties: the lower price). Value area = levels around the POC
//   holding `valueAreaPct` of the volume, grown one level at a time toward the larger neighbour.
// - Diagonal imbalance at price p: buy volume at p vs sell volume one level below (p - step). It counts
//   when the ratio >= `imbalanceRatio` and the larger side >= `minImbalanceVol`. If the smaller side is
//   zero the ratio is undefined; the level is reported as "one-sided", not as an infinite ratio.
// - Absorption / exhaustion marks are hypotheses from flow and price response, not proven hidden orders.
const DAY = 86400e3;
const DEFAULTS = { valueAreaPct: 0.7, imbalanceRatio: 3, minImbalanceVol: 0, largeUsd: 100000, keepCandles: 500, gapMs: 120000 };

const roundTo = (x, step) => Math.round(Math.round(x / step) * step * 1e10) / 1e10;

class Footprint {
  /** opts: { tfMs, step (price bucket), valueAreaPct, imbalanceRatio, minImbalanceVol, largeUsd, keepCandles, gapMs } */
  constructor(opts = {}) {
    if (!(opts.tfMs > 0) || !(opts.step > 0)) throw new Error('footprint needs tfMs > 0 and step > 0');
    this.o = { ...DEFAULTS, ...opts };
    this.candles = new Map();   // bucket start -> candle
    this.seen = new Set();      // trade ids already counted (deduplication across feeds/replays)
    this.seenOrder = [];
    this.arrival = 0;
    this.lastTradeT = null;
    this.large = [];
    this.stats = { trades: 0, duplicates: 0, rejected: 0, unknownSide: 0, outOfOrder: 0, gaps: 0 };
  }

  /** Adds one trade { t, p, q, side:'buy'|'sell'|null, id }. Returns false if refused or a duplicate. */
  add(tr) {
    const t = Number(tr && tr.t), p = Number(tr && tr.p), q = Number(tr && tr.q);
    if (!Number.isFinite(t) || !(p > 0) || !(q > 0)) { this.stats.rejected++; return false; }
    const id = tr.id != null ? String(tr.id) : null;
    if (id) {
      if (this.seen.has(id)) { this.stats.duplicates++; return false; }
      this.seen.add(id); this.seenOrder.push(id);
      if (this.seenOrder.length > 200000) this.seen.delete(this.seenOrder.shift());
    }
    const side = tr.side === 'buy' || tr.side === 'sell' ? tr.side : null;
    if (!side) this.stats.unknownSide++;
    if (this.lastTradeT != null && t < this.lastTradeT) this.stats.outOfOrder++;
    const gapBefore = this.lastTradeT != null && t - this.lastTradeT > this.o.gapMs;
    if (gapBefore) this.stats.gaps++;
    this.lastTradeT = this.lastTradeT == null ? t : Math.max(this.lastTradeT, t);
    const b = Math.floor(t / this.o.tfMs) * this.o.tfMs;
    let c = this.candles.get(b);
    if (!c) { c = { t: b, trades: [], gapBefore: false }; this.candles.set(b, c); }
    if (gapBefore) c.gapBefore = true;
    c.trades.push({ t, p, q, side, a: this.arrival++ });
    if (p * q >= this.o.largeUsd) { this.large.push({ t, p, q, side, usd: p * q, id }); if (this.large.length > 500) this.large.shift(); }
    this.stats.trades++;
    if (this.candles.size > this.o.keepCandles) {
      const keys = [...this.candles.keys()].sort((x, y) => x - y);
      for (const k of keys.slice(0, this.candles.size - this.o.keepCandles)) this.candles.delete(k);
    }
    return true;
  }

  /** One finished computation for a candle bucket. */
  _candle(c) {
    const step = this.o.step;
    const tr = c.trades.slice().sort((x, y) => x.t - y.t || x.a - y.a);
    const levels = new Map();
    let buy = 0, sell = 0, unk = 0, pv = 0, vol = 0, hi = -Infinity, lo = Infinity;
    for (const x of tr) {
      const px = roundTo(x.p, step);
      const L = levels.get(px) || { px, buy: 0, sell: 0, unknown: 0, n: 0 };
      if (x.side === 'buy') { L.buy += x.q; buy += x.q; } else if (x.side === 'sell') { L.sell += x.q; sell += x.q; } else { L.unknown += x.q; unk += x.q; }
      L.n++;
      levels.set(px, L);
      pv += x.p * x.q; vol += x.q;
      if (x.p > hi) hi = x.p;
      if (x.p < lo) lo = x.p;
    }
    const lv = [...levels.values()].sort((a, b) => a.px - b.px);
    for (const L of lv) { L.total = L.buy + L.sell + L.unknown; L.delta = L.buy - L.sell; }
    const { poc, vah, val } = valueArea(lv, this.o.valueAreaPct);
    const imb = diagonalImbalances(lv, step, this.o.imbalanceRatio, this.o.minImbalanceVol);
    const o = tr[0].p, cl = tr[tr.length - 1].p;
    const delta = buy - sell;
    const range = hi - lo;
    // Hypotheses only: heavy one-sided aggression that did not move price (absorption), or a new
    // extreme printed on falling participation (exhaustion) are research flags, not findings.
    const flags = [];
    if (vol > 0 && Math.abs(delta) >= 0.3 * (buy + sell) && range > 0 && Math.sign(cl - o) !== Math.sign(delta) && Math.abs(cl - o) <= 0.25 * range) flags.push(delta > 0 ? 'absorption-candidate (buyers absorbed)' : 'absorption-candidate (sellers absorbed)');
    return {
      t: c.t, o, h: hi, l: lo, c: cl, volume: vol, buy, sell, unknown: unk, delta, trades: tr.length,
      vwap: vol > 0 ? pv / vol : null, quoteUsd: pv, poc, vah, val, levels: lv, imbalances: imb, gapBefore: c.gapBefore, flags,
    };
  }

  /** Footprint candles from `from` (ms) to now, oldest first, with CVD (UTC-day reset). */
  series(from = 0) {
    const keys = [...this.candles.keys()].filter((k) => k >= from).sort((a, b) => a - b);
    const out = [];
    let cvd = 0, day = null, afterGap = false;
    // CVD is accumulated over every stored candle of the day, also those before `from`.
    const all = [...this.candles.keys()].sort((a, b) => a - b);
    const startDay = keys.length ? Math.floor(keys[0] / DAY) : null;
    for (const k of all) {
      if (keys.length && k >= keys[0]) break;
      if (Math.floor(k / DAY) !== startDay) continue;
      const c = this._candle(this.candles.get(k));
      cvd += c.delta; day = startDay;
      if (c.gapBefore) afterGap = true;
    }
    for (const k of keys) {
      const c = this._candle(this.candles.get(k));
      const d = Math.floor(k / DAY);
      if (d !== day) { cvd = 0; afterGap = false; day = d; }
      if (c.gapBefore) afterGap = true;
      cvd += c.delta;
      out.push({ ...c, cvd, cvdAfterGap: afterGap });
    }
    return out;
  }

  /** Volume profile over [from, to): per price level, with POC and value area. */
  profile(from = 0, to = Infinity) {
    const acc = new Map();
    for (const [k, raw] of this.candles) {
      if (k < from || k >= to) continue;
      for (const L of this._candle(raw).levels) {
        const a = acc.get(L.px) || { px: L.px, buy: 0, sell: 0, unknown: 0, n: 0 };
        a.buy += L.buy; a.sell += L.sell; a.unknown += L.unknown; a.n += L.n;
        acc.set(L.px, a);
      }
    }
    const lv = [...acc.values()].sort((a, b) => a.px - b.px);
    for (const L of lv) { L.total = L.buy + L.sell + L.unknown; L.delta = L.buy - L.sell; }
    return { levels: lv, ...valueArea(lv, this.o.valueAreaPct) };
  }

  largeTrades(n = 50) { return this.large.slice(-n).reverse(); }
}

function valueArea(lv, pct) {
  if (!lv.length) return { poc: null, vah: null, val: null };
  let pi = 0;
  for (let i = 1; i < lv.length; i++) if (lv[i].total > lv[pi].total) pi = i;   // ties keep the lower price
  const total = lv.reduce((s, L) => s + L.total, 0);
  let lo = pi, hi = pi, inVa = lv[pi].total;
  while (inVa < pct * total && (lo > 0 || hi < lv.length - 1)) {
    const up = hi < lv.length - 1 ? lv[hi + 1].total : -1, dn = lo > 0 ? lv[lo - 1].total : -1;
    if (up >= dn) { hi++; inVa += up; } else { lo--; inVa += dn; }
  }
  return { poc: lv[pi].px, vah: lv[hi].px, val: lv[lo].px };
}

function diagonalImbalances(lv, step, ratio, minVol) {
  const by = new Map(lv.map((L) => [L.px, L]));
  const out = [];
  for (const L of lv) {
    const below = by.get(roundTo(L.px - step, step));
    const above = by.get(roundTo(L.px + step, step));
    const sellBelow = below ? below.sell : 0, buyAbove = above ? above.buy : 0;
    // Buy-side imbalance: aggressive buying at p versus aggressive selling one level lower.
    if (L.buy > 0 && Math.max(L.buy, sellBelow) >= minVol) {
      if (sellBelow === 0) out.push({ px: L.px, side: 'buy', ratio: null, oneSided: true });
      else if (L.buy / sellBelow >= ratio) out.push({ px: L.px, side: 'buy', ratio: L.buy / sellBelow, oneSided: false });
    }
    // Sell-side imbalance: aggressive selling at p versus aggressive buying one level higher.
    if (L.sell > 0 && Math.max(L.sell, buyAbove) >= minVol) {
      if (buyAbove === 0) out.push({ px: L.px, side: 'sell', ratio: null, oneSided: true });
      else if (L.sell / buyAbove >= ratio) out.push({ px: L.px, side: 'sell', ratio: L.sell / buyAbove, oneSided: false });
    }
  }
  return out;
}

/** Stacked imbalances: runs of >= n consecutive price levels with a same-side imbalance. */
function stacked(imbalances, step, n = 3) {
  const out = [];
  for (const side of ['buy', 'sell']) {
    const px = imbalances.filter((x) => x.side === side).map((x) => x.px).sort((a, b) => a - b);
    let run = [];
    for (const p of px) {
      if (run.length && Math.abs(p - run[run.length - 1] - step) > step * 1e-6) { if (run.length >= n) out.push({ side, from: run[0], to: run[run.length - 1], levels: run.length }); run = []; }
      run.push(p);
    }
    if (run.length >= n) out.push({ side, from: run[0], to: run[run.length - 1], levels: run.length });
  }
  return out;
}

module.exports = { Footprint, valueArea, diagonalImbalances, stacked, roundTo };

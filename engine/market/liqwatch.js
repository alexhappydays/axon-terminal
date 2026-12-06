'use strict';
// One watched market at a time for the LIQ heatmap and the FLOW footprint (engine/market/depth.js,
// engine/market/footprint.js), fed by the venue's real book and trade streams.
//
// Books: Hyperliquid's WS book pushes only every ~12 s and covers 20 levels at full precision (about
// ±$20 on BTC), so for the heatmap the aggregated REST book is polled every 2 s: 'fine' = 4
// significant figures (about ±0.5%), 'coarse' = 3 (about ±4.5%). Other venues use their own book
// stream through the hub. A book taken while the venue's feed is down is marked stale.
// Trades: the hub's trade stream for the key (aggressor side as the venue reports it), seeded with the
// recent trades the hub already holds. History starts when the watch starts; nothing older is invented.
// The watch stops by itself when nobody has asked for it for `idleMs` (the window was closed).
const http = require('../net/http');
const { DepthHeatmap } = require('./depth');
const { Footprint } = require('./footprint');

const TFS = { '1m': 60e3, '5m': 300e3, '15m': 900e3 };
const RAW_MAX = 200000;

/** A readable price step near price x bps: 1, 2, 2.5 or 5 times a power of ten. */
function niceStep(price, bps = 1) {
  const raw = price * bps / 1e4;
  if (!(raw > 0)) return null;
  const p = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) return +(m * p).toPrecision(6);
  return 10 * p;
}

class LiquidityWatch {
  constructor({ hub, log = () => {}, now = Date.now, info = (body, o) => http.hlInfo(body, o), pollMs = 2000, idleMs = 60000 } = {}) {
    // hub may be a function: the engine builds its market hub after this watcher exists.
    this.hubOf = typeof hub === 'function' ? hub : () => hub;
    Object.assign(this, { log, now, info, pollMs, idleMs });
    this.w = null;
  }

  get hub() { const h = this.hubOf(); if (!h) throw new Error('market data is still starting'); return h; }

  /** Starts (or switches to) a watch. res: 'fine' | 'coarse' (Hyperliquid aggregation). */
  watch({ key, res = 'fine' } = {}) {
    if (this.w && this.w.key === key && this.w.res === res) { this.w.lastAsk = this.now(); return this.status(); }
    this.stop();
    const { v, venue, market } = this.hub.candles.parseKey(key);
    const w = this.w = {
      key, res, v, venue, market, startedAt: this.now(), lastAsk: this.now(), err: null, errAt: 0,
      heat: new DepthHeatmap({ key, expectedMs: v === 'hl' ? this.pollMs : 1000 }),
      raw: [], fp: null, fpKey: null, unsubs: [], timer: null, inflight: false,
    };
    const onTrade = (tr) => {
      if (this.w !== w) return;
      const x = { t: tr.t, p: tr.p, q: tr.q, side: tr.side, id: tr.id != null ? `${tr.k || key}:${tr.id}` : null };
      w.heat.addTrade(x);
      w.raw.push(x);
      if (w.raw.length > RAW_MAX) w.raw.splice(0, w.raw.length - RAW_MAX);
      if (w.fp) w.fp.add(x);
    };
    w.unsubs.push(this.hub.subscribeTrades(key, onTrade));
    // Seed the footprint with trades the hub already holds for this key (real, deduplicated by id).
    Promise.resolve(this.hub.recentTrades ? this.hub.recentTrades(key, { limit: 1000 }) : null).then((r) => {
      if (this.w !== w || !r || !Array.isArray(r.trades)) return;
      const seed = r.trades.map((tr) => ({ t: tr.t, p: tr.p, q: tr.q, side: tr.side, id: tr.id != null ? `${tr.k || key}:${tr.id}` : null }));
      w.raw = seed.concat(w.raw);
      w.seedFrom = r.from || (seed[0] && seed[0].t) || null;
      w.fp = null;   // rebuilt from the seeded buffer on the next request
    }).catch((e) => { w.err = `recent trades: ${e.message}`; w.errAt = this.now(); });
    if (v === 'hl') {
      const poll = async () => {
        if (this.w !== w) return;
        if (this.now() - w.lastAsk > this.idleMs) { this.log('info', `[liq] ${key}: nobody is looking, watch stopped`); this.stop(); return; }
        if (!w.inflight) {
          w.inflight = true;
          try {
            const d = await this.info({ type: 'l2Book', coin: market, nSigFigs: res === 'coarse' ? 3 : 4 }, { timeoutMs: 6000, retries: 0 });
            if (!d || !Array.isArray(d.levels) || d.levels.length !== 2) throw new Error('unexpected l2Book reply');
            const live = typeof venue.isLive === 'function' ? venue.isLive() : true;
            w.heat.addBook({ t: Number(d.time) || this.now(), bids: d.levels[0].map((x) => [Number(x.px), Number(x.sz)]), asks: d.levels[1].map((x) => [Number(x.px), Number(x.sz)]), src: `hl-rest l2Book nSigFigs ${res === 'coarse' ? 3 : 4}`, stale: !live });
            w.err = null;
          } catch (e) { w.err = `book: ${e.message}`; w.errAt = this.now(); }
          finally { w.inflight = false; }
        }
        if (this.w === w) w.timer = setTimeout(poll, this.pollMs);
      };
      poll();
    } else {
      w.unsubs.push(this.hub.watchBook(key, (b) => {
        if (this.w !== w) return;
        if (this.now() - w.lastAsk > this.idleMs) { this.stop(); return; }
        w.heat.addBook({ t: Number(b.t) || this.now(), bids: b.bids, asks: b.asks, src: b.src || `${v} book`, stale: !!b.stale });
      }));
    }
    return this.status();
  }

  stop() {
    const w = this.w;
    if (!w) return;
    this.w = null;
    clearTimeout(w.timer);
    for (const u of w.unsubs) { try { u(); } catch (e) { this.log('warn', `[liq] unsubscribe ${w.key}: ${e.message}`); } }
  }

  status() {
    const w = this.w;
    if (!w) return { watching: false };
    return { watching: true, key: w.key, res: w.res, startedAt: w.startedAt, error: w.err, errorAt: w.errAt || null, trades: w.raw.length, tradesFrom: w.raw.length ? w.raw[0].t : null };
  }

  /** Heatmap columns after `sinceSeq` plus the latest summary. Keeps the watch alive. */
  heatmap(key, sinceSeq = 0) {
    const w = this.w;
    if (!w || w.key !== key) return { ok: false, reason: 'not watching this market (call liq:watch first)' };
    w.lastAsk = this.now();
    return { ok: true, ...this.status(), snapshot: w.heat.snapshot(), columns: w.heat.columns(sinceSeq), cursor: w.heat.seq };
  }

  /** Footprint candles for the watched market. tf: '1m' | '5m' | '15m'; stepBps scales the price bucket. */
  footprint(key, { tf = '1m', stepBps = 1, candles = 30, largeUsd = 50000 } = {}) {
    const w = this.w;
    if (!w || w.key !== key) return { ok: false, reason: 'not watching this market (call liq:watch first)' };
    w.lastAsk = this.now();
    if (!w.raw.length) return { ok: true, ...this.status(), candles: [], profile: null, large: [], note: 'No trades received yet for this market.' };
    const tfMs = TFS[tf] || TFS['1m'];
    const ref = w.raw[w.raw.length - 1].p;
    const step = niceStep(ref, stepBps);
    const fk = `${tf}|${step}|${largeUsd}`;
    if (!w.fp || w.fpKey !== fk) {
      w.fp = new Footprint({ tfMs, step, largeUsd, keepCandles: 600 });
      for (const x of w.raw) w.fp.add(x);
      w.fpKey = fk;
    }
    const all = w.fp.series();
    const shown = all.slice(-Math.max(1, Math.min(120, candles)));
    const from = shown.length ? shown[0].t : 0;
    return {
      ok: true, ...this.status(), tf, step, candles: shown, profile: w.fp.profile(from), large: w.fp.largeTrades(40),
      stats: { ...w.fp.stats }, coveredFrom: w.raw[0].t, seedFrom: w.seedFrom || null,
      conventions: 'Buy = buyer was the aggressor; sell = seller was the aggressor; unknown side is shown apart and left out of delta. CVD resets at 00:00 UTC. Imbalance = buy at a price vs sell one level lower (and the reverse), ratio >= 3.',
    };
  }
}

module.exports = { LiquidityWatch, niceStep, TFS };

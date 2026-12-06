'use strict';
// A01 Market Intelligence (deterministic, ~60 s).
//
// Every run reads Hyperliquid asset contexts and CLOSED 1h bars (MarketHub.history), computes
// per-coin features with strategy.featuresFromBars (forming candle dropped), and derives:
// regimes, momentum, volatility, breadth, correlation to BTC, and Wilder ATR. Outputs:
// - registry signals per asset, only when the asset's regime/direction changes (or hourly re-affirm),
//   each with the numbers it came from as evidence;
// - observations (observed: true: computed from market data) when the market state changes;
// - anomaly Intel items (observed: true) for statistically unusual moves, volatility expansion and
//   extreme funding, deduped per coin, kind and hour;
// - macro Intel items forwarded from the economic calendar (A01 owns 'macro').
//
// First cycle (AG-07): a cold start loads 340 closed 1h bars per coin under the Hyperliquid rate
// budget, which can take minutes. Coins are loaded most-traded first, and until one cycle has
// completed the features are published as they arrive (once the first FIRST_PUBLISH coins are in):
// `market.partial: true` with `analysed`/`total`/`pending`. Regimes and breadth then cover only the
// coins analysed so far and say so. The Claude evaluation may start from a partial market (flagged in
// its digest); rule strategies, shadow books and A03 wait for the complete one. The first cycle also
// gets a longer registry timeout (firstTimeoutMs) so it is not cut off and thrown away at 5 min.
//
// This file also holds the bar cache and the per-engine shared state the other agents read
// (A01 features for A03/A09, A04 analyses for A09). Nothing in the shared state is invented: it is
// only ever written by a run that computed it, and every entry carries its timestamp.
const strategy = require('../strategy');
const technical = require('../technical');
const { makeIntel } = require('../intel/sources');

const TF_MS = { '1h': 3600e3, '4h': 14400e3, '1d': 86400e3 };
const HOUR = 3600e3;
const FIRST_PUBLISH = 10;          // coins analysed before the first partial market is published
const FIRST_TIMEOUT_MS = 15 * 60e3; // registry limit for a cold-start cycle (steady state: 5 min)
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const fin = (x) => (x != null && x !== '' && Number.isFinite(Number(x)) ? Number(x) : null);
const r2 = (x, d = 2) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** d) / 10 ** d);
const errMsg = (e) => String((e && e.message) || e || 'unknown error').slice(0, 200);

// ---------------------------------------------------------------- bar cache
// Closed bars per coin and timeframe from MarketHub.history. A cached series is reused until a
// newer bar has closed; then only the missing tail is fetched. A failed refresh keeps the cached
// bars but marks them stale with the error (never silently fresh); with nothing cached it throws.
class BarCache {
  constructor({ hub, now = Date.now, maxBars = 400, retryMs = 60e3 } = {}) {
    if (!hub || typeof hub.history !== 'function') throw new TypeError('BarCache needs a MarketHub with history()');
    Object.assign(this, { hub, now, maxBars, retryMs });
    this.map = new Map();
    this.inflight = new Map();
    this.fetches = 0;
  }

  static closed(bars, tfMs, now) {
    return (Array.isArray(bars) ? bars : [])
      .map((b) => ({ t: Number(b.t), o: Number(b.o), h: Number(b.h), l: Number(b.l), c: Number(b.c), v: Number(b.v), closed: b.closed }))
      .filter((b) => Number.isFinite(b.t) && b.c > 0 && (b.closed === true || (b.closed !== false && b.t + tfMs <= now)))
      .map((b) => ({ ...b, closed: true }));
  }

  _view(e, extra = {}) {
    const last = e.bars[e.bars.length - 1];
    const now = this.now();
    const tfMs = TF_MS[e.tf];
    const old = !last || now - (last.t + tfMs) > 2 * tfMs;
    return { coin: e.coin, tf: e.tf, bars: e.bars, fetchedAt: e.fetchedAt, source: e.source, stale: !!e.error || old, error: e.error || null, ...extra };
  }

  /** { bars (closed, oldest first), fetchedAt, source, stale, error } */
  async get(coin, tf, { min = 300 } = {}) {
    const tfMs = TF_MS[tf];
    if (!tfMs) throw new TypeError(`unsupported timeframe ${tf}`);
    const key = `${coin}|${tf}`;
    const now = this.now();
    const e = this.map.get(key);
    const last = e && e.bars[e.bars.length - 1];
    // Fresh enough: the next bar after the cached one has not closed yet.
    if (e && last && now < last.t + 2 * tfMs && !e.error) return this._view(e);
    if (e && e.error && now - e.failedAt < this.retryMs) return this._view(e);
    // The last refresh brought no newer bar (venue lag, halted market): ask again at most once a minute.
    if (e && !e.error && now - e.fetchedAt < this.retryMs) return this._view(e);
    if (this.inflight.has(key)) return this.inflight.get(key);
    const p = this._fetch(coin, tf, min, e).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  async _fetch(coin, tf, min, e) {
    const tfMs = TF_MS[tf];
    const now = this.now();
    const last = e && e.bars[e.bars.length - 1];
    const tail = last ? Math.ceil((now - last.t) / tfMs) + 2 : null;
    const limit = tail && tail <= 1000 ? tail : Math.min(1000, min + 2);
    this.fetches++;
    let res;
    try {
      res = await this.hub.history(`hl:${coin}`, tf, { limit });
    } catch (err) {
      if (!e) throw new Error(`${coin} ${tf} bars unavailable: ${errMsg(err)}`);
      e.error = `refresh failed: ${errMsg(err)}`; e.failedAt = this.now();
      return this._view(e);
    }
    const got = BarCache.closed(res && res.bars, tfMs, this.now());
    const merged = new Map((e ? e.bars : []).map((b) => [b.t, b]));
    for (const b of got) merged.set(b.t, b);
    const bars = [...merged.values()].sort((a, b) => a.t - b.t).slice(-Math.max(min, this.maxBars));
    const src = res && res.source ? (typeof res.source === 'string' ? res.source : res.source.feed || res.source.venue || 'Hyperliquid') : 'Hyperliquid candleSnapshot';
    const ent = { coin, tf, bars, fetchedAt: this.now(), source: src, error: null, failedAt: 0 };
    this.map.set(`${coin}|${tf}`, ent);
    if (!bars.length) { ent.error = 'venue returned no closed bars'; ent.failedAt = this.now(); }
    return this._view(ent);
  }

  peek(coin, tf) { const e = this.map.get(`${coin}|${tf}`); return e ? this._view(e) : null; }
}

// ---------------------------------------------------------------- shared state per engine
const SHARED = new WeakMap();
/** State shared by the nine agents of one engine context (keyed by the ctx object). */
function sharedFor(ctx) {
  let s = SHARED.get(ctx);
  if (!s) {
    const now = () => (ctx.clock && typeof ctx.clock.serverNow === 'function' ? ctx.clock.serverNow() : Date.now());
    s = { bars: ctx.hub ? new BarCache({ hub: ctx.hub, now }) : null, market: null, tech: {}, quant: null, now };
    SHARED.set(ctx, s);
  }
  return s;
}

// ---------------------------------------------------------------- statistics
/** Wilder ATR(14) of the last closed 1h bar as % of its close, or null. */
function atrPct(bars, n = 14) {
  if (!Array.isArray(bars) || bars.length < n + 2) return null;
  const a = technical.atr(bars, n);
  const v = a[a.length - 1];
  const c = bars[bars.length - 1].c;
  return v != null && c > 0 ? (v / c) * 100 : null;
}

/** Pearson correlation of 1h log returns over common timestamps (last `n`), or null below `minN` pairs. */
function returnCorr(barsA, barsB, { n = 168, minN = 48 } = {}) {
  const rets = (bars) => {
    const m = new Map();
    for (let i = 1; i < bars.length; i++) if (bars[i].t - bars[i - 1].t === HOUR) m.set(bars[i].t, Math.log(bars[i].c / bars[i - 1].c));
    return m;
  };
  const A = rets(barsA.slice(-(n + 1))), B = rets(barsB.slice(-(n + 1)));
  const xs = [], ys = [];
  for (const [t, x] of A) if (B.has(t)) { xs.push(x); ys.push(B.get(t)); }
  if (xs.length < minN) return null;
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length, my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < xs.length; i++) { const dx = xs[i] - mx, dy = ys[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null;
}

// Direction and heuristic confidence of a regime reading. Not a probability: labelled as such.
function regimeSignal(f) {
  const mom = clamp(f.r4h / Math.max(0.5, f.vol1h * 5), -1, 1);
  let dir = 'neutral';
  if (f.regime === 'trend_up' && f.r4h > 0) dir = 'long';
  else if (f.regime === 'trend_down' && f.r4h < 0) dir = 'short';
  const confidence = dir === 'neutral' ? 0.3 : r2(clamp(0.3 + 0.4 * f.er + 0.2 * Math.abs(mom), 0.3, 0.8));
  return { dir, confidence, mom };
}

function forwardIntel(ctx, items, agentKey) {
  for (const it of Array.isArray(items) ? items : [items]) {
    if (!it) continue;
    try { ctx.intel(it); } catch (e) { ctx.log(agentKey, 'error', `intel item ${it.id} could not be added: ${errMsg(e)}`); }
  }
}

// ---------------------------------------------------------------- the agent
function create(ctx, opts = {}) {
  const sh = sharedFor(ctx);
  const now = sh.now;
  const firstPublish = Number.isFinite(opts.firstPublish) && opts.firstPublish > 0 ? opts.firstPublish : FIRST_PUBLISH;
  const st = { prev: new Map(), lastObsKey: '', lastObsAt: 0, anomalies: new Map() };
  if (ctx.calendar && typeof ctx.calendar.on === 'function') ctx.calendar.on('intel', (items) => forwardIntel(ctx, items, 'market'));

  function settings() { try { return ctx.settings() || {}; } catch { return {}; } }

  // Coins in scope: the most traded perps with fresh asset contexts, plus the watchlist and open positions.
  function pickCoins(cctx) {
    const S = settings();
    const n = clamp(Math.round(fin(S.a01Coins) || 30), 5, 80);
    const fresh = Object.entries(cctx || {}).filter(([, c]) => c && !c.stale && fin(c.volUsd) != null);
    fresh.sort((a, b) => Number(b[1].volUsd) - Number(a[1].volUsd));
    if (!fresh.length) return [];
    const out = new Set(fresh.slice(0, n).map(([coin]) => coin));
    if (Array.isArray(S.watchlist)) for (const c of S.watchlist.slice(0, 20)) if (cctx && cctx[c]) out.add(c);
    const lead = ctx.books && ctx.books[(ctx.execution && ctx.execution.leadId) || 'lead'];
    if (lead && lead.s) for (const c of Object.keys(lead.s.positions || {})) out.add(c);
    if (cctx && cctx.BTC) out.add('BTC');
    return [...out];
  }

  async function run(t) {
    const T = now();
    const cctx = ctx.hub.ctx() || {};
    const coins = pickCoins(cctx);
    if (!coins.length) throw new Error('no fresh Hyperliquid asset contexts; nothing to analyse');
    t.step(`closed 1h bars for ${coins.length} coins`);
    const coinsOut = {}, missing = [];
    const freshCtx = Object.values(cctx).filter((c) => c && !c.stale && fin(c.chg24h) != null);
    const adv = freshCtx.filter((c) => c.chg24h > 0).length, dec = freshCtx.filter((c) => c.chg24h < 0).length;
    // The market state from the coins analysed so far (all of them at the end of the cycle).
    const build = (extra) => {
      const analysed = Object.keys(coinsOut);
      const regimes = { trend_up: 0, trend_down: 0, chop: 0, high_vol: 0 };
      let up24 = 0;
      for (const coin of analysed) { const f = coinsOut[coin].feat; regimes[f.regime]++; if (f.r24h > 0) up24++; }
      const btc = sh.bars.peek('BTC', '1h');
      const corrBtc = {};
      if (btc && btc.bars.length) for (const coin of analysed.slice(0, 15)) if (coin !== 'BTC') { const v = sh.bars.peek(coin, '1h'); const r = v ? returnCorr(v.bars, btc.bars) : null; if (r != null) corrBtc[coin] = r2(r); }
      const breadth = { analysed: analysed.length, up24, adv, dec, universe: freshCtx.length, t: T };
      const g = typeof ctx.hub.global === 'function' ? ctx.hub.global() : null;
      return { t: T, coins: { ...coinsOut }, regimes, breadth, corrBtc, missing: missing.slice(), global: g && !g.stale ? { btcDom: g.btcDom, mcapChgPct24h: g.mcapChgPct24h, t: g.t, src: g.src } : null, ...extra };
    };
    // Until one cycle has completed in this session, features are published as coins complete.
    const firstCycle = !sh.market || sh.market.partial === true;
    let done = 0, published = 0;
    for (const coin of coins) {
      const n = Object.keys(coinsOut).length;
      if (firstCycle && n >= Math.min(firstPublish, coins.length) && n !== published) {
        published = n;
        sh.market = build({ partial: true, analysed: n, total: coins.length, pending: coins.length - done });
        t.step(`closed 1h bars: ${done}/${coins.length} coins (features for the first ${n} published)`);
      }
      done++;
      if (t.signal && t.signal.aborted) throw new Error(`aborted after ${done - 1} of ${coins.length} coins${firstCycle && sh.market ? `; partial features for ${Object.keys(sh.market.coins).length} coins stay published` : ''}`);
      let v;
      try { v = await sh.bars.get(coin, '1h', { min: 340 }); } catch (e) { missing.push(`${coin}: ${errMsg(e)}`); continue; }
      const f = strategy.featuresFromBars(v.bars, { now: T, tfMs: HOUR });
      if (!f) { missing.push(`${coin}: ${v.bars.length} closed 1h bars (needs 30)`); continue; }
      const c = cctx[coin] || null;
      coinsOut[coin] = {
        feat: f, featAsOf: f.asOf, barsStale: v.stale, barsError: v.error, atrPct: atrPct(v.bars), atrT: f.asOf,
        ctx: c ? { chg24h: fin(c.chg24h), fundingApr: fin(c.fundingApr), oiUsd: fin(c.oiUsd), volUsd: fin(c.volUsd), t: c.t, stale: !!c.stale } : null,
      };
    }
    const analysed = Object.keys(coinsOut);
    if (!analysed.length) throw new Error(`no coin could be analysed (${missing.slice(0, 3).join('; ')})`);

    t.step('regimes, breadth and correlations');
    sh.market = build();
    const { regimes, corrBtc } = sh.market;
    const up24 = sh.market.breadth.up24;

    t.step('signals');
    let nSig = 0;
    for (const coin of analysed) {
      const f = coinsOut[coin].feat;
      const s = regimeSignal(f);
      const prev = st.prev.get(coin);
      const changed = !prev || prev.regime !== f.regime || prev.dir !== s.dir;
      if (!changed && T - prev.t < HOUR) continue;
      const age = Math.round((T - f.asOf) / 60e3);
      t.emitSignal({
        asset: coin, dir: s.dir, confidence: s.confidence, horizon: '4-24h',
        summary: `${coin} ${f.regime.replace('_', ' ')}${s.dir !== 'neutral' ? ` (${s.dir})` : ''}: 4h ${r2(f.r4h)}%, 24h ${r2(f.r24h)}%, efficiency ${r2(f.er)}${changed && prev ? ` (was ${prev.regime.replace('_', ' ')})` : ''}`,
        evidence: [
          `features from ${f.bars} closed Hyperliquid 1h bars, last closed ${age} min ago`,
          `r1h ${r2(f.r1h)}%, r4h ${r2(f.r4h)}%, r24h ${r2(f.r24h)}%, r48 ${r2(f.r48)}%`,
          `1h vol ${r2(f.vol1h)}% (x${r2(f.volRatio)} of its normal), RSI14 ${r2(f.rsi, 1)}, efficiency ratio ${r2(f.er)}`,
          coinsOut[coin].atrPct != null ? `ATR14 1h ${r2(coinsOut[coin].atrPct)}% of price` : 'ATR unavailable',
          'confidence is a heuristic of trend efficiency and momentum, not a calibrated probability',
        ],
        invalidation: s.dir === 'neutral' ? null : { price: null, rule: `regime leaves ${f.regime} (efficiency < 0.3 or volatility > 1.8x normal)` },
      });
      st.prev.set(coin, { regime: f.regime, dir: s.dir, t: T });
      nSig++;
    }

    t.step('anomalies');
    let nAnom = 0;
    const hourKey = Math.floor(T / HOUR);
    for (const [k, tt] of st.anomalies) if (T - tt > 6 * HOUR) st.anomalies.delete(k);
    const anomaly = (coin, kind, sev, title, body) => {
      const id = `anomaly:${coin}:${kind}:${hourKey}`;
      if (st.anomalies.has(id)) return;
      st.anomalies.set(id, T);
      forwardIntel(ctx, makeIntel({ id, t: T, kind: 'anomaly', title, body, assets: [coin], severity: sev, source: 'A01 Market Intelligence (Hyperliquid data)', observed: true, agent: 'A01' }), 'market');
      t.observe({ asset: coin, summary: title, evidence: [body], observed: true, source: 'Hyperliquid' });
      nAnom++;
    };
    for (const coin of analysed) {
      const { feat: f, ctx: c } = coinsOut[coin];
      const sigma = Math.abs(f.r1h) / Math.max(0.05, f.vol1h);
      if (Math.abs(f.r1h) >= 1.5 && sigma >= 4) anomaly(coin, 'move', sigma >= 6 ? 'high' : 'notable', `${coin} moved ${r2(f.r1h)}% in the last closed hour (${r2(sigma, 1)}x its 24h hourly volatility)`, `Close-to-close over the 1h bar ending ${new Date(f.asOf).toISOString().slice(11, 16)} UTC; 24h hourly stdev ${r2(f.vol1h)}%.`);
      if (f.volRatio >= 2.5) anomaly(coin, 'volatility', f.volRatio >= 4 ? 'high' : 'notable', `${coin} volatility ${r2(f.volRatio, 1)}x its normal`, `24h stdev of 1h returns ${r2(f.vol1h)}% vs the median of its earlier 24h windows.`);
      if (c && !c.stale && c.fundingApr != null && Math.abs(c.fundingApr) >= 100) anomaly(coin, 'funding', Math.abs(c.fundingApr) >= 200 ? 'high' : 'notable', `${coin} funding ${r2(c.fundingApr, 0)}% APR (${c.fundingApr > 0 ? 'longs' : 'shorts'} paying)`, `Hyperliquid asset context at ${new Date(c.t).toISOString().slice(11, 19)} UTC; hourly rate x 24 x 365.`);
    }

    // One market-state observation when the regime mix or breadth changes materially (or every 30 min).
    const key = `${regimes.trend_up}/${regimes.trend_down}/${regimes.chop}/${regimes.high_vol}|${Math.round((up24 / analysed.length) * 10)}`;
    if (key !== st.lastObsKey || T - st.lastObsAt > 30 * 60e3) {
      st.lastObsKey = key; st.lastObsAt = T;
      const corrVals = Object.values(corrBtc);
      t.observe({
        summary: `Breadth: ${up24}/${analysed.length} analysed coins up over 24h; ${adv} advancing vs ${dec} declining across ${freshCtx.length} Hyperliquid perps. Regimes: ${regimes.trend_up} trending up, ${regimes.trend_down} down, ${regimes.chop} chop, ${regimes.high_vol} high-vol.`,
        evidence: [
          corrVals.length ? `median 7d 1h-return correlation to BTC ${r2(corrVals.sort((a, b) => a - b)[Math.floor(corrVals.length / 2)])} over ${corrVals.length} coins` : 'BTC correlation unavailable',
          sh.market.global ? `BTC dominance ${r2(sh.market.global.btcDom, 1)}%, total market cap ${r2(sh.market.global.mcapChgPct24h)}% 24h (CoinGecko)` : 'CoinGecko global stats unavailable or stale',
          missing.length ? `${missing.length} coin(s) not analysed: ${missing.slice(0, 3).join('; ')}` : 'all coins in scope analysed',
        ],
        observed: true, source: 'Hyperliquid',
      });
    }
    return `${analysed.length} coins: ${regimes.trend_up} up / ${regimes.trend_down} down / ${regimes.chop} chop / ${regimes.high_vol} high-vol; ${nSig} signal(s), ${nAnom} anomaly(ies)${missing.length ? `; ${missing.length} unavailable` : ''}`;
  }

  // Wilder ATR(14) on closed 1h bars for the risk engine's volatility check: { pct, t } or null.
  function atr1h(asset) {
    const m = sh.market && sh.market.coins[asset];
    if (m && m.atrPct != null) return { pct: m.atrPct, t: m.atrT };
    const v = sh.bars && sh.bars.peek(asset, '1h');
    const p = v ? atrPct(v.bars) : null;
    return p == null ? null : { pct: p, t: v.bars[v.bars.length - 1].t + HOUR };
  }
  // Correlation of 1h returns (last 7 days) for the risk engine's correlated-exposure check, or null.
  function corr(a, b) {
    if (a === b) return 1;
    const A = sh.bars && sh.bars.peek(a, '1h'), B = sh.bars && sh.bars.peek(b, '1h');
    return A && B ? returnCorr(A.bars, B.bars) : null;
  }

  return {
    def: {
      id: 'A01', key: 'market', name: 'Market Intelligence', llm: false,
      role: 'Deterministic regimes, momentum, volatility, breadth and correlations from closed Hyperliquid 1h bars; anomaly scanner.',
      sources: ['Hyperliquid candleSnapshot (closed 1h bars)', 'Hyperliquid asset contexts', 'CoinGecko global', 'Economic calendar (macro items)'],
      freqMs: 60e3, minFreqMs: 30e3, firstTimeoutMs: FIRST_TIMEOUT_MS, run,
    },
    snapshot: () => sh.market, atr1h, corr, pickCoins: () => pickCoins(ctx.hub.ctx()),
  };
}

module.exports = { create, BarCache, sharedFor, atrPct, returnCorr, regimeSignal, forwardIntel, TF_MS, FIRST_PUBLISH, FIRST_TIMEOUT_MS };

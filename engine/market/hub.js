// MarketHub: the one entry point for live market data.
// Composes the symbol registry, the four venues (Hyperliquid, Coinbase, Kraken, Binance.US), the candle
// service and CoinGecko global stats, and exposes the contract API and events:
//   'boot' {step,status,detail,t}   'mids' (changed only, <= 4/s)   'ctx' (changed coins)   'global'
//   'feeds' (every 1 s)             'trade' (keys with subscribers)
// Every value carries its time and source; after a failure nothing is reported as fresh: staleness
// is computed from the value's own timestamp on the exchange-corrected clock.
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const defaultClock = require('../net/clock');
const defaultHttp = require('../net/http');
const { Registry } = require('./registry');
const { CandleService } = require('./candles');
const { createHyperliquid } = require('./venues/hyperliquid');
const { createCoinbase } = require('./venues/coinbase');
const { createKraken } = require('./venues/kraken');
const { createBinanceUS } = require('./venues/binanceus');

const HOUR = 3600e3;
const BOOT_STEPS = ['market-data', 'ws-hyperliquid', 'ws-coinbase', 'ws-kraken', 'ws-binanceus', 'global', 'history'];
const DEFAULTS = {
  stepTimeoutMs: 8000, ctxEveryMs: 20000, midsEveryMs: 250, feedsEveryMs: 1000, ctxEmitMs: 1000,
  midStaleMs: 30000, ctxStaleMs: 60000, quoteStaleMs: 10000, bookThrottleMs: 250, wsDownGraceMs: 2000,
  defaultWatch: 40, defaultFocus: ['BTC'], defaultSpot: ['BTC', 'ETH', 'SOL'], maxSpot: 30, listingRetryMs: 60000, fundingTopUpMs: 60000,
};

// REST poller status in the Feed status shape.
class RestFeed {
  constructor({ id, name, everyMs, now }) {
    Object.assign(this, { id, name, everyMs, now });
    this.state = 'connecting'; this.since = now(); this.lastMsgAt = null; this.msgs = 0; this.lastError = null;
    this.lastMs = null; this.fails = 0; this.okTimes = [];
  }
  ok(ms) {
    const n = this.now();
    this.lastMsgAt = n; this.msgs++; this.lastMs = ms; this.fails = 0;
    this.okTimes.push(n); while (this.okTimes.length && n - this.okTimes[0] > 10e3) this.okTimes.shift();
    this._set('live');
  }
  fail(e) { this.fails++; this.lastError = e && e.message ? e.message : String(e); this._set(this.lastMsgAt && this.now() - this.lastMsgAt < this.everyMs * 2.5 ? 'stale' : 'down'); }
  _set(s) { if (this.state !== s) { this.state = s; this.since = this.now(); } }
  status() {
    const n = this.now();
    if (this.state === 'live' && this.lastMsgAt && n - this.lastMsgAt > this.everyMs * 2.5) this._set('stale');
    return { id: this.id, name: this.name, kind: 'rest', state: this.state, since: this.since, lastMsgAt: this.lastMsgAt, msgs: this.msgs, rate: Math.round((this.okTimes.length / 10) * 100) / 100, reconnects: 0, lastError: this.lastError, lagMs: null, requestMs: this.lastMs, everyMs: this.everyMs, consecutiveFailures: this.fails };
  }
}

function withTimeout(p, ms) {
  let timer;
  return Promise.race([p, new Promise((res) => { timer = setTimeout(() => res({ timeout: true }), ms); if (timer.unref) timer.unref(); })]).finally(() => clearTimeout(timer));
}

class MarketHub extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir   data folder (funding cache under dir/history)
   * @param {(level, msg) => void} o.log
   * @param {object|false} [o.global]  a GlobalStats-like instance, or false to disable (tests)
   * @param {object} [o.venues]        injected venue objects (tests)
   * @param {object} [o.options]       overrides for DEFAULTS
   */
  constructor({ dir, log = () => {}, global, venues, http = defaultHttp, clock = defaultClock, WebSocket = null, options = {} } = {}) {
    super();
    this.setMaxListeners(0);
    this.dir = dir; this.log = (lvl, msg) => { try { log(lvl, msg); } catch { /* never throw from logging */ } };
    this.http = http; this.clock = clock; this.opt = { ...DEFAULTS, ...options };
    this.now = () => clock.serverNow();
    this.registry = new Registry({ now: this.now });
    const common = { registry: this.registry, log: this.log, http, clock, WebSocket };
    this.venues = venues || { hl: createHyperliquid(common), cb: createCoinbase(common), kr: createKraken(common), bus: createBinanceUS(common) };
    this.hl = this.venues.hl;
    this.candles = new CandleService({ venues: this.venues, log: this.log, now: this.now });
    this.restFeeds = { ctx: new RestFeed({ id: 'hl-rest-ctx', name: 'Hyperliquid metaAndAssetCtxs', everyMs: this.opt.ctxEveryMs, now: this.now }) };
    this.listings = {}; // venue -> { ok, count, error, t }
    this._global = global === false ? null : global || null;
    this._globalOpt = global;
    this.bootState = {};
    this._timers = [];
    this._lastMids = {};
    this._ctxStaleSent = new Set(); // coins whose ctx was already pushed with stale: true
    this._ctxDirty = new Set();
    this._spot = new Map(); // asset -> lastRequested
    this._books = new Map(); // coin -> latest HL l2Book (focus coins)
    this._bookUnsubs = new Map();
    this.started = false;
  }

  // ---------------------------------------------------------------- lifecycle
  async start() {
    if (this.started) return this.bootState;
    this.started = true;
    for (const s of BOOT_STEPS) this._boot(s, 'pending', 'starting');

    // Exchange clock first (every bucket boundary and staleness check uses it); bounded wait.
    const clk = await withTimeout(this.clock.start().catch((e) => ({ error: e })), 5000);
    const cs = this.clock.status();
    this.clockNote = clk && clk.error ? `clock sync failed (${clk.error.message}); using local clock` : cs.syncedAt ? `clock offset ${cs.offsetMs >= 0 ? '+' : ''}${cs.offsetMs} ms via ${cs.source} (rtt ${cs.rttMs} ms)` : 'clock sync pending; using local clock';
    if (clk && clk.error) this.log('warn', `[market] ${this.clockNote}`);

    this._wireVenues();
    for (const v of Object.values(this.venues)) v.start();

    const steps = [
      this._step('market-data', () => this._loadHl()),
      this._step('ws-hyperliquid', () => this._waitLive(this.venues.hl, null)),
      this._step('ws-coinbase', () => this._spotBoot('cb')),
      this._step('ws-kraken', () => this._spotBoot('kr')),
      this._step('ws-binanceus', () => this._spotBoot('bus')),
      this._step('global', () => this._startGlobal()),
      this._step('history', () => this._historyCheck()),
    ];

    this._every(this.opt.ctxEveryMs, () => this._pollCtx());
    this._every(this.opt.midsEveryMs, () => this._emitMids());
    this._every(this.opt.feedsEveryMs, () => this.emit('feeds', this.feeds()));
    this._every(this.opt.ctxEmitMs, () => this._emitCtx());
    this._every(this.opt.listingRetryMs, () => this._retryListings());

    await Promise.all(steps);
    return this.bootState;
  }

  stop() {
    for (const t of this._timers) clearInterval(t);
    this._timers = [];
    for (const u of this._bookUnsubs.values()) { try { u(); } catch { /* ignore */ } }
    this._bookUnsubs.clear();
    if (this._tradeKeys) this._tradeKeys.clear();
    this.candles.stop();
    for (const v of Object.values(this.venues)) { try { v.stop(); } catch (e) { this.log('warn', `[market] stop ${v.id}: ${e.message}`); } }
    if (this._global && this._ownGlobal) { try { this._global.stop(); } catch { /* ignore */ } }
    this.started = false;
  }

  _every(ms, fn) {
    const t = setInterval(() => { try { const p = fn(); if (p && p.catch) p.catch((e) => this.log('warn', `[market] ${e.message}`)); } catch (e) { this.log('warn', `[market] timer: ${e.message}`); } }, ms);
    if (t.unref) t.unref();
    this._timers.push(t);
  }

  _boot(step, status, detail) {
    const ev = { step, status, detail, t: this.now() };
    this.bootState[step] = ev;
    this.emit('boot', ev);
    if (status === 'fail' || status === 'warn') this.log(status === 'fail' ? 'error' : 'warn', `[boot] ${step}: ${detail}`);
  }

  // Runs a boot step with a per-step timeout; a step that finishes late still reports its real result.
  async _step(step, fn) {
    let settled = false;
    const run = Promise.resolve().then(fn).then(
      (r) => { settled = true; this._boot(step, r.status || 'ok', r.detail); },
      (e) => { settled = true; this._boot(step, 'fail', e.message); },
    );
    await withTimeout(run, this.opt.stepTimeoutMs);
    if (!settled) this._boot(step, 'warn', `no result within ${this.opt.stepTimeoutMs / 1000} s; still trying in the background`);
  }

  async _loadHl() {
    const t0 = Date.now();
    try {
      const r = await this.hl.loadMeta();
      this.restFeeds.ctx.ok(Date.now() - t0);
      this._initialWatch();
      this._markCtxDirty(Object.keys(this.hl.state.restCtx));
      return { status: 'ok', detail: `${r.perps} live perps (${r.delisted} delisted filtered), ${r.spot} spot pairs; ${this.clockNote}` };
    } catch (e) {
      this.restFeeds.ctx.fail(e);
      throw new Error(`Hyperliquid meta/ctx unavailable: ${e.message}; retrying every ${this.opt.ctxEveryMs / 1000} s`);
    }
  }

  _initialWatch() {
    if (this._watchSet) return;
    const top = Object.entries(this.hl.state.restCtx).sort((a, b) => (b[1].volUsd || 0) - (a[1].volUsd || 0)).slice(0, this.opt.defaultWatch).map(([c]) => c);
    this.watch(top);
    this.focus(this.opt.defaultFocus);
  }

  // Single-flight: one metaAndAssetCtxs request at a time (a slow, retried request can outlast the
  // poll period; overlapping polls would pile up weight and could apply an older response last).
  async _pollCtx() {
    if (this._ctxInflight) return;
    this._ctxInflight = true;
    const t0 = Date.now();
    try {
      await this.hl.pollCtx();
      this.restFeeds.ctx.ok(Date.now() - t0);
      if (!this._watchSet) this._initialWatch();
      if (this.bootState['market-data']?.status !== 'ok') this._boot('market-data', 'ok', `${this.registry.perps().length} live perps loaded (late)`);
      this._markCtxDirty(Object.keys(this.hl.state.restCtx));
    } catch (e) {
      this.restFeeds.ctx.fail(e);
      this.log('warn', `[market] Hyperliquid metaAndAssetCtxs poll failed: ${e.message}`);
    } finally { this._ctxInflight = false; }
  }

  async _waitLive(venue, extraDetail) {
    const sock = venue.socket;
    if (sock.state === 'live') return { status: 'ok', detail: `${sock.name} live${extraDetail ? '; ' + extraDetail : ''}` };
    const r = await withTimeout(new Promise((res) => {
      const on = () => { if (sock.state === 'live') { sock.off('state', on); res('live'); } };
      sock.on('state', on);
    }), this.opt.stepTimeoutMs - 200);
    if (r === 'live') return { status: 'ok', detail: `${sock.name} live${extraDetail ? '; ' + extraDetail : ''}` };
    const s = sock.status();
    const why = s.lastError ? ` (${s.lastError})` : '';
    // Connected but silent is a warning; never connected is a failure.
    if (s.connectedAt) return { status: 'warn', detail: `${sock.name} connected but no data yet${why}` };
    return { status: 'fail', detail: `${sock.name} not connected (${s.state})${why}; reconnecting with backoff` };
  }

  async _spotBoot(v) {
    const venue = this.venues[v];
    let listing;
    try {
      const n = await venue.loadMarkets();
      this.listings[v] = { ok: true, count: n, t: this.now() };
      listing = `${n} markets listed`;
      this._applySpotWatch();
    } catch (e) {
      this.listings[v] = { ok: false, error: e.message, t: this.now() };
      listing = `market list failed (${e.message})`;
    }
    const r = await this._waitLive(venue, listing);
    if (!this.listings[v].ok && r.status === 'ok') r.status = 'warn';
    return r;
  }

  async _retryListings() {
    for (const v of ['cb', 'kr', 'bus']) {
      if (this.listings[v] && this.listings[v].ok) continue;
      try { const n = await this.venues[v].loadMarkets(); this.listings[v] = { ok: true, count: n, t: this.now() }; this._applySpotWatch(); this.log('info', `[market] ${this.venues[v].name} market list loaded (${n})`); }
      catch (e) { this.listings[v] = { ok: false, error: e.message, t: this.now() }; }
    }
  }

  async _startGlobal() {
    if (this._globalOpt === false) return { status: 'warn', detail: 'CoinGecko global stats disabled' };
    if (!this._global) {
      let GlobalStats;
      try { ({ GlobalStats } = require('./global')); } catch (e) { return { status: 'fail', detail: `engine/market/global.js unavailable: ${e.message}` }; }
      this._global = new GlobalStats({ dir: this.dir, log: this.log, getHlCoins: () => this.registry.perps().map((p) => p.coin), getHlMids: () => this.numericMids() });
      this._ownGlobal = true;
    }
    const g = this._global;
    if (!this._globalWired) {
      this._globalWired = true;
      g.on('global', () => this.emit('global', this.global()));
      g.on('markets', (v) => this.emit('markets', v));
      g.on('sectors', (v) => this.emit('sectors', v));
    }
    if (this._ownGlobal) g.start();
    const fresh = await withTimeout(new Promise((res) => g.once('global', () => res(true))), this.opt.stepTimeoutMs - 300);
    const v = this.global();
    if (fresh === true && v && !v.stale) return { status: 'ok', detail: `CoinGecko: mcap ${(v.mcapUsd / 1e12).toFixed(2)}T USD, BTC dominance ${v.btcDom != null ? v.btcDom.toFixed(1) + '%' : 'n/a'}` };
    if (v && v.t) return { status: 'warn', detail: `CoinGecko not refreshed yet; showing cached data from ${new Date(v.t).toISOString().slice(0, 16)}Z (marked stale)` };
    const st = (g.status && g.status()) || [];
    const err = st.find((x) => x.lastError);
    return { status: 'warn', detail: `CoinGecko not available yet${err ? ` (${err.lastError})` : ''}; retrying` };
  }

  // Funding cache folder writable + a real candleSnapshot round trip for the history path.
  async _historyCheck() {
    const hdir = path.join(this.dir || '.', 'history');
    fs.mkdirSync(hdir, { recursive: true });
    const probe = path.join(hdir, `.probe-${process.pid}`);
    fs.writeFileSync(probe, 'ok'); fs.unlinkSync(probe);
    const cached = fs.readdirSync(hdir).filter((f) => /^funding-.*\.json$/.test(f)).length;
    const end = this.now();
    try {
      const bars = await this.hl.fetchBars('BTC', '1h', { start: end - 24 * HOUR, end });
      if (!bars.length) return { status: 'warn', detail: `cache folder ready (${cached} funding files); Hyperliquid candleSnapshot returned no bars` };
      return { status: 'ok', detail: `cache folder ready (${cached} funding files); candleSnapshot ok (${bars.length} BTC 1h bars)` };
    } catch (e) {
      return { status: 'warn', detail: `cache folder ready (${cached} funding files); candleSnapshot failed (${e.message})` };
    }
  }

  // ---------------------------------------------------------------- wiring
  _wireVenues() {
    if (this._wired) return; // start() after stop() reuses the same venues and listeners
    this._wired = true;
    this.hl.on('ctx', (coin) => this._ctxDirty.add(coin));
    // A socket that comes up after its boot step timed out or failed updates the boot record.
    const steps = { hl: 'ws-hyperliquid', cb: 'ws-coinbase', kr: 'ws-kraken', bus: 'ws-binanceus' };
    for (const [v, step] of Object.entries(steps)) {
      const venue = this.venues[v];
      if (!venue || !venue.socket) continue;
      venue.socket.on('state', (s) => {
        const b = this.bootState[step];
        if (s.state === 'live' && b && b.status !== 'ok' && b.status !== 'pending') this._boot(step, 'ok', `${venue.socket.name} live (after ${b.status})`);
      });
    }
  }
  _markCtxDirty(coins) { for (const c of coins) this._ctxDirty.add(c); }

  _emitMids() {
    const out = {};
    let n = 0;
    const now = this.now();
    for (const p of this.registry.perps()) {
      const m = this.hl.mid(p.coin);
      if (!m) continue;
      // A value that turns stale (its socket dropped, or it aged out) is pushed once more with
      // stale: true, so the screen stops showing it as live as soon as the engine knows.
      const stale = this._isStale(m.src, m.t, this.opt.midStaleMs, now);
      const last = this._lastMids[p.coin];
      if (last && last.p === m.p && last.t === m.t && last.stale === stale) continue;
      this._lastMids[p.coin] = { p: m.p, t: m.t, stale };
      out[p.coin] = { p: m.p, t: m.t, src: 'hl', feed: m.src, stale };
      n++;
    }
    if (n) this.emit('mids', out);
  }

  _emitCtx() {
    // Same rule as mids: a ctx that turned stale since its last push is pushed once with stale: true.
    const sent = this._ctxStaleSent || (this._ctxStaleSent = new Set());
    for (const p of this.registry.perps()) {
      if (sent.has(p.coin) || this._ctxDirty.has(p.coin)) continue;
      const c = this.hl.ctx(p.coin);
      if (c && this._isStale(c.src, c.t, this.opt.ctxStaleMs)) this._ctxDirty.add(p.coin);
    }
    if (!this._ctxDirty.size) return;
    const out = {};
    for (const c of this._ctxDirty) {
      const x = this._ctxOne(c);
      if (!x) continue;
      out[c] = x;
      if (x.stale) sent.add(c); else sent.delete(c);
    }
    this._ctxDirty.clear();
    if (Object.keys(out).length) this.emit('ctx', out);
  }

  // ---------------------------------------------------------------- subscriptions management
  /** Coins streaming activeAssetCtx (~1 msg/s each): the watchlist / visible universe. */
  watch(coins) { this._watchSet = this.hl.watch(coins); return this._watchSet; }
  /** Coins streaming bbo (~10 msg/s each) and l2Book: the selected coin and open positions. */
  focus(coins) {
    const list = (Array.isArray(coins) ? coins : [coins]).filter(Boolean);
    const set = this.hl.focus(list);
    for (const [c, u] of this._bookUnsubs) if (!set.includes(c)) { u(); this._bookUnsubs.delete(c); this._books.delete(c); }
    // Focus books feed the risk engine's depth check (≤ 10 s old): WS l2Book topped up over REST every 5 s.
    for (const c of set) if (!this._bookUnsubs.has(c)) this._bookUnsubs.set(c, this.hl.watchBook(c, (b) => this._books.set(c, b), { restMs: 5000 }));
    for (const c of set) this._spot.set(c, this.now());
    this._applySpotWatch();
    return set;
  }
  /** Assets whose spot quotes stream on Coinbase/Kraken/Binance.US for cross-venue comparison. */
  watchSpot(assets) { for (const a of assets || []) this._spot.set(a, this.now()); this._applySpotWatch(); }
  _applySpotWatch() {
    const keep = new Set(this.opt.defaultSpot);
    const recent = [...this._spot.entries()].sort((a, b) => b[1] - a[1]).slice(0, this.opt.maxSpot).map(([a]) => a);
    for (const a of recent) keep.add(a);
    for (const [a] of this._spot) if (!keep.has(a)) this._spot.delete(a);
    for (const v of ['cb', 'kr', 'bus']) {
      if (!this.registry.hasVenue(v)) continue;
      const markets = [...keep].map((a) => this.registry.marketFor(v, a)).filter(Boolean).map((m) => m.market);
      this.venues[v].watchQuotes(markets);
    }
  }

  // ---------------------------------------------------------------- data API
  universe() {
    let cg = null;
    if (this._global && this._global.assetMap) {
      const map = this._global.assetMap() || {};
      cg = new Map();
      for (const [coin, m] of Object.entries(map)) {
        const base = this.registry.perp(coin)?.base || coin;
        cg.set(base.toUpperCase(), { id: m.id, mcapUsd: m.mcapUsd ?? null, rank: m.rank ?? null, categories: m.categories || [] });
      }
    }
    return this.registry.universe(cg);
  }

  /** Raw Hyperliquid meta (universe + marginTables) for the risk engine's liquidation maths. */
  meta() { return this.hl.state.meta || null; }
  marginTiers(coin) { return this.registry.marginTiers(coin); }

  // A value is stale when it is older than its limit, or when it came from the Hyperliquid socket and
  // that socket is no longer live (beyond a short grace): a dropped stream never keeps looking fresh.
  _isStale(feed, t, maxAge, now = this.now()) {
    const age = now - t;
    if (age > maxAge) return true;
    if (feed && feed.startsWith('hl-ws') && this.hl.socket.state !== 'live' && age > this.opt.wsDownGraceMs) return true;
    return false;
  }

  /**
   * { [coin]: { p, t, src: 'hl', feed, stale } } freshest observation per live perp. `feed` names the
   * Hyperliquid source: 'hl-ws bbo' | 'hl-ws activeAssetCtx' | 'hl-ws allMids' | 'hl-rest metaAndAssetCtxs'.
   */
  mids() {
    const now = this.now(); const out = {};
    for (const p of this.registry.perps()) {
      const m = this.hl.mid(p.coin);
      if (m) out[p.coin] = { p: m.p, t: m.t, src: 'hl', feed: m.src, stale: this._isStale(m.src, m.t, this.opt.midStaleMs, now) };
    }
    return out;
  }
  numericMids() { const out = {}; for (const [k, v] of Object.entries(this.mids())) if (!v.stale) out[k] = v.p; return out; }

  _ctxOne(coin) {
    const c = this.hl.ctx(coin);
    if (!c) return null;
    const p = this.registry.perp(coin);
    return { ...c, src: 'hl', feed: c.src, maxLev: p ? p.maxLev : c.maxLev ?? null, stale: this._isStale(c.src, c.t, this.opt.ctxStaleMs) };
  }
  ctx() {
    const out = {};
    for (const p of this.registry.perps()) { const x = this._ctxOne(p.coin); if (x) out[p.coin] = x; }
    return out;
  }

  /** Quotes for an asset across venues, each with `stale`, its quote currency and USD conversion. */
  // `mult` converts a venue price to Hyperliquid units (HL kPEPE = 1000 PEPE); `usd` is in HL units too.
  quotes(asset) {
    const isNew = !this._spot.has(asset);
    this._spot.set(asset, this.now());
    if (isNew) this._applySpotWatch(); // starts streaming spot quotes for this asset; values arrive shortly
    const now = this.now(); const out = [];
    const add = (q, mult, v) => {
      if (!q) return;
      const sock = this.venues[v].socket;
      const maxAge = v === 'hl' && q.src !== 'hl-ws bbo' ? this.opt.midStaleMs : this.opt.quoteStaleMs;
      const stale = now - q.t > maxAge || sock.state !== 'live';
      const fx = this.registry.fx(q.quote, now);
      out.push({ ...q, a: asset, mult, stale, usd: fx ? q.p * mult * fx.rate : null, fx: fx ? { quote: q.quote, rate: fx.rate, src: fx.src, t: fx.t, stale: fx.stale } : null });
    };
    if (this.registry.isPerp(asset)) add(this.hl.quote(asset), 1, 'hl');
    for (const v of ['cb', 'kr', 'bus']) {
      const m = this.registry.marketFor(v, asset);
      if (m) add(this.venues[v].quote(m.market), m.scale, v);
    }
    return out;
  }

  /**
   * Cross-venue basis vs the Hyperliquid perp mid, in bps, after converting each venue's quote currency
   * (USDC, USDT) to USD with live stablecoin rates. Unconverted comparisons are flagged.
   */
  basis(asset) {
    const qs = this.quotes(asset);
    const ref = qs.find((q) => q.v === 'hl');
    if (!ref) return { asset, refPx: null, spreads: [], note: 'no Hyperliquid price' };
    const refUsd = ref.usd; // HL quotes in USDC
    const spreads = qs.filter((q) => q.v !== 'hl').map((q) => {
      const px = q.p * q.mult; // in HL units (kPEPE = 1000 PEPE)
      const converted = refUsd != null && q.usd != null;
      const bps = converted ? (q.usd / refUsd - 1) * 1e4 : (px / ref.p - 1) * 1e4;
      return { v: q.v, market: q.s, quote: q.quote, px: q.p, usdPx: q.usd, bps: Math.round(bps * 100) / 100, converted, stale: q.stale || ref.stale || !!(q.fx && q.fx.stale), t: q.t, suspect: Math.abs(bps) > 300 };
    });
    return { asset, ref: 'hl', refPx: ref.p, refQuote: 'USDC', refUsd, t: ref.t, stale: ref.stale, spreads, fx: { USDC: this.registry.fx('USDC'), USDT: this.registry.fx('USDT') } };
  }

  global() {
    if (!this._global) return { mcapUsd: null, mcapChgPct24h: null, volUsd24h: null, btcDom: null, ethDom: null, t: null, src: 'CoinGecko', stale: true, unavailable: 'global stats not started' };
    const v = this._global.global();
    if (!v) return { mcapUsd: null, mcapChgPct24h: null, volUsd24h: null, btcDom: null, ethDom: null, t: null, src: 'CoinGecko', stale: true, unavailable: 'no CoinGecko data yet' };
    return v;
  }

  feeds() {
    const out = [];
    for (const v of Object.values(this.venues)) for (const s of v.sockets) out.push(s.status());
    out.push(this.restFeeds.ctx.status());
    if (this._global && this._global.status) { try { out.push(...this._global.status()); } catch (e) { this.log('warn', `[market] global status: ${e.message}`); } }
    const cs = this.clock.status();
    const age = cs.syncedAt ? Date.now() - cs.syncedAt : null;
    out.push({ id: 'clock', name: `Exchange clock (${cs.source || 'unsynced'})`, kind: 'rest', state: cs.syncedAt ? (age < 45 * 60e3 ? 'live' : 'stale') : 'down', since: cs.syncedAt, lastMsgAt: cs.syncedAt, msgs: cs.samples, rate: 0, reconnects: 0, lastError: cs.syncedAt ? null : 'not synced', lagMs: null, offsetMs: cs.offsetMs, rttMs: cs.rttMs });
    return out;
  }

  status() {
    return { boot: this.bootState, listings: this.listings, clock: this.clock.status(), candles: this.candles.status(), watched: this.hl.watched(), focus: this.hl.focused(), spot: [...this._spot.keys()], http: this.http.stats ? this.http.stats() : null };
  }

  // ---------------------------------------------------------------- charts, trades, books
  history(key, tf, opts = {}) { return this.candles.history(key, tf, opts); }
  subscribe(key, tf, onBar) { return this.candles.subscribe(key, tf, onBar); }
  // One candle-service subscription per key emits each trade once on 'trade' and fans it out to the
  // key's subscribers; it is released with the last subscriber.
  subscribeTrades(key, onTrade) {
    if (!this._tradeKeys) this._tradeKeys = new Map();
    let e = this._tradeKeys.get(key);
    if (!e) {
      const subs = new Set();
      const unsub = this.candles.subscribeTrades(key, (tr) => {
        this.emit('trade', tr);
        for (const fn of subs) { try { fn(tr); } catch (err) { this.log('warn', `[market] trade subscriber ${key}: ${err.message}`); } }
      });
      e = { subs, unsub };
      this._tradeKeys.set(key, e);
    }
    const fn = (tr) => onTrade(tr);
    e.subs.add(fn);
    let done = false;
    return () => {
      if (done) return; done = true;
      e.subs.delete(fn);
      if (!e.subs.size && this._tradeKeys.get(key) === e) { this._tradeKeys.delete(key); e.unsub(); }
    };
  }
  /**
   * The most recent trades held for a key (deduplicated backfill + live stream), newest last, with the
   * coverage start so a UI can say "since hh:mm:ss". Starts the key's trade feed if needed.
   * → { trades: [Trade], from, note }
   */
  async recentTrades(key, { limit = 100 } = {}) {
    const { venue, market } = this.candles.parseKey(key);
    const f = this.candles._feed(key, venue, market);
    f.lastUsed = this.now();
    await f.start();
    const s = f.store;
    const n = Math.max(1, Math.min(1000, Math.floor(limit) || 100));
    return { trades: s.trades.slice(-n), from: s.from, note: f.backfillNote, gaps: s.gaps.length };
  }
  /**
   * Latest Hyperliquid book for a focus coin, only if its exchange time is ≤ 10 s old (null otherwise),
   * for the risk engine's depth check. `src` says whether it came from WS l2Book or the REST top-up.
   */
  book(asset) {
    const b = this._books.get(asset);
    return b && this.now() - b.t <= 10e3 ? b : null;
  }
  /**
   * Live order book for a market key, throttled to one update per bookThrottleMs, with imbalance
   * (top-10 bid qty - ask qty) / total and spread in bps. Coinbase uses the public level2_batch channel;
   * Hyperliquid's WS l2Book pushes only every ~12 s, so it is topped up from REST l2Book every 2 s
   * while watched (each book carries `src`).
   */
  watchBook(key, onBook) {
    const { venue, market } = this.candles.parseKey(key);
    let pending = null; let timer = null; let last = 0;
    const deliver = (b) => {
      last = Date.now();
      const top = (side) => side.slice(0, 10).reduce((s, x) => s + x[1], 0);
      const bq = top(b.bids), aq = top(b.asks);
      const bid = b.bids[0]?.[0], ask = b.asks[0]?.[0];
      const out = { ...b, imbalance: bq + aq > 0 ? (bq - aq) / (bq + aq) : null, spreadBps: bid && ask ? ((ask - bid) / ((ask + bid) / 2)) * 1e4 : null, stale: !venue.isLive() };
      try { onBook(out); } catch (e) { this.log('warn', `[market] book subscriber ${key}: ${e.message}`); }
    };
    const unsub = venue.watchBook(market, (b) => {
      if (Date.now() - last >= this.opt.bookThrottleMs && !timer) return deliver(b);
      pending = b;
      if (!timer) timer = setTimeout(() => { timer = null; const p = pending; pending = null; if (p) deliver(p); }, Math.max(0, this.opt.bookThrottleMs - (Date.now() - last)));
    });
    return () => { clearTimeout(timer); unsub(); };
  }

  // ---------------------------------------------------------------- funding history
  /**
   * Settled hourly funding for a coin since `from`: [{ t (hour), rate }]. Cached on disk under
   * dir/history/funding-<coin>.json as [[t, rate], ...] (the existing format) and topped up whenever
   * the newest settled hour is not cached (at most once a minute per coin).
   * The array also carries `coveredTo` (newest hour returned, null if none) and `expectedTo` (the
   * newest hour that can be settled now): when coveredTo < expectedTo, the newer hours are not
   * published yet or not fetched yet; they are unknown, never zero.
   * On a fetch failure it throws; err.partial holds what the cache covers and err.coveredTo its end,
   * so callers can show the gap instead of treating missing hours as zero funding.
   */
  async fundingHistory(coin, from) {
    if (!this._fundingInflight) this._fundingInflight = new Map();
    const key = `${coin}|${from}`;
    if (this._fundingInflight.has(key)) return this._fundingInflight.get(key);
    const p = this._fundingHistory(coin, from).finally(() => this._fundingInflight.delete(key));
    this._fundingInflight.set(key, p);
    return p;
  }

  async _fundingHistory(coin, from) {
    if (!/^[A-Za-z0-9:_-]{1,40}$/.test(coin)) throw new Error(`bad coin: ${coin}`);
    const hdir = path.join(this.dir || '.', 'history');
    fs.mkdirSync(hdir, { recursive: true });
    const file = path.join(hdir, `funding-${coin.replace(/[^\w]/g, '_')}.json`);
    let rows = [];
    if (fs.existsSync(file)) {
      try {
        rows = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!Array.isArray(rows) || rows.some((r) => !Array.isArray(r) || r.length < 2)) throw new Error('not an array of [t, rate]');
      } catch (e) {
        const q = `${file}.corrupt-${Date.now()}`;
        try { fs.renameSync(file, q); } catch { /* best effort */ }
        this.log('warn', `[market] funding cache ${path.basename(file)} unreadable (${e.message}); quarantined as ${path.basename(q)}`);
        rows = [];
      }
    }
    const byHour = new Map(rows.map(([t, r]) => [Math.floor(t / HOUR) * HOUR, [t, Number(r)]]));
    let changed = false; let error = null;
    const now = this.now();
    const pageLoop = async (start, end) => {
      let s = start; let pages = 0;
      while (s < end && pages < 60) {
        const page = await this.hl.fundingPage(coin, s, end);
        pages++;
        if (!Array.isArray(page) || !page.length) break;
        for (const r of page) { const h = Math.floor(r.time / HOUR) * HOUR; if (!byHour.has(h)) { byHour.set(h, [r.time, Number(r.fundingRate)]); changed = true; } }
        s = page[page.length - 1].time + 1;
        if (page.length < 500) break;
      }
    };
    if (!this._fundingKnown) this._fundingKnown = new Map(); // coin -> { firstHour, checkedHoles: Set }
    const known = this._fundingKnown.get(coin) || { firstHour: null, checkedHoles: new Set() };
    this._fundingKnown.set(coin, known);
    try {
      const hours = [...byHour.keys()].sort((a, b) => a - b);
      const first = hours[0]; const last = hours[hours.length - 1];
      if (first == null) { known.topUpAt = now; await pageLoop(from, now); }
      else {
        // Missing head (skipped once we know the coin has no earlier funding, e.g. listed later).
        if (first > from + HOUR && known.firstHour !== first) {
          await pageLoop(from, first - 1);
          const nowFirst = Math.min(...byHour.keys());
          if (nowFirst === first) known.firstHour = first;
        }
        // Holes inside the cache (an older run that stopped on an error): refetched once per process;
        // hours that are still missing afterwards are genuinely absent at the exchange.
        const lo = Math.floor(Math.max(from, first) / HOUR) * HOUR;
        let holeStart = null; let holes = 0;
        for (let h = lo; h <= last && holes < 20; h += HOUR) {
          if (!byHour.has(h)) { if (holeStart == null) holeStart = h; continue; }
          if (holeStart != null) {
            const id = `${holeStart}-${h}`;
            if (!known.checkedHoles.has(id)) { holes++; await pageLoop(holeStart, h - 1); known.checkedHoles.add(id); }
            holeStart = null;
          }
        }
        // Top up when the newest settled hour is missing. Funding settles on the hour and is published
        // shortly after, so the request is repeated at most once a minute until it appears.
        if (last < Math.floor(now / HOUR) * HOUR && now - (known.topUpAt ?? -Infinity) >= this.opt.fundingTopUpMs) {
          known.topUpAt = now;
          await pageLoop(last + 1, now);
        }
      }
    } catch (e) { error = e; }
    const all = [...byHour.values()].sort((a, b) => a[0] - b[0]);
    if (changed) {
      const tmp = `${file}.tmp-${process.pid}`;
      try { fs.writeFileSync(tmp, JSON.stringify(all)); fs.renameSync(tmp, file); }
      catch (e) { this.log('warn', `[market] funding cache write ${coin}: ${e.message}`); }
    }
    const out = all.filter(([t]) => t >= Math.floor(from / HOUR) * HOUR).map(([t, rate]) => ({ t: Math.floor(t / HOUR) * HOUR, rate }));
    if (error) {
      const err = new Error(`funding history ${coin} incomplete: ${error.message}`);
      err.partial = out; err.coveredTo = out.length ? out[out.length - 1].t : null; err.cause = error;
      throw err;
    }
    out.coveredTo = out.length ? out[out.length - 1].t : null;
    out.expectedTo = Math.floor(now / HOUR) * HOUR;
    return out;
  }
}

module.exports = { MarketHub, RestFeed, BOOT_STEPS };

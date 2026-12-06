// Candles for every market key and all 14 timeframes.
//
// How bars are built (never interpolated, never synthesised):
// - Native: the venue's own candles for that interval (REST for history, WS candle stream live).
// - Aggregated: exact OHLCV aggregation of the venue's real smaller bars (e.g. Coinbase 4h from 1h,
//   weekly bars from daily bars so every venue uses Monday 00:00 UTC weeks and calendar months).
// - Trade-built: sub-minute bars (and Coinbase live bars) from real trades only: REST recent-trades
//   backfill where the venue has it plus the live WS trade stream. A bucket with no trades has no bar.
//   In history(), a bucket not fully covered by trade data (before coverage start, or overlapping a feed
//   gap) has no bar; the live stream cannot take back a bar it already sent, so it re-sends such a bar
//   flagged `partial: true, gap: true`, and re-sends a closed bar `corrected: true` when trades recovered
//   late (REST gap fill) land in it. A bucket the venue socket was not live for (an outage) is sent
//   `partial: true, feedDown: true` until recovered trades land in it; buckets touched by an outage are
//   kept so the recovered trades correct them however long the outage lasted, and corrections are
//   re-sent at most once per bucket per timer tick (DATA-CB-OUTAGE-CLOSED-BAR).
// Bucket boundaries and closed/forming flags use clock.serverNow() (exchange time).
const EventEmitter = require('events');
const clock = require('../net/clock');

const TFS = ['1s', '5s', '15s', '30s', '1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'];
const TF_MS = { '1s': 1e3, '5s': 5e3, '15s': 15e3, '30s': 30e3, '1m': 6e4, '3m': 18e4, '5m': 3e5, '15m': 9e5, '30m': 18e5, '1h': 36e5, '4h': 144e5, '1d': 864e5, '1w': 6048e5, '1M': 2592e6 /* nominal 30 d; real months use the calendar */ };
const SUB_MINUTE = new Set(['1s', '5s', '15s', '30s']);
const WEEK_OFFSET = 4 * 864e5; // 1970-01-01 was a Thursday; ISO weeks start on Monday (1970-01-05).
const VENUE_NAMES = { hl: 'Hyperliquid', cb: 'Coinbase', kr: 'Kraken', bus: 'Binance.US', us: 'US stocks (Alpaca)' };

const isTf = (tf) => Object.prototype.hasOwnProperty.call(TF_MS, tf);
function bucketStart(t, tf) {
  if (tf === '1M') { const d = new Date(t); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1); }
  if (tf === '1w') return Math.floor((t - WEEK_OFFSET) / TF_MS['1w']) * TF_MS['1w'] + WEEK_OFFSET;
  const ms = TF_MS[tf];
  return Math.floor(t / ms) * ms;
}
function bucketEnd(start, tf) {
  if (tf === '1M') { const d = new Date(start); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); }
  return start + TF_MS[tf];
}
// Start of the bucket `n` buckets before the one containing t.
function bucketsBack(t, tf, n) {
  const s = bucketStart(t, tf);
  if (tf === '1M') { const d = new Date(s); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n, 1); }
  return s - n * TF_MS[tf];
}
// Whether bars of `base` tile buckets of `tf` exactly.
function divides(base, tf) {
  if (base === tf) return true;
  if (SUB_MINUTE.has(base) !== SUB_MINUTE.has(tf) && SUB_MINUTE.has(tf)) return false;
  if (tf === '1w' || tf === '1M') return base !== '1w' && base !== '1M' && TF_MS['1d'] % TF_MS[base] === 0;
  if (base === '1w' || base === '1M') return false;
  return TF_MS[tf] > TF_MS[base] && TF_MS[tf] % TF_MS[base] === 0;
}
const round12 = (x) => (Number.isFinite(x) ? +x.toPrecision(12) : x);
const iso = (t) => (t == null ? '?' : new Date(t).toISOString().replace('T', ' ').slice(0, 19) + ' UTC');
const fmtN = (n) => Number(n).toLocaleString('en-US');

// Exact aggregation of ordered, non-overlapping bars into `tf` buckets.
// A bucket is closed only when its end has passed and every constituent bar is closed.
// `coveredFrom`: source data start; buckets starting before it would be partial and are dropped.
function aggregate(bars, tf, { now = clock.serverNow(), coveredFrom = null } = {}) {
  const out = [];
  let cur = null;
  for (const b of bars) {
    const s = bucketStart(b.t, tf);
    if (coveredFrom != null && s < coveredFrom) continue;
    if (!cur || cur.t !== s) {
      if (cur) out.push(cur);
      cur = { t: s, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v, closed: b.closed !== false };
      if (b.n != null) cur.n = b.n;
      if (b.buyV != null) cur.buyV = b.buyV;
      cur._parts = 1;
      continue;
    }
    if (b.h > cur.h) cur.h = b.h;
    if (b.l < cur.l) cur.l = b.l;
    cur.c = b.c;
    cur.v += b.v;
    cur.closed = cur.closed && b.closed !== false;
    cur.n = cur.n != null && b.n != null ? cur.n + b.n : undefined;
    cur.buyV = cur.buyV != null && b.buyV != null ? cur.buyV + b.buyV : undefined;
    cur._parts++;
  }
  if (cur) out.push(cur);
  for (const b of out) {
    b.v = round12(b.v);
    if (b.buyV === undefined) delete b.buyV; else b.buyV = round12(b.buyV);
    if (b.n === undefined) delete b.n;
    b.closed = b.closed && bucketEnd(b.t, tf) <= now;
    delete b._parts;
  }
  return out;
}

// Bars from trades. Only buckets fully inside coverage (start >= from) and not overlapping a gap.
function barsFromTrades(trades, tf, { from = -Infinity, to = Infinity, now = clock.serverNow(), gaps = [] } = {}) {
  const out = [];
  let cur = null;
  const bad = (s) => {
    const e = bucketEnd(s, tf);
    return s < from || gaps.some((g) => s < g.to && g.from < e);
  };
  for (const tr of trades) {
    if (tr.t >= to) break;
    const s = bucketStart(tr.t, tf);
    if (!cur || cur.t !== s) {
      if (cur && !cur._bad) out.push(cur);
      cur = { t: s, o: tr.p, h: tr.p, l: tr.p, c: tr.p, v: tr.q, buyV: tr.side === 'buy' ? tr.q : 0, n: 1, _bad: bad(s) };
      continue;
    }
    if (tr.p > cur.h) cur.h = tr.p;
    if (tr.p < cur.l) cur.l = tr.p;
    cur.c = tr.p; cur.v += tr.q; cur.n++;
    if (tr.side === 'buy') cur.buyV += tr.q;
  }
  if (cur && !cur._bad) out.push(cur);
  for (const b of out) { delete b._bad; b.v = round12(b.v); b.buyV = round12(b.buyV); b.closed = bucketEnd(b.t, tf) <= now; }
  return out;
}

// ------------------------------------------------------------------ TradeStore
// Deduplicated, time-sorted trades for one market key with explicit coverage.
// Every trade with t >= `from` is present except inside recorded `gaps`.
// Retention: `retainMs` back from now, extended to a caller's `keepFrom` (an open sub-minute chart's
// oldest bucket) but never beyond `maxRetainMs`, and at most `maxTrades` trades.
const INTERNED = ['k', 'v', 's', 'a', 'side'];
class TradeStore {
  constructor({ key, retainMs = 30 * 60e3, maxRetainMs = 4 * 3600e3, maxTrades = 200000 } = {}) {
    Object.assign(this, { key, retainMs, maxRetainMs, maxTrades });
    this.trades = []; this.ids = new Set();
    this.from = null; this.gaps = [];
    this.dupes = 0; this.backfilled = 0; this.live = 0; this.liveSince = null; this.evicted = 0;
    this._strings = new Map(); // one shared copy of the per-market strings (k, s, a, ...) instead of one per trade
  }
  setCoverage(from) { this.from = from; }
  // Returns true if added (false for duplicates). Out-of-order trades are inserted in place.
  add(tr) {
    const id = tr.id;
    if (id != null && this.ids.has(id)) { this.dupes++; return false; }
    if (id != null) this.ids.add(id);
    for (const f of INTERNED) {
      const x = tr[f];
      if (typeof x !== 'string') continue;
      const y = this._strings.get(x);
      if (y !== undefined) tr[f] = y; else if (this._strings.size < 64) this._strings.set(x, x);
    }
    const a = this.trades;
    if (!a.length || tr.t >= a[a.length - 1].t) a.push(tr);
    else a.splice(this._upper(tr.t), 0, tr);
    return true;
  }
  addMany(list) { let n = 0; for (const tr of list) if (this.add(tr)) n++; return n; }
  addGap(from, to, reason) {
    if (!(to > from)) return;
    this.gaps.push({ from, to, reason });
    if (this.gaps.length > 200) this.gaps.splice(0, this.gaps.length - 200);
  }
  // first index with t > x
  _upper(x) { let lo = 0, hi = this.trades.length; while (lo < hi) { const m = (lo + hi) >> 1; if (this.trades[m].t <= x) lo = m + 1; else hi = m; } return lo; }
  // first index with t >= x
  _lower(x) { let lo = 0, hi = this.trades.length; while (lo < hi) { const m = (lo + hi) >> 1; if (this.trades[m].t < x) lo = m + 1; else hi = m; } return lo; }
  range(from, to = Infinity) { return this.trades.slice(this._lower(from), to === Infinity ? undefined : this._lower(to)); }
  gapsIn(from, to) { return this.gaps.filter((g) => g.from < to && g.to > from); }
  first() { return this.trades[0] || null; }
  last() { return this.trades[this.trades.length - 1] || null; }
  // Drops trades older than the retention window; coverage (`from`) moves forward with them.
  trim(now, keepFrom = null) {
    let minT = now - this.retainMs;
    if (keepFrom != null && keepFrom < minT) minT = keepFrom;
    minT = Math.max(minT, now - this.maxRetainMs);
    const a = this.trades;
    let cut = this._lower(minT);
    if (a.length - cut > this.maxTrades) cut = a.length - this.maxTrades;
    if (cut <= 0) return 0;
    for (let i = 0; i < cut; i++) if (a[i].id != null) this.ids.delete(a[i].id);
    // Coverage restarts after the evicted trades. If every trade went, it restarts at the window start
    // (nothing between the old trades and minT was missed: the store still covered it). When the cut
    // lands inside a run of trades sharing one ms, coverage starts just after that ms.
    let newFrom;
    if (cut >= a.length) newFrom = Math.max(minT, a[a.length - 1].t + 1);
    else newFrom = a[cut].t === a[cut - 1].t ? a[cut].t + 1 : Math.max(a[cut - 1].t + 1, Math.min(minT, a[cut].t));
    a.splice(0, cut);
    this.evicted += cut;
    this.from = Math.max(this.from ?? -Infinity, newFrom);
    this.gaps = this.gaps.filter((g) => g.to > this.from);
    return cut;
  }
}

// ------------------------------------------------------------------ TradeFeed
// One per market key: live venue trade stream + REST backfill into a TradeStore.
class TradeFeed {
  constructor({ venue, market, key, now, log, backfillMs }) {
    Object.assign(this, { venue, market, key, now, log, backfillMs });
    // Venues without a trade-history API (Hyperliquid) cannot refetch evicted trades: keep them longer.
    this.store = new TradeStore(venue.caps && venue.caps.tradeRest === false ? { key, retainMs: 4 * 3600e3 } : { key });
    this.listeners = new Set();
    this.gapListeners = new Set(); // notified of every recorded gap (live series mark the buckets it touches)
    this.refs = 0; this.lastUsed = now();
    this.keepFrom = null; this.keepUntil = 0; // oldest time an open chart still needs (see keep())
    this.ready = null; this._buffer = []; this._backfilled = false;
    this.error = null; this.startedAt = null; this.backfillNote = '';
    this.seam = null; // REST backfill / live stream join: { lastRest, firstLive, missing, status }
  }
  // A sub-minute chart needs trades back to `from`; retention honours that until `until`.
  keep(from, until) {
    if (this.keepUntil > this.now() && this.keepFrom != null) this.keepFrom = Math.min(this.keepFrom, from);
    else this.keepFrom = from;
    this.keepUntil = Math.max(this.keepUntil, until);
  }
  _onGap(g) {
    this.store.addGap(g.from, g.to, g.reason);
    this.log && this.log('warn', `${this.key}: trade feed gap ${iso(g.from)} -> ${iso(g.to)} (${g.reason})`);
    for (const fn of this.gapListeners) { try { fn(g); } catch (e) { this.log && this.log('warn', `${this.key}: gap listener error ${e.message}`); } }
  }
  start(minFrom) {
    if (this.ready) return this.ready;
    this.startedAt = this.now();
    let snapshotResolve;
    const snapshot = new Promise((r) => { snapshotResolve = r; });
    this._unsub = this.venue.subscribeTrades(this.market, (tr) => this._onLive(tr), {
      onSnapshot: (trades) => snapshotResolve(trades),
      onGap: (g) => this._onGap(g),
    });
    this.ready = this._backfill(minFrom, snapshot).catch((e) => {
      // Backfill failed: coverage starts now (live stream only), and the note says so.
      this.error = e.message;
      this.store.setCoverage(this.startedAt);
      this.backfillNote = `backfill failed (${e.message}); live trades only`;
      this._flush();
    });
    return this.ready;
  }
  async _backfill(minFrom, snapshot) {
    const now = this.now();
    const from = Math.min(minFrom ?? Infinity, now - this.backfillMs);
    if (this.venue.caps.tradeRest) {
      const r = await this.venue.fetchTrades(this.market, { from, to: now });
      this.store.addMany(r.trades);
      this.store.backfilled += r.trades.length;
      this.store.setCoverage(r.from);
      // A forward-paging backfill that hit its page limit leaves a hole before the live stream began.
      if (r.to < this.startedAt) this.store.addGap(r.to, this.startedAt, 'backfill page limit');
      this.backfillNote = `REST backfill ${fmtN(r.trades.length)} trades`;
      // Newest trade the REST endpoint knew about: the live stream must continue from the next id.
      let lastRest = r.last || null;
      for (const tr of r.trades) if (tr.id != null && (!lastRest || tr.id > lastRest.id)) lastRest = { id: tr.id, t: tr.t };
      this._lastRest = lastRest;
    } else {
      // No trade-history API (Hyperliquid): the WS snapshot of the latest trades is the backfill.
      const timeout = new Promise((r) => setTimeout(() => r(null), 8000).unref?.());
      const snap = await Promise.race([snapshot, timeout]);
      if (snap && snap.length) {
        this.store.addMany(snap);
        this.store.backfilled += snap.length;
        this.store.setCoverage(snap[0].t + 1); // trades sharing the first ms may be cut off: start after it
        this.backfillNote = `WS snapshot ${snap.length} trades`;
      } else {
        this.store.setCoverage(this.startedAt);
        this.backfillNote = 'no snapshot received; live trades only';
      }
    }
    this._flush();
  }
  _flush() {
    this._backfilled = true;
    if (this.store.liveSince == null) this.store.liveSince = this.startedAt;
    const buf = this._buffer; this._buffer = [];
    this._joinSeam(buf);
    for (const tr of buf) this._ingest(tr);
  }
  // On venues whose trade ids are contiguous per market (Coinbase, Kraken, Binance.US), the REST
  // backfill and the live stream must meet without a hole: REST can lag the stream by seconds.
  //  - a live trade already arrived: ids between the newest REST trade and the first live trade newer
  //    than it are recovered by id over REST (the venue retries while REST catches up, or reports a gap);
  //  - nothing live yet: the venue's own gap detector is seeded with the newest REST trade, so the first
  //    live trade is checked against it.
  _joinSeam(buf) {
    const lastRest = this._lastRest; this._lastRest = null;
    const v = this.venue;
    if (!lastRest || !v.caps || !v.caps.contiguousIds) return;
    let firstLive = null;
    for (const tr of buf) if (tr.id != null && tr.id > lastRest.id && (!firstLive || tr.id < firstLive.id)) firstLive = tr;
    if (!firstLive) {
      if (v.seedLastTrade) v.seedLastTrade(this.market, lastRest);
      this.seam = { lastRest: lastRest.id, firstLive: null, missing: 0, status: 'venue gap detector seeded' };
      return;
    }
    const missing = firstLive.id - lastRest.id - 1;
    this.seam = { lastRest: lastRest.id, firstLive: firstLive.id, missing, status: missing > 0 ? 'recovering' : 'contiguous' };
    if (missing > 0 && v.fillTrades) {
      this.log && this.log('info', `${this.key}: REST backfill ends at id ${lastRest.id}, live stream starts at ${firstLive.id}; recovering ${missing} trades`);
      v.fillTrades(this.market, lastRest, { id: firstLive.id, t: firstLive.t })
        .then((n) => { this.seam.status = `recovered ${n}`; }, (e) => { this.seam.status = `failed: ${e.message}`; });
    } else if (missing > 0) {
      this._onGap({ from: lastRest.t, to: firstLive.t, reason: `ids ${lastRest.id + 1}-${firstLive.id - 1} between REST backfill and live stream not recoverable` });
    }
  }
  _onLive(tr) {
    if (!this._backfilled) { this._buffer.push(tr); return; }
    this._ingest(tr);
  }
  _ingest(tr) {
    if (!this.store.add(tr)) return;
    this.store.live++;
    for (const fn of this.listeners) { try { fn(tr); } catch (e) { this.log && this.log('warn', `${this.key}: trade listener error ${e.message}`); } }
  }
  // Extends coverage further back (scroll-back) on venues with a trade-history API.
  async extendBack(from) {
    if (this._extending) await this._extending.catch(() => {});
    if (!this.venue.caps.tradeRest || this.store.from == null || from >= this.store.from) return false;
    const to = this.store.from;
    this._extending = this.venue.fetchTrades(this.market, { from, to, anchor: this.store.first() });
    try {
      const r = await this._extending;
      this.store.addMany(r.trades);
      this.store.backfilled += r.trades.length;
      // Coverage only moves back if the fetched block [r.from, r.to) reaches the current coverage start
      // (or was paged by trade id from our oldest trade, which makes it contiguous by construction).
      const reaches = r.contiguous === true || r.to >= to;
      if (reaches) this.store.setCoverage(Math.min(this.store.from, r.from));
      return reaches;
    } finally { this._extending = null; }
  }
  stop() { try { this._unsub && this._unsub(); } catch { /* venue gone */ } this._unsub = null; }
  status() {
    const s = this.store;
    return { key: this.key, from: s.from, trades: s.trades.length, live: s.live, backfilled: s.backfilled, dupes: s.dupes, gaps: s.gaps.length, evicted: s.evicted, refs: this.refs, error: this.error, note: this.backfillNote, seam: this.seam };
  }
}

// ------------------------------------------------------------------ LiveSeries
// Forming/closed bar stream for one key+tf. Sources:
//   'native'  — venue WS candles at tf
//   'agg-ws'  — venue WS candles at a smaller base tf, plus REST closed base bars seeding the bucket
//   'trades'  — bars from the TradeFeed (sub-minute, and venues without WS candles), seeded with REST
//               closed bars for the part of the bucket before the trade cut-over (`cut`).
// Trades mode keeps recently finalized buckets for `keepDoneMs`: a trade recovered late (REST gap
// fill, which can take seconds) re-emits that bucket's closed bar with `corrected: true`; a gap
// reported later re-emits it with `partial: true, gap: true`. Bars overlapping a recorded feed gap are
// always `partial: true, gap: true` (history() omits such buckets). Candle modes, and trades too late
// even for the retained buckets, are dropped and counted in `lateDropped`.
// Outages (trades mode, DATA-CB-OUTAGE-CLOSED-BAR): tick() watches the venue socket. While it is not
// live, the forming bucket (and the finalized one holding the last trade seen) is marked `feedDown`:
// its bar carries `partial: true, feedDown: true`, because trades in it may be missing. Buckets that
// overlap an outage are kept for `holdMs` (not `keepDoneMs`), and a recovered trade for an outage
// bucket that never got a bar creates it, so a REST gap fill after a long outage corrects every bar.
// The mark is cleared when a recovered trade (`recovered`: REST gap fill, or `snapshot`: replay on
// resubscribe) lands in the bucket; a fill that fails records a gap, which marks the bar `gap`. A bucket
// that gets no recovered trade keeps the mark (nothing proves it complete).
// Late trades do not re-send the bar one by one: the bucket is re-sent once on the next tick().
class LiveSeries extends EventEmitter {
  constructor({ key, tf, mode, baseTf, now, graceMs, isStale, gapsIn = null, keepDoneMs = 180e3, holdMs = 30 * 60e3 }) {
    super();
    Object.assign(this, { key, tf, mode, baseTf, now, graceMs, isStale, gapsIn, keepDoneMs, holdMs });
    this.outages = [];          // trades mode: [{ from, to }] spans the venue socket was not live (to: null while down)
    this._liveTick = null;      // last tick() at which the socket was live (outages are tracked once it has been)
    this._lastTradeT = null;    // newest trade time applied
    this._dirty = new Set();    // finalized buckets holding late trades not yet re-sent
    this.prunedTo = -Infinity;  // newest outage bucket dropped by the size bound (see _pruneDone)
    this.feedDownBars = 0;
    this.cur = null;            // { t, seed: [bars], base: Map(t -> bar), trade: partial bar | null, partial }
    this.done = new Map();      // trades mode: t -> finalized bucket (same shape), kept for late corrections
    this.finalT = -Infinity;    // buckets with t <= finalT are finalized
    this.lateDropped = 0; this.updates = 0; this.closedCount = 0; this.lastBarAt = null;
    this.corrected = 0; this.gapBars = 0;
    this.started = this.now(); this.note = '';
    this.cut = null;            // trades with t < cut are not part of any live bar ('trades' mode)
    this.tradesSeen = 0; this.preCut = 0;
  }
  get partial() { return !!(this.cur && this._isPartial(this.cur)); }
  _overlapsOutage(t) {
    if (!this.outages.length) return false;
    const e = bucketEnd(t, this.tf);
    return this.outages.some((o) => t < (o.to ?? Infinity) && o.from < e);
  }
  // Follows the venue socket (trades mode). Returns nothing; never throws.
  _trackFeed() {
    if (this.mode !== 'trades' || !this.isStale) return;
    let down;
    try { down = !!this.isStale(); } catch { return; }
    const now = this.now();
    const n = this.outages.length;
    let open = n && this.outages[n - 1].to == null ? this.outages[n - 1] : null;
    if (!down) {
      if (open) open.to = now;
      this._liveTick = now;
    } else if (this._liveTick != null) {
      if (!open) {
        // Trades can be missing from the last one received (a socket that stalls silently is only
        // reported stale later), looking back at most 60 s.
        const from = Math.max(this._liveTick - 60e3, Math.min(this._liveTick, this._lastTradeT ?? this._liveTick));
        open = { from, to: null };
        this.outages.push(open);
        if (!this.note.includes('feed outage')) this.note += '; feed outage(s): bars the socket was not live for are marked partial until recovered trades land';
        for (const c of this.done.values()) if (bucketEnd(c.t, this.tf) > from && !c.feedDown) { c.feedDown = true; this._reemit(c); }
      }
      if (this.cur && !this.cur.feedDown) { this.cur.feedDown = true; this._emit(); }
    }
    while (this.outages.length && this.outages[0].to != null && (this.outages[0].to < now - this.holdMs || this.outages.length > 50)) this.outages.shift();
  }
  // REST bars (closed) for the start of a bucket, plus optionally the REST forming base bar.
  // Candle modes key REST and WS bars by their base-bar time, so the same base bar is never counted twice
  // and a WS update (fresher) always wins over the REST copy. Trades mode keeps REST bars separately:
  // they cover only the part of the bucket before the trade cut-over.
  seed(t, bars) {
    const c = this.cur && this.cur.t === t ? this.cur : this.done.get(t);
    if (!c) return;
    for (const b of bars) {
      if (bucketStart(b.t, this.tf) !== t) continue;
      if (this.mode === 'trades') c.seed.push(b);
      else if (!c.base.has(b.t)) c.base.set(b.t, b);
    }
    c.seed.sort((a, b) => a.t - b.t);
    if (c === this.cur) this._emit(); else this._reemit(c, 'corrected');
  }
  // Marks a bucket incomplete (seed or start failure) and re-emits it.
  markPartial(t, why) {
    const c = this.cur && this.cur.t === t ? this.cur : this.done.get(t);
    if (why && !this.note.includes(why)) this.note += `; ${why}`;
    if (!c) return;
    c.partial = true;
    if (c === this.cur) this._emit(); else this._reemit(c);
  }
  // A feed gap was recorded: every held bucket it overlaps is re-emitted marked partial.
  onGap(g) {
    if (!this.note.includes('feed gap')) this.note += '; feed gap(s) recorded: overlapping bars are marked partial';
    const hit = (c) => c.t < g.to && g.from < bucketEnd(c.t, this.tf);
    for (const c of this.done.values()) if (hit(c) && !c.gapEmitted) this._reemit(c);
    if (this.cur && hit(this.cur)) this._emit();
  }
  _open(t) { this.cur = { t, seed: [], base: new Map(), trade: null, partial: false, feedDown: this.mode === 'trades' && this._overlapsOutage(t) }; }
  _ensure(t) {
    if (t <= this.finalT) { this.lateDropped++; return false; }
    if (!this.cur) { this._open(t); return true; }
    if (t < this.cur.t) { this.lateDropped++; return false; }
    if (t > this.cur.t) { this._finalize(); this._open(t); }
    return true;
  }
  // WS candle update at tf ('native') or at baseTf ('agg-ws').
  onCandle(bar) {
    const t = bucketStart(bar.t, this.tf);
    if (!this._ensure(t)) return;
    this.cur.base.set(bar.t, bar); // latest update for that base bar replaces the previous one
    this._emit();
    if (this.mode === 'native' && bar.closed === true) this._finalize();
  }
  onTrade(tr) {
    // Trades before `cut` are covered by REST bars (or precede trade coverage): not part of any live bar.
    if (this.cut != null && tr.t < this.cut) { this.preCut++; return; }
    const t = bucketStart(tr.t, this.tf);
    let c;
    if (this.cur && t === this.cur.t) c = this.cur;
    else if (t > (this.cur ? this.cur.t : this.finalT)) { this._finalize(); this._open(t); c = this.cur; }
    else {
      // Late: the bucket was finalized (or passed while empty). Recently finalized buckets are corrected.
      c = this.done.get(t);
      // ... or created: the bucket passed without a bar recently, or during a feed outage (the recovered
      // trades of a long outage are older than keepDoneMs). Never the series' first bucket (t < cut):
      // that one holds REST seed bars and exists already, or is gone for good.
      if (!c && this.mode === 'trades' && (bucketEnd(t, this.tf) >= this.now() - this.keepDoneMs || (this._overlapsOutage(t) && t > this.prunedTo && !(this.cut != null && t < this.cut)))) {
        c = { t, seed: [], base: new Map(), trade: null, partial: false, feedDown: this._overlapsOutage(t) };
        this.done.set(t, c);
      }
      if (!c) { this.lateDropped++; return; }
    }
    this.tradesSeen++;
    const b = c.trade;
    if (!b) c.trade = { oT: tr.t, cT: tr.t, o: tr.p, h: tr.p, l: tr.p, c: tr.p, v: tr.q, buyV: tr.side === 'buy' ? tr.q : 0, n: 1 };
    else {
      // Out-of-order trades are applied exactly (open/close by trade time).
      if (tr.t < b.oT) { b.o = tr.p; b.oT = tr.t; }
      if (tr.t >= b.cT) { b.c = tr.p; b.cT = tr.t; }
      if (tr.p > b.h) b.h = tr.p;
      if (tr.p < b.l) b.l = tr.p;
      b.v += tr.q; b.n++;
      if (tr.side === 'buy') b.buyV += tr.q;
    }
    if (this._lastTradeT == null || tr.t > this._lastTradeT) this._lastTradeT = tr.t;
    // A recovered trade landed in a bucket the socket was down for: the hole is being filled (a fill
    // that does not complete records a gap, which marks the bar again).
    if (c.feedDown && (tr.recovered === true || tr.snapshot === true)) c.feedDown = false;
    // A finalized bucket is re-sent once on the next tick(), not once per late trade: a REST gap fill
    // delivers thousands of trades in one go.
    if (c === this.cur) this._emit(); else this._dirty.add(c);
  }
  // Called by the service timer: finalizes the bucket once its end (+grace) has passed.
  tick() {
    this._trackFeed();
    if (this.cur && this.now() >= bucketEnd(this.cur.t, this.tf) + this.graceMs) this._finalize();
    this._flushDirty();
    this._pruneDone();
  }
  _flushDirty() {
    if (!this._dirty.size) return;
    const list = [...this._dirty].sort((a, b) => a.t - b.t);
    this._dirty.clear();
    for (const c of list) if (c !== this.cur) this._reemit(c, 'corrected');
  }
  _pruneDone() {
    if (!this.done.size) return;
    const minEnd = this.now() - this.keepDoneMs;
    // Buckets touched by a remembered outage stay (their recovered trades may still arrive).
    for (const [t, c] of this.done) if (bucketEnd(t, this.tf) < minEnd && !this._dirty.has(c) && !this._overlapsOutage(t)) this.done.delete(t);
    // Bounded. More room while an outage is remembered (a long outage on a 1 s series holds one bucket
    // per second). A bucket dropped here can no longer be corrected exactly, so trades for it or
    // anything older are never used to start it again from nothing (`prunedTo`).
    const cap = this.outages.length ? 4000 : 400;
    if (this.done.size > cap) {
      const ts = [...this.done.keys()].sort((a, b) => a - b);
      for (const t of ts.slice(0, ts.length - cap)) { this.done.delete(t); if (this.outages.length && t > this.prunedTo) this.prunedTo = t; }
    }
  }
  current() { return this.cur ? this._compose(this.cur, false) : null; }
  _gap(c) { return !!(this.gapsIn && this.gapsIn(c.t, bucketEnd(c.t, this.tf)).length); }
  _isPartial(c) { return c.partial || !!c.feedDown || this._gap(c); }
  _compose(c, final) {
    const parts = [...c.seed, ...[...c.base.values()].sort((a, b) => a.t - b.t)];
    if (c.trade) { const { oT, cT, ...tb } = c.trade; parts.push({ ...tb, t: oT }); }
    if (!parts.length) return null;
    const [bar] = aggregate(parts.map((p) => ({ ...p, closed: true })), this.tf, { now: final ? Infinity : -Infinity });
    bar.t = c.t;
    bar.closed = !!final;
    const gap = this._gap(c);
    if (c.partial || gap || c.feedDown) bar.partial = true;
    if (gap) bar.gap = true;
    if (c.feedDown) bar.feedDown = true;
    return bar;
  }
  _emit() {
    const bar = this._compose(this.cur, false);
    if (!bar) return;
    this.updates++; this.lastBarAt = this.now();
    this.emit('bar', bar);
  }
  // Re-sends the closed bar of an already finalized bucket (late trade or newly known gap).
  _reemit(c, kind) {
    const bar = this._compose(c, true);
    if (!bar) return;
    if (kind === 'corrected') { bar.corrected = true; this.corrected++; }
    if (bar.gap && !c.gapEmitted) { c.gapEmitted = true; this.gapBars++; } else if (kind !== 'corrected' && !bar.partial) return;
    if (bar.feedDown && !c.feedDownEmitted) { c.feedDownEmitted = true; this.feedDownBars++; }
    this.lastBarAt = this.now();
    this.emit('bar', bar);
  }
  _finalize() {
    if (!this.cur) return;
    const c = this.cur;
    const bar = this._compose(c, true);
    this.finalT = c.t;
    this.cur = null;
    if (this.mode === 'trades') { this.done.set(c.t, c); this._pruneDone(); }
    if (bar) {
      if (bar.gap) { c.gapEmitted = true; this.gapBars++; }
      if (bar.feedDown) { c.feedDownEmitted = true; this.feedDownBars++; }
      this.closedCount++; this.lastBarAt = this.now(); this.emit('bar', bar);
    }
  }
  status() {
    return { key: this.key, tf: this.tf, mode: this.mode, baseTf: this.baseTf, lateDropped: this.lateDropped, corrected: this.corrected, gapBars: this.gapBars, feedDownBars: this.feedDownBars, outages: this.outages.length, updates: this.updates, closed: this.closedCount, lastBarAt: this.lastBarAt, since: this.started, stale: !!(this.isStale && this.isStale()), partial: this.partial, subscribers: this.listenerCount('bar'), note: this.note };
  }
}

// ------------------------------------------------------------------ CandleService
// venues: { hl, cb, kr, bus } each with:
//   caps: { restTfs: [tf], wsTfs: [tf], restMax, tradeRest: bool, historyNote? }
//   fetchBars(market, tf, { start, end }) -> [{ t,o,h,l,c,v,n?,buyV? }] ascending, t in [start, end]
//   fetchTrades(market, { from, to }) -> { trades, from }         (tradeRest venues)
//   subscribeTrades(market, onTrade, { onSnapshot, onGap }) -> unsubscribe
//   subscribeCandles(market, tf, onBar) -> unsubscribe              (wsTfs)
//   isLive() -> boolean (socket state)
class CandleService {
  constructor({ venues, log = () => {}, now = clock.serverNow, backfillMs = 15 * 60e3, graceMs = 1500, candleGraceMs = 3000, maxPages = 20, barThrottleMs = 250, feedIdleMs = 10 * 60e3 }) {
    Object.assign(this, { venues, log, now, backfillMs, graceMs, candleGraceMs, maxPages, barThrottleMs, feedIdleMs });
    this.feeds = new Map();   // key -> TradeFeed
    this.series = new Map();  // `${key}|${tf}` -> { series, cleanup }
    this._timer = setInterval(() => this._tick(), 250);
    if (this._timer.unref) this._timer.unref();
    this._trimTimer = setInterval(() => this._trim(), 30e3);
    if (this._trimTimer.unref) this._trimTimer.unref();
  }

  parseKey(key) {
    const m = /^(hl|cb|kr|bus|us):(.+)$/.exec(String(key || ''));
    if (!m) throw new Error(`bad market key: ${key}`);
    const venue = this.venues[m[1]];
    if (!venue) throw new Error(`venue ${m[1]} not available`);
    return { v: m[1], venue, market: m[2] };
  }

  // Which source builds `tf` on a venue: { hist: {kind, base}, live: {kind, base} }.
  plan(venue, tf) {
    if (!isTf(tf)) throw new Error(`bad timeframe: ${tf}`);
    const rest = venue.caps.restTfs, ws = venue.caps.wsTfs || [];
    const largest = (list) => list.filter((b) => divides(b, tf)).sort((a, b) => TF_MS[b] - TF_MS[a])[0] || null;
    if (SUB_MINUTE.has(tf)) return { hist: { kind: 'trades' }, live: { kind: 'trades' } };
    const hist = rest.includes(tf) ? { kind: 'native', base: tf } : (largest(rest) ? { kind: 'agg', base: largest(rest) } : { kind: 'trades' });
    let live;
    if (ws.includes(tf)) live = { kind: 'native', base: tf };
    else if (largest(ws)) live = { kind: 'agg-ws', base: largest(ws) };
    else live = { kind: 'trades', base: null };
    return { hist, live };
  }

  sourceLabel(v, venue, market, key, feed, note) {
    const disp = v === 'hl' ? `${market}-PERP` : market;
    return { venue: venue.name || VENUE_NAMES[v], market: disp, key, feed, note };
  }

  // ---------------------------------------------------------------- history
  async history(key, tf, { before, limit = 500, priority } = {}) {
    const { v, venue, market } = this.parseKey(key);
    limit = Math.max(1, Math.min(5000, Math.floor(limit) || 500));
    const plan = this.plan(venue, tf);
    const now = this.now();
    const end = before != null ? Math.min(before, now + TF_MS[tf]) : now + 1; // exclusive
    if (plan.hist.kind === 'trades') return this._historyTrades(v, venue, market, key, tf, end, limit, before != null);
    // UI-2: a long window on a long timeframe (1000 monthly bars = 83 years) reaches before 1970.
    // No venue has data there and Binance.US answers a negative startTime with HTTP 400: clamp to 0.
    const start = Math.max(0, bucketsBack(end - 1, tf, limit - 1));
    const base = plan.hist.base;
    const { bars: raw, exhausted, requests } = await this._fetchRange(venue, market, base, base === tf ? start : bucketStart(start, tf), end, priority);
    let bars;
    let note;
    const rangeNote = (bs) => (bs.length ? `${iso(bs[0].t)} -> ${iso(bs[bs.length - 1].t)}` : 'no bars');
    if (plan.hist.kind === 'native') {
      bars = raw.filter((b) => b.t >= start && b.t < end).map((b) => ({ ...b, closed: bucketEnd(b.t, tf) <= now }));
      note = `${venue.name} ${tf} candles (native, ${requests} request${requests === 1 ? '' : 's'}); ${fmtN(bars.length)} bars ${rangeNote(bars)}`;
    } else {
      const firstT = raw.length ? raw[0].t : null;
      // The first bucket is only complete if the base data starts exactly at its boundary.
      const coveredFrom = firstT == null ? null : (bucketStart(firstT, tf) === firstT ? firstT : bucketEnd(bucketStart(firstT, tf), tf));
      bars = aggregate(raw.map((b) => ({ ...b, closed: bucketEnd(b.t, base) <= now })), tf, { now, coveredFrom })
        .filter((b) => b.t >= start && b.t < end);
      const why = (tf === '1w' || tf === '1M') ? (tf === '1w' ? 'weeks start Monday 00:00 UTC' : 'calendar months, UTC') : `${venue.name} has no native ${tf}`;
      note = `${tf} aggregated exactly from ${fmtN(raw.length)} ${venue.name} ${base} candles (${why}); ${fmtN(bars.length)} bars ${rangeNote(bars)}`;
    }
    if (bars.length > limit) bars = bars.slice(bars.length - limit);
    const last = bars[bars.length - 1];
    if (last && !last.closed) note += '; last bar forming';
    if (venue.caps.historyNote && exhausted) note += `; ${venue.caps.historyNote}`;
    // DATA-CB-CANDLE-VS-TAPE: where live bars come from trades but history from the venue's candles, say
    // that the two sources can disagree (measured on Coinbase), so a bar changing after a reload is explained.
    if (venue.caps.candleVsTapeNote && this.plan(venue, tf).live.kind === 'trades') note += `; ${venue.caps.candleVsTapeNote}`;
    const feed = plan.hist.kind === 'native' ? `${venue.name} REST ${tf} candles` : `${venue.name} REST ${base} candles, aggregated`;
    return {
      bars, complete: bars.length >= limit || exhausted, more: !exhausted && bars.length > 0,
      note, source: this.sourceLabel(v, venue, market, key, feed + this._liveFeedLabel(venue, tf), note), tf, key,
    };
  }

  _liveFeedLabel(venue, tf) {
    const p = this.plan(venue, tf).live;
    if (p.kind === 'native') return ` + WS ${tf} candle`;
    if (p.kind === 'agg-ws') return ` + WS ${p.base} candle (aggregated)`;
    return ' + WS trades';
  }

  // Pages backwards through REST bars of `tf` covering [start, end).
  async _fetchRange(venue, market, tf, start, end, priority) {
    const max = venue.caps.restMax;
    const g = TF_MS[tf];
    start = Math.max(0, start); // never ask a venue for time before the epoch (UI-2)
    let hi = end; let out = []; let exhausted = false; let requests = 0;
    while (hi > start && requests < this.maxPages) {
      const lo = Math.max(start, hi - max * g);
      const page = await venue.fetchBars(market, tf, { start: lo, end: hi - 1, ...(priority ? { priority } : {}) });
      requests++;
      const inRange = page.filter((b) => b.t >= lo && b.t < hi);
      out = inRange.concat(out);
      if (!inRange.length) { exhausted = true; break; }
      // The venue keeps less history than asked (retention or listing date). Venues that omit
      // empty intervals (Coinbase) are only treated as exhausted on an empty page.
      if (inRange[0].t > lo + g * 2 && venue.caps.sparse !== true) { exhausted = true; break; }
      hi = lo;
    }
    // de-duplicate by t (pages may overlap at the boundary)
    const seen = new Set(); out = out.filter((b) => (seen.has(b.t) ? false : (seen.add(b.t), true)));
    out.sort((a, b) => a.t - b.t);
    return { bars: out, exhausted, requests };
  }

  async _historyTrades(v, venue, market, key, tf, end, limit, scrolled) {
    const feed = this._feed(key, venue, market);
    feed.lastUsed = this.now();
    const want = bucketsBack(end - 1, tf, limit - 1);
    feed.keep(want, this.now() + this.feedIdleMs); // the chart may ask again (timeframe switch, reload)
    await feed.start(Math.max(want, this.now() - this.backfillMs));
    // Scroll-back (or a wider first request) pulls older trades from the venue's history API, a
    // bounded number of pages per call.
    if (feed.store.from != null && want < feed.store.from && venue.caps.tradeRest) {
      try { await feed.extendBack(want); } catch (e) { this.log('warn', `${key}: trade ${scrolled ? 'scroll-back' : 'backfill'} failed ${e.message}`); }
    }
    const s = feed.store;
    const now = this.now();
    let bars = barsFromTrades(s.range(Math.max(want, s.from ?? -Infinity), end), tf, { from: s.from ?? Infinity, to: end, now, gaps: s.gapsIn(want, end) });
    if (bars.length > limit) bars = bars.slice(bars.length - limit);
    const used = s.range(bars.length ? bars[0].t : end, end).length;
    const gaps = s.gapsIn(want, end);
    let note = `${tf} bars built from ${fmtN(used)} ${venue.name} trades since ${iso(s.from)} (${feed.backfillNote}; live stream since ${iso(s.liveSince)})`;
    if (gaps.length) note += `; ${gaps.length} feed gap${gaps.length > 1 ? 's' : ''} excluded (no bars in gaps)`;
    note += '; buckets without trades have no bar';
    if (!venue.caps.tradeRest) note += `; ${venue.name} has no trade-history API, so older sub-minute bars are unavailable`;
    const last = bars[bars.length - 1];
    if (last && !last.closed) note += '; last bar forming';
    const more = venue.caps.tradeRest && bars.length > 0;
    return {
      bars, complete: !gaps.length && (s.from != null && s.from <= want), more, note,
      source: this.sourceLabel(v, venue, market, key, `${venue.name} trades (REST backfill + WS)`, note), tf, key,
    };
  }

  // ---------------------------------------------------------------- trade feeds
  _feed(key, venue, market) {
    let f = this.feeds.get(key);
    if (!f) {
      f = new TradeFeed({ venue, market, key, now: this.now, log: this.log, backfillMs: this.backfillMs });
      this.feeds.set(key, f);
    }
    return f;
  }

  subscribeTrades(key, onTrade) {
    const { venue, market } = this.parseKey(key);
    const f = this._feed(key, venue, market);
    f.refs++;
    f.start();
    const fn = (tr) => onTrade(tr);
    f.listeners.add(fn);
    let done = false;
    return () => { if (done) return; done = true; f.listeners.delete(fn); f.refs--; f.lastUsed = this.now(); };
  }

  // ---------------------------------------------------------------- live bars
  subscribe(key, tf, onBar) {
    const { v, venue, market } = this.parseKey(key);
    if (!isTf(tf)) throw new Error(`bad timeframe: ${tf}`);
    const id = `${key}|${tf}`;
    let entry = this.series.get(id);
    if (!entry) { entry = this._startSeries(v, venue, market, key, tf); this.series.set(id, entry); }
    // Per-subscriber coalescing: forming updates at most every barThrottleMs; closed bars immediately.
    let pending = null; let lastSent = 0; let timer = null;
    const deliver = (bar) => { lastSent = Date.now(); try { onBar(bar); } catch (e) { this.log('warn', `${id}: bar subscriber error ${e.message}`); } };
    const fn = (bar) => {
      if (bar.closed) {
        if (pending && pending.t <= bar.t) { pending = null; clearTimeout(timer); timer = null; }
        deliver(bar);
        return;
      }
      if (Date.now() - lastSent >= this.barThrottleMs && !pending) { deliver(bar); return; }
      pending = bar;
      if (!timer) timer = setTimeout(() => { timer = null; const p = pending; pending = null; if (p) deliver(p); }, Math.max(0, this.barThrottleMs - (Date.now() - lastSent)));
    };
    entry.series.on('bar', fn);
    const cur = entry.series.current();
    if (cur) setImmediate(() => fn(cur));
    let done = false;
    const unsub = () => {
      if (done) return; done = true;
      clearTimeout(timer);
      entry.series.off('bar', fn);
      if (entry.series.listenerCount('bar') === 0) { entry.cleanup(); this.series.delete(id); }
    };
    unsub.status = () => entry.series.status();
    return unsub;
  }

  _startSeries(v, venue, market, key, tf) {
    const plan = this.plan(venue, tf).live;
    const isStale = () => !venue.isLive();
    const series = new LiveSeries({ key, tf, mode: plan.kind, baseTf: plan.base, now: this.now, graceMs: plan.kind === 'trades' ? this.graceMs : this.candleGraceMs, isStale });
    series.on('error', () => {});
    const cleanups = [];
    const now = this.now();
    const bStart = bucketStart(now, tf);
    if (plan.kind === 'native' || plan.kind === 'agg-ws') {
      cleanups.push(venue.subscribeCandles(market, plan.base, (bar) => series.onCandle(bar)));
      series.note = plan.kind === 'native' ? `${venue.name} WS ${tf} candles` : `${venue.name} WS ${plan.base} candles aggregated to ${tf}`;
      // Seed: REST bars from the bucket start (closed ones plus the forming base bar) so the forming
      // bar is right before the first WS update arrives (quiet markets may not update for minutes).
      series._ensure(bStart);
      this._seed(venue, market, bStart, bucketStart(now, plan.base), plan.base, true)
        .then((bars) => series.seed(bStart, bars))
        .catch((e) => { series.markPartial(bStart, `seed failed (${e.message}), first bar partial`); this.log('warn', `${key} ${tf}: seed failed ${e.message}`); });
    } else {
      // Trades: sub-minute buckets, or venues without WS candles (Coinbase).
      const sub = SUB_MINUTE.has(tf);
      // Use REST candles for completed minutes and trades from `cut`: a minute boundary at least 10 s
      // old, so the venue's candle for the minute before it is final.
      const cut = sub ? null : Math.max(bStart, bucketStart(now - 10e3, '1m'));
      const feed = this._feed(key, venue, market);
      feed.refs++;
      series.note = sub ? `built from ${venue.name} trades` : `${venue.name} REST candles to ${iso(cut)} + live trades`;
      // Feed gaps mark the bars they overlap (same rule as history(), which omits those buckets).
      series.gapsIn = (a, b) => feed.store.gapsIn(a, b);
      const onGap = (g) => series.onGap(g);
      feed.gapListeners.add(onGap);
      let unsubFeed = null; let stopped = false;
      cleanups.push(() => { stopped = true; feed.gapListeners.delete(onGap); if (unsubFeed) unsubFeed(); feed.refs--; feed.lastUsed = this.now(); });
      let first = bStart;
      (async () => {
        await feed.start(cut ?? undefined);
        const s = feed.store;
        if (!sub && venue.caps.tradeRest && (s.from == null || s.from > cut)) {
          try { await feed.extendBack(cut); } catch (e) { this.log('warn', `${key}: trade backfill to ${iso(cut)} failed ${e.message}`); }
        }
        if (stopped) return;
        // Attach the live listener and replay the stored trades in the same tick: nothing is missed or doubled.
        const fn = (tr) => series.onTrade(tr);
        feed.listeners.add(fn);
        unsubFeed = () => feed.listeners.delete(fn);
        if (sub) {
          // Start with the first bucket fully covered by trade data.
          const cur = bucketStart(this.now(), tf);
          first = cur;
          if (s.from != null && s.from <= cur) { series.cut = cur; series._ensure(cur); for (const tr of s.range(cur)) series.onTrade(tr); }
          else series.cut = bucketEnd(cur, tf);
        } else {
          series._ensure(bStart);
          series.cut = cut;
          if (s.from == null || s.from > cut) series.markPartial(bStart, `trade coverage starts ${iso(s.from)}, first bar partial`);
          for (const tr of s.range(cut)) series.onTrade(tr);
          if (cut > bStart) {
            try { series.seed(bStart, await this._seed(venue, market, bStart, cut, '1m', false)); }
            catch (e) { series.markPartial(bStart, `seed failed (${e.message}), first bar partial`); this.log('warn', `${key} ${tf}: seed failed ${e.message}`); }
          }
        }
      })().catch((e) => { series.markPartial(first, `start failed (${e.message})`); this.log('warn', `${key} ${tf}: live start failed ${e.message}`); });
    }
    return { series, cleanup: () => { for (const c of cleanups) { try { c && c(); } catch { /* ignore */ } } } };
  }

  // Closed REST bars exactly covering [from, cut), largest native granularity first; with
  // `includeForming`, also the venue's current bar at `formingTf` (replaced by WS updates).
  async _seed(venue, market, from, cut, formingTf, includeForming) {
    const out = [];
    let cursor = from;
    const tfs = venue.caps.restTfs.filter((g) => !SUB_MINUTE.has(g) && g !== '1w' && g !== '1M').sort((a, b) => TF_MS[b] - TF_MS[a]);
    for (const g of tfs) {
      if (cursor >= cut) break;
      if (bucketStart(cursor, g) !== cursor) continue;
      const segEnd = bucketStart(cut, g);
      if (segEnd - cursor < TF_MS[g]) continue;
      const { bars } = await this._fetchRange(venue, market, g, cursor, segEnd);
      for (const b of bars) if (b.t >= cursor && b.t < segEnd) out.push({ ...b, closed: true });
      cursor = segEnd;
    }
    if (includeForming) {
      const fs = bucketStart(this.now(), formingTf);
      const page = await venue.fetchBars(market, formingTf, { start: fs, end: fs + TF_MS[formingTf] - 1 });
      const f = page.find((b) => b.t === fs);
      if (f) out.push({ ...f, closed: false });
    }
    return out.sort((a, b) => a.t - b.t);
  }

  // Timer callbacks never throw: one bad feed or series is logged and the others carry on.
  _tick() {
    try {
      for (const { series } of this.series.values()) { try { series.tick(); } catch (e) { this.log('warn', `${series.key} ${series.tf}: tick ${e.message}`); } }
    } catch (e) { this.log('warn', `candle tick: ${e.message}`); }
  }

  _trim() {
    let now;
    try { now = this.now(); } catch (e) { this.log('warn', `trade trim: clock ${e.message}`); return; }
    for (const [key, f] of [...this.feeds]) {
      try {
        f.store.trim(now, f.keepUntil > now ? f.keepFrom : null);
        if (f.refs <= 0 && now - f.lastUsed > this.feedIdleMs) { f.stop(); this.feeds.delete(key); }
      } catch (e) { this.log('warn', `${key}: trade trim ${e.message}`); }
    }
  }

  status() {
    return {
      series: [...this.series.values()].map((e) => e.series.status()),
      tradeFeeds: [...this.feeds.values()].map((f) => f.status()),
    };
  }

  stop() {
    clearInterval(this._timer); clearInterval(this._trimTimer);
    for (const e of this.series.values()) e.cleanup();
    this.series.clear();
    for (const f of this.feeds.values()) f.stop();
    this.feeds.clear();
  }
}

module.exports = { TFS, TF_MS, SUB_MINUTE, bucketStart, bucketEnd, bucketsBack, divides, aggregate, barsFromTrades, TradeStore, TradeFeed, LiveSeries, CandleService, iso };

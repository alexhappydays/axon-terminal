// Chart data source over the engine IPC, plus the small pure helpers the chart uses to keep
// its bar array consistent (timeframe table, market-key parsing, bar merging).
//
// dataSource interface (what chart.js consumes):
//   history(key, tf, { before, limit }) -> { bars, source, complete, note }
//   subscribe(key, tf, onBar)           -> unsubscribe()      live forming/closed bars
//   subscribeTrades(key, onTrades)      -> unsubscribe()      batches of normalized trades
//     unsubscribe.ready resolves { ok: true } or { ok: false, error } (never rejects)
//   funding(coin, days)                 -> [{ t, rate }]      settled hourly funding
//   oi(coin)                            -> [{ t, oiUsd }]     open interest from the recorder
//   feedState(key)                      -> { state, lastMsgAt, name } | null   (optional)
import { invoke as coreInvoke, bus as coreBus, state as coreState } from '../ui/core.js';

export const TIMEFRAMES = ['1s', '5s', '15s', '30s', '1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'];

const S = 1000, M = 60 * S, H = 60 * M, D = 24 * H;
// 1M is a calendar month; 30 d is only used for spacing estimates, never for bucket boundaries.
export const TF_MS = { '1s': S, '5s': 5 * S, '15s': 15 * S, '30s': 30 * S, '1m': M, '3m': 3 * M, '5m': 5 * M, '15m': 15 * M, '30m': 30 * M, '1h': H, '4h': 4 * H, '1d': D, '1w': 7 * D, '1M': 30 * D };
export const tfMs = (tf) => TF_MS[tf] || M;
export const isSubMinute = (tf) => tfMs(tf) < M;

/** Open time of the bar after the one opening at t (calendar-aware for 1M). */
export function nextBarTime(t, tf, steps = 1) {
  if (tf !== '1M') return t + tfMs(tf) * steps;
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + steps, d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes());
}

const VENUES = {
  hl: { name: 'Hyperliquid', label: (m) => `${m}-PERP` },
  cb: { name: 'Coinbase', label: (m) => m },
  kr: { name: 'Kraken', label: (m) => m },
  bus: { name: 'Binance.US', label: (m) => m },
  us: { name: 'US stocks', label: (m) => m },
};
const KEY_RE = /^(hl|cb|kr|bus|us):([A-Za-z0-9/_.\-]{1,32})$/;

/** 'hl:BTC' -> { venue: 'hl', market: 'BTC', venueName: 'Hyperliquid', label: 'BTC-PERP' } or null. */
export function parseKey(key) {
  const m = KEY_RE.exec(String(key || ''));
  if (!m) return null;
  const v = VENUES[m[1]];
  return { venue: m[1], market: m[2], venueName: v.name, label: v.label(m[2]), key: `${m[1]}:${m[2]}` };
}
export const isValidKey = (key) => KEY_RE.test(String(key || ''));

/**
 * A well-formed bar: finite t/OHLC, h >= max(o,c), l <= min(o,c), finite volume when present.
 * A relative tolerance of 1e-9 absorbs float rounding in venue decimal strings.
 */
export function isBar(b) {
  if (!b || !Number.isFinite(b.t) || !Number.isFinite(b.o) || !Number.isFinite(b.h) || !Number.isFinite(b.l) || !Number.isFinite(b.c)) return false;
  if (!Number.isFinite(b.v ?? 0)) return false;
  const eps = Math.max(Math.abs(b.h), Math.abs(b.l)) * 1e-9;
  return b.h + eps >= Math.max(b.o, b.c) && b.l - eps <= Math.min(b.o, b.c) && b.h >= b.l;
}

/**
 * Normalize a history response: drops malformed rows, sorts ascending, removes duplicate open
 * times (last one wins). Returns { bars, dropped } so the caller can report bad rows.
 */
export function cleanBars(rows) {
  const good = [];
  let dropped = 0;
  for (const r of rows || []) { if (isBar(r)) good.push(r); else dropped++; }
  good.sort((a, b) => a.t - b.t);
  const out = [];
  for (const b of good) {
    if (out.length && out[out.length - 1].t === b.t) { out[out.length - 1] = b; dropped++; } else out.push(b);
  }
  return { bars: out, dropped };
}

/** Merge an older page in front of the bars already loaded. Returns a new array; overlap keeps the newer copy. */
export function prependBars(bars, older) {
  if (!older.length) return bars;
  if (!bars.length) return older.slice();
  const first = bars[0].t;
  const head = older.filter((b) => b.t < first);
  return head.length ? head.concat(bars) : bars;
}

/**
 * Apply a live bar to the array in place.
 * Returns { kind: 'update' | 'append' | 'historical' | 'insert' | 'ignored', index }.
 *   update      same open time as the last bar
 *   append      newer than the last bar
 *   historical  replaces an existing older bar (late correction)
 *   insert      an older bar that was missing (the series needs a full reload)
 */
export function applyLiveBar(bars, bar) {
  if (!isBar(bar)) return { kind: 'ignored', index: -1 };
  const n = bars.length;
  if (!n || bar.t > bars[n - 1].t) { bars.push(bar); return { kind: 'append', index: n }; }
  if (bar.t === bars[n - 1].t) { bars[n - 1] = bar; return { kind: 'update', index: n - 1 }; }
  let lo = 0, hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].t === bar.t) { bars[mid] = bar; return { kind: 'historical', index: mid }; }
    if (bars[mid].t < bar.t) lo = mid + 1; else hi = mid - 1;
  }
  bars.splice(lo, 0, bar);
  return { kind: 'insert', index: lo };
}

/**
 * Merge bars fetched later (a REST tail refetch, or live bars buffered while history loaded) into
 * the array in place. Arrival order is kept. An existing bar is replaced when the newer copy is
 * closed, or when the existing one is not closed and the newer copy has at least as much volume
 * (volume within a bucket only grows, so a smaller volume is an older snapshot). Missing open
 * times are inserted. Returns { replaced, inserted, appended } counts.
 */
export function mergeBars(bars, fresh) {
  const out = { replaced: 0, inserted: 0, appended: 0 };
  for (const b of fresh || []) {
    if (!isBar(b)) continue;
    const n = bars.length;
    if (!n || b.t > bars[n - 1].t) { bars.push(b); out.appended++; continue; }
    const i = barIndexAt(bars, b.t);
    if (i >= 0 && bars[i].t === b.t) {
      const cur = bars[i];
      if (b.closed === true || (cur.closed !== true && (b.v ?? 0) >= (cur.v ?? 0))) { bars[i] = b; out.replaced++; }
    } else { bars.splice(i + 1, 0, b); out.inserted++; }
  }
  return out;
}

/** Index of the last bar with t <= time, or -1. */
export function barIndexAt(bars, t) {
  let lo = 0, hi = bars.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].t <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/**
 * Time (ms) -> fractional logical index on the bar array. Between two bars the position is
 * linear in time; left of the first / right of the last bar it continues at one bar per
 * timeframe step. Used only to place drawings, never to create data.
 */
export function timeToLogical(bars, t, stepMs) {
  const n = bars.length;
  if (!n || !Number.isFinite(t)) return null;
  if (t >= bars[n - 1].t) return n - 1 + (t - bars[n - 1].t) / stepMs;
  if (t <= bars[0].t) return (t - bars[0].t) / stepMs;
  const i = barIndexAt(bars, t);
  const span = bars[i + 1].t - bars[i].t;
  return i + (span > 0 ? (t - bars[i].t) / span : 0);
}

/** Inverse of timeToLogical. */
export function logicalToTime(bars, x, stepMs) {
  const n = bars.length;
  if (!n || !Number.isFinite(x)) return null;
  if (x >= n - 1) return bars[n - 1].t + (x - (n - 1)) * stepMs;
  if (x <= 0) return bars[0].t + x * stepMs;
  const i = Math.floor(x);
  return bars[i].t + (x - i) * (bars[i + 1].t - bars[i].t);
}

// ------------------------------------------------------------------ IPC data source
const VENUE_FEED_HINT = { hl: /hyperliquid|^hl\b|ws-hl/i, cb: /coinbase|^cb\b/i, kr: /kraken|^kr\b/i, bus: /binance/i };

/**
 * Data source backed by the engine IPC (chart:history, chart:sub -> 'bar' events, trades:sub ->
 * 'trades' events, funding:history, oi:history). Subscriptions are reference-counted so several
 * charts on the same key/timeframe share one engine subscription.
 * `deps` lets tests inject a fake invoke/bus/state.
 */
export function createDataSource(deps = {}) {
  const invoke = deps.invoke || coreInvoke;
  const bus = deps.bus || coreBus;
  const state = deps.state || coreState;
  const barSubs = new Map();     // 'key|tf' -> { fns: Set<fn>, ready: Promise<{ok, error?}> }
  const tradeSubs = new Map();   // key -> { fns, ready }

  const offBar = bus.on('bar', (d) => {
    if (!d || !d.bar) return;
    const entry = barSubs.get(`${d.key}|${d.tf}`);
    if (entry) for (const fn of [...entry.fns]) { try { fn(d.bar); } catch (e) { console.error('[chart] bar handler', e); } }
  });
  const offTrades = bus.on('trades', (d) => {
    if (!d || !Array.isArray(d.list)) return;
    const entry = tradeSubs.get(d.key);
    if (entry) for (const fn of [...entry.fns]) { try { fn(d.list); } catch (e) { console.error('[chart] trades handler', e); } }
  });

  // One engine subscription per id, shared by every subscriber. All subscribers receive the same
  // `ready` result; a failed subscribe removes the entry so the next subscribe asks the engine again
  // (nobody is told {ok:true} for a subscription the engine never made).
  function addSub(map, id, fn, subChannel, unsubChannel, arg) {
    let entry = map.get(id);
    if (!entry) {
      const e = { fns: new Set(), ready: null };
      const fail = (error) => { if (map.get(id) === e) map.delete(id); return { ok: false, error }; };
      let p;
      try { p = Promise.resolve(invoke(subChannel, arg)); } catch (err) { p = Promise.reject(err); }
      // Rejections also surface through core.invoke's toast; the chart shows NOT SUBSCRIBED.
      e.ready = p.then(
        (r) => (r && r.ok === false ? fail(String(r.error || 'subscription refused')) : { ok: true }),
        (err) => fail(String(err?.message || err)),
      );
      map.set(id, e);
      entry = e;
    }
    entry.fns.add(fn);
    let done = false;
    const unsub = () => {
      if (done) return;
      done = true;
      entry.fns.delete(fn);
      // A failed (or replaced) entry is no longer in the map: the engine holds nothing to release.
      if (map.get(id) !== entry || entry.fns.size) return;
      map.delete(id);
      Promise.resolve(invoke(unsubChannel, arg)).catch((e) => console.error(`[chart] ${unsubChannel}`, e));
    };
    unsub.ready = entry.ready;
    return unsub;
  }

  return {
    async history(key, tf, { before, limit } = {}) {
      const arg = { key, tf };
      if (Number.isFinite(before)) arg.before = before;
      if (Number.isFinite(limit)) arg.limit = limit;
      const res = await invoke('chart:history', arg);
      if (!res || !Array.isArray(res.bars)) throw new Error('chart:history returned no bars array');
      return { bars: res.bars, source: res.source || null, complete: !!res.complete, note: res.note || '' };
    },
    subscribe(key, tf, onBar) { return addSub(barSubs, `${key}|${tf}`, onBar, 'chart:sub', 'chart:unsub', { key, tf }); },
    subscribeTrades(key, onTrades) { return addSub(tradeSubs, key, onTrades, 'trades:sub', 'trades:unsub', { key }); },
    async funding(coin, days = 30) {
      const rows = await invoke('funding:history', { coin, days });
      if (!Array.isArray(rows)) throw new Error('funding:history returned no array');
      return rows.filter((r) => r && Number.isFinite(r.t) && Number.isFinite(r.rate));
    },
    async oi(coin) {
      const rows = await invoke('oi:history', { coin });
      if (!Array.isArray(rows)) throw new Error('oi:history returned no array');
      return rows.filter((r) => r && Number.isFinite(r.t) && Number.isFinite(r.oiUsd));
    },
    // Venue feed status from the engine's 'feeds' push (state.feeds), matched by venue name.
    feedState(key) {
      const pk = parseKey(key);
      const feeds = state.feeds;
      if (!pk || !Array.isArray(feeds)) return null;
      const re = VENUE_FEED_HINT[pk.venue];
      const f = feeds.find((x) => x && x.kind === 'ws' && (re.test(String(x.id)) || re.test(String(x.name))));
      return f ? { state: f.state, lastMsgAt: f.lastMsgAt, name: f.name || f.id } : null;
    },
    onFeeds(fn) { return bus.on('feeds', fn); },
    destroy() { offBar(); offTrades(); barSubs.clear(); tradeSubs.clear(); },
  };
}

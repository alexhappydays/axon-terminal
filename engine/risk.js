// Independent risk engine with veto power (audit H1-H4, TRD-8/9/16, DATA-2/kill).
// Every order passes evaluate() at submit and checkFill() again at fill time. All checks
// are deterministic and named; nothing an LLM writes can change a limit.
// It also owns: the kill switch (through the persisted Control plane), the circuit
// breaker over critical feeds with auto-kill, liquidation prices from Hyperliquid
// meta.marginTables, and the risk-loop heartbeat with per-stage guards.
const EventEmitter = require('events');
const clock = require('./net/clock');
const { TAKER, MAKER, SLIP, tickSize } = require('./paper');

// ------------------------------------------------------------------ settings
const RISK_DEFAULTS = {
  riskPct: 1,               // equity risked per trade at the stop (before confidence scaling)
  maxPositions: 5,          // positions + working orders
  maxLeverage: 5,
  marginPct: 10,            // max margin per trade, % of equity
  maxMarginPct: 80,         // total margin in use, % of equity
  dailyLossPct: 5,
  killPct: 15,              // drawdown from the high-water mark that trips the kill switch
  maxCorrelated: 2,         // same-direction exposures with correlation above corrThreshold
  corrThreshold: 0.8,
  maxAssetPct: 150,         // notional per asset, % of equity
  maxVolPct: 0.5,           // notional <= 0.5% of 24h volume
  maxDepthPct: 25,          // notional <= 25% of visible top-10 depth
  maxSlippageBps: 15,
  slippageBps: SLIP * 1e4,  // ledger slippage assumption on market fills (floor for estimates)
  minRR: 1.5,
  minStopAtr: 1,            // stop distance >= 1x hourly ATR-equivalent
  maxStopPct: 15,
  liqBufferFrac: 0.2,       // stop must sit at least 20% of the entry->liquidation distance inside it
  dupWindowMs: 120000,
  maxTradesPerHour: 6,
  priceMaxAgeMs: 10000,
  bookMaxAgeMs: 30000,
  maxLimitDistPct: 5,       // fat-finger guard on limit prices vs mid
  minMarginUsd: 10,
  breakerN: 5,              // consecutive stage failures that open a breaker
  heartbeatMaxMs: 15000,    // the risk loop must complete a pass at least this often
  midsStaleMs: 15000,
  ctxStaleMs: 60000,
  autoKillAfterMs: 60000,   // critical feeds down this long trips the kill switch
};
// Bounds for user-editable limits (DATA-2/kill: tighter than the old 90% kill / 50% daily loss).
// The contract's numbers are hard floors/ceilings: min reward:risk >= 1.5, price age <= 10 s,
// stop >= 1x ATR and <= 15%, notional <= 0.5% of 24h volume and <= 25% of top-10 depth,
// near-duplicate window >= 120 s. A user can tighten these, never loosen them.
const RISK_BOUNDS = {
  riskPct: [0.05, 3], maxPositions: [1, 12], maxLeverage: [1, 20], marginPct: [1, 50], maxMarginPct: [10, 90],
  dailyLossPct: [0.5, 20], killPct: [2, 40], maxCorrelated: [1, 10], corrThreshold: [0.5, 0.99], maxAssetPct: [10, 500],
  maxVolPct: [0.01, 0.5], maxDepthPct: [1, 25], maxSlippageBps: [1, 100], minRR: [1.5, 10], minStopAtr: [1, 5], maxStopPct: [0.5, 15],
  liqBufferFrac: [0.05, 0.9], dupWindowMs: [120000, 3600000], maxTradesPerHour: [1, 60], priceMaxAgeMs: [1000, 10000],
};
// Engine-internal keys: not user settings, but bounded too so a stray value in the settings
// provider cannot disable a safety (e.g. a 10-minute heartbeat or a 0 bps slippage floor).
const INTERNAL_BOUNDS = {
  slippageBps: [SLIP * 1e4, 50], bookMaxAgeMs: [1000, 30000], maxLimitDistPct: [0.1, 5], minMarginUsd: [1, 10000],
  breakerN: [1, 20], heartbeatMaxMs: [1000, 15000], midsStaleMs: [1000, 15000], ctxStaleMs: [5000, 60000], autoKillAfterMs: [5000, 60000],
};
const INTEGER_KEYS = new Set(['maxPositions', 'maxCorrelated', 'maxTradesPerHour', 'breakerN', 'maxLeverage']);
const clampKey = (k, n, [lo, hi]) => { const v = Math.min(hi, Math.max(lo, n)); return INTEGER_KEYS.has(k) ? Math.round(v) : v; };

// Clamps a settings patch to RISK_BOUNDS. Returns { settings, changes: [{ key, from, to, requested }] }.
function clampRiskSettings(current, patch) {
  const out = { ...current };
  const changes = [];
  for (const [k, b] of Object.entries(RISK_BOUNDS)) {
    if (patch[k] == null) continue;
    const n = Number(patch[k]);
    if (!Number.isFinite(n)) continue;
    const v = clampKey(k, n, b);
    if (v !== current[k]) changes.push({ key: k, from: current[k], to: v, requested: patch[k] });
    out[k] = v;
  }
  return { settings: out, changes };
}

// The limits the engine actually uses: defaults, overridden only by in-bounds values of known
// keys. Whatever the settings provider holds (old builds allowed a 90% kill, 50% daily loss),
// the result is inside the bounds. Returns { settings, clamped: [{ key, requested, used }] }.
function effectiveRiskSettings(raw) {
  const out = { ...RISK_DEFAULTS };
  const clamped = [];
  if (!raw || typeof raw !== 'object') return { settings: out, clamped };
  for (const k of Object.keys(RISK_DEFAULTS)) {
    if (raw[k] == null) continue;
    const b = RISK_BOUNDS[k] || INTERNAL_BOUNDS[k];
    const n = Number(raw[k]);
    if (!b) continue;
    if (!Number.isFinite(n)) { clamped.push({ key: k, requested: raw[k], used: out[k] }); continue; }
    const v = clampKey(k, n, b);
    if (v !== n) clamped.push({ key: k, requested: raw[k], used: v });
    out[k] = v;
  }
  return { settings: out, clamped };
}

// ------------------------------------------------------------------ Hyperliquid liquidation
// Margin tiers for a coin from meta. Table ids below 50 are single-tier tables whose id is
// the max leverage (observed: ATOM maxLeverage 5 -> table 5); ids >= 50 are listed in
// meta.marginTables. Maintenance rate per tier = 0.5 / maxLeverage(tier); the deduction keeps
// maintenance margin continuous across tiers (Hyperliquid docs, "Margin tiers").
function marginTiers(meta, coin) {
  if (!meta || !Array.isArray(meta.universe)) return null;
  const u = meta.universe.find((x) => x.name === coin);
  if (!u) return null;
  const id = u.marginTableId;
  let tiers = null;
  const tbl = (meta.marginTables || []).find((x) => x[0] === id);
  if (tbl) tiers = tbl[1].marginTiers.map((t) => ({ lower: Number(t.lowerBound), maxLev: Number(t.maxLeverage) }));
  else if (Number.isFinite(id) && id > 0 && id < 50) tiers = [{ lower: 0, maxLev: id }];
  else tiers = [{ lower: 0, maxLev: u.maxLeverage }];
  tiers.sort((a, b) => a.lower - b.lower);
  let ded = 0, prev = null;
  return tiers.map((t, i) => {
    const maxLev = Math.min(t.maxLev, u.maxLeverage);
    const mmr = 0.5 / maxLev;
    if (i > 0) ded += t.lower * (mmr - prev);
    prev = mmr;
    return { lower: t.lower, maxLev, mmr, deduction: ded };
  });
}

function tierFor(tiers, notional) {
  let t = tiers[0];
  for (const x of tiers) if (notional >= x.lower) t = x;
  return t;
}

// Isolated-margin liquidation price (Hyperliquid docs: liq = price - side * margin_available / size / (1 - l * side)),
// with the tier deduction. marginUsd is the isolated margin (or, for cross, the collateral available to the position).
// Without tiers, the conservative assumption is that the coin's max leverage equals the chosen leverage.
function liqPrice({ side, entry, size, marginUsd, tiers = null, lev = null }) {
  if (!(entry > 0) || !(size > 0) || !(marginUsd >= 0)) return null;
  const notional = entry * size;
  const tier = tiers && tiers.length ? tierFor(tiers, notional) : { maxLev: lev || notional / marginUsd, mmr: 0.5 / (lev || notional / marginUsd), deduction: 0, assumed: true };
  const l = tier.mmr, D = tier.deduction || 0;
  const px = side === 'long' ? (entry - (marginUsd + D) / size) / (1 - l) : (entry + (marginUsd + D) / size) / (1 + l);
  return { px: side === 'long' && px <= 0 ? null : px, mmr: l, maxLev: tier.maxLev, deduction: D, assumed: !!tier.assumed };
}

// Average fill vs mid for taking `notional` USD from one side of the book, in bps.
function walkBook(levels, mid, notional) {
  if (!Array.isArray(levels) || !levels.length || !(mid > 0)) return null;
  if (!(notional > 0)) return { bps: 0, filledUsd: 0 };
  let left = notional, cost = 0, qty = 0;
  for (const [px, q] of levels) {
    const p = Number(px), s = Number(q);
    if (!(p > 0) || !(s > 0)) continue;
    const take = Math.min(left, p * s);
    cost += take; qty += take / p; left -= take;
    if (left <= 1e-9) break;
  }
  if (left > 1e-9) return { bps: Infinity, filledUsd: notional - left };
  const avg = cost / qty;
  return { bps: Math.abs(avg / mid - 1) * 1e4, filledUsd: notional };
}

const depthUsd = (levels, n = 10) => (levels || []).slice(0, n).reduce((a, [p, q]) => a + Number(p) * Number(q), 0);
const num = (x) => (x == null || x === '' ? null : Number.isFinite(Number(x)) ? Number(x) : null);
const midOf = (m) => (m == null ? null : typeof m === 'number' ? { p: m, t: null } : { p: num(m.p ?? m.px ?? m.mid), t: num(m.t) });
const sideDir = (side) => (side === 'long' ? 1 : -1);

// ------------------------------------------------------------------ engine
class RiskEngine extends EventEmitter {
  // opts: { getSettings, getMarket, getBook, getBooks?, audit, control, now = clock.serverNow, log(level, msg), requireHeartbeat = true }
  // getMarket() => { mids: { [asset]: { p, t } }, ctx: { [coin]: { volUsd, fundingHr, maxLev, t } }, feeds: [FeedStatus],
  //                  book(asset) => Book|null, meta: HL meta (universe + marginTables), corr?(a, b) => number|null,
  //                  atr1h?(asset) => { pct, t } | number | null }
  constructor({ getSettings = () => ({}), getMarket = () => ({}), getBook = null, getBooks = null, audit = null, control, now = clock.serverNow, log = () => {}, requireHeartbeat = true } = {}) {
    super();
    if (!control) throw new Error('RiskEngine needs the persisted Control plane');
    Object.assign(this, { getSettings, getMarket, getBook, getBooks, audit, control, now, log, requireHeartbeat });
    this.recent = [];                 // evaluated intents (last hour) for duplicate and rate checks
    this.stages = {};                 // guard() bookkeeping per stage
    this.lastPass = 0;                // last complete, successful risk-loop pass
    this.lastPrice = 0;               // last time fresh prices reached the loop
    this.execErrors = [];             // { t, msg } reported by the execution engine
    this.riskErrors = [];             // exceptions inside evaluate/checkFill
    this.critDownSince = 0;
    this.feedHold = null;             // { since, reason } while a feed outage holds new orders on a flat desk
    this.unpriced = [];               // open positions with no usable price
    this.lastChecks = null;
    this.tiersCache = new Map();
    this.metaRef = null;
    this.clampNoted = new Set();      // "key=value" already reported as out of bounds
    this.seedRecent();
    control.on('kill', (e) => this.emit('kill', e));
    control.on('pause', (e) => this.emit('pause', e));
    control.on('halt', (e) => this.emit('halt', e));
  }

  // TRD-V5: the trade-rate and near-duplicate checks read `recent`, which used to start empty
  // after every restart. The execution engine journals one 'risk' record per evaluated intent, so
  // the last hour is read back here (side from the record, or from its 'intent' record for
  // journals written before the side was added). Returns the number of decisions restored.
  seedRecent() {
    const a = this.audit;
    if (!a || typeof a.since !== 'function') return 0;
    const now = this.now(), cut = now - 3600000;
    let rows;
    try { rows = a.since(cut, { type: ['risk', 'intent'] }); } catch (e) { this.log('warn', `could not restore the trade-rate window from the journal: ${e.message}`); return 0; }
    const sides = new Map();
    for (const r of rows) if (r.type === 'intent' && r.intentId && (r.side === 'long' || r.side === 'short')) sides.set(r.intentId, r.side);
    const have = new Set(this.recent.map((x) => x.id));
    let n = 0;
    for (const r of rows) {
      if (r.type !== 'risk' || !r.intentId || typeof r.approved !== 'boolean' || !(r.t <= now) || have.has(r.intentId)) continue;
      have.add(r.intentId);
      this.recent.push({ id: r.intentId, t: r.t, asset: r.asset, side: r.side || sides.get(r.intentId) || null, strategyId: r.strategyId, approved: r.approved });
      n++;
    }
    this.recent.sort((x, y) => x.t - y.t);
    if (n) this.log('info', `restored ${n} risk decision(s) of the last hour from the journal (trade-rate and duplicate windows)`);
    return n;
  }

  // Effective limits, always inside the bounds. Out-of-bounds values are reported once each.
  settings() {
    let raw;
    try { raw = this.getSettings(); } catch (e) { raw = null; this.log('error', `risk settings provider failed: ${e.message}; using defaults`); }
    const { settings, clamped } = effectiveRiskSettings(raw);
    for (const c of clamped) {
      const key = `${c.key}=${c.requested}`;
      if (this.clampNoted.has(key)) continue;
      this.clampNoted.add(key);
      this.log('warn', `risk limit ${c.key}=${c.requested} is outside its bounds; using ${c.used}`);
      if (this.audit) this.audit.write('config', { what: 'risk-limit-clamped', key: c.key, requested: c.requested, used: c.used });
    }
    return settings;
  }
  market() { try { return this.getMarket() || {}; } catch (e) { this.noteRiskError(e); return {}; } }

  // ------------------------------------------------------------ kill switch
  get killed() { return this.control.killed; }
  get killReason() { return this.control.killReason; }
  get killState() { return this.control.killState; }
  kill(reason, by = 'user', extra = {}) { return this.control.kill(reason, by, extra); }
  acknowledge(by) { return this.control.acknowledge(by); }
  // reset(by): acknowledge (if tripped) and re-arm, re-basing every book's high-water mark at its
  // current equity. Must come from a person; the circuit must be clear.
  reset(by, equities = null) {
    if (this.control.killState === 'armed') return { ok: true, state: 'armed', note: 'already armed' };
    if (!equities && !this.getBooks) return { ok: false, reason: 'cannot re-base the high-water marks: the risk engine has no getBooks()' };
    const c = this.circuit({ noAutoKill: true });
    if (!c.ok) return { ok: false, reason: `cannot re-arm while the circuit is open: ${c.blockers.join('; ')}` };
    if (this.control.killState === 'tripped') { const a = this.control.acknowledge(by); if (!a.ok) return a; }
    return this.control.rearm(by, equities || this.currentEquities());
  }

  currentEquities() {
    const out = {};
    if (!this.getBooks) return out;
    const mids = this.numericMids();
    // Keyed by book id (the key in the books map), the same id the execution engine passes
    // to control.updateEquity and as opts.bookId. Never by the ledger's file name.
    for (const [id, b] of Object.entries(this.getBooks() || {})) out[id] = b.equity(mids);
    return out;
  }

  // Book id for a ledger: opts.bookId, else its key in getBooks(). null if unknown (fails closed).
  bookIdOf(book, opts = {}) {
    if (opts.bookId) return opts.bookId;
    if (this.getBooks && book) { for (const [id, b] of Object.entries(this.getBooks() || {})) if (b === book) return id; }
    return null;
  }

  // Live day P&L and drawdown for a book against its persisted control-plane baselines.
  // ok=false when the book has no baseline (unknown id, or the risk loop has not run yet).
  accountState(bookId, eq) {
    const cb = bookId ? this.control.s.books[bookId] : null;
    if (!cb || !(cb.hwm > 0) || !(cb.day && cb.day.startEq > 0)) return { ok: false, cb, dailyPct: null, dd: null };
    const today = new Date(this.now()).toISOString().slice(0, 10);
    // A new UTC day is re-based at the current equity on the next pass, so its P&L starts at 0.
    const dailyPct = cb.day.date === today ? (eq / cb.day.startEq - 1) * 100 : 0;
    return { ok: true, cb, dailyPct, dd: (1 - eq / cb.hwm) * 100 };
  }

  numericMids() {
    const m = this.market().mids || {};
    const out = {};
    for (const [k, v] of Object.entries(m)) { const x = midOf(v); if (x && x.p > 0) out[k] = x.p; }
    return out;
  }

  // ------------------------------------------------------------ liquidation
  tiers(coin) {
    const meta = this.market().meta;
    if (meta !== this.metaRef) { this.tiersCache.clear(); this.metaRef = meta; }
    if (!this.tiersCache.has(coin)) this.tiersCache.set(coin, marginTiers(meta, coin));
    return this.tiersCache.get(coin);
  }
  liquidation(coin, side, entry, size, marginUsd, lev) {
    return liqPrice({ side, entry, size, marginUsd, tiers: this.tiers(coin), lev });
  }

  // Slippage (fraction of mid) for a market exit of `notional` USD, walked through the latest
  // order book. null when no fresh book exists (the ledger then uses its flat floor). If the
  // visible book cannot absorb the size, at least the distance to the worst visible level.
  exitSlip(coin, side, notional) {
    const S = this.settings();
    const m = this.market();
    const bk = typeof m.book === 'function' ? m.book(coin) : null;
    if (!bk || !bk.t || this.now() - bk.t > S.bookMaxAgeMs || !Array.isArray(bk.bids) || !Array.isArray(bk.asks) || !bk.bids.length || !bk.asks.length) return null;
    const mid = (Number(bk.bids[0][0]) + Number(bk.asks[0][0])) / 2;
    const levels = side === 'long' ? bk.bids : bk.asks;      // a long exits by selling into the bids
    const w = walkBook(levels, mid, notional);
    if (!w) return null;
    if (Number.isFinite(w.bps)) return w.bps / 1e4;
    return Math.abs(Number(levels[levels.length - 1][0]) / mid - 1);
  }

  // ------------------------------------------------------------ heartbeat and stage guards (H2)
  stage(name) {
    if (!this.stages[name]) this.stages[name] = { runs: 0, errors: 0, consecutive: 0, lastOk: 0, lastErr: null, open: false, openedAt: 0, lastLogged: 0 };
    return this.stages[name];
  }

  // Runs one stage of the risk loop. Failures are logged (rate-limited), counted and returned,
  // never thrown. After breakerN consecutive failures the stage's breaker opens (new orders are
  // blocked by circuit()); for critical stages (stops, order working) it also trips the kill switch.
  guard(name, fn, { critical = false } = {}) {
    const st = this.stage(name);
    st.runs++;
    const ok = (value) => {
      st.consecutive = 0; st.lastOk = this.now();
      if (st.open) {
        st.open = false;
        this.log('info', `risk stage ${name} recovered; breaker closed`);
        if (this.audit) this.audit.write('incident', { what: 'breaker-closed', stage: name });
        this.emit('breaker', { stage: name, open: false });
      }
      return { ok: true, value };
    };
    const fail = (e) => {
      const msg = String(e && e.message || e).slice(0, 300);
      const t = this.now();
      st.errors++; st.consecutive++; st.lastErr = { t, msg };
      if (st.consecutive === 1 || t - st.lastLogged > 60000) {
        st.lastLogged = t;
        this.log('error', `risk stage ${name} failed (${st.consecutive} in a row): ${msg}`);
        this.emit('stageError', { stage: name, error: msg, consecutive: st.consecutive });
      }
      if (st.consecutive >= this.settings().breakerN && !st.open) {
        st.open = true; st.openedAt = t;
        this.log('error', `risk stage ${name} breaker OPEN after ${st.consecutive} consecutive failures`);
        if (this.audit) this.audit.write('incident', { what: 'breaker-open', stage: name, consecutive: st.consecutive, error: msg });
        this.emit('breaker', { stage: name, open: true, error: msg });
        if (critical) this.kill(`risk stage ${name} failed ${st.consecutive} times in a row: ${msg}`, 'system', { stage: name });
      }
      return { ok: false, error: msg };
    };
    try {
      const v = fn();
      if (v && typeof v.then === 'function') return v.then(ok, fail);
      return ok(v);
    } catch (e) { return fail(e); }
  }

  markPass(t = this.now()) { this.lastPass = t; this.emit('heartbeat', this.heartbeat()); }
  notePrice(t = this.now()) { this.lastPrice = t; }
  noteExecError(e) { this.execErrors.push({ t: this.now(), msg: String(e && e.message || e).slice(0, 200) }); this.trimErrors(); }
  noteRiskError(e) {
    this.riskErrors.push({ t: this.now(), msg: String(e && e.message || e).slice(0, 200) });
    this.trimErrors();
    this.log('error', `risk engine exception: ${e && e.message}`);
    if (this.audit) this.audit.write('incident', { what: 'risk-exception', error: String(e && e.stack || e).slice(0, 800) });
  }
  trimErrors() {
    const cut = this.now() - 300000;
    this.execErrors = this.execErrors.filter((x) => x.t >= cut).slice(-50);
    this.riskErrors = this.riskErrors.filter((x) => x.t >= cut).slice(-50);
  }
  setUnpriced(list) { this.unpriced = list || []; }

  heartbeat() {
    const now = this.now();
    const stages = {};
    for (const [k, s] of Object.entries(this.stages)) stages[k] = { runs: s.runs, errors: s.errors, consecutive: s.consecutive, lastOk: s.lastOk, lastErr: s.lastErr, open: s.open };
    return {
      lastPass: this.lastPass, lastPassAgeMs: this.lastPass ? now - this.lastPass : null,
      lastPrice: this.lastPrice, lastPriceAgeMs: this.lastPrice ? now - this.lastPrice : null,
      ok: !!this.lastPass && now - this.lastPass <= this.settings().heartbeatMaxMs && !Object.values(this.stages).some((s) => s.open),
      breakersOpen: Object.entries(this.stages).filter(([, s]) => s.open).map(([k]) => k),
      stages,
    };
  }

  // ------------------------------------------------------------ circuit
  // { ok, blockers }. Critical feeds: Hyperliquid prices (stale > 15 s) and asset contexts (> 60 s).
  // If critical feeds stay down for autoKillAfterMs the kill switch trips automatically.
  /** True only when every book provably has no position and no working order. Unknown counts as not flat. */
  isFlat() {
    if (!this.getBooks) return false;
    try {
      const books = Object.values(this.getBooks() || {});
      if (!books.length) return false;
      return books.every((b) => b && b.s && Object.keys(b.s.positions || {}).length === 0 && Array.isArray(b.s.orders) && b.s.orders.length === 0);
    } catch { return false; }
  }
  circuit({ noAutoKill = false } = {}) {
    const S = this.settings();
    const now = this.now();
    const m = this.market();
    const blockers = [], feedBlockers = [];
    let newest = 0;
    for (const v of Object.values(m.mids || {})) { const x = midOf(v); if (x && x.t > newest) newest = x.t; }
    if (!newest) feedBlockers.push('no Hyperliquid prices received');
    else if (now - newest > S.midsStaleMs) feedBlockers.push(`Hyperliquid prices stale ${Math.round((now - newest) / 1000)} s`);
    let ctxNewest = 0;
    for (const v of Object.values(m.ctx || {})) if (v && num(v.t) > ctxNewest) ctxNewest = num(v.t);
    if (!ctxNewest) feedBlockers.push('no Hyperliquid asset contexts received');
    else if (now - ctxNewest > S.ctxStaleMs) feedBlockers.push(`Hyperliquid asset contexts stale ${Math.round((now - ctxNewest) / 1000)} s`);
    const hlWs = (m.feeds || []).filter((f) => f && f.kind === 'ws' && /^(hl|hyperliquid)/i.test(String(f.id || f.name)));
    if (hlWs.length && !hlWs.some((f) => f.state === 'live')) feedBlockers.push(`Hyperliquid WS ${hlWs.map((f) => f.state).join('/')}`);
    blockers.push(...feedBlockers);
    for (const [k, s] of Object.entries(this.stages)) if (s.open) blockers.push(`risk stage ${k} breaker open (${s.lastErr ? s.lastErr.msg : 'failing'})`);
    this.trimErrors();
    if (this.execErrors.length >= 3) blockers.push(`${this.execErrors.length} execution errors in 5 min (last: ${this.execErrors.at(-1).msg})`);
    if (this.riskErrors.length >= 1) blockers.push(`${this.riskErrors.length} risk engine exception(s) in 5 min (last: ${this.riskErrors.at(-1).msg})`);
    if (this.requireHeartbeat) {
      if (!this.lastPass) blockers.push('risk loop has not completed a pass yet');
      else if (now - this.lastPass > S.heartbeatMaxMs) blockers.push(`risk loop heartbeat stale ${Math.round((now - this.lastPass) / 1000)} s`);
    }
    if (this.unpriced.length) blockers.push(`no usable price for open position(s): ${this.unpriced.join(', ')}`);
    if (feedBlockers.length) {
      if (!this.critDownSince) this.critDownSince = now;
      if (!noAutoKill && now - this.critDownSince > S.autoKillAfterMs && this.control.killState === 'armed') {
        // With nothing at risk (no position and no working order in any book) a feed outage only needs
        // new orders held, which the blockers above already do; they clear by themselves when the feed
        // returns. The latching kill is kept for when there is exposure, or when that cannot be told.
        if (this.isFlat()) {
          if (!this.feedHold) {
            this.feedHold = { since: this.critDownSince, reason: feedBlockers.join('; ') };
            this.log('warn', `critical feeds down for ${Math.round((now - this.critDownSince) / 1000)} s with no open position or order: holding new orders until the feed returns (kill switch not tripped): ${this.feedHold.reason}`);
            try { if (this.audit) this.audit.write('incident', { what: 'feed-hold', on: true, since: this.critDownSince, reason: this.feedHold.reason }); } catch (e) { this.log('error', `feed-hold journal write failed: ${e.message}`); }
          }
        } else {
          this.kill(`critical feeds down for ${Math.round((now - this.critDownSince) / 1000)} s: ${feedBlockers.join('; ')}`, 'system');
        }
      }
    } else {
      if (this.feedHold) {
        this.log('info', `critical feeds are back after ${Math.round((now - this.feedHold.since) / 1000)} s: new orders are allowed again`);
        try { if (this.audit) this.audit.write('incident', { what: 'feed-hold', on: false, since: this.feedHold.since, downMs: now - this.feedHold.since }); } catch (e) { this.log('error', `feed-hold journal write failed: ${e.message}`); }
        this.feedHold = null;
      }
      this.critDownSince = 0;
    }
    return { ok: blockers.length === 0, blockers, t: now, critDownSince: this.critDownSince || null };
  }

  // ------------------------------------------------------------ pre-trade evaluation
  // evaluate(intent, book, opts) -> { approved, sizeUsd, marginUsd, lev, checks, reasons, ... }
  // opts: { bookId, closing: asset whose opposite position closes first (reversal), record = true }
  evaluate(intent, book, opts = {}) {
    try {
      const r = this.evaluateInner(intent, book, opts);
      this.lastChecks = { t: r.t, intentId: intent && intent.id, approved: r.approved, reasons: r.reasons };
      if (opts.record !== false && intent) {
        this.recent.push({ id: intent.id, t: r.t, asset: intent.asset, side: intent.side, strategyId: intent.strategyId, approved: r.approved });
        const cut = r.t - 3600000;
        this.recent = this.recent.filter((x) => x.t >= cut);
      }
      return r;
    } catch (e) {
      this.noteRiskError(e);
      return { approved: false, sizeUsd: 0, marginUsd: 0, lev: 0, checks: [{ name: 'risk engine', pass: false, value: null, limit: null, detail: `exception: ${e.message}` }], reasons: [`risk engine error: ${e.message}`], t: this.now() };
    }
  }

  evaluateInner(intent, book, opts) {
    const S = this.settings();
    const now = this.now();
    const m = this.market();
    const checks = [];
    const add = (name, pass, value, limit, detail) => { checks.push({ name, pass: !!pass, value: value ?? null, limit: limit ?? null, detail: detail || '' }); return !!pass; };
    const fail = (extra = {}) => ({ approved: false, sizeUsd: 0, marginUsd: 0, lev: 0, checks, reasons: checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`), t: now, phase: 'submit', ...extra });
    const bookId = this.bookIdOf(book, opts);

    const I = intent || {};
    const asset = I.asset, side = I.side, dir = sideDir(side);
    const circ = this.circuit();   // first: it may trip the kill switch (auto-kill on dead feeds)
    const k = this.control.killState;
    add('kill switch', k === 'armed', k, 'armed', k === 'armed' ? 'armed' : `kill switch ${k}: ${this.control.killReason}`);
    add('desk paused', !this.control.paused, this.control.paused, false, this.control.paused ? `paused: ${this.control.s.pause.reason}` : 'not paused');
    add('environment allowed', I.env === 'paper', I.env, 'paper', I.env === 'paper' ? 'paper' : `environment '${I.env}' is locked in this build`);
    add('circuit breaker', circ.ok, circ.blockers.length, 0, circ.ok ? 'clear' : circ.blockers.join('; '));
    const meta = m.meta;
    const u = meta && Array.isArray(meta.universe) ? meta.universe.find((x) => x.name === asset) : null;
    add('market known', !!u && !u.isDelisted, asset, 'listed', !meta ? 'Hyperliquid meta not loaded' : !u ? `${asset} not in the Hyperliquid universe` : u.isDelisted ? `${asset} is delisted` : 'listed');
    if (!book || !book.s) { add('book', false, null, null, 'no ledger for this strategy'); return fail(); }

    // --- price and order sanity
    const md = midOf((m.mids || {})[asset]);
    const mid = md && md.p > 0 ? md.p : null;
    const age = md && md.t ? now - md.t : null;
    const fresh = mid != null && age != null && age <= S.priceMaxAgeMs;
    const hlWs = (m.feeds || []).filter((f) => f && f.kind === 'ws' && /^(hl|hyperliquid)/i.test(String(f.id || f.name)));
    const feedLive = !hlWs.length || hlWs.some((f) => f.state === 'live');
    add('data freshness', fresh && feedLive, age, S.priceMaxAgeMs, mid == null ? `no price for ${asset}` : age == null ? 'price has no timestamp' : !fresh ? `price is ${(age / 1000).toFixed(1)} s old` : !feedLive ? 'Hyperliquid WS not live' : `price ${(age / 1000).toFixed(1)} s old, feed live`);
    const type = I.entry && I.entry.type;
    const limitPx = num(I.entry && I.entry.price);
    const stop = num(I.stop);
    const target = Array.isArray(I.targets) && I.targets.length ? num(I.targets[0]) : null;
    let sane = (side === 'long' || side === 'short') && (type === 'limit' || type === 'market');
    let why = !sane ? 'side and entry type must be long|short and limit|market' : '';
    // A marketable limit (long at/above mid, short at/below) fills at once near the mid, so the
    // expected fill, not the limit, is the entry for the stop side, stop distance, sizing,
    // reward:risk and liquidation checks.
    const mktLimit = type === 'limit' && limitPx > 0 && mid > 0 && (limitPx - mid) * dir >= 0;
    const expFill = mid > 0 ? mid * (1 + dir * S.slippageBps / 1e4) : null;
    const entry = type === 'limit' ? (mktLimit ? (dir > 0 ? Math.min(limitPx, expFill) : Math.max(limitPx, expFill)) : limitPx) : mid;
    if (sane && !(entry > 0)) { sane = false; why = type === 'limit' ? 'limit price missing' : 'no mid price for a market entry'; }
    if (sane && !(stop > 0)) { sane = false; why = 'stop missing'; }
    if (sane && (entry - stop) * dir <= 0) { sane = false; why = `stop ${stop} is not on the loss side of ${mktLimit ? 'the expected fill' : 'entry'} ${+entry.toPrecision(8)}${mktLimit ? ` (marketable limit ${limitPx}, mid ${mid})` : ''}`; }
    if (sane && mid > 0 && (mid - stop) * dir <= 0) { sane = false; why = `stop ${stop} is not on the loss side of the current mid ${mid}`; }
    if (sane && !(target > 0)) { sane = false; why = 'target missing'; }
    if (sane && (target - entry) * dir <= 0) { sane = false; why = `target ${target} is not on the profit side of entry ${entry}`; }
    if (sane && type === 'limit' && mid && Math.abs(limitPx / mid - 1) * 100 > S.maxLimitDistPct) { sane = false; why = `limit ${limitPx} is more than ${S.maxLimitDistPct}% from mid ${mid}`; }
    add('order sanity', sane, null, null, sane ? 'ok' : why);

    // --- existing exposure on this asset (TRD-11: no orphaned or stacked orders)
    const positions = Object.values(book.s.positions || {}).filter((p) => p.coin !== opts.closing);
    const orders = (book.s.orders || []).slice();
    const hasPos = positions.some((p) => p.coin === asset);
    const hasOrd = orders.some((o) => o.coin === asset);
    add('existing exposure', !hasPos && !hasOrd, hasPos ? 'position' : hasOrd ? 'working order' : 'none', 'none', hasPos ? `already holding ${asset}` : hasOrd ? `an order on ${asset} is already working` : 'none');
    if (!sane) return fail();

    // --- account state
    const mids = this.numericMids();
    const closingPos = opts.closing ? book.s.positions[opts.closing] : null;
    const eq = book.equity(mids);
    // Fails closed: a book without control-plane baselines (unknown id, or before the first
    // risk-loop pass) cannot be measured against the daily-loss or drawdown limits.
    const acct = this.accountState(bookId, eq);
    const cb = acct.cb;
    const halted = this.control.halted(bookId);
    const noBase = !bookId ? 'book id unknown to the control plane' : `no equity baseline for book ${bookId} yet (the risk loop sets it)`;
    add('daily loss limit', acct.ok && !halted && acct.dailyPct > -S.dailyLossPct, acct.ok ? +acct.dailyPct.toFixed(3) : null, -S.dailyLossPct, halted ? cb.halted.reason : acct.ok ? `day P&L ${acct.dailyPct.toFixed(2)}%` : noBase);
    add('drawdown kill threshold', acct.ok && acct.dd < S.killPct, acct.ok ? +acct.dd.toFixed(3) : null, S.killPct, acct.ok ? `drawdown ${acct.dd.toFixed(2)}% from high-water mark ${cb.hwm.toFixed(2)}` : noBase);
    const slots = positions.length + orders.length;
    add('max open positions', slots + 1 <= S.maxPositions, slots + 1, S.maxPositions, `${positions.length} positions + ${orders.length} working orders + this one`);

    // --- sizing (TRD-16: round-trip fees and expected slippage are part of the loss at the stop)
    const tiers = this.tiers(asset);
    const coinMax = u ? u.maxLeverage : 1;
    let levCap = Math.min(S.maxLeverage, coinMax, tiers ? tiers[0].maxLev : coinMax);
    let lev = Math.max(1, Math.min(levCap, Math.round(num(I.lev) || 1)));
    const conf = Math.max(0, Math.min(1, num(I.confidence) ?? 0));
    let riskUsd = eq * S.riskPct / 100 * (0.5 + 0.5 * conf);
    // A manual order can ask to risk LESS than the budget, never more.
    const askRisk = num(I.maxRiskUsd);
    if (askRisk > 0) riskUsd = Math.min(riskUsd, askRisk);
    const stopFrac = Math.abs(entry - stop) / entry;
    const feeIn = type === 'limit' && !this.marketable(I, mid) ? MAKER : TAKER;
    const ctx = (m.ctx || {})[asset] || {};
    const fundingHr = num(ctx.fundingHr ?? ctx.funding);
    const horizonH = Math.max(0, num(I.horizonH) || 0);
    const fundFrac = fundingHr != null ? Math.max(0, dir * fundingHr) * horizonH : 0;
    const bk = typeof m.book === 'function' ? m.book(asset) : null;
    const bkAge = bk && bk.t ? now - bk.t : null;
    const bookOk = !!(bk && bk.bids && bk.asks && bk.bids.length && bk.asks.length && bkAge != null && bkAge <= S.bookMaxAgeMs);
    const slipFloor = S.slippageBps / 1e4;
    const estSlip = (notional) => {
      if (!bookOk) return { inBps: null, outBps: null };
      const takeIn = dir > 0 ? bk.asks : bk.bids, takeOut = dir > 0 ? bk.bids : bk.asks;
      const wi = walkBook(takeIn, mid, notional), wo = walkBook(takeOut, mid, notional);
      return { inBps: wi ? wi.bps : null, outBps: wo ? wo.bps : null };
    };
    const lossFracFor = (sl) => {
      const slipIn = feeIn === MAKER ? 0 : Math.max(slipFloor, (sl.inBps ?? 0) / 1e4);
      const slipOut = Math.max(slipFloor, (sl.outBps ?? 0) / 1e4);
      return { total: stopFrac + feeIn + TAKER + slipIn + slipOut, slipIn, slipOut };
    };
    const volUsd = num(ctx.volUsd ?? ctx.dayNtlVlm);
    const depth = bookOk ? Math.min(depthUsd(bk.bids), depthUsd(bk.asks)) : null;
    const caps = [eq * S.marginPct / 100 * lev, eq * S.maxAssetPct / 100];
    if (volUsd) caps.push(volUsd * S.maxVolPct / 100);
    if (depth) caps.push(depth * S.maxDepthPct / 100);
    let sl = estSlip(Math.min(riskUsd / (stopFrac + feeIn + TAKER + 2 * slipFloor), ...caps));
    let lf = lossFracFor(sl);
    let notional = Math.min(riskUsd / lf.total, ...caps);
    sl = estSlip(notional); lf = lossFracFor(sl);              // second pass with the capped size
    notional = Math.min(riskUsd / lf.total, ...caps);
    if (tiers) {                                                  // a larger notional can sit in a lower-leverage tier
      const t = tierFor(tiers, notional);
      if (t.maxLev < lev) { levCap = Math.min(levCap, t.maxLev); lev = Math.max(1, Math.min(lev, levCap)); notional = Math.min(notional, eq * S.marginPct / 100 * lev); }
    }
    const margin = notional / lev;
    const size = notional / entry;

    // --- exposure checks counting working orders by side (H3)
    const assetNotional = notional; // existing exposure on the asset is rejected above
    add('asset concentration', assetNotional <= eq * S.maxAssetPct / 100 + 1e-6, +(assetNotional / eq * 100).toFixed(2), S.maxAssetPct, `notional ${assetNotional.toFixed(0)} = ${(assetNotional / eq * 100).toFixed(1)}% of equity`);
    const corrRes = this.correlated(asset, side, positions, orders, S);
    add('correlated exposure', corrRes.count < S.maxCorrelated, corrRes.count, S.maxCorrelated, corrRes.detail);
    const liqOk = volUsd != null && bookOk && notional <= volUsd * S.maxVolPct / 100 + 1e-6 && notional <= depth * S.maxDepthPct / 100 + 1e-6;
    add('liquidity', liqOk, volUsd ? +(notional / volUsd * 100).toFixed(4) : null, S.maxVolPct,
      volUsd == null ? 'no 24h volume for this market' : !bookOk ? (bk ? `order book ${bkAge == null ? 'has no timestamp' : (bkAge / 1000).toFixed(0) + ' s old'}` : 'no order book snapshot') : `notional ${notional.toFixed(0)} = ${(notional / volUsd * 100).toPrecision(2)}% of 24h volume, ${(notional / depth * 100).toFixed(1)}% of top-10 depth ${depth.toFixed(0)}`);
    const atrRaw = typeof m.atr1h === 'function' ? m.atr1h(asset) : null;
    const atrPct = atrRaw == null ? null : typeof atrRaw === 'number' ? atrRaw : num(atrRaw.pct);
    const stopPct = stopFrac * 100;
    add('volatility', atrPct != null && stopPct >= S.minStopAtr * atrPct && stopPct <= S.maxStopPct, +stopPct.toFixed(3), S.maxStopPct,
      atrPct == null ? 'hourly ATR unavailable for this market' : `stop ${stopPct.toFixed(2)}% vs hourly ATR ${atrPct.toFixed(2)}% (min ${S.minStopAtr}x, max ${S.maxStopPct}%)`);
    const slipBps = Math.max(sl.inBps ?? 0, sl.outBps ?? 0, S.slippageBps);
    add('estimated slippage', bookOk && slipBps <= S.maxSlippageBps, +slipBps.toFixed(2), S.maxSlippageBps, bookOk ? `entry ${sl.inBps == null ? 'n/a' : sl.inBps.toFixed(1)} bps, exit at stop ${sl.outBps == null ? 'n/a' : sl.outBps.toFixed(1)} bps` : 'no fresh order book to estimate slippage');
    const reqLev = num(I.lev) || 1;
    add('leverage cap', lev <= levCap, lev, levCap, reqLev > levCap ? `requested ${reqLev}x clamped to ${lev}x (settings ${S.maxLeverage}x, ${asset} max ${coinMax}x)` : `${lev}x`);
    const usedMargin = (typeof book.marginUsed === 'function' ? book.marginUsed() : 0) - (closingPos ? closingPos.margin : 0);
    add('margin cap', usedMargin + margin <= eq * S.maxMarginPct / 100 + 1e-6, +((usedMargin + margin) / eq * 100).toFixed(2), S.maxMarginPct, `margin in use ${(usedMargin + margin).toFixed(0)} of equity ${eq.toFixed(0)}`);
    const liq = this.liquidation(asset, side, entry, size, margin, lev);
    let liqPass = true, liqDetail = 'no liquidation price (fully collateralised)';
    if (liq && liq.px) {
      const dl = Math.abs(entry - liq.px), ds = Math.abs(entry - stop);
      liqPass = ds <= dl * (1 - S.liqBufferFrac);
      liqDetail = `stop ${stop} vs liquidation ${liq.px.toPrecision(6)} (maint. ${(liq.mmr * 100).toFixed(2)}%${liq.assumed ? ', tiers unavailable: assumed max leverage' : ''}); stop uses ${(ds / dl * 100).toFixed(0)}% of the distance, max ${((1 - S.liqBufferFrac) * 100).toFixed(0)}%`;
    }
    add('liquidation buffer', liqPass, liq && liq.px ? +liq.px.toPrecision(8) : null, 1 - S.liqBufferFrac, liqDetail);
    const costPerUnit = entry * (feeIn + TAKER + lf.slipIn + lf.slipOut + fundFrac);
    const rr = (Math.abs(target - entry) - costPerUnit) / (Math.abs(entry - stop) + costPerUnit);
    add('min reward:risk', rr >= S.minRR, +rr.toFixed(3), S.minRR, `net of fees, slippage${fundFrac ? ' and funding' : ''}: ${rr.toFixed(2)}`);
    add('minimum size', margin >= S.minMarginUsd, +margin.toFixed(2), S.minMarginUsd, `margin ${margin.toFixed(2)}`);
    const dupId = this.recent.some((x) => x.id === I.id);
    const near = this.recent.find((x) => x.approved && x.asset === asset && x.side === side && x.strategyId === I.strategyId && now - x.t < S.dupWindowMs);
    add('duplicate intent', !dupId && !near, null, S.dupWindowMs, dupId ? `intent id ${I.id} already evaluated` : near ? `same ${side} ${asset} approved ${Math.round((now - near.t) / 1000)} s ago` : 'none');
    const lastHour = this.recent.filter((x) => x.approved && x.strategyId === I.strategyId && now - x.t < 3600000).length;
    add('trade rate', lastHour < S.maxTradesPerHour, lastHour + 1, S.maxTradesPerHour, `${lastHour} approved in the last hour`);

    const approved = checks.every((c) => c.pass);
    const feesUsd = notional * (feeIn + TAKER);
    return {
      approved, sizeUsd: approved ? notional : 0, marginUsd: approved ? margin : 0, lev, plannedSizeUsd: notional, plannedMarginUsd: margin,
      checks, reasons: checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`), t: now, phase: 'submit',
      entryPx: entry, stopPx: stop, targetPx: target, mid, liqPx: liq ? liq.px : null, mmr: liq ? liq.mmr : null, rr, riskUsd, equity: eq,
      makerEntry: feeIn === MAKER,
      marketableLimit: mktLimit,
      costs: { feesUsd, slippageBps: slipBps, entrySlipBps: sl.inBps, exitSlipBps: sl.outBps, expectedSlipUsd: notional * (lf.slipIn + lf.slipOut), fundingUsdPerDay: fundingHr != null ? dir * fundingHr * 24 * notional : null },
    };
  }

  marketable(I, mid) {
    const px = num(I.entry && I.entry.price);
    if (!(px > 0) || !(mid > 0)) return false;
    return I.side === 'long' ? px >= mid : px <= mid;
  }

  // Same-direction exposures correlated above the threshold, counting positions AND working
  // orders (H3). Unknown correlations are treated as correlated (crypto majors usually are),
  // and the detail says so.
  correlated(asset, side, positions, orders, S) {
    const dir = sideDir(side);
    const m = this.market();
    const corr = typeof m.corr === 'function' ? m.corr : null;
    const hits = [];
    let assumed = 0;
    for (const x of [...positions.map((p) => ({ coin: p.coin, side: p.side, kind: 'position' })), ...orders.map((o) => ({ coin: o.coin, side: o.side, kind: 'order' }))]) {
      if (x.coin === asset) continue;
      let c = corr ? corr(asset, x.coin) : null;
      if (c == null || !Number.isFinite(c)) { c = 1; assumed++; }
      if (c * dir * sideDir(x.side) > S.corrThreshold) hits.push(`${x.coin} ${x.side} ${x.kind}`);
    }
    return { count: hits.length, detail: `${hits.length ? hits.join(', ') : 'none'}${assumed ? ` (${assumed} pair(s) without correlation data counted as correlated)` : ''}` };
  }

  // ------------------------------------------------------------ fill-time re-check (H1, H3)
  // Called before a resting order fills. Returns { ok, defer, reason, checks }:
  //   ok      -> fill
  //   defer   -> keep the order working, do not fill now (stale data)
  //   neither -> cancel the order (kill, pause, halt, limits)
  checkFill(order, book, px, opts = {}) {
    try {
      const S = this.settings();
      const now = this.now();
      const bookId = this.bookIdOf(book, opts);
      const checks = [];
      const add = (name, pass, detail) => { checks.push({ name, pass: !!pass, detail }); return !!pass; };
      const k = this.control.killState;
      add('kill switch', k === 'armed', k === 'armed' ? 'armed' : `kill switch ${k}`);
      add('desk paused', !this.control.paused, this.control.paused ? this.control.s.pause.reason : 'not paused');
      add('daily loss limit', !this.control.halted(bookId), this.control.halted(bookId) ? this.control.s.books[bookId].halted.reason : 'ok');
      if (typeof opts.extraGate === 'function') { const g = opts.extraGate(); if (g) add(g.name, false, g.detail); }
      if (checks.some((c) => !c.pass)) return { ok: false, defer: false, reason: checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`).join('; '), checks };
      const m = this.market();
      const md = midOf((m.mids || {})[order.coin]);
      const fresh = md && md.p > 0 && md.t && now - md.t <= S.priceMaxAgeMs;
      const circ = this.circuit();
      if (!fresh || !circ.ok) return { ok: false, defer: true, reason: !fresh ? 'price not fresh at fill time' : `circuit open: ${circ.blockers.join('; ')}`, checks };
      const mids = this.numericMids();
      const eq = book.equity(mids);
      const positions = Object.values(book.s.positions || {});
      const others = (book.s.orders || []).filter((o) => o !== order && o.cid !== order.cid);
      add('existing exposure', !positions.some((p) => p.coin === order.coin), `position on ${order.coin}`);
      add('max open positions', positions.length + others.length + 1 <= S.maxPositions, `${positions.length} positions + ${others.length} orders`);
      const cr = this.correlated(order.coin, order.side, positions, others, S);
      add('correlated exposure', cr.count < S.maxCorrelated, cr.detail);
      const used = typeof book.marginUsed === 'function' ? book.marginUsed() : 0;  // includes this order
      add('margin cap', used <= eq * S.maxMarginPct / 100 + 1e-6, `margin ${used.toFixed(0)} of equity ${eq.toFixed(0)}`);
      // Live day P&L and drawdown (H1): the tick that crosses the daily-loss limit must not fill
      // a resting order, even before the halt flag is persisted.
      const acct = this.accountState(bookId, eq);
      if (!acct.ok) add('equity baseline', false, bookId ? `no equity baseline for book ${bookId}` : 'book id unknown to the control plane');
      else {
        add('daily loss limit (live)', acct.dailyPct > -S.dailyLossPct, `day P&L ${acct.dailyPct.toFixed(2)}% vs the ${S.dailyLossPct}% limit`);
        add('drawdown kill threshold', acct.dd < S.killPct, `drawdown ${acct.dd.toFixed(2)}% from ${acct.cb.hwm.toFixed(2)}`);
      }
      if (order.stopPx > 0) {
        const notional = order.margin * order.lev;
        const liq = this.liquidation(order.coin, order.side, px, notional / px, order.margin, order.lev);
        if (liq && liq.px) {
          const dl = Math.abs(px - liq.px), ds = Math.abs(px - order.stopPx);
          add('liquidation buffer', (order.stopPx - px) * sideDir(order.side) < 0 && ds <= dl * (1 - S.liqBufferFrac), `stop ${order.stopPx} vs liquidation ${liq.px.toPrecision(6)} at fill ${px}`);
        }
      }
      const bad = checks.filter((c) => !c.pass);
      return { ok: bad.length === 0, defer: false, reason: bad.map((c) => `${c.name}: ${c.detail}`).join('; '), checks };
    } catch (e) {
      this.noteRiskError(e);
      return { ok: false, defer: true, reason: `risk engine error at fill: ${e.message}`, checks: [] };
    }
  }

  // Journals a limits change (from clampRiskSettings().changes). DATA-2/kill: changes are audited.
  auditConfig(changes, by = 'user') {
    if (!changes || !changes.length) return;
    if (this.audit) this.audit.write('config', { what: 'risk-limits', by, changes });
    this.log('info', `risk limits changed by ${by}: ${changes.map((c) => `${c.key} ${c.from} -> ${c.to}`).join(', ')}`);
  }

  view() {
    return { kill: this.control.snapshot().kill, paused: this.control.paused, control: this.control.snapshot(), circuit: this.circuit({ noAutoKill: true }), heartbeat: this.heartbeat(), lastChecks: this.lastChecks, limits: this.settings() };
  }
}

module.exports = { RiskEngine, RISK_DEFAULTS, RISK_BOUNDS, INTERNAL_BOUNDS, clampRiskSettings, effectiveRiskSettings, marginTiers, tierFor, liqPrice, tickSize, walkBook, depthUsd };

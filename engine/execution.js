// Execution engine (audit H1, H2, TRD-3, TRD-8, TRD-9, TRD-11, TRD-15).
// submit(intent): validate -> journal -> risk.evaluate -> (atomic reversal) -> order -> venue -> fill.
// tick(): the risk loop. Each book and stage runs under the risk engine's guard (logged,
// counted, breaker after N consecutive failures); resting orders pass the risk engine's
// fill-time re-check; stops are checked for every position whatever the universe state.
// Kill, pause and daily-loss halts cancel every working order in every book in one synchronous
// step. Switching auto-trading off (settings.autoTrade === false) refuses new entries and
// cancels working orders; closes are always allowed.
// Everything is journaled in the append-only audit log with linking ids.
const EventEmitter = require('events');
const clock = require('./net/clock');
const { OrderManager, PaperVenue, LiveVenue, LIVE_BLOCKERS, TERMINAL } = require('./orders');
const { tickSize } = require('./paper');

// Keys of a position's meta that belong to the audit trail; caller-supplied meta cannot set them.
const RESERVED_META = new Set(['intent', 'risk', 'orderId', 'decisionMid', 'strategyId', 'agentIds', 'thesis', 'confidence', 'manual']);
const str = (x, n) => (typeof x === 'string' ? x.slice(0, n) : '');
const fin = (x) => (x == null || x === '' ? null : Number.isFinite(Number(x)) ? Number(x) : null);

// Validates and normalises a TradeIntent. Returns { ok, intent } or { ok: false, reason }.
function normalizeIntent(raw, now) {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'intent must be an object' };
  const id = str(raw.id, 80);
  if (!id || !/^[\w.:-]+$/.test(id)) return { ok: false, reason: 'intent id (client order id) missing or invalid' };
  const side = raw.side === 'long' || raw.side === 'short' ? raw.side : null;
  if (!side) return { ok: false, reason: 'side must be long or short' };
  const asset = str(raw.asset, 24);
  if (!asset || !/^[\w-]+$/.test(asset)) return { ok: false, reason: 'asset missing or invalid' };
  const type = raw.entry && (raw.entry.type === 'limit' || raw.entry.type === 'market') ? raw.entry.type : null;
  if (!type) return { ok: false, reason: 'entry.type must be limit or market' };
  const intent = {
    id, t: fin(raw.t) ?? now, env: raw.env === 'live' ? 'live' : raw.env === 'paper' ? 'paper' : String(raw.env || 'paper').slice(0, 16),
    strategyId: str(raw.strategyId, 64) || 'lead', agentIds: Array.isArray(raw.agentIds) ? raw.agentIds.slice(0, 12).map((a) => str(String(a), 16)) : [],
    asset, side, entry: { type, price: fin(raw.entry.price) }, stop: fin(raw.stop),
    targets: Array.isArray(raw.targets) ? raw.targets.map(fin).filter((x) => x != null).slice(0, 5) : [],
    invalidation: raw.invalidation && typeof raw.invalidation === 'object' ? { price: fin(raw.invalidation.price), rule: str(raw.invalidation.rule, 200) } : null,
    lev: fin(raw.lev) ?? 1, confidence: Math.max(0, Math.min(1, fin(raw.confidence) ?? 0)), rationale: str(raw.rationale, 600),
    evidence: Array.isArray(raw.evidence) ? raw.evidence.slice(0, 10).map((e) => str(String(e), 200)) : [], horizonH: fin(raw.horizonH) ?? 0,
    decisionId: str(raw.decisionId, 80) || null, costs: raw.costs && typeof raw.costs === 'object' ? raw.costs : null,
  };
  return { ok: true, intent };
}

// Normalises { asset: { p, t } | number } into numeric prices plus timestamps.
function normMids(raw) {
  const mids = {}, times = {};
  let newest = 0;
  for (const [k, v] of Object.entries(raw || {})) {
    const p = typeof v === 'number' ? v : v && Number(v.p ?? v.px ?? v.mid);
    if (!(p > 0)) continue;
    mids[k] = p;
    const t = v && typeof v === 'object' ? Number(v.t) : NaN;
    if (Number.isFinite(t)) { times[k] = t; if (t > newest) newest = t; }
  }
  return { mids, times, newest };
}

class ExecutionEngine extends EventEmitter {
  // opts: { risk, audit, getMids, books: { [strategyId]: Paper }, settings: object | () => object,
  //         market?: { ensureBook(asset) }, leadId?, now?, log?, flattenOnKill? }
  constructor({ risk, audit, getMids, books, settings = {}, market = null, leadId = null, now = clock.serverNow, log = () => {}, flattenOnKill = false } = {}) {
    super();
    if (!risk) throw new Error('ExecutionEngine needs the risk engine');
    Object.assign(this, { risk, audit, getMids, books, market, now, log, flattenOnKill });
    this.getSettings = typeof settings === 'function' ? settings : () => settings;
    this.leadId = leadId || Object.keys(books)[0];
    this.env = 'paper';
    this.om = new OrderManager({ audit, now });
    this.live = new LiveVenue();
    this.venues = {};
    this.inFlight = new Set();
    this.legacyNoted = new Set();   // legacy positions already reported by reconcile() this session
    this.st = { submitted: 0, filled: 0, rejected: 0, cancelled: 0, expired: 0, slipSum: 0, slipN: 0, latSum: 0, latN: 0, refusedAtFill: 0 };
    this.cfg = { breakeven: true, partial: true, trail: true };   // last good trade-management settings
    this.autoTradeWas = this.autoTradeOn();
    for (const [id, b] of Object.entries(books)) this.attachBook(id, b);
    const ids = audit && audit.tail ? audit.tail(5000, { type: 'intent' }).map((r) => r.intentId).filter(Boolean) : [];
    // A ledger that was unreadable at load (quarantined, or restored from a backup that may miss recent
    // trades) keeps the desk paused until a person has looked at it.
    for (const [id, b] of Object.entries(books)) {
      const h = b.health || {};
      if (h.state === 'corrupt' || h.state === 'restored') {
        this.write('incident', { what: `ledger-${h.state}`, book: id, error: h.error, quarantined: h.quarantined, restoredFrom: h.restoredFrom });
        risk.control.pause(`ledger ${id} was ${h.state === 'corrupt' ? 'unreadable and was quarantined' : 'restored from a backup'} (${h.error}); review before resuming`, 'system');
      }
    }
    const restored = this.om.restore(books, { auditIds: ids });
    if (restored) this.log('info', `restored ${restored} working order(s) from the ledgers`);
    // H1: kill, pause and halts cancel every working order atomically (listeners run synchronously).
    risk.on('kill', (e) => {
      this.cancelAll(`kill switch: ${e.reason}`, e.by || 'system');
      if (this.flattenOnKill) this.flattenAll(`kill switch: ${e.reason}`, e.by || 'system');
    });
    risk.on('pause', (e) => this.cancelAll(`desk paused: ${e.reason}`, e.by || 'user'));
    // Contract: a halt cancels every working order in every book (new entries stay blocked only in the halted book).
    risk.on('halt', (e) => this.cancelAll(`daily loss halt (${e.book}): ${e.reason}`, 'system'));
    // Restarted into a paused or killed state (persisted control plane): restored orders must not keep working.
    if (risk.control.killed || risk.control.paused) {
      const n = this.om.working().length + Object.values(books).reduce((a, b) => a + (b.s.orders || []).length, 0);
      if (n) this.cancelAll(`desk ${risk.control.killed ? 'kill switch ' + risk.control.killState : 'paused'} at startup`, 'system');
    } else if (!this.autoTradeWas) {
      const n = Object.values(books).reduce((a, b) => a + (b.s.orders || []).length, 0);
      if (n) this.cancelAll('auto-trading is off at startup', 'system');
    }
  }

  attachBook(id, b) {
    b.setFillGate((o, px) => this.fillGate(id, o, px));
    b.setLiquidation((coin, side, entry, size, margin, lev) => {
      const l = this.risk.liquidation(coin, side, entry, size, margin, lev);
      return l ? l.px : null;
    });
    b.setExitSlip((coin, side, notional) => this.risk.exitSlip(coin, side, notional));
    this.venues[id] = new PaperVenue({ book: b, id });
  }

  settings() { return { limitTimeoutMin: 20, mgmtBreakeven: true, mgmtPartial: true, mgmtTrail: true, ...(this.getSettings() || {}) }; }
  mgmt() { const s = this.settings(); return { breakeven: !!s.mgmtBreakeven, partial: !!s.mgmtPartial, trail: !!s.mgmtTrail }; }
  autoTradeOn() { try { return this.settings().autoTrade !== false; } catch { return false; } }

  // Call after a settings change (the 'settings:set' IPC handler); tick() also detects it.
  // Turning auto-trading off cancels every working order (H1: resting limits must not fill
  // after the user switched auto-trading off). Returns { autoTrade, cancelled }.
  onSettingsChanged(by = 'user') {
    const on = this.autoTradeOn();
    if (on === this.autoTradeWas) return { autoTrade: on, cancelled: 0 };
    this.autoTradeWas = on;
    this.write('control', { action: on ? 'auto-trading-on' : 'auto-trading-off', by });
    if (on) return { autoTrade: true, cancelled: 0 };
    const c = this.cancelAll('auto-trading switched off', by);
    return { autoTrade: false, cancelled: c.cancelled };
  }
  write(type, data) { if (this.audit) this.audit.write(type, data); }
  // Price tick from Hyperliquid meta (5 significant figures, at most 6 - szDecimals decimals).
  tickFor(asset, px) {
    const meta = this.risk.market().meta;
    const u = meta && Array.isArray(meta.universe) ? meta.universe.find((x) => x.name === asset) : null;
    return tickSize(px, u ? u.szDecimals : null);
  }

  // The live gate (engine/livegate.js) explains what is still missing. Whatever it reports, this
  // engine has no live venue: submit() refuses every non-paper intent.
  liveStatus() {
    if (typeof this.liveReadiness === 'function') {
      try { const r = this.liveReadiness(); if (r && Array.isArray(r.blockers)) return r; } catch (e) { this.log('warn', `live readiness: ${e.message}`); }
    }
    return { available: false, blockers: LIVE_BLOCKERS.slice() };
  }
  bookId(b) { return Object.keys(this.books).find((k) => this.books[k] === b) || null; }
  // SEC-1: a book is looked up by OWN property only, so an id such as '__proto__', 'constructor' or
  // 'toString' (from the window or from an agent intent) is 'no book', not an inherited object.
  bookFor(id) { return typeof id === 'string' && Object.prototype.hasOwnProperty.call(this.books, id) ? this.books[id] : undefined; }

  // ------------------------------------------------------------ submit
  // opts.manual: an order the user placed by hand on the ticket. Only the 'order:place' IPC handler
  // passes it (it is not read from the intent, so no agent can claim it). A manual order skips the
  // auto-trading switch, which governs the agents, and nothing else: every risk check still applies.
  // opts.maxRiskUsd: the most the user wants to lose at the stop (can only lower the risk budget).
  // opts.dryRun: run validation and the risk checks and return the result without placing anything.
  async submit(raw, opts = {}) {
    const manual = opts.manual === true;
    if (opts.dryRun === true) return this.preview(raw, opts);
    const t0 = Date.now();
    const now = this.now();
    this.st.submitted++;
    const n = normalizeIntent(raw, now);
    if (!n.ok) {
      this.st.rejected++;
      this.write('intent', { intentId: raw && raw.id, rejected: true, reason: n.reason });
      return { ok: false, reason: n.reason, risk: null };
    }
    const I = n.intent;
    if (manual) { I.manual = true; if (opts.maxRiskUsd > 0) I.maxRiskUsd = +opts.maxRiskUsd; }
    const reject = (reason, risk = null, extra = {}) => {
      this.st.rejected++;
      this.om.seen.add(I.id);
      this.write('order', { intentId: I.id, orderId: I.id, strategyId: I.strategyId, asset: I.asset, side: I.side, state: 'rejected', reason, ...extra });
      this.emit('reject', { intentId: I.id, reason });
      return { ok: false, reason, risk };
    };
    if (this.om.has(I.id)) {
      // Journaled as a duplicate attempt so audit.chain(id) still finds the original intent.
      this.st.rejected++;
      this.write('intent', { intentId: I.id, decisionId: I.decisionId, strategyId: I.strategyId, asset: I.asset, side: I.side, duplicate: true, rejected: true, reason: 'duplicate client order id' });
      return { ok: false, reason: `duplicate client order id ${I.id}`, risk: null };
    }
    this.write('intent', { intentId: I.id, decisionId: I.decisionId, strategyId: I.strategyId, agentIds: I.agentIds, asset: I.asset, side: I.side, intent: I });
    if (!manual && !this.autoTradeOn()) return reject('auto-trading is off');
    if (I.env !== 'paper') return reject(`environment '${I.env}' is locked: ${this.liveStatus().blockers.join('; ') || 'this build has no live venue'}`);
    // AG-03: the owner's per-agent permissions (allowed assets / strategies) are enforced before the
    // risk engine sees the order. `permit` is installed by the engine (AgentRegistry.intentBlock).
    // A manual order is the owner's own action; it carries no agent to restrict.
    if (!manual && typeof this.permit === 'function') {
      let why = null;
      try { why = this.permit(I); } catch (e) { why = `agent permissions could not be checked (${e.message}); order refused`; }
      if (why) return reject(String(why).slice(0, 300), null, { agentIds: I.agentIds, permission: true });
    }
    const book = this.bookFor(I.strategyId);
    if (!book) return reject(`no paper book for strategy ${I.strategyId}`);
    const lock = `${I.strategyId}:${I.asset}`;
    if (this.inFlight.has(lock)) return reject(`another order for ${I.asset} is in flight`);
    this.inFlight.add(lock);
    try {
      if (this.market && typeof this.market.ensureBook === 'function') {
        try { await this.market.ensureBook(I.asset); } catch (e) { this.log('warn', `order book for ${I.asset} unavailable: ${e.message}`); }
      }
      // TRD-V2: the fetch above can take seconds. If auto-trading was switched off meanwhile, its
      // cancel-all has already run and would never see this order, so the switch is checked again here.
      if (!manual && !this.autoTradeOn()) return reject('auto-trading is off');
      const existing = book.s.positions[I.asset];
      if (existing && existing.side === I.side) return reject(`already ${I.side} ${I.asset}`);
      // TRD-3: a reversal is one decision. The new leg is risk-checked (with the old position
      // excluded) BEFORE anything closes; if it is rejected nothing happens.
      const closing = existing ? I.asset : null;
      const risk = this.risk.evaluate(I, book, { bookId: I.strategyId, closing });
      this.write('risk', { intentId: I.id, strategyId: I.strategyId, asset: I.asset, side: I.side, approved: risk.approved, reasons: risk.reasons, checks: risk.checks, sizeUsd: risk.sizeUsd, marginUsd: risk.marginUsd, lev: risk.lev, rr: risk.rr, liqPx: risk.liqPx, costs: risk.costs, reversal: !!closing });
      if (!risk.approved) return reject(`risk: ${risk.reasons.join('; ')}`, risk);
      const { mids } = normMids(this.getMids());
      const mid = mids[I.asset] || risk.mid;
      let reversed = null;
      if (closing) {
        const tr = this.closePosition(I.strategyId, I.asset, 'reversed', 'system', { reversedBy: I.id });
        if (!tr.ok) return reject(`reversal could not close the existing ${existing.side}: ${tr.reason}`, risk);
        reversed = tr.trade;
      }
      const s = this.settings();
      const cr = this.om.create({
        cid: I.id, intentId: I.id, strategyId: I.strategyId, book: I.strategyId, env: 'paper', venue: 'paper', asset: I.asset, side: I.side, type: I.entry.type,
        px: I.entry.type === 'limit' ? I.entry.price : null, sizeUsd: risk.sizeUsd, margin: risk.marginUsd, lev: risk.lev, stopPx: I.stop, targetPx: I.targets[0],
        expiresAt: I.entry.type === 'limit' ? now + s.limitTimeoutMin * 60000 : null, decisionMid: mid, tick: I.entry.type === 'limit' ? this.tickFor(I.asset, I.entry.price) : null,
        entrySlipBps: risk.costs ? risk.costs.entrySlipBps : null,
        meta: { ...extraMeta(raw.meta), thesis: I.rationale, confidence: I.confidence, strategyId: I.strategyId, agentIds: I.agentIds, intent: I, risk: compactRisk(risk), orderId: I.id, decisionMid: mid, ...(manual ? { manual: true } : {}) },
      });
      if (!cr.ok) return reject(cr.reason, risk);
      const o = cr.order;
      this.write('order', { intentId: I.id, orderId: o.cid, strategyId: I.strategyId, asset: I.asset, side: I.side, state: 'new', orderType: o.type, px: o.px, sizeUsd: o.sizeUsd, margin: o.margin, lev: o.lev, stopPx: o.stopPx, targetPx: o.targetPx, expiresAt: o.expiresAt, decisionMid: mid, reversedTradeId: reversed ? reversed.id : null });
      let res;
      try { res = this.venues[I.strategyId].place(o, { mid, now }); } catch (e) { this.risk.noteExecError(e); res = { ok: false, reason: `venue error: ${e.message}` }; }
      if (!res.ok) {
        this.om.transition(o, 'rejected', res.reason);
        this.st.rejected++;
        if (reversed) this.write('incident', { what: 'reversal-second-leg-failed', intentId: I.id, reason: res.reason, closedTradeId: reversed.id });
        return { ok: false, reason: res.reason, risk, orderId: o.cid };
      }
      if (res.status === 'filled') {
        const fill = this.fillRecord(o, res.fill, mid, I.t, t0);
        this.om.addFill(o, fill);
        this.om.transition(o, 'filled', '', { positionId: res.position.id });
        this.recordFill(fill);
        this.emit('fill', { order: o, position: res.position });
      } else {
        this.om.transition(o, 'working', `limit resting at ${o.px}, expires ${new Date(o.expiresAt).toISOString()}`);
      }
      this.emitOrders();
      return { ok: true, orderId: o.cid, state: o.state, risk, fill: o.fills[0] || null, reversed: reversed ? reversed.id : null, latencyMs: Date.now() - t0 };
    } catch (e) {
      this.risk.noteExecError(e);
      this.write('incident', { what: 'submit-exception', intentId: I.id, error: String(e.stack || e).slice(0, 800) });
      return reject(`execution error: ${e.message}`);
    } finally {
      this.inFlight.delete(lock);
    }
  }

  // Risk preview for the manual ticket: same validation and the same risk checks as a real
  // submit, nothing journaled as an order, nothing placed, not counted toward rate limits.
  preview(raw, opts = {}) {
    const n = normalizeIntent(raw, this.now());
    if (!n.ok) return { ok: false, reason: n.reason, risk: null, preview: true };
    const I = n.intent;
    I.manual = true;
    if (opts.maxRiskUsd > 0) I.maxRiskUsd = +opts.maxRiskUsd;
    if (I.env !== 'paper') return { ok: false, reason: `environment '${I.env}' is locked`, risk: null, preview: true };
    const book = this.bookFor(I.strategyId);
    if (!book) return { ok: false, reason: `no paper book for strategy ${I.strategyId}`, risk: null, preview: true };
    const risk = this.risk.evaluate(I, book, { bookId: I.strategyId, closing: null, record: false });
    return { ok: risk.approved, reason: risk.approved ? '' : `risk: ${risk.reasons.join('; ')}`, risk, preview: true };
  }

  // Fill metrics: decision mid, fill price, slippage vs decision mid (bps, positive = adverse), latency.
  fillRecord(o, f, decisionMid, intentT, t0) {
    const dir = o.side === 'long' ? 1 : -1;
    const now = this.now();
    return {
      ...f, decisionMid, slippageBps: decisionMid > 0 ? dir * (f.px / decisionMid - 1) * 1e4 : null,
      latencyMs: intentT ? Math.max(0, now - intentT) : null, processingMs: t0 ? Date.now() - t0 : null, timeToFillMs: now - o.createdAt,
    };
  }

  recordFill(f) {
    this.st.filled++;
    if (Number.isFinite(f.slippageBps)) { this.st.slipSum += f.slippageBps; this.st.slipN++; }
    if (Number.isFinite(f.latencyMs)) { this.st.latSum += f.latencyMs; this.st.latN++; }
  }

  // ------------------------------------------------------------ fill-time re-check
  fillGate(bookId, o, px) {
    const extraGate = () => ((o && o.meta && o.meta.manual === true) || this.autoTradeOn() ? null : { name: 'auto-trading', detail: 'auto-trading is off' });
    const r = this.risk.checkFill(o, this.books[bookId], px, { bookId, extraGate });
    if (!r.ok && !r.defer) this.st.refusedAtFill++;
    return r;
  }

  // ------------------------------------------------------------ risk loop
  // One pass, every stage under the risk engine's guard:
  //   prices -> settings (auto-trading switch, trade management) -> equity:pre (daily-loss halt and
  //   drawdown kill evaluated BEFORE any resting order can fill, H1) -> each book (orders, stops,
  //   targets, liquidation) -> equity (baselines after closes) -> circuit.
  // A pass that fails any stage is not marked, so the heartbeat goes stale and orders are blocked.
  // Returns { ok, events, closed, unpriced, circuit }.
  tick() {
    const now = this.now();
    const pr = this.risk.guard('prices', () => normMids(this.getMids()), { critical: true });
    if (!pr.ok) {
      this.emit('tick', { ok: false, closed: [], unpriced: [], error: pr.error });
      return { ok: false, events: [], closed: [], unpriced: [], circuit: null, error: `prices: ${pr.error}` };
    }
    const { mids, newest } = pr.value;
    if (newest) this.risk.notePrice(newest);
    let failed = false;
    const unpriced = [], events = [], closed = [];
    const st = this.risk.guard('settings', () => { this.onSettingsChanged('settings'); this.cfg = this.mgmt(); });
    if (!st.ok) failed = true;
    const cfg = this.cfg;
    const pre = this.risk.guard('equity:pre', () => this.updateEquity(mids));
    if (!pre.ok) failed = true;
    for (const [id, book] of Object.entries(this.books)) {
      const r = this.risk.guard(`book:${id}`, () => this.workBook(id, book, mids, now, cfg), { critical: true });
      if (!r.ok) { failed = true; continue; }
      for (const u of r.value.unpriced) unpriced.push(`${u} (${id})`);
      events.push(...r.value.events); closed.push(...r.value.closed);
    }
    this.risk.setUnpriced(unpriced);
    const e = this.risk.guard('equity', () => this.updateEquity(mids));
    if (!e.ok) failed = true;
    const c = this.risk.guard('circuit', () => this.risk.circuit());
    if (!c.ok) failed = true;
    if (!failed) this.risk.markPass(now);
    if (events.length || closed.length) this.emitOrders();
    this.emit('tick', { ok: !failed, closed, unpriced });
    return { ok: !failed, events, closed, unpriced, circuit: c.value || null };
  }

  workBook(id, book, mids, now, cfg) {
    const res = this.venues[id].work(mids, now, cfg);
    const out = { events: [], closed: [], unpriced: res.unpriced || [] };
    for (const ev of res.events) {
      out.events.push({ ...ev, book: id });
      const o = ev.order && ev.order.cid ? this.om.get(ev.order.cid) : null;
      if (ev.type === 'filled') {
        if (o && !TERMINAL.has(o.state)) {
          const p = ev.position;
          const fill = this.fillRecord(o, { px: p.entry, usd: p.notional, fee: p.feeIn, liquidity: 'maker', t: now, fillModel: p.fillModel, observedPx: ev.observedPx }, o.decisionMid, o.meta && o.meta.intent && o.meta.intent.t, null);
          this.om.addFill(o, fill);
          this.om.transition(o, 'filled', '', { positionId: p.id });
          this.recordFill(fill);
        } else this.write('fill', { book: id, asset: ev.coin, unmanaged: true, positionId: ev.position && ev.position.id, fillPx: ev.position && ev.position.entry });
        this.emit('fill', { order: o, position: ev.position, book: id });
      } else if (ev.type === 'expired') {
        if (o && !TERMINAL.has(o.state)) this.om.transition(o, 'expired', 'not filled before expiry');
        else this.write('cancel', { book: id, asset: ev.coin, state: 'expired', unmanaged: true });
        this.st.expired++;
      } else if (ev.type === 'cancelled') {
        if (o && !TERMINAL.has(o.state)) this.om.transition(o, 'cancelled', `fill-time risk check: ${ev.reason}`);
        else this.write('cancel', { book: id, asset: ev.coin, reason: ev.reason, unmanaged: true });
        this.st.cancelled++;
      } else if (ev.type === 'fill_failed') {
        if (o && !TERMINAL.has(o.state)) this.om.transition(o, 'rejected', `ledger refused the fill: ${ev.reason}`);
        this.write('incident', { what: 'fill-failed', book: id, asset: ev.coin, reason: ev.reason, orderId: o && o.cid });
      } else if (ev.type === 'partial') {
        // Its own record type: the realised net is already inside the final close's pnl, so
        // counting it as a 'close' would double count it in attribution.
        this.write('partial', {
          book: id, intentId: ev.intentId, orderId: ev.cid || null, positionId: ev.positionId, strategyId: ev.strategyId || id, agentIds: ev.agentIds || [], asset: ev.coin, side: ev.side,
          partial: true, fraction: ev.fraction, size: ev.size, observedPx: ev.observedPx, exit: ev.fill, net: ev.net, fee: ev.fee, slippageUsd: ev.slipUsd, slipModel: ev.slipModel, reason: 'partial take-profit',
        });
        this.emit('partial', { book: id, position: (book && book.s && book.s.positions[ev.coin]) || null, ev });
      } else if (ev.type === 'breakeven' || ev.type === 'trail') {
        this.write('order', {
          book: id, intentId: ev.intentId, orderId: ev.cid || null, positionId: ev.positionId, strategyId: ev.strategyId || id, asset: ev.coin,
          action: ev.type === 'trail' ? 'trailing stop engaged' : 'stop moved to breakeven', stopFrom: ev.stopFrom, stopTo: ev.stopTo, px: ev.px,
        });
      }
    }
    for (const t of res) { this.journalClose(id, t, 'system'); out.closed.push(t); this.emit('closed', { book: id, trade: t }); }
    return out;
  }

  updateEquity(mids) {
    const S = this.risk.settings();
    const out = {};
    for (const [id, b] of Object.entries(this.books)) {
      out[id] = this.risk.control.updateEquity(id, b.equity(mids), { dailyLossPct: S.dailyLossPct, killPct: S.killPct, killBook: id === this.leadId });
    }
    return out;
  }

  // TRD-V6: re-bases the high-water mark of ONE sandbox book at its current equity, so a shadow
  // strategy frozen by the drawdown limit can trade again without resetting every paper account.
  // Person only (the control plane refuses anyone else). The lead desk is excluded: its drawdown
  // trips the kill switch, and re-arming that is what re-bases it.
  rebaseBook(id, by = 'user') {
    const book = this.bookFor(id);
    if (!book) return { ok: false, reason: `no book ${String(id).slice(0, 40)}` };
    if (id === this.leadId) return { ok: false, reason: 'the lead desk is re-based only by re-arming the kill switch' };
    const { mids } = normMids(this.getMids());
    return this.risk.control.rebaseBook(id, book.equity(mids), by);
  }

  journalClose(bookId, t, by) {
    const intent = t.meta && t.meta.intent;
    this.write('close', {
      book: bookId, intentId: intent ? intent.id : null, orderId: t.cid || null, positionId: t.id, strategyId: intent ? intent.strategyId : bookId, agentIds: intent ? intent.agentIds : [], regime: (t.meta && t.meta.regime) || null, asset: t.coin, side: t.side,
      reason: t.reason, by, entry: t.entry, exit: t.exit, observedPx: t.observedPx, triggerPx: t.triggerPx, liqPx: t.liqPx, size: t.size, notional: t.notional, lev: t.lev,
      pnl: t.pnl, pnlPct: t.pnlPct, gross: t.gross, feeIn: t.feeIn, feeOut: t.feeOut, fees: t.fees, funding: t.funding, slipIn: t.slipIn, slipOut: t.slipOut, slippageUsd: t.slippageUsd,
      gapLossUsd: t.gapLossUsd, gapBps: t.gapBps, riskUsd0: t.riskUsd0, openedAt: t.openedAt, closedAt: t.closedAt, fillModel: t.fillModel, exitSlipModel: t.exitSlipModel, reversedBy: t.reversedBy || null,
      partialNet: t.partialNet || 0,
    });
  }

  // ------------------------------------------------------------ manual / control actions
  // Closes a position at market (manual close, reversal, flatten). Journaled with fees, funding, slippage.
  // A paper fill needs a fresh price: a close on a price older than priceMaxAgeMs (or without a
  // timestamp) is refused rather than filled at a stale price.
  closePosition(bookId, asset, reason = 'manual', by = 'user', extra = {}) {
    const book = this.bookFor(bookId);
    if (!book) return { ok: false, reason: `no book ${bookId}` };
    if (!book.s.positions[asset]) return { ok: false, reason: `no ${asset} position` };
    const { mids, times } = normMids(this.getMids());
    const px = mids[asset];
    if (!(px > 0)) return { ok: false, reason: `no price for ${asset}` };
    const age = times[asset] ? this.now() - times[asset] : null;
    const maxAge = this.risk.settings().priceMaxAgeMs;
    if (age == null || age > maxAge) {
      const why = age == null ? `price for ${asset} has no timestamp` : `price for ${asset} is ${(age / 1000).toFixed(0)} s old (max ${maxAge / 1000} s)`;
      this.write('incident', { what: 'close-refused-stale-price', book: bookId, asset, reason, by, priceAgeMs: age });
      return { ok: false, reason: `${why}; cannot fill a paper close at a stale price` };
    }
    const t = book.close(asset, px, reason, this.now(), { closedBy: by, priceAgeMs: age, ...extra });
    this.journalClose(bookId, t, by);
    this.emit('closed', { book: bookId, trade: t });
    this.emitOrders();
    return { ok: true, trade: t };
  }

  cancel(cid, reason = 'cancelled', by = 'user') {
    const o = this.om.get(cid);
    if (!o || TERMINAL.has(o.state)) return { ok: false, reason: o ? `order is ${o.state}` : 'unknown order' };
    const v = this.venues[o.book];
    const r = v ? v.cancel(o) : { ok: false };
    this.om.transition(o, 'cancelled', `${reason} (by ${by})`);
    this.st.cancelled++;
    if (!r.ok) this.write('incident', { what: 'cancel-not-in-ledger', orderId: cid });
    this.emitOrders();
    return { ok: true };
  }

  // Cancels every working order in every book (or one book) in one synchronous pass.
  cancelAll(reason = 'cancel all', by = 'user', { book = null } = {}) {
    const ids = book ? [book] : Object.keys(this.books);
    const cancelled = [];
    for (const id of ids) {
      const v = this.venues[id];
      if (!v) continue;
      const gone = v.cancelAll();
      for (const lo of gone) {
        const o = lo.cid ? this.om.get(lo.cid) : null;
        if (o && !TERMINAL.has(o.state)) this.om.transition(o, 'cancelled', `${reason} (by ${by})`);
        else this.write('cancel', { book: id, asset: lo.coin, reason, by, unmanaged: true });
        cancelled.push(lo.cid || `${id}:${lo.coin}`);
      }
      // Managed orders the ledger no longer holds are closed out too, so nothing stays "working".
      for (const o of this.om.working({ book: id })) { this.om.transition(o, 'cancelled', `${reason} (by ${by}; not in ledger)`); cancelled.push(o.cid); }
    }
    this.st.cancelled += cancelled.length;
    this.write('cancel', { action: 'cancel-all', reason, by, book: book || 'all', count: cancelled.length, orderIds: cancelled });
    if (cancelled.length) this.log('warn', `cancelled ${cancelled.length} working order(s): ${reason}`);
    this.emitOrders();
    return { ok: true, cancelled: cancelled.length, orderIds: cancelled };
  }

  // Cancels everything, then closes every position at market. Positions without a price are reported.
  flattenAll(reason = 'flatten', by = 'user') {
    const c = this.cancelAll(reason, by);
    const closed = [], failed = [];
    for (const id of Object.keys(this.books)) {
      for (const asset of Object.keys(this.books[id].s.positions)) {
        const r = this.closePosition(id, asset, 'flatten', by, { flattenReason: reason });
        if (r.ok) closed.push(`${asset} (${id})`); else failed.push({ asset, book: id, reason: r.reason });
      }
    }
    if (failed.length) this.write('incident', { what: 'flatten-incomplete', failed, reason, by });
    return { ok: failed.length === 0, cancelled: c.cancelled, closed, failed };
  }

  // Funding from settled hourly rates for every book. provider(coin, fromMs) -> [{ t, rate }].
  // Overlapping calls (startup catch-up, the 5-minute timer, a reconnect) share one run, so
  // each settled hour is charged and journaled once.
  settleFunding(provider) {
    if (this.fundingRun) return this.fundingRun;
    this.fundingRun = this.settleFundingRun(provider).finally(() => { this.fundingRun = null; });
    return this.fundingRun;
  }

  async settleFundingRun(provider) {
    const now = this.now();
    const summary = { applied: 0, missing: [], errors: [] };
    for (const [id, b] of Object.entries(this.books)) {
      const r = await this.risk.guard(`funding:${id}`, () => b.settleFunding(provider, now));
      if (!r.ok) { summary.errors.push({ book: id, error: r.error }); continue; }
      for (const a of r.value.applied) {
        const p = Object.values(b.s.positions).find((x) => x.id === a.positionId);
        this.write('funding', { book: id, asset: a.coin, hour: a.hour, rate: a.rate, pay: a.pay, positionId: a.positionId, afterClose: a.afterClose === true, intentId: p && p.meta && p.meta.intent ? p.meta.intent.id : null, source: 'Hyperliquid fundingHistory (settled)' });
      }
      summary.applied += r.value.applied.length;
      for (const m of r.value.missing) summary.missing.push({ book: id, ...m });
      for (const e of r.value.errors) summary.errors.push({ book: id, ...e });
    }
    if (summary.missing.length || summary.errors.length) {
      this.write('incident', { what: 'funding-coverage', missing: summary.missing.slice(0, 50), errors: summary.errors.slice(0, 20) });
      this.log('warn', `funding: ${summary.missing.length} settled hour(s) missing, ${summary.errors.length} fetch error(s); will retry`);
    }
    return summary;
  }

  // Consistency of positions vs intents vs orders. Returns { ok, issues }.
  // Positions carried over from the previous build (meta.legacy, set by Paper.migrate) have no
  // intent by design: they are listed in `legacy` and journaled once as information, not as issues.
  reconcile() {
    const issues = [], legacy = [], legacyNew = [];
    const control = this.risk.control;
    for (const [id, b] of Object.entries(this.books)) {
      const pos = b.s.positions, ords = b.s.orders || [];
      for (const o of ords) {
        if (pos[o.coin]) issues.push(`${id}: order on ${o.coin} while a position is open (orphan risk)`);
        if (!o.cid) issues.push(`${id}: order on ${o.coin} has no client order id`);
        else {
          const m = this.om.get(o.cid);
          if (!m) issues.push(`${id}: ledger order ${o.cid} is not tracked by the order manager`);
          else if (m.state !== 'working' && m.state !== 'partially_filled') issues.push(`${id}: ledger order ${o.cid} is ${m.state} in the order manager`);
        }
        if (control.killed || control.paused) issues.push(`${id}: order ${o.cid || o.coin} is working while the desk is ${control.killed ? 'killed' : 'paused'}`);
      }
      if (ords.filter((o, i) => ords.findIndex((x) => x.coin === o.coin) !== i).length) issues.push(`${id}: more than one order on the same coin`);
      for (const p of Object.values(pos)) {
        const dir = p.side === 'long' ? 1 : -1;
        if (!p.meta || !p.meta.intent) {
          if (p.meta && p.meta.legacy === true) {
            legacy.push(`${id}: ${p.coin}`);
            const key = `${id}:${p.id}:${p.coin}`;
            if (!this.legacyNoted.has(key)) { this.legacyNoted.add(key); legacyNew.push(`${id}: ${p.coin}`); }
          } else issues.push(`${id}: position ${p.coin} has no linked intent`);
        }
        if (!(p.stop > 0)) issues.push(`${id}: position ${p.coin} has no stop`);
        if (p.liqPx && (p.stop - p.liqPx) * dir < 0) issues.push(`${id}: position ${p.coin} stop ${p.stop} is beyond its liquidation price ${p.liqPx}`);
      }
    }
    for (const o of this.om.working()) {
      const b = this.books[o.book];
      if (!b || !(b.s.orders || []).some((x) => x.cid === o.cid)) issues.push(`order ${o.cid} is ${o.state} in the order manager but missing from ledger ${o.book}`);
    }
    if (issues.length) this.write('reconcile', { ok: false, issues });
    if (legacyNew.length) {
      const info = `${legacyNew.length} open position(s) were carried over from the previous build and have no linked intent (expected): ${legacyNew.join(', ')}`;
      this.write('reconcile', { ok: true, info, legacy: legacyNew });
      this.log('info', `reconcile: ${info}`);
    }
    return { ok: issues.length === 0, issues, legacy, t: this.now() };
  }

  orders(filter = {}) { return this.om.list(filter); }

  stats() {
    const s = this.st;
    return {
      submitted: s.submitted, filled: s.filled, rejected: s.rejected, cancelled: s.cancelled, expired: s.expired, refusedAtFill: s.refusedAtFill,
      avgSlippageBps: s.slipN ? s.slipSum / s.slipN : null, avgLatencyMs: s.latN ? s.latSum / s.latN : null, working: this.om.working().length,
    };
  }

  emitOrders() { this.emit('orders', { working: this.om.working(), recent: this.om.list({ limit: 50 }), stats: this.stats() }); }
}

// Caller meta minus the reserved audit-trail keys (a caller cannot overwrite the linked intent or risk result).
function extraMeta(m) {
  const out = {};
  if (!m || typeof m !== 'object' || Array.isArray(m)) return out;
  for (const [k, v] of Object.entries(m)) if (!RESERVED_META.has(k)) out[k] = v;
  return out;
}

function compactRisk(r) {
  return { approved: r.approved, t: r.t, sizeUsd: r.sizeUsd, marginUsd: r.marginUsd, lev: r.lev, rr: r.rr, liqPx: r.liqPx, mmr: r.mmr, entryPx: r.entryPx, stopPx: r.stopPx, targetPx: r.targetPx, riskUsd: r.riskUsd, costs: r.costs, checks: r.checks };
}

module.exports = { ExecutionEngine, normalizeIntent, normMids };

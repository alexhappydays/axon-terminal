'use strict';
// OVERNIGHT NASDAQ desk (the NT screen): long the Nasdaq-100 from the US close to the next open, every
// trading day. Rules and costs: ./logic.js. Research: ./research.js and docs/OVERNIGHT.md.
//
// PAPER (always on unless switched off): the book 'overnight' buys QQQ at the last trade before the close
// and sells at the first trade after the open, both read from Alpaca's full-market (SIP) minute bars once
// they are 20 minutes old (the free plan's limit), so fills are the real prints, not guesses. P&L is charged
// the chosen venue's costs (default: MNQ futures). A night the app was not running for is not traded.
//
// LIVE (IBKR micro Nasdaq futures, MNQ): only through the live gate (paper record, cap, funded account,
// your authorization, a validated adapter) and only with YOUR approval of each night's trade, given in the
// app and confirmed in a native dialog (main.js). The approved buy goes in seconds before the close; the
// sell goes in automatically at the open (closing never needs approval). One contract at most, 2x at most.
// Orders are sent once: an unknown outcome is resolved by client order id, never re-sent. The exit sells
// at most what this desk bought and IBKR shows as held. The headless server never trades live.
const crypto = require('crypto');
const L = require('./logic');
const livegate = require('../livegate');
const { recordFor } = require('../trackrecord');

const BOOK = 'overnight';
// Owner's choice (2026-12-15): live unlocks after 20 paper nights over 30+ days, net positive, drawdown
// <= 15%. Profit factor >= 1.0 (not the general 1.2): the strategy's own 17-year profit factor is ~1.2, so a
// 20-night sample cannot be held to it; the backtest is the evidence of edge, the paper record is the
// evidence that the desk runs correctly.
const OVERNIGHT_GATE = Object.freeze({ minDays: 30, minTrades: 20, minProfitFactor: 1.0, minReturnPct: 0, maxDrawdownPct: 15 });
const TICK_MS = 5000;
const DATA_DELAY_MS = 20 * 60e3;      // free SIP data must be >15 min old
const MAX_TRADES = 3000;
const ACCT_TTL_MS = 15e3;

class OvernightTrader {
  /**
   * store, alpaca (AlpacaClient feed 'sip': bars()), ibkr (IbkrGateway), getSettings() -> { liveAuthorized },
   * liveAllowed (false on the headless server), killed(), audit, emit, alert, log, now.
   */
  constructor({ store, alpaca = null, ibkr = null, getSettings = () => ({}), liveAllowed = true, killed = () => false, audit = () => {}, emit = () => {}, alert = () => {}, log = () => {}, now = Date.now } = {}) {
    Object.assign(this, { store, alpaca, ibkr, getSettings, liveAllowed, killed, audit, emit, alert, log, now });
    const c = store.load('overnight', null) || {};
    this.cfg = { enabled: c.enabled !== false, paused: !!c.paused, mode: c.mode === 'live' && liveAllowed ? 'live' : 'paper', strategy: L.clampCfg(c.strategy || {}) };
    const b = store.load('overnight-book', null);
    this.b = b && b.v === 1 ? b : this.freshBook(this.cfg.strategy.startCash);
    const lv = store.load('overnight-live', null) || {};
    // A proposal never survives a restart; an open live position does (it is re-read from IBKR at the exit).
    this.live = { proposal: null, pos: lv.pos && typeof lv.pos === 'object' ? lv.pos : null, trades: Array.isArray(lv.trades) ? lv.trades.slice(-200) : [], decided: lv.decided && typeof lv.decided === 'object' ? lv.decided : {}, account: null, acctAt: 0, error: null, note: null, busy: false, tryAt: 0, tickleAt: 0, ready: null, readyAt: 0 };
    this.data = { error: null, at: null };
    this.timer = null; this.ticking = false; this.dirty = false;
  }
  freshBook(cash) { return { v: 1, start: cash, cash, createdAt: this.now(), trades: [], curve: [{ t: this.now(), v: cash }], pending: null, done: {}, log: [] }; }

  /* ------------------------------------------------------------------ lifecycle */
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch((e) => this.log('warn', `[overnight] tick: ${e.message}`)), TICK_MS);
    if (this.timer.unref) this.timer.unref();
    this.tick().catch(() => {});
  }
  stop() { clearInterval(this.timer); this.timer = null; this.save(); }
  save() {
    if (this.b.trades.length > MAX_TRADES) this.b.trades.splice(0, this.b.trades.length - MAX_TRADES);
    if (this.b.log.length > 200) this.b.log.splice(0, this.b.log.length - 200);
    this.b.done = pruneDates(this.b.done);
    this.store.save('overnight-book', this.b);
    this.store.save('overnight-live', { pos: this.live.pos, trades: this.live.trades.slice(-200), decided: pruneDates(this.live.decided) });
    this.dirty = false;
  }
  note(msg) { this.b.log.push({ t: this.now(), msg: String(msg).slice(0, 240) }); this.dirty = true; }

  /** One tick at a time (CLAUDE.md): work is claimed before any await. */
  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try { await this.tickOnce(); } finally { this.ticking = false; }
  }
  async tickOnce() {
    const now = this.now();
    this.paperEntry(now);
    await this.paperPrices(now).catch((e) => { this.data.error = e.message; });
    if (this.liveAllowed) await this.liveStep(now).catch((e) => { this.live.error = e.message; this.dirty = true; });
    if (this.dirty) { this.save(); this.emit('overnight', this.status()); }
  }

  /* ------------------------------------------------------------------ paper */
  /** At the close (from 2 min before to 15 min after) the book commits to tonight's hold. */
  paperEntry(now) {
    const h = L.nextHold(now - 15 * 60e3);
    if (!h || this.b.pending || this.b.done[h.date]) return;
    if (now < h.closeMs - 120e3 || now > h.closeMs + 15 * 60e3) return;
    const skip = !this.cfg.enabled ? 'switched off' : this.cfg.paused ? 'paused' : this.killed() ? 'kill switch is tripped' : null;
    if (skip) { this.b.done[h.date] = `skipped: ${skip}`; this.note(`${h.date}: no trade tonight (${skip})`); return; }
    const lev = this.cfg.strategy.lev;
    this.b.pending = { ...h, lev, notional: L.paperNotional(this.b.cash, lev), venue: this.cfg.strategy.venue, rateApr: this.cfg.strategy.rateApr, entry: null, exit: null, committedAt: now };
    this.b.done[h.date] = 'held';
    this.note(`${h.date}: long ${L.SYMBOL} at the close, $${Math.round(this.b.pending.notional).toLocaleString('en-US')} (${lev}x), out at the ${h.nextDate} open`);
    this.dirty = true;
  }
  /** Fills come from SIP minute bars once they are 20 minutes old; then the hold is settled. */
  async paperPrices(now) {
    const p = this.b.pending;
    if (!p) return;
    if (p.entry == null && now >= p.closeMs + DATA_DELAY_MS) {
      const bar = await this.minuteBar(p.closeMs - 60e3, now);
      if (bar) { p.entry = bar.c; p.entrySrc = `last trade before the close (SIP ${new Date(bar.t).toISOString().slice(11, 16)} UTC bar)`; this.dirty = true; }
    }
    if (p.entry != null && p.exit == null && now >= p.openMs + DATA_DELAY_MS) {
      const bar = await this.minuteBar(p.openMs, now);
      if (bar) { p.exit = bar.o; p.exitSrc = `first trade after the open (SIP ${new Date(bar.t).toISOString().slice(11, 16)} UTC bar)`; this.settle(p, now); }
    }
    // Data that never arrives (no Alpaca keys for days): the hold is dropped, not guessed.
    if (this.b.pending && now > this.b.pending.openMs + 4 * 86400e3) { this.note(`${p.date}: dropped, no price data (${this.data.error || 'unknown'})`); this.b.done[p.date] = 'dropped: no data'; this.b.pending = null; this.dirty = true; }
  }
  /** The one-minute bar starting at tMs (or the nearest one within 2 minutes). */
  async minuteBar(tMs, now) {
    if (!this.alpaca || !this.alpaca.configured()) { this.data.error = 'no Alpaca keys (Settings › API keys): the paper book needs SIP minute bars for its fills'; return null; }
    if (this.data.lastTry && now - this.data.lastTry < 60e3) return null;
    this.data.lastTry = now;
    const got = await this.alpaca.bars([L.SYMBOL], { tf: '1m', start: tMs - 120e3, end: Math.min(now - DATA_DELAY_MS, tMs + 180e3), maxPages: 2 });
    const bars = (got && got[L.SYMBOL]) || [];
    const best = bars.filter((b) => Math.abs(b.t - tMs) <= 120e3).sort((a, b) => Math.abs(a.t - tMs) - Math.abs(b.t - tMs))[0] || null;
    this.data = { ...this.data, error: best ? null : `no ${L.SYMBOL} minute bar near ${new Date(tMs).toISOString()} yet`, at: now };
    return best;
  }
  settle(p, now) {
    const ret = p.exit / p.entry - 1;
    const cost = L.holdCost(p.venue, { nights: p.nights, hours: p.hours }, p.rateApr);
    const tradeCost = (L.VENUES[p.venue] || L.VENUES.mnq).tradeBp / 1e4;
    const gross = p.notional * ret;
    const fees = p.notional * tradeCost, funding = p.notional * (cost - tradeCost);
    const pnl = Math.round((gross - fees - funding) * 100) / 100;   // the ledger moves in cents, as the trade record shows
    this.b.cash = Math.round((this.b.cash + pnl) * 100) / 100;
    const t = { id: `ovn-${p.date}`, coin: 'NDX', side: 'long', date: p.date, exitDate: p.nextDate, openedAt: p.closeMs, closedAt: p.openMs, entry: p.entry, exit: p.exit, notional: +p.notional.toFixed(2), lev: p.lev, retPct: +(ret * 100).toFixed(4), gross: +gross.toFixed(2), fees: +fees.toFixed(2), funding: +funding.toFixed(2), pnl, nights: p.nights, venue: p.venue, entrySrc: p.entrySrc, exitSrc: p.exitSrc };
    this.b.trades.push(t);
    this.b.curve.push({ t: p.openMs, v: +this.b.cash.toFixed(2) });
    this.b.pending = null;
    this.audit('overnight-paper', t);
    this.note(`${p.date}: ${L.SYMBOL} ${p.entry} -> ${p.exit} (${t.retPct >= 0 ? '+' : ''}${t.retPct.toFixed(2)}%), P&L $${t.pnl.toFixed(2)} after $${(t.fees + t.funding).toFixed(2)} costs`);
    this.dirty = true;
  }
  /** Book view in the shape the track record reads (trades with pnl/closedAt, curve {t,v}). */
  bookView() {
    const b = this.b, cash = b.cash;
    return { s: { start: b.start, trades: b.trades, curve: b.curve, positions: b.pending ? { NDX: { side: 'long' } } : {} }, equity: () => cash, maxTrades: MAX_TRADES };
  }
  record() { return recordFor(BOOK, 'Overnight Nasdaq', this.bookView(), { now: this.now(), gate: OVERNIGHT_GATE }); }

  /* ------------------------------------------------------------------ live: readiness */
  async liveAccount(force = false) {
    if (!this.ibkr) throw new Error('no IBKR adapter');
    if (!force && this.live.account && this.now() - this.live.acctAt < ACCT_TTL_MS) return this.live.account;
    try { this.live.account = await this.ibkr.account(); this.live.acctAt = this.now(); this.live.error = null; }
    catch (e) { this.live.account = null; this.live.error = e.message; throw e; }
    return this.live.account;
  }
  /**
   * The live gate for this desk. On an IBKR PAPER account (id DU...) the paper-record and funds checks are
   * waived: it is a full end-to-end run with simulated money. Every other check still applies.
   */
  readiness(acct = this.live.account) {
    const row = this.record();
    const val = this.store.load('ibkr-validation', null);
    const fresh = !!(val && val.ok && this.now() - val.at < 30 * 86400e3);
    const adapter = { ready: fresh, detail: fresh ? `validated on IBKR paper account ${val.account} on ${new Date(val.at).toISOString().slice(0, 10)} (placed, found and cancelled an order)` : 'the IBKR adapter has not been validated yet (NT › VALIDATE ON IBKR PAPER, with the gateway logged into your paper account)' };
    const account = acct ? { configured: true, address: acct.id, asOf: acct.asOf, perps: { accountValue: acct.netLiq } } : { configured: true, address: '', error: this.live.error || 'the IBKR gateway has not been reached yet' };
    const s = this.getSettings() || {};
    const r = livegate.readiness({ track: { rows: [row] }, account, settings: { liveCapUsd: this.cfg.strategy.capUsd, liveAuthorized: s.liveAuthorized }, adapter }, { capMaxUsd: L.CAP_MAX_USD });
    if (acct && acct.paper) {
      for (const c of r.checks) if (c.id === 'track' || c.id === 'funds') { c.ok = true; c.detail = `IBKR paper account ${acct.id}: test run with simulated money`; }
      r.blockers = r.checks.filter((c) => !c.ok).map((c) => c.detail);
      r.available = r.blockers.length === 0;
      r.strategies = r.available ? [BOOK] : [];
    }
    r.paperAccount = !!(acct && acct.paper);
    return r;
  }

  /* ------------------------------------------------------------------ live: the night */
  async liveStep(now) {
    if (this.live.busy) return;
    // The exit comes first: a held position is sold at the open whatever the mode or the kill switch.
    if (this.live.pos && now >= this.live.pos.openMs + this.cfg.strategy.exitDelaySec * 1000) return this.liveExit(now);
    if (this.cfg.mode !== 'live') { if (this.live.proposal) { this.live.proposal = null; this.dirty = true; } return; }
    if (now - this.live.tickleAt > 60e3) { this.live.tickleAt = now; this.ibkr.tickle().catch(() => {}); }
    // Tonight's proposal is judged against its own close, not "the next close" (which moves on at 16:00).
    const pr = this.live.proposal;
    if (pr) {
      if (now < pr.deadline) return;
      if (pr.approved && pr.state === 'approved' && now < pr.closeMs + 2 * 60e3) return this.liveEntry(pr, now);
      this.live.proposal = null;
      this.live.decided[pr.date] = pr.approved ? 'missed: the app was not running at the close' : 'not approved in time';
      this.note(`${pr.date}: no live trade (${this.live.decided[pr.date]})`);
      return;
    }
    const h = L.nextHold(now);
    if (!h) return;
    const deadline = h.closeMs - this.cfg.strategy.entryLeadSec * 1000;
    if (this.live.decided[h.date] || this.live.pos) return;
    if (now < h.closeMs - this.cfg.strategy.approvalLeadMin * 60e3 || now >= deadline - 60e3) return;
    if (now - this.live.tryAt < 60e3) return;
    this.live.tryAt = now;
    await this.propose(h, now);
  }
  async propose(h, now) {
    this.live.busy = true;
    try {
      if (this.killed()) { this.live.note = 'kill switch is tripped'; return; }
      if (!this.cfg.enabled || this.cfg.paused) { this.live.note = 'the desk is off or paused'; return; }
      const acct = await this.liveAccount(true);
      const ready = this.readiness(acct);
      this.live.ready = ready;
      if (!ready.available) { this.live.note = `live locked: ${ready.blockers[0]}`; return; }
      const c = L.pickContract(await this.ibkr.futures(L.MNQ.symbol), h.date);
      if (!c) { this.live.note = 'no MNQ contract found'; return; }
      const price = await this.ibkr.price(c.conid);
      const z = L.liveContracts({ netLiq: acct.netLiq, lev: this.cfg.strategy.lev, price, capUsd: this.cfg.strategy.capUsd });
      if (!z.contracts) { this.live.note = `no live trade tonight: ${z.why}`; return; }
      const margin = await this.ibkr.marginFor(acct.id, { conid: c.conid, side: 'BUY', qty: z.contracts }).catch(() => null) ?? z.notional * 0.1;
      const held = acct.positions.filter((p) => p.conid === c.conid || /MNQ|NQ/.test(p.desc)).length;
      const g = livegate.guardOrder({ strategyId: BOOK, notionalUsd: z.notional, marginUsd: margin, riskUsd: z.stress, riskLabel: 'loss on a 10% overnight gap' }, { ready, livePositions: held, liveOrders: 0, approved: true });
      if (!g.ok) { this.live.note = `live: ${g.reason}`; return; }
      this.live.proposal = { id: crypto.randomUUID(), date: h.date, nextDate: h.nextDate, closeMs: h.closeMs, openMs: h.openMs, deadline: h.closeMs - this.cfg.strategy.entryLeadSec * 1000, conid: c.conid, expiry: c.expirationDate, qty: z.contracts, price, notional: +z.notional.toFixed(0), stress: +z.stress.toFixed(0), margin: +Number(margin).toFixed(0), lev: this.cfg.strategy.lev, account: acct.id, paperAccount: acct.paper, approved: false, state: 'waiting', createdAt: now };
      this.live.note = 'tonight\'s trade is waiting for your approval';
      this.alert('trade', `APPROVE? Overnight: BUY ${z.contracts} MNQ at the close`, `$${z.notional.toFixed(0)} notional (${this.cfg.strategy.lev}x) on ${acct.paper ? 'IBKR PAPER' : 'IBKR LIVE'} ${acct.id} · 10% gap = −$${z.stress.toFixed(0)} · sell at the ${h.nextDate} open`);
    } finally { this.live.busy = false; this.dirty = true; }
  }
  /** Approve or reject tonight's proposal. Only the user; main.js also requires a native confirmation. */
  async decideLive(id, yes, by) {
    if (by !== 'user') return { ok: false, reason: 'only you can approve a live trade' };
    const pr = this.live.proposal;
    if (!pr || pr.id !== id) return { ok: false, reason: 'proposal not found (expired or already decided)' };
    if (!yes) { this.live.proposal = null; this.live.decided[pr.date] = 'rejected by you'; this.audit('overnight-live-reject', { date: pr.date }); this.dirty = true; return { ok: true }; }
    if (this.now() >= pr.deadline) return { ok: false, reason: 'too late: the buy would have gone in already' };
    if (this.killed()) return { ok: false, reason: 'kill switch is tripped' };
    if (pr.approved) return { ok: true, note: 'already approved' };
    pr.approved = true; pr.state = 'approved'; pr.approvedAt = this.now();
    this.audit('overnight-live-approve', { date: pr.date, qty: pr.qty, account: pr.account });
    this.dirty = true;
    return { ok: true, note: `approved: BUY ${pr.qty} MNQ goes in ${this.cfg.strategy.entryLeadSec} s before the close` };
  }
  async liveEntry(pr, now) {
    pr.state = 'sending';                           // claimed before any await
    this.live.busy = true;
    const cOID = `axovn-${pr.date}-in`;
    try {
      if (this.killed()) throw new Error('kill switch is tripped');
      const acct = await this.liveAccount(true);
      if (acct.id !== pr.account) throw new Error(`the gateway is now logged into ${acct.id}, not ${pr.account}`);
      const ready = this.readiness(acct);
      const held = acct.positions.filter((p) => p.conid === pr.conid).length;
      const g = livegate.guardOrder({ strategyId: BOOK, notionalUsd: pr.notional, marginUsd: pr.margin, riskUsd: pr.stress, riskLabel: 'loss on a 10% overnight gap' }, { ready, livePositions: held, liveOrders: 0, approved: pr.approved === true });
      if (!g.ok) throw new Error(g.reason);
      let res;
      try { res = await this.ibkr.placeOrder(acct.id, { conid: pr.conid, side: 'BUY', qty: pr.qty, type: 'MKT', cOID }); res.status = res.status || 'Submitted'; }
      catch (e) {
        if (e.definite !== false) throw e;
        const f = await this.ibkr.resolveUnknown(cOID);          // never re-send
        res = f ? { orderId: f.orderId, status: f.status, resolved: true } : { orderId: null, status: 'unknown', resolved: true };
      }
      this.live.pos = { date: pr.date, nextDate: pr.nextDate, openMs: pr.openMs, conid: pr.conid, qty: pr.qty, account: acct.id, paperAccount: acct.paper, cOID, orderId: res.orderId, entryStatus: res.status, exitTries: 0, sentAt: this.now() };
      const rec = { t: this.now(), date: pr.date, side: 'BUY', qty: pr.qty, conid: pr.conid, account: acct.id, paperAccount: acct.paper, status: res.status, orderId: res.orderId, cOID, messages: res.messages || [] };
      this.live.trades.push(rec);
      this.live.decided[pr.date] = `sent (${res.status})`;
      this.audit('overnight-live-order', rec);
      this.alert('trade', `${acct.paper ? 'IBKR PAPER' : 'LIVE'}: BUY ${pr.qty} MNQ at the close · ${res.status}`, `sell goes in at the ${pr.nextDate} open`);
    } catch (e) {
      this.live.decided[pr.date] = `not sent: ${e.message}`;
      this.live.error = e.message;
      this.alert('warn', 'Overnight live buy NOT sent', e.message);
      this.audit('overnight-live-refused', { date: pr.date, reason: e.message });
    } finally { this.live.proposal = null; this.live.busy = false; this.dirty = true; }
  }
  /**
   * Sell at the open what this desk bought: min(IBKR position, filled entry quantity). Retries a definite
   * failure on the next tick with a new client order id (up to 5), only once IBKR shows no working sell.
   */
  async liveExit(now) {
    const pos = this.live.pos;
    if (now - (pos.lastTryAt || 0) < 30e3) return;
    pos.lastTryAt = now;
    this.live.busy = true;
    try {
      const acct = await this.liveAccount(true);
      if (acct.id !== pos.account) throw new Error(`the gateway is logged into ${acct.id}; log into ${pos.account} to sell the overnight position`);
      const orders = await this.ibkr.orders();
      const entry = orders.find((o) => o.cOID === pos.cOID);
      const working = orders.find((o) => o.cOID && o.cOID.startsWith(`axovn-${pos.date}-out`) && !/filled|cancel|reject|inactive/i.test(o.status));
      if (working) { this.live.note = `exit order ${working.orderId} is ${working.status}`; return; }
      const held = acct.positions.filter((p) => p.conid === pos.conid).reduce((a, p) => a + (p.qty || 0), 0);
      const bought = entry && entry.filled > 0 ? entry.filled : (/filled/i.test(pos.entryStatus || '') ? pos.qty : 0);
      const qty = Math.min(Math.max(0, held), bought);
      if (qty <= 0) {
        const rec = { t: this.now(), date: pos.date, side: 'SELL', qty: 0, status: held > 0 ? 'nothing of ours to sell' : 'flat', account: acct.id, paperAccount: acct.paper };
        this.live.trades.push(rec); this.live.pos = null;
        this.note(`${pos.date}: live position closed (${rec.status})`);
        return;
      }
      if (pos.exitTries >= 5) { this.alert('warn', 'Overnight exit FAILED 5 times', `Sell ${qty} MNQ in IBKR yourself (account ${acct.id})`); this.live.note = 'exit failed: sell manually in IBKR'; return; }
      const cOID = `axovn-${pos.date}-out-${pos.exitTries}`;
      pos.exitTries++;
      let res;
      try { res = await this.ibkr.placeOrder(acct.id, { conid: pos.conid, side: 'SELL', qty, type: 'MKT', cOID }); }
      catch (e) {
        if (e.definite !== false) throw e;
        const f = await this.ibkr.resolveUnknown(cOID);          // never re-send: the next tick re-reads IBKR
        res = f ? { orderId: f.orderId, status: f.status } : { orderId: null, status: 'unknown' };
      }
      const rec = { t: this.now(), date: pos.date, side: 'SELL', qty, conid: pos.conid, account: acct.id, paperAccount: acct.paper, status: res.status, orderId: res.orderId, cOID, messages: res.messages || [] };
      this.live.trades.push(rec);
      this.audit('overnight-live-order', rec);
      this.alert('trade', `${acct.paper ? 'IBKR PAPER' : 'LIVE'}: SELL ${qty} MNQ at the open · ${res.status}`, `overnight hold from ${pos.date}`);
    } catch (e) {
      this.live.error = `exit: ${e.message}`;
      if (!pos.warnedAt || now - pos.warnedAt > 15 * 60e3) { pos.warnedAt = now; this.alert('warn', 'Overnight exit blocked', e.message); }
    } finally { this.live.busy = false; this.dirty = true; }
  }

  /* ------------------------------------------------------------------ control + view */
  configure(patch, by) {
    if (by !== 'user') return { ok: false, reason: 'only you can change the overnight desk' };
    const p = patch || {};
    if (p.mode === 'live' && !this.liveAllowed) return { ok: false, reason: 'live trading is not available on the headless server' };
    if (typeof p.enabled === 'boolean') this.cfg.enabled = p.enabled;
    if (typeof p.paused === 'boolean') this.cfg.paused = p.paused;
    if (p.strategy && typeof p.strategy === 'object') this.cfg.strategy = L.clampCfg({ ...this.cfg.strategy, ...p.strategy });
    if (p.mode === 'paper' || p.mode === 'live') this.cfg.mode = p.mode;
    if (this.cfg.mode === 'paper' && this.live.proposal) this.live.proposal = null;
    this.store.save('overnight', this.cfg);
    this.emit('overnight', this.status());
    return { ok: true, cfg: this.cfg };
  }
  /** IBKR gateway, account, validation and the live checklist (refreshes the account when asked). */
  async ibkrStatus() {
    let acct = null;
    if (this.ibkr) acct = await this.liveAccount(true).catch(() => null);
    const val = this.store.load('ibkr-validation', null);
    return { port: this.cfg.strategy.ibkrPort, reachable: !!acct, account: acct, error: acct ? null : this.live.error, validation: val, readiness: this.readiness(acct), liveAllowed: this.liveAllowed };
  }
  async validate() {
    if (!this.ibkr) return { ok: false, error: 'no IBKR adapter' };
    if (this.live.busy) return { ok: false, error: 'a live order is being handled' };
    this.live.busy = true;
    try {
      const r = await this.ibkr.validate({ symbol: L.MNQ.symbol, pick: (list) => L.pickContract(list, L.nyDate(this.now())) });
      if (r.ok) this.store.save('ibkr-validation', { ok: true, at: r.at, account: r.account, steps: r.steps });
      this.audit('ibkr-validate', { ok: r.ok, account: r.account, error: r.error || null });
      return r;
    } finally { this.live.busy = false; }
  }
  status() {
    const now = this.now();
    const h = L.nextHold(now);
    const rec = this.record();
    const pend = this.b.pending;
    return {
      book: BOOK, cfg: this.cfg, killed: this.killed(), now,
      next: h ? { date: h.date, closeMs: h.closeMs, early: h.early, nextDate: h.nextDate, openMs: h.openMs, nights: h.nights } : null,
      upcoming: upcoming(h, 5),
      paper: { start: this.b.start, cash: this.b.cash, pending: pend, trades: this.b.trades.slice(-60).reverse(), log: this.b.log.slice(-30).reverse(), nTrades: this.b.trades.length, record: rec, curve: this.b.curve.slice(-400) },
      data: { error: this.data.error, at: this.data.at, alpaca: !!(this.alpaca && this.alpaca.configured()) },
      live: { allowed: this.liveAllowed, mode: this.cfg.mode, proposal: this.live.proposal, pos: this.live.pos, trades: this.live.trades.slice(-30).reverse(), account: this.live.account, error: this.live.error, note: this.live.note, busy: this.live.busy, gate: OVERNIGHT_GATE, capMaxUsd: L.CAP_MAX_USD, maxContracts: L.MAX_CONTRACTS, levMax: L.LEV_MAX, stressGap: L.STRESS_GAP },
      research: require('./research'),
      venues: Object.fromEntries(Object.entries(L.VENUES).map(([k, v]) => [k, v.label])),
    };
  }
}

/** The next n holds from h on: date, exit date, nights, early close. */
function upcoming(h, n) {
  const out = [];
  for (let x = h; x && out.length < n; x = L.holdFor(x.nextDate)) out.push({ date: x.date, nextDate: x.nextDate, nights: x.nights, early: x.early, closeMs: x.closeMs, openMs: x.openMs });
  return out;
}
function pruneDates(o) { const keys = Object.keys(o || {}).sort().slice(-60); return Object.fromEntries(keys.map((k) => [k, o[k]])); }

module.exports = { OvernightTrader, BOOK, OVERNIGHT_GATE };

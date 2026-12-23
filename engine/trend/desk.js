'use strict';
// TREND desk: daily trend following on Hyperliquid perpetuals, in two sleeves with separate paper books:
// majors (BTC, ETH, SOL) and memecoins (Hyperliquid's liquid meme perps). Rules: ./logic.js. Evidence:
// ./research.js, docs/TREND.md.
//
// PAPER ONLY. Once a day, five minutes after the UTC close, each sleeve reads Hyperliquid's CLOSED daily
// candles, computes target weights and trades toward them at the live mid plus slippage and the taker fee.
// Funding is charged every hour at Hyperliquid's live rate. A day the app was not running is rebalanced at
// the next start (the targets only use closed days, so nothing is back-filled at old prices).
// The app also re-runs the backtest on Hyperliquid's own daily history for each sleeve (memecoins have no
// longer history), shown next to the paper record.
const L = require('./logic');
const { recordFor } = require('../trackrecord');

const TICK_MS = 30e3;
const REBAL_DELAY_MS = 5 * 60e3;
const RESEARCH_EVERY_MS = 24 * 3600e3;
const SLIP = 0.0002, FEE = 0.00045;          // per side, as in logic.COSTS.tradeFrac
const MIN_TRADE_USD = 10;                    // Hyperliquid's minimum order value
const MAX_TRADES = 5000;
const HOUR = 3600e3, DAY = 86400e3;
const GATE = Object.freeze({ minDays: 30, minTrades: 20, minProfitFactor: 1.0, minReturnPct: 0, maxDrawdownPct: 35 });

class TrendDesk {
  /** hub: MarketHub (history, numericMids, ctx, registry); killed(); now(). */
  constructor({ store, hub, killed = () => false, audit = () => {}, emit = () => {}, alert = () => {}, log = () => {}, now = Date.now } = {}) {
    Object.assign(this, { store, hub, killed, audit, emit, alert, log, now });
    const c = store.load('trend', null) || {};
    this.cfg = Object.fromEntries(Object.keys(L.SLEEVES).map((id) => [id, L.clampCfg(c[id] || {}, L.DEFAULTS[id])]));
    const b = store.load('trend-book', null);
    this.b = b && b.v === 1 ? b : { v: 1, sleeves: {}, log: [] };
    for (const id of Object.keys(L.SLEEVES)) if (!this.b.sleeves[id]) this.b.sleeves[id] = this.freshSleeve(this.cfg[id].startCash);
    this.research = store.load('trend-research', null) || {};
    this.timer = null; this.ticking = false; this.dirty = false;
  }
  freshSleeve(cash) { return { start: cash, cash, pos: {}, trades: [], curve: [{ t: this.now(), v: cash }], lastRebal: null, fundAt: this.now(), fundingPaid: 0, feesPaid: 0 }; }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch((e) => this.log('warn', `[trend] tick: ${e.message}`)), TICK_MS);
    if (this.timer.unref) this.timer.unref();
    setTimeout(() => this.tick().catch(() => {}), 5000).unref?.();
  }
  stop() { clearInterval(this.timer); this.timer = null; this.save(); }
  save() {
    for (const s of Object.values(this.b.sleeves)) { if (s.trades.length > MAX_TRADES) s.trades.splice(0, s.trades.length - MAX_TRADES); if (s.curve.length > 3000) s.curve.splice(0, s.curve.length - 3000); }
    if (this.b.log.length > 300) this.b.log.splice(0, this.b.log.length - 300);
    this.store.save('trend-book', this.b);
    this.dirty = false;
  }
  note(msg) { this.b.log.push({ t: this.now(), msg: String(msg).slice(0, 300) }); this.dirty = true; }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;                       // claimed before any await
    try { await this.tickOnce(); } finally { this.ticking = false; }
  }
  async tickOnce() {
    const now = this.now();
    const mids = this.mids();
    this.mark(mids);
    for (const id of Object.keys(L.SLEEVES)) {
      this.accrueFunding(id, now, mids);
      const s = this.b.sleeves[id];
      const day = new Date(now).toISOString().slice(0, 10);
      const due = s.lastRebal !== day && now - Date.parse(`${day}T00:00:00Z`) >= REBAL_DELAY_MS && now >= (s.retryAt || 0);
      if (due && this.cfg[id].enabled) {
        await this.rebalance(id, day, mids).catch((e) => {
          s.retryAt = now + 5 * 60e3;                         // retry every 5 minutes, log once a day
          if (s.failDay !== day) { s.failDay = day; this.note(`${id}: rebalance failed (${e.message}); retrying every 5 minutes`); }
        });
      }
      const last = s.curve[s.curve.length - 1];
      if (!last || now - last.t >= HOUR) { const eq = this.equity(id, mids); if (eq != null) { s.curve.push({ t: now, v: +eq.toFixed(2) }); this.dirty = true; } }
    }
    if (!this.research.at || now - this.research.at > RESEARCH_EVERY_MS) await this.runResearch().catch((e) => { this.research.error = e.message; this.research.at = now; });
    if (this.dirty) { this.save(); this.emit('trend', this.status()); }
  }

  /* ------------------------------------------------------------------ prices */
  mids() { try { return this.hub.numericMids(); } catch { return {}; } }
  listed(coin) { try { return !!this.hub.registry.perp(coin); } catch { return false; } }
  async dailyCloses(coin, limit) {
    const r = await this.hub.history(`hl:${coin}`, '1d', { limit });
    const bars = (r && r.bars ? r.bars : []).filter((b) => b.closed !== false && b.c > 0);
    return bars;
  }

  /* ------------------------------------------------------------------ book */
  /** Sleeve equity marked at the live mid, or the last mid seen for a coin with no live price right now. */
  equity(id, mids) {
    const s = this.b.sleeves[id];
    let eq = s.cash;
    for (const [coin, p] of Object.entries(s.pos)) {
      const m = mids[coin] > 0 ? mids[coin] : p.mark;
      if (!(m > 0)) return null;
      eq += p.qty * (m - p.avg);
    }
    return eq;
  }
  /** Remembers the last live mid of every held coin (marks survive a feed gap or a delisting). */
  mark(mids) { for (const s of Object.values(this.b.sleeves)) for (const [coin, p] of Object.entries(s.pos)) if (mids[coin] > 0) p.mark = mids[coin]; }
  /** Hourly funding at Hyperliquid's live rate: longs pay a positive rate, shorts receive it. */
  accrueFunding(id, now, mids) {
    const s = this.b.sleeves[id];
    const hours = Math.floor((now - s.fundAt) / HOUR);
    if (hours < 1) return;
    let ctx = {};
    try { ctx = this.hub.ctx(); } catch { /* no data: assume the base rate */ }
    let paid = 0;
    for (const [coin, p] of Object.entries(s.pos)) {
      const m = mids[coin] || p.mark || p.avg;
      const rate = ctx[coin] && Number.isFinite(ctx[coin].fundingHr) ? ctx[coin].fundingHr : 0.0000125;   // HL base ~0.00125%/h
      paid += p.qty * m * rate * hours;          // the paper position was held the whole time, app open or not
    }
    s.cash -= paid; s.fundingPaid += paid; s.fundAt += hours * HOUR;
    if (paid) this.dirty = true;
  }
  /** Trades the sleeve toward today's targets. */
  async rebalance(id, day, mids) {
    const s = this.b.sleeves[id], C = this.cfg[id];
    if (this.killed()) { s.lastRebal = day; this.note(`${id} ${day}: no rebalance, kill switch is tripped`); return; }
    // Held coins are always included (a delisted coin is sold); a coin whose data is missing or stale is
    // left exactly as it is: a feed problem must never read as "no trend" and close a position.
    const coins = [...new Set([...L.SLEEVES[id].coins.filter((c) => this.listed(c)), ...Object.keys(s.pos)])];
    const sigs = {}, missing = [], hold = new Set();
    const yesterday = Date.parse(`${day}T00:00:00Z`) - DAY;
    for (const coin of coins) {
      if (!this.listed(coin)) { sigs[coin] = null; missing.push(`${coin} (no longer listed: closing)`); continue; }
      const bars = await this.dailyCloses(coin, 200).catch(() => null);
      if (!bars || !bars.length || bars[bars.length - 1].t < yesterday) { hold.add(coin); missing.push(`${coin} (${bars && bars.length ? 'stale data' : 'no data'}: left as is)`); continue; }
      const closes = bars.map((b) => b.c);
      sigs[coin] = L.signal(closes, C.longShort);
      if (!sigs[coin]) missing.push(`${coin} (${closes.length} days)`);
    }
    const { weights, gross, scale } = L.targets(Object.fromEntries(Object.entries(sigs).filter(([c]) => !hold.has(c))), C);
    const eq = this.equity(id, mids);
    if (eq == null || eq <= 0) throw new Error('a held coin has never had a price');
    const trades = [];
    for (const coin of coins) {
      if (hold.has(coin)) continue;
      const m = mids[coin];
      const p = s.pos[coin] || { qty: 0, avg: 0 };
      const cur = p.qty * (m || 0);
      const tgt = (weights[coin] || 0) * eq;
      if (!(m > 0)) { if (tgt || cur) this.note(`${id}: ${coin} has no live price, left as is`); continue; }
      const delta = tgt - cur;
      const small = Math.abs(delta) < C.minTradeFrac * Math.abs(tgt) && Math.sign(tgt) === Math.sign(cur);
      if (small || Math.abs(delta) < MIN_TRADE_USD) continue;
      trades.push(this.fill(id, coin, delta / m, m, day));
    }
    s.signals = { day, gross, scale, eq, sigs: Object.fromEntries(Object.entries(sigs).map(([k, v]) => [k, v && { score: v.score, vol: v.vol, votes: v.votes, weight: weights[k] }])), missing };
    s.lastRebal = day;
    this.note(`${id} ${day}: ${trades.length ? trades.map((t) => `${t.side} ${t.coin} $${Math.abs(t.notional).toFixed(0)}`).join(', ') : 'no trades needed'} · gross ${(gross * 100).toFixed(0)}%${missing.length ? ` · not enough history: ${missing.join(', ')}` : ''}`);
    if (trades.length) this.alert('trade', `TREND ${L.SLEEVES[id].label} rebalanced (paper)`, trades.map((t) => `${t.side} ${t.coin} $${Math.abs(t.notional).toFixed(0)}`).join(' · '));
    this.audit('trend-rebalance', { sleeve: id, day, trades: trades.length, gross });
  }
  /** Paper fill at the mid +/- slippage, taker fee; average price and realised P&L kept per coin. */
  fill(id, coin, qty, mid, day) {
    const s = this.b.sleeves[id];
    const px = mid * (1 + Math.sign(qty) * SLIP);
    const p = s.pos[coin] || { qty: 0, avg: px };
    let realised = 0;
    const closing = p.qty && Math.sign(qty) !== Math.sign(p.qty) ? Math.min(Math.abs(qty), Math.abs(p.qty)) : 0;
    if (closing) realised = closing * Math.sign(p.qty) * (px - p.avg);
    const fee = Math.abs(qty) * px * FEE;
    const nq = p.qty + qty;
    let avg = p.avg;
    if (Math.abs(nq) < 1e-12) { delete s.pos[coin]; }
    else {
      if (!p.qty || Math.sign(nq) !== Math.sign(p.qty)) avg = px;                     // opened or flipped
      else if (Math.abs(nq) > Math.abs(p.qty)) avg = (p.avg * Math.abs(p.qty) + px * (Math.abs(nq) - Math.abs(p.qty))) / Math.abs(nq);
      s.pos[coin] = { qty: nq, avg, mark: mid };
    }
    s.cash += realised - fee; s.feesPaid += fee;
    const t = { t: this.now(), day, coin, side: qty > 0 ? 'BUY' : 'SELL', qty: +qty.toPrecision(8), px: +px.toPrecision(8), notional: +(qty * px).toFixed(2), fee: +fee.toFixed(4), pnl: +(realised - fee).toFixed(2), closing: closing > 0, closedAt: this.now() };
    s.trades.push(t); this.dirty = true;
    return t;
  }

  /* ------------------------------------------------------------------ research */
  /** Backtest each sleeve on Hyperliquid's own daily history (all of it, up to 5000 days). */
  async runResearch() {
    const out = { at: this.now(), sleeves: {} };
    for (const id of Object.keys(L.SLEEVES)) {
      const series = {}, coins = {};
      for (const coin of L.SLEEVES[id].coins.filter((c) => this.listed(c))) {
        const bars = await this.dailyCloses(coin, 5000).catch(() => []);
        if (bars.length) { series[coin] = bars.map((b) => ({ t: b.t, c: b.c })); coins[coin] = { days: bars.length, from: new Date(bars[0].t).toISOString().slice(0, 10) }; }
      }
      const prev = this.research && this.research.sleeves && this.research.sleeves[id];
      if (!Object.keys(series).length && prev && prev.stats) { out.sleeves[id] = { ...prev, stale: `Hyperliquid history unavailable at ${new Date(this.now()).toISOString().slice(0, 16)}Z; showing the last result` }; continue; }
      const bt = Object.keys(series).length ? L.backtest(series, this.cfg[id]) : null;
      out.sleeves[id] = { coins, stats: bt && bt.stats, years: bt && bt.years, holdStats: holdStats(series, bt), cfg: { ...this.cfg[id] }, note: bt ? `Hyperliquid daily candles, ${bt.days.length} trading days` : 'no Hyperliquid history yet' };
    }
    this.research = out;
    this.store.save('trend-research', out);
    this.dirty = true;
  }

  /* ------------------------------------------------------------------ control + view */
  configure(patch, by) {
    if (by !== 'user') return { ok: false, reason: 'only you can change the trend desk' };
    for (const id of Object.keys(L.SLEEVES)) if (patch && patch[id] && typeof patch[id] === 'object') this.cfg[id] = L.clampCfg({ ...this.cfg[id], ...patch[id] }, L.DEFAULTS[id]);
    this.store.save('trend', this.cfg);
    if (patch && Object.keys(patch).some((k) => k in L.SLEEVES && ['longShort', 'volTarget', 'maxGross', 'minTradeFrac'].some((f) => f in (patch[k] || {})))) this.research.at = 0;   // re-run with the new settings
    this.emit('trend', this.status());
    return { ok: true, cfg: this.cfg };
  }
  record(id) {
    const s = this.b.sleeves[id];
    const mids = this.mids();
    const eq = this.equity(id, mids);
    return recordFor(`trend-${id}`, `Trend · ${L.SLEEVES[id].label}`, { s: { start: s.start, trades: s.trades.filter((t) => t.closing), curve: s.curve, positions: s.pos }, equity: () => (eq == null ? s.cash : eq), maxTrades: MAX_TRADES }, { now: this.now(), gate: GATE });
  }
  status() {
    const mids = this.mids();
    const now = this.now();
    const nextDay = Date.parse(`${new Date(now).toISOString().slice(0, 10)}T00:00:00Z`) + DAY + REBAL_DELAY_MS;
    const sleeves = {};
    for (const id of Object.keys(L.SLEEVES)) {
      const s = this.b.sleeves[id];
      const eq = this.equity(id, mids);
      const v = s.signals || null;
      sleeves[id] = {
        label: L.SLEEVES[id].label, coins: L.SLEEVES[id].coins, cfg: this.cfg[id], start: s.start, cash: s.cash, equity: eq, lastRebal: s.lastRebal, nextRebalMs: nextDay,
        fundingPaid: s.fundingPaid, feesPaid: s.feesPaid,
        positions: Object.entries(s.pos).map(([coin, p]) => { const m = mids[coin] || p.mark || null; return { coin, qty: p.qty, avg: p.avg, mid: m, live: !!mids[coin], notional: m ? p.qty * m : null, upnl: m ? p.qty * (m - p.avg) : null }; }),
        signals: v, trades: s.trades.slice(-50).reverse(), curve: s.curve.slice(-500), record: this.record(id),
      };
    }
    return { now, killed: this.killed(), sleeves, research: this.research, recorded: require('./research'), log: this.b.log.slice(-30).reverse(), gate: GATE, levMax: L.LEV_MAX };
  }
}

/** Equal-weight buy and hold over the same days as the backtest (benchmark, no costs). */
function holdStats(series, bt) {
  if (!bt || !bt.days.length) return null;
  const from = bt.days[0].date, by = {};
  for (const bars of Object.values(series)) for (let i = 1; i < bars.length; i++) { const d = new Date(bars[i].t).toISOString().slice(0, 10); if (d >= from) (by[d] = by[d] || []).push(bars[i].c / bars[i - 1].c - 1); }
  return L.stats(Object.keys(by).sort().map((d) => by[d].reduce((a, b) => a + b, 0) / by[d].length));
}

module.exports = { TrendDesk, GATE, holdStats };

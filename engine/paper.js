// Paper-trading ledger. Simulated fills against live Hyperliquid prices, with fees,
// slippage and funding so results are not flattered. The backtester reuses this exact
// class, so live paper results and backtests follow one rulebook.
//
// The cost arithmetic (P&L, funding sign, maker/taker fees, slippage) is unchanged from the
// audited version and conserves to 6 decimals. Changes from the audit:
// - TRD-13: a resting limit fills only when price trades THROUGH the limit by at least one
//   tick; the position records that queue position is not modelled.
// - H1: an optional fill gate (the risk engine's fill-time re-check) decides whether a
//   resting order may fill, must wait, or is cancelled. cancelOrder/cancelAllOrders exist
//   and are used.
// - TRD-11: no market open while an order is working on the coin (no orphaned orders).
// - H4/TRD-5: liquidation at the position's real liquidation price (from the risk engine's
//   Hyperliquid margin tiers, or a conservative fallback); stops fill at the worse of the
//   trigger and the observed price, and the gap loss beyond the planned stop loss is recorded.
//   A liquidation loses the isolated margin.
// - TRD-12/TRD-17: max drawdown and trade statistics cover the full history (running
//   aggregates), not the last 4000 curve points / 500 trades. The equity curve is thinned
//   instead of cut: points older than 30 days keep one point per UTC day (the last, which is
//   what daily returns use), the older half of the rest one per hour. maxCurve points then
//   cover about 9 years; only beyond that are the oldest daily points dropped (curveInfo()).
// - TRD-18/DATA-1/funding: settleFunding() charges settled hourly rates from a
//   fundingHistory provider, catching up hours the app was down; paid and received are
//   tracked separately. Overlapping calls share one run (no double charge).
// - Exits (stops, manual closes, partials) can use an order-book slippage estimate through
//   setExitSlip(); the flat SLIP is the floor and the fallback when no fresh book exists.
// - H2: migrate() repairs an empty equity curve (it made mark() throw on every tick).
const TAKER = 0.00045;  // Hyperliquid base taker fee
const MAKER = 0.00015;  // Hyperliquid base maker fee (resting limit orders)
const SLIP = 0.0003;    // assumed slippage on market fills
const HOUR = 3600e3;
const DAY = 86400e3;
const FILL_MODEL = 'limit fills need a trade-through of >= 1 tick; queue position is not modelled (optimistic)';

// Hyperliquid perp price tick: at most 5 significant figures and at most (6 - szDecimals)
// decimals; integer prices are always allowed.
function tickSize(px, szDecimals = null) {
  if (!(px > 0)) return null;
  const sig = Math.pow(10, Math.floor(Math.log10(px)) - 4);
  const dec = szDecimals == null ? 0 : Math.pow(10, -(6 - szDecimals));
  return Math.max(Math.min(sig, 1), dec);
}

// Conservative isolated liquidation when no margin tiers are known: assume the coin's max
// leverage equals the chosen leverage (maintenance rate 1/(2*lev)), the closest possible liquidation.
function fallbackLiq(side, entry, size, margin, lev) {
  if (!(entry > 0) || !(size > 0) || !(margin > 0) || !(lev > 0)) return null;
  const l = 0.5 / lev;
  const px = side === 'long' ? (entry - margin / size) / (1 - l) : (entry + margin / size) / (1 + l);
  return px > 0 ? px : null;
}

class Paper {
  // opts: { maxTrades, maxCurve, liq: (coin, side, entry, size, margin, lev) => px|null, now }
  constructor(store, startEquity, name = 'paper', opts = {}) {
    this.store = store;
    this.name = name;
    this.maxTrades = opts.maxTrades || 500;
    this.maxCurve = opts.maxCurve || 4000;
    this.liqFn = opts.liq || null;
    // Live paper books settle funding from the exchange's settled hours; a position that closes with
    // settled hours still uncharged leaves a funding tail that the next settlement charges to the
    // closed trade. Backtests charge funding from their own rates map and switch this off.
    this.fundingTail = opts.fundingTail !== false;
    this.gate = null;
    this.exitSlipFn = null;
    this.fundingRun = null;
    const info = store.loadInfo ? store.loadInfo(name, null) : { state: 'ok', data: store.load(name, null) };
    this.health = { state: info.data ? info.state : info.state === 'corrupt' ? 'corrupt' : 'new', error: info.error || null, quarantined: info.quarantined || null, restoredFrom: info.restoredFrom || null };
    this.s = info.data || this.fresh(startEquity);
    this.migrate();
  }

  // Positions saved by older builds lack fields this ledger relies on; fill them in so they close cleanly.
  migrate(now = Date.now()) {
    const s = this.s;
    if (!s.orders) s.orders = [];
    if (!s.positions) s.positions = {};
    if (!s.trades) s.trades = [];
    if (s.funding == null) s.funding = 0;
    if (s.fundingPaid == null) s.fundingPaid = Math.max(0, s.funding);
    if (s.fundingRecv == null) s.fundingRecv = Math.max(0, -s.funding);
    if (s.fees == null) s.fees = 0;
    if (s.seq == null) s.seq = 1;
    // An empty curve made mark() throw on every tick (audit H2); repair it from the balance.
    if (!Array.isArray(s.curve) || !s.curve.length) s.curve = [{ t: now, v: s.balance }];
    if (!s.dd) {
      let peak = -Infinity, maxDD = 0, peakT = 0, troughT = 0;
      for (const c of s.curve) { if (c.v > peak) { peak = c.v; peakT = c.t; } const d = (peak - c.v) / peak * 100; if (d > maxDD) { maxDD = d; troughT = c.t; } }
      s.dd = { peak, peakT, maxDD, troughT };
    }
    if (!s.agg) {
      s.agg = { n: 0, wins: 0, losses: 0, grossWin: 0, grossLoss: 0, realized: 0, gapLoss: 0, from: 'trades-kept-at-migration' };
      for (const t of s.trades) this.addAgg(t);
    }
    for (const p of Object.values(s.positions)) {
      const dir = p.side === 'long' ? 1 : -1;
      // UPG-4: a position saved by the previous build has no linked intent and never will. It is
      // recognised by the fields that build did not write (no funding cursor; after the first load,
      // the funding note left below) and marked, so reconcile reports it once as information
      // instead of as a recurring issue. A position of this build without an intent is not marked.
      const fromOldBuild = p.fundedTo == null || (typeof p.fundingNote === 'string' && p.fundingNote.includes("previous build's"));
      if (fromOldBuild && !(p.meta && p.meta.intent)) p.meta = { ...(p.meta || {}), legacy: true };
      if (p.realized == null) p.realized = 0;
      if (p.margin0 == null) p.margin0 = p.margin;
      if (p.feeIn == null) p.feeIn = 0;
      if (p.best == null) p.best = p.entry;
      if (p.risk == null) p.risk = Math.abs(p.entry - p.stop) || p.entry * 0.03;
      if (p.riskUsd == null) p.riskUsd = p.notional * p.risk / p.entry;
      if (p.riskUsd0 == null) p.riskUsd0 = p.riskUsd;
      if (p.funding == null) p.funding = 0;
      // Positions from the previous build were charged by its hourly funding estimate and have no
      // fundedTo. Settled catch-up starts at the current hour so those hours are not charged twice.
      if (p.fundedTo == null) { p.fundedTo = Math.floor(now / HOUR) * HOUR; p.fundingNote = `funding before ${new Date(p.fundedTo).toISOString()} was charged by the previous build's hourly estimate`; }
      if (p.feePartial == null) p.feePartial = 0;
      if (p.slipPartial == null) p.slipPartial = 0;
      if (p.slipIn == null) p.slipIn = 0;
      if (p.stop0 == null) p.stop0 = p.stop;
      for (const k of ['be', 'part', 'trail', 'maker']) if (p[k] == null) p[k] = false;
      if (!p.meta) p.meta = {};
      if (p.liqPx === undefined) { p.liqPx = this.liqFor(p.coin, p.side, p.entry, p.size, p.margin, p.lev); p.liqModel = this.liqFn ? 'margin tiers' : 'assumed max leverage = position leverage'; }
      if ((p.stop - p.entry) * dir > 0) p.be = true;     // stop already above entry for a long (or below for a short)
    }
    for (const o of s.orders) if (o.tick == null) o.tick = tickSize(o.limit);
  }

  fresh(eq, now = Date.now()) {
    return { start: eq, balance: eq, positions: {}, orders: [], trades: [], curve: [{ t: now, v: eq }], fees: 0, funding: 0, fundingPaid: 0, fundingRecv: 0, seq: 1,
      dd: { peak: eq, peakT: now, maxDD: 0, troughT: 0 }, agg: { n: 0, wins: 0, losses: 0, grossWin: 0, grossLoss: 0, realized: 0, gapLoss: 0 } };
  }

  reset(eq) { this.s = this.fresh(eq); this.health = { state: 'new', error: null }; this.flush(); }
  persist() { this.store.save(this.name, this.s); }
  // Trades are written straight away rather than on the debounce, so a crash cannot lose them.
  flush() { this.store.writeNow(this.name, this.s); }
  setFillGate(fn) { this.gate = fn; }
  setLiquidation(fn) { this.liqFn = fn; }
  // fn(coin, side, notionalUsd) -> slippage fraction for a market exit, or null (no fresh book).
  setExitSlip(fn) { this.exitSlipFn = fn; }

  exitSlip(coin, side, notional) {
    if (this.exitSlipFn) {
      try {
        const v = this.exitSlipFn(coin, side, notional);
        if (Number.isFinite(v) && v >= 0) return { slip: Math.max(SLIP, v), model: v > SLIP ? `order-book walk ${(v * 1e4).toFixed(1)} bps` : `flat ${(SLIP * 1e4).toFixed(1)} bps floor (book walk ${(v * 1e4).toFixed(1)} bps)` };
      } catch { /* fall back below */ }
    }
    return { slip: SLIP, model: `flat ${(SLIP * 1e4).toFixed(1)} bps (no fresh order book)` };
  }

  liqFor(coin, side, entry, size, margin, lev) {
    if (this.liqFn) { try { const v = this.liqFn(coin, side, entry, size, margin, lev); if (v !== undefined) return v; } catch { /* fall back below */ } }
    return fallbackLiq(side, entry, size, margin, lev);
  }

  upnl(p, px) { return (px - p.entry) * p.size * (p.side === 'long' ? 1 : -1); }

  equity(mids) {
    let e = this.s.balance;
    for (const p of Object.values(this.s.positions)) e += this.upnl(p, Number(mids[p.coin]) || p.mark || p.entry);
    return e;
  }

  marginUsed() {
    return Object.values(this.s.positions).reduce((a, p) => a + p.margin, 0) + this.s.orders.reduce((a, o) => a + o.margin, 0);
  }

  slots() { return Object.keys(this.s.positions).length + this.s.orders.length; }

  // opts.maker: filled as a resting limit order (exact price, maker fee) instead of a market order.
  // Optional: stopPx/tpPx (absolute, take precedence over stopPct/tpPct), slip (fraction), cid, fromOrder.
  open({ coin, side, margin, lev, stopPct, tpPct, stopPx, tpPx, meta, maker, slip, cid, fromOrder, fillModel }, px, now = Date.now()) {
    if (this.s.positions[coin]) return { ok: false, reason: 'already in position' };
    if (!fromOrder && this.s.orders.some((o) => o.coin === coin)) return { ok: false, reason: 'an order is working on this coin' };
    if (!(px > 0) || !(margin > 0) || !(lev > 0)) return { ok: false, reason: 'invalid price, margin or leverage' };
    const dir = side === 'long' ? 1 : -1;
    const sl = slip == null ? SLIP : slip;
    const fill = maker ? px : px * (1 + dir * sl);
    const notional = margin * lev;
    const fee = notional * (maker ? MAKER : TAKER);
    const size = notional / fill;
    this.s.balance -= fee;
    this.s.fees += fee;
    const stop = stopPx > 0 ? stopPx : fill * (1 - dir * stopPct / 100);
    const tp = tpPx > 0 ? tpPx : fill * (1 + dir * tpPct / 100);
    const p = {
      id: this.s.seq++, coin, side, lev, margin, margin0: margin, notional, size, entry: fill,
      stop, stop0: stop, tp, risk: Math.abs(fill - stop),
      riskUsd: size * Math.abs(fill - stop), riskUsd0: size * Math.abs(fill - stop), openedAt: now, mark: fill, best: fill, mfe: 0, mae: 0, feeIn: fee, realized: 0,
      slipIn: Math.abs(fill - px) * size, funding: 0, feePartial: 0, slipPartial: 0, fundedTo: now,
      be: false, part: false, trail: false, maker: !!maker, cid: cid || null, meta: meta || {},
      fillModel: maker ? (fillModel || FILL_MODEL) : (fillModel || `market fill at mid ${dir > 0 ? '+' : '-'} ${(sl * 1e4).toFixed(1)} bps`),
    };
    p.liqPx = this.liqFor(coin, side, fill, size, margin, lev);
    p.liqModel = this.liqFn ? 'margin tiers' : 'assumed max leverage = position leverage';
    this.s.positions[coin] = p;
    this.flush();
    return { ok: true, position: p };
  }

  // Rests a limit order. It fills only if price trades through `limit` (by >= 1 tick) before `expires`.
  place(o, now = Date.now()) {
    if (this.s.positions[o.coin] || this.s.orders.some((x) => x.coin === o.coin)) return { ok: false, reason: 'already working' };
    if (o.cid && this.s.orders.some((x) => x.cid === o.cid)) return { ok: false, reason: 'duplicate client order id' };
    const order = { ...o, id: this.s.seq++, t: now, tick: o.tick || tickSize(o.limit) };
    this.s.orders.push(order);
    this.flush();
    return { ok: true, order };
  }

  cancel(coin) {
    const n = this.s.orders.length;
    this.s.orders = this.s.orders.filter((o) => o.coin !== coin);
    if (this.s.orders.length !== n) this.flush();
    return this.s.orders.length !== n;
  }

  cancelOrder(cid) {
    const o = this.s.orders.find((x) => x.cid === cid || x.id === cid);
    if (!o) return null;
    this.s.orders = this.s.orders.filter((x) => x !== o);
    this.flush();
    return o;
  }

  // Removes every working order in one synchronous step and writes the ledger immediately.
  cancelAllOrders() {
    const gone = this.s.orders;
    if (!gone.length) return [];
    this.s.orders = [];
    this.flush();
    return gone;
  }

  // Closes a fraction of a position (partial take-profit) and banks that profit. Returns the net.
  reduce(coin, frac, px) { const r = this.reduceDetail(coin, frac, px); return r ? r.net : 0; }

  reduceDetail(coin, frac, px) {
    const p = this.s.positions[coin];
    if (!p) return null;
    const dir = p.side === 'long' ? 1 : -1;
    const cut = p.size * frac;
    const xs = this.exitSlip(coin, p.side, cut * px);
    const fill = px * (1 - dir * xs.slip);
    const fee = fill * cut * TAKER;
    const net = (fill - p.entry) * cut * dir - fee;
    this.s.balance += net;
    this.s.fees += fee;
    p.realized += net;
    p.partialNet = (p.partialNet || 0) + net;
    p.feePartial += fee;
    p.slipPartial += Math.abs(px - fill) * cut;
    p.size -= cut; p.margin *= 1 - frac; p.notional *= 1 - frac; p.riskUsd *= 1 - frac;
    // TRD-V4: a partial is a trade. It is written straight away like opens and closes, so a crash
    // cannot leave the ledger at full size while the journal already holds the 'partial' record.
    this.flush();
    return { net, fee, fill, observedPx: px, size: cut, fraction: frac, slipUsd: Math.abs(px - fill) * cut, slipModel: xs.model };
  }

  // Applies one hourly funding payment to a position. rate is the hourly fraction; positive: longs pay.
  payFunding(p, rate) {
    const pay = (p.mark || p.entry) * p.size * rate * (p.side === 'long' ? 1 : -1);
    this.s.balance -= pay; p.realized -= pay; p.funding += pay;
    this.s.funding = (this.s.funding || 0) + pay;
    if (pay > 0) this.s.fundingPaid += pay; else this.s.fundingRecv += -pay;
    return pay;
  }

  // Hourly funding from a rates map (used by backtests): longs pay shorts when the rate is positive.
  fund(rates) {
    const out = [];
    for (const p of Object.values(this.s.positions)) {
      const r = rates[p.coin];
      if (!r) continue;
      out.push({ coin: p.coin, rate: r, pay: this.payFunding(p, r) });
    }
    return out;
  }

  // Settled funding (live paper). provider(coin, fromMs) -> [{ t, rate }] (Hyperliquid
  // fundingHistory). Charges every settled hour since the position's last funded hour, so hours
  // the app was down are caught up on startup. Hours are applied in order and only while
  // contiguous: a missing settlement older than graceMs stops the catch-up for that coin and is
  // reported, never treated as zero. Returns { applied, missing, errors }.
  // Overlapping calls (startup catch-up plus the timer) share one run, so no hour is charged twice.
  settleFunding(provider, now = Date.now(), opts = {}) {
    if (this.fundingRun) return this.fundingRun;
    this.fundingRun = this.settleFundingRun(provider, now, opts).finally(() => { this.fundingRun = null; });
    return this.fundingRun;
  }

  async settleFundingRun(provider, now, { graceMs = 10 * 60e3 } = {}) {
    const out = { applied: [], missing: [], errors: [] };
    const nextHour = (p) => Math.floor(Math.max(p.fundedTo || p.openedAt, p.openedAt) / HOUR) * HOUR + HOUR;   // first hour after the last charged one
    for (const p of Object.values(this.s.positions)) {
      const from = Math.max(p.fundedTo || p.openedAt, p.openedAt);
      if (nextHour(p) > now) continue;
      let rows;
      try { rows = await provider(p.coin, from); } catch (e) { out.errors.push({ coin: p.coin, error: String(e.message || e) }); continue; }
      if (this.s.positions[p.coin] !== p) continue;                   // closed while we waited
      const firstH = nextHour(p);                                     // re-read: fundedTo may have moved while we waited
      const byHour = new Map();
      for (const r of rows || []) {
        const t = Number(r.t ?? r.time), rate = Number(r.rate ?? r.fundingRate);
        if (!Number.isFinite(t) || !Number.isFinite(rate)) continue;
        byHour.set(Math.floor(t / HOUR) * HOUR, rate);                // settlements carry +13..64 ms offsets
      }
      for (let h = firstH; h <= now; h += HOUR) {
        if (!byHour.has(h)) {
          if (now - h > graceMs) out.missing.push({ coin: p.coin, hour: h });
          break;
        }
        const rate = byHour.get(h);
        const pay = this.payFunding(p, rate);
        p.fundedTo = h;
        out.applied.push({ coin: p.coin, hour: h, rate, pay, positionId: p.id });
      }
    }
    // Funding tails: positions that closed before their last settled hours were charged
    // (a close between two settlement runs, or a stop that triggers at start-up before the catch-up).
    // The hours up to the close are charged to the balance and to the closed trade's own record.
    for (const tl of [...(this.s.fundingTail || [])]) {
      const drop = () => { this.s.fundingTail = this.s.fundingTail.filter((x) => x !== tl); };
      let rows;
      try { rows = await provider(tl.coin, tl.from); } catch (e) { out.errors.push({ coin: tl.coin, error: String(e.message || e), afterClose: true }); continue; }
      const byHour = new Map();
      for (const r of rows || []) {
        const t = Number(r.t ?? r.time), rate = Number(r.rate ?? r.fundingRate);
        if (Number.isFinite(t) && Number.isFinite(rate)) byHour.set(Math.floor(t / HOUR) * HOUR, rate);
      }
      const trade = this.s.trades.find((t) => t.id === tl.id && t.closedAt === tl.to) || null;
      let done = true;
      for (let h = Math.floor(tl.from / HOUR) * HOUR + HOUR; h <= tl.to; h += HOUR) {
        if (!byHour.has(h)) {
          if (now - h > graceMs) out.missing.push({ coin: tl.coin, hour: h, afterClose: true });
          // Never charged as zero and never guessed: after three days the hour is reported as lost for good.
          done = now - h > 72 * HOUR;
          break;
        }
        const rate = byHour.get(h);
        const pay = tl.px * tl.size * rate * (tl.side === 'long' ? 1 : -1);
        this.s.balance -= pay;
        this.s.funding = (this.s.funding || 0) + pay;
        if (pay > 0) this.s.fundingPaid += pay; else this.s.fundingRecv += -pay;
        if (trade) {
          trade.funding = (trade.funding || 0) + pay; trade.realized = (trade.realized || 0) - pay;
          trade.pnl -= pay; trade.pnlPct = trade.pnl / (trade.margin0 || trade.margin) * 100; trade.fundingAfterClose = (trade.fundingAfterClose || 0) + pay;
          if (this.s.agg) this.s.agg.realized -= pay;
        }
        tl.from = h;
        out.applied.push({ coin: tl.coin, hour: h, rate, pay, positionId: tl.id, afterClose: true });
      }
      if (done) drop();
    }
    if (out.applied.length) this.flush();
    return out;
  }

  addAgg(t) {
    const a = this.s.agg;
    a.n++; a.realized += t.pnl;
    if (t.pnl > 0) { a.wins++; a.grossWin += t.pnl; } else { a.losses++; a.grossLoss += -t.pnl; }
    if (t.gapLossUsd > 0) a.gapLoss += t.gapLossUsd;
  }

  close(coin, px, reason, now = Date.now(), extra = {}) {
    const p = this.s.positions[coin];
    if (!p) return null;
    const dir = p.side === 'long' ? 1 : -1;
    const resting = reason === 'take_profit';          // targets rest on the book as limit orders
    let fill, gross, fee;
    const xs = reason === 'liquidated' || resting ? { slip: 0, model: resting ? 'resting limit at target (maker); filled on a trade-through of >= 1 tick, queue position not modelled' : 'liquidation' } : this.exitSlip(coin, p.side, p.size * px);
    if (reason === 'liquidated') {
      // Isolated margin is lost; the liquidation fee is inside that loss.
      fill = p.liqPx || px; gross = -p.margin; fee = 0;
    } else {
      fill = resting ? px : px * (1 - dir * xs.slip);
      gross = this.upnl(p, fill);
      fee = fill * p.size * (resting ? MAKER : TAKER);
    }
    this.s.balance += gross - fee;
    this.s.fees += fee;
    delete this.s.positions[coin];
    // Settled hours not yet charged when the position closes are owed, not forgiven: leave a tail
    // for the next settlement run (see settleFundingRun).
    if (this.fundingTail) {
      const funded = Math.max(p.fundedTo || p.openedAt, p.openedAt);
      if (Math.floor(funded / HOUR) * HOUR + HOUR <= now) {
        if (!Array.isArray(this.s.fundingTail)) this.s.fundingTail = [];
        this.s.fundingTail.push({ id: p.id, coin, side: p.side, size: p.size, px: p.mark || p.entry, from: funded, to: now });
        if (this.s.fundingTail.length > 200) this.s.fundingTail.shift();
      }
    }
    const pnl = gross - fee - p.feeIn + p.realized;
    const m0 = p.margin0 || p.margin;
    // Gap accounting (TRD-5): what the stop was supposed to lose vs what it lost.
    let gapLossUsd = 0, plannedExitPx = null;
    if (['stop', 'breakeven', 'trailing_stop', 'liquidated'].includes(reason)) {
      plannedExitPx = p.stop * (1 - dir * (xs.slip || SLIP));
      const plannedGross = this.upnl(p, plannedExitPx) - plannedExitPx * p.size * TAKER;
      gapLossUsd = Math.max(0, plannedGross - (gross - fee));
    }
    const trade = {
      ...p, exit: fill, closedAt: now, pnl, pnlPct: pnl / m0 * 100, reason,
      gross, feeOut: fee, slipOut: reason === 'liquidated' || resting ? 0 : Math.abs(px - fill) * p.size,
      fees: p.feeIn + p.feePartial + fee, slippageUsd: p.slipIn + p.slipPartial + (reason === 'liquidated' || resting ? 0 : Math.abs(px - fill) * p.size),
      observedPx: px, triggerPx: ['stop', 'breakeven', 'trailing_stop'].includes(reason) ? p.stop : reason === 'liquidated' ? p.liqPx : null,
      gapLossUsd, gapBps: plannedExitPx && gapLossUsd > 0 ? Math.abs(fill / plannedExitPx - 1) * 1e4 : 0,
      exitSlipModel: xs.model,
      ...extra,
    };
    delete trade.mark;
    this.s.trades.push(trade);
    if (this.s.trades.length > this.maxTrades) this.s.trades.shift();
    this.addAgg(trade);
    this.flush();
    return trade;
  }

  updateDD(eq, now) {
    const d = this.s.dd;
    if (!Number.isFinite(eq)) return;
    if (eq > d.peak) { d.peak = eq; d.peakT = now; }
    const x = d.peak > 0 ? (d.peak - eq) / d.peak * 100 : 0;
    if (x > d.maxDD) { d.maxDD = x; d.troughT = now; }
  }

  // Thins the curve instead of cutting it: points older than 30 days -> the last point of each
  // UTC day; then, while still too long, a growing older share of the rest (1/2, 3/4, 7/8 ... all)
  // -> one point per hour. Only when
  // daily points alone exceed maxCurve (about 9 years) are the oldest dropped, and that is recorded.
  compactCurve() {
    const c = this.s.curve;
    if (c.length <= this.maxCurve) return;
    // Keeps the last point of each bucket, and always the very first point (start of the history).
    const thin = (pts, bucket) => pts.filter((p, i) => p === c[0] || i === pts.length - 1 || Math.floor(pts[i + 1].t / bucket) !== Math.floor(p.t / bucket));
    const dayCut = Math.floor((c[c.length - 1].t - 30 * DAY) / DAY) * DAY;
    const old = thin(c.filter((p) => p.t < dayCut), DAY);
    let recent = c.filter((p) => p.t >= dayCut);
    for (let frac = 0.5; old.length + recent.length > this.maxCurve; frac = frac > 0.99 ? 1 : 1 - (1 - frac) / 2) {
      const k = Math.ceil(recent.length * frac);
      recent = thin(recent.slice(0, k), HOUR).concat(recent.slice(k));
      if (frac === 1) break;
    }
    if (old.length) this.s.curveDailyBefore = dayCut;
    let out = old.concat(recent);
    if (out.length > this.maxCurve) { this.s.curveCutBefore = out[out.length - this.maxCurve].t; out = out.slice(-this.maxCurve); }
    this.s.curve = out;
  }

  // What the stored curve covers: first point, where daily resolution ends, and any cut.
  curveInfo() {
    const c = this.s.curve;
    return { points: c.length, from: c.length ? c[0].t : null, to: c.length ? c[c.length - 1].t : null, dailyBefore: this.s.curveDailyBefore || null, cutBefore: this.s.curveCutBefore || null };
  }

  // Marks positions to market, works resting orders, runs trade management
  // (breakeven, partial take-profit, trailing stop) and enforces stops, targets
  // and liquidation. Returns closed trades; `.events` lists everything else that happened,
  // `.unpriced` lists positions that had no usable price.
  mark(mids, cfg = null, now = Date.now(), track = true) {
    const closed = [];
    closed.events = [];
    closed.unpriced = [];
    if (this.s.orders.length) {
      // TRD-V1: the fill gate is the risk engine's fill-time re-check, and it can cancel orders while
      // this loop runs (its circuit check can trip the kill switch, whose listener empties the ledger in
      // the same call). So the loop works on a snapshot, skips any order that is no longer in the ledger,
      // and at the end removes only what THIS pass expired; it never writes a list of its own back.
      const gone = new Set();
      let changed = false;
      for (const o of this.s.orders.slice()) {
        if (!this.s.orders.includes(o)) continue;                    // cancelled earlier in this pass
        const px = Number(mids[o.coin]);
        const tick = o.tick || tickSize(o.limit) || 0;
        const through = px > 0 && (o.side === 'long' ? px <= o.limit - tick : px >= o.limit + tick);
        if (through) {
          const g = this.gate ? this.gate(o, o.limit, now) : { ok: true };
          if (!this.s.orders.includes(o)) continue;                  // cancelled while its own gate ran: not filled, not kept
          if (g && g.ok) {
            this.s.orders = this.s.orders.filter((x) => x !== o);   // the order becomes the position
            const res = this.open({ ...o, maker: true, fromOrder: true, fillModel: FILL_MODEL }, o.limit, now);
            if (res.ok) closed.events.push({ type: 'filled', coin: o.coin, order: o, position: res.position, observedPx: px });
            else closed.events.push({ type: 'fill_failed', coin: o.coin, order: o, reason: res.reason });
            changed = true;
            continue;
          }
          if (g && g.defer) {
            if (now >= o.expires) { closed.events.push({ type: 'expired', coin: o.coin, side: o.side, order: o }); gone.add(o); changed = true; }
            if (g.reason) closed.events.push({ type: 'deferred', coin: o.coin, order: o, reason: g.reason });
            continue;
          }
          this.s.orders = this.s.orders.filter((x) => x !== o);      // later gates in this pass see it gone
          closed.events.push({ type: 'cancelled', coin: o.coin, side: o.side, order: o, reason: (g && g.reason) || 'refused at fill time' });
          changed = true;
        } else if (now >= o.expires) { closed.events.push({ type: 'expired', coin: o.coin, side: o.side, order: o }); gone.add(o); changed = true; }
      }
      // Filled and cancelled orders were removed above; expired ones are removed here. Whatever is
      // still in the ledger keeps working.
      if (changed) { if (gone.size) this.s.orders = this.s.orders.filter((x) => !gone.has(x)); this.flush(); }
    }
    // Linking ids carried by management events, so the journal can chain them to the intent.
    // TRD-V4: management that changes a position (breakeven, partial, first trail: written straight
    // away; a later trailing-stop ratchet: debounced save) must not wait for the next curve point.
    let dirty = 0;
    const link = (p) => ({ positionId: p.id, cid: p.cid, intentId: p.meta && p.meta.intent ? p.meta.intent.id : null, strategyId: p.meta ? p.meta.strategyId || null : null, agentIds: p.meta && Array.isArray(p.meta.agentIds) ? p.meta.agentIds : [] });
    for (const p of Object.values(this.s.positions)) {
      const px = Number(mids[p.coin]);
      if (!(px > 0)) { closed.unpriced.push(p.coin); continue; }
      p.mark = px;
      const long = p.side === 'long', dir = long ? 1 : -1;
      const r = (px / p.entry - 1) * 100 * dir;
      p.mfe = Math.max(p.mfe, r);
      p.mae = Math.min(p.mae, r);
      if ((px - (p.best || p.entry)) * dir > 0) p.best = px;
      if (cfg && p.risk) {
        const R = (px - p.entry) * dir / p.risk;
        if (cfg.breakeven && !p.be && R >= 1) {
          const from = p.stop;
          p.be = true; p.stop = p.entry * (1 + dir * 0.001);
          closed.events.push({ type: 'breakeven', coin: p.coin, ...link(p), stopFrom: from, stopTo: p.stop, px });
          dirty = 2;
        }
        if (cfg.partial && !p.part && R >= 1.5) {
          p.part = true;
          const d = this.reduceDetail(p.coin, 0.5, px);
          closed.events.push({ type: 'partial', coin: p.coin, side: p.side, ...link(p), ...d });
          dirty = 0;                                                  // reduceDetail wrote the whole ledger
        }
        if (cfg.trail && R >= 2) {
          const ts = p.best - dir * p.risk * 1.2;
          if ((ts - p.stop) * dir > 0) {
            const from = p.stop;
            p.stop = ts;
            if (!p.trail) { p.trail = true; closed.events.push({ type: 'trail', coin: p.coin, ...link(p), stopFrom: from, stopTo: ts, px }); dirty = 2; }
            else if (!dirty) dirty = 1;
          }
        }
      }
      let reason = null;
      if (p.liqPx && (long ? px <= p.liqPx : px >= p.liqPx)) reason = 'liquidated';
      else if (long ? px <= p.stop : px >= p.stop) reason = p.trail ? 'trailing_stop' : p.be ? 'breakeven' : 'stop';
      // A target is a resting limit: like an entry limit it fills only when price trades THROUGH it by
      // at least one tick, not on a touch (a touch does not prove the resting order's queue was reached).
      else if (!p.trail && (long ? px >= p.tp + (tickSize(p.tp) || 0) : px <= p.tp - (tickSize(p.tp) || 0))) reason = 'take_profit';
      // Stops fill at the observed price (always at or beyond the trigger): gaps are not hidden.
      if (reason) closed.push(this.close(p.coin, reason === 'take_profit' ? p.tp : px, reason, now));
    }
    if (dirty === 2) this.flush(); else if (dirty === 1) this.persist();
    const eq = this.equity(mids);
    this.updateDD(eq, now);
    if (track) {
      const last = this.s.curve[this.s.curve.length - 1];
      if (!last || now - last.t > 60000) {
        this.s.curve.push({ t: now, v: eq });
        this.compactCurve();
        this.persist();
      }
    }
    return closed;
  }

  stats() {
    const a = this.s.agg;
    return {
      trades: a.n,
      winRate: a.n ? a.wins / a.n * 100 : 0,
      avgWin: a.wins ? a.grossWin / a.wins : 0,
      avgLoss: a.losses ? -a.grossLoss / a.losses : 0,
      // Infinity: wins and no losses; null: nothing to compare. (The old code showed 0 for "no losses".)
      profitFactor: a.grossLoss > 0 ? a.grossWin / a.grossLoss : a.grossWin > 0 ? Infinity : null,
      profitFactorLabel: a.grossLoss > 0 ? (a.grossWin / a.grossLoss).toFixed(2) : a.grossWin > 0 ? 'no losses' : 'n/a',
      realized: a.realized,
      fees: this.s.fees,
      funding: this.s.funding || 0,
      fundingPaid: this.s.fundingPaid || 0,
      fundingRecv: this.s.fundingRecv || 0,
      gapLoss: a.gapLoss || 0,
      maxDrawdown: this.s.dd.maxDD,
      ddPeak: this.s.dd.peak,
      statsFrom: a.from || 'full history',
    };
  }

  view(mids) {
    const equity = this.equity(mids);
    const positions = Object.values(this.s.positions).map((p) => {
      const px = Number(mids[p.coin]) || p.mark || p.entry;
      const u = this.upnl(p, px);
      return { ...p, mark: px, upnl: u, upnlPct: u / p.margin * 100 };
    });
    return {
      equity, start: this.s.start, balance: this.s.balance,
      pnl: equity - this.s.start, pnlPct: (equity / this.s.start - 1) * 100,
      marginUsed: this.marginUsed(), positions, orders: this.s.orders,
      // The full intent and every risk check stay in the ledger and the journal (audit.chain);
      // the pushed view carries a summary so the portfolio event stays small.
      trades: this.s.trades.slice(-150).reverse().map(liteTrade),
      curve: this.s.curve, curveInfo: this.curveInfo(), stats: this.stats(), health: this.health,
    };
  }
}

function liteTrade(t) {
  if (!t.meta || (!t.meta.intent && !t.meta.risk)) return t;
  const { intent, risk, ...m } = t.meta;
  return { ...t, meta: { ...m, intentId: intent ? intent.id : m.intentId || null,
    risk: risk ? { approved: risk.approved, rr: risk.rr, liqPx: risk.liqPx, riskUsd: risk.riskUsd, sizeUsd: risk.sizeUsd, lev: risk.lev } : null } };
}

module.exports = { Paper, liteTrade, TAKER, MAKER, SLIP, HOUR, FILL_MODEL, tickSize, fallbackLiq };

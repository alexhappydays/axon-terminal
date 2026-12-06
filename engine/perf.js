// Performance analytics. Pure functions over closed trades and an equity curve.
// Conventions:
// - Daily returns use the last equity point of each UTC day; the first day is measured from
//   the first point in the window. Sharpe and Sortino annualise daily returns with sqrt(365)
//   (crypto trades every day); the standard deviation is the sample (n-1) deviation; Sortino's
//   downside deviation is sqrt(mean(min(r, 0)^2)) over all days (target 0).
// - Profit factor = gross win / gross loss. No losses but some wins -> Infinity (label "no losses");
//   no trades or nothing won or lost -> null (label "n/a"). Never 0 for "no losses" (TRD-17).
// - Ratios that cannot be computed are null, never 0.
// - Only completed trades count: partial take-profit records (partial === true, journal type
//   'partial') and anything without a finite pnl are skipped, because the final close's pnl
//   already includes the partial's net. summarize() reports how many were skipped.
const DAY = 86400e3;
const isTrade = (t) => !!t && t.partial !== true && t.type !== 'partial' && Number.isFinite(t.pnl);
const utcDay = (t) => new Date(t).toISOString().slice(0, 10);

function mean(a) { return a.length ? a.reduce((x, y) => x + y, 0) / a.length : null; }
function sampleSd(a) {
  if (a.length < 2) return null;
  const m = mean(a);
  return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / (a.length - 1));
}

// Last curve value at or before t (curve sorted by t). null if none.
function valueAt(curve, t) {
  let lo = 0, hi = curve.length - 1, ans = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (curve[mid].t <= t) { ans = curve[mid].v; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

function dailyReturns(curve) {
  if (!curve.length) return [];
  const lastOfDay = new Map();
  for (const p of curve) lastOfDay.set(utcDay(p.t), p.v);
  const out = [];
  let prev = curve[0].v;
  for (const [d, v] of lastOfDay) {
    out.push({ d, r: prev ? v / prev - 1 : 0 });
    prev = v;
  }
  return out;
}

// UI-3: calendar returns in UTC, as their labels say: today since 00:00, this week since Monday
// 00:00, this month since the 1st. The base is the last equity point BEFORE the boundary (the
// previous period's close), read from the whole curve, not from the selected range. When the curve
// only starts inside the period (new or reset account) the first point is the base and the result
// is marked partial with its real start, so a young account shows a figure instead of a blank.
// -> { day, week, month }: { r (fraction), from (ms), boundary (ms), partial, days } | null
function calendarReturns(curve, now, eq) {
  const C = (curve || []).filter((p) => p && Number.isFinite(p.t) && Number.isFinite(p.v) && p.t <= now);
  const none = { day: null, week: null, month: null };
  if (!C.length || !Number.isFinite(now)) return none;
  const end = Number.isFinite(eq) ? eq : C[C.length - 1].v;
  const d = new Date(now);
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const bounds = { day, week: day - ((d.getUTCDay() + 6) % 7) * DAY, month: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) };
  const out = {};
  for (const [k, b] of Object.entries(bounds)) {
    const before = valueAt(C, b - 1);
    const partial = before == null;
    const base = partial ? C[0].v : before;
    const from = partial ? C[0].t : b;
    out[k] = base > 0 ? { r: end / base - 1, from, boundary: b, partial, days: Math.max(0, (now - from) / DAY) } : null;
  }
  return out;
}

function maxDrawdown(curve) {
  let peak = -Infinity, dd = 0;
  for (const p of curve) { if (p.v > peak) peak = p.v; if (peak > 0) dd = Math.max(dd, (peak - p.v) / peak * 100); }
  return dd;
}

function profitFactor(grossWin, grossLoss, n) {
  if (!n) return { value: null, label: 'n/a' };
  if (grossLoss > 0) return { value: grossWin / grossLoss, label: (grossWin / grossLoss).toFixed(2) };
  return grossWin > 0 ? { value: Infinity, label: 'no losses' } : { value: null, label: 'n/a' };
}

const fees = (t) => (t.fees != null ? t.fees : (t.feeIn || 0) + (t.feeOut || 0) + (t.feePartial || 0));
const slip = (t) => (t.slippageUsd != null ? t.slippageUsd : (t.slipIn || 0) + (t.slipOut || 0) + (t.slipPartial || 0));

// summarize(trades, curve, { from, to, now, positions, mids })
function summarize(trades = [], curve = [], opts = {}) {
  const from = opts.from ?? -Infinity, to = opts.to ?? Infinity;
  const now = opts.now ?? (curve.length ? curve[curve.length - 1].t : Date.now());
  const T = trades.filter((t) => isTrade(t) && t.closedAt >= from && t.closedAt <= to);
  const skipped = trades.filter((t) => !isTrade(t)).length;
  const C = curve.filter((p) => p.t >= from && p.t <= to).sort((a, b) => a.t - b.t);
  const wins = T.filter((t) => t.pnl > 0), losses = T.filter((t) => t.pnl <= 0);
  const grossWin = wins.reduce((a, t) => a + t.pnl, 0), grossLoss = -losses.reduce((a, t) => a + t.pnl, 0);
  const dr = dailyReturns(C);
  const rs = dr.map((x) => x.r);
  const m = mean(rs), sd = sampleSd(rs);
  const downside = rs.length ? Math.sqrt(rs.reduce((a, r) => a + Math.min(r, 0) ** 2, 0) / rs.length) : null;
  const pf = profitFactor(grossWin, grossLoss, T.length);
  const eq = C.length ? C[C.length - 1].v : null;
  const ret = (ms) => { if (!C.length || C[0].t > now - ms) return null; const v = valueAt(C, now - ms); return v ? eq / v - 1 : null; };
  // Calendar periods end "now": the given time, else the end of a closed range, else the wall clock.
  const whole = curve.filter((p) => p.t <= to).sort((a, b) => a.t - b.t);
  const lastT = whole.length ? whole[whole.length - 1].t : null;
  const calNow = opts.now ?? (Number.isFinite(to) ? (lastT ?? to) : Math.max(lastT ?? 0, Date.now()));
  let unrealized = null;
  const exposure = {};
  if (opts.positions) {
    unrealized = 0;
    for (const p of opts.positions) {
      const px = opts.mids && Number(opts.mids[p.coin]) || p.mark || p.entry;
      unrealized += (px - p.entry) * p.size * (p.side === 'long' ? 1 : -1);
      exposure[p.coin] = (exposure[p.coin] || 0) + p.size * px * (p.side === 'long' ? 1 : -1);
    }
  }
  const spanDays = T.length ? Math.max(1, ((Number.isFinite(to) ? to : now) - (Number.isFinite(from) ? from : Math.min(...T.map((t) => t.openedAt ?? t.closedAt)))) / DAY) : null;
  return {
    equity: eq,
    realized: T.reduce((a, t) => a + t.pnl, 0),
    unrealized,
    // Rolling windows (trailing 24 h / 7 d / 30 d); null until the curve in range is that old.
    returns: { day: ret(DAY), week: ret(7 * DAY), month: ret(30 * DAY) },
    // Calendar periods in UTC (today / this week from Monday / this month), see calendarReturns().
    calendar: { ...calendarReturns(whole, calNow, whole.length ? whole[whole.length - 1].v : null), asOf: calNow },
    dailyReturns: dr,
    maxDD: maxDrawdown(C),
    sharpe: sd ? m / sd * Math.sqrt(365) : null,
    // Like Sharpe, a ratio over one daily return is not a statistic: both need 2+ days.
    sortino: rs.length < 2 ? null : downside ? m / downside * Math.sqrt(365) : (m > 0 ? Infinity : null),
    profitFactor: pf.value, profitFactorLabel: pf.label,
    winRate: T.length ? wins.length / T.length * 100 : null,
    avgWin: wins.length ? grossWin / wins.length : null,
    avgLoss: losses.length ? -grossLoss / losses.length : null,
    trades: T.length,
    tradesPerDay: spanDays ? T.length / spanDays : null,
    costs: { fees: T.reduce((a, t) => a + fees(t), 0), funding: T.reduce((a, t) => a + (t.funding || 0), 0), slippage: T.reduce((a, t) => a + slip(t), 0), gapLoss: T.reduce((a, t) => a + (t.gapLossUsd || 0), 0) },
    exposure,
    skipped,
  };
}

const KEYS = {
  strategy: (t) => [(t.meta && (t.meta.strategyId || (t.meta.intent && t.meta.intent.strategyId) || t.meta.by)) || t.strategyId || 'unknown'],
  agent: (t) => { const a = (t.meta && t.meta.intent && t.meta.intent.agentIds) || (t.meta && t.meta.agentIds) || t.agentIds; return a && a.length ? a : ['unknown']; },
  asset: (t) => [t.coin || t.asset || 'unknown'],
  side: (t) => [t.side || 'unknown'],
  regime: (t) => [(t.meta && (t.meta.regime || (t.meta.intent && t.meta.intent.regime))) || t.regime || 'unknown'],
  hour: (t) => [String(new Date(t.openedAt ?? t.closedAt).getUTCHours()).padStart(2, '0')],
};

// Works on ledger trades and on journal 'close' records (audit.query({ type: 'close' })), which carry
// strategyId, agentIds, regime, asset, pnl, fees, funding, slippageUsd and riskUsd0 at the top level.
// attribute(trades, by) -> [{ key, trades, pnl, winRate, avgR }] sorted by pnl desc.
// A trade with several agents counts once under each agent. avgR = mean(pnl / initial risk in USD) over trades with a known risk.
function attribute(trades = [], by = 'strategy') {
  const f = KEYS[by];
  if (!f) throw new Error(`unknown attribution key ${by}`);
  const rows = new Map();
  for (const t of trades) {
    if (!isTrade(t)) continue;
    for (const key of f(t)) {
      const r = rows.get(key) || { key, trades: 0, pnl: 0, wins: 0, rSum: 0, rN: 0 };
      r.trades++; r.pnl += t.pnl; if (t.pnl > 0) r.wins++;
      const risk = t.riskUsd0 || t.riskUsd;
      if (risk > 0) { r.rSum += t.pnl / risk; r.rN++; }
      rows.set(key, r);
    }
  }
  return [...rows.values()].map((r) => ({ key: r.key, trades: r.trades, pnl: r.pnl, winRate: r.wins / r.trades * 100, avgR: r.rN ? r.rSum / r.rN : null })).sort((a, b) => b.pnl - a.pnl);
}

module.exports = { isTrade, summarize, attribute, dailyReturns, maxDrawdown, profitFactor, valueAt, calendarReturns };

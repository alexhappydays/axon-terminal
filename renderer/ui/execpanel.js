// Bottom execution panel: positions, working orders, completed trades, P&L, agent activity,
// exposure, latency, risk and system logs. All tables are virtualized; only the visible tab is
// rendered. Paper environment only: closing a position needs two clicks (arm, then confirm).
import { h, setText, state, bus, invoke, select, fmtPx, fmtPct, fmtUsd, fmtBig, fmtNum, fmtAge, fmtTime, fmtDateTime, perFrame } from './core.js';
import { panel, VirtualTable, armedButton, nowMs, midStale, MID_STALE_MS, registerState, touch } from './layout.js';

// ------------------------------------------------------------------ normalisers (pure, tested)
const num = (v) => (v == null || v === '' || !Number.isFinite(+v) ? null : +v);

// Flatten portfolio positions/orders/trades whether the engine sends one book or several.
export function books(portfolio) {
  if (!portfolio) return [];
  if (Array.isArray(portfolio.books)) return portfolio.books.map((b) => ({ id: b.id || b.strategyId || 'book', ...b }));
  return [{ id: portfolio.id || portfolio.strategyId || 'lead', ...portfolio }];
}

export function normPositions(portfolio, px = {}, now = nowMs()) {
  const out = [];
  const all = books(portfolio);
  // position:close acts on the lead desk; sandbox strategy books manage their own positions.
  const leadId = (all.find((b) => b.lead) || all[0])?.id;
  for (const b of all) {
    for (const p of b.positions || []) {
      const asset = p.coin || p.asset;
      if (!asset) continue;
      const m = px[asset];
      const live = num(m?.p);
      // Where the mark comes from and whether it can be trusted: a live mid older than the hub's
      // limit (or flagged stale) is shown as stale, and so is every figure computed from it.
      const markSrc = live != null ? 'live' : num(p.mark) != null ? 'ledger' : null;
      const markT = live != null ? (num(m.t) || null) : null;
      const markStale = markSrc === 'live' ? midStale(m, now) : false;
      const mark = live ?? num(p.mark);
      const size = num(p.size ?? p.sz ?? p.qty);
      const entry = num(p.entry ?? p.entryPx);
      const dir = p.side === 'short' ? -1 : 1;
      // Unrealised P&L at the mark shown in the row: recomputed from the live mid with the ledger's
      // formula (paper.js upnl) so MARK and UPNL always agree; the engine's value when no live mid.
      const recomputed = live != null && entry != null && size != null ? (live - entry) * size * dir : null;
      const upnl = recomputed ?? num(p.upnl) ?? (mark != null && entry != null && size != null ? (mark - entry) * size * dir : null);
      const margin = num(p.margin);
      out.push({
        id: `${b.id}:${p.id ?? asset}`, asset, book: p.strategyId || b.id, lead: b.id === leadId, side: p.side, size, entry, mark, markT, markSrc, markStale,
        notional: num(p.notional) ?? (size != null && mark != null ? size * mark : null),
        liq: num(p.liqPx ?? p.liq ?? p.liquidationPx), stop: num(p.stop), tp: num(p.tp ?? p.targets?.[0]),
        margin, upnl, upnlPct: recomputed != null && margin ? (upnl / margin) * 100 : num(p.upnlPct) ?? (upnl != null && margin ? (upnl / margin) * 100 : null), lev: num(p.lev), openedAt: num(p.openedAt ?? p.t),
      });
    }
  }
  return out;
}

export function normOrders(portfolio, orders) {
  const src = Array.isArray(orders) ? orders.map((o) => ({ o, book: o.strategyId || 'lead' }))
    : books(portfolio).flatMap((b) => (b.orders || []).map((o) => ({ o, book: o.strategyId || b.id })));
  return src.map(({ o, book }) => ({
    id: String(o.clientId || o.cid || o.id || `${o.coin || o.asset}:${o.t}`), asset: o.coin || o.asset, book, side: o.side,
    type: o.type || (o.limit != null ? 'limit' : 'market'), price: num(o.price ?? o.limit ?? o.px), notional: num(o.notional ?? (o.margin != null && o.lev != null ? o.margin * o.lev : null)),
    size: num(o.size ?? o.sz), filled: num(o.filled ?? o.filledSz), status: o.status || 'working', t: num(o.t ?? o.createdAt), expires: num(o.expires ?? o.expiresAt),
  })).filter((o) => o.asset);
}

export function normTrades(portfolio) {
  return books(portfolio).flatMap((b) => (b.trades || []).map((t, i) => ({
    id: `${b.id}:${t.id ?? i}:${t.closedAt ?? t.t ?? ''}`, asset: t.coin || t.asset, book: t.strategyId || b.id, side: t.side,
    entry: num(t.entry), exit: num(t.exit ?? t.exitPx), pnl: num(t.pnl), pnlPct: num(t.pnlPct), fees: num(t.fees) ?? (t.feeIn != null || t.feeOut != null ? (num(t.feeIn) ?? 0) + (num(t.feeOut) ?? 0) : null),
    reason: t.reason || '', closedAt: num(t.closedAt ?? t.t), openedAt: num(t.openedAt), lev: num(t.lev), slipBps: num(t.slippageBps ?? t.meta?.slippageBps), latMs: num(t.latencyMs ?? t.meta?.latencyMs),
  }))).filter((t) => t.asset).sort((a, b) => (b.closedAt || 0) - (a.closedAt || 0));
}

// Exposure by asset from positions (and working orders by side). Pure; tested.
export function exposure(positions, orders, equity) {
  const m = new Map();
  const get = (a) => { if (!m.has(a)) m.set(a, { asset: a, long: 0, short: 0, wLong: 0, wShort: 0 }); return m.get(a); };
  for (const p of positions) { const r = get(p.asset); if (p.notional == null) continue; if (p.side === 'short') r.short += p.notional; else r.long += p.notional; }
  for (const o of orders) { const r = get(o.asset); if (o.notional == null) continue; if (o.side === 'short' || o.side === 'sell') r.wShort += o.notional; else r.wLong += o.notional; }
  const rows = [...m.values()].map((r) => ({ ...r, net: r.long - r.short, gross: r.long + r.short, pctEq: equity ? ((r.long + r.short) / equity) * 100 : null }));
  rows.sort((a, b) => b.gross - a.gross);
  const tot = rows.reduce((a, r) => ({ long: a.long + r.long, short: a.short + r.short, wLong: a.wLong + r.wLong, wShort: a.wShort + r.wShort }), { long: 0, short: 0, wLong: 0, wShort: 0 });
  return { rows, total: { ...tot, net: tot.long - tot.short, gross: tot.long + tot.short, pctEq: equity ? ((tot.long + tot.short) / equity) * 100 : null } };
}

// Rows for the risk-events table. The risk engine's view() carries lastChecks as a summary
// { t, intentId, approved, reasons } (reasons = the failed checks); a full evaluate() result
// carries checks: [{ name, pass, value, limit, detail }]. Both are shown; nothing is invented. Pure.
export function riskRows(r) {
  const lc = r?.lastChecks;
  if (!lc) return [];
  if (Array.isArray(lc.checks)) return lc.checks.map((c, i) => ({ ...c, id: `${c.name}:${i}` }));
  if (Array.isArray(lc)) return lc.map((c, i) => ({ ...c, id: `${c.name}:${i}` }));
  const reasons = Array.isArray(lc.reasons) ? lc.reasons : [];
  if (reasons.length) return reasons.map((x, i) => ({ id: `reason:${i}`, name: String(x).split(':')[0].slice(0, 40), pass: false, value: null, limit: null, detail: String(x) }));
  return lc.approved ? [{ id: 'approved', name: 'all checks', pass: true, value: null, limit: null, detail: `intent ${lc.intentId || ''} approved${lc.t ? ` at ${fmtTime(lc.t)} UTC` : ''}` }] : [];
}

// ------------------------------------------------------------------ tabs
const sgn = (v) => (v > 0 ? 'up' : v < 0 ? 'dn' : '');
const sideCls = (s) => (s === 'long' || s === 'buy' ? 'up' : s === 'short' || s === 'sell' ? 'dn' : '');
// [id, full label, short label used below 1600 px]
const TABS = [
  ['positions', 'POSITIONS', 'POS'], ['orders', 'ORDERS', 'ORD'], ['ticket', 'ORDER TICKET', 'TICKET'], ['trades', 'TRADES', 'TRD'], ['pnl', 'P&L', 'P&L'], ['agents', 'AGENT ACTIVITY', 'AGENTS'],
  ['exposure', 'EXPOSURE', 'EXPO'], ['latency', 'LATENCY', 'LAT'], ['risk', 'RISK EVENTS', 'RISK'], ['logs', 'SYSTEM LOG', 'LOG'],
];
let active = 'positions';
let tabEls = {}, panes = {}, tables = {}, body;
let logLevel = 'all';
let perf = null, perfErr = null, perfAt = 0;

function mkTable(id, cols, opts) {
  if (tables[id]) return tables[id];
  tables[id] = new VirtualTable(panes[id].querySelector('.tab-tbl') || panes[id], cols, { rowHeight: 20, rowKey: (r) => r.id, ...opts });
  return tables[id];
}

const POS_COLS = [
  { key: 'asset', label: 'SYMBOL', width: 70, priority: 10, defaultDir: 1, text: (r) => r.asset, cls: () => 'sym' },
  { key: 'side', label: 'SIDE', width: 46, priority: 10, text: (r) => String(r.side || '').toUpperCase(), cls: (r) => sideCls(r.side) },
  { key: 'size', label: 'SIZE', width: 76, align: 'r', priority: 6, text: (r) => fmtNum(r.size, r.size != null && Math.abs(r.size) < 10 ? 4 : 2), cls: () => 'num' },
  { key: 'notional', label: 'NOTIONAL', width: 82, align: 'r', priority: 8, text: (r) => fmtUsd(r.notional, 0), cls: () => 'num' },
  { key: 'entry', label: 'ENTRY', width: 76, align: 'r', priority: 9, text: (r) => fmtPx(r.entry), cls: () => 'num' },
  { key: 'mark', label: 'MARK', width: 76, align: 'r', priority: 9, text: (r) => fmtPx(r.mark), cls: (r) => `num${r.markStale ? ' stale' : ''}`,
    tip: (r) => (r.markSrc === 'live' ? `Live Hyperliquid mid${r.markT ? ` · ${fmtTime(r.markT)} UTC (${fmtAge(r.markT, nowMs())} ago)` : ' · no timestamp'}${r.markStale ? ' · STALE: UPNL is computed from this old price' : ''}` : r.markSrc === 'ledger' ? 'No live mid: mark as last reported by the paper ledger' : 'No mark available') },
  { key: 'liq', label: 'LIQ', width: 76, align: 'r', priority: 5, text: (r) => fmtPx(r.liq), cls: () => 'num mut' },
  { key: 'stop', label: 'STOP', width: 76, align: 'r', priority: 6, text: (r) => fmtPx(r.stop), cls: () => 'num' },
  { key: 'tp', label: 'TARGET', width: 76, align: 'r', priority: 4, text: (r) => fmtPx(r.tp), cls: () => 'num' },
  { key: 'upnl', label: 'UPNL', width: 82, align: 'r', priority: 10, text: (r) => fmtUsd(r.upnl, 2, true), cls: (r) => `num ${sgn(r.upnl)}${r.markStale ? ' stale' : ''}`, tip: (r) => (r.markStale ? 'Computed from a stale mark' : '') },
  { key: 'upnlPct', label: 'ON MGN', width: 62, align: 'r', priority: 7, text: (r) => fmtPct(r.upnlPct, 1), cls: (r) => `num ${sgn(r.upnlPct)}${r.markStale ? ' stale' : ''}` },
  { key: 'lev', label: 'LEV', width: 40, align: 'r', priority: 5, text: (r) => (r.lev ? `${r.lev}x` : '—'), cls: () => 'num' },
  { key: 'book', label: 'BOOK', width: 90, priority: 3, text: (r) => r.book, cls: () => 'mut' },
  { key: 'openedAt', label: 'AGE', width: 46, align: 'r', priority: 4, text: (r) => fmtAge(r.openedAt, nowMs()), cls: () => 'num mut' },
  { key: 'act', label: '', width: 84, align: 'c', sortable: false, priority: 10, render: (r, c, changed) => {
    if (!changed && c.firstChild) return;
    if (!r.lead) { c.replaceChildren(h('span.mut', { title: `Position of sandbox book ${r.book}: managed by its strategy, not closable from the lead desk` }, 'SANDBOX')); return; }
    c.replaceChildren(armedButton({ label: 'CLOSE', armedLabel: 'CONFIRM', title: `Close the ${r.asset} paper position at market (click twice)`, cls: 'danger',
      what: `Close ${r.asset}`, okText: `${r.asset} paper position closed`, action: () => invoke('position:close', r.asset) }));
  } },
];
const ORD_COLS = [
  { key: 't', label: 'TIME', width: 64, priority: 8, text: (r) => fmtTime(r.t), cls: () => 'num mut' },
  { key: 'asset', label: 'SYMBOL', width: 70, priority: 10, defaultDir: 1, text: (r) => r.asset, cls: () => 'sym' },
  { key: 'side', label: 'SIDE', width: 46, priority: 10, text: (r) => String(r.side || '').toUpperCase(), cls: (r) => sideCls(r.side) },
  { key: 'type', label: 'TYPE', width: 56, priority: 8, text: (r) => String(r.type).toUpperCase() },
  { key: 'price', label: 'PRICE', width: 80, align: 'r', priority: 10, text: (r) => fmtPx(r.price), cls: () => 'num' },
  { key: 'notional', label: 'NOTIONAL', width: 82, align: 'r', priority: 7, text: (r) => fmtUsd(r.notional, 0), cls: () => 'num' },
  { key: 'filled', label: 'FILLED', width: 64, align: 'r', priority: 5, text: (r) => (r.filled == null ? '—' : fmtNum(r.filled, 4)), cls: () => 'num' },
  { key: 'status', label: 'STATUS', width: 96, priority: 9, text: (r) => String(r.status).toUpperCase().replace('_', ' '), cls: (r) => (r.status === 'rejected' ? 'dn' : r.status === 'filled' ? 'up' : 'warn') },
  { key: 'book', label: 'BOOK', width: 90, priority: 3, text: (r) => r.book, cls: () => 'mut' },
  { key: 'expires', label: 'EXPIRES', width: 64, align: 'r', priority: 4, text: (r) => (r.expires ? fmtTime(r.expires) : '—'), cls: () => 'num mut' },
  { key: 'id', label: 'CLIENT ID', width: 120, priority: 2, text: (r) => r.id, cls: () => 'mut', flex: true },
];
const TRD_COLS = [
  { key: 'closedAt', label: 'CLOSED', width: 112, priority: 9, text: (r) => fmtDateTime(r.closedAt), cls: () => 'num mut' },
  { key: 'asset', label: 'SYMBOL', width: 70, priority: 10, defaultDir: 1, text: (r) => r.asset, cls: () => 'sym' },
  { key: 'side', label: 'SIDE', width: 46, priority: 10, text: (r) => String(r.side || '').toUpperCase(), cls: (r) => sideCls(r.side) },
  { key: 'entry', label: 'ENTRY', width: 76, align: 'r', priority: 7, text: (r) => fmtPx(r.entry), cls: () => 'num' },
  { key: 'exit', label: 'EXIT', width: 76, align: 'r', priority: 7, text: (r) => fmtPx(r.exit), cls: () => 'num' },
  { key: 'pnl', label: 'P&L', width: 82, align: 'r', priority: 10, text: (r) => fmtUsd(r.pnl, 2, true), cls: (r) => `num ${sgn(r.pnl)}` },
  { key: 'pnlPct', label: 'ON MGN', width: 62, align: 'r', priority: 8, text: (r) => fmtPct(r.pnlPct, 1), cls: (r) => `num ${sgn(r.pnlPct)}` },
  { key: 'fees', label: 'FEES', width: 64, align: 'r', priority: 5, text: (r) => fmtUsd(r.fees, 2), cls: () => 'num mut' },
  { key: 'slipBps', label: 'SLIP', width: 56, align: 'r', priority: 4, text: (r) => (r.slipBps == null ? '—' : `${r.slipBps.toFixed(1)}bp`), cls: () => 'num mut' },
  { key: 'reason', label: 'EXIT REASON', width: 110, priority: 6, text: (r) => String(r.reason).replace(/_/g, ' '), cls: () => 'mut' },
  { key: 'book', label: 'BOOK', width: 90, priority: 3, text: (r) => r.book, cls: () => 'mut', flex: true },
];
const AG_COLS = [
  { key: 'id', label: 'ID', width: 40, priority: 10, defaultDir: 1, text: (r) => r.id, cls: () => 'num amber' },
  { key: 'name', label: 'AGENT', width: 150, priority: 10, defaultDir: 1, text: (r) => r.name },
  { key: 'status', label: 'STATUS', width: 70, priority: 10, text: (r) => String(r.status || '').toUpperCase(), cls: (r) => `st-${r.status}` },
  { key: 'task', label: 'CURRENT / LAST TASK', width: 220, priority: 9, text: (r) => (r.status === 'running' && r.task ? `▶ ${r.task}` : r.lastTask?.name || '—'), flex: true },
  { key: 'ok', label: 'RESULT', width: 56, priority: 8, sortValue: (r) => (r.lastTask ? (r.lastTask.ok ? 1 : 0) : null), text: (r) => (r.lastTask ? (r.lastTask.ok ? 'OK' : 'FAIL') : '—'), cls: (r) => (r.lastTask ? (r.lastTask.ok ? 'up' : 'dn') : 'mut') },
  { key: 'ms', label: 'MS', width: 60, align: 'r', priority: 7, sortValue: (r) => r.lastTask?.ms, text: (r) => (r.lastTask?.ms != null ? fmtNum(r.lastTask.ms, 0) : '—'), cls: () => 'num' },
  { key: 'age', label: 'DONE', width: 52, align: 'r', priority: 7, sortValue: (r) => r.lastTask?.t, text: (r) => fmtAge(r.lastTask?.t, nowMs()), cls: () => 'num mut' },
  { key: 'runs', label: 'RUNS', width: 50, align: 'r', priority: 5, text: (r) => fmtNum(r.runs, 0), cls: () => 'num' },
  { key: 'errors', label: 'ERRS', width: 46, align: 'r', priority: 6, sortValue: (r) => (Array.isArray(r.errors) ? r.errors.length : r.errors), text: (r) => fmtNum(Array.isArray(r.errors) ? r.errors.length : r.errors, 0), cls: (r) => ((Array.isArray(r.errors) ? r.errors.length : r.errors) ? 'num dn' : 'num') },
  { key: 'next', label: 'NEXT', width: 60, align: 'r', priority: 4, sortValue: (r) => r.nextRunAt, text: (r) => { const now = nowMs(); return r.nextRunAt ? (r.nextRunAt > now ? `in ${fmtAge(2 * now - r.nextRunAt, now)}` : 'due') : '—'; }, cls: () => 'num mut' },
  { key: 'summary', label: 'SUMMARY', width: 220, priority: 3, sortable: false, text: (r) => r.lastTask?.summary || '', cls: () => 'mut', flex: true },
];
const EXP_COLS = [
  { key: 'asset', label: 'SYMBOL', width: 80, priority: 10, defaultDir: 1, text: (r) => r.asset, cls: (r) => (r.asset === 'TOTAL' ? 'amber' : 'sym') },
  { key: 'long', label: 'LONG', width: 90, align: 'r', priority: 9, text: (r) => fmtUsd(r.long, 0), cls: () => 'num up' },
  { key: 'short', label: 'SHORT', width: 90, align: 'r', priority: 9, text: (r) => fmtUsd(r.short, 0), cls: () => 'num dn' },
  { key: 'net', label: 'NET', width: 90, align: 'r', priority: 10, text: (r) => fmtUsd(r.net, 0, true), cls: (r) => `num ${sgn(r.net)}` },
  { key: 'gross', label: 'GROSS', width: 90, align: 'r', priority: 8, text: (r) => fmtUsd(r.gross, 0), cls: () => 'num' },
  { key: 'pctEq', label: '% EQUITY', width: 70, align: 'r', priority: 8, text: (r) => (r.pctEq == null ? '—' : `${r.pctEq.toFixed(1)}%`), cls: () => 'num' },
  { key: 'wLong', label: 'WORKING L', width: 90, align: 'r', priority: 5, text: (r) => fmtUsd(r.wLong, 0), cls: () => 'num mut' },
  { key: 'wShort', label: 'WORKING S', width: 90, align: 'r', priority: 5, text: (r) => fmtUsd(r.wShort, 0), cls: () => 'num mut', flex: true },
];
const LAT_COLS = [
  { key: 'name', label: 'FEED', width: 170, priority: 10, defaultDir: 1, text: (r) => r.name || r.id },
  { key: 'kind', label: 'KIND', width: 44, priority: 6, text: (r) => String(r.kind || '').toUpperCase(), cls: () => 'mut' },
  { key: 'state', label: 'STATE', width: 80, priority: 10, text: (r) => String(r.state || '').toUpperCase(), cls: (r) => `st-${r.state}` },
  { key: 'rate', label: 'MSG/S', width: 60, align: 'r', priority: 8, text: (r) => (r.rate == null ? '—' : fmtNum(r.rate, 1)), cls: () => 'num' },
  { key: 'lagMs', label: 'LAG P50', width: 70, align: 'r', priority: 9, text: (r) => (r.lagMs == null ? 'n/a' : `${Math.round(r.lagMs)}ms`), cls: (r) => `num${r.lagMs > 1000 ? ' dn' : ''}`, tip: (r) => (r.lagMs == null ? 'Venue gives no event timestamp; lag cannot be measured' : 'Median of receive time minus exchange event time (clock-corrected)') },
  { key: 'lastMsgAt', label: 'LAST MSG', width: 64, align: 'r', priority: 9, text: (r) => fmtAge(r.lastMsgAt, nowMs()), cls: () => 'num' },
  { key: 'msgs', label: 'MSGS', width: 76, align: 'r', priority: 5, text: (r) => fmtNum(r.msgs, 0), cls: () => 'num mut' },
  { key: 'reconnects', label: 'RECONN', width: 56, align: 'r', priority: 6, text: (r) => fmtNum(r.reconnects, 0), cls: (r) => `num${r.reconnects ? ' warn' : ''}` },
  { key: 'lastError', label: 'LAST ERROR', width: 200, priority: 4, sortable: false, text: (r) => r.lastError || '', cls: () => 'dn', flex: true },
];
const LOG_COLS = [
  { key: 't', label: 'TIME', width: 64, priority: 10, text: (r) => fmtTime(r.t), cls: () => 'num mut' },
  { key: 'level', label: 'LVL', width: 44, priority: 9, text: (r) => String(r.level || 'info').toUpperCase().slice(0, 4), cls: (r) => `lv-${r.level || 'info'}` },
  { key: 'src', label: 'SOURCE', width: 110, priority: 8, text: (r) => r.agent || r.src || r.source || 'engine', cls: () => 'amber' },
  { key: 'msg', label: 'MESSAGE', width: 400, priority: 10, sortable: false, text: (r) => String(r.msg ?? r.message ?? ''), flex: true, tip: (r) => String(r.msg ?? r.message ?? '') },
];
const CHK_COLS = [
  { key: 'name', label: 'CHECK', width: 170, priority: 10, defaultDir: 1, text: (r) => r.name },
  { key: 'pass', label: 'RESULT', width: 60, priority: 10, sortValue: (r) => (r.pass ? 1 : 0), text: (r) => (r.pass ? 'PASS' : 'FAIL'), cls: (r) => (r.pass ? 'up' : 'dn') },
  { key: 'value', label: 'VALUE', width: 90, align: 'r', priority: 8, text: (r) => (r.value == null ? '—' : typeof r.value === 'number' ? fmtNum(r.value, Math.abs(r.value) < 10 ? 3 : 1) : String(r.value)), cls: () => 'num' },
  { key: 'limit', label: 'LIMIT', width: 90, align: 'r', priority: 8, text: (r) => (r.limit == null ? '—' : typeof r.limit === 'number' ? fmtNum(r.limit, Math.abs(r.limit) < 10 ? 3 : 1) : String(r.limit)), cls: () => 'num mut' },
  { key: 'detail', label: 'DETAIL', width: 300, priority: 5, sortable: false, text: (r) => r.detail || '', cls: () => 'mut', flex: true },
];

// ------------------------------------------------------------------ rendering per tab
function counts() {
  const pos = normPositions(state.portfolio, state.px);
  const ord = normOrders(state.portfolio, state.orders);
  return { positions: pos.length, orders: ord.length, trades: normTrades(state.portfolio).length, logs: (state.logList || []).length };
}

const renderActive = perFrame(() => {
  const c = counts();
  for (const [id] of TABS) setText(tabEls[id].querySelector('.n'), c[id] != null ? String(c[id]) : '');
  const fn = RENDER[active];
  if (fn) fn();
});

function strip(id, items) {
  const el = panes[id].querySelector('.tab-strip');
  el.replaceChildren(...items.map(([k, v, cls = '', tip = '']) => h('span.kv', { title: tip }, h('span.k', k), h(`span.v.num${cls ? '.' + cls : ''}`, v))));
}

const RENDER = {
  // Manual paper order ticket. The form is built once; values persist while the app runs.
  ticket() {
    const pane = panes.ticket;
    if (pane.dataset.built) { const a = pane.querySelector('[data-f=asset]'); if (a && !a.dataset.touched && state.selected?.asset) a.value = state.selected.asset; return; }
    pane.dataset.built = '1';
    const f = {};
    const inp = (key, label, attrs = {}) => { f[key] = h('input', { type: 'text', inputMode: 'decimal', autocomplete: 'off', spellcheck: false, dataset: { f: key }, ...attrs }); return h('label.tk-f', h('span.k', label), f[key]); };
    const sel = (key, label, opts) => { f[key] = h('select', { dataset: { f: key } }, opts.map(([v, t]) => h('option', { value: v }, t))); return h('label.tk-f', h('span.k', label), f[key]); };
    const out = h('div.tk-out', h('div.empty', 'Fill in the ticket and press Check. The risk engine sizes the order from your stop distance and risk limit, and can refuse it.'));
    const form = h('div.tk-form',
      inp('asset', 'ASSET', { value: state.selected?.asset || 'BTC', maxLength: 20, inputMode: 'text', oninput: () => { f.asset.dataset.touched = '1'; } }),
      sel('side', 'SIDE', [['long', 'LONG'], ['short', 'SHORT']]),
      sel('type', 'ENTRY', [['market', 'MARKET'], ['limit', 'LIMIT']]),
      inp('price', 'LIMIT PRICE', { placeholder: 'limit only', disabled: true }),
      inp('stop', 'STOP-LOSS', { placeholder: 'price' }),
      inp('target', 'TAKE-PROFIT', { placeholder: 'price' }),
      inp('lev', 'LEVERAGE', { value: '3' }),
      inp('riskUsd', 'MAX RISK $', { placeholder: 'risk budget' }));
    f.type.addEventListener('change', () => { f.price.disabled = f.type.value !== 'limit'; if (f.price.disabled) f.price.value = ''; });
    const arg = (dryRun) => {
      const n = (k) => (f[k].value.trim() === '' ? undefined : Number(f[k].value.trim().replace(/,/g, '')));
      const a = { asset: f.asset.value.trim().toUpperCase(), side: f.side.value, type: f.type.value, stop: n('stop'), target: n('target'), lev: n('lev'), riskUsd: n('riskUsd') };
      if (a.type === 'limit') a.price = n('price');
      if (dryRun) a.dryRun = true;
      for (const k of Object.keys(a)) if (a[k] === undefined) delete a[k];
      return a;
    };
    const show = (r, err) => {
      if (err) { out.replaceChildren(h('div.tk-res.dn', String(err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''))); return; }
      const failed = r.checks.filter((c) => !c.pass);
      out.replaceChildren(
        h(`div.tk-res${r.ok ? '.up' : '.dn'}`, r.preview ? (r.ok ? 'CHECK PASSED · nothing placed yet' : 'CHECK FAILED · nothing placed') : r.ok ? `PAPER ORDER ${String(r.state || 'placed').toUpperCase()}${r.fillPx ? ` at ${fmtPx(r.fillPx)}` : ''}` : 'ORDER REFUSED'),
        r.sizeUsd ? h('div.tk-kv', h('span.kv', h('span.k', 'SIZE'), h('span.v.num', fmtUsd(r.sizeUsd, 0))), h('span.kv', h('span.k', 'MARGIN'), h('span.v.num', fmtUsd(r.marginUsd, 2))),
          h('span.kv', h('span.k', 'LEV'), h('span.v.num', `${fmtNum(r.lev, 0)}×`)), h('span.kv', h('span.k', 'REWARD:RISK'), h('span.v.num', r.rr == null ? '—' : fmtNum(r.rr, 2))),
          h('span.kv', h('span.k', 'LIQUIDATION'), h('span.v.num', r.liqPx ? fmtPx(r.liqPx) : '—'))) : null,
        failed.length ? h('ul.tk-fail', failed.map((c) => h('li', `${c.name}: ${c.detail}`))) : !r.ok && r.reason ? h('div.tk-res.dn', r.reason) : null,
        r.checks.length ? h('div.tk-note', `${r.checks.length - failed.length} of ${r.checks.length} risk checks passed`) : null);
    };
    let busy = false;
    const run = async (dryRun) => {
      if (busy) return;
      busy = true; check.disabled = true;
      try { show(await invoke('order:place', arg(dryRun))); } catch (e) { show(null, e.message || e); }
      busy = false; check.disabled = false;
    };
    const check = h('button.btn', { type: 'button', onclick: () => run(true) }, 'CHECK');
    const place = armedButton({ label: 'PLACE PAPER ORDER', armedLabel: 'CONFIRM PAPER ORDER', title: 'Place this simulated order on the paper desk (click twice)', what: 'Paper order', action: async () => { await run(false); return { ok: true }; } });
    pane.replaceChildren(h('div.tab-strip', h('span.kv', h('span.k', 'PAPER ORDER TICKET'), h('span.v', 'simulated money · sized and checked by the risk engine · works with auto-trading off'))),
      h('div.tk', form, h('div.tk-act', check, place), out));
  },
  positions() {
    const t = mkTable('positions', POS_COLS, { sort: { key: 'notional', dir: -1 }, onActivate: (r) => select(r.asset), emptyText: state.portfolio ? 'No open paper positions' : 'No portfolio data received from the engine' });
    t.setRows(normPositions(state.portfolio, state.px));
  },
  orders() {
    const t = mkTable('orders', ORD_COLS, { sort: { key: 't', dir: -1 }, onActivate: (r) => select(r.asset), emptyText: state.portfolio || state.orders ? 'No working orders' : 'No order data received from the engine' });
    t.setRows(normOrders(state.portfolio, state.orders));
  },
  trades() {
    const t = mkTable('trades', TRD_COLS, { sort: { key: 'closedAt', dir: -1 }, onActivate: (r) => select(r.asset), emptyText: state.portfolio ? 'No completed paper trades' : 'No portfolio data received from the engine' });
    t.setRows(normTrades(state.portfolio));
  },
  pnl() {
    const p = state.portfolio;
    const box = panes.pnl.querySelector('.pnl-grid');
    if (!p) { box.replaceChildren(h('div.empty', 'No portfolio data received from the engine')); return; }
    const pos = normPositions(p, state.px);
    const trades = normTrades(p);
    const unreal = pos.reduce((a, x) => a + (x.upnl || 0), 0);
    const realized = trades.reduce((a, x) => a + (x.pnl || 0), 0);
    const dayCut = new Date(nowMs()); dayCut.setUTCHours(0, 0, 0, 0);
    const today = trades.filter((t) => t.closedAt >= dayCut.getTime()).reduce((a, x) => a + (x.pnl || 0), 0);
    const st = p.stats || {};
    const tile = (k, v, cls = '', tip = '') => h('div.tile', { title: tip }, h('span.k', k), h(`span.v.num${cls ? '.' + cls : ''}`, v));
    const tiles = [
      tile('EQUITY', fmtUsd(num(p.equity), 2)), tile('START', fmtUsd(num(p.start), 0)),
      tile('TOTAL P&L', `${fmtUsd(num(p.pnl), 2, true)} (${fmtPct(num(p.pnlPct), 2)})`, sgn(p.pnl)),
      (() => {
        const st = pos.filter((x) => x.markStale).map((x) => x.asset);
        return tile('UNREALISED', fmtUsd(unreal, 2, true), st.length ? `${sgn(unreal) || 'mut'}.stale` : sgn(unreal),
          st.length ? `STALE: marks for ${st.join(', ')} are older than ${MID_STALE_MS / 1000} s; this sum uses those old prices` : 'Sum of open-position UPNL at live marks');
      })(),
      tile('REALISED (LISTED)', fmtUsd(realized, 2, true), sgn(realized), `Sum over the ${trades.length} completed trades the engine sent`),
      tile('TODAY (UTC)', fmtUsd(today, 2, true), sgn(today), 'Realised P&L of trades closed since 00:00 UTC'),
      tile('MARGIN USED', fmtUsd(num(p.marginUsed), 0)), tile('BALANCE', fmtUsd(num(p.balance), 2)),
      tile('WIN RATE', st.trades ? `${fmtNum(st.winRate, 0)}%` : '—'), tile('TRADES', fmtNum(st.trades, 0)), tile('MAX DD', st.maxDrawdown != null ? `${fmtNum(st.maxDrawdown, 1)}%` : '—'),
    ];
    const pf = perf ? [
      tile('SHARPE (d)', fmtNum(perf.sharpe, 2), '', 'Daily returns, sqrt(365) annualisation (perf.summarize)'), tile('SORTINO', fmtNum(perf.sortino, 2)),
      tile('PROFIT FACTOR', perf.profitFactorLabel || fmtNum(perf.profitFactor, 2)),
      // perf.summarize returns fractions (0.012 = +1.2%); null when the equity history is shorter than the window.
      ...[['day', 'RET 1D'], ['week', 'RET 1W'], ['month', 'RET 1M']].map(([k, label]) => {
        const r = perf.returns?.[k];
        return tile(label, r == null ? 'n/a' : fmtPct(r * 100), sgn(r), r == null ? 'Equity history does not cover this window yet' : 'Equity now vs equity at the start of the window (perf.summarize)');
      }),
      tile('FEES', fmtUsd(perf.costs?.fees, 2)), tile('FUNDING', fmtUsd(perf.costs?.funding, 2, true)), tile('SLIPPAGE', fmtUsd(perf.costs?.slippage, 2)),
    ] : [h('div.tile.wide', h('span.k', 'PERFORMANCE ANALYTICS'), h('span.v.mut', perfErr ? `unavailable: ${perfErr}` : 'loading perf:query…'))];
    box.replaceChildren(...tiles, ...pf);
    if (Date.now() - perfAt > 30000) loadPerf();
  },
  agents() {
    const t = mkTable('agents', AG_COLS, { sort: { key: 'id', dir: 1 }, emptyText: 'No agent status received from the engine' });
    t.setRows((state.agents || []).map((a) => ({ ...a, id: a.id || a.key })));
  },
  exposure() {
    const p = state.portfolio;
    const ex = exposure(normPositions(p, state.px), normOrders(p, state.orders), num(p?.equity));
    const t = mkTable('exposure', EXP_COLS, { sort: { key: 'gross', dir: -1 }, emptyText: p ? 'No exposure: no open positions or working orders' : 'No portfolio data received from the engine' });
    t.setRows(ex.rows.map((r) => ({ ...r, id: r.asset })));
    strip('exposure', [['GROSS', fmtUsd(ex.total.gross, 0)], ['NET', fmtUsd(ex.total.net, 0, true), sgn(ex.total.net)], ['LONG', fmtUsd(ex.total.long, 0), 'up'], ['SHORT', fmtUsd(ex.total.short, 0), 'dn'],
      ['% EQUITY', ex.total.pctEq == null ? '—' : `${ex.total.pctEq.toFixed(1)}%`], ['WORKING', fmtUsd(ex.total.wLong + ex.total.wShort, 0)]]);
  },
  latency() {
    const t = mkTable('latency', LAT_COLS, { sort: { key: 'name', dir: 1 }, emptyText: 'No feed status received from the engine' });
    t.setRows((state.feeds || []).map((f) => ({ ...f, id: f.id })));
    const s = state.execStats || state.exec?.stats || state.portfolio?.execStats || null;
    strip('latency', s ? [['SUBMITTED', fmtNum(s.submitted, 0)], ['FILLED', fmtNum(s.filled, 0)], ['REJECTED', fmtNum(s.rejected, 0), s.rejected ? 'dn' : ''], ['CANCELLED', fmtNum(s.cancelled, 0)],
      ['AVG SLIPPAGE', s.avgSlippageBps == null ? '—' : `${(+s.avgSlippageBps).toFixed(2)}bp`], ['AVG DECISION→FILL', s.avgLatencyMs == null ? '—' : `${Math.round(s.avgLatencyMs)}ms`]]
      : [['EXECUTION', 'statistics not reported by the engine', 'mut']]);
  },
  risk() {
    const r = state.risk;
    const t = mkTable('risk', CHK_COLS, { sort: null, emptyText: r ? 'No risk checks evaluated yet' : 'No risk telemetry received from the engine' });
    t.setRows(riskRows(r));
    if (!r) { strip('risk', [['RISK ENGINE', 'no telemetry', 'mut']]); return; }
    const ks = r.killState || r.kill?.state || (r.killed ? 'tripped' : 'armed');
    const hb = r.heartbeat?.lastPass || r.heartbeatAt || r.heartbeat?.t || r.lastPassAt;
    const bl = r.circuit?.blockers || [];
    const lc = r.lastChecks;
    const intentTxt = lc ? (lc.intent ? `${lc.intent.asset || ''} ${lc.intent.side || ''} ` : lc.intentId ? `${String(lc.intentId).slice(0, 18)} ` : '') + (lc.approved ? 'APPROVED' : 'REJECTED') : '—';
    strip('risk', [['KILL SWITCH', String(ks).toUpperCase(), ks === 'armed' ? 'up' : 'dn', r.killReason || r.kill?.reason || ''], ['CIRCUIT', bl.length ? `${bl.length} BLOCKER${bl.length > 1 ? 'S' : ''}` : 'OK', bl.length ? 'dn' : 'up', bl.join('\n')],
      ['HEARTBEAT', hb ? `${fmtAge(hb, nowMs())} ago` : 'not reported', hb && nowMs() - hb < 15000 ? '' : 'warn'],
      ...(r.heartbeat?.breakersOpen?.length ? [['BREAKERS', r.heartbeat.breakersOpen.join(', '), 'dn']] : []),
      ...(r.paused || r.control?.paused ? [['PAUSED', String(r.control?.pause?.reason || 'yes'), 'warn']] : []),
      ['LAST INTENT', intentTxt, lc ? (lc.approved ? 'up' : 'dn') : '', lc?.t ? `evaluated ${fmtTime(lc.t)} UTC` : ''],
      ...(bl.length ? [['BLOCKERS', bl.join(' · '), 'dn']] : [])]);
  },
  logs() {
    const t = mkTable('logs', LOG_COLS, { sort: { key: 't', dir: -1 }, emptyText: 'No log entries received yet' });
    const rank = { debug: 0, info: 1, warn: 2, error: 3 };
    const min = logLevel === 'warn' ? 2 : logLevel === 'error' ? 3 : 0;
    t.setRows((state.logList || []).filter((l) => (rank[l.level] ?? 1) >= min));
  },
};

async function loadPerf() {
  perfAt = Date.now();
  try { perf = await window.axon.invoke('perf:query', { env: 'paper' }); perfErr = null; }
  catch (e) { perf = null; perfErr = String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); }
  if (active === 'pnl') renderActive();
}

function setTab(id) {
  if (!panes[id]) return;
  active = id;
  for (const [k] of TABS) { tabEls[k].classList.toggle('on', k === id); panes[k].classList.toggle('on', k === id); }
  renderActive();
}

export function createExecPanel() {
  const tabs = h('div.tabs', { role: 'tablist' }, TABS.map(([id, label, short]) => {
    const b = h('button.tab', { type: 'button', role: 'tab', title: label, onclick: () => { setTab(id); touch(); } }, h('span.tab-l', label), h('span.tab-s', short), h('span.n.num'));
    tabEls[id] = b;
    return b;
  }));
  body = h('div.exec');
  for (const [id] of TABS) {
    const pane = h('div.tab-pane', { dataset: { tab: id } });
    if (['exposure', 'latency', 'risk'].includes(id)) pane.appendChild(h('div.tab-strip'));
    if (id === 'pnl') pane.appendChild(h('div.pnl-grid'));
    else if (id === 'logs') {
      const sel = h('select', { 'aria-label': 'Log level' }, h('option', { value: 'all' }, 'ALL LEVELS'), h('option', { value: 'warn' }, 'WARN+'), h('option', { value: 'error' }, 'ERRORS'));
      sel.addEventListener('change', () => { logLevel = sel.value; renderActive(); });
      pane.appendChild(h('div.tab-strip', h('span.kv', h('span.k', 'FILTER'), sel)));
      pane.appendChild(h('div.tab-tbl'));
    } else pane.appendChild(h('div.tab-tbl'));
    panes[id] = pane;
    body.appendChild(pane);
  }
  const p = panel({ id: 'exec', title: 'EXECUTION · PAPER', code: 'EXE', tools: [tabs], body });
  registerState('execpanel', { get: () => ({ tab: active, logLevel }), set: (v) => { if (v?.tab) setTab(v.tab); if (v?.logLevel) logLevel = v.logLevel; } });
  for (const t of ['portfolio', 'orders', 'px', 'agents', 'feeds', 'risk', 'logList', 'execStats']) bus.on(t, renderActive);
  bus.on('execpanel:tab', (id) => setTab(id));
  setTab(active);
  setInterval(renderActive, 2000);
  return { el: p.el };
}

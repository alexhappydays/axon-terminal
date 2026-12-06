// PORTFOLIO (F5): performance terminal over perf:query. Every number is labelled with its
// environment: BACKTEST (historical simulation), PAPER (simulated fills on live prices) or
// LIVE (locked in this build: the real blockers from env:status are shown instead of numbers).
import { h, mountKids, setText, fmtNum, fmtPct, fmtUsd, fmtBig, fmtAge, fmtTime, fmtDate, fmtDateTime, bus, state, invoke, uiGet, uiSet, registerView, perFrame, toast } from '../ui/core.js';

// =====================================================================================
// Pure helpers (exported for tests)
// =====================================================================================

// Underwater curve: percent below the running high-water mark at each point of the full curve.
export function drawdownSeries(curve) {
  let hwm = -Infinity;
  return (curve || []).map((p) => { hwm = Math.max(hwm, p.v); return { t: p.t, dd: hwm > 0 ? (p.v / hwm - 1) * 100 : 0 }; });
}
// Compounds daily returns (percent) into calendar months (UTC). dailyReturns: [{ d: 'YYYY-MM-DD', r: percent }].
export function monthlyReturns(daily) {
  const m = new Map();
  for (const x of daily || []) {
    if (!x || !Number.isFinite(+x.r)) continue;
    const k = String(x.d).slice(0, 7);
    const cur = m.get(k) || { month: k, g: 1, days: 0 };
    cur.g *= 1 + x.r / 100; cur.days++;
    m.set(k, cur);
  }
  return [...m.values()].map((x) => ({ month: x.month, r: (x.g - 1) * 100, days: x.days })).sort((a, b) => a.month.localeCompare(b.month));
}
// engine/perf.js reports returns and daily returns as fractions (0.012 = +1.2%) and maxDD / winRate
// in percent. This converts one perf:query result into display units (percent everywhere) once.
export function perfDisplay(r) {
  if (!r) return null;
  const pct = (v) => (v == null || !Number.isFinite(+v) ? null : +v * 100);
  const ratio = (v, label) => (v == null ? { v: null, text: '—' } : v === Infinity || label === 'no losses' ? { v: Infinity, text: '∞' } : Number.isFinite(+v) ? { v: +v, text: null } : { v: null, text: '—' });
  return {
    ...r,
    returns: { day: pct(r.returns?.day), week: pct(r.returns?.week), month: pct(r.returns?.month) },
    calendar: Object.fromEntries(['day', 'week', 'month'].map((k) => { const x = r.calendar?.[k]; return [k, x && Number.isFinite(+x.r) ? { ...x, r: +x.r * 100 } : null]; })),
    dailyReturns: (r.dailyReturns || []).filter((x) => x && Number.isFinite(+x.r)).map((x) => ({ d: x.d, r: +x.r * 100 })),
    pf: ratio(r.profitFactor, r.profitFactorLabel), sortinoR: ratio(r.sortino), sharpeR: ratio(r.sharpe),
  };
}
// UI-3: the three period rows of the Returns table. They are calendar periods in UTC, computed by
// the engine (perf.calendarReturns): today since 00:00, this week since Monday, this month since the
// 1st. A period the equity history only partly covers says so and since when; Days is the real
// elapsed time, never a constant. d: perfDisplay() output. Pure; tested.
export function calendarRows(d) {
  const c = (d && d.calendar) || {};
  const row = (k, label) => {
    const x = c[k];
    if (!x) return { key: k, label, r: null, days: null, partial: false, title: 'No equity history for this period' };
    const days = Number.isFinite(+x.days) ? +x.days : null;
    return x.partial
      ? { key: k, label: `${label} · partial, since ${fmtDateTime(x.from).slice(5)}`, r: x.r, days, partial: true, title: `Partial period: the equity history starts ${fmtDateTime(x.from)} UTC, after this period began (${fmtDateTime(x.boundary)} UTC). The return is measured from that first point.` }
      : { key: k, label, r: x.r, days, partial: false, title: `Equity now against the last equity point before ${fmtDateTime(x.boundary)} UTC` };
  };
  return [row('day', 'Today (UTC)'), row('week', 'This week (UTC, from Mon)'), row('month', 'This month (UTC)')];
}
// UPG-1: the line drawn on the equity chart when the selection has no closed trades. It only says
// "equity is the starting balance" when the equity really has not moved. Pure; tested.
export function equityNote(r, curve) {
  if (!r || r.trades) return '';
  if (r.unrealized) return 'no closed trades in this selection: moves are open-position P&L and entry fees';
  const c = curve || [], first = c.length ? c[0].v : null, last = c.length ? c[c.length - 1].v : null;
  const end = Number.isFinite(r.equity) ? r.equity : last;
  const moved = Number.isFinite(first) && ((Number.isFinite(end) && Math.abs(end - first) >= 0.005) || (Number.isFinite(last) && Math.abs(last - first) >= 0.005));
  return moved ? 'no closed trades in this selection: the equity change comes from trades outside it, fees or funding' : 'no closed trades yet: equity is the starting balance';
}
// UI-12: drawdown axis label. Two decimals under 1% so a real -0.02% is not shown as -0.0%. Pure; tested.
export function ddAxisLabel(minDD) {
  if (minDD == null || !Number.isFinite(+minDD)) return fmtPct(null);
  const d = Math.abs(minDD) < 1 ? 2 : 1;
  const v = +(+minDD).toFixed(d);
  return fmtPct(v === 0 ? 0 : v, d);   // never "-0.00%"
}
// UI-12: the custom range is typed as yyyy-mm-dd (UTC), like every other date in the app. Pure; tested.
export function parseUtcDate(text) {
  const s = String(text ?? '').trim();
  if (!s) return { ok: true, value: '' };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const t = m ? Date.parse(`${s}T00:00:00Z`) : NaN;
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== s) return { ok: false, error: 'Enter the date as yyyy-mm-dd (UTC), for example 2026-12-01' };
  return { ok: true, value: s };
}
// Converts the preset/date inputs into the perf:query range (ms, UTC).
export function rangeFor(preset, fromDate, toDate, now = Date.now()) {
  const D = 864e5;
  if (preset === 'custom') {
    const f = fromDate ? Date.parse(fromDate + 'T00:00:00Z') : null, t = toDate ? Date.parse(toDate + 'T00:00:00Z') + D - 1 : null;
    return { from: Number.isFinite(f) ? f : undefined, to: Number.isFinite(t) ? t : undefined };
  }
  const days = { '1d': 1, '7d': 7, '30d': 30, '90d': 90 }[preset];
  return days ? { from: now - days * D, to: undefined } : { from: undefined, to: undefined };
}

// =====================================================================================
// View
// =====================================================================================
const ENV = [['paper', 'Paper'], ['track', 'Track record'], ['backtest', 'Backtest'], ['live', 'Live']];
const ENV_LABEL = {
  paper: 'PAPER · simulated fills on live Hyperliquid prices with Hyperliquid fees, slippage and settled funding',
  backtest: 'BACKTEST · historical simulation on recorded/fetched candles; not live results',
  live: 'LIVE · no live trading in this build',
  track: 'PAPER TRACK RECORD · every paper book side by side, after fees, funding and slippage, with the go-live gate',
};
const ATTR = [['strategy', 'Strategy'], ['agent', 'Agent'], ['asset', 'Asset'], ['exchange', 'Exchange'], ['timeframe', 'Timeframe'], ['side', 'Side'], ['regime', 'Regime'], ['hour', 'Hour (UTC)']];
const RANGES = [['1d', '24H'], ['7d', '7D'], ['30d', '30D'], ['90d', '90D'], ['all', 'ALL'], ['custom', 'Custom']];
const V = {
  visible: false, q: { env: 'paper', strategy: '', agent: '', asset: '', range: 'all', fromDate: '', toDate: '' }, attr: 'strategy',
  res: null, err: null, loading: false, at: 0, live: null, liveErr: null, track: null, trackErr: null, acct: null, acctErr: null, opts: { strategies: [], agents: [], assets: [] }, els: {}, timer: null, reqId: 0,
};

function panel(title, { cls = '', tools = null } = {}) {
  const meta = h('span.vp-meta'), body = h('div.vp-b');
  const el = h(`section.vp${cls ? '.' + cls : ''}`, h('header.vp-h', h('span.vp-t', title), meta, tools ? h('span.vp-tools', tools) : null), body);
  return { el, body, meta };
}
function seg(options, value, onPick) {
  const btns = options.map(([v, label]) => h('button', { type: 'button', dataset: { v }, class: v === value ? 'on' : '', onclick: () => { set(v); onPick(v); } }, label));
  function set(v) { btns.forEach((b) => b.classList.toggle('on', b.dataset.v === v)); }
  return { el: h('span.vseg', btns), set };
}
function fit(canvas) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth, hh = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hh * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(hh * dpr); }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h: hh };
}
const td = (text, c = '') => h(`td${c ? '.' + c.split(' ').filter(Boolean).join('.') : ''}`, text);
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'dn' : '');
const MONO = '10.5px "Cascadia Mono", Consolas, monospace';

function mount(root) {
  const wrap = h('div.vw.pf');  // own wrapper: never overrides the shell's show/hide of the section
  root.appendChild(wrap);
  const note = h('span.vw-note');
  const body = h('div.vw-body');
  mountKids(wrap, h('div.vw-bar', h('span.vw-code', 'PORT'), h('span.vw-title', 'Performance'), note), body);
  const pane = h('div.vw-pane.on.pf-grid');
  body.appendChild(pane);

  const Q = V.q;
  const env = seg(ENV, Q.env, (v) => { Q.env = v; save(); query(); });
  const mkSel = (k, all) => { const s = h('select', { onchange: () => { Q[k] = s.value; save(); query(); } }, h('option', { value: '' }, all)); return s; };
  const strategy = mkSel('strategy', 'All strategies'), agent = mkSel('agent', 'All agents'), asset = mkSel('asset', 'All assets');
  // UI-12: dates are typed and shown as yyyy-mm-dd (UTC); a native date field shows the OS locale's order.
  const dateIn = (k, label) => {
    const el = h('input', { type: 'text', inputmode: 'numeric', maxlength: 10, placeholder: `${label} yyyy-mm-dd`, title: `${label} date, UTC, yyyy-mm-dd (empty = open)`, spellcheck: 'false', style: { width: '112px' } });
    el.addEventListener('change', () => {
      const r = parseUtcDate(el.value);
      el.classList.toggle('bad', !r.ok);
      if (!r.ok) { toast(r.error, 'error', 5000); return; }
      el.value = r.value; Q[k] = r.value; Q.range = 'custom'; range.set('custom'); save(); query();
    });
    el.addEventListener('keydown', (e) => e.stopPropagation());
    return el;
  };
  const from = dateIn('fromDate', 'from'), to = dateIn('toDate', 'to');
  const range = seg(RANGES, Q.range, (v) => { Q.range = v; save(); query(); });
  const envBadge = h('span.vbadge.env');
  const refresh = h('button.vbtn', { type: 'button', onclick: () => query() }, 'Refresh');
  const stats = h('div.vstats');
  const envSec = h('section.vp.pf-env', h('div.pf-envbar', h('span.vp-t', 'Environment'), env.el, envBadge, h('span', { style: { flex: '1' } }),
    h('label.mut', 'Strategy ', strategy), h('label.mut', 'Agent ', agent), h('label.mut', 'Asset ', asset), range.el, from, to, refresh), stats);

  const eq = panel('Equity · drawdown from high-water mark', { cls: 'pf-eq' });
  const eqCv = h('canvas.vcv');
  eq.body.classList.add('noscroll');
  eq.body.appendChild(eqCv);
  const ret = panel('Returns', { cls: 'pf-ret' });
  const retCv = h('canvas.vcv', { style: { height: '46%' } });
  const retTbl = h('div', { style: { height: '54%', overflow: 'auto' } });
  ret.body.classList.add('noscroll');
  ret.body.append(retCv, retTbl);
  const attrSeg = seg(ATTR, V.attr, (v) => { V.attr = v; save(); render(); });
  const attr = panel('Attribution', { cls: 'pf-attr', tools: [attrSeg.el] });
  const exp = panel('Exposure & costs', { cls: 'pf-exp' });
  pane.append(envSec, eq.el, ret.el, attr.el, exp.el);
  V.els = { note, env, envBadge, strategy, agent, asset, from, to, range, stats, eq, eqCv, ret, retCv, retTbl, attr, attrSeg, exp, pane, envSec };
  new ResizeObserver(() => schedule()).observe(eqCv);
  new ResizeObserver(() => schedule()).observe(retCv);

  // Fresh results whenever the ledger changes (closed trades, fills, funding) while visible.
  const onLedger = () => { if (V.visible && V.q.env === 'paper' && Date.now() - V.at > 3000) query(); };
  bus.on('portfolio', onLedger);
  bus.on('orders', onLedger);
  uiGet('view:portfolio:q', null).then((saved) => {
    if (saved && typeof saved === 'object') {
      Object.assign(V.q, saved.q || {}); if (saved.attr) V.attr = saved.attr;
      env.set(V.q.env); range.set(V.q.range); attrSeg.set(V.attr); from.value = V.q.fromDate || ''; to.value = V.q.toDate || '';
    }
    if (V.visible) query();
  });
}
function save() { uiSet('view:portfolio:q', { q: V.q, attr: V.attr }); }
const schedule = perFrame(() => { if (V.visible) { try { render(); } catch (e) { console.error('[portfolio]', e); } } });
// show() can be called again while visible (same F-key or topbar button): never stack timers, and the
// refresh never queries while the view is hidden.
function show() {
  V.visible = true; query();
  clearInterval(V.timer);
  V.timer = setInterval(() => { if (!V.visible) return; if (V.q.env !== 'backtest') query(true); else schedule(); }, 30000);
}
function hide() { V.visible = false; clearInterval(V.timer); V.timer = null; }

async function query(quiet = false) {
  const Q = V.q, id = ++V.reqId;
  if (Q.env === 'track') {
    V.loading = true; if (!quiet) schedule();
    try { const r = await invoke('track:record'); if (id === V.reqId) { V.track = r; V.trackErr = null; } } catch (e) { if (id === V.reqId) V.trackErr = e.message; }
    if (id === V.reqId) { V.loading = false; V.at = Date.now(); schedule(); }
    return;
  }
  if (Q.env === 'live') {
    V.loading = true; if (!quiet) schedule();
    // the account is read first so the go-live checklist is judged on a fresh reading
    try { const a = await invoke('account:get'); if (id === V.reqId) { V.acct = a; V.acctErr = null; } } catch (e) { if (id === V.reqId) V.acctErr = e.message; }
    try { V.live = await invoke('env:status'); V.liveErr = null; } catch (e) { V.liveErr = e.message; }
    if (id === V.reqId) { V.loading = false; V.at = Date.now(); schedule(); }
    return;
  }
  const { from, to } = rangeFor(Q.range, Q.fromDate, Q.toDate);
  const arg = { env: Q.env };
  if (Q.strategy) arg.strategy = Q.strategy;
  if (Q.agent) arg.agent = Q.agent;
  if (Q.asset) arg.asset = Q.asset;
  if (from != null) arg.from = from;
  if (to != null) arg.to = to;
  V.loading = true; if (!quiet) schedule();
  try {
    const r = await invoke('perf:query', arg);
    if (id !== V.reqId) return;
    V.res = r; V.err = null;
    // Filter options come from the unfiltered attribution keys (or an explicit options block).
    if (r && !Q.strategy && !Q.agent && !Q.asset) {
      const keys = (k) => ((r.attribution || {})[k] || []).map((x) => String(x.key)).filter(Boolean);
      V.opts = { strategies: r.options?.strategies || keys('strategy'), agents: r.options?.agents || keys('agent'), assets: r.options?.assets || keys('asset') };
    }
  } catch (e) { if (id === V.reqId) { V.err = e.message; V.res = null; } }
  if (id === V.reqId) { V.loading = false; V.at = Date.now(); schedule(); }
}
function fillSel(sel, list, cur, all) {
  const want = ['', ...list];
  if (sel.options.length !== want.length || [...sel.options].some((o, i) => o.value !== want[i])) mountKids(sel, h('option', { value: '' }, all), list.map((v) => h('option', { value: v }, v)));
  sel.value = want.includes(cur) ? cur : '';
}

function render() {
  const E = V.els, Q = V.q, now = Date.now();
  E.env.set(Q.env);
  setText(E.envBadge, Q.env === 'track' ? 'PAPER' : Q.env.toUpperCase());
  E.envBadge.className = `vbadge ${Q.env === 'live' ? 'bad' : 'env'}`;
  setText(E.note, ENV_LABEL[Q.env]);
  fillSel(E.strategy, V.opts.strategies, Q.strategy, 'All strategies');
  fillSel(E.agent, V.opts.agents, Q.agent, 'All agents');
  fillSel(E.asset, V.opts.assets, Q.asset, 'All assets');
  const track = Q.env === 'track';
  const live = Q.env === 'live' || track;   // both replace the four panels with one full-width box
  for (const el of [E.strategy, E.agent, E.asset, E.from, E.to]) el.disabled = live;
  E.range.el.querySelectorAll('button').forEach((b) => { b.disabled = live; b.title = track ? 'the track record always covers the whole history of each book' : live ? 'no live performance exists in this build' : ''; });
  [E.eq.el, E.ret.el, E.attr.el, E.exp.el].forEach((el) => { el.style.display = live ? 'none' : ''; });
  if (!track) E.pane.querySelector('.pf-trackbox')?.remove();
  if (Q.env !== 'live') E.pane.querySelector('.pf-livebox')?.remove();
  if (track) return renderTrack();
  if (live) return renderLive();
  const r = perfDisplay(V.res);
  if (!r) {
    mountKids(E.stats, h('div.vstat', h('span', V.loading ? 'Loading' : 'Unavailable'), h('b', { style: { fontSize: '12px' } }, V.loading ? 'querying perf…' : V.err ? `perf:query failed: ${V.err}` : Q.env === 'backtest' ? 'no backtest performance record from perf:query' : `no ${Q.env} results yet`), h('small', Q.env === 'backtest' ? 'phase-averaged backtest results are in RESEARCH › Backtest' : ENV_LABEL[Q.env])));
    for (const p of [E.eq, E.ret, E.attr, E.exp]) setText(p.meta, '');
    drawEquity(E.eqCv, [], null); drawDaily(E.retCv, []); mountKids(E.retTbl); mountKids(E.attr.body); mountKids(E.exp.body);
    return;
  }
  const c = r.costs || {};
  const s = (k, v, sub, cc = '') => h('div.vstat', h('span', k), h(`b${cc ? '.' + cc : ''}`, v), h('small', sub || ''));
  const rt = (x) => (x.text != null ? x.text : fmtNum(x.v, 2));
  mountKids(E.stats,
    s('Equity', fmtUsd(r.equity, 2), `${Q.env} · as of ${fmtTime(r.asOf || V.at)} UTC`),
    s('Realized P&L', fmtUsd(r.realized, 2, true), `${r.trades || 0} closed trades${r.ledgerOnlyTrades ? ` · ${r.ledgerOnlyTrades} from the ledger (earlier build)` : ''}`, cls(r.realized)),
    s('Unrealized P&L', r.unrealized == null ? '—' : fmtUsd(r.unrealized, 2, true), Q.env === 'backtest' ? 'n/a for backtests' : 'open positions at mark', cls(r.unrealized)),
    s('Max drawdown', r.maxDD == null ? '—' : fmtPct(-Math.abs(r.maxDD), 2), 'from the high-water mark, full curve', r.maxDD ? 'dn' : ''),
    s('Sharpe', rt(r.sharpeR), r.sharpeR.v == null ? 'needs 2+ UTC days of returns' : 'daily returns, √365'),
    s('Sortino', rt(r.sortinoR), r.sortinoR.v === Infinity ? 'no losing days' : r.sortinoR.v == null ? 'needs 2+ UTC days of returns' : 'downside deviation, √365'),
    s('Profit factor', rt(r.pf), r.pf.v == null ? 'no closed trades' : r.pf.v === Infinity ? 'no losing trades yet' : 'gross win / gross loss'),
    s('Win rate', r.trades ? fmtPct(r.winRate, 1, false) : '—', r.trades ? `avg win ${fmtUsd(r.avgWin, 2)} · loss ${fmtUsd(r.avgLoss, 2)}` : 'no closed trades'),
    s('Frequency', r.tradesPerDay == null ? '—' : `${fmtNum(r.tradesPerDay, 2)}/day`, 'closed trades per day'),
    s('Costs', fmtUsd((c.fees || 0) + (c.funding || 0) + (c.slippage || 0), 2), `fees ${fmtUsd(c.fees, 2)} · fund ${fmtUsd(c.funding, 2)} · slip ${fmtUsd(c.slippage, 2)}${c.gapLoss ? ` · gaps ${fmtUsd(c.gapLoss, 2)}` : ''}`));

  // Equity + drawdown
  drawEquity(E.eqCv, r.curve || [], r);
  const curve = r.curve || [];
  setText(E.eq.meta, `${curve.length} points${curve.length ? ` · ${fmtDate(curve[0].t)} → ${fmtDate(curve[curve.length - 1].t)}` : ''}${r.note ? ' · ' + r.note : ''}`);

  // Returns
  const daily = r.dailyReturns || [];
  drawDaily(E.retCv, daily.slice(-90));
  const months = monthlyReturns(daily);
  const rr = r.returns || {};
  mountKids(E.retTbl, h('table.vt', h('thead', h('tr', h('th', 'Period'), h('th', 'Return'), h('th', 'Days'))),
    h('tbody', calendarRows(r).map((x) => h('tr', { title: x.title }, td(x.label, 'sym'), td(fmtPct(x.r, 2), `num ${cls(x.r)}`), td(x.days == null ? '—' : fmtNum(x.days, x.days < 10 ? 1 : 0), 'num dim'))),
      months.slice().reverse().map((m) => h('tr', td(m.month, 'mut'), td(fmtPct(m.r, 2), `num ${cls(m.r)}`), td(String(m.days), 'num dim'))))));
  void rr;
  setText(E.ret.meta, daily.length ? `periods are UTC calendar periods · daily bars: last ${Math.min(90, daily.length)} UTC days · months compounded from daily` : 'no completed UTC days yet');

  // Attribution
  const rows = (r.attribution || {})[V.attr];
  const why = r.unsupported && r.unsupported[V.attr];
  if (!rows) mountKids(E.attr.body, h('div.vempty', why ? `No "${V.attr}" breakdown: ${why}.` : `perf:query did not return a "${V.attr}" breakdown for this environment.`));
  else if (!rows.length) mountKids(E.attr.body, h('div.vempty', 'No closed trades in this range, so there is nothing to attribute yet.'));
  else {
    const mx = Math.max(1e-9, ...rows.map((x) => Math.abs(x.pnl || 0)));
    mountKids(E.attr.body, h('table.vt', h('thead', h('tr', h('th', ATTR.find((a) => a[0] === V.attr)[1]), h('th.l', 'P&L'), h('th', '$'), h('th', 'Trades'), h('th', 'Win rate'), h('th', 'Avg R'))),
      h('tbody', rows.slice().sort((a, b) => (b.pnl || 0) - (a.pnl || 0)).map((x) => h('tr', td(String(x.key), 'sym'),
        h('td.l', h('i.bar', { class: x.pnl >= 0 ? 'b' : 's', style: { width: `${Math.round((Math.abs(x.pnl || 0) / mx) * 160)}px` } })),
        td(fmtUsd(x.pnl, 2, true), `num ${cls(x.pnl)}`), td(String(x.trades ?? '—'), 'num'), td(x.winRate == null ? '—' : fmtPct(x.winRate, 0, false), 'num'), td(x.avgR == null ? '—' : fmtNum(x.avgR, 2), `num ${cls(x.avgR)}`))))));
  }
  setText(E.attr.meta, `${Q.env} · realized P&L net of costs`);

  // Exposure and costs
  const ex = Object.entries(r.exposure || {}).filter(([, v]) => Number.isFinite(+v) && +v !== 0).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
  const gross = ex.reduce((a, [, v]) => a + Math.abs(v), 0), net = ex.reduce((a, [, v]) => a + +v, 0);
  const mx = Math.max(1, ...ex.map(([, v]) => Math.abs(v)));
  mountKids(E.exp.body,
    h('div.vkv', h('span', 'Gross exposure'), h('span', fmtUsd(gross, 0)), h('span', 'Net exposure'), h('span', { class: cls(net) }, fmtUsd(net, 0, true)),
      h('span', 'Gross / equity'), h('span', r.equity ? `${fmtNum(gross / r.equity, 2)}×` : '—'),
      h('span', 'Fees'), h('span', fmtUsd(c.fees, 2)), h('span', 'Funding (net paid)'), h('span', fmtUsd(c.funding, 2)), h('span', 'Slippage'), h('span', fmtUsd(c.slippage, 2))),
    ex.length ? h('table.vt', h('thead', h('tr', h('th', 'Asset'), h('th.l', 'Long / short'), h('th', 'Notional'), h('th', '% equity'))),
      h('tbody', ex.map(([a, v]) => h('tr', td(a, 'sym'), h('td.l', h('i.bar', { class: v >= 0 ? 'b' : 's', style: { width: `${Math.round((Math.abs(v) / mx) * 140)}px` } })), td(fmtUsd(v, 0, true), `num ${cls(v)}`), td(r.equity ? fmtPct((Math.abs(v) / r.equity) * 100, 1, false) : '—', 'num mut')))))
      : h('div.vempty', 'No open exposure.'));
  setText(E.exp.meta, `${ex.length} assets · signed notional (long +, short −)`);
}

// What a paper book is doing right now, from the engine's bookStatus() (TRD-V6). A sandbox book
// frozen by the drawdown limit reads HALTED, with the reason, and can be re-based by the user.
// An absent status is shown as unknown, never as trading. Pure; tested.
const BOOK_STATES = { trading: ['TRADING', 'up'], off: ['OFF', 'dim'], retired: ['RETIRED', 'mut'], 'rules-retired': ['RULES RETIRED', 'mut'], 'halted-drawdown': ['HALTED · DRAWDOWN', 'dn'], 'halted-daily': ['HALTED · DAILY LOSS', 'dn'] };
export function bookStatusCell(st) {
  if (!st || typeof st.state !== 'string') return { text: '—', cls: 'dim', title: 'The engine did not report the state of this book', halted: false, canRebase: false };
  const known = BOOK_STATES[st.state];
  const halted = st.state === 'halted-drawdown' || st.state === 'halted-daily';
  const what = { trading: 'Trading: the strategy may open positions.', off: 'Off: this sandbox strategy is not enabled.', retired: 'Retired by the research agent after a failed walk-forward re-test: it opens no new positions. It is re-tested at every walk-forward run and reinstated when it holds again.',
    'rules-retired': 'The lead desk opens no new positions: you approved the research proposal to stop using its rules, and no Claude key is set. Research keeps re-testing the rules and files a proposal when they hold again.',
    'halted-drawdown': 'Opens no new positions: the book fell past the drawdown limit from its high-water mark. It resumes if it recovers, or when you re-base it.',
    'halted-daily': 'Opens no new positions until the next UTC day: the daily loss limit was reached.' }[st.state] || 'State reported by the engine.';
  return { text: known ? known[0] : String(st.state).toUpperCase().slice(0, 24), cls: known ? known[1] : 'mut', title: `${what}${st.reason ? `\n${String(st.reason).slice(0, 300)}` : ''}`, halted, canRebase: st.state === 'halted-drawdown' && st.canRebase === true };
}

// Display rows for the track record table (pure; tested).
export function trackRows(res) {
  return ((res && res.rows) || []).map((r) => ({
    status: r.status || null,
    id: r.id, label: r.label || r.id, days: r.days, trades: r.trades, tradesCapped: !!r.tradesCapped, winRate: r.winRate, avgWin: r.avgWin, avgLoss: r.avgLoss,
    pf: r.profitFactorLabel || 'n/a', maxDD: r.maxDD, fees: r.fees, funding: r.funding, netPnl: r.netPnl, returnPct: r.returnPct, open: r.open,
    gate: r.gate || { pass: false, passed: 0, of: 0, checks: [] },
  })).sort((a, b) => (a.id === 'lead' ? -1 : b.id === 'lead' ? 1 : (b.netPnl ?? -Infinity) - (a.netPnl ?? -Infinity)));
}

// Re-base one halted sandbox book (risk:rebase). Two clicks within 5 s, like the other
// irreversible buttons; the arm state lives in V so the table's periodic re-render keeps it.
async function rebase(r) {
  const a = V.rebaseArm;
  if (!a || a.id !== r.id || Date.now() - a.t >= 5000) { V.rebaseArm = { id: r.id, t: Date.now() }; schedule(); setTimeout(schedule, 5100); return; }
  V.rebaseArm = null;
  let res;
  try { res = await invoke('risk:rebase', { book: r.id }); } catch { schedule(); return; /* invoke() toasts the reason */ }
  if (res && res.ok === false) toast(`${r.label} not re-based: ${res.reason || 'refused by the engine'}`, 'error', 10000);
  else if (res && res.persisted === false) toast(`${r.label} re-based · NOT SAVED. ${res.warning || 'The state could not be written to disk.'}`, 'error', 30000);
  else toast(`${r.label} re-based: drawdown is now measured from ${fmtUsd(res?.to, 2)} (was ${fmtUsd(res?.from, 2)}). The strategy may open positions again.`, 'info', 8000);
  query(true);
}
function statusTd(r) {
  const c = bookStatusCell(r.status);
  const armed = !!V.rebaseArm && V.rebaseArm.id === r.id && Date.now() - V.rebaseArm.t < 5000;
  return h(`td.num.${c.cls}`, { title: c.title }, c.text,
    c.canRebase ? h(`button.vbtn${armed ? '.armed' : ''}`, { type: 'button', style: { marginLeft: '6px' }, title: 'Measure this book\'s drawdown from its current equity so the strategy can open positions again. The lead desk is not affected.', onclick: () => rebase(r) }, armed ? 'Click again: re-base' : 'Re-base') : null);
}

function renderTrack() {
  const E = V.els;
  let box = E.pane.querySelector('.pf-trackbox');
  if (!box) { box = h('section.vp.pf-trackbox', { style: { gridColumn: '1 / -1', gridRow: '2 / 4', overflow: 'auto' } }); E.pane.appendChild(box); }
  const res = V.track, rows = trackRows(res);
  const passing = rows.filter((r) => r.gate.pass);
  mountKids(E.stats,
    h('div.vstat', h('span', 'Go-live gate'), h(`b${passing.length ? '.up' : '.dn'}`, res ? (passing.length ? `${passing.length} PASSING` : 'NOT PASSED') : '—'), h('small', res ? (passing.length ? passing.map((r) => r.label).join(', ') : 'no paper book meets all five checks yet') : V.loading ? 'loading…' : '')),
    h('div.vstat', h('span', 'Books tracked'), h('b', res ? String(rows.length) : '—'), h('small', res ? `as of ${fmtTime(res.asOf)} UTC` : '')));
  if (V.trackErr) return mountKids(box, h('div.verr', `track:record failed: ${V.trackErr}`));
  if (!res) return mountKids(box, h('div.vempty', V.loading ? 'Reading the paper ledgers…' : 'No track record yet.'));
  const g = res.gate || {};
  const money = (v) => (v == null ? '—' : fmtUsd(v, 2, true));
  mountKids(box,
    h('div.ag-sec', 'Paper track record · whole history of each book · simulated money'),
    h('table.vt', h('thead', h('tr', h('th', 'Strategy'), h('th', 'Status'), h('th', 'Days'), h('th', 'Trades'), h('th', 'Win rate'), h('th', 'Avg win'), h('th', 'Avg loss'), h('th', 'Profit factor'), h('th', 'Max drawdown'), h('th', 'Fees'), h('th', 'Funding'), h('th', 'Net P&L'), h('th', 'Return'), h('th', 'Open'), h('th', 'Gate'))),
      h('tbody', rows.map((r) => h('tr', td(r.label, 'sym'), statusTd(r), td(fmtNum(r.days, 1), 'num'), td(`${r.trades}${r.tradesCapped ? '+' : ''}`, 'num'),
        td(r.winRate == null ? '—' : fmtPct(r.winRate, 1, false), 'num'), td(r.avgWin == null ? '—' : fmtUsd(r.avgWin, 2), 'num up'), td(r.avgLoss == null ? '—' : fmtUsd(r.avgLoss, 2), 'num dn'),
        td(r.pf, 'num'), td(r.maxDD == null ? '—' : fmtPct(-Math.abs(r.maxDD), 2), `num ${r.maxDD ? 'dn' : ''}`), td(fmtUsd(r.fees, 2), 'num mut'), td(fmtUsd(r.funding, 2), 'num mut'),
        td(money(r.netPnl), `num ${cls(r.netPnl)}`), td(r.returnPct == null ? '—' : fmtPct(r.returnPct, 2), `num ${cls(r.returnPct)}`), td(String(r.open), 'num dim'),
        td(r.gate.pass ? 'PASS' : `${r.gate.passed}/${r.gate.of}`, `num ${r.gate.pass ? 'up' : 'dn'}`))))),
    rows.some((r) => bookStatusCell(r.status).halted) ? h('div.rs-note', 'HALTED means the book opens no new positions (open ones are still managed and can close). A drawdown halt lasts until the book recovers above the limit or you re-base it; the lead desk trips the kill switch instead.') : null,
    rows.some((r) => r.tradesCapped) ? h('div.rs-note', 'A + after the trade count means the ledger keeps only its most recent trades; older ones are not in these figures.') : null,
    h('div.ag-sec', { style: { marginTop: '14px' } }, 'Go-live gate · all five must hold before live trading can be considered'),
    h('table.vt', h('thead', h('tr', h('th', 'Strategy'), ...((rows[0] && rows[0].gate.checks) || []).map((c) => h('th', `${c.label} (${c.need})`)))),
      h('tbody', rows.map((r) => h('tr', td(r.label, 'sym'), ...r.gate.checks.map((c) => td(`${c.ok ? '✓' : '✗'} ${c.have}`, `num ${c.ok ? 'up' : 'dn'}`)))))),
    h('div.rs-note', `The gate needs ${g.minDays}+ days of paper history, ${g.minTrades}+ closed trades, a profit factor of ${g.minProfitFactor}+, a positive return after costs and a drawdown of ${g.maxDrawdownPct}% or less. Passing it is evidence, not a promise: paper fills are simulated and past results do not predict future ones.`));
}

// Go-live checklist (Live mode). live: env:status().live with { checks, limits } from engine/livegate.js.
export function liveChecklist(live) {
  const checks = Array.isArray(live?.checks) ? live.checks : (live?.blockers || []).map((b, i) => ({ id: `b${i}`, label: String(b), ok: false, detail: '' }));
  return { checks, done: checks.filter((c) => c.ok).length, of: checks.length, limits: live?.limits || null };
}

// Read-only exchange account block (shown in Live mode). a: reply of account:get.
function accountBlock(a, err) {
  const head = h('div.ag-sec', { style: { marginTop: '16px' } }, 'Your Hyperliquid account · read-only · this app cannot place orders or move funds there');
  if (err) return h('div', head, h('div.verr', `account:get failed: ${err}`));
  if (!a) return h('div', head, h('div.vempty', 'Reading the account…'));
  if (!a.configured) return h('div', head, h('div.rs-note', a.error || 'No wallet address saved. Add your public Hyperliquid wallet address (0x…) in SETTINGS (F7) to see real balances and positions here. Only the public address is needed: never enter a private key or seed phrase.'));
  const p = a.perps;
  const kv = p ? h('div.vkv', { style: { maxWidth: '520px' } },
    h('span', 'Wallet'), h('span.mono', a.address),
    h('span', 'Account value'), h('span', p.accountValue == null ? '—' : fmtUsd(p.accountValue, 2)),
    h('span', 'Margin in use'), h('span', p.marginUsed == null ? '—' : fmtUsd(p.marginUsed, 2)),
    h('span', 'Withdrawable'), h('span', p.withdrawable == null ? '—' : fmtUsd(p.withdrawable, 2)),
    h('span', 'Open notional'), h('span', p.notional == null ? '—' : fmtUsd(p.notional, 0))) : null;
  const px = (v) => (v == null ? '—' : fmtNum(v, v >= 100 ? 2 : 4));
  return h('div', head,
    a.error ? h('div.verr', `Hyperliquid could not be read: ${a.error}${a.stale ? ` · showing the last good reading from ${fmtTime(a.asOf)} UTC` : ''}`) : null,
    kv,
    p && p.positions.length ? h('table.vt', { style: { marginTop: '8px' } }, h('thead', h('tr', h('th', 'Asset'), h('th', 'Side'), h('th', 'Size'), h('th', 'Entry'), h('th', 'Notional'), h('th', 'Leverage'), h('th', 'Liquidation'), h('th', 'Unrealized P&L'))),
      h('tbody', p.positions.map((x) => h('tr', td(x.coin, 'sym'), td(x.side.toUpperCase(), `num ${x.side === 'long' ? 'up' : 'dn'}`), td(fmtNum(x.size, 4), 'num'), td(px(x.entry), 'num'), td(x.notional == null ? '—' : fmtUsd(x.notional, 0), 'num'),
        td(x.leverage == null ? '—' : `${fmtNum(x.leverage, 0)}× ${x.leverageType || ''}`, 'num'), td(px(x.liquidation), 'num'), td(x.unrealized == null ? '—' : fmtUsd(x.unrealized, 2, true), `num ${cls(x.unrealized)}`)))))
      : p ? h('div.vempty', 'No open perpetual positions on this account.') : null,
    a.spot && a.spot.length ? h('div.mono.dim', { style: { marginTop: '8px', fontSize: '11px' } }, `spot balances: ${a.spot.slice(0, 12).map((b) => `${fmtNum(b.total, 4)} ${b.coin}`).join(' · ')}${a.spot.length > 12 ? ` · and ${a.spot.length - 12} more` : ''}`) : null,
    a.spotError ? h('div.mono.dim', { style: { marginTop: '8px', fontSize: '11px' } }, `spot balances unavailable: ${a.spotError}`) : null,
    a.asOf && !a.error ? h('div.mono.dim', { style: { marginTop: '8px', fontSize: '11px' } }, `read from Hyperliquid at ${fmtTime(a.asOf)} UTC · real account, not the paper desk`) : null);
}

function renderLive() {
  const E = V.els;
  let box = E.pane.querySelector('.pf-livebox');
  if (!box) { box = h('section.vp.pf-livebox', { style: { gridColumn: '1 / -1', gridRow: '2 / 4', overflow: 'auto' } }); E.pane.appendChild(box); }
  const live = V.live?.live;
  mountKids(E.stats, h('div.vstat', h('span', 'Execution environment'), h('b.dn', 'LIVE TRADING LOCKED'), h('small', V.live ? `active environment: ${String(V.live.env || 'paper').toUpperCase()}` : '')));
  mountKids(box, h('div.pf-live',
    h('h2', 'No live trading in this build'),
    h('p.mut', { style: { margin: '0 0 10px', fontSize: '12.5px' } }, 'There is no live performance to show: no order has ever been sent to an exchange, and this build contains nothing that can send one. Live trading stays locked until every item below is met.'),
    V.liveErr ? h('div.verr', `env:status failed: ${V.liveErr}`) : !V.live ? h('div.vempty', 'Reading environment status…')
      : h('div', h('div.ag-sec', `Go-live checklist · ${liveChecklist(live).done} of ${liveChecklist(live).of} met`),
        h('table.vt', h('tbody', liveChecklist(live).checks.map((c) => h('tr', td(c.ok ? '✓' : '✗', c.ok ? 'up' : 'dn'), h('td.l', c.label), h('td.l.mut', c.detail))))),
        liveChecklist(live).limits ? h('div.rs-note', `When unlocked, live trading is limited to a hard cap of ${liveChecklist(live).limits.capUsd ? fmtUsd(liveChecklist(live).limits.capUsd, 0) : 'the amount you set (not set yet)'} (at most ${fmtUsd(liveChecklist(live).limits.capMaxUsd, 0)} in this stage), ${liveChecklist(live).limits.maxPositions} position at a time, and your approval of ${liveChecklist(live).limits.approval}.`) : null,
        h('div.mono.dim', { style: { marginTop: '10px', fontSize: '11px' } }, `available: ${live?.available ? 'yes' : 'no'} · checked ${fmtTime(V.at)} UTC`)),
    accountBlock(V.acct, V.acctErr)));
}

function drawEquity(canvas, curve, r) {
  const { ctx, w, h: hh } = fit(canvas);
  if (!w || !hh) return;
  ctx.clearRect(0, 0, w, hh);
  ctx.font = MONO; ctx.textBaseline = 'middle';
  if (!curve.length) { ctx.fillStyle = '#5a616d'; ctx.fillText(V.loading ? 'loading…' : 'no equity history for this selection', 8, 14); return; }
  const padR = 74, padT = 10, padB = 18, ddH = Math.round((hh - padT - padB) * 0.26), eqH = hh - padT - padB - ddH - 8;
  const pw = w - padR;
  const pts = curve.length === 1 ? [curve[0], { t: Math.max(curve[0].t + 1, Date.now()), v: curve[0].v }] : curve;
  const t0 = pts[0].t, t1 = pts[pts.length - 1].t;
  let lo = Math.min(...pts.map((p) => p.v)), hi = Math.max(...pts.map((p) => p.v));
  const pad = (hi - lo) * 0.08 || Math.max(1, hi * 0.002); lo -= pad; hi += pad;
  const x = (t) => ((t - t0) / (t1 - t0 || 1)) * pw, y = (v) => padT + ((hi - v) / (hi - lo)) * eqH;
  // grid + axis
  ctx.strokeStyle = '#15181d'; ctx.lineWidth = 1; ctx.fillStyle = '#5a616d'; ctx.textAlign = 'left';
  for (let i = 0; i <= 4; i++) { const v = lo + ((hi - lo) * i) / 4, yy = Math.round(y(v)) + 0.5; ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(pw, yy); ctx.stroke(); ctx.fillText(fmtUsd(v, v >= 1000 && hi - lo >= 20 ? 0 : 2), pw + 6, yy); }
  // equity line
  ctx.beginPath(); pts.forEach((p, i) => (i ? ctx.lineTo(x(p.t), y(p.v)) : ctx.moveTo(x(p.t), y(p.v))));
  ctx.strokeStyle = '#f5a623'; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.lineTo(x(t1), padT + eqH); ctx.lineTo(x(t0), padT + eqH); ctx.closePath(); ctx.fillStyle = 'rgba(245,166,35,.07)'; ctx.fill();
  const last = pts[pts.length - 1];
  ctx.fillStyle = '#f5a623'; ctx.fillRect(pw + 2, y(last.v) - 8, padR - 4, 16); ctx.fillStyle = '#000'; ctx.fillText(fmtUsd(last.v, 2), pw + 5, y(last.v));
  // drawdown (underwater)
  const dd = drawdownSeries(pts), minDD = Math.min(-0.01, ...dd.map((d) => d.dd));
  const top = padT + eqH + 8, yd = (v) => top + (v / minDD) * ddH;
  ctx.fillStyle = '#0d0f12'; ctx.fillRect(0, top, pw, ddH);
  ctx.beginPath(); ctx.moveTo(x(dd[0].t), top); dd.forEach((d) => ctx.lineTo(x(d.t), yd(d.dd))); ctx.lineTo(x(dd[dd.length - 1].t), top); ctx.closePath();
  ctx.fillStyle = 'rgba(234,57,67,.45)'; ctx.fill();
  ctx.fillStyle = '#5a616d'; ctx.fillText('0%', pw + 6, top + 5); ctx.fillText(ddAxisLabel(minDD), pw + 6, top + ddH - 5);
  ctx.fillText('drawdown', 4, top + 8);
  // time labels
  // UI-12: the first label is anchored to the left edge and the last to the right edge, so neither is clipped.
  for (let i = 0; i <= 4; i++) {
    const t = t0 + ((t1 - t0) * i) / 4;
    ctx.textAlign = i === 0 ? 'left' : i === 4 ? 'right' : 'center';
    ctx.fillText(t1 - t0 > 3 * 864e5 ? fmtDate(t).slice(5) : fmtTime(t, t1 - t0 < 3600e3), i === 0 ? 2 : i === 4 ? pw - 2 : x(t), hh - 7);
  }
  if (curve.length === 1 || !(r && r.trades)) { ctx.textAlign = 'left'; ctx.fillStyle = '#8b929e'; ctx.fillText(equityNote(r, curve), 8, padT + 10); }
}
function drawDaily(canvas, daily) {
  const { ctx, w, h: hh } = fit(canvas);
  if (!w || !hh) return;
  ctx.clearRect(0, 0, w, hh);
  ctx.font = MONO; ctx.textBaseline = 'middle';
  if (!daily.length) { ctx.fillStyle = '#5a616d'; ctx.fillText('no completed UTC days in this selection', 8, 14); return; }
  const absMax = Math.max(0, ...daily.map((d) => Math.abs(d.r)));
  const mx = Math.max(0.01, absMax), mid = hh / 2, bw = Math.min(40, w / daily.length);
  ctx.fillStyle = '#2a2f37'; ctx.fillRect(0, Math.round(mid), w, 1);
  daily.forEach((d, i) => { const bh = (Math.abs(d.r) / mx) * (mid - 12); ctx.fillStyle = d.r >= 0 ? '#16c784' : '#ea3943'; ctx.fillRect(i * bw + 1, d.r >= 0 ? mid - bh : mid + 1, Math.max(1, bw - 2), bh); });
  ctx.fillStyle = '#5a616d'; ctx.textAlign = 'left'; ctx.fillText(absMax ? `largest day ${fmtPct(absMax, 2, false)}` : `${daily.length} UTC day(s), all 0.00%`, 4, 8);
  ctx.textAlign = 'right'; ctx.fillText(`${daily[0].d} → ${daily[daily.length - 1].d}`, w - 4, hh - 7);
}

registerView({ id: 'portfolio', title: 'PORTFOLIO', key: 'F5', mount, show, hide });

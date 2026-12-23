// NT · OVERNIGHT NASDAQ: buy the Nasdaq-100 at the US close, sell at the next open. Paper book 'overnight'
// (QQQ prints from Alpaca SIP), live on IBKR micro futures behind the gate and a nightly approval.
// Everything comes from overnight:status / ibkr:status or the 'overnight' push.
import { h, mountKids, bus, state, invoke, registerView, toast, perFrame } from '../ui/core.js';

// =====================================================================================
// Pure helpers (exported for tests)
// =====================================================================================
export const pct = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(d)}%`);
export const usd = (v, d = 0) => (v == null || !Number.isFinite(v) ? '—' : `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`);
/** "3h 12m" / "4m 05s" until t. */
export function until(t, now) {
  if (!Number.isFinite(t)) return '—';
  const s = Math.max(0, Math.round((t - now) / 1000));
  if (s >= 86400) return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}
/** Local (London) and New York clock for a timestamp. */
export function clock(t) {
  if (!Number.isFinite(t)) return '—';
  const d = new Date(t);
  const ny = d.toLocaleTimeString('en-GB', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit' });
  const lo = d.toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  return `${lo} (${ny} NY)`;
}
/**
 * Where "now" sits in the cycle open -> close (flat) -> next open (held): 0..1 for the day part and the
 * night part, so the timeline can draw both. Pure; tested.
 */
export function cycle(next, now, dayOpenMs) {
  if (!next) return null;
  const open = Number.isFinite(dayOpenMs) && dayOpenMs < next.closeMs ? dayOpenMs : next.closeMs - 6.5 * 3600e3;
  const total = next.openMs - open;
  const dayFrac = (next.closeMs - open) / total;
  const nowFrac = Math.min(1, Math.max(0, (now - open) / total));
  return { dayFrac, nowFrac, phase: now < open ? 'pre' : now < next.closeMs ? 'day' : 'night' };
}
// Editable settings; bounds mirror engine/overnight/logic.js clampCfg (the engine clamps again).
export const FIELDS = [
  ['lev', 'Leverage', 'x', 0.25, 2, 0.25],
  ['rateApr', 'US rate (futures carry)', '%/yr', 0, 15, 0.05],
  ['capUsd', 'Live cap (10% gap loss)', '$', 0, 6000, 100],
  ['approvalLeadMin', 'Approval opens before close', 'min', 5, 360, 5],
  ['entryLeadSec', 'Live buy before close', 's', 5, 120, 1],
  ['exitDelaySec', 'Live sell after open', 's', 0, 120, 1],
  ['ibkrPort', 'IBKR gateway port', '', 1024, 65535, 1],
];

// =====================================================================================
// View
// =====================================================================================
const V = { visible: false, dirty: true, els: null, timer: null, ibAt: 0 };
const fmtDay = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', timeZone: 'UTC' });
const td = (text, c = '') => h(`td${c ? '.' + c.split(' ').filter(Boolean).join('.') : ''}`, text);
function panel(title, { cls = '', tools = null } = {}) {
  const meta = h('span.vp-meta'), body = h('div.vp-b');
  return { el: h(`section.vp${cls ? '.' + cls : ''}`, h('header.vp-h', h('span.vp-t', title), meta, tools ? h('span.vp-tools', tools) : null), body), body, meta };
}
const inflight = new Set();
async function act(ch, arg, okMsg) {
  const key = ch + JSON.stringify(arg ?? null);
  if (inflight.has(key)) return null;
  inflight.add(key);
  try {
    const r = await invoke(ch, arg);
    if (r && r.ok === false) toast(r.reason || r.error || 'refused', 'error'); else if (okMsg || (r && r.note)) toast((r && r.note) || okMsg, 'ok');
    const s = await invoke('overnight:status').catch(() => null);
    if (s) { state.overnight = s; V.dirty = true; schedule(); }
    refreshIb(true);
    return r;
  } catch (e) { toast(e.message, 'error'); return null; } finally { inflight.delete(key); }
}
/** IBKR gateway, account and the go-live checklist: every 10 s while visible. */
async function refreshIb(force = false) {
  if (!force && Date.now() - V.ibAt < 10000) return;
  V.ibAt = Date.now();
  try { state.ibkr = await invoke('ibkr:status'); V.dirty = true; schedule(); } catch { /* shown as unknown */ }
}
// Subscribed at module load (CLAUDE.md): the push only marks the view dirty.
bus.on('overnight', (s) => { if (s && typeof s === 'object') state.overnight = s; V.dirty = true; if (V.visible) schedule(); });

function mount(root) {
  const wrap = h('div.vw.ovn');
  root.appendChild(wrap);
  const note = h('span.vw-note.sw-note');
  const btnOn = h('button.vbtn', { type: 'button', onclick: () => act('overnight:config', { enabled: !(state.overnight && state.overnight.cfg.enabled) }) }, 'ON');
  const btnPause = h('button.vbtn', { type: 'button', onclick: () => act('overnight:config', { paused: !(state.overnight && state.overnight.cfg.paused) }) }, 'PAUSE');
  const body = h('div.vw-body');
  mountKids(wrap, h('div.vw-bar', h('span.vw-code', 'NT'), h('span.vw-title', 'Overnight Nasdaq · buy the close, sell the open'), note, h('span.sw-ctl', btnOn, btnPause)), body);
  const pane = h('div.vw-pane.on.ovn-grid');
  body.appendChild(pane);
  const stats = h('section.vp.ovn-stats', h('div.vstats'));
  const tonight = panel('Tonight', { cls: 'ovn-tonight' });
  const rec = panel('Paper record', { cls: 'ovn-rec' });
  const bt = panel('17-year backtest', { cls: 'ovn-bt' });
  const set = panel('Settings', { cls: 'ovn-set' });
  const modeSeg = h('span.vseg', ...[['paper', 'PAPER'], ['live', 'LIVE']].map(([m, l]) => h('button', { type: 'button', 'data-m': m, onclick: () => { const S = state.overnight; if (S && S.cfg.mode !== m) act('overnight:config', { mode: m }, m === 'live' ? 'live mode on: each night needs your approval' : 'paper only'); } }, l)));
  const btnVal = h('button.vbtn', { type: 'button', title: 'With the IBKR gateway logged into your PAPER account: places a resting MNQ buy 15% under the market, finds it, cancels it. Needed once before live.', onclick: async () => {
    btnVal.disabled = true; btnVal.textContent = 'VALIDATING…';
    const r = await invoke('ibkr:validate').catch((e) => ({ ok: false, error: e.message }));
    btnVal.disabled = false; btnVal.textContent = 'VALIDATE ON IBKR PAPER';
    toast(r.ok ? 'IBKR paper validation passed' : `IBKR validation failed: ${r.error}`, r.ok ? 'ok' : 'error');
    V.lastVal = r; refreshIb(true);
  } }, 'VALIDATE ON IBKR PAPER');
  const live = panel('Live · IBKR micro futures', { cls: 'ovn-live', tools: h('span', modeSeg, btnVal) });
  pane.append(stats, tonight.el, live.el, rec.el, bt.el, set.el);
  // Settings built ONCE (re-rendered views would lose focus).
  const inputs = new Map();
  const commit = async (k, el, label) => { const v = k === 'capUsd' && el.value === '' ? null : Number(el.value); await act('overnight:config', { strategy: { [k]: v } }, `${label.toLowerCase()} saved`); delete el.dataset.dirty; };
  const fields = FIELDS.map(([k, label, unit, min, max, step]) => {
    const el = h('input', { type: 'number', min, max, step });
    el.addEventListener('input', () => { el.dataset.dirty = '1'; });
    el.addEventListener('change', () => commit(k, el, label));
    inputs.set(k, el);
    return h('label', h('span', label), el, h('span.dim', unit));
  });
  const venue = h('select', ...['mnq', 'qqq', 'spreadbet', 'xyz100'].map((v) => h('option', { value: v }, v)));
  venue.addEventListener('focus', () => { venue.dataset.dirty = '1'; });
  venue.addEventListener('change', async () => { await act('overnight:config', { strategy: { venue: venue.value } }, 'cost model saved'); delete venue.dataset.dirty; });
  venue.addEventListener('blur', () => { delete venue.dataset.dirty; });
  inputs.set('venue', venue);
  set.body.append(h('div.mm-params', h('label', h('span', 'Paper cost model'), venue, h('span.dim', '')), ...fields),
    h('div.mm-foot.dim', 'Leverage is capped at 2x and live at one MNQ contract, whatever is typed. The cost model only changes the paper book\'s costs; live costs are what IBKR charges. Times are in seconds around the official close (16:00 New York, 13:00 on early-close days) and open (09:30).'));
  V.els = { note, btnOn, btnPause, stats: stats.firstChild, tonight, rec, bt, set, inputs, live, modeSeg, btnVal };
}

const schedule = perFrame(() => { if (V.visible && V.dirty) { V.dirty = false; try { render(); } catch (e) { console.error('[overnight]', e); } } });
function show() {
  V.visible = true; V.dirty = true;
  invoke('overnight:status').then((s) => { state.overnight = s; V.dirty = true; schedule(); }).catch((e) => toast(`overnight desk: ${e.message}`, 'error'));
  schedule();
  clearInterval(V.timer);
  V.timer = setInterval(() => { V.dirty = true; schedule(); refreshIb(); }, 1000);
  refreshIb(true);
}
function hide() { V.visible = false; clearInterval(V.timer); V.timer = null; }

/** Equity curve as an SVG sparkline (no inputs: safe to rebuild every render). */
function spark(curve, start) {
  const pts = (curve || []).filter((p) => Number.isFinite(p.v));
  if (pts.length < 2) return h('div.ovn-spark.dim', 'The curve appears after the first settled night.');
  const W = 600, H = 70, vs = pts.map((p) => p.v), lo = Math.min(...vs, start), hi = Math.max(...vs, start), span = hi - lo || 1;
  const x = (i) => (i / (pts.length - 1)) * W, y = (v) => H - 4 - ((v - lo) / span) * (H - 8);
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join('');
  const up = vs[vs.length - 1] >= start;
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('class', 'ovn-spark');
  const base = document.createElementNS(ns, 'line');
  for (const [k, v] of Object.entries({ x1: 0, x2: W, y1: y(start), y2: y(start), class: 'ovn-base' })) base.setAttribute(k, v);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d); path.setAttribute('class', up ? 'ovn-line up' : 'ovn-line dn');
  svg.append(base, path);
  return svg;
}

function render() {
  const E = V.els, S = state.overnight, IB = state.ibkr || null, now = Date.now();
  if (!S || !S.cfg || !S.paper) { mountKids(E.stats, h('div.vstat', h('span', 'Overnight desk'), h('b', 'loading…'))); return; }
  E.btnOn.textContent = S.cfg.enabled ? 'ON' : 'OFF';
  E.btnOn.classList.toggle('on', !!S.cfg.enabled);
  E.btnPause.textContent = S.cfg.paused ? 'RESUME' : 'PAUSE';
  const P = S.paper, R = P.record || {}, pend = P.pending, nx = S.next, LV = S.live || {};
  mountKids(E.note, h(`b.mm-env.${LV.mode === 'live' ? 'live' : 'paper'}`, LV.mode === 'live' ? 'LIVE · APPROVE EACH NIGHT' : 'PAPER'), S.killed ? h('b.mm-kill', 'KILL SWITCH') : null, S.cfg.paused ? h('b.warn', 'PAUSED') : null,
    h('span.dim', `${S.cfg.strategy.lev}x · cost model ${S.cfg.strategy.venue.toUpperCase()}`),
    S.data && S.data.alpaca ? h(`span.${S.data.error ? 'warn' : 'dim'}`, S.data.error ? `data: ${S.data.error}` : 'prices: Alpaca SIP') : h('span.warn', 'add Alpaca keys (Settings › API keys) for paper fills'));
  // ---- stats
  const cell = (k, v, sub, c = '') => h('div.vstat', h('span', k), h(`b${c ? '.' + c : ''}`, v), h('small', sub || ''));
  const ret = R.returnPct;
  mountKids(E.stats,
    cell('Book equity', usd(P.cash), `paper · started ${usd(P.start)}`),
    cell('Net return', pct(ret), `${usd(R.netPnl)} after costs`, ret == null ? '' : ret >= 0 ? 'up' : 'dn'),
    cell('Nights traded', String(P.nTrades), R.winRate != null ? `${R.winRate.toFixed(0)}% up · PF ${R.profitFactorLabel}` : 'none settled yet'),
    cell('Max drawdown', R.maxDD != null ? `${R.maxDD.toFixed(1)}%` : '—', 'paper book'),
    cell('Go-live record', R.gate ? `${R.gate.passed}/${R.gate.of}` : '—', LV.gate ? `${LV.gate.minTrades} nights over ${LV.gate.minDays}+ days` : '', R.gate && R.gate.pass ? 'up' : ''),
    cell(pend ? 'Holding' : 'Next close', pend ? `until ${until(pend.openMs, now)}` : nx ? until(nx.closeMs, now) : '—', pend ? `out at the ${pend.nextDate} open` : nx ? `${nx.date}${nx.early ? ' · early close' : ''}` : ''));
  // ---- tonight: the cycle timeline and the hold
  const cy = nx ? cycle(pend ? { closeMs: pend.closeMs, openMs: pend.openMs } : nx, now, pend ? null : nx.closeMs - (nx.early ? 3.5 : 6.5) * 3600e3) : null;
  const tl = cy ? h('div.ovn-tl', h('div.ovn-tl-bar',
    h('span.ovn-tl-day', { style: { width: `${(cy.dayFrac * 100).toFixed(2)}%` } }, 'FLAT · day session'),
    h('span.ovn-tl-night', { style: { width: `${((1 - cy.dayFrac) * 100).toFixed(2)}%` } }, `LONG · ${pend ? pend.nights : nx.nights} night${(pend ? pend.nights : nx.nights) > 1 ? 's' : ''}`),
    h(`i.ovn-tl-now${cy.nowFrac < 0.04 ? '.at-start' : cy.nowFrac > 0.96 ? '.at-end' : ''}`, { style: { left: `${(cy.nowFrac * 100).toFixed(2)}%` } })),
  h('div.ovn-tl-lab', h('span', 'open'), h('span', { style: { left: `${(cy.dayFrac * 100).toFixed(2)}%` } }, `close ${clock(pend ? pend.closeMs : nx.closeMs)}`), h('span', `open ${clock(pend ? pend.openMs : nx.openMs)}`))) : h('div.dim', 'No upcoming session found.');
  const rows = [];
  if (pend) {
    rows.push(['Position', `long ${usd(pend.notional)} of Nasdaq-100 (${pend.lev}x, ${S.venues[pend.venue] || pend.venue})`]);
    rows.push(['Entry', pend.entry != null ? `${pend.entry} · ${pend.entrySrc}` : now < pend.closeMs + 20 * 60e3 ? `QQQ print at ${clock(pend.closeMs)}; read in ${until(pend.closeMs + 20 * 60e3, now)} (free full-market data is 15+ min delayed)` : `waiting for the QQQ print at ${clock(pend.closeMs)}: ${(S.data && S.data.error) || 'fetching'}`]);
    rows.push(['Exit', pend.exit != null ? `${pend.exit}` : `first print at ${clock(pend.openMs)}; settled 20 min later`]);
  } else if (nx) {
    rows.push(['Plan', S.cfg.enabled && !S.cfg.paused ? `buy at the ${nx.date} close${nx.early ? ' (early close, 13:00 NY)' : ''}, sell at the ${nx.nextDate} open` : 'desk is off or paused: no trade tonight']);
    rows.push(['Size', `${usd(P.cash * S.cfg.strategy.lev)} notional on paper (${S.cfg.strategy.lev}x of ${usd(P.cash)})`]);
    rows.push(['Hold', `${nx.nights} night${nx.nights > 1 ? 's' : ''} · ${((nx.openMs - nx.closeMs) / 3600e3).toFixed(1)} h`]);
  }
  const last = P.trades[0];
  if (last) rows.push(['Last night', h('span', `${last.date} → ${last.exitDate}: `, h(`b.${last.pnl >= 0 ? 'up' : 'dn'}`, `${pct(last.retPct)} · ${usd(last.pnl, 2)}`), h('span.dim', ` after ${usd(last.fees + last.funding, 2)} costs`))]);
  const up = (S.upcoming || []).slice(pend ? 0 : 1, pend ? 4 : 5);
  if (up.length) rows.push(['Coming up', h('span.ovn-up', ...up.map((u) => h(`span${u.nights > 1 || u.early ? '.amb' : ''}`, `${fmtDay(u.date)}→${fmtDay(u.nextDate)}${u.nights > 1 ? ` ${u.nights}n` : ''}${u.early ? ' early' : ''}`)))]);
  mountKids(E.tonight.body, tl, h('table.vt.ovn-kv', h('tbody', ...rows.map(([k, v]) => h('tr', td(k, 'l dim'), td(v, 'l wrap'))))),
    P.log.length ? h('div', h('div.nt-sub', 'Desk log'), ...P.log.slice(0, 6).map((l) => h('div.mm-ev', h('span.dim.mono', new Date(l.t).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })), ' ', h('span', l.msg)))) : null);
  E.tonight.meta.textContent = nx ? (pend ? 'holding overnight' : `closes in ${until(nx.closeMs, now)}`) : '';
  // ---- paper record
  E.rec.meta.textContent = `${P.nTrades} nights · fills: QQQ last trade before the close, first trade after the open (Alpaca SIP)`;
  mountKids(E.rec.body, spark(P.curve, P.start),
    P.trades.length ? h('table.vt', h('thead', h('tr', h('th.l', 'Night'), h('th', 'Close'), h('th', 'Open'), h('th', 'Move'), h('th', 'Notional'), h('th', 'Costs'), h('th', 'P&L'))),
      h('tbody', ...P.trades.slice(0, 40).map((t) => h('tr', { title: `${t.entrySrc}\n${t.exitSrc}` }, td(`${t.date} → ${t.exitDate.slice(5)}`, 'l mono'), td(String(t.entry)), td(String(t.exit)), td(pct(t.retPct), t.retPct >= 0 ? 'up' : 'dn'), td(usd(t.notional)), td(usd(t.fees + t.funding, 2), 'dim'), td(usd(t.pnl, 2), t.pnl >= 0 ? 'up' : 'dn')))))
      : h('div.mm-empty.dim', 'No settled nights yet. The first hold is committed at the next close and settled 20 minutes after the following open.'));
  // ---- backtest
  const B = S.research;
  if (B) {
    E.bt.meta.textContent = `${B.window.from} → ${B.window.to} · ${B.window.holds.toLocaleString('en-US')} nights · QQQ adjusted`;
    const vrow = (k, label) => { const v = B.venues[k]; return h('tr', td(label, 'l'), td(`${v.costBp.toFixed(2)} bp`, 'dim'), td(pct(v.x1.cagr, 1), v.x1.cagr > 0 ? 'up' : 'dn'), td(v.x1.sharpe.toFixed(2)), td(`${v.x1.maxDD.toFixed(0)}%`, 'dn'), td(v.x2 ? pct(v.x2.cagr, 1) : '—'), td(v.x2 ? `${v.x2.maxDD.toFixed(0)}%` : '—', 'dn')); };
    mountKids(E.bt.body,
      h('div.ovn-bt-head', h('div', h('b.up', pct(B.gross.cagr, 1)), h('small', 'a year before costs')), h('div', h('b', B.gross.sharpe.toFixed(2)), h('small', 'Sharpe (buy & hold 0.90)')), h('div', h('b', `${B.gross.winRate}%`), h('small', 'nights up')), h('div', h('b', `${B.breakEvenBp.toFixed(1)} bp`), h('small', 'edge per night = break-even cost'))),
      h('table.vt', h('thead', h('tr', h('th.l', 'Venue (net of costs)'), h('th', 'Cost/night'), h('th', 'CAGR 1x'), h('th', 'Sharpe'), h('th', 'Max DD'), h('th', 'CAGR 2x'), h('th', 'DD 2x'))),
        h('tbody', vrow('mnq', 'MNQ futures (IBKR) · live venue'), vrow('qqq', 'QQQ, US broker (not UK retail)'), vrow('spreadbet', 'IG spread bet'), vrow('xyz100', 'Hyperliquid XYZ100'))),
      h('div.mm-foot.dim', `Daytime only (open → close) made ${pct(B.daytime.cagr, 1)} a year; buy & hold ${pct(B.buyHold.cagr, 1)} with a ${B.buyHold.maxDD}% drawdown. Worst night ${B.worstNights[0][0]}: ${B.worstNights[0][1]}%. ${B.caveats.join(' ')}`));
  }
  // ---- live
  const rd = IB && IB.readiness;
  E.modeSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.m === (LV.mode || 'paper')));
  E.live.meta.textContent = !LV.allowed ? 'not available on the headless server' : rd ? (rd.available ? `UNLOCKED${rd.paperAccount ? ' (IBKR paper account)' : ''}: each night still needs your approval` : `locked · ${rd.checks.filter((c) => c.ok).length}/${rd.checks.length} checks`) : 'checking the IBKR gateway…';
  const pr = LV.proposal;
  const acct = IB && IB.account;
  mountKids(E.live.body,
    pr ? h('div.mm-pr.nt-prop',
      h('div', h('b.up', `${pr.paperAccount ? 'IBKR PAPER' : 'LIVE'} · BUY ${pr.qty} MNQ at the close`), h('span.mono', ` ${usd(pr.notional)} (${pr.lev}x) · 10% gap −${usd(pr.stress)} · margin ${usd(pr.margin)}`),
        h('div.dim.mm-evr', pr.approved ? `approved: buy goes in at ${clock(pr.deadline)}, sell at the ${pr.nextDate} open` : `approve before ${clock(pr.deadline)} (${until(pr.deadline, now)} left) · account ${pr.account} · contract ${pr.expiry}`)),
      pr.approved ? null : h('div.mm-pra', h('button.vbtn.good', { type: 'button', onclick: () => act('overnight:approve', { id: pr.id, approve: true }) }, 'APPROVE'), h('button.vbtn', { type: 'button', onclick: () => act('overnight:approve', { id: pr.id, approve: false }, 'skipped tonight') }, 'SKIP'))) : null,
    LV.pos ? h('div.mm-warn', `Holding ${LV.pos.qty} MNQ from the ${LV.pos.date} close (${LV.pos.entryStatus}) · sells automatically at ${clock(LV.pos.openMs)} · keep the IBKR gateway logged in`) : null,
    LV.error && (LV.mode === 'live' || LV.pos) && LV.error !== (IB && IB.error) ? h('div.mm-warn', `IBKR: ${LV.error}`) : null,
    LV.note && LV.mode === 'live' ? h('div.dim.nt-keys', LV.note) : null,
    h('div.nt-checks', ...(rd ? rd.checks : []).map((c) => h('div.nt-check', h(`b.${c.ok ? 'up' : 'dn'}`, c.ok ? '✓' : '✗'), ' ', h('span', c.label), h('div.dim', c.detail)))),
    h('div.nt-keys.dim', IB ? (IB.reachable && acct ? `Gateway port ${IB.port} · ${acct.paper ? 'PAPER' : 'LIVE'} account ${acct.id} · net liquidation ${usd(acct.netLiq)} ${acct.currency} · ${acct.positions.length} position(s)` : `Gateway port ${IB.port}: ${IB.error || 'not reachable'}`) + (IB && IB.validation ? ` · validated ${new Date(IB.validation.at).toLocaleDateString('en-GB')} on ${IB.validation.account}` : '') : 'checking…'),
    V.lastVal && !V.lastVal.ok ? h('div.mm-warn', `Validation failed at "${(V.lastVal.steps || []).filter((x) => !x.ok).map((x) => x.name)[0] || 'start'}": ${V.lastVal.error}`) : null,
    (LV.trades || []).length ? h('div', h('div.nt-sub', 'IBKR orders'), ...LV.trades.slice(0, 8).map((t) => h('div.mm-ev', h('span.dim.mono', new Date(t.t).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })), ' ', h(`b.${t.side === 'BUY' ? 'up' : 'dn'}`, `${t.side} ${t.qty} MNQ`), h('span.dim', ` ${t.status} · ${t.paperAccount ? 'paper' : 'LIVE'} ${t.account || ''}`)))) : null,
    h('div.mm-foot.dim', `How live works: run IBKR's Client Portal Gateway on this computer and log in at https://localhost:${S.cfg.strategy.ibkrPort}. Validate once on your IBKR paper account. ${LV.gate ? `Real money unlocks after ${LV.gate.minTrades} paper nights over ${LV.gate.minDays}+ days, net positive, drawdown ≤ ${LV.gate.maxDrawdownPct}%` : ''}, with your cap (≤ ${usd(LV.capMaxUsd)} on a 10% gap: one contract) and an account big enough for one contract at ${S.cfg.strategy.lev}x. Each night you approve the buy; the sell at the open is automatic. Not investment advice.`));
  // ---- settings (values only; never rebuilt)
  for (const [k, el] of E.inputs) {
    if (el === document.activeElement || el.dataset.dirty) continue;
    const v = S.cfg.strategy[k];
    el.value = v == null ? '' : String(v);
  }
}

registerView({ id: 'overnight', title: 'NT · OVERNIGHT NASDAQ', key: '', mount, show, hide });

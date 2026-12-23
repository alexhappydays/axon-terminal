// TREND: daily trend following on Hyperliquid perps, majors and memecoin sleeves (paper).
// Everything comes from trend:status or the 'trend' push.
import { h, mountKids, bus, state, invoke, registerView, toast, perFrame } from '../ui/core.js';

// =====================================================================================
// Pure helpers (exported for tests)
// =====================================================================================
export const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(d)}%`);
export const usd = (v, d = 0) => (v == null || !Number.isFinite(v) ? '—' : `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`);
export function until(t, now) {
  if (!Number.isFinite(t)) return '—';
  const s = Math.max(0, Math.round((t - now) / 1000));
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}
/** Net return of a sleeve in % from start and equity (null-safe). */
export const sleeveRet = (sl) => (sl && sl.equity != null && sl.start > 0 ? (sl.equity / sl.start - 1) * 100 : null);
export const SETTINGS = [
  ['volTarget', 'Vol target (0.6 = 60%/yr)', '', 0.1, 1.5, 0.05],
  ['maxGross', 'Max gross exposure', 'x', 0.25, 3, 0.25],
  ['minTradeFrac', 'Skip changes under', 'of target', 0, 0.5, 0.05],
];
const VOTES = ['sma20', 'sma50', 'sma100', 'mom30', 'mom90'];
const SLEEVE_IDS = ['majors', 'memes'];

// =====================================================================================
// View
// =====================================================================================
const V = { visible: false, dirty: true, els: null, timer: null };
const td = (text, c = '') => h(`td${c ? '.' + c.split(' ').filter(Boolean).join('.') : ''}`, text);
function panel(title, cls) {
  const meta = h('span.vp-meta'), body = h('div.vp-b');
  return { el: h(`section.vp.${cls}`, h('header.vp-h', h('span.vp-t', title), meta), body), body, meta };
}
const inflight = new Set();
async function act(arg, okMsg) {
  const key = JSON.stringify(arg);
  if (inflight.has(key)) return;
  inflight.add(key);
  try {
    const r = await invoke('trend:config', arg);
    if (r && r.ok === false) toast(r.reason || 'refused', 'error'); else toast(okMsg, 'ok');
    const s = await invoke('trend:status').catch(() => null);
    if (s) { state.trend = s; V.dirty = true; schedule(); }
  } catch (e) { toast(e.message, 'error'); } finally { inflight.delete(key); }
}
bus.on('trend', (s) => { if (s && typeof s === 'object') state.trend = s; V.dirty = true; if (V.visible) schedule(); });

function mount(root) {
  const wrap = h('div.vw.tr');
  root.appendChild(wrap);
  const note = h('span.vw-note.sw-note');
  const body = h('div.vw-body');
  mountKids(wrap, h('div.vw-bar', h('span.vw-code', 'TREND'), h('span.vw-title', 'Crypto trend following · Hyperliquid perps · paper'), note), body);
  const pane = h('div.vw-pane.on.tr-grid');
  body.appendChild(pane);
  const stats = h('section.vp.tr-stats', h('div.vstats'));
  const sleeves = Object.fromEntries(SLEEVE_IDS.map((id) => [id, panel(id === 'majors' ? 'Majors · BTC ETH SOL' : 'Memecoins · Hyperliquid meme perps', `tr-${id}`)]));
  const res = panel('Evidence', 'tr-res');
  const set = panel('Settings', 'tr-set');
  const log = panel('Rebalances', 'tr-log');
  pane.append(stats, sleeves.majors.el, sleeves.memes.el, res.el, set.el, log.el);
  // Settings: built ONCE (re-rendered views would lose focus).
  const inputs = new Map();
  const blocks = SLEEVE_IDS.map((id) => {
    const on = h('input', { type: 'checkbox' }), ls = h('input', { type: 'checkbox' });
    on.addEventListener('change', () => act({ [id]: { enabled: on.checked } }, `${id} ${on.checked ? 'on' : 'off'}`));
    ls.addEventListener('change', () => act({ [id]: { longShort: ls.checked } }, ls.checked ? `${id}: long and short` : `${id}: long only`));
    inputs.set(`${id}.enabled`, on); inputs.set(`${id}.longShort`, ls);
    const fields = SETTINGS.map(([k, label, unit, min, max, step]) => {
      const el = h('input', { type: 'number', min, max, step });
      el.addEventListener('input', () => { el.dataset.dirty = '1'; });
      el.addEventListener('change', async () => { await act({ [id]: { [k]: Number(el.value) } }, `${id}: ${label.toLowerCase()} saved`); delete el.dataset.dirty; });
      inputs.set(`${id}.${k}`, el);
      return h('label', h('span', label), el, h('span.dim', unit));
    });
    return h('div.tr-setblock', h('div.nt-sub', id === 'majors' ? 'Majors' : 'Memecoins'), h('div.mm-params', h('label', h('span', 'Trading'), on, h('span.dim', 'on')), h('label', h('span', 'Short when trend is down'), ls, h('span.dim', '')), ...fields));
  });
  set.body.append(...blocks, h('div.mm-foot.dim', 'Gross exposure is capped at 3x whatever is typed. Defaults are the tested settings: majors long/short at 2x gross, memecoins long/short at 1x gross (weaker evidence), 60% volatility target.'));
  V.els = { note, stats: stats.firstChild, sleeves, res, set, log, inputs };
}

const schedule = perFrame(() => { if (V.visible && V.dirty) { V.dirty = false; try { render(); } catch (e) { console.error('[trend]', e); } } });
function show() {
  V.visible = true; V.dirty = true;
  invoke('trend:status').then((s) => { state.trend = s; V.dirty = true; schedule(); }).catch((e) => toast(`trend desk: ${e.message}`, 'error'));
  clearInterval(V.timer);
  V.timer = setInterval(() => { V.dirty = true; schedule(); }, 1000);
  schedule();
}
function hide() { V.visible = false; clearInterval(V.timer); V.timer = null; }

function spark(curve, start) {
  const pts = (curve || []).filter((p) => Number.isFinite(p.v));
  if (pts.length < 2) return h('div.ovn-spark.dim', 'The curve fills in hourly.');
  const W = 600, H = 56, vs = pts.map((p) => p.v), lo = Math.min(...vs, start), hi = Math.max(...vs, start), span = hi - lo || 1;
  const x = (i) => (i / (pts.length - 1)) * W, y = (v) => H - 4 - ((v - lo) / span) * (H - 8);
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('preserveAspectRatio', 'none'); svg.setAttribute('class', 'ovn-spark');
  const base = document.createElementNS(ns, 'line');
  for (const [k, v] of Object.entries({ x1: 0, x2: W, y1: y(start), y2: y(start), class: 'ovn-base' })) base.setAttribute(k, v);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', pts.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(p.v).toFixed(1)}`).join(''));
  path.setAttribute('class', vs[vs.length - 1] >= start ? 'ovn-line up' : 'ovn-line dn');
  svg.append(base, path);
  return svg;
}
/** Signal score -1..1 as a centred bar. */
function scoreBar(score) {
  const w = Math.min(50, Math.abs(score) * 50);
  return h('span.tr-score', h(`i.${score >= 0 ? 'up' : 'dn'}`, { style: { left: score >= 0 ? '50%' : `${50 - w}%`, width: `${w}%` } }));
}

function render() {
  const E = V.els, S = state.trend, now = Date.now();
  if (!S || !S.sleeves) { mountKids(E.stats, h('div.vstat', h('span', 'Trend desk'), h('b', 'loading…'))); return; }
  const M = S.sleeves.majors, Me = S.sleeves.memes;
  mountKids(E.note, h('b.mm-env.paper', 'PAPER'), S.killed ? h('b.mm-kill', 'KILL SWITCH') : null, h('span.dim', 'rebalances daily 00:05 UTC on closed daily candles · Hyperliquid mids, fees and live funding'));
  const cell = (k, v, sub, c = '') => h('div.vstat', h('span', k), h(`b${c ? '.' + c : ''}`, v), h('small', sub || ''));
  const cls = (r) => (r == null ? '' : r >= 0 ? 'up' : 'dn');
  const rM = sleeveRet(M), rMe = sleeveRet(Me);
  mountKids(E.stats,
    cell('Majors equity', usd(M.equity), M.equity == null ? 'waiting for live Hyperliquid prices' : `${pct(rM)} since start · ${M.positions.length} position${M.positions.length === 1 ? '' : 's'}`, cls(rM)),
    cell('Memecoins equity', usd(Me.equity), Me.equity == null ? 'waiting for live Hyperliquid prices' : `${pct(rMe)} since start · ${Me.positions.length} position${Me.positions.length === 1 ? '' : 's'}`, cls(rMe)),
    cell('Costs paid', usd((M.feesPaid || 0) + (Me.feesPaid || 0) + (M.fundingPaid || 0) + (Me.fundingPaid || 0), 2), `fees ${usd((M.feesPaid || 0) + (Me.feesPaid || 0), 2)} · funding ${usd((M.fundingPaid || 0) + (Me.fundingPaid || 0), 2)}`),
    cell('Next rebalance', until(M.nextRebalMs, now), M.lastRebal ? `last ${M.lastRebal}` : 'first one at the next start'),
    cell('Majors, out-of-sample', pct(S.recorded.majors.outOfSample.cagr), `a year 2022-2026 · buy & hold ${pct(S.recorded.majors.buyHold.outOfSample.cagr)}`, 'up'));
  // ---- sleeves
  for (const id of SLEEVE_IDS) {
    const sl = S.sleeves[id], P = E.sleeves[id];
    const sig = sl.signals && sl.signals.sigs ? sl.signals.sigs : {};
    const pos = Object.fromEntries(sl.positions.map((p) => [p.coin, p]));
    P.meta.textContent = `${sl.cfg.enabled ? '' : 'OFF · '}${sl.cfg.longShort ? 'long/short' : 'long only'} · vol target ${Math.round(sl.cfg.volTarget * 100)}% · gross ≤ ${sl.cfg.maxGross}x${sl.signals ? ` · now ${Math.round(sl.signals.gross * 100)}%` : ''}`;
    const rows = sl.coins.map((c) => {
      const s = sig[c], p = pos[c];
      return h('tr', td(c, 'l mono'),
        td(s ? scoreBar(s.score) : h('span.dim', sl.signals && sl.signals.missing.some((m) => m.startsWith(`${c} `)) ? 'too new' : '—')),
        td(s ? h('span.tr-votes', ...VOTES.map((k) => h(`i.${s.votes[k] > 0 ? 'up' : s.votes[k] < 0 ? 'dn' : 'flat'}`, { title: k }))) : ''),
        td(s ? `${Math.round(s.vol * 100)}%` : '—', 'dim'),
        td(s ? pct(s.weight * 100, 0) : '—', s && s.weight ? (s.weight > 0 ? 'up' : 'dn') : 'dim'),
        td(p ? usd(p.notional) : '—'), td(p ? usd(p.upnl, 2) : '—', p ? cls(p.upnl) : 'dim'));
    });
    mountKids(P.body, spark(sl.curve, sl.start),
      h('table.vt', h('thead', h('tr', h('th.l', 'Coin'), h('th', 'Trend'), h('th', '20 50 100 · 30 90'), h('th', 'Vol'), h('th', 'Target'), h('th', 'Position'), h('th', 'Unrealised'))), h('tbody', ...rows)),
      sl.signals ? null : h('div.mm-empty.dim', `Signals appear after the first rebalance (${sl.lastRebal ? 'today\'s is done' : 'runs within a minute of start'}).`));
  }
  // ---- evidence
  const R = S.recorded, live = (S.research && S.research.sleeves) || {};
  const row = (label, s, extra = '') => h('tr', td(label, 'l'), td(s ? pct(s.cagr, 1) : '—', s && s.cagr != null ? cls(s.cagr) : ''), td(s && s.sharpe != null ? s.sharpe.toFixed(2) : '—'), td(s ? `${Math.round(s.maxDD)}%` : '—', 'dn'), td(extra, 'dim l'));
  const hl = (id) => { const x = live[id]; return x && x.stats ? { cagr: x.stats.cagr * 100, sharpe: x.stats.sharpe, maxDD: x.stats.maxDD * 100 } : null; };
  const hlHold = (id) => { const x = live[id]; return x && x.holdStats ? { cagr: x.holdStats.cagr * 100, sharpe: x.holdStats.sharpe, maxDD: x.holdStats.maxDD * 100 } : null; };
  const since = (id) => { const c = live[id] && live[id].coins ? Object.values(live[id].coins) : []; return c.length ? `HL history from ${c.map((x) => x.from).sort()[0]}` : (S.research && S.research.error) || 'running…'; };
  E.res.meta.textContent = `recorded ${R.ranAt} · Hyperliquid re-test ${S.research && S.research.at ? new Date(S.research.at).toLocaleDateString('en-GB') : 'pending'}`;
  mountKids(E.res.body,
    h('table.vt', h('thead', h('tr', h('th.l', 'Test (net of fees and funding)'), h('th', 'CAGR'), h('th', 'Sharpe'), h('th', 'Max DD'), h('th.l', ''))),
      h('tbody',
        row('Majors 2014-2021 (rules fixed here)', R.majors.inSample, 'in-sample'),
        row('Majors 2022-2026', R.majors.outOfSample, 'out-of-sample'),
        row('Buy & hold BTC/ETH/SOL 2022-2026', R.majors.buyHold.outOfSample, 'benchmark'),
        row('Majors on Hyperliquid history', hl('majors'), since('majors')),
        row('Memecoins long/short, Jul 2025-Dec 2026', R.memes && R.memes.longShort.after, 'out-of-sample (2x)'),
        row('Memecoins long-only, same period', R.memes && R.memes.longOnly.after, 'rejected'),
        row('Memecoins on Hyperliquid history', hl('memes'), since('memes')),
        row('Buy & hold the same memecoins', hlHold('memes'), 'benchmark'))),
    h('div.mm-foot.dim', `Your memecoin scalper (MEME desk) paper record: ${R.memecoinScalperRecord.trades} trades, average ${R.memecoinScalperRecord.avgPct}% each, ${R.memecoinScalperRecord.totalLosses} total losses. Cost stress on the majors: ${R.majors.stress.map(([k, c, d]) => `${k}: ${pct(c, 1)}/yr, ${d}% DD`).join('; ')}. ${R.caveats.join(' ')}`));
  // ---- log
  const trades = [...M.trades.map((t) => ({ ...t, sl: 'majors' })), ...Me.trades.map((t) => ({ ...t, sl: 'memes' }))].sort((a, b) => b.t - a.t).slice(0, 14);
  E.log.meta.textContent = `${M.trades.length + Me.trades.length} paper trades`;
  mountKids(E.log.body,
    ...S.log.slice(0, 6).map((l) => h('div.mm-ev', h('span.dim.mono', new Date(l.t).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })), ' ', h('span', l.msg))),
    trades.length ? h('table.vt', h('tbody', ...trades.map((t) => h('tr', td(new Date(t.t).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' }), 'l dim mono'), td(t.sl, 'dim'), td(`${t.side} ${t.coin}`, t.side === 'BUY' ? 'up' : 'dn'), td(usd(Math.abs(t.notional))), td(`@ ${t.px}`, 'dim'), td(t.closing ? usd(t.pnl, 2) : '', t.closing ? cls(t.pnl) : ''))))) : null);
  // ---- settings values (never rebuilt)
  for (const [k, el] of E.inputs) {
    if (el === document.activeElement || el.dataset.dirty) continue;
    const [id, f] = k.split('.');
    const v = S.sleeves[id].cfg[f];
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v == null ? '' : String(v);
  }
}

registerView({ id: 'trend', title: 'TREND · CRYPTO TREND DESK', key: '', mount, show, hide });

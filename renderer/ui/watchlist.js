// Watchlist: virtualized, sortable, filterable, searchable list over the symbol registry, with
// pins and named custom lists (persisted via ui:set 'watchlists'). Every figure is computed from
// engine data: prices from mids, 24h change against Hyperliquid prevDayPx, volume/funding/premium
// from asset contexts, market cap from CoinGecko, momentum from the live mid stream observed in
// this session, sparklines from real 1h candles, AI bias from agent signals.
import { h, setText, state, bus, select, logo, fmtPx, fmtPct, fmtBig, fmtAge, fmtTime, uiGet, uiSet, toast, perFrame } from './core.js';
import { VirtualTable, panel, contextMenu, nowMs, registerState, ctxStale, midStale, CTX_STALE_MS } from './layout.js';

// ------------------------------------------------------------------ pure helpers (tested)
// Mid-price history sampled from the live stream (at most one sample per `stepMs` per asset),
// used for short-term momentum. Only real observed prices are stored.
export class MidHistory {
  constructor({ stepMs = 5000, keepMs = 20 * 60000 } = {}) { this.step = stepMs; this.keep = keepMs; this.m = new Map(); this.since = 0; }
  push(asset, t, p) {
    if (!(p > 0) || !t) return;
    if (!this.since) this.since = t;
    let a = this.m.get(asset);
    if (!a) { a = []; this.m.set(asset, a); }
    const last = a[a.length - 1];
    if (last && t - last[0] < this.step) { if (t >= last[0]) { last[1] = p; } return; }
    a.push([t, p]);
    while (a.length && a[0][0] < t - this.keep) a.shift();
  }
  // % change over windowMs ending now. Both ends must be real observations close to where they
  // belong: the latest sample within 3 steps of now (otherwise the stream has stopped and the
  // value would be frozen), and the base sample within 2 steps of now - windowMs (otherwise a
  // feed gap would pass a longer move off as the window's). Null with the reason otherwise.
  change(asset, windowMs, now) {
    const a = this.m.get(asset);
    if (!a || a.length < 2) return { pct: null, coverMs: a?.length ? Math.max(0, now - a[0][0]) : 0, reason: 'collecting' };
    const last = a[a.length - 1];
    const lag = now - last[0];
    if (lag > 3 * this.step) return { pct: null, coverMs: last[0] - a[0][0], reason: 'stale', lagMs: lag };
    const target = last[0] - windowMs;
    if (a[0][0] > target + this.step) return { pct: null, coverMs: last[0] - a[0][0], reason: 'collecting' };
    let base = null;
    for (const s of a) { if (s[0] <= target + this.step) base = s; else break; }
    if (!base || Math.abs(target - base[0]) > 2 * this.step) {
      // The nearest sample to the window start is too far from it: there was a gap in the stream.
      const gap = base ? Math.abs(target - base[0]) : null;
      return { pct: null, coverMs: last[0] - a[0][0], reason: 'gap', gapMs: gap };
    }
    return { pct: (last[1] / base[1] - 1) * 100, coverMs: last[0] - a[0][0], reason: null, spanMs: last[0] - base[0] };
  }
}

// Latest directional signal per asset across all agents (registry AgentView.signals).
export function latestSignals(agents) {
  const out = {};
  for (const a of agents || []) {
    for (const [i, s] of (a.signals || []).entries()) {
      if (!s || !s.asset) continue;
      const t = s.t ?? null;
      const prev = out[s.asset];
      // Signals without timestamps rank by position (registry keeps newest last).
      const rank = t ?? i;
      if (!prev || rank >= prev._rank) out[s.asset] = { dir: s.dir, confidence: s.confidence, horizon: s.horizon, summary: s.summary, t, agentId: a.id, agentName: a.name, _rank: rank };
    }
  }
  return out;
}

// Cross-sectional median and MAD of 24h change (robust outlier detection).
export function crossStats(values) {
  const v = values.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (v.length < 8) return null;
  const med = v[Math.floor(v.length / 2)];
  const dev = v.map((x) => Math.abs(x - med)).sort((a, b) => a - b);
  return { med, mad: dev[Math.floor(dev.length / 2)] || 1e-9, n: v.length };
}

export const FLAG_RULES = {
  F: 'Funding |APR| >= 50% (Hyperliquid current-hour estimate)',
  B: 'Perp premium to oracle |premium| >= 0.30%',
  M: 'Momentum burst: |5m change| >= 1.5% (live mids)',
  Z: '24h move is a robust outlier: |chg - median| > 4 x MAD across the universe',
  A: 'Anomaly, whale or risk intelligence on this asset in the last 60 minutes',
};
// Unusual-activity flags for a row; each comes with the measured value that triggered it.
// Flags computed from stale inputs are not raised (cStale: asset context too old, pStale: live mid too old).
export function unusualFlags(row, cs, intelHits = 0) {
  const f = [];
  if (row.cStale) row = { ...row, fundingApr: null, premium: null, chg: null };
  if (row.pStale) row = { ...row, chg: null };
  if (Number.isFinite(row.fundingApr) && Math.abs(row.fundingApr) >= 50) f.push(['F', `Funding ${fmtPct(row.fundingApr, 1)} APR`]);
  if (Number.isFinite(row.premium) && Math.abs(row.premium) >= 0.003) f.push(['B', `Premium ${fmtPct(row.premium * 100, 2)} vs oracle`]);
  if (Number.isFinite(row.mom) && Math.abs(row.mom) >= 1.5) f.push(['M', `5m change ${fmtPct(row.mom, 2)}`]);
  if (cs && Number.isFinite(row.chg) && Math.abs(row.chg - cs.med) > 4 * 1.4826 * cs.mad) f.push(['Z', `24h ${fmtPct(row.chg, 1)} vs median ${fmtPct(cs.med, 1)}`]);
  if (intelHits > 0) f.push(['A', `${intelHits} intelligence item${intelHits > 1 ? 's' : ''} in the last hour`]);
  return f;
}

// Filter by list and search text. Pure; tested.
export function filterRows(rows, { list = 'ALL', lists = {}, pins = [], q = '' } = {}) {
  let out = rows;
  if (list === 'PINNED') { const s = new Set(pins); out = out.filter((r) => s.has(r.asset)); }
  else if (list !== 'ALL') { const s = new Set(lists[list] || []); out = out.filter((r) => s.has(r.asset)); }
  const qq = String(q || '').trim().toUpperCase();
  if (qq) out = out.filter((r) => r.asset.toUpperCase().includes(qq) || String(r.cgId || '').toUpperCase().includes(qq));
  return out;
}

// ------------------------------------------------------------------ module state
const hist = new MidHistory();
let cfg = { pins: ['BTC', 'ETH', 'SOL'], lists: {}, active: 'ALL', sort: { key: 'vol', dir: -1 } };
let q = '';
let table = null, countEl = null, listSel = null, searchEl = null;
const spark = new Map(); // asset -> { closes, t, err, loading }
const sparkQueue = [];
let sparkBusy = false;
let rowsByAsset = new Map();

function save() { uiSet('watchlists', cfg); }

function rowKeyFor(u) {
  if (u.hl) return `hl:${u.hl.coin || u.asset}`;
  const v = Object.entries(u.venues || {})[0];
  return v ? `${v[0]}:${v[1]}` : `hl:${u.asset}`;
}

function buildRows() {
  const uni = state.universe || [];
  const px = state.px || {}, ctx = state.ctx || {};
  const sig = latestSignals(state.agents);
  const now = nowMs();
  const intelCut = now - 3600e3;
  const intelBy = new Map();
  for (const it of state.intelList || []) {
    if (it.t < intelCut || !['anomaly', 'whale', 'risk', 'liquidation'].includes(it.kind)) continue;
    for (const a of it.assets || []) intelBy.set(a, (intelBy.get(a) || 0) + 1);
  }
  const base = (uni.length ? uni : Object.keys(ctx).map((coin) => ({ asset: coin, hl: { coin } }))).map((u) => {
    const coin = u.hl?.coin || u.asset;
    const c = ctx[coin] || null;
    const m = px[u.asset] || null;
    const p = m?.p ?? null;
    const chg = p != null && c?.prevDayPx ? (p / c.prevDayPx - 1) * 100 : null;
    const mom = hist.change(u.asset, 5 * 60000, now);
    return {
      asset: u.asset, key: rowKeyFor(u), cgId: u.cg?.id, p, pt: m?.t || null, psrc: m?.src || null, chg,
      vol: Number.isFinite(c?.volUsd) ? c.volUsd : null, mcap: Number.isFinite(u.cg?.mcapUsd) ? u.cg.mcapUsd : null, rank: u.cg?.rank ?? null,
      fundingApr: Number.isFinite(c?.fundingApr) ? c.fundingApr : null, premium: Number.isFinite(c?.premium) ? c.premium : null, ctxT: c?.t || null,
      mom: mom.pct, momCover: mom.coverMs, momWhy: mom.reason, momLag: mom.lagMs ?? null, momGap: mom.gapMs ?? null,
      pStale: p != null && midStale(m, now), cStale: !!c && ctxStale(c, now), sig: sig[u.asset] || null, intelHits: intelBy.get(u.asset) || 0, hasHl: !!u.hl,
    };
  });
  const cs = crossStats(base.map((r) => (r.pStale || r.cStale ? null : r.chg)));
  for (const r of base) r.flags = unusualFlags(r, cs, r.intelHits);
  rowsByAsset = new Map(base.map((r) => [r.asset, r]));
  return base;
}

// ------------------------------------------------------------------ sparklines (real 1h candles)
function wantSpark(asset, key) {
  const s = spark.get(asset);
  if (s && (s.loading || Date.now() - s.t < (s.err ? 5 * 60000 : 30 * 60000))) return;
  if (sparkQueue.some((x) => x.asset === asset)) return;
  sparkQueue.push({ asset, key });
  pumpSpark();
}
async function pumpSpark() {
  if (sparkBusy || !sparkQueue.length) return;
  sparkBusy = true;
  const { asset, key } = sparkQueue.shift();
  spark.set(asset, { ...(spark.get(asset) || {}), loading: true });
  try {
    // Direct bridge call: a failing sparkline is reported in its cell, not as a toast.
    const res = await window.axon.invoke('chart:history', { key, tf: '1h', limit: 25, bulk: true });
    const closes = (res?.bars || []).map((b) => [b.t, +b.c]).filter((x) => x[1] > 0);
    if (closes.length < 2) throw new Error('no 1h history');
    spark.set(asset, { closes, t: Date.now(), err: null, src: res.source?.feed || 'chart:history 1h', loading: false });
  } catch (e) {
    spark.set(asset, { closes: spark.get(asset)?.closes || null, t: Date.now(), err: String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), loading: false });
  }
  sparkBusy = false;
  paint();
  // Paced to stay well inside the Hyperliquid request budget shared with the engine
  // (one small candleSnapshot every 0.8 s; only rows on screen are queued).
  setTimeout(pumpSpark, 800);
}

function drawSpark(row, cell) {
  let cv = cell.firstChild;
  if (!cv || cv.tagName !== 'CANVAS') { cv = h('canvas.spark', { width: 56, height: 14 }); cell.replaceChildren(cv); }
  const s = spark.get(row.asset);
  wantSpark(row.asset, row.key);
  const ctx = cv.getContext('2d');
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const W = 56, H = 14;
  if (cv.width !== W * dpr) { cv.width = W * dpr; cv.height = H * dpr; cv.style.width = `${W}px`; cv.style.height = `${H}px`; }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  if (!s?.closes) {
    // Nothing that could read as a price line: blank while loading, a dim 'n/a' when it failed.
    cell.title = s?.err ? `24h sparkline unavailable: ${s.err}` : 'Loading 24h of 1h candles';
    if (s?.err) { ctx.fillStyle = '#5a616d'; ctx.font = '9px Consolas, monospace'; ctx.textBaseline = 'middle'; ctx.fillText('n/a', 2, H / 2); }
    return;
  }
  // Last point is the live mid when it is newer than the last candle close.
  const pts = s.closes.map((x) => x[1]);
  if (row.p != null && row.pt && row.pt > s.closes[s.closes.length - 1][0]) pts.push(row.p);
  let lo = Infinity, hi = -Infinity;
  for (const v of pts) { if (v < lo) lo = v; if (v > hi) hi = v; }
  const span = hi - lo || hi * 1e-6 || 1;
  const up = pts[pts.length - 1] >= pts[0];
  ctx.strokeStyle = up ? '#16c784' : '#ea3943';
  ctx.lineWidth = 1;
  ctx.beginPath();
  pts.forEach((v, i) => { const x = (i / (pts.length - 1)) * (W - 1) + 0.5, y = H - 1 - ((v - lo) / span) * (H - 2); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  ctx.stroke();
  cell.title = `${row.asset}: ${s.closes.length} closed 1h candles + live mid (${s.src}) · loaded ${fmtTime(s.t)} UTC${s.err ? ` · last refresh failed: ${s.err}` : ''}`;
}

// ------------------------------------------------------------------ columns
const pct = (v) => (v == null ? '—' : fmtPct(v));
const sgn = (v) => (v > 0 ? 'up' : v < 0 ? 'dn' : '');
const COLUMNS = [
  { key: 'pin', label: '★', width: 16, align: 'c', sortable: false, priority: 10, title: 'Pin (pinned symbols stay on top)',
    render: (r, c) => { setText(c, cfg.pins.includes(r.asset) ? '★' : '☆'); c.classList.toggle('pin-on', cfg.pins.includes(r.asset)); c.onclick = (e) => { e.stopPropagation(); togglePin(r.asset); }; } },
  { key: 'asset', label: 'SYMBOL', width: 80, priority: 10, defaultDir: 1, sortValue: (r) => r.asset,
    // replaceChildren() would print a null argument as the text "null": pass only real nodes.
    render: (r, c, changed) => { if (changed) c.replaceChildren(...[logo(r.asset, 13), h('span.sym', r.asset), r.hasHl ? null : h('span.tag', 'SPOT')].filter(Boolean)); } },
  { key: 'p', label: 'LAST', width: 72, align: 'r', priority: 10, sortValue: (r) => r.p, text: (r) => (r.p == null ? 'n/a' : fmtPx(r.p)),
    cls: (r) => `num${r.pStale ? ' stale' : ''}`, tip: (r) => (r.p == null ? 'No price received' : `Mid ${r.psrc || 'hl'} · ${fmtTime(r.pt)} UTC (${fmtAge(r.pt, nowMs())} ago)`) },
  { key: 'chg', label: 'CHG 24H', width: 58, align: 'r', priority: 9, text: (r) => pct(r.chg), cls: (r) => `num ${sgn(r.chg)}${r.pStale || r.cStale ? ' stale' : ''}`, title: '24h change vs Hyperliquid prevDayPx (rolling 24h)',
    tip: (r) => (r.pStale || r.cStale ? `STALE: ${r.pStale ? 'live mid is old' : ''}${r.pStale && r.cStale ? '; ' : ''}${r.cStale ? `asset context ${r.ctxT ? `${fmtAge(r.ctxT, nowMs())} old` : 'has no time'} (limit ${CTX_STALE_MS / 1000} s)` : ''}` : '') },
  { key: 'vol', label: 'VOL', width: 48, align: 'r', priority: 5, text: (r) => (r.vol == null ? '—' : fmtBig(r.vol, 1)), cls: (r) => `num${r.cStale ? ' stale' : ''}`, title: 'Hyperliquid 24h notional volume (USD)',
    tip: (r) => (r.cStale ? `STALE: asset context ${r.ctxT ? `${fmtAge(r.ctxT, nowMs())} old` : 'has no time'}` : '') },
  { key: 'mcap', label: 'MCAP', width: 50, align: 'r', priority: 3, text: (r) => (r.mcap == null ? '—' : fmtBig(r.mcap, 1)), cls: () => 'num', title: 'Market cap (CoinGecko)' },
  { key: 'mom', label: 'MOM 5M', width: 52, align: 'r', priority: 6, text: (r) => (r.mom == null ? '…' : fmtPct(r.mom)), cls: (r) => `num ${sgn(r.mom)}${r.mom == null ? ' mut' : ''}`,
    title: '5-minute change measured from the live mid stream in this session',
    tip: (r) => (r.mom != null ? '5m change from live mids'
      : r.momWhy === 'stale' ? `No live mid for ${Math.round((r.momLag || 0) / 1000)} s: momentum not shown`
      : r.momWhy === 'gap' ? `Gap in the live mid stream around the window start${r.momGap != null ? ` (nearest sample ${Math.round(r.momGap / 1000)} s away)` : ''}: a 5m change cannot be measured yet`
      : `Collecting live mids: ${Math.floor((r.momCover || 0) / 1000)}s of 300s observed`) },
  { key: 'spark', label: '24H', width: 60, align: 'c', sortable: false, priority: 7, title: 'Last 24 closed 1h candles plus the live mid', render: (r, c) => drawSpark(r, c) },
  { key: 'bias', label: 'AI BIAS', width: 58, align: 'l', priority: 6, sortValue: (r) => (r.sig ? (r.sig.dir === 'long' ? 1 : r.sig.dir === 'short' ? -1 : 0) * (r.sig.confidence || 0) : null),
    text: (r) => (r.sig ? `${r.sig.dir === 'long' ? '▲' : r.sig.dir === 'short' ? '▼' : '■'}${Math.round((r.sig.confidence || 0) * 100)} ${r.sig.agentId || ''}` : '—'),
    cls: (r) => `num ${r.sig?.dir === 'long' ? 'up' : r.sig?.dir === 'short' ? 'dn' : 'mut'}`,
    tip: (r) => (r.sig ? `${r.sig.agentId || ''} ${r.sig.agentName || ''}: ${r.sig.dir} ${Math.round((r.sig.confidence || 0) * 100)}%${r.sig.horizon ? ` · ${r.sig.horizon}` : ''}${r.sig.t ? ` · ${fmtAge(r.sig.t, nowMs())} ago` : ''}\n${r.sig.summary || ''}\nAI-inferred signal, not an observed fact.` : 'No agent signal for this asset') },
  { key: 'flags', label: 'FLAGS', width: 44, align: 'l', priority: 8, sortValue: (r) => r.flags.length || null,
    render: (r, c) => { const s = r.flags.map((f) => f[0]).join(''); if (c.textContent !== s) c.textContent = s; },
    cls: () => 'flags', tip: (r) => r.flags.map((f) => `${f[0]}: ${f[1]} (${FLAG_RULES[f[0]]})`).join('\n') },
];

// ------------------------------------------------------------------ actions
function togglePin(asset) {
  cfg.pins = cfg.pins.includes(asset) ? cfg.pins.filter((x) => x !== asset) : [...cfg.pins, asset];
  save(); refresh();
}
function addToList(name, asset) {
  const l = cfg.lists[name] || (cfg.lists[name] = []);
  if (!l.includes(asset)) l.push(asset);
  save(); refresh();
}
function removeFromList(name, asset) {
  cfg.lists[name] = (cfg.lists[name] || []).filter((x) => x !== asset);
  save(); refresh();
}
// window.prompt() is not available in Electron, so new lists are named in an inline field.
const newList = (seed) => openNewListField(seed);

let newListRow = null;
function openNewListField(seed) {
  if (!newListRow) return;
  newListRow.classList.remove('hidden');
  const inp = newListRow.querySelector('input');
  inp.value = '';
  inp.dataset.seed = seed || '';
  inp.focus();
}
function commitNewList(inp) {
  const n = inp.value.trim().toUpperCase().slice(0, 16);
  if (!/^[A-Z0-9 _-]{1,16}$/.test(n) || n === 'ALL' || n === 'PINNED') { toast('List name: 1-16 letters/digits (not ALL or PINNED)', 'error'); return; }
  cfg.lists[n] = cfg.lists[n] || [];
  if (inp.dataset.seed) addToList(n, inp.dataset.seed);
  cfg.active = n;
  newListRow.classList.add('hidden');
  save(); renderListSel(); refresh();
}

function rowMenu(r, e) {
  const names = Object.keys(cfg.lists);
  contextMenu(e, [
    { label: `Open ${r.asset} on chart`, action: () => select(r.asset, r.key) },
    { label: cfg.pins.includes(r.asset) ? 'Unpin' : 'Pin to top', action: () => togglePin(r.asset) },
    { sep: true },
    ...names.map((n) => ({ label: `Add to ${n}`, disabled: cfg.lists[n].includes(r.asset), action: () => addToList(n, r.asset) })),
    { label: 'New list with this symbol…', action: () => newList(r.asset) },
    ...(cfg.active !== 'ALL' && cfg.active !== 'PINNED' ? [{ label: `Remove from ${cfg.active}`, action: () => removeFromList(cfg.active, r.asset) }] : []),
    ...(cfg.active !== 'ALL' && cfg.active !== 'PINNED' ? [{ sep: true }, { label: `Delete list ${cfg.active}`, action: () => { delete cfg.lists[cfg.active]; cfg.active = 'ALL'; save(); renderListSel(); refresh(); } }] : []),
  ]);
}

function renderListSel() {
  const opts = ['ALL', 'PINNED', ...Object.keys(cfg.lists).sort()];
  if (!opts.includes(cfg.active)) cfg.active = 'ALL';
  listSel.replaceChildren(...opts.map((o) => h('option', { value: o, selected: o === cfg.active ? true : null }, o === 'ALL' ? 'ALL SYMBOLS' : o)), h('option', { value: '__new' }, '+ NEW LIST…'));
  listSel.value = cfg.active;
}

// ------------------------------------------------------------------ render
let lastVisibleKey = '';
function refresh() {
  if (!table) return;
  const all = buildRows();
  const rows = filterRows(all, { list: cfg.active, lists: cfg.lists, pins: cfg.pins, q });
  table.setRows(rows);
  setText(countEl, `${rows.length}/${all.length}`);
  if (!all.length) table.setEmpty('Waiting for the symbol registry from the engine');
  else if (!rows.length) table.setEmpty(cfg.active === 'ALL' ? 'No symbol matches the search' : `List ${cfg.active} is empty. Right-click a symbol to add it.`);
  // Tell the engine which assets are on screen (for per-coin live subscriptions).
  const vis = table.view.slice(Math.floor(table.body.scrollTop / 20), Math.floor(table.body.scrollTop / 20) + 60).map((r) => r.asset);
  const k = vis.join(',');
  if (k !== lastVisibleKey) { lastVisibleKey = k; bus.emit('watchlist:visible', vis); }
}
const paint = perFrame(() => table && table.paint());
const refreshSoon = perFrame(refresh);

export function createWatchlist() {
  listSel = h('select.wl-list', { 'aria-label': 'Watchlist', title: 'Watchlist' });
  searchEl = h('input.wl-q', { type: 'search', placeholder: 'Filter', 'aria-label': 'Filter symbols', spellcheck: 'false' });
  countEl = h('span.pnl-count.num');
  const nl = h('input', { type: 'text', placeholder: 'New list name, Enter', maxlength: '16', 'aria-label': 'New list name' });
  newListRow = h('div.wl-new.hidden', nl, h('button.btn.xs', { type: 'button', onclick: () => commitNewList(nl) }, 'CREATE'), h('button.btn.xs', { type: 'button', onclick: () => newListRow.classList.add('hidden') }, 'CANCEL'));
  nl.addEventListener('keydown', (e) => { if (e.key === 'Enter') commitNewList(nl); if (e.key === 'Escape') { e.stopPropagation(); newListRow.classList.add('hidden'); } });
  const body = h('div.wl', newListRow);
  const p = panel({ id: 'watchlist', title: 'WATCHLIST', code: 'WL', tools: [listSel, searchEl, countEl], body });
  table = new VirtualTable(body, COLUMNS, {
    rowHeight: 20,
    rowKey: (r) => r.asset,
    sort: cfg.sort,
    pinnedFirst: (r) => cfg.pins.includes(r.asset),
    onSort: (s) => { cfg.sort = s; save(); },
    onActivate: (r) => r && select(r.asset, r.key),
    onContext: (r, e) => rowMenu(r, e),
    selectedKey: () => state.selected?.asset,
    rowClass: (r) => (r.flags.length ? 'flagged' : ''),
    emptyText: 'Waiting for the symbol registry from the engine',
  });
  table.body.addEventListener('scroll', () => refreshSoon(), { passive: true });
  listSel.addEventListener('change', () => { if (listSel.value === '__new') { listSel.value = cfg.active; newList(''); return; } cfg.active = listSel.value; save(); refresh(); });
  searchEl.addEventListener('input', () => { q = searchEl.value; refresh(); });
  searchEl.addEventListener('keydown', (e) => { if (e.key === 'ArrowDown') { e.preventDefault(); table.focus(); } if (e.key === 'Escape') { e.stopPropagation(); searchEl.value = ''; q = ''; refresh(); table.focus(); } });

  // Feed the momentum history from every mids update (only real observed prices).
  bus.on('mids', (d) => { for (const [a, m] of Object.entries(d || {})) if (m && m.p) hist.push(a, m.t || nowMs(), +m.p); });
  for (const t of ['px', 'ctx', 'universe', 'agents', 'intelList']) bus.on(t, refreshSoon);
  bus.on('selected', paint);

  uiGet('watchlists', null).then((v) => {
    if (v && typeof v === 'object') {
      cfg = { ...cfg, ...v, pins: Array.isArray(v.pins) ? v.pins.filter((x) => typeof x === 'string') : cfg.pins, lists: v.lists && typeof v.lists === 'object' ? v.lists : {} };
      table.setSort(cfg.sort);
    }
    renderListSel(); refresh();
  });
  registerState('watchlist', { get: () => ({ active: cfg.active, sort: cfg.sort }), set: (v) => { if (v?.active) cfg.active = v.active; if (v?.sort !== undefined) { cfg.sort = v.sort; table.setSort(v.sort); } renderListSel(); refresh(); } });
  renderListSel();
  refresh();
  setInterval(refresh, 2000); // ages, momentum windows and flags move with time
  return { el: p.el, focus: () => table.focus(), table };
}

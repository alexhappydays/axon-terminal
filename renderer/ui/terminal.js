// TERMINAL workspace (F1): watchlist | chart grid | intelligence, over the execution panel and the
// market monitor (most-active table + sector market map).
// Charts come from renderer/chart/chart.js (createChart) fed by renderer/chart/datasource.js;
// if that module cannot be loaded, the chart area says so with the real error instead of
// drawing anything.
import { h, setText, state, bus, registerView, toast, select, logo, fmtPx, fmtPct, fmtBig, fmtTime, fmtAge, perFrame } from './core.js';
import { panel, split, registerState, restoreActive, touch, VirtualTable, nowMs, freshness, ctxStale, midStale } from './layout.js';
import { createWatchlist } from './watchlist.js';
import { createIntel } from './intel.js';
import { createExecPanel, normPositions } from './execpanel.js';
import { MarketMap } from '../viz.js';

// Grid layouts: CSS grid class per layout id and the number of chart cells. NORM is the
// Bloomberg-style stack of normalised comparison charts (% change from the first visible bar).
export const GRIDS = {
  1: { n: 1, cls: 'g1', label: '1' },
  2: { n: 2, cls: 'g2', label: '2' },
  '2V': { n: 2, cls: 'g2v', label: '2V' },
  3: { n: 3, cls: 'g3', label: '1+2' },
  4: { n: 4, cls: 'g4', label: '2×2' },
  N: { n: 3, cls: 'g3v', label: 'NORM', norm: true },
};
// Display order (object key order would put the numeric ids before '2V').
export const GRID_ORDER = ['1', '2', '2V', '3', '4', 'N'];
const DEFAULT_KEYS = ['hl:BTC', 'hl:ETH', 'hl:SOL', 'hl:HYPE'];
const MAJORS = ['BTC', 'ETH', 'SOL'];

// Groups for the NORM layout, chosen from live asset contexts at `now`: majors (a fixed set), the
// three most traded other perps, and the three biggest 24h movers with > $20M volume. Only fresh
// contexts count. A data-driven group that cannot be chosen is returned with `unavailable` (the
// pane says why) instead of substitute symbols. `asOf` is the selection time. Pure; tested.
export function normGroups(ctx, now = nowMs()) {
  const rows = Object.entries(ctx || {}).filter(([, c]) => c && !ctxStale(c, now) && Number.isFinite(c.volUsd));
  const leaders = rows.filter(([a]) => !MAJORS.includes(a)).sort((a, b) => b[1].volUsd - a[1].volUsd).slice(0, 3).map(([a]) => a);
  const movers = rows.filter(([a, c]) => !MAJORS.includes(a) && !leaders.includes(a) && c.volUsd > 2e7 && Number.isFinite(c.chg24h))
    .sort((a, b) => Math.abs(b[1].chg24h) - Math.abs(a[1].chg24h)).slice(0, 3).map(([a]) => a);
  const why = rows.length ? null : 'no fresh Hyperliquid asset contexts';
  return [
    { label: 'MAJORS', assets: MAJORS, dynamic: false, rule: 'BTC, ETH and SOL (fixed set)' },
    { label: 'VOLUME LEADERS', assets: leaders, dynamic: true, rule: 'the three highest 24h-volume Hyperliquid perps after the majors', unavailable: leaders.length ? null : (why || 'no perp qualifies') },
    { label: '24H MOVERS', assets: movers, dynamic: true, rule: 'the three largest |24h change| perps with > $20M 24h volume (majors and volume leaders excluded)', unavailable: movers.length ? null : (why || 'no perp with > $20M volume has a 24h change') },
  ].map((g) => ({ ...g, asOf: now, state: g.assets.length ? { key: `hl:${g.assets[0]}`, tf: '15m', type: 'line', indicators: [], compares: g.assets.slice(1).map((a) => `hl:${a}`) } : null }));
}
// The parts of a saved NORM pane that are the user's own preferences. Symbols and comparisons are
// never restored: they are re-selected from live data on every build. Pure; tested.
const NORM_PREFS = ['tf', 'type', 'log', 'autoScale', 'barSpacing', 'tools', 'indicators', 'mainStretch'];
export function normPaneState(group, saved) {
  if (!group?.state) return null;
  const st = { ...group.state };
  if (saved && typeof saved === 'object') for (const k of NORM_PREFS) if (saved[k] !== undefined && saved[k] !== null) st[k] = saved[k];
  return st;
}

let chartMod = null, dataSource = null, chartErr = null;
let gridEl, chartPanel, cells = [], layoutId = '1', focus = 0, savedCells = [], savedNorm = [];
let modulePromise = null;

// Load the chart modules once. Resolves with { ok, error }.
function loadChartModule() {
  if (!modulePromise) {
    modulePromise = Promise.all([import('../chart/chart.js'), import('../chart/datasource.js')])
      .then(([c, d]) => {
        chartMod = c;
        if (typeof c.createChart !== 'function') throw new Error('chart.js does not export createChart');
        dataSource = typeof d.createDataSource === 'function' ? d.createDataSource() : d.dataSource || d.default;
        if (!dataSource) throw new Error('datasource.js exports no data source');
        bus.emit('bootlocal', { step: 'ui-charts', status: 'ok', detail: 'chart module loaded' });
        return { ok: true };
      })
      .catch((e) => {
        chartErr = String(e?.message || e);
        bus.emit('bootlocal', { step: 'ui-charts', status: 'fail', detail: `chart module: ${chartErr}` });
        return { ok: false, error: chartErr };
      });
  }
  return modulePromise;
}

// Asset of a market key: hl:BTC -> BTC, cb:BTC-USD -> BTC, kr:BTC/USD -> BTC, bus:BTCUSDT -> BTC.
export function assetOfKey(key) {
  const m = /^(hl|cb|kr|bus|us):(.+)$/.exec(String(key || ''));
  if (!m) return null;
  if (m[1] === 'hl' || m[1] === 'us') return m[2];
  if (m[1] === 'bus') return m[2].replace(/(USDT|USDC|USD)$/, '');
  return m[2].split(/[-/]/)[0];
}
const symbolList = () => (state.universe || []).slice(0, 400).map((u) => ({ key: u.hl ? `hl:${u.hl.coin || u.asset}` : `${Object.keys(u.venues || {})[0]}:${Object.values(u.venues || {})[0]}`, label: u.asset }));
// The focused chart and the selected asset stay in step in both directions.
function followChart(key) {
  const a = assetOfKey(key);
  if (a && state.selected?.key !== key) select(a, key);
}

const isNorm = () => !!GRIDS[layoutId]?.norm;
function setFocus(i) {
  focus = Math.max(0, Math.min(cells.length - 1, i));
  cells.forEach((c, k) => c.el.classList.toggle('focus', k === focus));
  const c = cells[focus];
  chartPanel?.setTitle(isNorm() ? `NORMALISED · ${c?.group || ''}` : `CHART · ${c?.key || '—'}`);
  if (c?.key) followChart(c.key);
}

function destroyCells() {
  for (const c of cells) { try { c.chart?.destroy?.(); } catch (e) { console.error(e); } }
  cells = [];
  gridEl.replaceChildren();
}

function buildGrid() {
  const g = GRIDS[layoutId] || GRIDS[1];
  destroyCells();
  gridEl.className = `chart-grid ${g.cls}`;
  const groups = g.norm ? normGroups(state.ctx) : null;
  for (let i = 0; i < g.n; i++) {
    const el = h('div.chart-cell', { dataset: { i: String(i) } });
    el.addEventListener('mousedown', () => { if (focus !== i) { setFocus(i); touch(); } }, true);
    gridEl.appendChild(el);
    let c;
    if (g.norm) {
      // Symbols come from live data at every build; only the user's display preferences persist.
      const grp = groups[i];
      const prefs = savedNorm[i]?.state || null;
      const st = normPaneState(grp, prefs);
      const tagText = grp.dynamic ? `${grp.label} · AS OF ${fmtTime(grp.asOf, false)} UTC` : grp.label;
      const tag = h('span.cell-tag', { title: `${grp.label}: ${grp.rule}. Selected ${fmtTime(grp.asOf)} UTC from Hyperliquid asset contexts.` }, tagText);
      c = { el, key: st?.key || null, chart: null, saved: { state: st }, prefs, group: grp.label, tagText, groupKey: st?.key || null, groupCompares: st?.compares || [], unavailable: !st, idPrefix: 'norm' };
      el.appendChild(tag);
      if (!st) {
        cells.push(c);
        el.replaceChildren(h('div.chart-unavail', h('b', `${grp.label} UNAVAILABLE`), h('span', `${grp.label.toLowerCase()} cannot be selected: ${grp.unavailable}. The pane fills in when fresh asset contexts arrive.`)));
        continue;
      }
    } else {
      const saved = savedCells[i] || {};
      const key = i === 0 ? (saved.key || state.selected?.key || DEFAULT_KEYS[0]) : (saved.key || DEFAULT_KEYS[i] || DEFAULT_KEYS[0]);
      c = { el, key, chart: null, saved, idPrefix: 'term' };
    }
    cells.push(c);
    mountChart(c, i);
  }
  setFocus(Math.min(focus, g.n - 1));
}

// Each chart shows the lead desk's open paper position on its own market: entry, stop, target and
// live P&L. Lines are redrawn only when the position itself changes; the P&L follows the chart's bars.
function syncPositions() {
  const pos = normPositions(state.portfolio, {}).filter((p) => p.lead);
  for (const c of cells) {
    if (!c.chart?.setPosition) continue;
    const asset = typeof c.key === 'string' && c.key.startsWith('hl:') ? c.key.slice(3) : null;
    const p = asset ? pos.find((x) => x.asset === asset) : null;
    const sig = p ? [c.key, p.id, p.side, p.entry, p.stop, p.tp, p.size].join('|') : `${c.key}|none`;
    if (c.posSig === sig && c.posChart === c.chart) continue;
    c.posSig = sig; c.posChart = c.chart;
    try { c.chart.setPosition(p ? { side: p.side, entry: p.entry, stop: p.stop, tp: p.tp, openedAt: p.openedAt, size: p.size, margin: p.margin } : null); } catch (e) { console.error('[terminal] position overlay', e); }
  }
}

function mountChart(c, i) {
  const tag = c.el.querySelector('.cell-tag');
  if (chartErr) {
    c.el.replaceChildren(h('div.chart-unavail', h('b', 'CHART UNAVAILABLE'), h('span', `renderer/chart/chart.js could not be loaded: ${chartErr}`)));
    return;
  }
  if (!chartMod) {
    c.el.replaceChildren(h('div.chart-unavail', h('b', 'CHART MODULE LOADING'), h('span', 'Loading renderer/chart/chart.js')));
    return;
  }
  c.el.replaceChildren();
  try {
    c.chart = chartMod.createChart(c.el, {
      dataSource, id: `${c.idPrefix}-${i}`, linkGroup: c.idPrefix === 'norm' ? 'terminal-norm' : 'terminal', key: c.key,
      state: c.saved.state ? { ...c.saved.state, key: c.key } : undefined,
      symbols: symbolList,
      onState: (st) => {
        // A NORM pane whose symbols the user changed no longer shows its group: say so on the tag.
        if (c.idPrefix === 'norm' && tag && st) {
          const edited = st.key !== c.groupKey || (st.compares || []).join() !== c.groupCompares.join();
          setText(tag, edited ? `${c.tagText} · EDITED` : c.tagText);
          tag.classList.toggle('edited', edited);
        }
        if (st?.key && st.key !== c.key) {
          c.key = st.key;
          if (i === focus) { setFocus(focus); followChart(c.key); }
        }
        syncPositions();
        touch();
      },
    });
    if (tag) c.el.appendChild(tag);
    syncPositions();
  } catch (e) {
    c.el.replaceChildren(h('div.chart-unavail', h('b', 'CHART ERROR'), h('span', String(e?.message || e))));
    console.error(e);
  }
}

function setLayout(id) {
  if (!GRIDS[id]) return false;
  if (isNorm()) savedNorm = captureCells(); else savedCells = captureCells();
  layoutId = String(id);
  buildGrid();
  renderLayoutBtns();
  touch();
  return true;
}

function captureCells() {
  return cells.map((c) => {
    let st = null;
    try { st = c.chart?.getState?.() || null; } catch (e) { console.error(e); }
    return { key: c.key, state: st || c.saved?.state || c.prefs || null, group: c.group };
  });
}

let layoutBtns;
function renderLayoutBtns() {
  layoutBtns.replaceChildren(...GRID_ORDER.map((id) => [id, GRIDS[id]]).map(([id, g]) => h(`button.seg-b${id === layoutId ? '.on' : ''}`, {
    type: 'button', title: g.norm ? 'Normalised comparison panes: majors, volume leaders and 24h movers as % change (command GRID N)' : `Chart grid ${g.label} (command GRID ${id})`, onclick: () => setLayout(id),
  }, g.label)));
}

// ------------------------------------------------------------------ market monitor
// Sector classification from CoinGecko category ids as engine/market/global.js tags them. A coin in
// several categories goes to the most specific one listed first (same order as the MARKETS view).
const SECTORS = [
  ['stablecoins', 'STABLES'], ['meme-token', 'MEME'], ['ai-agents', 'AI AGENTS'], ['artificial-intelligence', 'AI'], ['real-world-assets-rwa', 'RWA'],
  ['decentralized-perpetuals', 'PERP DEX'], ['decentralized-exchange', 'DEX'], ['lending-borrowing', 'LENDING'], ['liquid-staking', 'LIQUID STAKING'],
  ['decentralized-finance-defi', 'DEFI'], ['zero-knowledge-zk', 'ZK'], ['layer-2', 'LAYER 2'], ['layer-1', 'LAYER 1'], ['gaming', 'GAMING'], ['depin', 'DEPIN'],
  ['oracle', 'ORACLE'], ['privacy-coins', 'PRIVACY'], ['exchange-based-tokens', 'EXCHANGE'], ['infrastructure', 'INFRA'],
];
export function sectorOf(categories) {
  const ids = new Set((categories || []).map((c) => String(c).toLowerCase()));
  for (const [id, name] of SECTORS) if (ids.has(id)) return name;
  return 'UNCLASSIFIED';
}
const SIZE_BY = { vol: ['VOL', '24h HL notional volume'], oi: ['OI', 'HL open interest (USD)'], mcap: ['MCAP', 'CoinGecko market cap'] };

// Rows for the monitor from live asset contexts, prices and the registry. Pure; tested.
export function monitorRows(ctx, px, universe, now = nowMs()) {
  const uni = new Map((universe || []).map((u) => [u.hl?.coin || u.asset, u]));
  const out = [];
  for (const [coin, c] of Object.entries(ctx || {})) {
    if (!c) continue;
    const m = px?.[coin];
    const fromMid = Number.isFinite(m?.p);
    const p = fromMid ? m.p : Number.isFinite(c.midPx) ? c.midPx : Number.isFinite(c.markPx) ? c.markPx : null;
    // Staleness from the age of each input (the merged ctx map keeps the hub's push-time flag).
    const cStale = ctxStale(c, now);
    const pStale = p != null && (fromMid ? midStale(m, now) : cStale);
    const chg = p != null && c.prevDayPx > 0 ? (p / c.prevDayPx - 1) * 100 : Number.isFinite(c.chg24h) ? c.chg24h : null;
    const u = uni.get(coin);
    out.push({ id: coin, asset: u?.asset || coin, p, pt: m?.t || c.t || null, chg, vol: Number.isFinite(c.volUsd) ? c.volUsd : null, oi: Number.isFinite(c.oiUsd) ? c.oiUsd : null,
      fund: Number.isFinite(c.fundingApr) ? c.fundingApr : null, mcap: Number.isFinite(u?.cg?.mcapUsd) ? u.cg.mcapUsd : null, cats: u?.cg?.categories || null, pStale, cStale, stale: pStale || cStale, ctxT: c.t || null });
  }
  return out;
}
// Groups for the map: sector -> tiles sized by `by`, group change weighted by the same size. Pure; tested.
export function mapGroups(rows, by = 'vol', maxTiles = 120) {
  const list = rows.filter((r) => Number.isFinite(r[by]) && r[by] > 0).sort((a, b) => b[by] - a[by]).slice(0, maxTiles);
  const tagged = list.filter((r) => Array.isArray(r.cats) && r.cats.length).length;
  const flat = tagged === 0;
  const groups = new Map();
  for (const r of list) {
    const key = flat ? 'ALL' : sectorOf(r.cats);
    if (!groups.has(key)) groups.set(key, { key, label: key, items: [] });
    // A stale change is not coloured as if it were current: the tile shows neutral.
    groups.get(key).items.push({ id: r.asset, label: r.asset, v: r[by], chg: r.stale ? null : r.chg, row: r });
  }
  for (const g of groups.values()) {
    let w = 0, s = 0;
    for (const i of g.items) if (Number.isFinite(i.chg)) { w += i.v; s += i.v * i.chg; }
    g.chg = w ? s / w : null;
  }
  // Colour scale: the 90th percentile of |24h change| among the tiles, between 2% and 15%.
  const abs = list.map((r) => Math.abs(r.chg)).filter(Number.isFinite).sort((a, b) => a - b);
  const p90 = abs.length ? abs[Math.min(abs.length - 1, Math.floor(abs.length * 0.9))] : 5;
  const range = Math.max(2, Math.min(15, Math.round(p90)));
  return { groups: [...groups.values()], range, flat, tagged, total: list.length };
}

function createMonitor() {
  let mode = 'both', sizeBy = 'oi';
  const modeBtns = h('span.seg'), sizeBtns = h('span.seg');
  const count = h('span.pnl-count.num');
  const tableBox = h('div.mon-tbl');
  const canvas = h('canvas.mon-map', { 'aria-label': 'Sector market map' });
  const legend = h('div.mon-leg');
  const mapBox = h('div.mon-mapbox', h('div.mon-mapwrap', canvas), legend);
  const body = h('div.mon', tableBox, mapBox);
  const p = panel({ id: 'monitor', title: 'MARKET MONITOR', code: 'MON', tools: [modeBtns, sizeBtns, count], body });
  const map = new MarketMap(canvas, {
    onPick: (asset) => select(asset),
    tip: (t, g) => `${t.label} · ${g.label}\n24h ${t.row.stale ? `${fmtPct(t.row.chg)} (STALE, not coloured)` : fmtPct(t.chg)} · ${SIZE_BY[sizeBy][0]} $${fmtBig(t.v, 2)}\nLast ${fmtPx(t.row.p)} · ${t.row.pt ? `${fmtTime(t.row.pt)} UTC` : ''}\nClick to select`,
  });
  const barMax = { v: 1 };
  const table = new VirtualTable(tableBox, [
    { key: 'asset', label: 'SYMBOL', width: 74, priority: 10, defaultDir: 1, sortValue: (r) => r.asset, render: (r, c, changed) => { if (changed) c.replaceChildren(logo(r.asset, 12), h('span.sym', r.asset)); } },
    { key: 'p', label: 'LAST', width: 70, align: 'r', priority: 9, text: (r) => fmtPx(r.p), cls: (r) => `num${r.pStale ? ' stale' : ''}`, tip: (r) => (r.pStale ? `STALE price${r.pt ? ` from ${fmtTime(r.pt)} UTC (${fmtAge(r.pt, nowMs())} ago)` : ''}` : '') },
    { key: 'chg', label: '%CHG', width: 56, align: 'r', priority: 9, text: (r) => fmtPct(r.chg), cls: (r) => `num ${r.chg > 0 ? 'up' : r.chg < 0 ? 'dn' : ''}${r.stale ? ' stale' : ''}`, tip: (r) => (r.stale ? 'STALE: price or asset context is older than the hub limit' : '') },
    { key: 'vol', label: 'VOL 24H', width: 92, align: 'r', priority: 10, title: '24h notional volume on Hyperliquid (bar: share of the top symbol)',
      render: (r, c) => {
        let bar = c.firstChild;
        if (!bar || !bar.classList?.contains('vbar')) { bar = h('i.vbar'); c.replaceChildren(bar, h('span.vtx')); }
        bar.style.width = `${Math.max(0, Math.min(100, ((r.vol || 0) / barMax.v) * 100))}%`;
        setText(c.lastChild, r.vol == null ? '—' : fmtBig(r.vol, 2));
      }, cls: () => 'num vcell' },
    { key: 'oi', label: 'OI', width: 58, align: 'r', priority: 6, text: (r) => (r.oi == null ? '—' : fmtBig(r.oi, 1)), cls: () => 'num mut', title: 'Open interest (USD)' },
    { key: 'fund', label: 'FUND', width: 56, align: 'r', priority: 5, text: (r) => (r.fund == null ? '—' : fmtPct(r.fund, 0)), cls: (r) => `num ${Math.abs(r.fund) >= 50 ? 'warn' : 'mut'}`, title: 'Funding, current-hour estimate, annualised' },
  ], { rowHeight: 20, rowKey: (r) => r.id, sort: { key: 'vol', dir: -1 }, onActivate: (r) => r && select(r.asset), selectedKey: () => state.selected?.asset, emptyText: 'Waiting for Hyperliquid asset contexts' });

  function renderBtns() {
    modeBtns.replaceChildren(...[['both', 'BOTH'], ['active', 'ACTIVE'], ['map', 'MAP']].map(([id, l]) => h(`button.seg-b${mode === id ? '.on' : ''}`, { type: 'button', title: { both: 'Most-active table and market map', active: 'Most-active table only', map: 'Sector market map only' }[id], onclick: () => { mode = id; apply(); touch(); } }, l)));
    sizeBtns.replaceChildren(...Object.entries(SIZE_BY).map(([id, [l, d]]) => h(`button.seg-b${sizeBy === id ? '.on' : ''}`, { type: 'button', title: `Size tiles by ${d}`, onclick: () => { sizeBy = id; renderBtns(); render(); touch(); } }, l)));
  }
  function apply() { body.dataset.mode = mode; renderBtns(); map.draw(); table.paint(); }

  const render = perFrame(() => {
    const rows = monitorRows(state.ctx, state.px, state.universe);
    barMax.v = Math.max(1, ...rows.map((r) => r.vol || 0));
    table.setRows(rows);
    const mg = mapGroups(rows, sizeBy);
    map.setData(mg);
    const newest = rows.reduce((a, r) => Math.max(a, r.ctxT || 0), 0);
    const fr = freshness(newest, 90000, nowMs());
    setText(count, `${rows.length} PERPS`);
    count.title = newest ? `Hyperliquid asset contexts · newest ${fmtTime(newest)} UTC (${fmtAge(newest, nowMs())} ago)` : 'No asset contexts yet';
    count.dataset.state = fr;
    legend.replaceChildren(
      h('span.lg-sc', h('span.num.dn', `-${mg.range}%`), h('i.lg-bar'), h('span.num.up', `+${mg.range}%`)),
      h('span.lg-t', `SIZE ${SIZE_BY[sizeBy][1]} · COLOUR 24h % vs prevDayPx · ${mg.total} tiles`),
      h('span.lg-t.mut', mg.flat ? 'sectors: CoinGecko category tags not received yet (ungrouped)' : `sectors: CoinGecko categories (${mg.tagged}/${mg.total} tagged)`));
  });
  for (const t of ['ctx', 'px', 'universe']) bus.on(t, render);
  bus.on('selected', () => table.paint());
  registerState('monitor', { get: () => ({ mode, sizeBy }), set: (v) => { if (v?.mode) mode = v.mode; if (SIZE_BY[v?.sizeBy]) sizeBy = v.sizeBy; apply(); render(); } });
  apply(); render();
  return { el: p.el };
}

// ------------------------------------------------------------------ mount
function mount(root) {
  const wl = createWatchlist();
  const intel = createIntel();
  const exec = createExecPanel();
  const mon = createMonitor();
  gridEl = h('div.chart-grid.g1');
  layoutBtns = h('span.seg');
  chartPanel = panel({ id: 'chart', title: 'CHART', code: 'GP', tools: [layoutBtns], body: h('div.chart-wrap', gridEl), collapsible: false });
  renderLayoutBtns();
  const top = split({ id: 'term-h', dir: 'row', panes: [wl.el, chartPanel.el, intel.el], sizes: [0.27, 0.51, 0.22], mins: [250, 380, 230] });
  const bottom = split({ id: 'term-b', dir: 'row', panes: [exec.el, mon.el], sizes: [0.56, 0.44], mins: [360, 300] });
  const all = split({ id: 'term-v', dir: 'col', panes: [top, bottom], sizes: [0.68, 0.32], mins: [240, 96] });
  root.appendChild(all);

  registerState('charts', {
    get: () => ({ layout: layoutId, focus, cells: isNorm() ? savedCells : captureCells(), norm: isNorm() ? captureCells() : savedNorm }),
    set: (v) => {
      if (!v) return;
      savedCells = Array.isArray(v.cells) ? v.cells.filter((c) => c && typeof c.key === 'string') : [];
      // Only display preferences are taken from saved NORM panes (normPaneState); keep positions.
      savedNorm = Array.isArray(v.norm) ? v.norm.map((c) => (c && c.state && typeof c.state === 'object' ? c : null)) : [];
      layoutId = GRIDS[v.layout] ? String(v.layout) : '1';
      focus = Number.isInteger(v.focus) ? v.focus : 0;
      if (gridEl) { buildGrid(); renderLayoutBtns(); }
    },
  });

  buildGrid();
  // Rebuild once the chart module is in; cells keep the keys they were created with.
  loadChartModule().then(() => {
    if (!isNorm() && !savedCells.length) savedCells = captureCells();
    buildGrid();
  });

  bus.on('portfolio', syncPositions);
  // Selection drives the focused chart.
  bus.on('selected', (sel) => {
    const c = cells[focus];
    if (!c || c.unavailable || !sel?.key || c.key === sel.key) return;
    c.key = sel.key;
    if (c.chart?.setSymbol) c.chart.setSymbol(sel.key); else mountChart(c, focus);
    syncPositions();
    setFocus(focus);
    touch();
  });
  // NORM panes that had no data to choose from fill in once fresh asset contexts arrive.
  bus.on('ctx', perFrame(() => {
    if (!isNorm() || !cells.some((c) => c.unavailable)) return;
    const gs = normGroups(state.ctx);
    if (cells.some((c, i) => c.unavailable && gs[i] && !gs[i].unavailable)) { savedNorm = captureCells(); buildGrid(); }
  }));
  bus.on('chart:tf', (tf) => { const c = cells[focus]; if (c?.chart?.setTimeframe) c.chart.setTimeframe(tf); });
  bus.on('chart:grid', (id) => { if (!setLayout(id)) toast(`GRID: unknown layout "${id}" (${GRID_ORDER.join(' ')})`, 'error'); });
  restoreActive();
}

registerView({
  id: 'terminal', title: 'TERMINAL', key: 'F1',
  mount,
  show() { bus.emit('panel:resize', { view: 'terminal' }); },
  hide() {},
});

export const terminalReady = () => loadChartModule();

// AXIOM chart panel on TradingView Lightweight Charts 5.3.
//
//   const panel = createChart(container, { dataSource, id, linkGroup, onState });
//   panel.setSymbol('hl:BTC'); panel.setTimeframe('1m'); panel.addIndicator({ type: 'rsi' });
//
// Data only ever comes from `dataSource` (see datasource.js). The panel never invents bars:
// history is what the source returned, live bars are applied incrementally with
// series.update(), and anything the source could not provide is shown as missing.
// Live updates never touch the user's zoom, scroll position, indicators or drawings.
import {
  createChart as lwCreateChart, CandlestickSeries, BarSeries, LineSeries, AreaSeries, HistogramSeries,
  CrosshairMode, LineStyle, PriceScaleMode, ColorType, createSeriesMarkers,
} from '../vendor/lightweight-charts.mjs';
import { h, setText, invoke, bus, uiSet, fmtPx, fmtBig, fmtAge, fmtTime } from '../ui/core.js';
import { INDICATORS, indicatorParams, heikinAshi, heikinAshiStep, volumeProfile, alignSeries } from './indicators.js';
import { DrawingLayer } from './drawings.js';
import { headFoldCount, headLabel } from './headfit.js';
import { TIMEFRAMES, tfMs, nextBarTime, isSubMinute, parseKey, isValidKey, cleanBars, prependBars, applyLiveBar, mergeBars, barIndexAt, timeToLogical, logicalToTime } from './datasource.js';

const MONO = '"Cascadia Mono", Consolas, "Courier New", monospace';
const T = {
  bg: '#000000', text: '#8a8f98', grid: '#0f1115', border: '#1c1f24', cross: '#5a606b', crossLabel: '#2a2e35',
  up: '#16c784', down: '#ea3943', amber: '#f5a623', line: '#e6e8ee', blue: '#4c9aff',
  upDim: 'rgba(22,199,132,.42)', downDim: 'rgba(234,57,67,.42)',
};
const COMPARE_COLORS = ['#b48cff', '#f0e442', '#35c9d6', '#ff8c3a', '#ff6fb0', '#8fbf3f'];
const CHART_TYPES = [['candles', 'Candles'], ['bar', 'OHLC bars'], ['line', 'Line'], ['area', 'Area'], ['heikin', 'Heikin-Ashi']];
const PAGE = 1000;                 // bars per history request
const MAX_BARS = 20000;            // bars kept in memory per chart (indicators are recomputed over all of them)
const TAIL_REFETCH_GAP_MS = 10e3;  // minimum spacing of REST tail refetches after live gaps / reconnects
const groups = new Map();          // linkGroup -> Set<ChartPanel> for crosshair sync

// ui:get without core.uiGet's fallback: a failed read must not look like "nothing saved".
async function readSaved(key) { return (await invoke('ui:get', { key })) ?? null; }

const sec = (ms) => Math.floor(ms / 1000);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
// A plot can be switched off by a parameter (e.g. the volume MA at length 0).
const plotOn = (inst, plot) => !plot.enabled || !!plot.enabled(inst.params);
function decimalsFor(p) { const a = Math.abs(p); return a >= 10000 ? 0 : a >= 1000 ? 1 : a >= 100 ? 2 : a >= 1 ? 3 : a >= 0.1 ? 4 : a >= 0.001 ? 5 : 7; }
function fmtUtc(ms, withSec) { const iso = new Date(ms).toISOString(); return `${iso.slice(0, 10)} ${iso.slice(11, withSec ? 19 : 16)} UTC`; }
const withAlpha = (hex, a) => { const n = parseInt(hex.slice(1), 16); return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`; };

// Base-unit volumes range from thousands of coins to fractions of one (BTC): keep small values readable.
function fmtVol(v) {
  if (!isNum(v)) return '—';
  const a = Math.abs(v);
  if (a >= 1000) return fmtBig(v, 2);
  if (a >= 100) return v.toFixed(1);
  if (a >= 1) return v.toFixed(2);
  return a === 0 ? '0' : v.toFixed(Math.min(8, 2 - Math.floor(Math.log10(a))));
}
const fmtFixed = (v, d) => v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });

const VALUE_FORMATS = {
  number: { type: 'price', precision: 2, minMove: 0.01 },
  volume: { type: 'custom', minMove: 0.00000001, formatter: fmtVol },
  percent: { type: 'custom', minMove: 0.01, formatter: (v) => `${v.toFixed(2)}%` },
  funding: { type: 'custom', minMove: 0.0000001, formatter: (v) => `${(v * 100).toFixed(4)}%` },
  usd: { type: 'custom', minMove: 1, formatter: (v) => `$${fmtBig(v, 2)}` },
};
function fmtValue(format, v, pxFmt) {
  if (!isNum(v)) return '—';
  if (format === 'price') return pxFmt(v);
  const f = VALUE_FORMATS[format];
  return f && f.formatter ? f.formatter(v) : v.toFixed(2);
}

// A floating panel anchored under a header button; closes on outside click or Esc.
function popover(root, anchor, build) {
  root.querySelectorAll('.axc-pop').forEach((p) => p._close && p._close());
  const el = h('div.axc-pop');
  const close = () => { el.remove(); document.removeEventListener('mousedown', outside, true); };
  const outside = (e) => { if (!el.contains(e.target) && e.target !== anchor && !anchor.contains(e.target)) close(); };
  el._close = close;
  build(el, close);
  root.appendChild(el);
  const rr = root.getBoundingClientRect(), ar = anchor.getBoundingClientRect();
  const left = Math.max(2, Math.min(ar.left - rr.left, rr.width - el.offsetWidth - 2));
  const top = Math.min(ar.bottom - rr.top + 2, Math.max(2, rr.height - el.offsetHeight - 2));
  el.style.left = `${left}px`; el.style.top = `${top}px`;
  setTimeout(() => document.addEventListener('mousedown', outside, true), 0);
  return { el, close };
}

/** Create a chart panel inside `container`. See the file header and the ChartPanel methods. */
// Unrealized P&L of a position at a price: { pnl, pct } (pct = return on margin) or null when it
// cannot be computed. Same formula as the paper ledger: (price - entry) x size x direction. Pure; tested.
export function positionPnl(pos, px) {
  if (!pos || !isNum(pos.entry) || !isNum(pos.size) || !isNum(px) || !(px > 0)) return null;
  const pnl = (px - pos.entry) * pos.size * (pos.side === 'short' ? -1 : 1);
  return { pnl, pct: isNum(pos.margin) && pos.margin > 0 ? (pnl / pos.margin) * 100 : null };
}
// Widen a visible price range [min, max] to include position levels that are reasonably close. Pure; tested.
export function positionRange(min, max, levels) {
  if (!isNum(min) || !isNum(max) || !(max > min)) return { min, max };
  const span = max - min;
  let lo = min, hi = max;
  for (const v of levels || []) {
    if (!isNum(v) || !(v > 0)) continue;
    if (v < min - 3 * span || v > max + 3 * span) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  return { min: lo, max: hi };
}
const fmtSigned = (v) => `${v >= 0 ? '+' : '−'}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function createChart(container, opts) { return new ChartPanel(container, opts || {}); }

class ChartPanel {
  /**
   * opts: { dataSource (required), id, linkGroup, onState, persist = !!id, state, key, tf,
   *         symbols: () => [{ key, label }] (suggestions for Compare), maxBars = 20000 }
   */
  constructor(container, opts) {
    if (!opts.dataSource) throw new Error('createChart: dataSource is required');
    this.ds = opts.dataSource; this.id = opts.id || null; this.linkGroup = opts.linkGroup || null;
    this.onState = opts.onState || null; this.persist = opts.persist ?? !!this.id; this.symbols = opts.symbols || null;
    this.maxBars = isNum(opts.maxBars) && opts.maxBars >= 100 ? Math.floor(opts.maxBars) : MAX_BARS;
    this.key = null; this.tf = '1h'; this.type = 'candles'; this.log = false; this.autoScale = true;
    this.bars = []; this.source = null; this.note = ''; this.dropNote = ''; this.complete = null; this.dec = 2;
    this.gap = null; this.gapNote = ''; this.capNote = ''; this.stateError = null; this._feedDown = false;
    this._liveBuf = null; this._tailBusy = false; this._tailQueued = null; this._tailTimer = null; this._lastTailAt = 0;
    this._indFrom = null; this._indAppended = false; this._indRaf = 0;
    this.inds = new Map(); this.compares = new Map(); this.alerts = []; this.alertLines = new Map();
    this.position = null; this.positionLines = []; this.levels = []; this.levelLines = []; this.markers = null;
    this.loadSeq = 0; this.loading = false; this.loadingOlder = false; this.noOlder = false; this.olderError = null;
    this.unsubLive = null; this.subError = null; this.lastLiveAt = 0; this.subscribedAt = 0; this.badLive = 0;
    this.hoverIndex = null; this._syncedT = null; this.destroyed = false; this.indSeq = 0; this.dataVersion = 0;
    this._stateTimer = null; this._restoring = false; this._restored = false; this._explicit = {};

    this._buildDom(container);
    this._buildChart();
    this._wire();
    if (this.linkGroup) { if (!groups.has(this.linkGroup)) groups.set(this.linkGroup, new Set()); groups.get(this.linkGroup).add(this); }

    // Restore: explicit state > saved state (ui:get chart:<id>) > defaults.
    const defaults = { key: opts.key || null, tf: opts.tf || '1h', indicators: [{ type: 'volume' }] };
    this.ready = (async () => {
      let st = opts.state || null;
      if (!st && this.persist && this.id) {
        // A failed read is shown in the header and stops saving for this chart, so the defaults
        // never overwrite settings that exist but could not be read.
        try { st = await readSaved(`chart:${this.id}`); } catch (e) { this.stateError = String(e?.message || e); }
      }
      if (this.destroyed) return;
      // setSymbol/setTimeframe calls made while the saved state was loading win over it.
      const merged = { ...defaults, ...(st && typeof st === 'object' ? st : {}), ...this._explicit };
      if (!merged.key && opts.key) merged.key = opts.key;
      this._restored = true;
      await this.setState(merged);
    })();
  }

  // =================================================================== DOM
  _buildDom(container) {
    const btn = (cls, text, title, onclick) => h(`button.axc-btn${cls}`, { type: 'button', title, onclick }, text);
    this.symEl = h('span.axc-sym', '—');
    this.tfBtns = {};
    this.tfRow = h('span.axc-tfs', TIMEFRAMES.map((tf) => (this.tfBtns[tf] = btn('.axc-tf', tf, `Timeframe ${tf}`, () => this.setTimeframe(tf)))));
    this.tfMenuBtn = btn('.axc-tfmenu', '1h ▾', 'Timeframe', () => this._menu(this.tfMenuBtn, TIMEFRAMES.map((tf) => [tf, tf]), (tf) => this.setTimeframe(tf), this.tf));
    this.typeBtn = btn('', 'Candles ▾', 'Chart type', () => this._menu(this._anchor(this.typeBtn), CHART_TYPES, (t) => this.setType(t), this.type));
    this.indBtn = btn('', 'INDICATORS ▾', 'Add an indicator', () => this._menu(this._anchor(this.indBtn), Object.entries(INDICATORS).map(([id, d]) => [id, d.title]), (t) => this.addIndicator({ type: t })));
    this.cmpBtn = btn('', 'COMPARE', 'Overlay another market (normalised %)', () => this._comparePopover());
    this.logBtn = btn('', 'LOG', 'Logarithmic price scale', () => this.setLog(!this.log));
    this.autoBtn = btn('', 'AUTO', 'Auto-scale the price axis (drag the axis to scale manually, double-click it to reset)', () => this.setAutoScale(!this.autoScale));
    this.alertBtn = btn('', 'ALERT', 'Set a price alert: click, then click a price level on the chart', () => this._armAlert(!this.alertArmed));
    this.drawBtn = btn('', 'DRAW', 'Show / hide the drawing toolbar', () => this._toggleTools());
    this.fullBtn = btn('', 'FULL', 'Fullscreen (Esc to exit)', () => this.toggleFullscreen());
    this.staleEl = h('span.axc-stale', { hidden: true });
    this.retryBtn = btn('.axc-retry', 'RETRY', 'Retry the live subscription / refill the missing bars', () => this._retryLive());
    this.retryBtn.hidden = true;
    // UI-1: controls that do not fit the header fold into this menu (see _fitHead); it is shown only then.
    this.moreBtn = btn('.axc-more', '⋯', 'More chart controls', () => this._moreMenu());
    this.moreBtn.hidden = true;
    this.fillEl = h('span.axc-fill');
    this.head = h('div.axc-head', this.symEl, this.tfRow, this.tfMenuBtn, h('span.axc-sep'), this.typeBtn, this.indBtn, this.cmpBtn, h('span.axc-sep'),
      this.logBtn, this.autoBtn, this.alertBtn, this.drawBtn, this.moreBtn, this.fillEl, this.staleEl, this.retryBtn, this.fullBtn);
    // Fold order: the first entry leaves the row first. The symbol, timeframe, status badge, RETRY and FULL never fold.
    this.foldable = [this.drawBtn, this.alertBtn, this.autoBtn, this.logBtn, this.cmpBtn, this.indBtn, this.typeBtn];
    this._headSig = '';

    this.toolsEl = h('div.axc-tools');
    this.lwEl = h('div.axc-lw');
    this.ohlcEl = h('div.axc-ohlc');
    this.srcEl = h('div.axc-src');
    this.mainLegend = h('div.axc-legend-main', this.ohlcEl, this.srcEl);
    this.legends = h('div.axc-legends', this.mainLegend);
    this.msgEl = h('div.axc-msg', { hidden: true });
    this.hintEl = h('div.axc-hint', { hidden: true });
    this.posEl = h('div.axc-pos', { hidden: true });
    this.stage = h('div.axc-stage', this.lwEl, this.legends, this.msgEl, this.hintEl, this.posEl);
    this.root = h('div.axc', { tabindex: '-1' }, this.head, h('div.axc-body', this.toolsEl, this.stage));
    container.appendChild(this.root);
  }

  _buildChart() {
    this.chart = lwCreateChart(this.lwEl, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: T.bg }, textColor: T.text, fontSize: 11, fontFamily: MONO,
        panes: { enableResize: true, separatorColor: T.border, separatorHoverColor: 'rgba(245,166,35,.22)' },
        attributionLogo: true,            // TradingView attribution, required by the library licence
      },
      grid: { vertLines: { color: T.grid }, horzLines: { color: T.grid } },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: T.cross, width: 1, style: LineStyle.Dashed, labelBackgroundColor: T.crossLabel },
        horzLine: { color: T.cross, width: 1, style: LineStyle.Dashed, labelBackgroundColor: T.crossLabel },
      },
      rightPriceScale: { borderColor: T.border, scaleMargins: { top: 0.08, bottom: 0.06 }, minimumWidth: 72 },
      timeScale: { borderColor: T.border, timeVisible: true, secondsVisible: false, rightOffset: 8, barSpacing: 7, minBarSpacing: 0.4 },
      localization: { locale: 'en-US', timeFormatter: (t) => fmtUtc(t * 1000, isSubMinute(this.tf)) },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: true },
      handleScale: { mouseWheel: true, pinch: true, axisPressedMouseMove: { time: true, price: true }, axisDoubleClickReset: { time: true, price: true } },
    });
    this.drawings = new DrawingLayer({
      stage: this.lwEl, toolbar: this.toolsEl, focusEl: this.root,
      adapter: {
        timeToX: (t) => this._timeToX(t),
        xToTime: (x, snap = true) => this._xToTime(x, snap),
        priceToY: (p) => (this.main ? this.main.priceToCoordinate(p) : null),
        yToPrice: (y) => (this.main ? this.main.coordinateToPrice(y) : null),
        paneSize: () => { try { return this.chart.paneSize(0); } catch { return { width: 0, height: 0 }; } },
        lastPrice: () => (this.bars.length ? this.bars[this.bars.length - 1].c : null),
        fmtPrice: (p) => fmtPx(p),
        setPanEnabled: (on) => this.chart.applyOptions({ handleScroll: { pressedMouseMove: on } }),
      },
    });
    this._makeMain();
  }

  _wire() {
    this._onCross = (p) => this._crosshair(p);
    this._onRange = (r) => this._rangeChanged(r);
    this._onClick = (p) => this._chartClick(p);
    this.chart.subscribeCrosshairMove(this._onCross);
    this.chart.timeScale().subscribeVisibleLogicalRangeChange(this._onRange);
    this.chart.subscribeClick(this._onClick);

    this._onKey = (e) => {
      if (this.drawings.handleKey(e)) { e.preventDefault(); e.stopPropagation(); return; }
      if (e.key !== 'Escape') return;
      const pop = this.root.querySelector('.axc-pop');
      if (pop) { pop._close(); e.stopPropagation(); } else if (this.alertArmed) { this._armAlert(false); e.stopPropagation(); } else if (this.root.classList.contains('axc-full')) { this.toggleFullscreen(); e.stopPropagation(); }
    };
    this.root.addEventListener('keydown', this._onKey);
    this.root.addEventListener('mousedown', () => { if (!this.root.contains(document.activeElement) || document.activeElement === document.body) this.root.focus({ preventScroll: true }); });
    this.stage.addEventListener('mouseleave', () => { this.hoverIndex = null; this._renderReadout(); this._renderLegendValues(); this._syncPeers(null); });
    // After a drag on the price axis the library switches auto-scale off: mirror that in the button.
    this.stage.addEventListener('mouseup', () => setTimeout(() => this._readAutoScale(), 0));
    this.stage.addEventListener('wheel', () => this._scheduleState(), { passive: true });
    // The attribution logo links to tradingview.com: open it in the system browser, never in-app.
    this.stage.addEventListener('click', (e) => {
      const a = e.target.closest && e.target.closest('a[href]');
      if (!a) return;
      e.preventDefault(); e.stopPropagation();
      if (/^https:\/\//i.test(a.href)) invoke('open:external', a.href).catch(() => {});
    }, true);

    this._ro = new ResizeObserver(() => { this._responsive(); this._layoutLegends(); });
    this._ro.observe(this.root);
    this._tick = setInterval(() => this._checkStale(), 1000);
    this._refreshTimer = setInterval(() => this._refreshExternal(), 5 * 60e3);
    this._offAlert = bus.on('alert', () => this._loadAlerts());
    this._offFeeds = this.ds.onFeeds ? this.ds.onFeeds(() => this._checkStale()) : null;
    this._responsive();
  }

  _responsive() {
    const w = this.root.clientWidth;
    this.root.classList.toggle('axc-narrow', w < 860);
    this.root.classList.toggle('axc-tiny', w < 520);
    if (this._toolsUser == null) this.root.classList.toggle('axc-notools', w < 520);
    if (w > 0) { setText(this.indBtn, headLabel('ind', w)); setText(this.cmpBtn, headLabel('cmp', w)); }
    this._fitHead();
  }
  // UI-1: a control folded into the "more" menu opens its own menu or popover from that button.
  _anchor(b) { return b.classList.contains('axc-folded') ? this.moreBtn : b; }
  // UI-1: keeps every header control reachable. Measures the row with nothing folded, then folds
  // the controls that do not fit (least important first) into the "more" menu. Runs only when
  // something that changes the row's width changed (size, labels, the status badge).
  _fitHead() {
    if (this.destroyed || !this.head || !this.head.isConnected) return;
    const headW = this.head.clientWidth;
    if (!(headW > 0)) return;
    const sig = [headW, this.symEl.textContent, this.tfMenuBtn.textContent, this.typeBtn.textContent, this.indBtn.textContent, this.staleEl.hidden ? '' : this.staleEl.textContent.length, this.retryBtn.hidden, this.root.classList.contains('axc-narrow'), this.root.classList.contains('axc-tiny'), this.root.classList.contains('axc-isstale')].join('|');
    if (sig === this._headSig) return;
    this._headSig = sig;
    // Always measured in the same state (nothing folded, separators shown), so the result is stable.
    for (const b of this.foldable) b.classList.remove('axc-folded');
    this.root.classList.remove('axc-hasmore', 'axc-nosep');
    this.moreBtn.hidden = false;
    const GAP = 2;
    const outer = (el) => {
      const cs = getComputedStyle(el);
      if (el.hidden || cs.display === 'none') return 0;
      return Math.max(el.getBoundingClientRect().width, el.scrollWidth || 0) + (parseFloat(cs.marginLeft) || 0) + (parseFloat(cs.marginRight) || 0) + GAP;
    };
    // Separators are decoration: they are dropped first, and never cost a control its place.
    let fixed = 0, seps = 0;
    for (const el of this.head.children) {
      if (el === this.fillEl || el === this.moreBtn || this.foldable.includes(el)) continue;
      if (el.classList.contains('axc-sep')) { seps += outer(el); continue; }
      // The status badge shrinks before anything overflows: reserve the width its text needs (up to its 46% cap).
      if (el === this.staleEl && !el.hidden) { const cs = getComputedStyle(el); fixed += Math.min(el.scrollWidth, headW * 0.46) + (parseFloat(cs.marginRight) || 0) + GAP; continue; }
      fixed += outer(el);
    }
    const cs = getComputedStyle(this.head);
    const avail = headW - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    const items = this.foldable.map(outer);
    const tight = fixed + seps + items.reduce((a, b) => a + b, 0) > avail;
    const n = tight ? headFoldCount(avail, fixed, items, outer(this.moreBtn)) : 0;
    this.root.classList.toggle('axc-nosep', tight);
    this.foldable.forEach((b, i) => b.classList.toggle('axc-folded', i < n));
    this.moreBtn.hidden = n === 0;
    this.moreBtn.title = n ? `More chart controls: ${this.foldable.slice(0, n).map((b) => b.textContent.replace(/\s*▾$/, '')).reverse().join(', ')}` : 'More chart controls';
    this.root.classList.toggle('axc-hasmore', n > 0);
  }
  _moreMenu() {
    const folded = this.foldable.filter((b) => b.classList.contains('axc-folded')).reverse();
    this._menu(this.moreBtn, folded.map((b, i) => [String(i), `${b.textContent.replace(/\s*▾$/, '')}${b.classList.contains('on') ? ' · ON' : ''}${b.disabled ? ' · unavailable' : ''}`]), (i) => { const b = folded[+i]; if (b && !b.disabled) b.click(); });
  }
  _toggleTools() {
    this._toolsUser = this.root.classList.contains('axc-notools');     // true = now shown
    this.root.classList.toggle('axc-notools', !this._toolsUser);
    this.drawBtn.classList.toggle('on', this._toolsUser);
    this._scheduleState();
  }

  _menu(anchor, items, onPick, current) {
    popover(this.root, anchor, (el, close) => {
      el.classList.add('axc-menu');
      for (const [id, label] of items) el.appendChild(h(`button.axc-mi${id === current ? '.on' : ''}`, { type: 'button', onclick: () => { close(); onPick(id); } }, label));
    });
  }

  // =================================================================== main series
  _priceFormat() { return { type: 'custom', minMove: 10 ** -this.dec, formatter: (p) => fmtPx(p) }; }
  // Price-derived values in their own pane (MACD, ATR, momentum) are differences, often near zero:
  // fixed decimals one finer than the instrument's price instead of magnitude-based precision.
  _paneDecimals() { return Math.min(8, this.dec + 1); }
  _paneFormat() { const d = this._paneDecimals(); return { type: 'custom', minMove: 10 ** -d, formatter: (v) => fmtFixed(v, d) }; }
  _seriesFormat(inst) {
    if (inst.def.format !== 'price') return VALUE_FORMATS[inst.def.format] || VALUE_FORMATS.number;
    return inst.pane === 'own' ? this._paneFormat() : this._priceFormat();
  }
  _fmtIndicator(inst, v) {
    if (!isNum(v)) return '—';
    if (inst.def.format === 'price') return inst.pane === 'own' ? fmtFixed(v, this._paneDecimals()) : fmtPx(v);
    return fmtValue(inst.def.format, v, fmtPx);
  }
  // Price precision is known once bars are loaded: push it to every series that shows prices.
  _applyFormats() {
    this.main.applyOptions({ priceFormat: this._priceFormat() });
    for (const inst of this.inds.values()) for (const s of Object.values(inst.series)) s.applyOptions({ priceFormat: this._seriesFormat(inst) });
    for (const c of this.compares.values()) c.series.applyOptions({ priceFormat: this._priceFormat() });
  }

  _makeMain() {
    const old = this.main;
    if (old) {
      try { old.detachPrimitive(this.drawings.primitive); } catch { /* not attached */ }
      for (const inst of this.inds.values()) if (inst.profile) { try { old.detachPrimitive(inst.profile); } catch { /* */ } }
      this.markers = null; this.alertLines.clear(); this.positionLines = []; this.levelLines = []; this.lastLine = null;
    }
    const common = { priceFormat: this._priceFormat(), priceLineStyle: LineStyle.Dotted };     // line + axis label take the last bar's colour
    const t = this.type;
    // The new series is added before the old one is removed: removing the only series of pane 0
    // first would make the library delete that pane (and shift the indicator panes up).
    if (t === 'line') this.main = this.chart.addSeries(LineSeries, { ...common, color: T.line, lineWidth: 2, crosshairMarkerRadius: 3 }, 0);
    else if (t === 'area') this.main = this.chart.addSeries(AreaSeries, { ...common, lineColor: T.line, lineWidth: 1, topColor: 'rgba(58,96,190,.55)', bottomColor: 'rgba(24,40,92,.28)', crosshairMarkerRadius: 3 }, 0);
    else if (t === 'bar') this.main = this.chart.addSeries(BarSeries, { ...common, upColor: T.up, downColor: T.down, thinBars: false }, 0);
    else {
      this.main = this.chart.addSeries(CandlestickSeries, {
        ...common, upColor: T.up, downColor: T.down, borderVisible: false, wickUpColor: T.up, wickDownColor: T.down,
        // Heikin-Ashi closes are derived values: the price line shows the real last trade instead.
        ...(t === 'heikin' ? { priceLineVisible: false, lastValueVisible: false } : {}),
      }, 0);
    }
    if (old) this.chart.removeSeries(old);
    this.main.attachPrimitive(this.drawings.primitive);
    for (const inst of this.inds.values()) if (inst.profile) this.main.attachPrimitive(inst.profile);
    // Keep volume behind the price series and overlays above it.
    try {
      let order = 0;
      for (const inst of this.inds.values()) if (inst.type === 'volume' && inst.pane === 'main') for (const s of Object.values(inst.series)) s.setSeriesOrder(order++);
      this.main.setSeriesOrder(order);
    } catch (e) { console.warn('[chart] series order', e); }
    if (this.bars.length) this.main.setData(this._mainData());
    this._applyScale();
    this._drawAlertLines(); this._drawPosition(); this._drawLevels(); this._updateLastLine();
  }

  _mainPoint(i) {
    const b = this.type === 'heikin' ? this.ha[i] : this.bars[i];
    const time = sec(b.t);
    return this.type === 'line' || this.type === 'area' ? { time, value: b.c } : { time, open: b.o, high: b.h, low: b.l, close: b.c };
  }
  _mainData() {
    this.ha = this.type === 'heikin' ? heikinAshi(this.bars) : [];
    const out = new Array(this.bars.length);
    for (let i = 0; i < out.length; i++) out[i] = this._mainPoint(i);
    return out;
  }
  _updateLastLine() {
    if (this.type !== 'heikin' || !this.bars.length) { if (this.lastLine) { try { this.main.removePriceLine(this.lastLine); } catch { /* */ } this.lastLine = null; } return; }
    const b = this.bars[this.bars.length - 1];
    const o = { price: b.c, color: b.c >= b.o ? T.up : T.down, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: 'LAST' };
    if (this.lastLine) this.lastLine.applyOptions(o); else this.lastLine = this.main.createPriceLine(o);
  }

  _applyScale() {
    const comparing = this.compares.size > 0;
    const mode = comparing ? PriceScaleMode.Percentage : this.log ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal;
    this.chart.priceScale('right', 0).applyOptions({ mode, autoScale: this.autoScale });
    this.logBtn.classList.toggle('on', this.log && !comparing);
    this.logBtn.disabled = comparing;
    this.logBtn.title = comparing ? 'Log scale is not available while comparing (the axis shows % change)' : 'Logarithmic price scale';
    this.autoBtn.classList.toggle('on', this.autoScale);
  }
  _readAutoScale() {
    if (this.destroyed) return;
    let on;
    try { on = this.chart.priceScale('right', 0).options().autoScale; } catch { return; }
    if (on !== this.autoScale) { this.autoScale = on; this.autoBtn.classList.toggle('on', on); }
    this._layoutLegends();
    this._scheduleState();
  }

  // =================================================================== time <-> x (for drawings and fills)
  _xOfLogical(lg) {
    const ts = this.chart.timeScale(), a = Math.floor(lg);
    const xa = ts.logicalToCoordinate(a);
    if (xa == null) return null;
    if (a === lg) return xa;
    const xb = ts.logicalToCoordinate(a + 1);
    return xb == null ? null : xa + (lg - a) * (xb - xa);
  }
  _logicalOfX(x) {
    const ts = this.chart.timeScale(), x0 = ts.logicalToCoordinate(0), x1 = ts.logicalToCoordinate(1);
    if (x0 == null || x1 == null || x1 === x0) return null;
    return (x - x0) / (x1 - x0);
  }
  _timeToX(t) { const lg = timeToLogical(this.bars, t, tfMs(this.tf)); return lg == null ? null : this._xOfLogical(lg); }
  _xToTime(x, snap) {
    let lg = this._logicalOfX(x);
    if (lg == null) return null;
    if (snap) lg = Math.round(lg);
    return logicalToTime(this.bars, lg, tfMs(this.tf));
  }
  // Open time of the bar k steps after the last loaded bar (future slots for displaced plots).
  _futureTime(k) { return this._nextT(this.bars[this.bars.length - 1].t, k); }
  // Venues disagree on '1M': calendar months (aggregated spot bars) or fixed 30-day buckets
  // (Hyperliquid candleSnapshot, observed 2026-11-03 -> 2026-12-03). Follow the loaded bars.
  _nextT(t, k = 1) {
    const n = this.bars.length;
    if (this.tf === '1M' && n >= 2 && this.bars[n - 1].t - this.bars[n - 2].t === tfMs('1M')) return t + k * tfMs('1M');
    return nextBarTime(t, this.tf, k);
  }

  // =================================================================== loading
  setSymbol(key) {
    if (!isValidKey(key)) throw new Error(`invalid market key: ${key}`);
    if (!this._restored) { this._explicit.key = key; return this.ready; }
    if (key === this.key) return this.ready;
    this.key = key;
    this.autoScale = true; this._applyScale();   // a manual range belongs to the previous market's prices
    this.removeCompare(key);
    this.drawings.load(key);
    this._loadAlerts();
    this._scheduleState();
    return this._reload();
  }
  setTimeframe(tf) {
    if (!TIMEFRAMES.includes(tf)) throw new Error(`invalid timeframe: ${tf}`);
    if (!this._restored) { this._explicit.tf = tf; return this.ready; }
    if (tf === this.tf) return this.ready;
    this.tf = tf;
    this.autoScale = true; this._applyScale();
    this._scheduleState();
    return this._reload();
  }

  _header() {
    const pk = parseKey(this.key);
    const venue = this.source?.venue || pk?.venueName || '—', market = this.source?.market || pk?.label || '—';
    setText(this.symEl, `${venue} · ${market}`);
    this.symEl.title = this.key || '';
    for (const [tf, b] of Object.entries(this.tfBtns)) b.classList.toggle('on', tf === this.tf);
    setText(this.tfMenuBtn, `${this.tf} ▾`);
    setText(this.typeBtn, `${(CHART_TYPES.find((c) => c[0] === this.type) || [])[1] || this.type} ▾`);
    this._fitHead();
    const parts = [];
    if (this.source?.feed) parts.push(this.source.feed);
    // The engine puts the same note in source.note and in the response's top-level note: show it once.
    const srcNote = String(this.source?.note || ''), note = String(this.note || '');
    if (srcNote) parts.push(srcNote);
    if (note) {
      if (!srcNote || (!srcNote.includes(note) && !note.includes(srcNote))) parts.push(note);
      else if (note.length > srcNote.length) parts[parts.length - 1] = note;       // the longer one contains the other
    }
    if (this.dropNote) parts.push(this.dropNote);
    if (this.complete === false) parts.push('PARTIAL HISTORY');
    if (this.gapNote) parts.push(this.gapNote);
    if (this.capNote) parts.push(this.capNote);
    if (this.stateError) parts.push(`saved chart settings could not be read (${this.stateError}); changes to this chart are not being saved`);
    // Venues can return bars from before the market traded there (Hyperliquid: n = 0 trades, v = 0).
    // Say so instead of letting them pass as traded history.
    let k = 0;
    while (k < this.bars.length && this.bars[k].n === 0 && !(this.bars[k].v > 0)) k++;
    if (k > 0) parts.push(k < this.bars.length ? `${k} bars before ${fmtUtc(this.bars[k].t).slice(0, 10)} have no trades on this venue (n=0, no volume)` : 'no bar in view has trades on this venue (n=0)');
    if (this.type === 'heikin') parts.push('Heikin-Ashi candles are derived; O/H/L/C readout shows real prices');
    if (this.compares.size) parts.push('axis: % change from the first visible bar');
    if (this.olderError) parts.push(`older history failed: ${this.olderError}`);
    const txt = parts.length ? `src: ${parts.join(' · ')}` : '';
    setText(this.srcEl, txt); this.srcEl.title = txt;
  }

  _message(text, retry) {
    this.msgEl.replaceChildren();
    this.msgEl.hidden = !text;
    if (!text) return;
    this.msgEl.appendChild(h('span', text));
    if (retry) this.msgEl.appendChild(h('button.axc-btn', { type: 'button', onclick: () => this._reload() }, 'RETRY'));
  }

  async _reload() {
    const seq = ++this.loadSeq;
    this._stopLive();
    for (const c of this.compares.values()) { if (c.unsub) { c.unsub(); c.unsub = null; } }
    clearTimeout(this._tailTimer);
    this._tailTimer = null; this._tailQueued = null; this._lastTailAt = 0;
    if (this._indRaf) { cancelAnimationFrame(this._indRaf); this._indRaf = 0; }
    this._indFrom = null; this._indAppended = false;
    this.bars = []; this.ha = []; this.source = null; this.note = ''; this.dropNote = ''; this.complete = null;
    this.gap = null; this.gapNote = ''; this.capNote = ''; this._feedDown = false;
    this.noOlder = false; this.olderError = null; this.subError = null; this.lastLiveAt = 0; this.hoverIndex = null; this.badLive = 0; this._syncedT = null;
    this.chart.applyOptions({ timeScale: { secondsVisible: isSubMinute(this.tf) } });
    this._header();
    if (!this.key) { this._applyAll(); this._message('No market selected'); this._checkStale(); return; }
    this.loading = true;
    // Clear the previous market's/timeframe's series now: they must never sit under the new header
    // while its history loads.
    this._applyAll();
    this._message(`Loading ${this.key} ${this.tf}…`);
    const key = this.key, tf = this.tf;
    // Subscribe first and buffer live bars until history lands: a bar that closes while the request
    // is in flight then still gets its final values (the REST snapshot may hold a partial copy).
    this._liveBuf = [];
    this._startLive(seq, key, tf);
    let res;
    try { res = await this.ds.history(key, tf, { limit: PAGE }); }
    catch (e) {
      if (seq !== this.loadSeq || this.destroyed) return;
      this.loading = false;
      this._stopLive();
      this._applyAll();
      this._message(`History unavailable for ${key} ${tf}: ${e?.message || e}`, true);
      this._checkStale();
      return;
    }
    if (seq !== this.loadSeq || this.destroyed) return;
    this.loading = false;
    const { bars, dropped } = cleanBars(res.bars);
    // Buffered live bars older than the last REST bar are superseded by the snapshot (requested
    // after the subscription); the rest are merged by the same rules as a tail refetch.
    const buf = this._liveBuf || [];
    this._liveBuf = null;
    const lastRestT = bars.length ? bars[bars.length - 1].t : -Infinity;
    const fresh = buf.filter((b) => b.t >= lastRestT);
    if (fresh.length) { mergeBars(bars, fresh); this.lastLiveAt = Date.now(); }
    if (bars.length > this.maxBars) { bars.splice(0, bars.length - this.maxBars); this.noOlder = true; this.capNote = this._capText(); }
    this.bars = bars; this.source = res.source; this.complete = res.complete; this.note = res.note;
    this.dropNote = dropped ? `${dropped} malformed/duplicate rows dropped` : '';
    if (bars.length) this.dec = decimalsFor(bars[bars.length - 1].c);
    this._applyFormats();
    this._applyAll();
    this.chart.timeScale().scrollToPosition(8, false);
    this._header();
    this._message(bars.length ? '' : `No bars yet for ${key} ${tf}${res.note ? ` — ${res.note}` : ''}`);
    for (const c of this.compares.values()) this._loadCompare(c);
    this._refreshExternal();
    // A live bar more than one bucket past the snapshot's last bar: the snapshot lagged, refill.
    const firstLive = fresh.length && isNum(lastRestT) ? bars.find((b) => b.t > lastRestT) : null;
    if (firstLive && !isSubMinute(tf) && firstLive.t > this._nextT(lastRestT)) this._refetchTail(lastRestT, 'gap');
    this._checkStale();
  }

  // Live bars. The subscription is reference-counted inside the data source.
  _startLive(seq, key, tf) {
    this.subscribedAt = Date.now();
    this.subError = null;
    const onBar = (bar) => {
      if (seq !== this.loadSeq || this.destroyed) return;
      if (this._liveBuf) { if (this._liveBuf.length < 50000) this._liveBuf.push(bar); return; }
      this._onBar(bar);
    };
    const unsub = this.ds.subscribe(key, tf, onBar);
    this.unsubLive = unsub;
    if (unsub && unsub.ready) {
      unsub.ready.then((r) => {
        if (seq !== this.loadSeq || this.destroyed || this.unsubLive !== unsub) return;
        if (r && r.ok === false) { this.subError = r.error || 'subscription refused'; this._checkStale(); }
      });
    }
  }
  _stopLive() {
    if (this.unsubLive) { this.unsubLive(); this.unsubLive = null; }
    this._liveBuf = null;
  }
  // RETRY next to the badge: a refused subscription subscribes again (the data source asks the
  // engine anew); an unfilled gap is refetched, or the chart reloads when the gap is too long.
  _retryLive() {
    if (!this.key || this.loading) return;
    if (this.subError || !this.unsubLive) {
      this._stopLive();
      this._startLive(this.loadSeq, this.key, this.tf);
      if (this.bars.length) { this._lastTailAt = 0; this._refetchTail(this.bars[this.bars.length - 1].t, 'resubscribe'); }
    } else if (this.gap && this.gap.reload) this._reload();
    else if (this.gap) { this._lastTailAt = 0; this._refetchTail(this.gap.from, 'retry'); }
    this._checkStale();
  }

  // Keep the same bars on screen across a setData that inserts or removes bars before / inside the view.
  _keepView(oldBars, fn) {
    const ts = this.chart.timeScale(), r = ts.getVisibleLogicalRange(), step = tfMs(this.tf);
    const t0 = r && oldBars.length ? logicalToTime(oldBars, r.from, step) : null, t1 = r && oldBars.length ? logicalToTime(oldBars, r.to, step) : null;
    if (fn() === false) return;                     // nothing changed
    if (t0 == null || t1 == null || !this.bars.length) return;
    const from = timeToLogical(this.bars, t0, step), to = timeToLogical(this.bars, t1, step);
    if (isNum(from) && isNum(to) && to > from) ts.setVisibleLogicalRange({ from, to });
  }

  // Push the whole bar array into every series (initial load, older page, late insert).
  _applyAll() {
    this.dataVersion++;
    if (this._indRaf) { cancelAnimationFrame(this._indRaf); this._indRaf = 0; }
    this._indFrom = null; this._indAppended = false;
    this.main.setData(this._mainData());
    for (const inst of this.inds.values()) this._calcIndicator(inst, 'full');
    for (const c of this.compares.values()) this._applyCompare(c);
    this._updateLastLine(); this._drawPosition();
    this._renderReadout(); this._renderLegendValues();
    this._layoutLegends();
  }

  _capText() { return `in-memory limit of ${this.maxBars.toLocaleString('en-US')} bars reached: older history is not kept (use a higher timeframe)`; }

  async _loadOlder() {
    if (this.loadingOlder || this.noOlder || this.loading || !this.bars.length) return;
    if (this.bars.length >= this.maxBars) { this.noOlder = true; this.capNote = this._capText(); this._header(); return; }
    this.loadingOlder = true;
    const seq = this.loadSeq, key = this.key, tf = this.tf, before = this.bars[0].t;
    try {
      const res = await this.ds.history(key, tf, { before, limit: PAGE });
      if (seq !== this.loadSeq || this.destroyed) return;
      let older = cleanBars(res.bars).bars.filter((b) => b.t < before);
      this.olderError = null;
      if (!older.length) { this.noOlder = true; return; }       // start of available history
      const room = this.maxBars - this.bars.length;
      if (older.length > room) { older = older.slice(older.length - room); this.noOlder = true; this.capNote = this._capText(); }
      this.bars = prependBars(this.bars, older);
      this._applyAll();
      for (const c of this.compares.values()) this._loadCompare(c, true);
    } catch (e) {
      if (seq !== this.loadSeq || this.destroyed) return;
      this.olderError = String(e?.message || e);
      this._olderRetryAt = Date.now() + 5000;                  // do not hammer a failing source
    } finally {
      this.loadingOlder = false;
      if (seq === this.loadSeq && !this.destroyed) this._header();
    }
  }

  // Live growth (86,400 bars a day on 1s) is bounded: past the limit the oldest bars are released,
  // in batches and only while the user is not looking at them.
  _trimOld() {
    const n = this.bars.length, batch = Math.max(10, Math.min(2000, Math.floor(this.maxBars / 10)));
    if (n <= this.maxBars + batch) return false;
    const drop = n - this.maxBars;
    const r = this.chart.timeScale().getVisibleLogicalRange();
    if (r && r.from < drop + 20) return false;
    const old = this.bars;
    this._keepView(old, () => {
      this.bars = old.slice(drop);
      const first = this.bars[0].t;
      for (const c of this.compares.values()) { c.bars = c.bars.filter((b) => b.t >= first); c.byT = new Map(c.bars.map((b) => [b.t, b.c])); }
      this.noOlder = true; this.capNote = this._capText();
      this._applyAll();
    });
    this._header();
    return true;
  }

  _rangeChanged(range) {
    if (!range) return;
    if (range.from < 40 && !(this.olderError && Date.now() < this._olderRetryAt)) this._loadOlder();
    for (const inst of this.inds.values()) if (inst.profile) inst.profile.dirty();
    if (this.hoverIndex == null && this.compares.size) this._renderLegendValues();
  }

  // =================================================================== live updates
  _onBar(bar) {
    const n0 = this.bars.length;
    const prevT = n0 ? this.bars[n0 - 1].t : null;
    const expectT = n0 ? this._nextT(prevT) : null;
    const r = applyLiveBar(this.bars, bar);
    if (r.kind === 'ignored') { if (!this.badLive++) console.warn('[chart] malformed live bar ignored', bar); return; }
    this.lastLiveAt = Date.now();
    this.dataVersion++;
    const n = this.bars.length;
    if (n === 1) { this.dec = decimalsFor(bar.c); this._applyFormats(); this._message(''); }
    // A live bar more than one bucket past the last loaded bar means the stream skipped buckets
    // (reconnect, sleep, dropped messages): fetch the hole from REST instead of drawing across it.
    // Trade-built sub-minute bars legitimately skip buckets without trades.
    if (r.kind === 'append' && expectT != null && bar.t > expectT && !isSubMinute(this.tf)) this._refetchTail(prevT, 'gap');
    try {
      if (r.kind === 'insert') { this._applyAll(); return; }
      if (this.type === 'heikin') {
        // HA candles depend on the previous HA candle: only the last one changes on update/append.
        if (r.kind === 'historical') this.main.setData(this._mainData());
        else {
          this.ha.length = n;
          this.ha[n - 1] = heikinAshiStep(n > 1 ? this.ha[n - 2] : null, this.bars[n - 1]);
          this.main.update(this._mainPoint(n - 1));
        }
      } else this.main.update(this._mainPoint(r.index), r.kind === 'historical');
      // From the series' current last point: the updated bar, or the one before an appended bar.
      this._queueIndicators(r.kind === 'historical' ? 0 : r.kind === 'append' ? r.index - 1 : r.index, r.kind === 'append');
      for (const c of this.compares.values()) this._tailCompare(c);
      if (this.position) this._updatePositionPnl();
    } catch (e) {
      // A series refused the incremental update (e.g. out-of-order time): rebuild from the array.
      console.warn('[chart] incremental update failed, rebuilding series', e);
      this._applyAll();
    }
    this._updateLastLine();
    if (r.kind === 'append') this._trimOld();
    if (this.hoverIndex == null || this.hoverIndex >= this.bars.length - 1) this._renderReadout();
    this._checkStale();
  }

  // Indicator recalculation for live ticks is coalesced to one pass per animation frame.
  _queueIndicators(from, appended) {
    this._indFrom = this._indFrom == null ? from : Math.min(this._indFrom, from);
    if (appended) this._indAppended = true;
    if (!this._indRaf) this._indRaf = requestAnimationFrame(() => this._flushIndicators());
  }
  _flushIndicators() {
    this._indRaf = 0;
    const from = this._indFrom, appended = this._indAppended;
    this._indFrom = null; this._indAppended = false;
    if (from == null || this.destroyed) return;
    const n = this.bars.length;
    const full = from <= 0 || n - from > 64;
    for (const inst of this.inds.values()) this._calcIndicator(inst, full ? 'full' : 'tail', { from, appended });
    if (this.hoverIndex == null || this.hoverIndex >= n - 1) this._renderLegendValues();
  }

  /**
   * Refetch the bars from `fromT` to now over REST and merge them (gap in the live stream, feed
   * reconnect, resubscribe). Spaced at least TAIL_REFETCH_GAP_MS apart; requests arriving in
   * between are merged into one. A gap that cannot be refilled stays on the badge with RETRY.
   */
  async _refetchTail(fromT, reason) {
    if (!this.key || !isNum(fromT)) return;
    const queue = () => { this._tailQueued = { fromT: Math.min(fromT, this._tailQueued?.fromT ?? Infinity), reason }; };
    if (this._tailBusy) { queue(); return; }
    const wait = this._lastTailAt + TAIL_REFETCH_GAP_MS - Date.now();
    if (wait > 0) {
      queue();
      if (!this._tailTimer) this._tailTimer = setTimeout(() => { this._tailTimer = null; const q = this._tailQueued; this._tailQueued = null; if (q) this._refetchTail(q.fromT, q.reason); }, wait);
      return;
    }
    this._tailBusy = true; this._lastTailAt = Date.now();
    const seq = this.loadSeq, key = this.key, tf = this.tf, step = tfMs(tf);
    const limit = Math.min(PAGE, Math.max(3, Math.ceil((Date.now() - fromT) / step) + 2));
    this.gap = { from: Math.min(fromT, this.gap?.from ?? Infinity), reason, busy: true, error: null, reload: false };
    this._checkStale();
    try {
      const res = await this.ds.history(key, tf, { limit });
      if (seq !== this.loadSeq || this.destroyed) return;
      const all = cleanBars(res.bars).bars;
      const got = all.filter((b) => b.t >= fromT);
      const old = this.bars.slice();
      let m = { replaced: 0, inserted: 0, appended: 0 };
      this._keepView(old, () => {
        m = mergeBars(this.bars, got);
        if (!(m.replaced || m.inserted || m.appended)) return false;
        this._applyAll();
        return true;
      });
      // Complete when the response reaches back to fromT, or holds fewer bars than asked (the venue
      // has no more in that window: buckets without trades on venues that omit them).
      const complete = (all.length && all[0].t <= fromT) || all.length < limit;
      const added = m.inserted + m.appended;
      if (added) this.gapNote = `${added} bar${added === 1 ? '' : 's'} refilled from REST after ${reason === 'gap' ? 'a gap in the live stream' : reason === 'reconnect' ? 'a feed reconnect' : 'a resubscribe'} at ${fmtTime(fromT)} UTC`;
      this.gap = complete ? null : { from: fromT, reason, busy: false, reload: true, error: `the gap is longer than ${PAGE} bars` };
    } catch (e) {
      if (seq !== this.loadSeq || this.destroyed) return;
      this.gap = { from: fromT, reason, busy: false, reload: false, error: String(e?.message || e) };
    } finally {
      this._tailBusy = false;
      if (seq === this.loadSeq && !this.destroyed) {
        this._header(); this._checkStale();
        const q = this._tailQueued;
        if (q && !this._tailTimer) { this._tailQueued = null; this._refetchTail(q.fromT, q.reason); }
      }
    }
  }

  _checkStale() {
    if (this.destroyed) return;
    let text = '', level = 'warn', retry = false;
    const now = Date.now();
    const feed = this.key && this.ds.feedState ? this.ds.feedState(this.key) : null;
    const feedLive = !feed || feed.state === 'live';
    // A feed that comes back after an outage: the stream does not replay missed bars, so refetch the tail.
    if (feed && !feedLive && this.bars.length && !this.loading) this._feedDown = true;
    else if (feedLive && this._feedDown) { this._feedDown = false; if (this.bars.length) this._refetchTail(this.bars[this.bars.length - 1].t, 'reconnect'); }
    const since = feed && feed.lastMsgAt ? ` · last msg ${fmtAge(feed.lastMsgAt, now)} ago` : '';
    if (this.subError) { text = `NOT SUBSCRIBED: ${this.subError}`; level = 'bad'; retry = true; }
    else if (this.gap && !this.gap.busy && this.gap.error) { text = `BARS MISSING SINCE ${fmtTime(this.gap.from)} UTC: ${this.gap.error}`; level = 'bad'; retry = true; }
    else if (feed && !feedLive) {
      const st = feed.state === 'connecting' ? (feed.lastMsgAt ? 'RECONNECTING' : 'CONNECTING') : String(feed.state || 'unknown').toUpperCase();
      text = `FEED ${st}${since}`; level = 'bad';
    } else if (this.gap && this.gap.busy) text = `REFILLING BARS SINCE ${fmtTime(this.gap.from)} UTC`;
    else if (this.key && !this.loading && this.unsubLive) {
      const quiet = now - (this.lastLiveAt || this.subscribedAt);
      if (quiet > 60e3) {
        const last = this.bars.length ? this.bars[this.bars.length - 1].t : 0;
        text = this.lastLiveAt ? `NO UPDATES ${fmtAge(this.lastLiveAt, now)}` : `NO LIVE BARS ${fmtAge(this.subscribedAt, now)}`;
        if (last) text += ` · last bar ${fmtTime(last)} UTC`;
      }
    }
    this.staleEl.hidden = !text;
    setText(this.staleEl, text);
    this.staleEl.title = text;
    this.staleEl.classList.toggle('bad', level === 'bad');
    this.retryBtn.hidden = !retry;
    this.root.classList.toggle('axc-isstale', !!text);
    this._fitHead();   // UI-1: the badge takes room: fold what no longer fits so RETRY and FULL stay in view
  }

  // =================================================================== indicators
  /** addIndicator({ type, params, color, colors, pane: 'main' | 'own', visible }) -> id */
  addIndicator(spec) {
    const def = INDICATORS[spec && spec.type];
    if (!def) throw new Error(`unknown indicator: ${spec && spec.type}`);
    const id = spec.id && !this.inds.has(spec.id) ? String(spec.id) : `i${++this.indSeq}_${spec.type}`;
    const colors = {};
    for (const p of def.plots) colors[p.key] = (spec.colors && /^#[0-9a-f]{6}$/i.test(spec.colors[p.key] || '') && spec.colors[p.key]) || p.color;
    if (spec.color && /^#[0-9a-f]{6}$/i.test(spec.color)) colors[def.plots[0].key] = spec.color;
    const inst = {
      id, type: spec.type, def, params: indicatorParams(spec.type, spec.params), colors,
      pane: def.special ? 'main' : spec.pane === 'main' || spec.pane === 'own' ? spec.pane : def.overlay ? 'main' : 'own',
      visible: spec.visible !== false, series: {}, vals: {}, shift: {}, guides: [], ext: {}, stretch: isNum(spec.stretch) ? spec.stretch : null,
    };
    this.inds.set(id, inst);
    this._mountIndicator(inst);
    this._loadExternal(inst);
    this._calcIndicator(inst, 'full');
    this._layoutLegends(); this._renderLegendValues();
    this._scheduleState();
    return id;
  }

  /** updateIndicator(id, { params, color, colors, visible, pane }) */
  updateIndicator(id, patch = {}) {
    const inst = this.inds.get(id);
    if (!inst) return false;
    const remount = patch.pane && patch.pane !== inst.pane && !inst.def.special && (patch.pane === 'main' || patch.pane === 'own');
    if (patch.params) inst.params = indicatorParams(inst.type, { ...inst.params, ...patch.params });
    if (patch.color && /^#[0-9a-f]{6}$/i.test(patch.color)) inst.colors[inst.def.plots[0].key] = patch.color;
    if (patch.colors) for (const p of inst.def.plots) if (/^#[0-9a-f]{6}$/i.test(patch.colors[p.key] || '')) inst.colors[p.key] = patch.colors[p.key];
    if (typeof patch.visible === 'boolean') inst.visible = patch.visible;
    if (remount) { this._unmountIndicator(inst); inst.pane = patch.pane; this._mountIndicator(inst); }
    else this._styleIndicator(inst);
    if (patch.params && inst.def.needs === 'funding') this._loadExternal(inst);
    this._calcIndicator(inst, 'full');
    this._layoutLegends(); this._renderLegendValues();
    this._scheduleState();
    return true;
  }

  removeIndicator(id) {
    const inst = this.inds.get(id);
    if (!inst) return false;
    this._unmountIndicator(inst);
    this.inds.delete(id);
    this._layoutLegends();
    this._scheduleState();
    return true;
  }

  _plotOptions(inst, plot, own) {
    const base = { priceLineVisible: false, lastValueVisible: own && plot.kind === 'line', visible: inst.visible && plotOn(inst, plot), crosshairMarkerVisible: false };
    const format = this._seriesFormat(inst);
    if (plot.kind === 'hist') return { ...base, priceFormat: format, color: inst.colors[plot.key], base: 0 };
    return { ...base, priceFormat: format, color: inst.colors[plot.key], lineWidth: 1, lineStyle: plot.style === 'dashed' ? LineStyle.Dashed : LineStyle.Solid };
  }

  _mountIndicator(inst) {
    const def = inst.def, own = inst.pane === 'own';
    if (def.special === 'profile') {
      inst.profile = new ProfilePrimitive(this, inst);
      this.main.attachPrimitive(inst.profile);
    } else {
      const paneIndex = own ? this.chart.panes().length : 0;
      const scaleId = own ? 'right' : def.scale === 'volume' ? `v-${inst.id}` : def.format === 'price' && def.overlay ? 'right' : `o-${inst.id}`;
      for (const plot of def.plots) {
        const opts = { ...this._plotOptions(inst, plot, own), priceScaleId: scaleId };
        if (def.range && plot === def.plots[0]) opts.autoscaleInfoProvider = () => ({ priceRange: { minValue: def.range[0], maxValue: def.range[1] } });
        inst.series[plot.key] = this.chart.addSeries(plot.kind === 'hist' ? HistogramSeries : LineSeries, opts, paneIndex);
      }
      if (!own && scaleId !== 'right') {
        const vol = def.scale === 'volume';
        this.chart.priceScale(scaleId, 0).applyOptions({ scaleMargins: vol ? { top: 0.82, bottom: 0 } : { top: 0.7, bottom: 0.02 } });
        if (vol) { try { let o = 0; for (const s of Object.values(inst.series)) s.setSeriesOrder(o++); } catch { /* order is cosmetic */ } }
      }
      const first = inst.series[def.plots[0].key];
      for (const g of def.guides || []) inst.guides.push(first.createPriceLine({ price: g.value, color: g.color, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: false }));
      if (def.fill) { inst.fill = new BandFill(this, inst, def.fill); inst.series[def.fill.a].attachPrimitive(inst.fill); }
      if (own) {
        const panes = this.chart.panes();
        try { panes[0].setStretchFactor(Math.max(panes[0].getStretchFactor(), 3.2)); if (inst.stretch) first.getPane().setStretchFactor(inst.stretch); } catch { /* cosmetic */ }
      }
    }
    this._buildLegendRow(inst);
  }

  _unmountIndicator(inst) {
    if (inst.profile) { try { this.main.detachPrimitive(inst.profile); } catch { /* */ } inst.profile = null; }
    for (const s of Object.values(inst.series)) { try { this.chart.removeSeries(s); } catch (e) { console.warn('[chart] removeSeries', e); } }
    inst.series = {}; inst.guides = []; inst.fill = null;
    if (inst.row) { inst.row.remove(); inst.row = null; }
  }

  _styleIndicator(inst) {
    for (const plot of inst.def.plots) {
      const s = inst.series[plot.key];
      if (s) s.applyOptions({ color: inst.colors[plot.key], visible: inst.visible && plotOn(inst, plot) });
    }
    if (inst.profile) inst.profile.dirty(true);
    if (inst.fill) inst.fill.update();
    if (inst.row) inst.row.classList.toggle('off', !inst.visible);
    for (const plot of inst.def.plots) { const el = inst.valEls && inst.valEls[plot.key]; if (el) el.style.color = inst.colors[plot.key]; }
    setText(inst.nameEl, inst.def.label(inst.params));
  }

  // Colour of one histogram column.
  _histColor(inst, plot, i, v) {
    const custom = inst.colors[plot.key] !== plot.color ? inst.colors[plot.key] : null;
    if (custom) return withAlpha(custom, 0.6);
    if (plot.upDown) { const b = this.bars[i]; return b.c >= b.o ? T.upDim : T.downDim; }
    if (plot.signed) return v >= 0 ? 'rgba(22,199,132,.7)' : 'rgba(234,57,67,.7)';
    return withAlpha(plot.color, 0.6);
  }

  // Point j of a plot on the time axis. j may run past the last bar for forward-displaced plots.
  _plotPoint(inst, plot, j) {
    const n = this.bars.length, sh = inst.shift[plot.key] || 0, i = j - sh;
    const time = sec(j < n ? this.bars[j].t : this._futureTime(j - (n - 1)));
    const v = i >= 0 && i < n ? inst.vals[plot.key]?.[i] : null;
    if (!isNum(v)) return { time };
    return plot.kind === 'hist' ? { time, value: v, color: this._histColor(inst, plot, i, v) } : { time, value: v };
  }
  _plotData(inst, plot) {
    const n = this.bars.length, sh = inst.shift[plot.key] || 0;
    const len = n ? n + Math.max(0, sh) : 0, out = new Array(len);
    for (let j = 0; j < len; j++) out[j] = this._plotPoint(inst, plot, j);
    return out;
  }

  // mode: 'full' (setData) or 'tail' with { from, appended }: bars from index `from` on changed,
  // and new bars were appended (live ticks, coalesced per frame by _flushIndicators).
  _calcIndicator(inst, mode, tail = {}) {
    const def = inst.def, n = this.bars.length;
    if (inst.profile) { inst.profile.dirty(true); return; }
    const step = tfMs(this.tf);
    const ext = {};
    if (def.needs === 'funding' && inst.ext.points) ext.funding = alignSeries(this.bars, inst.ext.points, step, 'sum');
    if (def.needs === 'oi' && inst.ext.points) ext.oi = alignSeries(this.bars, inst.ext.points, step, 'last');
    try { inst.vals = n ? def.calc(this.bars, inst.params, ext) : {}; inst.error = null; }
    catch (e) { console.error(`[chart] ${inst.type} failed`, e); inst.vals = {}; inst.error = String(e?.message || e); }
    inst.shift = def.shift ? def.shift(inst.params) : {};
    if (def.needs === 'buyV') {
      const NOTE = 'needs trade-built bars with aggressor side (sub-minute timeframes)';
      if (mode === 'full') inst.noteText = this.bars.some((b) => isNum(b.buyV)) ? '' : NOTE;
      else if (inst.noteText && this.bars.slice(tail.from).some((b) => isNum(b.buyV))) inst.noteText = '';
    }
    for (const plot of def.plots) {
      const s = inst.series[plot.key];
      if (!s) continue;
      const sh = inst.shift[plot.key] || 0;
      if (mode === 'full' || !n || (sh !== 0 && tail.appended)) { s.setData(this._plotData(inst, plot)); continue; }
      // `from` is at or after the series' last point, so every update is in order.
      for (let i = tail.from; i < n; i++) { const j = i + sh; if (j >= 0) s.update(this._plotPoint(inst, plot, j), sh < 0); }
    }
    if (inst.fill) inst.fill.update();
    this._legendNote(inst);
  }

  // Funding and open interest come from the data source, not from the bars.
  async _loadExternal(inst) {
    const need = inst.def.needs;
    if (need !== 'funding' && need !== 'oi') return;
    const pk = parseKey(this.key), key = this.key;
    // Keep the points already shown during a periodic refresh; blank them only when the market changed.
    if (inst.ext.key !== key) inst.ext = { key, points: null, coverage: '' };
    if (!pk) return;
    if (pk.venue !== 'hl') { inst.ext.coverage = 'perpetuals only (Hyperliquid markets)'; this._legendNote(inst); return; }
    if (!inst.ext.points) { inst.ext.coverage = 'loading…'; this._legendNote(inst); }
    try {
      if (need === 'funding') {
        const rows = await this.ds.funding(pk.market, inst.params.days);
        if (this.destroyed || key !== this.key || !this.inds.has(inst.id)) return;
        inst.ext.points = rows.map((r) => ({ t: r.t, value: r.rate })).sort((a, b) => a.t - b.t);
        inst.ext.coverage = rows.length
          ? `Hyperliquid settled hourly funding · ${rows.length} settlements since ${fmtUtc(inst.ext.points[0].t).slice(0, 16)} UTC${tfMs(this.tf) > 3600e3 ? ' · summed per bar' : ''}`
          : 'no settled funding returned for this market';
      } else {
        const rows = await this.ds.oi(pk.market);
        if (this.destroyed || key !== this.key || !this.inds.has(inst.id)) return;
        inst.ext.points = rows.map((r) => ({ t: r.t, value: r.oiUsd })).sort((a, b) => a.t - b.t);
        inst.ext.coverage = rows.length
          ? `recorded by this app · ${rows.length} samples since ${fmtUtc(inst.ext.points[0].t)} · bars without a sample are empty`
          : 'no open interest recorded yet (the recorder only covers time this app was running)';
      }
    } catch (e) {
      if (this.destroyed || key !== this.key || !this.inds.has(inst.id)) return;
      inst.ext.points = null;
      inst.ext.coverage = `unavailable: ${e?.message || e}`;
    }
    this._calcIndicator(inst, 'full');
    this._renderLegendValues();
  }
  _refreshExternal() { if (!this.destroyed) for (const inst of this.inds.values()) this._loadExternal(inst); }

  // =================================================================== legends
  _buildLegendRow(inst) {
    const def = inst.def;
    inst.valEls = {};
    inst.nameEl = h('span.axc-lname', def.label(inst.params));
    inst.noteEl = h('span.axc-lnote');
    const vals = def.plots.filter((p) => p.kind !== 'profile').map((p) => (inst.valEls[p.key] = h('span.axc-lval', { style: { color: inst.colors[p.key] }, title: p.label }, '—')));
    const eye = h('button.axc-lbtn', { type: 'button', title: 'Show / hide', onclick: () => this.updateIndicator(inst.id, { visible: !inst.visible }) }, '◉');
    const gear = h('button.axc-lbtn', { type: 'button', title: 'Settings', onclick: () => this._indicatorSettings(inst, gear) }, '⚙');
    const del = h('button.axc-lbtn', { type: 'button', title: 'Remove', onclick: () => this.removeIndicator(inst.id) }, '✕');
    inst.row = h(`div.axc-lrow${inst.visible ? '' : '.off'}`, { title: def.title }, inst.nameEl, vals, inst.noteEl, h('span.axc-lbtns', eye, gear, del));
    if (inst.pane === 'main') this.mainLegend.appendChild(inst.row);
    else { inst.row.classList.add('axc-lrow-pane'); this.legends.appendChild(inst.row); }
    this._legendNote(inst);
  }
  _legendNote(inst) {
    if (!inst.noteEl) return;
    const bits = [];
    if (inst.error) bits.push(`error: ${inst.error}`);
    if (inst.ext && inst.ext.coverage) bits.push(inst.ext.coverage);
    if (inst.noteText) bits.push(inst.noteText);
    if (inst.profile && inst.profile.info) bits.push(inst.profile.info);
    if (inst.def.note) bits.push(inst.def.note);
    const txt = bits.join(' · ');
    setText(inst.noteEl, txt); inst.noteEl.title = txt;
  }

  // Sub-pane legends sit at the top-left of their pane; pane positions come from the library's DOM.
  _layoutLegends() {
    if (this._layoutQueued || this.destroyed) return;
    this._layoutQueued = true;
    requestAnimationFrame(() => {
      this._layoutQueued = false;
      if (this.destroyed) return;
      const base = this.stage.getBoundingClientRect();
      for (const inst of this.inds.values()) {
        if (inst.pane !== 'own' || !inst.row) continue;
        const s = inst.series[inst.def.plots[0].key];
        let el = null;
        try { el = s.getPane().getHTMLElement(); } catch { /* pane not laid out yet */ }
        if (!el) { inst.row.style.visibility = 'hidden'; continue; }
        const r = el.getBoundingClientRect();
        inst.row.style.visibility = r.height > 14 ? 'visible' : 'hidden';
        inst.row.style.top = `${Math.round(r.top - base.top) + 3}px`;
      }
    });
  }

  _indicatorSettings(inst, anchor) {
    const def = inst.def;
    popover(this.root, anchor, (el, close) => {
      el.classList.add('axc-settings');
      el.appendChild(h('div.axc-pop-title', def.title));
      for (const p of def.params) {
        let input;
        if (p.type === 'select') {
          input = h('select', { onchange: (e) => this.updateIndicator(inst.id, { params: { [p.key]: e.target.value } }) }, p.options.map((o) => h('option', { value: o, selected: inst.params[p.key] === o }, o)));
        } else {
          input = h('input', { type: 'number', min: p.min, max: p.max, step: p.step || (p.type === 'int' ? 1 : 0.1), value: inst.params[p.key],
            onchange: (e) => { this.updateIndicator(inst.id, { params: { [p.key]: Number(e.target.value) } }); e.target.value = inst.params[p.key]; } });
        }
        el.appendChild(h('label.axc-field', h('span', p.label), input));
      }
      for (const plot of def.plots) {
        el.appendChild(h('label.axc-field', h('span', `${plot.label} colour`),
          h('input', { type: 'color', value: inst.colors[plot.key], oninput: (e) => this.updateIndicator(inst.id, { colors: { [plot.key]: e.target.value } }) })));
      }
      if (!def.special) {
        el.appendChild(h('label.axc-field', h('span', 'Placement'),
          h('select', { onchange: (e) => { close(); this.updateIndicator(inst.id, { pane: e.target.value }); } },
            h('option', { value: 'main', selected: inst.pane === 'main' }, 'On the price pane'), h('option', { value: 'own', selected: inst.pane === 'own' }, 'Separate pane'))));
      }
      el.appendChild(h('label.axc-field', h('span', 'Visible'), h('input', { type: 'checkbox', checked: inst.visible, onchange: (e) => this.updateIndicator(inst.id, { visible: e.target.checked }) })));
      el.appendChild(h('div.axc-pop-actions',
        h('button.axc-btn', { type: 'button', onclick: () => { close(); this.removeIndicator(inst.id); } }, 'REMOVE'),
        h('button.axc-btn', { type: 'button', onclick: close }, 'CLOSE')));
    });
  }

  // =================================================================== readout
  _crosshair(param) {
    // While a linked chart drives this crosshair, the library re-emits crosshair events without a
    // mouse event (on setCrosshairPosition and when live data repaints); those keep the linked bar.
    if (param && !param.sourceEvent && this._syncedT != null) { this._syncIndex(); return; }
    if (param && param.sourceEvent) this._syncedT = null;
    const t = param && param.time != null ? param.time * 1000 : null;
    if (t != null) {
      const i = barIndexAt(this.bars, t);
      this.hoverIndex = i >= 0 && this.bars[i].t === t ? i : null;
    } else this.hoverIndex = null;
    this._renderReadout();
    this._renderLegendValues();
    // Only real mouse movement is broadcast; positions set by a peer carry no sourceEvent.
    if (param && param.sourceEvent) this._syncPeers(t != null && param.point ? t : null);
  }

  _syncPeers(tMs) {
    if (!this.linkGroup) return;
    if (tMs == null && !this._peersShown) return;
    this._peersShown = tMs != null;
    for (const p of groups.get(this.linkGroup) || []) {
      if (p === this || p.destroyed) continue;
      try { tMs == null ? p._syncClear() : p._syncTo(tMs); } catch (e) { console.warn('[chart] crosshair sync', e); }
    }
  }
  // Show the crosshair on the bar of this chart that contains the linked chart's time.
  _syncTo(tMs) {
    const n = this.bars.length;
    if (!n) return;
    const i = barIndexAt(this.bars, tMs);
    // Outside this chart's loaded range there is nothing to point at.
    if (i < 0 || tMs >= this._nextT(this.bars[n - 1].t)) { this._syncClear(); return; }
    this._syncedT = tMs;
    const b = this.bars[i];
    this.chart.setCrosshairPosition(b.c, sec(b.t), this.main);
    this._syncIndex();
  }
  // Bar of this chart containing the linked time (indices move when older history is prepended).
  _syncIndex() {
    const i = barIndexAt(this.bars, this._syncedT);
    this.hoverIndex = i >= 0 ? i : null;
    this._renderReadout(); this._renderLegendValues();
  }
  _syncClear() { this._syncedT = null; this.chart.clearCrosshairPosition(); this.hoverIndex = null; this._renderReadout(); this._renderLegendValues(); }

  _renderReadout() {
    const n = this.bars.length, i = this.hoverIndex != null && this.hoverIndex < n ? this.hoverIndex : n - 1;
    if (i < 0) { this.ohlcEl.replaceChildren(); return; }
    const b = this.bars[i], prev = i > 0 ? this.bars[i - 1].c : b.o;
    const chg = b.c - prev, pct = prev ? (chg / prev) * 100 : 0;
    const cls = chg > 0 ? 'up' : chg < 0 ? 'dn' : '';
    if (!this._ro_els) {
      const mk = (label) => { const v = h('b'); this.ohlcEl.append(h('span.axc-ol', label), v); return v; };
      this._ro_els = { o: mk('O'), h: mk('H'), l: mk('L'), c: mk('C'), v: mk('V'), chg: h('b.axc-chg'), t: h('span.axc-ot') };
      this.ohlcEl.append(this._ro_els.chg, this._ro_els.t);
    } else if (!this.ohlcEl.firstChild) {
      const e = this._ro_els;
      this.ohlcEl.append(h('span.axc-ol', 'O'), e.o, h('span.axc-ol', 'H'), e.h, h('span.axc-ol', 'L'), e.l, h('span.axc-ol', 'C'), e.c, h('span.axc-ol', 'V'), e.v, e.chg, e.t);
    }
    const e = this._ro_els;
    setText(e.o, fmtPx(b.o)); setText(e.h, fmtPx(b.h)); setText(e.l, fmtPx(b.l)); setText(e.c, fmtPx(b.c));
    setText(e.v, fmtVol(b.v));
    setText(e.chg, `${chg >= 0 ? '+' : '−'}${fmtPx(Math.abs(chg))} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`);
    for (const el of [e.o, e.h, e.l, e.c, e.chg]) el.className = el === e.chg ? `axc-chg ${cls}` : cls;
    setText(e.t, `${fmtUtc(b.t, isSubMinute(this.tf))}${b.closed === false || (i === n - 1 && b.closed !== true) ? ' · forming' : ''}`);
  }

  // Indicator and comparison values at the crosshair bar (or the latest bar when not hovering).
  _renderLegendValues() {
    const n = this.bars.length;
    const at = this.hoverIndex != null && this.hoverIndex < n ? this.hoverIndex : n - 1;
    for (const inst of this.inds.values()) {
      if (!inst.valEls) continue;
      for (const plot of inst.def.plots) {
        const el = inst.valEls[plot.key];
        if (!el) continue;
        el.hidden = !plotOn(inst, plot);
        // A displaced plot (Ichimoku spans, chikou) shows the value drawn at this bar.
        const arr = inst.vals[plot.key], i = at - (inst.shift[plot.key] || 0);
        setText(el, this._fmtIndicator(inst, arr && i >= 0 && i < n ? arr[i] : null));
      }
    }
    if (!this.compares.size) return;
    // Same normalisation as the axis: % change from the first visible bar.
    const range = this.chart.timeScale().getVisibleLogicalRange();
    const from = range ? Math.max(0, Math.ceil(range.from)) : 0;
    const to = this.hoverIndex != null && this.hoverIndex < n ? this.hoverIndex : Math.min(n - 1, range ? Math.floor(range.to) : n - 1);
    const show = (el, get) => {
      let base = null, cur = null;
      for (let i = from; i <= to && i < n; i++) { const v = get(this.bars[i]); if (isNum(v)) { if (base == null) base = v; cur = v; } }
      const pct = base != null && cur != null && base !== 0 ? (cur / base - 1) * 100 : null;
      setText(el, pct == null ? '—' : `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%  ${fmtPx(cur)}`);
    };
    if (this.cmpMain) {
      setText(this.cmpMain.nameEl, parseKey(this.key)?.label || this.key || '—');
      show(this.cmpMain.valEl, (b) => b.c);
    }
    for (const c of this.compares.values()) show(c.valEl, (b) => c.byT.get(b.t));
  }

  // =================================================================== comparison overlays
  /** Overlay another market as a line; the price axis switches to % change from the first visible bar. */
  addCompare(key) {
    if (!isValidKey(key)) throw new Error(`invalid market key: ${key}`);
    if (key === this.key || this.compares.has(key)) return false;
    const used = new Set([...this.compares.values()].map((c) => c.color));
    const color = COMPARE_COLORS.find((c) => !used.has(c)) || COMPARE_COLORS[this.compares.size % COMPARE_COLORS.length];
    const pk = parseKey(key);
    const series = this.chart.addSeries(LineSeries, { color, lineWidth: 2, priceLineVisible: false, lastValueVisible: true, crosshairMarkerRadius: 3, priceScaleId: 'right', priceFormat: this._priceFormat() }, 0);
    const c = { key, color, series, bars: [], byT: new Map(), unsub: null, label: `${pk.label} (${pk.venueName})`, error: null };
    c.valEl = h('span.axc-lval', { style: { color } }, '—');
    c.noteEl = h('span.axc-lnote');
    c.row = h('div.axc-lrow', h('span.axc-swatch', { style: { background: color } }), h('span.axc-lname', c.label), c.valEl, c.noteEl,
      h('span.axc-lbtns', h('button.axc-lbtn', { type: 'button', title: 'Remove comparison', onclick: () => this.removeCompare(key) }, '✕')));
    // The charted market's own % change sits above the comparisons, in the main series colour.
    if (!this.cmpMain) {
      const valEl = h('span.axc-lval', { style: { color: T.line } }, '—'), nameEl = h('span.axc-lname', '—');
      this.cmpMain = { valEl, nameEl, row: h('div.axc-lrow', h('span.axc-swatch', { style: { background: T.line } }), nameEl, valEl) };
      this.mainLegend.appendChild(this.cmpMain.row);
    }
    this.mainLegend.appendChild(c.row);
    this.compares.set(key, c);
    this._applyScale(); this._header();
    if (this.bars.length) this._loadCompare(c);
    this._scheduleState();
    return true;
  }

  removeCompare(key) {
    const c = this.compares.get(key);
    if (!c) return false;
    if (c.unsub) c.unsub();
    try { this.chart.removeSeries(c.series); } catch (e) { console.warn('[chart] removeSeries', e); }
    c.row.remove();
    this.compares.delete(key);
    if (!this.compares.size && this.cmpMain) { this.cmpMain.row.remove(); this.cmpMain = null; }
    this._applyScale(); this._header();
    this._scheduleState();
    return true;
  }

  async _loadCompare(c, olderOnly = false) {
    const seq = this.loadSeq, tf = this.tf;
    if (!this.bars.length) return;
    try {
      const want = this.bars[0].t;
      let before = olderOnly && c.bars.length ? c.bars[0].t : undefined;
      // Page back until the comparison covers the main chart's loaded range (bounded).
      for (let page = 0; page < 6; page++) {
        const res = await this.ds.history(c.key, tf, before ? { before, limit: PAGE } : { limit: PAGE });
        if (seq !== this.loadSeq || this.destroyed || !this.compares.has(c.key)) return;
        const got = cleanBars(res.bars).bars;
        if (!before) { c.bars = got; c.source = res.source; } else {
          const older = got.filter((b) => b.t < c.bars[0].t);
          if (!older.length) break;
          c.bars = prependBars(c.bars, older);
        }
        if (!c.bars.length || c.bars[0].t <= want) break;
        before = c.bars[0].t;
      }
      c.error = null;
      c.byT = new Map(c.bars.map((b) => [b.t, b.c]));
      this._applyCompare(c);
      if (!c.unsub) c.unsub = this.ds.subscribe(c.key, tf, (bar) => { if (seq === this.loadSeq && !this.destroyed && this.compares.has(c.key)) { const r = applyLiveBar(c.bars, bar); if (r.kind !== 'ignored') { c.byT.set(bar.t, bar.c); this._tailCompare(c); } } });
    } catch (e) {
      if (seq !== this.loadSeq || this.destroyed) return;
      c.error = String(e?.message || e);
    }
    setText(c.noteEl, c.error ? `unavailable: ${c.error}` : c.bars.length ? '' : 'no bars');
    this._renderLegendValues();
  }

  // Comparison points exist only at the main chart's bar times (no fill between missing bars).
  _applyCompare(c) {
    const out = new Array(this.bars.length);
    for (let i = 0; i < out.length; i++) { const t = this.bars[i].t, v = c.byT.get(t); out[i] = isNum(v) ? { time: sec(t), value: v } : { time: sec(t) }; }
    c.series.setData(out);
  }
  _tailCompare(c) {
    const n = this.bars.length;
    if (!n) return;
    const t = this.bars[n - 1].t, v = c.byT.get(t);
    try { c.series.update(isNum(v) ? { time: sec(t), value: v } : { time: sec(t) }); } catch { this._applyCompare(c); }
  }

  _comparePopover() {
    popover(this.root, this._anchor(this.cmpBtn), (el, close) => {
      el.classList.add('axc-settings');
      el.appendChild(h('div.axc-pop-title', 'Compare with (normalised % change)'));
      const err = h('div.axc-pop-err');
      const add = (key) => { try { if (this.addCompare(key.trim())) close(); else setText(err, 'already on this chart'); } catch (e) { setText(err, e.message); } };
      const input = h('input', { type: 'text', placeholder: 'hl:ETH · cb:BTC-USD · kr:BTC/USD · bus:BTCUSDT', spellcheck: 'false', maxlength: 40, onkeydown: (e) => { if (e.key === 'Enter') add(input.value); e.stopPropagation(); if (e.key === 'Escape') close(); } });
      el.appendChild(h('div.axc-pop-row', input, h('button.axc-btn', { type: 'button', onclick: () => add(input.value) }, 'ADD')));
      el.appendChild(err);
      let list = [];
      try { list = (this.symbols ? this.symbols() : null) || []; } catch (e) { console.warn('[chart] symbols()', e); }
      if (!list.length) list = ['hl:BTC', 'hl:ETH', 'hl:SOL', 'hl:HYPE'].map((k) => ({ key: k, label: `${parseKey(k).label} (Hyperliquid)` }));
      const box = h('div.axc-pop-list');
      for (const s of list.filter((x) => x && isValidKey(x.key) && x.key !== this.key && !this.compares.has(x.key)).slice(0, 40)) box.appendChild(h('button.axc-mi', { type: 'button', onclick: () => add(s.key) }, s.label || s.key));
      el.appendChild(box);
      if (this.compares.size) el.appendChild(h('div.axc-pop-actions', h('button.axc-btn', { type: 'button', onclick: () => { for (const k of [...this.compares.keys()]) this.removeCompare(k); close(); } }, 'REMOVE ALL')));
      setTimeout(() => input.focus(), 0);
    });
  }

  // =================================================================== scale, type, fullscreen
  setType(type) {
    if (!CHART_TYPES.some((c) => c[0] === type)) throw new Error(`invalid chart type: ${type}`);
    if (type === this.type) return;
    this.type = type;
    this._makeMain();
    this._header();
    this._scheduleState();
  }
  setLog(on) { this.log = !!on; this._applyScale(); this._scheduleState(); }
  setAutoScale(on) { this.autoScale = !!on; this._applyScale(); this._scheduleState(); }
  toggleFullscreen() {
    const on = this.root.classList.toggle('axc-full');
    this.fullBtn.classList.toggle('on', on);
    if (on) this.root.focus({ preventScroll: true });
    this._layoutLegends();
    return on;
  }
  /** Jump back to the latest bar. */
  scrollToLatest() { this.chart.timeScale().scrollToRealTime(); }

  // =================================================================== alerts (evaluated in main)
  async _loadAlerts() {
    const key = this.key;
    if (!key) return;
    try {
      const list = await window.axon.invoke('alerts:list');
      if (key !== this.key || this.destroyed) return;
      this.alerts = (Array.isArray(list) ? list : []).filter((a) => a && a.key === key && isNum(a.price));
      this.alertError = null;
    } catch (e) {
      // Shown on the button rather than as a toast on every symbol change.
      this.alerts = []; this.alertError = String(e?.message || e);
    }
    this.alertBtn.title = this.alertError ? `Alerts unavailable: ${this.alertError}` : 'Set a price alert: click, then click a price level on the chart';
    this.alertBtn.classList.toggle('err', !!this.alertError);
    this._drawAlertLines();
  }
  _drawAlertLines() {
    if (!this.main) return;
    for (const line of this.alertLines.values()) { try { this.main.removePriceLine(line); } catch { /* series was rebuilt */ } }
    this.alertLines.clear();
    for (const a of this.alerts) {
      this.alertLines.set(String(a.id), this.main.createPriceLine({
        id: `alert:${a.id}`, price: a.price, color: T.amber, lineWidth: 1, lineStyle: LineStyle.LargeDashed, axisLabelVisible: true,
        title: `ALERT ${a.dir === 'below' ? '▼' : '▲'}${a.note ? ` ${String(a.note).slice(0, 24)}` : ''}`, axisLabelColor: T.amber, axisLabelTextColor: '#000',
      }));
    }
  }
  _armAlert(on) {
    this.alertArmed = !!on;
    this.alertBtn.classList.toggle('on', this.alertArmed);
    this.lwEl.classList.toggle('axc-placing', this.alertArmed);
    this.hintEl.hidden = !this.alertArmed;
    setText(this.hintEl, this.alertArmed ? 'Click a price level to set an alert · Esc to cancel' : '');
    if (on) this.drawings.setTool('cursor');
  }
  async _chartClick(param) {
    if (!param || !param.point) return;
    if (this.alertArmed) {
      if (param.paneIndex != null && param.paneIndex !== 0) return;
      const price = this.main.coordinateToPrice(param.point.y);
      this._armAlert(false);
      if (!isNum(price) || price <= 0 || !this.bars.length) return;
      const last = this.bars[this.bars.length - 1].c;
      const rounded = Number(price.toFixed(Math.max(this.dec, 0)));
      try { await invoke('alerts:add', { key: this.key, price: rounded, dir: rounded >= last ? 'above' : 'below', note: '' }); await this._loadAlerts(); }
      catch (e) { this.hintEl.hidden = false; setText(this.hintEl, `Alert not set: ${e?.message || e}`); setTimeout(() => { if (!this.alertArmed) this.hintEl.hidden = true; }, 5000); }
      return;
    }
    // Clicking an alert line offers to remove it.
    const oid = param.hoveredInfo?.objectId ?? param.hoveredObjectId;
    if (typeof oid === 'string' && oid.startsWith('alert:')) {
      const a = this.alerts.find((x) => `alert:${x.id}` === oid);
      if (a) this._alertPopover(a, param.point);
    }
  }
  _alertPopover(a, point) {
    const anchor = h('span.axc-anchor', { style: { left: `${point.x}px`, top: `${point.y}px` } });
    this.stage.appendChild(anchor);
    const p = popover(this.root, anchor, (el, close) => {
      el.classList.add('axc-settings');
      el.appendChild(h('div.axc-pop-title', `Alert ${a.dir === 'below' ? 'below' : 'above'} ${fmtPx(a.price)}`));
      el.appendChild(h('div.axc-pop-actions',
        h('button.axc-btn', { type: 'button', onclick: async () => { close(); try { await invoke('alerts:remove', { id: a.id }); } catch { /* toast shown by invoke */ } this._loadAlerts(); } }, 'REMOVE ALERT'),
        h('button.axc-btn', { type: 'button', onclick: close }, 'CLOSE')));
    });
    const origClose = p.el._close;
    p.el._close = () => { anchor.remove(); origClose(); };
  }

  // =================================================================== position and level lines
  /**
   * Show an open position: { side: 'long'|'short', entry, stop, tp, openedAt, size, margin } or null
   * to clear. The caller passes the position only when it belongs to this chart's market.
   * Entry, stop and target are drawn as price lines; the stop and target lines say what the
   * position makes or loses there, and a badge shows the live P&L at the chart's last price.
   */
  setPosition(pos) { this.position = pos && isNum(pos.entry) ? pos : null; this._drawPosition(); }
  _drawPosition() {
    if (!this.main) return;
    for (const l of this.positionLines) { try { this.main.removePriceLine(l); } catch { /* */ } }
    this.positionLines = []; this.entryLine = null;
    if (this.markers) { try { this.markers.setMarkers([]); } catch { /* */ } }
    const p = this.position;
    // While a position is shown, auto-scale keeps its entry, stop and target in view (a level further
    // than three times the visible candle range away is left out so the candles are not flattened).
    try {
      this.main.applyOptions({ autoscaleInfoProvider: p ? (orig) => {
        const r = orig();
        if (!r || !r.priceRange) return r;
        const out = positionRange(r.priceRange.minValue, r.priceRange.maxValue, [p.entry, p.stop, p.tp]);
        return { ...r, priceRange: { minValue: out.min, maxValue: out.max } };
      } : undefined });
    } catch { /* series is being rebuilt */ }
    if (!p) { this.posEl.hidden = true; return; }
    const add = (price, color, title, style) => { if (!isNum(price)) return null; const l = this.main.createPriceLine({ price, color, lineWidth: 1, lineStyle: style, axisLabelVisible: true, title }); this.positionLines.push(l); return l; };
    const at = (price) => { const v = positionPnl(p, price); return v ? ` ${fmtSigned(v.pnl)}` : ''; };
    add(p.stop, T.down, `STOP${at(p.stop)}`, LineStyle.Dashed);
    add(p.tp, T.up, `TARGET${at(p.tp)}`, LineStyle.Dashed);
    this.entryLine = add(p.entry, T.blue, `${String(p.side || '').toUpperCase()} ENTRY`, LineStyle.Solid);
    // Entry marker on the bar where the position opened (only if that bar is loaded).
    const i = isNum(p.openedAt) ? barIndexAt(this.bars, p.openedAt) : -1;
    if (i >= 0) {
      const m = [{ time: sec(this.bars[i].t), position: 'atPriceMiddle', price: p.entry, shape: 'circle', color: '#ff9a3c', size: 1, text: 'ENTRY' }];
      if (!this.markers) this.markers = createSeriesMarkers(this.main, m, { autoScale: false }); else this.markers.setMarkers(m);
    }
    this._updatePositionPnl();
  }
  // Live P&L at the chart's own last price (the same bar the candles show), before exit fees.
  _updatePositionPnl() {
    const p = this.position;
    if (!p || !this.posEl) return;
    const last = this.bars.length ? this.bars[this.bars.length - 1].c : null;
    const v = positionPnl(p, last);
    this.posEl.hidden = false;
    const side = String(p.side || '').toUpperCase();
    if (!v) { setText(this.posEl, `${side} · entry ${fmtPx(p.entry)} · P&L n/a`); this.posEl.dataset.s = ''; return; }
    setText(this.posEl, `${side} · entry ${fmtPx(p.entry)} · P&L ${fmtSigned(v.pnl)}${v.pct == null ? '' : ` (${v.pct >= 0 ? '+' : ''}${v.pct.toFixed(2)}%)`}`);
    this.posEl.dataset.s = v.pnl > 0 ? 'up' : v.pnl < 0 ? 'dn' : '';
    this.posEl.title = 'Unrealized P&L of the open paper position at this chart\'s last price, before exit fees. Percent is return on margin.';
    if (this.entryLine) { try { this.entryLine.applyOptions({ title: `${side} ENTRY ${fmtSigned(v.pnl)}` }); } catch { /* line removed */ } }
  }
  /** Horizontal reference levels from verified data: [{ price, label, color, style: 'solid'|'dashed'|'dotted' }]. */
  setLevels(levels) { this.levels = (Array.isArray(levels) ? levels : []).filter((l) => l && isNum(l.price)); this._drawLevels(); }
  _drawLevels() {
    if (!this.main) return;
    for (const l of this.levelLines) { try { this.main.removePriceLine(l); } catch { /* */ } }
    this.levelLines = this.levels.map((l) => this.main.createPriceLine({
      price: l.price, color: /^#[0-9a-f]{6}$/i.test(l.color || '') ? l.color : '#7a8089', lineWidth: 1,
      lineStyle: l.style === 'solid' ? LineStyle.Solid : l.style === 'dotted' ? LineStyle.Dotted : LineStyle.Dashed, axisLabelVisible: true, title: String(l.label || '').slice(0, 40),
    }));
  }

  // =================================================================== state
  getState() {
    const panes = this.chart.panes();
    let barSpacing = null;
    try { const ts = this.chart.timeScale(), a = ts.logicalToCoordinate(0), b = ts.logicalToCoordinate(1); if (a != null && b != null) barSpacing = Math.round((b - a) * 100) / 100; } catch { /* no data */ }
    return {
      v: 1, key: this.key, tf: this.tf, type: this.type, log: this.log, autoScale: this.autoScale, barSpacing,
      tools: this._toolsUser ?? null,
      indicators: [...this.inds.values()].map((inst) => {
        let stretch = null;
        if (inst.pane === 'own') { try { stretch = inst.series[inst.def.plots[0].key].getPane().getStretchFactor(); } catch { /* */ } }
        return { id: inst.id, type: inst.type, params: { ...inst.params }, colors: { ...inst.colors }, pane: inst.pane, visible: inst.visible, stretch };
      }),
      mainStretch: panes.length > 1 ? panes[0].getStretchFactor() : null,
      compares: [...this.compares.keys()],
    };
  }

  /** Apply a saved state (unknown or invalid fields are ignored). Resolves when history has loaded. */
  async setState(st) {
    st = st && typeof st === 'object' ? st : {};
    this._restoring = true;
    try {
      for (const id of [...this.inds.keys()]) this.removeIndicator(id);
      for (const k of [...this.compares.keys()]) this.removeCompare(k);
      if (TIMEFRAMES.includes(st.tf)) this.tf = st.tf;
      // A manual price range is not saved, so a saved "manual scale" has nothing to restore: restoring
      // it left the axis at a meaningless range with the candles off-screen. Always start auto-scaled.
      this.log = !!st.log; this.autoScale = true;
      const type = CHART_TYPES.some((c) => c[0] === st.type) ? st.type : 'candles';
      if (type !== this.type) { this.type = type; this._makeMain(); }
      if (isNum(st.barSpacing) && st.barSpacing >= 1.5 && st.barSpacing <= 80)   // a fully zoomed-out view is not restored: candles would be thinner than a pixel
        this.chart.timeScale().applyOptions({ barSpacing: st.barSpacing });
      if (typeof st.tools === 'boolean') { this._toolsUser = st.tools; this.root.classList.toggle('axc-notools', !st.tools); this.drawBtn.classList.toggle('on', st.tools); }
      const key = isValidKey(st.key) ? st.key : null;
      const keyChanged = key !== this.key;
      this.key = key;
      for (const spec of Array.isArray(st.indicators) ? st.indicators.slice(0, 24) : []) { try { if (spec && INDICATORS[spec.type]) this.addIndicator(spec); } catch (e) { console.warn('[chart] indicator not restored', e); } }
      for (const k of Array.isArray(st.compares) ? st.compares.slice(0, 6) : []) { try { if (k !== key) this.addCompare(k); } catch (e) { console.warn('[chart] comparison not restored', e); } }
      if (isNum(st.mainStretch) && this.chart.panes().length > 1) { try { this.chart.panes()[0].setStretchFactor(st.mainStretch); } catch { /* */ } }
      this._applyScale();
      if (keyChanged || !this.drawings.key) { this.drawings.load(key); this._loadAlerts(); }
    } finally { this._restoring = false; }
    await this._reload();
  }

  _scheduleState() {
    if (this._restoring || this.destroyed) return;
    clearTimeout(this._stateTimer);
    this._stateTimer = setTimeout(() => {
      if (this.destroyed) return;
      const st = this.getState();
      if (this.onState) { try { this.onState(st); } catch (e) { console.error('[chart] onState', e); } }
      if (this.persist && this.id && !this.stateError) uiSet(`chart:${this.id}`, st);
    }, 500);
  }

  /** Canvas snapshot of the chart including drawings (library screenshot). */
  screenshot() { return this.chart.takeScreenshot(true); }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    clearTimeout(this._stateTimer); clearInterval(this._tick); clearInterval(this._refreshTimer); clearTimeout(this._tailTimer);
    if (this._indRaf) cancelAnimationFrame(this._indRaf);
    if (this.persist && this.id && !this.stateError) uiSet(`chart:${this.id}`, this.getState());
    this._stopLive();
    for (const c of this.compares.values()) if (c.unsub) c.unsub();
    this._offAlert(); if (this._offFeeds) this._offFeeds();
    this._ro.disconnect();
    if (this.linkGroup) groups.get(this.linkGroup)?.delete(this);
    this.drawings.destroy();
    this.chart.remove();
    this.root.remove();
  }
}

// ------------------------------------------------------------------ band fill (Bollinger, Ichimoku cloud)
// Series primitive that shades the area between two plots of one indicator.
class BandFill {
  constructor(panel, inst, spec) { this.panel = panel; this.inst = inst; this.spec = spec; this._views = [{ zOrder: () => 'bottom', renderer: () => this }]; }
  attached(p) { this._req = p.requestUpdate; }
  detached() { this._req = null; }
  update() { if (this._req && !this.panel.destroyed) this._req(); }
  paneViews() { return this._views; }
  draw(target) {
    const { panel, inst, spec } = this;
    if (!inst.visible) return;
    const sa = inst.series[spec.a], sb = inst.series[spec.b];
    const A = inst.vals[spec.a], B = inst.vals[spec.b];
    if (!sa || !sb || !A || !B) return;
    const sh = inst.shift[spec.a] || 0, n = panel.bars.length;
    const range = panel.chart.timeScale().getVisibleLogicalRange();
    if (!range || !n) return;
    const from = Math.max(sh, Math.floor(range.from) - 1), to = Math.min(n - 1 + sh, Math.ceil(range.to) + 1);
    const base = inst.colors[spec.a];
    target.useMediaCoordinateSpace(({ context: ctx }) => {
      let prev = null;
      for (let j = from; j <= to; j++) {
        const a = A[j - sh], b = B[j - sh];
        if (!isNum(a) || !isNum(b)) { prev = null; continue; }
        const x = panel._xOfLogical(j), ya = sa.priceToCoordinate(a), yb = sb.priceToCoordinate(b);
        if (x == null || ya == null || yb == null) { prev = null; continue; }
        if (prev) {
          ctx.fillStyle = spec.twoTone ? (prev.a >= prev.b ? `rgba(22,199,132,${spec.alpha})` : `rgba(234,57,67,${spec.alpha})`) : withAlpha(base, spec.alpha);
          ctx.beginPath(); ctx.moveTo(prev.x, prev.ya); ctx.lineTo(x, ya); ctx.lineTo(x, yb); ctx.lineTo(prev.x, prev.yb); ctx.closePath(); ctx.fill();
        }
        prev = { x, ya, yb, a, b };
      }
    });
  }
}

// ------------------------------------------------------------------ volume profile of the visible range
class ProfilePrimitive {
  constructor(panel, inst) { this.panel = panel; this.inst = inst; this._views = [{ zOrder: () => 'bottom', renderer: () => this }]; this.cacheKey = ''; this.rows = []; this.info = ''; }
  attached(p) { this._req = p.requestUpdate; }
  detached() { this._req = null; }
  dirty(force) { if (force) this.cacheKey = ''; if (this._req && !this.panel.destroyed) this._req(); }
  paneViews() { return this._views; }
  _compute() {
    const { panel, inst } = this;
    const range = panel.chart.timeScale().getVisibleLogicalRange(), n = panel.bars.length;
    if (!range || !n) { this.rows = []; this.info = ''; return; }
    const from = Math.max(0, Math.ceil(range.from)), to = Math.min(n - 1, Math.floor(range.to));
    const key = `${panel.dataVersion}|${from}|${to}|${inst.params.rows}`;
    if (key === this.cacheKey) return;
    this.cacheKey = key;
    this.rows = to >= from ? volumeProfile(panel.bars.slice(from, to + 1), { rows: inst.params.rows }) : [];
    let poc = null;
    for (const r of this.rows) if (!poc || r.vol > poc.vol) poc = r;
    this.poc = poc && poc.vol > 0 ? poc : null;
    const info = this.poc ? `${to - from + 1} visible bars · POC ${fmtPx((this.poc.low + this.poc.high) / 2)}` : 'no volume in view';
    if (info !== this.info) { this.info = info; queueMicrotask(() => { if (!panel.destroyed) panel._legendNote(inst); }); }
  }
  draw(target) {
    const { panel, inst } = this;
    if (!inst.visible) return;
    this._compute();
    if (!this.rows.length || !this.poc) return;
    const max = this.poc.vol, col = inst.colors.v;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const W = mediaSize.width, maxW = (W * inst.params.width) / 100;
      for (const r of this.rows) {
        if (!(r.vol > 0)) continue;
        const y0 = panel.main.priceToCoordinate(r.high), y1 = panel.main.priceToCoordinate(r.low);
        if (y0 == null || y1 == null) continue;
        const top = Math.min(y0, y1), hgt = Math.max(1, Math.abs(y1 - y0) - 1), w = (r.vol / max) * maxW;
        if (isNum(r.buyVol)) {
          const wb = w * (r.buyVol / r.vol);
          ctx.fillStyle = 'rgba(22,199,132,.34)'; ctx.fillRect(W - w, top, wb, hgt);
          ctx.fillStyle = 'rgba(234,57,67,.34)'; ctx.fillRect(W - w + wb, top, w - wb, hgt);
        } else {
          ctx.fillStyle = r === this.poc ? 'rgba(245,166,35,.42)' : withAlpha(col, 0.3);
          ctx.fillRect(W - w, top, w, hgt);
        }
      }
      const yp = panel.main.priceToCoordinate((this.poc.low + this.poc.high) / 2);
      if (yp != null) { ctx.strokeStyle = 'rgba(245,166,35,.7)'; ctx.setLineDash([2, 3]); ctx.beginPath(); ctx.moveTo(0, Math.round(yp) + 0.5); ctx.lineTo(W, Math.round(yp) + 0.5); ctx.stroke(); ctx.setLineDash([]); }
    });
  }
}

// ------------------------------------------------------------------ 1 / 2 / 4 chart layouts
/**
 * createChartGrid(container, { dataSource, id = 'grid', linkGroup = id, layout = 1, charts: [{ key, tf }], symbols, onActive })
 * -> { panels, active(), setLayout(1|2|4), getLayout(), destroy(), ready }
 * Each panel persists its own state under chart:<id>-<n>; the layout itself under chart:<id>.
 */
export function createChartGrid(container, opts) {
  if (!opts || !opts.dataSource) throw new Error('createChartGrid: dataSource is required');
  const id = opts.id || 'grid', linkGroup = opts.linkGroup || id;
  const seeds = Array.isArray(opts.charts) ? opts.charts : [];
  const el = h('div.axc-grid');
  container.appendChild(el);
  const btns = {};
  const bar = h('div.axc-gridbar', h('span.axc-gridlbl', 'LAYOUT'), [1, 2, 4].map((n) => (btns[n] = h('button.axc-btn', { type: 'button', title: `${n} chart${n > 1 ? 's' : ''}`, onclick: () => api.setLayout(n) }, n === 1 ? '▢' : n === 2 ? '▢▢' : '▦'))));
  el.appendChild(bar);
  const cells = h('div.axc-gridcells');
  el.appendChild(cells);
  const panels = [];
  let layout = 0, activeIdx = 0, destroyed = false, layoutError = null;

  function setActive(i) {
    activeIdx = Math.max(0, Math.min(panels.length - 1, i));
    panels.forEach((p, k) => p.root.parentElement.classList.toggle('axc-active', k === activeIdx && panels.length > 1));
    if (opts.onActive) { try { opts.onActive(panels[activeIdx], activeIdx); } catch (e) { console.error('[chart] onActive', e); } }
  }

  const api = {
    panels,
    active: () => panels[activeIdx] || null,
    getLayout: () => layout,
    setLayout(n) {
      n = n === 2 || n === 4 ? n : 1;
      if (n === layout || destroyed) return;
      layout = n;
      while (panels.length > n) { const p = panels.pop(); const cell = p.root.parentElement; p.destroy(); cell.remove(); }
      while (panels.length < n) {
        const i = panels.length, seed = seeds[i] || seeds[0] || {};
        const cell = h('div.axc-cell');
        cells.appendChild(cell);
        const p = createChart(cell, { dataSource: opts.dataSource, id: `${id}-${i}`, linkGroup, key: seed.key, tf: seed.tf, symbols: opts.symbols, persist: opts.persist });
        cell.addEventListener('mousedown', () => setActive(panels.indexOf(p)), true);
        panels.push(p);
      }
      cells.className = `axc-gridcells axc-n${n}`;
      for (const [k, b] of Object.entries(btns)) b.classList.toggle('on', Number(k) === n);
      setActive(Math.min(activeIdx, n - 1));
      // After a failed read the stored layout is left alone (it exists but could not be read).
      if (opts.persist !== false && !layoutError) uiSet(`chart:${id}`, { v: 1, layout: n });
    },
    destroy() { destroyed = true; for (const p of panels) p.destroy(); panels.length = 0; el.remove(); },
  };
  api.ready = (async () => {
    let saved = null;
    if (opts.persist !== false) {
      try { saved = await readSaved(`chart:${id}`); } catch (e) {
        layoutError = String(e?.message || e);
        bar.appendChild(h('span.axc-gridnote', { title: layoutError }, `saved layout could not be read (${layoutError}); layout changes are not saved`));
      }
    }
    if (destroyed) return;
    api.setLayout((saved && saved.layout) || opts.layout || 1);
    await Promise.all(panels.map((p) => p.ready));
  })();
  return api;
}

export { TIMEFRAMES, INDICATORS };

// Chart drawing tools.
//
// Every drawing is anchored in (time ms, price) and converted to pixels at paint time through
// the adapter chart.js provides (which wraps lightweight-charts' logicalToCoordinate /
// coordinateToLogical and series.priceToCoordinate / coordinateToPrice), so drawings stay put
// on zoom, scroll, timeframe changes and log/linear switches. Painting happens inside a
// lightweight-charts series primitive, so drawings repaint in the same frame as the candles.
//
// Persistence: one JSON array per market key under `drawings:<key>` (ui:set), shared by every
// timeframe of that market.
import { h, invoke, uiSet, bus } from '../ui/core.js';

const MONO = '"Cascadia Mono", Consolas, "Courier New", monospace';
const FONT = `11px ${MONO}`;
const UP = '#16c784', DOWN = '#ea3943', AMBER = '#f5a623';

// ------------------------------------------------------------------ tool table
// clicks = how many anchor points the user places. `pts` = how many are stored.
export const TOOLS = [
  { id: 'cursor', label: 'Select / move (Esc)', icon: { d: 'M3.5 2l9 5.2-4 1.3-1.6 4z' } },
  { id: 'trend', label: 'Trend line', clicks: 2, pts: 2, icon: { d: 'M3 13L13 3', c: [[3, 13, 1.4], [13, 3, 1.4]] } },
  { id: 'arrow', label: 'Arrow', clicks: 2, pts: 2, icon: { d: 'M2.5 13.5l11-11M8 2.5h5.5V8' } },
  { id: 'hline', label: 'Horizontal line', clicks: 1, pts: 1, icon: { d: 'M1.5 8h13', c: [[8, 8, 1.4]] } },
  { id: 'vline', label: 'Vertical line', clicks: 1, pts: 1, icon: { d: 'M8 1.5v13', c: [[8, 8, 1.4]] } },
  { id: 'channel', label: 'Parallel channel', clicks: 3, pts: 3, icon: { d: 'M2 10.5l9-8M5 14l9-8' } },
  { id: 'fib', label: 'Fibonacci retracement', clicks: 2, pts: 2, icon: { d: 'M2 3h12M2 6.5h12M2 9.5h12M2 13h12' } },
  { id: 'fibext', label: 'Fibonacci extension (3 points)', clicks: 3, pts: 3, icon: { d: 'M2 13l3.5-7 3 3.5L13 2M10.5 12.5h3.5M10.5 9.5h3.5' } },
  { id: 'zone', label: 'Support / resistance zone', clicks: 2, pts: 2, icon: { d: 'M1.5 5.5h13M1.5 10.5h13', f: 'M1.5 5.5h13v5h-13z' } },
  { id: 'rect', label: 'Rectangle', clicks: 2, pts: 2, icon: { d: 'M3 4h10v8H3z' } },
  { id: 'free', label: 'Freehand', clicks: 2, pts: 2, icon: { d: 'M2 11c2-6 4-6 5-2s3 3 4-1 2-4 3-3' } },
  { id: 'text', label: 'Text', clicks: 1, pts: 1, icon: { d: 'M3.5 4.5V3h9v1.5M8 3v10M6.5 13h3' } },
  { id: 'range', label: 'Price range measure', clicks: 2, pts: 2, icon: { d: 'M8 2.5v11M5.5 5L8 2.5 10.5 5M5.5 11L8 13.5l2.5-2.5M2 2.5h3M2 13.5h3' } },
  { id: 'rr', label: 'Risk : reward measure (entry, stop, target)', clicks: 3, pts: 3, icon: { d: 'M2.5 2.5h11v11h-11zM2.5 9.5h11' } },
  { id: 'long', label: 'Long position', clicks: 1, pts: 3, icon: { d: 'M2 12l4-4 3 2 5-6M10 4h4v4' } },
  { id: 'short', label: 'Short position', clicks: 1, pts: 3, icon: { d: 'M2 4l4 4 3-2 5 6M10 12h4V8' } },
];
const TOOL = Object.fromEntries(TOOLS.map((t) => [t.id, t]));
export const DRAWING_TYPES = TOOLS.filter((t) => t.id !== 'cursor').map((t) => t.id);
const DEFAULT_COLOR = { trend: AMBER, arrow: AMBER, hline: AMBER, vline: '#7a8089', channel: '#4c9aff', fib: null, fibext: null, zone: '#4c9aff', rect: '#b48cff', free: '#e6e8ee', text: '#e6e8ee', range: '#4c9aff', rr: null, long: null, short: null };
export const PALETTE = ['#f5a623', '#e6e8ee', '#16c784', '#ea3943', '#4c9aff', '#b48cff', '#35c9d6', '#f0e442', '#ff8c3a', '#7a8089'];

// ------------------------------------------------------------------ pure maths (unit-tested)
export const FIB_RETRACEMENT = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
export const FIB_EXTENSION = [0, 0.618, 1, 1.272, 1.618, 2, 2.618];
const FIB_COLORS = { 0: '#8a8f98', 0.236: '#ea3943', 0.382: '#f5a623', 0.5: '#16c784', 0.618: '#35c9d6', 0.786: '#4c9aff', 1: '#8a8f98' };
const fibColor = (lv) => FIB_COLORS[lv] || '#b48cff';

/** Retracement of the move a -> b: level 0 is the end of the move (b), level 1 its start (a). */
export function fibRetracement(a, b, levels = FIB_RETRACEMENT) {
  return levels.map((level) => ({ level, price: b + (a - b) * level }));
}
/** Extension: the a -> b move projected from c. Level 1 is c + (b - a). */
export function fibExtension(a, b, c, levels = FIB_EXTENSION) {
  return levels.map((level) => ({ level, price: c + (b - a) * level }));
}

/**
 * Risk/reward and P&L for an entry/stop/target. `side` is inferred from the target when not
 * given. P&L figures are gross (price move × quantity): no fees, funding or slippage.
 */
export function positionStats({ entry, stop, target, side, notional, qty, last } = {}) {
  if (![entry, stop, target].every(Number.isFinite) || entry <= 0) return null;
  const s = side || (target >= entry ? 'long' : 'short');
  const dir = s === 'long' ? 1 : -1;
  const risk = (entry - stop) * dir, reward = (target - entry) * dir;
  const q = Number.isFinite(qty) ? qty : Number.isFinite(notional) ? notional / entry : null;
  const valid = risk > 0 && reward > 0;
  return {
    side: s, valid, risk, reward,
    rr: risk > 0 ? reward / risk : null,
    riskPct: (risk / entry) * 100, rewardPct: (reward / entry) * 100,
    qty: q,
    pnlStop: q == null ? null : -risk * q,
    pnlTarget: q == null ? null : reward * q,
    pnlLast: q == null || !Number.isFinite(last) ? null : (last - entry) * dir * q,
  };
}

/** Price-range measure between two anchors. */
export function rangeStats(a, b) {
  const dPrice = b.p - a.p;
  return { dPrice, pct: a.p !== 0 ? (dPrice / a.p) * 100 : null, dtMs: b.t - a.t };
}

export function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1, len2 = dx * dx + dy * dy;
  let u = len2 > 0 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
  u = Math.max(0, Math.min(1, u));
  return Math.hypot(px - (x1 + u * dx), py - (y1 + u * dy));
}

export function fmtSpan(ms) {
  const a = Math.abs(ms), sign = ms < 0 ? '-' : '';
  if (a < 60e3) return `${sign}${Math.round(a / 1000)}s`;
  if (a < 3600e3) return `${sign}${Math.floor(a / 60e3)}m ${Math.round((a % 60e3) / 1000)}s`;
  if (a < 86400e3) return `${sign}${Math.floor(a / 3600e3)}h ${Math.round((a % 3600e3) / 60e3)}m`;
  return `${sign}${Math.floor(a / 86400e3)}d ${Math.round((a % 86400e3) / 3600e3)}h`;
}

/** Reduce a freehand path to at most `max` points by even decimation (keeps both ends). */
export function simplifyPath(pts, max = 600) {
  if (pts.length <= max) return pts;
  const out = [];
  const step = (pts.length - 1) / (max - 1);
  for (let i = 0; i < max; i++) out.push(pts[Math.round(i * step)]);
  return out;
}

const HEX = /^#[0-9a-fA-F]{6}$/;
/** Validate a drawing loaded from storage. Returns a clean copy or null. */
export function sanitizeDrawing(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const def = TOOL[raw.type];
  if (!def || raw.type === 'cursor' || !Array.isArray(raw.pts)) return null;
  const pts = [];
  for (const p of raw.pts.slice(0, 2000)) {
    if (!p || !Number.isFinite(p.t) || !Number.isFinite(p.p)) return null;
    pts.push({ t: p.t, p: p.p });
  }
  if (raw.type === 'free' ? pts.length < 2 : pts.length !== def.pts) return null;
  const out = { id: typeof raw.id === 'string' && raw.id.length <= 40 ? raw.id : newId(), type: raw.type, pts };
  out.color = HEX.test(raw.color || '') ? raw.color : DEFAULT_COLOR[raw.type];
  out.width = [1, 2, 3, 4].includes(raw.width) ? raw.width : 1;
  if (typeof raw.text === 'string') out.text = raw.text.slice(0, 200);
  if (Number.isFinite(raw.notional) && raw.notional > 0) out.notional = Math.min(raw.notional, 1e12);
  return out;
}

let idSeq = 0;
function newId() { return `d${Date.now().toString(36)}${(idSeq++).toString(36)}`; }

const withAlpha = (hex, a) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
};

// Geometry of a position box (long / short / rr) in pixels.
function posBox(P) {
  const xL = Math.min(P[0].x, P[1].x), xR = Math.max(P[0].x + 24, P[1].x);
  return { xL, xR, yE: P[0].y, yS: P[1].y, yT: P[2].y };
}

/** Handle positions for a drawing given its projected points. */
export function handlesOf(d, P) {
  switch (d.type) {
    case 'hline': case 'vline': case 'free': return [];
    case 'long': case 'short': case 'rr': {
      const b = posBox(P);
      return [{ x: b.xL, y: b.yE, i: 0 }, { x: b.xR, y: b.yS, i: 1 }, { x: b.xR, y: b.yT, i: 2 }, { x: b.xR, y: b.yE, i: 3 }];
    }
    default: return P.map((p, i) => ({ x: p.x, y: p.y, i }));
  }
}

/**
 * Hit test in pane pixels. Returns { part: 'handle', index } | { part: 'body' } | null.
 * `size` = { width, height } of the pane; `tol` in pixels.
 */
export function hitTest(d, P, x, y, size, tol = 6) {
  for (const hd of handlesOf(d, P)) if (Math.abs(x - hd.x) <= tol + 1 && Math.abs(y - hd.y) <= tol + 1) return { part: 'handle', index: hd.i };
  const seg = (a, b) => distToSegment(x, y, a.x, a.y, b.x, b.y) <= tol;
  const inBox = (x0, y0, x1, y1) => x >= Math.min(x0, x1) - tol && x <= Math.max(x0, x1) + tol && y >= Math.min(y0, y1) - tol && y <= Math.max(y0, y1) + tol;
  let hit = false;
  switch (d.type) {
    case 'trend': case 'arrow': hit = seg(P[0], P[1]); break;
    case 'hline': hit = Math.abs(y - P[0].y) <= tol; break;
    case 'vline': hit = Math.abs(x - P[0].x) <= tol; break;
    case 'channel': {
      const dy = P[2].y - lineYAt(P[0], P[1], P[2].x);
      hit = seg(P[0], P[1]) || seg({ x: P[0].x, y: P[0].y + dy }, { x: P[1].x, y: P[1].y + dy });
      break;
    }
    case 'fib': {
      const x0 = Math.min(P[0].x, P[1].x);
      hit = seg(P[0], P[1]) || (x >= x0 - tol && (Math.abs(y - P[0].y) <= tol || Math.abs(y - P[1].y) <= tol));
      break;
    }
    case 'fibext': hit = seg(P[0], P[1]) || seg(P[1], P[2]) || (x >= P[2].x - tol && Math.abs(y - P[2].y) <= tol); break;
    case 'zone': hit = x >= Math.min(P[0].x, P[1].x) - tol && y >= Math.min(P[0].y, P[1].y) - tol && y <= Math.max(P[0].y, P[1].y) + tol; break;
    case 'rect': case 'range': hit = inBox(P[0].x, P[0].y, P[1].x, P[1].y); break;
    case 'free': for (let i = 1; i < P.length && !hit; i++) hit = seg(P[i - 1], P[i]); break;
    case 'text': { const b = d._box; hit = b ? inBox(b.x, b.y, b.x + b.w, b.y + b.h) : Math.hypot(x - P[0].x, y - P[0].y) <= 10; break; }
    case 'long': case 'short': case 'rr': { const b = posBox(P); hit = inBox(b.xL, Math.min(b.yS, b.yT), b.xR, Math.max(b.yS, b.yT)); break; }
    default: break;
  }
  return hit ? { part: 'body' } : null;
}
function lineYAt(a, b, x) { return b.x === a.x ? a.y : a.y + ((b.y - a.y) * (x - a.x)) / (b.x - a.x); }

// ------------------------------------------------------------------ the layer
const SVG_NS = 'http://www.w3.org/2000/svg';
function icon(def) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16'); svg.setAttribute('width', '16'); svg.setAttribute('height', '16');
  if (def.f) { const f = document.createElementNS(SVG_NS, 'path'); f.setAttribute('d', def.f); f.setAttribute('fill', 'currentColor'); f.setAttribute('opacity', '0.25'); svg.appendChild(f); }
  const p = document.createElementNS(SVG_NS, 'path');
  p.setAttribute('d', def.d); p.setAttribute('fill', 'none'); p.setAttribute('stroke', 'currentColor'); p.setAttribute('stroke-width', '1.3');
  p.setAttribute('stroke-linecap', 'round'); p.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(p);
  for (const [cx, cy, r] of def.c || []) {
    const c = document.createElementNS(SVG_NS, 'circle');
    c.setAttribute('cx', cx); c.setAttribute('cy', cy); c.setAttribute('r', r); c.setAttribute('fill', '#000'); c.setAttribute('stroke', 'currentColor'); c.setAttribute('stroke-width', '1.1');
    svg.appendChild(c);
  }
  return svg;
}

const layers = new Set();   // every live layer, so charts on the same market stay in sync

/**
 * new DrawingLayer({ stage, toolbar, focusEl, adapter, onChange, store })
 *   stage    element whose top-left is the main pane's top-left (the chart container)
 *   toolbar  element the tool buttons are built into
 *   adapter  { timeToX(ms), xToTime(x, snapToBar), priceToY(p), yToPrice(y), paneSize(), lastPrice(), fmtPrice(p), setPanEnabled(bool) }
 *   store    { get(key) -> Promise<array|null>, set(key, value) }  (defaults to ui:get / ui:set)
 *            get() must reject when the read fails: the layer then shows the failure, keeps what the
 *            user draws in memory and saves nothing for that market until a retry reads the store.
 */
export class DrawingLayer {
  constructor({ stage, toolbar, focusEl, adapter, onChange, store }) {
    this.stage = stage; this.toolbarEl = toolbar; this.focusEl = focusEl || stage; this.ad = adapter;
    this.onChange = onChange || (() => {});
    // core.invoke (not core.uiGet, which turns errors into the fallback) so a failed read is seen.
    this.store = store || { get: (k) => invoke('ui:get', { key: k }), set: (k, v) => uiSet(k, v) };
    this.loadError = null;
    this.items = []; this.key = null; this.tool = 'cursor';
    this.selectedId = null; this.draft = null; this.step = 0; this.drag = null; this.hidden = false;
    this._requestUpdate = null; this._saveTimer = null; this._dirty = false; this._loadSeq = 0;
    this._priceViews = []; this._timeViews = [];

    // lightweight-charts series primitive: paints all drawings and their axis labels.
    const self = this;
    const renderer = { draw(target) { target.useMediaCoordinateSpace(({ context, mediaSize }) => self._render(context, mediaSize)); } };
    const paneView = { zOrder: () => 'normal', renderer: () => renderer };
    const paneViews = [paneView];
    this.primitive = {
      attached(p) { self._requestUpdate = p.requestUpdate; },
      detached() { self._requestUpdate = null; },
      updateAllViews() { self._buildAxisViews(); },
      paneViews: () => paneViews,
      priceAxisViews: () => self._priceViews,
      timeAxisViews: () => self._timeViews,
      hitTest(x, y) {
        if (self.tool !== 'cursor' || self.hidden || self.drag) return null;
        const hit = self._hitAll(x, y);
        if (!hit) return null;
        return { cursorStyle: hit.part === 'handle' ? 'grab' : 'pointer', externalId: `drawing:${hit.d.id}`, zOrder: 'normal' };
      },
    };

    this._onDown = (e) => this._mouseDown(e);
    this._onMove = (e) => this._mouseMove(e);
    this._onUp = (e) => this._mouseUp(e);
    this._onDbl = (e) => this._dblClick(e);
    stage.addEventListener('mousedown', this._onDown, true);
    stage.addEventListener('mousemove', this._onMove, true);
    stage.addEventListener('dblclick', this._onDbl, true);
    // Another chart on the same market saved: adopt its list (it read the store successfully).
    this._offSync = bus.on('drawings:saved', (m) => {
      if (!m || m.from === this || m.key !== this.key || this.drag || this.draft) return;
      if (this.loadError) this._recover(m.items); else this._adopt(m.items);
    });
    layers.add(this);

    this._buildToolbar();
    this._buildEditBar();
    this.warnText = h('span');
    this.warnEl = h('div.axc-dwarn', { hidden: true }, this.warnText, h('button.axc-dbtn', { type: 'button', title: 'Read the saved drawings again', onclick: () => this.retryLoad() }, 'RETRY'));
    this.warnEl.addEventListener('mousedown', (e) => e.stopPropagation(), false);
    stage.appendChild(this.warnEl);
  }

  // ---------------------------------------------------------------- public API
  list() { return this.items.map((d) => ({ id: d.id, type: d.type, pts: d.pts.map((p) => ({ ...p })), color: d.color, width: d.width, text: d.text, notional: d.notional })); }

  /** Add a drawing programmatically. Returns its id, or null when the definition is invalid. */
  add(raw) {
    const d = sanitizeDrawing(raw);
    if (!d) return null;
    this.items.push(d);
    this._changed();
    return d.id;
  }
  remove(id) {
    const n = this.items.length;
    this.items = this.items.filter((d) => d.id !== id);
    if (this.selectedId === id) this.select(null);
    if (this.items.length !== n) this._changed();
  }
  clear() { if (!this.items.length) return; this.items = []; this.select(null); this._changed(); }
  select(id) {
    this.selectedId = id && this.items.some((d) => d.id === id) ? id : null;
    this._syncEditBar();
    this._redraw();
  }
  setHidden(hidden) { this.hidden = !!hidden; if (hidden) this.select(null); this._syncToolbar(); this._redraw(); }

  setTool(id) {
    if (!TOOL[id]) return;
    this.tool = id; this.draft = null; this.step = 0;
    if (id !== 'cursor') { this.select(null); if (this.hidden) this.setHidden(false); }
    this.ad.setPanEnabled(id === 'cursor');
    this.stage.classList.toggle('axc-placing', id !== 'cursor');
    this._syncToolbar();
    this._redraw();
  }

  /** Load the drawings stored for a market key (flushes pending saves for the previous key first). */
  async load(key) {
    this.flush();
    clearTimeout(this._saveTimer); this._saveTimer = null; this._dirty = false;   // unsaved after a failed load: dropped with the old key
    const seq = ++this._loadSeq;
    this.key = key; this.items = []; this.selectedId = null; this.draft = null; this.loadError = null;
    this._syncEditBar(); this._syncWarn(); this._redraw();
    if (!key) return;
    let raw = null;
    try { raw = await this.store.get(`drawings:${key}`); }
    catch (e) {
      if (seq !== this._loadSeq) return;
      this._loadFailed(e);
      return;
    }
    if (seq !== this._loadSeq) return;          // symbol changed again while loading
    this._adopt(raw);
  }

  /** Read the stored drawings again after a failed load; drawings made meanwhile are kept and saved. */
  async retryLoad() {
    const key = this.key;
    if (!key || !this.loadError) return;
    const seq = ++this._loadSeq;
    let raw;
    try { raw = await this.store.get(`drawings:${key}`); }
    catch (e) { if (seq === this._loadSeq && key === this.key) this._loadFailed(e); return; }
    if (seq !== this._loadSeq || key !== this.key) return;
    this._recover(raw);
  }
  _loadFailed(e) {
    this.loadError = String(e?.message || e);
    console.error('[drawings] load failed', e);
    this._syncWarn();
  }
  // The stored list is readable again: stored drawings plus any drawn while it was not.
  _recover(raw) {
    const local = this.items;
    this.loadError = null;
    this._adopt(raw);
    const ids = new Set(this.items.map((d) => d.id));
    const extra = local.filter((d) => !ids.has(d.id));
    this._syncWarn();
    if (extra.length) { this.items.push(...extra); this._changed(); }
  }
  _syncWarn() {
    if (!this.warnEl) return;
    this.warnEl.hidden = !this.loadError;
    const txt = this.loadError ? `Saved drawings for ${this.key} could not be loaded (${this.loadError}); drawings are not being saved` : '';
    this.warnText.textContent = txt;
    this.warnEl.title = txt;
  }
  _adopt(raw) {
    this.items = (Array.isArray(raw) ? raw : []).map(sanitizeDrawing).filter(Boolean);
    if (!this.items.some((d) => d.id === this.selectedId)) this.selectedId = null;
    this._syncEditBar(); this._redraw();
  }
  /** Write pending changes now (called before the symbol changes and on destroy). */
  flush() {
    clearTimeout(this._saveTimer); this._saveTimer = null;
    // Never write over a stored list that could not be read (it would replace the user's drawings).
    if (!this._dirty || !this.key || this.loadError) return;
    this._dirty = false;
    const items = this.list();
    Promise.resolve(this.store.set(`drawings:${this.key}`, items)).catch((e) => console.error('[drawings] save failed', e));
    bus.emit('drawings:saved', { key: this.key, from: this, items });
  }

  /** Key handling (the chart forwards keydown): Delete removes the selection, Esc cancels. */
  handleKey(e) {
    const tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return false;
    if ((e.key === 'Delete' || e.key === 'Backspace') && this.selectedId) { this.remove(this.selectedId); return true; }
    if (e.key === 'Escape') {
      if (this.draft || this.tool !== 'cursor') { this.setTool('cursor'); return true; }
      if (this.selectedId) { this.select(null); return true; }
    }
    return false;
  }

  destroy() {
    this.flush();
    layers.delete(this);
    this._offSync();
    this.stage.removeEventListener('mousedown', this._onDown, true);
    this.stage.removeEventListener('mousemove', this._onMove, true);
    this.stage.removeEventListener('dblclick', this._onDbl, true);
    window.removeEventListener('mousemove', this._onMove, true);
    window.removeEventListener('mouseup', this._onUp, true);
    this.editBar.remove();
    this.warnEl.remove();
    this.toolbarEl.replaceChildren();
  }

  // ---------------------------------------------------------------- internals: state
  _redraw() { this._buildAxisViews(); if (this._requestUpdate) this._requestUpdate(); }
  _changed() {
    this._dirty = true;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.flush(), 400);
    this._redraw();
    this.onChange();
  }
  _sel() { return this.items.find((d) => d.id === this.selectedId) || null; }

  _project(d) {
    const ad = this.ad, size = ad.paneSize();
    const out = [];
    for (const pt of d.pts) {
      let x = ad.timeToX(pt.t), y = ad.priceToY(pt.p);
      if (d.type === 'hline' && x == null) x = size.width / 2;
      if (d.type === 'vline' && y == null) y = size.height / 2;
      if (x == null || y == null || !Number.isFinite(x) || !Number.isFinite(y)) return null;
      out.push({ x, y });
    }
    return out;
  }
  _hitAll(x, y) {
    const size = this.ad.paneSize();
    for (let i = this.items.length - 1; i >= 0; i--) {
      const d = this.items[i], P = this._project(d);
      if (!P) continue;
      const hit = hitTest(d, P, x, y, size, d.id === this.selectedId ? 7 : 5);
      if (hit && (hit.part === 'body' || d.id === this.selectedId)) return { d, P, ...hit };
      if (hit) return { d, P, part: 'body' };
    }
    return null;
  }

  // ---------------------------------------------------------------- internals: mouse
  _local(e) {
    const r = this.stage.getBoundingClientRect(), size = this.ad.paneSize();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    return { x, y, inside: x >= 0 && y >= 0 && x <= size.width && y <= size.height };
  }
  _pt(m) {
    const t = this.ad.xToTime(m.x, this.tool !== 'free'), p = this.ad.yToPrice(m.y);
    return t == null || p == null || !Number.isFinite(t) || !Number.isFinite(p) ? null : { t, p };
  }
  _track(on) {
    const f = on ? 'addEventListener' : 'removeEventListener';
    window[f]('mousemove', this._onMove, true);
    window[f]('mouseup', this._onUp, true);
  }

  // The edit bar lives inside the stage: its own controls handle those events.
  _ownUi(e) { return !!(e.target && this.editBar.contains(e.target)); }

  _mouseDown(e) {
    if (e.button !== 0 || this._ownUi(e)) return;
    const m = this._local(e);
    if (!m.inside) return;
    if (this.tool !== 'cursor') {
      this._pressed = true;              // cleared by the window mouseup that _toolDown tracks
      e.stopPropagation(); e.preventDefault();
      this.focusEl.focus({ preventScroll: true });
      this._toolDown(m);
      return;
    }
    if (this.hidden) return;
    const hit = this._hitAll(m.x, m.y);
    if (!hit) { if (this.selectedId) this.select(null); return; }
    e.stopPropagation(); e.preventDefault();          // keep the chart from starting a pan
    this.focusEl.focus({ preventScroll: true });
    this.select(hit.d.id);
    this.drag = { id: hit.d.id, part: hit.part, index: hit.index, sx: m.x, sy: m.y, P: hit.P.map((p) => ({ ...p })), moved: false };
    this._track(true);
  }

  _mouseMove(e) {
    const m = this._local(e);
    if (this.drag) {
      e.stopPropagation();
      this._applyDrag(m);
      return;
    }
    // Pressed state is tracked from our own down/up events (e.buttons is not set by every input source).
    if (this.draft) this._toolMove(m, this._pressed || e.buttons === 1);
  }

  _mouseUp(e) {
    this._pressed = false;
    const m = this._local(e);
    if (this.drag) {
      const moved = this.drag.moved;
      this.drag = null; this._track(false);
      if (moved) this._changed();
      return;
    }
    if (this.draft) this._toolUp(m);
  }

  _dblClick(e) {
    if (this.tool !== 'cursor' || this._ownUi(e)) return;
    const m = this._local(e);
    const hit = m.inside ? this._hitAll(m.x, m.y) : null;
    if (!hit) return;
    e.stopPropagation(); e.preventDefault();
    this.select(hit.d.id);
    const inp = this.editBar.querySelector('input.axc-dtext');
    if (inp && !inp.hidden) { inp.focus(); inp.select(); }
  }

  _applyDrag(m) {
    const d = this._sel(), dr = this.drag, ad = this.ad;
    if (!d || !dr) return;
    const dx = m.x - dr.sx, dy = m.y - dr.sy;
    if (!dr.moved && Math.hypot(dx, dy) < 2) return;
    dr.moved = true;
    const move = (i) => {
      const t = ad.xToTime(dr.P[i].x + dx, d.type !== 'free'), p = ad.yToPrice(dr.P[i].y + dy);
      if (t != null && p != null && Number.isFinite(t) && Number.isFinite(p)) d.pts[i] = { t, p };
    };
    const isPos = d.type === 'long' || d.type === 'short' || d.type === 'rr';
    if (dr.part === 'body') { for (let i = 0; i < d.pts.length; i++) move(i); }
    else if (isPos) {
      const p = ad.yToPrice(m.y), t = ad.xToTime(m.x);
      if (dr.index === 0) move(0);
      else if (dr.index === 1 && p != null) d.pts[1] = { t: d.pts[1].t, p };
      else if (dr.index === 2 && p != null) d.pts[2] = { t: d.pts[2].t, p };
      else if (dr.index === 3 && t != null) { d.pts[1] = { t, p: d.pts[1].p }; d.pts[2] = { t, p: d.pts[2].p }; }
      this._clampPosition(d);
    } else move(dr.index);
    this._syncEditBar(true);
    this._redraw();
  }

  // Long: stop below entry below target. Short: the reverse. Keeps the tool meaningful while dragging.
  _clampPosition(d) {
    if (d.type !== 'long' && d.type !== 'short') return;
    const e = d.pts[0].p, eps = Math.abs(e) * 1e-6 || 1e-9, dir = d.type === 'long' ? 1 : -1;
    if ((e - d.pts[1].p) * dir < eps) d.pts[1].p = e - dir * eps;
    if ((d.pts[2].p - e) * dir < eps) d.pts[2].p = e + dir * eps;
  }

  _toolDown(m) {
    const def = TOOL[this.tool], pt = this._pt(m);
    if (!pt) return;
    if (!this.draft) {
      const d = { id: newId(), type: this.tool, color: DEFAULT_COLOR[this.tool], width: 1, pts: [] };
      for (let i = 0; i < def.pts; i++) d.pts.push({ ...pt });
      if (d.type === 'text') d.text = 'Text';
      if (d.type === 'long' || d.type === 'short') {
        // Default box: 40 px of risk, 80 px of reward (2R), 150 px wide. All three are draggable.
        const dir = d.type === 'long' ? 1 : -1, ad = this.ad;
        const stop = ad.yToPrice(m.y + 40 * dir), target = ad.yToPrice(m.y - 80 * dir), tR = ad.xToTime(m.x + 150);
        if (stop == null || target == null || tR == null) return;
        d.pts = [pt, { t: tR, p: stop }, { t: tR, p: target }];
        d.notional = 1000;
        this._commit(d);
        return;
      }
      if (def.clicks === 1) { this._commit(d); if (d.type === 'text') this._focusText(); return; }
      this.draft = d; this.step = 1; this.downAt = m;
      this._track(true);
      this._redraw();
      return;
    }
    this._place(pt);
    this.step++;
    if (this.step >= def.clicks) this._commit(this.draft);
  }

  // Put the moving point(s) of the draft at pt.
  _place(pt) {
    const d = this.draft;
    if (d.type === 'rr') {
      const e = d.pts[0];
      if (this.step === 1) { d.pts[1] = { t: pt.t, p: pt.p }; d.pts[2] = { t: pt.t, p: e.p + (e.p - pt.p) * 2 }; }   // preview target at 2R
      else d.pts[2] = { t: d.pts[1].t, p: pt.p };
      return;
    }
    for (let i = this.step; i < d.pts.length; i++) d.pts[i] = { ...pt };
  }

  _toolMove(m, pressed) {
    const pt = this._pt(m);
    if (!pt) return;
    const d = this.draft;
    if (d.type === 'free') {
      if (!pressed) return;
      const last = this.lastFree;
      if (last && Math.hypot(m.x - last.x, m.y - last.y) < 3) return;
      if (!last) d.pts = [d.pts[0]];
      d.pts.push(pt); this.lastFree = m;
    } else this._place(pt);
    this._redraw();
  }

  _toolUp(m) {
    const d = this.draft, def = TOOL[this.tool];
    if (!d) return;
    if (d.type === 'free') {
      this.lastFree = null;
      if (d.pts.length >= 3) { d.pts = simplifyPath(d.pts); this._commit(d); } else { this.draft = null; this._track(false); this._redraw(); }
      return;
    }
    // Press-drag-release places the second point (click-click also works).
    if (this.step === 1 && this.downAt && Math.hypot(m.x - this.downAt.x, m.y - this.downAt.y) > 6) {
      const pt = this._pt(m);
      if (!pt) return;
      this._place(pt);
      this.step = 2;
      if (this.step >= def.clicks) this._commit(d);
    }
    this.downAt = null;
  }

  _commit(d) {
    this._track(false);
    this._pressed = false;
    this.draft = null; this.step = 0;
    this.items.push(d);
    this.setTool('cursor');
    this.select(d.id);
    this._changed();
  }
  _focusText() { const inp = this.editBar.querySelector('input.axc-dtext'); if (inp) { inp.focus(); inp.select(); } }

  // ---------------------------------------------------------------- internals: toolbar + edit bar
  _buildToolbar() {
    const bar = this.toolbarEl;
    bar.replaceChildren();
    this.toolBtns = {};
    for (const t of TOOLS) {
      const b = h('button.axc-tool', { type: 'button', title: t.label, 'aria-label': t.label, onclick: () => this.setTool(this.tool === t.id ? 'cursor' : t.id) }, icon(t.icon));
      this.toolBtns[t.id] = b; bar.appendChild(b);
    }
    bar.appendChild(h('div.axc-tool-sep'));
    this.hideBtn = h('button.axc-tool', { type: 'button', title: 'Hide / show drawings', 'aria-label': 'Hide or show drawings', onclick: () => this.setHidden(!this.hidden) },
      icon({ d: 'M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z', c: [[8, 8, 1.8]] }));
    // Two-click arm: the first click arms for 3 s, the second deletes every drawing on this market.
    let armed = null;
    this.clearBtn = h('button.axc-tool', { type: 'button', title: 'Delete all drawings on this market (click twice)', 'aria-label': 'Delete all drawings', onclick: () => {
      if (armed) { clearTimeout(armed); armed = null; this.clearBtn.classList.remove('armed'); this.clear(); return; }
      this.clearBtn.classList.add('armed');
      armed = setTimeout(() => { armed = null; this.clearBtn.classList.remove('armed'); }, 3000);
    } }, icon({ d: 'M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.5 9h6l.5-9' }));
    bar.append(this.hideBtn, this.clearBtn);
    this._syncToolbar();
  }
  _syncToolbar() {
    for (const [id, b] of Object.entries(this.toolBtns)) b.classList.toggle('on', id === this.tool);
    this.hideBtn.classList.toggle('on', this.hidden);
  }

  _buildEditBar() {
    const swatches = PALETTE.map((c) => h('button.axc-sw', { type: 'button', title: c, style: { background: c }, onclick: () => this._edit({ color: c }) }));
    this.colorInput = h('input.axc-dcolor', { type: 'color', title: 'Custom colour', oninput: (e) => this._edit({ color: e.target.value }) });
    this.widthBtns = [1, 2, 3].map((w) => h('button.axc-dw', { type: 'button', title: `Line width ${w}`, onclick: () => this._edit({ width: w }) }, h('i', { style: { height: `${w}px` } })));
    this.textInput = h('input.axc-dtext', { type: 'text', maxlength: 200, placeholder: 'label', spellcheck: 'false', oninput: (e) => this._edit({ text: e.target.value }), onkeydown: (e) => { if (e.key === 'Enter' || e.key === 'Escape') { e.stopPropagation(); e.target.blur(); this.focusEl.focus({ preventScroll: true }); } } });
    this.notionalInput = h('input.axc-dnum', { type: 'number', min: 1, step: 100, title: 'Position notional in quote currency (for the P&L labels)', oninput: (e) => { const v = Number(e.target.value); if (Number.isFinite(v) && v > 0) this._edit({ notional: v }); } });
    this.notionalWrap = h('label.axc-dlabel', 'NOTIONAL ', this.notionalInput);
    this.infoEl = h('span.axc-dinfo');
    this.editBar = h('div.axc-dedit', { hidden: true },
      this.infoEl, h('span.axc-dsw', swatches, this.colorInput), h('span.axc-dws', this.widthBtns), this.textInput, this.notionalWrap,
      h('button.axc-dbtn', { type: 'button', title: 'Delete drawing (Del)', onclick: () => this.selectedId && this.remove(this.selectedId) }, 'DELETE'));
    // Clicks inside the bar must not reach the chart (they would deselect the drawing).
    this.editBar.addEventListener('mousedown', (e) => e.stopPropagation(), false);
    this.stage.appendChild(this.editBar);
  }
  _edit(patch) {
    const d = this._sel();
    if (!d) return;
    Object.assign(d, patch);
    this._syncEditBar(true);
    this._changed();
  }
  _syncEditBar(keepFocus = false) {
    const d = this._sel();
    this.editBar.hidden = !d;
    if (!d) return;
    const tool = TOOL[d.type];
    this.infoEl.textContent = tool.label.replace(/ \(.*\)$/, '').toUpperCase();
    const fixedColour = d.type === 'long' || d.type === 'short' || d.type === 'rr';
    this.editBar.querySelector('.axc-dsw').hidden = fixedColour;
    if (HEX.test(d.color || '')) this.colorInput.value = d.color;
    this.widthBtns.forEach((b, i) => b.classList.toggle('on', d.width === i + 1));
    this.editBar.querySelector('.axc-dws').hidden = fixedColour || d.type === 'text';
    const hasText = !fixedColour && d.type !== 'range';
    this.textInput.hidden = !hasText;
    if (hasText && !(keepFocus && document.activeElement === this.textInput)) this.textInput.value = d.text || '';
    const isPos = d.type === 'long' || d.type === 'short';
    this.notionalWrap.hidden = !isPos;
    if (isPos && !(keepFocus && document.activeElement === this.notionalInput)) this.notionalInput.value = String(d.notional || 1000);
  }

  // ---------------------------------------------------------------- internals: axis labels
  _buildAxisViews() {
    const pv = [], tv = [];
    if (!this.hidden) {
      const view = (coord, text, back, fg = '#000') => ({ coordinate: () => coord, text: () => text, textColor: () => fg, backColor: () => back, visible: () => true, tickVisible: () => true });
      for (const d of this.items.concat(this.draft ? [this.draft] : [])) {
        const sel = d.id === this.selectedId || d === this.draft;
        if (d.type === 'hline') {
          const y = this.ad.priceToY(d.pts[0].p);
          if (y != null) pv.push(view(y, this.ad.fmtPrice(d.pts[0].p), d.color || AMBER));
        } else if (d.type === 'vline') {
          const x = this.ad.timeToX(d.pts[0].t);
          if (x != null) tv.push(view(x, fmtUtc(d.pts[0].t), d.color || '#7a8089'));
        } else if (d.type === 'long' || d.type === 'short' || d.type === 'rr') {
          const cols = ['#c8ccd4', DOWN, UP];
          d.pts.forEach((pt, i) => { const y = this.ad.priceToY(pt.p); if (y != null) pv.push(view(y, this.ad.fmtPrice(pt.p), cols[i], i === 0 ? '#000' : '#fff')); });
        } else if (sel) {
          for (const pt of d.pts.slice(0, 3)) {
            const y = this.ad.priceToY(pt.p), x = this.ad.timeToX(pt.t);
            if (y != null) pv.push(view(y, this.ad.fmtPrice(pt.p), '#3a3f47', '#fff'));
            if (x != null) tv.push(view(x, fmtUtc(pt.t), '#3a3f47', '#fff'));
          }
        }
      }
    }
    this._priceViews = pv; this._timeViews = tv;
  }

  // ---------------------------------------------------------------- internals: painting
  _render(ctx, size) {
    if (this.hidden) return;
    const W = size.width, H = size.height;
    ctx.save();
    ctx.font = FONT; ctx.textBaseline = 'middle'; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    for (const d of this.items) this._paint(ctx, d, W, H, d.id === this.selectedId);
    if (this.draft) this._paint(ctx, this.draft, W, H, true);
    ctx.restore();
  }

  _paint(ctx, d, W, H, selected) {
    const P = this._project(d);
    if (!P) return;
    const col = d.color || AMBER, ad = this.ad;
    ctx.lineWidth = d.width || 1; ctx.strokeStyle = col; ctx.fillStyle = col; ctx.setLineDash([]);
    const line = (x1, y1, x2, y2) => { ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); };
    const hl = (y, x1 = 0, x2 = W) => line(x1, Math.round(y) + 0.5, x2, Math.round(y) + 0.5);
    // Text on a dark plate so labels stay readable over candles.
    const label = (text, x, y, { color = col, align = 'left', plate = true } = {}) => {
      const w = ctx.measureText(text).width;
      // Kept inside the pane so a box near the right edge never loses its numbers.
      const lx = Math.max(4, Math.min(W - w - 4, align === 'right' ? x - w : align === 'center' ? x - w / 2 : x));
      if (plate) { ctx.fillStyle = 'rgba(0,0,0,.78)'; ctx.fillRect(lx - 3, y - 8, w + 6, 16); }
      ctx.fillStyle = color; ctx.textAlign = 'left'; ctx.fillText(text, lx, y + 0.5);
      return { x: lx - 3, y: y - 8, w: w + 6, h: 16 };
    };

    switch (d.type) {
      case 'trend': line(P[0].x, P[0].y, P[1].x, P[1].y); if (d.text) label(d.text, (P[0].x + P[1].x) / 2, (P[0].y + P[1].y) / 2 - 10, { align: 'center' }); break;
      case 'arrow': {
        line(P[0].x, P[0].y, P[1].x, P[1].y);
        const a = Math.atan2(P[1].y - P[0].y, P[1].x - P[0].x), s = 8 + (d.width || 1) * 2;
        ctx.beginPath(); ctx.moveTo(P[1].x, P[1].y);
        ctx.lineTo(P[1].x - s * Math.cos(a - 0.4), P[1].y - s * Math.sin(a - 0.4));
        ctx.lineTo(P[1].x - s * Math.cos(a + 0.4), P[1].y - s * Math.sin(a + 0.4));
        ctx.closePath(); ctx.fill();
        if (d.text) label(d.text, P[0].x, P[0].y + (P[1].y < P[0].y ? 12 : -12), { align: 'center' });
        break;
      }
      case 'hline': hl(P[0].y); label(`${d.text ? `${d.text}  ` : ''}${ad.fmtPrice(d.pts[0].p)}`, W - 6, P[0].y - 9, { align: 'right' }); break;
      case 'vline': { const x = Math.round(P[0].x) + 0.5; line(x, 0, x, H); if (d.text) label(d.text, x + 6, 12); break; }
      case 'channel': {
        const dy = P[2].y - lineYAt(P[0], P[1], P[2].x);
        ctx.fillStyle = withAlpha(col, 0.08);
        ctx.beginPath(); ctx.moveTo(P[0].x, P[0].y); ctx.lineTo(P[1].x, P[1].y); ctx.lineTo(P[1].x, P[1].y + dy); ctx.lineTo(P[0].x, P[0].y + dy); ctx.closePath(); ctx.fill();
        line(P[0].x, P[0].y, P[1].x, P[1].y); line(P[0].x, P[0].y + dy, P[1].x, P[1].y + dy);
        ctx.setLineDash([4, 4]); ctx.globalAlpha = 0.6; line(P[0].x, P[0].y + dy / 2, P[1].x, P[1].y + dy / 2); ctx.globalAlpha = 1; ctx.setLineDash([]);
        if (d.text) label(d.text, P[0].x + 4, P[0].y - 10);
        break;
      }
      case 'fib': case 'fibext': {
        const ext = d.type === 'fibext';
        const levels = ext ? fibExtension(d.pts[0].p, d.pts[1].p, d.pts[2].p) : fibRetracement(d.pts[0].p, d.pts[1].p);
        const x0 = ext ? P[2].x : Math.min(P[0].x, P[1].x);
        ctx.setLineDash([3, 3]); ctx.strokeStyle = withAlpha(d.color || '#8a8f98', 0.7);
        line(P[0].x, P[0].y, P[1].x, P[1].y); if (ext) line(P[1].x, P[1].y, P[2].x, P[2].y);
        ctx.setLineDash([]);
        let prevY = null, prevC = null;
        for (const lv of levels) {
          const y = ad.priceToY(lv.price);
          if (y == null) continue;
          const c = d.color || fibColor(lv.level);
          if (prevY != null) { ctx.fillStyle = withAlpha(prevC, 0.05); ctx.fillRect(x0, Math.min(prevY, y), W - x0, Math.abs(y - prevY)); }
          ctx.strokeStyle = c; hl(y, x0, W);
          label(`${(lv.level * 100).toFixed(1)}%  ${ad.fmtPrice(lv.price)}`, x0 + 4, y - 8, { color: c, plate: false });
          prevY = y; prevC = c;
        }
        if (d.text) label(d.text, x0 + 4, Math.min(P[0].y, P[1].y) - 22, { color: d.color || '#c8ccd4' });
        break;
      }
      case 'zone': {
        const x0 = Math.min(P[0].x, P[1].x), y0 = Math.min(P[0].y, P[1].y), y1 = Math.max(P[0].y, P[1].y);
        ctx.fillStyle = withAlpha(col, 0.13); ctx.fillRect(x0, y0, W - x0, y1 - y0);
        hl(y0, x0, W); hl(y1, x0, W);
        const lo = Math.min(d.pts[0].p, d.pts[1].p), hi = Math.max(d.pts[0].p, d.pts[1].p);
        label(`${d.text ? `${d.text}  ` : ''}${ad.fmtPrice(lo)} – ${ad.fmtPrice(hi)}`, x0 + 4, (y0 + y1) / 2, { plate: y1 - y0 < 18 });
        break;
      }
      case 'rect': {
        const x = Math.min(P[0].x, P[1].x), y = Math.min(P[0].y, P[1].y), w = Math.abs(P[1].x - P[0].x), hh = Math.abs(P[1].y - P[0].y);
        ctx.fillStyle = withAlpha(col, 0.1); ctx.fillRect(x, y, w, hh); ctx.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, Math.round(w), Math.round(hh));
        if (d.text) label(d.text, x + 4, y + 10, { plate: false });
        break;
      }
      case 'free': {
        ctx.beginPath(); P.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y))); ctx.stroke();
        if (d.text) label(d.text, P[0].x + 4, P[0].y - 10);
        break;
      }
      case 'text': {
        ctx.font = `12px ${MONO}`;
        d._box = label(d.text || 'Text', P[0].x + 6, P[0].y, { color: col });
        ctx.font = FONT;
        ctx.fillStyle = col; ctx.fillRect(P[0].x - 1.5, P[0].y - 1.5, 3, 3);
        break;
      }
      case 'range': {
        const st = rangeStats(d.pts[0], d.pts[1]), up = st.dPrice >= 0, c = up ? UP : DOWN;
        const x = Math.min(P[0].x, P[1].x), w = Math.abs(P[1].x - P[0].x), y = Math.min(P[0].y, P[1].y), hh = Math.abs(P[1].y - P[0].y);
        ctx.fillStyle = withAlpha(c, 0.12); ctx.fillRect(x, y, w, hh);
        ctx.strokeStyle = c; hl(P[0].y, x, x + w); hl(P[1].y, x, x + w);
        const mx = x + w / 2, a = up ? -1 : 1;
        line(mx, P[0].y, mx, P[1].y);
        if (hh > 10) { ctx.beginPath(); ctx.moveTo(mx, P[1].y); ctx.lineTo(mx - 4, P[1].y - a * 7); ctx.lineTo(mx + 4, P[1].y - a * 7); ctx.closePath(); ctx.fillStyle = c; ctx.fill(); }
        const txt = `${st.dPrice >= 0 ? '+' : '−'}${ad.fmtPrice(Math.abs(st.dPrice))}  (${st.pct == null ? '—' : `${st.pct >= 0 ? '+' : ''}${st.pct.toFixed(2)}%`})  ·  ${fmtSpan(st.dtMs)}`;
        label(txt, mx, up ? y - 12 : y + hh + 12, { color: c, align: 'center' });
        break;
      }
      case 'long': case 'short': case 'rr': this._paintPosition(ctx, d, P, label, hl); break;
      default: break;
    }

    if (selected) {
      ctx.setLineDash([]); ctx.lineWidth = 1;
      for (const hd of handlesOf(d, P)) {
        ctx.fillStyle = '#000'; ctx.strokeStyle = '#fff';
        ctx.fillRect(hd.x - 3.5, hd.y - 3.5, 7, 7); ctx.strokeRect(hd.x - 3.5, hd.y - 3.5, 7, 7);
      }
      if (d.type === 'hline' || d.type === 'vline' || d.type === 'free') {
        const p = d.type === 'hline' ? { x: W / 2, y: P[0].y } : d.type === 'vline' ? { x: P[0].x, y: H / 2 } : P[0];
        ctx.fillStyle = '#000'; ctx.strokeStyle = '#fff'; ctx.fillRect(p.x - 3.5, p.y - 3.5, 7, 7); ctx.strokeRect(p.x - 3.5, p.y - 3.5, 7, 7);
      }
    }
  }

  _paintPosition(ctx, d, P, label, hl) {
    const ad = this.ad, b = posBox(P);
    const entry = d.pts[0].p, stop = d.pts[1].p, target = d.pts[2].p;
    const st = positionStats({ entry, stop, target, side: d.type === 'rr' ? undefined : d.type, notional: d.type === 'rr' ? undefined : (d.notional || 1000), last: ad.lastPrice() });
    if (!st) return;
    const w = b.xR - b.xL;
    ctx.fillStyle = withAlpha(UP, 0.16); ctx.fillRect(b.xL, Math.min(b.yE, b.yT), w, Math.abs(b.yT - b.yE));
    ctx.fillStyle = withAlpha(DOWN, 0.16); ctx.fillRect(b.xL, Math.min(b.yE, b.yS), w, Math.abs(b.yS - b.yE));
    ctx.lineWidth = 1;
    ctx.strokeStyle = UP; hl(b.yT, b.xL, b.xR);
    ctx.strokeStyle = DOWN; hl(b.yS, b.xL, b.xR);
    ctx.strokeStyle = '#c8ccd4'; hl(b.yE, b.xL, b.xR);
    const pct = (v) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2)}%`;
    const usd = (v) => `${v >= 0 ? '+' : '−'}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const mx = b.xL + w / 2, tAbove = b.yT < b.yE;
    const money = st.pnlTarget != null;
    label(`TARGET ${ad.fmtPrice(target)}  ${pct(st.rewardPct)}${money ? `  ${usd(st.pnlTarget)}` : ''}`, mx, tAbove ? b.yT - 11 : b.yT + 11, { color: UP, align: 'center' });
    label(`STOP ${ad.fmtPrice(stop)}  ${pct(-st.riskPct)}${money ? `  ${usd(st.pnlStop)}` : ''}`, mx, tAbove ? b.yS + 11 : b.yS - 11, { color: DOWN, align: 'center' });
    const rr = st.rr == null ? '—' : st.rr.toFixed(2);
    let mid = `${st.side.toUpperCase()} ${ad.fmtPrice(entry)}  R:R ${rr}`;
    if (money) {
      mid += `  $${Math.round(d.notional || 1000).toLocaleString('en-US')}  qty ${st.qty >= 100 ? st.qty.toFixed(1) : st.qty.toPrecision(4)}`;
      if (st.pnlLast != null) mid += `  now ${usd(st.pnlLast)}`;
    }
    if (!st.valid) mid += '  (stop/target on the wrong side)';
    label(mid, mx, b.yE, { color: '#e6e8ee', align: 'center' });
  }
}

function fmtUtc(t) {
  const iso = new Date(t).toISOString();
  return `${iso.slice(5, 10)} ${iso.slice(11, 16)}`;
}

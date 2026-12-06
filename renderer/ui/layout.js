// Panel framework for the shell: panels with collapsible/maximizable headers, draggable
// splitters, named workspaces (persisted with ui:set), a virtualized table, modal confirmation
// and context menus. Everything renders through h()/setText() so external text is never parsed.
import { h, setText, state, bus, uiGet, uiSet, toast } from './core.js';

// ------------------------------------------------------------------ time
// Exchange-corrected "now": the engine's clock offset (local clock runs ~1 s behind venues).
export function nowMs() {
  const off = Number(state.clock?.offsetMs);
  return Date.now() + (Number.isFinite(off) ? off : 0);
}
// Freshness classification used by every value cell: 'live' | 'aging' | 'stale' | 'none'.
export function freshness(t, staleMs, now = nowMs()) {
  if (!t || !Number.isFinite(+t)) return 'none';
  const age = now - t;
  if (age > staleMs) return 'stale';
  if (age > staleMs / 2) return 'aging';
  return 'live';
}
// Staleness limits of the market hub (engine/market/hub.js midStaleMs / ctxStaleMs). The hub's own
// `stale` flag is computed when a value is pushed and only changed values are pushed, so a merged
// map would keep stale=false forever once updates stop: the renderer re-derives it from the age.
export const MID_STALE_MS = 30000;
export const CTX_STALE_MS = 60000;
export const midStale = (m, now = nowMs()) => !m || m.stale === true || !m.t || now - m.t > MID_STALE_MS;
export const ctxStale = (c, now = nowMs()) => !c || c.stale === true || !c.t || now - c.t > CTX_STALE_MS;

// ------------------------------------------------------------------ tooltips for clipped text
// Text cut off by its box (ellipsis or hard clip), a select showing only part of its choice and an
// empty input whose placeholder is cut can all be read on hover. An author-written title always
// wins; a title this helper added is removed again once the text fits. Pure; tested.
//   m: { tag, scrollWidth, clientWidth, text, title, auto, value, placeholder, selectedText, clips }
//   -> { set: string } | { clear: true } | null
export function clipTitle(m) {
  if (!m || (m.title && !m.auto)) return null;
  const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const tag = String(m.tag || '').toUpperCase();
  let want = '';
  if (tag === 'SELECT') want = clean(m.selectedText);
  else if (tag === 'INPUT' || tag === 'TEXTAREA') want = clean(m.value) ? (Number(m.scrollWidth) - Number(m.clientWidth) > 1 ? clean(m.value) : '') : clean(m.placeholder);
  else if (m.clips !== false && Number(m.scrollWidth) - Number(m.clientWidth) > 1) want = clean(m.text);
  if (want) return m.title === want ? null : { set: want };
  return m.auto && m.title ? { clear: true } : null;
}
// One delegated listener for the whole window: looks at the hovered element and up to two parents.
export function installClipTitles(root = document) {
  if (!root || root.__axClipTitles) return;
  root.__axClipTitles = true;
  root.addEventListener('mouseover', (ev) => {
    let el = ev.target;
    for (let i = 0; i < 3 && el && el.nodeType === 1 && el !== document.body; i++, el = el.parentElement) {
      const tag = el.tagName;
      const field = tag === 'SELECT' || tag === 'INPUT' || tag === 'TEXTAREA';
      if (!field && el.childElementCount > 6) break;
      let clips = true;
      if (!field) {
        const cs = getComputedStyle(el);
        clips = cs.textOverflow === 'ellipsis' || cs.overflowX === 'hidden' || cs.overflowX === 'clip';
      }
      const r = clipTitle({
        tag, scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, clips,
        text: field ? '' : el.textContent, title: el.getAttribute('title') || '', auto: el.dataset.autoTitle === '1',
        value: field && tag !== 'SELECT' && el.type !== 'password' ? el.value : '', placeholder: field ? el.getAttribute('placeholder') : '',
        selectedText: tag === 'SELECT' ? el.selectedOptions?.[0]?.textContent : '',
      });
      if (r && r.set) { el.setAttribute('title', r.set); el.dataset.autoTitle = '1'; break; }
      if (r && r.clear) { el.removeAttribute('title'); delete el.dataset.autoTitle; }
    }
  }, { passive: true });
}

// Outcome of an engine action. Refusals come back as values, not exceptions: RiskEngine.reset,
// ExecutionEngine.closePosition/flattenAll return { ok: false, reason | failed }, the legacy
// position:close handler returns false. Anything else counts as done. Pure; tested.
export function actionOutcome(r) {
  if (r === false) return { ok: false, reason: 'the engine refused the action and gave no reason' };
  if (r && typeof r === 'object' && r.ok === false) {
    const failed = Array.isArray(r.failed) ? r.failed.map((f) => `${f.asset || '?'}${f.book ? ` (${f.book})` : ''}: ${f.reason || 'refused'}`) : [];
    const reason = r.reason || r.error || (failed.length ? failed.join('; ') : 'the engine refused the action and gave no reason');
    return { ok: false, reason: String(reason), failed };
  }
  return { ok: true, reason: null, failed: [] };
}

// ------------------------------------------------------------------ split sizes (pure, tested)
// Normalise a list of weights to fractions that sum to 1, falling back to equal shares.
export function normalizeSizes(sizes, n) {
  const arr = Array.from({ length: n }, (_, i) => Number(sizes?.[i]));
  if (arr.some((v) => !Number.isFinite(v) || v <= 0)) return Array(n).fill(1 / n);
  const sum = arr.reduce((a, b) => a + b, 0);
  return arr.map((v) => v / sum);
}
// Move the boundary between panes i and i+1 by dx pixels, respecting per-pane pixel minimums.
// px: current pixel sizes. Returns new pixel sizes (same total).
export function dragBoundary(px, i, dx, mins = []) {
  const out = px.slice();
  const minA = mins[i] ?? 40, minB = mins[i + 1] ?? 40;
  const total = out[i] + out[i + 1];
  let a = Math.max(minA, Math.min(total - minB, out[i] + dx));
  if (total < minA + minB) a = out[i]; // cannot satisfy both: leave unchanged
  out[i] = a; out[i + 1] = total - a;
  return out;
}

// ------------------------------------------------------------------ workspace state
const splits = new Map();     // id -> { el, panes, sizes, dir, mins }
const panels = new Map();     // id -> { el, collapsed }
const providers = new Map();  // key -> { get(), set(v) }
let maximized = null;
let currentName = 'DEFAULT';
let all = {};                 // name -> workspace
let restoring = false;
let saveTimer = 0;

export const workspaceName = () => currentName;
export const workspaceNames = () => Object.keys(all).sort();

// Modules with their own layout state (chart grid, watchlist columns...) register here so
// named workspaces capture them.
export function registerState(key, provider) {
  providers.set(key, provider);
  const saved = all[currentName]?.extra?.[key];
  if (saved !== undefined) { try { provider.set(saved); } catch (e) { console.error(e); } }
}

// Merges into the stored workspace: splits, panels and providers that are not mounted right now
// (e.g. the TERMINAL view was never opened this session) keep their saved values instead of
// being wiped. Pure apart from reading the live registries.
export function mergeCapture(prev, live) {
  const p = prev && typeof prev === 'object' ? prev : {};
  const ws = { splits: { ...(p.splits || {}) }, collapsed: { ...(p.collapsed || {}) }, maximized: live.maximized, view: live.view, extra: { ...(p.extra || {}) }, savedAt: live.savedAt };
  Object.assign(ws.splits, live.splits);
  for (const [id, on] of Object.entries(live.collapsed)) { if (on) ws.collapsed[id] = true; else delete ws.collapsed[id]; }
  // A maximized panel that is not mounted now cannot have been restored: keep the saved one.
  if (!live.maximized && p.maximized && !live.panelIds.includes(p.maximized)) ws.maximized = p.maximized;
  Object.assign(ws.extra, live.extra);
  return ws;
}
function capture(base = all[currentName]) {
  const live = { splits: {}, collapsed: {}, extra: {}, maximized, view: state.view || 'terminal', savedAt: Date.now(), panelIds: [...panels.keys()] };
  for (const [id, s] of splits) live.splits[id] = s.sizes.slice();
  for (const [id, p] of panels) live.collapsed[id] = !!p.collapsed;
  for (const [key, p] of providers) { try { live.extra[key] = p.get(); } catch (e) { console.error(e); } }
  return mergeCapture(base, live);
}

// Autosave the current layout into the active workspace (debounced).
export function touch() {
  if (restoring) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    all[currentName] = capture();
    uiSet('workspaces', all);
  }, 800);
}

export async function saveWorkspace(name) {
  const n = String(name || '').trim().toUpperCase().slice(0, 24);
  if (!/^[A-Z0-9 _-]{1,24}$/.test(n)) throw new Error('workspace name: 1-24 letters, digits, space, _ or -');
  all[n] = capture();
  currentName = n;
  await uiSet('workspaces', all);
  await uiSet('workspace:current', n);
  bus.emit('workspace', { name: n, names: workspaceNames() });
  return n;
}

export async function deleteWorkspace(name) {
  const n = String(name || '').trim().toUpperCase();
  if (!all[n]) throw new Error(`no workspace named ${n}`);
  if (n === currentName) throw new Error('cannot delete the active workspace');
  delete all[n];
  await uiSet('workspaces', all);
  bus.emit('workspace', { name: currentName, names: workspaceNames() });
}

function apply(ws) {
  if (!ws) return;
  restoring = true;
  try {
    for (const [id, sizes] of Object.entries(ws.splits || {})) {
      const s = splits.get(id);
      if (s && Array.isArray(sizes) && sizes.length === s.panes.length) { s.sizes = normalizeSizes(sizes, s.panes.length); layoutSplit(s); }
    }
    for (const [id, p] of panels) setCollapsed(id, !!ws.collapsed?.[id], true);
    setMaximized(ws.maximized && panels.has(ws.maximized) ? ws.maximized : null, true);
    for (const [key, p] of providers) if (ws.extra && key in ws.extra) { try { p.set(ws.extra[key]); } catch (e) { console.error(e); } }
  } finally { restoring = false; }
}

export async function loadWorkspace(name) {
  const n = String(name || '').trim().toUpperCase();
  if (!all[n]) throw new Error(`no workspace named ${n}`);
  currentName = n;
  apply(all[n]);
  await uiSet('workspace:current', n);
  bus.emit('workspace', { name: n, names: workspaceNames() });
  return all[n];
}

// Load saved workspaces at startup. Returns the active workspace (or null on first run).
export async function initWorkspaces() {
  const saved = await uiGet('workspaces', {});
  all = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
  const cur = await uiGet('workspace:current', 'DEFAULT');
  currentName = typeof cur === 'string' && all[cur] ? cur : 'DEFAULT';
  bus.emit('workspace', { name: currentName, names: workspaceNames() });
  return all[currentName] || null;
}
// Apply the active workspace to splits/panels that exist now (call after the view mounted).
export function restoreActive() { apply(all[currentName]); }

// ------------------------------------------------------------------ panels
// panel({ id, title, code, tools: [nodes], body: node, collapsible, maximizable })
export function panel({ id, title, code = '', tools = [], body, collapsible = true, maximizable = true, cls = '' }) {
  const titleEl = h('span.pnl-t', title);
  const bodyEl = body || h('div');
  bodyEl.classList.add('pnl-b');
  const btns = [];
  if (collapsible) btns.push(h('button.pnl-btn', { type: 'button', title: 'Collapse / expand', 'aria-label': `Collapse ${title}`, onclick: () => setCollapsed(id, !panels.get(id).collapsed) }, '–'));
  if (maximizable) btns.push(h('button.pnl-btn', { type: 'button', title: 'Maximize / restore (double-click header)', 'aria-label': `Maximize ${title}`, onclick: () => setMaximized(maximized === id ? null : id) }, '□'));
  const head = h('div.pnl-h', code ? h('span.pnl-code', code) : null, titleEl, h('span.pnl-tools', tools), h('span.pnl-btns', btns));
  const el = h(`section.pnl${cls ? '.' + cls : ''}`, { dataset: { panel: id }, 'aria-label': title }, head, bodyEl);
  if (maximizable) head.addEventListener('dblclick', (e) => { if (!e.target.closest('button,input,select,a,.no-dbl')) setMaximized(maximized === id ? null : id); });
  panels.set(id, { el, collapsed: false, titleEl });
  return { el, head, body: bodyEl, setTitle: (t) => setText(titleEl, t) };
}

export function setCollapsed(id, on, silent = false) {
  const p = panels.get(id);
  if (!p) return;
  p.collapsed = !!on;
  p.el.classList.toggle('collapsed', p.collapsed);
  // Collapsed panes shrink to their header inside their split.
  for (const s of splits.values()) if (s.panes.some((x) => x.contains(p.el))) layoutSplit(s);
  bus.emit('panel:resize', { id });
  if (!silent) touch();
}

export function setMaximized(id, silent = false) {
  if (maximized && panels.get(maximized)) panels.get(maximized).el.classList.remove('max');
  maximized = id && panels.get(id) ? id : null;
  document.body.classList.toggle('has-max', !!maximized);
  if (maximized) { const p = panels.get(maximized); if (p.collapsed) setCollapsed(maximized, false, true); p.el.classList.add('max'); }
  bus.emit('panel:resize', { id: maximized });
  if (!silent) touch();
}
export const maximizedPanel = () => maximized;

// ------------------------------------------------------------------ splits
// split({ id, dir: 'row'|'col', panes: [el...], sizes: [weights], mins: [px] }) -> element
export function split({ id, dir = 'row', panes, sizes, mins = [] }) {
  const el = h(`div.split.${dir}`, { dataset: { split: id } });
  const s = { id, el, dir, panes: [], sizes: normalizeSizes(sizes, panes.length), mins };
  panes.forEach((p, i) => {
    const wrap = h('div.split-pane', p);
    s.panes.push(wrap);
    el.appendChild(wrap);
    if (i < panes.length - 1) {
      const g = h('div.gutter', { role: 'separator', 'aria-orientation': dir === 'row' ? 'vertical' : 'horizontal', tabindex: '-1', title: 'Drag to resize' });
      g.addEventListener('pointerdown', (e) => startDrag(s, i, e, g));
      g.addEventListener('dblclick', () => { s.sizes = normalizeSizes(sizes, panes.length); layoutSplit(s); touch(); });
      el.appendChild(g);
    }
  });
  splits.set(id, s);
  layoutSplit(s);
  return el;
}

function isCollapsedPane(wrap) {
  const p = wrap.firstElementChild;
  return !!(p && p.classList.contains('pnl') && p.classList.contains('collapsed'));
}

function layoutSplit(s) {
  s.panes.forEach((wrap, i) => {
    if (isCollapsedPane(wrap)) wrap.style.flex = '0 0 auto';
    else wrap.style.flex = `${s.sizes[i]} 1 0px`;
    wrap.classList.toggle('is-collapsed', isCollapsedPane(wrap));
  });
}

function startDrag(s, i, e, gutter) {
  e.preventDefault();
  const horiz = s.dir === 'row';
  const px = s.panes.map((p) => (horiz ? p.getBoundingClientRect().width : p.getBoundingClientRect().height));
  const start = horiz ? e.clientX : e.clientY;
  gutter.setPointerCapture(e.pointerId);
  gutter.classList.add('drag');
  document.body.classList.add(horiz ? 'resizing-x' : 'resizing-y');
  const move = (ev) => {
    const next = dragBoundary(px, i, (horiz ? ev.clientX : ev.clientY) - start, s.mins);
    const total = next.reduce((a, b) => a + b, 0) || 1;
    s.sizes = next.map((v) => v / total);
    layoutSplit(s);
    bus.emit('panel:resize', { split: s.id });
  };
  const up = () => {
    gutter.releasePointerCapture(e.pointerId);
    gutter.classList.remove('drag');
    document.body.classList.remove('resizing-x', 'resizing-y');
    gutter.removeEventListener('pointermove', move);
    gutter.removeEventListener('pointerup', up);
    gutter.removeEventListener('pointercancel', up);
    touch();
  };
  gutter.addEventListener('pointermove', move);
  gutter.addEventListener('pointerup', up);
  gutter.addEventListener('pointercancel', up);
}

// ------------------------------------------------------------------ virtualized table
const toks = (s) => String(s).split(/\s+/).filter(Boolean);
// columns: [{ key, label, width, align: 'l'|'r'|'c', title, sortable, priority (higher = keep
//   longer), text(row) -> string, cls(row) -> string, render(row, cellEl) for custom cells,
//   sortValue(row) }]
// opts: { rowHeight, rowKey, onActivate(row), onCursor(row), onContext(row, ev), sort,
//   onSort(sort), emptyText, selectedKey() -> key, rowClass(row) }
export class VirtualTable {
  constructor(container, columns, opts = {}) {
    this.cols = columns;
    this.o = { rowHeight: 20, rowKey: (r) => r.id, ...opts };
    this.rows = [];
    this.cursor = -1;
    this.sort = opts.sort || null;
    this.hidden = new Set();
    this.el = h('div.vtab', { tabindex: '0', role: 'grid', 'aria-rowcount': '0' });
    this.head = h('div.vtab-h', { role: 'row' });
    this.body = h('div.vtab-b');
    this.spacer = h('div.vtab-sp');
    this.layer = h('div.vtab-l');
    this.empty = h('div.vtab-empty.hidden');
    this.body.append(this.spacer, this.layer, this.empty);
    this.el.append(this.head, this.body);
    container.appendChild(this.el);
    this.pool = [];
    this.buildHead();
    this.body.addEventListener('scroll', () => this.paint(), { passive: true });
    this.el.addEventListener('keydown', (e) => this.onKey(e));
    this.layer.addEventListener('click', (e) => {
      const r = e.target.closest('.vtab-r'); if (!r || e.target.closest('button,a,input')) return;
      this.setCursor(+r.dataset.i);
      this.o.onActivate?.(this.view[+r.dataset.i]);
    });
    this.layer.addEventListener('contextmenu', (e) => {
      const r = e.target.closest('.vtab-r'); if (!r || !this.o.onContext) return;
      e.preventDefault(); this.setCursor(+r.dataset.i); this.o.onContext(this.view[+r.dataset.i], e);
    });
    this.ro = new ResizeObserver(() => { this.fitColumns(); this.paint(); });
    this.ro.observe(this.el);
    this.view = [];
  }

  buildHead() {
    this.head.replaceChildren(...this.cols.map((c) => {
      const cell = h(`div.vtab-c.a-${c.align || 'l'}`, { role: 'columnheader', title: c.title || c.label, dataset: { k: c.key } }, h('span', c.label));
      if (c.sortable !== false) {
        cell.classList.add('sortable');
        cell.addEventListener('click', () => this.toggleSort(c.key));
      }
      return cell;
    }));
    this.applyWidths();
  }

  // Drop the lowest-priority columns until the rest fit the panel width.
  fitColumns() {
    const w = this.el.clientWidth;
    if (!w) return;
    const order = this.cols.map((c, i) => ({ c, i })).sort((a, b) => (a.c.priority ?? 5) - (b.c.priority ?? 5));
    const hidden = new Set();
    let total = this.cols.reduce((a, c) => a + (c.width || 60), 0) + 8;
    for (const { c } of order) {
      if (total <= w) break;
      if ((c.priority ?? 5) >= 9) continue; // essential
      hidden.add(c.key); total -= c.width || 60;
    }
    const changed = hidden.size !== this.hidden.size || [...hidden].some((k) => !this.hidden.has(k));
    this.hidden = hidden;
    if (changed) { this.applyWidths(); this.pool.forEach((r) => this.applyRowWidths(r)); }
  }

  applyWidths() {
    [...this.head.children].forEach((cell, i) => this.styleCell(cell, this.cols[i]));
    this.markSort();
  }
  styleCell(cell, c) {
    const hide = this.hidden.has(c.key);
    cell.style.display = hide ? 'none' : '';
    if (c.flex) { cell.style.flex = `1 1 ${c.width || 60}px`; cell.style.minWidth = `${c.width || 60}px`; }
    else cell.style.flex = `0 0 ${c.width || 60}px`;
  }
  applyRowWidths(r) { r.cells.forEach((cell, i) => this.styleCell(cell, this.cols[i])); }

  markSort() {
    [...this.head.children].forEach((cell) => {
      cell.classList.toggle('asc', this.sort?.key === cell.dataset.k && this.sort.dir > 0);
      cell.classList.toggle('desc', this.sort?.key === cell.dataset.k && this.sort.dir < 0);
    });
  }

  toggleSort(key) {
    const col = this.cols.find((c) => c.key === key);
    const first = col?.defaultDir ?? -1;
    this.sort = this.sort?.key === key ? (this.sort.dir === first ? { key, dir: -first } : null) : { key, dir: first };
    this.markSort();
    this.o.onSort?.(this.sort);
    this.setRows(this.rows);
  }
  setSort(sort) { this.sort = sort || null; this.markSort(); this.setRows(this.rows); }

  sorted(rows) {
    if (!this.sort) return rows;
    const c = this.cols.find((x) => x.key === this.sort.key);
    if (!c) return rows;
    const val = c.sortValue || ((r) => r[c.key]);
    const dir = this.sort.dir;
    const pinned = this.o.pinnedFirst;
    return rows.slice().sort((a, b) => {
      if (pinned) { const pa = pinned(a), pb = pinned(b); if (pa !== pb) return pa ? -1 : 1; }
      const va = val(a), vb = val(b);
      const na = va == null || (typeof va === 'number' && !Number.isFinite(va));
      const nb = vb == null || (typeof vb === 'number' && !Number.isFinite(vb));
      if (na || nb) return na === nb ? 0 : na ? 1 : -1; // missing values always last
      if (typeof va === 'string' || typeof vb === 'string') return String(va).localeCompare(String(vb)) * dir;
      return (va - vb) * dir;
    });
  }

  setRows(rows) {
    const curKey = this.cursor >= 0 && this.view[this.cursor] ? this.o.rowKey(this.view[this.cursor]) : null;
    this.rows = rows || [];
    this.view = this.sorted(this.rows);
    this.el.setAttribute('aria-rowcount', String(this.view.length));
    this.spacer.style.height = `${this.view.length * this.o.rowHeight}px`;
    if (curKey != null) this.cursor = this.view.findIndex((r) => this.o.rowKey(r) === curKey);
    this.empty.classList.toggle('hidden', this.view.length > 0);
    if (!this.view.length) setText(this.empty, this.o.emptyText || 'No rows');
    this.paint();
  }
  setEmpty(text) { this.o.emptyText = text; if (!this.view.length) setText(this.empty, text); }

  row(i) {
    let r = this.pool[i];
    if (!r) {
      const cells = this.cols.map((c) => h(`div.vtab-c.a-${c.align || 'l'}`, { role: 'gridcell' }));
      const el = h('div.vtab-r', { role: 'row' }, cells);
      r = { el, cells, key: null };
      this.applyRowWidths(r);
      this.layer.appendChild(el);
      this.pool[i] = r;
    }
    return r;
  }

  // Render only the rows in view (plus overscan); reuse pooled row elements.
  paint() {
    const rh = this.o.rowHeight;
    const top = this.body.scrollTop, hgt = this.body.clientHeight || 400;
    const first = Math.max(0, Math.floor(top / rh) - 4);
    const last = Math.min(this.view.length, Math.ceil((top + hgt) / rh) + 4);
    const need = last - first;
    const selKey = this.o.selectedKey?.();
    for (let k = 0; k < need; k++) {
      const i = first + k, data = this.view[i], r = this.row(k);
      r.el.style.display = '';
      r.el.style.transform = `translateY(${i * rh}px)`;
      r.el.dataset.i = String(i);
      const key = this.o.rowKey(data);
      r.el.classList.toggle('cur', i === this.cursor);
      r.el.classList.toggle('sel', selKey != null && key === selKey);
      const extra = (this.o.rowClass?.(data) || '').trim();
      if (r.extra !== extra) { if (r.extra) r.el.classList.remove(...toks(r.extra)); if (extra) r.el.classList.add(...toks(extra)); r.extra = extra; }
      this.cols.forEach((c, j) => {
        if (this.hidden.has(c.key)) return;
        const cell = r.cells[j];
        if (c.render) c.render(data, cell, r.key !== key);
        else setText(cell, c.text ? c.text(data) : data[c.key]);
        const cls = (c.cls ? c.cls(data) : '').trim();
        if (cell._cls !== cls) { if (cell._cls) cell.classList.remove(...toks(cell._cls)); if (cls) cell.classList.add(...toks(cls)); cell._cls = cls; }
        if (c.tip) { const t = c.tip(data) || ''; if (cell.title !== t) cell.title = t; }
      });
      r.key = key;
    }
    for (let k = need; k < this.pool.length; k++) if (this.pool[k]) this.pool[k].el.style.display = 'none';
  }

  setCursor(i, scroll = false) {
    if (!this.view.length) { this.cursor = -1; return; }
    this.cursor = Math.max(0, Math.min(this.view.length - 1, i));
    if (scroll) {
      const rh = this.o.rowHeight, y = this.cursor * rh;
      if (y < this.body.scrollTop) this.body.scrollTop = y;
      else if (y + rh > this.body.scrollTop + this.body.clientHeight) this.body.scrollTop = y + rh - this.body.clientHeight;
    }
    this.paint();
    this.o.onCursor?.(this.view[this.cursor]);
  }

  onKey(e) {
    if (e.target !== this.el) return;
    const page = Math.max(1, Math.floor(this.body.clientHeight / this.o.rowHeight) - 1);
    const moves = { ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page };
    if (e.key in moves) { e.preventDefault(); this.setCursor((this.cursor < 0 ? -1 : this.cursor) + moves[e.key], true); }
    else if (e.key === 'Home') { e.preventDefault(); this.setCursor(0, true); }
    else if (e.key === 'End') { e.preventDefault(); this.setCursor(this.view.length - 1, true); }
    else if (e.key === 'Enter' && this.cursor >= 0) { e.preventDefault(); this.o.onActivate?.(this.view[this.cursor]); }
  }

  focus() { this.el.focus(); if (this.cursor < 0 && this.view.length) this.setCursor(0); }
  destroy() { this.ro.disconnect(); this.el.remove(); }
}

// ------------------------------------------------------------------ overlays
function overlayRoot() { return document.getElementById('overlay-root') || document.body; }
const openOverlays = [];
export function closeTopOverlay() {
  const o = openOverlays.pop();
  if (o) { o.close(); return true; }
  return false;
}
export const hasOverlay = () => openOverlays.length > 0;

// Modal confirmation. Resolves true only when the confirm button is pressed.
export function confirmDialog({ title, body = [], confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = false }) {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const cancel = h('button.btn', { type: 'button' }, cancelLabel);
    const ok = h(`button.btn${danger ? '.danger' : '.primary'}`, { type: 'button' }, confirmLabel);
    const lines = (Array.isArray(body) ? body : [body]).map((l) => (l instanceof Node ? l : h('p', String(l))));
    const box = h('div.dlg', { role: 'alertdialog', 'aria-modal': 'true', 'aria-label': title },
      h('div.dlg-h', title), h('div.dlg-b', lines), h('div.dlg-f', cancel, ok));
    const scrim = h('div.scrim', box);
    const entry = { close: () => done(false) };
    let finished = false;
    function done(v) {
      if (finished) return;
      finished = true;
      const idx = openOverlays.indexOf(entry); if (idx >= 0) openOverlays.splice(idx, 1);
      scrim.remove();
      try { prevFocus?.focus?.(); } catch { /* element gone */ }
      resolve(v);
    }
    cancel.addEventListener('click', () => done(false));
    ok.addEventListener('click', () => done(true));
    scrim.addEventListener('mousedown', (e) => { if (e.target === scrim) done(false); });
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Tab') { e.preventDefault(); (document.activeElement === ok ? cancel : ok).focus(); }
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); }
    });
    openOverlays.push(entry);
    overlayRoot().appendChild(scrim);
    cancel.focus(); // safe default
  });
}

// Context menu at the pointer. items: [{ label, action, disabled, sep, hint }]
export function contextMenu(ev, items) {
  closeMenus();
  const menu = h('div.ctx', { role: 'menu' }, items.map((it) => {
    if (it.sep) return h('div.ctx-sep');
    const b = h('button.ctx-i', { type: 'button', role: 'menuitem', disabled: it.disabled ? true : null }, h('span', it.label), it.hint ? h('span.ctx-k', it.hint) : null);
    b.addEventListener('click', () => { closeMenus(); try { it.action?.(); } catch (e) { toast(String(e.message || e), 'error'); } });
    return b;
  }));
  const entry = { close: () => menu.remove(), menu };
  openOverlays.push(entry);
  overlayRoot().appendChild(menu);
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(ev.clientX, innerWidth - r.width - 4)}px`;
  menu.style.top = `${Math.min(ev.clientY, innerHeight - r.height - 4)}px`;
  menu.querySelector('button:not([disabled])')?.focus();
  menu.addEventListener('keydown', (e) => {
    const btns = [...menu.querySelectorAll('button:not([disabled])')];
    const i = btns.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); btns[(i + 1) % btns.length]?.focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); btns[(i - 1 + btns.length) % btns.length]?.focus(); }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenus(); }
  });
  setTimeout(() => document.addEventListener('mousedown', function off(e) { if (!menu.contains(e.target)) { closeMenus(); document.removeEventListener('mousedown', off); } }), 0);
}
function closeMenus() {
  for (let i = openOverlays.length - 1; i >= 0; i--) if (openOverlays[i].menu) { openOverlays[i].close(); openOverlays.splice(i, 1); }
}

// Two-click arming for destructive inline buttons: first click arms (label changes), a second
// click within ms runs action. The action's result goes through actionOutcome(): a refusal
// ({ ok: false, reason } or false) is toasted as an error with `what` as the prefix, a success
// toasts okText(result) when given. Thrown errors are already toasted by invoke(). Returns the button.
export function armedButton({ label, armedLabel = 'CONFIRM?', title = '', ms = 4000, action, cls = '', what = label, okText = null }) {
  let armedAt = 0, timer = 0;
  const b = h(`button.btn.xs${cls ? '.' + cls : ''}`, { type: 'button', title }, label);
  b.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (Date.now() - armedAt < ms) {
      clearTimeout(timer); armedAt = 0; b.classList.remove('armed'); setText(b, '…'); b.disabled = true;
      try {
        const r = await action();
        const o = actionOutcome(r);
        if (!o.ok) toast(`${what} refused: ${o.reason}`, 'error', 10000);
        else if (okText) toast(typeof okText === 'function' ? okText(r) : okText);
      } catch (err) { /* invoke() already toasts */ }
      b.disabled = false; setText(b, label);
      return;
    }
    armedAt = Date.now(); b.classList.add('armed'); setText(b, armedLabel);
    timer = setTimeout(() => { armedAt = 0; b.classList.remove('armed'); setText(b, label); }, ms);
  });
  return b;
}

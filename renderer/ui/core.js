// AXIOM renderer core: the one shared foundation every panel and view builds on.
// Rules: external text only ever reaches the DOM through textContent (h(), setText())
// or esc(); numbers are formatted here so every panel shows them the same way.

// ------------------------------------------------------------------ DOM
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// h('div.row.up', { title: 'x', onclick: fn, dataset: { coin: 'BTC' }, style: { width: '4px' } }, 'text', childNode, [more])
// Strings become text nodes (never parsed as HTML). Class shorthand after the tag name.
export function h(tag, attrs, ...kids) {
  const [name, ...classes] = String(tag).split('.');
  const el = document.createElement(name || 'div');
  if (classes.length) el.className = classes.join(' ');
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) { kids.unshift(attrs); attrs = null; }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = [el.className, v].filter(Boolean).join(' ');
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  append(el, kids);
  return el;
}
function append(el, kids) {
  for (const k of kids.flat(Infinity)) {
    if (k == null || k === false) continue;
    el.appendChild(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}

// Replace an element's children in one go.
export function mountKids(el, ...kids) { el.replaceChildren(); append(el, kids); return el; }

// Write text only when it changed (avoids layout work on every tick).
export function setText(el, text) {
  const s = String(text ?? '');
  if (el && el.textContent !== s) el.textContent = s;
  return el;
}

// Toggle up/down/flat colour classes on a numeric cell.
export function setSign(el, v) {
  if (!el) return el;
  el.classList.toggle('up', v > 0);
  el.classList.toggle('dn', v < 0);
  return el;
}

// Coalesce many calls into one per animation frame.
export function perFrame(fn) {
  let queued = false, lastArgs = null;
  return (...args) => {
    lastArgs = args;
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; fn(...lastArgs); });
  };
}

// ------------------------------------------------------------------ formatting (tabular, fixed precision)
const NBSP_DASH = '—';
export function fmtPx(v) {
  if (v == null || !Number.isFinite(+v)) return NBSP_DASH;
  v = +v;
  const a = Math.abs(v);
  const d = a >= 10000 ? 0 : a >= 1000 ? 1 : a >= 100 ? 2 : a >= 1 ? 3 : a >= 0.1 ? 4 : a >= 0.001 ? 5 : 7;
  return v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
export function fmtNum(v, d = 2) {
  if (v == null || !Number.isFinite(+v)) return NBSP_DASH;
  return (+v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
export function fmtPct(v, d = 2, sign = true) {
  if (v == null || !Number.isFinite(+v)) return NBSP_DASH;
  return `${sign && v > 0 ? '+' : ''}${(+v).toFixed(d)}%`;
}
export function fmtBps(v, d = 1) {
  if (v == null || !Number.isFinite(+v)) return NBSP_DASH;
  return `${v > 0 ? '+' : ''}${(+v).toFixed(d)}bp`;
}
export function fmtUsd(v, d = 2, sign = false) {
  if (v == null || !Number.isFinite(+v)) return NBSP_DASH;
  const s = Math.abs(+v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  return `${v < 0 ? '-' : sign && v > 0 ? '+' : ''}$${s}`;
}
export function fmtBig(v, d = 1) {
  if (v == null || !Number.isFinite(+v)) return NBSP_DASH;
  const a = Math.abs(v), s = v < 0 ? '-' : '';
  if (a >= 1e12) return `${s}${(a / 1e12).toFixed(d + 1)}T`;
  if (a >= 1e9) return `${s}${(a / 1e9).toFixed(d)}B`;
  if (a >= 1e6) return `${s}${(a / 1e6).toFixed(d)}M`;
  if (a >= 1e3) return `${s}${(a / 1e3).toFixed(d)}K`;
  return `${s}${a.toFixed(0)}`;
}
// Age of a timestamp relative to now: 0.4s, 12s, 5m, 3h, 2d.
export function fmtAge(t, now = Date.now()) {
  if (!t) return NBSP_DASH;
  const s = Math.max(0, (now - t) / 1000);
  if (s < 10) return `${s.toFixed(1)}s`;
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}
export const fmtTime = (t, withSec = true) => (t ? new Date(t).toISOString().slice(11, withSec ? 19 : 16) : NBSP_DASH);
export const fmtDate = (t) => (t ? new Date(t).toISOString().slice(0, 10) : NBSP_DASH);
export const fmtDateTime = (t) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : NBSP_DASH);

// ------------------------------------------------------------------ event bus and state
const listeners = new Map();
export const bus = {
  on(type, fn) {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(fn);
    return () => listeners.get(type)?.delete(fn);
  },
  emit(type, data) {
    for (const fn of listeners.get(type) || []) {
      try { fn(data); } catch (e) { console.error(`[bus:${type}]`, e); }
    }
    for (const fn of listeners.get('*') || []) {
      try { fn({ type, data }); } catch (e) { console.error('[bus:*]', e); }
    }
  },
};

// Shared state. Engine push events land here under their type name (state.mids, state.feeds, ...).
// Panels read state and subscribe with bus.on(type) for changes.
export const state = Object.create(null);
export function setState(type, data) { state[type] = data; bus.emit(type, data); }

// ------------------------------------------------------------------ engine bridge
// window.axon is provided by preload.js: invoke(channel, arg) and on(fn({ type, data })).
const api = typeof window !== 'undefined' ? window.axon : null;

export async function invoke(channel, arg) {
  if (!api) throw new Error('engine bridge unavailable');
  try { return await api.invoke(channel, arg); }
  catch (e) {
    const msg = String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    toast(`${channel}: ${msg}`, 'error');
    throw new Error(msg);
  }
}

// Route every engine push event into state and the bus. Call once at startup.
let wired = false;
export function wireEngine() {
  if (wired || !api) return;
  wired = true;
  api.on(({ type, data }) => setState(type, data));
}

// ------------------------------------------------------------------ selection
// The selected asset drives every panel in the workspace. key is a market key like 'hl:BTC'.
export function select(asset, key = null) {
  const prev = state.selected;
  const next = { asset: String(asset), key: key || `hl:${asset}` };
  if (prev && prev.asset === next.asset && prev.key === next.key) return;
  setState('selected', next);
}

// ------------------------------------------------------------------ persistence (ui:get / ui:set in main)
export async function uiGet(key, fallback = null) {
  try { const v = await api.invoke('ui:get', { key }); return v == null ? fallback : v; } catch { return fallback; }
}
export function uiSet(key, value) {
  return api.invoke('ui:set', { key, value }).catch((e) => toast(`Could not save ${key}: ${e.message || e}`, 'error'));
}

// ------------------------------------------------------------------ views (F-key pages)
const views = new Map();
let activeView = null;
// registerView({ id: 'markets', title: 'MARKETS', key: 'F2', mount(el), show(), hide() })
export function registerView(v) { views.set(v.id, { ...v, mounted: false }); bus.emit('views', [...views.values()]); }
export const listViews = () => [...views.values()];
export function showView(id) {
  const v = views.get(id);
  if (!v) return false;
  const root = document.getElementById(`view-${id}`);
  if (!root) return false;
  if (!v.mounted) { v.mount(root); v.mounted = true; }
  if (activeView && activeView !== id) {
    const old = views.get(activeView);
    document.getElementById(`view-${activeView}`)?.classList.remove('on');
    try { old?.hide?.(); } catch (e) { console.error(e); }
  }
  root.classList.add('on');
  activeView = id;
  try { v.show?.(); } catch (e) { console.error(e); }
  setState('view', id);
  return true;
}
export const currentView = () => activeView;

// ------------------------------------------------------------------ toasts
export function toast(msg, level = 'info', ms = 5000) {
  let box = document.getElementById('toasts');
  if (!box) { box = h('div', { id: 'toasts' }); document.body.appendChild(box); }
  const t = h(`div.toast.${level}`, String(msg).slice(0, 300));
  box.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

// ------------------------------------------------------------------ coin logos
// Hyperliquid serves an SVG per coin; failures fall back to a letter badge.
const badLogo = new Set();
export function logo(asset, size = 16) {
  const base = String(asset).replace(/^k(?=[A-Z])/, '');
  if (badLogo.has(asset)) return h('span.logo.fb', { style: { width: `${size}px`, height: `${size}px`, fontSize: `${Math.round(size * 0.55)}px` } }, base[0] || '?');
  const img = h('img.logo', { src: `https://app.hyperliquid.xyz/coins/${encodeURIComponent(base)}.svg`, alt: '', width: size, height: size, loading: 'lazy' });
  img.addEventListener('error', () => { badLogo.add(asset); img.replaceWith(logo(asset, size)); }, { once: true });
  return img;
}

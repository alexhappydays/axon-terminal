// AXIOM shell entry: wires the engine bridge, loads the first snapshot, registers the TERMINAL
// workspace and the view modules, mounts the top bar and keyboard layer, restores the saved
// workspace and tells the loading screen when the UI is ready. Progress is reported to the
// loading screen as real 'bootlocal' steps.
import { bus, state, setState, wireEngine, invoke, registerView, listViews, showView, h, toast } from './ui/core.js';
import { initWorkspaces, installClipTitles } from './ui/layout.js';
import { mountTopbar } from './ui/topbar.js';
import { installKeys } from './ui/keys.js';
import { mergeIntel } from './ui/intel.js';
import { mountEngineBanner } from './ui/shellstate.js';
import { initMode } from './ui/mode.js';
import './ui/terminal.js';

// View modules written by the views track. Each calls registerView() (or default-exports a view).
export const VIEW_MODULES = [
  ['markets', './views/markets.js', 'MARKETS', 'F2'],
  ['onchain', './views/onchain.js', 'ON-CHAIN', 'F3'],
  ['agents', './views/agents.js', 'AI COMMAND CENTER', 'F4'],
  ['portfolio', './views/portfolio.js', 'PORTFOLIO', 'F5'],
  ['research', './views/research.js', 'RESEARCH', 'F6'],
  ['settings', './views/settings.js', 'SETTINGS', 'F7'],
  ['equities', './views/equities.js', 'EQUITIES', ''],
  ['global', './views/global.js', 'GLOBAL', ''],
  ['meme', './views/meme.js', 'MEMECOINS', ''],
  ['snipe', './views/snipe.js', 'SNIPER', ''],
  ['copy', './views/copy.js', 'COPY', ''],
  ['swing', './views/swing.js', 'STOCK BOT', ''],
  ['overnight', './views/overnight.js', 'NT · OVERNIGHT', ''],
  ['trend', './views/trend.js', 'TREND', ''],
  ['rest', './views/rest.js', 'REST', ''],
];
const HAS_DOM = typeof document !== 'undefined';
const params = new URLSearchParams(HAS_DOM ? location.search : '');
const local = (step, status, detail) => bus.emit('bootlocal', { step, status, detail, t: Date.now() });

// ------------------------------------------------------------------ accumulators
// Some push events are deltas; keep full collections in state for every panel to read.
const px = {};
const ctxAll = {};
const MAX_LOGS = 3000;
// Merge a ctx push (the hub sends only the coins that changed) into the full map. Pure; tested.
export function mergeCtx(all, d) {
  if (!d || typeof d !== 'object') return all;
  for (const [coin, c] of Object.entries(d)) if (c && typeof c === 'object') all[coin] = c;
  return all;
}
function installAccumulators() {
  // Registered before any panel, so every later 'ctx' listener already sees the merged full map.
  bus.on('ctx', (d) => { if (d !== ctxAll) state.ctx = mergeCtx(ctxAll, d); });
  // mids: { [asset]: { p, t, src, stale? } } changed-only deltas -> state.px (full map)
  bus.on('mids', (d) => {
    if (!d || typeof d !== 'object') return;
    for (const [a, m] of Object.entries(d)) {
      if (m && typeof m === 'object' && Number.isFinite(+m.p) && +m.p > 0) px[a] = { p: +m.p, t: m.t || null, src: m.src || 'hl', stale: m.stale === true };
    }
    setState('px', px);
  });
  bus.on('intel', (d) => setState('intelList', mergeIntel(state.intelList || [], d)));
  bus.on('log', (d) => {
    const list = state.logList || [];
    for (const l of Array.isArray(d) ? d : [d]) if (l && l.t) list.push(l);
    if (list.length > MAX_LOGS) list.splice(0, list.length - MAX_LOGS);
    setState('logList', list);
  });
}

// Tell the engine what is on screen: the watchlist's visible rows stream per-coin asset contexts
// (market:watch) and the selected coin streams bbo + l2Book (market:focus), so the prices shown and
// the risk engine's depth checks for that coin are fresh. A failed call is toasted by invoke() and
// retried on the next change. Returns an unsubscribe function. Tested with a fake bus.
const ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/;
export function wireMarketInterest(b, call, { delayMs = 400 } = {}) {
  let visTimer = null, lastVis = '', lastFocus = '';
  const offVis = b.on('watchlist:visible', (list) => {
    if (!Array.isArray(list)) return;
    const assets = [...new Set(list.filter((a) => typeof a === 'string' && ASSET_RE.test(a)))].slice(0, 200);
    const k = assets.join(',');
    if (!assets.length || k === lastVis) return;
    lastVis = k;
    clearTimeout(visTimer);
    visTimer = setTimeout(() => { Promise.resolve(call('market:watch', { assets })).catch(() => { lastVis = ''; }); }, delayMs);
  });
  const offSel = b.on('selected', (sel) => {
    const a = sel && sel.asset;
    if (typeof a !== 'string' || !ASSET_RE.test(a) || a === lastFocus) return;
    lastFocus = a;
    Promise.resolve(call('market:focus', { asset: a })).catch(() => { lastFocus = ''; });
  });
  return () => { clearTimeout(visTimer); offVis(); offSel(); };
}

// Push a snapshot's keys through the same path as live events.
function applySnapshot(snap) {
  const order = ['clock', 'settings', 'universe', 'mids', 'ctx', 'global', 'macro', 'feeds', 'agents', 'portfolio', 'orders', 'risk', 'env', 'execStats', 'research', 'proposals'];
  for (const k of order) if (snap[k] !== undefined) setState(k, snap[k]);
  for (const [k, v] of Object.entries(snap)) {
    if (order.includes(k) || k === 'boot') continue;
    if (k === 'logs') bus.emit('log', v);
    else if (k === 'intel') bus.emit('intel', v);
    else setState(k, v);
  }
}

// ------------------------------------------------------------------ view modules
function fallbackView(id, title, key, error) {
  registerView({
    id, title, key, fallback: true,
    mount(el) {
      el.appendChild(h('div.view-unavail', h('div.pnl-h', h('span.pnl-code', key), h('span.pnl-t', title)),
        h('div.vu-b', h('b', `${title} IS NOT AVAILABLE IN THIS BUILD`), h('p', `The module for this view could not be loaded: ${error}`),
          h('p.mut', 'The rest of the terminal keeps running. This message comes from the shell, not from the view.'))));
    },
  });
}

async function loadViews() {
  const results = await Promise.allSettled(VIEW_MODULES.map(([, path]) => import(path)));
  let ok = 0;
  const missing = [];
  results.forEach((r, i) => {
    const [id, , title, key] = VIEW_MODULES[i];
    if (r.status === 'fulfilled') {
      const def = r.value?.default;
      if (!listViews().some((v) => v.id === id)) {
        if (def && typeof def === 'object' && typeof def.mount === 'function') registerView({ id, title, key, ...def });
        else if (typeof def === 'function') { try { const v = def(); if (v?.mount) registerView({ id, title, key, ...v }); } catch (e) { console.error(e); } }
      }
      if (listViews().some((v) => v.id === id)) ok++;
      else { missing.push(id); fallbackView(id, title, key, 'module loaded but registered no view'); }
    } else {
      const msg = String(r.reason?.message || r.reason).split('\n')[0].slice(0, 200);
      missing.push(id);
      console.error(`[views] ${VIEW_MODULES[i][1]}: ${msg}`);
      fallbackView(id, title, key, msg);
    }
  });
  local('ui-views', missing.length ? (ok ? 'warn' : 'fail') : 'ok', `${ok}/${VIEW_MODULES.length} view modules${missing.length ? ` · unavailable: ${missing.join(', ')}` : ''} + terminal`);
}

// ------------------------------------------------------------------ boot
async function main() {
  wireEngine();
  installAccumulators();
  installClipTitles();   // UI-8: clipped text can be read on hover
  mountEngineBanner();   // REL-1: a stopped or restarting engine is stated in the window, persistently
  wireMarketInterest(bus, invoke);
  document.getElementById('app')?.classList.remove('hidden'); // built behind the loading screen

  local('ui-snapshot', 'pending', 'requesting state:get');
  const t0 = performance.now();
  try {
    const snap = await invoke('state:get');
    if (!snap || typeof snap !== 'object') throw new Error('empty snapshot');
    applySnapshot(snap);
    setState('snapshot', snap);
    local('ui-snapshot', 'ok', `${Object.keys(snap).length} keys in ${Math.round(performance.now() - t0)} ms`);
  } catch (e) {
    bus.emit('snapshot:error', e);
    local('ui-snapshot', 'fail', `state:get failed: ${e.message || e}`);
  }

  await loadViews();
  const ws = await initWorkspaces();
  mountTopbar(document.getElementById('topbar'));
  await installKeys();
  if (!state.selected) setState('selected', { asset: 'BTC', key: 'hl:BTC' });

  const want = params.get('view') || ws?.view || 'terminal';
  if (!showView(want)) showView('terminal');
  await initMode();
  bus.emit('app:ready');

  // Re-fit charts and tables after the loading screen is gone.
  bus.on('boot:exit', () => bus.emit('panel:resize', { reason: 'boot' }));
}

if (HAS_DOM) main().catch((e) => {
  console.error(e);
  local('ui-shell', 'fail', `shell start failed: ${e.message || e}`);
  toast(`Shell start failed: ${e.message || e}`, 'error', 15000);
  bus.emit('app:ready');
});

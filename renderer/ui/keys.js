// Keyboard layer and command line.
// F1-F8 switch views, '/' or Ctrl+K opens the command line, Esc closes overlays (then restores a
// maximized panel), Ctrl+Shift+K arms the kill switch behind a confirmation dialog.
// Tables handle their own arrow keys (VirtualTable); this module never steals keys from inputs.
import { h, setText, state, bus, invoke, select, showView, listViews, toast, logo, fmtPx, fmtPct, uiGet, uiSet } from './core.js';
import { confirmDialog, closeTopOverlay, hasOverlay, setMaximized, maximizedPanel, saveWorkspace, loadWorkspace, deleteWorkspace, workspaceNames, workspaceName, actionOutcome } from './layout.js';
import { normPositions } from './execpanel.js';

// Default F-key map; a view that registers its own `key` ('F3') takes precedence.
export const DEFAULT_FKEYS = { F1: 'terminal', F2: 'markets', F3: 'onchain', F4: 'agents', F5: 'portfolio', F6: 'research', F7: 'settings' };
export const TIMEFRAMES = ['1s', '5s', '15s', '30s', '1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'];
const VENUES = { HL: 'hl', CB: 'cb', KR: 'kr', BUS: 'bus' };

// The view id bound to an F-key, from registered views first, then defaults.
export function viewForKey(key, views = listViews()) {
  const v = views.find((x) => String(x.key || '').toUpperCase() === key);
  if (v) return v.id;
  const id = DEFAULT_FKEYS[key];
  return id && views.some((x) => x.id === id) ? id : (key === 'F8' ? '__help' : null);
}

// ------------------------------------------------------------------ commands
// Each: { code, args, desc, run(argStr) }. nav() targets a view and optional sub-tab.
// A view that registered `tab(id)` (and optionally `tabs: [ids]`) gets its sub-tab switched
// directly; a bus 'nav' { view, tab } event is also emitted for views that prefer to listen.
function nav(view, tab) {
  if (!showView(view)) { toast(`${view.toUpperCase()} view is not available`, 'error'); return; }
  const v = listViews().find((x) => x.id === view);
  if (tab && typeof v?.tab === 'function') {
    if (Array.isArray(v.tabs) && !v.tabs.includes(tab)) toast(`${view.toUpperCase()} has no "${tab}" tab`, 'error');
    else { try { v.tab(tab); } catch (e) { toast(String(e.message || e), 'error'); } }
  }
  bus.emit('nav', { view, tab });
}
async function coFlow(a) {
  const s = String(a || '').trim().toUpperCase();
  if (s && !/^[A-Z]{1,5}(\.[A-Z])?$/.test(s)) throw new Error('usage: CO AAPL (a US ticker)');
  nav('equities', 'co');
  if (s) { const m = await import('../views/equities.js'); await m.openCompany(s); }
}
async function killFlow(source) {
  const ok = await confirmDialog({
    title: 'ENGAGE KILL SWITCH',
    body: ['Cancels every working paper order in every book and halts new orders until the switch is re-armed.', 'Open positions are not closed by this action; use FLAT to flatten them.', `Source: ${source}`],
    confirmLabel: 'ENGAGE KILL', danger: true,
  });
  if (!ok) return;
  let r;
  try { r = await invoke('risk:kill', { reason: `manual: ${source}` }); } catch { return; /* invoke() toasts the reason */ }
  const rep = killReport(r);
  toast(rep.text, rep.level, rep.ms);
  // A trip that is in force but did not reach disk must be acknowledged, not just flashed (REL-2).
  if (rep.ok && !rep.saved) confirmDialog({ title: 'KILL SWITCH ENGAGED BUT NOT SAVED', body: [rep.text, 'The switch holds while the app stays open. Free disk space or fix the data folder permissions, then engage the kill switch again to save it.'], confirmLabel: 'OK', cancelLabel: 'Close', danger: true });
}
// Text for the kill-switch reply. A trip the engine could not save to disk (persisted: false) is
// reported as an error with the engine's own warning, never as a plain success. Pure; tested.
export function killReport(r) {
  const o = actionOutcome(r);
  if (!o.ok) return { ok: false, saved: false, level: 'error', ms: 15000, text: `Kill switch NOT engaged: ${o.reason}` };
  const n = Number(r?.cancelled);
  const base = `Kill switch ${r?.already ? 'was already engaged' : 'engaged'}${Number.isFinite(n) ? ` · ${n} working order${n === 1 ? '' : 's'} cancelled` : ''}${r?.state ? ` · state ${String(r.state).toUpperCase()}` : ''}`;
  if (r?.persisted === false) return { ok: true, saved: false, level: 'error', ms: 60000, text: `${base} · NOT SAVED. ${r.warning || 'The kill switch state could not be written to disk and is lost if the app closes.'}` };
  return { ok: true, saved: true, level: 'warn', ms: 8000, text: base };
}

// What a flatten will touch: every book's open positions (ExecutionEngine.flattenAll closes
// all books, lead and sandbox). Pure; tested.
export function flattenScope(portfolio, px = {}) {
  const pos = normPositions(portfolio, px);
  const byBook = new Map();
  for (const p of pos) byBook.set(p.book, (byBook.get(p.book) || 0) + 1);
  return { n: pos.length, books: [...byBook.entries()].map(([id, n]) => ({ id, n })) };
}
// Text for the flatten result; failures listed one by one. Pure; tested.
export function flattenReport(r) {
  const o = actionOutcome(r);
  const closed = Array.isArray(r?.closed) ? r.closed.length : Number.isFinite(+r?.closed) ? +r.closed : null;
  const cancelled = Number.isFinite(+r?.cancelled) ? +r.cancelled : null;
  const parts = [closed != null ? `${closed} closed` : null, cancelled != null ? `${cancelled} order${cancelled === 1 ? '' : 's'} cancelled` : null].filter(Boolean);
  if (o.ok) return { ok: true, text: `Flatten complete${parts.length ? `: ${parts.join(', ')}` : ''}` };
  return { ok: false, text: `Flatten INCOMPLETE${parts.length ? ` (${parts.join(', ')})` : ''}: ${o.failed.length ? `${o.failed.length} not closed: ${o.failed.join('; ')}` : o.reason}` };
}

async function flatFlow() {
  const sc = flattenScope(state.portfolio, state.px);
  const where = sc.books.length ? ` (${sc.books.map((b) => `${b.id}: ${b.n}`).join(', ')})` : '';
  const ok = await confirmDialog({
    title: 'FLATTEN ALL PAPER POSITIONS',
    body: [state.portfolio ? `Closes ${sc.n} open paper position${sc.n === 1 ? '' : 's'}${where} at market and cancels working orders in every book.` : 'No portfolio data has been received from the engine, so the number of open positions is unknown. Every book is flattened and working orders are cancelled.',
      'Paper environment only. This cannot be undone.'],
    confirmLabel: 'FLATTEN', danger: true,
  });
  if (!ok) return;
  let r;
  try { r = await invoke('exec:flatten', {}); } catch { return; /* toasted */ }
  const rep = flattenReport(r);
  toast(rep.text, rep.ok ? 'warn' : 'error', rep.ok ? 8000 : 20000);
}

export const COMMANDS = [
  { code: 'TERM', desc: 'Terminal workspace', run: () => nav('terminal') },
  { code: 'HM', desc: 'Market heatmap', run: () => nav('markets', 'heat') },
  { code: 'SCAN', desc: 'Market scanner', run: () => nav('markets', 'scan') },
  { code: 'FUND', desc: 'Funding rates', run: () => nav('markets', 'fund') },
  { code: 'STOCKS', desc: 'STOCKS mode: US equities workspace', run: () => nav('equities') },
  { code: 'CRYPTO', desc: 'CRYPTO mode: crypto terminal', run: () => nav('terminal') },
  { code: 'GLOBAL', desc: 'GLOBAL mode: cross-asset context', run: () => nav('global') },
  { code: 'MKT', desc: 'US market dashboard: session, benchmark proxies, movers (STOCKS)', run: () => nav('equities', 'mkt') },
  { code: 'STK', desc: 'US stocks: watchlist and paper ticket (STOCKS)', run: () => nav('equities', 'paper') },
  { code: 'EXEC', desc: 'US stock paper desk (STOCKS)', run: () => nav('equities', 'paper') },
  { code: 'CO', args: '<TICKER>', desc: 'Company research from SEC EDGAR (STOCKS)', run: (a) => coFlow(a) },
  { code: 'FIN', args: '<TICKER>', desc: 'Financial statements (SEC XBRL) (STOCKS)', run: (a) => coFlow(a) },
  { code: 'FIL', args: '<TICKER>', desc: 'SEC filings (STOCKS)', run: (a) => coFlow(a) },
  { code: 'DATA', desc: 'Data sources: coverage, plans and health', run: () => nav('equities', 'data') },
  { code: 'CME', desc: 'CME 1-minute history (Databento)', run: () => nav('research', 'cme') },
  { code: 'FLOW', desc: 'Order flow', run: () => nav('markets', 'flow') },
  { code: 'LIQ', desc: 'Liquidity heatmap (order book over time)', run: () => nav('markets', 'liq') },
  { code: 'FP', desc: 'Footprint (volume by price inside each candle)', run: () => nav('markets', 'fp') },
  { code: 'WHALE', desc: 'Whale positions', run: () => nav('markets', 'whale') },
  { code: 'CORR', desc: 'Correlation matrix', run: () => nav('markets', 'corr') },
  { code: 'CAL', desc: 'Economic and earnings calendar', run: () => nav('markets', 'cal') },
  { code: 'ONC', desc: 'On-chain intelligence', run: () => nav('onchain') },
  { code: 'MEME', desc: 'Solana memecoin desk (paper by default; live behind the live gate)', run: () => nav('meme') },
  { code: 'SOL', desc: 'Solana memecoin desk', run: () => nav('meme') },
  { code: 'SNIPE', desc: 'Telegram callout sniper (paper by default; live only in a session you arm)', run: () => nav('snipe') },
  { code: 'COPY', desc: 'Copy trading: copies the Solana traders you add, streamed live (paper by default; live only in a session you arm)', run: () => nav('copy') },
  { code: 'CT', desc: 'Copy trading desk', run: () => nav('copy') },
  { code: 'SWING', desc: 'Stock bot: US swing trading, two paper books (large caps, small caps)', run: () => nav('swing') },
  { code: 'BOT', desc: 'Stock bot (US swing, paper)', run: () => nav('swing') },
  { code: 'NT', desc: 'Overnight Nasdaq: buy the close, sell the open (paper; live on IBKR micro futures)', run: () => nav('overnight') },
  { code: 'NIGHT', desc: 'Overnight Nasdaq trader', run: () => nav('overnight') },
  { code: 'TREND', desc: 'Crypto trend desk: daily trend following on Hyperliquid perps, majors and memecoins (paper)', run: () => nav('trend') },
  { code: 'REST', desc: 'Rest screen: calm full-window scene; everything keeps running (F9, Esc to return)', run: () => nav('rest') },
  { code: 'ZEN', desc: 'Rest screen', run: () => nav('rest') },
  { code: 'AI', desc: 'AI Command Center (agents)', run: () => nav('agents') },
  { code: 'PORT', desc: 'Portfolio and performance', run: () => nav('portfolio') },
  { code: 'RES', desc: 'Research', run: () => nav('research') },
  { code: 'BT', desc: 'Backtests (Research)', run: () => nav('research', 'bt') },
  { code: 'MODEL', desc: 'Prediction model (Research)', run: () => nav('research', 'model') },
  { code: 'EVO', desc: 'Strategy evolution (Research)', run: () => nav('research', 'evo') },
  { code: 'RQ', desc: 'Research job queue', run: () => nav('research', 'queue') },
  { code: 'MEM', desc: 'Agent memory search (Research)', run: () => nav('research', 'mem') },
  { code: 'NEWS', desc: 'Headline reaction study (Research)', run: () => nav('research', 'news') },
  { code: 'SET', desc: 'Settings', run: () => nav('settings') },
  { code: 'TF', args: '<1m|5m|15m|1h|4h|1d|1M...>', desc: 'Timeframe of the focused chart (1M = month, 1m = minute)', run: (a) => {
    const tf = parseTimeframe(a);
    if (!tf) throw new Error(`unknown timeframe "${a}" (${TIMEFRAMES.join(' ')})`);
    nav('terminal'); bus.emit('chart:tf', tf);
  } },
  { code: 'GRID', args: '<1|2|2V|3|4|N>', desc: 'Chart grid layout (N: normalised comparison panes)', run: (a) => { nav('terminal'); bus.emit('chart:grid', String(a || '1').trim().toUpperCase()); } },
  { code: 'NORM', desc: 'Normalised comparison charts (majors, volume leaders, 24h movers)', run: () => { nav('terminal'); bus.emit('chart:grid', 'N'); } },
  { code: 'WS', args: '<name>', desc: 'Save the current layout as a named workspace', run: async (a) => {
    if (!a.trim()) { toast(`Workspaces: ${workspaceNames().join(', ') || 'none saved'} (active ${workspaceName()})`); return; }
    const n = await saveWorkspace(a); toast(`Workspace ${n} saved`);
  } },
  { code: 'WSL', args: '<name>', desc: 'Load a named workspace', run: async (a) => { await loadWorkspace(a); toast(`Workspace ${a.trim().toUpperCase()} loaded`); } },
  { code: 'WSD', args: '<name>', desc: 'Delete a named workspace', run: async (a) => { await deleteWorkspace(a); toast(`Workspace ${a.trim().toUpperCase()} deleted`); } },
  { code: 'ALERT', args: '<SYM> <>|<> <price> [note]', desc: 'Price alert (evaluated by the engine)', run: async (a) => {
    const m = String(a).trim().match(/^(\S+)\s*([<>])\s*([\d.,]+)\s*(.*)$/);
    if (!m) throw new Error('usage: ALERT BTC > 100000 note');
    const asset = resolveAsset(m[1]);
    if (!asset) throw new Error(`unknown symbol ${m[1]}`);
    const price = Number(m[3].replace(/,/g, ''));
    if (!(price > 0)) throw new Error('price must be positive');
    await invoke('alerts:add', { key: `hl:${asset}`, price, dir: m[2] === '>' ? 'above' : 'below', note: m[4].slice(0, 120) });
    toast(`Alert set: ${asset} ${m[2]} ${price}`);
  } },
  { code: 'KILL', desc: 'Engage the kill switch (confirmation)', danger: true, run: () => killFlow('command line') },
  { code: 'FLAT', desc: 'Flatten all paper positions (confirmation)', danger: true, run: () => flatFlow() },
  { code: 'HELP', desc: 'Keyboard and command reference', run: () => showHelp() },
];

// Timeframe from typed text. Exact case first so '1M' (month) and '1m' (minute) stay distinct;
// then case-insensitive for the unambiguous ones ('1H', '4H', '1D'). Pure; tested.
export function parseTimeframe(a) {
  const s = String(a ?? '').trim();
  return TIMEFRAMES.find((t) => t === s) || TIMEFRAMES.find((t) => t.toLowerCase() === s.toLowerCase()) || null;
}

// Resolve a typed symbol against the registry (exact, case-insensitive; HL's kPEPE style kept).
export function resolveAsset(sym, universe = state.universe || []) {
  const s = String(sym || '').trim();
  if (!s) return null;
  const exact = universe.find((u) => u.asset === s) || universe.find((u) => u.asset.toUpperCase() === s.toUpperCase());
  return exact ? exact.asset : null;
}

// Ranked symbol matches for the suggestion list. Pure; tested.
export function searchSymbols(q, universe, limit = 8) {
  const s = String(q || '').trim().toUpperCase();
  if (!s) return [];
  const out = [];
  for (const u of universe || []) {
    const a = String(u.asset || '').toUpperCase();
    const id = String(u.cg?.id || '').toUpperCase();
    let score = -1;
    if (a === s) score = 100;
    else if (a.startsWith(s)) score = 80 - Math.min(20, a.length - s.length);
    else if (a.replace(/^K/, '').startsWith(s)) score = 55;
    else if (id.startsWith(s)) score = 45;
    else if (s.length >= 2 && (a.includes(s) || id.includes(s))) score = 25;
    if (score >= 0) out.push({ u, score: score + Math.min(9, (u.hl ? 4 : 0) + (u.cg?.rank ? Math.max(0, 5 - Math.log10(u.cg.rank)) : 0)) });
  }
  return out.sort((x, y) => y.score - x.score).slice(0, limit).map((x) => x.u);
}

// Parse the command line text. Returns { kind: 'command', cmd, arg } | { kind: 'symbol', asset, key }
// | { kind: 'unknown', text }. Pure; tested.
export function parseCommand(text, universe = state.universe || [], commands = COMMANDS) {
  const raw = String(text || '').trim();
  if (!raw) return { kind: 'empty' };
  const [head, ...rest] = raw.split(/\s+/);
  const code = head.toUpperCase();
  const cmd = commands.find((c) => c.code === code);
  const asset = resolveAsset(head, universe);
  // An exact command code wins; "<SYM> <VENUE>" (e.g. "AI HL") always means the symbol.
  const venueForm = rest.length === 1 && !!VENUES[rest[0].toUpperCase()];
  if (asset && (!cmd || venueForm)) {
    const venue = rest[0] ? VENUES[rest[0].toUpperCase()] : 'hl';
    if (rest[0] && !venue) return { kind: 'unknown', text: raw, reason: `unknown venue ${rest[0]} (HL CB KR BUS)` };
    const u = universe.find((x) => x.asset === asset);
    let key = `hl:${asset}`;
    if (venue !== 'hl') {
      const market = u?.venues?.[venue];
      if (!market) return { kind: 'unknown', text: raw, reason: `${asset} is not listed on ${rest[0].toUpperCase()}` };
      key = `${venue}:${market}`;
    } else if (!u?.hl) {
      const v = Object.entries(u?.venues || {})[0];
      if (v) key = `${v[0]}:${v[1]}`;
    }
    return { kind: 'symbol', asset, key };
  }
  if (cmd) return { kind: 'command', cmd, arg: raw.slice(head.length).trim() };
  // Terminal shorthand without the space: "GRID4", "TF15m" -> GRID 4, TF 15m (commands that take
  // an argument only; the longest matching code wins so "WSL" never splits into "WS L").
  const glued = commands.filter((c) => c.args && code.startsWith(c.code) && code.length > c.code.length && /^[0-9]/.test(head.slice(c.code.length)))
    .sort((a, b) => b.code.length - a.code.length)[0];
  if (glued && !rest.length) return { kind: 'command', cmd: glued, arg: head.slice(glued.code.length) };
  return { kind: 'unknown', text: raw, reason: `no symbol or command "${head}"` };
}

// ------------------------------------------------------------------ command line UI
let cmdEl = null, inputEl = null, listEl = null, sugg = [], cur = 0, history = [], hIdx = -1;

function buildCmd() {
  inputEl = h('input.cmd-in', { type: 'text', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Command line', placeholder: 'Symbol (BTC, ETH CB) or command (HM, FUND, TF 1h, WS name, KILL, HELP)' });
  listEl = h('div.cmd-list', { role: 'listbox' });
  cmdEl = h('div.cmd.hidden', { role: 'dialog', 'aria-label': 'Command line' }, h('div.cmd-row', h('span.cmd-p', 'AXIOM>'), inputEl, h('span.cmd-k', 'ENTER run · ↑↓ pick · ESC close')), listEl);
  (document.getElementById('overlay-root') || document.body).appendChild(cmdEl);
  inputEl.addEventListener('input', () => { hIdx = -1; suggest(); });
  inputEl.addEventListener('keydown', onCmdKey);
  inputEl.addEventListener('blur', () => setTimeout(() => { if (!cmdEl.contains(document.activeElement)) closeCmd(); }, 120));
}

export function openCmd(prefill = '') {
  if (!cmdEl) buildCmd();
  cmdEl.classList.remove('hidden');
  inputEl.value = prefill;
  suggest();
  inputEl.focus();
}
export function closeCmd() { if (cmdEl) cmdEl.classList.add('hidden'); }
const cmdOpen = () => cmdEl && !cmdEl.classList.contains('hidden');

function suggest() {
  const q = inputEl.value.trim();
  const [head] = q.split(/\s+/);
  const universe = state.universe || [];
  const px = state.px || {};
  const ctx = state.ctx || {};
  const syms = head ? searchSymbols(head, universe, 7) : [];
  const cmds = COMMANDS.filter((c) => !head || c.code.startsWith(head.toUpperCase()) || (head.length >= 3 && c.desc.toUpperCase().includes(head.toUpperCase())));
  const symS = syms.map((u) => ({ kind: 'symbol', u, text: u.asset }));
  const cmdS = cmds.slice(0, head ? 6 : COMMANDS.length).map((c) => ({ kind: 'command', c, text: c.code }));
  // An exact command code is listed first (it is what Enter runs); otherwise symbols lead.
  const exactCmd = head && COMMANDS.some((c) => c.code === head.toUpperCase());
  sugg = exactCmd ? [...cmdS, ...symS] : [...symS, ...cmdS];
  cur = 0;
  listEl.replaceChildren(...sugg.map((s, i) => {
    if (s.kind === 'symbol') {
      const p = px[s.u.asset]?.p ?? null;
      const c = ctx[s.u.hl?.coin || s.u.asset];
      const chg = p != null && c?.prevDayPx ? (p / c.prevDayPx - 1) * 100 : null;
      const venues = ['hl', ...Object.keys(s.u.venues || {})].filter((v) => v !== 'hl' || s.u.hl).map((v) => v.toUpperCase()).join(' ');
      return h('div.cmd-i', { role: 'option', dataset: { i: String(i) } }, logo(s.u.asset, 14), h('b', s.u.asset), h('span.cmd-d', venues),
        h('span.cmd-v.num', p != null ? fmtPx(p) : ''), h(`span.cmd-v.num${chg > 0 ? '.up' : chg < 0 ? '.dn' : ''}`, chg != null ? fmtPct(chg) : ''));
    }
    return h(`div.cmd-i${s.c.danger ? '.danger' : ''}`, { role: 'option', dataset: { i: String(i) } }, h('span.cmd-code', s.c.code), h('span.cmd-args', s.c.args || ''), h('span.cmd-d', s.c.desc));
  }));
  listEl.querySelectorAll('.cmd-i').forEach((el) => el.addEventListener('mousedown', (e) => { e.preventDefault(); cur = +el.dataset.i; runSuggestion(); }));
  mark();
}
function mark() { [...listEl.children].forEach((el, i) => el.classList.toggle('on', i === cur)); listEl.children[cur]?.scrollIntoView({ block: 'nearest' }); }

function onCmdKey(e) {
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeCmd(); return; }
  if (e.key === 'ArrowDown') { e.preventDefault(); cur = Math.min(sugg.length - 1, cur + 1); mark(); return; }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (!inputEl.value && history.length) { hIdx = Math.min(history.length - 1, hIdx + 1); inputEl.value = history[hIdx]; suggest(); return; }
    cur = Math.max(0, cur - 1); mark(); return;
  }
  if (e.key === 'Tab' && sugg[cur]) { e.preventDefault(); inputEl.value = sugg[cur].text + ' '; suggest(); return; }
  if (e.key === 'Enter') { e.preventDefault(); run(inputEl.value); }
}

function runSuggestion() {
  const s = sugg[cur];
  if (!s) return;
  const [, ...rest] = inputEl.value.trim().split(/\s+/);
  run(s.kind === 'symbol' ? [s.u.asset, ...rest].join(' ') : [s.c.code, ...rest].join(' '));
}

async function run(text) {
  let p = parseCommand(text);
  // Enter on a partial entry runs the highlighted suggestion.
  if (p.kind === 'unknown' && sugg[cur]) {
    const [, ...rest] = String(text).trim().split(/\s+/);
    p = parseCommand([sugg[cur].text, ...rest].join(' '));
  }
  if (p.kind === 'empty') return;
  if (p.kind === 'unknown') { toast(p.reason || `Unknown: ${p.text}`, 'error'); return; }
  closeCmd();
  history = [String(text).trim(), ...history.filter((x) => x !== String(text).trim())].slice(0, 50);
  uiSet('cmd:history', history);
  if (p.kind === 'symbol') { select(p.asset, p.key); showView('terminal'); return; }
  try { await p.cmd.run(p.arg || ''); } catch (err) { toast(`${p.cmd.code}: ${err.message || err}`, 'error'); }
}

// ------------------------------------------------------------------ help overlay (F8 / HELP)
let helpEl = null;
export function showHelp() {
  if (helpEl) { helpEl.remove(); helpEl = null; return; }
  const views = listViews();
  const keys = ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7'].map((k) => { const id = viewForKey(k, views); return [k, id ? (views.find((v) => v.id === id)?.title || id.toUpperCase()) : 'not available']; });
  const rows = [
    ...keys, ['F8', 'This reference'], ['F9', 'Rest screen (Esc to return)'], ['/  or  Ctrl+K', 'Command line'], ['Ctrl+Shift+K', 'Kill switch (confirmation)'],
    ['Esc', 'Close overlay / restore maximized panel'], ['↑ ↓ PgUp PgDn Home End', 'Move in the focused table'], ['Enter', 'Open the row under the cursor'],
    ['Double-click panel header', 'Maximize / restore'], ['Drag splitter', 'Resize panes (saved in the workspace)'],
  ];
  const close = () => { helpEl?.remove(); helpEl = null; const i = openHelp.indexOf(entry); if (i >= 0) openHelp.splice(i, 1); };
  const entry = { close };
  helpEl = h('div.scrim', { onmousedown: (e) => { if (e.target === helpEl) close(); } },
    h('div.dlg.help', { role: 'dialog', 'aria-label': 'Keyboard reference' },
      h('div.dlg-h', 'KEYBOARD AND COMMAND REFERENCE'),
      h('div.dlg-b.cols',
        h('table.kv', rows.map(([k, v]) => h('tr', h('td.k', k), h('td', v)))),
        h('table.kv', COMMANDS.map((c) => h('tr', h('td.k', `${c.code}${c.args ? ' ' + c.args : ''}`), h('td', c.desc))))),
      h('div.dlg-f', h('button.btn', { type: 'button', onclick: close }, 'Close'))));
  openHelp.push(entry);
  (document.getElementById('overlay-root') || document.body).appendChild(helpEl);
  helpEl.querySelector('button').focus();
}
const openHelp = [];

// ------------------------------------------------------------------ global handler
const typing = (el) => el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

export async function installKeys() {
  const saved = await uiGet('cmd:history', []);
  if (Array.isArray(saved)) history = saved.filter((x) => typeof x === 'string').slice(0, 50);
  window.addEventListener('keydown', (e) => {
    if (document.getElementById('boot')) return; // loading screen owns the keyboard
    const k = e.key;
    if (/^F[1-8]$/.test(k) && !e.ctrlKey && !e.altKey && !e.metaKey) {
      e.preventDefault();
      const id = viewForKey(k);
      if (id === '__help') showHelp();
      else if (id) { closeCmd(); showView(id); }
      else toast(`${k}: no view bound`, 'error');
      return;
    }
    if (e.ctrlKey && e.shiftKey && (k === 'K' || k === 'k')) { e.preventDefault(); killFlow('Ctrl+Shift+K'); return; }
    if (e.ctrlKey && !e.shiftKey && (k === 'k' || k === 'K')) { e.preventDefault(); cmdOpen() ? closeCmd() : openCmd(); return; }
    if (k === 'Escape') {
      if (cmdOpen()) { closeCmd(); return; }
      if (openHelp.length) { openHelp.pop().close(); return; }
      if (hasOverlay() && closeTopOverlay()) return;
      if (maximizedPanel()) { setMaximized(null); return; }
      return;
    }
    if (typing(document.activeElement)) return;
    if (k === '/' && !e.ctrlKey && !e.altKey) { e.preventDefault(); openCmd(); return; }
    // Typing a letter with nothing focused (or a table focused) starts the command line with it,
    // Bloomberg-style. Other widgets (charts, view panels) keep their own letter shortcuts.
    const ae = document.activeElement;
    const idle = !ae || ae === document.body || ae.classList?.contains('vtab');
    if (idle && /^[a-zA-Z]$/.test(k) && !e.ctrlKey && !e.altKey && !e.metaKey && !hasOverlay()) { e.preventDefault(); openCmd(k.toUpperCase()); }
  });
}

export { killFlow, flatFlow };

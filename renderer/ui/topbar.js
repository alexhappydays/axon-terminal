// Top of the shell: title row (brand, F-key nav, workspace, env/risk badges, window controls),
// world clocks with exchange-session state, the large price board and the market statistics
// strip. Every value carries its source and age; values past their freshness limit render in
// the stale style, and missing sources say "unavailable" with the reason.
import { h, setText, state, bus, invoke, select, listViews, showView, fmtPx, fmtPct, fmtBig, fmtAge, fmtTime, toast } from './core.js';
import { nowMs, freshness, contextMenu, confirmDialog, workspaceName, workspaceNames, saveWorkspace, loadWorkspace, actionOutcome } from './layout.js';
import { openCmd, killFlow, viewForKey, showHelp } from './keys.js';
import { engineBannerModel } from './shellstate.js';
import { MODES, setMode } from './mode.js';

// ------------------------------------------------------------------ pure helpers (tested)
// Regular trading sessions in exchange-local time (Mon-Fri; exchange holidays are not applied).
export const CLOCKS = [
  { id: 'ny', city: 'New York', tz: 'America/New_York', venue: 'NYSE', sessions: [['09:30', '16:00']] },
  { id: 'ldn', city: 'London', tz: 'Europe/London', venue: 'LSE', sessions: [['08:00', '16:30']] },
  { id: 'hk', city: 'Hong Kong', tz: 'Asia/Hong_Kong', venue: 'HKEX', sessions: [['09:30', '12:00'], ['13:00', '16:00']] },
  { id: 'tky', city: 'Tokyo', tz: 'Asia/Tokyo', venue: 'TSE', sessions: [['09:00', '11:30'], ['12:30', '15:30']] },
  { id: 'utc', city: 'UTC', tz: 'UTC', venue: 'Crypto', sessions: null },
];
const fmtCache = new Map();
export function zoneParts(tz, t) {
  let f = fmtCache.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short', hourCycle: 'h23' }); fmtCache.set(tz, f); }
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { hh: p.hour, mm: p.minute, ss: p.second, wd: p.weekday };
}
// 'open' | 'break' | 'closed' | '24/7' for a clock at time t.
export function sessionState(clock, t) {
  if (!clock.sessions) return '24/7';
  const p = zoneParts(clock.tz, t);
  if (p.wd === 'Sat' || p.wd === 'Sun') return 'closed';
  const m = +p.hh * 60 + +p.mm;
  const mins = (s) => { const [a, b] = s.split(':'); return +a * 60 + +b; };
  const ss = clock.sessions;
  if (ss.some(([a, b]) => m >= mins(a) && m < mins(b))) return 'open';
  if (m >= mins(ss[0][0]) && m < mins(ss[ss.length - 1][1])) return 'break';
  return 'closed';
}

// Open-interest-weighted average hourly funding across Hyperliquid perps, as APR %.
export function aggregateFunding(ctx) {
  let w = 0, sum = 0, n = 0, t = 0;
  for (const c of Object.values(ctx || {})) {
    const f = Number(c?.fundingHr), oi = Number(c?.oiUsd);
    if (!Number.isFinite(f) || !(oi > 0)) continue;
    sum += f * oi; w += oi; n++;
    if (c.t > t) t = c.t;
  }
  if (!n) return null;
  return { apr: (sum / w) * 24 * 365 * 100, n, oiUsd: w, t };
}

// Annualised realised volatility (%) from closed bars: stdev of log returns x sqrt(periods/yr).
export function realizedVol(bars, periodMs = 3600e3, count = 24) {
  const closed = (bars || []).filter((b) => b && b.closed !== false && Number(b.c) > 0);
  const use = closed.slice(-(count + 1));
  if (use.length < Math.min(count + 1, 8)) return null;
  const r = [];
  for (let i = 1; i < use.length; i++) r.push(Math.log(use[i].c / use[i - 1].c));
  const mean = r.reduce((a, b) => a + b, 0) / r.length;
  const v = r.reduce((a, b) => a + (b - mean) ** 2, 0) / (r.length - 1);
  return Math.sqrt(v) * Math.sqrt((365 * 24 * 3600e3) / periodMs) * 100;
}

const VENUE_OF = (f) => {
  const s = `${f.id} ${f.name}`.toLowerCase();
  if (s.includes('hyperliquid') || /\bhl\b/.test(s)) return 'HL';
  if (s.includes('coinbase')) return 'CB';
  if (s.includes('kraken')) return 'KR';
  if (s.includes('binance')) return 'BUS';
  if (s.includes('coingecko')) return 'CG';
  if (s.includes('mempool')) return 'MP';
  if (s.includes('llama')) return 'DL';
  return (f.name || f.id || '?').slice(0, 3).toUpperCase();
};
// Exchange connectivity from feed statuses: WebSocket feeds grouped per venue.
export function feedSummary(feeds) {
  const ws = (feeds || []).filter((f) => f && f.kind === 'ws');
  const venues = new Map();
  for (const f of ws) {
    const v = VENUE_OF(f);
    const cur = venues.get(v) || { venue: v, feeds: [], live: 0 };
    cur.feeds.push(f); if (f.state === 'live') cur.live++;
    venues.set(v, cur);
  }
  const list = [...venues.values()].map((v) => ({ ...v, state: v.live === v.feeds.length ? 'live' : v.live > 0 ? 'partial' : (v.feeds.some((f) => f.state === 'connecting') ? 'connecting' : 'down') }));
  return { total: list.length, live: list.filter((v) => v.state === 'live').length, venues: list };
}

export function agentSummary(agents) {
  if (!Array.isArray(agents) || !agents.length) return null;
  const by = (s) => agents.filter((a) => a.status === s).length;
  return { total: agents.length, running: by('running'), error: by('error'), paused: by('paused') + by('disabled'), idle: by('idle') };
}

// ------------------------------------------------------------------ DOM
let els = {};
let rv = { value: null, t: 0, err: null, note: '' };
let env = null, envErr = null;
let lastFeedsAt = 0, lastAgentsAt = 0, mountedAt = 0;

// Freshness of a pushed status stream. Until the first push arrives the snapshot alone is 'aging',
// and once staleMs has passed since mount with no push it is 'stale' (a broken push channel never
// leaves the snapshot looking live). Returns null when pushes are current. Pure; tested.
export function pushFreshness(lastAt, mountedAt, staleMs, now = Date.now()) {
  if (lastAt) return now - lastAt > staleMs ? 'stale' : null;
  return mountedAt && now - mountedAt > staleMs ? 'stale' : 'aging';
}

function cell(id, label, { w = 12, cls = '', onclick = null } = {}) {
  const val = h('span.mc-v.num');
  const sub = h('span.mc-s.num');
  const el = h(`div.mc${cls ? '.' + cls : ''}`, { style: { width: `${w}ch` }, dataset: { id }, onclick, tabindex: onclick ? '0' : null, role: onclick ? 'button' : null }, h('span.mc-l', label), val, sub);
  els[id] = { el, val, sub };
  return el;
}
function setCell(id, { v, s = '', sign = 0, fresh = 'live', tip = '', subCls = '' }) {
  const c = els[id]; if (!c) return;
  setText(c.val, v); setText(c.sub, s);
  c.sub.className = `mc-s num ${subCls || (sign > 0 ? 'up' : sign < 0 ? 'dn' : '')}`;
  if (c.el.dataset.state !== fresh) c.el.dataset.state = fresh;
  if (c.el.title !== tip) c.el.title = tip;
}

function boardCell(asset) {
  const px = h('span.bd-px.num'), chg = h('span.bd-chg.num'), age = h('span.bd-age.num');
  const el = h('div.bd', { dataset: { asset }, tabindex: '0', role: 'button', title: `${asset}: select`, onclick: () => { select(asset); showView('terminal'); } },
    h('span.bd-sym', asset), px, h('span.bd-sub', chg, age));
  els['bd-' + asset] = { el, px, chg, age };
  return el;
}

export function mountTopbar(root) {
  els = {};
  mountedAt = Date.now();
  // Title row
  const nav = h('nav.fk', { 'aria-label': 'Views' });
  const ws = h('button.tb-ws', { type: 'button', title: 'Workspaces (save / load)' });
  const envB = h('button.tb-badge.env', { type: 'button' });
  const liveB = h('button.tb-badge.lock', { type: 'button' });
  const riskB = h('button.tb-badge.risk', { type: 'button' });
  const cmdB = h('button.tb-cmd', { type: 'button', title: 'Command line ( / or Ctrl+K )', onclick: () => openCmd() }, h('span.cmd-p', 'AXIOM>'), h('span', 'symbol or command'), h('kbd', '/'));
  const winB = h('div.winbtns',
    h('button', { type: 'button', title: 'Minimise', 'aria-label': 'Minimise', onclick: () => invoke('win', 'min') }, '–'),
    h('button', { type: 'button', title: 'Maximise', 'aria-label': 'Maximise', onclick: () => invoke('win', 'max') }, '□'),
    h('button.x', { type: 'button', title: 'Close', 'aria-label': 'Close', onclick: () => invoke('win', 'close') }, '✕'));
  // Market mode switcher (display only: never changes environment, orders, agents or risk limits).
  const modeSw = h('div.tb-mode', { role: 'tablist', 'aria-label': 'Market mode' }, MODES.map((m) => h('button', { type: 'button', role: 'tab', dataset: { m }, title: MODE_TIP[m], onclick: () => setMode(m) }, m)));
  els.mode = modeSw;
  const restB = h('button.tb-rest', { type: 'button', title: 'Rest screen (F9): a calm scene while everything keeps running', onclick: () => showView('rest') }, h('i'), 'REST');
  const row1 = h('div.tb-row1', h('span.tb-brand', 'AXIOM', h('i'), h('em', 'TERMINAL')), modeSw, nav, h('span.tb-drag'), cmdB, restB, ws, envB, liveB, riskB, winB);
  els.nav = nav; els.ws = ws; els.env = envB; els.live = liveB; els.risk = riskB;

  // Clocks + board
  const clocks = h('div.clocks', CLOCKS.map((c) => {
    const t = h('span.ck-t.num'), city = h('span.ck-c', c.city), st = h('span.ck-s');
    const el = h('div.ck', { dataset: { id: c.id } }, h('i.ck-bar'), t, h('span.ck-sub', city, st));
    els['ck-' + c.id] = { el, t, st };
    return el;
  }));
  const board = h('div.board', ['BTC', 'ETH', 'SOL'].map(boardCell));
  const row2 = h('div.tb-row2', clocks, breadthBlock(), board);

  // Statistics strip
  const row3 = h('div.tb-row3',
    cell('mcap', 'MKT CAP', { w: 18 }), cell('dom', 'BTC DOMINANCE', { w: 18 }), cell('vol', 'VOL 24H', { w: 14 }),
    cell('fng', 'SENTIMENT', { w: 18 }), cell('fund', 'AGG FUNDING', { w: 16 }), cell('liq', 'LIQS 24H', { w: 14 }),
    cell('rv', 'BTC RV 24H', { w: 14 }), cell('feeds', 'EXCH CONNECTIVITY', { w: 22, onclick: () => bus.emit('execpanel:tab', 'latency') }),
    cell('ai', 'AI STATUS', { w: 20, onclick: () => showView('agents') }), h('span.tb-fill'), cell('utc', 'SERVER UTC', { w: 15 }));
  // Stock context strip, shown instead of the crypto statistics in STOCKS and GLOBAL modes.
  const row3s = h('div.tb-row3.tb-stk');
  els.row3 = row3; els.row3s = row3s;
  root.replaceChildren(row1, row2, row3, row3s);

  ws.addEventListener('click', (e) => workspaceMenu(e));
  envB.addEventListener('click', () => showEnv());
  liveB.addEventListener('click', () => showEnv());
  riskB.addEventListener('click', () => riskAction());

  renderNav();
  renderMode();
  bus.on('mode', renderMode);
  setInterval(() => { if (state.mode && state.mode !== 'CRYPTO') loadStk(); }, 15000);
  bus.on('views', renderNav);
  bus.on('view', renderNav);
  bus.on('workspace', renderWs);
  bus.on('px', renderBoard);
  bus.on('ctx', () => { renderBoard(); renderStats(); renderBreadth(); });
  bus.on('global', renderStats);
  bus.on('macro', renderStats);
  bus.on('feeds', () => { lastFeedsAt = Date.now(); renderStats(); });
  bus.on('agents', () => { lastAgentsAt = Date.now(); renderStats(); });
  bus.on('risk', renderRisk);
  bus.on('shell', renderRisk);   // REL-1: the engine process state overrides the risk badge
  renderWs(); renderBoard(); renderStats(); renderRisk(); renderBreadth();
  setText(liveB, 'LIVE —'); setText(envB, 'ENV —');
  loadEnv(); setInterval(loadEnv, 60000);
  loadRv(); setInterval(loadRv, 5 * 60000);
  tick(); setInterval(tick, 1000);
  // Keep a CSS variable with the bar height so maximized panels sit below it.
  new ResizeObserver(() => document.documentElement.style.setProperty('--top-h', `${root.offsetHeight}px`)).observe(root);
}

const MODE_TIP = { STOCKS: 'US equities: market, company research, paper desk', CRYPTO: 'Crypto terminal (unchanged)', GLOBAL: 'Cross-asset context' };
let stk = null, stkErr = null;
function renderMode() {
  const m = state.mode || 'CRYPTO';
  els.mode.querySelectorAll('button').forEach((b) => { const on = b.dataset.m === m; b.classList.toggle('on', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); });
  const crypto = m === 'CRYPTO';
  els.row3.style.display = crypto ? '' : 'none';
  els.row3s.style.display = crypto ? 'none' : '';
  if (!crypto) { renderStk(); loadStk(); }
}
async function loadStk() {
  // Raw bridge call: a failing poll is shown in the strip, not toasted every 15 s.
  try { if (!window.axon) throw new Error('engine bridge unavailable'); stk = await window.axon.invoke('stocks:status'); stkErr = null; } catch (e) { stkErr = String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''); }
  renderStk();
}
function renderStk() {
  const box = els.row3s;
  if (!box) return;
  if (!stk) { box.replaceChildren(h('span.tb-stk-i.mut', stkErr ? `US stocks unavailable: ${stkErr}` : 'Loading US market status…')); return; }
  const s = stk.session || {};
  const sesTxt = s.state === 'open' ? 'US OPEN' : s.state === 'pre' ? 'US PRE-MARKET' : s.state === 'post' ? 'US AFTER HOURS' : 'US CLOSED';
  const items = [h(`span.tb-stk-i.${s.state === 'open' ? 'up' : 'mut'}`, { title: s.reason || '' }, h('b', sesTxt))];
  for (const r of (stk.context?.rows || []).slice(0, mode4())) {
    const c = r.change;
    items.push(h('span.tb-stk-i', { title: `${r.label} · Alpaca IEX last trade ${r.t ? new Date(r.t).toISOString().slice(0, 16).replace('T', ' ') + ' UTC' : 'n/a'}` },
      h('span.mut', r.sym + ' '), h('span.num', r.p != null ? r.p.toFixed(2) : 'N/A'), h(`span.num.${c > 0 ? 'up' : c < 0 ? 'dn' : 'mut'}`, c != null ? ` ${c > 0 ? '▲' : c < 0 ? '▼' : ''}${c >= 0 ? '+' : ''}${c.toFixed(2)}%` : '')));
  }
  const v = stk.venue || {};
  items.push(h('span.tb-stk-i.mut', { title: 'ETF proxies, not index levels (index data is licensed)' }, 'ETF proxies'));
  items.push(h(`span.tb-stk-i.${!stk.configured ? 'mut' : v.live ? 'up' : 'warn'}`, stk.configured ? `FEED Alpaca ${String(v.feed || 'iex').toUpperCase()} ${v.live ? 'live' : v.error ? 'error' : 'connecting'}` : 'FEED no Alpaca keys'));
  const b = stk.book;
  if (b) items.push(h('span.tb-stk-i', h('span.mut', 'PAPER EQ '), h('span.num', `$${Math.round(b.equity).toLocaleString('en-US')}`)));
  items.push(h('span.tb-stk-i.mut', 'AUTO off'));
  box.replaceChildren(...items);
}
const mode4 = () => (state.mode === 'GLOBAL' ? 8 : 4);
function renderNav() {
  const views = listViews();
  const active = state.view;
  const keys = ['F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8'];
  els.nav.replaceChildren(...keys.map((k) => {
    const id = viewForKey(k, views);
    if (!id) return null;
    if (id === '__help') return h('button.fk-b', { type: 'button', title: 'Keyboard reference (F8)', onclick: () => showHelp() }, h('b', k), h('span.fk-l', 'HELP'), h('span.fk-s', 'HELP'));
    const v = views.find((x) => x.id === id);
    const title = (v?.title || id).toUpperCase();
    // Full title on wide screens, a short code on narrow ones (CSS picks one).
    return h(`button.fk-b${active === id ? '.on' : ''}${v?.fallback ? '.off' : ''}`, { type: 'button', title: `${v?.title || id} (${k})`, onclick: () => showView(id) },
      h('b', k), h('span.fk-l', title), h('span.fk-s', SHORT[id] || title.slice(0, 4)));
  }));
}
const SHORT = { terminal: 'TERM', markets: 'MKTS', onchain: 'ONCH', agents: 'AI', portfolio: 'PORT', research: 'RSCH', settings: 'SET' };
function renderWs() { setText(els.ws, `WS ${workspaceName()}`); }

function workspaceMenu(e) {
  const names = workspaceNames();
  contextMenu(e, [
    { label: `Save current layout as ${workspaceName()}`, action: async () => { await saveWorkspace(workspaceName()); toast(`Workspace ${workspaceName()} saved`); } },
    { label: 'Save as new… (command: WS name)', action: () => openCmd('WS ') },
    { sep: true },
    ...(names.length ? names.map((n) => ({ label: `Load ${n}`, hint: n === workspaceName() ? 'active' : '', action: async () => { await loadWorkspace(n); } })) : [{ label: 'No saved workspaces', disabled: true }]),
  ]);
}

// ------------------------------------------------------------------ environment and risk
async function loadEnv() {
  try { env = await invoke('env:status'); envErr = null; } catch (e) { env = null; envErr = e.message || String(e); }
  renderEnv();
}
function renderEnv() {
  if (!env) {
    setText(els.env, 'ENV ?'); els.env.title = `Environment status unavailable: ${envErr || 'no response'}`; els.env.dataset.state = 'stale';
    setText(els.live, 'LIVE ?'); els.live.title = els.env.title; els.live.dataset.state = 'stale';
    return;
  }
  setText(els.env, String(env.env || '?').toUpperCase()); els.env.dataset.state = env.env === 'paper' ? 'paper' : 'live';
  els.env.title = `Execution environment: ${env.env}`;
  const live = env.live || {};
  setText(els.live, live.available ? 'LIVE AVAILABLE' : 'LIVE LOCKED');
  els.live.dataset.state = live.available ? 'warn' : 'locked';
  els.live.title = live.available ? 'Live trading available' : `Live trading locked:\n- ${(live.blockers || ['no reason given']).join('\n- ')}`;
}
function showEnv() {
  const live = env?.live || {};
  confirmDialog({
    title: 'EXECUTION ENVIRONMENT',
    body: env ? [`Active environment: ${String(env.env).toUpperCase()}. Paper trading is the only enabled execution environment in this build.`,
      live.available ? 'Live trading reports as available.' : 'Live trading is locked. Blockers reported by the execution engine:',
      ...(live.blockers || []).map((b) => `• ${b}`)] : [`Environment status unavailable: ${envErr || 'no response'}`],
    confirmLabel: 'OK', cancelLabel: 'Close',
  });
}

// Files the engine could not write to disk (risk view: store.unsaved and control.persisted; REL-2).
// null when everything is saved. Pure; tested.
export function saveProblem(risk) {
  const list = Array.isArray(risk?.store?.unsaved) ? risk.store.unsaved.filter((u) => u && typeof u.name === 'string') : [];
  const control = risk?.control?.persisted === false;
  if (!list.length && !control) return null;
  const names = [...new Set([...(control ? ['control'] : []), ...list.map((u) => u.name)])].sort();
  const err = list.find((u) => u.error)?.error || '';
  const killUnsaved = names.includes('control');
  return { names, key: names.join(','), killUnsaved,
    text: `NOT SAVED: AXIOM could not write ${names.map((n) => `${n}.json`).join(', ')} to disk${err ? ` (${String(err).replace(/,\s+\w+\s+'[\s\S]*$/, '').slice(0, 80)})` : ''}. ${killUnsaved ? 'The kill switch and pause state are' : 'These changes are'} lost if the app closes before this is fixed.` };
}
let lastSaveKey = '';
function riskView() {
  const r = state.risk;
  if (!r) return null;
  const ks = r.killState || r.kill?.state || (r.killed ? 'tripped' : 'armed');
  const blockers = r.circuit?.blockers || [];
  // heartbeat: the risk engine's view() reports { heartbeat: { lastPass, ok, breakersOpen } }.
  const hb = r.heartbeat?.lastPass || r.heartbeatAt || r.heartbeat?.t || r.lastPassAt || null;
  return { ks, killed: ks === 'tripped' || ks === 'acknowledged' || !!r.killed, reason: r.killReason || r.kill?.reason || '', blockers, hb, breakers: r.heartbeat?.breakersOpen || [], paused: !!(r.paused || r.control?.paused) };
}
function renderRisk() {
  // REL-1: while the engine process is not running, no risk state on this badge can be current.
  const eng = engineBannerModel(state.shell);
  if (eng) {
    setText(els.risk, eng.badge); els.risk.dataset.state = eng.level === 'error' ? 'killed' : 'warn';
    els.risk.title = `${eng.title}
${eng.text}`;
    return;
  }
  const v = riskView();
  if (!v) { setText(els.risk, 'RISK —'); els.risk.dataset.state = 'stale'; els.risk.title = 'No risk telemetry received from the engine'; return; }
  const hbAge = v.hb ? nowMs() - v.hb : null;
  if (v.killed) { setText(els.risk, `KILLED`); els.risk.dataset.state = 'killed'; }
  else if (v.blockers.length) { setText(els.risk, `CIRCUIT ${v.blockers.length}`); els.risk.dataset.state = 'warn'; }
  else if (v.breakers.length) { setText(els.risk, `BREAKER ${v.breakers.length}`); els.risk.dataset.state = 'warn'; }
  else if (v.paused) { setText(els.risk, 'PAUSED'); els.risk.dataset.state = 'warn'; }
  // "ARMED" is only shown while the risk loop is demonstrably passing.
  else if (hbAge == null || hbAge > 15000) { setText(els.risk, hbAge == null ? 'RISK NO PASS' : 'RISK STALE'); els.risk.dataset.state = 'stale'; }
  else { setText(els.risk, 'RISK ARMED'); els.risk.dataset.state = 'ok'; }
  // A save failure is shown on the badge for as long as it lasts, and toasted when it starts or changes.
  const sp = saveProblem(state.risk);
  if (sp) {
    setText(els.risk, `${els.risk.textContent} · UNSAVED`);
    if (els.risk.dataset.state === 'ok') els.risk.dataset.state = 'warn';
    if (sp.key !== lastSaveKey) toast(sp.text, 'error', 30000);
  }
  lastSaveKey = sp ? sp.key : '';
  els.risk.title = [sp ? sp.text : null, `Kill switch: ${v.ks}${v.reason ? ` (${v.reason})` : ''}`, v.blockers.length ? `Circuit blockers:\n- ${v.blockers.join('\n- ')}` : 'Circuit: ok',
    v.breakers.length ? `Open stage breakers: ${v.breakers.join(', ')}` : null, v.paused ? 'Trading paused' : null,
    v.hb ? `Risk loop heartbeat ${fmtAge(v.hb, nowMs())} ago` : 'Risk loop heartbeat: not reported', v.killed ? 'Click to re-arm (confirmation)' : 'Click to engage the kill switch (confirmation)'].filter(Boolean).join('\n');
}
async function riskAction() {
  const v = riskView();
  if (!v) { toast('No risk telemetry from the engine', 'error'); return; }
  if (!v.killed) { killFlow('top bar'); return; }
  const ok = await confirmDialog({ title: 'RE-ARM KILL SWITCH', body: [`The kill switch is ${v.ks}${v.reason ? `: ${v.reason}` : ''}.`, 'Re-arming allows the risk engine to approve new paper orders again. It does not reopen anything.'], confirmLabel: 'RE-ARM' });
  if (!ok) return;
  let r;
  try { r = await invoke('risk:reset', {}); } catch { return; /* invoke() toasts the reason */ }
  // RiskEngine.reset refuses by returning { ok: false, reason } (e.g. circuit open): never claim success then.
  const o = actionOutcome(r);
  if (!o.ok) { toast(`Re-arm refused, the kill switch stays ${String(v.ks).toUpperCase()}: ${o.reason}`, 'error', 15000); return; }
  if (r?.persisted === false) { toast(`Kill switch re-armed · NOT SAVED. ${r.warning || 'The state could not be written to disk.'}`, 'error', 30000); return; }
  toast(r?.note === 'already armed' ? 'Kill switch was already armed' : `Kill switch re-armed${r?.state ? ` (state ${String(r.state).toUpperCase()})` : ''}`);
}

// ------------------------------------------------------------------ data cells
async function loadRv() {
  try {
    const res = await invoke('chart:history', { key: 'hl:BTC', tf: '1h', limit: 30 });
    const v = realizedVol(res?.bars || []);
    if (v == null) throw new Error(`only ${(res?.bars || []).length} bars`);
    rv = { value: v, t: Date.now(), err: null, note: res.source?.feed || res.note || 'Hyperliquid 1h candles' };
  } catch (e) { rv = { ...rv, err: e.message || String(e) }; }
  renderStats();
}

// Market breadth across Hyperliquid perps (24h change from asset contexts) plus the top mover
// each way. Computed from the same ctx snapshot the funding cell uses.
export function breadth(ctx) {
  let up = 0, dn = 0, flat = 0, best = null, worst = null, t = 0;
  for (const [coin, c] of Object.entries(ctx || {})) {
    const ch = Number(c?.chg24h);
    if (!Number.isFinite(ch) || !(c.volUsd > 1e6)) continue; // ignore illiquid perps
    if (ch > 0.05) up++; else if (ch < -0.05) dn++; else flat++;
    if (!best || ch > best.chg) best = { coin, chg: ch };
    if (!worst || ch < worst.chg) worst = { coin, chg: ch };
    if (c.t > t) t = c.t;
  }
  const n = up + dn + flat;
  return n ? { up, dn, flat, n, best, worst, t } : null;
}
function breadthBlock() {
  const counts = h('span.br-n.num'), bar = h('span.br-bar', h('i.br-up'), h('i.br-dn')), best = h('span.br-mv.num'), worst = h('span.br-mv.num');
  const el = h('div.breadth', h('span.br-l', 'BREADTH · HL PERPS >$1M VOL'), h('div.br-row', counts, bar), h('div.br-row', best, worst));
  els.breadth = { el, counts, bar, best, worst };
  return el;
}
function renderBreadth() {
  const b = breadth(state.ctx), e = els.breadth;
  if (!e) return;
  if (!b) { setText(e.counts, 'no asset contexts yet'); e.el.dataset.state = 'none'; e.el.title = 'Waiting for Hyperliquid asset contexts'; return; }
  setText(e.counts, `${b.up}▲ ${b.dn}▼ ${b.flat}■`);
  e.bar.firstChild.style.width = `${(b.up / b.n) * 100}%`;
  e.bar.lastChild.style.width = `${(b.dn / b.n) * 100}%`;
  setText(e.best, `${b.best.coin} ${fmtPct(b.best.chg, 1)}`); e.best.className = 'br-mv num up';
  setText(e.worst, `${b.worst.coin} ${fmtPct(b.worst.chg, 1)}`); e.worst.className = 'br-mv num dn';
  e.el.dataset.state = freshness(b.t, 90000, nowMs());
  e.el.title = `${b.n} Hyperliquid perps with > $1M 24h volume: ${b.up} up, ${b.dn} down, ${b.flat} flat (±0.05%). 24h change vs prevDayPx. Updated ${fmtTime(b.t)} UTC`;
}

function renderBoard() {
  const px = state.px || {}, ctx = state.ctx || {}, now = nowMs();
  for (const a of ['BTC', 'ETH', 'SOL']) {
    const c = els['bd-' + a]; if (!c) continue;
    const m = px[a], x = ctx[a];
    const p = m?.p ?? null;
    const chg = p != null && x?.prevDayPx ? (p / x.prevDayPx - 1) * 100 : null;
    setText(c.px, p != null ? fmtPx(p) : 'n/a');
    setText(c.chg, chg != null ? fmtPct(chg) : '—');
    c.chg.className = `bd-chg num ${chg > 0 ? 'up' : chg < 0 ? 'dn' : ''}`;
    const f = m?.stale ? 'stale' : freshness(m?.t, 30000, now);
    c.el.dataset.state = p == null ? 'none' : f;
    setText(c.age, m?.t ? fmtAge(m.t, now) : '');
    c.el.title = p == null ? `${a}: no Hyperliquid price received yet` : `${a}-PERP mid, Hyperliquid (${m.src || 'hl'}) · ${fmtTime(m.t)} UTC · 24h change vs HL prevDayPx`;
  }
}

function renderStats() {
  const now = nowMs();
  const g = state.global;
  if (g && Number.isFinite(g.mcapUsd)) {
    // CoinGecko's own updated_at trails real time by a few minutes; the engine marks `stale`
    // after 10 min (engine/market/global.js staleMs), the same limit used here.
    const fr = g.stale ? 'stale' : freshness(g.t, 600000, now);
    const tip = `CoinGecko /global · updated ${fmtTime(g.t)} UTC (${fmtAge(g.t, now)} ago)${g.stale ? ' · STALE' : ''}`;
    setCell('mcap', { v: `$${fmtBig(g.mcapUsd, 2)}`, s: fmtPct(g.mcapChgPct24h), sign: g.mcapChgPct24h, fresh: fr, tip });
    setCell('dom', { v: Number.isFinite(g.btcDom) ? `${g.btcDom.toFixed(1)}%` : '—', s: Number.isFinite(g.ethDom) ? `ETH ${g.ethDom.toFixed(1)}%` : '', fresh: fr, tip, subCls: 'mut' });
    setCell('vol', { v: `$${fmtBig(g.volUsd24h, 1)}`, s: '', fresh: fr, tip: `Total 24h volume across all markets. ${tip}` });
  } else {
    // The hub reports why when it has nothing (e.g. 'no CoinGecko data yet' while rate-limited).
    const tip = g?.unavailable ? `CoinGecko global statistics unavailable: ${g.unavailable}` : 'CoinGecko global statistics not received yet';
    for (const id of ['mcap', 'dom', 'vol']) setCell(id, { v: 'n/a', s: '', fresh: 'none', tip });
  }
  // Fear & Greed: the engine's macro poll (alternative.me) or CoinGecko /global's index.
  const fng = state.macro?.fng || g?.fng || null;
  if (fng && fng.value != null) {
    const fromCg = fng === g?.fng;
    const t = fng.t || fng.ts || (fromCg ? g.t : state.macro?.t) || null;
    // The index is published daily; without a timestamp the cell shows 'aging' rather than claiming live.
    setCell('fng', { v: String(fng.value), s: String(fng.label || fng.classification || '').slice(0, 13), fresh: t ? freshness(t, 26 * 3600e3, now) : 'aging', subCls: +fng.value >= 55 ? 'up' : +fng.value <= 45 ? 'dn' : 'mut',
      tip: `Crypto Fear & Greed index (${fng.source || fng.src || (fromCg ? 'CoinGecko /global' : 'alternative.me')})${t ? ` · ${fmtTime(t)} UTC` : ' · no timestamp reported'}` });
  } else setCell('fng', { v: 'n/a', s: '', fresh: 'none', tip: 'No sentiment index received from the engine' });

  const fund = aggregateFunding(state.ctx);
  if (fund) setCell('fund', { v: fmtPct(fund.apr, 1), s: 'OI-wtd', subCls: 'mut', sign: fund.apr, fresh: freshness(fund.t, 90000, now),
    tip: `Open-interest-weighted hourly funding across ${fund.n} Hyperliquid perps (current-hour estimate from metaAndAssetCtxs), annualised. OI $${fmtBig(fund.oiUsd)} · ${fmtTime(fund.t)} UTC` });
  else setCell('fund', { v: 'n/a', s: '', fresh: 'none', tip: 'No Hyperliquid asset contexts received yet' });

  setCell('liq', { v: 'N/A', s: 'no feed', fresh: 'none', subCls: 'mut', tip: 'Liquidation totals unavailable: there is no authorized public liquidation feed for these venues.' });

  if (rv.value != null) setCell('rv', { v: `${rv.value.toFixed(1)}%`, s: 'ann.', fresh: rv.err ? 'stale' : freshness(rv.t, 15 * 60000, Date.now()), subCls: 'mut',
    tip: `BTC realised volatility: stdev of the last 24 closed 1h log returns, annualised. Source: ${rv.note}. Computed ${fmtTime(rv.t)} UTC${rv.err ? ` · last refresh failed: ${rv.err}` : ''}` });
  else setCell('rv', { v: 'n/a', s: '', fresh: 'none', tip: rv.err ? `Unavailable: ${rv.err}` : 'Loading BTC 1h history' });

  const fs = feedSummary(state.feeds);
  if (fs.total) {
    const pf = pushFreshness(lastFeedsAt, mountedAt, 5000);
    const fresh = pf || (fs.live === fs.total ? 'live' : 'aging');
    const pushNote = pf === 'stale' ? (lastFeedsAt ? `STALE: no feed status from the engine for ${fmtAge(lastFeedsAt)}\n` : 'STALE: no feed status pushed by the engine since the shell started; showing the startup snapshot\n')
      : pf === 'aging' ? 'Startup snapshot; waiting for the first live feed status push\n' : '';
    const tip = pushNote + fs.venues.map((v) => `${v.venue}: ${v.state} — ${v.feeds.map((f) => `${f.name} ${f.state}${f.lagMs != null ? ` lag ${Math.round(f.lagMs)}ms` : ''}${f.rate != null ? ` ${(+f.rate).toFixed(1)}/s` : ''}${f.lastError ? ` (${f.lastError})` : ''}`).join('; ')}`).join('\n');
    setCell('feeds', { v: `${fs.live}/${fs.total} WS`, s: fs.venues.map((v) => `${v.venue}${v.state === 'live' ? '' : v.state === 'partial' ? '~' : '×'}`).join(' '), fresh, tip, subCls: fs.live === fs.total ? 'up' : 'warn' });
  } else setCell('feeds', { v: 'n/a', s: '', fresh: 'none', tip: 'No feed status received from the engine' });

  const ag = agentSummary(state.agents);
  // The registry pushes on change only; status from the snapshot alone (no push yet) shows as aging.
  if (ag) setCell('ai', { v: `${ag.total} AGT`, s: `${ag.running} act · ${ag.error} err`, fresh: lastAgentsAt ? freshness(lastAgentsAt, 10 * 60000, Date.now()) : pushFreshness(0, mountedAt, 10 * 60000), subCls: ag.error ? 'dn' : 'mut',
    tip: `Agent registry: ${ag.running} running, ${ag.idle} idle, ${ag.paused} paused/disabled, ${ag.error} in error.${lastAgentsAt ? ` Last update ${fmtAge(lastAgentsAt)} ago.` : ''}` });
  else setCell('ai', { v: 'NO DATA', s: '', fresh: 'none', tip: 'No agent status received from the engine' });
}

function tick() {
  const now = nowMs();
  for (const c of CLOCKS) {
    const e = els['ck-' + c.id]; if (!e) continue;
    const p = zoneParts(c.tz, now);
    setText(e.t, `${p.hh}:${p.mm}:${p.ss}`);
    const st = sessionState(c, now);
    setText(e.st, { open: 'OPEN', break: 'LUNCH', closed: 'CLSD', '24/7': '24/7' }[st]);
    if (e.el.dataset.session !== st) e.el.dataset.session = st;
  }
  els['ck-utc'] && (els['ck-utc'].el.title = state.clock?.offsetMs != null ? `Exchange-corrected time (offset ${state.clock.offsetMs} ms from ${state.clock.source || 'venue clocks'})` : 'Local clock (no exchange offset reported)');
  for (const c of CLOCKS) if (c.sessions && els['ck-' + c.id]) els['ck-' + c.id].el.title = `${c.city} · ${c.venue} regular session ${c.sessions.map((s) => s.join('-')).join(', ')} local, Mon-Fri (holidays not applied)`;
  setCell('utc', { v: fmtTime(now), s: ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'][new Date(now).getUTCDay()], fresh: 'live', subCls: 'mut', tip: state.clock?.offsetMs != null ? `Exchange-corrected (offset ${state.clock.offsetMs} ms)` : 'Local clock; exchange offset not reported' });
  renderBoard(); renderStats(); renderRisk();
}

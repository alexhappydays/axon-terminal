// Loading screen: AXIOM's data-strings welcome over an infrastructure-initialisation console.
// Every log line, lamp and count on this screen is driven by real events:
//   'boot'      { step, status: 'pending'|'ok'|'warn'|'fail', detail, t? }  from the engine
//   'bootlocal' same shape, from the renderer itself (snapshot load, view modules, charts)
// Nothing here is timed or decorative status. The screen exits when every reported system has
// resolved (or on any key/click); failures hold it with a visible countdown.
import { bus, state, wireEngine, fmtTime } from './ui/core.js';
import { runWelcome } from './viz.js';

// Human labels for known step ids; unknown steps are shown by their id.
export const STEP_LABELS = {
  'engine-process': 'Engine process',
  'market-data': 'Market data infrastructure',
  'ws-hyperliquid': 'Hyperliquid WebSocket',
  'ws-coinbase': 'Coinbase Exchange feed',
  'ws-kraken': 'Kraken v2 feed',
  'ws-binanceus': 'Binance.US feed',
  global: 'Global market statistics',
  history: 'Historical data cache',
  clock: 'Exchange clock sync',
  store: 'Persistence and journal',
  risk: 'Risk engine',
  execution: 'Execution engine (paper)',
  agents: 'Agent registry',
  llm: 'LLM gateway',
  news: 'News intelligence feeds',
  sentiment: 'Market sentiment index',
  onchain: 'On-chain monitors',
  research: 'Research scheduler',
  memory: 'Memory index',
  'ui-snapshot': 'Terminal state snapshot',
  'ui-views': 'Workspace modules',
  'ui-charts': 'Charting engine',
};
const MARKERS = new Set(['ready', 'done']);
const TAG = { pending: '[ .. ]', ok: '[ OK ]', warn: '[WARN]', fail: '[FAIL]' };

// Fold one boot event into the step map. Pure; tested.
export function applyBoot(steps, ev, now = Date.now()) {
  if (!ev || typeof ev.step !== 'string' || !TAG[ev.status]) return false;
  if (MARKERS.has(ev.step)) return false;
  const prev = steps.get(ev.step);
  const t = Number.isFinite(ev.t) ? ev.t : now;
  if (prev && t < prev.t) return false; // replayed snapshot history older than what we already have
  if (prev && prev.status === ev.status && prev.detail === String(ev.detail ?? '').slice(0, 160)) return false; // duplicate
  steps.set(ev.step, {
    step: ev.step, label: String(ev.label || STEP_LABELS[ev.step] || ev.step), status: ev.status,
    detail: ev.detail == null ? '' : String(ev.detail).slice(0, 160), local: !!ev.local,
    since: prev ? prev.since : t, t, ms: prev && ev.status !== 'pending' ? t - prev.since : null,
  });
  return true;
}
// Counts and readiness. ready = at least one engine step seen and none pending.
export function summarize(steps) {
  const all = [...steps.values()];
  const c = { total: all.length, ok: 0, warn: 0, fail: 0, pending: 0, engine: 0 };
  for (const s of all) { c[s.status]++; if (!s.local) c.engine++; }
  c.ready = c.engine > 0 && c.pending === 0;
  return c;
}

// ------------------------------------------------------------------ screen
const HAS_DOM = typeof document !== 'undefined';
const root = HAS_DOM ? document.getElementById('boot') : null;
const params = new URLSearchParams(HAS_DOM ? location.search : '');
const steps = new Map();
const t0 = Date.now();
let welcome = null, exited = false, appReady = false, engineDone = false, holdUntil = 0, sawTelemetry = false, lines = 0;
let tick = 0;

const $ = (id) => document.getElementById(id);

function logLine(ev, label, status, detail) {
  const box = $('bLines');
  if (!box) return;
  const t = Number.isFinite(ev?.t) ? ev.t : Date.now();
  const ms = String(new Date(t).getUTCMilliseconds()).padStart(3, '0');
  const row = document.createElement('div');
  row.className = `bl s-${status}`;
  const time = document.createElement('span'); time.className = 'bl-t'; time.textContent = `${fmtTime(t)}.${ms}`;
  const tag = document.createElement('span'); tag.className = 'bl-tag'; tag.textContent = TAG[status] || '[ ?? ]';
  const lab = document.createElement('span'); lab.className = 'bl-l'; lab.textContent = `${ev?.local ? 'UI  ' : ''}${label}`;
  const det = document.createElement('span'); det.className = 'bl-d'; det.textContent = detail || '';
  row.append(time, tag, lab, det);
  box.appendChild(row);
  while (box.children.length > 60) box.firstChild.remove();
  box.scrollTop = box.scrollHeight;
  lines++;
  $('bLogCount').textContent = `${lines} EVT`;
}

function renderMatrix() {
  const m = $('bMatrix');
  if (!m) return;
  const all = [...steps.values()];
  m.replaceChildren(...all.map((s) => {
    const row = document.createElement('div');
    row.className = `bm s-${s.status}`;
    row.title = `${s.label}: ${s.status}${s.detail ? ` — ${s.detail}` : ''}`;
    const lamp = document.createElement('i');
    const lab = document.createElement('span'); lab.className = 'bm-l'; lab.textContent = s.label;
    const st = document.createElement('span'); st.className = 'bm-s'; st.textContent = s.status === 'pending' ? 'PENDING' : s.status.toUpperCase();
    const ms = document.createElement('span'); ms.className = 'bm-ms'; ms.textContent = s.ms != null ? `${s.ms < 10000 ? s.ms : (s.ms / 1000).toFixed(1) + 's'}${s.ms < 10000 ? 'ms' : ''}` : '';
    row.append(lamp, lab, st, ms);
    return row;
  }));
  const c = summarize(steps);
  const done = c.ok + c.warn + c.fail;
  $('bSummary').textContent = c.total ? `${done}/${c.total} REPORTED${c.warn ? ` · ${c.warn} WARN` : ''}${c.fail ? ` · ${c.fail} FAIL` : ''}` : 'AWAITING TELEMETRY';
  const bar = $('bBar');
  bar.style.width = c.total ? `${(done / c.total) * 100}%` : '0%';
  bar.className = c.fail ? 'fail' : c.warn ? 'warn' : '';
  const sub = $('wsub');
  if (sub) {
    sub.textContent = !c.total ? 'AXIOM TERMINAL · AWAITING ENGINE TELEMETRY'
      : c.pending ? `AXIOM TERMINAL · INITIALISING ${done}/${c.total}`
        : c.fail ? `AXIOM TERMINAL · DEGRADED · ${c.fail} FAILED` : `AXIOM TERMINAL · ${done}/${c.total} SYSTEMS REPORTED`;
    sub.classList.add('in');
  }
}

function onBoot(ev, local) {
  if (exited || !ev) return;
  if (Array.isArray(ev)) { ev.forEach((e) => onBoot(e, local)); return; }
  const e = local ? { ...ev, local: true } : ev;
  if (!local) sawTelemetry = true;
  if (MARKERS.has(e.step)) {
    if (e.status === 'ok' || e.status === 'warn') engineDone = true;
    logLine(e, 'Engine initialisation complete', e.status, e.detail || '');
    evaluate();
    return;
  }
  if (!applyBoot(steps, e)) return;
  const s = steps.get(e.step);
  logLine(e, s.label, s.status, s.detail);
  renderMatrix();
  evaluate();
}

// Decide whether to leave, hold with a countdown, or keep waiting.
function evaluate() {
  if (exited) return;
  const c = summarize(steps);
  const hint = $('bHint');
  const elapsed = Date.now() - t0;
  const minShow = 3200; // long enough for the greeting to finish typing
  const ready = appReady && (c.ready || engineDone);
  if (ready && !c.fail) {
    hint.textContent = 'All reported systems resolved · entering';
    if (elapsed >= minShow) exit(); else setTimeout(evaluate, minShow - elapsed);
    return;
  }
  if (ready && c.fail) {
    if (!holdUntil) holdUntil = Date.now() + 12000;
    const left = Math.max(0, Math.ceil((holdUntil - Date.now()) / 1000));
    hint.textContent = `${c.fail} system${c.fail > 1 ? 's' : ''} failed · entering in degraded mode in ${left}s · press any key to enter now`;
    if (left <= 0) exit();
    return;
  }
  if (appReady && !sawTelemetry && elapsed > 8000) {
    if (!holdUntil) { holdUntil = Date.now() + 4000; logLine({ local: true }, 'No boot telemetry received from the engine', 'warn', 'entering without engine status'); }
    if (Date.now() >= holdUntil) exit();
    hint.textContent = 'No engine boot telemetry · press any key to enter';
    return;
  }
  // The engine bounds each step with its own timeout (8 s); this is only a last-resort guard so
  // a step that never reports cannot keep the operator out of the terminal.
  if (appReady && elapsed > 30000) {
    logLine({ local: true }, `Entering with ${c.pending} system${c.pending === 1 ? '' : 's'} still pending`, 'warn', 'they keep initialising in the background');
    exit();
    return;
  }
  hint.textContent = c.pending ? `Waiting for ${c.pending} system${c.pending > 1 ? 's' : ''} · press any key or click to enter now` : 'Preparing workspace · press any key or click to enter now';
}

function exit() {
  if (exited) return;
  exited = true;
  clearInterval(tick);
  window.removeEventListener('keydown', onKey, true);
  const app = document.getElementById('app');
  const reveal = () => { app?.classList.remove('hidden'); requestAnimationFrame(() => app?.classList.add('in')); bus.emit('boot:exit', summarize(steps)); };
  if (welcome) welcome.exit(reveal); else { root?.remove(); reveal(); }
}
function onKey(e) {
  if (e.key === 'F12' || e.key === 'Shift' || e.key === 'Control' || e.key === 'Alt') return;
  e.preventDefault(); e.stopPropagation();
  exit();
}

function start() {
  wireEngine(); // idempotent; makes sure early engine events are captured
  bus.on('boot', (ev) => onBoot(ev, false));
  bus.on('bootlocal', (ev) => onBoot(ev, true));
  bus.on('snapshot', (snap) => {
    welcome?.greet(snap?.settings?.name || '');
    // Boot history in the snapshot: an event list, or the hub's { [step]: lastEvent } map.
    const hist = Array.isArray(snap?.boot) ? snap.boot : snap?.boot && typeof snap.boot === 'object' ? Object.values(snap.boot) : [];
    if (hist.length) onBoot([...hist].filter((e) => e && typeof e === 'object').sort((a, b) => (a.t || 0) - (b.t || 0)), false);
    // The loading screen is already gone on the ?skip=1 path (and after exit), so #bEnv may not exist.
    const envEl = $('bEnv');
    if (envEl && snap?.env?.env) envEl.textContent = `ENV ${String(snap.env.env).toUpperCase()}`;
  });
  bus.on('snapshot:error', () => welcome?.greet(''));
  bus.on('app:ready', () => { appReady = true; evaluate(); });

  if (!root) return;
  if (params.get('skip') === '1') { exited = true; root.remove(); document.getElementById('app')?.classList.remove('hidden'); document.getElementById('app')?.classList.add('in'); return; }
  welcome = runWelcome(root);
  root.addEventListener('click', () => exit());
  window.addEventListener('keydown', onKey, true);
  const clock = () => { const c = $('bClock'); if (c) c.textContent = `${fmtTime(Date.now() + (Number(state.clock?.offsetMs) || 0))} UTC`; };
  clock();
  tick = setInterval(() => { clock(); evaluate(); }, 1000);
  renderMatrix();
  evaluate();
}

if (HAS_DOM) start();

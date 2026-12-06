// AI COMMAND CENTER (F4): one card per agent (A01–A09), a detail pane with controls, the
// proposals queue, the research job queue and the NeuralCore string visual.
// Honesty rules: everything here comes from AgentRegistry views ('agents'), proposals, research
// jobs and log events. The NeuralCore pulses only when one of those events shows real work
// (a run started/completed, a new signal, or an engine 'pulse'); its ambient animation is disabled.
import { h, mountKids, setText, fmtNum, fmtPct, fmtUsd, fmtAge, fmtTime, fmtDateTime, bus, state, invoke, select, uiGet, uiSet, registerView, toast, perFrame } from '../ui/core.js';
import { NeuralCore } from '../viz.js';

// =====================================================================================
// Pure helpers (exported for tests)
// =====================================================================================
export const taskName = (t) => (t == null ? null : typeof t === 'string' ? t : t.name || null);
export const taskStart = (t) => (t && typeof t === 'object' ? t.startedAt || t.t || null : null);
export const errMsg = (e) => (e == null ? '' : typeof e === 'string' ? e : e.msg || e.message || e.error || JSON.stringify(e));
export const errorList = (a) => (Array.isArray(a?.errors) ? a.errors : Array.isArray(a?.errorHistory) ? a.errorHistory : []);
// Total failed runs: the registry's list() trims errors to the newest few and reports the count separately.
export const errorCount = (a) => (Number.isFinite(a?.errorCount) ? a.errorCount : errorList(a).length);

// Flattens a proposal's out-of-sample block ({ sims: { returnPct, trades }, accuracy, ... }) into
// readable "key value" pairs, two levels deep. Only numbers, strings and booleans are shown.
export function oosPairs(o, prefix = '', depth = 0) {
  if (!o || typeof o !== 'object') return [];
  const out = [];
  for (const [k, v] of Object.entries(o)) {
    const name = prefix ? `${prefix}.${k}` : k;
    if (v == null) continue;
    if (typeof v === 'object' && !Array.isArray(v)) { if (depth < 1) out.push(...oosPairs(v, name, depth + 1)); continue; }
    if (typeof v === 'number') out.push([name, Math.abs(v) >= 1e11 ? new Date(v).toISOString().slice(0, 10) : fmtNum(v, Math.abs(v) < 10 ? 3 : 1)]);
    else if (typeof v === 'string' || typeof v === 'boolean') out.push([name, String(v)]);
  }
  return out.slice(0, 12);
}

// Research state from the engine: { queue: [job], status: { running, paused, next: [{ kind, dueAt }], ... } }
// (older builds pushed a bare array of jobs).
export function researchState(r) {
  if (!r) return null;
  if (Array.isArray(r)) return { jobs: r, status: {} };
  return { jobs: r.queue || r.jobs || [], status: r.status || { paused: r.paused, next: r.next } };
}

// Compares two agent lists and returns the real events between them, used to drive the NeuralCore.
// [{ type: 'start'|'done'|'fail'|'signal', key, asset?, dir? }]
export function agentEvents(prev, next) {
  const out = [];
  const before = new Map((prev || []).map((a) => [a.key, a]));
  for (const a of next || []) {
    const p = before.get(a.key);
    if (!p) continue;                                  // first sight is not activity
    if (a.status === 'running' && p.status !== 'running') out.push({ type: 'start', key: a.key });
    const lt = a.lastTask, pt = p.lastTask;
    if (lt && lt.t && (!pt || lt.t !== pt.t)) out.push({ type: lt.ok === false ? 'fail' : 'done', key: a.key });
    const seen = new Set((p.signals || []).map((s) => s.id || `${s.t}:${s.asset}:${s.dir}`));
    for (const s of a.signals || []) {
      const id = s.id || `${s.t}:${s.asset}:${s.dir}`;
      if (!seen.has(id)) out.push({ type: 'signal', key: a.key, asset: s.asset, dir: s.dir });
    }
  }
  return out;
}

// LLM spend as the registry counted it since the engine started (AG-05). The registry books every
// call the gateway sent, including calls that failed after they were billed; the persisted daily
// and all-time totals live in Settings. Both texts say "this session" so the two screens agree.
export function llmCostText(cost) {
  const c = cost || {};
  return `${fmtUsd(c.usd || 0, 2)} / ${c.calls || 0} calls${c.failed ? ` (${c.failed} failed)` : ''}`;
}
export function llmSessionText(list) {
  let usd = 0, calls = 0, failed = 0, failedUsd = 0;
  for (const a of list || []) { const c = a.cost || {}; usd += c.usd || 0; calls += c.calls || 0; failed += c.failed || 0; failedUsd += c.failedUsd || 0; }
  return `LLM this session ${fmtUsd(usd, 2)} across ${calls} calls${failed ? ` (${failed} failed, ${fmtUsd(failedUsd, 2)} billed)` : ''}`;
}

// Validates the controls before anything is sent to the engine.
export function parseFreqMinutes(text, minMs = 0) {
  const m = Number(String(text).trim());
  if (!Number.isFinite(m) || m <= 0) return { ok: false, error: 'enter a positive number of minutes' };
  const ms = Math.round(m * 60000);
  if (minMs && ms < minMs) return { ok: false, error: `minimum for this agent is ${minMs / 60000} min` };
  if (ms > 7 * 86400e3) return { ok: false, error: 'maximum is 7 days' };
  return { ok: true, ms };
}
// 'all' (or empty) means unrestricted; otherwise a deduped list of ids exactly as typed (HL names are case-sensitive, e.g. kPEPE).
export function parseList(text) {
  const s = String(text || '').trim();
  if (!s || /^all$/i.test(s)) return 'all';
  return [...new Set(s.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean))].slice(0, 200);
}


// AG-08: an agent's confidence is its own 0..1 score (a heuristic for A01, A04 and A05), not the
// probability that price moves that way. It is shown as a score, never as a bare percentage.
export const SCORE_TITLE = "Score: the agent's own 0-1 confidence heuristic, not a probability that price moves this way. Select the agent to see the evidence behind it.";
export function signalScoreText(s) {
  const c = Number(s && s.confidence);
  return `score ${Number.isFinite(c) ? Math.max(0, Math.min(1, c)).toFixed(2) : '—'}`;
}

// AG-03: what the saved permissions do, and what they have stopped since the engine started.
export const PERMISSION_NOTE = 'Enforced by the engine: a signal for another asset is not published, and an order attributed to this agent for another asset or strategy (paper book) is refused. Closing and cancelling are never blocked.';
export function permissionsText(a) {
  const list = (p) => (p == null || p === 'all' ? 'all' : Array.isArray(p) ? p.join(', ') || 'none' : String(p));
  const p = (a && a.permissions) || {}, b = (a && a.blocked) || {};
  const restricted = (p.assets != null && p.assets !== 'all') || (p.strategies != null && p.strategies !== 'all');
  const n = (b.signals || 0) + (b.intents || 0);
  const stopped = n ? ` · stopped this session: ${b.signals || 0} signal(s), ${b.intents || 0} order(s)${b.last && b.last.reason ? ` · last: ${String(b.last.reason).slice(0, 200)}` : ''}` : restricted ? ' · nothing stopped this session' : '';
  return `assets: ${list(p.assets)} · strategies: ${list(p.strategies)} · ${restricted ? 'enforced' : 'unrestricted'}${stopped}`;
}

// RV-1: what a decision did. Some proposal kinds are recorded only: approving them changes nothing
// on the lead desk in this build, and the screen has to say so (engine.applyProposal's own note).
export const RECORD_ONLY_ACTIONS = { 'adopt-genome': 'Approving records your decision only: this build does not change the lead desk\'s parameters automatically.', 'review-signal-weight': 'Approving records your decision only: signal weights are not changed automatically.' };
export const recordOnlyNote = (p) => (p && p.action && Object.prototype.hasOwnProperty.call(RECORD_ONLY_ACTIONS, p.action.type) ? RECORD_ONLY_ACTIONS[p.action.type] : null);
export function proposalOutcome(p) {
  if (!p || p.status !== 'approved') return null;
  const ap = p.applied;
  if (!ap || typeof ap !== 'object') return { cls: 'dim', text: 'The engine did not report what this approval changed.' };
  const note = String(ap.note || '').slice(0, 400);
  return ap.applied === true ? { cls: 'up', text: `Applied: ${note || 'change in force'}` } : { cls: 'warn', text: `Recorded only, nothing changed: ${note || 'no automatic effect in this build'}` };
}
export function decisionToast(reply, approve) {
  if (!approve) return { text: 'Proposal rejected: nothing changes.', level: 'info', ms: 3000 };
  const o = proposalOutcome({ status: 'approved', applied: reply && reply.applied });
  return { text: `Proposal approved. ${o.text}`, level: o.cls === 'up' ? 'info' : 'warn', ms: o.cls === 'up' ? 6000 : 12000 };
}

// AG-04: 'Ask the desk'. The conversation sent back to A09 (the last eight answered turns) and the
// line under each answer: who answered, with which model, what it cost and how old its data is.
export function askHistory(items) {
  return (items || []).filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text && !m.failed).slice(-8).map((m) => ({ role: m.role, text: m.text.slice(0, 2000) }));
}
export function askAnswerMeta(r) {
  if (!r || r.ok === false) return `A09 did not answer: ${String((r && r.reason) || 'no reason given').slice(0, 300)}`;
  return ['A09 Orchestrator', r.model ? String(r.model).slice(0, 60) : 'model not reported', Number.isFinite(r.usd) ? `cost ${fmtUsd(r.usd, r.usd < 0.1 ? 3 : 2)}` : 'cost not reported',
    r.digestAt ? `from the desk digest of ${fmtTime(r.digestAt)} UTC` : 'digest time not reported', 'AI inference, not advice; it cannot place orders'].join(' · ');
}

// =====================================================================================
// View
// =====================================================================================
const V = { root: null, visible: false, dirty: new Set(), sel: null, prevAgents: null, logs: new Map(), core: null, armed: new Map(), manual: new Map(), els: {}, timer: null, ask: { items: [], busy: false } };

function panel(title, { cls = '', tools = null } = {}) {
  const meta = h('span.vp-meta'), body = h('div.vp-b');
  const el = h(`section.vp${cls ? '.' + cls : ''}`, h('header.vp-h', h('span.vp-t', title), meta, tools ? h('span.vp-tools', tools) : null), body);
  return { el, body, meta };
}
const td = (text, c = '') => h(`td${c ? '.' + c.split(' ').filter(Boolean).join('.') : ''}`, text);
const STATUS_BADGE = { running: 'run', idle: 'idle', paused: 'warn', error: 'bad', disabled: 'idle' };
const statusBadge = (s) => h(`span.vbadge.${STATUS_BADGE[s] || 'idle'}`, String(s || 'unknown').toUpperCase());
const confBar = (c) => h('span.conf', { title: SCORE_TITLE }, h('i', { style: { width: `${Math.round(Math.max(0, Math.min(1, c || 0)) * 100)}%` } }));
const dirCls = (d) => (d === 'long' ? 'up' : d === 'short' ? 'dn' : 'mut');
const agents = () => (Array.isArray(state.agents) ? state.agents : []);
const fmtMs = (ms) => (ms == null ? '—' : ms < 1000 ? `${Math.round(ms)}ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : `${(ms / 60000).toFixed(1)}m`);
const fmtEvery = (ms) => (!ms ? '—' : ms < 60000 ? `${Math.round(ms / 1000)}s` : ms < 3600e3 ? `${Math.round(ms / 60000)}m` : `${(ms / 3600e3).toFixed(ms % 3600e3 ? 1 : 0)}h`);

// Two-click confirmation for consequential buttons: first click arms for 4 s, second click acts.
function armed(btn, id, label, action) {
  btn.addEventListener('click', async () => {
    const t = V.armed.get(id);
    if (t && Date.now() - t < 4000) {
      V.armed.delete(id); btn.classList.remove('armed'); btn.disabled = true;
      try { await action(); } finally { btn.disabled = false; btn.textContent = label; }
      return;
    }
    V.armed.set(id, Date.now()); btn.classList.add('armed'); btn.textContent = `Confirm ${label.toLowerCase()}`;
    setTimeout(() => { if (V.armed.get(id) && Date.now() - V.armed.get(id) >= 3900) { V.armed.delete(id); btn.classList.remove('armed'); btn.textContent = label; } }, 4000);
  });
  return btn;
}

function mount(root) {
  V.root = root;
  const wrap = h('div.vw.ag');  // own wrapper: never overrides the shell's show/hide of the section
  root.appendChild(wrap);
  const note = h('span.vw-note');
  const body = h('div.vw-body');
  mountKids(wrap, h('div.vw-bar', h('span.vw-code', 'AGNT'), h('span.vw-title', 'AI command center'), note), body);
  const pane = h('div.vw-pane.on.ag-grid');
  body.appendChild(pane);

  const cards = panel('Agents', { cls: 'ag-cards' });
  const cardList = h('div.ag-cardlist');
  cards.body.appendChild(cardList);
  // Selection on the press: cards redraw every second and a click whose press and release land on
  // different (redrawn) nodes is dropped by Chromium.
  cardList.addEventListener('mousedown', (e) => { if (e.button !== 0) return; const c = e.target.closest('[data-key]'); if (c) setSel(c.dataset.key); });
  // Clicks without a pointer press (assistive technology, element.click()) still select.
  cardList.addEventListener('click', (e) => { if (e.detail !== 0) return; const c = e.target.closest('[data-key]'); if (c) setSel(c.dataset.key); });
  cardList.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const c = e.target.closest('[data-key]'); if (c) setSel(c.dataset.key); } });

  const detail = panel('Agent detail', { cls: 'ag-detail' });
  const D = buildDetail();
  detail.body.append(D.empty, D.wrap);

  const lower = h('div.ag-lower');
  const corep = panel('Neural core');
  corep.body.classList.add('ag-core');
  const cv = h('canvas');
  const coreNote = corep.meta;           // the legend lives in the panel header, never over the strings
  corep.body.append(cv);
  const prop = panel('Proposals · need your approval', { cls: 'ag-prop' });
  const res = panel('Research queue', { cls: 'ag-res' });
  corep.el.classList.add('ag-corep');
  const ask = buildAsk();
  lower.append(corep.el, prop.el, res.el, ask.el);
  pane.append(cards.el, detail.el, lower);
  V.els = { note, cards, cardList, detail, D, corep, cv, coreNote, prop, res, ask };

  // NeuralCore: pulses only through pulse(), called below for real registry events. (The baseline
  // build had an ambient random-pulse hook; it is neutralised in case an older viz.js is loaded.)
  V.core = new NeuralCore(cv, (asset) => select(asset));
  if (typeof V.core.ambient === 'function') V.core.ambient = () => {};

  V.prevAgents = agents().map(cloneLite);
  bus.on('agents', (list) => {
    const evs = agentEvents(V.prevAgents, list);
    V.prevAgents = (list || []).map(cloneLite);
    // The core's sources are brought up to date first, so a first run has its strings to pulse on.
    if (V.visible && evs.length) { try { syncCore(); } catch (e) { console.error('[agents]', e); } }
    for (const e of evs) {
      pulseFor(e);
      if ((e.type === 'done' || e.type === 'fail') && V.manual.has(e.key)) {
        V.manual.delete(e.key);
        const a = (list || []).find((x) => x.key === e.key);
        if (a) { const m = manualRunToast(a, e); toast(m.text, m.level, m.ms); }
      }
    }
    mark('cards', 'detail', 'core');
  });
  bus.on('pulse', (p) => { if (p && V.core) V.core.pulse(p.from, p.to, p.n || 6, p.tone || ''); });
  bus.on('proposals', () => mark('prop'));
  bus.on('research', () => mark('res'));
  bus.on('settings', () => mark('ask'));
  bus.on('log', (d) => { for (const l of Array.isArray(d) ? d : [d]) if (l && l.t) addLog(l); mark('detail'); });
  for (const l of state.logList || state.logs || []) addLog(l);
  uiGet('view:agents:sel', null).then((k) => { if (k && !V.sel) setSel(k); });
}
// ------------------------------------------------------------------ ask the desk (AG-04)
// A question goes to A09 over the 'ask' channel with the recent turns; the answer is shown as text
// (never parsed as HTML) with its model, cost and the age of the digest it was answered from.
function buildAsk() {
  const p = panel('Ask the desk · A09', { cls: 'ag-ask' });
  const log = h('div.ag-asklog');
  const input = h('input', { type: 'text', maxlength: 2000, spellcheck: 'true', placeholder: 'Ask about positions, risk, signals or the market…', dataset: { in: 'ask' } });
  const btn = h('button.vbtn.pri', { type: 'button' }, 'Ask');
  const clear = h('button.vbtn', { type: 'button', title: 'Clear this conversation (nothing is stored)' }, 'Clear');
  const send = async () => {
    const q = input.value.trim();
    if (!q || V.ask.busy) return;
    const history = askHistory(V.ask.items);
    V.ask.items.push({ role: 'user', text: q.slice(0, 2000), t: Date.now() });
    V.ask.busy = true; input.value = ''; renderAsk();
    let r;
    try { r = await invoke('ask', { q, history }); }
    catch (e) { r = { ok: false, reason: e.message }; }
    V.ask.busy = false;
    const ok = !!(r && r.ok && typeof r.text === 'string' && r.text);
    V.ask.items.push({ role: 'assistant', text: ok ? r.text : '', failed: !ok, meta: askAnswerMeta(ok ? r : { ok: false, reason: (r && r.reason) || 'empty answer' }), t: Date.now() });
    if (!ok) V.ask.items[V.ask.items.length - 2].failed = true;   // an unanswered question is not sent as history
    if (V.ask.items.length > 40) V.ask.items.splice(0, V.ask.items.length - 40);
    renderAsk();
  };
  btn.addEventListener('click', send);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); send(); } e.stopPropagation(); });
  clear.addEventListener('click', () => { if (!V.ask.busy) { V.ask.items = []; renderAsk(); } });
  p.body.classList.add('ag-askbody');
  p.body.append(log, h('div.ag-ctl.ag-askbar', input, btn, clear));
  return { ...p, log, input, btn, clear };
}
function renderAsk() {
  const A = V.els.ask, S = V.ask;
  if (!A) return;
  const st = state.settings;
  const noKey = st && st.keys && st.keys.anthropic === false;
  const capOff = st && st.llmDailyCapUsd === 0;
  A.btn.disabled = S.busy;
  A.btn.title = S.busy ? 'A09 is answering; one question at a time' : '';
  setText(A.btn, S.busy ? 'Asking…' : 'Ask');
  A.clear.disabled = S.busy || !S.items.length;
  A.clear.title = S.busy ? 'Wait for the answer first' : !S.items.length ? 'Nothing to clear' : 'Clear this conversation (nothing is stored)';
  setText(A.meta, noKey ? 'no Claude key: A09 cannot answer until one is saved in Settings' : capOff ? 'daily LLM cap is $0: LLM calls are off' : `one Claude call per question (role "Ask the desk" in Settings) · ${S.items.filter((m) => m.role === 'assistant' && !m.failed).length} answered`);
  mountKids(A.log, S.items.length ? S.items.map((m) => (m.role === 'user'
    ? h('div.ag-item.ag-q', h('div.meta', h('span.vbadge.idle', 'YOU'), h('span', `${fmtTime(m.t)} UTC`)), h('div', m.text))
    : h('div.ag-item.ag-a', h('div.meta', h(`span.vbadge.${m.failed ? 'warn' : 'inf'}`, m.failed ? 'NO ANSWER' : 'A09 · AI'), h('span', `${fmtTime(m.t)} UTC`)), m.failed ? null : h('div.ag-atext', m.text), h('div.meta', { class: m.failed ? 'warn' : '' }, m.meta))))
    : h('div.vempty', 'Ask A09 a question in plain language. It answers from the same desk digest it trades from (positions, orders, risk state, agent signals, news and memory) and says when the digest does not contain the answer. Each question is one Claude call and counts toward the daily spend cap.'),
    S.busy ? h('div.ag-item.dim', 'A09 is building the digest and answering… (this can take a minute)') : null);
  A.log.scrollTop = A.log.scrollHeight;
}

function cloneLite(a) { return { key: a.key, status: a.status, lastTask: a.lastTask ? { ...a.lastTask } : null, signals: (a.signals || []).map((s) => ({ id: s.id, t: s.t, asset: s.asset, dir: s.dir })) }; }
function addLog(l) {
  const k = l.agent || 'system';
  if (!V.logs.has(k)) V.logs.set(k, []);
  const arr = V.logs.get(k);
  arr.push(l);
  if (arr.length > 200) arr.splice(0, arr.length - 200);
}
function pulseFor(e) {
  const c = V.core;
  if (!c) return;
  if (e.type === 'start') c.pulse(e.key, 'brain', 2);
  else if (e.type === 'done') c.pulse(e.key, 'brain', 6);
  else if (e.type === 'fail') c.pulse(e.key, 'brain', 3, 'short');
  else if (e.type === 'signal' && e.asset) c.pulse('brain', 'coin:' + e.asset, 8, e.dir === 'long' ? 'long' : e.dir === 'short' ? 'short' : '');
}
function setSel(key) { V.sel = key; uiSet('view:agents:sel', key); mark('cards', 'detail'); }
function mark(...k) { k.forEach((x) => V.dirty.add(x)); if (V.visible) schedule(); }
const schedule = perFrame(() => {
  if (!V.visible) return;
  const d = new Set(V.dirty); V.dirty.clear();
  try {
    if (d.has('cards')) renderCards();
    if (d.has('detail')) renderDetail();
    if (d.has('core')) syncCore();
    if (d.has('prop')) renderProposals();
    if (d.has('res')) renderResearch();
    if (d.has('ask')) renderAsk();
  } catch (e) { console.error('[agents]', e); }
});
// show() can be called again while visible (same F-key or topbar button): never stack timers.
function show() {
  V.visible = true; mark('cards', 'detail', 'core', 'prop', 'res', 'ask');
  clearInterval(V.timer);
  let n = 0;
  V.timer = setInterval(() => { mark('cards', 'res'); if (++n % 5 === 0) mark('detail'); }, 1000);
}
function hide() { V.visible = false; clearInterval(V.timer); V.timer = null; }

// ------------------------------------------------------------------ cards
function renderCards() {
  const E = V.els, list = agents(), now = Date.now();
  if (!V.sel && list.length) V.sel = list[0].key;
  if (!list.length) { mountKids(E.cardList, h('div.vempty', { style: { gridColumn: '1 / -1', background: 'var(--v-panel)' } }, 'Waiting for the agent registry. No agent status is shown until the engine reports it.')); setText(E.cards.meta, ''); return; }
  mountKids(E.cardList, list.map((a) => {
    const sig = (a.signals || [])[a.signals.length - 1] || (a.signals || [])[0];
    const lastSig = (a.signals || []).slice().sort((x, y) => (y.t || 0) - (x.t || 0))[0] || sig;
    const nErr = errorCount(a);
    const lt = a.lastTask;
    const tn = taskName(a.task);
    const now0 = tn ? `${tn}${taskStart(a.task) ? ' · ' + fmtAge(taskStart(a.task), now) : ''}` : a.status === 'disabled' ? `disabled: ${a.disabledReason || 'no reason given'}`
      : a.status === 'paused' ? 'paused by you' : a.nextRunAt ? `next run in ${fmtAge(now - Math.max(0, a.nextRunAt - now), now)}` : a.scheduled === false ? 'not scheduled' : 'idle';
    return h(`div.ag-card${a.key === V.sel ? '.sel' : ''}`, { tabindex: 0, dataset: { key: a.key }, title: a.role || '' },
      h('div.top', h('span.id', a.id), h('span.nm', a.name), statusBadge(a.status)),
      h('div.ln', h('span', 'NOW'), h('span', { class: tn ? 'amb' : a.status === 'disabled' ? 'warn' : '' }, now0)),
      h('div.ln', h('span', 'LAST'), h('span', { class: lt ? (lt.ok === false ? 'dn' : '') : 'dim' }, lt ? `${lt.ok === false ? '✕ ' : '✓ '}${lt.name} · ${fmtAge(lt.t, now)} ago · ${fmtMs(lt.ms)}` : 'no completed task yet')),
      h('div.ln', h('span', 'SIGNAL'), lastSig ? h('span', { title: SCORE_TITLE }, h('b', { class: dirCls(lastSig.dir) }, `${lastSig.asset} ${String(lastSig.dir).toUpperCase()}`), ` · ${signalScoreText(lastSig)} · ${fmtAge(lastSig.t, now)} ago`) : h('span.dim', 'none emitted')),
      h('div.ln', h('span', 'STATS'), h('span', `${a.runs || 0} runs · p50 ${fmtMs(a.latency?.p50)} · ${a.llm ? llmCostText(a.cost) : 'no LLM'} · `, h('span', { class: nErr ? 'dn' : 'dim' }, `${nErr} err`))));
  }));
  const running = list.filter((a) => a.status === 'running').length, errs = list.filter((a) => a.status === 'error').length, paused = list.filter((a) => a.status === 'paused').length;
  setText(E.cards.meta, `${list.length} agents · ${running} running · ${paused} paused · ${errs} in error · ${llmSessionText(list)}`);
  const st = state.settings;
  const cap = st && Number.isFinite(st.llmDailyCapUsd) ? (st.llmDailyCapUsd === 0 ? ' · daily LLM cap $0: LLM calls are off' : ` · daily LLM cap ${fmtUsd(st.llmDailyCapUsd, 2)}`) : '';
  setText(E.note, `${list.reduce((s, a) => s + (a.runs || 0), 0)} completed runs since start${cap}`);
}

// ------------------------------------------------------------------ detail
// The control rows (Pause/Resume, Run now, frequency, permissions) are persistent nodes built once:
// re-renders only update their labels and state, so a press is never lost to a redraw and typed
// input is never overwritten. The read-only sections below them are rebuilt only when the selected
// agent's view, its log or the 5 s age bucket changes.
function buildDetail() {
  const D = {};
  D.empty = h('div.vempty', 'Select an agent to see its activity, evidence and controls.');
  D.stats = h('div');
  D.pauseBtn = h('button.vbtn', { type: 'button', onclick: () => { const a = selAgent(); if (a) ctl(a, isPaused(a) ? 'resume' : 'pause'); } }, 'Pause');
  D.runBtn = h('button.vbtn', { type: 'button', onclick: () => { const a = selAgent(); if (a) ctl(a, 'runNow'); } }, 'Run now');
  D.freq = h('input', { type: 'number', step: 'any', dataset: { in: 'freq' } });
  D.freqErr = h('span.st-msg');
  D.setBtn = h('button.vbtn', { type: 'button', onclick: () => {
    const a = selAgent(); if (!a) return;
    const r = parseFreqMinutes(D.freq.value, a.minFreqMs || 0);
    setText(D.freqErr, r.ok ? '' : r.error); D.freqErr.classList.toggle('dn', !r.ok);
    if (r.ok) ctl(a, 'setFreq', r.ms);
  } }, 'Set');
  D.freqBox = h('span.ag-freq', { style: { display: 'contents' } }, h('label', 'Every (min)', D.freq), D.setBtn, D.freqErr);
  D.noSched = h('span.dim.mono', 'event-driven: no schedule to change');
  D.assets = h('input', { type: 'text', placeholder: 'all or BTC, ETH, SOL', dataset: { in: 'assets' } });
  D.strats = h('input', { type: 'text', placeholder: 'all or strategy ids', dataset: { in: 'strats' } });
  D.permErr = h('span.st-msg');
  D.applyBtn = h('button.vbtn', { type: 'button', onclick: () => {
    const a = selAgent(); if (!a) return;
    setText(D.permErr, '');
    ctl(a, 'setPermissions', { assets: parseList(D.assets.value), strategies: parseList(D.strats.value) });
  } }, 'Apply');
  D.dyn = h('div');
  D.wrap = h('div', D.stats, h('div.ag-sec', 'Controls'),
    h('div.ag-ctl', D.pauseBtn, D.runBtn, D.freqBox, D.noSched),
    h('div.ag-ctl', h('label', { title: PERMISSION_NOTE }, 'Assets', D.assets), h('label', { title: `${PERMISSION_NOTE} A strategy is a paper book id, e.g. lead.` }, 'Strategies', D.strats), D.applyBtn, D.permErr),
    h('div.ag-ctl.ag-permnote', h('span.dim', PERMISSION_NOTE)),
    D.dyn);
  D.key = null; D.sig = ''; D.synced = {};
  return D;
}
const selAgent = () => agents().find((x) => x.key === V.sel) || null;
const isPaused = (a) => a.paused === true || a.status === 'paused';
// The engine answers every control; its answer (not an assumption) is what the user is told.
async function ctl(a, action, value) {
  try {
    const r = await invoke('agent:control', { key: a.key, action, value });
    const m = controlToast(a, action, r);
    // A long run answers "started": its real result is announced when the registry reports it.
    if (action === 'runNow' && r && r.started) V.manual.set(a.key, Date.now());
    toast(m.text, m.level, m.ms);
  } catch { /* invoke already surfaced the error as a toast */ }
}
// What the user is told after a control: always the engine's own answer. A run that is still going
// is reported as started (never as completed, never as an error); it is not an IPC failure.
export function controlToast(a, action, r) {
  if (r && r.skipped) return { text: `${a.id} ${action}: not run (${r.reason || 'skipped'})`, level: 'warn', ms: 6000 };
  if (r && r.ok === false) return { text: `${a.id} ${action} failed: ${errMsg(r.error) || 'error'}`, level: 'error', ms: 8000 };
  if (action === 'runNow' && r && r.started) return { text: `${a.id} run started; still in progress. Its result will show on the agent card.`, level: 'info', ms: 4000 };
  return { text: `${a.id} ${action === 'runNow' ? 'run completed' : action + ' applied'}`, level: 'info', ms: 2500 };
}
// The result of a manual run that was still going when the engine answered (see ctl).
export function manualRunToast(a, ev) {
  const lt = a && a.lastTask;
  if (ev.type === 'fail') return { text: `${a.id} run failed: ${(lt && lt.summary) || 'see the error history'}`, level: 'error', ms: 8000 };
  return { text: `${a.id} run completed${lt && lt.ms != null ? ` in ${fmtMs(lt.ms)}` : ''}`, level: 'info', ms: 3000 };
}
// Puts the engine's value into an input unless the user has edited it since the last sync.
function syncInput(D, el, name, value, force) {
  const v = String(value ?? '');
  if (force || (el !== document.activeElement && el.value === (D.synced[name] ?? ''))) el.value = v;
  D.synced[name] = v;
}
function renderDetail() {
  const E = V.els, D = E.D, a = selAgent(), now = Date.now();
  D.empty.style.display = a ? 'none' : '';
  D.wrap.style.display = a ? '' : 'none';
  if (!a) { setText(E.detail.meta, ''); D.key = null; return; }
  const fresh = D.key !== a.key;
  if (fresh) { D.key = a.key; D.sig = ''; D.wrap.dataset.agent = a.key; setText(D.freqErr, ''); setText(D.permErr, ''); }
  setText(E.detail.meta, `${a.id} · ${a.key}`);
  const paused = isPaused(a);

  // ---- persistent controls: update in place
  setText(D.pauseBtn, paused ? 'Resume' : 'Pause');
  D.runBtn.disabled = a.status === 'running' || a.status === 'disabled';
  D.runBtn.title = a.status === 'running' ? 'already running (runs never overlap)' : a.status === 'disabled' ? a.disabledReason || 'disabled' : paused ? 'runs once now even while paused (explicit action)' : '';
  const hasSchedule = !!(a.defaultFreqMs || a.freqMs);
  D.freqBox.style.display = hasSchedule ? 'contents' : 'none';
  D.noSched.style.display = hasSchedule ? 'none' : '';
  D.freq.min = a.minFreqMs ? a.minFreqMs / 60000 : 0.1;
  syncInput(D, D.freq, 'freq', a.freqMs ? +(a.freqMs / 60000).toFixed(2) : '', fresh);
  syncInput(D, D.assets, 'assets', perms(a.permissions?.assets), fresh);
  syncInput(D, D.strats, 'strats', perms(a.permissions?.strategies), fresh);

  // ---- read-only sections: rebuilt only when something they show changed
  const logs = (V.logs.get(a.key) || []).slice(-40).reverse();
  const sig = `${JSON.stringify(a)}|${logs.length}|${logs[0]?.t || 0}|${Math.floor(now / 5000)}`;
  if (sig === D.sig) return;
  D.sig = sig;
  const lt = a.lastTask, errs = errorList(a).slice().sort((x, y) => (y.t || 0) - (x.t || 0)), nErr = errorCount(a);
  const sigs = (a.signals || []).slice().sort((x, y) => (y.t || 0) - (x.t || 0)).slice(0, 25);
  const obs = (a.observations || []).slice().sort((x, y) => (y.t || 0) - (x.t || 0)).slice(0, 25);
  mountKids(D.stats, h('div.vstats',
    h('div.vstat', h('span', a.id), h('b', { style: { fontSize: '13px' } }, a.name), h('small', a.role || '')),
    h('div.vstat', h('span', 'Status'), h('b', statusBadge(a.status)), h('small', { title: a.disabledReason || '' }, taskName(a.task) ? `task: ${taskName(a.task)}` : a.status === 'disabled' ? a.disabledReason || 'disabled' : a.nextRunAt && !paused ? `next run ${fmtTime(a.nextRunAt)} UTC` : a.scheduled === false ? 'not scheduled' : '—')),
    h('div.vstat', h('span', 'Runs / errors'), h('b', `${a.runs || 0} / ${nErr}`), h('small', `${a.okRuns != null ? `${a.okRuns} ok · ` : ''}${a.skipped ? `${a.skipped} skipped · ` : ''}every ${fmtEvery(a.freqMs)}`)),
    h('div.vstat', h('span', 'Latency'), h('b', fmtMs(a.latency?.p50)), h('small', `last ${fmtMs(a.latency?.last)}`)),
    h('div.vstat', h('span', { title: 'Counted by the agent registry since the app started, failed calls included. Daily and all-time totals are in Settings.' }, 'LLM (session)'), h('b', a.llm ? fmtUsd(a.cost?.usd || 0, 3) : '—'), h('small', { class: a.llm && a.cost?.failed ? 'warn' : '' }, a.llm ? `${a.cost?.calls || 0} calls${a.cost?.failed ? ` (${a.cost.failed} failed, ${fmtUsd(a.cost.failedUsd || 0, 3)} billed)` : ''} · ${fmtNum((a.cost?.inTok || 0) / 1000, 1)}k in / ${fmtNum((a.cost?.outTok || 0) / 1000, 1)}k out` : 'deterministic, no LLM'))));
  mountKids(D.dyn,
    h('div.ag-sec', 'Active task'),
    h('div.ag-item', taskName(a.task) ? [h('b.amb', taskName(a.task)), taskStart(a.task) ? h('span.dim', ` · started ${fmtTime(taskStart(a.task))} UTC (${fmtAge(taskStart(a.task), now)})`) : null] : h('span.dim', a.status === 'paused' ? 'Paused. No task will run until resumed.' : 'No task running.')),
    h('div.ag-sec', 'Last completed task'),
    h('div.ag-item', lt ? [h('div', h('b', { class: lt.ok === false ? 'dn' : 'up' }, lt.ok === false ? 'FAILED ' : 'OK '), h('b', lt.name), h('span.dim', ` · ${fmtDateTime(lt.t)} UTC · ${fmtMs(lt.ms)}`)), lt.summary ? h('div', lt.summary) : null] : h('span.dim', 'This agent has not completed a task yet.')),
    h('div.ag-sec', `Signals (${(a.signals || []).length})`),
    sigs.length ? sigs.map((s) => h('div.ag-item',
      h('div.meta', h('b', { class: dirCls(s.dir), style: { fontFamily: 'var(--v-mono)' } }, `${s.asset} ${String(s.dir).toUpperCase()}`), confBar(s.confidence), h('span', { title: SCORE_TITLE }, signalScoreText(s)), s.horizon ? h('span', `horizon ${s.horizon}`) : null, h('span', `${fmtTime(s.t)} UTC`), s.invalidation ? h('span.warn', `invalid if ${typeof s.invalidation === 'object' ? `${s.invalidation.rule || ''} ${s.invalidation.price ?? ''}` : s.invalidation}`) : null),
      s.summary ? h('div', s.summary) : null,
      (s.evidence || []).length ? h('ul', s.evidence.slice(0, 6).map((x) => h('li', String(x)))) : null))
      : h('div.ag-item.dim', 'No signals emitted.'),
    h('div.ag-sec', `Observations (${(a.observations || []).length})`),
    obs.length ? obs.map((o) => h('div.ag-item',
      h('div.meta', o.observed ? h('span.vbadge.obs', 'OBSERVED') : h('span.vbadge.inf', 'INFERRED'), o.asset ? h('b.hi', o.asset) : null, h('span', `${fmtTime(o.t)} UTC`)),
      h('div', o.summary || ''), (o.evidence || []).length ? h('ul', o.evidence.slice(0, 5).map((x) => h('li', String(x)))) : null))
      : h('div.ag-item.dim', 'No observations recorded.'),
    h('div.ag-sec', `Error history (${nErr}${errs.length < nErr ? `, newest ${errs.length} shown` : ''})`),
    errs.length ? errs.slice(0, 30).map((e) => h('div.ag-item', h('span.dim.mono', `${fmtDateTime(e.t)} `), e.task ? h('span.mut.mono', `${e.task} `) : null, h('span.dn', errMsg(e)))) : h('div.ag-item.dim', nErr ? 'Error details not included in this update.' : 'No errors.'),
    h('div.ag-sec', 'Data sources'),
    h('div.ag-item', (a.sources || []).length ? (a.sources || []).join(' · ') : h('span.dim', 'none declared')),
    h('div.ag-sec', 'Permissions'),
    h('div.ag-item.mono', { class: (a.blocked?.signals || 0) + (a.blocked?.intents || 0) ? 'warn' : '' }, permissionsText(a)),
    h('div.ag-sec', `Activity log (this session, ${logs.length})`),
    logs.length ? logs.map((l) => h('div.ag-item', h('span.dim.mono', `${fmtTime(l.t)} `), h('span', { class: l.level === 'warn' || l.level === 'error' ? 'warn' : '' }, l.msg))) : h('div.ag-item.dim', 'No log lines from this agent since the app started.'));
}
const perms = (p) => (p == null || p === 'all' ? 'all' : Array.isArray(p) ? p.join(', ') : String(p));

// ------------------------------------------------------------------ neural core
function syncCore() {
  const c = V.core, list = agents();
  if (!c) return;
  const maxRuns = Math.max(1, ...list.map((a) => a.runs || 0));
  // String density reflects how much work each agent has actually completed (runs), not a constant.
  c.setSources(list.map((a) => ({ id: a.key, label: `${a.id} ${a.name}${a.status === 'paused' ? ' (paused)' : a.status === 'disabled' ? ' (off)' : ''}`, status: a.status, lastOk: a.lastTask ? a.lastTask.ok !== false : undefined, weight: (a.runs || 0) / maxRuns })));
  const recent = [];
  for (const a of list) for (const s of a.signals || []) recent.push(s);
  recent.sort((x, y) => (y.t || 0) - (x.t || 0));
  const targets = [];
  for (const s of recent) {
    if (!s.asset || targets.some((t) => t.id === s.asset)) continue;
    targets.push({ id: s.asset, label: s.asset, score: (s.dir === 'short' ? -1 : s.dir === 'long' ? 1 : 0) * (s.confidence || 0), pos: null });
    if (targets.length >= 8) break;
  }
  const key = targets.map((t) => `${t.id}:${Math.round(t.score * 8)}`).join('|') + '#' + list.map((a) => `${a.key}:${a.status}:${a.runs}`).join('|');
  if (key !== V.coreKey) { V.coreKey = key; c.setTargets(targets); }
  c.selected = state.selected?.asset || '';
  const orch = list.find((a) => a.id === 'A09');
  c.state = orch && orch.status === 'running' ? 'thinking' : 'idle';
  setText(V.els.coreNote, list.length ? `agents (left, strings = completed runs, none before a first run) → assets with recent signals (right) · still when idle, moves only on real runs and signals${targets.length ? '' : ' · no signals yet'}` : 'waiting for the agent registry');
}

// ------------------------------------------------------------------ proposals
function renderProposals() {
  const E = V.els, list = Array.isArray(state.proposals) ? state.proposals : [], now = Date.now();
  const pending = list.filter((p) => p.status === 'pending').sort((a, b) => (b.t || 0) - (a.t || 0));
  const done = list.filter((p) => p.status !== 'pending').sort((a, b) => (b.decidedAt || b.t || 0) - (a.decidedAt || a.t || 0)).slice(0, 20);
  setText(E.prop.meta, `${pending.length} pending · ${done.length} decided`);
  const item = (p, isPending) => h('div.ag-item',
    h('div.meta', h('span.vbadge.env', String(p.kind || 'proposal').toUpperCase()), p.target ? h('span', `target ${p.target}`) : null, h('span', `${fmtDateTime(p.t)} UTC`), p.agent ? h('span', p.agent) : null,
      isPending ? null : h(`span.vbadge.${p.status === 'approved' ? 'ok' : 'bad'}`, `${String(p.status).toUpperCase()}${p.decidedAt ? ' ' + fmtDateTime(p.decidedAt) : ''}`)),
    h('div', p.summary || '(no summary)'),
    isPending && recordOnlyNote(p) ? h('div.warn', recordOnlyNote(p)) : null,
    !isPending && proposalOutcome(p) ? h(`div.${proposalOutcome(p).cls}`, proposalOutcome(p).text) : null,
    (p.evidence || []).length ? h('ul', p.evidence.slice(0, 6).map((x) => h('li', String(x)))) : null,
    p.oos && oosPairs(p.oos).length ? h('div.meta', h('span', 'out-of-sample:'), h('span.mono', oosPairs(p.oos).map(([k, v]) => `${k} ${v}`).join(' · '))) : null,
    isPending ? h('div.ag-ctl', { style: { padding: '3px 0 0' } },
      armed(h('button.vbtn.good', { type: 'button', title: recordOnlyNote(p) || 'Approve: the engine applies this change and reports what it did' }, recordOnlyNote(p) ? 'Acknowledge' : 'Approve'), `ap:${p.id}`, recordOnlyNote(p) ? 'Acknowledge' : 'Approve', () => decide(p.id, true)),
      armed(h('button.vbtn.bad', { type: 'button' }, 'Reject'), `rj:${p.id}`, 'Reject', () => decide(p.id, false))) : null);
  mountKids(E.prop.body, pending.length || done.length ? [...pending.map((p) => item(p, true)), done.length ? h('div.ag-sec', 'Decided') : null, ...done.map((p) => item(p, false))]
    : h('div.vempty', 'No proposals. Strategy Research (A08) files a proposal when an out-of-sample result would change how the lead desk trades; nothing changes without your approval here. After a decision the row states what the engine actually changed: some approvals are recorded only.'));
  void now;
}
async function decide(id, approve) {
  // RV-1: the engine's reply says what the approval changed; that, not a bare "approved", is shown.
  try { const r = await invoke('proposal:decide', { id, approve }); const m = decisionToast(r, approve); toast(m.text, m.level, m.ms); }
  catch { /* toast shown by invoke */ }
}

// ------------------------------------------------------------------ research queue
function renderResearch() {
  const E = V.els, R = researchState(state.research), now = Date.now();
  if (!R) { mountKids(E.res.body, h('div.vempty', 'Waiting for the research scheduler (A08).')); setText(E.res.meta, ''); return; }
  const jobs = R.jobs, r = R.status || {};
  const order = { running: 0, queued: 1, failed: 2, done: 3, skipped: 4 };
  const rows = jobs.slice().sort((a, b) => (order[a.status] ?? 5) - (order[b.status] ?? 5) || (b.t || 0) - (a.t || 0)).slice(0, 60);
  const cls = { running: 'amb', queued: 'mut', done: 'up', failed: 'dn', skipped: 'dim' };
  const summary = (j) => (j.error ? errMsg(j.error) : j.status === 'running' ? (r.running && r.running.id === j.id && r.running.progress) || j.progress || 'running' : j.result == null ? '' : typeof j.result === 'string' ? j.result : j.result.summary || JSON.stringify(j.result).slice(0, 120));
  mountKids(E.res.body, rows.length ? h('table.vt', h('thead', h('tr', h('th', 'Job'), h('th', 'Status'), h('th', 'Queued'), h('th', 'Took'), h('th.l', 'Result'))),
    h('tbody', rows.map((j) => h('tr', { title: summary(j) }, td(j.kind, 'sym'), td(String(j.status).toUpperCase(), cls[j.status] || ''), td(j.t ? fmtAge(j.t, now) : '—', 'dim'),
      td(j.status === 'running' && j.startedAt ? fmtMs(now - j.startedAt) : fmtMs(j.ms), 'num'), td(summary(j), `l ${j.error ? 'dn' : 'mut'}`)))))
    : h('div.vempty', 'No research jobs have run yet in this session.'));
  const next = (r.next || []).filter((n) => Number.isFinite(n.dueAt) && n.dueAt > now).sort((a, b) => a.dueAt - b.dueAt)[0];
  const due = (r.next || []).filter((n) => Number.isFinite(n.dueAt) && n.dueAt <= now && !n.waiting).length;
  setText(E.res.meta, `${r.stopped ? 'STOPPED · ' : r.paused ? 'PAUSED · ' : ''}${due ? `${due} due · ` : ''}${r.running ? `running ${r.running.kind}${r.running.progress ? ': ' + r.running.progress : ''} · ` : ''}${jobs.filter((j) => j.status === 'queued').length} queued · ${jobs.filter((j) => j.status === 'done').length} done${next ? ` · next ${next.kind} ${fmtTime(next.dueAt, false)} UTC` : ''}`);
}

registerView({ id: 'agents', title: 'AI COMMAND CENTER', key: 'F4', mount, show, hide });

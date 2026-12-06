// RESEARCH (F6): backtests (phase dispersion + dataset manifest), model validation (base rate, IC t-stat,
// block-permutation null), evolution (seeded, one-shot holdout, multiple-testing correction), the news
// reaction study, the research job queue and memory search. Every number is what the engine's research
// worker computed (engine/backtest.js, model.js, evolve.js, research-worker.js); anything it did not return
// is shown as missing, never estimated here.
import { h, mountKids, setText, fmtNum, fmtPct, fmtUsd, fmtAge, fmtTime, fmtDate, fmtDateTime, bus, state, invoke, uiGet, uiSet, registerView, perFrame, toast } from '../ui/core.js';
import { buildCme, renderCme } from './cmedata.js';

// =====================================================================================
// Pure helpers (exported for tests)
// =====================================================================================
const finite = (v) => v != null && Number.isFinite(+v);
const sdOf = (a) => { if (a.length < 2) return null; const m = a.reduce((x, y) => x + y, 0) / a.length; return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / (a.length - 1)); };

// One strategy row of a backtest result (engine/backtest.js combinePhases): headline numbers are means
// across every decision-clock phase; spread.returnPct carries sd/min/max. A result without phases is
// flagged legacy so it is never presented as phase-averaged.
// RV-4: an evolution stage (engine/evolve.js strip()) stores the spread flat ({ mean, sd, min, max, n })
// and no per-phase list; both shapes are read, so the phase range is shown on the Evolution tab too.
export function btRow(x) {
  const raw = x?.spread || null;
  const sp = raw?.returnPct || (raw && finite(raw.min) && finite(raw.max) ? raw : null);
  const phases = Array.isArray(x?.phases) ? x.phases.filter((p) => finite(p.returnPct)) : [];
  const rets = phases.map((p) => +p.returnPct);
  const min = sp && finite(sp.min) ? sp.min : rets.length ? Math.min(...rets) : null;
  const max = sp && finite(sp.max) ? sp.max : rets.length ? Math.max(...rets) : null;
  const n = x?.phaseCount ?? sp?.n ?? phases.length;
  return {
    id: x?.profile || x?.id || x?.name, name: x?.name || x?.profile || x?.id || '?',
    returnPct: finite(x?.returnPct) ? +x.returnPct : sp && finite(sp.mean) ? sp.mean : null,
    min, max, sd: sp && finite(sp.sd) ? sp.sd : sdOf(rets), nPhases: n || 0,
    positive: x?.positivePhases ?? (rets.length ? rets.filter((r) => r > 0).length : null),
    legacy: !sp && !phases.length,
    signFlips: min != null && max != null && min < 0 && max > 0,
    trades: x?.trades ?? null, winRate: x?.winRate ?? null, profitFactor: x?.profitFactor ?? null, maxDD: x?.maxDD ?? null, sharpe: x?.sharpe ?? null,
    fees: x?.fees ?? null, funding: x?.funding ?? null, exposurePct: x?.exposurePct ?? null,
    fillRate: x?.orders?.fillRate ?? null, coarseEntries: x?.orders?.coarseMarketEntries ?? null, missingFundingHours: x?.coverage?.missingFundingHours ?? null,
    curve: Array.isArray(x?.curve) ? x.curve : null,
  };
}

// RV-4: "phases profitable" cell. A stage without clock phases (the training fit is scored per
// train segment) shows a dash, not "—/0". Pure; tested.
export const phaseCell = (b) => (b && b.nPhases ? `${b.positive ?? '—'}/${b.nPhases}` : '—');
// RV-6: the holdout window of an evolution result. After an earlier run used the data up, the
// window the engine reports can be empty or end before it starts; that reads "none available",
// never an inverted date range. Pure; tested.
export function holdoutWindowText(hd) {
  if (!hd) return '—';
  const empty = !(Number.isFinite(hd.from) && Number.isFinite(hd.to)) || hd.to <= hd.from;
  if (empty) return `none available${Number.isFinite(hd.nextAt) ? ` until ${fmtDate(hd.nextAt)}` : ''} · the data up to here was already tested`;
  return `${fmtDate(hd.from)} → ${fmtDate(hd.to)} · ${hd.fresh ? 'unseen' : 'already tested'}${hd.used ? ' · used now' : ''}`;
}
// RV-7: one dataset load error (engine/backtest.js: { coin, what, message, status }) as a readable
// line, never as raw JSON. Pure; tested.
export function manifestErrorText(e) {
  if (typeof e === 'string') return e;
  if (!e || typeof e !== 'object') return e == null ? 'failed, no reason recorded' : String(e);
  const msg = String(e.message || e.error || e.reason || 'failed, no reason recorded').slice(0, 200);
  const status = e.status != null && !msg.includes(String(e.status)) ? ` (HTTP ${e.status})` : '';
  return `${[e.coin, e.what].filter(Boolean).join(' ')}${e.coin || e.what ? ': ' : ''}${msg}${status}`.slice(0, 300);
}
// Dataset manifest (engine/backtest.js buildDataset) -> coverage table. Coins with missing hourly bars or
// funding below 99% are listed as gaps; the manifest's own complete flag, warnings and errors are kept.
export function manifestCoverage(man) {
  if (!man) return null;
  const coins = man.coins && typeof man.coins === 'object' && !Array.isArray(man.coins) ? man.coins : {};
  const rows = Object.entries(coins).map(([coin, m]) => ({
    coin, bars: m.bars1h ?? null, expected: m.expected1h ?? null, missing: m.missing1h ?? null,
    fundingPct: m.funding && finite(m.funding.coverage) ? m.funding.coverage * 100 : null, delisted: !!m.delisted, inUniverseH: m.inUniverseHours ?? null,
  })).sort((a, b) => (b.inUniverseH || 0) - (a.inUniverseH || 0));
  const short = rows.filter((r) => r.missing > 0);
  const fundGaps = rows.filter((r) => r.fundingPct != null && r.fundingPct < 99);
  return { rows, short, fundGaps, complete: man.complete === true, warnings: man.warnings || [], errors: man.errors || [], cov: man.coverage || {}, range: man.range || {}, universe: man.universe || {}, hash: man.hash || null };
}

// Multiple-testing summary for an evolution result (engine/evolve.js).
export function multipleTesting(evo) {
  if (!evo) return null;
  return {
    trialsThisRun: evo.trials ?? null, cumulativeTrials: evo.cumulativeTrials ?? evo.deflated?.trials ?? null, finalTests: evo.finalTests ?? null,
    dsr: evo.deflated?.dsr ?? null, sr0: evo.deflated?.sr0 ?? null, testP: evo.testP ?? null, alpha: evo.alpha ?? null,
    passesDsr: evo.deflated?.dsr != null ? evo.deflated.dsr >= 0.95 : null, passesP: evo.testP != null && evo.alpha != null ? evo.testP < evo.alpha : null,
  };
}

// Research state: { queue: [jobs], status } (older builds: a bare array).
// What pressing "Run evolution" will do to the one-shot holdout (RV-8), from the scheduler's own
// ledger (status.evolutionHoldout). Pure; tested. null when the scheduler has not reported it.
export function evolutionRunNote(status) {
  const hd = status && status.evolutionHoldout;
  if (!hd || typeof hd.fresh !== 'boolean') return null;
  const days = Number.isFinite(hd.minDays) ? hd.minDays : 14;
  if (hd.fresh) {
    return { cls: 'amb', text: `Run evolution tests its champion once on the only unseen holdout window. That uses the window up: no run, yours or the nightly one, can promote anything for about ${days} days afterwards. The scheduler runs this tournament by itself when a window is available.` };
  }
  return { cls: 'amb', text: `No unseen holdout until ${Number.isFinite(hd.nextAt) ? fmtDate(hd.nextAt) : 'a later date'}: the last final test used the data to ${Number.isFinite(hd.consumedTo) ? fmtDate(hd.consumedTo) : 'now'}. A run now is search-only: nothing can be promoted, and its candidates are added to the multiple-testing count that later runs are judged against. The nightly run waits until then.` };
}
// The schedule table's "Waiting for" cell. n: one row of status.next; q: that kind's queued or
// running job, when there is one. The reason is a sentence (the evolution one runs to ~170
// characters) inside a narrow panel, so the cell wraps (td.wrap) instead of widening the table past
// the panel, where the reason could only be read by scrolling sideways. Pure; tested.
export function scheduleWaitCell(n, q) {
  const text = q && typeof q.deferred === 'string' && q.deferred ? q.deferred : (n && typeof n.waiting === 'string' ? n.waiting : '');
  return { text, cls: 'wrap mut' };
}
export function researchJobs(r) { return !r ? [] : Array.isArray(r) ? r : r.queue || r.jobs || []; }
// Newest finished job of one or more kinds that carries a result. In the scheduler's queue() the
// job's `result` is only a compact record ({ summary, file, dataset, seed }); the full result is
// fetched separately (research:result) and cached by job id.
export function latestJob(r, kind) {
  const kinds = Array.isArray(kind) ? kind : [kind];
  return researchJobs(r).filter((j) => kinds.includes(j.kind) && j.status === 'done' && j.result && typeof j.result === 'object')
    .sort((a, b) => (b.finishedAt || 0) - (a.finishedAt || 0))[0] || null;
}
// True when a job result is the full worker output rather than the scheduler's compact record.
export function isFullResult(kind, r) {
  if (!r || typeof r !== 'object') return false;
  if (kind === 'rolling-backtest') return Array.isArray(r.windows);
  if (kind === 'backtest') return Array.isArray(r.results);
  if (kind === 'model-retrain') return !!r.validation;
  if (kind === 'evolution') return Array.isArray(r.checks);
  if (kind === 'news-study') return !!r.horizons;
  return false;
}
// Backtest views: an on-demand result ({ results, ... }) or a rolling-backtest result ({ windows: [...] }).
export function backtestViews(res) {
  if (!res) return [];
  if (Array.isArray(res.windows)) return res.windows.map((w) => ({ label: `${w.windowDays}D`, days: w.days, results: w.results || [], btcHoldPct: w.btcHoldPct, skipped: w.skippedProfiles || [], manifest: res.manifest, params: res.params || {} }));
  if (Array.isArray(res.results)) return [{ label: `${Math.round(res.days || 0)}D`, days: res.days, results: res.results, btcHoldPct: res.btcHoldPct, skipped: res.skippedProfiles || [], manifest: res.manifest, params: res.params || { entry: res.entry, everyH: res.everyH } }];
  return [];
}

// =====================================================================================
// View
// =====================================================================================
const TABS = [['bt', 'Backtest'], ['model', 'Model'], ['evo', 'Evolution'], ['news', 'News study'], ['hist', 'Long history'], ['cme', 'CME data'], ['queue', 'Research queue'], ['mem', 'Memory']];
const KINDS = ['observation', 'decision', 'trade', 'review', 'lesson', 'research', 'news', 'incident', 'anomaly', 'strategy'];
const COLORS = ['#f5a623', '#3b9cff', '#d946ef', '#22d3ee', '#16c784', '#ff8a1f', '#e5e7eb'];
const V = {
  visible: false, tab: 'bt', dirty: new Set(), els: {}, timer: null, progress: '',
  bt: { days: 90, entry: 'limit', busy: false, res: null, resAt: 0, err: null, win: 0 },
  job: { model: false, evo: false, err: { model: null, evo: null }, res: { model: null, evo: null } },
  mem: { q: '', asset: '', kind: '', k: 20, verifiedOnly: false, res: null, err: null, busy: false, at: 0 },
  full: new Map(),   // job id -> { state: 'loading'|'ok'|'error', r, err }
};
const RESULT_TABS = { 'rolling-backtest': 'bt', backtest: 'bt', 'model-retrain': 'model', evolution: 'evo', 'news-study': 'news' };

// Invoke without the shared error toast: a missing result is shown in the panel that needed it.
async function call(channel, arg) {
  if (!window.axon) throw new Error('engine bridge unavailable');
  try { return await window.axon.invoke(channel, arg); }
  catch (e) { throw new Error(String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')); }
}
// Full worker result for a finished scheduler job: from the job itself when it already carries it,
// from a pushed 'researchResult' event, or fetched with research:result { id }. A failed fetch (IPC
// error, result file not written yet) is retried after FULL_RETRY_MS while the error stays on screen;
// after FULL_MAX_TRIES the failure is final for this session.
const FULL_RETRY_MS = 30e3, FULL_MAX_TRIES = 5;
function fullFor(job) {
  if (!job) return null;
  if (isFullResult(job.kind, job.result)) return { state: 'ok', r: job.result };
  let entry = V.full.get(job.id);
  if (entry && (entry.state !== 'error' || entry.tries >= FULL_MAX_TRIES || Date.now() - entry.failedAt < FULL_RETRY_MS)) return entry;
  if (!entry) { entry = { state: 'loading', r: null, err: null, tries: 0, failedAt: 0 }; V.full.set(job.id, entry); }
  entry.tries++;
  entry.fetching = true;
  call('research:result', { id: job.id }).then((r) => {
    if (isFullResult(job.kind, r)) { entry.state = 'ok'; entry.r = r; entry.err = null; }
    else { entry.state = 'error'; entry.failedAt = Date.now(); entry.err = r == null ? 'the result file was not found (results older than the newest 30 per kind are pruned)' : 'the stored result has an unexpected shape'; }
  }).catch((e) => { entry.state = 'error'; entry.failedAt = Date.now(); entry.err = e.message; })
    .finally(() => { entry.fetching = false; mark(RESULT_TABS[job.kind] || 'queue'); });
  return entry;
}
// What a panel shows while a job's full result is loading or could not be read: the scheduler's own summary.
function compactNote(job, full) {
  const sum = job?.result?.summary;
  return [sum ? h('div.rs-verdict', sum) : null,
    full?.state === 'error' ? h('div.verr', `Full result unavailable: ${full.err}. The summary above is the scheduler's record of the job.${full.fetching ? ' Retrying now…' : full.tries < FULL_MAX_TRIES ? ` Retrying in ${Math.max(1, Math.ceil((full.failedAt + FULL_RETRY_MS - Date.now()) / 1000))} s (attempt ${full.tries} of ${FULL_MAX_TRIES}).` : ` Gave up after ${full.tries} attempts.`}`) : h('div.vempty', 'Loading the full result from the research store…')];
}

function panel(title, { cls = '', tools = null } = {}) {
  const meta = h('span.vp-meta'), body = h('div.vp-b');
  const el = h(`section.vp${cls ? '.' + cls : ''}`, h('header.vp-h', h('span.vp-t', title), meta, tools ? h('span.vp-tools', tools) : null), body);
  return { el, body, meta };
}
function seg(options, value, onPick) {
  const btns = options.map(([v, label]) => h('button', { type: 'button', dataset: { v: String(v) }, class: String(v) === String(value) ? 'on' : '', onclick: () => { set(v); onPick(v); } }, label));
  function set(v) { btns.forEach((b) => b.classList.toggle('on', b.dataset.v === String(v))); }
  return { el: h('span.vseg', btns), set };
}
function fit(canvas) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = canvas.clientWidth, hh = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(hh * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(hh * dpr); }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h: hh };
}
const td = (text, c = '') => h(`td${c ? '.' + c.split(' ').filter(Boolean).join('.') : ''}`, text);
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'dn' : '');
const num = (v, d = 2) => (!finite(v) ? '—' : fmtNum(v, d));
const MONO = '10.5px "Cascadia Mono", Consolas, monospace';
const stat = (k, v, sub, c = '') => h('div.vstat', h('span', k), h(`b${c ? '.' + c : ''}`, v), h('small', sub || ''));

function mount(root) {
  const wrap = h('div.vw.rs');  // own wrapper: never overrides the shell's show/hide of the section
  root.appendChild(wrap);
  const tabs = TABS.map(([id, label]) => h('button', { type: 'button', dataset: { v: id }, onclick: () => setTab(id) }, label));
  const note = h('span.vw-note');
  const body = h('div.vw-body');
  mountKids(wrap, h('div.vw-bar', h('span.vw-code', 'RSCH'), h('nav.vw-tabs', tabs), note), body);
  const panes = new Map();
  for (const [id] of TABS) { const p = h(`div.vw-pane.rs-${id}`); panes.set(id, p); body.appendChild(p); }
  V.els = { tabs, note, panes };
  buildBt(); buildModel(); buildEvo(); buildNews(); buildHist(); buildCme(V.els.panes.get('cme'), () => mark('cme')); buildQueue(); buildMem();
  bus.on('btProgress', (m) => { V.progress = typeof m === 'string' ? m : m?.msg || ''; mark('bt', 'model', 'evo'); });
  bus.on('researchResult', (d) => {
    const j = d?.job;
    if (j && j.id && isFullResult(j.kind, d.result)) { V.full.set(j.id, { state: 'ok', r: d.result, err: null }); mark(RESULT_TABS[j.kind] || 'queue'); }
  });
  bus.on('model', () => mark('model'));
  bus.on('evolution', () => mark('evo'));
  bus.on('reactions', () => mark('news'));
  bus.on('research', () => mark('queue', 'bt', 'model', 'evo', 'news'));
  bus.on('agents', () => mark('queue'));
  setTab(V.tab, true);
  uiGet('view:research:tab', 'bt').then((t) => setTab(t, true));
}
function setTab(t, saved = false) {
  if (!TABS.some(([id]) => id === t)) return;
  if (saved && V.picked) return;
  if (!saved) V.picked = true;
  V.tab = t;
  V.els.tabs.forEach((b) => b.classList.toggle('on', b.dataset.v === t));
  V.els.panes.forEach((p, id) => p.classList.toggle('on', id === t));
  if (!saved) uiSet('view:research:tab', t);
  mark(t);
}
function mark(...t) { t.forEach((x) => V.dirty.add(x)); if (V.visible) schedule(); }
const schedule = perFrame(() => {
  if (!V.visible || !V.dirty.has(V.tab)) return;
  V.dirty.delete(V.tab);
  try { ({ bt: renderBt, model: renderModel, evo: renderEvo, news: renderNews, hist: renderHist, cme: renderCme, queue: renderQueue, mem: renderMem })[V.tab](); } catch (e) { console.error('[research]', e); }
  renderNote();
});
// show() can be called again while visible (same F-key or topbar button): never stack timers.
// The tick also re-renders a result tab that is waiting to retry a failed research:result fetch.
function show() {
  V.visible = true; mark(V.tab);
  clearInterval(V.timer);
  V.timer = setInterval(() => { mark('queue'); if ([...V.full.values()].some((e) => e.state === 'error' && e.tries < FULL_MAX_TRIES)) mark(V.tab); }, 2000);
}
function hide() { V.visible = false; clearInterval(V.timer); V.timer = null; }
function renderNote() {
  const st = state.research && !Array.isArray(state.research) ? state.research.status : null;
  setText(V.els.note, st ? `scheduler ${st.stopped ? 'STOPPED' : st.paused ? 'PAUSED' : st.running ? `running ${st.running.kind}` : 'idle'} · ${st.queued ?? 0} queued · ${st.pendingProposals ?? 0} proposals pending` : 'research scheduler status not received');
}

// ------------------------------------------------------------------ BACKTEST
function buildBt() {
  const pane = V.els.panes.get('bt'), B = V.bt;
  const days = seg([[30, '30D'], [90, '90D'], [180, '180D']], B.days, (v) => { B.days = +v; });
  const entry = seg([['limit', 'Limit entries'], ['market', 'Market entries']], B.entry, (v) => { B.entry = v; });
  const run = h('button.vbtn.pri', { type: 'button', onclick: runBacktest }, 'Run backtest');
  const prog = h('span.vp-meta');
  const win = h('span.vseg');
  const winLabel = h('span.mut.mono', 'result window');
  const ctl = h('section.vp.rs-ctl', h('div.pf-envbar', h('span.vp-t', 'Backtest'), h('span.vbadge.env', 'BACKTEST'), h('span.mut.mono', 'window'), days.el, entry.el, run, prog, h('span', { style: { flex: '1' } }), winLabel, win));
  const res = panel('Results · mean and spread across decision-clock phases', { cls: 'rs-res' });
  const curve = panel('Equity curves · mean of phases', { cls: 'rs-curve' });
  const cv = h('canvas.vcv');
  curve.body.classList.add('noscroll');
  curve.body.appendChild(cv);
  const man = panel('Dataset manifest', { cls: 'rs-man' });
  pane.append(ctl, res.el, curve.el, man.el);
  new ResizeObserver(() => mark('bt')).observe(cv);
  V.els.bt = { run, prog, res, curve, cv, man, win, winLabel };
}
async function runBacktest() {
  const B = V.bt;
  if (B.busy) return;
  B.busy = true; B.err = null; V.progress = ''; mark('bt');
  try { B.res = await invoke('backtest', { days: B.days, entry: B.entry }); B.resAt = Date.now(); B.win = 0; }
  catch (e) { B.err = e.message; }
  B.busy = false; mark('bt');
}
function currentBacktest() {
  // The newer of: the run started here, or the scheduler's latest backtest job (rolling or on demand).
  const job = latestJob(state.research, ['rolling-backtest', 'backtest']);
  const mine = V.bt.res ? { res: V.bt.res, at: V.bt.resAt, from: 'run from this screen' } : null;
  let sched = null;
  if (job) {
    const full = fullFor(job);
    sched = { res: full?.state === 'ok' ? full.r : null, job, full, at: job.finishedAt || 0, from: `${job.kind === 'backtest' ? 'on-demand backtest job' : 'scheduled rolling backtest'} ${fmtDateTime(job.finishedAt)} UTC` };
  }
  return mine && (!sched || mine.at >= sched.at) ? mine : sched;
}
function renderBt() {
  const E = V.els.bt, B = V.bt;
  E.run.disabled = B.busy;
  E.run.title = B.busy ? 'A backtest is running in the research worker; wait for it to finish' : '';
  setText(E.run, B.busy ? 'Running…' : 'Run backtest');
  const st = state.research && !Array.isArray(state.research) ? state.research.status || {} : {};
  const schedBt = st.running && /backtest/.test(st.running.kind) ? `${st.running.kind}: ${st.running.progress || 'running'}` : '';
  setText(E.prog, B.busy ? (V.progress || 'running in the research worker…') : B.err ? `failed: ${B.err}` : schedBt);
  E.prog.classList.toggle('dn', !!B.err);
  const L = currentBacktest();
  const views = L && L.res ? backtestViews(L.res) : [];
  mountKids(E.win, views.length > 1 ? views.map((v, i) => h('button', { type: 'button', class: i === B.win ? 'on' : '', onclick: () => { B.win = i; mark('bt'); } }, v.label)) : []);
  E.winLabel.style.display = views.length > 1 ? '' : 'none';
  if (!views.length) {
    mountKids(E.res.body, L && L.job && !L.res ? compactNote(L.job, L.full)
      : h('div.vempty', B.busy ? 'Running…' : 'No backtest results yet. Run one above, or wait for the scheduled rolling backtest (every 2 h, 30/90/200-day windows).'));
    mountKids(E.man.body, h('div.vempty', 'The dataset manifest (coins, bars per coin, funding coverage, content hash) appears with a backtest result.'));
    setText(E.res.meta, L?.from || ''); setText(E.man.meta, ''); setText(E.curve.meta, ''); drawCurves(E.cv, []); return;
  }
  const W = views[Math.min(B.win, views.length - 1)];
  const rows = W.results.map(btRow);
  const anyLegacy = rows.some((x) => x.legacy);
  const trs = rows.map((x, i) => h('tr', { title: x.signFlips ? 'The sign of the return flips across phases: the result depends on when decisions are made.' : '' },
    h('td.sym', h('i', { style: { display: 'inline-block', width: '8px', height: '8px', background: COLORS[i % COLORS.length], marginRight: '6px' } }), x.name),
    td(fmtPct(x.returnPct, 2), `num ${cls(x.returnPct)}`),
    td(x.legacy ? 'single run' : `${fmtPct(x.min, 1)} … ${fmtPct(x.max, 1)}`, `num ${x.signFlips ? 'warn' : 'mut'}`),
    td(num(x.sd, 2), 'num mut'), td(x.legacy ? '1' : `${x.positive ?? '—'}/${x.nPhases}`, 'num dim'),
    td(num(x.trades, 1), 'num'), td(x.winRate == null ? '—' : fmtPct(x.winRate, 0, false), 'num'),
    td(num(x.profitFactor, 2), 'num'), td(x.maxDD == null ? '—' : fmtPct(-Math.abs(x.maxDD), 1), 'num dn'),
    td(num(x.sharpe), 'num'), td(x.fees == null ? '—' : fmtUsd(x.fees, 0), 'num mut'), td(x.funding == null ? '—' : fmtUsd(x.funding, 0), 'num mut'),
    td(x.fillRate == null ? '—' : fmtPct(x.fillRate * 100, 0, false), `num ${x.coarseEntries ? 'warn' : 'mut'}`)));
  if (W.btcHoldPct != null) trs.push(h('tr', td('BTC buy & hold (benchmark)', 'mut'), td(fmtPct(W.btcHoldPct, 2), `num ${cls(W.btcHoldPct)}`), h('td', { colspan: 11 })));
  const P = W.params || {};
  mountKids(E.res.body, h('table.vt', h('thead', h('tr', h('th', 'Strategy'), h('th', 'Mean return'), h('th', 'Phase range'), h('th', 'σ'), h('th', 'Phases > 0'), h('th', 'Trades'), h('th', 'Win'), h('th', 'PF'), h('th', 'Max DD'), h('th', 'Sharpe'), h('th', 'Fees'), h('th', 'Funding'), h('th', 'Fill rate'))), h('tbody', trs)),
    anyLegacy ? h('div.rs-note.warn', 'A row without per-phase runs is one draw from a distribution that depends on the decision-clock phase (audit H7). Treat it as indicative only.')
      : h('div.rs-note', `Each strategy ran on every UTC decision-clock phase (decide every ${P.everyH ?? '—'}h). The mean is the headline; the range and σ show how much the result depends on when decisions are made. Amber range = the sign flips across phases. Fill rate counts limit entries that traded through; amber = some entries had no sub-hour data and were executed as market orders.`),
    W.skipped.length ? h('div.rs-note.warn', `Skipped: ${W.skipped.map((s) => `${s.profile} (${s.reason})`).join('; ')}`) : null);
  setText(E.res.meta, `${L.from} · ${num(W.days, 1)} tradeable days · ${P.entry || '—'} entries · limit timeout ${P.limitTimeoutMin ?? '—'} min · ${P.lev ? P.lev + 'x' : ''}`);
  drawCurves(E.cv, rows.map((x, i) => ({ name: x.name, color: COLORS[i % COLORS.length], pts: (x.curve || []).map((p) => (Array.isArray(p) ? p : [p.t, p.v])) })));
  setText(E.curve.meta, rows.some((x) => x.curve) ? 'mean equity across phases (every phase shares the same hourly marks)' : 'no curves in this result');
  renderManifest(E.man, W.manifest);
}
function renderManifest(P, man) {
  const cov = manifestCoverage(man);
  if (!cov) { mountKids(P.body, h('div.vempty', 'This result carries no dataset manifest (coins, bars per coin, funding coverage, hash). It cannot be reproduced or checked for gaps.')); setText(P.meta, 'missing'); P.meta.classList.add('warn'); return; }
  const pc = (v) => (finite(v) ? fmtPct(v * 100, 1, false) : '—');
  mountKids(P.body,
    h('div.vkv', h('span', 'Data range'), h('span', `${fmtDateTime(cov.range.dataFrom)} → ${fmtDateTime(cov.range.end)} UTC`),
      h('span', 'Trading window'), h('span', `from ${fmtDateTime(cov.range.from)} · ${num(cov.range.tradeableDays, 1)} days${cov.range.pinned ? ' · pinned to a UTC hour' : ''}`),
      h('span', 'Universe'), h('span', { title: cov.universe.bias || '' }, `${cov.universe.mode || '—'} · ${cov.universe.members ?? '—'} coins · ${cov.universe.rebalances ?? '—'} rebalances`),
      h('span', 'Content hash'), h('span.mono', { title: cov.hash || '' }, cov.hash ? String(cov.hash).slice(0, 24) + '…' : '—'),
      h('span', '1h bar coverage'), h('span', { class: cov.cov.bars1h >= 0.99 ? 'up' : 'warn' }, pc(cov.cov.bars1h)),
      h('span', 'Funding coverage'), h('span', { class: cov.cov.funding >= 0.99 ? 'up' : 'warn' }, pc(cov.cov.funding)),
      h('span', 'Intrabar (5m/15m) hours'), h('span', pc(cov.cov.intrabarHours)),
      h('span', 'Complete'), h('span', { class: cov.complete ? 'up' : 'warn' }, cov.complete ? 'yes' : `no · ${cov.short.length} coins short on bars · ${cov.fundGaps.length} funding gaps`)),
    cov.errors.length ? h('div.verr', `Errors: ${cov.errors.map(manifestErrorText).join('; ')}`) : null,
    cov.warnings.length ? h('div.rs-note.warn', h('b', 'Warnings: '), cov.warnings.slice(0, 12).join(' · ')) : null,
    h('table.vt', h('thead', h('tr', h('th', 'Coin'), h('th', '1h bars'), h('th', 'Missing'), h('th', 'Funding'), h('th', 'In universe'))),
      h('tbody', cov.rows.map((x) => h('tr', td([x.coin, x.delisted ? h('span.dim', ' delisted') : null], 'sym'), td(x.bars == null ? '—' : String(x.bars), 'num'),
        td(x.missing == null ? '—' : String(x.missing), `num ${x.missing > 0 ? 'warn' : 'dim'}`), td(x.fundingPct == null ? '—' : fmtPct(x.fundingPct, 1, false), `num ${x.fundingPct != null && x.fundingPct < 99 ? 'warn' : ''}`),
        td(x.inUniverseH == null ? '—' : `${x.inUniverseH}h`, 'num dim'))))));
  setText(P.meta, cov.complete ? 'complete coverage' : 'coverage gaps shown in amber');
  P.meta.classList.toggle('warn', !cov.complete);
}
function drawCurves(canvas, series) {
  const { ctx, w, h: hh } = fit(canvas);
  if (!w || !hh) return;
  ctx.clearRect(0, 0, w, hh);
  ctx.font = MONO; ctx.textBaseline = 'middle';
  const all = series.filter((s) => s.pts && s.pts.length > 1);
  if (!all.length) { ctx.fillStyle = '#5a616d'; ctx.fillText('no curves', 8, 14); return; }
  const padR = 170, padT = 8, padB = 18, pw = w - padR, ph = hh - padT - padB;
  let lo = Infinity, hi = -Infinity, t0 = Infinity, t1 = -Infinity;
  for (const s of all) for (const [t, v] of s.pts) { lo = Math.min(lo, v); hi = Math.max(hi, v); t0 = Math.min(t0, t); t1 = Math.max(t1, t); }
  const start = all[0].pts[0][1];
  const pad = (hi - lo) * 0.08 || 1; lo -= pad; hi += pad;
  const x = (t) => ((t - t0) / (t1 - t0 || 1)) * pw, y = (v) => padT + ((hi - v) / (hi - lo)) * ph;
  // Grid with returns relative to the common starting equity (left axis).
  ctx.textAlign = 'left'; ctx.fillStyle = '#5a616d'; ctx.strokeStyle = '#121418';
  for (let i = 1; i <= 3; i++) { const v = lo + ((hi - lo) * i) / 4, yy = Math.round(y(v)) + 0.5; ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(pw, yy); ctx.stroke(); ctx.fillText(fmtPct((v / start - 1) * 100, 1), 4, yy - 7); }
  ctx.strokeStyle = '#2a2f37'; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(0, y(start)); ctx.lineTo(pw, y(start)); ctx.stroke(); ctx.setLineDash([]);
  const ends = [];
  for (const s of all) {
    ctx.beginPath(); s.pts.forEach(([t, v], i) => (i ? ctx.lineTo(x(t), y(v)) : ctx.moveTo(x(t), y(v))));
    ctx.strokeStyle = s.color; ctx.lineWidth = 1.3; ctx.stroke();
    const l = s.pts[s.pts.length - 1]; ends.push({ s, y: y(l[1]), v: l[1], s0: s.pts[0][1] });
  }
  ends.sort((a, b) => a.y - b.y);
  for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 13) ends[i].y = ends[i - 1].y + 13;
  ctx.textAlign = 'left';
  for (const e of ends) { ctx.fillStyle = e.s.color; ctx.fillText(`${e.s.name} ${fmtPct((e.v / e.s0 - 1) * 100, 1)}`, pw + 8, e.y); }
  ctx.fillStyle = '#5a616d'; ctx.textAlign = 'left'; ctx.fillText(fmtDate(t0), 2, hh - 7); ctx.textAlign = 'right'; ctx.fillText(fmtDate(t1), pw, hh - 7);
}

// ------------------------------------------------------------------ MODEL
function buildModel() {
  const pane = V.els.panes.get('model');
  pane.classList.add('rs-two');
  const btn = h('button.vbtn.pri', { type: 'button', onclick: () => longJob('model', 'model:train') }, 'Retrain and validate');
  const main = panel('Model validation · out of sample only', { tools: [btn] });
  const w = panel('Feature weights');
  pane.append(main.el, w.el);
  V.els.model = { btn, main, w };
}
async function longJob(k, channel) {
  if (V.job[k]) return;
  V.job[k] = true; V.job.err[k] = null; V.progress = ''; mark(k);
  try { const r = await invoke(channel); if (r && typeof r === 'object') V.job.res[k] = { r, at: Date.now() }; } catch (e) { V.job.err[k] = e.message; }
  V.job[k] = false; mark(k);
}
// Latest full model-retrain result: this screen's run or the scheduler's job, whichever is newer.
function modelResult() {
  const j = latestJob(state.research, 'model-retrain');
  const mine = V.job.res.model;
  if (mine && mine.r.validation && (!j || mine.at >= (j.finishedAt || 0))) return { r: mine.r };
  if (!j) return null;
  const full = fullFor(j);
  return { r: full?.state === 'ok' ? full.r : null, job: j, full };
}
function renderModel() {
  const E = V.els.model;
  E.btn.disabled = V.job.model; setText(E.btn, V.job.model ? 'Working…' : 'Retrain and validate');
  E.btn.title = V.job.model ? 'Training is running in the research worker; wait for it to finish' : '';
  const jobLine = V.job.model ? h('div.rs-note.amb', V.progress || 'Training in the research worker…') : V.job.err.model ? h('div.verr', `Training failed: ${V.job.err.model}`) : null;
  const M = modelResult(), R = M?.r || null, rec = R?.model || state.model || null;
  if (!R && !rec) {
    mountKids(E.main.body, jobLine, M?.job ? compactNote(M.job, M.full) : h('div.vempty', 'No model has been trained yet. The research scheduler retrains daily (model-retrain job), or press Retrain.'));
    mountKids(E.w.body); setText(E.main.meta, ''); setText(E.w.meta, ''); return;
  }
  const v = R?.validation, g = R?.gate, sims = R?.sims || {};
  if (!v) {
    mountKids(E.main.body, jobLine, h('div.rs-verdict', `Model trained ${fmtDateTime(rec.trainedAt)} UTC · ${rec.validated ? 'VALIDATED' : 'not validated'}.`),
      M?.job ? compactNote(M.job, M.full) : h('div.vempty', 'The validation details (base rate, IC, permutation null, simulations) are in the model-retrain job result, which has not been received in this session.'));
  } else {
    mountKids(E.main.body, jobLine,
      h('div.vstats',
        stat('Accuracy (unseen)', fmtPct(v.accuracy * 100, 2, false), `${fmtNum(v.samples, 0)} predictions · ${v.timestamps ?? '—'} timestamps`),
        stat('Base rate', fmtPct(v.majorityAccuracy * 100, 2, false), `always the majority class (up ${fmtPct(v.baseRateUp * 100, 1, false)})`),
        stat('Edge vs base rate', `${v.accuracyEdge >= 0 ? '+' : ''}${fmtNum(v.accuracyEdge * 100, 2)} pts`, `top-quintile accuracy ${fmtPct(v.topAccuracy * 100, 1, false)}`, cls(v.accuracyEdge)),
        stat('IC per period', num(v.ic?.mean, 4), v.ic?.t == null ? 't-stat n/a' : `t = ${fmtNum(v.ic.t, 2)} over ${v.ic.periods} periods`, v.ic?.t != null && v.ic.t >= 2 ? 'up' : ''),
        stat('Permutation null', v.null?.p == null ? 'n/a' : `p = ${fmtNum(v.null.p, 3)}`, `${v.null?.permutations ?? 0} perms · null median ${num(v.null?.q50, 4)}`, v.null?.p != null && v.null.p <= 0.05 ? 'up' : ''),
        stat('Status', g?.validated ? 'VALIDATED' : 'BENCHED', g?.validated ? 'may trade its own sandbox paper book' : 'does not trade; the brain does not see it', g?.validated ? 'up' : 'warn')),
      h('div.rs-verdict', R.summary || ''),
      g ? h('table.vt', h('thead', h('tr', h('th', 'Validation gate'), h('th', 'Value'), h('th', 'Needs'), h('th', 'Result'))),
        h('tbody', g.checks.map((c) => h('tr', td(c.name, 'sym'), td(typeof c.value === 'number' ? fmtNum(c.value, 4) : String(c.value ?? '—'), 'num'), td(String(c.limit ?? '—'), 'num mut'), td(c.pass ? 'PASS' : 'FAIL', c.pass ? 'up' : 'dn'))))) : null,
      Object.keys(sims).length ? h('table.vt', h('thead', h('tr', h('th', 'Out-of-sample simulation'), h('th', 'Mean return'), h('th', 'Phase range'), h('th', 'Phases > 0'), h('th', 'Trades'), h('th', 'Max DD'))),
        h('tbody', Object.entries(sims).map(([k, s]) => { const x = btRow({ ...s, name: k }); return h('tr', td(k, 'sym'), td(fmtPct(x.returnPct, 2), `num ${cls(x.returnPct)}`), td(`${fmtPct(x.min, 1)} … ${fmtPct(x.max, 1)}`, `num ${x.signFlips ? 'warn' : 'mut'}`), td(`${x.positive ?? '—'}/${x.nPhases}`, 'num dim'), td(num(x.trades, 1), 'num'), td(x.maxDD == null ? '—' : fmtPct(-Math.abs(x.maxDD), 1), 'num dn')); }))) : null,
      R.btcHoldPct != null ? h('div.rs-note', `BTC buy & hold over the same out-of-sample window: ${fmtPct(R.btcHoldPct, 2)}.`) : null,
      h('div.rs-note', `${v.ic?.method || ''}. Null: ${v.null?.method || ''}, seed ${v.null?.seed ?? R.seed ?? '—'}.`),
      R.manifest ? h('div.rs-note', `Dataset ${String(R.manifest.hash || '').slice(0, 12)}… · ${R.manifest.complete ? 'complete' : 'INCOMPLETE coverage'} · walk-forward ${R.folds?.length ?? '—'} folds from ${fmtDate(R.oosFrom)}`) : null);
  }
  setText(E.main.meta, rec ? `trained ${fmtDateTime(rec.trainedAt)} UTC (${fmtAge(rec.trainedAt)} ago) · seed ${rec.seed ?? R?.seed ?? '—'}` : '');
  const names = rec?.names || [], wts = rec?.w || [];
  const mx = Math.max(1e-9, ...wts.map((x) => Math.abs(x)));
  mountKids(E.w.body, names.length && wts.length ? h('table.vt', h('thead', h('tr', h('th', 'Feature'), h('th.l', 'Weight'), h('th', 'Value'))),
    h('tbody', names.map((n, i) => ({ n, w: wts[i] })).filter((x) => finite(x.w)).sort((a, b) => Math.abs(b.w) - Math.abs(a.w)).map((x) => h('tr', td(x.n, 'sym'), h('td.l', h('i.bar', { class: x.w >= 0 ? 'b' : 's', style: { width: `${Math.round((Math.abs(x.w) / mx) * 140)}px` } })), td(`${x.w >= 0 ? '+' : ''}${fmtNum(x.w, 3)}`, `num ${cls(x.w)}`)))),
    (rec.dropped || []).length ? h('div.rs-note.warn', `Dropped for low coverage: ${rec.dropped.join(', ')}`) : null)
    : h('div.vempty', 'No weights in this model record.'));
  setText(E.w.meta, 'standardized logistic weights; + pushes the prediction up');
}

// ------------------------------------------------------------------ LONG HISTORY
// A model fitted only on data up to the end of 2020 and judged on what came after (engine/history.js).
// The numbers are read from the study file shipped with the app; nothing is computed or estimated here.
function buildHist() {
  const pane = V.els.panes.get('hist');
  pane.classList.add('rs-two');
  const main = panel('Trained on history to 2020 · tested on 2021 onward');
  const side = panel('Buy/sell pressure and liquidity');
  pane.append(main.el, side.el);
  V.els.hist = { main, side };
  V.hist = { r: null, err: null, asked: false };
}
function renderHist() {
  const E = V.els.hist, S = V.hist;
  if (!S.asked) {
    S.asked = true;
    invoke('history:study').then((r) => { if (r && r.ok) S.r = r.study; else S.err = (r && r.reason) || 'no result'; mark('hist'); }).catch((e) => { S.err = e.message; mark('hist'); });
  }
  if (S.err) { mountKids(E.main.body, h('div.vempty', S.err)); mountKids(E.side.body); return; }
  const R = S.r;
  if (!R) { mountKids(E.main.body, h('div.vempty', 'Loading the study…')); mountKids(E.side.body); return; }
  const v = R.validation || {}, ins = R.inSample || {};
  const yr = (t) => (t ? new Date(t).toISOString().slice(0, 7) : '—');
  mountKids(E.main.body,
    h('div.vstats',
      stat('Trained on', `${fmtNum(R.trainRows, 0)} rows`, `${yr(R.trainSpan?.[0])} to ${yr(R.trainSpan?.[1])} · ${(R.coins || []).length} coins`),
      stat('Tested on', `${fmtNum(R.testRows, 0)} rows`, `${yr(R.testSpan?.[0])} to ${yr(R.testSpan?.[1])} · never seen in training`),
      stat('Accuracy (unseen)', fmtPct(v.accuracy * 100, 2, false), `base rate ${fmtPct(v.majorityAccuracy * 100, 2, false)}`),
      stat('Edge vs base rate', `${v.accuracyEdge >= 0 ? '+' : ''}${fmtNum(v.accuracyEdge * 100, 2)} pts`, `in training it looked like ${fmtNum((ins.accuracy - ins.baseRate) * 100, 2)} pts`, cls(v.accuracyEdge)),
      stat('IC per period', num(v.ic?.mean, 4), v.ic?.t == null ? 't-stat n/a' : `t = ${fmtNum(v.ic.t, 2)} over ${v.ic.periods} periods`, v.ic?.t != null && v.ic.t >= 2 ? 'up' : ''),
      stat('Permutation null', v.null?.p == null ? 'n/a' : `p = ${fmtNum(v.null.p, 3)}`, `${v.null?.permutations ?? 0} shuffles`, v.null?.p != null && v.null.p <= 0.05 ? 'up' : ''),
      stat('Verdict', R.passes ? 'PASSED' : 'NOT PASSED', R.passes ? 'signal and simulated profit on unseen data' : R.statsPass ? 'a real but small signal; it loses money after trading costs' : 'not used for trading', R.passes ? 'up' : 'warn')),
    R.simulation ? h('div.rs-verdict', `Simulated paper trading on the unseen years: ${fmtPct(R.simulation.returnPct, 2)} (mean of ${R.simulation.phaseCount} clock phases, ${R.simulation.positivePhases} profitable), about ${num(R.simulation.trades, 0)} trades, win rate ${fmtPct(R.simulation.winRate, 1, false)}, fees paid ${fmtUsd(R.simulation.fees)} on a ${fmtUsd(R.simulation.startEquity)} account. ${R.simulation.note || ''}`) : h('div.rs-verdict', 'No trading simulation in this result.'),
    h('table.vt', h('thead', h('tr', h('th', 'Test year'), h('th', 'Predictions'), h('th', 'Accuracy'), h('th', 'Base rate'), h('th', 'Edge'), h('th', 'IC'), h('th', 'IC t'))),
      h('tbody', (R.years || []).map((y) => h('tr', td(String(y.year), 'sym'), td(fmtNum(y.samples, 0), 'num'), td(fmtPct(y.accuracy * 100, 2, false), 'num'), td(fmtPct(y.baseRate * 100, 2, false), 'num mut'),
        td(`${y.edge >= 0 ? '+' : ''}${fmtNum(y.edge * 100, 2)}`, `num ${cls(y.edge)}`), td(num(y.ic, 4), `num ${cls(y.ic)}`), td(num(y.icT, 2), 'num'))))),
    h('div.rs-note', `Sources: ${(R.sources || []).join('; ')}. Run ${fmtDate(R.ranAt)} · seed ${R.seed}.`),
    h('div.rs-note.warn', (R.limits || []).join(' ')));
  setText(E.main.meta, R.passes ? 'passed on unseen data' : 'did not pass · not traded');
  const names = R.model?.names || [], wts = R.model?.w || [];
  const mx = Math.max(1e-9, ...wts.map((x) => Math.abs(x)));
  const flow = Object.values(R.flow || {});
  mountKids(E.side.body,
    flow.length ? h('table.vt', h('thead', h('tr', h('th', 'Measure (next 8 hours)'), h('th', 'IC to 2020'), h('th', 't'), h('th', 'IC after 2020'), h('th', 't'))),
      h('tbody', flow.map((x) => h('tr', td(x.name, 'sym'), td(num(x.train?.ic, 4), `num ${cls(x.train?.ic)}`), td(num(x.train?.t, 2), 'num mut'), td(num(x.test?.ic, 4), `num ${cls(x.test?.ic)}`), td(num(x.test?.t, 2), 'num mut'))))) : h('div.vempty', 'No buy/sell study in this result.'),
    h('div.rs-note', 'IC is the rank correlation, across coins at one time, between the measure and the next 8-hour move. A measure is only interesting if the sign and size hold up after 2020. These measures are studied here, not traded: the live feed does not yet supply a matching buy/sell split.'),
    names.length ? h('table.vt', h('thead', h('tr', h('th', 'Model feature'), h('th.l', 'Weight'), h('th', 'Value'))),
      h('tbody', names.map((n, i) => ({ n, w: wts[i] })).filter((x) => finite(x.w) && x.w !== 0).sort((a, b) => Math.abs(b.w) - Math.abs(a.w)).map((x) => h('tr', td(x.n, 'sym'), h('td.l', h('i.bar', { class: x.w >= 0 ? 'b' : 's', style: { width: `${Math.round((Math.abs(x.w) / mx) * 140)}px` } })), td(`${x.w >= 0 ? '+' : ''}${fmtNum(x.w, 3)}`, `num ${cls(x.w)}`))))) : null,
    (R.model?.dropped || []).length ? h('div.rs-note.warn', `Not used (no history for the period): ${R.model.dropped.join(', ')}`) : null);
  setText(E.side.meta, 'Binance spot, hourly, from 2017');
}

// ------------------------------------------------------------------ EVOLUTION
function buildEvo() {
  const pane = V.els.panes.get('evo');
  pane.classList.add('rs-two');
  const btn = h('button.vbtn.pri', { type: 'button', onclick: () => longJob('evo', 'evolve:run') }, 'Run evolution');
  const main = panel('Strategy evolution · seeded tournament', { tools: [btn] });
  const g = panel('Champion genome');
  pane.append(main.el, g.el);
  V.els.evo = { btn, main, g };
}
function evoResult() {
  const j = latestJob(state.research, 'evolution');
  const mine = V.job.res.evo;
  const full = j ? fullFor(j) : null;
  const cands = [mine && mine.r.checks ? { r: mine.r, at: mine.at } : null, j ? { r: full?.state === 'ok' ? full.r : null, job: j, full, at: j.finishedAt || 0 } : null,
    state.evolution && state.evolution.checks ? { r: state.evolution, at: state.evolution.ran || 0 } : null].filter(Boolean);
  return cands.sort((a, b) => b.at - a.at)[0] || null;
}
function renderEvo() {
  const E = V.els.evo, X = evoResult(), e = X?.r || null;
  E.btn.disabled = V.job.evo; setText(E.btn, V.job.evo ? 'Working…' : 'Run evolution');
  const jobLine = V.job.evo ? h('div.rs-note.amb', V.progress || 'Running the tournament in the research worker…') : V.job.err.evo ? h('div.verr', `Evolution failed: ${V.job.err.evo}`) : null;
  const rn = evolutionRunNote(state.research && !Array.isArray(state.research) ? state.research.status : null);
  const runNote = rn ? h(`div.rs-note.${rn.cls}`, rn.text) : null;
  E.btn.title = V.job.evo ? 'The tournament is running in the research worker; wait for it to finish' : rn ? rn.text : '';
  if (!e) { mountKids(E.main.body, jobLine, runNote, X?.job ? compactNote(X.job, X.full) : h('div.vempty', 'No tournament has been run yet. The scheduler runs one when an unseen holdout window is available, or press Run evolution.')); mountKids(E.g.body); setText(E.main.meta, ''); return; }
  const mt = multipleTesting(e);
  const row = (name, x) => { const b = x ? btRow(x) : null; return h('tr', td(name, 'sym'), td(b ? fmtPct(b.returnPct, 2) : 'not run', `num ${b ? cls(b.returnPct) : 'dim'}`), Object.assign(td(b && !b.legacy && b.min != null ? `${fmtPct(b.min, 1)} … ${fmtPct(b.max, 1)}` : '—', `num ${b && b.signFlips ? 'warn' : 'mut'}`), { title: b && b.signFlips ? 'The sign of the result depends on the decision-clock phase' : '' }), td(phaseCell(b), 'num dim'), td(b ? num(b.trades, 1) : '—', 'num'), td(b && b.maxDD != null ? fmtPct(-Math.abs(b.maxDD), 1) : '—', 'num dn')); };
  mountKids(E.main.body, jobLine, runNote,
    h('div.rs-verdict', { class: e.promoted ? 'up' : '' }, e.verdict || (e.promoted ? 'Champion promoted to its own sandbox paper account.' : 'Champion not promoted.')),
    h('table.vt', h('thead', h('tr', h('th', 'Stage'), h('th', 'Mean return'), h('th', 'Phase range'), h('th', 'Phases > 0'), h('th', 'Trades'), h('th', 'Max DD'))),
      h('tbody', row('Champion · training (in-sample)', e.train), row('Champion · rotating validation fold', e.validationResult), row('Champion · one-shot holdout', e.test), row(`Baseline · holdout`, e.baseTest))),
    h('div.ag-sec', 'Promotion checks'),
    (e.checks || []).length ? h('table.vt', h('thead', h('tr', h('th', 'Check'), h('th', 'Value'), h('th', 'Needs'), h('th', 'Result'))),
      h('tbody', e.checks.map((c) => h('tr', td(c.name, 'sym'), td(typeof c.value === 'number' ? fmtNum(c.value, 4) : String(c.value ?? '—'), 'num'), td(String(c.limit ?? '—'), 'num mut'), td(c.pass ? 'PASS' : 'FAIL', c.pass ? 'up' : 'dn'))))) : null,
    h('div.ag-sec', 'Multiple testing'),
    h('div.rs-note', `${fmtNum(mt.trialsThisRun ?? 0, 0)} candidates were evaluated in this run (${fmtNum(mt.cumulativeTrials ?? 0, 0)} across all runs), so the champion's training edge is inflated by selection. Deflated Sharpe of the training fit: ${num(mt.dsr, 3)} (needs ≥ 0.95, SR₀ ${num(mt.sr0, 3)}).${mt.testP != null ? ` Holdout Sharpe p = ${fmtNum(mt.testP, 4)} against a Bonferroni α = ${mt.alpha != null ? mt.alpha.toPrecision(2) : '—'} (0.05 / ${mt.finalTests} final tests).` : ' No holdout test ran, so there is no out-of-sample p-value.'} Only the holdout row is evidence; the training and validation rows are not.`),
    h('div.vkv', h('span', 'Population × generations'), h('span', e.pop && e.gens ? `${e.pop} × ${e.gens}` : '—'), h('span', 'Seed'), h('span', e.seed != null ? String(e.seed) : 'not recorded'),
      h('span', 'Holdout window'), h('span', holdoutWindowText(e.holdout)),
      h('span', 'Next fresh holdout'), h('span', e.holdout?.nextAt ? fmtDate(e.holdout.nextAt) : '—'),
      h('span', 'News weights'), h('span', e.newsWeights || '—'),
      h('span', 'Dataset'), h('span', (e.dataset || e.manifest) ? `${String((e.dataset || e.manifest).hash || '').slice(0, 12)}… ${(e.dataset || e.manifest).complete ? 'complete' : 'INCOMPLETE'}` : '—')));
  setText(E.main.meta, `${e.ran ? fmtDateTime(e.ran) + ' UTC · ' : ''}${e.promoted ? 'PROMOTED to sandbox' : 'not promoted'}`);
  const gen = e.genome;
  const fmtObj = (o) => (o && typeof o === 'object' ? Object.entries(o).map(([k, v]) => `${k} ${typeof v === 'number' ? (v >= 0 ? '+' : '') + v.toFixed(2) : v}`).join(', ') : String(o ?? '—'));
  mountKids(E.g.body, gen ? h('div.vkv', Object.entries(gen).map(([k, v]) => [h('span', k), h('span', { title: fmtObj(v) }, typeof v === 'number' ? fmtNum(v, Math.abs(v) < 10 ? 2 : 0) : fmtObj(v))])) : h('div.vempty', 'No genome in this record.'),
    (e.history || []).length ? h('table.vt', h('thead', h('tr', h('th', 'Gen'), h('th', 'Best fitness'), h('th', 'Best train return'), h('th', 'Median'))),
      h('tbody', e.history.map((x) => h('tr', td(String(x.gen), 'num'), td(num(x.bestFit, 1), 'num'), td(fmtPct(x.bestReturnPct, 1), `num ${cls(x.bestReturnPct)}`), td(fmtPct(x.medianReturnPct, 1), `num ${cls(x.medianReturnPct)}`))))) : null);
}

// ------------------------------------------------------------------ NEWS STUDY
function buildNews() {
  const pane = V.els.panes.get('news');
  pane.classList.add('rs-two');
  const st = panel('Headline reactions · sentiment-signed, abnormal vs BTC');
  const rc = panel('By source (≥ 10 pairs)');
  pane.append(st.el, rc.el);
  V.els.news = { st, rc };
}
function renderNews() {
  const E = V.els.news, j = latestJob(state.research, 'news-study'), full = j ? fullFor(j) : null, r = full?.state === 'ok' ? full.r : null;
  if (!r) {
    mountKids(E.st.body, j ? compactNote(j, full) : h('div.vempty', 'No news study has run yet. The research scheduler measures headline reactions hourly (news-study job) once headlines have been recorded.'));
    mountKids(E.rc.body); setText(E.st.meta, j ? `job ${fmtDateTime(j.finishedAt)} UTC` : ''); setText(E.rc.meta, ''); return;
  }
  const Hz = r.horizons || {};
  mountKids(E.st.body,
    h('div.vstats', stat('Headlines', fmtNum(r.headlines, 0), `${fmtNum(r.totalMeasured, 0)} measured in total`), stat('Signed pairs', fmtNum(r.signedSample, 0), '|sentiment| ≥ 0.1'),
      stat('Measured now', fmtNum(r.measuredNow, 0), `${fmtNum(r.pending, 0)} pending · ${fmtNum(r.unmeasurable, 0)} unmeasurable`)),
    h('table.vt', h('thead', h('tr', h('th', 'Horizon'), h('th', 'Pairs'), h('th', 'Mean abnormal move'), h('th', 't-stat'), h('th', 'Hit rate'))),
      h('tbody', ['15m', '1h', '4h'].map((k) => { const x = Hz[k] || {}; return h('tr', td(k, 'sym'), td(fmtNum(x.n, 0), `num ${x.n < 30 ? 'warn' : ''}`), td(x.mean == null ? '—' : fmtPct(x.mean, 3), `num ${cls(x.mean)}`), td(num(x.t, 2), `num ${x.t != null && Math.abs(x.t) >= 2 ? 'up' : 'mut'}`), td(x.hitRate == null ? '—' : fmtPct(x.hitRate * 100, 1, false), 'num')); }))),
    h('div.rs-verdict', r.summary || ''), h('div.rs-note', r.method || ''));
  setText(E.st.meta, `job ${fmtDateTime(j.finishedAt)} UTC · amber = fewer than 30 pairs (not meaningful)`);
  const src = r.sources || [];
  mountKids(E.rc.body, src.length ? h('table.vt', h('thead', h('tr', h('th', 'Source'), h('th', 'Pairs'), h('th', 'Mean 1h'), h('th', 't'), h('th', 'Hit'))),
    h('tbody', src.map((s) => h('tr', td(s.src, 'sym'), td(fmtNum(s.n, 0), 'num'), td(fmtPct(s.mean, 3), `num ${cls(s.mean)}`), td(num(s.t, 2), 'num'), td(s.hitRate == null ? '—' : fmtPct(s.hitRate * 100, 1, false), 'num')))))
    : h('div.vempty', 'No source has 10 or more sentiment-signed pairs yet.'));
  setText(E.rc.meta, 'source names are external data shown as plain text');
}

// ------------------------------------------------------------------ QUEUE
function buildQueue() {
  const pane = V.els.panes.get('queue');
  const runA08 = h('button.vbtn', { type: 'button', onclick: async () => {
    const a = (state.agents || []).find((x) => x.id === 'A08');
    if (!a) return toast('Strategy Research agent (A08) is not registered', 'error');
    try { const r = await invoke('agent:control', { key: a.key, action: 'runNow' }); if (r && r.skipped) toast(`A08 not run: ${r.reason || 'skipped'}`, 'warn', 6000); } catch { /* toast shown by invoke */ }
  } }, 'Run A08 now');
  const q = panel('Research job queue (A08 scheduler)', { tools: [runA08] });
  const nx = panel('Schedule');
  pane.append(q.el, nx.el);
  V.els.queue = { q, nx, runA08 };
}
function renderQueue() {
  const E = V.els.queue, r = state.research, now = Date.now(), jobs = researchJobs(r);
  const st = r && !Array.isArray(r) ? r.status || {} : {};
  const a08 = (state.agents || []).find((x) => x.id === 'A08');
  E.runA08.disabled = !a08 || a08.status === 'running' || a08.status === 'disabled';
  // UI-7: a disabled button says why.
  E.runA08.title = !a08 ? 'The Strategy Research agent (A08) is not registered' : a08.status === 'running' ? `A08 is running${a08.task ? ` (${String(a08.task).slice(0, 80)})` : ''}: wait for the current job; runs never overlap` : a08.status === 'disabled' ? `A08 is disabled: ${a08.disabledReason || 'no reason given'}` : 'Run the A08 research cycle now';
  if (!r) { mountKids(E.q.body, h('div.vempty', 'Waiting for the research scheduler.')); setText(E.q.meta, ''); mountKids(E.nx.body); return; }
  const rows = jobs.slice().sort((a, b) => (b.t || 0) - (a.t || 0)).slice(0, 200);
  const runProg = (j) => (st.running && st.running.id === j.id && st.running.progress) || j.progress || null;
  const resText = (j) => (j.error ? (typeof j.error === 'string' ? j.error : j.error.message || JSON.stringify(j.error)) : j.status === 'running' ? runProg(j) || 'running' : j.status === 'queued' ? j.deferred || 'waiting for its turn' : j.result == null ? '' : typeof j.result === 'string' ? j.result : j.result.summary || (typeof j.result.skipped === 'string' ? j.result.skipped : '') || '');
  const sc = { running: 'amb', queued: 'mut', done: 'up', failed: 'dn', skipped: 'dim' };
  mountKids(E.q.body, rows.length ? h('table.vt', h('thead', h('tr', h('th', 'Job'), h('th', 'Status'), h('th', 'Queued UTC'), h('th', 'Started'), h('th', 'Finished'), h('th', 'Took'), h('th', 'Trigger'), h('th.l', 'Result / error'))),
    h('tbody', rows.map((j) => h('tr', td(j.kind, 'sym'), td(`${String(j.status).toUpperCase()}${j.deferred ? ' (deferred)' : ''}`, sc[j.status] || ''), td(fmtDateTime(j.t), 'dim'), td(j.startedAt ? fmtTime(j.startedAt) : '—', 'dim'), td(j.finishedAt ? fmtTime(j.finishedAt) : '—', 'dim'),
      td(j.status === 'running' && j.startedAt ? `${Math.round((now - j.startedAt) / 1000)}s` : j.ms != null ? `${(j.ms / 1000).toFixed(1)}s` : '—', 'num'), td(j.reason || '—', 'dim'), td(resText(j), `wrap ${j.error ? 'dn' : ''}`)))))
    : h('div.vempty', st.stopped ? 'No research jobs: the research scheduler is stopped, so nothing is queued or running.' : 'No research jobs have been queued yet. The scheduler starts its first jobs a few minutes after launch.'));
  setText(E.q.meta, `${st.stopped ? 'STOPPED · ' : st.paused ? 'PAUSED · ' : ''}${jobs.length} jobs${st.onBattery ? ' · on battery' : ''}${st.idle ? ' · user idle' : ''}`);
  const next = (st.next || []).slice().sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity));
  mountKids(E.nx.body, next.length ? h('table.vt', h('thead', h('tr', h('th', 'Job'), h('th', 'Last run'), h('th', 'Next due UTC'), h('th.l', 'Waiting for'))),
    h('tbody', next.map((n) => { const q = jobs.find((j) => j.kind === n.kind && (j.status === 'running' || j.status === 'queued')); return h('tr', td(n.kind, 'sym'), td(n.lastRun ? `${fmtAge(n.lastRun, now)} ago` : 'never', 'dim'), td(q ? (q.status === 'running' ? 'running now' : `queued${q.deferred ? ' (deferred)' : ''}`) : !Number.isFinite(n.dueAt) ? '—' : n.dueAt <= now ? (n.lastRun ? 'due now' : 'due (never run)') : fmtDateTime(n.dueAt), q ? 'num amb' : 'num'), ((w) => td(w.text, w.cls))(scheduleWaitCell(n, q))); })))
    : h('div.vempty', 'The scheduler has not reported its cadence.'));
  setText(E.nx.meta, 'cadence per job kind');
}

// ------------------------------------------------------------------ MEMORY
// memory:search argument for the search form. verifiedOnly is sent to the engine (Memory.search filters
// before ranking), so verified records that rank below the top k of an unfiltered search are still found.
export function memoryQuery({ q, asset, kind, k, verifiedOnly }) {
  const arg = { q: String(q || '').slice(0, 300), k };
  if (asset) arg.asset = asset;
  if (kind) arg.kind = kind;
  if (verifiedOnly) arg.verifiedOnly = true;
  return arg;
}
function buildMem() {
  const pane = V.els.panes.get('mem'), M = V.mem;
  const q = h('input', { type: 'text', placeholder: 'search memory: e.g. "funding flip ETH" or "stop hunted"', spellcheck: 'false' });
  const asset = h('input', { type: 'text', placeholder: 'asset', style: { width: '80px' } });
  const kind = h('select', h('option', { value: '' }, 'all kinds'), KINDS.map((k) => h('option', { value: k }, k)));
  const k = h('select', [8, 20, 50].map((n) => h('option', { value: n }, `top ${n}`)));
  k.value = String(M.k);
  const ver = h('input', { type: 'checkbox' });
  const go = h('button.vbtn.pri', { type: 'button' }, 'Search');
  const run = async () => {
    M.q = q.value.trim(); M.asset = asset.value.trim(); M.kind = kind.value; M.k = +k.value; M.verifiedOnly = ver.checked;
    if (!M.q) { M.err = 'type a query'; mark('mem'); return; }
    M.busy = true; M.err = null; mark('mem');
    const arg = memoryQuery(M);
    try { M.res = await invoke('memory:search', arg); M.at = Date.now(); M.resVerifiedOnly = !!arg.verifiedOnly; } catch (e) { M.err = e.message; M.res = null; }
    M.busy = false; mark('mem');
  };
  go.addEventListener('click', run);
  q.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
  // Toggling the filter re-runs the search (when there is one) so the engine applies it.
  ver.addEventListener('change', () => { M.verifiedOnly = ver.checked; if (q.value.trim()) run(); else mark('mem'); });
  const bar = h('section.vp', h('div.vfilters', h('span.vp-t', 'Memory search'), q, h('label', 'Asset', asset), h('label', 'Kind', kind), k, h('label', ver, 'verified only'), go,
    h('span.vp-meta', 'lexical BM25 retrieval + structured filters (not vector search)')));
  const res = panel('Results');
  pane.append(bar, res.el);
  V.els.mem = { res, go };
}
// Honesty badge of a memory record. News and social items from the intel stream are external
// text: REPORTED, never VERIFIED, whatever flag an older build stored (same rule as Memory.forPrompt).
export function memoryBadge(r) {
  const p = (r && r.provenance) || {};
  if (r && r.kind === 'news' && p.stream === 'intel' && p.untrusted !== false) {
    const v = p.verification && p.verification !== 'unknown' ? p.verification : 'unverified source';
    return { cls: 'warn', text: 'REPORTED', title: `Published by an external source (${v}). The headline was observed; its claim is not confirmed.` };
  }
  return r && r.verified ? { cls: 'obs', text: 'VERIFIED', title: r.validation ? 'AI inference checked against its outcome' : 'Observed fact or computed statistic' } : { cls: 'inf', text: 'INFERRED', title: 'AI interpretation, not verified' };
}
function renderMem() {
  const E = V.els.mem, M = V.mem;
  E.go.disabled = M.busy;
  let list = Array.isArray(M.res) ? M.res : [];
  const total = list.length;
  // The engine already filtered when the search ran with verifiedOnly; this guards against an engine
  // that ignores the flag (the count then says how many it returned).
  if (M.resVerifiedOnly) list = list.filter((x) => x.record?.verified && memoryBadge(x.record).cls !== 'warn');
  if (M.err) { mountKids(E.res.body, h('div.verr', M.err)); setText(E.res.meta, ''); return; }
  if (!M.res) { mountKids(E.res.body, h('div.vempty', M.busy ? 'Searching…' : 'Search the desk\'s memory: observations, decisions, trades, reviews, lessons, research results and incidents. VERIFIED = an observed fact or computed statistic; INFERRED = an AI interpretation; REPORTED = a published headline or post whose claim is not confirmed.')); setText(E.res.meta, ''); return; }
  mountKids(E.res.body, list.length ? list.map(({ record: r, score }) => h('div.ag-item',
    h('div.meta', ((b) => h(`span.vbadge.${b.cls}`, { title: b.title }, b.text))(memoryBadge(r)), h('span.vbadge.idle', String(r.kind || '').toUpperCase()), r.asset ? h('b.hi', r.asset) : null,
      h('span', `${fmtDateTime(r.t)} UTC`), r.agent ? h('span', r.agent) : null, r.source ? h('span', r.source) : null, r.confidence != null ? h('span', `conf ${Math.round(r.confidence * 100)}%`) : null, h('span', `score ${fmtNum(score, 2)}`)),
    h('div', r.text || ''),
    (r.evidence || []).length ? h('ul', r.evidence.slice(0, 6).map((x) => h('li', String(x)))) : null,
    r.outcome != null ? h('div.meta', h('span.amb', 'outcome:'), h('span', typeof r.outcome === 'object' ? JSON.stringify(r.outcome) : String(r.outcome))) : null))
    : h('div.vempty', total ? `${total} result(s) returned, none verified.` : M.resVerifiedOnly ? `No verified memory matches "${M.q}".` : `No memory matches "${M.q}". Memory fills as agents record observations, decisions, trades and research results.`));
  setText(E.res.meta, `${list.length}${list.length !== total ? ` of ${total}` : ''} result(s)${M.resVerifiedOnly ? ' · verified only' : ''} · "${M.q}"${M.asset ? ` · ${M.asset}` : ''}${M.kind ? ` · ${M.kind}` : ''} · ${fmtTime(M.at)} UTC`);
}

registerView({ id: 'research', title: 'RESEARCH', key: 'F6', mount, show, hide, tab: setTab, tabs: TABS.map(([id]) => id) });

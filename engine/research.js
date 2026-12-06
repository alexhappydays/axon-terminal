// A08 Strategy Research: the continuous research scheduler. It runs whenever the
// engine runs (also when the window is minimised to the tray):
// - one job at a time; heavy work runs in a worker thread (engine/research-worker.js)
//   so the engine's event loop and the live risk loop never stall;
// - heavy jobs wait while a brain cycle or an order is in flight (isBusy()), and
//   while on battery if the setting says so; cadence tightens when the user is idle;
// - every result goes to memory (kind 'research', verified: true for computed
//   statistics) and to the audit journal through the injected objects;
// - anything that would change how the lead desk trades becomes a proposal that
//   waits for the user's decision. Sandbox books may be promoted or retired by
//   validated research without approval (emitted as 'sandbox' events); the lead
//   desk is never changed here. A retired strategy keeps being re-tested by
//   walk-forward and comes back when it holds again (sandbox: at once; lead: proposal);
// - a job the user starts runs before scheduled work and takes over a scheduled job
//   of the same kind instead of duplicating it; the nightly evolution waits until an
//   unseen holdout window exists.
// Queue, history, proposals and the research ledgers persist in <dir>/research/.
const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { readJsonFile } = require('./store');
const backtest = require('./backtest');

const HOUR = 3600e3;
const MIN = 60e3;
const DAY = 24 * HOUR;
// Days of unseen data an evolution champion's one-shot holdout test needs (the worker's default).
const EVO_MIN_HOLDOUT_DAYS = 14;
const isoDay = (t) => (Number.isFinite(+t) && Math.abs(+t) < 8.64e15 ? new Date(+t).toISOString().slice(0, 10) : 'an unknown date');
// A lead-strategy proposal the user rejected is not filed again within this many days.
const LEAD_REPROPOSE_DAYS = 7;

// Default cadence and weight of every job kind.
const KINDS = {
  'memory-outcomes': { every: HOUR, heavy: false, prio: 1, timeoutMs: 15 * MIN },
  'news-study': { every: HOUR, heavy: false, prio: 2, timeoutMs: 20 * MIN },
  'lesson-audit': { every: 6 * HOUR, heavy: false, prio: 3, inProcess: true, timeoutMs: 5 * MIN },
  'rolling-backtest': { every: 2 * HOUR, heavy: true, prio: 4, timeoutMs: 90 * MIN },
  'walk-forward': { every: 6 * HOUR, heavy: true, prio: 5, timeoutMs: 60 * MIN },
  'model-retrain': { every: 24 * HOUR, heavy: true, prio: 6, timeoutMs: 60 * MIN },
  'recorded-replay': { every: 24 * HOUR, heavy: true, prio: 7, timeoutMs: 30 * MIN },
  evolution: { every: 24 * HOUR, heavy: true, prio: 8, nightly: true, timeoutMs: 120 * MIN },
  backtest: { every: 0, heavy: true, prio: 0, onDemand: true, timeoutMs: 90 * MIN },
};
const PERIODIC = Object.keys(KINDS).filter((k) => !KINDS[k].onDemand);
const SIM_SETTINGS = ['riskPct', 'marginPct', 'maxPositions', 'maxLeverage', 'startEquity', 'entryMode', 'limitTimeoutMin', 'regimeFilter', 'mgmtBreakeven', 'mgmtPartial', 'mgmtTrail'];

const newId = (kind) => `${kind}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
const newSeed = () => (crypto.randomBytes(4).readUInt32LE(0) >>> 0) || 1;
// Jobs the user asked for (or reruns of them) run even while A08 is paused.
const isManual = (job) => job.reason === 'manual' || /^rerun/.test(String(job.reason || ''));
// A rerun reproduces an earlier job exactly (same snapshot, seed and ledger counts). It is
// a check, never an action: it cannot promote, propose, retire or consume a holdout again.
const rerunOf = (job) => { const m = /^rerun of ([\w-]+)$/.exec(String(job.reason || '')); return m ? m[1] : null; };
const DATASET_KINDS = new Set(['backtest', 'rolling-backtest', 'walk-forward', 'model-retrain', 'evolution']);
const OUTCOME_KINDS =['observation', 'decision', 'trade', 'news', 'anomaly'];
const OUTCOME_MAX_TRIES = 3;
const PAUSED_NOTE = 'research is paused (jobs you start still run)';
// Dataset snapshots the scheduler asks the worker to keep (REPRO-1): those of these kinds,
// and of any job behind a proposal, for SNAPSHOT_PIN_DAYS. Others: the most recent few only.
const PIN_KINDS = new Set(['evolution', 'model-retrain', 'backtest']);
const SNAPSHOT_PIN_DAYS = 14;
const SNAPSHOT_RETENTION = `the ${backtest.SNAPSHOT_KEEP} most recent dataset snapshots are kept, plus those of evolution, model-retrain and manual backtest jobs and of approved proposals for ${SNAPSHOT_PIN_DAYS} days, and of pending proposals until decided (pinned snapshots up to ${backtest.SNAPSHOT_PIN_BUDGET_MB} MB)`;

// ------------------------------------------------------------------ worker runner
// Runs jobs on one long-lived worker thread; restarts it after a crash or timeout.
// Every event is tied to the worker instance it came from: a worker that was terminated
// (timeout, stop) exits a few ms later, and that exit must never fail the job that has
// meanwhile started on its replacement.
class WorkerRunner {
  constructor({ dir, hlPerMin = 600, workerPath = path.join(__dirname, 'research-worker.js'), clockOffset = () => 0, log = () => {} }) {
    Object.assign(this, { dir, hlPerMin, workerPath, clockOffset, log });
    this.worker = null; this.current = null; this.state = 'stopped';
  }

  ensure() {
    if (this.worker) return this.worker;
    const { Worker } = require('worker_threads');
    const w = new Worker(this.workerPath, { workerData: { axonResearch: true, dir: this.dir, hlPerMin: this.hlPerMin, clockOffsetMs: this.clockOffset() } });
    this.worker = w; this.state = 'starting';
    const mine = () => this.current && this.current.worker === w;
    w.on('message', (m) => this.onMessage(m, w));
    w.on('error', (e) => {
      if (w.axonTerminated) return;   // an error while shutting down a worker we already gave up on
      this.log('error', `Research worker error: ${e.message}`);
      if (mine()) this.fail(e);
    });
    w.on('exit', (code) => {
      if (this.worker === w) { this.worker = null; this.state = 'stopped'; }
      if (mine()) this.fail(new Error(`research worker exited (code ${code})`));
    });
    return w;
  }

  onMessage(m, w = null) {
    if (!m || typeof m !== 'object') return;
    if (w && w.axonTerminated) return;
    if (m.type === 'ready') { if (!w || w === this.worker) this.state = this.current ? 'running' : 'idle'; return; }
    if (m.type === 'log') { this.log(m.level === 'error' ? 'error' : 'warn', String(m.msg).slice(0, 300)); return; }
    const c = this.current;
    if (!c || m.id !== c.id || (w && c.worker !== w)) return;
    if (m.type === 'progress') { c.onProgress(m.msg); return; }
    if (m.type === 'done') { this.current = null; this.state = 'idle'; clearTimeout(c.timer); c.resolve(m.result); return; }
    if (m.type === 'error') {
      this.current = null; this.state = 'idle'; clearTimeout(c.timer);
      const e = new Error(m.error && m.error.message || 'research job failed');
      e.code = m.error && m.error.code; e.status = m.error && m.error.status; e.workerStack = m.error && m.error.stack;
      c.reject(e);
    }
  }

  fail(e) {
    const c = this.current;
    this.current = null;
    if (c) { clearTimeout(c.timer); c.reject(e); }
  }

  run(id, kind, params, onProgress, timeoutMs) {
    if (this.current) return Promise.reject(new Error('research worker is busy'));
    const w = this.ensure();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const e = new Error(`timed out after ${Math.round(timeoutMs / MIN)} minutes`);
        e.code = 'TIMEOUT';
        this.fail(e);
        this.terminate();
      }, timeoutMs);
      this.current = { id, resolve, reject, onProgress, timer, worker: w };
      this.state = 'running';
      w.postMessage({ type: 'clock', offsetMs: this.clockOffset() });
      w.postMessage({ type: 'run', id, kind, params });
    });
  }

  terminate() {
    const w = this.worker;
    this.worker = null; this.state = 'stopped';
    if (w) { w.axonTerminated = true; w.terminate().catch(() => {}); }
  }

  stop() {
    if (this.current) this.fail(Object.assign(new Error('research stopped'), { code: 'STOPPED' }));
    this.terminate();
  }
}

// ------------------------------------------------------------------ scheduler
class ResearchScheduler extends EventEmitter {
  /**
   * @param {object} o
   *  registry   AgentRegistry (optional): jobs run under registry.task(agentKey, kind, fn)
   *  memory     Memory: add(record), recent(filter, n), setOutcome(id, outcome)
   *  audit      Audit: write(type, data)
   *  getData    () => ({ settings, strategies: [{ id, name, kind, profile|genome|model, since, lead }], recorder: { since, hours }, lessons, model })
   *  settings   object or () => object (desk settings; research* keys below)
   *  log        (level, msg)
   *  isIdle     () => boolean (user idle; from powerMonitor in main)
   *  isBusy     () => boolean (brain cycle or order in flight)
   *  onBattery  () => boolean
   *  dir        data folder (state in dir/research)
   *  handlers   { 'lesson-audit'?: async (ctx) => { summary, ... } } optional extra in-process work
   *  runner     job runner (tests); default WorkerRunner
 *  autoSchedule  default true; false disables the periodic cadence (manual jobs only)
 *  hlPerMin   Hyperliquid weight per minute the worker may use (default 600 of the 1200 per-IP budget)
   */
  constructor(o = {}) {
    super();
    this.registry = o.registry || null;
    this.memory = o.memory || null;
    this.audit = o.audit || null;
    this.getData = typeof o.getData === 'function' ? o.getData : () => ({});
    this.settingsSrc = o.settings || {};
    this.logFn = typeof o.log === 'function' ? o.log : () => {};
    this.isIdle = typeof o.isIdle === 'function' ? o.isIdle : () => false;
    this.isBusy = typeof o.isBusy === 'function' ? o.isBusy : () => false;
    this.onBattery = typeof o.onBattery === 'function' ? o.onBattery : () => false;
    this.now = typeof o.now === 'function' ? o.now : () => Date.now();
    this.agentKey = o.agentKey || 'research';
    this.handlers = o.handlers || {};
    this.tickMs = o.tickMs || 30e3;
    this.deferRetryMs = o.deferRetryMs || 5e3;
    this.startDelayMs = o.startDelayMs != null ? o.startDelayMs : 120e3;
    this.autoSchedule = o.autoSchedule !== false;   // false: only jobs enqueued explicitly run
    this.cadence = { ...Object.fromEntries(PERIODIC.map((k) => [k, KINDS[k].every])), ...(o.cadence || {}) };
    if (!o.dir) throw new Error('ResearchScheduler needs a data folder (dir)');
    this.dir = path.join(o.dir, 'research');
    this.resultsDir = path.join(this.dir, 'results');
    fs.mkdirSync(this.resultsDir, { recursive: true });
    this.stateFile = path.join(this.dir, 'state.json');
    let clockOffset = o.clockOffset;
    if (typeof clockOffset !== 'function') clockOffset = () => { try { return require('./net/clock').status().offsetMs || 0; } catch { return 0; } };
    this.runner = o.runner || new WorkerRunner({ dir: o.dir, hlPerMin: o.hlPerMin || 600, workerPath: o.workerPath, clockOffset, log: (l, m) => this.log(l, m) });
    this.state = this.load();
    this.running = null; this.stopped = true; this.timer = null; this.retry = null; this.saveTimer = null;
    this.waiters = new Map();
    this.startedAt = 0;
  }

  settings() {
    try { return (typeof this.settingsSrc === 'function' ? this.settingsSrc() : this.settingsSrc) || {}; }
    catch (e) { this.logOnce('settings', `settings getter failed (${e.message}); jobs use default simulation settings`); return {}; }
  }
  log(level, msg) { try { this.logFn(level, `Research: ${msg}`); } catch { /* never throw from logging */ } }
  // The same failure is logged at most once every 10 minutes (callbacks run on every pump).
  logOnce(key, msg, level = 'error') {
    const seen = this.logged || (this.logged = new Map());
    const t = Date.now();
    if (t - (seen.get(key) || 0) < 10 * MIN) return;
    seen.set(key, t);
    this.log(level, msg);
  }
  data() { try { return this.getData() || {}; } catch (e) { this.log('warn', `getData failed: ${e.message}`); return {}; } }

  // ---------------------------------------------------------------- persistence
  load() {
    const fresh = { v: 1, queue: [], history: [], lastRun: {}, failures: {}, proposals: [], paused: false, ledger: { evolution: { consumedTo: 0, trials: 0, finalTests: 0, rotation: 0, runs: 0 }, model: { recorderHoursAtTrain: 0 } } };
    let txt;
    try { txt = fs.readFileSync(this.stateFile, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') this.log('error', `cannot read research state: ${e.message}`); return fresh; }
    try {
      const s = JSON.parse(txt);
      const st = { ...fresh, ...s, ledger: { evolution: { ...fresh.ledger.evolution, ...(s.ledger && s.ledger.evolution) }, model: { ...fresh.ledger.model, ...(s.ledger && s.ledger.model) } } };
      // Jobs that were running when the app stopped go back to the queue.
      for (const j of st.queue) if (j.status === 'running') { j.status = 'queued'; j.note = 'interrupted by shutdown; requeued'; j.startedAt = null; }
      return st;
    } catch (e) {
      const q = `${this.stateFile}.corrupt-${Date.now()}`;
      try { fs.renameSync(this.stateFile, q); } catch { /* best effort */ }
      this.log('error', `research state was corrupt (${e.message}); moved to ${path.basename(q)} and started empty`);
      return fresh;
    }
  }

  save(now = false) {
    if (now) {
      clearTimeout(this.saveTimer); this.saveTimer = null;
      try {
        const tmp = `${this.stateFile}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(this.state));
        fs.renameSync(tmp, this.stateFile);
      } catch (e) { this.log('error', `cannot save research state: ${e.message}`); }
      return;
    }
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => this.save(true), 1000);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  // ---------------------------------------------------------------- control
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.startedAt = this.now();
    this.writePins();
    this.timer = setInterval(() => this.tick(), this.tickMs);
    if (this.timer.unref) this.timer.unref();
    setImmediate(() => this.tick());
    this.log('info', `scheduler started (${this.state.queue.length} job(s) queued from last session)`);
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer); clearTimeout(this.retry);
    this.timer = null; this.retry = null;
    if (this.running) {
      const j = this.running;
      j.status = 'queued'; j.note = 'interrupted by shutdown; requeued'; j.startedAt = null;
      this.running = null;
    }
    this.runner.stop();
    this.save(true);
    // Nobody is left to settle these: the caller hears it now (the job stays queued for the next start).
    for (const [id, list] of this.waiters) {
      const e = Object.assign(new Error(`research stopped before job ${id} finished; it stays queued and runs after the next start`), { code: 'STOPPED' });
      for (const x of list) x.reject(e);
    }
    this.waiters.clear();
  }

  // Pausing holds scheduled work; jobs the user starts (and reruns) still run, as with
  // pausing A08 in the agent registry.
  pause() { this.state.paused = true; this.save(); this.markPaused(); this.emitQueue(); this.safeAudit('config', { what: 'research paused' }); }
  resume() {
    this.state.paused = false;
    for (const j of this.state.queue) if (j.deferred === PAUSED_NOTE) j.deferred = null;
    this.save(); this.emitQueue(); this.safeAudit('config', { what: 'research resumed' }); setImmediate(() => this.pump());
  }
  markPaused() {
    let changed = false;
    for (const j of this.state.queue) if (j.status === 'queued' && !isManual(j) && j.deferred !== PAUSED_NOTE) { j.deferred = PAUSED_NOTE; changed = true; }
    return changed;
  }

  queue() {
    const strip = (j) => ({ id: j.id, kind: j.kind, status: j.status, t: j.t, startedAt: j.startedAt || null, finishedAt: j.finishedAt || null, ms: j.ms ?? null, result: j.result || null, error: j.error || null, reason: j.reason || null, deferred: j.deferred || null, progress: j.progress || null, note: j.note || null });
    return [...this.state.queue.map(strip), ...this.state.history.slice(-50).reverse().map(strip)];
  }

  history(n = 50) { return this.state.history.slice(-n).reverse(); }
  proposals() { return this.state.proposals.slice(); }

  status() {
    const now = this.now();
    const next = PERIODIC.map((k) => ({ kind: k, lastRun: this.state.lastRun[k] || null, dueAt: this.dueAt(k, now), waiting: this.waitingReason(k) }));
    return {
      running: this.running ? { id: this.running.id, kind: this.running.kind, startedAt: this.running.startedAt, progress: this.running.progress || null } : null,
      paused: !!this.state.paused, stopped: this.stopped, idle: !!this.check('isIdle'), busy: !!this.check('isBusy'), onBattery: !!this.check('onBattery'),
      worker: this.runner.state || null, queued: this.state.queue.filter((j) => j.status === 'queued').length, next, ledger: this.state.ledger,
      pendingProposals: this.state.proposals.filter((p) => p.status === 'pending').length,
      snapshotRetention: SNAPSHOT_RETENTION, evolutionHoldout: this.evolutionHoldout(now),
    };
  }

  // Host callbacks. A throwing callback is logged (rate-limited) and answered
  // conservatively: isBusy -> busy (heavy work waits), isIdle/onBattery -> false.
  check(name) {
    const fn = this[name];
    this.cbError = this.cbError || {};
    try { const v = !!fn(); delete this.cbError[name]; return v; } catch (e) {
      this.logOnce(`cb-${name}`, `${name}() threw (${e.message}); treating it as ${name === 'isBusy' ? 'busy' : 'false'}`);
      this.cbError[name] = String(e && e.message || e);
      return name === 'isBusy';
    }
  }

  // Adds a job. params are passed to the job as-is (seed, snapshot, days, ...).
  enqueue(kind, params = {}, { reason = 'manual' } = {}) {
    if (!KINDS[kind]) throw new Error(`unknown research job kind: ${kind}`);
    if (params != null && (typeof params !== 'object' || Array.isArray(params))) throw new Error('params must be an object');
    const json = JSON.stringify(params || {});
    if (json.length > 64 * 1024) throw new Error('params too large');
    const copy = JSON.parse(json);
    delete copy.dir;   // jobs always use the scheduler's data folder
    // RV-5: a request from the user for work the scheduler already has queued (or is running)
    // takes that job over instead of adding a second, identical one behind it. The job becomes
    // a manual job (it runs next, and also while research is paused) and the caller waits on it.
    if (reason === 'manual' && !Object.keys(copy).length) {
      const same = this.state.queue.find((j) => j.kind === kind && (j.reason === 'scheduled' || j.takenOver) && (j.status === 'queued' || j.status === 'running'));
      if (same) {
        if (!same.takenOver) {
          same.takenOver = true; same.reason = 'manual';
          same.note = same.status === 'running' ? 'you asked for this while the scheduled run was already running; no second run was added' : 'scheduled run taken over by your request; no second run was added';
          if (same.status === 'queued') same.deferred = null;
          this.save(); this.emitQueue();
          setImmediate(() => this.pump());
        }
        return { ...same };
      }
    }
    const job = { id: newId(kind), kind, status: 'queued', t: this.now(), startedAt: null, finishedAt: null, ms: null, result: null, error: null, params: copy, reason };
    this.state.queue.push(job);
    this.save(); this.emitQueue();
    setImmediate(() => this.pump());
    return { ...job };
  }

  runNow(kind, params = {}) { return this.enqueue(kind, params, { reason: 'manual' }); }

  // Re-runs a finished job with the same seed and dataset snapshot (exact reproduction).
  rerun(id) {
    const j = this.state.history.find((x) => x.id === id);
    if (!j) throw new Error('job not found');
    if (j.status !== 'done') throw new Error(`job ${j.status}: only a finished job can be reproduced`);
    if (!DATASET_KINDS.has(j.kind)) throw new Error(`${j.kind} works on live state and cannot be rerun exactly`);
    const full = this.result(id);
    const snap = full && full.manifest && full.manifest.snapshot;
    // Without the stored dataset a "rerun" would be a new run on different data.
    if (!snap) throw new Error('the dataset snapshot of this job was not stored, so it cannot be reproduced exactly');
    if (!this.snapshotStored(snap)) throw new Error(`the dataset snapshot of this job (${String(snap).slice(0, 12)}) is no longer stored (${SNAPSHOT_RETENTION}), so it cannot be reproduced exactly`);
    return this.enqueue(j.kind, { ...(j.params || {}), snapshot: snap, ...(full.seed ? { seed: full.seed } : {}) }, { reason: `rerun of ${id}` });
  }

  snapshotStored(hash) {
    try { return fs.readdirSync(path.join(this.dir, 'datasets')).some((f) => f.startsWith(String(hash)) && f.endsWith('.json.gz')); } catch { return false; }
  }

  // Resolves with the full result when the job finishes (done or skipped); rejects when it
  // failed, when the id is unknown, or when research stops before the job finished.
  wait(id) {
    const done = this.state.history.find((x) => x.id === id);
    if (done) {
      if (done.status === 'failed') return Promise.reject(new Error(done.error || 'failed'));
      return Promise.resolve(this.result(id) || { job: { id: done.id, kind: done.kind }, ...(done.result || {}), skipped: done.status === 'skipped' || undefined });
    }
    if (!this.state.queue.some((x) => x.id === id)) return Promise.reject(new Error(`research job ${String(id).slice(0, 80)} not found (unknown or no longer in the history)`));
    return new Promise((resolve, reject) => { const w = this.waiters.get(id) || []; w.push({ resolve, reject }); this.waiters.set(id, w); });
  }

  result(id) {
    if (!/^[\w-]+$/.test(String(id))) return null;
    // REL-3: a result file that does not parse is moved aside and reported, not silently "missing".
    const r = readJsonFile(path.join(this.resultsDir, `${id}.json`));
    if (r.state === 'corrupt') this.log('error', `research result ${id}.json was unreadable (${r.error}); ${r.quarantined ? 'moved to ' + path.basename(r.quarantined) : 'left in place'}; the job's stored result is gone`);
    else if (r.state === 'unreadable') this.logOnce(`result:${id}`, `could not read research result ${id}.json: ${r.error}`);
    return r.state === 'ok' ? r.data : null;
  }

  emitQueue() { this.emit('queue', this.queue()); }

  // ---------------------------------------------------------------- scheduling
  effectiveCadence(kind) {
    const base = this.cadence[kind];
    return KINDS[kind].heavy && this.check('isIdle') ? base * 0.75 : base;
  }

  waitingReason(kind) {
    const d = this.data();
    if (kind === 'recorded-replay') {
      const h = (d.recorder && d.recorder.hours) || 0;
      if (h < 168) return `needs 7 days of recorder data (${h} hours so far)`;
    }
    if (kind === 'memory-outcomes' && !(this.memory && typeof this.memory.recent === 'function' && typeof this.memory.setOutcome === 'function')) return 'memory store not available';
    if (kind === 'lesson-audit' && !Array.isArray(d.lessons) && !this.handlers['lesson-audit']) return 'no lessons available';
    if (kind === 'walk-forward' && !(Array.isArray(d.strategies) && d.strategies.length)) return 'no active strategies to re-validate';
    if (kind === 'evolution') {
      const h = this.evolutionHoldout();
      if (!h.fresh) return `no unseen holdout until ${isoDay(h.nextAt)}: the last final test used the data to ${isoDay(h.consumedTo)}, so a search before then could promote nothing and would only raise the multiple-testing bar`;
    }
    return null;
  }

  // RV-8: whether an evolution run started now would have an unseen holdout of the minimum
  // length to test its champion on. The holdout is one-shot: once a run has tested on it, the
  // next final test needs EVO_MIN_HOLDOUT_DAYS of data after it. Until then the scheduler does
  // not start the nightly tournament (it could promote nothing, and every run adds its
  // candidates to the cumulative trial count the deflated-Sharpe check is measured against).
  // A run the user starts is still allowed; the Research view says what it will cost.
  evolutionHoldout(now = this.now()) {
    const L = this.state.ledger.evolution;
    const consumedTo = +L.consumedTo || 0;
    if (!consumedTo) return { fresh: true, consumedTo: 0, nextAt: null, readyAt: null, minDays: EVO_MIN_HOLDOUT_DAYS };
    const nextAt = Math.ceil(consumedTo / DAY) * DAY + EVO_MIN_HOLDOUT_DAYS * DAY;
    // The worker pins its dataset to the last full hour that ended a minute ago; a few minutes of margin.
    const readyAt = nextAt + 5 * MIN;
    return { fresh: now >= readyAt, consumedTo, nextAt, readyAt, minDays: EVO_MIN_HOLDOUT_DAYS };
  }

  dueAt(kind, now = this.now()) {
    const last = this.state.lastRun[kind] || 0;
    const f = this.state.failures[kind];
    if (f && f.at > last) return f.at + Math.min(this.cadence[kind], 30 * MIN * 2 ** Math.min(5, f.count - 1));
    let due = last + this.effectiveCadence(kind);
    if (kind === 'evolution' && last) {
      // Nightly: after 20h, during local 01:00-06:00 or while the user is idle; never later than 30h.
      const soft = last + 20 * HOUR, hard = last + 30 * HOUR;
      if (now >= soft) { const h = new Date(now).getHours(); due = (h >= 1 && h < 6) || this.check('isIdle') ? soft : hard; }
      else due = soft;
    }
    if (kind === 'evolution') { const h = this.evolutionHoldout(now); if (!h.fresh) due = Math.max(due, h.readyAt); }
    if (kind === 'model-retrain') {
      // Also retrain once 24 more hours of recorded history exist.
      const d = this.data();
      const hrs = (d.recorder && d.recorder.hours) || 0;
      if (last && hrs - (this.state.ledger.model.recorderHoursAtTrain || 0) >= 24) due = Math.min(due, last + HOUR);
    }
    return due;
  }

  tick() {
    if (this.stopped) return;
    const now = this.now();
    if (!this.state.paused && this.autoSchedule) {
      for (const kind of PERIODIC) {
        if (this.state.queue.some((j) => j.kind === kind)) continue;
        if (this.waitingReason(kind)) continue;
        if (now >= this.dueAt(kind, now)) this.enqueue(kind, {}, { reason: 'scheduled' });
      }
    }
    this.pump();
  }

  // Jobs that may start now: while research is paused, only those the user started.
  eligible(j) { return j.status === 'queued' && (!this.state.paused || isManual(j)); }

  pick() {
    const q = this.state.queue.filter((j) => this.eligible(j));
    // RV-5: a job the user started runs before every scheduled job, whatever its kind (as the
    // manual backtest always did); among equals the kind's priority, then age, decides.
    const rank = (j) => (isManual(j) ? 0 : 1);
    q.sort((a, b) => rank(a) - rank(b) || KINDS[a.kind].prio - KINDS[b.kind].prio || a.t - b.t);
    return q[0] || null;
  }

  // The A08 agent as the registry sees it (null when no registry or A08 is not defined there).
  agentView() {
    if (!this.registry || typeof this.registry.get !== 'function') return null;
    try { return this.registry.get(this.agentKey) || null; } catch { return null; }
  }

  // Why the registry would refuse to run this job now (A08 paused, disabled or busy), or null.
  // A manual job runs even while A08 is paused (an explicit user action, as registry.runNow).
  agentBlock(job) {
    const a = this.agentView();
    if (!a) return null;
    if (a.disabledReason) return `A08 is disabled: ${a.disabledReason}`;
    if (a.paused && !isManual(job)) return 'A08 Strategy Research is paused';
    if (a.status === 'running' && a.task) return `A08 is busy with ${a.task.name}`;
    return null;
  }

  deferRetry() {
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.pump(), this.deferRetryMs);
    if (this.retry.unref) this.retry.unref();
  }

  pump() {
    if (this.stopped || this.running) return;
    if (this.state.paused && this.markPaused()) this.emitQueue();
    const job = this.pick();
    if (!job) return;
    const spec = KINDS[job.kind];
    let defer = this.agentBlock(job);
    if (defer) {
      // The agent itself cannot take work: every job waits, light ones too.
      if (job.deferred !== defer) { job.deferred = defer; this.emitQueue(); }
      return this.deferRetry();
    }
    if (spec.heavy) {
      if (this.now() - this.startedAt < this.startDelayMs && job.reason === 'scheduled') defer = 'engine starting up';
      else if (this.check('isBusy')) defer = this.cbError && this.cbError.isBusy ? `cannot tell whether the desk is busy (isBusy failed: ${String(this.cbError.isBusy).slice(0, 120)})` : 'brain cycle or order in flight';
      else if (this.settings().researchPauseOnBattery !== false && this.check('onBattery')) defer = 'on battery power (setting: pause heavy research on battery)';
    }
    if (defer) {
      // A light job may still run while a heavy one waits.
      const light = this.state.queue.find((j) => this.eligible(j) && !KINDS[j.kind].heavy);
      if (job.deferred !== defer) { job.deferred = defer; this.emitQueue(); }
      if (light) return this.run(light);
      return this.deferRetry();
    }
    this.run(job);
  }

  // Parameters filled in when the job starts, so they reflect the current settings and ledgers.
  paramsFor(job) {
    const p = { ...job.params };
    const s = this.settings();
    const d = this.data();
    const orig = rerunOf(job);
    // A rerun uses exactly the settings the original job ran with (stored in its params).
    p.settings = orig && p.settings && typeof p.settings === 'object' ? p.settings
      : { ...Object.fromEntries(SIM_SETTINGS.filter((k) => s[k] != null).map((k) => [k, s[k]])), ...(p.settings || {}) };
    const idle = !!this.check('isIdle');
    delete p.reproductionOf;
    if (orig) p.reproductionOf = orig;
    if (job.kind === 'evolution') {
      const L = this.state.ledger.evolution;
      if (p.seed == null) p.seed = newSeed();
      if (p.pop == null) p.pop = idle ? 28 : 14;
      if (p.gens == null) p.gens = idle ? 8 : 5;
      if (p.rotation == null) p.rotation = L.rotation;
      const h = p.holdout && typeof p.holdout === 'object' ? p.holdout : {};
      const days = (v, lo, hi, d) => (Number.isFinite(+v) ? Math.max(lo, Math.min(hi, +v)) : d);
      if (orig && p.priorTrials != null && h.consumedTo != null) {
        // Exact reproduction: the original run's ledger counts and holdout boundary.
        p.priorFinalTests = +p.priorFinalTests || 0;
      } else {
        // The holdout boundary always comes from the ledger: a caller cannot reopen a used window.
        p.priorTrials = L.trials; p.priorFinalTests = L.finalTests;
        const minDays = days(h.minDays, 7, 60, 14);
        // A holdout is never asked to be shorter than the minimum it must have.
        p.holdout = { consumedTo: L.consumedTo, holdDays: Math.max(minDays, days(h.holdDays, 14, 90, 30)), minDays };
      }
    }
    if ((job.kind === 'model-retrain' || job.kind === 'recorded-replay') && p.seed == null) p.seed = newSeed();
    if (job.kind === 'walk-forward' && !p.strategies) p.strategies = (Array.isArray(d.strategies) ? d.strategies : []).slice(0, 20);
    return p;
  }

  async run(job) {
    this.running = job;
    job.status = 'running'; job.startedAt = this.now(); job.deferred = null; job.progress = null;
    this.save(); this.emitQueue();
    this.emit('job', { ...job });
    const spec = KINDS[job.kind];
    let result = null, error = null;
    const exec = async () => {
      if (job.kind === 'lesson-audit') return this.lessonAudit();
      if (job.kind === 'memory-outcomes') {
        const records = this.outcomeCandidates();
        if (!records.length) return { skipped: true, reason: 'no records waiting for outcomes', summary: 'No memory records waiting for outcomes.' };
        job.params = { ...job.params, count: records.length };
        return this.runner.run(job.id, job.kind, { ...this.paramsFor(job), records }, (m) => this.onProgress(job, m), spec.timeoutMs);
      }
      const params = this.paramsFor(job);
      // Stored for exact reruns: seed, holdout, ledger counts, settings, and the strategies
      // re-validated (unless that list is too large to keep in the queue state).
      job.params = { ...params };
      if (params.strategies && JSON.stringify(params.strategies).length > 32 * 1024) job.params.strategies = undefined;
      return this.runner.run(job.id, job.kind, params, (m) => this.onProgress(job, m), spec.timeoutMs);
    };
    // The registry (when A08 is defined there) tracks A08's status, latency and errors for
    // this job. The job's own promise is what we wait for: the registry may report a
    // timeout earlier, but the result is only taken from the work itself.
    if (this.agentView() && typeof this.registry.task === 'function') {
      let work = null;
      let res;
      try {
        res = await this.registry.task(this.agentKey, job.kind, () => {
          work = exec();
          return work.then((r) => (r && r.summary ? String(r.summary).slice(0, 300) : job.kind));
        }, { force: isManual(job), timeoutMs: spec.timeoutMs + 60e3, reason: job.reason });
      } catch (e) { res = { ok: false, error: e.message }; }
      if (!work) {
        // The registry declined (A08 paused, disabled or busy since pump() checked): wait and retry.
        if (this.running !== job) return;
        this.running = null;
        Object.assign(job, { status: 'queued', startedAt: null, deferred: `A08 did not take the job: ${(res && (res.reason || res.error)) || 'unknown'}` });
        this.save(); this.emitQueue();
        return this.deferRetry();
      }
      try { result = await work; } catch (e) { error = e; }
    } else {
      try { result = await exec(); } catch (e) { error = e; }
    }
    if (this.running !== job) return;    // stopped meanwhile: the job was requeued
    this.running = null;
    job.finishedAt = this.now(); job.ms = job.finishedAt - job.startedAt;
    if (error) {
      job.status = 'failed';
      job.error = String(error.message || error).slice(0, 500);
      const f = this.state.failures[job.kind] || { count: 0 };
      this.state.failures[job.kind] = { count: f.count + 1, at: job.finishedAt, error: job.error };
      this.log('error', `${job.kind} failed: ${job.error}`);
      this.safeAudit('research', { job: job.id, kind: job.kind, status: 'failed', error: job.error, ms: job.ms });
      this.emit('job-error', { job: { ...job }, error: job.error });
    } else {
      job.status = result && result.skipped === true ? 'skipped' : 'done';
      delete this.state.failures[job.kind];
      try { this.handleResult(job, result); } catch (e) { this.log('error', `${job.kind}: result handling failed: ${e.message}`); }
    }
    // A reproduction of an old run is not the periodic run on current data.
    if (KINDS[job.kind] && !KINDS[job.kind].onDemand && job.status !== 'failed' && !rerunOf(job)) this.state.lastRun[job.kind] = job.finishedAt;
    this.state.queue = this.state.queue.filter((j) => j !== job);
    this.state.history.push({ ...job, progress: undefined });
    if (this.state.history.length > 300) this.state.history.splice(0, this.state.history.length - 300);
    this.save(); this.emitQueue();
    if (job.status === 'done' && DATASET_KINDS.has(job.kind)) this.writePins();
    this.emit('job', { ...job });
    const w = this.waiters.get(job.id);
    if (w) { this.waiters.delete(job.id); for (const x of w) job.status === 'failed' ? x.reject(new Error(job.error)) : x.resolve(this.result(job.id) || result); }
    setImmediate(() => this.pump());
  }

  onProgress(job, msg) {
    job.progress = String(msg).slice(0, 240);
    this.emit('progress', { id: job.id, kind: job.kind, msg: job.progress });
  }

  // ---------------------------------------------------------------- snapshot retention
  // Tells the worker which dataset snapshots must outlive the "most recent few" rule so the
  // jobs that matter stay reproducible (REPRO-1): evolution, model and manual backtest runs
  // for SNAPSHOT_PIN_DAYS, and any job behind a proposal (pending ones until decided).
  writePins() {
    const since = this.now() - SNAPSHOT_PIN_DAYS * 24 * HOUR;
    const pending = new Set(this.state.proposals.filter((p) => p.status === 'pending').map((p) => p.job));
    const decided = new Set(this.state.proposals.filter((p) => p.status === 'approved').map((p) => p.job));
    const pins = [];
    for (const j of this.state.history) {
      const snap = j.result && j.result.dataset && j.result.dataset.snapshot;
      if (!snap || j.status !== 'done') continue;
      const recent = (j.finishedAt || 0) >= since;
      if (pending.has(j.id) || (recent && (PIN_KINDS.has(j.kind) || decided.has(j.id)))) pins.push({ hash: snap, job: j.id, kind: j.kind, t: j.finishedAt || 0 });
    }
    try {
      const dir = path.join(this.dir, 'datasets');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'pins.json');
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ v: 1, at: this.now(), pins }));
      fs.renameSync(`${file}.tmp`, file);
    } catch (e) { this.log('error', `cannot write the snapshot pin list: ${e.message}`); }
    return pins;
  }

  // ---------------------------------------------------------------- results
  storeResult(job, result) {
    const file = path.join(this.resultsDir, `${job.id}.json`);
    try {
      fs.writeFileSync(file, JSON.stringify({ job: { id: job.id, kind: job.kind, t: job.t, startedAt: job.startedAt, finishedAt: job.finishedAt, ms: job.ms, params: job.params }, ...result }));
    } catch (e) { this.log('error', `cannot store result ${job.id}: ${e.message}`); }
    // Keep the 30 most recent result files per kind.
    try {
      const mine = fs.readdirSync(this.resultsDir).filter((f) => f.startsWith(job.kind + '-')).sort();
      for (const f of mine.slice(0, Math.max(0, mine.length - 30))) fs.unlinkSync(path.join(this.resultsDir, f));
    } catch { /* retention is best effort */ }
  }

  handleResult(job, r) {
    r = r || {};
    const m = r.manifest || null;
    const orig = rerunOf(job);
    if (orig) {
      // Compare with the original run: same fingerprint = reproduced exactly.
      const o = this.result(orig);
      r.reproductionOf = orig;
      r.reproduced = o && o.fingerprint && r.fingerprint ? o.fingerprint === r.fingerprint : null;
      const how = r.reproduced === true ? 'reproduced exactly' : r.reproduced === false ? 'DID NOT reproduce (results differ)' : 'could not be compared (original result missing)';
      r.summary = `Rerun of ${orig}: ${how}. ${r.summary || ''}`.trim();
    }
    job.result = {
      summary: r.summary ? String(r.summary).slice(0, 600) : null, file: `${job.id}.json`,
      dataset: m ? { hash: m.hash, snapshot: m.snapshot, complete: m.complete, coverage: m.coverage, members: m.universe && m.universe.members, range: m.range } : null,
      seed: r.seed ?? null, skipped: r.skipped === true ? r.reason || true : undefined,
      fingerprint: r.fingerprint || null, ...(orig ? { reproductionOf: orig, reproduced: r.reproduced } : {}),
    };
    this.storeResult(job, r);
    if (r.skipped === true) { this.safeAudit('research', { job: job.id, kind: job.kind, status: 'skipped', reason: r.reason || null }); return; }
    const evidence = [];
    if (m) {
      evidence.push(`dataset ${String(m.hash).slice(0, 12)}${m.complete ? '' : ' (INCOMPLETE coverage)'}`);
      evidence.push(`${m.universe.mode === 'point-in-time' ? 'point-in-time universe' : 'fixed universe'}, ${m.universe.members} coins, ${m.range.tradeableDays} days to ${new Date(m.range.end).toISOString().slice(0, 13)}:00Z`);
      evidence.push(`coverage: 1h bars ${(m.coverage.bars1h * 100).toFixed(1)}%, funding ${(m.coverage.funding * 100).toFixed(1)}%, intrabar hours ${(m.coverage.intrabarHours * 100).toFixed(1)}%`);
    }
    if (r.seed != null) evidence.push(`seed ${r.seed}`);
    if (orig) evidence.push(`reproduction of ${orig}: ${r.reproduced === true ? 'identical' : r.reproduced === false ? 'different' : 'not compared'}`);
    evidence.push(`result file research/results/${job.id}.json`);
    // Computed statistics are verified facts; the summary text is generated from them.
    this.remember({ kind: 'research', source: 'A08 Strategy Research', agent: 'A08', asset: null, confidence: 1, text: `[${job.kind}] ${r.summary || 'completed'}`, evidence, conditions: { job: job.kind, jobId: job.id }, verified: true });
    this.safeAudit('research', { job: job.id, kind: job.kind, status: 'done', ms: job.ms, summary: job.result.summary, dataset: job.result.dataset && job.result.dataset.hash, seed: r.seed ?? null, ...(orig ? { reproductionOf: orig, reproduced: r.reproduced } : {}) });
    // A reproduction never acts: no sandbox change, proposal, ledger update or model swap.
    const handler = orig ? null : {
      'model-retrain': () => this.onModel(job, r),
      evolution: () => this.onEvolution(job, r),
      'walk-forward': () => this.onWalkForward(job, r),
      'recorded-replay': () => this.onReplay(job, r),
      'memory-outcomes': () => this.onOutcomes(job, r),
      'lesson-audit': () => this.onLessonAudit(job, r),
    }[job.kind];
    if (handler) handler();
    this.emit('result', { job: { id: job.id, kind: job.kind, status: job.status, finishedAt: job.finishedAt, result: job.result }, result: r });
    if (this.registry && typeof this.registry.observe === 'function' && KINDS[job.kind].heavy) {
      try { this.registry.observe(this.agentKey, { summary: String(r.summary || job.kind).slice(0, 300), evidence: evidence.slice(0, 3), observed: true }); } catch { /* registry optional */ }
    }
  }

  remember(rec) {
    if (!this.memory || typeof this.memory.add !== 'function') return null;
    try { return this.memory.add(rec); } catch (e) { this.log('error', `memory write failed: ${e.message}`); return null; }
  }

  safeAudit(type, data) {
    if (!this.audit || typeof this.audit.write !== 'function') return;
    try { this.audit.write(type, { agent: 'A08', ...data }); } catch (e) { this.log('error', `audit write failed: ${e.message}`); }
  }

  sandbox(ev) {
    this.safeAudit('research', { sandbox: ev.action, target: ev.id, reason: ev.reason });
    this.emit('sandbox', ev);
  }

  // A proposal is created once per target while one is pending.
  propose({ kind, target, summary, evidence = [], oos = {}, action, job }) {
    const dup = this.state.proposals.find((p) => p.status === 'pending' && p.kind === kind && p.target === target);
    if (dup) return dup;
    const p = { id: newId('prop'), t: this.now(), kind, target, summary: String(summary).slice(0, 600), evidence: evidence.slice(0, 12), oos, action, status: 'pending', job };
    this.state.proposals.push(p);
    if (this.state.proposals.length > 200) this.state.proposals.splice(0, this.state.proposals.length - 200);
    this.save();
    this.safeAudit('proposal', { id: p.id, kind, target, summary: p.summary, status: 'pending', job });
    this.remember({ kind: 'research', source: 'A08 Strategy Research', agent: 'A08', asset: null, confidence: 1, text: `Proposal (${kind}): ${p.summary}`, evidence: p.evidence, conditions: { proposal: p.id }, verified: true });
    this.emit('proposal', { ...p });
    this.emit('proposals', this.proposals());
    return p;
  }

  // The user's decision (AI Command Center). The integration applies approved actions.
  decide(id, approve, by = 'user') {
    const p = this.state.proposals.find((x) => x.id === id);
    if (!p) throw new Error('proposal not found');
    if (p.status !== 'pending') throw new Error(`proposal already ${p.status}`);
    p.status = approve ? 'approved' : 'rejected';
    p.decidedAt = this.now(); p.decidedBy = String(by).slice(0, 40);
    this.save(true);
    this.writePins();
    this.safeAudit('proposal', { id: p.id, kind: p.kind, target: p.target, status: p.status, by: p.decidedBy });
    this.emit('proposal-decided', { ...p });
    this.emit('proposals', this.proposals());
    return { ...p };
  }

  // RV-1: what approving actually changed (engine.applyProposal's answer) is kept on the proposal,
  // so the decided row can say "recorded only, nothing changed" instead of a bare APPROVED.
  noteApplied(id, applied) {
    const p = this.state.proposals.find((x) => x.id === id);
    if (!p || !applied || typeof applied !== 'object') return null;
    p.applied = { applied: applied.applied === true, note: String(applied.note || '').slice(0, 400) };
    this.save(true);
    this.emit('proposals', this.proposals());
    return { ...p };
  }

  onModel(job, r) {
    this.state.ledger.model.recorderHoursAtTrain = ((this.data().recorder || {}).hours) || 0;
    this.state.ledger.model.lastTrainedAt = job.finishedAt;
    this.emit('model', r.model);
    const prev = this.data().model;
    if (r.gate && r.gate.validated) {
      this.sandbox({ action: 'promote', id: 'model', model: r.model, reason: r.summary, job: job.id });
      this.propose({
        kind: 'model-in-brain-digest', target: 'model', job: job.id, summary: `Let the lead desk's brain see the validated model score. ${r.summary}`,
        evidence: r.gate.checks.map((c) => `${c.name}: ${typeof c.value === 'number' ? c.value.toFixed(4) : c.value} (${c.limit})`),
        oos: { from: r.oosFrom, sims: { returnPct: r.sims.model.returnPct, spread: r.sims.model.spread.returnPct, trades: r.sims.model.trades }, accuracy: r.validation.accuracy, baseRate: r.validation.majorityAccuracy, ic: r.validation.ic, nullP: r.validation.null.p },
        action: { type: 'use-model-in-digest', model: r.model },
      });
    } else if (prev && prev.validated) {
      this.sandbox({ action: 'retire', id: 'model', reason: `retrained model failed validation: ${r.gate ? r.gate.checks.filter((c) => !c.pass).map((c) => c.name).join('; ') : 'no gate'}`, job: job.id });
    }
  }

  onEvolution(job, r) {
    const L = this.state.ledger.evolution;
    L.trials = r.cumulativeTrials || L.trials;
    L.rotation = ((r.rotation || 0) + 1) % ((r.folds && r.folds.length) || 4);
    L.runs = (L.runs || 0) + 1;
    if (r.holdout && r.holdout.used) { L.consumedTo = Math.max(L.consumedTo || 0, r.holdout.to); L.finalTests = r.finalTests; }
    this.emit('evolution', r);
    if (r.promoted) {
      this.sandbox({ action: 'promote', id: 'evolved', genome: r.genome, reason: r.verdict, job: job.id, seed: r.seed });
      this.propose({
        kind: 'adopt-evolved-champion', target: 'lead', job: job.id, summary: `Adopt the evolved champion's parameters for the lead desk. ${r.verdict}`,
        evidence: r.checks.map((c) => `${c.name}: ${typeof c.value === 'number' ? c.value.toFixed(4) : c.value} (${c.limit})`),
        oos: { holdout: r.holdout, test: r.test && { returnPct: r.test.returnPct, spread: r.test.spread, trades: r.test.trades }, baseline: r.baseTest && { returnPct: r.baseTest.returnPct }, deflated: r.deflated, seed: r.seed },
        action: { type: 'adopt-genome', genome: r.genome },
      });
    }
  }

  onWalkForward(job, r) {
    for (const v of r.verdicts || []) {
      if (v.verdict === 'error') this.log('warn', `walk-forward could not re-test ${v.name || v.id}: ${v.note || 'unknown error'}`);
      const span = () => `over ${((v.to - v.from) / 864e5).toFixed(0)} days since ${isoDay(v.from)}`;
      const stats = () => [`daily-return t ${v.dailyT == null ? 'n/a' : v.dailyT.toFixed(2)}`, `trades per phase ${v.trades.toFixed(0)}`, `max drawdown ${v.maxDD.toFixed(1)}%`];
      if (v.retired) {
        // RV-2: a retired strategy keeps being re-tested. One that holds again comes back: a
        // sandbox book at once, the lead desk's rules through a proposal. One that still fails
        // (or is inconclusive) stays retired, with no second retirement.
        if (v.verdict !== 'holds') continue;
        const back = `${v.name} made ${v.returnPct >= 0 ? '+' : ''}${v.returnPct.toFixed(2)}% (mean of ${v.phaseCount} phases, ${v.positivePhases} profitable) ${span()}`;
        if (v.lead) this.proposeLead({ kind: 'reinstate-lead-strategy', target: v.id, job: job.id, summary: `Let the lead desk use ${v.name} again: ${back}.`, evidence: stats(), oos: { from: v.from, to: v.to, returnPct: v.returnPct, spread: v.spread }, action: { type: 'reinstate-strategy', id: v.id, lead: true } });
        else this.sandbox({ action: 'promote', id: v.id, reason: `re-test holds: ${back}`, job: job.id, reinstated: true });
        continue;
      }
      if (v.verdict !== 'fails') continue;
      const why = `${v.name} lost ${Math.abs(v.returnPct).toFixed(2)}% (mean of ${v.phaseCount} phases, ${v.positivePhases} profitable) ${span()}`;
      if (v.lead) {
        this.proposeLead({ kind: 'retire-lead-strategy', target: v.id, job: job.id, summary: `Stop using ${v.name} on the lead desk: ${why}.`, evidence: stats(), oos: { from: v.from, to: v.to, returnPct: v.returnPct, spread: v.spread }, action: { type: 'retire-strategy', id: v.id, lead: true } });
      } else this.sandbox({ action: 'retire', id: v.id, reason: `${why} (daily-return t ${v.dailyT == null ? 'n/a' : v.dailyT.toFixed(2)})`, job: job.id });
    }
  }

  // Walk-forward repeats every few hours on nearly the same window. A lead-strategy proposal the
  // user rejected is therefore not filed again for LEAD_REPROPOSE_DAYS (it would only repeat the
  // evidence they already declined); the verdict itself still shows in the job's result.
  proposeLead(p) {
    const since = this.now() - LEAD_REPROPOSE_DAYS * DAY;
    const no = this.state.proposals.find((x) => x.kind === p.kind && x.target === p.target && x.status === 'rejected' && (x.decidedAt || 0) >= since);
    if (no) { this.log('info', `${p.kind} for ${p.target} not filed again: you rejected the same proposal on ${isoDay(no.decidedAt)} (it can be filed again ${LEAD_REPROPOSE_DAYS} days after that)`); return null; }
    return this.propose(p);
  }

  onReplay(job, r) {
    for (const k of r.significant || []) {
      const s = r.signals[k];
      this.propose({ kind: 'signal-evidence', target: k, job: job.id, summary: `The recorded ${k} signal predicted 4h moves on ${s.periods} non-overlapping periods (IC ${s.icMean.toFixed(3)}, Bonferroni p ${s.pBonferroni.toFixed(3)}). Consider giving it weight on the lead desk.`, evidence: [r.method], oos: s, action: { type: 'review-signal-weight', signal: k } });
    }
  }

  // ---------------------------------------------------------------- in-process jobs
  // Memory records old enough for every horizon (24h) to have closed, at most 30 days old,
  // still without an outcome. Records that could not be priced 3 times are left alone.
  outcomeCandidates() {
    if (!this.memory || typeof this.memory.recent !== 'function') return [];
    const now = this.now();
    let recs = [];
    try { recs = this.memory.recent({ kind: OUTCOME_KINDS, hasOutcome: false, since: now - 30 * 24 * HOUR, until: now - 25 * HOUR }, 2000) || []; }
    catch (e) { this.log('warn', `memory.recent failed: ${e.message}`); return []; }
    const tries = this.state.outcomeTries || {};
    const kinds = new Set(OUTCOME_KINDS);
    return recs.map((x) => (x && x.record) || x)
      .filter((x) => x && x.id && x.asset && kinds.has(x.kind) && !x.outcome && Number.isFinite(+x.t) && x.t <= now - 25 * HOUR && x.t >= now - 30 * 24 * HOUR && (tries[x.id] || 0) < OUTCOME_MAX_TRIES)
      .slice(0, 500).map((x) => ({ id: x.id, asset: x.asset, t: x.t, dir: (x.conditions && (x.conditions.dir || x.conditions.side)) || x.dir || x.side || null }));
  }

  onOutcomes(job, r) {
    let n = 0;
    for (const o of r.outcomes || []) {
      try { this.memory.setOutcome(o.id, o.outcome); n++; } catch (e) { this.log('warn', `setOutcome ${o.id} failed: ${e.message}`); }
    }
    // Count pricing failures per record so an unpriceable record is not retried every hour forever.
    const tries = this.state.outcomeTries || (this.state.outcomeTries = {});
    for (const f of r.failed || []) tries[f.id] = (tries[f.id] || 0) + 1;
    const ids = Object.keys(tries);
    if (ids.length > 5000) for (const id of ids.slice(0, ids.length - 5000)) delete tries[id];
    job.result.applied = n;
    job.result.failed = (r.failed || []).length;
  }

  // Deterministic lesson statistics; retiring a lesson changes the lead desk's prompt, so it is a proposal.
  async lessonAudit() {
    const lessons = (this.data().lessons || []).filter((l) => l && l.status !== 'retired');
    const rows = [];
    for (const l of lessons) {
      const n = +l.uses || 0;
      if (n < 8) continue;
      const wins = +l.wins || 0, avgR = (+l.sumR || 0) / n;
      const z = (wins - n / 2) / Math.sqrt(n / 4);
      rows.push({ lid: l.lid, uses: n, wins, winRate: wins / n, avgR, z, verdict: avgR < -0.15 && z <= -1.64 ? 'retire' : avgR > 0.15 && z >= 1.64 ? 'supported' : 'unproven' });
    }
    let extra = null;
    if (typeof this.handlers['lesson-audit'] === 'function') {
      try { extra = await this.handlers['lesson-audit']({ lessons, stats: rows }); } catch (e) { extra = { error: e.message }; this.log('warn', `lesson-audit handler failed: ${e.message}`); }
    }
    const retire = rows.filter((x) => x.verdict === 'retire');
    return {
      lessons: lessons.length, tested: rows.length, stats: rows, retire: retire.map((x) => x.lid), extra,
      method: 'per lesson: win rate vs 50% (normal approximation, one-sided 5%) and average R over at least 8 applications',
      summary: `Lesson audit: ${lessons.length} active, ${rows.length} with 8+ uses; ${retire.length} significantly losing, ${rows.filter((x) => x.verdict === 'supported').length} significantly helpful.${extra && extra.summary ? ' ' + String(extra.summary).slice(0, 200) : ''}`,
    };
  }

  onLessonAudit(job, r) {
    for (const lid of r.retire || []) {
      const s = r.stats.find((x) => x.lid === lid);
      this.propose({ kind: 'retire-lesson', target: String(lid), job: job.id, summary: `Retire lesson #${lid}: applied ${s.uses} times, ${(s.winRate * 100).toFixed(0)}% wins, average ${s.avgR.toFixed(2)}R.`, evidence: [r.method, `z ${s.z.toFixed(2)}`], oos: s, action: { type: 'retire-lesson', lid } });
    }
  }
}

module.exports = { ResearchScheduler, WorkerRunner, KINDS, SNAPSHOT_RETENTION, EVO_MIN_HOLDOUT_DAYS };

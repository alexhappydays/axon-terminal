'use strict';
// AgentRegistry: the single source of truth for what each agent is doing.
//
// Every status, task, latency, cost, signal and observation shown in the UI comes from here and
// is only ever set by real code paths (a scheduled run, an explicit task() call, trackLLM() after
// a real API response). Nothing here generates activity on its own.
//
// Guarantees:
// - One agent never runs two units of work at once: overlapping run/task calls are skipped and counted.
// - Errors are never swallowed: each one is recorded (last 30, with time), logged through `log`,
//   and reflected in status until the next success.
// - Timeouts (AG-07): work that passes its limit is reported failed and its signal is aborted. If it
//   then stops with an error, the agent stays in error. If it completes all the same, the agent is
//   shown slow (idle, last task ok with `slow: true`), never ERROR: the timeout stays in the error
//   history, marked as finished late. An agent may give a longer limit for its first successful run
//   (`firstTimeoutMs`: a cold start loads everything, later runs only what changed).
// - Pause, frequency and permissions are persisted through the provided store and restored on define().
// - 'update' events are throttled (default 500 ms, leading + trailing edge).
// - A throwing event listener (e.g. an IPC push to a closed window) never corrupts agent state:
//   every emit goes through _emitSafe, which logs the listener failure and carries on.
const { EventEmitter } = require('events');

const STATUSES = ['idle', 'running', 'paused', 'error', 'disabled'];
const DIRS = ['long', 'short', 'neutral'];
const MAX_ERRORS = 30, MAX_SIGNALS = 100, MAX_OBS = 100, LAT_WINDOW = 50;
const LIST_TAIL = 10;          // signals/observations per agent included in list() (get() returns all)
const LIST_EVIDENCE = 6, LIST_EVIDENCE_LEN = 200, LIST_ERRORS = 5;
// Node timers overflow above 2^31-1 ms (~24.8 days) and then fire after 1 ms, so every schedule
// and timeout is bounded. 7 days is the longest settable frequency.
const MAX_TIMER_MS = 2147483647;
const MAX_FREQ_MS = 7 * 86400e3;
const MAX_TIMEOUT_MS = 24 * 3600e3;

const str = (x, max) => String(x == null ? '' : x).slice(0, max);
const errMsg = (e) => str(e && e.message ? e.message : e, 300) || 'unknown error';

class AgentRegistry extends EventEmitter {
  /**
   * @param {object} o
   * @param {{ load(name, def), save(name, data) }} [o.store] persistence for pause/freq/permissions
   * @param {string} [o.storeKey='agents']
   * @param {(level: 'info'|'warn'|'error', msg: string, agentKey?: string) => void} [o.log]
   * @param {number} [o.throttleMs=500]
   * @param {() => number} [o.now]
   */
  constructor({ store = null, storeKey = 'agents', log = null, throttleMs = 500, now = Date.now } = {}) {
    super();
    this.store = store;
    this.storeKey = storeKey;
    this.logFn = log;
    this.throttleMs = throttleMs;
    this.now = now;
    this.agents = new Map();
    this.started = false;
    this.persisted = {};
    if (store) {
      try { this.persisted = store.load(storeKey, {}) || {}; }
      catch (e) { this.persisted = {}; this.log('error', `agent settings could not be loaded: ${errMsg(e)}`); }
    }
    this._emitTimer = null;
    this._lastEmit = 0;
    this._dirty = false;
    this._seq = 0;
  }

  log(level, msg, key) {
    if (this.logFn) { try { this.logFn(level, msg, key); } catch { /* logging must not break agents */ } }
  }

  // ---------------------------------------------------------------- definition
  define(spec) {
    const { id, key, name, role = '', sources = [], freqMs = null, minFreqMs = null, llm = false, run = null, timeoutMs = 5 * 60e3, firstTimeoutMs = null, startDelayMs = null } = spec || {};
    if (!key || typeof key !== 'string') throw new TypeError('agent key required');
    if (this.agents.has(key)) throw new Error(`agent ${key} already defined`);
    if (run != null && typeof run !== 'function') throw new TypeError(`agent ${key}: run must be a function`);
    const p = this.persisted[key] || {};
    const minF = Number.isFinite(minFreqMs) && minFreqMs > 0 ? minFreqMs : null;
    const baseFreq = Number.isFinite(freqMs) && freqMs > 0 ? freqMs : null;
    const a = {
      id: str(id || key, 8), key, name: str(name || key, 60), role: str(role, 300),
      sources: Array.isArray(sources) ? sources.map((s) => str(s, 80)) : [],
      llm: !!llm, run, timeoutMs: clampTimeout(timeoutMs, 5 * 60e3),
      // Limit until the first successful run (never shorter than the steady-state limit); null: none.
      firstTimeoutMs: Number.isFinite(firstTimeoutMs) && firstTimeoutMs > 0 ? Math.max(clampTimeout(firstTimeoutMs, 0), clampTimeout(timeoutMs, 5 * 60e3)) : null,
      defaultFreqMs: baseFreq, minFreqMs: minF,
      freqMs: baseFreq ? clampFreq(Number.isFinite(p.freqMs) ? p.freqMs : baseFreq, minF) : null,
      startDelayMs: Number.isFinite(startDelayMs) ? Math.max(0, Math.min(MAX_FREQ_MS, startDelayMs)) : null,
      paused: !!p.paused,
      disabledReason: null,
      permissions: normPerms(p.permissions),
      busy: false, busyTask: null, busySince: 0, ctrl: null,
      status: 'idle', task: null, lastTask: null, lastError: null,
      nextRunAt: null, timer: null,
      runs: 0, okRuns: 0, failed: 0, skipped: 0, slow: 0,
      errors: [], latencies: [], lastLatency: null,
      cost: { calls: 0, inTok: 0, outTok: 0, usd: 0 },
      signals: [], observations: [],
      // AG-03: what the owner's permissions stopped (signals not published, orders refused).
      blocked: { signals: 0, intents: 0, last: null }, blockedSeen: new Set(),
      lastRunAt: null,
    };
    a.status = a.paused ? 'paused' : 'idle';
    this.agents.set(key, a);
    if (this.started) this._schedule(a, this._initialDelay(a));
    this._touch();
    return this.get(key);
  }

  _agent(key) {
    const a = this.agents.get(key);
    if (!a) throw new Error(`unknown agent ${key}`);
    return a;
  }

  // Every event goes through here: a listener that throws is logged and never breaks agent state.
  _emitSafe(event, payload) {
    try { this.emit(event, payload); }
    catch (e) { this.log('error', `agent '${event}' listener failed: ${errMsg(e)}`, payload && payload.key); }
  }

  // ---------------------------------------------------------------- lifecycle
  start() {
    if (this.started) return;
    this.started = true;
    let i = 0;
    for (const a of this.agents.values()) this._schedule(a, this._initialDelay(a, i++));
    this._touch();
  }

  stop() {
    this.started = false;
    for (const a of this.agents.values()) {
      clearTimeout(a.timer); a.timer = null; a.nextRunAt = null;
      if (a.ctrl) a.ctrl.abort(new Error('registry stopped'));
    }
    clearTimeout(this._emitTimer); this._emitTimer = null;
    this._flushEmit();
  }

  // Stagger first runs so nine agents do not all hit the network in the same second.
  _initialDelay(a, i = this.agents.size) {
    if (Number.isFinite(a.startDelayMs)) return a.startDelayMs;
    return Math.min(a.freqMs || 0, 1000 + i * 1500);
  }

  _schedule(a, delay) {
    clearTimeout(a.timer); a.timer = null; a.nextRunAt = null;
    if (!this.started || !a.run || !a.freqMs || a.paused || a.disabledReason) return;
    const ms = Math.min(MAX_TIMER_MS, Math.max(0, delay == null ? a.freqMs : delay));
    a.nextRunAt = this.now() + ms;
    a.timer = setTimeout(() => { a.timer = null; a.nextRunAt = null; this._runScheduled(a); }, ms);
    if (a.timer.unref) a.timer.unref();
  }

  async _runScheduled(a) {
    try { await this._execRun(a, 'schedule'); }
    catch (e) { this.log('error', `${a.name} scheduled run failed unexpectedly: ${errMsg(e)}`, a.key); }
    finally {
      // Always reschedule, whatever happened above, so an agent can never silently stop.
      if (this.started) this._schedule(a, a.freqMs);
      this._touch();
    }
  }

  // Runs the agent's own run() under task discipline.
  async _execRun(a, reason) {
    if (!a.run) return { ok: false, skipped: true, reason: 'no run function' };
    return this.task(a.key, 'cycle', (ctx) => a.run(ctx), { reason, force: reason === 'manual' });
  }

  // ---------------------------------------------------------------- controls
  pause(key) {
    const a = this._agent(key);
    if (a.paused) return this.get(key);
    a.paused = true;
    clearTimeout(a.timer); a.timer = null; a.nextRunAt = null;
    if (!a.busy && !a.disabledReason) a.status = 'paused';
    this._persist(); this.log('info', `${a.name} paused`, key); this._touch();
    return this.get(key);
  }

  resume(key) {
    const a = this._agent(key);
    if (!a.paused) return this.get(key);
    a.paused = false;
    if (!a.busy && !a.disabledReason) a.status = a.lastError && a.lastTask && !a.lastTask.ok ? 'error' : 'idle';
    this._schedule(a, 0 < (a.freqMs || 0) ? Math.min(a.freqMs, 2000) : null);
    this._persist(); this.log('info', `${a.name} resumed`, key); this._touch();
    return this.get(key);
  }

  setFreq(key, ms) {
    const a = this._agent(key);
    if (!a.defaultFreqMs) throw new Error(`${a.name} is event-driven and has no schedule`);
    if (!Number.isFinite(ms) || ms <= 0) throw new TypeError('frequency must be a positive number of milliseconds');
    if (ms > MAX_FREQ_MS) throw new TypeError(`frequency must be at most ${MAX_FREQ_MS / 86400e3} days (pause the agent to stop it)`);
    a.freqMs = clampFreq(ms, a.minFreqMs);
    if (a.timer) this._schedule(a, a.freqMs);
    this._persist(); this.log('info', `${a.name} frequency set to ${Math.round(a.freqMs / 1000)} s`, key); this._touch();
    return this.get(key);
  }

  setPermissions(key, perms) {
    const a = this._agent(key);
    a.permissions = normPerms(perms, true);
    this._persist(); this.log('info', `${a.name} permissions updated`, key); this._touch();
    return this.get(key);
  }

  // AG-03: permissions are enforced here, centrally, not left to each agent to remember:
  // - signal(): a signal for an asset outside the agent's list is not published (see signal()).
  // - intentBlock(): the execution engine asks before every agent order; an order attributed to an
  //   agent that may not act on its asset or strategy (paper book) is refused with this reason.
  // Closing a position and cancelling an order are never blocked: they only reduce risk.
  _noteBlocked(a, kind, what, reason) {
    a.blocked[kind]++;
    a.blocked.last = { t: this.now(), kind, what: str(what, 60), reason: str(reason, 200) };
    const k = `${kind}:${what}`;
    if (!a.blockedSeen.has(k)) {     // logged once per agent and asset/strategy; the count keeps running
      if (a.blockedSeen.size < 500) a.blockedSeen.add(k);
      this.log('warn', `${a.name}: ${reason}`, a.key);
    }
    this._touch();
  }

  /**
   * Reason an order must be refused under the agents' permissions, or null when it is allowed.
   * intent: { agentIds: ['A09', ...] (agent ids or keys), asset, strategyId }. Ids that are not
   * registered agents ('USER', 'rules') have no permissions and are not checked here.
   */
  intentBlock(intent) {
    const I = intent || {};
    for (const id of Array.isArray(I.agentIds) ? I.agentIds : []) {
      const want = String(id);
      const a = this.agents.get(want) || [...this.agents.values()].find((x) => x.id === want);
      if (!a) continue;
      const p = a.permissions;
      let reason = null, what = null;
      if (I.asset != null && p.assets !== 'all' && !p.assets.includes(I.asset)) { what = I.asset; reason = `agent permissions: ${a.id} ${a.name} is not allowed to act on ${str(I.asset, 24)} (allowed assets: ${p.assets.slice(0, 12).join(', ') || 'none'})`; }
      else if (I.strategyId != null && p.strategies !== 'all' && !p.strategies.includes(I.strategyId)) { what = I.strategyId; reason = `agent permissions: ${a.id} ${a.name} is not allowed to trade strategy ${str(I.strategyId, 40)} (allowed strategies: ${p.strategies.slice(0, 12).join(', ') || 'none'})`; }
      if (reason) { this._noteBlocked(a, 'intents', what, reason); return reason; }
    }
    return null;
  }

  /** True when the agent may act on this asset / strategy. */
  allowed(key, { asset, strategy } = {}) {
    const p = this._agent(key).permissions;
    if (asset != null && p.assets !== 'all' && !p.assets.includes(asset)) return false;
    if (strategy != null && p.strategies !== 'all' && !p.strategies.includes(strategy)) return false;
    return true;
  }

  /** Marks an agent disabled with a visible reason (e.g. "no Claude API key"), or re-enables it with null. */
  // Re-enabling an agent that is not disabled is a no-op (no status reset, no early run).
  setDisabled(key, reason) {
    const a = this._agent(key);
    const next = reason ? str(reason, 200) : null;
    if (next === a.disabledReason) return this.get(key);
    const wasDisabled = !!a.disabledReason;
    a.disabledReason = next;
    if (next) {
      clearTimeout(a.timer); a.timer = null; a.nextRunAt = null;
      if (!a.busy) a.status = 'disabled';
      if (!wasDisabled) this.log('warn', `${a.name} disabled: ${next}`, key);
    } else {
      if (!a.busy) a.status = a.paused ? 'paused' : a.lastTask && !a.lastTask.ok ? 'error' : 'idle';
      this._schedule(a, Math.min(a.freqMs || 0, 2000));
      this.log('info', `${a.name} re-enabled`, key);
    }
    this._touch();
    return this.get(key);
  }

  /** Runs the agent's cycle immediately (also when paused: it is an explicit user action). */
  async runNow(key) {
    const a = this._agent(key);
    if (!a.run) return { ok: false, skipped: true, reason: `${a.name} has no runnable cycle` };
    const res = await this._execRun(a, 'manual');
    if (!res.skipped && this.started) this._schedule(a, a.freqMs); // restart the cadence from now
    return res;
  }

  // ---------------------------------------------------------------- work units
  /**
   * Wraps one unit of work for an agent. Never throws; resolves to
   *   { ok: true, value, ms, runId } | { ok: false, error, ms, runId } | { ok: false, skipped: true, reason }.
   * fn receives ctx { key, runId, reason, signal (AbortSignal: aborted on timeout or stop()), permissions,
   *   step(label) (updates the visible task label), emitSignal(s), observe(o), trackLLM(u), allowed(q), log(level, msg) }.
   * A string result (or `value.summary`) becomes lastTask.summary.
   * opts: { reason?, force? (run even if paused), timeoutMs? }
   */
  async task(key, name, fn, opts = {}) {
    const a = this.agents.get(key);
    const tname = str(name || 'task', 80);
    if (!a) { this.log('error', `task '${tname}' for unknown agent ${key}`); return { ok: false, skipped: true, reason: `unknown agent ${key}` }; }
    if (typeof fn !== 'function') { this.log('error', `task '${tname}' for ${a.name} has no work function`, key); return { ok: false, skipped: true, reason: 'no work function' }; }
    if (a.disabledReason) return this._skip(a, tname, `disabled: ${a.disabledReason}`);
    if (a.paused && !opts.force) return this._skip(a, tname, 'paused');
    if (a.busy) return this._skip(a, tname, `busy with ${a.busyTask}`);

    const runId = `${a.id}-${(this.now()).toString(36)}-${(++this._seq).toString(36)}`;
    const ctrl = new AbortController();
    a.busy = true; a.busyTask = tname; a.busySince = this.now(); a.ctrl = ctrl;
    a.status = 'running'; a.task = { name: tname, startedAt: a.busySince, runId, step: null, overdue: false };
    this._emitSafe('activity', { key, id: a.id, kind: 'start', name: tname, runId, t: a.busySince });
    this._touch();

    const ctx = {
      key, runId, reason: opts.reason || 'task', signal: ctrl.signal, permissions: a.permissions,
      step: (label) => { if (a.task && a.task.runId === runId) { a.task = { ...a.task, step: str(label, 120) }; this._touch(); } },
      emitSignal: (s) => this.signal(key, s),
      observe: (o) => this.observe(key, o),
      trackLLM: (u) => this.trackLLM(key, u),
      allowed: (q) => this.allowed(key, q),
      log: (level, msg) => this.log(level, msg, key),
    };

    const t0 = this.now();
    const timeoutMs = clampTimeout(opts.timeoutMs, a.firstTimeoutMs && a.okRuns === 0 ? a.firstTimeoutMs : a.timeoutMs);
    const work = Promise.resolve().then(() => fn(ctx));
    let timer = null;
    const outcome = await new Promise((resolve) => {
      work.then((value) => resolve({ ok: true, value }), (error) => resolve({ ok: false, error }));
      if (timeoutMs > 0) {
        timer = setTimeout(() => resolve({ ok: false, timedOut: true, error: new Error(`${tname} timed out after ${Math.round(timeoutMs / 1000)} s`) }), timeoutMs);
        if (timer.unref) timer.unref();
      }
    });
    clearTimeout(timer);
    if (!outcome.timedOut) return this._recordEnd(a, tname, runId, t0, outcome, ctx.reason, false);

    // Timed out: report the failure now and abort ctx.signal, but keep the agent busy (task flagged
    // overdue, visible in the UI) until the work really settles, so a run can never overlap another.
    ctrl.abort(outcome.error);
    const res = this._recordEnd(a, tname, runId, t0, outcome, ctx.reason, true);
    const release = (late) => {
      if (!a.task || a.task.runId !== runId) return;
      const total = this.now() - t0;
      const sec = (ms) => Math.round(ms / 1000);
      const over = `${sec(Math.max(0, total - timeoutMs))} s after its ${sec(timeoutMs)} s limit (${sec(total)} s in all)`;
      a.busy = false; a.busyTask = null; a.ctrl = null; a.task = null;
      if (late.ok) {
        // The work completed although it passed its limit: slow, not failed. Its results are real and
        // already published, so the card must not say ERROR until the next cycle.
        const v = late.value;
        const summary = typeof v === 'string' ? v : v && typeof v.summary === 'string' ? v.summary : '';
        a.failed = Math.max(0, a.failed - 1); a.okRuns++; a.slow++;
        const err = a.errors.find((e) => e.runId === runId);
        if (err) { err.late = true; err.msg = str(`${err.msg}; finished ${over}: slow, not failed`, 300); }
        if (a.lastError && a.lastError.runId === runId) a.lastError = null;
        a.lastLatency = total;
        if (a.latencies.length) a.latencies[a.latencies.length - 1] = total;
        a.lastTask = { name: tname, t: this.now(), ms: total, ok: true, slow: true, summary: str(`slow: finished ${over}${summary ? '. ' + summary : ''}`, 400), runId, reason: ctx.reason };
        a.status = a.disabledReason ? 'disabled' : a.paused ? 'paused' : 'idle';
        this.log('warn', `${a.name} ${tname} was slow: finished ${over}`, a.key);
        this._emitSafe('activity', { key: a.key, id: a.id, kind: 'end', name: tname, runId, ok: true, slow: true, ms: total, t: this.now() });
      } else {
        a.status = a.disabledReason ? 'disabled' : a.paused ? 'paused' : 'error';
        this.log('warn', `${a.name} ${tname} stopped ${over}: ${errMsg(late.error)}`, a.key);
      }
      this._touch();
    };
    work.then((value) => release({ ok: true, value }), (error) => release({ ok: false, error }));
    return res;
  }

  _recordEnd(a, tname, runId, t0, result, reason, timedOut) {
    const ms = this.now() - t0;
    a.runs++;
    a.lastRunAt = this.now();
    a.lastLatency = ms;
    a.latencies.push(ms); if (a.latencies.length > LAT_WINDOW) a.latencies.shift();
    let summary = '';
    if (result.ok) {
      const v = result.value;
      summary = typeof v === 'string' ? v : v && typeof v.summary === 'string' ? v.summary : '';
      a.okRuns++;
      a.lastError = null;
    } else {
      a.failed++;
      const msg = errMsg(result.error);
      summary = msg;
      const err = { t: this.now(), task: tname, msg, runId };
      a.errors.unshift(err); if (a.errors.length > MAX_ERRORS) a.errors.length = MAX_ERRORS;
      a.lastError = err;
      this.log(timedOut ? 'error' : 'warn', `${a.name} ${tname} failed: ${msg}`, a.key);
      this._emitSafe('error-recorded', { key: a.key, ...err });
    }
    a.lastTask = { name: tname, t: this.now(), ms, ok: result.ok, summary: str(summary, 400), runId, reason };
    if (timedOut) {
      // Stay busy (status running, task flagged overdue) until the work settles.
      a.status = 'running';
      a.task = { ...(a.task || {}), overdue: true };
    } else {
      a.busy = false; a.busyTask = null; a.ctrl = null; a.task = null;
      a.status = a.disabledReason ? 'disabled' : a.paused ? 'paused' : result.ok ? 'idle' : 'error';
    }
    this._emitSafe('activity', { key: a.key, id: a.id, kind: 'end', name: tname, runId, ok: result.ok, ms, t: this.now() });
    this._touch();
    return result.ok ? { ok: true, value: result.value, ms, runId } : { ok: false, error: errMsg(result.error), ms, runId };
  }

  _skip(a, tname, reason) {
    a.skipped++;
    this._emitSafe('activity', { key: a.key, id: a.id, kind: 'skip', name: tname, reason, t: this.now() });
    this._touch();
    return { ok: false, skipped: true, reason };
  }

  // ---------------------------------------------------------------- outputs
  // `failed: true` marks a call that was sent but did not produce a usable answer. It still counts
  // as a call and its (possibly non-zero) cost is added, and it is counted in cost.failed /
  // cost.failedUsd (present only once a failure happened) so the UI can show failed, billed calls.
  trackLLM(key, { model, inTok = 0, outTok = 0, usd = 0, failed = false, error = null } = {}) {
    const a = this._agent(key);
    a.cost.calls++;
    a.cost.inTok += finite(inTok);
    a.cost.outTok += finite(outTok);
    a.cost.usd = Math.round((a.cost.usd + finite(usd)) * 1e6) / 1e6;
    a.cost.lastModel = model ? str(model, 60) : a.cost.lastModel;
    if (failed) {
      a.cost.failed = (a.cost.failed || 0) + 1;
      a.cost.failedUsd = Math.round(((a.cost.failedUsd || 0) + finite(usd)) * 1e6) / 1e6;
      a.cost.lastFailure = { t: this.now(), code: error ? str(error, 40) : null, usd: finite(usd) };
    }
    this._touch();
    return a.cost;
  }

  /**
   * AG-05: books a gateway decision record for a call that FAILED after it was sent (refusal, cut
   * off at max_tokens, invalid JSON, broken stream, API error). Such a call can be billed, and its
   * caller only gets an exception, so it never reaches trackLLM(). Successful calls are tracked by
   * their callers: an ok record is ignored here, so nothing is ever counted twice.
   * The agent is found by the record's agent id or key ('A09', 'news', ...); callers that are not
   * agents (trade review, lesson audit, briefing) are booked to `fallbackKey`, exactly as their
   * successful calls are. Returns the agent's cost, or null when nothing was booked.
   */
  trackFailedLLM(rec, fallbackKey = 'orchestrator') {
    if (!rec || rec.ok) return null;
    const want = String(rec.agent || '');
    const a = this.agents.get(want) || [...this.agents.values()].find((x) => x.id === want) || this.agents.get(fallbackKey);
    if (!a) return null;
    const u = rec.usage || {};
    return this.trackLLM(a.key, { model: rec.model || rec.modelRequested, inTok: u.inTok, outTok: u.outTok, usd: rec.usd, failed: true, error: rec.error && rec.error.code });
  }

  signal(key, s = {}) {
    const a = this._agent(key);
    if (!s.asset || typeof s.asset !== 'string') throw new TypeError('signal.asset required');
    if (!DIRS.includes(s.dir)) throw new TypeError(`signal.dir must be one of ${DIRS.join('/')}`);
    const c = Number(s.confidence);
    if (!Number.isFinite(c)) throw new TypeError('signal.confidence must be a number 0..1');
    // AG-03: a signal for an asset the owner excluded for this agent is not published: it is not
    // stored, not emitted (so it cannot wake the orchestrator) and never reaches the brain digest.
    if (!this.allowed(key, { asset: s.asset })) {
      const reason = `signal for ${str(s.asset, 24)} not published: outside this agent's allowed assets (${a.permissions.assets.slice(0, 12).join(', ') || 'none'})`;
      this._noteBlocked(a, 'signals', s.asset, reason);
      return { blocked: true, asset: str(s.asset, 24), reason };
    }
    const rec = {
      id: `${a.id}-s-${this.now().toString(36)}-${(++this._seq).toString(36)}`,
      t: this.now(), agent: key, agentId: a.id,
      asset: str(s.asset, 24), dir: s.dir, confidence: Math.max(0, Math.min(1, c)),
      horizon: str(s.horizon, 40), summary: str(s.summary, 400),
      evidence: Array.isArray(s.evidence) ? s.evidence.slice(0, 12).map((e) => str(e, 300)) : [],
      invalidation: s.invalidation == null ? null : typeof s.invalidation === 'object'
        ? { price: Number.isFinite(Number(s.invalidation.price)) ? Number(s.invalidation.price) : null, rule: str(s.invalidation.rule, 200) }
        : str(s.invalidation, 200),
      runId: s.runId || (a.task && a.task.runId) || null,
    };
    a.signals.push(rec); if (a.signals.length > MAX_SIGNALS) a.signals.shift();
    this._emitSafe('signal', rec);
    this._touch();
    return rec;
  }

  observe(key, o = {}) {
    const a = this._agent(key);
    if (typeof o.observed !== 'boolean') throw new TypeError('observation.observed must be true (observed fact) or false (inference)');
    if (!o.summary) throw new TypeError('observation.summary required');
    const rec = {
      id: `${a.id}-o-${this.now().toString(36)}-${(++this._seq).toString(36)}`,
      t: this.now(), agent: key, agentId: a.id,
      asset: o.asset ? str(o.asset, 24) : null, summary: str(o.summary, 600),
      evidence: Array.isArray(o.evidence) ? o.evidence.slice(0, 12).map((e) => str(e, 300)) : [],
      observed: o.observed, source: o.source ? str(o.source, 80) : null,
      runId: o.runId || (a.task && a.task.runId) || null,
    };
    a.observations.push(rec); if (a.observations.length > MAX_OBS) a.observations.shift();
    this._emitSafe('observation', rec);
    this._touch();
    return rec;
  }

  // ---------------------------------------------------------------- views
  _view(a, full) {
    const lat = a.latencies.slice().sort((x, y) => x - y);
    const p50 = lat.length ? lat[Math.floor((lat.length - 1) / 2)] : null;
    const status = a.busy ? 'running' : a.disabledReason ? 'disabled' : a.paused ? 'paused' : a.status;
    // list() carries only the newest few records with trimmed evidence to keep the 'update' payload small.
    const lite = (r) => (full ? { ...r } : { ...r, evidence: r.evidence.slice(0, LIST_EVIDENCE).map((e) => e.slice(0, LIST_EVIDENCE_LEN)) });
    return {
      id: a.id, key: a.key, name: a.name, role: a.role,
      status: STATUSES.includes(status) ? status : 'idle',
      // Contract: `task` is the running task's name (with the current step); detail is in taskInfo.
      task: a.task ? (a.task.step ? `${a.task.name} · ${a.task.step}` : a.task.name) : null,
      taskInfo: a.task ? { ...a.task } : null,
      lastTask: a.lastTask ? { ...a.lastTask } : null,
      freqMs: a.freqMs, minFreqMs: a.minFreqMs, defaultFreqMs: a.defaultFreqMs, nextRunAt: a.nextRunAt,
      runs: a.runs, okRuns: a.okRuns, failed: a.failed, skipped: a.skipped, slow: a.slow,
      errors: (full ? a.errors : a.errors.slice(0, LIST_ERRORS)).map((e) => ({ ...e })),
      errorCount: a.failed, lastError: a.lastError ? { ...a.lastError } : null,
      latency: { last: a.lastLatency, p50 },
      cost: a.cost.lastFailure ? { ...a.cost, lastFailure: { ...a.cost.lastFailure } } : { ...a.cost },
      signals: (full ? a.signals : a.signals.slice(-LIST_TAIL)).map(lite),
      observations: (full ? a.observations : a.observations.slice(-LIST_TAIL)).map(lite),
      signalCount: a.signals.length, observationCount: a.observations.length,
      sources: a.sources.slice(),
      permissions: { assets: a.permissions.assets === 'all' ? 'all' : a.permissions.assets.slice(), strategies: a.permissions.strategies === 'all' ? 'all' : a.permissions.strategies.slice() },
      blocked: { signals: a.blocked.signals, intents: a.blocked.intents, last: a.blocked.last ? { ...a.blocked.last } : null },
      llm: a.llm,
      paused: a.paused, disabledReason: a.disabledReason, lastRunAt: a.lastRunAt,
      scheduled: !!(a.run && a.freqMs),
    };
  }

  /** All agents. list() trims signals/observations/errors to the most recent; list({ full: true }) does not. */
  list({ full = false } = {}) { return [...this.agents.values()].map((a) => this._view(a, full)); }

  get(key) { const a = this.agents.get(key); return a ? this._view(a, true) : null; }

  // ---------------------------------------------------------------- persistence and events
  _persist() {
    if (!this.store) return;
    const out = { ...this.persisted };
    for (const a of this.agents.values()) {
      // freqMs is stored only when the user changed it, so a later change of the default in code applies.
      const rec = { paused: a.paused, permissions: a.permissions };
      if (a.freqMs != null && a.freqMs !== a.defaultFreqMs) rec.freqMs = a.freqMs;
      out[a.key] = rec;
    }
    this.persisted = out;
    try { this.store.save(this.storeKey, out); }
    catch (e) { this.log('error', `agent settings could not be saved: ${errMsg(e)}`); }
  }

  // Throttled 'update': first change emits immediately, later changes within the window coalesce.
  _touch() {
    this._dirty = true;
    if (this._emitTimer) return;
    const wait = Math.max(0, this._lastEmit + this.throttleMs - this.now());
    this._emitTimer = setTimeout(() => { this._emitTimer = null; this._flushEmit(); }, wait);
    if (this._emitTimer.unref) this._emitTimer.unref();
  }

  _flushEmit() {
    if (!this._dirty) return;
    this._dirty = false;
    this._lastEmit = this.now();
    try { this.emit('update', this.list()); }
    catch (e) { this.log('error', `agent update listener failed: ${errMsg(e)}`); }
  }
}

function clampFreq(ms, min) { return Math.min(MAX_FREQ_MS, Math.max(min || 1000, Math.round(ms))); }
function clampTimeout(ms, def) { const v = Number.isFinite(ms) ? ms : def; return Number.isFinite(v) && v > 0 ? Math.min(MAX_TIMEOUT_MS, v) : 0; }
function finite(x) { const n = Number(x); return Number.isFinite(n) ? n : 0; }

function normPerms(p, strict = false) {
  const out = { assets: 'all', strategies: 'all' };
  if (!p || typeof p !== 'object') { if (strict) throw new TypeError('permissions must be an object'); return out; }
  for (const k of ['assets', 'strategies']) {
    const v = p[k];
    if (v == null || v === 'all') continue;
    if (!Array.isArray(v) || v.length > 500 || !v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 40)) {
      if (strict) throw new TypeError(`permissions.${k} must be 'all' or an array of names`);
      continue;
    }
    out[k] = [...new Set(v)];
  }
  return out;
}

module.exports = { AgentRegistry, MAX_FREQ_MS, MAX_TIMEOUT_MS };

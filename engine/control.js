// Persisted control plane (audit REL-3, DATA-2/kill, H1).
// control.json holds everything that must survive a restart:
//   pause        { on, reason, by, t }
//   kill         { state: 'armed'|'tripped'|'acknowledged', reason, by, t, history }
//   books[id]    { hwm, hwmT, day: { date (UTC, server time), startEq, t }, halted: { on, reason, t } }
//   env          'paper' (live cannot be selected in this build)
//   session      { running, startedAt, cleanStopAt } for unclean-shutdown detection
// Kill state machine: armed -> tripped (manual or automatic) -> acknowledged (a person saw it)
// -> armed (explicit re-arm by a person, which re-bases the high-water mark). Nothing else
// changes it: resume() only clears the pause and never re-arms a tripped kill switch.
// "A person" is an allowlist (default ['user']): the caller id that only the IPC handlers for
// user actions pass. Agent ids, 'system', 'brain' and anything else are refused.
// If control.json was unreadable, restored from a backup, or had the wrong shape, the kill
// state is unknown: the switch starts tripped (and the desk paused) until a person acknowledges.
// Every change is written immediately and audited.
// A change that could not be written (REL-2) is never reported as saved: kill(), acknowledge(),
// rearm(), pause(), resume() and rebaseBook() return `persisted`, snapshot() carries it, and at
// start the journal's last kill-switch record is compared with the saved state: a trip that never
// reached control.json is restored (the switch starts tripped).
// books[id].ddHalt { on, reason, t } (TRD-V6): a book other than the lead desk whose drawdown passed
// the limit. The lead desk trips the kill switch instead. A person can re-base one such book.
const EventEmitter = require('events');
const clock = require('./net/clock');

const utcDate = (t) => new Date(t).toISOString().slice(0, 10);
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const KILL_STATES = ['armed', 'tripped', 'acknowledged'];

// Checks the shape of a loaded control file. Returns { data, problems }: valid parts are kept,
// invalid parts are dropped (and reported) so nothing downstream throws on them.
function validate(raw, t) {
  const problems = [];
  const fresh = freshState(t);
  if (!isObj(raw)) return { data: fresh, problems: ['not an object'] };
  const d = { ...fresh, ...raw };
  if (!isObj(d.pause) || typeof d.pause.on !== 'boolean') { problems.push('pause'); d.pause = { ...fresh.pause, on: true }; }
  if (!isObj(d.kill) || !KILL_STATES.includes(d.kill.state)) { problems.push('kill'); d.kill = null; }
  else if (!Array.isArray(d.kill.history)) d.kill = { ...d.kill, history: [] };
  const books = {};
  if (!isObj(d.books)) problems.push('books');
  else {
    for (const [id, b] of Object.entries(d.books)) {
      const ok = isObj(b) && (b.hwm == null || Number.isFinite(b.hwm)) && isObj(b.day) && (b.day.startEq == null || Number.isFinite(b.day.startEq)) && isObj(b.halted) && typeof b.halted.on === 'boolean';
      if (ok) books[id] = b; else problems.push(`books.${id}`);
    }
  }
  d.books = books;
  if (!isObj(d.session)) { problems.push('session'); d.session = { running: true, startedAt: 0, cleanStopAt: 0 }; }
  return { data: d, problems };
}

function freshState(now) {
  return {
    v: 1,
    pause: { on: false, reason: '', by: '', t: now },
    kill: { state: 'armed', reason: '', by: '', t: now, history: [] },
    books: {},
    env: 'paper',
    session: { running: false, startedAt: 0, cleanStopAt: 0 },
    updatedAt: now,
  };
}

class Control extends EventEmitter {
  // opts: { store, audit, now = clock.serverNow, name = 'control', haltOnUncleanShutdown = true, log, persons = ['user'] }
  constructor({ store, audit = null, now = clock.serverNow, name = 'control', haltOnUncleanShutdown = true, log = () => {}, persons = ['user'] } = {}) {
    super();
    this.store = store; this.audit = audit; this.now = now; this.name = name; this.log = log;
    this.persons = new Set(persons);
    this.saved = true;              // whether the last write of the control state reached disk
    const info = store.loadInfo ? store.loadInfo(name, null) : { state: 'ok', data: store.load(name, null) };
    const t = now();
    const v = info.data != null ? validate(info.data, t) : { data: freshState(t), problems: [] };
    this.loadState = v.problems.length && info.state === 'ok' ? 'invalid' : info.state;
    this.s = v.data;
    this.s.env = 'paper';
    const savedAt = info.data != null && Number.isFinite(info.data.updatedAt) ? info.data.updatedAt : 0;
    // A control file that existed but could not be read (or was restored from a backup that can
    // predate the last kill, or had the wrong shape) means the kill state is unknown. Fail safe:
    // the kill switch starts tripped and the desk paused; a person must acknowledge and re-arm.
    let unknown = null;
    if (info.state === 'corrupt') unknown = `control state unreadable (${info.error})`;
    else if (info.state === 'restored') unknown = `control state restored from backup ${info.restoredFrom ? require('path').basename(info.restoredFrom) : ''} (${info.error})`;
    else if (v.problems.length) unknown = `control state had an invalid shape (${v.problems.slice(0, 5).join(', ')})`;
    if (!this.s.kill) this.s.kill = { ...freshState(t).kill, state: 'tripped', reason: 'kill state unreadable', by: 'system' };
    if (unknown) {
      const prev = this.s.kill.state;
      this.s.kill.history.push({ from: prev, to: 'tripped', reason: `${unknown}; kill state unknown`, by: 'system', t });
      Object.assign(this.s.kill, { state: 'tripped', reason: `${unknown}; kill state unknown`, by: 'system', t });
      this.s.pause = { on: true, reason: `${unknown}; confirm to resume`, by: 'system', t };
      this.write('incident', { what: `control-${this.loadState}`, error: info.error || null, problems: v.problems, quarantined: info.quarantined || null, restoredFrom: info.restoredFrom || null, killStateBefore: prev });
      this.write('kill', { action: 'trip', reason: this.s.kill.reason, by: 'system' });
    }
    // REL-2: a trip whose save failed (read-only or locked file, full disk) exists only in the journal.
    // If the journal's last kill-switch record since the file was last saved says the switch was
    // tripped or acknowledged while the file says armed, the file is stale: fail safe to tripped.
    if (this.s.kill.state === 'armed') {
      const j = this.journalKill(savedAt);
      if (j && j.action !== 'rearm') {
        const why = `kill switch state was not saved to disk: the journal records it ${j.action === 'trip' ? 'tripped' : 'acknowledged and not re-armed'} at ${new Date(j.t).toISOString()}${j.by ? ` by ${j.by}` : ''}${j.reason ? ` (${String(j.reason).slice(0, 120)})` : ''}; restored from the journal`;
        this.s.kill.history.push({ from: 'armed', to: 'tripped', reason: why, by: 'system', t });
        Object.assign(this.s.kill, { state: 'tripped', reason: why.slice(0, 300), by: 'system', t });
        this.write('incident', { what: 'control-kill-unsaved', journalAction: j.action, journalT: j.t, journalBy: j.by || null, journalReason: j.reason || null, savedAt });
        this.write('kill', { action: 'trip', reason: this.s.kill.reason, by: 'system' });
        this.log('warn', why);
      }
    }
    this.unclean = !!(this.s.session && this.s.session.running);
    // A plane that only gates simulated orders (the engine's paper books: live is locked there) does not
    // halt on an unclean stop: a laptop closing mid-session would otherwise freeze every paper book until
    // someone noticed the pause. A pause left by an earlier version for that reason alone is cleared.
    if (!haltOnUncleanShutdown && this.s.pause.on && this.s.pause.by === 'system' && /did not shut down cleanly/.test(this.s.pause.reason || '')) {
      this.s.pause = { on: false, reason: '', by: 'system', t };
      this.write('incident', { what: 'unclean-pause-cleared', why: 'this control plane gates paper books only' });
    }
    if (this.unclean && haltOnUncleanShutdown && !this.s.pause.on) {
      this.s.pause = { on: true, reason: 'previous session did not shut down cleanly; confirm to resume', by: 'system', t };
      this.write('incident', { what: 'unclean-shutdown', startedAt: this.s.session.startedAt });
    }
    this.s.session = { running: true, startedAt: t, cleanStopAt: this.s.session.cleanStopAt || 0 };
    this.persist();
  }

  isPerson(by) { return typeof by === 'string' && this.persons.has(by); }
  write(type, data) { if (this.audit) this.audit.write(type, { ...data, plane: 'control', ...(this.name !== 'control' ? { ctl: this.name } : {}) }); }

  // Returns whether the state reached disk. Callers that change the kill switch or the pause pass
  // the result on (`persisted`), so a failed save is never presented as a saved change.
  persist() {
    this.s.updatedAt = this.now();
    const ok = !!this.store.writeNow(this.name, this.s);
    if (!ok) this.log('warn', 'control state could not be saved');
    this.saved = ok;
    return ok;
  }

  // The last kill-switch record (trip / acknowledge / rearm) this control plane journaled at or
  // after `from`, or null. Reads the journal backwards and stops once it is past `from`.
  journalKill(from) {
    const a = this.audit;
    if (!a || typeof a.since !== 'function') return null;
    const mine = (r) => r.type === 'kill' && r.plane === 'control' && (r.ctl || 'control') === this.name && (r.action === 'trip' || r.action === 'acknowledge' || r.action === 'rearm');
    try { const rows = a.since(from, mine); return rows.length ? rows[rows.length - 1] : null; } catch (e) { this.log('warn', `journal check of the kill switch failed: ${e.message}`); return null; }
  }

  // Call on clean shutdown.
  markCleanStop() { this.s.session.running = false; this.s.session.cleanStopAt = this.now(); this.persist(); }

  // ------------------------------------------------------------ pause
  get paused() { return !!this.s.pause.on; }
  pause(reason = 'paused', by = 'user') {
    if (this.s.pause.on && this.s.pause.reason === reason) return this.snapshot();
    this.s.pause = { on: true, reason: String(reason).slice(0, 200), by, t: this.now() };
    this.persist();
    this.write('pause', { action: 'pause', reason: this.s.pause.reason, by });
    this.emit('pause', this.s.pause);
    this.emit('change', this.snapshot());
    return this.snapshot();
  }
  // Clears the pause only. A tripped or acknowledged kill switch stays as it is.
  // A pause set by a person or by 'system' (unclean shutdown, unreadable ledger or control
  // state) can only be cleared by a person; a component that paused itself may resume itself.
  resume(by = 'user') {
    if (!this.s.pause.on) return { ok: true, ...this.snapshot() };
    const was = this.s.pause;
    if (!this.isPerson(by) && (this.isPerson(was.by) || was.by === 'system' || was.by !== by)) {
      this.write('pause', { action: 'resume-refused', by, was: was.reason, pausedBy: was.by });
      return { ok: false, reason: 'resuming this pause must come from a person', ...this.snapshot() };
    }
    this.s.pause = { on: false, reason: '', by, t: this.now() };
    this.persist();
    this.write('pause', { action: 'resume', by, was: was.reason, killState: this.s.kill.state });
    this.emit('resume', { by });
    this.emit('change', this.snapshot());
    return { ok: true, ...this.snapshot() };
  }

  // ------------------------------------------------------------ kill switch
  get killState() { return this.s.kill.state; }
  get killed() { return this.s.kill.state !== 'armed'; }
  get killReason() { return this.s.kill.reason; }

  kill(reason, by = 'user', extra = {}) {
    const k = this.s.kill;
    if (k.state === 'tripped') {
      if (!this.saved) this.persist();          // an earlier trip that did not reach disk: try again
      return { ok: true, already: true, state: k.state, persisted: this.saved };
    }
    const t = this.now();
    k.history.push({ from: k.state, to: 'tripped', reason, by, t });
    if (k.history.length > 50) k.history.shift();
    Object.assign(k, { state: 'tripped', reason: String(reason).slice(0, 300), by, t, ...('equity' in extra ? { equity: extra.equity } : {}) });
    const persisted = this.persist();
    this.write('kill', { action: 'trip', reason: k.reason, by, ...extra, ...(persisted ? {} : { persisted: false }) });
    this.emit('kill', { reason: k.reason, by, t, ...extra });
    this.emit('change', this.snapshot());
    return { ok: true, state: k.state, persisted };
  }

  acknowledge(by) {
    if (!this.isPerson(by)) return { ok: false, reason: 'acknowledgement must come from a person' };
    const k = this.s.kill;
    if (k.state !== 'tripped') return { ok: false, reason: `kill switch is ${k.state}` };
    const t = this.now();
    k.history.push({ from: 'tripped', to: 'acknowledged', by, t });
    Object.assign(k, { state: 'acknowledged', ackBy: by, ackT: t });
    const persisted = this.persist();
    this.write('kill', { action: 'acknowledge', by, reason: k.reason });
    this.emit('change', this.snapshot());
    return { ok: true, state: k.state, persisted };
  }

  // Re-arms after acknowledgement. The high-water mark of every given book is re-based to
  // its current equity so the drawdown trigger measures from here, and this is audited.
  rearm(by, equities = {}) {
    if (!this.isPerson(by)) return { ok: false, reason: 're-arming must come from a person' };
    const k = this.s.kill;
    if (k.state !== 'acknowledged') return { ok: false, reason: k.state === 'tripped' ? 'acknowledge the kill switch first' : 'kill switch is already armed' };
    const t = this.now();
    const rebased = {};
    for (const [id, eq] of Object.entries(equities)) {
      if (!Number.isFinite(eq)) continue;
      const b = this.book(id);
      rebased[id] = { from: b.hwm, to: eq };
      b.hwm = eq; b.hwmT = t;
      if (b.ddHalt && b.ddHalt.on) b.ddHalt = { on: false, reason: '', t };
    }
    k.history.push({ from: 'acknowledged', to: 'armed', by, t });
    Object.assign(k, { state: 'armed', reason: '', by, t });
    const persisted = this.persist();
    this.write('kill', { action: 'rearm', by, rebased });
    this.emit('rearm', { by, rebased });
    this.emit('change', this.snapshot());
    return { ok: true, state: k.state, rebased, persisted };
  }

  // ------------------------------------------------------------ per-book equity tracking
  book(id) {
    if (!this.s.books[id]) this.s.books[id] = { hwm: null, hwmT: 0, day: { date: '', startEq: null, t: 0 }, halted: { on: false, reason: '', t: 0 } };
    return this.s.books[id];
  }

  // Updates the high-water mark and the UTC-day baseline (server time) for one book and
  // evaluates the daily-loss halt and the drawdown kill. Returns the measurements.
  // limits: { dailyLossPct, killPct, killBook: boolean (only the lead desk trips the kill switch) }
  updateEquity(id, eq, limits = {}) {
    if (!Number.isFinite(eq)) return { ok: false, reason: 'equity not finite' };
    const t = this.now();
    const b = this.book(id);
    let dirty = false;
    if (b.hwm == null || eq > b.hwm) { b.hwm = eq; b.hwmT = t; dirty = true; }
    const date = utcDate(t);
    if (b.day.date !== date) {
      const prev = b.day;
      b.day = { date, startEq: eq, t };
      if (b.halted.on && b.halted.kind === 'daily') { b.halted = { on: false, reason: '', t }; this.write('control', { action: 'daily-reset', book: id, prev }); }
      this.write('control', { action: 'day-baseline', book: id, date, startEq: eq, prevDate: prev.date || null, prevStartEq: prev.startEq });
      dirty = 'now';
    }
    const dailyPct = b.day.startEq ? (eq / b.day.startEq - 1) * 100 : 0;
    const ddPct = b.hwm ? (1 - eq / b.hwm) * 100 : 0;
    let haltedNow = false, killedNow = false;
    if (limits.dailyLossPct != null && dailyPct <= -limits.dailyLossPct && !b.halted.on) {
      b.halted = { on: true, kind: 'daily', reason: `daily loss ${dailyPct.toFixed(2)}% reached the ${limits.dailyLossPct}% limit`, t };
      this.write('control', { action: 'daily-halt', book: id, equity: eq, startEq: b.day.startEq, dailyPct });
      this.emit('halt', { book: id, reason: b.halted.reason });
      haltedNow = true; dirty = 'now';
    }
    // TRD-V6: only the lead desk trips the kill switch. Any other book past the drawdown limit is
    // refused new entries by the risk engine; that is recorded here (once when it starts, once when
    // it ends) so it is a visible, audited state and not a silent freeze.
    if (!limits.killBook && limits.killPct != null) {
      const on = !!(b.ddHalt && b.ddHalt.on);
      if (ddPct >= limits.killPct && !on) {
        b.ddHalt = { on: true, reason: `drawdown ${ddPct.toFixed(2)}% from the high-water mark ${b.hwm.toFixed(2)} reached the ${limits.killPct}% limit; new entries are refused until the book recovers or a person re-bases it`, t };
        this.write('control', { action: 'drawdown-halt', book: id, equity: eq, hwm: b.hwm, ddPct, killPct: limits.killPct });
        this.emit('ddhalt', { book: id, on: true, reason: b.ddHalt.reason });
        dirty = 'now';
      } else if (ddPct < limits.killPct && on) {
        b.ddHalt = { on: false, reason: '', t };
        this.write('control', { action: 'drawdown-halt-cleared', book: id, equity: eq, hwm: b.hwm, ddPct });
        this.emit('ddhalt', { book: id, on: false, reason: '' });
        dirty = 'now';
      }
    }
    if (limits.killBook && limits.killPct != null && ddPct >= limits.killPct && this.s.kill.state === 'armed') {
      this.kill(`drawdown ${ddPct.toFixed(2)}% from the high-water mark ${b.hwm.toFixed(2)} reached the ${limits.killPct}% limit`, 'system', { book: id, equity: eq, hwm: b.hwm });
      killedNow = true; dirty = false; // kill() persisted
    }
    if (dirty === 'now') this.persist();
    else if (dirty) this.store.save(this.name, this.s);
    return { ok: true, eq, hwm: b.hwm, ddPct, dailyPct, dayStartEq: b.day.startEq, date, halted: b.halted.on, haltedNow, killedNow, ddHalted: !!(b.ddHalt && b.ddHalt.on) };
  }

  halted(id) { const b = this.s.books[id]; return !!(b && b.halted.on); }

  // Resets a book's baselines (after a ledger reset). Audited.
  resetBook(id, eq, by) {
    const t = this.now();
    this.s.books[id] = { hwm: eq, hwmT: t, day: { date: utcDate(t), startEq: eq, t }, halted: { on: false, reason: '', t } };
    this.persist();
    this.write('control', { action: 'reset-book', book: id, equity: eq, by });
  }

  // TRD-V6: re-bases ONE book's high-water mark at its current equity and clears its drawdown halt.
  // Person only, and only while the kill switch is armed (re-arming re-bases every book anyway).
  // The caller decides which books qualify (the execution engine excludes the lead desk). Audited.
  rebaseBook(id, eq, by) {
    if (!this.isPerson(by)) {
      this.write('control', { action: 'rebase-refused', book: id, by });
      return { ok: false, reason: 're-basing a book must come from a person' };
    }
    if (this.s.kill.state !== 'armed') return { ok: false, reason: `the kill switch is ${this.s.kill.state}: re-arming it re-bases every book` };
    if (!Number.isFinite(eq) || !(eq > 0)) return { ok: false, reason: 'the book has no positive equity to re-base to' };
    const b = this.s.books[id];
    if (!b || !(b.hwm > 0)) return { ok: false, reason: `book ${String(id).slice(0, 40)} has no high-water mark yet` };
    const t = this.now();
    const from = b.hwm;
    const cleared = !!(b.ddHalt && b.ddHalt.on);
    b.hwm = eq; b.hwmT = t;
    if (cleared) b.ddHalt = { on: false, reason: '', t };
    const persisted = this.persist();
    this.write('control', { action: 'rebase-book', book: id, from, to: eq, by, clearedDrawdownHalt: cleared });
    this.emit('ddhalt', { book: id, on: false, reason: '' });
    this.emit('change', this.snapshot());
    return { ok: true, book: id, from, to: eq, persisted };
  }

  // ------------------------------------------------------------ environment
  setEnv(env, by = 'user', blockers = ['no live exchange adapter in this build']) {
    if (env === 'paper') return { ok: true, env: 'paper' };
    this.write('env', { action: 'refused', requested: env, by, blockers });
    return { ok: false, env: 'paper', blockers };
  }

  snapshot() {
    const k = this.s.kill;
    return {
      paused: this.s.pause.on, pause: { ...this.s.pause },
      kill: { state: k.state, reason: k.reason, by: k.by, t: k.t, ackBy: k.ackBy, ackT: k.ackT, history: k.history.slice(-10) },
      books: JSON.parse(JSON.stringify(this.s.books)), env: 'paper', unclean: this.unclean, loadState: this.loadState, updatedAt: this.s.updatedAt, persisted: this.saved,
    };
  }
}

module.exports = { Control, utcDate, validate };

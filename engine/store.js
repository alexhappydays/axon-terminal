const fs = require('fs');
const path = require('path');

// JSON files in the app's data folder. API keys are encrypted with the operating
// system's credential store (Electron safeStorage) before they hit disk.
//
// Durability rules (audit DATA-1/store, REL-10):
// - "missing" and "corrupt" are different things. A file that exists but cannot be
//   parsed is moved aside to `<name>.json.corrupt-<ts>`, reported through onError /
//   onCorrupt and health(), and the newest readable rolling backup is used instead.
//   It is never silently replaced by defaults: if no backup parses, load() returns the
//   default but loadInfo()/health() say so, and callers (the ledger, the control plane)
//   must surface it.
// - Writes are atomic: temp file, fsync, rename. A blocked rename is retried; the old
//   in-place fallback that could truncate the last good copy is gone.
// - Rolling backups `<name>.json.bak1..N` are rotated at most once per backupEveryMs.
// - save() debounces; flushAll() writes everything pending synchronously (call on quit).
// Reads a JSON file that is not one of the store's own (research results, pins, counters). The same
// rule as the store (REL-3): a file that exists but does not parse is moved aside to
// `<file>.corrupt-<ts>`, never read as empty without a trace. The caller reports it.
// -> { state: 'ok'|'missing'|'unreadable'|'corrupt', data, error?, quarantined? }
function readJsonFile(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    return e.code === 'ENOENT' ? { state: 'missing', data: null } : { state: 'unreadable', data: null, error: String(e.message || e) };
  }
  try { return { state: 'ok', data: JSON.parse(raw) }; } catch (e) {
    let quarantined = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, quarantined); } catch { try { fs.copyFileSync(file, quarantined); } catch { quarantined = null; } }
    return { state: 'corrupt', data: null, error: String(e.message || e), quarantined };
  }
}

const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* best effort */ } };

class Store {
  constructor(dir, safeStorage, opts = {}) {
    this.dir = dir;
    this.safe = safeStorage;
    this.timers = {};
    this.pending = {};            // name -> data awaiting a debounced write
    this.backups = opts.backups ?? 3;
    this.backupEveryMs = opts.backupEveryMs ?? 60000;
    this.debounceMs = opts.debounceMs ?? 500;
    this.lastBackup = {};
    this.status = {};             // name -> last load result { state, ... }
    this.errors = [];             // recent write / load errors (bounded)
    this.unsaved = {};            // name -> { t, error }: the last write failed and nothing newer is on disk (REL-2)
    this.secretsCache = null;
    this.secretProblems = {};     // name -> { reason, errorClass, encryptionAvailable, t } for a stored key that could not be decrypted (AG-11)
    this.secretLogged = {};       // name -> the reason last logged, so one failure is not logged on every read
    this.log = typeof opts.log === 'function' ? opts.log : null;   // (level, msg) => void
    this.onError = null;          // (name, err) => void   (write failures and corrupt files)
    this.onCorrupt = null;        // (info) => void
    fs.mkdirSync(dir, { recursive: true });
  }

  file(name) { return path.join(this.dir, name + '.json'); }

  // Full load result: { state: 'ok'|'missing'|'restored'|'corrupt', data, error?, quarantined?, restoredFrom? }
  loadInfo(name, def) {
    const f = this.file(name);
    let raw;
    try { raw = fs.readFileSync(f, 'utf8'); } catch (e) {
      if (e.code === 'ENOENT') {
        // A missing main file with a backup present means the last write was interrupted
        // between rotation and rename, or the file was deleted: use the backup and say so.
        const b = this.readBackup(name);
        const info = b ? { state: 'restored', data: b.data, restoredFrom: b.file, error: 'main file missing' } : { state: 'missing', data: def };
        return this.setStatus(name, info);
      }
      return this.setStatus(name, this.corrupt(name, f, e, def, false));
    }
    try { return this.setStatus(name, { state: 'ok', data: JSON.parse(raw) }); } catch (e) {
      return this.setStatus(name, this.corrupt(name, f, e, def, true));
    }
  }

  load(name, def) { return this.loadInfo(name, def).data; }

  setStatus(name, info) {
    this.status[name] = { state: info.state, t: Date.now(), error: info.error || null, quarantined: info.quarantined || null, restoredFrom: info.restoredFrom || null };
    return info;
  }

  // Moves the unreadable file aside, reports it, and falls back to the newest good backup.
  corrupt(name, f, err, def, move) {
    let quarantined = null;
    if (move) {
      quarantined = `${f}.corrupt-${Date.now()}`;
      try { fs.renameSync(f, quarantined); } catch (e2) {
        try { fs.copyFileSync(f, quarantined); } catch { quarantined = null; }
      }
    }
    const b = this.readBackup(name);
    const info = b
      ? { state: 'restored', data: b.data, restoredFrom: b.file, quarantined, error: String(err.message || err) }
      : { state: 'corrupt', data: def, quarantined, error: String(err.message || err) };
    // `kind: 'load'` lets listeners word this as a read failure, not as a failed save (REL-3).
    this.report(name, Object.assign(new Error(`${name}.json unreadable (${info.error}); ${quarantined ? 'moved to ' + path.basename(quarantined) : 'left in place'}; ${b ? 'restored from ' + path.basename(b.file) : 'no readable backup'}`), { kind: 'load' }));
    if (this.onCorrupt) try { this.onCorrupt({ name, ...info, data: undefined }); } catch { /* reporting must not break loading */ }
    return info;
  }

  readBackup(name) {
    for (let i = 1; i <= this.backups; i++) {
      const bf = `${this.file(name)}.bak${i}`;
      try { return { file: bf, data: JSON.parse(fs.readFileSync(bf, 'utf8')) }; } catch { /* try older */ }
    }
    return null;
  }

  rotateBackups(name) {
    const f = this.file(name);
    const now = Date.now();
    if (now - (this.lastBackup[name] || 0) < this.backupEveryMs) return;
    if (!fs.existsSync(f)) return;
    // Only back up a file that parses, so a bad file can never push out good backups.
    try { JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return; }
    for (let i = this.backups; i > 1; i--) {
      try { if (fs.existsSync(`${f}.bak${i - 1}`)) fs.copyFileSync(`${f}.bak${i - 1}`, `${f}.bak${i}`); } catch { /* keep going */ }
    }
    try { fs.copyFileSync(f, `${f}.bak1`); this.lastBackup[name] = now; } catch (e) { this.report(name, e); }
  }

  // Atomic write: temp file + fsync + rename (retried while antivirus or indexers hold the file).
  writeNow(name, data) {
    const f = this.file(name);
    let json;
    try { json = JSON.stringify(data); } catch (e) { this.fail(name, e); return false; }
    if (json === undefined) { this.fail(name, new Error('nothing to write')); return false; }
    const tmp = f + '.tmp';
    try {
      const fd = fs.openSync(tmp, 'w');
      try { fs.writeSync(fd, json); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } catch (e) { this.fail(name, e); return false; }
    this.rotateBackups(name);
    let lastErr = null;
    for (let i = 0; i < 5; i++) {
      try {
        fs.renameSync(tmp, f);
        // Last write wins: a direct write supersedes any older debounced copy.
        delete this.pending[name]; clearTimeout(this.timers[name]); delete this.timers[name];
        delete this.unsaved[name];
        return true;
      } catch (e) { lastErr = e; sleepSync(20 * (i + 1)); }
    }
    // The last good file stays intact; the data stays pending so flushAll() retries it.
    this.pending[name] = data;
    this.fail(name, lastErr);
    return false;
  }

  report(name, e) {
    this.errors.push({ t: Date.now(), name, error: String(e && e.message || e) });
    if (this.errors.length > 50) this.errors.shift();
    if (this.onError) try { this.onError(name, e); } catch { /* never let reporting break saving */ }
  }

  fail(name, e) {
    this.unsaved[name] = { t: Date.now(), error: String(e && e.message || e).slice(0, 200) };
    console.error('store write failed', name, e && e.message);
    this.report(name, e);
  }

  save(name, data) {
    clearTimeout(this.timers[name]);
    this.pending[name] = data;
    this.timers[name] = setTimeout(() => { delete this.timers[name]; this.writeNow(name, this.pending[name] ?? data); }, this.debounceMs);
  }

  // Writes every pending save now. Call before quit. Returns { ok, written, failed }.
  flushAll() {
    const written = [], failed = [];
    for (const name of Object.keys(this.pending)) {
      clearTimeout(this.timers[name]); delete this.timers[name];
      if (this.writeNow(name, this.pending[name])) written.push(name); else failed.push(name);
    }
    return { ok: failed.length === 0, written, failed };
  }

  pendingNames() { return Object.keys(this.pending); }

  health() {
    const files = Object.entries(this.status).map(([name, s]) => ({ name, ...s }));
    return {
      ok: !files.some((f) => f.state === 'corrupt' || f.state === 'restored') && this.errors.length === 0,
      corrupt: files.filter((f) => f.state === 'corrupt' || f.state === 'restored'),
      errors: this.errors.slice(-20),
      pending: this.pendingNames(),
      // Files whose latest content is NOT on disk because the write failed (cleared by the next good write).
      unsaved: Object.entries(this.unsaved).map(([name, u]) => ({ name, t: u.t, error: u.error })),
    };
  }

  // ------------------------------------------------------------ secrets
  secrets() {
    if (!this.secretsCache) this.secretsCache = this.load('secrets', {}) || {};
    return this.secretsCache;
  }

  // One decrypt attempt. Returns { state: 'missing'|'set'|'unreadable', value, reason, errorClass,
  // encryptionAvailable }. A failure is never swallowed (AG-11): the reason names the exception
  // class and message and says whether safeStorage.isEncryptionAvailable() was true. The reason
  // never carries the key: a failed decrypt has no plaintext, and the stored ciphertext is cut
  // out of the message should a provider ever echo it.
  readSecret(name) {
    const all = this.secrets();
    const has = Object.prototype.hasOwnProperty.call(all, name) && !!all[name];
    if (!has) { delete this.secretProblems[name]; delete this.secretLogged[name]; return { state: 'missing', value: '', reason: null, errorClass: null, encryptionAvailable: null }; }
    const stored = all[name];
    let available = null, reason = null, errorClass = null, value = '';
    const describe = (e) => {
      errorClass = (e && (e.name || (e.constructor && e.constructor.name))) || typeof e;
      let m = String(e && e.message != null ? e.message : e);
      if (typeof stored === 'string' && stored.length >= 4) m = m.split(stored).join('[ciphertext]');
      return `${errorClass}: ${m.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 160) || '(no message)'}`;
    };
    if (!this.safe) reason = 'no secure storage (safeStorage) was given to the store, so nothing can be decrypted here';
    else {
      try { available = !!this.safe.isEncryptionAvailable(); } catch (e) { reason = `safeStorage.isEncryptionAvailable() threw ${describe(e)}`; }
      if (!reason && !available) reason = 'safeStorage.isEncryptionAvailable() = false: the operating system credential store is not available to this process';
      else if (!reason && typeof stored !== 'string') reason = `the stored entry is not text (it is ${Array.isArray(stored) ? 'a list' : typeof stored}); safeStorage.isEncryptionAvailable() = true`;
      else if (!reason) {
        try {
          const v = this.safe.decryptString(Buffer.from(stored, 'base64'));
          if (typeof v === 'string' && v) value = v;
          else reason = 'safeStorage.decryptString returned an empty value; safeStorage.isEncryptionAvailable() = true';
        } catch (e) { reason = `safeStorage.decryptString failed with ${describe(e)}; safeStorage.isEncryptionAvailable() = true`; }
      }
    }
    if (!reason) { delete this.secretProblems[name]; delete this.secretLogged[name]; return { state: 'set', value, reason: null, errorClass: null, encryptionAvailable: available }; }
    this.secretProblems[name] = { reason, errorClass, encryptionAvailable: available, t: Date.now() };
    // A store built without safeStorage (the engine process) is not a key reader by design: it
    // returns the reason but does not log one. The shell's store logs each distinct reason once.
    if (this.safe && this.secretLogged[name] !== reason) {
      this.secretLogged[name] = reason;
      const line = `stored key '${String(name).slice(0, 40)}' cannot be decrypted: ${reason}`;
      if (this.log) { try { this.log('error', line); } catch { /* logging must not break key handling */ } } else console.error(line);
    }
    return { state: 'unreadable', value: '', reason, errorClass, encryptionAvailable: available };
  }

  getSecret(name) { return this.readSecret(name).value; }

  // 'missing' | 'set' | 'unreadable' (stored but cannot be decrypted on this machine; audit SEC-2)
  secretState(name) { return this.readSecret(name).state; }

  // { state, reason, errorClass, encryptionAvailable } without the value: why a key is unreadable.
  secretInfo(name) { const { value, ...info } = this.readSecret(name); return info; }

  setSecret(name, value) {
    const all = { ...this.secrets() };
    if (!value) delete all[name];
    else {
      if (!this.safe || !this.safe.isEncryptionAvailable()) throw new Error('Secure storage is unavailable on this PC');
      all[name] = this.safe.encryptString(value).toString('base64');
    }
    if (!this.writeNow('secrets', all)) throw new Error('Could not save the key to disk');
    this.secretsCache = all;
    delete this.secretProblems[name]; delete this.secretLogged[name];
  }

  hasSecret(name) { return !!this.secrets()[name]; }
}

module.exports = { Store, readJsonFile };

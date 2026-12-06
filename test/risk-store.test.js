// DATA-1/store and REL-10: quarantine of corrupt files, rolling backups, flushAll on quit, no in-place fallback.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Store } = require('../engine/store');
const { Paper } = require('../engine/paper');
const { tmpDir } = require('./risk-helpers.test.js');

const files = (dir) => fs.readdirSync(dir).sort();

test('DATA-1/store: a corrupt ledger is quarantined and reported, never silently reset and overwritten (baseline: $10,000 fresh ledger)', () => {
  const dir = tmpDir();
  const truncated = '{"start":10000,"balance":12345,"positions":{},"orders":[],"trades":[{"pnl":2345}],"curve":[{"t":1,"v":10000}],"fe';
  fs.writeFileSync(path.join(dir, 'paper.json'), truncated);
  const store = new Store(dir, null);
  const reported = [];
  store.onError = (name, e) => reported.push(`${name}: ${e.message}`);
  const p = new Paper(store, 10000, 'paper');
  assert.strictEqual(p.health.state, 'corrupt');
  assert.match(p.health.quarantined, /paper\.json\.corrupt-\d+$/);
  assert.strictEqual(fs.readFileSync(p.health.quarantined, 'utf8'), truncated, 'original bytes must be kept');
  assert.strictEqual(reported.length, 1);
  assert.match(reported[0], /paper\.json unreadable.*no readable backup/);
  assert.strictEqual(store.health().ok, false);
  assert.strictEqual(store.health().corrupt[0].name, 'paper');
});

test('DATA-1/store: a corrupt file is restored from the newest readable rolling backup', () => {
  const dir = tmpDir();
  const store = new Store(dir, null, { backupEveryMs: 0 });
  store.writeNow('paper', { v: 1 });
  store.writeNow('paper', { v: 2 });
  store.writeNow('paper', { v: 3 });
  fs.writeFileSync(path.join(dir, 'paper.json'), '{"v":');
  const s2 = new Store(dir, null);
  const info = s2.loadInfo('paper', null);
  assert.strictEqual(info.state, 'restored');
  assert.deepStrictEqual(info.data, { v: 2 });
  assert.match(info.restoredFrom, /paper\.json\.bak1$/);
  assert.ok(files(dir).some((f) => /^paper\.json\.corrupt-/.test(f)));
});

test('rolling backups rotate and keep N copies; a corrupt main file never pushes out good backups', () => {
  const dir = tmpDir();
  const store = new Store(dir, null, { backupEveryMs: 0, backups: 3 });
  for (let v = 1; v <= 5; v++) store.writeNow('x', { v });
  const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).v;
  assert.deepStrictEqual([read('x.json'), read('x.json.bak1'), read('x.json.bak2'), read('x.json.bak3')], [5, 4, 3, 2]);
  fs.writeFileSync(path.join(dir, 'x.json'), 'garbage');
  store.writeNow('x', { v: 6 });
  assert.deepStrictEqual([read('x.json'), read('x.json.bak1'), read('x.json.bak2')], [6, 4, 3]);
});

test('REL-10: flushAll() writes every pending debounced save synchronously (baseline: pending saves lost on quit)', () => {
  const dir = tmpDir();
  const store = new Store(dir, null);
  store.save('settings', { a: 1 });
  store.save('decisions', [1, 2, 3]);
  assert.deepStrictEqual(store.pendingNames().sort(), ['decisions', 'settings']);
  assert.ok(!fs.existsSync(path.join(dir, 'settings.json')));
  const r = store.flushAll();
  assert.deepStrictEqual(r, { ok: true, written: ['settings', 'decisions'], failed: [] });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'decisions.json'), 'utf8')), [1, 2, 3]);
  assert.deepStrictEqual(store.pendingNames(), []);
});

test('a blocked rename never writes in place over the last good copy; the data stays pending and is reported', () => {
  const dir = tmpDir();
  const store = new Store(dir, null);
  const errs = [];
  store.onError = (n, e) => errs.push(n);
  fs.mkdirSync(path.join(dir, 'blocked.json'));           // rename onto a directory fails
  assert.strictEqual(store.writeNow('blocked', { v: 1 }), false);
  assert.ok(fs.statSync(path.join(dir, 'blocked.json')).isDirectory());
  assert.deepStrictEqual(store.pendingNames(), ['blocked']);
  assert.deepStrictEqual(errs, ['blocked']);
  fs.rmdirSync(path.join(dir, 'blocked.json'));
  assert.strictEqual(store.flushAll().ok, true);
  assert.deepStrictEqual(store.load('blocked', null), { v: 1 });
});

test('missing is not corrupt: a missing file returns the default with state "missing"', () => {
  const store = new Store(tmpDir(), null);
  assert.deepStrictEqual(store.loadInfo('nothing', { d: 1 }), { state: 'missing', data: { d: 1 } });
  assert.strictEqual(store.health().ok, true);
});

test('secrets: an undecryptable key is reported as unreadable, not as set (SEC-2); writes go through the atomic path', () => {
  const dir = tmpDir();
  const safe = { isEncryptionAvailable: () => true, encryptString: (s) => Buffer.from('enc:' + s), decryptString: (b) => { const s = b.toString(); if (!s.startsWith('enc:')) throw new Error('bad'); return s.slice(4); } };
  const store = new Store(dir, safe);
  store.setSecret('anthropic', 'k-123');
  assert.strictEqual(store.getSecret('anthropic'), 'k-123');
  assert.strictEqual(store.secretState('anthropic'), 'set');
  fs.writeFileSync(path.join(dir, 'secrets.json'), JSON.stringify({ anthropic: Buffer.from('other-machine').toString('base64') }));
  const s2 = new Store(dir, safe);
  assert.strictEqual(s2.getSecret('anthropic'), '');
  assert.strictEqual(s2.secretState('anthropic'), 'unreadable');
  assert.strictEqual(s2.secretState('x'), 'missing');
  assert.throws(() => new Store(tmpDir(), null).setSecret('a', 'b'), /Secure storage is unavailable/);
});

test('DATA-1/store: the execution engine keeps the desk paused when a ledger was quarantined or restored', () => {
  const { Audit } = require('../engine/audit');
  const { Control } = require('../engine/control');
  const { RiskEngine } = require('../engine/risk');
  const { ExecutionEngine } = require('../engine/execution');
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'paper.json'), '{"start":10000,"bal');
  const store = new Store(dir, null);
  const audit = new Audit(dir);
  const control = new Control({ store, audit });
  const risk = new RiskEngine({ control, audit });
  const lead = new Paper(store, 10000, 'paper');
  new ExecutionEngine({ risk, audit, getMids: () => ({}), books: { lead } });
  assert.strictEqual(control.paused, true);
  assert.match(control.s.pause.reason, /ledger lead was unreadable and was quarantined/);
  assert.ok(audit.tail(10, { type: 'incident' }).some((r) => r.what === 'ledger-corrupt'));
  risk.auditConfig([{ key: 'killPct', from: 15, to: 10 }], 'user');
  assert.deepStrictEqual(audit.tail(1, { type: 'config' })[0].changes, [{ key: 'killPct', from: 15, to: 10 }]);
});

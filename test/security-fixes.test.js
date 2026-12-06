// Regression tests for the security verification pass:
//   AG-11  a stored key that cannot be decrypted has a recorded, logged cause (never the value),
//          and the cause reaches Settings next to keyStates
//   SEC-1  '__proto__', 'constructor', 'toString' are not books; reserved names are not UI keys
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const H = require('./risk-helpers.test.js');
const { Store } = require('../engine/store');
const { createHandlers, perfQuery } = require('../engine/ipc');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'axon-sec-'));
// A dummy value for these tests only; it is not a real key.
const PLAIN = 'dummy-plaintext-value-0123456789';
const fakeSafe = (o = {}) => ({
  isEncryptionAvailable: () => (o.available === undefined ? true : o.available),
  encryptString: (s) => Buffer.from('enc:' + s),
  decryptString: (b) => {
    const s = b.toString();
    if (o.decryptThrows) throw o.decryptThrows(s, b);
    if (!s.startsWith('enc:')) { const e = new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.'); throw e; }
    return s.slice(4);
  },
});

// ------------------------------------------------------------------ AG-11
test('AG-11: a decrypt failure records and logs the exception class, the message and isEncryptionAvailable, never the value', (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lines = [];
  const good = new Store(dir, fakeSafe(), { log: (level, msg) => lines.push([level, msg]) });
  good.setSecret('anthropic', PLAIN);
  assert.deepEqual(good.secretInfo('anthropic'), { state: 'set', reason: null, errorClass: null, encryptionAvailable: true });
  assert.equal(good.getSecret('anthropic'), PLAIN);
  assert.deepEqual(lines, [], 'a readable key logs nothing');
  const cipher = JSON.parse(fs.readFileSync(path.join(dir, 'secrets.json'), 'utf8')).anthropic;

  // Same file, another Windows account: decryptString throws.
  class DpapiError extends Error { constructor(m) { super(m); this.name = 'DpapiError'; } }
  const other = new Store(dir, fakeSafe({ decryptThrows: () => new DpapiError('Error while decrypting the ciphertext provided to safeStorage.decryptString.') }), { log: (level, msg) => lines.push([level, msg]) });
  const info = other.secretInfo('anthropic');
  assert.equal(info.state, 'unreadable');
  assert.equal(info.errorClass, 'DpapiError');
  assert.equal(info.encryptionAvailable, true);
  assert.match(info.reason, /decryptString failed with DpapiError: Error while decrypting the ciphertext/);
  assert.match(info.reason, /isEncryptionAvailable\(\) = true/);
  assert.equal('value' in info, false, 'secretInfo never carries a value');
  assert.equal(other.secretState('anthropic'), 'unreadable');
  assert.equal(other.getSecret('anthropic'), '');
  assert.equal(lines.length, 1, 'the same cause is logged once, not on every read');
  assert.equal(lines[0][0], 'error');
  assert.match(lines[0][1], /stored key 'anthropic' cannot be decrypted: safeStorage\.decryptString failed with DpapiError/);
  for (const [, msg] of lines) { assert.ok(!msg.includes(PLAIN)); assert.ok(!msg.includes(cipher)); }
  assert.equal(other.secretProblems.anthropic.reason, info.reason);

  // A provider that echoes its input in the message: the ciphertext is cut out of the reason.
  const echo = new Store(dir, fakeSafe({ decryptThrows: () => new TypeError(`cannot decrypt ${cipher}\nsecond line`) }), { log: (level, msg) => lines.push([level, msg]) });
  const e2 = echo.secretInfo('anthropic');
  assert.equal(e2.errorClass, 'TypeError');
  assert.ok(!e2.reason.includes(cipher), 'the stored ciphertext is not repeated in the reason');
  assert.match(e2.reason, /TypeError: cannot decrypt \[ciphertext\] second line/);
  assert.ok(!lines.some(([, m]) => m.includes(cipher)));

  // Encryption not available at all: the reason says so.
  const off = new Store(dir, fakeSafe({ available: false }), { log: (level, msg) => lines.push([level, msg]) });
  const o = off.secretInfo('anthropic');
  assert.equal(o.state, 'unreadable');
  assert.equal(o.encryptionAvailable, false);
  assert.match(o.reason, /isEncryptionAvailable\(\) = false/);
  assert.match(lines[lines.length - 1][1], /isEncryptionAvailable\(\) = false/);

  // A stored entry that is not text (hand-edited or damaged file) is reported without echoing it.
  fs.writeFileSync(path.join(dir, 'secrets.json'), JSON.stringify({ anthropic: 12345678, x: '' }));
  const odd = new Store(dir, fakeSafe(), { log: () => {} });
  assert.match(odd.secretInfo('anthropic').reason, /stored entry is not text \(it is number\)/);
  assert.ok(!odd.secretInfo('anthropic').reason.includes('12345678'));
  assert.deepEqual(odd.secretInfo('x'), { state: 'missing', reason: null, errorClass: null, encryptionAvailable: null });

  // Saving the key again clears the recorded problem.
  other.setSecret('anthropic', '');
  assert.equal(other.secretProblems.anthropic, undefined);
  assert.equal(other.secretInfo('anthropic').state, 'missing');
});

test('AG-11: the shell passes the cause of every unreadable key on, and no value appears in states or reasons', () => {
  const { collectSecrets, SECRET_NAMES } = require('../main.js');
  const store = {
    secretInfo: (n) => (n === 'anthropic' ? { state: 'unreadable', reason: 'safeStorage.decryptString failed with Error: boom; safeStorage.isEncryptionAvailable() = true', errorClass: 'Error', encryptionAvailable: true }
      : n === 'x' ? { state: 'set', reason: null }
        : n === 'telegram' ? (() => { throw new RangeError('index gone'); })()
          : n === 'discord' ? { state: 'set', reason: null }
            : { state: 'missing', reason: null }),
    getSecret: (n) => (n === 'x' ? PLAIN : ''),
  };
  const r = collectSecrets(store, SECRET_NAMES);
  assert.deepEqual(r.secrets, { x: PLAIN });
  assert.deepEqual(r.states, { anthropic: 'unreadable', x: 'set', telegram: 'unreadable', discord: 'unreadable' });
  assert.match(r.reasons.anthropic, /decryptString failed with Error: boom; safeStorage\.isEncryptionAvailable\(\) = true/);
  assert.match(r.reasons.telegram, /RangeError: index gone/);
  assert.match(r.reasons.discord, /came back empty/);
  assert.deepEqual(Object.keys(r.reasons).sort(), ['anthropic', 'discord', 'telegram'], 'every unreadable key has a reason and only those');
  assert.ok(!JSON.stringify([r.states, r.reasons]).includes(PLAIN));
});

test('AG-11: the engine reports the cause in keyReasons next to keyStates, and drops it when the key is saved again', (t) => {
  const { Engine } = require('../engine/engine');
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const why = 'safeStorage.decryptString failed with Error: boom; safeStorage.isEncryptionAvailable() = true';
  const engine = new Engine({
    dataDir: dir, env: { AXON_TEST: '1' }, secrets: { x: PLAIN },
    secretStates: { anthropic: 'unreadable', x: 'set', telegram: 'unreadable' },
    secretReasons: { anthropic: why, x: 'ignored: the key is set', telegram: 42, cryptopanic: 'ignored: the key is missing' },
  });
  const s = engine.publicSettings();
  assert.equal(s.keyStates.anthropic, 'unreadable');
  assert.equal(s.keyStates.x, 'set');
  assert.deepEqual(s.keyReasons, { anthropic: why, telegram: 'the shell did not report a reason' });
  assert.ok(!JSON.stringify(s).includes(PLAIN), 'no key value in the settings the window sees');
  engine.setSecret('anthropic', PLAIN);
  const s2 = engine.publicSettings();
  assert.equal(s2.keyStates.anthropic, 'set');
  assert.deepEqual(s2.keyReasons, { telegram: 'the shell did not report a reason' });
  assert.ok(!JSON.stringify(s2).includes(PLAIN));
});

test('AG-11: Settings shows the cause on the UNREADABLE badge', async () => {
  const { keyBadge } = await import('../renderer/views/settings.js');
  const s = { keys: { anthropic: false, x: false }, keyStates: { anthropic: 'unreadable', x: 'unreadable' }, keyReasons: { anthropic: 'safeStorage.decryptString failed with Error: boom; safeStorage.isEncryptionAvailable() = true' } };
  const b = keyBadge(s, 'anthropic');
  assert.equal(b.text, 'UNREADABLE');
  assert.match(b.title, /Save it again\. Cause: safeStorage\.decryptString failed with Error: boom; safeStorage\.isEncryptionAvailable\(\) = true/);
  assert.match(keyBadge(s, 'x').title, /reported no cause; see the shell log/);
});

// ------------------------------------------------------------------ SEC-1
const INHERITED = ['__proto__', 'constructor', 'toString', 'hasOwnProperty', 'valueOf'];

test('SEC-1: inherited Object properties are not books for position:close, risk:rebase or the execution engine', async () => {
  const d = H.makeDesk({ books: ['lead', 'momentum'] });
  d.tick();
  const E = { exec: d.exec, risk: d.risk, control: d.control, books: d.books, store: d.store, push: () => {}, riskView: () => ({}), portfolio: () => ({}), log: () => {} };
  const Hh = createHandlers(E);
  for (const id of INHERITED) {
    assert.throws(() => Hh['position:close']({ coin: 'BTC', book: id }), { message: `position:close: unknown book ${id}` });
    assert.throws(() => Hh['risk:rebase']({ book: id }), { message: `risk:rebase: unknown book ${id}` });
    // The execution engine refuses them itself, whoever calls it.
    assert.deepEqual(d.exec.closePosition(id, 'BTC', 'manual', 'user'), { ok: false, reason: `no book ${id}` });
    assert.deepEqual(d.exec.rebaseBook(id, 'user'), { ok: false, reason: `no book ${id}` });
    const r = await d.exec.submit(H.intentFor(d, 'SOL', 'long', { strategyId: id }), { manual: true });
    assert.equal(r.ok, false);
    assert.match(r.reason, /no paper book for strategy/);
  }
  assert.equal(Object.prototype.hwm, undefined, 'nothing was written onto Object.prototype');
  assert.equal(Object.prototype.s, undefined);
  // Real books still resolve.
  assert.deepEqual(Hh['position:close']({ coin: 'BTC', book: 'momentum' }), { ok: false, reason: 'no BTC position' });
  assert.deepEqual(Hh['position:close']({ coin: 'BTC' }), { ok: false, reason: 'no BTC position' });
});

test('SEC-1: perf:query with a strategy named like an Object property answers from the lead book instead of throwing', () => {
  const book = {
    s: { positions: { BTC: { coin: 'BTC', side: 'long', size: 0.02, entry: 50000 } }, curve: [{ t: 1000, v: 10000 }] },
    equity: () => 10001.55, curveInfo: () => ({ points: 1 }),
  };
  const E = { books: { lead: book }, hub: { numericMids: () => ({ BTC: 50100 }) }, audit: { tail: () => [] }, research: { history: () => [] } };
  for (const id of INHERITED) {
    const r = perfQuery(E, { env: 'paper', strategy: id });
    assert.equal(r.book, 'lead');
    assert.equal(r.equity, 10001.55);
    assert.deepEqual(r.options.strategies, ['lead']);
  }
});

test('SEC-1: reserved names are refused as UI keys by the engine and by the shell, instead of answering "saved" and storing nothing', (t) => {
  const dir = tmp();
  const store = new Store(dir, null);
  t.after(() => { store.flushAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const Hh = createHandlers({ store, log: () => {} });
  const { validateInvoke } = require('../main.js');
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    assert.throws(() => Hh['ui:set']({ key, value: { a: 1 } }), /reserved name/);
    assert.throws(() => Hh['ui:get']({ key }), /reserved name/);
    const set = validateInvoke({ ch: 'ui:set', arg: { key, value: { a: 1 } } });
    assert.equal(set.ok, false);
    assert.match(set.error, /reserved name/);
    assert.equal(validateInvoke({ ch: 'ui:get', arg: { key } }).ok, false);
  }
  // The case from the finding, as the IPC layer delivers it (parsed JSON).
  assert.throws(() => Hh['ui:set'](JSON.parse('{"key":"__proto__","value":{"polluted":true}}')), /reserved name/);
  assert.equal({}.polluted, undefined);
  // An argument that itself carries an own "__proto__" member changes nothing about the real key.
  assert.equal(Hh['ui:set'](JSON.parse('{"key":"k1","value":{"a":1},"__proto__":{"key":"__proto__"}}')), true);
  assert.deepEqual(Hh['ui:get']({ key: 'k1' }), { a: 1 });
  // Ordinary keys that merely contain those words still work, and what is saved can be read back.
  for (const key of ['drawings:hl:BTC', 'workspace:constructor', 'x.__proto__.y']) {
    assert.equal(Hh['ui:set']({ key, value: [key] }), true);
    assert.deepEqual(Hh['ui:get']({ key }), [key]);
    assert.equal(validateInvoke({ ch: 'ui:set', arg: { key, value: [key] } }).ok, true);
  }
});

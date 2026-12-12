'use strict';
// Headless runner: argument parsing, the secrets file (permissions, refused money-moving keys), and the
// in-process host channel.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../server/headless');

test('arguments', () => {
  assert.deepEqual(H.parseArgs(['--data', '/d', '--secrets', '/s', '--status-port', '9000', '--no-meme']), { data: '/d', secrets: '/s', statusPort: 9000, meme: false });
  assert.equal(H.parseArgs(['--no-status']).statusPort, 0);
  assert.throws(() => H.parseArgs(['--status-port', '80']), /1024/);
  assert.throws(() => H.parseArgs(['--live']), /unknown argument/);
});

test('secrets: refuses files other users can read, and every key that can move money', () => {
  const file = 'anthropic=sk-ant-1\n# comment\njupiter="jk"\nsolWallet=SECRET\nhlAgentKey=0xabc\nhlAgentKeyTestnet=0xdef\nweird=1\nbroken line\n';
  const ok = H.readSecrets('/s', { platform: 'linux', stat: () => ({ mode: 0o100600 }), read: () => file });
  assert.deepEqual(ok.secrets, { anthropic: 'sk-ant-1', jupiter: 'jk' });
  assert.deepEqual(ok.refused.sort(), ['hlAgentKey', 'hlAgentKeyTestnet', 'solWallet']);
  assert.ok(ok.ignored.includes('weird'));
  assert.throws(() => H.readSecrets('/s', { platform: 'linux', stat: () => ({ mode: 0o100644 }), read: () => file }), /chmod 600/);
  for (const k of H.REFUSED) assert.ok(!H.ALLOWED.has(k));
  assert.deepEqual(H.readSecrets(null).secrets, {});
});

test('the in-process channel speaks the host protocol (invoke -> result)', async () => {
  const p = new H.Port();
  p.on('message', (e) => { const m = e.data; if (m.k === 'invoke') p.postMessage({ k: 'result', id: m.id, ok: m.ch === 'ok:ch', data: 42, error: 'nope' }); });
  p.onEngine = (m) => { if (m.k === 'result') p.result(m); };
  assert.equal(await p.invoke('ok:ch'), 42);
  await assert.rejects(() => p.invoke('bad:ch'), /nope/);
});

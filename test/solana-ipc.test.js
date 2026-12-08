// Memecoin desk channels: main.js shape validation + key formats, engine handlers re-validate.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateInvoke, SECRET_NAMES, CHANNELS } = require('../main.js');
const { createHandlers } = require('../engine/ipc');
const { SECRET_NAMES: ENGINE_SECRETS } = require('../engine/engine');

const v = (ch, arg) => validateInvoke({ ch, arg });

test('main: meme channels are allowlisted and validated', () => {
  for (const ch of ['meme:status', 'meme:config', 'meme:approve', 'meme:flatten', 'meme:selftest']) assert.ok(CHANNELS.includes(ch), ch);
  assert.equal(v('meme:status').ok, true);
  assert.equal(v('meme:status', { x: 1 }).ok, false);
  assert.equal(v('meme:approve', { id: '0b7f2a5e-1c2d-4e5f-8a9b-0c1d2e3f4a5b', approve: true }).ok, true);
  assert.equal(v('meme:approve', { id: 'not-a-uuid', approve: true }).ok, false);
  assert.equal(v('meme:approve', { id: '0b7f2a5e-1c2d-4e5f-8a9b-0c1d2e3f4a5b', approve: 'yes' }).ok, false);
  assert.equal(v('meme:flatten', { env: 'live' }).ok, true);
  assert.equal(v('meme:flatten', { env: 'mainnet' }).ok, false);
  assert.equal(v('meme:config', { risk: { sizeSol: 0.1 }, running: true }).ok, true);
  assert.equal(v('meme:config', { risk: { sizeSol: '0.1; rm' } }).ok, false);
  assert.equal(v('meme:config', { liveCapSol: 3 }).ok, false, 'cap above the 1 SOL hard cap is refused at the boundary');
  assert.equal(v('meme:config', { env: 'live', __proto__: { x: 1 } }).ok, false, 'objects with a foreign prototype are refused');
  assert.equal(v('meme:config', { walletSecret: 'x' }).ok, false, 'unknown keys are refused');
});

test('main: Solana secrets are known on both sides and format-checked', () => {
  for (const k of ['solRpc', 'jupiter', 'solWallet']) { assert.ok(SECRET_NAMES.includes(k)); assert.ok(ENGINE_SECRETS.includes(k)); }
  assert.equal(v('keys:set', { name: 'solRpc', value: 'https://mainnet.helius-rpc.com/?api-key=abc123' }).ok, true);
  assert.equal(v('keys:set', { name: 'solRpc', value: 'http://insecure.example' }).ok, false);
  assert.equal(v('keys:set', { name: 'solWallet', value: '4'.repeat(88) }).ok, true);
  assert.equal(v('keys:set', { name: 'solWallet', value: '[1,2,3]' }).ok, false);
  assert.equal(v('keys:set', { name: 'solWallet', value: '0x' + 'a'.repeat(64) }).ok, false);
  assert.equal(v('keys:set', { name: 'solWallet', value: '' }).ok, true, 'removing the key is allowed');
});

test('engine handlers: re-validate and always act as the user', async () => {
  const calls = [];
  const E = { meme: { status: () => ({ ok: 1 }), selfTest: async () => ({ ok: true }), configure: (a, by) => { calls.push(['cfg', a, by]); return { ok: true }; }, decide: async (id, ap, by) => { calls.push(['dec', id, ap, by]); return { ok: true }; }, flatten: async (env, by) => { calls.push(['flat', env, by]); return { ok: true }; } } };
  const H = createHandlers(E);
  assert.deepEqual(H['meme:status'](), { ok: 1 });
  H['meme:config']({ risk: { sizeSol: 0.2 } });
  assert.throws(() => H['meme:config']({ risk: { sizeSol: 'x' } }), /must be a number/);
  assert.throws(() => H['meme:config']({ evil: 1 }), /unknown key/);
  await H['meme:approve']({ id: '0b7f2a5e-1c2d-4e5f-8a9b-0c1d2e3f4a5b', approve: false });
  assert.throws(() => H['meme:approve']({ id: 'x', approve: true }), /invalid format/);
  await H['meme:flatten']({ env: 'paper' });
  await H['meme:flatten']();
  assert.deepEqual(calls.map((c) => c[c.length - 1]), ['user', 'user', 'user', 'user']);
});

test('SEC contact accepts "Name email" (its own placeholder) but still requires an email', () => {
  assert.equal(v('keys:set', { name: 'secContact', value: 'Jane Doe jane@example.com' }).ok, true);
  assert.equal(v('keys:set', { name: 'secContact', value: 'jane@example.com' }).ok, true);
  assert.equal(v('keys:set', { name: 'secContact', value: 'Jane Doe' }).ok, false);
  assert.equal(v('keys:set', { name: 'secContact', value: 'Jane\tjane@example.com' }).ok, false);
  assert.equal(v('keys:set', { name: 'anthropic', value: 'sk ant' }).ok, false, 'other keys still refuse spaces');
});

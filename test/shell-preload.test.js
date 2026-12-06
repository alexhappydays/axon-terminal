// preload.js run in a sandbox with a fake electron module: exposes exactly { invoke, on }, blocks
// unknown channels, forwards invokes as ('axon', { ch, arg }), delivers port and 'evt' messages,
// replaces the port on a new hand-off, and buffers start-up events until a listener exists.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Objects created inside the vm sandbox have that realm's prototypes; compare as plain JSON.
const plain = (x) => JSON.parse(JSON.stringify(x));
const SRC = fs.readFileSync(path.join(__dirname, '..', 'preload.js'), 'utf8');

function load() {
  const handlers = {};
  const sent = [];
  const invoked = [];
  let exposed = null, exposedName = null;
  const ipcRenderer = {
    on: (ch, fn) => { handlers[ch] = fn; },
    send: (ch, ...a) => sent.push([ch, ...a]),
    invoke: (ch, msg) => { invoked.push([ch, msg]); return Promise.resolve({ echoed: msg }); },
  };
  const contextBridge = { exposeInMainWorld: (name, api) => { exposedName = name; exposed = api; } };
  const errors = [];
  const sandbox = {
    require: (m) => { if (m === 'electron') return { contextBridge, ipcRenderer }; throw new Error(`sandboxed preload cannot require ${m}`); },
    console: { error: (...a) => errors.push(a.join(' ')), warn: () => {}, log: () => {} },
  };
  vm.runInNewContext(SRC, sandbox, { filename: 'preload.js' });
  return { handlers, sent, invoked, api: exposed, name: exposedName, errors };
}

function fakePort() {
  return { closed: false, started: false, onmessage: null, close() { this.closed = true; }, start() { this.started = true; } };
}

test('exposes exactly window.axon = { invoke, on }, frozen', () => {
  const { api, name } = load();
  assert.equal(name, 'axon');
  assert.deepEqual(plain(Object.keys(api).sort()), ['invoke', 'on']);
  assert.ok(Object.isFrozen(api));
});

test('requests an engine port once at load', () => {
  const { sent } = load();
  assert.deepEqual(plain(sent), [['engine-port:request']]);
});

test('invoke blocks unknown channels and forwards allowed ones on the single axon channel', async () => {
  const { api, invoked } = load();
  await assert.rejects(api.invoke('fs:read', {}), /blocked channel/);
  await assert.rejects(api.invoke(undefined), /blocked channel/);
  await assert.rejects(api.invoke({ toString: () => 'state:get' }), /blocked channel/);
  assert.equal(invoked.length, 0);
  const r = await api.invoke('chart:history', { key: 'hl:BTC', tf: '1h' });
  assert.deepEqual(plain(invoked), [['axon', { ch: 'chart:history', arg: { key: 'hl:BTC', tf: '1h' } }]]);
  assert.deepEqual(plain(r), { echoed: { ch: 'chart:history', arg: { key: 'hl:BTC', tf: '1h' } } });
});

test('port and evt messages reach listeners as { type, data }; malformed ones are ignored', () => {
  const { api, handlers } = load();
  const got = [];
  api.on((e) => got.push(e));
  const p = fakePort();
  handlers['engine-port']({ ports: [p] });
  assert.ok(p.started);
  p.onmessage({ data: { type: 'mids', data: { BTC: { p: 1 } } } });
  p.onmessage({ data: 'garbage' });
  p.onmessage({ data: { data: 1 } });
  handlers.evt({}, { type: 'log', data: { msg: 'shell notice' } });
  assert.deepEqual(plain(got), [{ type: 'mids', data: { BTC: { p: 1 } } }, { type: 'log', data: { msg: 'shell notice' } }]);
});

test('a fresh port replaces and closes the old one', () => {
  const { api, handlers } = load();
  const got = [];
  api.on((e) => got.push(e.type));
  const a = fakePort(), b = fakePort();
  handlers['engine-port']({ ports: [a] });
  handlers['engine-port']({ ports: [b] });
  assert.ok(a.closed);
  assert.ok(!b.closed);
  b.onmessage({ data: { type: 'tick', data: 1 } });
  assert.deepEqual(got, ['tick']);
});

test('events before the first listener are buffered and delivered once', () => {
  const { api, handlers } = load();
  const p = fakePort();
  handlers['engine-port']({ ports: [p] });
  p.onmessage({ data: { type: 'boot', data: { step: 'a' } } });
  handlers.evt({}, { type: 'log', data: 1 });
  const got = [];
  api.on((e) => got.push(e.type));
  assert.deepEqual(got, ['boot', 'log']);
  const got2 = [];
  api.on((e) => got2.push(e.type));
  p.onmessage({ data: { type: 'mids', data: {} } });
  assert.deepEqual(got, ['boot', 'log', 'mids']);
  assert.deepEqual(got2, ['mids'], 'second listener does not get the start-up replay');
});

test('a throwing listener does not stop the others; on() returns an unsubscribe', () => {
  const { api, handlers, errors } = load();
  const got = [];
  api.on(() => { throw new Error('boom'); });
  const off = api.on((e) => got.push(e.type));
  handlers.evt({}, { type: 'a', data: 1 });
  off();
  handlers.evt({}, { type: 'b', data: 1 });
  assert.deepEqual(got, ['a']);
  assert.ok(errors.some((e) => /listener failed on a/.test(e)));
  assert.throws(() => api.on('not a function'), /needs a function/);
});

test('an engine-port message without a port is reported, not ignored silently', () => {
  const { handlers, errors } = load();
  handlers['engine-port']({ ports: [] });
  assert.ok(errors.some((e) => /carried no port/.test(e)));
});

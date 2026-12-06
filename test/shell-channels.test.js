// The invoke allowlist in main.js and preload.js must be identical, and must cover every channel
// the renderer actually invokes (grepped from renderer/**, excluding the vendored chart library).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { CHANNELS, MAIN_CHANNELS, validateInvoke } = require('../main.js');

const ROOT = path.join(__dirname, '..');

function preloadChannels() {
  const src = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
  const m = /const CHANNELS = Object\.freeze\((\[[\s\S]*?\])\);/.exec(src);
  assert.ok(m, 'preload.js declares a frozen CHANNELS array');
  return vm.runInNewContext(m[1]);
}

function rendererFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'vendor') rendererFiles(p, out); }
    else if (/\.m?js$/.test(e.name)) out.push(p);
  }
  return out;
}

// Literal channel names passed to invoke()/call() (and the datasource's sub/unsub channel names).
function rendererChannels() {
  const found = new Map();
  for (const f of rendererFiles(path.join(ROOT, 'renderer'))) {
    const src = fs.readFileSync(f, 'utf8');
    const re = /\b(?:invoke|call)\(\s*['"]([a-z]+:[A-Za-z:_-]+|[a-z]+)['"]/g;
    let m;
    while ((m = re.exec(src))) if (!found.has(m[1])) found.set(m[1], path.relative(ROOT, f));
    // addSub(map, id, fn, 'chart:sub', 'chart:unsub', arg) style indirections
    const re2 = /['"]((?:chart|trades|book):(?:sub|unsub|watch))['"]/g;
    while ((m = re2.exec(src))) if (!found.has(m[1])) found.set(m[1], path.relative(ROOT, f));
    // long-running job buttons pass the channel through a helper: longJob('model', 'model:train')
    const re3 = /\b(?:longJob|long)\([^)]*?['"]([a-z]+:[a-z]+)['"]/g;
    while ((m = re3.exec(src))) if (!found.has(m[1])) found.set(m[1], path.relative(ROOT, f));
  }
  return found;
}

test('main and preload allowlists are identical and frozen', () => {
  const pre = preloadChannels();
  assert.deepEqual([...pre].sort(), [...CHANNELS].sort());
  assert.equal(new Set(CHANNELS).size, CHANNELS.length, 'no duplicates');
  assert.ok(Object.isFrozen(CHANNELS));
  for (const ch of MAIN_CHANNELS) assert.ok(CHANNELS.includes(ch), `${ch} is allowlisted`);
});

test('every renderer invoke channel is allowlisted and has a validator', () => {
  const used = rendererChannels();
  assert.ok(used.size >= 30, `found ${used.size} channels in renderer/**`);
  for (const ch of ['model:train', 'evolve:run', 'chart:sub', 'trades:unsub', 'research:result']) assert.ok(used.has(ch), `scan finds ${ch}`);
  const missing = [...used].filter(([ch]) => !CHANNELS.includes(ch)).map(([ch, f]) => `${ch} (${f})`);
  // Local bus names like call('x') without a colon are not IPC channels unless allowlisted.
  const real = missing.filter((s) => s.includes(':') || CHANNELS.some((c) => s.startsWith(c)));
  assert.deepEqual(real, [], `renderer uses channels missing from the allowlist: ${real.join(', ')}`);
  for (const ch of CHANNELS) {
    const r = validateInvoke({ ch, arg: Symbol('probe') });
    // Every channel must be validated (a Symbol is never a valid argument); none may throw raw.
    assert.equal(r.ok, false, `${ch} has a validator that rejects garbage`);
  }
});

test('contract and integration channels are present', () => {
  for (const ch of ['state:get', 'chart:history', 'chart:sub', 'chart:unsub', 'trades:sub', 'trades:unsub', 'book:watch',
    'funding:history', 'oi:history', 'ui:get', 'ui:set', 'alerts:list', 'alerts:add', 'alerts:remove', 'alerts:test', 'agent:control',
    'proposal:decide', 'risk:kill', 'risk:reset', 'exec:flatten', 'env:status', 'memory:search', 'perf:query', 'track:record', 'history:study', 'account:get', 'order:place',
    'settings:set', 'keys:set', 'engine:control', 'position:close', 'open:external', 'win', 'ask', 'backtest',
    'model:train', 'evolve:run', 'market:basis', 'research:result']) {
    assert.ok(CHANNELS.includes(ch), ch);
  }
});

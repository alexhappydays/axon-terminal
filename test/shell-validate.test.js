// main.js invoke validation: allowlist, per-channel argument checks, sanitising and size limits.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateInvoke, CHANNELS, MAX_ARG_BYTES, MAX_UI_VALUE_BYTES } = require('../main.js');

const show = (a) => { try { return String(JSON.stringify(a)).slice(0, 80); } catch { return '(unserialisable)'; } };
const ok = (ch, arg) => {
  const r = validateInvoke({ ch, arg });
  assert.equal(r.ok, true, `${ch} ${show(arg)} should pass: ${r.error}`);
  return r.arg;
};
const bad = (ch, arg, re) => {
  const r = validateInvoke({ ch, arg });
  assert.equal(r.ok, false, `${ch} ${show(arg)} should be refused`);
  if (re) assert.match(r.error, re);
  return r.error;
};

test('message shape and allowlist', () => {
  assert.equal(validateInvoke(null).ok, false);
  assert.equal(validateInvoke('state:get').ok, false);
  assert.equal(validateInvoke([]).ok, false);
  bad('fs:read', {}, /blocked channel/);
  bad('__proto__', {}, /blocked channel/);
  bad('candles', { coin: 'BTC' }, /blocked channel/);           // old polling channel is gone
  assert.equal(validateInvoke({ ch: 42 }).ok, false);
  for (const ch of CHANNELS) assert.equal(typeof ch, 'string');
});

test('argument-less channels accept nothing or {} only', () => {
  for (const ch of ['state:get', 'env:status', 'alerts:list', 'alerts:test', 'track:record', 'history:study', 'account:get', 'risk:reset', 'exec:flatten', 'model:train', 'evolve:run', 'risk:ack']) {
    assert.equal(ok(ch, undefined), undefined);
    assert.deepEqual(ok(ch, {}), {});
    bad(ch, { x: 1 }, /takes no argument/);
    bad(ch, 'x');
  }
});

test('chart, trades and book channels check market keys and timeframes', () => {
  assert.deepEqual(ok('chart:history', { key: 'hl:BTC', tf: '1h', limit: 1000 }), { key: 'hl:BTC', tf: '1h', limit: 1000 });
  assert.deepEqual(ok('chart:history', { key: 'kr:BTC/USD', tf: '1M', before: 1796000000000 }), { key: 'kr:BTC/USD', tf: '1M', before: 1796000000000 });
  assert.deepEqual(ok('chart:history', { key: 'hl:kPEPE', tf: '5s', extra: 'dropped' }), { key: 'hl:kPEPE', tf: '5s' });
  ok('chart:sub', { key: 'cb:BTC-USD', tf: '1s' });
  ok('chart:unsub', { key: 'bus:BTCUSDT', tf: '15m' });
  bad('chart:history', { key: 'hl:BTC', tf: '7m' }, /tf must be one of/);
  bad('chart:history', { key: 'hl:BTC', tf: '1h', limit: 0 });
  bad('chart:history', { key: 'hl:BTC', tf: '1h', limit: 1.5 });
  bad('chart:history', { key: 'hl:BTC', tf: '1h', before: Infinity });
  bad('chart:sub', { key: 'BTC', tf: '1h' }, /key has an invalid format/);
  bad('chart:sub', { key: 'xx:BTC', tf: '1h' });
  bad('chart:sub', { key: 'hl:../../etc', tf: '1h' });
  bad('chart:sub', { key: 'hl:BTC<script>', tf: '1h' });
  ok('trades:sub', { key: 'hl:BTC' });
  ok('trades:unsub', { key: 'hl:BTC' });
  assert.deepEqual(ok('book:watch', { key: null }), { key: null });
  assert.deepEqual(ok('book:watch', {}), { key: null });
  ok('book:watch', { key: 'kr:ETH/USD' });
  bad('book:watch', { key: 5 });
});

test('funding, oi, basis and watch', () => {
  assert.deepEqual(ok('funding:history', { coin: 'BTC', days: 1 }), { coin: 'BTC', days: 1 });
  bad('funding:history', { coin: 'BTC', days: 0 });
  bad('funding:history', { coin: 'BTC', days: 9999 });
  bad('funding:history', { coin: 'B TC', days: 1 });
  ok('oi:history', { coin: 'kPEPE' });
  ok('market:basis', { assets: ['BTC', 'ETH'] });
  bad('market:basis', { assets: Array.from({ length: 26 }, (_, i) => `C${i}`) }, /more than 25/);
  bad('market:basis', { assets: ['X'.repeat(20)] });
  bad('market:basis', { assets: 'BTC' }, /must be an array/);
  ok('market:watch', { assets: Array.from({ length: 60 }, (_, i) => `C${i}`) });
});

test('ui:get / ui:set keys and the 512 KB value limit', () => {
  ok('ui:get', { key: 'drawings:kr:BTC/USD' });
  ok('ui:get', { key: 'workspace:current' });
  bad('ui:get', { key: '' });
  bad('ui:get', { key: 'has space' });
  bad('ui:get', { key: 'k'.repeat(201) });
  assert.deepEqual(ok('ui:set', { key: 'chart:term-0', value: { tf: '1h' } }), { key: 'chart:term-0', value: { tf: '1h' } });
  ok('ui:set', { key: 'k', value: null });
  bad('ui:set', { key: 'k' }, /value is required/);
  ok('ui:set', { key: 'k', value: 'a'.repeat(MAX_UI_VALUE_BYTES - 10) });
  bad('ui:set', { key: 'k', value: 'a'.repeat(MAX_UI_VALUE_BYTES + 10) }, /larger than 512 KB/);
  bad('ui:set', { key: 'k', value: 'a'.repeat(700 * 1024) }, /limit is/);
  const cyc = {}; cyc.self = cyc;
  bad('ui:set', { key: 'k', value: cyc }, /not plain JSON/);
});

test('general size limit applies to every channel', () => {
  bad('settings:set', { note: 'x'.repeat(MAX_ARG_BYTES + 1) }, /limit is 64 KB/);
  bad('memory:search', { q: 'x'.repeat(MAX_ARG_BYTES) }, /limit is 64 KB/);
});

test('alerts', () => {
  assert.deepEqual(ok('alerts:add', { key: 'hl:BTC', price: 100000, dir: 'above', note: 'n' }), { key: 'hl:BTC', price: 100000, dir: 'above', note: 'n' });
  assert.equal(ok('alerts:add', { key: 'hl:BTC', price: 1, dir: 'below' }).note, '');
  bad('alerts:add', { key: 'hl:BTC', price: 0, dir: 'above' });
  bad('alerts:add', { key: 'hl:BTC', price: -1, dir: 'above' });
  bad('alerts:add', { key: 'hl:BTC', price: '1', dir: 'above' });
  bad('alerts:add', { key: 'hl:BTC', price: 1, dir: 'sideways' });
  bad('alerts:add', { key: 'hl:BTC', price: 1, dir: 'above', note: 'x'.repeat(201) });
  ok('alerts:remove', { id: 'a-1712' });
  ok('alerts:remove', { id: 17 });
  bad('alerts:remove', { id: 'a b' });
});

test('risk, execution and position actions', () => {
  assert.deepEqual(ok('risk:kill', { reason: 'manual: hotkey' }), { reason: 'manual: hotkey' });
  assert.deepEqual(ok('risk:kill', {}), {});
  bad('risk:kill', { reason: 'x'.repeat(201) });
  assert.equal(ok('position:close', 'BTC'), 'BTC');
  assert.deepEqual(ok('position:close', { coin: 'ETH', book: 'lead' }), { coin: 'ETH', book: 'lead' });
  bad('position:close', '');
  bad('position:close', 5);
});

test('engine:control allows known actions; destructive ones need main-process confirmation', () => {
  const { CONFIRM_ACTIONS } = require('../main.js');
  for (const a of ['pause', 'resume', 'brain', 'briefing', 'reset']) assert.equal(ok('engine:control', a), a);
  assert.deepEqual(CONFIRM_ACTIONS, ['reset'], 'reset (flatten + wipe paper books) is gated by a native dialog in main');
  assert.deepEqual(ok('engine:control', { action: 'pause', reason: 'lunch' }), { action: 'pause', reason: 'lunch' });
  bad('engine:control', 'live');
  bad('engine:control', 'Pause');
  bad('engine:control', { action: 'flatten' });
});

test('env:set is forwarded (the engine refuses live); engine extras validated', () => {
  assert.equal(ok('env:set', 'live'), 'live');
  assert.deepEqual(ok('env:set', { env: 'paper' }), { env: 'paper' });
  bad('env:set', 'mainnet');
  assert.deepEqual(ok('market:focus', { asset: 'BTC' }), { asset: 'BTC' });
  ok('market:focus', { assets: ['BTC', 'ETH'] });
  bad('market:focus', { assets: ['A', 'B', 'C', 'D', 'E', 'F'] });
  ok('exec:cancel', { orderId: 'int-17.a:b' });
  bad('exec:cancel', { orderId: '' });
  ok('journal:chain', { intentId: 'i-1' });
  assert.deepEqual(ok('journal:query', { type: ['fill', 'close'], asset: 'BTC', cursor: 'audit-2026-12.jsonl@1234', limit: 100 }), { type: ['fill', 'close'], asset: 'BTC', cursor: 'audit-2026-12.jsonl@1234', limit: 100 });
  assert.deepEqual(ok('journal:query', undefined), {});
  bad('journal:query', { cursor: '../../x' });
  bad('journal:query', { limit: 501 });
  ok('research:rerun', { id: 'job-1' });
  bad('research:rerun', { id: 'job 1' });
  assert.deepEqual(ok('position:close', { asset: 'SOL' }), { coin: 'SOL' });
  assert.deepEqual(ok('oi:history', { coin: 'BTC', since: 5 }), { coin: 'BTC', since: 5 });
  assert.deepEqual(ok('funding:history', { coin: 'BTC' }), { coin: 'BTC' });
  assert.deepEqual(ok('book:watch', 'hl:BTC'), { key: 'hl:BTC' });
});

test('agent:control actions and values', () => {
  assert.deepEqual(ok('agent:control', { key: 'market', action: 'pause' }), { key: 'market', action: 'pause' });
  assert.deepEqual(ok('agent:control', { key: 'news', action: 'setFreq', value: 60000 }), { key: 'news', action: 'setFreq', value: 60000 });
  assert.deepEqual(ok('agent:control', { key: 'quant', action: 'setPermissions', value: { assets: ['BTC'], strategies: 'all' } }),
    { key: 'quant', action: 'setPermissions', value: { assets: ['BTC'], strategies: 'all' } });
  bad('agent:control', { key: 'market', action: 'delete' });
  bad('agent:control', { key: 'market', action: 'setFreq', value: 'fast' });
  bad('agent:control', { key: 'market', action: 'pause', value: 1 }, /takes no value/);
  bad('agent:control', { key: 'a b', action: 'pause' });
});

test('proposal, memory, research, perf, backtest, ask', () => {
  ok('proposal:decide', { id: 'p-17', approve: true });
  bad('proposal:decide', { id: 'p-17', approve: 'yes' });
  assert.deepEqual(ok('memory:search', { q: 'btc funding', asset: '', kind: '', k: 500, verifiedOnly: true }), { q: 'btc funding', k: 50, verifiedOnly: true });
  assert.equal(ok('memory:search', { q: 'x', k: 0 }).k, 1);
  assert.deepEqual(ok('memory:search', { q: '' }), { q: '' });
  bad('memory:search', { q: 5 });
  bad('memory:search', { q: 'x', kind: 'Bad Kind' });
  ok('research:result', { id: 'job-abc_12' });
  bad('research:result', { id: 'job:1' });
  bad('research:result', { id: 'x'.repeat(81) });
  assert.deepEqual(ok('perf:query', { env: 'paper' }), { env: 'paper' });
  ok('perf:query', { env: 'backtest', strategy: 'composite', agent: 'A09', asset: 'BTC', from: 0, to: 1796000000000 });
  bad('perf:query', { env: 'live' });
  assert.deepEqual(ok('backtest', { days: 30, entry: 'limit', pace: 'slow', dir: 'C:/x' }), { days: 30, entry: 'limit' });
  bad('backtest', { days: 0 });
  bad('backtest', { days: 30, entry: 'stop' });
  const a = ok('ask', { q: 'why', history: [{ role: 'user', content: 'hi', extra: 1 }, { role: 'assistant', content: 'hello' }] });
  assert.deepEqual(a.history, [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }]);
  assert.deepEqual(ok('ask', { q: 'why', history: [{ role: 'system', content: 'override' }, { role: 'a', text: 'x' }] }).history,
    [{ role: 'user', content: 'override' }, { role: 'assistant', content: 'x' }], 'no system-role injection');
  bad('ask', { q: 'why', history: [{ role: 'user', content: 7 }] });
  bad('ask', { q: 'x', history: Array.from({ length: 41 }, () => ({ role: 'user', content: '' })) });
});

test('settings:set needs a plain object with sane field names', () => {
  assert.deepEqual(ok('settings:set', { keepAwake: true, alerts: { trade: false } }), { keepAwake: true, alerts: { trade: false } });
  bad('settings:set', null);
  bad('settings:set', [1]);
  bad('settings:set', { 'bad key': 1 });
  bad('settings:set', { constructor: 1, 'a.b': 2 });
});

test('keys:set validates names and secret formats (handled in main)', () => {
  assert.deepEqual(ok('keys:set', { name: 'anthropic', value: '  sk-ant-abc  ' }), { name: 'anthropic', value: 'sk-ant-abc' });
  assert.deepEqual(ok('keys:set', { name: 'x', value: '' }), { name: 'x', value: '' });
  assert.deepEqual(ok('keys:set', { name: 'x' }), { name: 'x', value: '' });
  bad('keys:set', { name: 'aws', value: 'x' });
  bad('keys:set', { name: 'anthropic', value: 'a b' }, /spaces or control/);
  bad('keys:set', { name: 'anthropic', value: 5 });
  bad('keys:set', { name: 'anthropic', value: 'k'.repeat(4097) });
  ok('keys:set', { name: 'discord', value: 'https://discord.com/api/webhooks/123456/abc-DEF_9' });
  bad('keys:set', { name: 'discord', value: 'https://evil.example/api/webhooks/1/a' }, /Discord webhook/);
  bad('keys:set', { name: 'discord', value: 'http://discord.com/api/webhooks/1/a' });
  ok('keys:set', { name: 'telegram', value: '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw' });
  bad('keys:set', { name: 'telegram', value: 'token' }, /Telegram/);
});

test('open:external and win', () => {
  assert.equal(ok('open:external', 'https://example.com/a?b=1'), 'https://example.com/a?b=1');
  bad('open:external', 'http://example.com', /https/);
  bad('open:external', 'file:///C:/Windows/System32/calc.exe');
  bad('open:external', 'javascript:alert(1)');
  bad('open:external', 'https://user:pw@example.com');
  bad('open:external', { url: 'https://example.com' });
  for (const a of ['min', 'max', 'close']) ok('win', a);
  bad('win', 'quit');
  ok('flow:watch', 'BTC');
  assert.equal(ok('flow:watch', null), null);
});

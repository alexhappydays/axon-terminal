// Read-only Hyperliquid account view: parsing, address validation, caching and failure behaviour.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { Account, parsePerps, parseSpot, validAddress, maskAddress } = require('../engine/account');
const { validateSettings, defaultSettings } = require('../engine/engine');

const ADDR = '0x' + 'ab12'.repeat(10);
const STATE = {
  marginSummary: { accountValue: '1523.45', totalNtlPos: '3000.0', totalRawUsd: '0', totalMarginUsed: '600.0' },
  withdrawable: '923.45', time: 1796000000000,
  assetPositions: [
    { type: 'oneWay', position: { coin: 'BTC', szi: '-0.02', entryPx: '52000.0', positionValue: '1030.0', unrealizedPnl: '10.0', leverage: { type: 'cross', value: 5 }, liquidationPx: '61000.5', marginUsed: '206.0', returnOnEquity: '0.048' } },
    { type: 'oneWay', position: { coin: 'ETH', szi: '1.25', entryPx: '1570.0', positionValue: '1970.0', unrealizedPnl: '-7.5', leverage: { type: 'isolated', value: 3 }, liquidationPx: null, marginUsed: '394.0' } },
    { type: 'oneWay', position: { coin: 'SOL', szi: '0.0', entryPx: null } },
  ],
};

test('address validation accepts only a 0x + 40 hex public address', () => {
  assert.ok(validAddress(ADDR));
  for (const bad of ['', 'abc', '0x123', ADDR + 'ff', ADDR.slice(2), 'a'.repeat(64), '0x' + 'g'.repeat(40), null, 12]) assert.equal(validAddress(bad), false, String(bad));
  assert.equal(maskAddress(ADDR), `${ADDR.slice(0, 6)}…${ADDR.slice(-4)}`);
  // a 64-hex private key can never be saved in the address setting
  const r = validateSettings(defaultSettings(), { hlAddress: '0x' + 'a'.repeat(64) });
  assert.equal(r.settings.hlAddress, '');
  assert.ok(r.rejected.some((x) => /hlAddress/.test(x)));
  assert.equal(validateSettings(defaultSettings(), { hlAddress: ADDR }).settings.hlAddress, ADDR);
});

test('perps and spot replies are parsed without inventing values', () => {
  const p = parsePerps(STATE);
  assert.equal(p.accountValue, 1523.45); assert.equal(p.marginUsed, 600); assert.equal(p.withdrawable, 923.45);
  assert.equal(p.positions.length, 2, 'zero-size rows are dropped');
  assert.deepEqual(p.positions.map((x) => [x.coin, x.side, x.size]), [['ETH', 'long', 1.25], ['BTC', 'short', 0.02]]);
  assert.equal(p.positions[0].liquidation, null, 'a missing liquidation price stays null');
  assert.equal(p.positions[1].leverage, 5);
  assert.throws(() => parsePerps({}), /unexpected reply/);
  assert.throws(() => parsePerps(null), /unexpected reply/);
  assert.deepEqual(parseSpot({ balances: [{ coin: 'USDC', total: '12.5', hold: '0' }, { coin: 'HYPE', total: '0.0' }, null] }), [{ coin: 'USDC', total: 12.5, hold: 0 }]);
  assert.deepEqual(parseSpot(null), []);
});

test('get(): unconfigured, cached, and failed reads', async () => {
  let addr = '', t = 1000, calls = [], fail = false;
  const acct = new Account({ getAddress: () => addr, now: () => t, info: async (body) => { calls.push(body); if (fail) throw new Error('HTTP 502'); return body.type === 'clearinghouseState' ? STATE : { balances: [] }; } });
  let r = await acct.get();
  assert.equal(r.configured, false); assert.equal(calls.length, 0, 'no request without an address');
  addr = 'not-an-address';
  r = await acct.get();
  assert.equal(r.configured, false); assert.match(r.error, /not a valid/); assert.equal(calls.length, 0);
  addr = ADDR;
  r = await acct.get();
  assert.equal(r.configured, true); assert.equal(r.readOnly, true); assert.equal(r.error, null);
  assert.equal(r.address, maskAddress(ADDR)); assert.equal(r.perps.accountValue, 1523.45);
  assert.deepEqual(calls.map((c) => c.type), ['clearinghouseState', 'spotClearinghouseState']);
  assert.ok(calls.every((c) => c.user === ADDR && Object.keys(c).length === 2), 'only type and user are sent');
  await acct.get();
  assert.equal(calls.length, 2, 'served from cache inside 10 s');
  t += 11000; fail = true;
  r = await acct.get();
  assert.match(r.error, /502/); assert.equal(r.stale, true); assert.equal(r.asOf, 1000, 'the last good reading keeps its own timestamp');
  const cold = new Account({ getAddress: () => ADDR, info: async () => { throw new Error('offline'); } });
  r = await cold.get();
  assert.equal(r.perps, null); assert.equal(r.stale, false); assert.match(r.error, /offline/);
});

test('the account module has no order, signing or key path', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'engine', 'account.js'), 'utf8');
  assert.ok(!/\/exchange|privateKey|secret|sign\(|wallet\.sign|type:\s*'order'/i.test(src.replace(/\/\/.*$/gm, '')));
  assert.equal((src.match(/this\.info\(/g) || []).length, 2, 'exactly two reads');
});

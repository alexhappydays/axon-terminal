'use strict';
// Hyperliquid signing, checked against the official hyperliquid-python-sdk test vectors
// (tests/signing_test.py). If any of these fail, orders would be rejected or, worse, signed wrongly.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../engine/hl/sign');

const KEY = '0x0123456789012345678901234567890123456789012345678901234567890123';
const VAULT = '0x1719884eb866cb12b2287399b15f7db5e7d775ea';
const both = (action, vault, expect) => {
  for (const [mainnet, e] of [[true, expect[0]], [false, expect[1]]]) {
    const s = H.signL1Action(KEY, action, vault, 0, null, mainnet);
    assert.deepEqual(s, e, `${mainnet ? 'mainnet' : 'testnet'} signature`);
    assert.equal(H.recoverL1Signer(action, s, vault, 0, null, mainnet), H.addressOf(KEY), 'recovers to the signer');
  }
};
const order = (o) => H.orderAction([H.orderWire({ asset: 1, isBuy: true, limitPx: 100, sz: 100, reduceOnly: false, ...o })]);

test('phantom agent hash matches production (test_phantom_agent_creation_matches_production)', () => {
  const a = H.orderAction([H.orderWire({ asset: 4, isBuy: true, limitPx: 1670.1, sz: 0.0147, orderType: { limit: { tif: 'Ioc' } } })]);
  assert.equal(`0x${H.hex(H.actionHash(a, null, 1677777606040, null))}`, '0x0fcbeda5ae3c4950a548021552a4fea2226858c4453571bf3f24ba017eac2908');
});

test('L1 action signing (test_l1_action_signing_matches, _with_vault)', () => {
  const action = { type: 'dummy', num: H.floatToIntForHashing(1000) };
  both(action, null, [
    { r: '0x53749d5b30552aeb2fca34b530185976545bb22d0b3ce6f62e31be961a59298', s: '0x755c40ba9bf05223521753995abb2f73ab3229be8ec921f350cb447e384d8ed8', v: 27 },
    { r: '0x542af61ef1f429707e3c76c5293c80d01f74ef853e34b76efffcb57e574f9510', s: '0x17b8b32f086e8cdede991f1e2c529f5dd5297cbe8128500e00cbaf766204a613', v: 28 }]);
  both(action, VAULT, [
    { r: '0x3c548db75e479f8012acf3000ca3a6b05606bc2ec0c29c50c515066a326239', s: '0x4d402be7396ce74fbba3795769cda45aec00dc3125a984f2a9f23177b190da2c', v: 28 },
    { r: '0xe281d2fb5c6e25ca01601f878e4d69c965bb598b88fac58e475dd1f5e56c362b', s: '0x7ddad27e9a238d045c035bc606349d075d5c5cd00a6cd1da23ab5c39d4ef0f60', v: 27 }]);
});

test('order signing: limit GTC, with cloid, and a stop-loss trigger (tpsl) order', () => {
  both(order({ orderType: { limit: { tif: 'Gtc' } } }), null, [
    { r: '0xd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e', s: '0x2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e', v: 28 },
    { r: '0x82b2ba28e76b3d761093aaded1b1cdad4960b3af30212b343fb2e6cdfa4e3d54', s: '0x6b53878fc99d26047f4d7e8c90eb98955a109f44209163f52d8dc4278cbbd9f5', v: 27 }]);
  both(order({ orderType: { limit: { tif: 'Gtc' } }, cloid: '0x00000000000000000000000000000001' }), null, [
    { r: '0x41ae18e8239a56cacbc5dad94d45d0b747e5da11ad564077fcac71277a946e3', s: '0x3c61f667e747404fe7eea8f90ab0e76cc12ce60270438b2058324681a00116da', v: 27 },
    { r: '0xeba0664bed2676fc4e5a743bf89e5c7501aa6d870bdb9446e122c9466c5cd16d', s: '0x7f3e74825c9114bc59086f1eebea2928c190fdfbfde144827cb02b85bbe90988', v: 28 }]);
  both(order({ orderType: { trigger: { triggerPx: 103, isMarket: true, tpsl: 'sl' } } }), null, [
    { r: '0x98343f2b5ae8e26bb2587daad3863bc70d8792b09af1841b6fdd530a2065a3f9', s: '0x6b5bb6bb0633b710aa22b721dd9dee6d083646a5f8e581a20b545be6c1feb405', v: 27 },
    { r: '0x971c554d917c44e0e1b6cc45d8f9404f32172a9d3b3566262347d0302896a2e4', s: '0x206257b104788f80450f8e786c329daa589aa0b32ba96948201ae556d5637eac', v: 28 }]);
});

test('wire formatting and price/size rules', () => {
  assert.equal(H.floatToWire(1670.1), '1670.1'); assert.equal(H.floatToWire(100), '100'); assert.equal(H.floatToWire(0.0147), '0.0147'); assert.equal(H.floatToWire(-0), '0');
  assert.throws(() => H.floatToWire(0.123456789), /rounded/);
  assert.equal(H.floatToIntForHashing(1.033), 103300000);
  assert.equal(H.roundPx(97123.456, 5), 97123);             // 5 significant figures
  assert.equal(H.roundPx(3412.567, 4), 3412.6);
  assert.equal(H.roundPx(187.4567, 2), 187.46);              // ≤ 4 decimals and 5 sig figs
  assert.equal(H.roundSz(0.123456, 4), 0.1234, 'size rounds down');
  assert.match(H.cloidFrom('intent-1'), /^0x[0-9a-f]{32}$/);
  assert.equal(H.cloidFrom('intent-1'), H.cloidFrom('intent-1'), 'same intent, same id');
  assert.throws(() => H.parseKey('nope'), /64 hex/);
  assert.equal(H.addressOf(KEY), H.addressOf(KEY.slice(2)));
});

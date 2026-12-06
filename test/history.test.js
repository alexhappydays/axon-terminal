// Long-history study: file parsing, buy/sell and liquidity measures, and the train-then-test split.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const zlib = require('zlib');
const H = require('../engine/history');

const HOUR = 3600e3;

function zipOf(name, text, deflate = true) {
  const raw = Buffer.from(text), body = deflate ? zlib.deflateRawSync(raw) : raw, n = Buffer.from(name);
  const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(deflate ? 8 : 0, 8); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(n.length, 26);
  const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(deflate ? 8 : 0, 10); cd.writeUInt32LE(body.length, 20); cd.writeUInt32LE(raw.length, 24); cd.writeUInt16LE(n.length, 28); cd.writeUInt32LE(0, 42);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + n.length, 12); end.writeUInt32LE(30 + n.length + body.length, 16);
  return Buffer.concat([local, n, body, cd, n, end]);
}

test('a one-file zip is read whether stored or deflated; a damaged one is refused', () => {
  assert.equal(H.unzipSingle(zipOf('a.csv', 'hello,world\n')).toString(), 'hello,world\n');
  assert.equal(H.unzipSingle(zipOf('a.csv', 'plain', false)).toString(), 'plain');
  assert.throws(() => H.unzipSingle(Buffer.from('not a zip file at all, just some text')), /zip/);
});

test('kline files: header skipped, microsecond stamps converted, bad rows dropped', () => {
  const csv = ['open_time,open,high,low,close,volume,close_time,quote_volume,count,taker_buy_volume,taker_buy_quote_volume,ignore',
    '1514764800000,100,110,90,105,10,1514768399999,1000,50,6,600,0',
    '1735689600000000,200,210,190,205,20,1735693199999999,4000,80,5,1000,0',
    '1514768400000,1,2,3,0,1,1,1,1,1,1,0', 'garbage'].join('\n');
  const rows = H.parseKlines(csv);
  assert.equal(rows.length, 2, 'the zero close and the garbage line are dropped');
  assert.deepEqual(rows[0], [1514764800000, 100, 110, 90, 105, 10, 1000, 50, 6]);
  assert.equal(rows[1][0], 1735689600000, '2025+ files stamp in microseconds');
  const b = H.parseBitstamp({ data: { ohlc: [{ timestamp: '1356998400', open: '13.24', high: '13.3', low: '13.2', close: '13.25', volume: '4' }] } });
  assert.deepEqual(b[0], [1356998400000, 13.24, 13.3, 13.2, 13.25, 4, null, null, null]);
  assert.throws(() => H.parseBitstamp({ error: 'x' }), /unexpected reply/);
});

test('buy/sell share and liquidity measures use only bars up to the decision bar, and are unknown without the split', () => {
  const rows = [];
  for (let i = 0; i < 800; i++) { const c = 100 + Math.sin(i / 7); rows.push([i * HOUR, c, c, c, c, 10, 1000, 20, 5]); }
  for (let i = 796; i < 800; i++) rows[i][8] = 9;       // last four hours: buyers took 90% of volume
  const f = H.flowFeatures(rows, 799);
  assert.ok(Math.abs(f.buyShare4h - 0.4) < 1e-9);
  assert.ok(f.buyShare24h > 0 && f.buyShare24h < f.buyShare4h);
  assert.ok(Math.abs(f.volumeSurge) < 1e-9, 'flat volume is exactly normal');
  const before = H.flowFeatures(rows, 795);
  assert.ok(Math.abs(before.buyShare4h) < 1e-9, 'the later buying is not visible four hours earlier');
  assert.equal(H.flowFeatures(rows, 500), null, 'needs 30 days of bars');
  rows[790][8] = null;
  assert.equal(H.flowFeatures(rows, 799), null, 'no buy/sell split in the window means unknown, not zero');
});

test('study: fitted only on rows before the cutoff, scored only on rows after it', () => {
  // Six coins, 150 days of hourly bars with a seeded random walk.
  let s = 7;
  const rnd = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296 - 0.5; };
  const t0 = Date.UTC(2020, 9, 1), n = 150 * 24, coins = {};
  for (const c of ['BTC', 'ETH', 'LTC', 'XRP', 'ADA', 'BNB']) {
    let p = 100; const rows = [];
    for (let i = 0; i < n; i++) { const o = p; p *= 1 + rnd() * 0.01; rows.push([t0 + i * HOUR, o, Math.max(o, p), Math.min(o, p), p, 10 + rnd() * 4, 1000 + rnd() * 400, 20, 5 + rnd() * 4]); }
    coins[c] = rows;
  }
  const cutoff = Date.UTC(2021, 0, 1);
  const hist = { coins, missing: {}, to: t0 + n * HOUR, sources: ['synthetic'] };
  const { result, preds } = H.study(hist, { cutoff, permutations: 20 });
  assert.ok(result.trainRows > 5000);
  assert.ok(result.trainSpan[1] + 8 * HOUR <= cutoff, 'no training label reaches past the cutoff');
  assert.ok([...preds.keys()].every((k) => +k.split('|')[1] >= cutoff), 'predictions exist only after the cutoff');
  assert.deepEqual(result.model.dropped.sort(), ['Funding', 'News score'], 'features with no history are dropped, not invented');
  assert.equal(result.model.trainedThrough, cutoff);
  assert.equal(typeof result.passes, 'boolean');
  assert.equal(result.passes, false, 'a random walk has nothing to learn and must not pass');
  assert.equal(result.limits.length, 4);
  const flow = H.flowStudy(hist, { cutoff });
  assert.ok(flow.buyShare24h.train.periods > 0 && flow.buyShare24h.test.periods > 0);
});

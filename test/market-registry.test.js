// Symbol registry built from recorded real Hyperliquid meta/spotMeta and the spot venues' listings:
// perp/spot/outcome classification of allMids keys, delisted flags, margin tables, quote preference
// (USD over USDT over USDC), kPEPE scaling, and stablecoin FX with staleness.
const test = require('node:test');
const assert = require('node:assert/strict');
const { Registry, hlBase } = require('../engine/market/registry');
const { createKraken } = require('../engine/market/venues/kraken');
const { createCoinbase } = require('../engine/market/venues/coinbase');
const { createBinanceUS } = require('../engine/market/venues/binanceus');

const hlRest = require('./fixtures/market-hl-rest.json');
const hlWs = require('./fixtures/market-hl-ws.json');
const cbRest = require('./fixtures/market-cb-rest.json');
const krRest = require('./fixtures/market-kr-rest.json');
const busRest = require('./fixtures/market-bus-rest.json');

const meta = hlRest.metaAndAssetCtxs[0];
const allMidsMsg = hlWs.messages.map((m) => JSON.parse(m.raw)).find((m) => m.channel === 'allMids');

// Fake http that serves the recorded listing responses.
const http = {
  getJson: async (url) => {
    if (url.endsWith('/products')) return cbRest.products;
    if (url.includes('/0/public/AssetPairs')) return krRest.assetPairs;
    if (url.includes('/api/v3/exchangeInfo')) return { symbols: busRest.symbols };
    throw new Error(`unexpected ${url}`);
  },
};
const clock = { serverNow: () => Date.now() };

async function loaded() {
  const reg = new Registry();
  reg.setHlMeta(meta, hlRest.spotMeta);
  for (const f of [createCoinbase, createKraken, createBinanceUS]) await f({ registry: reg, http, clock }).loadMarkets();
  return reg;
}

test('Hyperliquid meta: live vs delisted perps, margin tables and tiers are kept', () => {
  const reg = new Registry();
  reg.setHlMeta(meta, hlRest.spotMeta);
  const all = reg.perps({ includeDelisted: true });
  const live = reg.perps();
  assert.equal(all.length, meta.universe.length);
  assert.equal(all.length - live.length, meta.universe.filter((u) => u.isDelisted).length);
  assert.ok(live.length > 100 && live.every((p) => !p.delisted));
  const btc = reg.perp('BTC');
  assert.equal(btc.maxLev, meta.universe.find((u) => u.name === 'BTC').maxLeverage);
  assert.equal(btc.szDecimals, 5);
  assert.equal(reg.marginTables.size, meta.marginTables.length);
  // tiered table: 10x below the bound, 5x above it (table 52 "tiered 10x (2)" used by kPEPE)
  const k = reg.perp('kPEPE');
  assert.equal(k.marginTableId, 52);
  assert.deepEqual(reg.marginTiers('kPEPE'), [{ lowerBound: 0, maxLeverage: 10 }, { lowerBound: 20000000, maxLeverage: 5 }]);
  assert.equal(reg.maxLeverageFor('kPEPE', 1e6), 10);
  assert.equal(reg.maxLeverageFor('kPEPE', 25e6), 5);
  const delisted = all.find((p) => p.delisted);
  assert.equal(reg.isPerp(delisted.coin), false);
});

test('allMids: @nnn spot indices, #nnnn outcome markets and named spot pairs are filtered out', () => {
  const reg = new Registry();
  reg.setHlMeta(meta, hlRest.spotMeta);
  const raw = allMidsMsg.data.mids;
  const { mids, dropped } = reg.filterPerpMids(raw);
  assert.ok(Object.keys(raw).length > 1000);
  assert.ok(dropped.spot > 500, `spot dropped ${dropped.spot}`);
  assert.ok(dropped.outcome > 500, `outcome dropped ${dropped.outcome}`);
  assert.equal(reg.classifyMidKey('PURR/USDC'), 'spot');
  assert.equal(reg.classifyMidKey('#114910'), 'outcome');
  assert.equal(reg.classifyMidKey('@107'), 'spot');
  for (const k of Object.keys(mids)) { assert.ok(!/^[@#]/.test(k) && !k.includes('/'), k); assert.ok(reg.isPerp(k), k); }
  assert.ok(mids.BTC > 1000 && mids.ETH > 100);
  assert.equal(Object.keys(mids).length + dropped.spot + dropped.outcome + dropped.unknown + dropped.delisted, Object.keys(raw).length);
  // spot pair names resolve from spotMeta tokens
  assert.equal(reg.spotName('PURR/USDC'), 'PURR/USDC');
  const named = [...reg.spotByKey.values()].find((x) => x.key.startsWith('@') && x.base && x.quote);
  assert.ok(named && named.name.includes('/'));
});

test('venue mappings: {venue,type,base,quote}, USD preferred over USDT/USDC, kPEPE scaled to PEPE', async () => {
  const reg = await loaded();
  assert.deepEqual(reg.venuesFor('BTC'), { cb: 'BTC-USD', kr: 'BTC/USD', bus: 'BTCUSD' });
  assert.deepEqual(reg.venuesFor('ETH'), { cb: 'ETH-USD', kr: 'ETH/USD', bus: 'ETHUSD' });
  const k = reg.marketFor('bus', 'kPEPE');
  assert.equal(k.market, 'PEPEUSD');
  assert.equal(k.scale, 1000);
  assert.deepEqual(hlBase('kPEPE'), { base: 'PEPE', scale: 1000 });
  assert.equal(reg.marketFor('cb', 'kPEPE').market, 'PEPE-USD');
  // Kraken v2 names XBT as BTC and XDG as DOGE
  assert.equal(reg.marketFor('kr', 'DOGE').market, 'DOGE/USD');
  const inst = reg.instruments();
  for (const i of inst) {
    assert.ok(['hl', 'cb', 'kr', 'bus'].includes(i.venue));
    assert.ok(i.type === (i.venue === 'hl' ? 'perp' : 'spot'));
    assert.ok(i.base && i.quote && i.key === `${i.venue}:${i.market}`);
  }
  // HL perps quote in USDC
  assert.ok(inst.filter((i) => i.venue === 'hl').every((i) => i.quote === 'USDC'));
  const u = reg.universe();
  const btc = u.find((x) => x.asset === 'BTC');
  assert.equal(btc.hl.maxLev, 40);
  assert.equal(btc.venues.bus, 'BTCUSD');
  assert.equal(u.length, reg.perps().length);
});

test('stablecoin FX: median of live observations, stale flagged after 2 minutes, bad rates rejected', () => {
  let now = 1_000_000;
  const reg = new Registry({ now: () => now });
  assert.equal(reg.fx('USDT'), null);
  assert.equal(reg.toUsd(100, 'USDT'), null); // no rate: never assume 1.0
  // Values recorded live in AUDIT.md section 4: USDT-USD 0.99849 (Coinbase) and 0.9985 (Kraken)
  reg.setFx('USDT', 'cb', 0.99849, now, 'Coinbase USDT-USD');
  reg.setFx('USDT', 'kr', 0.9985, now - 1000, 'Kraken USDT/USD');
  reg.setFx('USDT', 'bus', 7.5, now, 'bad'); // ignored
  const f = reg.fx('USDT');
  assert.ok(Math.abs(f.rate - 0.998495) < 1e-12);
  assert.equal(f.sources, 2);
  assert.equal(f.stale, false);
  assert.ok(Math.abs(reg.toUsd(52000, 'USDT').usd - 52000 * 0.998495) < 1e-6);
  now += 121e3;
  assert.equal(reg.fx('USDT').stale, true);
  assert.deepEqual(reg.fx('USD'), { rate: 1, t: now, src: 'identity', stale: false, sources: 0 });
});

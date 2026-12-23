'use strict';
// Established-breakout memecoin setup, Jupiter discovery lists, funnel, and paper-only rule for live.
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../engine/solana/established');
const { SolanaData } = require('../engine/solana/data');

const NOW = 1_800_000_000_000;
const META = { organicScore: 82, holderCount: 15000, topHoldersPercentage: 18, mintAuthorityDisabled: true, freezeAuthorityDisabled: true };
const snap = (o = {}, t = NOW) => ({ pair: 'P', mint: 'M', symbol: 'WIFX', quote: 'SOL', priceUsd: 1, priceNative: 0.01, liq: 2e6, fdv: 4e7, created: NOW - 30 * 86400e3,
  txns: { m5: { buys: 120, sells: 80 }, h1: { buys: 900, sells: 800 } }, vol: { m5: 60000, h1: 300000 }, chg: { m5: 4, h1: 6, h6: 10, h24: 12 }, t, ...o });
/** 8 minutes of 4 s snapshots; price from fn(secondsAgo). */
const hist = (fn, secs = 480) => { const out = []; for (let s = secs; s >= 0; s -= 4) out.push(snap({ priceNative: fn(s) }, NOW - s * 1000)); return out; };
const breakout = (s) => 0.01 * (1 + (480 - s) / 48000) * (s < 50 ? 1.004 : 1);

test('established: a deep, organic, safe token breaking its 10-minute high passes', () => {
  const d = E.evaluateEstablished(hist(breakout), null, NOW, META);
  assert.equal(d.pass, true, d.reasons.join('; '));
  assert.equal(d.setup, 'established'); assert.equal(d.strategy, 'established-breakout');
  assert.match(d.reasons[0], /10-minute high/);
});

test('established: fails closed on wash trading, concentration, authorities, young pairs, no Jupiter data, no breakout', () => {
  const r = (meta, o = {}, fn = breakout) => E.evaluateEstablished(hist((s) => fn(s)).map((x) => ({ ...x, ...o })), null, NOW, meta).reasons.join(' | ');
  assert.match(r({ ...META, organicScore: 20 }), /organic score/);
  assert.match(r({ ...META, topHoldersPercentage: 60 }), /top holders/);
  assert.match(r({ ...META, mintAuthorityDisabled: false }), /mint authority/);
  assert.match(r({ ...META, holderCount: 300 }), /holders/);
  assert.match(r(null), /no Jupiter token data/);
  assert.match(r(META, { created: NOW - 3600e3 }), /younger than 72 h/);
  assert.match(r(META, { liq: 50000 }), /liquidity/);
  assert.match(r(META, {}, (s) => 0.01 * (1 + s / 48000)), /10-minute high|last minute/);
  const short = E.evaluateEstablished(hist(breakout, 120), null, NOW, META);
  assert.match(short.reasons[0], /awaiting live data/);
});

test('Jupiter metadata maps safely; missing values stay null and fail closed', () => {
  const m = E.metaFromJupiter({ id: 'So11111111111111111111111111111111111111112', symbol: 'X', organicScore: '77.5', holderCount: 1200, audit: { topHoldersPercentage: 22, mintAuthorityDisabled: true } });
  assert.equal(m.organicScore, 77.5); assert.equal(m.freezeAuthorityDisabled, false);
  assert.equal(E.metaFromJupiter(null), null);
  assert.equal(E.metaFromJupiter({ symbol: 'no id' }), null);
});

test('Jupiter lists: rotate top traded / organic / trending (5m), one call per 15 s, only with a key', async () => {
  const urls = [];
  let key = 'k';
  const mint = (i) => `${'A'.repeat(43)}${'BCDEFGHJK'[i]}`;
  const d = new SolanaData({ getConfig: () => ({ jupKey: key }), now: () => NOW, request: async (o) => { urls.push(o.url); return { data: [0, 1, 2].map((i) => ({ id: mint(i), organicScore: 60, holderCount: 5000, audit: { topHoldersPercentage: 20, mintAuthorityDisabled: true, freezeAuthorityDisabled: true } })) }; } });
  const a = await d.jupiterLists(NOW);
  assert.equal(a.length, 3);
  assert.equal((await d.jupiterLists(NOW + 5000)).length, 0, 'not before 15 s');
  await d.jupiterLists(NOW + 16000); await d.jupiterLists(NOW + 32000);
  assert.deepEqual(urls.map((u) => u.split('/tokens/v2/')[1]), ['toptraded/5m?limit=100', 'toporganicscore/5m?limit=100', 'toptrending/5m?limit=100']);
  assert.equal(d.jupMeta(mint(0)).organicScore, 60);
  key = null;
  const d2 = new SolanaData({ getConfig: () => ({ jupKey: key }), now: () => NOW, request: async () => assert.fail('no request without a key') });
  assert.deepEqual(await d2.jupiterLists(NOW), []);
  assert.match(d2.jl.lastErr, /Jupiter API key/);
});

test('established exits are tighter than the survivor setup', () => {
  const { decideExit } = require('../engine/solana/strategy');
  const pos = { cost: 100_000_000n, peak: 100_000_000n, opened: NOW - 60000, entryLiq: 2e6 };
  assert.match(decideExit(pos, { value: 93_500_000n, liq: 2e6, now: NOW }, E.EST_EXITS), /STOP/);
  assert.equal(decideExit(pos, { value: 93_500_000n, liq: 2e6, now: NOW }, {}), null, 'survivor stop is wider (15%)');
  assert.match(decideExit({ ...pos, peak: 106_000_000n }, { value: 100_300_000n, liq: 2e6, now: NOW }, E.EST_EXITS), /BREAKEVEN_LOCK/);
});

test('live: the established setup is refused (paper-only until it has its own record)', async () => {
  const { MemeDesk } = require('../engine/solana/desk');
  const m = new Map();
  const store = { load: (k, d) => (m.has(k) ? m.get(k) : d), save: (k, v) => m.set(k, v) };
  const desk = new MemeDesk({ store, dataDir: null, getSecret: () => null, emit: () => {}, audit: () => {}, log: () => {}, request: async () => { throw new Error('no network'); } });
  desk.cfg.env = 'live';
  const r = await desk.tryEnter({ strategy: 'established-breakout', setup: 'established', mint: 'M', symbol: 'X', reasons: [], f: {} });
  assert.equal(r, 'SKIP');
});

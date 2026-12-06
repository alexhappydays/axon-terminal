// CoinGecko global stats, top-250 → Hyperliquid mapping and sector tiles, on responses recorded 2026-12-03.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('../engine/net/http');
const clock = require('../engine/net/clock');
const G = require('../engine/market/global');

const fx = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', `intel-${n}.json`), 'utf8'));
const GLOBAL = fx('cg-global'), MARKETS = fx('cg-markets'), CATS = fx('cg-categories'), HL = fx('hl-mids'), MEME = fx('cg-sector-meme');

function stubHttp(t, impl) {
  const saved = { request: http.request, hlInfo: http.hlInfo, getJson: http.getJson };
  Object.assign(http, impl);
  t.after(() => Object.assign(http, saved));
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'intel-global-'));

test('parseGlobal uses CoinGecko updated_at as the timestamp', () => {
  const g = G.parseGlobal(GLOBAL.body, 123);
  const d = GLOBAL.body.data;
  assert.equal(g.t, d.updated_at * 1000);
  assert.equal(g.mcapUsd, d.total_market_cap.usd);
  assert.equal(g.volUsd24h, d.total_volume.usd);
  assert.equal(g.btcDom, d.market_cap_percentage.btc);
  assert.equal(g.ethDom, d.market_cap_percentage.eth);
  assert.equal(g.mcapChgPct24h, d.market_cap_change_percentage_24h_usd);
  assert.equal(g.src, 'CoinGecko');
  assert.throws(() => G.parseGlobal({ data: {} }), /unexpected/);
});

test('mapToHyperliquid: unambiguous symbol + price agreement only', () => {
  const { map, unmapped } = G.mapToHyperliquid(HL.coins, MARKETS.body, HL.mids);
  assert.equal(map.BTC.id, 'bitcoin');
  assert.equal(map.ETH.id, 'ethereum');
  assert.equal(map.BTC.match, 'symbol+price');
  if (map.kPEPE) { assert.equal(map.kPEPE.id, 'pepe'); assert.equal(map.kPEPE.mult, 1000); }
  if (map.HYPE) assert.equal(map.HYPE.id, 'hyperliquid');
  // binance-peg-dogecoin shares symbol and price; the native coin wins.
  assert.equal(map.DOGE.id, 'dogecoin');
  // Every mapping is a single CoinGecko id, and no two HL coins share one.
  const ids = Object.values(map).map((m) => m.id);
  assert.equal(new Set(ids).size, ids.length);
  // Every HL coin is either mapped or carries a reason.
  for (const c of HL.coins) assert.ok(map[c] || unmapped.find((u) => u.coin === c && u.reason), c);
  // Price check: a 2x price disagreement must block the mapping.
  const bad = G.mapToHyperliquid(['BTC'], MARKETS.body, { BTC: String(+HL.mids.BTC * 2) });
  assert.equal(bad.map.BTC, undefined);
  assert.match(bad.unmapped[0].reason, /price disagrees/);
  // Without prices, a duplicate symbol stays unmapped as ambiguous.
  const dup = G.mapToHyperliquid(['ZZZ'], [{ id: 'a', symbol: 'zzz', current_price: 1 }, { id: 'b', symbol: 'zzz', current_price: 2 }], {});
  assert.match(dup.unmapped[0].reason, /ambiguous/);
});

test('hlBase handles k-prefixed 1000x contracts', () => {
  assert.deepEqual(G.hlBase('kPEPE'), { sym: 'PEPE', mult: 1000 });
  assert.deepEqual(G.hlBase('BTC'), { sym: 'BTC', mult: 1 });
});

test('GlobalStats: contract-shaped global(), stale flag, failure keeps last good value', async (t) => {
  const dir = tmp();
  let fail = false;
  stubHttp(t, {
    request: async ({ url }) => {
      if (fail) throw new http.HttpError('api.coingecko.com: HTTP 429', { status: 429 });
      if (url.endsWith('/global')) return { data: GLOBAL.body, headers: new Map() };
      if (url.includes('/coins/categories')) return { data: CATS.body, headers: new Map() };
      if (url.includes('category=meme-token')) return { data: MEME.body, headers: new Map() };
      if (url.includes('category=')) return { data: [], headers: new Map() };
      return { data: MARKETS.body, headers: new Map() };
    },
    hlInfo: async (b) => (b.type === 'meta' ? { universe: HL.coins.map((name) => ({ name })) } : HL.mids),
  });
  const logs = [];
  const g = new G.GlobalStats({ dir, log: (l, m) => logs.push(`${l}:${m}`) });
  assert.equal(g.global(), null); // nothing until the first success: no placeholder
  for (const p of g.pollers) p.stopped = false; // driven manually (runNow) instead of by timers
  await g.pollers[0].runNow();
  const v = g.global();
  for (const k of ['mcapUsd', 'mcapChgPct24h', 'volUsd24h', 'btcDom', 'ethDom', 't', 'src', 'stale']) assert.ok(k in v, k);
  // Recorded updated_at is long past now → stale. Shift the clock to just after updated_at → fresh.
  assert.equal(v.stale, true);
  clock._setOffset(GLOBAL.body.data.updated_at * 1000 + 60e3 - Date.now());
  t.after(() => clock._setOffset(0));
  assert.equal(g.global().stale, false);
  // Failure: value kept with its own timestamp, poller reports down, error is logged.
  fail = true;
  await g.pollers[0].runNow();
  assert.equal(g.global().t, v.t);
  assert.equal(g.status()[0].state, 'stale'); // last attempt failed: kept value, not refreshing
  assert.equal(g.global().stale, true);
  assert.match(g.status()[0].lastError, /429/);
  assert.ok(logs.some((l) => l.includes('429')));
  // What consumers receive is published after the outcome is recorded: the failure re-publishes the kept
  // value flagged stale, and the next success publishes stale:false (not the poller's pre-success state).
  const emitted = [];
  g.on('global', (x) => emitted.push(x));
  await g.pollers[0].runNow();
  assert.equal(emitted.at(-1).stale, true);
  fail = false;
  await g.pollers[0].runNow();
  assert.equal(emitted.at(-1).stale, false);
  // Markets + mapping + sectors.
  const mk = [];
  g.on('markets', (x) => mk.push(x));
  await g.pollers[1].runNow();
  const m = g.markets();
  assert.equal(mk.length, 1);
  assert.equal(m.list.length, MARKETS.body.length);
  assert.equal(m.list.find((c) => c.id === 'bitcoin').hl, 'BTC');
  await g.refreshCategories();
  await g.refreshSectors({ spacingMs: 0 });
  const s = g.sectors();
  const meme = s.tiles.find((x) => x.id === 'meme-token');
  assert.ok(Number.isFinite(meme.mcapUsd));
  const hlMeme = Object.entries(g.assetMap()).filter(([, x]) => x.categories.includes('meme-token')).map(([c]) => c);
  assert.deepEqual(meme.hlCoins.sort(), hlMeme.sort());
  // A category with null values from CoinGecko stays null (never 0).
  const hlEco = s.all.find((x) => x.id === 'hyperliquid-ecosystem');
  assert.equal(hlEco, undefined); // excluded from the sorted list because mcap is null
  const raw = G.parseCategories(CATS.body).find((x) => x.id === 'hyperliquid-ecosystem');
  if (raw) assert.equal(raw.chgPct24h, null);
  // Persisted cache reloads.
  g.stop();
  const g2 = new G.GlobalStats({ dir });
  assert.equal(g2.global().t, v.t);
  // Sector lists were just fetched: a restart waits until they are due instead of re-fetching after 20 s.
  const due = g2._sectorsDueInMs(Date.now());
  assert.ok(due > 5.9 * 3600e3 && due <= 6 * 3600e3, `sector refresh due in ${due} ms`);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('GlobalStats.refreshSectors: stops at the first 429, keeps what it fetched and only fetches what is missing next time', async (t) => {
  let calls = 0, limitAfter = 3;
  stubHttp(t, {
    request: async ({ url, retries }) => {
      assert.equal(retries, 1); // sector requests do not sit in long 429 retry loops
      calls++;
      if (calls > limitAfter) throw new http.HttpError('api.coingecko.com: HTTP 429', { status: 429 });
      return { data: url.includes('category=meme-token') ? MEME.body : MARKETS.body.slice(0, 5), headers: new Map() };
    },
    hlInfo: async (b) => (b.type === 'meta' ? { universe: HL.coins.map((name) => ({ name })) } : HL.mids),
  });
  const g = new G.GlobalStats({ log: () => {} });
  g.mkts = { list: G.parseMarkets(MARKETS.body), t: 1, fetchedAt: 1 };
  assert.equal(g._sectorsDueInMs(Date.now()), 20000); // nothing cached: first refresh after 20 s
  await assert.rejects(() => g.refreshSectors({ spacingMs: 0 }), /rate limited after 3 sector\(s\).*15 pending/);
  assert.equal(calls, 4);
  assert.equal(Object.keys(g.sectorMembers).length, 3);
  limitAfter = Infinity; calls = 0;
  const summary = await g.refreshSectors({ spacingMs: 0 });
  assert.equal(calls, G.SECTORS.length - 3);
  assert.match(summary, /15 fetched, 3 fresh in cache/);
});

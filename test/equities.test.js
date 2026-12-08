// AXIOM 2.0 equities foundation: security master identity rules, provider registry honesty, desk search /
// context / screener, and the shell validators for the new channels (plus the stocks:cancel regex fix).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SecurityMaster, classify } = require('../engine/stocks/secmaster');
const { registry, PROVIDERS } = require('../engine/market/providers');
const { AlpacaClient } = require('../engine/market/alpaca');
const { StockDesk, PROXIES } = require('../engine/stocks/desk');
const { Registry } = require('../engine/market/registry');
const { validateInvoke, CHANNELS, SECRET_NAMES } = require('../main.js');

const memStore = () => { const d = {}; return { load: (n, def) => (n in d ? JSON.parse(JSON.stringify(d[n])) : def), save: (n, x) => { d[n] = JSON.parse(JSON.stringify(x)); } }; };

test('security master: a rename keeps the instrument; a reused ticker never merges two securities', () => {
  let t = 1000;
  const store = memStore();
  const sm = new SecurityMaster({ store, now: () => t });
  sm.ingestAlpaca([{ id: 'u1', symbol: 'FB', name: 'Meta Platforms Inc', exchange: 'NASDAQ', tradable: true }, { id: 'u2', symbol: 'SPY', name: 'SPDR S&P 500 ETF Trust', tradable: true }]);
  const metaId = sm.get('FB').id;
  t = 2000;
  sm.ingestAlpaca([{ id: 'u1', symbol: 'META', name: 'Meta Platforms Inc', tradable: true }, { id: 'u2', symbol: 'SPY', name: 'SPDR S&P 500 ETF Trust', tradable: true }]);
  assert.equal(sm.get('META').id, metaId, 'same instrument after the ticker change');
  assert.equal(sm.get('FB'), null, 'old ticker no longer resolves');
  assert.deepEqual(sm.byId(metaId).history.map((x) => x.symbol), ['FB', 'META']);
  t = 3000;
  sm.ingestAlpaca([{ id: 'u1', symbol: 'META', tradable: true }, { id: 'u2', symbol: 'SPY', name: 'SPDR S&P 500 ETF Trust', tradable: true }, { id: 'u9', symbol: 'FB', name: 'Some New Co', tradable: true }]);
  assert.notEqual(sm.get('FB').id, metaId, 'reused ticker is a different instrument');
  assert.equal(sm.get('SPY').assetType, 'ETF');
  assert.match(sm.get('SPY').typeSource, /heuristic/);
  // missing from the active listing -> inactive, not deleted
  sm.ingestAlpaca([{ id: 'u1', symbol: 'META', tradable: true }]);
  assert.equal(sm.byId('us-eq:u2').status, 'inactive');
  sm.save();
  const again = new SecurityMaster({ store, now: () => t });
  assert.equal(again.get('META').id, metaId, 'persisted');
  // SEC join: class shares use '-' at the SEC
  sm.ingestAlpaca([{ id: 'b1', symbol: 'BRK.B', name: 'Berkshire Hathaway Inc', tradable: true }]);
  sm.ingestSec({ 'BRK-B': { cik: 1067983, name: 'BERKSHIRE HATHAWAY INC' } });
  assert.equal(sm.get('BRK.B').cik, 1067983);
  assert.equal(sm.search('berk')[0].symbol, 'BRK.B');
  assert.equal(classify('ProShares UltraPro QQQ ETF').leveraged, true);
  assert.equal(classify('').assetType, 'UNKNOWN');
});

test('provider registry: IEX is never called consolidated; missing sources are listed', () => {
  const alp = PROVIDERS.find((p) => p.id === 'alpaca');
  assert.notEqual(alp.caps.consolidated.v, 'yes');
  assert.equal(alp.caps.live.v, 'no');
  assert.equal(alp.caps.depth.v, 'no');
  const r = registry({ alpaca: { state: 'live', detail: 'x' } });
  assert.equal(r.providers.find((p) => p.id === 'alpaca').health.state, 'live');
  assert.equal(r.providers.find((p) => p.id === 'sec-edgar').health.state, 'unknown');
  assert.ok(r.missing.some((m) => /Options/.test(m.what)));
  for (const p of PROVIDERS) for (const c of Object.values(p.caps)) assert.ok(['yes', 'partial', 'no', 'not integrated', 'needs plan'].includes(c.v), `${p.id}: ${c.v}`);
});

test('alpaca screener: movers and most active parsed with their own timestamps', async () => {
  const request = async ({ url }) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/movers')) return { status: 200, data: { gainers: [{ symbol: 'ABC', price: 3.1, change: 1.2, percent_change: 63.2 }], losers: [], last_updated: '2026-12-04T21:00:00Z' } };
    return { status: 200, data: { most_actives: [{ symbol: 'NVDA', volume: 1e8, trade_count: 5e5 }], last_updated: '2026-12-04T21:00:00Z' } };
  };
  const c = new AlpacaClient({ getKeys: () => ({ key: 'k', secret: 's' }), request });
  const m = await c.movers(5);
  assert.equal(m.gainers[0].pct, 63.2); assert.equal(m.t, Date.parse('2026-12-04T21:00:00Z'));
  const a = await c.mostActive(5);
  assert.equal(a.rows[0].sym, 'NVDA');
});

test('desk: context proxies, screener errors surfaced, search flags crypto ticker collisions, company needs EDGAR', async () => {
  const reg = new Registry();
  reg.isPerp = (c) => c === 'SOL';   // stands in for Hyperliquid metadata
  const t = Date.parse('2026-12-07T15:00:00Z');
  const venue = Object.assign(new (require('events'))(), {
    configured: () => true, restart() {}, stop() {}, watchQuotes: (s) => s, quote: () => null, status: () => ({ configured: true }),
    loadMarkets: async () => { venue.lastAssets = [{ id: 'x1', symbol: 'SOL', name: 'Emeren Group Ltd', tradable: true }]; return 1; },
    snapshots: async (syms) => Object.fromEntries(syms.map((s) => [s, s === 'UUP' ? {} : { trade: { p: 100, t }, prevDay: { c: 99 } }])),
    movers: async () => { throw new Error('Alpaca\'s plan does not cover this request (HTTP 403).'); },
    mostActive: async () => ({ rows: [{ sym: 'SPY', volume: 1 }], t }),
  });
  const desk = new StockDesk({ store: memStore(), hub: { registry: reg, venues: {} }, getKeys: () => ({ key: 'k', secret: 's' }), now: () => t, venue });
  await desk.loadListing();
  await desk.pollContext();
  const st = desk.status();
  assert.equal(st.context.rows.length, PROXIES.length);
  assert.ok(st.context.rows.every((r) => /proxy/.test(r.label)));
  assert.equal(st.context.rows.find((r) => r.sym === 'UUP').p, null, 'missing stays missing');
  await desk.pollScreener();
  assert.match(desk.status().screener.error, /403/);
  assert.equal(desk.status().screener.active.rows[0].sym, 'SPY');
  const s = desk.search('SOL');
  assert.equal(s.equities[0].symbol, 'SOL');
  assert.equal(s.crypto[0].key, 'hl:SOL', 'same ticker on Hyperliquid is reported as a separate instrument');
  await assert.rejects(desk.company('profile', 'AAPL'), /not available/);
  const pv = desk.providers();
  assert.equal(pv.providers.find((p) => p.id === 'sec-edgar').health.state, 'off', 'no EDGAR configured: shown as off with the reason');
});

test('shell: new channels validated; stocks:cancel accepts real order ids (regression: lost backslash)', () => {
  for (const ch of ['stocks:search', 'stocks:providers', 'company:profile', 'company:filings', 'company:financials']) assert.ok(CHANNELS.includes(ch), ch);
  assert.ok(SECRET_NAMES.includes('secContact'));
  assert.equal(validateInvoke({ ch: 'stocks:cancel', arg: { id: 'S12' } }).ok, true);
  assert.equal(validateInvoke({ ch: 'stocks:cancel', arg: { id: 'Sd' } }).ok, false);
  assert.equal(validateInvoke({ ch: 'stocks:close', arg: { sym: 'BRK.B' } }).ok, true);
  assert.equal(validateInvoke({ ch: 'stocks:close', arg: { sym: 'BRKxB' } }).ok, false, 'dot is literal');
  assert.equal(validateInvoke({ ch: 'company:profile', arg: { sym: 'AAPL' } }).ok, true);
  assert.equal(validateInvoke({ ch: 'company:profile', arg: { sym: '../etc' } }).ok, false);
  assert.equal(validateInvoke({ ch: 'company:filings', arg: { sym: 'AAPL', forms: ['10-K', '10-K/A'] } }).ok, true);
  assert.equal(validateInvoke({ ch: 'stocks:search', arg: { q: 'berkshire' } }).ok, true);
  assert.equal(validateInvoke({ ch: 'stocks:search', arg: { q: '<script>' } }).ok, false);
});

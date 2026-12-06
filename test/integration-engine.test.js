'use strict';
// Engine fixes found while running the real app end to end.
const test = require('node:test');
const assert = require('node:assert/strict');
const { perfQuery } = require('../engine/ipc');

function fakeEngine() {
  // One open long; the minute-sampled curve still shows the pre-trade balance.
  const book = {
    s: { positions: { BTC: { coin: 'BTC', side: 'long', size: 0.02, entry: 50000 } }, curve: [{ t: 1000, v: 10000 }] },
    equity: (mids) => 10000 - 0.45 + (Number(mids.BTC) - 50000) * 0.02,   // balance after the entry fee + unrealized
    curveInfo: () => ({ points: 1 }),
  };
  return { books: { lead: book }, hub: { numericMids: () => ({ BTC: 50100 }) }, audit: { tail: () => [] }, research: { history: () => [] } };
}

test('perf:query reports the ledger equity now (not the last minute-sampled curve point) for an open-ended query', () => {
  const r = perfQuery(fakeEngine(), { env: 'paper' });
  assert.equal(r.equity, 10000 - 0.45 + 100 * 0.02);
  assert.match(r.equitySource, /live mids/);
  assert.equal(r.unrealized, 100 * 0.02);
});

test('perf:query with an end time keeps the equity curve value at that time', () => {
  const r = perfQuery(fakeEngine(), { env: 'paper', to: 5000 });
  assert.equal(r.equity, 10000);
  assert.equal(r.equitySource, undefined);
});

test('http: an interactive (priority high) request is not queued behind background requests', async () => {
  const httpMod = require('../engine/net/http');
  const nodeHttp = require('node:http');
  const arrivals = [];
  const srv = nodeHttp.createServer((req, res) => { arrivals.push(req.url); setTimeout(() => { res.setHeader('content-type', 'application/json'); res.end('{"ok":true}'); }, 250); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const host = `127.0.0.1:${srv.address().port}`;
  httpMod.configureHost(host, { perMin: 6000, conc: 2 });
  try {
    const url = (p) => `http://${host}/${p}`;
    const a = httpMod.getJson(url('bg-a'), { weight: 1500, retries: 0 });
    await new Promise((r) => setTimeout(r, 30));
    const b = httpMod.getJson(url('bg-b'), { weight: 1500, retries: 0 });         // waits: one slot is kept for interactive work
    await new Promise((r) => setTimeout(r, 30));
    const c = httpMod.getJson(url('chart'), { weight: 1500, retries: 0, priority: 'high' });
    await Promise.all([a, b, c]);
    assert.deepEqual(arrivals, ['/bg-a', '/chart', '/bg-b']);
  } finally { srv.close(); }
});

test('chart:history: charts load on the interactive lane, bulk: true loads do not', async () => {
  const { createHandlers } = require('../engine/ipc');
  const seen = [];
  const E = { hub: { history: async (key, tf, opts) => { seen.push(opts); return { bars: [] }; } } };
  const H = createHandlers(E);
  await H['chart:history']({ key: 'hl:BTC', tf: '1h', limit: 50 });
  await H['chart:history']({ key: 'hl:ETH', tf: '1h', limit: 72, bulk: true });
  await H['chart:history']({ key: 'hl:ETH', tf: '1h', bulk: false });
  assert.equal(seen[0].priority, 'high');
  assert.equal(seen[1].priority, undefined);
  assert.equal(seen[2].priority, 'high');
  await assert.rejects(async () => H['chart:history']({ key: 'hl:BTC', tf: '1h', bulk: 'yes' }), /bulk must be true or false/);
  const { validateInvoke } = require('../main');
  assert.deepEqual(validateInvoke({ ch: 'chart:history', arg: { key: 'hl:BTC', tf: '1h', limit: 72, bulk: true } }).arg, { key: 'hl:BTC', tf: '1h', limit: 72, bulk: true });
  assert.deepEqual(validateInvoke({ ch: 'chart:history', arg: { key: 'hl:BTC', tf: '1h', bulk: false } }).arg, { key: 'hl:BTC', tf: '1h' });
  assert.equal(validateInvoke({ ch: 'chart:history', arg: { key: 'hl:BTC', tf: '1h', bulk: 1 } }).ok, false);
});

test('perf.summarize: Sortino (like Sharpe) is not reported from a single daily return', () => {
  const { summarize } = require('../engine/perf');
  const t0 = Date.UTC(2026, 11, 4, 2, 24);
  const curve = [{ t: t0, v: 10000 }, { t: t0 + 120e3, v: 9998.79 }];   // one UTC day, a small loss
  const trade = { coin: 'BTC', side: 'long', pnl: -1.21, openedAt: t0 + 10e3, closedAt: t0 + 60e3, feeIn: 0.58, feeOut: 0.57 };
  const s = summarize([trade], curve, { now: t0 + 120e3 });
  assert.equal(s.dailyReturns.length, 1);
  assert.equal(s.sharpe, null);
  assert.equal(s.sortino, null);
});

test('engine: feed status and portfolio stream while the market hub is still starting (not only after every boot step)', async (t) => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { MarketHub } = require('../engine/market/hub');
  const { Engine } = require('../engine/engine');
  const origStart = MarketHub.prototype.start;
  let releaseHub;
  // A hub whose start never finishes on its own (a slow venue / rate-limited boot step).
  MarketHub.prototype.start = function () { return new Promise((r) => { releaseHub = r; }); };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-int-'));
  const engine = new Engine({ dataDir: dir, env: { AXON_TEST: '1' } });
  const seen = {};
  engine.on('evt', (type) => { seen[type] = (seen[type] || 0) + 1; });
  t.after(() => {
    MarketHub.prototype.start = origStart;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const started = engine.start();
  await new Promise((r) => setTimeout(r, 2600));
  assert.ok(seen.feeds >= 2, `feeds pushed during the hub start (got ${seen.feeds || 0})`);
  assert.ok(seen.portfolio >= 1, `portfolio pushed during the hub start (got ${seen.portfolio || 0})`);
  assert.ok(seen.risk >= 1, 'the risk loop reports from the first second');
  await engine.stop();                // clears every timer; start() then returns once the hub resolves
  releaseHub({});
  await started;
  const n = seen.feeds;
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(seen.feeds, n, 'no pushes after stop');
});

test('Hyperliquid venue: the risk-critical context poll and chart candles use the priority lane; others do not', async () => {
  const { createHyperliquid } = require('../engine/market/venues/hyperliquid');
  const { Registry } = require('../engine/market/registry');
  const clock = require('../engine/net/clock');
  const hlRest = require('./fixtures/market-hl-rest.json');
  const reg = new Registry(); reg.setHlMeta(hlRest.metaAndAssetCtxs[0], hlRest.spotMeta);
  const calls = [];
  const http = { hlInfo: async (body, opts) => { calls.push([body.type, opts && opts.priority]); return body.type === 'metaAndAssetCtxs' ? hlRest.metaAndAssetCtxs : []; } };
  const hl = createHyperliquid({ registry: reg, clock, http });
  await hl.pollCtx();
  await hl.fetchBars('BTC', '1h', { start: 0, end: 3600e3, priority: 'high' });
  await hl.fetchBars('BTC', '1h', { start: 0, end: 3600e3 });
  assert.deepEqual(calls, [['metaAndAssetCtxs', 'high'], ['candleSnapshot', 'high'], ['candleSnapshot', undefined]]);
});

test('risk:kill and exec:cancel push the portfolio at once, so cancelled orders never linger as WORKING on screen', async () => {
  const { createHandlers } = require('../engine/ipc');
  const pushes = [];
  let working = [{ id: 'o1' }];
  const E = {
    exec: { om: { working: () => working }, cancel: () => { working = []; return { ok: true }; } },
    risk: { kill: () => { working = []; return { ok: true }; } },
    control: { killState: 'tripped' },
    riskView: () => ({ kill: { state: 'tripped' } }),
    portfolio: () => ({ books: [{ id: 'lead', orders: working }] }),
    push: (type, data) => pushes.push([type, typeof data === 'function' ? data() : data]),
  };
  const H = createHandlers(E);
  const r = await H['risk:kill']({ reason: 'test' });
  assert.equal(r.cancelled, 1);
  const p = pushes.find(([t]) => t === 'portfolio');
  assert.ok(p, 'portfolio pushed by risk:kill');
  assert.deepEqual(p[1].books[0].orders, []);
  pushes.length = 0; working = [{ id: 'o2' }];
  await H['exec:cancel']({ orderId: 'o2' });
  assert.ok(pushes.some(([t]) => t === 'portfolio'), 'portfolio pushed by exec:cancel');
});

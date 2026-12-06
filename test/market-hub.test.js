// MarketHub end to end without the internet: the real hub, venues, sockets and candle service, with
// - four local WebSocket servers that replay the recorded venue streams (test/fixtures/market-*-ws.json),
// - an http stub serving the recorded REST responses (market-*-rest.json),
// - an exchange clock anchored to the recording time, so recorded exchange timestamps are "now".
// Checks boot steps, mids/ctx events, cross-venue quotes and basis, feed statuses, resubscription after a
// dropped connection, staleness once the Hyperliquid socket is down, history, and the funding cache.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');
const { MarketHub, BOOT_STEPS } = require('../engine/market/hub');

const load = (n) => require(`./fixtures/market-${n}.json`);
const hlRest = load('hl-rest'); const l2rec = load('hl-l2book'); const cbRest = load('cb-rest'); const krRest = load('kr-rest'); const busRest = load('bus-rest');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await sleep(10); } throw new Error('timeout'); }

// Replays a venue recording to each new connection after its first (subscribe) message.
function replayServer(name) {
  const rec = load(name);
  const wss = new WebSocket.WebSocketServer({ port: 0 });
  const s = { wss, conns: [] };
  wss.on('connection', (c) => {
    const conn = { c, msgs: [] };
    s.conns.push(conn);
    let replayed = false;
    c.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      conn.msgs.push(m);
      if (m.method === 'ping') return c.send(JSON.stringify(name === 'kr-ws' ? { method: 'pong' } : { channel: 'pong' }));
      if (m.method === 'SUBSCRIBE') c.send(JSON.stringify({ result: null, id: m.id }));
      if (!replayed) { replayed = true; for (const x of rec.messages) c.send(x.raw); }
    });
  });
  return s;
}

test('MarketHub over recorded venue streams', async (t) => {
  const servers = { hl: replayServer('hl-ws'), cb: replayServer('cb-ws'), kr: replayServer('kr-ws'), bus: replayServer('bus-ws') };
  await Promise.all(Object.values(servers).map((s) => new Promise((r) => (s.wss.address() ? r() : s.wss.on('listening', r)))));
  const route = { 'api.hyperliquid.xyz': 'hl', 'ws-feed.exchange.coinbase.com': 'cb', 'ws.kraken.com': 'kr', 'stream.binance.us': 'bus' };
  class RoutedWS extends WebSocket {
    constructor(url, opts) { super(`ws://127.0.0.1:${servers[route[new URL(url).hostname]].wss.address().port}`, opts); }
  }

  // Clock anchored just after the last recording.
  const anchor = busRest.capturedAt + 2000; const real0 = Date.now();
  const clock = {
    serverNow: () => anchor + (Date.now() - real0),
    start: async () => clock.status(), stop: () => {},
    status: () => ({ offsetMs: 0, source: 'test', rttMs: 1, syncedAt: Date.now(), samples: 1 }),
  };
  const calls = [];
  let failFunding = false;
  const http = {
    stats: () => ({}),
    hlInfo: async (body) => {
      calls.push(body.type);
      switch (body.type) {
        case 'metaAndAssetCtxs': return hlRest.metaAndAssetCtxs;
        case 'spotMeta': return hlRest.spotMeta;
        case 'l2Book': return { ...l2rec.books[body.coin], time: clock.serverNow() - 300 }; // recorded book, re-stamped
        case 'candleSnapshot': {
          const { interval, startTime, endTime } = body.req;
          const rows = hlRest.candles[interval === '1h' ? 'long1h' : interval] || [];
          return rows.filter((b) => b.t >= startTime && b.t <= endTime);
        }
        case 'fundingHistory': {
          if (failFunding) throw Object.assign(new Error('api.hyperliquid.xyz: HTTP 429'), { status: 429 });
          return hlRest.fundingHistory.filter((r) => r.coin === body.coin && r.time >= body.startTime && (body.endTime == null || r.time <= body.endTime)).slice(0, 500);
        }
        default: throw new Error(`unexpected ${body.type}`);
      }
    },
    getJson: async (url) => {
      if (url.endsWith('/products')) return cbRest.products;
      if (url.includes('AssetPairs')) return krRest.assetPairs;
      if (url.includes('exchangeInfo')) return { symbols: busRest.symbols };
      throw new Error(`unexpected ${url}`);
    },
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-hub-test-'));
  const logs = [];
  const hub = new MarketHub({
    dir, log: (l, m) => logs.push(`${l} ${m}`), global: false, http, clock, WebSocket: RoutedWS,
    options: { stepTimeoutMs: 4000, quoteStaleMs: 120e3, midStaleMs: 120e3, ctxStaleMs: 120e3, wsDownGraceMs: 50, defaultFocus: ['BTC'] },
  });
  t.after(async () => {
    hub.stop();
    for (const s of Object.values(servers)) { for (const { c } of s.conns) c.terminate(); await new Promise((r) => s.wss.close(r)); }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const boots = []; const midsEv = []; const ctxEv = []; const feedsEv = [];
  hub.on('boot', (e) => boots.push(e));
  hub.on('mids', (m) => midsEv.push(m));
  hub.on('ctx', (c) => ctxEv.push(c));
  hub.on('feeds', (f) => feedsEv.push(f));

  const t0 = Date.now();
  const bootState = await hub.start();
  assert.ok(Date.now() - t0 < 6000, 'start() resolves promptly');
  // Every boot step reports pending first, then a real final status.
  for (const s of BOOT_STEPS) {
    assert.equal(boots.find((e) => e.step === s).status, 'pending', s);
    assert.notEqual(bootState[s].status, 'pending', s);
  }
  assert.equal(bootState['market-data'].status, 'ok');
  assert.match(bootState['market-data'].detail, /live perps \(56 delisted filtered\)/);
  for (const s of ['ws-hyperliquid', 'ws-coinbase', 'ws-kraken', 'ws-binanceus']) assert.equal(bootState[s].status, 'ok', `${s}: ${bootState[s].detail}`);
  assert.equal(bootState.global.status, 'warn'); // disabled in this test, reported as such
  assert.equal(bootState.history.status, 'ok', bootState.history.detail);

  // Subscriptions: allMids, activeAssetCtx for the top-volume coins, bbo + l2Book for the focus coin.
  const hlSubs = () => servers.hl.conns[servers.hl.conns.length - 1].msgs.filter((m) => m.method === 'subscribe').map((m) => `${m.subscription.type}:${m.subscription.coin || ''}`);
  await until(() => hlSubs().includes('bbo:BTC') && hlSubs().includes('l2Book:BTC'));
  assert.ok(hlSubs().includes('allMids:'));
  assert.ok(hlSubs().filter((s) => s.startsWith('activeAssetCtx:')).length >= 20);
  assert.ok(hlSubs().includes('activeAssetCtx:BTC'));

  await until(() => midsEv.some((m) => m.BTC) && ctxEv.some((c) => c.BTC) && feedsEv.length >= 2, 4000);
  const mids = hub.mids();
  assert.equal(mids.BTC.src, 'hl');
  assert.equal(mids.BTC.feed, 'hl-ws bbo');
  assert.equal(mids.BTC.stale, false);
  assert.ok(Object.keys(mids).length > 100 && !Object.keys(mids).some((k) => /^[@#]/.test(k)));
  const ctx = hub.ctx();
  assert.equal(ctx.BTC.src, 'hl');
  assert.equal(ctx.BTC.feed, 'hl-ws activeAssetCtx');
  assert.equal(ctx.BTC.maxLev, 40);
  assert.ok(ctx.ETH.fundingApr != null && ctx.ETH.t > 0);

  // Risk-engine book: the recorded WS l2Book is ~50 s old, so the hub tops it up from REST l2Book.
  await until(() => hub.book('BTC') && hub.book('BTC').src === 'hl-rest l2Book', 3000);
  assert.ok(hub.book('BTC').bids.length > 0);
  assert.equal(hub.book('ETH'), null); // not a focus coin: no book rather than an old one

  // Cross-venue quotes for BTC (all four venues) and basis in bps vs the HL perp mid.
  hub.watchSpot(['BTC']);
  const qs = hub.quotes('BTC');
  assert.deepEqual(qs.map((q) => q.v).sort(), ['bus', 'cb', 'hl', 'kr']);
  for (const q of qs) { assert.ok(q.p > 40000 && q.p < 70000, `${q.v} ${q.p}`); assert.equal(typeof q.stale, 'boolean'); }
  assert.equal(qs.find((q) => q.v === 'bus').s, 'BTCUSD'); // USD pair preferred over USDT
  const b = hub.basis('BTC');
  assert.equal(b.spreads.length, 3);
  const hlPx = b.refPx;
  for (const s of b.spreads) {
    assert.ok(Math.abs(s.bps) < 300, `${s.v} ${s.bps} bps`);
    // The recordings carry no USDC/USD quote, so HL (USDC) cannot be converted: flagged, never assumed 1.0.
    assert.equal(s.converted, false);
    assert.ok(Math.abs(s.bps - Math.round((s.px / hlPx - 1) * 1e6) / 100) < 0.011);
  }

  // Feeds: every socket live with message counts; REST ctx poller live; clock entry present.
  const feeds = hub.feeds();
  for (const id of ['hl-ws', 'cb-ws', 'kr-ws', 'bus-ws']) {
    const f = feeds.find((x) => x.id === id);
    assert.equal(f.state, 'live', id);
    assert.ok(f.msgs > 50, `${id} msgs ${f.msgs}`);
    assert.equal(f.kind, 'ws');
  }
  assert.equal(feeds.find((x) => x.id === 'hl-rest-ctx').state, 'live');
  assert.ok(feeds.find((x) => x.id === 'clock'));
  const krf = feeds.find((x) => x.id === 'kr-ws');
  assert.ok(krf.checksumOk > 0 && krf.checksumFail === 0, 'Kraken book checksums verified through the hub');

  // History through the candle service (recorded candleSnapshot responses).
  const h15 = await hub.history('hl:BTC', '15m', { limit: 8 });
  assert.equal(h15.bars.length, 8);
  assert.match(h15.note, /native/);
  assert.equal(h15.bars[h15.bars.length - 1].closed, false); // the last REST bar is forming
  assert.equal(h15.source.venue, 'Hyperliquid');
  assert.equal(h15.source.market, 'BTC-PERP');
  const h4 = await hub.history('hl:BTC', '4h', { limit: 20 });
  assert.match(h4.note, /native/);
  const hw = await hub.history('hl:BTC', '1w', { limit: 10 });
  assert.match(hw.note, /aggregated exactly from .* 1d candles .*Monday/);
  for (const x of hw.bars) assert.equal(new Date(x.t).getUTCDay(), 1);

  // Funding history: fetched once, cached on disk in the existing [[t, rate]] format, then served from cache.
  const from = hlRest.fundingHistory[0].time;
  const f1 = await hub.fundingHistory('BTC', from);
  assert.equal(f1.length, hlRest.fundingHistory.length);
  assert.ok(f1.every((r) => r.t % 3600e3 === 0 && Number.isFinite(r.rate)));
  const file = path.join(dir, 'history', 'funding-BTC.json');
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(Array.isArray(disk[0]) && disk[0].length === 2 && disk.length === f1.length);
  const before = calls.filter((c) => c === 'fundingHistory').length;
  const f2 = await hub.fundingHistory('BTC', from);
  assert.deepEqual(f2, f1);
  assert.equal(calls.filter((c) => c === 'fundingHistory').length, before);
  // A failure never becomes zero funding: it throws with what the cache covers.
  failFunding = true;
  await assert.rejects(hub.fundingHistory('SOL', from), (e) => Array.isArray(e.partial) && e.partial.length === 0 && /incomplete/.test(e.message));
  failFunding = false;
  // A corrupt cache file is quarantined, not silently replaced.
  fs.writeFileSync(path.join(dir, 'history', 'funding-ETH.json'), '{not json');
  await hub.fundingHistory('ETH', from);
  assert.ok(fs.readdirSync(path.join(dir, 'history')).some((f) => f.startsWith('funding-ETH.json.corrupt-')));
  assert.ok(logs.some((l) => l.includes('quarantined')));

  // Hyperliquid drops the connection: the hub reconnects and replays every subscription.
  const n = servers.hl.conns.length;
  servers.hl.conns[n - 1].c.terminate();
  await until(() => servers.hl.conns.length === n + 1 && hlSubs().includes('bbo:BTC') && hlSubs().includes('allMids:'), 5000);
  assert.ok(hlSubs().filter((s) => s.startsWith('activeAssetCtx:')).length >= 20);
  await until(() => hub.feeds().find((x) => x.id === 'hl-ws').state === 'live');
  assert.ok(hub.feeds().find((x) => x.id === 'hl-ws').reconnects >= 1);

  // Hyperliquid goes away entirely: stream-sourced mids and ctx turn stale instead of looking fresh.
  await new Promise((r) => { servers.hl.wss.close(r); for (const { c } of servers.hl.conns) c.terminate(); });
  await until(() => hub.feeds().find((x) => x.id === 'hl-ws').state !== 'live');
  await sleep(100);
  assert.equal(hub.mids().BTC.stale, true);
  assert.equal(hub.ctx().BTC.stale, true);
  assert.ok(hub.quotes('BTC').find((q) => q.v === 'hl').stale);
  assert.ok(hub.basis('BTC').spreads.every((s) => s.stale));
  assert.ok(!('BTC' in hub.numericMids()));
});

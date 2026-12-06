// On-chain module on messages recorded 2026-12-03 from blockchain.info WS, mempool.space WS and DefiLlama.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const http = require('../engine/net/http');
const OC = require('../engine/market/onchain');

const fx = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', `intel-${n}.json`), 'utf8'));
const WS = fx('btc-ws'), STABLES = fx('llama-stables'), TVL = fx('llama-tvl');
const CONTRACT_KEYS = ['id', 't', 'kind', 'chain', 'asset', 'valueUsd', 'valueNative', 'summary', 'observed', 'source', 'link'];

// Minimal stand-in for the `ws` client: records sends, lets the test drive open/message/close.
class FakeWS extends EventEmitter {
  constructor(url) { super(); this.url = url; this.sent = []; this.readyState = 0; FakeWS.last = this; FakeWS.all.push(this); }
  send(s) { this.sent.push(JSON.parse(s)); }
  open() { this.readyState = 1; this.emit('open'); }
  terminate() { this.readyState = 3; this.emit('close', 1006); }
}
FakeWS.all = [];
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'intel-onchain-'));
function stubHttp(t, impl) {
  const saved = { request: http.request, getJson: http.getJson };
  Object.assign(http, impl);
  t.after(() => Object.assign(http, saved));
}

test('normalisers + analyzeTx on recorded transactions: change back to the sender is not "moved"', () => {
  for (const m of WS.bcinfoLarge) {
    const tx = OC.normBcinfo(m);
    const a = OC.analyzeTx(tx);
    const total = m.x.out.reduce((s, o) => s + o.value, 0) / 1e8;
    assert.ok(Math.abs(a.totalBtc - total) < 1e-9);
    const ins = new Set(m.x.inputs.map((i) => i.prev_out.addr));
    const change = m.x.out.filter((o) => ins.has(o.addr)).reduce((s, o) => s + o.value, 0) / 1e8;
    assert.ok(Math.abs(a.changeBtc - change) < 1e-9);
    assert.ok(Math.abs(a.movedBtc + a.changeBtc - a.totalBtc) < 1e-9);
    assert.equal(tx.firstSeen, m.x.time * 1000);
  }
  for (const m of WS.mempoolLarge) {
    const raw = m['mempool-transactions'].added[0];
    const tx = OC.normMempool(raw);
    assert.equal(tx.txid, raw.txid);
    assert.equal(tx.fee, raw.fee);
    assert.equal(OC.analyzeTx(tx).totalBtc, raw.vout.reduce((s, o) => s + o.value, 0) / 1e8);
  }
  assert.equal(OC.normBcinfo({ op: 'pong' }), null);
});

test('OnChain: large-tx items from both streams, contract shape, unlabelled, deduped by txid', () => {
  const oc = new OC.OnChain({ thresholdBtc: 100, WebSocket: FakeWS, allowBlockchainInfo: true });
  const items = [];
  oc.on('onchain', (i) => items.push(i));
  const intel = [];
  oc.on('intel', (l) => intel.push(...l));
  for (const m of WS.bcinfoLarge) oc.bcinfo.emit('message', m, WS.capturedAt);
  for (const m of WS.mempoolLarge) oc.mpTx.emit('message', m, WS.capturedAt);
  const expected = [
    ...WS.bcinfoLarge.map((m) => OC.analyzeTx(OC.normBcinfo(m))),
    ...WS.mempoolLarge.map((m) => OC.analyzeTx(OC.normMempool(m['mempool-transactions'].added[0]))),
  ].filter((a) => a.movedBtc >= 100).length;
  assert.equal(items.length, expected);
  assert.ok(expected >= 1, 'fixture contains at least one >=100 BTC move');
  for (const it of items) {
    for (const k of CONTRACT_KEYS) assert.ok(k in it, k);
    assert.equal(it.observed, true);
    assert.equal(it.valueUsd, null); // no price source given → no invented USD value
    assert.match(it.summary, /unlabelled → unlabelled/);
    assert.match(it.link, /^https:\/\/mempool\.space\/tx\/[0-9a-f]{64}$/);
    assert.ok(it.valueNative >= 100);
  }
  assert.equal(intel.length, items.length);
  assert.ok(intel.every((i) => i.kind === 'onchain' && i.observed === true));
  // Same tx again (e.g. seen by the other stream) → no duplicate.
  for (const m of WS.mempoolLarge) oc.mpTx.emit('message', m, WS.capturedAt);
  assert.equal(items.length, expected);
});

test('OnChain: USD value only from a supplied price, labels only with a source, confirmations update the item', () => {
  const m = WS.mempoolLarge.find((x) => OC.analyzeTx(OC.normMempool(x['mempool-transactions'].added[0])).movedBtc >= 100);
  const tx = m['mempool-transactions'].added[0];
  const dest = tx.vout[0].scriptpubkey_address;
  const oc = new OC.OnChain({ thresholdBtc: 100, WebSocket: FakeWS, getPrice: () => ({ p: 50000, t: 1, src: 'hl mid' }),
    labels: { [dest]: { label: 'Example Custodian', source: 'https://example.org/proof-of-reserves' }, [tx.vin[0].prevout.scriptpubkey_address]: { label: 'No source' } } });
  const got = [];
  oc.on('onchain', (i) => got.push(i));
  oc.mpTx.emit('message', m, 1);
  const it = got[0];
  assert.equal(it.valueUsd, it.valueNative * 50000);
  assert.match(it.summary, /Example Custodian/);
  assert.match(it.summary, /unlabelled →/); // the sender label had no source, so it is ignored
  oc.tip = { height: 978700 };
  oc._markMined([tx.txid], 978700, 5);
  assert.equal(got.length, 2);
  assert.equal(got[1].id, it.id);
  assert.equal(got[1].confirmed, true);
  assert.match(got[1].summary, /confirmed in block 978700/);
});

test('OnChain: a tx in the mempool.space mined list gets its block height and time from REST, never the local clock', async (t) => {
  const m = WS.mempoolLarge.find((x) => OC.analyzeTx(OC.normMempool(x['mempool-transactions'].added[0])).movedBtc >= 100);
  const tx = m['mempool-transactions'].added[0];
  const asked = [];
  let answer = { confirmed: true, block_height: 978701, block_time: 1796330400 };
  stubHttp(t, { getJson: async (url) => { asked.push(url); if (!answer) throw new http.HttpError('mempool.space: HTTP 503', { status: 503 }); return answer; } });
  const oc = new OC.OnChain({ thresholdBtc: 100, WebSocket: FakeWS, log: () => {} });
  const got = [];
  oc.on('onchain', (i) => got.push(i));
  oc.mpTx.emit('message', m, 1);
  oc.tip = { height: 978700 }; // the blocks WS may still be on the previous block
  oc.mpTx.emit('message', { 'mempool-transactions': { added: [], mined: [tx.txid, 'f'.repeat(64)] } }, 2);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked, [`https://mempool.space/api/tx/${tx.txid}/status`]); // only txs we track
  const last = got.at(-1);
  assert.equal(last.confirmed, true);
  assert.equal(last.blockHeight, 978701);
  assert.equal(last.confirmedAt, 1796330400 * 1000);
  assert.match(last.summary, /confirmed in block 978701/);
  // REST lookup failure: the item stays unconfirmed (no guessed block), the next block check retries.
  const oc2 = new OC.OnChain({ thresholdBtc: 100, WebSocket: FakeWS, log: () => {} });
  oc2.mpTx.emit('message', m, 1);
  answer = null;
  const r = await oc2.lookupConfirmations([tx.txid]);
  assert.equal(r.failed, 1);
  assert.equal(oc2.items(1)[0].confirmed, false);
});

test('parseStablecoins on recorded DefiLlama data', () => {
  const s = OC.parseStablecoins(STABLES.body, Date.parse(STABLES.lastModified));
  const usdt = STABLES.body.peggedAssets.filter((a) => a.symbol === 'USDT').sort((a, b) => b.circulating.peggedUSD - a.circulating.peggedUSD)[0];
  assert.equal(s.USDT.usd, usdt.circulating.peggedUSD);
  assert.equal(s.USDT.chg24hUsd, usdt.circulating.peggedUSD - usdt.circulatingPrevDay.peggedUSD);
  assert.equal(s.USDT.chg7dUsd, usdt.circulating.peggedUSD - usdt.circulatingPrevWeek.peggedUSD);
  assert.ok(s.USDC.usd > 1e10);
  assert.ok(s.total.usd > s.USDT.usd + s.USDC.usd);
  assert.equal(s.t, Date.parse(STABLES.lastModified));
  assert.throws(() => OC.parseStablecoins({ peggedAssets: [] }), /no peggedAssets/);
});

test('chainChange compares live TVL with DefiLlama daily closes', () => {
  const eth = TVL.chains.find((c) => c.name === 'Ethereum');
  const h = TVL.hist.Ethereum;
  const r = OC.chainChange('Ethereum', eth.tvl, h);
  const last = h[h.length - 1];
  const d1 = h.find((p) => p.date === last.date - 86400);
  assert.equal(r.chg1dPct, (eth.tvl / d1.tvl - 1) * 100);
  assert.equal(r.base1d.tvl, d1.tvl);
  assert.equal(OC.chainChange('X', 0, h), null);
});

test('OnChain.refreshStables / refreshTvl emit items only past thresholds, with source timestamps', async (t) => {
  const headers = (lm) => ({ get: (k) => (k === 'last-modified' ? lm : null) });
  stubHttp(t, {
    request: async ({ url }) => {
      if (url.includes('stablecoins')) return { data: STABLES.body, headers: headers(STABLES.lastModified) };
      if (url.includes('/v2/chains')) return { data: TVL.chains, headers: headers(TVL.lastModified) };
      throw new Error('unexpected ' + url);
    },
    getJson: async (url) => {
      const name = decodeURIComponent(url.split('/').pop());
      if (TVL.hist[name]) return TVL.hist[name];
      throw new http.HttpError('api.llama.fi: HTTP 500', { status: 500 });
    },
  });
  const dir = tmp();
  const logs = [];
  const oc = new OC.OnChain({ dir, WebSocket: FakeWS, stableMinUsd: 1, tvlMinPct: 0, tvlChains: 3, log: (l, m) => logs.push(m) });
  const items = [];
  oc.on('onchain', (i) => items.push(i));
  const views = [];
  oc.on('stablecoins', (v) => views.push(v));
  oc.pollers[1].stopped = false; // driven by runNow instead of timers
  assert.equal((await oc.pollers[1].runNow()).ok, true);
  oc.pollers[1].stop();
  assert.equal(views.length, 1);
  assert.equal(views[0].stale, false); // published after the success is recorded
  const st = items.filter((i) => i.kind === 'stablecoin-supply');
  assert.equal(st.length, 3); // total, USDT, USDC (threshold 1 USD)
  assert.ok(st.every((i) => i.t === Date.parse(STABLES.lastModified) && i.observed && /DefiLlama/.test(i.source) && i.timeBasis === 'DefiLlama Last-Modified'));
  await oc.refreshTvl();
  const tv = items.filter((i) => i.kind === 'chain-tvl');
  assert.ok(tv.some((i) => i.chain === 'Ethereum'));
  assert.ok(logs.some((l) => /chain TVL: \d+ chain\(s\) failed/.test(l))); // chains without recorded history surface as failures
  assert.ok(oc.chainTvl().failed.length >= 1);
  assert.ok(tv.every((i) => i.t === Date.parse(TVL.lastModified) && i.timeBasis === 'DefiLlama Last-Modified'));
  // Thresholds respected: with default thresholds no stablecoin item unless |24h change| ≥ $250M.
  const oc2 = new OC.OnChain({ WebSocket: FakeWS });
  const n2 = [];
  oc2.on('onchain', (i) => n2.push(i));
  await oc2.refreshStables();
  const s = oc2.stablecoins();
  const big = ['total', 'USDT', 'USDC'].filter((k) => Math.abs(s[k].chg24hUsd) >= 250e6).length;
  assert.equal(n2.length, big);
  oc.stop();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('WsFeed: subscribes on open, counts messages, reconnects after close, stops cleanly', () => {
  FakeWS.all = [];
  const f = new OC.WsFeed({ id: 'x', name: 'X', url: 'wss://example', WebSocket: FakeWS, onOpen: (send) => send({ op: 'unconfirmed_sub' }), ping: () => ({ op: 'ping' }) });
  const msgs = [];
  f.on('message', (m) => msgs.push(m));
  f.start();
  assert.equal(f.status().state, 'connecting');
  FakeWS.last.open();
  assert.deepEqual(FakeWS.last.sent[0], { op: 'unconfirmed_sub' });
  FakeWS.last.emit('message', Buffer.from(JSON.stringify(WS.bcinfo[0])));
  FakeWS.last.emit('message', Buffer.from('not json'));
  assert.equal(msgs.length, 1);
  const st = f.status();
  assert.equal(st.state, 'live');
  assert.equal(st.msgs, 2);
  assert.match(st.lastError, /parse/);
  for (const k of ['id', 'name', 'kind', 'state', 'since', 'lastMsgAt', 'msgs', 'rate', 'reconnects', 'lastError', 'lagMs']) assert.ok(k in st, k);
  FakeWS.last.terminate();
  assert.equal(f.status().state, 'down');
  assert.equal(f.status().reconnects, 1);
  f.stop();
  assert.equal(f.status().state, 'stopped');
});

test('OnChain: mempool.space is the tx source; blockchain.info is only used when explicitly enabled', () => {
  FakeWS.all = [];
  const oc = new OC.OnChain({ WebSocket: FakeWS, failoverMs: 0 });
  assert.equal(oc.bcinfo, null);
  oc.start();
  assert.ok(FakeWS.all.every((w) => w.url.startsWith('wss://mempool.space/')), 'only mempool.space sockets');
  oc._supervise(); // no failover configured: stays on mempool.space even while it is down
  assert.equal(oc.active, 'mempool');
  const st = oc.status();
  assert.equal(st.txSource, 'mempool.space');
  assert.match(st.failover, /not enabled/);
  assert.deepEqual(st.feeds.filter((f) => f.kind === 'ws').map((f) => f.id), ['ws-mempool-tx', 'ws-mempool-blocks']);
  oc.stop();
});

test('OnChain (allowBlockchainInfo): fails over to blockchain.info when mempool.space is not live, and back', () => {
  FakeWS.all = [];
  const logs = [];
  const oc = new OC.OnChain({ WebSocket: FakeWS, failoverMs: 0, allowBlockchainInfo: true, log: (l, m) => logs.push(m) });
  oc.mpTx.start();
  oc._supervise();
  assert.equal(oc.active, 'bcinfo');
  assert.equal(oc.status().txSource, 'blockchain.info (failover)');
  const bc = FakeWS.all.find((w) => w.url.includes('blockchain'));
  bc.open();
  assert.deepEqual(bc.sent[0], { op: 'unconfirmed_sub' });
  const mp = FakeWS.all.find((w) => w.url.includes('mempool'));
  mp.open();
  assert.deepEqual(mp.sent[0], { 'track-mempool': true });
  oc._supervise();
  assert.equal(oc.active, 'mempool');
  assert.equal(oc.bcinfo.status().state, 'stopped');
  assert.ok(logs.some((l) => /failing over to blockchain\.info/.test(l)));
  oc.stop();
});

test('WsFeed watchdog does not kill a reconnect that is still handshaking after a long outage', () => {
  FakeWS.all = [];
  const f = new OC.WsFeed({ id: 'x', name: 'X', url: 'wss://example', WebSocket: FakeWS, staleMs: 30000, log: () => {} });
  f.stopped = false;
  f.st.lastMsgAt = Date.now() - 120e3; // previous connection's last message, 2 min ago
  f._connect();
  f._watch();
  assert.equal(f.status().state, 'connecting');
  assert.equal(FakeWS.last.readyState, 0); // not terminated
  FakeWS.last.open();
  f._watch();
  assert.equal(f.status().state, 'live'); // open resets lastMsgAt
  // A live socket that goes silent is still terminated and reconnected.
  f.st.lastMsgAt = Date.now() - 120e3;
  f._watch();
  assert.equal(f.status().state, 'down');
  f.stop();
});

test('OnChain TVL items without a Last-Modified header say their time is the fetch time', async (t) => {
  stubHttp(t, {
    request: async () => ({ data: TVL.chains, headers: { get: () => null } }),
    getJson: async (url) => { const h = TVL.hist[decodeURIComponent(url.split('/').pop())]; if (h) return h; throw new Error('no history'); },
  });
  const oc = new OC.OnChain({ WebSocket: FakeWS, tvlMinPct: 0, tvlChains: 3, log: () => {} });
  const items = [];
  oc.on('onchain', (i) => items.push(i));
  const before = Date.now();
  await oc.refreshTvl();
  assert.ok(items.length >= 1);
  for (const i of items) {
    assert.equal(i.timeBasis, 'fetch time (DefiLlama sent no Last-Modified)');
    assert.ok(i.t >= before && i.t === oc.chainTvl().fetchedAt);
    assert.equal(OC.toIntel(i).meta.timeBasis, i.timeBasis);
  }
  assert.equal(oc.chainTvl().t, null);
});

// engine/net/ws.js against a local WebSocket server: connect/live, resubscribe after the server drops
// the connection, stale detection and recovery, application keepalive, dead-connection teardown,
// backoff on refused connections, and listener exceptions never escaping.
const test = require('node:test');
const assert = require('node:assert/strict');
const { WebSocketServer } = require('ws');
const { Socket, SubscriptionSet } = require('../engine/net/ws');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000, step = 10) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (fn()) return true; await sleep(step); }
  throw new Error(`condition not met within ${ms} ms`);
}

// Minimal venue-like server: records every received message per connection; replies to
// {method:'ping'} with {channel:'pong'}; `push(obj)` sends to every open client.
function server() {
  const wss = new WebSocketServer({ port: 0 });
  const s = { wss, conns: [], received: [], pings: 0, answerPings: true };
  wss.on('connection', (c) => {
    const rec = { c, msgs: [] };
    s.conns.push(rec);
    c.on('message', (raw) => {
      const m = JSON.parse(String(raw));
      rec.msgs.push(m); s.received.push(m);
      if (m.method === 'ping') { s.pings++; if (s.answerPings) c.send(JSON.stringify({ channel: 'pong' })); }
    });
  });
  s.url = () => `ws://127.0.0.1:${wss.address().port}`;
  s.push = (obj) => { for (const { c } of s.conns) if (c.readyState === 1) c.send(JSON.stringify(obj)); };
  s.close = () => new Promise((r) => { for (const { c } of s.conns) c.terminate(); wss.close(() => r()); });
  return s;
}

test('connects, replays subscriptions on every open, goes live on the first data message', async () => {
  const srv = server();
  await new Promise((r) => srv.wss.on('listening', r));
  const states = [];
  const subs = new SubscriptionSet({ toMsgs: (list, kind) => list.map((x) => ({ method: kind, subscription: x })) });
  const sock = new Socket({
    id: 't1', url: srv.url(), staleMs: 5000, pingMs: 0, tickMs: 20, minBackoffMs: 20, maxBackoffMs: 50,
    isData: (m) => m.channel !== 'pong', subscribe: (send) => subs.replay(send),
  });
  subs.socket = sock;
  sock.on('state', (s) => states.push(s.state));
  subs.add({ type: 'allMids' });
  sock.start();
  await until(() => srv.conns.length === 1 && srv.conns[0].msgs.length === 1);
  assert.deepEqual(srv.conns[0].msgs[0], { method: 'subscribe', subscription: { type: 'allMids' } });
  assert.equal(sock.state, 'connecting'); // open but no data yet
  // dynamic subscription while connected goes out immediately
  subs.add({ type: 'trades', coin: 'BTC' });
  await until(() => srv.conns[0].msgs.length === 2);
  srv.push({ channel: 'trades', data: [] });
  await until(() => sock.state === 'live');
  assert.equal(sock.msgs, 1);

  // Server drops the connection: the socket reconnects and replays both subscriptions.
  srv.conns[0].c.terminate();
  await until(() => srv.conns.length === 2 && srv.conns[1].msgs.length === 2);
  assert.deepEqual(srv.conns[1].msgs.map((m) => m.subscription.type).sort(), ['allMids', 'trades']);
  assert.ok(sock.status().reconnects >= 1);
  assert.ok(states.includes('down'));
  // an unsubscribe while connected is sent, and is not replayed next time
  subs.remove({ type: 'trades', coin: 'BTC' });
  await until(() => srv.conns[1].msgs.length === 3);
  assert.equal(srv.conns[1].msgs[2].method, 'unsubscribe');
  srv.conns[1].c.terminate();
  await until(() => srv.conns.length === 3 && srv.conns[2].msgs.length === 1);
  await sleep(50);
  assert.equal(srv.conns[2].msgs.length, 1);
  sock.stop();
  assert.equal(sock.state, 'stopped');
  await srv.close();
});

test('stale after staleMs without data, live again when data resumes, torn down when data stays away', async () => {
  const srv = server();
  await new Promise((r) => srv.wss.on('listening', r));
  const sock = new Socket({ id: 't2', url: srv.url(), staleMs: 150, pingMs: 40, ping: () => ({ method: 'ping' }), tickMs: 10, minBackoffMs: 20, isData: (m) => m.channel !== 'pong' });
  const states = [];
  sock.on('state', (s) => states.push(s.state));
  sock.start();
  await until(() => srv.conns.length === 1);
  srv.push({ channel: 'x' });
  await until(() => sock.state === 'live');
  // Pongs keep the connection itself alive but are not data: the feed must still go stale.
  await until(() => sock.state === 'stale', 1000);
  assert.ok(srv.pings >= 2, `app pings sent: ${srv.pings}`);
  assert.match(sock.status().lastError, /no data for/);
  srv.push({ channel: 'x' });
  await until(() => sock.state === 'live');
  // No data for 3 x staleMs: the connection is dropped and re-established.
  await until(() => srv.conns.length >= 2, 2000);
  assert.ok(states.indexOf('down') > states.indexOf('stale'));
  sock.stop();
  await srv.close();
});

test('a silent server (no pong, no data) is terminated after deadMs', async () => {
  const srv = server();
  srv.answerPings = false;
  await new Promise((r) => srv.wss.on('listening', r));
  const sock = new Socket({ id: 't3', url: srv.url(), staleMs: 1000, deadMs: 120, pingMs: 30, ping: () => ({ method: 'ping' }), tickMs: 10, minBackoffMs: 20 });
  sock.start();
  await until(() => srv.conns.length >= 2, 2000);
  assert.match(sock.status().lastError || '', /no frames for|closed/);
  sock.stop();
  await srv.close();
});

test('refused connections back off exponentially with jitter and report down with the error', async () => {
  // Grab a free port, then close it so connections are refused.
  const tmp = new WebSocketServer({ port: 0 });
  await new Promise((r) => tmp.on('listening', r));
  const port = tmp.address().port;
  await new Promise((r) => tmp.close(r));
  const sock = new Socket({ id: 't4', url: `ws://127.0.0.1:${port}`, minBackoffMs: 40, maxBackoffMs: 400, tickMs: 10 });
  const delays = [];
  sock.on('state', (s) => { if (s.state === 'down') delays.push(sock.nextRetryAt - Date.now()); });
  sock.start();
  await until(() => delays.length >= 4, 4000);
  sock.stop();
  const st = sock.status();
  assert.equal(st.state, 'stopped');
  assert.ok(st.reconnects >= 4);
  assert.match(st.lastError, /ECONNREFUSED|closed/);
  // equal jitter: attempt k waits in [base/2, base], base = min(max, min * 2^k)
  for (let k = 0; k < 4; k++) {
    const base = Math.min(400, 40 * 2 ** k);
    assert.ok(delays[k] <= base + 5 && delays[k] >= base / 2 - 15, `attempt ${k}: ${delays[k]} ms vs base ${base}`);
  }
});

test('listener and parse exceptions never escape; other listeners still run; status has rate and lag', async () => {
  const srv = server();
  await new Promise((r) => srv.wss.on('listening', r));
  const sock = new Socket({ id: 't5', url: srv.url(), staleMs: 5000, pingMs: 0, tickMs: 20 });
  let good = 0;
  sock.on('message', () => { throw new Error('boom'); });
  sock.on('message', (m) => { good++; sock.noteLag(m.lag); });
  sock.start();
  await until(() => srv.conns.length === 1 && srv.conns[0].c.readyState === 1);
  for (let i = 0; i < 20; i++) srv.push({ lag: 100 + i });
  srv.conns[0].c.send('not json');
  await until(() => good === 20 && sock.parseErrors === 1);
  const st = sock.status();
  assert.equal(st.handlerErrors, 20);
  assert.equal(st.state, 'live');
  assert.equal(st.lagMs, 110);
  assert.ok(st.lagP90Ms >= 117);
  // Feed status shape
  for (const k of ['id', 'name', 'kind', 'state', 'since', 'lastMsgAt', 'msgs', 'rate', 'reconnects', 'lastError', 'lagMs']) assert.ok(k in st, k);
  assert.equal(st.kind, 'ws');
  sock.stop();
  await srv.close();
});

test('SubscriptionSet: reference counts, batching, subscribe/unsubscribe cancel out, replay sends the desired set', async () => {
  const sent = [];
  const fakeSock = { isOpen: () => true, send: (m) => sent.push(m) };
  const s = new SubscriptionSet({ socket: fakeSock, key: (x) => x, batchMs: 20, toMsgs: (list, kind) => [{ method: kind.toUpperCase(), params: list }] });
  assert.equal(s.add('btcusdt@aggTrade'), true);
  assert.equal(s.add('btcusdt@aggTrade'), false); // second reference
  s.add('ethusdt@aggTrade');
  s.add('solusdt@aggTrade'); s.remove('solusdt@aggTrade'); // cancels out before the batch goes
  await sleep(40);
  assert.deepEqual(sent, [{ method: 'SUBSCRIBE', params: ['btcusdt@aggTrade', 'ethusdt@aggTrade'] }]);
  assert.equal(s.remove('btcusdt@aggTrade'), false); // still referenced
  assert.equal(s.remove('btcusdt@aggTrade'), true);
  await sleep(40);
  assert.deepEqual(sent[1], { method: 'UNSUBSCRIBE', params: ['btcusdt@aggTrade'] });
  const replayed = [];
  s.replay((m) => replayed.push(m));
  assert.deepEqual(replayed, [{ method: 'SUBSCRIBE', params: ['ethusdt@aggTrade'] }]);
  // while disconnected nothing is queued (the next open replays)
  fakeSock.isOpen = () => false;
  s.add('dogeusdt@aggTrade');
  await sleep(40);
  assert.equal(sent.length, 2);
});

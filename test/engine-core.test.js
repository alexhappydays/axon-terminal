'use strict';
// Engine core, live: boots the real Engine in plain Node (no Electron) against the real public
// endpoints for about a minute, in a temp data folder, with no Claude API key. Checks:
// - every boot step resolves (none left pending) and the nine agent modules are defined;
// - the first-paint snapshot carries every key the renderer reads;
// - a set of invoke channels round-trips (and unknown channels / bad arguments are refused);
// - a paper TradeIntent submitted through the execution engine is risk-checked and journaled;
// - the kill switch cancels the working order it left;
// - settings, the control plane, alerts and UI state survive a restart;
// - a secret given to the engine never appears in the snapshot, the pushes or the log files.
// Needs network access. Takes about 90 s.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Engine } = require('../engine/engine');
const clock = require('../engine/net/clock');

const SECRET = 'SECRETVALUE-0123456789';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-engine-core-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, step = 250) {
  const end = Date.now() + ms;
  for (;;) { let v; try { v = await fn(); } catch { v = null; } if (v) return v; if (Date.now() > end) return null; await sleep(step); }
}

function attach(engine) {
  const ev = { counts: {}, boot: [], first: {}, all: [] };
  engine.on('evt', (type, data) => {
    ev.counts[type] = (ev.counts[type] || 0) + 1;
    if (type === 'boot') ev.boot.push(data);
    if (!ev.first[type]) ev.first[type] = data;
    if (ev.all.length < 20000) { try { ev.all.push(JSON.stringify({ type, data }).slice(0, 4000)); } catch { /* functions are not pushed */ } }
  });
  return ev;
}

// After both engines have stopped, in-flight HTTP retries started by intel pollers (e.g. a
// CoinGecko Retry-After of 60 s) can keep this test process alive for minutes. In the product the
// engine host exits right after 'bye'; here the test process does the same once every result
// has been reported (exit code from the runner's own process.exitCode).
test.after(() => { const t = setTimeout(() => process.exit(), 1500); t.unref(); });

test('engine core boots live, serves the renderer, gates trading through risk and persists across a restart', { timeout: 240e3 }, async (t) => {
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* temp */ } });
  // A discord "webhook" that is not a discord.com URL: the alerts module refuses it without any
  // network call, so the secret exercises the scrubbing paths without being sent anywhere.
  const engine = new Engine({ dataDir: dir, secrets: { discord: `https://example.invalid/${SECRET}` }, userName: 'Test', env: { AXON_TEST: '1' } });
  const ev = attach(engine);
  let stopped = false;
  t.after(async () => { if (!stopped) await engine.stop(); });

  const t0 = Date.now();
  await engine.start();
  const bootMs = Date.now() - t0;

  // ---------------------------------------------------------------- boot steps
  const last = new Map();
  for (const b of ev.boot) last.set(b.step, b);
  for (const step of ['store', 'memory', 'risk', 'execution', 'llm', 'agents', 'market-data', 'ws-hyperliquid', 'ws-coinbase', 'ws-kraken', 'ws-binanceus', 'global', 'history', 'clock', 'news', 'onchain', 'quant', 'research', 'ready']) {
    assert.ok(last.has(step), `boot step ${step} reported`);
  }
  const pending = [...last.values()].filter((b) => b.status === 'pending').map((b) => b.step);
  assert.deepEqual(pending, [], 'no boot step left pending');
  assert.match(last.get('llm').detail, /no Claude API key/);
  assert.match(last.get('execution').detail, /live locked/);
  assert.match(last.get('memory').detail, /memory loaded: \d+ records/);
  assert.equal(engine.registry.agents.size, 9, 'nine agents defined');
  t.diagnostic(`boot ${bootMs} ms; steps: ${[...last.values()].map((b) => `${b.step}=${b.status}`).join(' ')}`);

  // ---------------------------------------------------------------- risk loop and market readiness
  const ready = await until(() => {
    const v = engine.risk.view();
    return v.heartbeat.ok && v.circuit.ok && engine.quant.atr1h('BTC') && engine.hub.book('BTC') && engine.hub.mids().BTC && !engine.hub.mids().BTC.stale ? v : null;
  }, 45e3);
  assert.ok(ready, `risk loop healthy with fresh BTC data (circuit: ${JSON.stringify(engine.risk.view().circuit.blockers)})`);

  // ---------------------------------------------------------------- snapshot
  const snap = await engine.invoke('state:get');
  for (const k of ['clock', 'settings', 'env', 'universe', 'mids', 'ctx', 'global', 'macro', 'feeds', 'agents', 'portfolio', 'orders', 'execStats', 'risk', 'research', 'proposals', 'intel', 'logs', 'boot', 'whales', 'calendar', 'unlocks', 'onchain', 'funding', 'lessons', 'briefings', 'corr', 'history', 'llm', 'alerts']) {
    assert.ok(k in snap, `snapshot has ${k}`);
  }
  assert.ok(Object.keys(snap.mids).length > 100, 'mids for the perp universe');
  assert.equal(snap.agents.length, 9);
  assert.equal(snap.env.env, 'paper');
  assert.equal(snap.env.live.available, false);
  assert.ok(snap.env.live.blockers.length >= 4);
  assert.equal(snap.settings.keys.anthropic, false);
  assert.equal(snap.settings.keys.discord, true);
  assert.equal(snap.portfolio.books.length, 8);
  assert.equal(snap.portfolio.books.find((b) => b.lead).equity, 10000);
  assert.ok(snap.feeds.some((f) => f.id === 'hl-rest-ctx' && f.state === 'live'));
  assert.ok(snap.risk.heartbeat && snap.risk.circuit && snap.risk.kill);
  structuredClone(snap); // must survive the utilityProcess / IPC clone

  // ---------------------------------------------------------------- invoke channels
  await assert.rejects(engine.invoke('no:such:channel', {}), /unknown channel/);
  await assert.rejects(engine.invoke('chart:history', { key: 'hl:BTC', tf: '9x' }), /unknown timeframe/);
  const env = await engine.invoke('env:set', { env: 'live' });
  assert.equal(env.ok, false);
  assert.match(env.reason, /live trading is locked/);
  const h = await engine.invoke('chart:history', { key: 'hl:BTC', tf: '1h', limit: 30 });
  assert.ok(h.bars.length >= 25 && h.source);
  assert.equal(h.bars[h.bars.length - 1].closed, false, 'the forming bar is marked');
  assert.deepEqual(await engine.invoke('chart:sub', { key: 'hl:BTC', tf: '1m' }), { ok: true, refs: 1 });
  assert.deepEqual(await engine.invoke('trades:sub', { key: 'hl:BTC' }), { ok: true, refs: 1 });
  assert.deepEqual(await engine.invoke('trades:sub', { key: 'hl:BTC' }), { ok: true, refs: 2 }, 'trades:sub is reference-counted');
  const book = await engine.invoke('book:watch', { key: 'hl:ETH' });
  assert.equal(book.ok, true);
  const f = await engine.invoke('funding:history', { coin: 'BTC', days: 1 });
  assert.ok(Array.isArray(f) && f.length >= 20 && f.every((r) => Number.isFinite(r.t) && Number.isFinite(r.rate)));
  assert.deepEqual(await engine.invoke('oi:history', { coin: 'BTC' }), [], 'fresh install: nothing recorded yet (never invented)');
  assert.equal(await engine.invoke('ui:set', { key: 'drawings:hl:BTC', value: [{ kind: 'hline', price: 1 }] }), true);
  assert.deepEqual(await engine.invoke('ui:get', { key: 'drawings:hl:BTC' }), [{ kind: 'hline', price: 1 }]);
  assert.equal(await engine.invoke('ui:get', { key: 'missing' }), null);
  const al = await engine.invoke('alerts:add', { key: 'hl:BTC', price: 1e9, dir: 'above', note: 'never' });
  assert.ok((await engine.invoke('alerts:list')).some((a) => a.id === al.id));
  const ms = await engine.invoke('memory:search', { q: 'BTC', k: 5 });
  assert.ok(Array.isArray(ms));
  const perf0 = await engine.invoke('perf:query', { env: 'paper' });
  assert.equal(perf0.env, 'paper');
  assert.equal(perf0.trades, 0);
  assert.ok(perf0.attribution && perf0.curve.length >= 1);
  const ag = await engine.invoke('agent:control', { key: 'technical', action: 'setFreq', value: 600000 });
  assert.equal(ag.freqMs, 600000);
  await assert.rejects(engine.invoke('agent:control', { key: 'nobody', action: 'pause' }), /unknown agent/);
  const set = await engine.invoke('settings:set', { riskPct: 0.8, briefHour: 9, killPct: 99 });
  assert.equal(set.riskPct, 0.8);
  assert.equal(set.killPct, 40, 'clamped to the risk bounds');
  await assert.rejects(engine.invoke('settings:set', { nonsense: 1 }), /unknown setting/);
  const basis = await engine.invoke('market:basis', { assets: ['BTC'] });
  assert.ok(basis.BTC && basis.BTC.refPx > 0);
  assert.equal((await engine.invoke('market:focus', { asset: 'BTC' })).ok, true);
  const rr = await engine.invoke('research:result', { id: 'nope-123' });
  assert.equal(rr, null);
  const ask = await engine.invoke('ask', { q: 'What is open?' });
  assert.equal(ask.ok, false, 'without a key the orchestrator says so');
  assert.match(ask.reason, /Claude API key/);

  // streaming pushes arrive
  const streamed = await until(() => ev.counts.bar && ev.counts.trades && ev.counts.book, 20e3);
  assert.ok(streamed, `bar/trades/book pushes (got ${JSON.stringify({ bar: ev.counts.bar, trades: ev.counts.trades, book: ev.counts.book })})`);
  assert.equal(ev.first.bar.key, 'hl:BTC');
  assert.ok(Array.isArray(ev.first.trades.list) && ev.first.trades.list[0].p > 0);
  assert.deepEqual(await engine.invoke('trades:unsub', { key: 'hl:BTC' }), { ok: true, refs: 1 });
  assert.deepEqual(await engine.invoke('trades:unsub', { key: 'hl:BTC' }), { ok: true, refs: 0 });
  assert.deepEqual(await engine.invoke('chart:unsub', { key: 'hl:BTC', tf: '1m' }), { ok: true, refs: 0 });
  await engine.invoke('book:watch', { key: null });

  // ---------------------------------------------------------------- a paper intent through execution
  const mid = engine.hub.mids().BTC.p;
  const atr = engine.quant.atr1h('BTC').pct;
  const stopPct = Math.min(10, Math.max(1.5, 2.5 * atr));
  const entry = +(mid * 0.999).toPrecision(6);
  const intent = {
    id: `test-core-${Date.now()}`, t: clock.serverNow(), env: 'paper', strategyId: 'lead', agentIds: ['test'], asset: 'BTC', side: 'long',
    entry: { type: 'limit', price: entry }, stop: +(entry * (1 - stopPct / 100)).toPrecision(6), targets: [+(entry * (1 + 3 * stopPct / 100)).toPrecision(6)],
    invalidation: { price: +(entry * (1 - stopPct / 100)).toPrecision(6), rule: 'test stop' }, lev: 2, confidence: 0.6, rationale: 'engine-core test intent', evidence: ['test'], horizonH: 24,
  };
  const res = await engine.exec.submit(intent);
  assert.ok(res.risk && Array.isArray(res.risk.checks) && res.risk.checks.length >= 15, 'risk-checked with the named checks');
  for (const name of ['kill switch', 'data freshness', 'liquidity', 'volatility', 'min reward:risk', 'liquidation buffer', 'correlated exposure']) assert.ok(res.risk.checks.some((c) => c.name === name), `check ${name}`);
  assert.equal(res.ok, true, `intent approved (failed checks: ${res.risk.reasons.join('; ')})`);
  assert.equal(res.state, 'working', 'a limit below the mid rests');
  const chain = engine.audit.chain(intent.id);
  assert.deepEqual([...new Set(chain.map((r) => r.type))].slice(0, 3), ['intent', 'risk', 'order']);
  assert.equal(chain.find((r) => r.type === 'risk').approved, true);
  // A duplicate client order id is refused and journaled.
  const dup = await engine.exec.submit(intent);
  assert.equal(dup.ok, false);
  assert.match(dup.reason, /duplicate/);

  // ---------------------------------------------------------------- kill switch cancels working orders
  assert.equal(engine.exec.om.working().length, 1);
  const kill = await engine.invoke('risk:kill', { reason: 'engine-core test' });
  assert.equal(kill.ok, true);
  assert.equal(kill.state, 'tripped');
  assert.equal(kill.cancelled, 1, 'the working order was cancelled by the kill');
  assert.equal(engine.exec.om.get(intent.id).state, 'cancelled');
  assert.equal(engine.books.lead.s.orders.length, 0, 'nothing left resting in the ledger');
  assert.ok(engine.audit.chain(intent.id).some((r) => r.type === 'cancel' && r.state === 'cancelled'));
  const blocked = await engine.exec.submit({ ...intent, id: `${intent.id}-2` });
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /kill switch/);
  const flat = await engine.invoke('exec:flatten', {});
  assert.equal(flat.ok, true);

  // ---------------------------------------------------------------- soak: the loops keep running
  // About 25 s of live running: the risk loop passes every 2 s (heartbeat never stale), and the
  // periodic pushes the renderer depends on keep coming.
  const c0 = { ...ev.counts };
  const passes = new Set();
  let staleBeats = 0;
  for (let i = 0; i < 25; i++) {
    await sleep(1000);
    const hb = engine.risk.heartbeat();
    passes.add(hb.lastPass);
    if (!(hb.lastPassAgeMs <= 15000)) staleBeats++;
  }
  const d = (k) => (ev.counts[k] || 0) - (c0[k] || 0);
  assert.equal(staleBeats, 0, 'risk heartbeat never stale');
  assert.ok(passes.size >= 8, `risk loop kept passing (${passes.size} distinct passes in 25 s)`);
  assert.ok(d('feeds') >= 15, `feeds pushed about every second (${d('feeds')})`);
  assert.ok(d('portfolio') >= 8, `portfolio pushed about every 2 s (${d('portfolio')})`);
  assert.ok(d('risk') >= 8, `risk pushed on every pass (${d('risk')})`);
  assert.ok(d('mids') >= 20, `mids streaming (${d('mids')})`);
  assert.equal(engine.risk.view().kill.state, 'tripped', 'nothing re-armed the kill switch by itself');
  assert.equal(engine.exec.om.working().length, 0, 'no order was placed while tripped');

  // ---------------------------------------------------------------- secrets never leave the engine
  await sleep(500);
  const all = JSON.stringify(await engine.invoke('state:get')) + ev.all.join('\n');
  assert.ok(!all.includes(SECRET), 'secret not in snapshot or pushes');
  stopped = true;
  const st = await engine.stop();
  assert.equal(st.ok, true, `clean stop (${(st.problems || []).join('; ')})`);
  const logs = fs.readdirSync(path.join(dir, 'logs')).map((x) => fs.readFileSync(path.join(dir, 'logs', x), 'utf8')).join('\n');
  assert.ok(logs.length > 0 && !logs.includes(SECRET), 'secret not in the log files');
  const auditTxt = fs.readdirSync(path.join(dir, 'audit')).map((x) => fs.readFileSync(path.join(dir, 'audit', x), 'utf8')).join('\n');
  assert.ok(!auditTxt.includes(SECRET), 'secret not in the journal');

  // ---------------------------------------------------------------- restart: state is restored
  const e2 = new Engine({ dataDir: dir, env: { AXON_TEST: '1' } });
  assert.equal(e2.settings.riskPct, 0.8, 'settings persisted');
  assert.equal(e2.settings.briefHour, 9);
  assert.equal(e2.settings.killPct, 40);
  attach(e2);
  t.after(async () => { await e2.stop(); });
  await e2.start();
  const s2 = await e2.invoke('state:get');
  assert.equal(s2.risk.kill.state, 'tripped', 'the kill switch stays tripped across a restart');
  assert.equal(s2.risk.control.unclean, false, 'the previous session stopped cleanly');
  assert.equal(s2.settings.riskPct, 0.8);
  assert.ok(s2.alerts.some((a) => a.id === al.id), 'price alerts persisted');
  assert.deepEqual(await e2.invoke('ui:get', { key: 'drawings:hl:BTC' }), [{ kind: 'hline', price: 1 }], 'UI state persisted');
  assert.equal(e2.registry.get('technical').freqMs, 600000, 'agent settings persisted');
  assert.equal(e2.books.lead.s.orders.length, 0);
  assert.equal(e2.exec.om.working().length, 0, 'the cancelled order is not restored as working');
  assert.ok(e2.audit.chain(intent.id).length >= 4, 'the journal keeps the whole chain');
  // Re-arming needs a person and a clear circuit.
  const reset = await until(async () => { const r = await e2.invoke('risk:reset', {}); return r.ok ? r : null; }, 30e3, 1000);
  assert.ok(reset, 're-armed once the circuit is clear');
  assert.equal(e2.control.killState, 'armed');
  const st2 = await e2.stop();
  assert.equal(st2.ok, true);
  t.diagnostic(`events: ${JSON.stringify(ev.counts)}`);
});

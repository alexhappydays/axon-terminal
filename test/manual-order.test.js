// Manual paper order ticket: goes through the full risk engine, skips only the auto-trading switch,
// can lower (never raise) the risk budget, and a preview places nothing.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { makeDesk, intentFor } = require('./risk-helpers.test.js');
const { validateInvoke } = require('../main.js');

test('a manual order is placed with auto-trading off; an agent order is still refused', async () => {
  const d = makeDesk({ t0: Date.now(), settings: { autoTrade: false } });
  d.tick();
  const agent = await d.exec.submit(intentFor(d, 'BTC', 'long'));
  assert.equal(agent.ok, false); assert.match(agent.reason, /auto-trading is off/);
  // an agent cannot claim to be manual through the intent or its meta
  const sneaky = await d.exec.submit({ ...intentFor(d, 'BTC', 'long'), manual: true, meta: { manual: true } });
  assert.equal(sneaky.ok, false); assert.match(sneaky.reason, /auto-trading is off/);
  const r = await d.exec.submit({ ...intentFor(d, 'BTC', 'long'), agentIds: ['USER'], confidence: 1 }, { manual: true });
  assert.ok(r.ok, r.reason);
  assert.equal(d.books.lead.s.positions.BTC.side, 'long');
  assert.equal(d.books.lead.s.positions.BTC.meta.manual, true);
});

test('a manual order is still refused by the risk engine and by the kill switch', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const bad = await d.exec.submit(intentFor(d, 'ETH', 'long', { rr: 1.05 }), { manual: true });
  assert.equal(bad.ok, false); assert.match(bad.reason, /min reward:risk/);
  d.risk.kill('test', 'user');
  const killed = await d.exec.submit(intentFor(d, 'ETH', 'long'), { manual: true });
  assert.equal(killed.ok, false); assert.match(killed.reason, /kill switch/);
  assert.equal(Object.keys(d.books.lead.s.positions).length, 0);
});

test('max risk can only lower the size', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const full = d.exec.preview({ ...intentFor(d, 'SOL', 'long'), confidence: 1 });
  assert.ok(full.ok, full.reason);
  const small = d.exec.preview({ ...intentFor(d, 'SOL', 'long'), confidence: 1 }, { maxRiskUsd: 5 });
  const huge = d.exec.preview({ ...intentFor(d, 'SOL', 'long'), confidence: 1 }, { maxRiskUsd: 1e9 });
  assert.ok(small.risk.sizeUsd > 0 && small.risk.sizeUsd < full.risk.sizeUsd * 0.5, `${small.risk.sizeUsd} vs ${full.risk.sizeUsd}`);
  assert.equal(huge.risk.sizeUsd, full.risk.sizeUsd, 'asking for more risk than the budget changes nothing');
});

test('a preview places nothing and journals no order', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const before = d.audit.tail(500, { type: 'order' }).length;
  const p = await d.exec.submit({ ...intentFor(d, 'BTC', 'short'), confidence: 1 }, { manual: true, dryRun: true });
  assert.equal(p.preview, true); assert.ok(p.ok, p.reason);
  assert.ok(p.risk.checks.length > 10);
  assert.equal(Object.keys(d.books.lead.s.positions).length, 0);
  assert.equal(d.books.lead.s.orders.length, 0);
  assert.equal(d.audit.tail(500, { type: 'order' }).length, before);
  // and the same intent can then really be placed (the preview did not count as a duplicate)
  const r = await d.exec.submit({ ...intentFor(d, 'BTC', 'short'), confidence: 1 }, { manual: true });
  assert.ok(r.ok, r.reason);
});

test('a resting manual limit fills with auto-trading off; a resting agent limit does not', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  const m = intentFor(d, 'BTC', 'long', { type: 'limit' });
  const a = intentFor(d, 'ETH', 'long', { type: 'limit' });
  assert.ok((await d.exec.submit(m, { manual: true })).ok);
  assert.ok((await d.exec.submit(a)).ok);
  d.settings.autoTrade = false;       // flipped without the settings handler, so nothing is cancelled here
  d.exec.autoTradeWas = false;
  d.advance(1000);
  d.price('BTC', m.entry.price * 0.999); d.price('ETH', a.entry.price * 0.999);
  d.tick();
  assert.ok(d.books.lead.s.positions.BTC, 'manual limit filled');
  assert.equal(d.books.lead.s.positions.ETH, undefined, 'agent limit refused at fill');
});

test('order:place arguments are validated in the shell', () => {
  const ok = validateInvoke({ ch: 'order:place', arg: { asset: 'BTC', side: 'long', type: 'market', stop: 50000, target: 56000, lev: 3, riskUsd: 25 } });
  assert.equal(ok.ok, true, ok.error);
  for (const arg of [{ asset: 'BTC', side: 'buy', type: 'market', stop: 1, target: 2 }, { asset: 'BTC', side: 'long', type: 'stop', stop: 1, target: 2 },
    { asset: 'BTC', side: 'long', type: 'market', target: 2 }, { asset: 'BTC', side: 'long', type: 'market', stop: -1, target: 2 },
    { asset: '<x>', side: 'long', type: 'market', stop: 1, target: 2 }, { asset: 'BTC', side: 'long', type: 'market', stop: 1, target: 2, lev: 500 }, null, 'BTC']) {
    assert.equal(validateInvoke({ ch: 'order:place', arg }).ok, false, JSON.stringify(arg));
  }
});

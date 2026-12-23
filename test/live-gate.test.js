// Live-trading gate: locked unless every check holds; hard cap, one position, per-trade approval.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { readiness, guardOrder, CAP_MAX_USD, LIMITS } = require('../engine/livegate');
const { validateSettings, defaultSettings } = require('../engine/engine');
const { makeDesk, intentFor } = require('./risk-helpers.test.js');

const gate = (pass, passed = pass ? 5 : 2) => ({ pass, passed, of: 5, checks: [] });
const TRACK_OK = { rows: [{ id: 'lead', label: 'Lead desk (A09)', gate: gate(true) }, { id: 'momentum', label: 'Momentum only', gate: gate(false) }] };
const TRACK_NO = { rows: [{ id: 'lead', label: 'Lead desk (A09)', gate: gate(false, 3) }] };
const ACCT = { configured: true, readOnly: true, address: '0xabcd…1234', asOf: 1796000000000, error: null, perps: { accountValue: 800, positions: [] } };
const SET = { liveCapUsd: 100, liveAuthorized: true };
const ALL = { track: TRACK_OK, account: ACCT, settings: SET, adapter: { ready: true, detail: 'testnet round trip verified' } };

test('defaults are locked, and nothing in settings alone can unlock', () => {
  const d = defaultSettings();
  assert.equal(d.liveCapUsd, 0); assert.equal(d.liveAuthorized, false);
  const r0 = readiness({ settings: d });
  assert.equal(r0.available, false); assert.equal(r0.blockers.length, 6);
  const r1 = readiness({ track: TRACK_OK, account: ACCT, settings: SET, adapter: null });
  assert.equal(r1.available, false);
  assert.deepEqual(r1.checks.filter((c) => !c.ok).map((c) => c.id), ['adapter']);
  assert.match(r1.blockers[0], /adapter has not been validated on testnet/);
});

test('each missing piece is its own blocker with a reason', () => {
  const miss = (over) => readiness({ ...ALL, ...over }).checks.filter((c) => !c.ok).map((c) => c.id);
  assert.deepEqual(miss({}), []);
  assert.equal(readiness(ALL).available, true);
  assert.deepEqual(miss({ track: TRACK_NO }), ['track']);
  assert.match(readiness({ ...ALL, track: TRACK_NO }).blockers[0], /closest: Lead desk \(A09\), 3 of 5/);
  assert.deepEqual(miss({ account: null }), ['account', 'funds']);
  assert.deepEqual(miss({ account: { ...ACCT, error: 'HTTP 502' } }), ['account', 'funds']);
  assert.deepEqual(miss({ account: { ...ACCT, perps: { accountValue: 40 } } }), ['funds']);
  assert.deepEqual(miss({ settings: { ...SET, liveCapUsd: 0 } }), ['cap', 'funds']);
  assert.deepEqual(miss({ settings: { ...SET, liveCapUsd: CAP_MAX_USD + 1 } }), ['cap', 'funds']);
  assert.deepEqual(miss({ settings: { ...SET, liveAuthorized: 'yes' } }), ['authorized']);
  assert.deepEqual(miss({ adapter: { ready: 'true' } }), ['adapter']);
});

test('the cap setting is clamped and authorization must be a boolean', () => {
  const s = validateSettings(defaultSettings(), { liveCapUsd: 99999 }).settings;
  assert.equal(s.liveCapUsd, CAP_MAX_USD);
  assert.equal(validateSettings(defaultSettings(), { liveCapUsd: -5 }).settings.liveCapUsd, 0);
  const r = validateSettings(defaultSettings(), { liveAuthorized: 'true' });
  assert.equal(r.settings.liveAuthorized, false); assert.ok(r.rejected.some((x) => /liveAuthorized/.test(x)));
});

test('per-order guard: cap, one position, approval, gated strategy', () => {
  const ready = readiness(ALL);
  const ok = { strategyId: 'lead', marginUsd: 60, riskUsd: 12 };
  assert.deepEqual(guardOrder(ok, { ready, approved: true }), { ok: true, reason: '' });
  assert.match(guardOrder(ok, { ready, approved: false }).reason, /not been approved/);
  assert.match(guardOrder(ok, { ready }).reason, /not been approved/);
  assert.match(guardOrder(ok, { ready, approved: true, livePositions: 1 }).reason, /one at a time/);
  assert.match(guardOrder(ok, { ready, approved: true, liveOrders: 1 }).reason, /one at a time/);
  assert.match(guardOrder({ ...ok, marginUsd: 100.01 }, { ready, approved: true }).reason, /above the hard cap/);
  assert.match(guardOrder({ ...ok, riskUsd: 150 }, { ready, approved: true }).reason, /above the hard cap/);
  assert.match(guardOrder({ ...ok, strategyId: 'momentum' }, { ready, approved: true }).reason, /has not passed the go-live gate/);
  assert.match(guardOrder({ strategyId: 'lead' }, { ready, approved: true }).reason, /no margin or risk/);
  assert.match(guardOrder(ok, { ready: readiness({ ...ALL, adapter: null }), approved: true }).reason, /live trading is locked/);
  assert.match(guardOrder(ok, {}).reason, /locked/);
  assert.equal(LIMITS.maxPositions, 1);
});

test('the execution engine refuses a live intent even if the gate reported available', async () => {
  const d = makeDesk({ t0: Date.now() });
  d.tick();
  d.exec.liveReadiness = () => readiness(ALL);
  assert.equal(d.exec.liveStatus().available, true);
  const r = await d.exec.submit(intentFor(d, 'BTC', 'long', { env: 'live' }), { manual: true });
  assert.equal(r.ok, false); assert.match(r.reason, /locked/);
  assert.equal(Object.keys(d.books.lead.s.positions).length, 0);
});

test('the gate module cannot trade: no network, key or signing code', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'engine', 'livegate.js'), 'utf8').replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/require\(|fetch\(|https?:|privateKey|\.sign\(/.test(src));
});

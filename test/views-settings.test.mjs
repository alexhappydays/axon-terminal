// SETTINGS view helpers (renderer/views/settings.js) against the real risk engine and control plane:
// field bounds match RISK_BOUNDS, the kill switch shows its real state machine, clamped saves are reported.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { RISK_FIELDS, readField, clampedDiff, feedRows, riskModel } from '../renderer/views/settings.js';

const require = createRequire(import.meta.url);
const { RiskEngine, RISK_BOUNDS, RISK_DEFAULTS, clampRiskSettings } = require('../engine/risk.js');
const { Control } = require('../engine/control.js');
const { Store } = require('../engine/store.js');

test('every numeric risk field matches the engine bounds and exists in RISK_DEFAULTS', () => {
  for (const f of RISK_FIELDS.filter((x) => x.type === 'number' && x.key in RISK_BOUNDS)) {
    assert.deepEqual([f.min, f.max], RISK_BOUNDS[f.key], f.key);
    assert.ok(f.key in RISK_DEFAULTS, f.key);
  }
  assert.ok(!RISK_FIELDS.some((f) => f.key === 'concentrationPct'), 'no control for a setting the engine does not implement');
});

test('form validation rejects out-of-range input; the engine clamp is reported as a diff', () => {
  const lev = RISK_FIELDS.find((f) => f.key === 'maxLeverage');
  assert.equal(readField(lev, '50').ok, false);
  assert.deepEqual(readField(lev, '7'), { ok: true, value: 7 });
  assert.equal(readField(lev, '').ok, false);
  const { settings } = clampRiskSettings(RISK_DEFAULTS, { killPct: 80, riskPct: 1 });
  assert.deepEqual(clampedDiff({ killPct: 80, riskPct: 1 }, settings), [{ key: 'killPct', sent: 80, applied: 40 }]);
});

test('kill switch: armed -> tripped -> acknowledged/re-armed through the real control plane', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-f2-settings-'));
  try {
    const control = new Control({ store: new Store(dir, null) });
    const t = Date.now();
    const risk = new RiskEngine({ control, requireHeartbeat: false, getSettings: () => ({ killPct: 15, dailyLossPct: 5 }),
      getMarket: () => ({ mids: { BTC: { p: 52000, t } }, ctx: { BTC: { t } }, feeds: [] }) });
    control.updateEquity('lead', 10000, { dailyLossPct: 5, killPct: 15, killBook: true });
    let m = riskModel(risk.view(), { equity: 10000 });
    assert.equal(m.state, 'armed'); assert.equal(m.hwm, 10000); assert.equal(m.drawdownPct, 0); assert.equal(m.tripAt, 8500); assert.equal(m.circuitOk, true);
    risk.kill('unit test', 'user');
    m = riskModel(risk.view(), { equity: 10000 });
    assert.equal(m.state, 'tripped'); assert.equal(m.reason, 'unit test'); assert.equal(m.history[0].to, 'tripped');
    const r = risk.reset('user', { lead: 9800 });
    assert.equal(r.ok, true);
    m = riskModel(risk.view(), { equity: 9800 });
    assert.equal(m.state, 'armed'); assert.equal(m.hwm, 9800, 're-arming re-bases the high-water mark');
    assert.deepEqual(m.history.slice(0, 2).map((x) => x.to), ['armed', 'acknowledged']);
    assert.equal(riskModel(null), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('feed rows sort failures first and compute ages from receive time', () => {
  const now = 1_000_000;
  const rows = feedRows([{ id: 'a', name: 'A', state: 'live', lastMsgAt: now - 500 }, { id: 'b', name: 'B', state: 'down', lastMsgAt: null }, { id: 'c', name: 'C', state: 'stale', lastMsgAt: now - 60000 }], now);
  assert.deepEqual(rows.map((r) => r.id), ['b', 'c', 'a']);
  assert.equal(rows[2].age, 500); assert.equal(rows[0].age, null);
});

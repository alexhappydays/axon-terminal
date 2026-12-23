// Renderer side of the trading verification fixes:
//   REL-2   a kill-switch trip (or any control change) the engine could not save is shown as NOT SAVED
//   TRD-V6  a sandbox book halted by drawdown reads HALTED in the track record and offers a re-base
// The inputs are real engine output: engine/control.js and engine/store.js on a temp folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { killReport } from '../renderer/ui/keys.js';
import { saveProblem } from '../renderer/ui/topbar.js';
import { bookStatusCell, trackRows } from '../renderer/views/portfolio.js';

const require = createRequire(import.meta.url);
const { Store } = require('../engine/store.js');
const { Control } = require('../engine/control.js');
const { Audit } = require('../engine/audit.js');
const { createHandlers } = require('../engine/ipc.js');

function desk(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-trdui-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir, null, { backupEveryMs: 0 });
  const control = new Control({ store, audit: new Audit(dir) });
  const E = { store, control, risk: { kill: (r, by) => control.kill(r, by), reset: () => control.rearm('user', {}), acknowledge: (by) => control.acknowledge(by) },
    exec: { om: { working: () => [] } }, push: () => {}, riskView: () => ({}), portfolio: () => ({}), log: () => {} };
  return { store, control, H: createHandlers(E) };
}
function block(store, t) {
  const orig = store.writeNow.bind(store);
  store.writeNow = (n, d) => { if (n === 'control') { store.fail(n, new Error('EPERM: operation not permitted (simulated)')); return false; } return orig(n, d); };
  const err = console.error; console.error = () => {};
  t.after(() => { console.error = err; });
}

test('REL-2: the kill report says NOT SAVED with the engine\'s reason when the trip did not reach disk', (t) => {
  const d = desk(t);
  const saved = killReport(d.H['risk:kill']({ reason: 'manual: test' }));
  assert.deepEqual({ ok: saved.ok, saved: saved.saved, level: saved.level }, { ok: true, saved: true, level: 'warn' });
  assert.match(saved.text, /^Kill switch engaged · 0 working orders cancelled · state TRIPPED$/);

  const d2 = desk(t);
  block(d2.store, t);
  const rep = killReport(d2.H['risk:kill']({ reason: 'manual: test' }));
  assert.equal(rep.ok, true);
  assert.equal(rep.saved, false);
  assert.equal(rep.level, 'error');
  assert.ok(rep.ms >= 30000, 'stays on screen');
  assert.match(rep.text, /NOT SAVED/);
  assert.match(rep.text, /could not be saved to disk \(EPERM/);
  assert.ok(rep.text.length <= 300, `fits a toast (${rep.text.length})`);
  // A refusal is still a refusal.
  assert.equal(killReport({ ok: false, reason: 'engine stopped' }).text, 'Kill switch NOT engaged: engine stopped');
});

test('REL-2: the top bar reports unsaved files from the risk view for as long as they are unsaved', (t) => {
  const d = desk(t);
  const view = () => ({ control: d.control.snapshot(), store: d.store.health() });
  assert.equal(saveProblem(view()), null);
  assert.equal(saveProblem(null), null);
  assert.equal(saveProblem({}), null);
  block(d.store, t);
  d.control.kill('x', 'user');
  const p = saveProblem(view());
  assert.deepEqual(p.names, ['control']);
  assert.equal(p.killUnsaved, true);
  assert.match(p.text, /^NOT SAVED: AXIOM could not write control\.json to disk \(EPERM/);
  assert.match(p.text, /kill switch and pause state are lost if the app closes/);
  // Another file failing changes the key (so the notice is shown again), and is named.
  const two = saveProblem({ control: { persisted: true }, store: { unsaved: [{ name: 'settings', t: 1, error: 'ENOSPC' }, { name: 'alerts', t: 2, error: 'ENOSPC' }] } });
  assert.deepEqual(two.names, ['alerts', 'settings']);
  assert.equal(two.killUnsaved, false);
  assert.notEqual(two.key, p.key);
  assert.match(two.text, /alerts\.json, settings\.json/);
});

test('TRD-V6: track record rows carry the book status; a drawdown halt reads HALTED and offers a re-base', () => {
  const res = { rows: [
    { id: 'lead', label: 'Lead desk', netPnl: 5, status: { state: 'trading', enabled: true, reason: '', canRebase: false } },
    { id: 'momentum', label: 'Momentum', netPnl: -1600, status: { state: 'halted-drawdown', enabled: true, reason: 'drawdown 16.00% from the high-water mark 10000.00 reached the 15% limit', canRebase: true } },
    { id: 'news', label: 'News', netPnl: 1, status: { state: 'retired', enabled: false, reason: 'failed its review' } },
    { id: 'old', label: 'Old reply', netPnl: 0 },
  ] };
  const rows = trackRows(res);
  const by = Object.fromEntries(rows.map((r) => [r.id, bookStatusCell(r.status)]));
  assert.deepEqual({ text: by.lead.text, cls: by.lead.cls, halted: by.lead.halted, canRebase: by.lead.canRebase }, { text: 'TRADING', cls: 'up', halted: false, canRebase: false });
  assert.equal(by.momentum.text, 'HALTED · DRAWDOWN');
  assert.equal(by.momentum.cls, 'dn');
  assert.equal(by.momentum.halted, true);
  assert.equal(by.momentum.canRebase, true);
  assert.match(by.momentum.title, /Opens no new positions/);
  assert.match(by.momentum.title, /drawdown 16\.00%/);
  assert.equal(by.news.text, 'RETIRED');
  assert.equal(by.news.canRebase, false);
  // No status from the engine is shown as unknown, never as trading.
  assert.equal(by.old.text, '—');
  assert.equal(by.old.canRebase, false);
  // The engine decides whether a re-base is possible (kill switch armed); the cell never invents it.
  assert.equal(bookStatusCell({ state: 'halted-drawdown', canRebase: false }).canRebase, false);
  assert.equal(bookStatusCell({ state: 'trading', canRebase: true }).canRebase, false);
  assert.equal(bookStatusCell({ state: 'halted-daily', reason: 'daily loss' }).text, 'HALTED · DAILY LOSS');
});

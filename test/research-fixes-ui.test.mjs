// Renderer side of the research verification fixes:
//   RV-2  a retired sandbox book says why it is retired and that it is re-tested and can come back
//   RV-3  the lead desk reads RULES RETIRED when the user retired its rules and no Claude key is set
//   RV-8  the Evolution tab says, before a manual run, what the run does to the one-shot holdout
// The inputs are real engine output: the scheduler's status() on a temp folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { evolutionRunNote } from '../renderer/views/research.js';
import { bookStatusCell } from '../renderer/views/portfolio.js';

const require = createRequire(import.meta.url);
const { ResearchScheduler } = require('../engine/research.js');

test('RV-8: the Evolution tab states what a manual run does to the holdout, from the scheduler ledger', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-rvui-'));
  const now = Date.UTC(2026, 11, 5, 16);
  const s = new ResearchScheduler({ dir, autoSchedule: false, now: () => now, runner: { state: 'idle', run: async () => ({}), stop() {} } });
  // Unused holdout: the run will use the only unseen window.
  const fresh = evolutionRunNote(s.status());
  assert.match(fresh.text, /only unseen holdout window/);
  assert.match(fresh.text, /about 14 days/);
  // After a final test: search-only until the next window, with the scheduler's own dates.
  s.state.ledger.evolution.consumedTo = Date.UTC(2026, 11, 4, 9);
  const used = evolutionRunNote(s.status());
  assert.match(used.text, /No unseen holdout until 2026-12-19/);
  assert.match(used.text, /last final test used the data to 2026-12-04/);
  assert.match(used.text, /search-only: nothing can be promoted/);
  assert.match(used.text, /multiple-testing count/);
  // Nothing is invented when the scheduler did not report the ledger.
  assert.equal(evolutionRunNote(null), null);
  assert.equal(evolutionRunNote({}), null);
  assert.equal(evolutionRunNote({ evolutionHoldout: {} }), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('RV-2 / RV-3: a retired book explains itself; the lead desk shows when its rules are retired', () => {
  const r = bookStatusCell({ state: 'retired', enabled: false, reason: 'Mean reversion lost 7.06% (mean of 4 phases, 0 profitable) over 30 days since 2026-11-04 (daily-return t -2.31)' });
  assert.equal(r.text, 'RETIRED');
  assert.match(r.title, /re-tested at every walk-forward run and reinstated when it holds again/);
  assert.match(r.title, /Mean reversion lost 7\.06%.*daily-return t -2\.31/);
  const l = bookStatusCell({ state: 'rules-retired', enabled: true, reason: 'Stop using Composite rules (lead desk) on the lead desk: lost 4.26%' });
  assert.equal(l.text, 'RULES RETIRED');
  assert.equal(l.halted, false);
  assert.equal(l.canRebase, false);
  assert.match(l.title, /opens no new positions/);
  assert.match(l.title, /files a proposal when they hold again/);
  assert.match(l.title, /lost 4\.26%/);
});

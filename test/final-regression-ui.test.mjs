// Final-regression fixes found by looking at the real app at 1920x1080 and 1366x768.
//   FR-1  Research > Research queue > Schedule: the "Waiting for" reason (added with RV-8) was a
//         no-wrap cell in a narrow panel, so the table ran past the panel and the reason was cut
//         off ("needs 7 days of recorde"); the evolution reason is about 170 characters long.
//         The cell now wraps.
// The inputs are real engine output: the scheduler's status() on a temp folder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { scheduleWaitCell } from '../renderer/views/research.js';

const require = createRequire(import.meta.url);
const { ResearchScheduler } = require('../engine/research.js');
const here = path.dirname(fileURLToPath(import.meta.url));

test('FR-1: the schedule\'s waiting reason is shown whole in a wrapping cell', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-fr1-'));
  try {
    const now = Date.UTC(2026, 11, 5, 16);
    const s = new ResearchScheduler({ dir, autoSchedule: false, now: () => now, runner: { state: 'idle', run: async () => ({}), stop() {} } });
    s.state.ledger.evolution.consumedTo = Date.UTC(2026, 11, 4, 9);       // a used-up holdout: the long RV-8 reason
    const next = s.status().next;
    const evo = next.find((n) => n.kind === 'evolution');
    const replay = next.find((n) => n.kind === 'recorded-replay');
    assert.ok(evo && typeof evo.waiting === 'string' && evo.waiting.length > 100, 'the scheduler reports a long evolution reason');

    const a = scheduleWaitCell(evo, null);
    assert.equal(a.text, evo.waiting, 'the reason is not shortened');
    assert.match(a.text, /no unseen holdout until 2026-12-19/);
    assert.ok(a.cls.split(' ').includes('wrap'), 'the cell wraps');
    const b = scheduleWaitCell(replay, null);
    assert.match(b.text, /needs 7 days of recorder data/);
    assert.ok(b.cls.split(' ').includes('wrap'));

    // A deferred job's own reason wins; a row with nothing to wait for is empty, never "undefined".
    assert.equal(scheduleWaitCell(evo, { status: 'queued', deferred: 'on battery: heavy research is paused' }).text, 'on battery: heavy research is paused');
    assert.equal(scheduleWaitCell({ kind: 'news-study', waiting: null }, null).text, '');
    assert.equal(scheduleWaitCell({ kind: 'news-study' }, { status: 'running' }).text, '');
    assert.equal(scheduleWaitCell(null, null).text, '');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('FR-1: the wrap class really wraps (table cells are no-wrap by default)', () => {
  const css = fs.readFileSync(path.join(here, '..', 'renderer', 'views', 'views.css'), 'utf8');
  const base = /\.vt td\s*\{([^}]*)\}/.exec(css);
  const wrap = /\.vt td\.wrap\s*\{([^}]*)\}/.exec(css);
  assert.ok(base && /white-space:\s*nowrap/.test(base[1]), 'plain cells are no-wrap, which is why the reason was cut off');
  assert.ok(wrap && /white-space:\s*normal/.test(wrap[1]), '.vt td.wrap lets the text wrap');
  assert.ok(css.indexOf(wrap[0]) > css.indexOf(base[0]), 'the wrap rule comes after the base rule, so it wins');
  // The view uses the helper for the schedule cell (not a hand-written no-wrap cell).
  const src = fs.readFileSync(path.join(here, '..', 'renderer', 'views', 'research.js'), 'utf8');
  assert.match(src, /scheduleWaitCell\(n, q\)/);
  assert.doesNotMatch(src, /n\.waiting \|\| '', 'l mut'/);
});

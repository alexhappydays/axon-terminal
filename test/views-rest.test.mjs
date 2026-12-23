// REST view: event detection from real desk snapshots and the status line (no invented values).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { memeEvents, statusLine, rng } from '../renderer/views/rest.js';

const book = (positions = [], closed = [], todaySol = 0) => ({ positions, closed, todaySol });
const snap = (o = {}) => ({ cfg: { env: 'paper', paused: false }, running: true, killed: false, health: { a: { status: 'READY' }, b: { status: 'DEGRADED' } }, proposals: [], paper: book(), live: book(), ...o });

test('no cards on the first snapshot; cards only for what actually changed', () => {
  assert.deepEqual(memeEvents(null, snap()), []);
  assert.deepEqual(memeEvents(snap(), snap()), []);
  const a = snap(), b = snap({ paper: book([{ id: 'p1', symbol: 'WIF2', status: 'OPEN', costSol: 0.1, strategy: 's v2' }, { id: 'p2', symbol: 'PEND', status: 'PENDING' }], [{ id: 'c1', symbol: 'BONK', pnlSol: -0.01, exitReason: 'STOP_LOSS -15%' }]) });
  const ev = memeEvents(a, b);
  assert.deepEqual(ev.map((e) => e.title), ['Paper entry · WIF2', 'Paper exit · BONK']);
  assert.equal(ev[1].tone, 'dn'); assert.match(ev[1].body, /−0.0100 SOL · STOP_LOSS/);
  assert.deepEqual(memeEvents(b, b), [], 'the same snapshot twice produces nothing');
});

test('live approvals and the kill switch are sticky and actionable', () => {
  const ev = memeEvents(snap(), snap({ proposals: [{ id: 'x', symbol: 'MOO', sizeSol: 0.05 }], killed: true, live: book([{ id: 'l1', symbol: 'MOO', status: 'OPEN', costSol: 0.05, strategy: 's' }]) }));
  const t = Object.fromEntries(ev.map((e) => [e.title, e]));
  assert.equal(t['Live approval needed · MOO'].go, 'meme'); assert.equal(t['Live approval needed · MOO'].sticky, true);
  assert.equal(t['Kill switch tripped'].sticky, true);
  assert.ok(t['LIVE entry · MOO']);
});

test('status line reflects real state and says when data is missing', () => {
  assert.equal(statusLine(null), 'memecoin desk · waiting for engine');
  assert.equal(statusLine(snap({ paper: book([{}], [], 0.0123) })), 'memecoin desk · PAPER · running · feeds 1/2 · 1 open · today +0.012 SOL');
  assert.match(statusLine(snap({ running: false })), /stopped/);
  assert.match(statusLine(snap({ cfg: { env: 'paper', paused: true } })), /paused/);
  assert.match(statusLine(snap({ killed: true })), /KILL SWITCH$/);
});

test('scene layout is deterministic; REST is registered with a container, command and F9', () => {
  const a = rng('rest'), b = rng('rest');
  assert.equal(a(), b());
  const app = fs.readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8');
  assert.match(app, /\['rest', '\.\/views\/rest\.js', 'REST', ''\]/);
  assert.match(fs.readFileSync(new URL('../renderer/index.html', import.meta.url), 'utf8'), /id="view-rest"/);
  assert.match(fs.readFileSync(new URL('../renderer/ui/keys.js', import.meta.url), 'utf8'), /code: 'REST'/);
  const src = fs.readFileSync(new URL('../renderer/views/rest.js', import.meta.url), 'utf8');
  assert.ok(src.indexOf("window.addEventListener('keydown'") > src.indexOf('function leave()'), 'F9 listener is registered at module load, not inside mount()');
});

test('a live buy that goes PENDING -> OPEN still produces an entry card', () => {
  const a = snap({ live: book([{ id: 'l1', symbol: 'MOO', status: 'PENDING' }]) });
  const b = snap({ live: book([{ id: 'l1', symbol: 'MOO', status: 'OPEN', costSol: 0.05, strategy: 's' }]) });
  assert.deepEqual(memeEvents(a, b).map((e) => e.title), ['LIVE entry · MOO']);
});

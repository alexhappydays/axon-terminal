// Renderer side of the "agents" audit fixes: the NeuralCore draws nothing for agents that have done
// nothing and stands still when idle (UI-10), a long manual run is reported as started, never as an
// IPC error or as completed (UI-5), and the Command Center's LLM figures say what they cover (AG-05).
import test from 'node:test';
import assert from 'node:assert/strict';
import { NeuralCore, sourceStrings } from '../renderer/viz.js';
import { controlToast, manualRunToast, llmCostText, llmSessionText, agentEvents } from '../renderer/views/agents.js';

// ------------------------------------------------------------------ a canvas that records what is drawn
function fakeCanvas(w = 900, h = 420) {
  const lines = [];
  const grad = { addColorStop() {} };
  const ctx = new Proxy({}, {
    get(_, k) {
      if (k === 'createLinearGradient' || k === 'createRadialGradient') return () => grad;
      if (k === 'lineTo' || k === 'moveTo') return (x, y) => lines.push(Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000);
      return () => {};
    },
    set() { return true; },
  });
  return { clientWidth: w, clientHeight: h, width: 0, height: 0, isConnected: true, style: {}, addEventListener() {}, getContext: () => ctx, getBoundingClientRect: () => ({ left: 0, top: 0, width: w, height: h }), lines };
}
// requestAnimationFrame under test control: frames run only when the test steps them.
function fakeFrames() {
  const q = [];
  let now = 1000;
  globalThis.requestAnimationFrame = (cb) => { q.push(cb); return q.length; };
  globalThis.cancelAnimationFrame = () => {};
  globalThis.document = { hidden: false };
  globalThis.window = { devicePixelRatio: 1 };
  return {
    pending: () => q.length,
    // Runs queued frames 40 ms apart; returns how many ran before the loop stopped asking for more.
    run(max = 1) { let n = 0; while (q.length && n < max) { const cb = q.shift(); now += 40; cb(now); n++; } return n; },
  };
}

test('UI-10: an agent with zero runs draws no strings; density follows completed runs only', () => {
  assert.equal(sourceStrings({ weight: 0, status: 'idle' }), 0);
  assert.equal(sourceStrings({ weight: 0, status: 'paused' }), 0);
  assert.equal(sourceStrings({ status: 'idle' }), 0, 'no default density when nothing is known');
  assert.ok(sourceStrings({ weight: 0, status: 'running' }) > 0, 'a first run that is really in progress has strings to pulse on');
  assert.ok(sourceStrings({ weight: 0.1 }) < sourceStrings({ weight: 0.5 }) && sourceStrings({ weight: 0.5 }) < sourceStrings({ weight: 1 }));
  const F = fakeFrames();
  const cv = fakeCanvas();
  const core = new NeuralCore(cv);
  core.setSources([{ id: 'market', label: 'A01', status: 'idle', weight: 1 }, { id: 'news', label: 'A02', status: 'idle', weight: 0 }, { id: 'quant', label: 'A03', status: 'disabled', weight: 0 }]);
  F.run(1);
  assert.equal(core.groups.market.strings.length, sourceStrings({ weight: 1 }));
  assert.equal(core.groups.news.strings.length, 0);
  assert.equal(core.groups.quant.strings.length, 0);
  assert.equal(core.strings.length, core.groups.market.strings.length, 'every string belongs to an agent that completed runs');
  assert.equal(core.pulse('news', 'brain', 6), false, 'nothing to animate for an agent that has not run');
  core.destroy();
});

test('UI-10: the core stands still when idle (no sway, frame loop stopped) and moves only for a real event', () => {
  const F = fakeFrames();
  const cv = fakeCanvas();
  const core = new NeuralCore(cv);
  core.setSources([{ id: 'market', label: 'A01', status: 'idle', lastOk: true, weight: 1 }]);
  core.setTargets([{ id: 'BTC', label: 'BTC', score: 0.6, pos: null }]);
  assert.equal(F.run(50), 1, 'one frame draws the picture, then the loop stops: no idle frames');
  assert.equal(F.pending(), 0);
  assert.equal(core.running, false);
  const still = cv.lines.slice();
  assert.ok(still.length > 0);
  // A data refresh redraws once, and every string is exactly where it was: no time-based motion.
  cv.lines.length = 0;
  core.setSources([{ id: 'market', label: 'A01', status: 'idle', lastOk: true, weight: 1 }]);
  assert.equal(F.run(50), 1);
  assert.deepEqual(cv.lines, still);
  // A real event (a completed run) animates, then everything comes to rest again.
  assert.equal(core.pulse('market', 'brain', 6), true);
  cv.lines.length = 0;
  const frames = F.run(2000);
  assert.ok(frames > 10 && frames < 2000, `animated for ${frames} frames, then stopped`);
  assert.equal(F.pending(), 0);
  assert.deepEqual([core.pulses.length, core.energy, core.running], [0, 0, false]);
  assert.deepEqual(cv.lines.slice(-still.length), still, 'the last frame is the resting picture again');
  // The orchestrator really running keeps it alive; going idle stops it.
  core.state = 'thinking';
  assert.equal(F.run(30), 30);
  assert.ok(F.pending() > 0);
  core.state = 'idle';
  assert.ok(F.run(2000) < 2000);
  assert.equal(core.running, false);
  // Activity while the view is off screen is not queued and replayed later.
  core.visible = false;
  assert.equal(core.pulse('market', 'brain', 6), false);
  assert.equal(core.pulses.length, 0);
  core.destroy();
});

test('UI-5: a manual run that is still going is reported as started; its real result is announced when the registry reports it', () => {
  const a = { id: 'A04', key: 'technical' };
  const started = controlToast(a, 'runNow', { ok: true, started: true, running: true, key: 'technical' });
  assert.equal(started.level, 'info');
  assert.match(started.text, /^A04 run started; still in progress/);
  assert.doesNotMatch(started.text, /completed|timed out|failed/);
  assert.match(controlToast(a, 'runNow', { ok: true, value: 'done', ms: 12 }).text, /^A04 run completed$/);
  assert.match(controlToast(a, 'runNow', { ok: false, skipped: true, reason: 'busy with cycle' }).text, /not run \(busy with cycle\)/);
  assert.equal(controlToast(a, 'runNow', { ok: false, error: 'feed stale' }).level, 'error');
  assert.match(controlToast(a, 'pause', { key: 'technical' }).text, /^A04 pause applied$/);
  // Completion: derived from the registry's own lastTask, through the same events that drive the core.
  const before = [{ key: 'technical', id: 'A04', status: 'running', lastTask: null, signals: [] }];
  const okAfter = [{ key: 'technical', id: 'A04', status: 'paused', lastTask: { t: 5, ok: true, ms: 61000, name: 'cycle', summary: 'scan finished' }, signals: [] }];
  const badAfter = [{ key: 'technical', id: 'A04', status: 'error', lastTask: { t: 6, ok: false, ms: 300000, name: 'cycle', summary: 'cycle timed out after 300 s' }, signals: [] }];
  const done = agentEvents(before, okAfter).find((e) => e.type === 'done');
  assert.deepEqual(manualRunToast(okAfter[0], done), { text: 'A04 run completed in 1.0m', level: 'info', ms: 3000 });
  const fail = agentEvents(before, badAfter).find((e) => e.type === 'fail');
  const m = manualRunToast(badAfter[0], fail);
  assert.equal(m.level, 'error');
  assert.equal(m.text, 'A04 run failed: cycle timed out after 300 s');
});

test('AG-05: Command Center LLM figures are labelled "this session" and show failed, billed calls', () => {
  assert.equal(llmCostText({ calls: 1, usd: 0.014 }), '$0.01 / 1 calls');
  assert.equal(llmCostText({ calls: 3, usd: 0.504, failed: 2, failedUsd: 0.336 }), '$0.50 / 3 calls (2 failed)');
  assert.equal(llmCostText(undefined), '$0.00 / 0 calls');
  const list = [{ cost: { calls: 3, usd: 0.504, failed: 2, failedUsd: 0.336 } }, { cost: { calls: 1, usd: 0.168, failed: 1, failedUsd: 0.168 } }, { cost: { calls: 0, usd: 0 } }, {}];
  assert.equal(llmSessionText(list), 'LLM this session $0.67 across 4 calls (3 failed, $0.50 billed)');
  assert.equal(llmSessionText([{ cost: { calls: 2, usd: 0.2 } }]), 'LLM this session $0.20 across 2 calls');
});

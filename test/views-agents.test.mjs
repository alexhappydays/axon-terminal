// AI COMMAND CENTER helpers (renderer/views/agents.js) against the real AgentRegistry: the NeuralCore
// pulses only for activity the registry actually recorded, and controls are validated before sending.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { agentEvents, parseFreqMinutes, parseList, oosPairs, researchState, errorCount, taskName } from '../renderer/views/agents.js';

const require = createRequire(import.meta.url);
const { AgentRegistry } = require('../engine/agents/registry.js');

function registry() {
  const r = new AgentRegistry({ throttleMs: 0 });
  r.define({ id: 'A01', key: 'market', name: 'Market Intelligence', freqMs: 60e3, minFreqMs: 15e3,
    run: async (ctx) => { ctx.emitSignal({ asset: 'BTC', dir: 'long', confidence: 0.6, horizon: '4h', summary: 'test signal', evidence: ['unit test'] }); return 'scanned 1 coin'; } });
  r.define({ id: 'A06', key: 'risk', name: 'Risk Intelligence', freqMs: 3e3, minFreqMs: 1e3, run: async () => { throw new Error('feed stale'); } });
  r.define({ id: 'A09', key: 'orchestrator', name: 'Orchestrator', freqMs: 900e3 });
  return r;
}

test('no activity is derived from the first snapshot or from an unchanged list', () => {
  const r = registry();
  const a = r.list();
  assert.deepEqual(agentEvents(null, a), []);
  assert.deepEqual(agentEvents(a, r.list()), []);
});

test('a real completed run, a real failure and a real signal each produce exactly one event', async () => {
  const r = registry();
  const before = r.list();
  await r.runNow('market');
  await r.runNow('risk');
  const after = r.list();
  const ev = agentEvents(before, after);
  assert.deepEqual(ev.filter((e) => e.key === 'market').map((e) => e.type).sort(), ['done', 'signal']);
  assert.deepEqual(ev.filter((e) => e.key === 'risk').map((e) => e.type), ['fail']);
  assert.equal(ev.find((e) => e.type === 'signal').asset, 'BTC');
  assert.deepEqual(agentEvents(after, r.list()), [], 'replaying the same state adds nothing');
  const risk = after.find((a) => a.key === 'risk');
  assert.equal(errorCount(risk), 1);
  assert.equal(risk.lastTask.ok, false);
  const orch = await r.runNow('orchestrator');
  assert.equal(orch.skipped, true, 'an agent without a runnable cycle reports it instead of pretending to run');
  assert.equal(taskName({ name: 'cycle' }), 'cycle');
});

test('frequency and permission inputs are validated against the agent limits', () => {
  assert.deepEqual(parseFreqMinutes('2', 15e3), { ok: true, ms: 120000 });
  assert.equal(parseFreqMinutes('0.1', 15e3).ok, false);
  assert.match(parseFreqMinutes('0.1', 15e3).error, /minimum/);
  assert.equal(parseFreqMinutes('abc').ok, false);
  assert.equal(parseFreqMinutes(String(8 * 1440)).ok, false);
  assert.equal(parseList(''), 'all');
  assert.equal(parseList('ALL'), 'all');
  assert.deepEqual(parseList('BTC, ETH  kPEPE,BTC'), ['BTC', 'ETH', 'kPEPE']);
  const r = registry();
  r.setPermissions('market', { assets: parseList('BTC, ETH'), strategies: parseList('all') });
  assert.deepEqual(r.get('market').permissions, { assets: ['BTC', 'ETH'], strategies: 'all' });
});

test('proposal out-of-sample blocks flatten to readable pairs; research state accepts both shapes', () => {
  const oos = { from: 1796000000000, sims: { returnPct: -3.2, spread: { sd: 1.1 }, trades: 41 }, accuracy: 0.5123, baseRate: 0.5088, ic: { mean: 0.01, t: 1.4 }, nullP: 0.21 };
  const pairs = Object.fromEntries(oosPairs(oos));
  const day = new Date(oos.from).toISOString().slice(0, 10);
  assert.equal(pairs.from, day);
  assert.equal(pairs['sims.returnPct'], '-3.200');
  assert.equal(pairs['sims.trades'], '41.0');
  assert.equal(pairs['ic.t'], '1.400');
  assert.ok(!('sims.spread.sd' in pairs), 'only two levels deep');
  assert.deepEqual(oosPairs(null), []);
  assert.deepEqual(researchState([{ id: 1 }]).jobs, [{ id: 1 }]);
  const s = researchState({ queue: [{ id: 2 }], status: { paused: true, next: [] } });
  assert.equal(s.jobs.length, 1); assert.equal(s.status.paused, true);
  assert.equal(researchState(null), null);
});

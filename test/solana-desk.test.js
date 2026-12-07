// Solana memecoin desk end to end on fixture data: paper pipeline, safety rejections, rug handling,
// kill switch, person-only controls, the live gate and the full live approval path, reconciliation.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MemeDesk } = require('../engine/solana/desk');
const { SolMock, token, newSecret, trackOrders, memStore } = require('./harness/solana-mock');

function rig({ tokens = [token()], secrets = {}, killed = false, cfg = {}, dataDir = null } = {}) {
  const store = memStore();
  store.save('meme', { strategy: { confirmGapMs: 0 }, ...cfg });
  const mock = trackOrders(new SolMock(tokens));
  const R = { killed, events: [], audits: [], mock, store };
  R.desk = new MemeDesk({
    store, dataDir, getSecret: (n) => ({ solRpc: 'https://rpc.test', ...secrets })[n] || null, killed: () => R.killed,
    emit: (type, d) => R.events.push([type, d]), audit: (what, d) => R.audits.push([what, d]), log: () => {}, request: mock.request,
  });
  return R;
}
const cycle = async (d) => { await d.probe(); await d.discover(); await d.refresh(); await new Promise((r) => setTimeout(r, 3)); await d.refresh(); };

test('paper: discover -> survivor-momentum -> safety -> risk -> fill -> take profit, every step journaled', async () => {
  const R = rig();
  await cycle(R.desk);
  const b = R.desk.books.paper;
  assert.equal(b.open().length, 1, JSON.stringify(R.desk.status().candidates.map((c) => [c.stage, c.reasons])));
  const p = b.open()[0];
  assert.equal(p.symbol, 'GOOD'); assert.ok(p.cost > 100_000_000n, 'fees and rent are charged'); assert.match(p.rationale, /buy\/sell/);
  assert.ok(R.audits.some(([w, d]) => w === 'meme-decision' && d.stage === 'RISK' && d.approved));
  assert.ok(R.desk.status().quarantined > 0, 'malformed pair records are counted, not used');
  R.mock.tokens.get(p.mint).solPerToken *= 1.5;
  await R.desk.managePositions();
  assert.equal(b.open().length, 0);
  assert.match(b.closed[0].exitReason, /TAKE_PROFIT/); assert.ok(b.closed[0].exit > b.closed[0].cost);
  assert.ok(R.audits.some(([w]) => w === 'meme-close'));
  R.mock.tokens.get(p.mint).solPerToken /= 1.5;
  await cycle(R.desk);
  assert.equal(b.open().length, 0, 'cooldown blocks re-entry into the same token');
});

test('paper: young pairs, non-survivors and unsafe tokens never enter; unsafe is not re-checked every tick', async () => {
  const R = rig({ tokens: [
    token({ mint: 'Young111111111111111111111111111111111111', symbol: 'YNG', ageMin: 15 }),
    token({ mint: 'Dumped11111111111111111111111111111111111', symbol: 'DMP', h6Chg: -60 }),
    token({ mint: 'Freeze11111111111111111111111111111111111', symbol: 'FRZ', freezeAuthority: 'F' }),
    token({ mint: 'Taxed111111111111111111111111111111111111', symbol: 'TAX', taxPct: 25 }),
  ] });
  for (let i = 0; i < 3; i++) await cycle(R.desk);
  assert.equal(R.desk.books.paper.open().length, 0);
  const st = Object.fromEntries(R.desk.status().candidates.map((c) => [c.symbol, c]));
  assert.match(st.YNG.reasons.join(), /dump window/);
  assert.match(st.DMP.reasons.join(), /not a survivor/);
  assert.equal(st.FRZ.stage, 'UNSAFE'); assert.equal(st.TAX.stage, 'UNSAFE');
  const safetyRuns = R.audits.filter(([w, d]) => w === 'meme-decision' && d.stage === 'SAFETY').length;
  assert.equal(safetyRuns, 2, 'each unsafe token is checked once, then skipped from cache');
});

test('paper: a rug (no sell route) is booked as a total loss; feed health is not degraded by one token', async () => {
  const R = rig();
  await cycle(R.desk);
  const p = R.desk.books.paper.open()[0];
  R.mock.tokens.get(p.mint).sellable = false;
  for (let i = 0; i < 3; i++) await R.desk.managePositions();
  const c = R.desk.books.paper.closed[0];
  assert.match(c.exitReason, /NO_SELL_ROUTE/); assert.equal(c.exit, 0n);
  assert.equal(R.desk.status().health.jupiter.status, 'READY');
});

test('kill switch and pause block entries; exits still run', async () => {
  const R = rig({ killed: true });
  await cycle(R.desk);
  assert.equal(R.desk.books.paper.open().length, 0);
  assert.ok(R.desk.status().candidates.some((c) => c.stage === 'RISK_BLOCKED' && c.reasons.some((r) => /kill switch/.test(r))));
  R.killed = false; await cycle(R.desk);
  assert.equal(R.desk.books.paper.open().length, 1);
  R.killed = true;
  const p = R.desk.books.paper.open()[0];
  R.mock.tokens.get(p.mint).solPerToken *= 0.7;
  await R.desk.managePositions();
  assert.equal(R.desk.books.paper.open().length, 0, 'stop-loss exits while the kill switch is tripped');
  R.killed = false; R.desk.configure({ paused: true });
  R.mock.tokens.set('Other1111111111111111111111111111111111111', token({ mint: 'Other1111111111111111111111111111111111111', symbol: 'OTH' }));
  await cycle(R.desk);
  assert.equal(R.desk.books.paper.open().length, 0);
});

test('controls are person-only and clamped; live cannot be selected while the gate is locked', () => {
  const R = rig();
  assert.equal(R.desk.configure({ running: true }, 'A09').ok, false);
  assert.equal(R.desk.configure({ liveCapSol: 5 }).ok, false);
  const r = R.desk.configure({ env: 'live' });
  assert.equal(r.ok, false); assert.match(r.reason, /live is locked/);
  R.desk.configure({ risk: { sizeSol: 99 }, exits: { stopPct: 0.1 } });
  const c = R.desk.publicCfg();
  assert.equal(c.risk.sizeSol, 0.25); assert.equal(c.exits.stopPct, 3);
  assert.equal(R.desk.status().cfg.env, 'paper');
});

test('snapshots are recorded to disk for later backtests', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meme-'));
  const R = rig({ dataDir: dir });
  await cycle(R.desk);
  const files = fs.readdirSync(path.join(dir, 'solana'));
  assert.equal(files.length, 1); assert.match(files[0], /^snap-\d{4}-\d{2}-\d{2}\.jsonl$/);
  const lines = fs.readFileSync(path.join(dir, 'solana', files[0]), 'utf8').trim().split('\n');
  assert.ok(lines.length >= 2 && JSON.parse(lines[0]).mint);
});

test('live: gate opens only with track record + wallet + cap + funds + authorization + self-test; entry needs approval; exit is automatic', async () => {
  const { secret, address } = newSecret();
  const R = rig({ secrets: { solWallet: secret }, cfg: { liveCapSol: 0.1 } });
  assert.equal(R.desk.walletState.address, address);
  assert.ok(!JSON.stringify(R.desk.status()).includes(secret), 'the secret never appears in status');
  // seed a qualifying paper track record for this strategy version
  const b = R.desk.books.paper;
  for (let i = 0; i < 110; i++) { const p = b.intent({ mint: `M${i}`, symbol: 'X', strategy: 'survivor-momentum', version: 2, lamports: 100_000_000n, entryLiq: 1, rationale: '', invalidation: '', score: 1 }); b.filled(p.id, { cost: 100_000_000n, tokens: 1n }); b.close(p.id, { exit: i % 3 === 0 ? 90_000_000n : 115_000_000n, reason: 'TEST' }); }
  b.closed.forEach((p, i) => { p.closedAt = Date.now() - (i + 1) * 3 * 3600e3; });   // outside cooldown / loss-streak windows
  let r = R.desk.readiness();
  assert.equal(r.available, false);
  assert.deepEqual(r.checks.filter((c) => !c.ok).map((c) => c.id).sort(), ['adapter', 'authorized', 'funds']);
  assert.equal((await R.desk.selfTest()).ok, true);
  R.desk.configure({ liveAuthorized: true });
  r = R.desk.readiness();
  assert.equal(r.available, true, r.blockers.join());
  assert.equal(R.desk.configure({ env: 'live' }).ok, true);

  await cycle(R.desk);
  const pr = R.desk.status().proposals;
  assert.equal(pr.length, 1, 'live entries become proposals, not trades');
  assert.equal(R.mock.executed.length, 0, 'nothing is sent before approval');
  assert.equal((await R.desk.decide(pr[0].id, true, 'A09')).ok, false, 'an agent cannot approve');
  const res = await R.desk.decide(pr[0].id, true, 'user');
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(R.mock.executed.length, 1);
  const lp = R.desk.books.live.open()[0];
  assert.ok(lp && lp.tokens > 0n && lp.entrySig);
  assert.equal(lp.cost, 100_000_000n + 105000n, 'live cost is the measured wallet balance change');
  // exit happens without approval
  R.mock.tokens.get(lp.mint).solPerToken *= 1.5;
  await R.desk.managePositions();
  assert.equal(R.desk.books.live.open().length, 0);
  assert.equal(R.mock.executed.length, 2);
  assert.match(R.desk.books.live.closed[0].exitReason, /TAKE_PROFIT/);
});

test('live: an approval that is no longer valid is refused; an unknown send outcome is reconciled from chain, never re-sent', async () => {
  const { secret } = newSecret();
  const R = rig({ secrets: { solWallet: secret }, cfg: { liveCapSol: 0.1, liveAuthorized: true } });
  const b = R.desk.books.paper;
  for (let i = 0; i < 110; i++) { const p = b.intent({ mint: `M${i}`, symbol: 'X', strategy: 'survivor-momentum', version: 2, lamports: 100_000_000n, entryLiq: 1, rationale: '', invalidation: '', score: 1 }); b.filled(p.id, { cost: 100_000_000n, tokens: 1n }); b.close(p.id, { exit: 120_000_000n, reason: 'TEST' }); }
  await R.desk.selfTest();
  assert.equal(R.desk.configure({ env: 'live' }).ok, true);
  await cycle(R.desk);
  let pr = R.desk.status().proposals[0];
  R.killed = true;
  const refused = await R.desk.decide(pr.id, true);
  assert.equal(refused.ok, false); assert.match(refused.reason, /kill switch/);
  assert.equal(R.mock.executed.length, 0);
  R.killed = false;
  R.desk.proposals.clear(); R.desk.candidates.clear();
  await cycle(R.desk);
  pr = R.desk.status().proposals[0];
  R.mock.executeMode = 'throw';
  const unk = await R.desk.decide(pr.id, true);
  assert.equal(unk.ok, false);
  assert.equal(R.desk.books.live.pending()[0].status, 'UNKNOWN');
  // the swap actually landed on chain: reconcile finds the tokens and opens the position
  R.mock.walletTokens.set(pr.mint, 999_000n);
  R.mock.executeMode = 'ok';
  const execBefore = R.mock.executed.length;
  R.desk.books.live.pending()[0].opened -= 30000;
  await R.desk.reconcile();
  assert.equal(R.desk.books.live.open().length, 1);
  assert.equal(R.desk.books.live.open()[0].tokens, 999_000n);
  assert.equal(R.mock.executed.length, execBefore, 'reconciliation never re-sends');
});

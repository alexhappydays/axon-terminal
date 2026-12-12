// Solana memecoin desk end to end on fixture data: paper pipeline, safety rejections, rug handling,
// kill switch, person-only controls, the live gate and the full live approval path, reconciliation.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MemeDesk, isDefiniteNoRoute } = require('../engine/solana/desk');
const { SolMock, token, newSecret, trackOrders, memStore } = require('./harness/solana-mock');

function rig({ tokens = [token()], secrets = {}, killed = false, cfg = {}, dataDir = null } = {}) {
  const store = memStore();
  store.save('meme', { strategy: { confirmGapMs: 0, liveMinSpanMs: 0 }, ...cfg });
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
  // Only full refreshes are recorded (every 3rd tick), so the 4 s hot refreshes do not bloat the files.
  assert.ok(lines.length >= 1 && JSON.parse(lines[0]).mint);
});

test('live: gate opens only with track record + wallet + cap + funds + authorization + self-test; entry needs approval; exit is automatic', async () => {
  const { secret, address } = newSecret();
  const R = rig({ secrets: { solWallet: secret }, cfg: { liveCapSol: 0.1 } });
  assert.equal(R.desk.walletState.address, address);
  assert.ok(!JSON.stringify(R.desk.status()).includes(secret), 'the secret never appears in status');
  // seed a qualifying paper track record for this strategy version
  const b = R.desk.books.paper;
  for (let i = 0; i < 110; i++) { const p = b.intent({ mint: `M${i}`, symbol: 'X', strategy: 'survivor-momentum', version: 3, lamports: 100_000_000n, entryLiq: 1, rationale: '', invalidation: '', score: 1 }); b.filled(p.id, { cost: 100_000_000n, tokens: 1n }); b.close(p.id, { exit: i % 3 === 0 ? 90_000_000n : 115_000_000n, reason: 'TEST' }); }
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
  for (let i = 0; i < 110; i++) { const p = b.intent({ mint: `M${i}`, symbol: 'X', strategy: 'survivor-momentum', version: 3, lamports: 100_000_000n, entryLiq: 1, rationale: '', invalidation: '', score: 1 }); b.filled(p.id, { cost: 100_000_000n, tokens: 1n }); b.close(p.id, { exit: 120_000_000n, reason: 'TEST' }); }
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

test('discovery: GeckoTerminal trending tokens are tracked (even when DexScreener lists miss them); outage is harmless', async () => {
  const R = rig({ tokens: [token({ mint: 'Trend111111111111111111111111111111111111', symbol: 'TRND', trending: true, trendingOnly: true })] });
  await cycle(R.desk);
  const st = R.desk.status();
  assert.equal(st.discovery.trending, 1);
  assert.ok(st.candidates.some((c) => c.symbol === 'TRND'), 'a token only GeckoTerminal knows is scanned');
  assert.equal(R.desk.books.paper.open().length, 1, 'and can be traded on DexScreener/Jupiter data');
  const R2 = rig(); R2.mock.fail['api.geckoterminal.com'] = 503;
  await cycle(R2.desk);
  assert.equal(R2.desk.status().discovery.trendingError != null, true);
  assert.equal(R2.desk.status().health.dexscreener.status, 'READY', 'a GeckoTerminal outage never degrades the trading feeds');
  assert.equal(R2.desk.books.paper.open().length, 1);
});

// ---------------------------------------------------------------- review fixes (regressions)
const liveRig = async () => {
  const { secret } = newSecret();
  const R = rig({ secrets: { solWallet: secret }, cfg: { liveCapSol: 0.1, liveAuthorized: true } });
  const b = R.desk.books.paper;
  for (let i = 0; i < 110; i++) { const p = b.intent({ mint: `M${i}`, symbol: 'X', strategy: 'survivor-momentum', version: 3, lamports: 100_000_000n, entryLiq: 1, rationale: '', invalidation: '', score: 1 }); b.filled(p.id, { cost: 100_000_000n, tokens: 1n }); b.close(p.id, { exit: 120_000_000n, reason: 'T' }); }
  b.closed.forEach((p, i) => { p.closedAt = Date.now() - (i + 1) * 3 * 3600e3; });
  await R.desk.selfTest(); assert.equal(R.desk.configure({ env: 'live' }).ok, true);
  return R;
};

test('only a definite "no route" counts toward NO_SELL_ROUTE; rate limits and outages never book a fake total loss', async () => {
  assert.equal(isDefiniteNoRoute(Object.assign(new Error('x'), { status: 400 })), true);
  assert.equal(isDefiniteNoRoute(new Error('jupiter: no route')), true);
  for (const st of [429, 503, 408, undefined]) assert.equal(isDefiniteNoRoute(Object.assign(new Error('api.jup.ag: HTTP ' + st), { status: st })), false, String(st));
  const R = rig();
  await cycle(R.desk);
  assert.equal(R.desk.books.paper.open().length, 1);
  R.mock.fail['api.jup.ag'] = 429;
  for (let i = 0; i < 5; i++) await R.desk.managePositions();
  assert.equal(R.desk.books.paper.open().length, 1, 'still open after 5 rate-limited checks');
  assert.equal(R.desk.books.paper.closed.length, 0);
  delete R.mock.fail['api.jup.ag'];
  R.mock.tokens.get(token().mint).sellable = false;      // now a real no-route answer
  for (let i = 0; i < 3; i++) await R.desk.managePositions();
  assert.match(R.desk.books.paper.closed[0].exitReason, /NO_SELL_ROUTE/);
});

test('a transient feed error during safety checks does not blacklist the token', async () => {
  const R = rig();
  const tick = () => new Promise((r) => setTimeout(r, 3));   // distinct snapshot timestamps (dupes are ignored by design)
  await R.desk.probe(); await R.desk.discover(); await R.desk.refresh(); await tick();
  R.mock.fail['rpc.test'] = 503;
  await R.desk.refresh(); await tick();
  assert.equal(R.desk.books.paper.open().length, 0);
  assert.equal(R.desk.safetyCache.has(token().mint), false, 'transient failure not cached');
  delete R.mock.fail['rpc.test'];
  await R.desk.probe(); await tick(); await R.desk.refresh();
  assert.equal(R.desk.books.paper.open().length, 1, 'enters once the feed is back: ' + JSON.stringify(R.desk.status().candidates.map((c) => [c.stage, c.reasons.slice(0, 2)])));
});

test('live: reconcile never voids a buy whose send is still in flight (no orphaned tokens)', async () => {
  const R = await liveRig();
  await cycle(R.desk);
  const pr = R.desk.status().proposals[0];
  R.mock.executeMode = 'slow';
  const pending = R.desk.decide(pr.id, true);
  await new Promise((r) => setTimeout(r, 50));
  const p = R.desk.books.live.pending()[0];
  assert.ok(p, 'intent recorded before send');
  p.opened -= 60000;                                   // looks old enough to reconcile
  await R.desk.reconcile();
  assert.ok(R.desk.books.live.get(p.id), 'still tracked while its send is in flight');
  R.mock.releaseExecute(); await pending;
  assert.equal(R.desk.books.live.open().length, 1, 'the landed buy is an open position');
});

test('the same position is never sold twice (flatten racing the exit loop)', async () => {
  const R = await liveRig();
  await cycle(R.desk);
  await R.desk.decide(R.desk.status().proposals[0].id, true);
  assert.equal(R.desk.books.live.open().length, 1);
  const sellsBefore = R.mock.executed.length;
  R.mock.tokens.get(token().mint).solPerToken *= 1.5;   // exit loop wants to take profit
  R.mock.executeMode = 'slow';
  const a = R.desk.managePositions(), b = R.desk.flatten('live');
  await new Promise((r) => setTimeout(r, 50));
  R.mock.releaseExecute(); await Promise.all([a, b]);
  assert.equal(R.mock.executed.length - sellsBefore, 1, 'exactly one sell sent');
  assert.equal(R.desk.books.live.closed.length, 1);
});

test('snapshots: one async write per refresh, each token at most once a minute, compact rows, size-capped', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meme-'));
  const R = rig({ dataDir: dir, tokens: [token(), token({ mint: 'Second111111111111111111111111111111111111', symbol: 'TWO' })] });
  const orig = fs.promises.appendFile; let calls = 0;
  fs.promises.appendFile = (...a) => { calls++; return orig(...a); };
  try {
    await R.desk.discover(); await R.desk.refresh(); await R.desk.recQ;
    R.desk.refreshN = 0; await R.desk.refresh(); await R.desk.recQ;         // second full refresh within a minute
  } finally { fs.promises.appendFile = orig; }
  assert.equal(calls, 1, 'nothing new to write within the minute');
  const f = fs.readdirSync(path.join(dir, 'solana')).find((x) => x.startsWith('snap-'));
  const rows = fs.readFileSync(path.join(dir, 'solana', f), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 2);
  assert.ok(rows[0].priceNative > 0 && rows[0].txns && !('name' in rows[0]) && !('url' in rows[0]), 'compact: no display-only fields');
  const { pruneSnaps } = require('../engine/solana/desk');
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-'));
  for (const day of ['2026-01-01', '2026-01-20', '2026-01-21']) fs.writeFileSync(path.join(d2, `snap-${day}.jsonl`), 'x');
  await pruneSnaps(d2, Date.parse('2026-01-22T00:00:00Z'));
  assert.deepEqual(fs.readdirSync(d2).sort(), ['snap-2026-01-20.jsonl', 'snap-2026-01-21.jsonl'], 'older than 7 days removed');
});

test('the decision log survives a restart (reasons behind open positions are not lost)', async () => {
  const R = rig();
  await cycle(R.desk);
  assert.ok(R.desk.decisions.length > 0);
  R.desk.stop();
  const again = new MemeDesk({ store: R.store, getSecret: (n) => ({ solRpc: 'https://rpc.test' })[n] || null, request: R.mock.request });
  assert.deepEqual(again.status().decisions.map((d) => d.symbol), R.desk.decisions.map((d) => d.symbol));
  assert.ok(again.status().decisions.some((d) => d.stage === 'RISK' && d.approved));
  R.store.save('meme-decisions', [{ t: 'x' }, null, { t: 1, symbol: 'OK' }]);
  assert.deepEqual(new MemeDesk({ store: R.store, request: R.mock.request }).decisions.map((d) => d.symbol), ['OK'], 'malformed records are dropped');
});

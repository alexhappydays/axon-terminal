// Solana memecoin desk: pure modules (signer, data parsing, strategy, safety, risk, book, live gate, live swap).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../engine/solana/signer');
const { normalizePair, parseOrder, SolanaData, Health } = require('../engine/solana/data');
const strat = require('../engine/solana/strategy');
const { topShare, roundTripLossPct, runSafety } = require('../engine/solana/safety');
const { evaluateRisk, sizeFor, clampRisk } = require('../engine/solana/risk');
const { SolBook } = require('../engine/solana/book');
const livegate = require('../engine/solana/livegate');
const { LiveSwap } = require('../engine/solana/live');
const { SolMock, token, newSecret, unsignedTx, memStore } = require('./harness/solana-mock');

const NOW = 1_800_000_000_000;
const snap = (o = {}, t = NOW) => ({
  pair: 'P', dex: 'pumpswap', mint: 'M', symbol: 'TKN', name: 'Token', quote: 'SOL', priceUsd: 0.01, priceNative: 0.0001, liq: 150000, fdv: 1.2e6, mcap: 1.2e6,
  created: t - 300 * 60000, txns: { m5: { buys: 120, sells: 60 }, h1: { buys: 900, sells: 700 } }, vol: { m5: 40000, h1: 150000 }, chg: { m5: 6, h1: 12, h6: 20, h24: 40 }, url: null, t, ...o,
});

// ------------------------------------------------------------------ signer
test('signer: base58 roundtrip incl. leading zeros; rejects bad characters', () => {
  for (const b of [[0, 0, 1, 2], [255, 254], [0], Array.from({ length: 64 }, (_, i) => i)]) assert.deepEqual([...S.b58decode(S.b58encode(Uint8Array.from(b)))], b);
  assert.equal(S.b58encode(Uint8Array.from([0, 0, 0])), '111');
  assert.throws(() => S.b58decode('0OIl'), /invalid character/);
  assert.equal(S.isAddress('So11111111111111111111111111111111111111112'), true);
  assert.equal(S.isAddress('not-an-address'), false);
});

test('signer: derives the address, signs only its own slot, legacy and v0, verifiable', () => {
  const { secret, address } = newSecret();
  const w = S.loadWallet(secret);
  assert.equal(w.address, address);
  assert.equal(Object.keys(w).sort().join(), 'address,signBase64', 'the wallet exposes no key material');
  for (const v0 of [true, false]) {
    const tx = unsignedTx(address, { v0 });
    const signed = w.signBase64(tx);
    assert.equal(S.verifySlot(signed, address), true);
    const a = Buffer.from(tx, 'base64'), b = Buffer.from(signed, 'base64');
    assert.ok(a.subarray(65).equals(b.subarray(65)), 'message bytes are unchanged');
  }
  const other = newSecret();
  assert.throws(() => w.signBase64(unsignedTx(other.address)), /not a required signer/);
  assert.throws(() => S.loadWallet('abc'), /expected 64/);
  const bad = S.b58decode(secret); bad[40] ^= 1;
  assert.throws(() => S.loadWallet(S.b58encode(bad)), /inconsistent/);
});

// ------------------------------------------------------------------ data
test('normalizePair: solana only, malformed quarantined, missing stays null', () => {
  const m = new SolMock([token()]);
  const raw = m.pair(token());
  const p = normalizePair(raw, NOW);
  assert.equal(p.symbol, 'GOOD'); assert.equal(p.quote, 'SOL'); assert.equal(p.txns.m5.buys, 120); assert.equal(p.chg.h6, 20);
  assert.equal(normalizePair({ ...raw, chainId: 'base' }, NOW), null);
  assert.equal(normalizePair({ ...raw, priceNative: '0' }, NOW), null);
  const q = normalizePair({ ...raw, liquidity: null, priceChange: null, url: 'javascript:alert(1)' }, NOW);
  assert.equal(q.liq, null); assert.deepEqual(q.chg, {}); assert.equal(q.url, null, 'non-dexscreener URLs are dropped');
});

test('parseOrder: BigInt amounts, percent impact, errors surfaced', () => {
  const q = parseOrder({ inAmount: '100', outAmount: '250', priceImpact: -0.42, requestId: 'r', transaction: null }, 'a', 'b', NOW);
  assert.equal(q.outAmount, 250n); assert.equal(q.impactPct, 0.42); assert.equal(q.tx, null);
  assert.equal(parseOrder({ inAmount: '1', outAmount: '1', priceImpactPct: '0.015' }, 'a', 'b', NOW).impactPct, 1.5);
  assert.throws(() => parseOrder({ errorCode: 1, errorMessage: 'no route' }, 'a', 'b', NOW), /no route/);
  assert.throws(() => parseOrder({ inAmount: '1.5', outAmount: '2' }, 'a', 'b', NOW), /missing/);
});

test('health: a per-token 4xx does not degrade the source; outages do; stale success degrades', async () => {
  const m = new SolMock([token({ sellable: false })]);
  const d = new SolanaData({ request: m.request, getConfig: () => ({ rpcUrl: 'https://rpc.test' }) });
  await d.order('So11111111111111111111111111111111111111112', token().mint, 1000n);
  await assert.rejects(d.order(token().mint, 'So11111111111111111111111111111111111111112', 1000n));
  assert.equal(d.health.view().jupiter.status, 'READY');
  m.fail['api.jup.ag'] = 503;
  for (let i = 0; i < 3; i++) await d.order('So11111111111111111111111111111111111111112', token().mint, 1000n).catch(() => {});
  assert.equal(d.health.view().jupiter.status, 'OFFLINE');
  const h = new Health(['x']); h.ok('x', 5); assert.equal(h.view(120e3, Date.now() + 200e3).x.status, 'DEGRADED');
  const noRpc = new SolanaData({ request: m.request, getConfig: () => ({}) });
  await assert.rejects(noRpc.rpc('getSlot', []), /no Solana RPC URL/);
});

// ------------------------------------------------------------------ strategy
test('strategy: research-based filters reject young pairs, non-survivors, thin participation, chasing', () => {
  const c = strat.clampCfg({});
  const r = (o) => strat.check(strat.features(snap(o), NOW), c).join(' | ');
  assert.equal(r({}), '');
  assert.match(r({ created: NOW - 10 * 60000 }), /post-migration dump window/);
  assert.match(r({ chg: { m5: 6, h1: 12, h6: -45, h24: -50 } }), /not a survivor/);
  assert.match(r({ txns: { m5: { buys: 120, sells: 60 }, h1: { buys: 40, sells: 30 } } }), /h1 buys/);
  assert.match(r({ chg: { m5: 60, h1: 80, h6: 90 } }), /chasing/);
  assert.match(r({ liq: null }), /liquidity unknown/);
  assert.match(r({ quote: 'BONK' }), /quote/);
  // since-launch uses h6 under 6h, h24 under 24h, and is not required beyond 24h
  assert.equal(strat.features(snap({ created: NOW - 120 * 60000 }), NOW).sinceLaunch, 20);
  assert.equal(strat.features(snap({ created: NOW - 600 * 60000 }), NOW).sinceLaunch, 40);
  assert.equal(strat.features(snap({ created: NOW - 2000 * 60000 }), NOW).sinceLaunch, null);
  assert.equal(r({ created: NOW - 2000 * 60000 }), '');
});

test('strategy: confirmation across spaced snapshots; score is a bounded index', () => {
  assert.match(strat.evaluate([snap()], {}, NOW).reasons[0], /awaiting confirmation/);
  assert.match(strat.evaluate([snap({}, NOW - 5000), snap()], {}, NOW).reasons[0], /awaiting confirmation/);
  const d = strat.evaluate([snap({}, NOW - 50000), snap()], {}, NOW);
  assert.equal(d.pass, true); assert.ok(d.score > 0 && d.score <= 100); assert.equal(d.strategy, 'survivor-momentum'); assert.equal(d.version, 3);
  const nc = strat.evaluate([snap({ chg: { m5: -4, h1: 12, h6: 20 } }, NOW - 50000), snap()], {}, NOW);
  assert.equal(nc.pass, false); assert.match(nc.reasons[0], /not confirmed/);
  assert.equal(strat.clampCfg({ minPairAgeMin: 1 }).minPairAgeMin, 20, 'min pair age cannot go below 20 minutes');
});

test('exits: stop, take, trailing, liquidity collapse, time stop, no route, hold', () => {
  const pos = { cost: 100_000_000n, peak: 100_000_000n, opened: NOW - 60000, entryLiq: 100000 };
  const e = (v, o = {}, x = {}) => strat.decideExit({ ...pos, ...o }, { value: v, liq: 100000, now: NOW, noRoute: 0, ...x }, {});
  assert.match(e(84_000_000n), /STOP_LOSS/);
  assert.match(e(136_000_000n), /TAKE_PROFIT/);
  assert.match(e(112_000_000n, { peak: 125_000_000n }), /TRAILING_STOP/);
  assert.equal(e(118_000_000n, { peak: 125_000_000n }), null);
  assert.match(e(101_000_000n, {}, { liq: 40000 }), /LIQUIDITY_COLLAPSE/);
  assert.match(e(101_000_000n, {}, { now: NOW + 50 * 60000 }), /TIME_STOP/);
  assert.equal(e(null, {}, { noRoute: 2 }), null);
  assert.equal(e(null, {}, { noRoute: 3 }), 'NO_SELL_ROUTE');
  assert.equal(e(103_000_000n), null);
});

// ------------------------------------------------------------------ safety
test('safety maths: holder share excludes the pool account; round-trip loss', () => {
  assert.equal(topShare([500n, 50n, 30n, 20n], 1000n, 2, 1), 8);
  assert.equal(topShare([1n], 0n), null);
  assert.equal(roundTripLossPct(100_000_000n, 95_000_000n), 5);
  assert.equal(roundTripLossPct(100_000_000n, 0n), 100);
});

test('runSafety: passes a clean token; flags freeze authority, sell tax, concentration, no route', async () => {
  const mk = (o) => { const m = new SolMock([token(o)]); return new SolanaData({ request: m.request, getConfig: () => ({ rpcUrl: 'https://rpc.test' }) }); };
  const ok = await runSafety(mk({}), token().mint, 100_000_000n);
  assert.equal(ok.report.passed, true, ok.report.reasons.join()); assert.ok(ok.entry && ok.entry.outAmount > 0n);
  assert.match((await runSafety(mk({ freezeAuthority: 'F' }), token().mint, 100_000_000n)).report.reasons.join(), /freeze authority/);
  assert.match((await runSafety(mk({ taxPct: 20 }), token().mint, 100_000_000n)).report.reasons.join(), /round-trip loss/);
  assert.match((await runSafety(mk({ top10ExPool: 55 }), token().mint, 100_000_000n)).report.reasons.join(), /top-10 holders/);
  assert.match((await runSafety(mk({ sellable: false }), token().mint, 100_000_000n)).report.reasons.join(), /no executable route/);
});

// ------------------------------------------------------------------ risk
const ready = { dexscreener: 'READY', jupiter: 'READY', rpc: 'READY' };
const ctx = (o = {}) => ({ mode: 'paper', now: NOW, killed: false, paused: false, healthReady: ready, open: [], entriesLastHour: 0, lastExit: new Map(), realizedTodaySol: 0, unrealizedSol: 0, consecutiveLosses: 0, lastLossAt: null, equitySol: 5, liveCapSol: 0, walletSol: null, ...o });
const dec = () => strat.evaluate([snap({}, NOW - 50000), snap()], {}, NOW);
const safe = { passed: true, reasons: [] };
const q = (o = {}) => ({ inAmount: 100_000_000n, outAmount: 1n, t: NOW, ...o });

test('risk: approves a clean candidate; sizes by cap, equity % and live cap', () => {
  const r = evaluateRisk(dec(), safe, q(), ctx(), {});
  assert.deepEqual(r.reasons, []); assert.equal(r.sizeSol, 0.1);
  assert.equal(sizeFor({ mode: 'paper', equitySol: 1 }, clampRisk({})), 0.05);
  assert.equal(sizeFor({ mode: 'live', equitySol: 100, liveCapSol: 0.03 }, clampRisk({})), 0.03);
  assert.equal(clampRisk({ sizeSol: 9, maxSizeSol: 0.2 }).sizeSol, 0.2);
});

test('risk: every guard fails closed', () => {
  const d = dec();
  const rej = (c, s = safe, qq = q()) => evaluateRisk(d, s, qq, ctx(c), {}).reasons.join(' | ');
  assert.match(rej({ killed: true }), /kill switch/);
  assert.match(rej({ paused: true }), /paused/);
  assert.match(rej({}, null), /safety report missing/);
  assert.match(rej({}, { passed: false, reasons: ['freeze'] }), /unsafe/);
  assert.match(rej({}, safe, null), /no executable quote/);
  assert.match(rej({}, safe, q({ t: NOW - 60000 })), /quote stale/);
  assert.match(rej({ healthReady: { ...ready, rpc: 'OFFLINE' } }), /rpc feed OFFLINE/);
  assert.match(rej({ open: [{ mint: 'M' }] }), /already holding/);
  assert.match(rej({ open: [1, 2, 3].map((i) => ({ mint: 'X' + i })) }), /max open positions \(3\)/);
  assert.match(rej({ mode: 'live', liveCapSol: 0.1, walletSol: 2, open: [{ mint: 'X' }] }), /max open positions \(1\)/);
  assert.match(rej({ entriesLastHour: 5 }), /hourly entry cap/);
  assert.match(rej({ lastExit: new Map([['M', NOW - 60000]]) }), /cooldown/);
  assert.match(rej({ realizedTodaySol: -0.4, unrealizedSol: -0.2 }), /daily loss/);
  assert.match(rej({ consecutiveLosses: 4, lastLossAt: NOW - 1000 }), /in a row/);
  assert.match(rej({ mode: 'live', liveCapSol: 0, walletSol: 2 }), /no live cap/);
  assert.match(rej({ mode: 'live', liveCapSol: 0.1, walletSol: 0.1 }), /too low/);
  assert.match(rej({}, safe, q({ inAmount: 900_000_000n })), /exceeds the approved size/);
  assert.match(evaluateRisk({ ...d, f: { ...d.f, ageMs: 99999 } }, safe, q(), ctx(), {}).reasons.join(), /snapshot stale/);
});

// ------------------------------------------------------------------ book
test('book: paper fill costs, marking, close, persistence, pending voided on reload, performance', () => {
  const store = memStore(); let t = NOW;
  const b = new SolBook({ store, now: () => t });
  const p = b.intent({ mint: 'M', symbol: 'T', strategy: 's', version: 2, lamports: 100_000_000n, entryLiq: 1, rationale: 'r', invalidation: 'i', score: 50 });
  const f = b.paperBuy(100_000_000n, { inAmount: 100_000_000n, outAmount: 1_000_000_000n });
  assert.equal(f.tokens, 990_000_000n); assert.equal(f.cost, 100_000_000n + 100000n + 5000n + 2039280n);
  assert.equal(b.paperBuy(1n, { inAmount: 2n, outAmount: 1n }).ok, false);
  b.filled(p.id, f);
  b.mark(p.id, 120_000_000n); assert.equal(b.get(p.id).peak, 120_000_000n);
  assert.equal(b.netSell({ outAmount: 50_000n }), 0n);
  t += 60000;
  const c = b.close(p.id, { exit: b.netSell({ outAmount: 130_000_000n }), reason: 'TAKE_PROFIT' });
  assert.ok(c.exit > c.cost);
  b.intent({ mint: 'N', symbol: 'N', strategy: 's', version: 2, lamports: 1n, entryLiq: 1, rationale: '', invalidation: '', score: 1 });
  const b2 = new SolBook({ store, now: () => t });
  assert.equal(b2.closed.length, 1); assert.equal(typeof b2.closed[0].exit, 'bigint');
  assert.equal(b2.positions.length, 0); assert.equal(b2.voids, 1, 'interrupted paper intent is voided, not counted');
  const perf = b2.performance();
  assert.equal(perf.trades, 1); assert.equal(perf.wins, 1); assert.equal(perf.pfInfinite, true);
  assert.ok(b2.equitySol() > 5);
});

// ------------------------------------------------------------------ live gate
test('live gate: locked until every check passes; per-entry guard', () => {
  const good = { perf: { trades: 120, pf: 1.4, netSol: 0.8, maxDdPct: 12 }, wallet: { set: true, address: 'W' }, balanceSol: 1, cfg: { liveCapSol: 0.1, liveAuthorized: true }, adapter: { ready: true, t: NOW, detail: 'ok' }, killed: false, now: NOW };
  const r = livegate.readiness(good);
  assert.equal(r.available, true, r.blockers.join());
  const blocked = (o) => livegate.readiness({ ...good, ...o }).blockers.join(' | ');
  assert.match(blocked({ perf: { trades: 40, pf: 3, netSol: 1, maxDdPct: 1 } }), /40 trades/);
  assert.match(blocked({ perf: { trades: 150, pf: 0.9, netSol: -1, maxDdPct: 1 } }), /PF 0.90/);
  assert.match(blocked({ wallet: { set: true, error: 'bad' } }), /wallet key invalid/);
  assert.match(blocked({ cfg: { liveCapSol: 5, liveAuthorized: true } }), /cap up to 1 SOL/);
  assert.match(blocked({ balanceSol: 0.1 }), /0.1000 SOL/);
  assert.match(blocked({ cfg: { liveCapSol: 0.1, liveAuthorized: false } }), /not authorized/);
  assert.match(blocked({ adapter: { ready: true, t: NOW - 25 * 3600e3, detail: 'old' } }), /old/);
  assert.match(blocked({ killed: true }), /kill switch/);
  const g = (o, c = {}) => livegate.guardEntry({ sizeSol: 0.1, approved: true, approvalT: NOW, quoteT: NOW, ...o }, { ready: r, livePositions: 0, now: NOW, ...c });
  assert.equal(g({}).ok, true);
  assert.match(g({ approved: false }).reason, /not been approved/);
  assert.match(g({ approvalT: NOW - 61000 }).reason, /expired/);
  assert.match(g({ sizeSol: 0.2 }).reason, /above/);
  assert.match(g({}, { livePositions: 1 }).reason, /one at a time/);
  assert.match(g({}, { ready: livegate.readiness({ ...good, killed: true }) }).reason, /locked/);
});

// ------------------------------------------------------------------ live swap
test('live swap: order(taker) -> sign -> execute; aborts on adverse move; uncertain vs definite failures', async () => {
  const { secret } = newSecret();
  const w = S.loadWallet(secret);
  const m = new SolMock([token()]);
  const d = new SolanaData({ request: m.request, getConfig: () => ({ rpcUrl: 'https://rpc.test' }) });
  const ls = new LiveSwap({ data: d, wallet: w });
  const approved = await d.order('So11111111111111111111111111111111111111112', token().mint, 100_000_000n);
  const ok = await ls.buy(token().mint, 100_000_000n, approved);
  assert.equal(ok.ok, true, ok.error);
  assert.equal(S.verifySlot(m.executed[0].signedTransaction, w.address), true, 'what was sent is signed by the wallet');
  m.tokens.get(token().mint).solPerToken *= 1.1;   // price rose ~10%: fewer tokens for the same SOL
  const moved = await ls.buy(token().mint, 100_000_000n, approved);
  assert.equal(moved.ok, false); assert.match(moved.error, /price moved/); assert.equal(m.executed.length, 1, 'nothing was sent');
  m.tokens.get(token().mint).solPerToken /= 1.1;
  m.executeMode = 'throw';
  const unk = await ls.buy(token().mint, 100_000_000n, approved);
  assert.equal(unk.uncertain, true);
  m.executeMode = 'expired';
  const exp = await ls.buy(token().mint, 100_000_000n, approved);
  assert.equal(exp.ok, false); assert.equal(exp.uncertain, false, 'an expired transaction definitely did not land');
  m.executeMode = 'ok';
  const st = await ls.selfTest();
  assert.equal(st.ready, true, st.detail);
});

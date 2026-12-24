// Copy desk + wallet scout: swap parsing from chain data, round trips and the copier-return score
// gates, settings clamps, the watcher (starts from now, never acts on history; an RPC error is not
// evidence), copied buys and mirrored sells, demotion of losing auto wallets, person-only controls,
// the live gate inherited from the sniper, and main's validation of the copy channels.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseSwap, roundTrips, copyReturn, scoreWallet, Limiter, GATES } = require('../engine/solana/wallets');
const { CopyDesk, copyClamp, DEFAULTS, DEMOTE } = require('../engine/solana/copy');
const { HARD_CAP_SOL } = require('../engine/solana/livegate');
const { SOL_MINT, USDC_MINT } = require('../engine/solana/data');
const { memStore } = require('./harness/solana-mock');
const { validateInvoke } = require('../main.js');

const LEADER = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const LEADER2 = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const MINT = '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr';
const MINT2 = '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump';

// ------------------------------------------------------------------ chain fixtures
let SIG = 0;
function mkTx({ wallet = LEADER, t = Date.now(), solDelta, mint = MINT, pre = 0n, post, err = null, also = [], sig } = {}) {
  const tb = (amount, m = mint) => ({ accountIndex: 1, mint: m, owner: wallet, uiTokenAmount: { amount: String(amount), decimals: 6 } });
  return {
    blockTime: Math.floor(t / 1000),
    meta: {
      err, preBalances: [10_000_000_000], postBalances: [10_000_000_000 + Number(solDelta)],
      preTokenBalances: [tb(pre), ...also.map(([m, a]) => tb(a, m))], postTokenBalances: [tb(post), ...also.map(([m, , b]) => tb(b, m))],
    },
    transaction: { signatures: [sig || `sig${++SIG}`], message: { accountKeys: [{ pubkey: wallet, signer: true }, { pubkey: 'TokAcct' }] } },
  };
}
const buyTx = (o) => mkTx({ solDelta: -(o.sol || 1) * 1e9, pre: o.pre || 0n, post: (o.pre || 0n) + (o.tokens || 1_000_000n), ...o });
const sellTx = (o) => mkTx({ solDelta: (o.sol || 1) * 1e9, pre: o.pre, post: o.pre - o.tokens, ...o });

test('parseSwap: buys and sells by the wallet; failed, multi-token, stablecoin and transfer txs are ignored', () => {
  const b = parseSwap(buyTx({ sol: 2, tokens: 500n }), LEADER);
  assert.equal(b.side, 'buy'); assert.equal(b.mint, MINT); assert.equal(b.tokens, 500n); assert.equal(b.lamports, 2_000_000_000n);
  const s = parseSwap(sellTx({ sol: 1.5, pre: 1000n, tokens: 400n }), LEADER);
  assert.equal(s.side, 'sell'); assert.equal(s.tokens, 400n); assert.equal(s.preTokens, 1000n);
  assert.equal(parseSwap(buyTx({ err: { InstructionError: [] } }), LEADER), null, 'failed tx');
  assert.equal(parseSwap(buyTx({ also: [[MINT2, 0n, 10n]] }), LEADER), null, 'two tokens moved: ambiguous');
  assert.equal(parseSwap(buyTx({ also: [[USDC_MINT, 100n, 0n]] }), LEADER), null, 'stablecoin leg: not copied');
  assert.equal(parseSwap(mkTx({ solDelta: -5000, pre: 0n, post: 10n }), LEADER), null, 'airdrop / transfer: no SOL paid');
  assert.equal(parseSwap(buyTx({}), LEADER2), null, 'not this wallet');
  // Wrapped SOL counts as SOL.
  const w = parseSwap(mkTx({ solDelta: -5000, pre: 0n, post: 10n, also: [[SOL_MINT, 3_000_000_000n, 0n]] }), LEADER);
  assert.equal(w.side, 'buy'); assert.ok(w.lamports > 2_900_000_000n);
});

test('roundTrips: average cost, partial sells, closes at under 1% left, ignores sells without a known buy', () => {
  const t0 = Date.now() - 3600e3;
  const sw = [
    { mint: MINT, side: 'sell', t: t0 - 10, tokens: 5n, lamports: 1n },                            // bought before the window
    { mint: MINT, side: 'buy', t: t0, tokens: 1000n, lamports: 1_000_000_000n },
    { mint: MINT, side: 'sell', t: t0 + 60e3, tokens: 500n, lamports: 1_500_000_000n },
    { mint: MINT, side: 'sell', t: t0 + 120e3, tokens: 495n, lamports: 1_000_000_000n },
  ];
  const [trip, ...rest] = roundTrips(sw);
  assert.equal(rest.length, 0);
  assert.equal(trip.holdSec, 120); assert.ok(Math.abs(trip.pnl - 1.5) < 1e-9); assert.ok(Math.abs(trip.ret - 1.5) < 1e-9);
});

test('copyReturn: a follower earns less than the leader, and trades too fast to copy count as losses', () => {
  assert.ok(copyReturn({ holdSec: 300, ret: 1 }) < 1);
  assert.ok(copyReturn({ holdSec: 300, ret: 0.1 }) < 0.1);
  assert.equal(copyReturn({ holdSec: 10, ret: 5 }), -0.15);
});

function history({ n = 10, winEvery = 2, ret = 2, holdSec = 600, created = true, now = Date.now(), lossRet = -0.5, oneHuge = false } = {}) {
  const swaps = [], createdAt = new Map();
  for (let i = 0; i < n; i++) {
    const mint = `M${i}`.padEnd(32, 'x');
    const t = now - (i + 1) * 3600e3;
    const r = oneHuge ? (i === 0 ? 50 : -0.1) : i % winEvery === 0 ? ret : lossRet;
    swaps.push({ mint, side: 'buy', t, tokens: 1000n, lamports: 1_000_000_000n });
    swaps.push({ mint, side: 'sell', t: t + holdSec * 1000, tokens: 1000n, lamports: BigInt(Math.round((1 + r) * 1e9)) });
    if (created) createdAt.set(mint, t - 10 * 60e3);
  }
  return { swaps, createdAt, now };
}

test('scoreWallet: a profitable, early, copyable wallet passes; each failing trait is named', () => {
  const ok = history();
  const r = scoreWallet(ok.swaps, ok.createdAt, ok.now);
  assert.equal(r.pass, true, r.fails.join('; ')); assert.ok(r.score > 0); assert.equal(r.stats.earlyShare, 1);
  const fast = history({ holdSec: 20 }); assert.match(scoreWallet(fast.swaps, fast.createdAt, fast.now).fails.join(), /too fast to copy/);
  const late = history({ created: false }); assert.match(scoreWallet(late.swaps, new Map(), late.now).fails.join(), /early in/);
  const lucky = history({ oneHuge: true }); assert.match(scoreWallet(lucky.swaps, lucky.createdAt, lucky.now).fails.join(), /one trade is/);
  const few = history({ n: GATES.minTrips - 1 }); assert.match(scoreWallet(few.swaps, few.createdAt, few.now).fails.join(), /closed trades/);
  const loser = history({ ret: 0.2, lossRet: -0.6 }); assert.equal(scoreWallet(loser.swaps, loser.createdAt, loser.now).pass, false);
});

test('Limiter: never more than perMin calls inside a minute', async () => {
  let t = 0; const L = new Limiter(3, () => t);
  const slept = [];
  for (let i = 0; i < 3; i++) await L.take(async () => {});
  await L.take(async (ms) => { slept.push(ms); t += ms; });
  assert.ok(slept.length >= 1 && slept[0] > 0);
});

test('copyClamp: sizes clamped to the hard cap, wallets validated, unknown keys and channels rejected', () => {
  const { cfg, rejected } = copyClamp({}, { sizeSol: 99, maxAuto: 99, rpcPerMin: 1, wallets: [{ address: LEADER, label: 'a<b>' }, { address: 'nope' }, { address: LEADER }], bogus: 1, channels: [{ id: '1' }] });
  assert.equal(cfg.sizeSol, HARD_CAP_SOL); assert.equal(cfg.maxAuto, 15); assert.equal(cfg.rpcPerMin, 30);
  assert.equal(cfg.wallets.length, 1); assert.equal(cfg.wallets[0].label, 'ab');
  assert.ok(rejected.some((r) => /not a Solana address/.test(r))); assert.ok(rejected.some((r) => /bogus/.test(r)));
  assert.equal(cfg.channels, undefined);
  assert.equal(copyClamp({}, {}).cfg.sizeSol, DEFAULTS.sizeSol);
  assert.equal(DEFAULTS.sizeSol, 0.25, 'owner chose 0.25 SOL per copied trade');
  assert.equal(DEFAULTS.env, 'paper');
});

// ------------------------------------------------------------------ desk rig
function fakeData() {
  const D = {
    px: 1, sigs: new Map(), txs: new Map(), fail: false, nullTx: new Set(), calls: { signatures: 0 },
    async mintInfo() { return { decimals: 6, supply: 1_000_000_000_000n, mintAuthority: null, freezeAuthority: null }; },
    async largestAccounts() { return [500_000_000_000n, 10_000_000_000n, 10_000_000_000n]; },
    async order(i, o, amount) {
      if (i === SOL_MINT) return { t: Date.now(), inAmount: amount, outAmount: amount / 1000n, impactPct: 0.5, tx: null };
      return { t: Date.now(), inAmount: amount, outAmount: BigInt(Math.floor(Number(amount) * 1000 * D.px)), impactPct: 0.5, tx: null };
    },
    async prices(mints) { const m = new Map(); m.set(SOL_MINT, { usd: 100, decimals: 9 }); for (const x of mints) if (x !== SOL_MINT) m.set(x, { usd: 100 * D.px, decimals: 6 }); return m; },
    async bestPairs() { return new Map([[MINT, { symbol: 'TEST' }]]); },
    async tokenBalance() { return 0n; },
    async signatures(addr, { until } = {}) {
      D.calls.signatures++;
      if (D.fail) { const e = new Error('429 rate limited'); e.status = 429; throw e; }
      const all = D.sigs.get(addr) || [];
      const i = until ? all.findIndex((s) => s.signature === until) : -1;
      return i >= 0 ? all.slice(0, i) : all;
    },
    async tx(sig) { if (D.nullTx.has(sig)) return null; return D.txs.get(sig) || null; },
  };
  D.push = (addr, tx) => { const sig = tx.transaction.signatures[0]; D.txs.set(sig, tx); D.sigs.set(addr, [{ signature: sig, blockTime: tx.blockTime, err: null }, ...(D.sigs.get(addr) || [])]); return sig; };
  return D;
}
function fakeScout(promoted = []) {
  return { promoted: () => promoted, busy: false, async cycle() {}, status: () => ({ promoted }), wallets: {}, async evaluate() { return null; }, save() {} };
}
function rig({ cfg = {}, promoted = [], liveAllowed = true } = {}) {
  const R = { audits: [], alerts: [] };
  R.data = fakeData();
  R.desk = { data: R.data, wallet: { address: 'Wa11et' }, walletLamports: 5_000_000_000n, adapter: { ready: true, t: Date.now() }, books: { live: { open: () => [] } }, async refreshWallet() {} };
  R.c = new CopyDesk({ store: memStore(), desk: R.desk, killed: () => false, emit: (t, d) => { if (t === 'alert') R.alerts.push(d); }, audit: (w, d) => R.audits.push([w, d]), scout: fakeScout(promoted), liveAllowed });
  R.c.configure({ enabled: true, wallets: [{ address: LEADER, label: 'Alpha' }], ...cfg });
  return R;
}

test('watcher: the first poll only sets a cursor (never acts on history); new buys are copied with OUR size', async () => {
  const R = rig();
  R.data.push(LEADER, buyTx({ sol: 3, t: Date.now() - 60e3 }));
  await R.c.watch();
  assert.equal(R.c.positions.length, 0, 'history is not copied');
  R.data.push(LEADER, buyTx({ sol: 3 }));
  await R.c.watch();
  assert.equal(R.c.positions.length, 1);
  const p = R.c.positions[0];
  assert.equal(p.leader, LEADER); assert.equal(p.env, 'paper'); assert.equal(p.channel, 'Alpha');
  assert.ok(p.cost >= 250_000_000n && p.cost < 260_000_000n, 'bought our 0.25 SOL, not the leader\'s 3 SOL');
  assert.ok(R.audits.length >= 1);
});

test('watcher: an RPC error or a node that has not caught up is not evidence: nothing is bought or sold, the poll retries', async () => {
  const R = rig();
  R.data.push(LEADER, buyTx({ t: Date.now() - 60e3 }));
  await R.c.watch();
  const sig = R.data.push(LEADER, buyTx({}));
  R.data.fail = true; await R.c.watch();
  assert.equal(R.c.positions.length, 0); assert.match(R.c.watchErr, /429/);
  R.data.fail = false; R.data.nullTx.add(sig); await R.c.watch();
  assert.equal(R.c.positions.length, 0, 'tx not available yet');
  R.data.nullTx.delete(sig); await R.c.watch();
  assert.equal(R.c.positions.length, 1, 'retried from the same signature');
});

test('copy rules: small test buys, stale signals, a token already held or copied, desk off and kill switch are skipped', async () => {
  const R = rig();
  const w = { address: LEADER, label: 'Alpha', source: 'manual' };
  const sw = (o = {}) => ({ sig: 'x', t: Date.now(), mint: MINT, side: 'buy', tokens: 1000n, lamports: 1_000_000_000n, preTokens: 0n, postTokens: 1000n, decimals: 6, ...o });
  assert.equal(await R.c.onLeaderTrade(w, sw({ lamports: 50_000_000n })), 'SKIPPED');
  assert.equal(await R.c.onLeaderTrade(w, sw({ t: Date.now() - 120e3 })), 'SKIPPED');
  assert.equal(await R.c.onLeaderTrade(w, sw()), 'BOUGHT');
  assert.equal(await R.c.onLeaderTrade(w, sw()), 'SKIPPED', 'one position per token');
  await R.c.exit(R.c.positions[0], { reason: 'MANUAL', fraction: 1 }, { manual: true });
  assert.equal(await R.c.onLeaderTrade(w, sw()), 'SKIPPED', 'not rebought within 7 days');
  R.c.configure({ enabled: false });
  assert.equal(await R.c.onLeaderTrade(w, sw({ mint: MINT2 })), 'SKIPPED');
});

test('mirror: the leader selling 40% sells 40% of ours; selling everything closes ours; exits run even with the desk off', async () => {
  const R = rig();
  const w = { address: LEADER, label: 'Alpha', source: 'manual' };
  const base = { sig: 'x', mint: MINT, decimals: 6 };
  await R.c.onLeaderTrade(w, { ...base, t: Date.now(), side: 'buy', tokens: 1000n, lamports: 1_000_000_000n, preTokens: 0n, postTokens: 1000n });
  const p = R.c.positions[0]; const start = p.tokens;
  R.c.configure({ enabled: false });
  await R.c.onLeaderTrade(w, { ...base, t: Date.now(), side: 'sell', tokens: 400n, lamports: 500_000_000n, preTokens: 1000n, postTokens: 600n });
  assert.ok(p.tokens < start && p.tokens > 0n);
  assert.ok(Math.abs(Number(p.tokens) / Number(start) - 0.6) < 0.01);
  await R.c.onLeaderTrade(w, { ...base, t: Date.now(), side: 'sell', tokens: 580n, lamports: 500_000_000n, preTokens: 600n, postTokens: 20n });
  assert.equal(R.c.positions.length, 0); assert.equal(R.c.closed[0].exitReason, 'LEADER_SOLD'); assert.equal(R.c.closed[0].leader, LEADER);
  // A sell by another wallet never touches this desk's positions.
  assert.equal(await R.c.mirrorSell({ address: LEADER2 }, { mint: MINT, tokens: 1n, preTokens: 1n }, {}), 'NOT_HELD');
});

test('auto wallets: promoted wallets are watched after yours; a wallet whose copies lose is dropped (manual ones never)', () => {
  const R = rig({ promoted: [{ address: LEADER2, score: 50, stats: {} }] });
  assert.deepEqual(R.c.watched().map((w) => w.source), ['manual', 'auto']);
  for (let i = 0; i < DEMOTE.minTrades; i++) R.c.closed.push({ id: `c${i}`, leader: LEADER2, pnlSol: -0.01, env: 'paper' }, { id: `d${i}`, leader: LEADER, pnlSol: -0.01, env: 'paper' });
  assert.deepEqual(R.c.watched().map((w) => w.address), [LEADER], 'auto wallet dropped, manual kept');
  R.c.configure({ autoCopy: false });
  assert.equal(R.c.watched().length, 1);
});

test('person-only controls and the live gate (inherited from the sniper)', async () => {
  const R = rig();
  assert.equal(R.c.configure({ sizeSol: 1 }, 'agent').ok, false);
  assert.equal(R.c.setWallet({ action: 'add', address: LEADER2 }, 'agent').ok, false);
  assert.equal((await R.c.arm({ budgetSol: 1, maxTrades: 2 }, 'agent')).ok, false);
  assert.equal(R.c.setWallet({ action: 'add', address: 'bad' }).ok, false);
  assert.equal(R.c.setWallet({ action: 'add', address: LEADER2, label: 'Beta' }).ok, true);
  assert.equal(R.c.cfg.wallets.length, 2);
  R.c.setWallet({ action: 'toggle', address: LEADER2 });
  assert.equal(R.c.cfg.wallets.find((w) => w.address === LEADER2).enabled, false);
  // Live without an armed session: copies are skipped.
  R.c.configure({ env: 'live' });
  const w = { address: LEADER, label: 'Alpha', source: 'manual' };
  assert.equal(await R.c.onLeaderTrade(w, { sig: 'x', t: Date.now(), mint: MINT, side: 'buy', tokens: 1000n, lamports: 1_000_000_000n, preTokens: 0n, postTokens: 1000n, decimals: 6 }), 'SKIPPED');
  assert.match(R.c.feed[0].reason, /not armed/);
  const H = rig({ liveAllowed: false }); H.c.configure({ env: 'live' });
  assert.equal((await H.c.arm({ budgetSol: 1, maxTrades: 2 })).ok, false, 'the headless runner can never arm');
});

test('status: copy desk carries leaders, wallets and scout state; store keys do not collide with the sniper', async () => {
  const R = rig();
  const s = R.c.status();
  assert.equal(s.cfg.sizeSol, 0.25); assert.ok(Array.isArray(s.watched)); assert.ok(Array.isArray(s.wallets)); assert.ok(s.scout);
  R.c.flush();
  assert.ok(R.c.store.load('copy', null)); assert.equal(R.c.store.load('snipe', null), null);
});

test('main validates the copy channels (wallet lists only change through copy:wallet)', () => {
  const v = (ch, arg) => validateInvoke({ ch, arg });
  assert.equal(v('copy:config', { wallets: [] }).ok, false);
  assert.equal(v('copy:config', { sizeSol: 5 }).ok, false);
  assert.deepEqual(v('copy:config', { autoCopy: false, maxAuto: 3 }).arg, { autoCopy: false, maxAuto: 3 });
  assert.equal(v('copy:wallet', { action: 'add', address: 'not-an-address' }).ok, false);
  assert.equal(v('copy:wallet', { action: 'nuke', address: LEADER }).ok, false);
  assert.equal(v('copy:wallet', { action: 'add', address: LEADER, label: 'A' }).arg.address, LEADER);
  assert.equal(v('copy:wallet', { action: 'toggle', address: LEADER }).ok, true, 'no label: pause/remove send none');
  assert.equal(v('copy:wallet', { action: 'remove', address: LEADER, label: '' }).ok, true);
  assert.equal(v('copy:arm', { budgetSol: 50, maxTrades: 2 }).ok, false);
  assert.equal(v('copy:arm', { budgetSol: 1, maxTrades: 4 }).ok, true);
  assert.equal(v('copy:status', undefined).ok, true);
});

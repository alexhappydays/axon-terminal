// Copy desk: swap parsing from chain data, round trips and the copier-return score, pasted addresses and
// links, settings clamps, the live stream (subscribe per wallet, reconnect) and the backup poll (start
// from now, never act on history; an RPC error is not evidence; no double handling), copied buys and
// mirrored sells, person-only controls, the live gate inherited from the sniper, and main's validation.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseSwap, roundTrips, copyReturn, scoreWallet, extractAddress, GATES } = require('../engine/solana/wallets');
const { CopyDesk, copyClamp, DEFAULTS, MAX_WALLETS } = require('../engine/solana/copy');
const { WalletStream, wsUrlFrom } = require('../engine/solana/stream');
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

test('extractAddress: bare addresses and profile links work; usernames and multi-address text are refused with a reason', () => {
  assert.equal(extractAddress(LEADER).address, LEADER);
  assert.equal(extractAddress(`https://gmgn.ai/sol/address/${LEADER}`).address, LEADER);
  assert.equal(extractAddress(`https://solscan.io/account/${LEADER}?cluster=mainnet`).address, LEADER);
  assert.equal(extractAddress(`  ${LEADER}\n`).address, LEADER);
  assert.match(extractAddress('@cupsey').error, /username/);
  assert.match(extractAddress('https://axiom.trade/@trader').error, /wallet address/);
  assert.match(extractAddress(`${LEADER} ${LEADER2}`).error, /more than one/);
  assert.match(extractAddress('').error, /paste/);
});

test('copyClamp: sizes clamped to the hard cap, wallets validated (links accepted), retired and unknown keys dropped', () => {
  const { cfg, rejected } = copyClamp({ autoCopy: true, maxAuto: 8, scout: true }, { sizeSol: 99, wallets: [{ address: `https://gmgn.ai/sol/address/${LEADER}`, label: 'a<b>' }, { address: 'nope' }, { address: LEADER }], bogus: 1, channels: [{ id: '1' }] });
  assert.equal(cfg.sizeSol, HARD_CAP_SOL);
  assert.equal(cfg.wallets.length, 1); assert.equal(cfg.wallets[0].address, LEADER); assert.equal(cfg.wallets[0].label, 'ab');
  assert.ok(Number.isFinite(cfg.wallets[0].since));
  assert.ok(rejected.some((r) => /not a Solana address/.test(r))); assert.ok(rejected.some((r) => /bogus/.test(r)));
  for (const k of ['autoCopy', 'maxAuto', 'scout', 'rpcPerMin']) assert.equal(k in cfg, false, `${k} retired`);
  assert.equal(copyClamp({}, {}).cfg.sizeSol, DEFAULTS.sizeSol);
  assert.equal(DEFAULTS.sizeSol, 0.25, 'owner chose 0.25 SOL per copied trade');
  assert.equal(DEFAULTS.env, 'paper'); assert.equal(DEFAULTS.pollSec, 2);
  assert.equal(copyClamp({}, { wallets: Array(MAX_WALLETS + 1).fill({ address: LEADER }) }).rejected.length, 1);
});

class FakeWS {
  constructor(url) { this.url = url; this.sent = []; FakeWS.last = this; setImmediate(() => this.onopen && this.onopen()); }
  send(t) { this.sent.push(JSON.parse(t)); }
  close() { if (this.onclose) this.onclose(); }
  reply(id, result) { this.onmessage({ data: JSON.stringify({ jsonrpc: '2.0', id, result }) }); }
  notify(sub, signature, err = null) { this.onmessage({ data: JSON.stringify({ jsonrpc: '2.0', method: 'logsNotification', params: { subscription: sub, result: { value: { signature, err } } } }) }); }
}

test('stream: one logsSubscribe per wallet (mentions takes a single address), notifications routed, failed txs ignored, resubscribes after reconnect', async () => {
  assert.equal(wsUrlFrom('https://mainnet.helius-rpc.com/?api-key=k'), 'wss://mainnet.helius-rpc.com/?api-key=k');
  assert.equal(wsUrlFrom(''), null);
  const got = [];
  const S = new WalletStream({ url: () => 'https://rpc.example/?api-key=k', onSig: (a, s) => got.push([a, s]), WS: FakeWS });
  S.set([LEADER, LEADER2]); S.start();
  await new Promise((r) => setImmediate(r));
  const ws = FakeWS.last;
  assert.equal(ws.url, 'wss://rpc.example/?api-key=k');
  const subs = ws.sent.filter((m) => m.method === 'logsSubscribe');
  assert.equal(subs.length, 2); assert.deepEqual(subs.map((m) => m.params[0].mentions.length), [1, 1]);
  ws.reply(subs[0].id, 11); ws.reply(subs[1].id, 12);
  ws.notify(12, 'sigB'); ws.notify(11, 'sigA', { InstructionError: [] }); ws.notify(99, 'sigX');
  assert.deepEqual(got, [[LEADER2, 'sigB']]);
  S.set([LEADER]);
  assert.ok(ws.sent.some((m) => m.method === 'logsUnsubscribe' && m.params[0] === 12));
  assert.equal(S.status().subscribed, 1);
  ws.close();
  assert.equal(S.status().connected, false);
  S.stop();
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
function fakeStream() { return { set(a) { this.watching = a; }, start() {}, stop() {}, status() { return { connected: true, subscribed: 0, watching: 0 }; } }; }
function rig({ cfg = {}, liveAllowed = true } = {}) {
  const R = { audits: [], alerts: [] };
  R.data = fakeData();
  R.desk = { data: R.data, wallet: { address: 'Wa11et' }, walletLamports: 5_000_000_000n, adapter: { ready: true, t: Date.now() }, books: { live: { open: () => [] } }, async refreshWallet() {} };
  R.c = new CopyDesk({ store: memStore(), desk: R.desk, killed: () => false, emit: (t, d) => { if (t === 'alert') R.alerts.push(d); }, audit: (w, d) => R.audits.push([w, d]), stream: fakeStream(), sleep: async () => {}, liveAllowed });
  R.c.configure({ enabled: true, wallets: [{ address: LEADER, label: 'Alpha' }], ...cfg });
  return R;
}

test('poll: trades from before the trader was added are never copied; new buys are copied with OUR size', async () => {
  const R = rig();
  R.data.push(LEADER, buyTx({ sol: 3, t: Date.now() - 60e3 }));
  await R.c.poll();
  assert.equal(R.c.positions.length, 0, 'history is not copied');
  R.data.push(LEADER, buyTx({ sol: 3 }));
  await R.c.poll();
  assert.equal(R.c.positions.length, 1);
  const p = R.c.positions[0];
  assert.equal(p.leader, LEADER); assert.equal(p.env, 'paper'); assert.equal(p.channel, 'Alpha');
  assert.ok(p.cost >= 250_000_000n && p.cost < 260_000_000n, 'bought our 0.25 SOL, not the leader\'s 3 SOL');
  await R.c.poll();
  assert.equal(R.c.positions.length, 1, 'the same signature is never handled twice');
});

test('stream then poll: a tx the node has not served yet is retried; an RPC error is not evidence; nothing is handled twice', async () => {
  const R = rig();
  const sig = R.data.push(LEADER, buyTx({}));
  R.data.nullTx.add(sig);
  assert.equal(await R.c.handle(LEADER, sig, 'stream'), 'RETRY', 'still missing after the short retries');
  assert.equal(R.c.positions.length, 0);
  R.data.nullTx.delete(sig);
  R.data.fail = true; await R.c.poll(); assert.match(R.c.watchErr, /429/); assert.equal(R.c.positions.length, 0);
  R.data.fail = false; await R.c.poll();
  assert.equal(R.c.positions.length, 1, 'picked up by the backup poll');
  assert.equal(await R.c.handle(LEADER, sig, 'stream'), 'DONE');
  // Stream events run one at a time, in order: a buy and its sell arriving together are not reordered.
  const R2 = rig();
  const b = R2.data.push(LEADER, buyTx({ tokens: 1000n }));
  const s2 = R2.data.push(LEADER, sellTx({ pre: 1000n, tokens: 1000n }));
  await Promise.all([R2.c.enqueue(LEADER, b, 'stream'), R2.c.enqueue(LEADER, s2, 'stream')]);
  assert.equal(R2.c.positions.length, 0); assert.equal(R2.c.closed[0].exitReason, 'LEADER_SOLD');
});

test('pausing then resuming a trader starts from now; removed or paused traders are not acted on', async () => {
  const R = rig();
  R.c.setWallet({ action: 'toggle', address: LEADER });
  const sig = R.data.push(LEADER, buyTx({}));
  assert.equal(await R.c.handle(LEADER, sig, 'stream'), 'NOT_WATCHED');
  R.c.now = () => Date.now() + 5000;
  R.c.setWallet({ action: 'toggle', address: LEADER });
  await R.c.poll();
  assert.equal(R.c.positions.length, 0, 'the buy made while paused is not copied');
});

test('copy rules: small test buys, stale signals, a token already held and desk off are skipped; rebuys and more than 4 positions are allowed', async () => {
  const R = rig();
  const w = { address: LEADER, label: 'Alpha', source: 'manual' };
  const sw = (o = {}) => ({ sig: 'x', t: Date.now(), mint: MINT, side: 'buy', tokens: 1000n, lamports: 1_000_000_000n, preTokens: 0n, postTokens: 1000n, decimals: 6, ...o });
  assert.equal(await R.c.onLeaderTrade(w, sw({ lamports: 50_000_000n })), 'SKIPPED');
  assert.equal(await R.c.onLeaderTrade(w, sw({ t: Date.now() - 120e3 })), 'SKIPPED');
  assert.equal(await R.c.onLeaderTrade(w, sw()), 'BOUGHT');
  assert.equal(await R.c.onLeaderTrade(w, sw()), 'SKIPPED', 'one position per token at a time');
  await R.c.exit(R.c.positions[0], { reason: 'MANUAL', fraction: 1 }, { manual: true });
  assert.equal(await R.c.onLeaderTrade(w, sw()), 'BOUGHT', 'owner removed the 7-day no-rebuy');
  for (const m of [MINT2, LEADER2, 'So11111111111111111111111111111111111111112'.replace('So', 'Zz'), '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hq', '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hp'])
    await R.c.onLeaderTrade(w, sw({ mint: m }));
  assert.ok(R.c.positions.length >= 5, 'owner removed the max-open cap');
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

test('safety: only the honeypot check (the owner chose this): authorities and holders are ignored; no sell route or a >50% sell-back loss is UNSAFE', async () => {
  const R = rig();
  R.data.mintInfo = async () => ({ decimals: 6, supply: 1_000_000_000_000n, mintAuthority: 'Someone', freezeAuthority: 'Someone' });
  R.data.largestAccounts = async () => { throw new Error('should not be called'); };
  const w = { address: LEADER, label: 'Alpha' };
  const sw = (mint) => ({ sig: 'x', t: Date.now(), mint, side: 'buy', tokens: 1000n, lamports: 1_000_000_000n, preTokens: 0n, postTokens: 1000n, decimals: 6 });
  assert.equal(await R.c.onLeaderTrade(w, sw(MINT)), 'BOUGHT', 'authorities not revoked and holders unknown: still copied');
  const order = R.data.order;
  R.data.order = async (i, o, a) => { if (o === SOL_MINT) { const e = new Error('no route found'); e.status = 400; throw e; } return order(i, o, a); };
  assert.equal(await R.c.onLeaderTrade(w, sw(MINT2)), 'UNSAFE', 'no sell route: honeypot');
  R.data.order = async (i, o, a) => { const q = await order(i, o, a); return o === SOL_MINT ? { ...q, outAmount: q.outAmount / 3n } : q; };
  assert.equal(await R.c.onLeaderTrade(w, sw(LEADER2)), 'UNSAFE', 'a 67% sell-back loss is a honeypot in practice');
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

test('status: copy desk carries traders and stream state; store keys do not collide with the sniper', async () => {
  const R = rig();
  const s = R.c.status();
  assert.equal(s.cfg.sizeSol, 0.25); assert.ok(Array.isArray(s.watched)); assert.ok(Array.isArray(s.wallets)); assert.ok(s.stream); assert.equal(s.scout, undefined);
  R.c.flush();
  assert.ok(R.c.store.load('copy', null)); assert.equal(R.c.store.load('snipe', null), null);
});

test('main validates the copy channels (wallet lists only change through copy:wallet)', () => {
  const v = (ch, arg) => validateInvoke({ ch, arg });
  assert.equal(v('copy:config', { wallets: [] }).ok, false);
  assert.equal(v('copy:config', { sizeSol: 5 }).ok, false);
  assert.deepEqual(v('copy:config', { minLeaderSol: 0.5, pollSec: 2 }).arg, { minLeaderSol: 0.5, pollSec: 2 });
  assert.equal(v('copy:config', { autoCopy: true }).ok, false, 'auto-copy setting retired');
  assert.equal(v('copy:wallet', { action: 'add', address: 'has spaces in it' }).ok, false);
  assert.equal(v('copy:wallet', { action: 'add', address: `https://gmgn.ai/sol/address/${LEADER}` }).ok, true, 'links pass main; the engine extracts the address');
  assert.equal(v('copy:scout', undefined).ok, false, 'the auto scout is gone');
  assert.equal(v('copy:wallet', { action: 'nuke', address: LEADER }).ok, false);
  assert.equal(v('copy:wallet', { action: 'add', address: LEADER, label: 'A' }).arg.address, LEADER);
  assert.equal(v('copy:wallet', { action: 'toggle', address: LEADER }).ok, true, 'no label: pause/remove send none');
  assert.equal(v('copy:wallet', { action: 'remove', address: LEADER, label: '' }).ok, true);
  assert.equal(v('copy:arm', { budgetSol: 50, maxTrades: 2 }).ok, false);
  assert.equal(v('copy:arm', { budgetSol: 1, maxTrades: 4 }).ok, true);
  assert.equal(v('copy:status', undefined).ok, true);
});

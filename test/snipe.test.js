// Callout sniper: parsing, exits, settings clamps, the live session gate, the paper and live paths,
// unknown outcomes (never re-sent, reconciled from chain), the per-position sell lock, person-only
// controls, the Telegram channel filter, and main's validation of the new channels and keys.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { CalloutSniper, extractMints, decideExit, valueLamports, clampCfg, armCheck, sessionAllows, BOUNDS } = require('../engine/solana/callouts');
const { TgListener, messageParts } = require('../engine/solana/telegram');
const { HARD_CAP_SOL } = require('../engine/solana/livegate');
const { SOL_MINT } = require('../engine/solana/data');
const { memStore } = require('./harness/solana-mock');
const { validateInvoke } = require('../main.js');

const MINT = '7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr';   // valid base58, 32 bytes
const MINT2 = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263';
const PUMP = '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump';

// ------------------------------------------------------------------ fakes
function fakeData({ px = 1, safe = true, transient = false } = {}) {
  const D = {
    px, calls: { order: 0, prices: 0 }, balances: new Map(),
    async mintInfo() { if (transient) { const e = new Error('rate limited'); e.status = 429; throw e; } return { decimals: 6, supply: 1_000_000_000_000n, mintAuthority: null, freezeAuthority: safe ? null : 'X' }; },
    async largestAccounts() { return [500_000_000_000n, 10_000_000_000n, 10_000_000_000n]; },
    // 1 SOL buys 1e6 raw tokens at px 1; sells scale with D.px.
    async order(i, o, amount) {
      D.calls.order++;
      if (i === SOL_MINT) return { t: Date.now(), inAmount: amount, outAmount: amount / 1000n, impactPct: 0.5, tx: null };
      return { t: Date.now(), inAmount: amount, outAmount: BigInt(Math.floor(Number(amount) * 1000 * D.px)), impactPct: 0.5, tx: null };
    },
    async prices(mints) { D.calls.prices++; const m = new Map(); m.set(SOL_MINT, { usd: 100, decimals: 9 }); for (const x of mints) if (x !== SOL_MINT && D.px != null) m.set(x, { usd: 100 * D.px * 1000 / 1e3, decimals: 6 }); return m; },
    async bestPairs() { return new Map([[MINT, { symbol: 'TEST' }]]); },
    async tokenBalance(owner, mint) { return D.balances.get(mint) || 0n; },
  };
  return D;
}
function fakeDesk(data, { wallet = true, lamports = 5_000_000_000n, adapterOk = true } = {}) {
  return {
    data, wallet: wallet ? { address: 'Wa11et' } : null, walletLamports: lamports,
    adapter: adapterOk ? { ready: true, t: Date.now(), detail: 'ok' } : null,
    books: { live: { open: () => [] } },
    async refreshWallet() {},
  };
}
function fakeSwap(results) {
  const calls = { buy: 0, sell: 0 };
  const f = () => ({
    async buy(mint, lamports) { calls.buy++; const r = results.buy.shift(); return r || { ok: true, sig: 'S', inAmount: lamports, outAmount: lamports / 1000n }; },
    async sell(mint, amount, q) { calls.sell++; const r = results.sell.shift(); return r || { ok: true, sig: 'S2', inAmount: amount, outAmount: q.outAmount }; },
  });
  f.calls = calls;
  return f;
}
function rig({ cfg = {}, data = fakeData(), desk = null, swap = fakeSwap({ buy: [], sell: [] }), killed = false } = {}) {
  const R = { audits: [], alerts: [], killed };
  R.data = data; R.desk = desk || fakeDesk(data); R.swap = swap;
  R.s = new CalloutSniper({ store: memStore(), desk: R.desk, killed: () => R.killed, emit: (t, d) => { if (t === 'alert') R.alerts.push(d); }, audit: (w, d) => R.audits.push([w, d]), swapFactory: swap });
  R.s.configure({ enabled: true, channels: [{ id: '-1001', title: 'Calls' }], partialPct: 50, tpPct: 50, slPct: 25, trailPct: 20, ...cfg });
  return R;
}
const post = (text, extra = {}) => ({ chatId: '-1001', id: 1, date: Date.now(), text, urls: [], ...extra });

// ------------------------------------------------------------------ pure
test('extractMints: text, links, pump addresses; ignores SOL/USDC and junk; dedupes', () => {
  assert.deepEqual(extractMints(`🚀 new gem CA: ${MINT} buy now`), [MINT]);
  assert.deepEqual(extractMints('chart', [`https://dexscreener.com/solana/${PUMP}`]), [PUMP]);
  assert.deepEqual(extractMints(`${MINT} again ${MINT}`, [`https://axiom.trade/meme/${MINT}`]), [MINT]);
  assert.deepEqual(extractMints(`${SOL_MINT} EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`), []);
  assert.deepEqual(extractMints('0x6982508145454ce325ddbe47a25d4ec3d2311933 ethereum 1111'), []);
  assert.deepEqual(extractMints(`${MINT} and ${MINT2}`), [MINT, MINT2]);
});

test('decideExit: stop loss, full and partial take profit, trailing stop after the target', () => {
  const cfg = { tpPct: 50, slPct: 25, partialPct: 50, trailPct: 20 };
  const p = { cost: 1000n, tpDone: false, peakValue: null };
  assert.equal(decideExit(p, 1100n, cfg), null);
  assert.equal(decideExit(p, 740n, cfg).reason, 'STOP_LOSS');
  const tp = decideExit(p, 1500n, cfg);
  assert.equal(tp.reason, 'TAKE_PROFIT_PARTIAL'); assert.equal(tp.fraction, 0.5);
  assert.equal(decideExit(p, 1500n, { ...cfg, partialPct: 100 }).reason, 'TAKE_PROFIT');
  assert.equal(decideExit(p, 1500n, { ...cfg, partialPct: 0 }).fraction, 1);
  const after = { cost: 500n, tpDone: true, peakValue: 1000n };
  assert.equal(decideExit(after, 850n, cfg), null);
  assert.equal(decideExit(after, 790n, cfg).reason, 'TRAILING_STOP');
  assert.equal(decideExit(p, null, cfg), null);
});

test('valueLamports converts a USD price into lamports', () => {
  assert.equal(valueLamports(2_000_000n, 6, 0.5, 100), 10_000_000n); // 2 tokens * $0.5 / $100 = 0.01 SOL
  assert.equal(valueLamports(1n, null, 1, 100), null);
});

test('clampCfg: bounds, hard cap, unknown keys and bad channels are refused', () => {
  const { cfg, rejected } = clampCfg({}, { sizeSol: 50, tpPct: 1, slPct: 999, bogus: 1, channels: [{ id: 'abc' }, { id: '-100123', title: 'x\u0000y' }] });
  assert.equal(cfg.sizeSol, HARD_CAP_SOL); assert.equal(cfg.tpPct, BOUNDS.tpPct[0]); assert.equal(cfg.slPct, BOUNDS.slPct[1]);
  assert.deepEqual(cfg.channels, [{ id: '-100123', title: 'xy' }]);
  assert.ok(rejected.some((r) => /bogus/.test(r)) && rejected.some((r) => /numeric id/.test(r)));
  assert.ok(clampCfg({}, { sizeSol: '0.1' }).rejected.length === 1, 'strings are not numbers');
  assert.ok(clampCfg({}, { env: 'mainnet' }).rejected.length === 1);
});

test('armCheck and sessionAllows', () => {
  const base = { cfg: { env: 'live', sizeSol: 0.1 }, wallet: {}, adapter: { ready: true, t: Date.now() }, killed: false, balanceLamports: 1_000_000_000n, req: { budgetSol: 0.5, maxTrades: 3 } };
  assert.deepEqual(armCheck(base), []);
  assert.match(armCheck({ ...base, cfg: { env: 'paper', sizeSol: 0.1 } })[0], /LIVE/);
  assert.match(armCheck({ ...base, adapter: { ready: true, t: Date.now() - 25 * 3600e3 } })[0], /self-test/);
  assert.match(armCheck({ ...base, killed: true })[0], /kill/);
  assert.match(armCheck({ ...base, balanceLamports: 100_000_000n })[0], /needs/);
  assert.match(armCheck({ ...base, req: { budgetSol: 0.05, maxTrades: 3 } })[0], /larger than the budget/);
  assert.match(armCheck({ ...base, req: { budgetSol: 20, maxTrades: 3 } })[0], /10 SOL/);
  const sess = { expiresAt: Date.now() + 1e6, trades: 0, maxTrades: 2, budget: 200_000_000n, spent: 0n };
  assert.equal(sessionAllows(sess, { sizeSol: 0.1 }), null);
  assert.match(sessionAllows({ ...sess, spent: 150_000_000n }, { sizeSol: 0.1 }), /budget/);
  assert.match(sessionAllows({ ...sess, trades: 2 }, { sizeSol: 0.1 }), /limit/);
  assert.match(sessionAllows(null, { sizeSol: 0.1 }), /not armed/);
});

// ------------------------------------------------------------------ paper path
test('paper: a post in a watched channel is bought once; other channels, repeats and old posts are not', async () => {
  const R = rig();
  assert.equal(await R.s.onMessage(post('gm', { chatId: '-999' })), 'IGNORED');
  assert.equal(await R.s.onMessage(post('no address here')), 'NO_ADDRESS');
  assert.equal(await R.s.onMessage(post(`CA ${MINT}`)), 'BOUGHT');
  assert.equal(await R.s.onMessage(post(`CA ${MINT} 🚀`)), 'DUPLICATE');
  assert.equal(R.s.positions.length, 1);
  assert.equal(R.s.positions[0].symbol, 'TEST');
  assert.equal(R.s.positions[0].channel, 'Calls');
  assert.equal(await R.s.onMessage(post(`late ${MINT2}`, { date: Date.now() - 10 * 60e3 })), 'SKIPPED');
  assert.equal(await R.s.onMessage(post(`${PUMP} and ${MINT2}`)), 'AMBIGUOUS');
  assert.equal(R.swap.calls.buy, 0, 'paper never calls the live swap');
});

test('paper: switched off, kill switch and position limit skip the buy', async () => {
  const R = rig({ cfg: { enabled: false } });
  assert.equal(await R.s.onMessage(post(MINT)), 'SKIPPED');
  const K = rig(); K.killed = true;
  assert.equal(await K.s.onMessage(post(MINT)), 'SKIPPED');
  const M = rig({ cfg: { maxOpen: 1 } });
  assert.equal(await M.s.onMessage(post(MINT)), 'BOUGHT');
  assert.equal(await M.s.onMessage(post(MINT2)), 'SKIPPED');
});

test('safety: an unsafe token is not bought; a feed error is not evidence and can be retried', async () => {
  const R = rig({ data: fakeData({ safe: false }) });
  assert.equal(await R.s.onMessage(post(MINT)), 'UNSAFE');
  assert.match(R.s.feed[0].reason, /freeze/);
  const T = rig({ data: fakeData({ transient: true }) });
  assert.equal(await T.s.onMessage(post(MINT)), 'TRANSIENT');
  assert.equal(T.s.seen.has(MINT), false, 'a transient failure must not blacklist the token');
});

test('paper exits: half at the target, the rest on the trailing stop; stop loss closes the whole position', async () => {
  const R = rig();
  await R.s.onMessage(post(MINT));
  R.data.px = 1.6; await R.s.tick();
  const p = R.s.positions[0];
  assert.equal(p.tpDone, true); assert.equal(p.exits[0].reason, 'TAKE_PROFIT_PARTIAL');
  R.data.px = 2.2; await R.s.tick();
  assert.equal(R.s.positions.length, 1, 'rides higher');
  R.data.px = 1.7; await R.s.tick();
  assert.equal(R.s.positions.length, 0); assert.equal(R.s.closed[0].exitReason, 'TRAILING_STOP');
  assert.ok(R.s.closed[0].pnlSol > 0);
  const L = rig();
  await L.s.onMessage(post(MINT));
  L.data.px = 0.7; await L.s.tick();
  assert.equal(L.s.closed[0].exitReason, 'STOP_LOSS'); assert.ok(L.s.closed[0].pnlSol < 0);
});

test('a take-profit is confirmed on the executable quote before selling', async () => {
  const R = rig({ cfg: { partialPct: 100 } });
  await R.s.onMessage(post(MINT));
  const p = R.s.positions[0];
  R.data.px = 1.0;                                   // the price feed says +60%, the quote says flat
  const realPrices = R.data.prices; R.data.prices = async (m) => { const x = await realPrices(m); x.set(MINT, { usd: 160, decimals: 6 }); return x; };
  await R.s.tick();
  assert.equal(R.s.positions.length, 1, 'not sold below target'); assert.equal(p.exits.length, 0);
});

// ------------------------------------------------------------------ live path
test('live: skipped until armed; arming is person-only and checked; buys spend the session budget', async () => {
  const R = rig({ cfg: { env: 'live', sizeSol: 0.1 } });
  assert.equal(await R.s.onMessage(post(MINT)), 'SKIPPED');
  assert.match(R.s.feed[0].reason, /not armed/);
  assert.equal((await R.s.arm({ budgetSol: 0.2, maxTrades: 5 }, 'agent')).ok, false);
  assert.equal((await R.s.arm({ budgetSol: 0.2, maxTrades: 5 })).ok, true);
  assert.equal(await R.s.onMessage(post(MINT2)), 'BOUGHT');
  assert.equal(await R.s.onMessage(post(PUMP)), 'BOUGHT');
  assert.equal(R.s.session.trades, 2);
  const third = 'So11111111111111111111111111111111111111111';
  assert.notEqual(third, SOL_MINT);
  assert.equal(await R.s.onMessage(post('HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH')), 'SKIPPED');
  assert.equal(R.s.session, null, 'budget used: disarmed');
  assert.equal(R.swap.calls.buy, 2);
  assert.ok(R.audits.some(([w]) => w === 'snipe-arm'));
});

test('live: not available in the headless runner, nor without a wallet or a recent self-test', async () => {
  const data = fakeData();
  const H = new CalloutSniper({ store: memStore(), desk: fakeDesk(data), liveAllowed: false });
  H.configure({ env: 'live' });
  assert.match((await H.arm({ budgetSol: 1, maxTrades: 1 })).reason, /paper only/);
  const W = rig({ desk: fakeDesk(data, { wallet: false }), cfg: { env: 'live' } });
  assert.match((await W.s.arm({ budgetSol: 1, maxTrades: 1 })).reason, /wallet/);
  const A = rig({ desk: fakeDesk(data, { adapterOk: false }), cfg: { env: 'live' } });
  assert.match((await A.s.arm({ budgetSol: 1, maxTrades: 1 })).reason, /self-test/);
});

test('live: an unknown buy outcome is never re-sent and is reconciled from the token balance', async () => {
  const swap = fakeSwap({ buy: [{ ok: false, uncertain: true, error: 'timeout' }], sell: [] });
  const R = rig({ cfg: { env: 'live', sizeSol: 0.1 }, swap });
  await R.s.arm({ budgetSol: 1, maxTrades: 5 });
  assert.equal(await R.s.onMessage(post(MINT)), 'UNKNOWN');
  assert.equal(R.s.positions[0].status, 'UNKNOWN');
  await R.s.tick(); await R.s.tick();
  assert.equal(swap.calls.buy, 1, 'never re-sent');
  R.data.balances.set(MINT, 90_000n);
  await R.s.tick();
  assert.equal(R.s.positions[0].status, 'OPEN'); assert.equal(R.s.positions[0].tokens, 90_000n);
});

test('live: a definite buy failure refunds the session slot', async () => {
  const swap = fakeSwap({ buy: [{ ok: false, uncertain: false, error: 'price moved' }], sell: [] });
  const R = rig({ cfg: { env: 'live', sizeSol: 0.1 }, swap });
  await R.s.arm({ budgetSol: 1, maxTrades: 5 });
  assert.equal(await R.s.onMessage(post(MINT)), 'FAILED');
  assert.equal(R.s.positions.length, 0); assert.equal(R.s.session.trades, 0); assert.equal(R.s.session.spent, 0n);
});

test('live: one sell path per position; an unknown sell is not re-sent and is reconciled', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const calls = { buy: 0, sell: 0 };
  const swap = () => ({
    async buy(m, l) { calls.buy++; return { ok: true, sig: 'B', inAmount: l, outAmount: l / 1000n }; },
    async sell() { calls.sell++; await gate; return { ok: false, uncertain: true, error: 'timeout' }; },
  });
  const R = rig({ cfg: { env: 'live', sizeSol: 0.1 }, swap });
  await R.s.arm({ budgetSol: 1, maxTrades: 5 });
  await R.s.onMessage(post(MINT));
  const p = R.s.positions[0];
  const a = R.s.sellNow(p.id), b = R.s.sellNow(p.id);
  release();
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(calls.sell, 1, 'the second sell waited on the lock and did not send');
  assert.ok(!ra.ok && !rb.ok);
  assert.equal(p.status, 'UNKNOWN');
  await R.s.tick();
  assert.equal(calls.sell, 1, 'unknown sell never re-sent');
  R.data.balances.set(MINT, 0n);
  await R.s.tick();
  assert.equal(R.s.positions.length, 0); assert.match(R.s.closed[0].exitReason, /reconciled/);
});

test('person-only: settings, manual sells and flatten refuse anyone else', async () => {
  const R = rig();
  assert.equal(R.s.configure({ sizeSol: 1 }, 'agent').ok, false);
  assert.equal((await R.s.sellNow('x', 'agent')).ok, false);
  assert.equal((await R.s.flatten('paper', 'agent')).ok, false);
  await R.s.onMessage(post(MINT));
  assert.equal((await R.s.flatten('paper')).count, 1);
  assert.equal(R.s.positions.length, 0);
});

test('switching to paper disarms; settings and positions survive a restart, the armed session does not', async () => {
  const store = memStore(), data = fakeData(), desk = fakeDesk(data);
  const a = new CalloutSniper({ store, desk, swapFactory: fakeSwap({ buy: [], sell: [] }) });
  a.configure({ enabled: true, env: 'live', sizeSol: 0.1, channels: [{ id: '-1001', title: 'Calls' }] });
  await a.arm({ budgetSol: 1, maxTrades: 2 });
  await a.onMessage(post(MINT));
  a.flush();
  const b = new CalloutSniper({ store, desk });
  assert.equal(b.session, null); assert.equal(b.cfg.sizeSol, 0.1); assert.equal(b.positions.length, 1); assert.equal(typeof b.positions[0].cost, 'bigint');
  assert.equal(b.seen.has(MINT), true);
  a.configure({ env: 'paper' });
  assert.equal(a.session, null);
});

// ------------------------------------------------------------------ telegram
test('Telegram: only picked channels reach the sniper; link entities and URL buttons are read', async () => {
  const got = [];
  const tg = new TgListener({ getSecret: () => null, onMessage: (m) => got.push(m), saveSession: () => {}, watch: () => new Set(['-1001']) });
  await tg.handle({ chatId: -1002n, message: { message: MINT, date: 1 } });
  await tg.handle({ chatId: -1001n, message: { message: 'buy', date: 1700000000, entities: [{ url: `https://pump.fun/coin/${PUMP}` }], replyMarkup: { rows: [{ buttons: [{ url: 'https://x.io' }, { text: 'no url' }] }] } } });
  assert.equal(got.length, 1);
  assert.deepEqual(got[0].urls, [`https://pump.fun/coin/${PUMP}`, 'https://x.io']);
  assert.equal(got[0].date, 1700000000 * 1000);
  assert.deepEqual(messageParts(null), { text: '', urls: [] });
  assert.equal(tg.status().hasKeys, false);
  assert.match((await tg.sendCode('07700')).reason, /international/);
  assert.match((await tg.verify('12345')).reason, /code first/);
});

test('Telegram: a successful login hands the session to main, never keeps it in status', async () => {
  const saved = [];
  class Client {
    constructor() { this.session = { save: () => 'SESSION-STRING' }; }
    async connect() {} async disconnect() {} async destroy() {}
    async sendCode() { return { phoneCodeHash: 'h' }; }
    async invoke() { return {}; }
  }
  const lib = { TelegramClient: Client, StringSession: class {}, NewMessage: class {}, Api: { auth: { SignIn: class { constructor(o) { Object.assign(this, o); } } } } };
  const tg = new TgListener({ getSecret: (n) => ({ tgApiId: '123', tgApiHash: 'a'.repeat(32) })[n], onMessage: () => {}, saveSession: (s) => saved.push(s), lib });
  assert.equal((await tg.sendCode('+447700900123')).ok, true);
  assert.equal((await tg.verify('12345')).ok, true);
  assert.deepEqual(saved, ['SESSION-STRING']);
  assert.ok(!JSON.stringify(tg.status()).includes('SESSION'));
});

// ------------------------------------------------------------------ main validation
test('main: sniper channels are validated; the Telegram session cannot be set from the window', () => {
  assert.equal(validateInvoke({ ch: 'snipe:config', arg: { tpPct: 80, channels: [{ id: '-1001', title: 'x' }] } }).ok, true);
  assert.equal(validateInvoke({ ch: 'snipe:config', arg: { sizeSol: 5 } }).ok, false);
  assert.equal(validateInvoke({ ch: 'snipe:config', arg: { liveAuthorized: true } }).ok, false);
  assert.equal(validateInvoke({ ch: 'snipe:arm', arg: { budgetSol: 0.5, maxTrades: 3 } }).ok, true);
  assert.equal(validateInvoke({ ch: 'snipe:arm', arg: { budgetSol: 50, maxTrades: 3 } }).ok, false);
  assert.equal(validateInvoke({ ch: 'tg:verify', arg: { code: '12a45' } }).ok, false);
  assert.equal(validateInvoke({ ch: 'tg:code', arg: { phone: '+447700900123' } }).ok, true);
  assert.equal(validateInvoke({ ch: 'keys:set', arg: { name: 'tgSession', value: 'abc' } }).ok, false);
  assert.equal(validateInvoke({ ch: 'keys:set', arg: { name: 'tgSession', value: '' } }).ok, true);
  assert.equal(validateInvoke({ ch: 'keys:set', arg: { name: 'tgApiHash', value: 'z'.repeat(32) } }).ok, false);
  assert.equal(validateInvoke({ ch: 'keys:set', arg: { name: 'tgApiId', value: '1234567' } }).ok, true);
});

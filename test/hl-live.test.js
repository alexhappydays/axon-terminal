'use strict';
// Hyperliquid adapter and the news trader's live path, against a mock exchange (no network).
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../engine/hl/sign');
const { HyperliquidLive } = require('../engine/hl/live');
const { NewsTrader, NEWS_GATE } = require('../engine/newstrade/trader');
const { trackRecord, GATE } = require('../engine/trackrecord');

const KEY = '0x0123456789012345678901234567890123456789012345678901234567890123';
const ACCOUNT = '0x1111111111111111111111111111111111111111';
const NOW = 1_800_000_000_000;

/** Minimal Hyperliquid mock: records every /exchange body and verifies its signature. */
function mockHL({ exchangeFail = null, accountValue = 1000, positions = [], entry = 'filled', orderStatusSeq = null } = {}) {
  const ex = [], info = [];
  const open = [];
  let statusCalls = 0;
  const request = async ({ url, body, retries }) => {
    const net = url.includes('testnet') ? 'testnet' : 'mainnet';
    if (url.endsWith('/info')) {
      info.push(body.type);
      if (body.type === 'meta') return { data: { universe: [{ name: 'BTC', szDecimals: 5, maxLeverage: 40 }, { name: 'ETH', szDecimals: 4, maxLeverage: 25 }, { name: 'SOL', szDecimals: 2, maxLeverage: 20 }] } };
      if (body.type === 'clearinghouseState') return { data: { marginSummary: { accountValue: String(accountValue) }, withdrawable: String(accountValue), assetPositions: positions.map((p) => ({ position: p })) } };
      if (body.type === 'allMids') return { data: { BTC: '100000', ETH: '4000', SOL: '200' } };
      if (body.type === 'frontendOpenOrders') return { data: open };
      if (body.type === 'orderStatus') { statusCalls++; const s = orderStatusSeq ? orderStatusSeq(statusCalls) : (open.find((o) => o.cloid === body.oid) ? { status: 'order', order: { status: 'open' } } : { status: 'unknownOid' }); return { data: s }; }
      throw new Error(`unexpected info ${body.type}`);
    }
    assert.equal(retries, 0, 'exchange actions are never retried by the transport');
    ex.push({ net, body });
    const signer = H.recoverL1Signer(body.action, body.signature, null, body.nonce, body.expiresAfter, net === 'mainnet');
    assert.equal(signer, H.addressOf(KEY), 'signed by the API wallet');
    assert.equal(body.expiresAfter - body.nonce, 30e3, 'expires 30 s after signing');
    if (exchangeFail) { const e = exchangeFail(body); if (e) throw e; }
    const a = body.action;
    if (a.type === 'order') {
      const statuses = a.orders.map((o, i) => {
        if (i > 0) return 'waitingForTrigger';
        if (o.t.limit && o.t.limit.tif === 'Alo') { open.push({ coin: 'BTC', oid: 7, cloid: o.c }); return { resting: { oid: 7 } }; }
        return entry === 'filled' ? { filled: { totalSz: o.s, avgPx: o.p, oid: 9 } } : { error: 'Order could not immediately match' };
      });
      return { data: { status: 'ok', response: { type: 'order', data: { statuses } } } };
    }
    if (a.type === 'cancelByCloid') { const i = open.findIndex((o) => o.cloid === a.cancels[0].cloid); if (i >= 0) open.splice(i, 1); }
    return { data: { status: 'ok', response: { type: a.type } } };
  };
  return { request, ex, info, open };
}
const adapter = (m, now = () => NOW) => new HyperliquidLive({ getKey: () => KEY, getAccount: () => ACCOUNT, request: m.request, now });

test('testnet validation: reads, sets isolated leverage, places a resting order, finds it by cloid, cancels it', async () => {
  const m = mockHL();
  const r = await adapter(m).validate();
  assert.equal(r.ok, true, JSON.stringify(r.steps));
  assert.deepEqual(r.steps.map((s) => s.ok), [true, true, true, true, true, true, true]);
  assert.ok(m.ex.every((x) => x.net === 'testnet'), 'validation never touches mainnet');
  const lev = m.ex.find((x) => x.body.action.type === 'updateLeverage');
  assert.equal(lev.body.action.isCross, false, 'isolated margin');
  const o = m.ex.find((x) => x.body.action.type === 'order').body.action.orders[0];
  assert.equal(o.t.limit.tif, 'Alo'); assert.ok(Number(o.p) <= 50000, 'far below the market: cannot fill');
  assert.equal(m.open.length, 0, 'nothing left open');
  const empty = await adapter(mockHL({ accountValue: 0 })).validate();
  assert.equal(empty.ok, false); assert.match(empty.error, /faucet/);
});

test('bracket order: IOC entry within slippage plus reduce-only stop and take-profit in ONE action', async () => {
  const m = mockHL();
  const r = await adapter(m).placeBracket('mainnet', { coin: 'SOL', side: 'long', sz: 1.239, refPx: 200, slippagePct: 0.5, stopPx: 196, tpPx: 208, cloid: H.cloidFrom('x') });
  assert.equal(r.status, 'filled');
  const a = m.ex[0].body.action;
  assert.equal(a.grouping, 'normalTpsl'); assert.equal(a.orders.length, 3);
  const [e, sl, tp] = a.orders;
  assert.equal(e.b, true); assert.equal(e.t.limit.tif, 'Ioc'); assert.equal(e.p, '201'); assert.equal(e.s, '1.23', 'size rounded DOWN to szDecimals'); assert.equal(e.c, H.cloidFrom('x'));
  assert.equal(sl.b, false); assert.equal(sl.r, true); assert.deepEqual(sl.t.trigger, { isMarket: true, triggerPx: '196', tpsl: 'sl' });
  assert.equal(tp.b, false); assert.equal(tp.r, true); assert.equal(tp.t.trigger.tpsl, 'tp');
  await assert.rejects(() => adapter(mockHL()).placeBracket('mainnet', { coin: 'SOL', side: 'long', sz: 0.04, refPx: 200, stopPx: 196, tpPx: 208 }), /minimum/);
  await assert.rejects(() => adapter(mockHL()).placeBracket('mainnet', { coin: 'SOL', side: 'short', sz: 1, refPx: 200, stopPx: 196, tpPx: 208 }), /wrong side/);
});

test('unknown outcome: the order is NEVER re-sent; it is resolved by client order id', async () => {
  const boom = Object.assign(new Error('socket hang up'), { status: undefined });
  const m = mockHL({ exchangeFail: (b) => (b.action.type === 'order' ? boom : null), orderStatusSeq: (n) => (n < 3 ? { status: 'unknownOid' } : { status: 'order', order: { status: 'filled' } }) });
  const a = adapter(m);
  const cloid = H.cloidFrom('y');
  const e = await a.placeBracket('mainnet', { coin: 'BTC', side: 'long', sz: 0.001, refPx: 100000, stopPx: 99000, tpPx: 102000, cloid }).catch((x) => x);
  assert.equal(e.definite, false); assert.ok(e.expiresAfter > NOW);
  const u = await a.resolveUnknown('mainnet', cloid, e.expiresAfter, { sleep: async () => {} });
  assert.equal(u.known, true); assert.equal(u.order.status, 'filled');
  assert.equal(m.ex.filter((x) => x.body.action.type === 'order').length, 1, 'sent exactly once');
  const four = Object.assign(new Error('422'), { status: 422 });
  const e2 = await adapter(mockHL({ exchangeFail: () => four })).setLeverage('mainnet', 'BTC', 3).catch((x) => x);
  assert.equal(e2.definite, true, 'a 4xx is a definite refusal');
});

/* ------------------------------------------------------------------ news trader live path */
function liveRig({ ready = true, m = mockHL(), killed = false } = {}) {
  const clock = { t: NOW };
  const mem = new Map();
  const store = { load: (k, d) => (mem.has(k) ? mem.get(k) : d), save: (k, v) => mem.set(k, JSON.parse(JSON.stringify(v))) };
  const readiness = { available: ready, blockers: ready ? [] : ['no strategy has passed'], limits: { maxPositions: 1, capUsd: 200 }, strategies: ['newsflash'] };
  const alerts = [];
  const tr = new NewsTrader({ news: { on() {}, off() {} }, llm: {}, hub: { mids: () => ({}) }, exec: {}, book: { s: { positions: {} } }, store, killed: () => killed, now: () => clock.t, hl: adapter(m, () => clock.t), liveReady: () => readiness, alert: (k, t) => alerts.push(t) });
  tr.series.SOL = [{ t: NOW - 1000, p: 200 }];
  tr.cfg.mode = 'live';
  return { tr, clock, m, alerts };
}
const W = { coin: 'SOL', side: 'long', confidence: 0.9, magnitude: 'large', pipeId: 'p1' };
const PL = { stop: 196, tp: 210, stopPct: 2, takePct: 5, R: 2.5, lev: 3, holdMin: 60 };

test('live: locked gate means no proposal; an open gate gives a sized proposal inside the cap', async () => {
  const locked = liveRig({ ready: false });
  const w1 = { ...W };
  await locked.tr.proposeLive(w1, PL, 200, NOW, 'headline');
  assert.equal(locked.tr.live.proposals.length, 0); assert.match(w1.liveNote, /locked/);

  const R = liveRig();
  await R.tr.proposeLive({ ...W }, PL, 200, NOW, 'SEC approves SOL ETFs');
  const p = R.tr.live.proposals[0];
  assert.ok(p, 'proposal created');
  assert.ok(p.margin <= 200 + 1e-9, 'isolated margin within the $200 cap');
  assert.ok(Math.abs(p.risk - 5) < 1e-6, '0.5% of a $1,000 account at the stop');
  assert.ok(Math.abs(p.notional - 250) < 1e-6);
  assert.match(R.alerts[0], /APPROVE\? LIVE LONG SOL 3x/);
});

test('live approval: only you; expired or drifted proposals are refused; an approved one sends ONE bracket', async () => {
  const R = liveRig();
  await R.tr.proposeLive({ ...W }, PL, 200, NOW, 'h');
  const id = R.tr.live.proposals[0].id;
  assert.equal((await R.tr.decideLive(id, true, 'agent')).ok, false);
  R.tr.series.SOL.push({ t: NOW + 1000, p: 202.5 });                  // 1.25% > half of the 2% stop
  const drift = await R.tr.decideLive(id, true, 'user');
  assert.equal(drift.ok, false); assert.match(drift.reason, /moved/);
  assert.equal(R.m.ex.length, 0, 'nothing sent');

  const S = liveRig();
  await S.tr.proposeLive({ ...W }, PL, 200, NOW, 'h');
  S.clock.t = NOW + 91e3;
  assert.match((await S.tr.decideLive(S.tr.live.proposals[0].id, true, 'user')).reason, /expired/);

  const T = liveRig();
  await T.tr.proposeLive({ ...W }, PL, 200, NOW, 'h');
  const ok = await T.tr.decideLive(T.tr.live.proposals[0].id, true, 'user');
  assert.equal(ok.ok, true, ok.reason);
  assert.deepEqual(T.m.ex.map((x) => x.body.action.type), ['updateLeverage', 'order']);
  assert.ok(T.m.ex.every((x) => x.net === 'mainnet'));
  assert.ok(T.tr.live.open.SOL, 'tracked for the time stop');
  assert.equal(T.tr.live.proposals.length, 0);
});

test('live time stop closes the position on the exchange; a position closed by its stop is just forgotten', async () => {
  const m = mockHL({ positions: [{ coin: 'SOL', szi: '1.25', entryPx: '200', leverage: { value: 3 }, unrealizedPnl: '1', marginUsed: '83' }] });
  const R = liveRig({ m });
  R.tr.live.open.SOL = { openedAt: NOW - 61 * 60e3, holdMin: 60 };
  await R.tr.manageLive(NOW);
  const close = m.ex.find((x) => x.body.action.type === 'order');
  assert.ok(close && close.body.action.orders[0].r === true && close.body.action.orders[0].b === false, 'reduce-only sell of the long');
  assert.equal(R.tr.live.open.SOL, undefined);
  const gone = liveRig();
  gone.tr.live.open.SOL = { openedAt: NOW - 5 * 60e3, holdMin: 60 };
  await gone.tr.manageLive(NOW);
  assert.equal(gone.tr.live.open.SOL, undefined);
  assert.equal(gone.m.ex.length, 0);
});

test('the news trader uses the shorter record you chose; other books keep the standard gate', () => {
  assert.deepEqual([NEWS_GATE.minDays, NEWS_GATE.minTrades, NEWS_GATE.minProfitFactor, NEWS_GATE.maxDrawdownPct], [7, 20, 1.2, 15]);
  const book = { s: { start: 1000, trades: [], curve: [], positions: {} }, equity: () => 1000 };
  const tr = trackRecord({ newsflash: book, trend: book }, [['newsflash', 'f', 'News'], ['trend', 'f', 'Trend']], { now: NOW, gates: { newsflash: NEWS_GATE } });
  const need = (id) => tr.rows.find((r) => r.id === id).gate.checks.find((c) => c.id === 'trades').need;
  assert.equal(need('newsflash'), '20+'); assert.equal(need('trend'), `${GATE.minTrades}+`);
});

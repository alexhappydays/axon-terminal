// Shared helpers for the risk-track tests (also a test file itself: it checks the recorded fixtures).
// Market state is built from real Hyperliquid responses recorded in test/fixtures/risk-*.json
// (meta with marginTables, metaAndAssetCtxs, l2Book snapshots, 1h candles, fundingHistory).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Store } = require('../engine/store');
const { Audit } = require('../engine/audit');
const { Control } = require('../engine/control');
const { RiskEngine } = require('../engine/risk');
const { Paper } = require('../engine/paper');
const { ExecutionEngine } = require('../engine/execution');

const FX = path.join(__dirname, 'fixtures');
const fx = (name) => JSON.parse(fs.readFileSync(path.join(FX, name), 'utf8'));
const META = fx('risk-meta.json').data;
const CTX = fx('risk-ctx.json').coins;
const BOOKS = fx('risk-l2book.json').books;
const CANDLES = fx('risk-candles-1h.json').candles;
const FUNDING = fx('risk-funding.json');

const tmpDirs = [];
function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-risk-'));
  tmpDirs.push(d);
  return d;
}
process.on('exit', () => { for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

// Real book -> { bids: [[px, qty]], asks, t }
function bookOf(coin, t) {
  const b = BOOKS[coin];
  if (!b) return null;
  const lv = (side) => side.map((l) => [Number(l.px), Number(l.sz)]);
  return { bids: lv(b.levels[0]), asks: lv(b.levels[1]), t };
}
const bookMid = (coin) => { const b = BOOKS[coin]; return (Number(b.levels[0][0].px) + Number(b.levels[1][0].px)) / 2; };

// Wilder ATR(14) on real 1h candles, as % of the last close (closed bars only).
function atrPct(coin) {
  const k = CANDLES[coin].slice(0, -1).map((c) => ({ h: +c.h, l: +c.l, c: +c.c }));
  let atr = null;
  for (let i = 1; i < k.length; i++) {
    const tr = Math.max(k[i].h - k[i].l, Math.abs(k[i].h - k[i - 1].c), Math.abs(k[i].l - k[i - 1].c));
    atr = i <= 14 ? (atr == null ? tr : atr + (tr - atr) / i) : atr + (tr - atr) / 14;
  }
  return atr / k[k.length - 1].c * 100;
}

// A full paper desk on a temp data folder: store, audit, control, risk, books, execution.
function makeDesk({ t0 = Date.UTC(2026, 11, 3, 12, 0, 0), settings = {}, books = ['lead'], equity = 10000, corr = null } = {}) {
  const dir = tmpDir();
  const clock = { t: t0 };
  const now = () => clock.t;
  const store = new Store(dir, null, { backupEveryMs: 0 });
  const audit = new Audit(dir, { now });
  const control = new Control({ store, audit, now });
  const market = {
    meta: META,
    mids: {}, ctx: {}, feeds: [{ id: 'hl-ws', name: 'Hyperliquid WS', kind: 'ws', state: 'live' }],
    books: {},
    corr: corr || null,
    atr: {},
  };
  const setPrices = (t = clock.t) => {
    for (const c of Object.keys(BOOKS)) {
      market.mids[c] = market.mids[c] && market.mids[c].fixed ? market.mids[c] : { p: bookMid(c), t };
      market.ctx[c] = { volUsd: Number(CTX[c].ctx.dayNtlVlm), fundingHr: Number(CTX[c].ctx.funding), maxLev: CTX[c].meta.maxLeverage, t };
      market.books[c] = bookOf(c, t);
      market.atr[c] = atrPct(c);
    }
  };
  setPrices();
  const getMarket = () => ({
    meta: market.meta, mids: market.mids, ctx: market.ctx, feeds: market.feeds,
    book: (a) => market.books[a] || null,
    corr: market.corr,
    atr1h: (a) => (market.atr[a] == null ? null : { pct: market.atr[a], t: clock.t }),
  });
  const S = { ...settings };
  const risk = new RiskEngine({ getSettings: () => S, getMarket, audit, control, now, log: () => {} });
  const ledgers = {};
  for (const id of books) ledgers[id] = new Paper(store, equity, id === 'lead' ? 'paper' : 'paper-' + id);
  const exec = new ExecutionEngine({ risk, audit, getMids: () => market.mids, books: ledgers, settings: () => S, leadId: books[0], now });
  risk.getBooks = () => ledgers;
  const desk = { dir, clock, now, store, audit, control, risk, books: ledgers, exec, market, settings: S, setPrices };
  // Advance time and refresh prices (all stay "fresh").
  desk.advance = (ms) => { clock.t += ms; setPrices(); };
  desk.price = (coin, p) => { market.mids[coin] = { p, t: clock.t }; };
  desk.tick = () => exec.tick();
  return desk;
}

let seq = 0;
// A sane intent near the real book: stop at k x ATR, target at rr x stop distance.
function intentFor(desk, coin, side = 'long', o = {}) {
  const mid = desk.market.mids[coin].p;
  const atr = desk.market.atr[coin] / 100;
  const dir = side === 'long' ? 1 : -1;
  const stopDist = (o.stopAtr ?? 2) * atr;
  const entryPx = o.type === 'limit' ? (o.limit ?? mid * (1 - dir * 0.0005)) : null;
  const ref = entryPx || mid;
  return {
    id: o.id || `T${Date.now().toString(36)}${(++seq).toString(36)}`, t: desk.clock.t, env: o.env || 'paper', strategyId: o.strategyId || 'lead', agentIds: o.agentIds || ['A09', 'A06'],
    asset: coin, side, entry: { type: o.type || 'market', price: entryPx }, stop: o.stop ?? ref * (1 - dir * stopDist), targets: o.targets || [ref * (1 + dir * stopDist * (o.rr ?? 3))],
    invalidation: { price: ref * (1 - dir * stopDist), rule: 'close beyond' }, lev: o.lev ?? 3, confidence: o.confidence ?? 0.8, rationale: 'test', evidence: ['fixture'], horizonH: o.horizonH ?? 8,
  };
}

module.exports = { fx, META, CTX, BOOKS, CANDLES, FUNDING, tmpDir, bookOf, bookMid, atrPct, makeDesk, intentFor };

if (require.main === module) {
  const test = require('node:test');
  const assert = require('node:assert');
  test('recorded fixtures are real Hyperliquid responses with the fields the risk engine reads', () => {
    assert.ok(Array.isArray(META.universe) && META.universe.length > 100);
    assert.ok(META.marginTables.some(([id]) => id === 56));
    for (const c of ['BTC', 'ETH', 'SOL', 'OP', 'DOGE', 'HYPE', 'ATOM']) {
      assert.ok(Number(CTX[c].ctx.dayNtlVlm) > 0, c);
      assert.ok(BOOKS[c].levels[0].length && BOOKS[c].levels[1].length, c);
      assert.ok(CANDLES[c].length > 20, c);
      assert.ok(atrPct(c) > 0 && atrPct(c) < 20, c);
    }
    assert.ok(FUNDING.BTC.length >= 40 && FUNDING.BTC.every((r) => r.time % 3600e3 < 1000));
  });
}

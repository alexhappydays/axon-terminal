// Integration fixes in the renderer shell (found while running the real app end to end).
import test from 'node:test';
import assert from 'node:assert/strict';

// app.js is imported first, without a DOM, so its main() does not run here.
const { wireMarketInterest } = await import('../renderer/app.js');
const { bus } = await import('../renderer/ui/core.js');
const { normOrders } = await import('../renderer/ui/execpanel.js');

// The ?skip=1 (AXON_SKIP_WELCOME) start: boot.js finds #boot, removes it at once, and every later
// lookup of a loading-screen element (#bEnv, #bHint, ...) misses.
let bootRemoved = false;
const bootEl = { remove() { bootRemoved = true; }, addEventListener() {} };
const appEl = { classList: { add() {}, remove() {} } };
globalThis.document = { getElementById: (id) => (id === 'boot' ? (bootRemoved ? null : bootEl) : id === 'app' ? appEl : null), querySelector: () => null };
globalThis.location = { search: '?skip=1' };
await import('../renderer/boot.js');

test('boot.js: a snapshot after the loading screen is gone does not throw (no #bEnv)', () => {
  assert.equal(bootRemoved, true, 'the skip path removed the loading screen');
  const errors = [];
  const orig = console.error;
  console.error = (...a) => errors.push(a.map(String).join(' '));
  try { bus.emit('snapshot', { env: { env: 'paper' }, settings: { name: '' }, boot: [] }); }
  finally { console.error = orig; }
  assert.deepEqual(errors, [], 'the bus caught no listener error');
});

function fakeBus() {
  const m = new Map();
  return {
    on(t, fn) { if (!m.has(t)) m.set(t, new Set()); m.get(t).add(fn); return () => m.get(t).delete(fn); },
    emit(t, d) { for (const fn of m.get(t) || []) fn(d); },
    count(t) { return (m.get(t) || new Set()).size; },
  };
}
const tick = (ms) => new Promise((r) => setTimeout(r, ms));

test('wireMarketInterest: visible watchlist rows -> market:watch (debounced, deduped, validated)', async () => {
  const b = fakeBus(), calls = [];
  const off = wireMarketInterest(b, async (ch, arg) => { calls.push([ch, arg]); return { ok: true }; }, { delayMs: 10 });
  b.emit('watchlist:visible', ['BTC', 'ETH']);
  b.emit('watchlist:visible', ['BTC', 'ETH', 'kPEPE', 'BTC', 'bad name', 42]);
  await tick(30);
  assert.deepEqual(calls, [['market:watch', { assets: ['BTC', 'ETH', 'kPEPE'] }]], 'only the last list within the debounce window, cleaned');
  b.emit('watchlist:visible', ['BTC', 'ETH', 'kPEPE']);
  await tick(30);
  assert.equal(calls.length, 1, 'an unchanged list is not re-sent');
  b.emit('watchlist:visible', []);
  await tick(30);
  assert.equal(calls.length, 1, 'an empty list is not sent (the engine keeps its default watch set)');
  off();
  assert.equal(b.count('watchlist:visible'), 0);
  assert.equal(b.count('selected'), 0);
});

test('wireMarketInterest: selection -> market:focus once per asset; a failed call is retried on the next selection', async () => {
  const b = fakeBus(), calls = [];
  let fail = true;
  wireMarketInterest(b, async (ch, arg) => { calls.push([ch, arg]); if (fail) throw new Error('engine starting'); return { ok: true }; }, { delayMs: 10 });
  b.emit('selected', { asset: 'BTC', key: 'hl:BTC' });
  await tick(5);
  fail = false;
  b.emit('selected', { asset: 'BTC', key: 'cb:BTC-USD' });
  b.emit('selected', { asset: 'BTC', key: 'hl:BTC' });
  b.emit('selected', { asset: 'ETH', key: 'hl:ETH' });
  b.emit('selected', null);
  b.emit('selected', { asset: '<img>' });
  await tick(5);
  assert.deepEqual(calls, [['market:focus', { asset: 'BTC' }], ['market:focus', { asset: 'BTC' }], ['market:focus', { asset: 'ETH' }]]);
});

test('orders table: a paper ledger order shows its client order id (the intent id), not the ledger sequence number', () => {
  // Engine 'orders' push is { working, recent, stats } (not an array), so rows come from the books' resting orders.
  const portfolio = { books: [{ id: 'lead', lead: true, orders: [{ id: 2, cid: 'e2e-limit-1796349939000', coin: 'ETH', side: 'long', limit: 1593.4, margin: 854, lev: 2, t: 1, expires: 2 }] }] };
  const rows = normOrders(portfolio, { working: [], recent: [], stats: {} });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'e2e-limit-1796349939000');
  assert.equal(rows[0].price, 1593.4);
});

test('markets scanner: the warming note says when sampling actually began, not when the app started', async () => {
  const { runScanner } = await import('../renderer/views/markets.js');
  const t0 = Date.UTC(2026, 11, 4, 2, 39, 48), viewOpened = t0 + 80e3, now = viewOpened + 32e3;
  const px = new Map([['BTC', [{ t: viewOpened, v: 52000 }, { t: now, v: 51990 }]]]);
  const oi = new Map([['BTC', [{ t: viewOpened, v: 1000 }, { t: now, v: 1001 }]]]);
  const r = runScanner({ px, oi, now, sessionStart: t0 });
  assert.equal(r.move.status, 'warming');
  assert.match(r.move.note, /since 02:41:08 UTC: 32s of 300s/);
  assert.match(r.oi.note, /since 02:41:08 UTC/);
});

test('settings: a stored key that cannot be decrypted shows UNREADABLE, not NOT SET (SEC-2)', async () => {
  const { keyBadge } = await import('../renderer/views/settings.js');
  const s = { keys: { anthropic: true, x: false, telegram: false }, keyStates: { anthropic: 'set', x: 'unreadable', telegram: 'missing' } };
  assert.deepEqual([keyBadge(s, 'anthropic').text, keyBadge(s, 'x').text, keyBadge(s, 'telegram').text], ['SET', 'UNREADABLE', 'NOT SET']);
  assert.equal(keyBadge(s, 'x').cls, 'bad');
  assert.equal(keyBadge(null, 'x').text, 'NOT SET');
});

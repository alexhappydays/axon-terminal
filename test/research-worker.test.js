// Research worker jobs run directly (runJob): news-study bookkeeping and the evolution holdout.
// Candles are real Hyperliquid captures from test/fixtures/research-hl-sample.json; the
// Hyperliquid info call is stubbed so the test controls which coins answer.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bt = require('../engine/backtest');
const worker = require('../engine/research-worker');
const { HttpError } = require('../engine/net/http');

const H = 3600e3;
const RAW = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'research-hl-sample.json'), 'utf8'));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'axon-worker-'));

function stubInfo(calls) {
  return async (body) => {
    if (body.type === 'metaAndAssetCtxs') {
      calls.meta = (calls.meta || 0) + 1;
      return [{ universe: ['BTC', 'ETH', 'SOL'].map((name) => ({ name, maxLeverage: RAW.coins[name].maxLev, szDecimals: 2 })) }, [{}, {}, {}]];
    }
    if (body.type !== 'candleSnapshot') throw new Error(`unexpected ${body.type}`);
    const { coin, interval, startTime, endTime } = body.req;
    calls[coin] = (calls[coin] || 0) + 1;
    if (coin === 'USDT') throw new HttpError('api.hyperliquid.xyz: HTTP 500', { status: 500 });
    if (coin === 'SOL') return [];                       // listed, but no bars served: never measurable
    const rows = (RAW.coins[coin] && RAW.coins[coin].ib[interval]) || [];
    return rows.filter((r) => r[0] >= startTime && r[0] <= endTime).map((r) => ({ t: r[0], o: String(r[1]), h: String(r[2]), l: String(r[3]), c: String(r[4]), v: String(r[5]), n: r[6] }));
  };
}

test('news-study: unmeasurable pairs never starve newer headlines; unlisted tags cost no API calls; the data folder is not a job parameter', async () => {
  const dir = tmp();
  const other = tmp();
  fs.mkdirSync(path.join(dir, 'history'), { recursive: true });
  const now = RAW.end + 30 * 60e3;
  const t0 = Date.UTC(2026, 11, 2, 0, 0);
  const lines = [];
  // 700 older headlines tagged with a coin Hyperliquid does not list (more than one batch).
  for (let i = 0; i < 700; i++) lines.push({ id: `u${i}`, t: t0 + i * 60e3, src: 'test', coins: ['USDT'], s: 0.5, i: 0.5 });
  // Five older headlines on a listed coin whose bars are never served.
  for (let i = 0; i < 5; i++) lines.push({ id: `s${i}`, t: t0 + i * H, src: 'test', coins: ['SOL'], s: 0.5, i: 0.5 });
  // One newer, measurable headline.
  lines.push({ id: 'b1', t: Date.UTC(2026, 11, 3, 10, 2), src: 'test', coins: ['BTC'], s: 0.6, i: 0.7 });
  fs.writeFileSync(path.join(dir, 'history', 'news-2026-12.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const calls = {};
  bt.setInfo(stubInfo(calls));
  worker.setClockOffset(now - Date.now());
  try {
    const runs = [];
    // `dir` in params is ignored: the study reads and writes only the worker's own folder.
    for (let i = 0; i < 4; i++) runs.push(await worker.runJob('news-study', { dir: other }, { dir }));
    assert.equal(runs[0].measuredNow, 1, 'the newer BTC headline is measured on the first run');
    assert.equal(runs[0].givenUp, 700, 'unlisted tags are recorded as unmeasurable at once');
    assert.equal(calls.USDT || 0, 0, 'no candle requests for a tag Hyperliquid does not list');
    assert.deepEqual(runs.map((r) => r.unmeasurable), [5, 5, 5, 0], 'listed-but-unpriceable pairs are retried...');
    assert.deepEqual(runs.map((r) => r.givenUp), [700, 0, 5, 0], '...three times, then given up');
    assert.equal(runs[3].pending, 0);
    const rec = fs.readFileSync(path.join(dir, 'research', 'news-reactions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rec.filter((r) => !r.unmeasurable).length, 1);
    assert.equal(runs[3].totalMeasured, 1, 'unmeasurable records are not counted as measurements');
    const sol = rec.find((r) => r.coin === 'SOL');
    assert.match(sol.reason, /no 5m\/15m bars.*3 attempts/);
    assert.match(rec.find((r) => r.coin === 'USDT').reason, /not a Hyperliquid perp/);
    const b = rec.find((r) => r.coin === 'BTC');
    assert.ok(Number.isFinite(b['1h']) && b.abn1h === b['1h']);
    assert.ok(!fs.existsSync(path.join(other, 'research')), 'nothing written to a caller-supplied folder');
  } finally { bt.setInfo(null); worker.setClockOffset(0); }
});

test('news-study: when even BTC cannot be loaded nothing is counted against the headlines', async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'history'), { recursive: true });
  const now = RAW.end + 30 * 60e3;
  fs.writeFileSync(path.join(dir, 'history', 'news-2026-12.jsonl'), JSON.stringify({ id: 'e1', t: Date.UTC(2026, 11, 3, 9), src: 'test', coins: ['ETH'], s: 0.4 }) + '\n');
  bt.setInfo(async (body) => { if (body.type === 'metaAndAssetCtxs') return [{ universe: [{ name: 'BTC' }, { name: 'ETH' }] }, []]; throw new Error('getaddrinfo ENOTFOUND api.hyperliquid.xyz'); });
  worker.setClockOffset(now - Date.now());
  try {
    for (let i = 0; i < 4; i++) {
      const r = await worker.runJob('news-study', {}, { dir });
      assert.equal(r.outage, true);
      assert.equal(r.unmeasurable, 0);
      assert.match(r.summary, /could not be loaded/);
    }
    assert.ok(!fs.existsSync(path.join(dir, 'research', 'news-reactions.jsonl')), 'no pair was given up during the outage');
  } finally { bt.setInfo(null); worker.setClockOffset(0); }
});

test('evolution job: a holdout too short only because of the request is not blamed on earlier runs', async () => {
  const dir = tmp();
  bt.setDir(dir);
  const snap = bt.saveSnapshot(JSON.parse(JSON.stringify(RAW)));
  const base = { snapshot: snap, seed: 5, pop: 4, gens: 1, folds: 2, sim: { everyH: 4 } };
  // Never-used ledger, but a 1-day window with a 3-day minimum.
  const short = await worker.runJob('evolution', { ...base, holdout: { consumedTo: 0, holdDays: 1, minDays: 3 } }, { dir });
  assert.equal(short.holdout.reason, 'short');
  assert.equal(short.promoted, false);
  assert.match(short.verdict, /No fresh holdout window of at least 3 days/);
  assert.doesNotMatch(short.verdict, /earlier run/);
  // A ledger whose last test ended 1 day before the data end: the rest was already tested.
  const used = await worker.runJob('evolution', { ...base, holdout: { consumedTo: RAW.end - 1 * 864e5, holdDays: 4, minDays: 3 } }, { dir });
  assert.equal(used.holdout.reason, 'used');
  assert.match(used.verdict, /No unseen data.*only 0\.8 days follow the window an earlier run already tested/);
  assert.match(used.verdict, /available from 2026-12-06/);
});

test('news-study without the perp list: failing pairs are retried after never-tried ones and given up after 3 tries', async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'history'), { recursive: true });
  const now = RAW.end + 30 * 60e3;
  const t0 = Date.UTC(2026, 11, 2, 0, 0);
  const lines = [];
  for (let i = 0; i < 700; i++) lines.push({ id: `u${i}`, t: t0 + i * 60e3, src: 'test', coins: ['USDT'], s: 0.5 });
  lines.push({ id: 'b1', t: Date.UTC(2026, 11, 3, 10, 2), src: 'test', coins: ['BTC'], s: 0.6 });
  fs.writeFileSync(path.join(dir, 'history', 'news-2026-12.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const calls = {};
  const inner = stubInfo(calls);
  bt.setInfo(async (body) => { if (body.type === 'metaAndAssetCtxs') throw new HttpError('api.hyperliquid.xyz: HTTP 502', { status: 502 }); return inner(body); });
  worker.setClockOffset(now - Date.now());
  try {
    const runs = [];
    for (let i = 0; i < 6; i++) runs.push(await worker.runJob('news-study', {}, { dir }));
    assert.ok(runs[0].gaps.some((g) => g.tf === 'meta'), 'the missing perp list is reported');
    assert.equal(runs[0].measuredNow, 0, 'the first batch is the 600 oldest never-tried pairs');
    assert.equal(runs[1].measuredNow, 1, 'next run: never-tried pairs (the newer BTC headline) before retries');
    assert.equal(runs.reduce((a, r) => a + r.givenUp, 0), 700, 'every unpriceable pair is eventually recorded as unmeasurable');
    assert.equal(runs[5].unmeasurable, 0);
    assert.equal(runs[5].pending, 0);
    assert.ok(calls.USDT <= 2 * 5, `bounded retries (${calls.USDT} candle calls)`);
  } finally { bt.setInfo(null); worker.setClockOffset(0); }
});

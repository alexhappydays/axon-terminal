// Databento CME history (engine/market/databento.js) against a fake server: price check before any
// download, approval must cover the quote, year chunks resume, CSV in either price format, errors
// surfaced without the key, cancel.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Databento, parseOhlcvCsv, parseTs, parsePx, yearChunks, cleanError, SET } = require('../engine/market/databento');

const KEY = 'db-TESTKEYTESTKEYTESTKEYTESTKEY12';
const NOW = Date.UTC(2026, 11, 5, 12);
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'axon-db-'));
const tick = () => new Promise((r) => setTimeout(r, 5));

function fakeFetch({ cost = 1.25, fail = null } = {}) {
  const calls = [];
  const f = async (url, opts) => {
    const u = new URL(url);
    const method = u.pathname.split('/').pop();
    const p = Object.fromEntries(u.searchParams);
    calls.push({ method, p, auth: opts.headers.Authorization });
    const reply = (status, body) => ({ ok: status < 400, status, text: async () => body });
    const st = fail && fail(method, p);
    if (st) return reply(st, st === 400 ? `symbology_invalid_symbol\nNo data for ${p.symbols}` : `auth_invalid_username_in_basic_auth\nInvalid username in Basic auth ('${KEY}').`);
    if (method === 'metadata.get_dataset_range') return reply(200, JSON.stringify({ start: '2010-06-06T00:00:00Z', end: '2026-12-04T00:00:00Z', schema: { 'ohlcv-1m': { start: '2010-06-06T00:00:00Z', end: '2026-12-04T00:00:00Z' } } }));
    if (method === 'metadata.get_cost') return reply(200, String(cost));
    if (method === 'timeseries.get_range') {
      const y = Number(p.start.slice(0, 4));
      return reply(200, `ts_event,rtype,publisher_id,instrument_id,open,high,low,close,volume,symbol\n${y}-03-02T14:31:00.000000000Z,33,1,42,100.25,101.00,99.75,100.50,12,${p.symbols.split('.')[0]}H${y % 10}\n${y}-03-02T14:30:00.000000000Z,33,1,42,100.00,100.50,99.50,100.25,7,${p.symbols.split('.')[0]}H${y % 10}\n`);
    }
    return reply(404, 'not found');
  };
  f.calls = calls;
  return f;
}

test('CSV: header-driven, pretty or raw fixed-precision prices, ns or ISO timestamps, bad rows refused', () => {
  assert.equal(parsePx('5411750000000'), 5411.75, 'raw 1e-9 fixed precision');
  assert.equal(parsePx('5411.75'), 5411.75);
  assert.equal(parsePx('1100000000'), 1.1, '6E raw');
  assert.equal(parseTs('1700000000000000000'), 1700000000000);
  assert.equal(parseTs('2023-11-14T22:13:20.000000000Z'), 1700000000000);
  const { rows, rejected } = parseOhlcvCsv('ts_event,rtype,publisher_id,instrument_id,open,high,low,close,volume,symbol\n1700000060000000000,33,1,1,5411750000000,5412000000000,5411000000000,5411500000000,3,ESZ3\n1700000000000000000,33,1,1,1,1,2,1,1,ESZ3\n');
  assert.equal(rows.length, 1); assert.equal(rejected, 1, 'high below low is refused');
  assert.deepEqual(rows[0], [1700000060000, 5411.75, 5412, 5411, 5411.5, 3, 'ESZ3']);
  assert.throws(() => parseOhlcvCsv('a,b,c\n1,2,3'), /unexpected CSV header/);
});

test('year chunks cover [from, to) exactly', () => {
  assert.deepEqual(yearChunks('2017-12-17', '2019-03-01'), [['2017-12-17', '2018-01-01', 2017], ['2018-01-01', '2019-01-01', 2018], ['2019-01-01', '2019-03-01', 2019]]);
});

test('errors are explained and never contain the key', () => {
  const m = cleanError(401, `auth failed for ${KEY}`);
  assert.ok(!m.includes(KEY)); assert.match(m, /refused/);
  assert.match(cleanError(402, ''), /payment/);
});

test('no key: nothing is requested', async () => {
  const f = fakeFetch();
  const d = new Databento({ dir: tmp(), getKey: () => '', fetch: f, now: () => NOW });
  await assert.rejects(d.estimate(), /No Databento API key/);
  assert.equal(f.calls.length, 0);
});

test('price check first; download refused without approval covering the quote; then year files written and resumed', async () => {
  const dir = tmp();
  const f = fakeFetch({ cost: 2 });
  let now = NOW;
  const d = new Databento({ dir, getKey: () => KEY, fetch: f, now: () => now });
  assert.throws(() => d.download({ approvedUsd: 1000 }), /Check the price first/);
  const q = await d.estimate();
  assert.equal(q.items.length, SET.length);
  assert.equal(q.totalUsd, 2 * SET.length);
  assert.equal(q.end, '2026-12-04', 'clamped to what the dataset has');
  assert.ok(f.calls.every((c) => c.method !== 'timeseries.get_range'), 'pricing downloads nothing');
  assert.ok(f.calls.every((c) => c.auth === `Basic ${Buffer.from(`${KEY}:`).toString('base64')}`));
  const costCall = f.calls.find((c) => c.method === 'metadata.get_cost' && c.p.symbols === 'BTC.v.0');
  assert.deepEqual([costCall.p.dataset, costCall.p.schema, costCall.p.stype_in, costCall.p.start], ['GLBX.MDP3', 'ohlcv-1m', 'continuous', '2017-12-17']);
  assert.throws(() => d.download({ approvedUsd: 2 * SET.length - 0.01 }), /below the quoted price/);
  now = NOW + 2 * 3600e3;
  assert.throws(() => d.download({ approvedUsd: 1e4 }), /more than an hour old/);
  now = NOW;
  d.download({ approvedUsd: 2 * SET.length });
  while (d.status().job.running) await tick();
  const st = d.status();
  assert.equal(st.job.errors.length, 0);
  assert.equal(st.job.done, st.job.total);
  const btc = d.read('BTC');
  assert.equal(btc.length, 2 * 10, 'two bars per year 2017..2026');
  assert.ok(btc[0][0] < btc[1][0], 'sorted oldest first');
  assert.equal(btc[0][6], 'BTCH7', 'the actual contract is kept');
  assert.deepEqual(d.haveYears('ES').slice(0, 2), [2010, 2011]);
  assert.ok(fs.existsSync(path.join(dir, 'history', 'databento', 'manifest.json')));
  // Resume: a second run only fetches the still-open current year.
  const before = f.calls.filter((c) => c.method === 'timeseries.get_range').length;
  await d.estimate();
  d.download({ approvedUsd: 1e4 });
  while (d.status().job.running) await tick();
  const fetched = f.calls.filter((c) => c.method === 'timeseries.get_range').slice(before);
  assert.equal(fetched.length, SET.length);
  assert.ok(fetched.every((c) => c.p.start.startsWith('2026')));
});

test('a refused key stops the run instead of failing every chunk; one bad market does not hide the others', async () => {
  const f = fakeFetch({ fail: (m, p) => (m === 'metadata.get_cost' && p.symbols === 'MET.v.0' ? 400 : 0) });
  const d = new Databento({ dir: tmp(), getKey: () => KEY, fetch: f, now: () => NOW });
  const q = await d.estimate();
  assert.equal(q.unpriced, 1);
  assert.ok(q.items.find((x) => x.root === 'MET').error);
  const f2 = fakeFetch({ fail: (m) => (m === 'timeseries.get_range' ? 401 : 0) });
  const d2 = new Databento({ dir: tmp(), getKey: () => KEY, fetch: f2, now: () => NOW });
  await d2.estimate();
  d2.download({ approvedUsd: 1e4 });
  while (d2.status().job.running) await tick();
  assert.equal(d2.status().job.errors.length, 1);
  assert.ok(!JSON.stringify(d2.status()).includes(KEY));
});

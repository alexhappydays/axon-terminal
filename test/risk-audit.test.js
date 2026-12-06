// audit.js: append-only monthly JSONL journal that never throws, with tail/query paging (TRD-15, DESIGN-2).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { Audit } = require('../engine/audit');
const { tmpDir } = require('./risk-helpers.test.js');

test('records go to monthly files (UTC) with t, type and a record id; nothing is truncated', () => {
  const dir = tmpDir();
  let t = Date.UTC(2026, 10, 30, 23, 59, 0);
  const a = new Audit(dir, { now: () => t });
  a.write('intent', { intentId: 'i1', asset: 'BTC' });
  t = Date.UTC(2026, 11, 1, 0, 0, 1);
  a.write('fill', { intentId: 'i1', orderId: 'i1', fillPx: 1 });
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'audit')).sort(), ['audit-2026-11.jsonl', 'audit-2026-12.jsonl']);
  const lines = fs.readFileSync(path.join(dir, 'audit', 'audit-2026-12.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.strictEqual(lines.length, 1);
  assert.strictEqual(lines[0].type, 'fill');
  assert.strictEqual(lines[0].t, t);
  assert.ok(lines[0].aid);
  assert.deepStrictEqual(a.chain('i1').map((r) => r.type), ['intent', 'fill']);
});

test('write never throws: circular data, Infinity/NaN, an unwritable folder', () => {
  const dir = tmpDir();
  const a = new Audit(dir);
  const circ = { a: 1 }; circ.self = circ;
  assert.doesNotThrow(() => a.write('risk', { circ, pf: Infinity, x: NaN, big: 10n, f() {} }));
  const r = a.tail(1)[0];
  assert.strictEqual(r.pf, 'Infinity');
  assert.strictEqual(r.x, 'NaN');
  assert.strictEqual(r.big, '10');
  // the audit folder is a file: appends fail, are counted and queued
  const bad = tmpDir();
  fs.writeFileSync(path.join(bad, 'audit'), 'not a folder');
  const errors = [];
  const b = new Audit(bad, { onError: (e) => errors.push(e.message) });
  let rec;
  assert.doesNotThrow(() => { rec = b.write('kill', { reason: 'x' }); });
  assert.strictEqual(rec.type, 'kill');
  assert.ok(b.stats().errors >= 1);
  assert.strictEqual(b.stats().queued, 1);
  assert.ok(errors.length >= 1);
  // the folder becomes writable again: the queued line is appended on the next write
  fs.unlinkSync(path.join(bad, 'audit'));
  b.write('kill', { reason: 'y' });
  assert.strictEqual(b.stats().queued, 0);
  assert.deepStrictEqual(b.tail(10).map((x) => x.reason), ['y', 'x']);
});

test('query pages newest-first across months with an opaque cursor, without gaps or duplicates', () => {
  const dir = tmpDir();
  let t = Date.UTC(2026, 9, 31, 12);
  const a = new Audit(dir, { now: () => t });
  for (let i = 0; i < 250; i++) { t += 3600e3; a.write(i % 5 === 0 ? 'cancel' : 'order', { n: i }); }
  const seen = [];
  let cursor = null, pages = 0;
  do {
    const p = a.query({ limit: 100, cursor });
    seen.push(...p.items.map((r) => r.n));
    cursor = p.nextCursor; pages++;
  } while (cursor);
  assert.strictEqual(pages, 3);
  assert.deepStrictEqual(seen, Array.from({ length: 250 }, (_, i) => 249 - i));
  const cancels = a.query({ type: 'cancel', limit: 1000 }).items;
  assert.strictEqual(cancels.length, 50);
  assert.deepStrictEqual(a.tail(3, { type: 'cancel' }).map((r) => r.n), [245, 240, 235]);
  const from = a.query({ from: Date.UTC(2026, 10, 10), limit: 1000 }).items;
  assert.ok(from.every((r) => r.t >= Date.UTC(2026, 10, 10)));
});

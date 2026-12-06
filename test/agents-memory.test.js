'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Memory, tokenize, METHOD } = require('../engine/memory');
const T = require('../engine/technical');
const fx = require('./fixtures/agents-hl-candles.json');

const dirs = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-mem-test-')); dirs.push(d); return d; };
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });
const DAY = 86400e3;

// Observations derived from the real recorded Hyperliquid candles (computed, so verified facts).
function realObservations() {
  const out = [];
  for (const c of Object.keys(fx.coins)) {
    const r = T.analyze(c, fx.coins[c], { now: fx.recordedAt });
    out.push({ asset: c, text: `${c} trend 1h ${r.trend['1h']}, 4h ${r.trend['4h']}, 1d ${r.trend['1d']}; reference close ${r.ref.price}`, conditions: { regime: r.trend['1d'] } });
    for (const b of r.breakouts) out.push({ asset: c, text: `${c} ${b.tf} close ${b.close} broke ${b.dir === 'up' ? 'above' : 'below'} ${b.level} on ${b.volRatio}x volume${b.volumeConfirmed ? ' (volume confirmed)' : ''}` });
  }
  return out;
}

test('tokenizer keeps tickers, pairs and numbers intact', () => {
  assert.deepEqual(tokenize('kPEPE'), ['kpepe']);
  assert.deepEqual(tokenize('BTC/USD'), ['btc/usd', 'btc', 'usd']);
  assert.deepEqual(tokenize('hit 65,000.50'), ['hit', '65000.5']);
  assert.deepEqual(tokenize('3.50%'), ['3.5']);
  assert.deepEqual(tokenize('1000PEPE ETFs'), ['1000pepe', 'etf']);
  assert.deepEqual(tokenize('whales accumulating'), ['whale', 'accumulat']);
  assert.ok(!tokenize('the BTC is at the high').includes('the'));
});

test('add, search (BM25) and structured filters', async () => {
  const dir = tmp();
  const m = new Memory(dir);
  const obs = realObservations();
  for (const o of obs) m.add({ kind: 'observation', source: 'Hyperliquid candleSnapshot', agent: 'technical', confidence: 1, verified: true, evidence: ['A04 deterministic analysis'], ...o });
  m.add({ kind: 'lesson', agent: 'orchestrator', asset: 'kPEPE', text: 'kPEPE shorts after a 4h breakdown on weak volume reversed twice; require volume confirmation', verified: false, confidence: 0.6, provenance: { by: 'claude', model: 'claude-opus-5-5' } });
  m.add({ kind: 'news', source: 'CoinDesk RSS', asset: 'BTC', text: 'Spot bitcoin ETFs record outflows for a third day', verified: true });

  const hits = m.search('kPEPE breakdown volume', { k: 5 });
  assert.ok(hits.length > 0);
  assert.equal(hits[0].record.asset, 'kPEPE');
  assert.ok(hits[0].score > 0);
  assert.ok(hits.every((h, i) => i === 0 || hits[i - 1].score >= h.score));

  const ethOnly = m.search('broke volume', { asset: 'ETH', k: 20 });
  assert.ok(ethOnly.length > 0 && ethOnly.every((h) => h.record.asset === 'ETH'));
  assert.ok(m.search('kPEPE', { verifiedOnly: true, k: 20 }).every((h) => h.record.verified));
  assert.equal(m.search('ETF outflows', { kind: 'news' })[0].record.kind, 'news');
  assert.equal(m.search('ETF outflows', { kind: 'lesson' }).length, 0);
  assert.equal(m.search('kPEPE', { since: Date.now() + DAY }).length, 0);
  // Numbers match regardless of formatting.
  const btc = obs.find((o) => o.asset === 'BTC' && /reference close/.test(o.text));
  assert.equal(m.search('51,334', { k: 1 })[0].record.text, btc.text);
  // Empty query returns newest matches.
  assert.equal(m.search('', { kind: 'news' })[0].record.kind, 'news');
  assert.equal(m.stats().retrieval, METHOD);
  assert.match(METHOD, /lexical BM25/);
  await m.close();
});

test('inferred records are only promoted to verified by validate()', async () => {
  const m = new Memory(tmp());
  const r = m.add({ kind: 'decision', agent: 'orchestrator', asset: 'BTC', text: 'Short BTC on 4h breakdown retest', verified: false, dedupeKey: 'dec-1' });
  assert.equal(r.verified, false);
  assert.equal(m.add({ kind: 'decision', text: 'same', verified: true, dedupeKey: 'dec-1' }).verified, false, 'dedupe never promotes');
  m.setOutcome(r.id, { result: 'win', pnlPct: 2.1, summary: 'target hit' });
  m.link(r.id, 'm_other', 'related');
  assert.equal(m.get(r.id).verified, false, 'outcome and links never promote');
  const leaked = m.get(r.id); leaked.verified = true;
  assert.equal(m.get(r.id).verified, false, 'returned records are copies: mutating them changes nothing');
  assert.throws(() => m.validate(r.id, { by: 'research' }), /method/);
  assert.throws(() => m.add({ kind: 'decision', text: 'x', verified: 'yes' }), /boolean/);
  m.validate(r.id, { by: 'A08 research', method: 'walk-forward replay on recorded bars', evidence: ['oos hit rate 0.58'] });
  const v = m.get(r.id);
  assert.equal(v.verified, true);
  assert.equal(v.validation.by, 'A08 research');
  const p = m.forPrompt([{ record: v }, { record: m.add({ kind: 'lesson', text: 'unverified idea', verified: false }) }]);
  assert.equal(p[0].status, 'validated inference');
  assert.equal(p[1].status, 'AI inference (unverified)');
  assert.equal(m.add({ kind: 'news', text: 'default is not verified' }).verified, false);
  await m.close();
});

test('persistence across restarts: records, outcomes, validation, links, retractions', async () => {
  const dir = tmp();
  const a = new Memory(dir);
  const d = a.add({ kind: 'decision', asset: 'ETH', text: 'ETH short from 1613 retest', verified: false });
  const n = a.add({ kind: 'news', asset: 'ETH', text: 'Rumor: exchange delisting ETH pairs', verified: false });
  a.setOutcome(d.id, { result: 'loss', pnlPct: -1.2, summary: 'stopped above 1631.88' });
  a.link(d.id, n.id, 'caused');
  a.retract(n.id, { reason: 'rumor denied by the exchange', by: 'news' });
  a.validate(d.id, { by: 'A07', method: 'paper fill records' });
  await a.close();

  const b = new Memory(dir);
  assert.equal(b.stats().records, 2);
  const d2 = b.get(d.id);
  assert.equal(d2.outcome.result, 'loss');
  assert.equal(d2.outcome.observed, true);
  assert.equal(d2.verified, true);
  assert.deepEqual(d2.links, [n.id]);
  assert.deepEqual(b.related(n.id).map((x) => [x.dir, x.rel, x.id]), [['in', 'caused', d.id]]);
  assert.equal(b.search('delisting rumor').length, 0, 'retracted records are excluded by default');
  assert.equal(b.search('delisting rumor', { includeRetracted: true }).length, 1);
  // Outcome text is searchable after reload.
  assert.equal(b.search('stopped')[0].record.id, d.id);
  assert.equal(b.pendingOutcomes().length, 0);
  b.add({ kind: 'trade', asset: 'BTC', text: 'paper short BTC 0.1', verified: true });
  assert.equal(b.pendingOutcomes().length, 1);
  await b.close();
});

test('corrupt lines are counted and preserved; compaction folds patches and archives', async () => {
  const dir = tmp();
  const now0 = Date.UTC(2026, 9, 15);
  let clockMs = now0;
  const m = new Memory(dir, { now: () => clockMs });
  const old = m.add({ kind: 'news', asset: 'SOL', text: 'SOL network upgrade scheduled', verified: true });
  const keep = m.add({ kind: 'lesson', asset: 'SOL', text: 'SOL breakouts on low volume failed', verified: false });
  clockMs = Date.UTC(2026, 11, 3);
  m.setOutcome(keep.id, { result: 'confirmed', summary: 'held on three later samples' });
  await m.close();
  const files = fs.readdirSync(path.join(dir, 'memory')).sort();
  assert.deepEqual(files, ['mem-2026-10.jsonl', 'mem-2026-12.jsonl']);
  fs.appendFileSync(path.join(dir, 'memory', 'mem-2026-10.jsonl'), '{not json\n');

  const logs = [];
  const m2 = new Memory(dir, { now: () => clockMs, log: (l, msg) => logs.push(msg) });
  assert.equal(m2.stats().health.corruptLines, 1);
  assert.ok(logs.some((x) => /unreadable line/.test(x)));
  const res = await m2.compact({ archiveBefore: Date.UTC(2026, 10, 1), archiveKinds: ['news'] });
  assert.equal(res.archived, 1);
  assert.equal(res.corruptPreserved, 1);
  const after = fs.readdirSync(path.join(dir, 'memory'));
  assert.ok(after.some((f) => /^mem-2026-10\.corrupt-\d+\.jsonl$/.test(f)));
  assert.ok(fs.existsSync(path.join(dir, 'memory', 'archive', 'mem-2026-10.jsonl')));
  const body = fs.readFileSync(path.join(dir, 'memory', 'mem-2026-10.jsonl'), 'utf8');
  assert.ok(!body.includes('"op"'), 'patches folded');
  assert.ok(!fs.existsSync(path.join(dir, 'memory', 'mem-2026-12.jsonl')), 'patch-only month file removed after folding');
  assert.equal(m2.get(old.id), null);
  await m2.close();

  const m3 = new Memory(dir, { now: () => clockMs });
  assert.equal(m3.stats().records, 1);
  assert.equal(m3.get(keep.id).outcome.result, 'confirmed');
  assert.equal(m3.stats().health.corruptLines, 0);
  await m3.close();
});

test('retrieve blends BM25 with recency and asset, and labels the method honestly', async () => {
  let clockMs = Date.UTC(2026, 11, 3);
  const m = new Memory(tmp(), { now: () => clockMs });
  m.add({ kind: 'lesson', asset: 'BTC', text: 'funding flipped negative before the BTC squeeze', verified: false, t: clockMs - 90 * DAY });
  const fresh = m.add({ kind: 'lesson', asset: 'BTC', text: 'funding flipped negative before the BTC squeeze', verified: false, t: clockMs - 1 * DAY });
  m.add({ kind: 'lesson', asset: 'ETH', text: 'funding flipped negative before the ETH squeeze', verified: false, t: clockMs - 1 * DAY });
  const r = m.retrieve('funding negative squeeze', { asset: 'BTC', k: 3 });
  assert.match(r.method, /lexical/);
  assert.match(r.method, /no embeddings/);
  assert.equal(r.items[0].record.id, fresh.id);
  assert.equal(r.items.length, 3);
  assert.equal(m.retrieve('funding', { asset: 'BTC', maxAgeDays: 30 }).items.length, 2);
  assert.equal(m.retrieve('funding', { perKind: 1 }).items.length, 1);
  await m.close();
});

test('write failures are reported and the lines are retried, not lost', async () => {
  const dir = tmp();
  const errors = [];
  const m = new Memory(dir, { log: (l, msg) => errors.push(msg) });
  // Make the month file path a directory so appendFile fails.
  const f = path.join(dir, 'memory', `mem-${new Date().toISOString().slice(0, 7)}.jsonl`);
  fs.mkdirSync(f);
  m.add({ kind: 'incident', text: 'feed down', verified: true });
  await m.flush();
  assert.equal(m.stats().health.writeErrors, 1);
  assert.equal(m.stats().pendingLines, 1);
  assert.ok(errors.some((e) => /kept in memory for retry/.test(e)));
  fs.rmdirSync(f);
  await m.flush();
  assert.equal(m.stats().pendingLines, 0);
  await m.close();
  assert.equal(new Memory(dir).stats().records, 1);
});

test('lower-case queries find upper-case tickers and vice versa; single-letter tickers are indexed', () => {
  const m = new Memory(tmp());
  m.add({ kind: 'observation', asset: 'DOGS', text: 'DOGS funding flipped negative', verified: true });
  m.add({ kind: 'observation', asset: 'SATS', text: 'SATS open interest doubled', verified: true });
  m.add({ kind: 'observation', asset: 'S', text: 'S perp listed on Hyperliquid', verified: true });
  m.add({ kind: 'news', text: 'dogs and cats rally in meme sector', verified: false });
  for (const q of ['DOGS', 'dogs', 'Dogs']) assert.ok(m.search(q).some((x) => x.record.asset === 'DOGS'), `query ${q}`);
  for (const q of ['sats', 'Sats', 'SATS']) assert.ok(m.search(q).some((x) => x.record.asset === 'SATS'), `query ${q}`);
  assert.ok(m.search('DOGS').some((x) => x.record.kind === 'news'), 'upper-case query also matches prose');
  assert.equal(m.search('S perp')[0].record.asset, 'S');
  assert.ok(!tokenize('I bought a coin').includes('i') && !tokenize('I bought a coin').includes('a'));
  assert.deepEqual(tokenize('dogs', { query: true }).sort(), ['dog', 'dogs']);
  m.flushSync();
});

test('add() rejects an out-of-range time before anything is stored', () => {
  const m = new Memory(tmp());
  assert.throws(() => m.add({ kind: 'observation', text: 'x', t: 9e15 }), /between 2000 and 2100/);
  assert.throws(() => m.add({ kind: 'observation', text: 'x', t: NaN }), /between 2000 and 2100/);
  assert.equal(m.stats().records, 0);
  assert.equal(m.stats().pendingLines, 0);
  assert.ok(m.add({ kind: 'research', text: 'backdated stat', t: Date.UTC(2024, 0, 1), verified: true }).id);
  m.flushSync();
});

test('a torn last line is terminated on load, so the next record is not lost', () => {
  const dir = tmp();
  const a = new Memory(dir);
  const first = a.add({ kind: 'observation', text: 'first record', verified: true });
  a.flushSync();
  const file = path.join(dir, 'memory', fs.readdirSync(path.join(dir, 'memory')).find((f) => f.endsWith('.jsonl')));
  fs.appendFileSync(file, '{"id":"m_torn","kind":"obse'); // process killed mid-append
  const b = new Memory(dir);
  assert.equal(b.stats().health.repairedTails, 1);
  assert.equal(b.stats().health.corruptLines, 1);
  const second = b.add({ kind: 'observation', text: 'written after restart', verified: true });
  b.flushSync();
  const c = new Memory(dir);
  assert.ok(c.get(first.id) && c.get(second.id), 'both valid records survive');
  assert.equal(c.stats().health.corruptLines, 1, 'only the torn line is unreadable');
});

test('flushSync leaves nothing behind: appends are never in flight', async () => {
  const dir = tmp();
  const m = new Memory(dir, { flushMs: 1 });
  for (let i = 0; i < 2000; i++) m.add({ kind: 'observation', text: `obs ${i}`, verified: true });
  const pending = m.flush(); // what used to be an async append in flight
  m.add({ kind: 'incident', text: 'crash imminent', verified: true });
  m.flushSync();
  assert.equal(m.stats().pendingLines, 0);
  await pending;
  const r = new Memory(dir);
  assert.equal(r.stats().records, 2001);
});

test('compact() never deletes a month file that could not be read, and recovers it when it can', async () => {
  const dir = tmp();
  const t0 = Date.UTC(2026, 9, 10);
  const a = new Memory(dir, { now: () => Date.UTC(2026, 11, 3) });
  const old = [];
  for (let i = 0; i < 50; i++) old.push(a.add({ kind: 'observation', text: `october obs ${i}`, t: t0 + i * 3600e3, verified: true }));
  a.add({ kind: 'decision', text: 'december decision', verified: false });
  a.setOutcome(old[0].id, { result: 'right', summary: 'played out' }); // patch lands in the December file
  await a.close();
  const oct = path.join(dir, 'memory', 'mem-2026-10.jsonl');
  const sizeBefore = fs.statSync(oct).size;

  // Startup read of October fails once (antivirus/backup lock), as reported by the reviewer.
  const realRead = fs.readFileSync;
  let failOnce = true;
  fs.readFileSync = function (p, ...rest) {
    if (failOnce && String(p).endsWith('mem-2026-10.jsonl')) { failOnce = false; throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); }
    return realRead.call(this, p, ...rest);
  };
  let b;
  try { b = new Memory(dir, { now: () => Date.UTC(2026, 11, 3) }); } finally { fs.readFileSync = realRead; }
  assert.equal(b.stats().records, 1);
  assert.deepEqual(b.stats().health.unloadedFiles, ['mem-2026-10.jsonl']);
  const res = await b.compact();
  assert.equal(res.recoveredFiles, 1, 'compaction retried the file and loaded it');
  assert.equal(b.stats().records, 51);
  assert.equal(b.get(old[0].id).outcome.result, 'right', 'its patch was re-applied');
  assert.ok(fs.existsSync(oct));
  assert.deepEqual(b.stats().health.unloadedFiles, []);
  const c = new Memory(dir);
  assert.equal(c.stats().records, 51);
  assert.equal(c.get(old[0].id).outcome.result, 'right');
  c.setOutcome(old[1].id, { result: 'wrong', summary: 'stopped out' }); // a patch into October, stored in December
  await c.close();

  // Still unreadable during compaction: the file and the patches that point into it are left alone.
  const d = (() => {
    let n = 0;
    fs.readFileSync = function (p, ...rest) { if (String(p).endsWith('mem-2026-10.jsonl')) { n++; throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); } return realRead.call(this, p, ...rest); };
    try { return new Memory(dir, { now: () => Date.UTC(2026, 11, 3) }); } finally { fs.readFileSync = realRead; }
  })();
  d.setOutcome(d.recent({ kind: 'decision' })[0].id, { result: 'wrong' });
  d.add({ kind: 'decision', text: 'another', verified: false });
  // Keep October locked for the whole compaction.
  fs.readFileSync = function (p, ...rest) { if (String(p).endsWith('mem-2026-10.jsonl')) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); return realRead.call(this, p, ...rest); };
  let res2;
  try { res2 = await d.compact({ archiveBefore: Date.UTC(2026, 11, 1) }); } finally { fs.readFileSync = realRead; }
  assert.deepEqual(res2.skipped.map((x) => x.file), ['mem-2026-10.jsonl']);
  assert.equal(res2.archived, 0, 'nothing archived from a month that is left untouched');
  assert.ok(fs.statSync(oct).size >= sizeBefore - 200, 'October file kept');
  const e = new Memory(dir);
  assert.equal(e.stats().records, 52);
  assert.equal(e.recent({ kind: 'decision' }).length, 2);
  assert.equal(res2.orphanPatchesKept, 1, 'the patch whose record lives in the locked file was carried over');
  assert.equal(e.get(old[1].id).outcome.result, 'wrong');
});

test('compact() keeps patches whose record lives in a month file it must leave untouched', async () => {
  const dir = tmp();
  const now = () => Date.UTC(2026, 11, 3);
  const a = new Memory(dir, { now });
  const oct = a.add({ kind: 'decision', text: 'october long BTC', t: Date.UTC(2026, 9, 10), verified: false });
  a.setOutcome(oct.id, { result: 'right', summary: 'target hit' }); // patch stored in the December file
  await a.close();

  const b = new Memory(dir, { now });
  // Another writer appends a record to October after b loaded: b cannot account for it, so October is skipped.
  const octFile = path.join(dir, 'memory', 'mem-2026-10.jsonl');
  fs.appendFileSync(octFile, JSON.stringify({ id: 'm_external_1', t: Date.UTC(2026, 9, 11), kind: 'observation', text: 'written elsewhere', verified: true }) + '\n');
  const res = await b.compact();
  assert.deepEqual(res.skipped.map((x) => x.file), ['mem-2026-10.jsonl']);
  assert.equal(res.orphanPatchesKept, 1, 'the outcome patch could not be folded into October, so it was kept');

  const c = new Memory(dir);
  assert.equal(c.get(oct.id).outcome.result, 'right', 'the outcome survives the restart');
  assert.ok(c.get('m_external_1'), 'the externally written record is intact');
});

// Global news intelligence: official sources, ETF/regulation/macro classification, RDF feeds,
// security incidents, and the Intelligence panel's topic filter.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { pathToFileURL } = require('url');
const S = require('../engine/intel/sources');
const N = require('../engine/intel/news');
const { GlobalNews, parseHacks, hackIntel } = require('../engine/intel/globalnews');

test('official sources are tier P, global scope, with a fixed topic; wires are classified per headline', () => {
  for (const id of ['fed', 'ecb', 'bis']) { assert.equal(S.NEWS_SOURCES[id].tier, 'P'); assert.equal(S.NEWS_SOURCES[id].category, 'macro'); assert.equal(S.NEWS_SOURCES[id].scope, 'global'); }
  for (const id of ['sec', 'cftc']) { assert.equal(S.NEWS_SOURCES[id].tier, 'P'); assert.equal(S.NEWS_SOURCES[id].category, 'regulation'); }
  for (const id of ['cnbc', 'marketwatch']) { assert.equal(S.NEWS_SOURCES[id].tier, 'A'); assert.equal(S.NEWS_SOURCES[id].category, undefined); assert.equal(S.NEWS_SOURCES[id].scope, 'global'); }
  for (const s of Object.values(S.NEWS_SOURCES)) assert.match(s.url, /^https:\/\//);
  assert.ok(S.TIERS.P.weight > S.TIERS.A.weight);
  assert.equal(S.credibility('sec').tier, 'P');
});

test('ETF headlines get their own category; other categories are unchanged', () => {
  assert.equal(N.classify('BlackRock spot Bitcoin ETF sees record inflows'), 'etf');
  assert.equal(N.classify('SEC delays decision on Solana ETFs'), 'regulation');   // regulator wording wins, as before
  assert.equal(N.classify('BlackRock adds bitcoin to its treasury'), 'institutional');
  assert.equal(N.classify('Bridge drained in $40M exploit'), 'security');
  assert.equal(N.classify('Fed holds rates as inflation cools'), 'macro');
});

test('RSS 1.0 / RDF feeds (items beside the channel) are parsed', () => {
  const rdf = `<?xml version="1.0"?><rdf:RDF xmlns="http://purl.org/rss/1.0/" xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/">
    <channel rdf:about="x"><title>BIS</title></channel>
    <item rdf:about="https://www.bis.org/press/p1.htm"><title>Basel Committee review &lt;b&gt;of&lt;/b&gt; cryptoasset standard</title><link>https://www.bis.org/press/p1.htm</link><dc:date>2026-12-03T10:00:00Z</dc:date></item>
    <item rdf:about="https://www.bis.org/press/p2.htm"><title>Second release</title><link>https://www.bis.org/press/p2.htm</link><dc:date>2026-12-02T10:00:00Z</dc:date></item></rdf:RDF>`;
  const a = N.parseRss(rdf, 'bis');
  assert.equal(a.length, 2);
  assert.equal(a[0].source, 'BIS');
  assert.equal(a[0].title, 'Basel Committee review of cryptoasset standard');
  assert.equal(a[0].publishedAt, Date.parse('2026-12-03T10:00:00Z'));
  assert.equal(a[0].link, 'https://www.bis.org/press/p1.htm');
});

test('an official press release is labelled official, and a wire story it matches counts as corroborated', () => {
  const off = { title: 'SEC Charges Firm With Fraud', summary: '', tier: 'P', sourceId: 'sec' };
  assert.equal(N.assessVerification(off).status, 'official');
  const wire = { title: 'SEC charges firm with fraud', summary: '', tier: 'A', sourceId: 'cnbc' };
  assert.equal(N.assessVerification(wire, [wire, off]).status, 'corroborated');
  assert.equal(N.assessVerification({ title: 'Firm reportedly faces SEC probe', summary: '', tier: 'A', sourceId: 'cnbc' }).status, 'rumor');
});

test('security incidents: parsing, severity by loss, 14-day window, no repeats, failures surface', async () => {
  const now = Date.UTC(2026, 11, 4, 12);
  const sec = (d) => Math.floor((now - d * 86400e3) / 1000);
  const raw = [
    { date: sec(1), name: 'Big <script>Bridge</script>', amount: 40e6, technique: 'Private Key Compromised', classification: 'Infrastructure', chain: ['Ethereum', 'Base'], source: 'https://example.org/post' },
    { date: sec(3), name: 'Mid Protocol', amount: 2.5e6, technique: 'Reentrancy', chain: ['Arbitrum'], source: 'javascript:alert(1)' },
    { date: sec(5), name: 'Unknown Loss', amount: 0, chain: [] },
    { date: sec(40), name: 'Old One', amount: 9e8, chain: ['Solana'] },
    { date: 'x', name: 'Bad Date', amount: 1 }, null, { date: sec(2) },
  ];
  const parsed = parseHacks(raw);
  assert.deepEqual(parsed.map((h) => h.name), ['Big Bridge', 'Mid Protocol', 'Unknown Loss', 'Old One']);
  assert.equal(parsed[2].amount, null, 'a zero amount is unknown, not $0');
  assert.throws(() => parseHacks({ error: 'x' }), /unexpected reply/);
  const it = hackIntel(parsed[0], now);
  assert.equal(it.kind, 'risk'); assert.equal(it.severity, 'high'); assert.equal(it.observed, true);
  assert.match(it.title, /^Security incident: Big Bridge lost \$40\.0M · Private Key Compromised$/);
  assert.equal(it.meta.category, 'security');
  assert.equal(hackIntel(parsed[1], now).severity, 'notable');
  assert.equal(hackIntel(parsed[1], now).link, undefined, 'a non-https link is dropped');
  assert.equal(hackIntel(parsed[2], now).severity, 'info');
  assert.match(hackIntel(parsed[2], now).title, /amount not reported/);

  let fail = false;
  const g = new GlobalNews({ now: () => now, request: async () => { if (fail) throw new Error('HTTP 502'); return { data: raw }; } });
  const got = [];
  g.on('intel', (items) => got.push(...items));
  await g.pollHacks();
  assert.deepEqual(got.map((x) => x.title.split(' lost')[0].split(' (')[0]), ['Security incident: Big Bridge', 'Security incident: Mid Protocol', 'Security incident: Unknown Loss'], 'the 40-day-old incident is history, not news');
  await g.pollHacks();
  assert.equal(got.length, 3, 'nothing is emitted twice');
  fail = true;
  await assert.rejects(() => g.pollHacks(), /502/);
  assert.equal(g.view().hacks.length, 4, 'the last good list is kept');
});

test('Intelligence panel topic filter', async () => {
  // intel.js is a renderer ES module; its pure helpers are imported with the DOM-facing imports stubbed by the test loader below.
  const now = Date.UTC(2026, 11, 4, 12);
  const src = require('fs').readFileSync(path.join(__dirname, '..', 'renderer', 'ui', 'intel.js'), 'utf8');
  const start = src.indexOf('export const TOPICS'), end = src.indexOf('const safeLink');
  assert.ok(start > 0 && end > start);
  const pure = src.slice(start, end).replace(/export /g, '') + '\nmodule.exports = { TOPICS, topicsOf, filterIntel };';
  const m = { exports: {} };
  new Function('module', pure)(m);
  const { TOPICS, topicsOf, filterIntel } = m.exports;
  assert.deepEqual(TOPICS.map((t) => t[0]), ['breaking', 'econ', 'reg', 'etf', 'sec']);
  const items = [
    { id: 1, t: now - 3600e3, kind: 'news', severity: 'high', meta: { category: 'regulation' } },
    { id: 2, t: now - 9 * 3600e3, kind: 'news', severity: 'high', meta: { category: 'etf' } },
    { id: 3, t: now - 600e3, kind: 'news', severity: 'info', meta: { category: 'macro' } },
    { id: 4, t: now - 600e3, kind: 'macro', severity: 'notable', meta: {} },
    { id: 5, t: now - 600e3, kind: 'risk', severity: 'notable', meta: { category: 'security' } },
    { id: 6, t: now - 600e3, kind: 'whale', severity: 'high' },
  ];
  assert.deepEqual(topicsOf(items[0], now), ['breaking', 'reg']);
  assert.deepEqual(topicsOf(items[1], now), ['etf'], 'nine hours old is no longer breaking');
  assert.deepEqual(topicsOf(items[5], now), []);
  const ids = (topic) => filterIntel(items, { topic, now }).map((x) => x.id);
  assert.deepEqual(ids('breaking'), [1]);
  assert.deepEqual(ids('econ'), [3, 4]);
  assert.deepEqual(ids('reg'), [1]);
  assert.deepEqual(ids('etf'), [2]);
  assert.deepEqual(ids('sec'), [5]);
  assert.deepEqual(ids(null), [1, 2, 3, 4, 5, 6]);
  assert.ok(pathToFileURL);
});

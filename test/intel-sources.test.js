const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const S = require('../engine/intel/sources');

test('clean() strips markup, decodes entities and caps length', () => {
  assert.equal(S.clean('<p>Bitcoin &amp; Ether&#8217;s <b>rally</b></p>'), 'Bitcoin & Ether’s rally');
  assert.equal(S.clean('<script>alert(1)</script>x'), 'alert(1) x');
  assert.equal(S.clean('a'.repeat(500), 10).length, 10);
  assert.equal(S.clean(null), '');
  assert.equal(S.clean({ '#text': 'from xml node' }), 'from xml node');
});

test('clean() does not turn entity-encoded markup back into HTML', () => {
  assert.equal(S.clean('Hi &lt;img src=x onerror=alert(1)&gt; there'), 'Hi there');
  assert.equal(S.clean('&lt;script&gt;alert(1)&lt;/script&gt;ok'), 'alert(1) ok');
  assert.equal(S.clean('&#60;svg onload=alert(1)&#62;x'), 'x');
  assert.equal(S.clean('unterminated &lt;iframe src=x'), 'unterminated ‹iframe src=x');
  assert.ok(!/<[a-z/!?]/i.test(S.clean('&amp;lt;b&amp;gt; double &#x3C;a href=x&#x3E;')));
  // Plain comparisons survive.
  assert.equal(S.clean('BTC &lt; $90K and ETH &gt; $3K'), 'BTC < $90K and ETH > $3K');
});

test('Poller publishes through onSuccess/onFailure after the outcome is recorded', async () => {
  let fail = false;
  const seen = [];
  const p = new S.Poller({ id: 'p', name: 'P', everyMs: 60000, log: () => {},
    run: async () => { if (fail) throw new Error('boom'); return 'ok'; },
    onSuccess: () => seen.push(['ok', p.status().state]), onFailure: (o) => seen.push(['fail', p.status().state, o.error]) });
  p.stopped = false;
  await p.runNow();
  fail = true;
  await p.runNow();
  fail = false;
  await p.runNow();
  p.stop();
  assert.deepEqual(seen, [['ok', 'live'], ['fail', 'stale', 'boom'], ['ok', 'live']]);
});

test('safeLink() accepts only https URLs', () => {
  assert.equal(S.safeLink('https://www.coindesk.com/x'), 'https://www.coindesk.com/x');
  assert.equal(S.safeLink('http://example.com'), '');
  assert.equal(S.safeLink('javascript:alert(1)'), '');
  assert.equal(S.safeLink('https://x.com/a"onmouseover=1'), '');
});

test('normUrl() canonicalises for cross-wire dedupe', () => {
  const a = S.normUrl('https://cointelegraph.com/news/foo-bar?utm_source=rss_feed&utm_medium=rss#x');
  const b = S.normUrl('https://www.cointelegraph.com/news/foo-bar/');
  assert.equal(a, b);
  assert.equal(S.normUrl('not a url'), '');
});

test('credibility tiers carry reasoning; unknown sources are tier E', () => {
  for (const [id, s] of Object.entries(S.NEWS_SOURCES)) {
    assert.ok(S.TIERS[s.tier], id);
    assert.ok(s.reasoning.length > 20, `${id} needs reasoning`);
  }
  assert.equal(S.credibility('coindesk').tier, 'A');
  assert.equal(S.credibility('nope').tier, 'E');
  assert.equal(S.NEWS_SOURCES.reddit.enabled, false);
  assert.match(S.NEWS_SOURCES.reddit.disabledReason, /403/);
});

test('makeIntel() enforces the contract shape', () => {
  const it = S.makeIntel({ id: 'x', t: 1, kind: 'news', title: '<b>T</b>', assets: ['BTC', 'BTC', null], severity: 'bogus', source: 'S', observed: true, link: 'http://insecure' });
  assert.deepEqual(Object.keys(it).sort(), ['assets', 'id', 'kind', 'observed', 'severity', 'source', 't', 'title']);
  assert.equal(it.title, 'T');
  assert.deepEqual(it.assets, ['BTC']);
  assert.equal(it.severity, 'info');
  assert.throws(() => S.makeIntel({ id: 'x', t: 1, kind: 'gossip', title: 't' }), /not allowed/);
  assert.throws(() => S.makeIntel({ id: 'x', kind: 'news' }), /numeric t/);
  assert.equal(S.makeIntel({ id: 'y', t: 2, kind: 'whale', title: 't', observed: 'yes' }).observed, false);
});

test('loadJson() quarantines a corrupt cache file and reports it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'intel-src-'));
  const f = path.join(dir, 'c.json');
  fs.writeFileSync(f, '{not json');
  const logs = [];
  const v = S.loadJson(f, { empty: true }, (lvl, msg) => logs.push([lvl, msg]));
  assert.deepEqual(v, { empty: true });
  assert.equal(logs[0][0], 'error');
  assert.ok(fs.readdirSync(dir).some((n) => n.startsWith('c.json.corrupt-')));
  assert.ok(S.saveJson(f, { a: 1 }, () => {}));
  assert.deepEqual(S.loadJson(f, null), { a: 1 });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Poller: single-flight, failures surface in status, success goes live', async () => {
  let n = 0, fail = true;
  const logs = [];
  const p = new S.Poller({ id: 'p', name: 'P', everyMs: 60000, log: (l, m) => logs.push(m), run: async () => { n++; if (fail) throw new Error('boom'); return 'ok'; } });
  p.stopped = false; // drive manually without timers firing
  const r1 = await p.runNow();
  assert.equal(r1.ok, false);
  let st = p.status();
  assert.equal(st.state, 'down');
  assert.equal(st.lastError, 'boom');
  assert.equal(st.kind, 'rest');
  assert.ok(logs[0].includes('boom'));
  fail = false;
  const [a, b] = await Promise.all([p.runNow(), p.runNow()]);
  assert.equal(b.skipped, true);
  assert.equal(a.ok, true);
  st = p.status();
  assert.equal(st.state, 'live');
  assert.equal(n, 2);
  p.stop();
  assert.equal(p.status().state, 'stopped');
});

test('Poller: a failure in the same millisecond as the previous success still reads as stale, then down', async () => {
  let fail = false, t = 1000;
  const p = new S.Poller({ id: 'p', name: 'P', everyMs: 60000, now: () => t, log: () => {}, run: async () => { if (fail) throw new Error('boom'); return 'ok'; } });
  p.stopped = false;
  await p.runNow();
  assert.equal(p.status().state, 'live');
  fail = true;
  await p.runNow(); // frozen clock: lastErrorAt === lastMsgAt
  assert.equal(p.status().state, 'stale');
  t += 60000 * 2.5 + 1; // past staleMs with the last attempt failed
  assert.equal(p.status().state, 'down');
  fail = false;
  await p.runNow();
  assert.equal(p.status().state, 'live');
  p.stop();
});

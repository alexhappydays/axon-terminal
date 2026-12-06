// News pipeline on five RSS wires recorded 2026-12-03 20:33 UTC (CoinDesk, The Block, Decrypt, Cointelegraph, The Defiant).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('../engine/net/http');
const N = require('../engine/intel/news');

const fx = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', `intel-${n}.json`), 'utf8'));
const RSS = fx('rss'), HL = fx('hl-mids');
const NOW = RSS.capturedAt;
const allRaw = () => Object.entries(RSS.feeds).flatMap(([id, xml]) => N.parseRss(xml, id));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'intel-news-'));
const newsFor = (dir) => new N.News({ dir, getAssets: () => HL.coins, log: () => {} });
const titleCluster = (news, re) => { const a = news.articles.find((x) => re.test(x.title)); assert.ok(a, `no article matching ${re}`); return a.cluster; };

test('parseRss: every recorded item has a title, https link and the wire publish time', () => {
  for (const [id, xml] of Object.entries(RSS.feeds)) {
    const items = N.parseRss(xml, id);
    assert.ok(items.length >= 10, id);
    for (const it of items) {
      assert.ok(it.title.length > 5);
      assert.match(it.link, /^https:\/\//);
      assert.ok(Number.isFinite(it.publishedAt) && it.publishedAt <= NOW + 60e3, `${id} publishedAt`);
      assert.ok(!/<|&amp;/.test(it.title), 'sanitised');
    }
  }
});

test('missing or future publish time is never replaced by Date.now: firstSeenAt is used and labelled', () => {
  const xml = RSS.feeds.coindesk;
  const items = N.parseRss(xml, 'coindesk');
  const undated = N.parseRss(xml.replace(/<pubDate>[^<]*<\/pubDate>/g, ''), 'coindesk');
  assert.ok(undated.every((i) => i.publishedAt === null));
  const news = newsFor(null);
  news.ingest([undated[0]], NOW);
  const a = news.articles[0];
  assert.equal(a.publishedAt, null);
  assert.equal(a.t, NOW);
  assert.equal(a.firstSeenAt, NOW);
  assert.match(a.timeBasis, /first-seen \(wire gave no publish time\)/);
  const future = { ...items[1], publishedAt: NOW + 3 * 3600e3 };
  news.ingest([future], NOW);
  const f = news.articles.find((x) => x.title === items[1].title);
  assert.equal(f.t, NOW);
  assert.equal(f.publishedAt, NOW + 3 * 3600e3); // kept as reported, but not trusted for ordering
  assert.match(f.timeBasis, /in the future/);
});

test('ingest: cross-wire dedupe, persisted seen-set survives restart', () => {
  const dir = tmp();
  const raw = allRaw();
  const news = newsFor(dir);
  const r1 = news.ingest(raw, NOW);
  assert.ok(r1.added > 100);
  const r2 = news.ingest(raw, NOW + 60e3);
  assert.equal(r2.added, 0);
  assert.equal(r2.duplicates, raw.length);
  // Same article relayed by another source with tracking params → recorded as an extra outlet, not a new item.
  const orig = raw.find((x) => x.sourceId === 'coindesk');
  news.ingest([{ ...orig, sourceId: 'cryptopanic', source: 'CryptoPanic · CoinDesk', link: `${orig.link}?utm_source=cryptopanic` }], NOW + 120e3);
  const art = news.articles.find((x) => x.title === orig.title);
  assert.deepEqual(art.alsoIn.map((x) => x.sourceId), ['cryptopanic']);
  news.stop(); // flushes to disk
  const again = newsFor(dir);
  assert.equal(again.ingest(raw, NOW + 180e3).added, 0);
  assert.equal(again.articles.length, news.articles.length);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('story clustering joins the same story across outlets and keeps different stories apart', () => {
  const news = newsFor(null);
  news.ingest(allRaw(), NOW);
  // Same stories, different outlets (recorded headlines).
  assert.equal(titleCluster(news, /^Lido Launches Lending/), titleCluster(news, /^Lido expands into lending/));
  assert.equal(titleCluster(news, /^Sky co-founder Rune Christensen resigns/), titleCluster(news, /^Sky co-founder resigns as foundation director/));
  assert.equal(titleCluster(news, /^South Korea delays crypto income tax/), titleCluster(news, /^South Korean parliament passes bill delaying/));
  // Same theme (post-quantum), different stories.
  assert.notEqual(titleCluster(news, /^StarkWare Targets January Testnet/), titleCluster(news, /^BNB Chain Targets First Post-Quantum/));
  assert.notEqual(titleCluster(news, /^Lido Launches Lending/), titleCluster(news, /^Sky co-founder resigns/));
  // Every clustered (non-root) article reached the threshold against something in its cluster.
  for (const a of news.articles) if (a.cluster !== a.id) assert.ok(a.clusterSim >= N.SIM);
});

test('cluster Intel: stable id, outlets listed, verification heuristics labelled', () => {
  const news = newsFor(null);
  const emitted = [];
  news.on('intel', (l) => emitted.push(...l));
  const raw = allRaw();
  const lidoB = raw.find((x) => /^Lido expands into lending/.test(x.title));
  news.ingest(raw.filter((x) => x !== lidoB), NOW);
  const cid = titleCluster(news, /^Lido Launches Lending/);
  const before = news.clusterIntel(cid);
  assert.equal(before.meta.verification.status !== 'corroborated', true);
  news.ingest([lidoB], NOW + 60e3);
  const after = emitted.filter((i) => i.id === `news:${cid}`).pop();
  assert.equal(after.id, before.id);
  assert.equal(after.meta.outlets.length, 2);
  assert.equal(after.meta.verification.status, 'corroborated'); // The Defiant + The Block (tier A)
  assert.equal(after.meta.verification.heuristic, true);
  assert.equal(after.kind, 'news');
  assert.equal(after.observed, true);
  assert.match(after.source, /\+1$/);
  assert.match(after.body, /Also reported by/);
  for (const i of news.intel(200)) {
    assert.ok(['info', 'notable', 'high'].includes(i.severity));
    assert.ok(i.meta.verification.reasons.length >= 1);
    assert.ok(i.meta.firstSeenAt >= NOW);
  }
});

test('assessVerification heuristics', () => {
  const v = (title, extra = {}) => N.assessVerification({ title, summary: '', sourceId: 'coindesk', tier: 'A', ...extra }).status;
  assert.equal(v('Exchange X reportedly in talks to acquire Y'), 'rumor');
  assert.equal(v('Crypto prime broker FalconX weighs capital raise ahead of potential U.S. listing'), 'rumor');
  assert.equal(v('Bitcoin drops further below $60K as Nvidia chip controversy weighs on stocks'), 'single-source');
  assert.equal(v('What Is Lattice-Based Cryptography? Inside Post-Quantum Security'), 'opinion');
  assert.equal(v('SEC approves spot ETF, according to a filing'), 'attributed');
  assert.equal(v('Some headline', { tags: ['Opinion'] }), 'opinion');
  assert.equal(v('Some post', { social: true, sourceId: 'x', tier: 'E' }), 'unverified-social');
  const two = [{ sourceId: 'decrypt', tier: 'B' }, { sourceId: 'cointelegraph', tier: 'B' }];
  assert.equal(N.assessVerification({ title: 'Plain event', summary: '' }, two).status, 'multi-source');
  const r = N.assessVerification({ title: 'Token Z reportedly delisted', summary: '' }, [...two, { sourceId: 'coindesk', tier: 'A' }]);
  assert.equal(r.status, 'rumor');
  assert.ok(r.reasons.some((x) => /repetition is not confirmation/.test(x)));
});

test('classify (ported) and asset tagging', () => {
  assert.equal(N.classify('Hackers drain $10M from bridge'), 'security');
  assert.equal(N.classify('SEC sues exchange'), 'regulation');
  assert.equal(N.classify('Bitcoin ETF outflow streak'), 'etf');   // ETF headlines have their own category since the global-news work
  assert.equal(N.classify('BlackRock adds bitcoin to its treasury'), 'institutional');
  assert.equal(N.classify('Fed signals rate cut'), 'macro');
  assert.equal(N.classify('A quiet day'), 'other');
  const u = new Set(HL.coins);
  assert.deepEqual(N.extractAssets('Bitcoin and Solana rally', u).sort(), ['BTC', 'SOL']);
  assert.deepEqual(N.extractAssets('NOT A DRILL: markets', u), []); // all-caps English word, not the NOT token
  assert.deepEqual(N.extractAssets('$NOT jumps 20%', u), ['NOT']);
  assert.deepEqual(N.extractAssets('ETF approval', u), []);
});

test('scoreItems hook: maps by id, clamps, filters assets, falls back to keywords and says so', async () => {
  const news = newsFor(null);
  news.ingest(allRaw().slice(0, 6), NOW);
  const items = news.articles.slice(0, 4);
  const universe = new Set(HL.coins);
  const scorer = async (batch) => {
    assert.ok(batch.every((b) => typeof b.title === 'string' && 'verification' in b && !('link' in b)));
    return [
      { id: batch[1].id, sentiment: 5, impact: 0.9, assets: ['ETH', 'NOTACOIN'], takeaway: '<b>bold</b> take', confidence: 0.7 },
      { id: batch[0].id, sentiment: -0.4, impact: -2 },
      { id: 'unknown', sentiment: 1, impact: 1 },
      { id: batch[2].id, sentiment: 'high', impact: 1 },
    ];
  };
  scorer.label = 'claude-test';
  const r = await N.scoreItems(items, scorer, { universe, now: 7 });
  assert.equal(r.scored, 2);
  assert.equal(r.fallback, 2);
  assert.equal(items[1].score.sentiment, 1);
  assert.equal(items[1].score.by, 'claude-test');
  assert.equal(items[1].score.takeaway, 'bold take');
  assert.ok(items[1].assets.includes('ETH') && !items[1].assets.includes('NOTACOIN'));
  assert.equal(items[0].score.impact, 0);
  assert.equal(items[2].score.by, 'keywords');
  assert.match(items[2].score.fallbackReason, /no result/);
  const boom = async () => { throw new Error('rate limited'); };
  const r2 = await N.scoreItems(items, boom, { universe });
  assert.equal(r2.scored, 0);
  assert.equal(r2.error, 'rate limited');
  assert.ok(items.every((i) => i.score.by === 'keywords' && i.score.fallbackReason === 'rate limited'));
  // Keyword impact alone never reaches "high".
  const kw = await N.keywordScorer([{ id: 'a', title: 'surge rally soar jump gain bullish record high breakout' }]);
  assert.ok(kw[0].impact <= 0.6);
});

test('News.setScorer re-emits cluster Intel with the score after ingest', async () => {
  const news = newsFor(null);
  const scorer = async (batch) => batch.map((b) => ({ id: b.id, sentiment: 0.5, impact: 0.8, takeaway: 'test takeaway' }));
  scorer.label = 'claude-test';
  news.setScorer(scorer);
  const emitted = [];
  news.on('intel', (l) => emitted.push(...l));
  const scored = new Promise((res) => news.once('scored', res));
  news.ingest(allRaw().filter((x) => x.sourceId === 'theblock').slice(0, 3), NOW);
  const s = await scored;
  assert.equal(s.scored, 3);
  const last = emitted.slice(-1)[0];
  assert.equal(last.meta.score.by, 'claude-test');
  // The model's takeaway is inference: kept in meta.score (observed:false), never in the observed item's body.
  assert.equal(last.meta.score.takeaway, 'test takeaway');
  assert.equal(last.meta.score.observed, false);
  assert.doesNotMatch(last.body || '', /test takeaway/);
  assert.equal(last.confidence, undefined);
  assert.equal(news.status().scorer, 'claude-test');
});

test('parseCryptoPanic / parseX (API shapes; not recorded: both need user credentials)', () => {
  const cp = N.parseCryptoPanic({ results: [{ id: 1, title: 'T <i>x</i>', published_at: '2026-12-03T20:00:00Z', url: 'https://cryptopanic.com/news/1/t', source: { title: 'CoinDesk', domain: 'coindesk.com' } }] });
  assert.equal(cp[0].sourceId, 'coindesk'); // inherits the outlet's tier
  assert.equal(cp[0].title, 'T x');
  assert.equal(cp[0].publishedAt, Date.parse('2026-12-03T20:00:00Z'));
  assert.throws(() => N.parseCryptoPanic({}), /no results/);
  const x = N.parseX({ data: [{ id: '123', text: 'hello', author_id: 'u', created_at: '2026-12-03T20:00:00.000Z', public_metrics: { like_count: 2, retweet_count: 1 } }], includes: { users: [{ id: 'u', username: 'someone' }] } });
  assert.equal(x[0].source, 'X · @someone');
  assert.equal(x[0].link, 'https://x.com/i/web/status/123');
  assert.equal(x[0].reach, 4);
});

test('pollSource: RSS through http.js; unconfigured sources and dropped Reddit are reported, not hidden', async (t) => {
  const saved = http.request;
  t.after(() => { http.request = saved; });
  http.request = async ({ url, parse }) => {
    assert.equal(parse, 'text');
    if (url.includes('coindesk')) return { data: RSS.feeds.coindesk };
    throw new http.HttpError('cointelegraph.com: HTTP 503', { status: 503 });
  };
  const news = new N.News({ getAssets: () => HL.coins, getSecrets: () => ({}), log: () => {} });
  for (const p of news.pollers) p.stopped = false;
  const ok = await news.pollers.find((p) => p.id === 'news-coindesk').runNow();
  assert.equal(ok.ok, true);
  const bad = await news.pollers.find((p) => p.id === 'news-cointelegraph').runNow();
  assert.equal(bad.ok, false);
  const cp = await news.pollers.find((p) => p.id === 'news-cryptopanic').runNow();
  assert.match(cp.summary, /not configured/);
  const st = news.status();
  const by = Object.fromEntries(st.sources.map((s) => [s.id, s]));
  assert.equal(by.coindesk.state, 'live');
  assert.ok(by.coindesk.items > 0 && by.coindesk.newestPublishedAt > 0);
  assert.equal(by.cointelegraph.state, 'down');
  assert.match(by.cointelegraph.lastError, /503/);
  assert.equal(by.cryptopanic.configured, false);
  // Unconfigured and dropped sources are never shown as live, and states stay inside the contract enum.
  const ENUM = ['connecting', 'live', 'stale', 'down', 'stopped'];
  for (const s of st.sources) assert.ok(ENUM.includes(s.state), `${s.id} state ${s.state}`);
  for (const id of ['cryptopanic', 'x']) {
    assert.equal(by[id].state, 'stopped');
    assert.match(by[id].reason, /^not configured: needs /);
    assert.equal(by[id].msgs, 0);
    assert.equal(by[id].lastMsgAt, null);
  }
  assert.equal(by.reddit.state, 'stopped');
  assert.equal(by.reddit.disabled, true);
  assert.match(by.reddit.reason, /403/);
  for (const p of news.pollers) p.stop();
});

test('A credential added later turns the gated source on (reconfigure), and its first real poll is not pre-dated', async (t) => {
  const saved = { getJson: http.getJson };
  t.after(() => Object.assign(http, saved));
  let secrets = {};
  const asked = [];
  http.getJson = async (url) => {
    asked.push(url.replace(/auth_token=[^&]+/, 'auth_token=REDACTED'));
    return { results: [{ id: 1, title: 'Relayed CoinDesk story about Solana', published_at: new Date(NOW - 60e3).toISOString(), url: 'https://cryptopanic.com/news/1/t', source: { title: 'CoinDesk', domain: 'coindesk.com' } }] };
  };
  const news = new N.News({ getAssets: () => HL.coins, getSecrets: () => secrets, log: () => {} });
  const cp = news.pollers.find((p) => p.id === 'news-cryptopanic');
  cp.stopped = false;
  t.after(() => cp.stop());
  await cp.runNow();
  assert.equal(asked.length, 0); // no request without a token
  secrets = { cryptopanic: 'test-token' };
  const pending = news.status().sources.find((s) => s.id === 'cryptopanic');
  assert.equal(pending.state, 'connecting'); // token present, no real poll yet
  assert.equal(pending.msgs, 0);
  await news.reconfigure();
  assert.equal(asked.length, 1);
  assert.match(asked[0], /auth_token=REDACTED/);
  const live = news.status().sources.find((s) => s.id === 'cryptopanic');
  assert.equal(live.state, 'live');
  assert.equal(live.configured, true);
  assert.equal(live.items, 1);
});

test('a second outlet joining with an identical URL/title re-sends the cluster Intel (same id, new outlets)', () => {
  const news = newsFor(null);
  const emitted = [];
  news.on('intel', (l) => emitted.push(...l));
  const orig = allRaw().find((x) => x.sourceId === 'decrypt');
  news.ingest([orig], NOW);
  const first = emitted.at(-1);
  assert.equal(first.meta.outlets.length, 1);
  const n = emitted.length;
  const r = news.ingest([{ ...orig, sourceId: 'coindesk', source: 'CoinDesk', link: 'https://www.coindesk.com/x/relay' }], NOW + 60e3);
  assert.equal(r.added, 0);
  assert.equal(r.clustersTouched, 1);
  assert.equal(emitted.length, n + 1);
  const again = emitted.at(-1);
  assert.equal(again.id, first.id);
  assert.equal(again.meta.outlets.length, 2);
  assert.match(again.source, /\+1$/);
  assert.notEqual(again.meta.verification.status, 'single-source');
  // The same outlet again changes nothing and re-sends nothing.
  news.ingest([{ ...orig, sourceId: 'coindesk', source: 'CoinDesk', link: 'https://www.coindesk.com/x/relay' }], NOW + 120e3);
  assert.equal(emitted.length, n + 1);
});

test('asset tagging: ordinary words are not tickers; unambiguous project names still are', () => {
  const u = new Set(HL.coins);
  const tag = (s) => N.extractAssets(s, u).sort();
  assert.deepEqual(tag('Bitcoin trades near $92,000 as traders eye Fed'), ['BTC']);
  assert.deepEqual(tag('Market optimism fades after Fed minutes'), []);
  assert.deepEqual(tag('Stellar quarter for Coinbase as revenue jumps'), []);
  assert.deepEqual(tag('Ripple effects of the Fed decision hit altcoins'), []);
  assert.deepEqual(tag('An avalanche of liquidations hits crypto'), []);
  assert.deepEqual(tag('Fed Decision Sends Ripple Effects Through Markets'), []);
  assert.deepEqual(tag('An Avalanche Of Liquidations Hits Crypto'), []);
  for (const [s, want] of [['NEAR Protocol unveils new intents upgrade', 'NEAR'], ['Optimism Foundation sells OP tokens', 'OP'],
    ['Stellar Development Foundation backs new wallet', 'XLM'], ['SEC drops case against Ripple', 'XRP'], ['Ripple Labs wins appeal', 'XRP'],
    ['Visa expands stablecoin settlement to Avalanche', 'AVAX'], ['$NEAR jumps 12%', 'NEAR']]) {
    if (u.has(want)) assert.ok(tag(s).includes(want), `${s} → ${want}`);
  }
  // On the recorded wires, no headline is tagged NEAR from the word "near" alone.
  for (const a of allRaw()) {
    if (tag(`${a.title}. ${a.summary}`).includes('NEAR')) assert.match(`${a.title} ${a.summary}`, /near protocol|\$NEAR|NEAR (Foundation|Intents)/i, a.title);
  }
});

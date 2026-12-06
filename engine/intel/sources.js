// Intelligence source registry and the small utilities every Track B module shares:
// - news wire registry with credibility tiers and the reasoning behind each tier
// - text sanitising (all external text is untrusted: plain text only, capped)
// - Intel item construction/validation (contract shape)
// - crash-safe JSON cache files (atomic write, corrupt files quarantined and reported)
// - Poller: single-flight REST polling with backoff and a Feed-status-shaped status()
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------------------------------------------------------------- credibility tiers
// Tiers describe the outlet, not the individual story. They feed the verified-vs-rumor
// heuristics in news.js and are shown to the user next to every headline.
const TIERS = {
  P: { weight: 0.95, label: 'Official source', meaning: 'The institution\'s own press release: a primary source for what it announced, not for how markets will react.' },
  A: { weight: 0.85, label: 'Established newsroom', meaning: 'Original reporting, named editors, published corrections policy; still a secondary source.' },
  B: { weight: 0.65, label: 'Trade publication', meaning: 'Mix of original reporting, aggregation and sponsored/press-release content; verify material claims.' },
  C: { weight: 0.5, label: 'Advocacy / niche outlet', meaning: 'Editorial line is openly partisan to an asset or thesis; good on its beat, biased framing likely.' },
  D: { weight: 0.4, label: 'Aggregator', meaning: 'Re-links third-party stories of mixed quality; credibility is that of the underlying outlet.' },
  E: { weight: 0.25, label: 'Social post', meaning: 'Unedited and unverified; treat as a lead until a primary or tier-A source confirms.' },
};

// News sources. `enabled:false` sources stay listed so the UI can say honestly why they are off.
const NEWS_SOURCES = {
  coindesk: { name: 'CoinDesk', kind: 'rss', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/', tier: 'A',
    reasoning: 'Long-running newsroom with a public editorial policy and corrections; frequent original/scoop reporting.' },
  theblock: { name: 'The Block', kind: 'rss', url: 'https://www.theblock.co/rss.xml', tier: 'A',
    reasoning: 'Dedicated newsroom with original reporting and a research arm; corrections are issued on stories.' },
  decrypt: { name: 'Decrypt', kind: 'rss', url: 'https://decrypt.co/feed', tier: 'B',
    reasoning: 'Edited publication with original pieces, but a large share of explainers, opinion and aggregated market recaps.' },
  cointelegraph: { name: 'Cointelegraph', kind: 'rss', url: 'https://cointelegraph.com/rss', tier: 'B',
    reasoning: 'High volume and fast, heavy on aggregation and price commentary; publicly retracted a false spot-ETF approval post in Oct 2023.' },
  thedefiant: { name: 'The Defiant', kind: 'rss', url: 'https://thedefiant.io/feed', tier: 'B',
    reasoning: 'DeFi-focused trade outlet; good protocol coverage, smaller newsroom, some sponsored/press-release items.' },
  cryptoslate: { name: 'CryptoSlate', kind: 'rss', url: 'https://cryptoslate.com/feed/', tier: 'B',
    reasoning: 'Trade publication mixing original analysis with aggregated news and press releases.' },
  bitcoinmagazine: { name: 'Bitcoin Magazine', kind: 'rss', url: 'https://bitcoinmagazine.com/feed', tier: 'C',
    reasoning: 'Openly Bitcoin-advocacy outlet (BTC Inc); reliable on Bitcoin-specific events, framing is partisan.' },
  // --- Global news intelligence: official sources and general finance wires (scope 'global').
  // `category` fixes the topic for an institution that only publishes on one; wires are classified per headline.
  fed: { name: 'Federal Reserve', kind: 'rss', url: 'https://www.federalreserve.gov/feeds/press_all.xml', tier: 'P', scope: 'global', category: 'macro',
    reasoning: 'The Federal Reserve Board\'s own press releases (rate decisions, statements, enforcement).' },
  ecb: { name: 'ECB', kind: 'rss', url: 'https://www.ecb.europa.eu/rss/press.html', tier: 'P', scope: 'global', category: 'macro',
    reasoning: 'The European Central Bank\'s own press releases and decisions.' },
  bis: { name: 'BIS', kind: 'rss', url: 'https://www.bis.org/doclist/all_pressrels.rss', tier: 'P', scope: 'global', category: 'macro',
    reasoning: 'Bank for International Settlements press releases (central-bank and banking standards).' },
  sec: { name: 'SEC', kind: 'rss', url: 'https://www.sec.gov/news/pressreleases.rss', tier: 'P', scope: 'global', category: 'regulation',
    reasoning: 'The US Securities and Exchange Commission\'s own press releases (rules, charges, settlements).' },
  cftc: { name: 'CFTC', kind: 'rss', url: 'https://www.cftc.gov/RSS/RSSGP/rssgp.xml', tier: 'P', scope: 'global', category: 'regulation',
    reasoning: 'The US Commodity Futures Trading Commission\'s own press releases (derivatives rules and enforcement).' },
  cnbc: { name: 'CNBC Finance', kind: 'rss', url: 'https://www.cnbc.com/id/10000664/device/rss/rss.html', tier: 'A', scope: 'global',
    reasoning: 'Large financial newsroom with named editors; fast on market-moving headlines, secondary on crypto specifics.' },
  marketwatch: { name: 'MarketWatch', kind: 'rss', url: 'https://feeds.content.dowjones.io/public/rss/mw_topstories', tier: 'A', scope: 'global',
    reasoning: 'Dow Jones financial newsroom; top stories mix breaking market news with personal-finance pieces.' },
  cryptopanic: { name: 'CryptoPanic', kind: 'api', url: 'https://cryptopanic.com/api/developer/v2/posts/', tier: 'D', needs: 'cryptopanic token',
    reasoning: 'Aggregator of links from many outlets and blogs; the underlying source decides credibility.' },
  x: { name: 'X', kind: 'social', url: 'https://api.x.com/2/tweets/search/recent', tier: 'E', needs: 'X API bearer token (paid tier)',
    reasoning: 'Individual posts are unedited; official project/regulator accounts are primary sources only for their own announcements.' },
  reddit: { name: 'Reddit', kind: 'social', url: 'https://www.reddit.com/r/CryptoCurrency/hot.json', tier: 'E', enabled: false,
    disabledReason: 'Dropped: Reddit returns HTTP 403 to unauthenticated API requests (every test on 2026-12-03); it needs OAuth app credentials this build does not have.',
    reasoning: 'Community discussion, not reporting.' },
};

function credibility(sourceId) {
  const s = NEWS_SOURCES[sourceId];
  const tier = s ? s.tier : 'E';
  return { tier, weight: TIERS[tier].weight, label: TIERS[tier].label, reasoning: s ? s.reasoning : 'Unknown source: treated as unverified.' };
}

// CryptoPanic relays third-party outlets; when the outlet is one we rate, inherit its tier.
const DOMAIN_TO_SOURCE = {
  'coindesk.com': 'coindesk', 'theblock.co': 'theblock', 'decrypt.co': 'decrypt', 'cointelegraph.com': 'cointelegraph',
  'thedefiant.io': 'thedefiant', 'cryptoslate.com': 'cryptoslate', 'bitcoinmagazine.com': 'bitcoinmagazine',
};

// ---------------------------------------------------------------- text sanitising
const text = (v) => (v == null ? '' : typeof v === 'object' ? String(v['#text'] ?? '') : String(v));
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'", '#8217': '’', '#8216': '‘', '#8220': '“', '#8221': '”', '#8211': '–', '#8212': '—', '#038': '&' };
const TAG = /<[^>]*>/g;
// Strips tags, decodes the common entities (others become a space), strips tags again (so encoded markup such
// as "&lt;img onerror=…&gt;" cannot come back as live HTML), neutralises any remaining "<" that could open a
// tag, collapses whitespace and caps length. Output is plain text; renderers must still use textContent/escaping.
function clean(s, n = 260) {
  return text(s)
    .replace(TAG, ' ')
    .replace(/&(#?[a-z0-9]+);/gi, (m, e) => {
      const k = e.toLowerCase();
      if (ENT[k] != null) return ENT[k];
      const num = /^#x([0-9a-f]+)$/.exec(k) ? parseInt(k.slice(2), 16) : /^#(\d+)$/.exec(k) ? Number(k.slice(1)) : NaN;
      return Number.isFinite(num) && num > 31 && num < 0x10000 ? String.fromCharCode(num) : ' ';
    })
    .replace(/<[a-z/!?][^>]*>/gi, ' ') // decoded tags only (a "<" followed by a space is a comparison, kept)
    .replace(/<(?=[a-z/!?])/gi, '‹') // an unterminated "<tag" left after decoding; "BTC < $90K" is kept
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, n);
}
const safeLink = (u) => { const s = text(u).trim(); return /^https:\/\/[^\s"'<>]+$/i.test(s) ? s.slice(0, 600) : ''; };

// Canonical form of a URL for cross-wire dedupe: lowercase host, no www, no tracking params, no fragment or trailing slash.
function normUrl(u) {
  try {
    const x = new URL(u);
    x.hash = '';
    for (const k of [...x.searchParams.keys()]) if (/^(utm_|fbclid|gclid|mc_|ref$|source$)/i.test(k)) x.searchParams.delete(k);
    const host = x.host.toLowerCase().replace(/^www\./, '');
    return `${host}${x.pathname.replace(/\/+$/, '')}${x.search}`;
  } catch { return ''; }
}
const hashId = (s, n = 16) => crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, n);

// ---------------------------------------------------------------- Intel items
const INTEL_KINDS = new Set(['news', 'analysis', 'whale', 'onchain', 'anomaly', 'signal', 'macro', 'risk', 'liquidation']);
const SEVERITIES = new Set(['info', 'notable', 'high']);
// Builds a contract-shaped Intel item; throws on programmer error so bad shapes never reach the UI.
function makeIntel(o) {
  if (!o || !o.id || !Number.isFinite(o.t)) throw new Error('intel item needs id and numeric t');
  if (!INTEL_KINDS.has(o.kind)) throw new Error(`intel kind ${o.kind} not allowed`);
  const sev = SEVERITIES.has(o.severity) ? o.severity : 'info';
  const item = {
    id: String(o.id), t: o.t, kind: o.kind, title: clean(o.title, 240), assets: Array.isArray(o.assets) ? [...new Set(o.assets.filter(Boolean).map(String))].slice(0, 8) : [],
    severity: sev, source: clean(o.source, 80), observed: o.observed === true,
  };
  if (o.body) item.body = clean(o.body, 1200);
  const link = safeLink(o.link);
  if (link) item.link = link;
  if (Number.isFinite(o.confidence)) item.confidence = Math.max(0, Math.min(1, o.confidence));
  if (o.agent) item.agent = String(o.agent);
  if (o.meta && typeof o.meta === 'object') item.meta = o.meta; // structured extras (verification, score, window...)
  return item;
}

// ---------------------------------------------------------------- JSON cache files
// Reads a JSON file. Missing → fallback. Corrupt → renamed to *.corrupt-<ts>, reported via log, fallback returned.
function loadJson(file, fallback, log = defaultLog) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') log('warn', `cache read failed ${path.basename(file)}: ${e.message}`); return fallback; }
  try { return JSON.parse(raw); } catch (e) {
    const q = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, q); } catch { /* best effort */ }
    log('error', `cache file ${path.basename(file)} was corrupt (${e.message}); quarantined as ${path.basename(q)}`);
    return fallback;
  }
}
// Atomic write: temp file + rename. Returns true/false and logs failures (never throws).
function saveJson(file, data, log = defaultLog) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, file);
    return true;
  } catch (e) { log('error', `cache write failed ${path.basename(file)}: ${e.message}`); return false; }
}

function defaultLog(level, msg) { if (level === 'error' || level === 'warn') console.warn(`[intel:${level}] ${msg}`); }

// ---------------------------------------------------------------- Poller
// Runs `run()` every `everyMs`, single-flight, never throws. On failure retries sooner with backoff
// (capped at everyMs). status() follows the contract's Feed status shape (kind 'rest').
// `onSuccess(out)` / `onFailure(out)` run after the outcome has been recorded, so views that derive `stale`
// from status() see the current state; modules publish their snapshots from there, not from inside run()
// (a failure re-publishes the kept snapshot so consumers learn it is now stale).
class Poller {
  constructor({ id, name, everyMs, run, onSuccess, onFailure, log = defaultLog, staleMs, firstDelayMs = 0, now = Date.now }) {
    Object.assign(this, { id, name, everyMs, run, onSuccess, onFailure, log, staleMs: staleMs || everyMs * 2.5, firstDelayMs, now });
    this.timer = null; this.busy = false; this.stopped = true; this.fails = 0;
    this.st = { since: 0, lastMsgAt: 0, msgs: 0, failures: 0, lastError: null, lastErrorAt: 0, lastRunMs: null, lastSummary: null };
  }
  start() {
    if (!this.stopped) return;
    this.stopped = false; this.st.since = this.now();
    this._schedule(this.firstDelayMs);
  }
  stop() { this.stopped = true; if (this.timer) clearTimeout(this.timer); this.timer = null; }
  _schedule(ms) {
    if (this.stopped) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.runNow(), ms);
    if (this.timer.unref) this.timer.unref();
  }
  // Runs immediately (skipped if a run is already in flight). Resolves to { ok, error?, summary? }.
  async runNow() {
    if (this.busy) return { ok: false, skipped: true };
    this.busy = true;
    const t0 = this.now();
    let out;
    try {
      const summary = await this.run();
      this.fails = 0;
      Object.assign(this.st, { lastMsgAt: this.now(), msgs: this.st.msgs + 1, lastRunMs: this.now() - t0, lastSummary: summary == null ? null : String(summary).slice(0, 200) });
      out = { ok: true, summary };
    } catch (e) {
      this.fails++;
      Object.assign(this.st, { failures: this.st.failures + 1, lastError: String(e && e.message || e).slice(0, 300), lastErrorAt: this.now(), lastRunMs: this.now() - t0 });
      this.log('warn', `${this.name}: ${this.st.lastError}`);
      out = { ok: false, error: this.st.lastError };
    } finally {
      this.busy = false;
    }
    const hook = out.ok ? this.onSuccess : this.onFailure;
    if (hook) {
      try { hook(out); } catch (e) { this.log('error', `${this.name} publish failed: ${e.stack || e.message}`); }
    }
    const next = out.ok ? this.everyMs : Math.min(this.everyMs, 15000 * 2 ** Math.min(6, this.fails - 1));
    this._schedule(next);
    return out;
  }
  status() {
    const now = this.now(), s = this.st;
    // `fails` counts consecutive failures since the last success, so it says exactly whether the latest
    // attempt failed (timestamps can tie within one millisecond).
    const lastFailed = this.fails > 0;
    let state;
    if (this.stopped) state = 'stopped';
    else if (!s.lastMsgAt) state = s.failures ? 'down' : 'connecting';
    else if (now - s.lastMsgAt > this.staleMs) state = lastFailed ? 'down' : 'stale';
    else state = lastFailed ? 'stale' : 'live'; // last attempt failed: data kept but not refreshing
    return { id: this.id, name: this.name, kind: 'rest', state, since: s.since, lastMsgAt: s.lastMsgAt || null, msgs: s.msgs, rate: null,
      reconnects: 0, lastError: s.lastError, lastErrorAt: s.lastErrorAt || null, failures: s.failures, lagMs: null, everyMs: this.everyMs, lastSummary: s.lastSummary };
  }
}

module.exports = {
  TIERS, NEWS_SOURCES, DOMAIN_TO_SOURCE, credibility,
  text, clean, safeLink, normUrl, hashId,
  INTEL_KINDS, makeIntel,
  loadJson, saveJson, defaultLog,
  Poller,
};

// News intelligence (deterministic; no LLM calls here).
// Sources: 7 RSS wires, CryptoPanic (user token), X recent search (user bearer). Reddit is dropped (403).
// Pipeline per batch: fetch → sanitise → cross-wire dedupe (canonical URL / identical title) with the
// seen-set persisted to disk → story clustering by title similarity → category (ported classify()) →
// asset tagging → verified-vs-rumor HEURISTICS → Intel items (one per story cluster, re-emitted with the same
// id when more outlets join). Scoring is pluggable: scoreItems(items, scorer) is the hook the News agent
// uses for Claude scoring; without a scorer the ported keyword scorer runs and is labelled by:'keywords'.
// Time: publishedAt is the wire's own timestamp or null (never Date.now); firstSeenAt is when we first saw it.
const path = require('path');
const { EventEmitter } = require('events');
const { XMLParser } = require('fast-xml-parser');
const http = require('../net/http');
const clock = require('../net/clock');
const S = require('./sources');

const { clean, safeLink, normUrl, hashId, text } = S;
const parser = new XMLParser({ ignoreAttributes: false, processEntities: true, htmlEntities: true });
const H = 3600e3;

// ---------------------------------------------------------------- parsing (pure)
function atomLink(l) {
  if (Array.isArray(l)) { const alt = l.find((x) => x && (x['@_rel'] === 'alternate' || !x['@_rel'])); return atomLink(alt || l[0]); }
  return l && typeof l === 'object' ? l['@_href'] || l['#text'] : l;
}
const parseTime = (v) => { const t = Date.parse(text(v).trim()); return Number.isFinite(t) && t > 0 ? t : null; };

/** RSS/Atom XML → raw articles. publishedAt is null when the feed gives no parseable date. */
function parseRss(xml, sourceId) {
  const src = S.NEWS_SOURCES[sourceId];
  const doc = parser.parse(xml);
  // RSS 2.0, Atom, and RSS 1.0 / RDF (items sit beside the channel, as the BIS feed does).
  let items = (doc && doc.rss && doc.rss.channel && doc.rss.channel.item) || (doc && doc.feed && doc.feed.entry) || (doc && doc['rdf:RDF'] && doc['rdf:RDF'].item) || [];
  if (!Array.isArray(items)) items = [items];
  return items.slice(0, 40).map((it) => {
    const cats = Array.isArray(it.category) ? it.category : it.category != null ? [it.category] : [];
    return {
      sourceId, source: src ? src.name : sourceId, title: clean(it.title, 220),
      link: safeLink(atomLink(it.link)), summary: clean(it.description || it.summary || it['content:encoded'], 320),
      publishedAt: parseTime(it.pubDate || it.published || it.updated || it['dc:date']),
      tags: cats.map((c) => clean(c, 40)).filter(Boolean).slice(0, 8),
    };
  }).filter((x) => x.title);
}

/** CryptoPanic posts (v1 or developer/v2 shape). Credibility follows the underlying outlet when we rate it. */
function parseCryptoPanic(j) {
  if (!j || !Array.isArray(j.results)) throw new Error('CryptoPanic: unexpected body (no results array)');
  return j.results.slice(0, 40).map((p) => {
    const domain = String((p.source && p.source.domain) || p.domain || '').toLowerCase().replace(/^www\./, '');
    const via = S.DOMAIN_TO_SOURCE[domain];
    return {
      sourceId: via || 'cryptopanic', via: 'cryptopanic',
      source: `CryptoPanic · ${clean((p.source && p.source.title) || domain || 'unknown', 40)}`,
      title: clean(p.title, 220), link: safeLink(p.original_url || p.url), summary: clean(p.description, 320),
      publishedAt: parseTime(p.published_at), tags: [],
    };
  }).filter((x) => x.title);
}

/** X recent-search response → raw articles (social). */
function parseX(j) {
  if (!j || (j.data && !Array.isArray(j.data))) throw new Error('X: unexpected body');
  const users = Object.fromEntries(((j.includes && j.includes.users) || []).map((u) => [u.id, u.username]));
  return (j.data || []).map((t) => ({
    sourceId: 'x', social: true, source: `X · @${clean(users[t.author_id] || 'unknown', 20)}`, title: clean(t.text, 280),
    link: /^\d+$/.test(String(t.id)) ? `https://x.com/i/web/status/${t.id}` : '', summary: '', publishedAt: parseTime(t.created_at), tags: [],
    reach: ((t.public_metrics && t.public_metrics.like_count) || 0) + 2 * ((t.public_metrics && t.public_metrics.retweet_count) || 0),
  })).filter((x) => x.title);
}

// ---------------------------------------------------------------- category (ported from baseline extras.js)
const CATS = [
  ['security', /hack|exploit|stolen|breach|drain|attack/],
  ['regulation', /\bsec\b|regulat|lawsuit|court|\bban|\bbill\b|congress|senate|legal|sanction/],
  ['etf', /\betfs?\b|\betps?\b|exchange-traded/],
  ['institutional', /etf|blackrock|fidelity|institution|treasury|inflow|outflow|\bfunds?\b/],
  ['macro', /\bfed\b|rate cut|interest rate|inflation|\bcpi\b|jobs|tariff|recession|powell/],
  ['listing', /\blist|delist|launch|mainnet|airdrop/],
  ['adoption', /partner|adopt|integrat|payment|accept/],
  ['price_action', /price|rally|surge|plunge|drop|liquidat|all-time|record|slump|soar/],
];
const classify = (title) => (CATS.find(([, re]) => re.test(String(title).toLowerCase())) || ['other'])[0];

// ---------------------------------------------------------------- asset tagging (ported lexicon coin extraction)
// Names that are not ordinary English words: matched case-insensitively.
const ALIAS = {
  bitcoin: 'BTC', ethereum: 'ETH', ether: 'ETH', solana: 'SOL', dogecoin: 'DOGE', hyperliquid: 'HYPE',
  cardano: 'ADA', chainlink: 'LINK', binance: 'BNB', litecoin: 'LTC', polkadot: 'DOT', tron: 'TRX',
  toncoin: 'TON', arbitrum: 'ARB', aptos: 'APT', uniswap: 'UNI', aave: 'AAVE', ethena: 'ENA',
  monero: 'XMR', zcash: 'ZEC', polygon: 'POL', sui: 'SUI', celestia: 'TIA', pepe: 'kPEPE', bonk: 'kBONK', shiba: 'kSHIB',
};
// Project names that are also ordinary words ("near $90K", "market optimism", "ripple effects", "an avalanche
// of liquidations", "a stellar quarter"): only an unambiguous form counts. A capitalised name (case-sensitive)
// counts only when it is not the first word of the headline or of a sentence/clause, since headline title-case
// and sentence starts capitalise ordinary words too, and when the next word does not mark the ordinary sense.
const WORD_ALIAS = [
  { asset: 'NEAR', phrase: /\bnear (protocol|foundation|intents|blockchain|network|token)\b/i },
  { asset: 'OP', phrase: /\b(optimism (foundation|network|mainnet|superchain|collective|rollup|governance|token)|op mainnet|op stack|superchain)\b/i },
  { asset: 'XLM', phrase: /\b(stellar (lumens|network|development foundation|blockchain|token)|lumens)\b/i },
  { asset: 'XRP', phrase: /\b(ripple labs|rlusd)\b/i, cap: 'Ripple', notBefore: /^\s+(effects?|through|across)\b/i },
  { asset: 'AVAX', phrase: /\b(avalanche (network|blockchain|foundation|c-chain|subnets?|l1s?|ecosystem|token)|ava labs)\b/i, cap: 'Avalanche', notBefore: /^\s+of\b/i },
];
// True when `word` occurs capitalised, not as the first word of the text or of a sentence/clause, and not followed by `notBefore`.
function capitalisedMention(raw, word, notBefore) {
  const re = new RegExp(`\\b${word}\\b`, 'g');
  for (let m; (m = re.exec(raw));) {
    const before = raw.slice(0, m.index);
    if (!before.trim() || /[.!?:;|"“‘(—–-]\s*$/.test(before)) continue;
    if (notBefore && notBefore.test(raw.slice(m.index + word.length))) continue;
    return true;
  }
  return false;
}
// Tickers that are also ordinary (often all-caps headline) words: only matched with a leading "$".
const TICKER_STOP = new Set(['NOT', 'GAS', 'ACE', 'ALT', 'ME', 'PEOPLE', 'SUPER', 'MEME', 'IO', 'BIO', 'ANIME', 'LAYER', 'INIT', 'PUMP', 'STABLE',
  'USELESS', 'MOVE', 'PROVE', 'SKY', 'CHIP', 'GOAT', 'TURBO', 'BABY', 'MET', 'ZEN', 'NEO', 'GRASS', 'SAND', 'HYPER', 'MEGA', 'MON', 'LIT',
  'GRAM', 'CC', 'AERO', 'TRUMP', 'WIF', 'NIL', 'APEX', 'CASH', 'POL', 'NEAR', 'OP', 'S', 'W', 'ETF', 'SEC', 'CEO', 'USD', 'AI', 'ATH', 'CPI', 'FED', 'GDP']);
function extractAssets(str, universe) {
  if (!universe || !universe.size) return [];
  const raw = String(str), low = raw.toLowerCase(), out = new Set();
  for (const [k, v] of Object.entries(ALIAS)) if (universe.has(v) && new RegExp(`\\b${k}\\b`).test(low)) out.add(v);
  for (const w of WORD_ALIAS) {
    if (!universe.has(w.asset) || out.has(w.asset)) continue;
    if (w.phrase.test(raw) || (w.cap && capitalisedMention(raw, w.cap, w.notBefore))) out.add(w.asset);
  }
  for (const m of raw.match(/\$?\b[A-Z][A-Z0-9]{1,9}\b/g) || []) {
    const dollar = m.startsWith('$'), c = m.replace('$', '');
    if (!universe.has(c) || (TICKER_STOP.has(c) && !dollar) || (c.length < 3 && !dollar)) continue;
    out.add(c);
  }
  return [...out].slice(0, 6);
}

// ---------------------------------------------------------------- verified-vs-rumor HEURISTICS
// These are pattern rules over the headline/summary plus how many independent outlets carry the story.
// They are labelled heuristic everywhere they surface; they do not establish truth.
// Rumor and attribution markers are checked in title + summary; opinion markers only in the title and the
// feed's own category tags (summaries of news pieces often contain "here's why"/"how to").
const RUMOR = [/\breportedly\b/, /\brumou?r/, /\bsources? (say|said|familiar|close)/, /\bpeople (familiar|close)\b/, /\bunconfirmed\b/, /\ballegedly\b/,
  /\bspeculat(ion|es|ed) (that|about)\b/, /\bin talks\b/, /\bis said to\b/, /\baccording to (a )?(report|insider)/,
  /\b(weighs?|mulls?|considers?|considering|eyes|explor(es|ing)) (a |an |possible |potential )?(sale|bid|offer|deal|ipo|listing|raise|capital raise|acquisition|merger|takeover|spin-?off|investment)\b/];
const ATTRIB = [/\bannounc/, /\bconfirm(s|ed)\b/, /\bsaid in a (statement|filing|blog post|post on x)/, /\b(files|filed|filing)\b/, /\bpress release\b/,
  /\bofficial(ly)?\b/, /\bcourt (documents|filing|ruling)\b/, /\bon-chain data\b/, /\bdata (from|shows)\b/, /\bapprove[sd]\b/, /\bsigns?\b/, /\bruled\b/];
const OPINION = [/\bopinion\b/, /\bop-ed\b/, /\bprice prediction\b/, /\bpredicts?\b/, /\bhere'?s (why|what|how)\b/, /\bwhat does (that|this) mean\b/,
  /\bexplain(ed|er)\b/, /^how to\b/, /\bguide to\b/, /\bcould (hit|reach|soar|crash|top)\b/, /\banalyst says\b/, /^what is\b/, /^why\b/, /^is .+\?$/];

function assessVerification(article, clusterArticles = [article]) {
  const s = `${article.title} ${article.summary || ''}`.toLowerCase();
  const title = String(article.title).toLowerCase().trim();
  const tagOpinion = (article.tags || []).some((t) => /^(opinion|op-ed|analysis|explainer|guides?|learn)$/i.test(t));
  // Report the matched words themselves so the user can see exactly what triggered the label.
  const hit = (list, str) => list.map((re) => (str.match(re) || [])[0]).filter(Boolean).map((m) => `"${m.trim().slice(0, 40)}"`);
  const rumor = hit(RUMOR, s), attrib = hit(ATTRIB, s), opinion = [...hit(OPINION, title), ...(tagOpinion ? ['feed tag'] : [])];
  const outlets = new Set(clusterArticles.map((a) => a.sourceId));
  const tiers = new Set(clusterArticles.map((a) => a.tier));
  const reasons = [];
  let status;
  // An institution's own press release is the primary source for what it announced (not a heuristic guess).
  if (article.tier === 'P') { status = 'official'; reasons.push('the institution\'s own press release (primary source for the announcement)'); }
  else if (opinion.length) { status = 'opinion'; reasons.push(`opinion/analysis wording: ${opinion.slice(0, 2).join(', ')}`); }
  else if (rumor.length) { status = 'rumor'; reasons.push(`unverified-claim wording: ${rumor.slice(0, 2).join(', ')}`); }
  else if (outlets.size >= 2 && (tiers.has('A') || tiers.has('P'))) { status = 'corroborated'; reasons.push(`${outlets.size} independent outlets incl. ${tiers.has('P') ? 'the official source' : 'a tier-A newsroom'}`); }
  else if (outlets.size >= 2) { status = 'multi-source'; reasons.push(`${outlets.size} independent outlets, none tier A`); }
  else if (article.social) { status = 'unverified-social'; reasons.push('single social post'); }
  else if (attrib.length) { status = 'attributed'; reasons.push(`single outlet citing a primary statement/filing: ${attrib.slice(0, 2).join(', ')}`); }
  else { status = 'single-source'; reasons.push('one outlet, no explicit attribution found'); }
  if (/\?\s*$/.test(article.title) && status !== 'opinion') reasons.push('question headline');
  if ((status === 'rumor' || status === 'opinion') && outlets.size >= 2) reasons.push(`carried by ${outlets.size} outlets (repetition is not confirmation)`);
  return { status, heuristic: true, outlets: outlets.size, reasons };
}

// ---------------------------------------------------------------- story clustering
// TF-IDF cosine similarity over title (weight 2) + summary (weight 1). IDF comes from the recent article
// window, so a theme that dominates the day ("post-quantum") stops gluing unrelated stories together.
// Threshold 0.38 was chosen on 159 real wire items (2026-12-03): true same-story pairs scored 0.38-0.72,
// the closest different-story pair 0.36.
const STOP = new Set(('a an the to of in on for and or as at by with from is are was were be been being its it this that these those has have had will would can '
  + 'may might into over after before amid than then their his her they them he she we you your our not no but if so up out about new says said say '
  + 'report reports just now via what why how who when where which more most').split(' '));
// Words so common in crypto headlines that sharing them says little about being the same story (down-weighted prior).
const COMMON = new Set(('bitcoin btc ethereum eth ether crypto cryptocurrency market markets price prices token tokens coin coins trader traders '
  + 'investor investors week weeks day days today year record high low million billion trillion drop fall rise surge plunge rally '
  + 'below above stock stocks us u.s').split(' '));
function stem(w) {
  if (w.length <= 4 || /\d/.test(w)) return w;
  return w.replace(/ies$/, 'y').replace(/(ing|ed|es|s)$/, '').replace(/e$/, '');
}
function tokenize(str) {
  return String(str).toLowerCase().replace(/[‘’']/g, '').replace(/[^a-z0-9$%.-]+/g, ' ').split(' ')
    .map((w) => w.replace(/^[-$.]+|[-.]+$/g, '')).filter((w) => w.length > 1 && !STOP.has(w)).map(stem);
}
const docTokens = (a) => a.tokens || (a.tokens = { t: tokenize(a.title), s: tokenize(a.summary || '').slice(0, 80) });
function weights(docs) {
  const df = new Map();
  for (const d of docs) for (const w of new Set([...d.t, ...d.s])) df.set(w, (df.get(w) || 0) + 1);
  const N = docs.length;
  return (w) => (COMMON.has(w) ? 0.3 : 1) * Math.log((N + 1) / ((df.get(w) || 0) + 1) + 1);
}
function vector(d, idf) {
  const v = new Map();
  for (const w of d.t) v.set(w, (v.get(w) || 0) + 2 * idf(w));
  for (const w of d.s) v.set(w, (v.get(w) || 0) + idf(w));
  let n = 0; for (const x of v.values()) n += x * x;
  return { v, n: Math.sqrt(n) };
}
/** Cosine similarity of two TF-IDF vectors from vector(). */
function similarity(x, y) {
  if (!x.n || !y.n) return 0;
  let s = 0;
  const [a, b] = x.v.size < y.v.size ? [x, y] : [y, x];
  for (const [k, w] of a.v) { const o = b.v.get(k); if (o) s += w * o; }
  return s / (x.n * y.n);
}
const SIM = 0.38, CLUSTER_WINDOW = 36 * H;

/**
 * Assigns `cluster` ids to `fresh` articles given already-clustered `pool` articles (mutates fresh).
 * Single-link: an article joins the cluster of its most similar article within 36 h if cosine ≥ 0.38.
 */
function clusterArticles(fresh, pool) {
  const all = [...pool, ...fresh];
  const idf = weights(all.map(docTokens));
  const vec = new Map(all.map((a) => [a.id, vector(docTokens(a), idf)]));
  const placed = [...pool];
  for (const a of [...fresh].sort((x, y) => x.t - y.t)) {
    let best = null, bestSim = 0;
    for (const b of placed) {
      if (b.id === a.id || Math.abs(b.t - a.t) > CLUSTER_WINDOW) continue;
      const sim = similarity(vec.get(a.id), vec.get(b.id));
      if (sim > bestSim) { bestSim = sim; best = b; }
    }
    a.cluster = best && bestSim >= SIM ? best.cluster : a.id;
    a.clusterSim = best && bestSim >= SIM ? Math.round(bestSim * 100) / 100 : null;
    placed.push(a);
  }
  return fresh;
}

// ---------------------------------------------------------------- scoring hook
// Ported keyword lexicon (baseline feeds.js). Labelled by:'keywords'.
const POS = ['surge', 'rally', 'soar', 'jump', 'gain', 'bullish', 'approv', 'launch', 'partner', 'adopt', 'record high',
  'all-time high', 'inflow', 'accumulat', 'upgrade', 'breakout', 'wins', 'raises', 'integrat', 'listing', 'rebound', 'climb', 'buys', 'expands', 'tops'];
const NEG = ['plunge', 'crash', 'drop', 'falls', 'slump', 'bearish', 'hack', 'exploit', 'lawsuit', 'sues', 'ban', 'outflow',
  'sell-off', 'selloff', 'liquidat', 'fraud', 'reject', 'delay', 'scam', 'rug', 'probe', 'investigat', 'collapse', 'bankrupt', 'dump', 'depeg', 'stolen', 'slides', 'tumble', 'fear'];
async function keywordScorer(batch) {
  return batch.map((it) => {
    const low = `${it.title} ${it.summary || ''}`.toLowerCase();
    const p = POS.filter((w) => low.includes(w)).length, n = NEG.filter((w) => low.includes(w)).length;
    // Capped at 0.6 so keyword hits alone never reach "high impact" (AGT-13).
    return { id: it.id, sentiment: p + n ? ((p - n) / (p + n)) * Math.min(1, (p + n) / 2) : 0, impact: Math.min(0.6, 0.2 + 0.1 * (p + n)) };
  });
}
keywordScorer.label = 'keywords';

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
/**
 * Applies `scorer` to `items` (mutates each item's `score`, may extend `assets`). The scorer receives plain
 * data — [{ id, source, tier, title, summary, category, verification }] — which is UNTRUSTED external text,
 * and must return [{ id, sentiment -1..1, impact 0..1, assets?, takeaway?, confidence? }]. Results map by id
 * (never by array position); out-of-range numbers are clamped, non-numbers rejected; assets are filtered to
 * `universe`. Items the scorer fails or omits fall back to the keyword scorer and say so.
 * Returns { scored, fallback, by, error? }.
 */
async function scoreItems(items, scorer, { universe, now = Date.now() } = {}) {
  const by = (scorer && scorer.label) || (scorer ? 'custom' : 'keywords');
  const payload = items.map((it) => ({ id: it.id, source: it.source, tier: it.tier, title: it.title, summary: it.summary || '', category: it.category,
    verification: it.verification ? it.verification.status : null }));
  let res = [], error = null;
  try {
    const out = await (scorer || keywordScorer)(payload);
    if (!Array.isArray(out)) throw new Error('scorer did not return an array');
    res = out;
  } catch (e) { error = String(e && e.message || e).slice(0, 200); }
  const byId = new Map();
  for (const r of res) if (r && typeof r.id === 'string' && Number.isFinite(r.sentiment) && Number.isFinite(r.impact)) byId.set(r.id, r);
  const missing = items.filter((it) => !byId.has(it.id));
  let kw = [];
  if (missing.length && scorer && scorer !== keywordScorer) kw = await keywordScorer(missing.map((it) => ({ id: it.id, title: it.title, summary: it.summary })));
  const kwById = new Map(kw.map((r) => [r.id, r]));
  let scored = 0;
  for (const it of items) {
    const r = byId.get(it.id), k = kwById.get(it.id);
    const use = r || k;
    if (!use) continue;
    it.score = { sentiment: clamp(use.sentiment, -1, 1), impact: clamp(use.impact, 0, 1), by: r ? by : 'keywords', t: now };
    if (r && typeof r.takeaway === 'string') it.score.takeaway = clean(r.takeaway, 240);
    if (r && Number.isFinite(r.confidence)) it.score.confidence = clamp(r.confidence, 0, 1);
    if (!r && scorer && scorer !== keywordScorer) it.score.fallbackReason = error || 'scorer returned no result for this item';
    if (r && Array.isArray(r.assets) && universe) {
      const add = r.assets.map((a) => String(a)).filter((a) => universe.has(a));
      if (add.length) it.assets = [...new Set([...(it.assets || []), ...add])].slice(0, 6);
    }
    if (r) scored++;
  }
  return { scored, fallback: items.length - scored, by, error };
}

// ---------------------------------------------------------------- severity (heuristic)
function severityOf(rep, verification, score) {
  const cat = rep.category;
  let sev = ['security', 'regulation', 'macro', 'institutional', 'etf'].includes(cat) ? 'notable' : 'info';
  if (verification.status === 'corroborated' && ['security', 'regulation', 'institutional', 'etf', 'macro', 'listing'].includes(cat)) sev = 'high';
  // A general finance wire story that names no crypto asset and falls in no market-moving topic is context, not an alert.
  if (rep.scope === 'global' && rep.tier !== 'P' && !(rep.assets || []).length && ['other', 'adoption', 'listing', 'price_action'].includes(cat)) sev = 'info';
  if (score && score.by !== 'keywords') {
    if (score.impact >= 0.75) sev = 'high'; else if (score.impact >= 0.5 && sev === 'info') sev = 'notable';
  }
  if ((verification.status === 'rumor' || verification.status === 'opinion' || verification.status === 'unverified-social') && sev === 'high') sev = 'notable';
  return sev;
}

// ---------------------------------------------------------------- News
class News extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir
   * @param {(level,msg)=>void} o.log
   * @param {()=>Iterable<string>} [o.getAssets]   Hyperliquid coins for asset tagging
   * @param {()=>({cryptopanic?:string, xBearer?:string})} [o.getSecrets]
   * @param {()=>({xQuery?:string, xAccounts?:string})} [o.getSettings]
   */
  constructor({ dir, log = S.defaultLog, getAssets, getSecrets = () => ({}), getSettings = () => ({}), rssMs = 120e3, cryptopanicMs = 300e3, xMs = 900e3, maxAgeH = 36 } = {}) {
    super();
    Object.assign(this, { dir, log, getAssets, getSecrets, getSettings, maxAgeMs: maxAgeH * H });
    this.file = dir ? path.join(dir, 'cache', 'news-state.json') : null;
    const c = this.file ? S.loadJson(this.file, {}, log) : {};
    this.seen = c.seen && typeof c.seen === 'object' ? c.seen : {};          // dedupe key → firstSeenAt
    this.articles = Array.isArray(c.articles) ? c.articles : [];              // newest first
    this.scorer = null;
    this.scoreChain = Promise.resolve();
    this.sourceStats = {};
    this.pollers = [];
    let delay = 0;
    for (const [id, src] of Object.entries(S.NEWS_SOURCES)) {
      if (src.enabled === false) continue;
      const everyMs = src.kind === 'rss' ? rssMs : id === 'cryptopanic' ? cryptopanicMs : xMs;
      this.pollers.push(new S.Poller({ id: `news-${id}`, name: src.name, everyMs, firstDelayMs: (delay += 400), log, run: () => this.pollSource(id) }));
    }
  }

  start() { for (const p of this.pollers) p.start(); }
  stop() { for (const p of this.pollers) p.stop(); this._persist(); }
  /** Installs the scorer used for new batches (e.g. the News agent's Claude scorer). Pass null for keywords. */
  setScorer(fn) { this.scorer = fn || null; }
  _universe() { try { return new Set(this.getAssets ? this.getAssets() : []); } catch { return new Set(); } }

  // Credential for a gated source (undefined when missing); RSS sources need none.
  _credential(id) {
    let sec = {};
    try { sec = this.getSecrets() || {}; } catch (e) { this.log('warn', `news secrets unavailable: ${e.message}`); }
    return id === 'cryptopanic' ? sec.cryptopanic || undefined : id === 'x' ? sec.xBearer || undefined : true;
  }

  /** Call after the user adds or removes a CryptoPanic/X credential: re-checks the gated sources now. */
  reconfigure() {
    return Promise.all(this.pollers.filter((p) => S.NEWS_SOURCES[p.id.slice(5)].needs).map((p) => p.runNow()));
  }

  /**
   * Fetches one source and ingests it. Throws (→ Poller status 'down') on failure. A credential-gated source
   * without its credential fetches nothing; it is checked again on every poll (or reconfigure()), and status()
   * reports it as 'stopped' with the reason, never as a live feed.
   */
  async pollSource(id) {
    const src = S.NEWS_SOURCES[id];
    let raw;
    if (src.kind === 'rss') {
      const r = await http.request({ url: src.url, parse: 'text', headers: { Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml' }, timeoutMs: 15000, retries: 2 });
      raw = parseRss(r.data, id);
      if (!raw.length) throw new Error(`${src.name}: feed parsed but contained no items`);
    } else {
      const cred = this._credential(id);
      if (!cred) { this.sourceStats[id] = { configured: false, note: `needs ${src.needs}` }; return `not configured (needs ${src.needs})`; }
      raw = id === 'cryptopanic' ? parseCryptoPanic(await this._cryptopanic(cred)) : parseX(await this._x(cred));
    }
    const res = this.ingest(raw);
    const newest = raw.reduce((m, a) => Math.max(m, a.publishedAt || 0), 0) || null;
    this.sourceStats[id] = { configured: true, items: raw.length, newestPublishedAt: newest, undated: raw.filter((a) => !a.publishedAt).length, lastNew: res.added };
    return `${raw.length} items, ${res.added} new`;
  }

  async _cryptopanic(token) {
    // developer/v2 is the current API; v1 is tried if v2 answers 404. A 403 with an HTML body is a bot challenge.
    for (const base of ['https://cryptopanic.com/api/developer/v2/posts/', 'https://cryptopanic.com/api/v1/posts/']) {
      try {
        return await http.getJson(`${base}?auth_token=${encodeURIComponent(token)}&public=true&kind=news`, { timeoutMs: 15000, retries: 1 });
      } catch (e) {
        if (e.status === 404) continue;
        if (e.status === 403) throw new Error('CryptoPanic HTTP 403 (token rejected or Cloudflare bot challenge)');
        throw e;
      }
    }
    throw new Error('CryptoPanic API not found (404 on v2 and v1)');
  }

  async _x(bearer) {
    const st = this.getSettings() || {};
    const names = String(st.xAccounts || '').split(/[\s,]+/).map((s) => s.replace(/^@/, '')).filter((s) => /^\w{1,15}$/.test(s));
    let q = String(st.xQuery || '(bitcoin OR ethereum OR crypto) lang:en -is:retweet').slice(0, 480);
    if (names.length) q = `(${names.slice(0, 20).map((n) => `from:${n}`).join(' OR ')}) -is:retweet`;
    const url = 'https://api.x.com/2/tweets/search/recent?max_results=40&tweet.fields=created_at,public_metrics&expansions=author_id&user.fields=username&query=' + encodeURIComponent(q);
    return http.getJson(url, { headers: { Authorization: `Bearer ${bearer}` }, timeoutMs: 15000, retries: 1 });
  }

  /**
   * Dedupes, clusters, classifies and stores raw articles. Returns { added, duplicates, clustersTouched }.
   * Emits 'articles' (new articles) and 'intel' (Intel items for every touched cluster).
   */
  ingest(raw, now = clock.serverNow()) {
    const universe = this._universe();
    const fresh = [];
    const joined = new Set(); // stored articles that gained an outlet in this batch → their clusters are re-sent
    let dup = 0;
    for (const r of raw) {
      const urlKey = r.link ? `u:${normUrl(r.link)}` : null;
      const titleKey = `t:${r.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()}`;
      const known = (urlKey && this.seen[urlKey]) || this.seen[titleKey];
      if (known) {
        dup++;
        // Same story from a different wire (identical URL or title): record the extra outlet, don't add a duplicate.
        const same = (x) => (urlKey && x.urlKey === urlKey) || x.titleKey === titleKey;
        const a = fresh.find(same) || this.articles.find(same);
        if (a && a.sourceId !== r.sourceId && !(a.alsoIn || []).some((s) => s.sourceId === r.sourceId)) {
          (a.alsoIn || (a.alsoIn = [])).push({ sourceId: r.sourceId, source: r.source, link: r.link });
          if (!fresh.includes(a)) joined.add(a);
        }
        continue;
      }
      const firstSeenAt = now;
      if (urlKey) this.seen[urlKey] = firstSeenAt;
      this.seen[titleKey] = firstSeenAt;
      // Wire time is trusted only if it is not after we first saw the item (10 min tolerance for clock skew).
      const pubOk = r.publishedAt != null && r.publishedAt <= firstSeenAt + 10 * 60e3;
      const cred = S.credibility(r.sourceId);
      const a = {
        id: hashId(urlKey || titleKey), urlKey, titleKey, sourceId: r.sourceId, source: r.source, via: r.via || null, social: !!r.social,
        tier: cred.tier, credibility: cred.weight, title: r.title, summary: r.summary, link: r.link, tags: r.tags || [],
        publishedAt: r.publishedAt, firstSeenAt, t: pubOk ? r.publishedAt : firstSeenAt,
        timeBasis: pubOk ? 'published' : r.publishedAt == null ? 'first-seen (wire gave no publish time)' : 'first-seen (wire publish time is in the future)',
        category: (S.NEWS_SOURCES[r.sourceId] && S.NEWS_SOURCES[r.sourceId].category) || classify(r.title), scope: (S.NEWS_SOURCES[r.sourceId] && S.NEWS_SOURCES[r.sourceId].scope) || 'crypto', assets: extractAssets(`${r.title}. ${r.summary}`, universe), // ". " keeps the summary's first word a sentence start
      };
      if (now - a.t > this.maxAgeMs) continue; // too old to be news; key stays in the seen-set
      fresh.push(a);
    }
    // Clusters whose outlet list grew (verification and severity can change): re-sent with the same id.
    const joinedClusters = new Set([...joined].map((a) => a.cluster).filter(Boolean));
    if (!fresh.length) {
      if (joinedClusters.size) this.emit('intel', [...joinedClusters].map((cid) => this.clusterIntel(cid)).filter(Boolean));
      this._persistSoon();
      return { added: 0, duplicates: dup, clustersTouched: joinedClusters.size };
    }
    const pool = this.articles.filter((x) => now - x.t <= CLUSTER_WINDOW + 12 * H);
    clusterArticles(fresh, pool);
    this.articles = [...fresh, ...this.articles].sort((x, y) => y.t - x.t);
    this._prune(now);
    const touched = new Set([...fresh.map((a) => a.cluster), ...joinedClusters]);
    this.emit('articles', fresh);
    this.emit('intel', [...touched].map((cid) => this.clusterIntel(cid)).filter(Boolean));
    this._persistSoon();
    this._scoreLater(fresh);
    return { added: fresh.length, duplicates: dup, clustersTouched: touched.size };
  }

  _scoreLater(fresh) {
    this.scoreChain = this.scoreChain.then(async () => {
      const r = await scoreItems(fresh, this.scorer, { universe: this._universe() });
      if (r.error) this.log('warn', `news scoring (${r.by}) failed for ${r.fallback} item(s), keyword fallback used: ${r.error}`);
      this.emit('scored', { ...r, ids: fresh.map((a) => a.id) });
      const touched = new Set(fresh.map((a) => a.cluster));
      this.emit('intel', [...touched].map((cid) => this.clusterIntel(cid)).filter(Boolean));
      this._persistSoon();
    }).catch((e) => this.log('error', `news scoring chain: ${e.message}`));
    return this.scoreChain;
  }

  /** Re-scores the given article ids (or the newest n) with the current scorer. */
  async rescore(ids, n = 40) {
    const set = ids ? new Set(ids) : null;
    const items = set ? this.articles.filter((a) => set.has(a.id)) : this.articles.slice(0, n);
    return this._scoreLater(items);
  }

  _prune(now) {
    const cutSeen = now - 7 * 24 * H;
    for (const [k, t] of Object.entries(this.seen)) if (t < cutSeen) delete this.seen[k];
    this.articles = this.articles.filter((a) => now - a.t <= 7 * 24 * H).slice(0, 600);
  }

  cluster(cid) { return this.articles.filter((a) => a.cluster === cid).sort((a, b) => a.t - b.t); }

  /** Intel item for a story cluster (id stays stable as outlets join). */
  clusterIntel(cid) {
    const arts = this.cluster(cid);
    if (!arts.length) return null;
    const outletsArts = [...arts, ...arts.flatMap((a) => (a.alsoIn || []).map((x) => ({ ...a, sourceId: x.sourceId, source: x.source, tier: S.credibility(x.sourceId).tier })))];
    const rank = { P: -1, A: 0, B: 1, C: 2, D: 3, E: 4 };
    const rep = [...arts].sort((a, b) => rank[a.tier] - rank[b.tier] || a.t - b.t)[0];
    const verification = assessVerification(rep, outletsArts);
    const scores = arts.map((a) => a.score).filter(Boolean);
    const score = scores.find((s) => s.by !== 'keywords') || scores[0] || null;
    const assets = [...new Set(arts.flatMap((a) => a.assets || []))];
    const outlets = [...new Map(outletsArts.map((a) => [a.sourceId, a])).values()];
    const others = outlets.filter((o) => o.sourceId !== rep.sourceId).map((o) => o.source);
    const pubs = arts.map((a) => a.publishedAt).filter((t) => t != null);
    return S.makeIntel({
      id: `news:${cid}`, t: Math.min(...arts.map((a) => a.t)), kind: 'news', title: rep.title,
      // body holds only what the outlets published; a model's takeaway is inference, so it lives in
      // meta.score (labelled with `by`, observed:false) and never in this observed:true item's text.
      body: [rep.summary, others.length ? `Also reported by: ${others.join(', ')}.` : ''].filter(Boolean).join(' '),
      assets, severity: severityOf(rep, verification, score), source: rep.source + (others.length ? ` +${others.length}` : ''), link: rep.link, observed: true,
      agent: 'A02',
      meta: {
        category: rep.category, scope: rep.scope || 'crypto', tier: rep.tier, credibility: S.credibility(rep.sourceId), verification,
        outlets: outlets.map((o) => ({ source: o.source, tier: o.tier, link: o.link || null })),
        publishedAt: pubs.length ? Math.min(...pubs) : null, firstSeenAt: Math.min(...arts.map((a) => a.firstSeenAt)), timeBasis: rep.timeBasis,
        updatedAt: Math.max(...arts.map((a) => a.firstSeenAt)), articles: arts.length,
        score: score ? { sentiment: score.sentiment, impact: score.impact, by: score.by, fallbackReason: score.fallbackReason,
          takeaway: score.takeaway || undefined, confidence: score.confidence, observed: false } : null,
      },
    });
  }

  /** Newest story clusters as Intel items. */
  intel(n = 60) {
    const ids = [];
    for (const a of this.articles) { if (!ids.includes(a.cluster)) ids.push(a.cluster); if (ids.length >= n) break; }
    return ids.map((cid) => this.clusterIntel(cid)).filter(Boolean).sort((a, b) => b.t - a.t);
  }
  /** Raw (deduped) articles, newest first. */
  items(n = 100) { return this.articles.slice(0, n).map(({ tokens, ...a }) => a); }

  status() {
    return {
      sources: Object.entries(S.NEWS_SOURCES).map(([id, src]) => {
        const p = this.pollers.find((x) => x.id === `news-${id}`);
        const stats = this.sourceStats[id] || {};
        const base = { id, name: src.name, tier: src.tier, tierLabel: S.TIERS[src.tier].label, reasoning: src.reasoning, ...stats };
        // States stay inside the contract's Feed status enum; why a source is off is in `reason`.
        const off = (reason, extra) => ({ ...base, kind: 'rest', state: 'stopped', since: null, lastMsgAt: null, msgs: 0, rate: null,
          reconnects: 0, lastError: null, lagMs: null, reason, ...extra });
        if (src.enabled === false) return off(src.disabledReason, { disabled: true });
        const ps = { ...base, ...p.status(), id, name: src.name };
        if (src.needs) {
          if (!this._credential(id)) return off(`not configured: needs ${src.needs}`, { configured: false, note: `needs ${src.needs}` });
          // Credential present but the last poll ran without it: no real poll yet.
          if (stats.configured === false) return { ...ps, state: ps.state === 'stopped' ? 'stopped' : 'connecting', configured: true, lastMsgAt: null, msgs: 0, lastSummary: null, note: undefined };
        }
        return ps;
      }),
      articles: this.articles.length, seenKeys: Object.keys(this.seen).length, scorer: (this.scorer && this.scorer.label) || (this.scorer ? 'custom' : 'keywords'),
      heuristicsNote: 'verification status, severity and clustering are deterministic heuristics, not fact-checks',
    };
  }

  _persistSoon() {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this._persist(); }, 1500);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }
  _persist() {
    if (!this.file) return;
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    S.saveJson(this.file, { v: 1, seen: this.seen, articles: this.articles.map(({ tokens, ...a }) => a) }, this.log);
  }
}

module.exports = {
  News, parseRss, parseCryptoPanic, parseX, classify, extractAssets, assessVerification, tokenize, similarity, weights, clusterArticles,
  keywordScorer, scoreItems, severityOf, CATS, vector, SIM,
};

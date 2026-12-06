'use strict';
// Institutional memory: an append-only JSONL log with an in-memory lexical index.
//
// Storage: dir/memory/mem-YYYY-MM.jsonl (UTC month of the record time). Each line is either a
// record (has `id`, no `op`) or a patch (`op`: outcome | validate | link | retract) appended to
// the current month's file. Loading replays every record first, then every patch in file order.
// compact() folds patches into their records and can move old records to dir/memory/archive/.
//
// Retrieval is LEXICAL: Okapi BM25 over each record's text, tags and outcome summary, plus
// structured filters (asset, kind, time, verified, agent, source, outcome). There are no
// embeddings here; do not describe it as semantic or vector search.
//
// Honesty rules enforced here:
// - `verified: true` means an observed fact (e.g. a computed statistic or a fill). AI output is
//   recorded with `verified: false` and can only become verified through validate(), which
//   requires who validated it and how. No other path (add with dedupe, setOutcome, link) can
//   promote a record.
// - Write failures are reported (onError/log + stats), never swallowed; corrupt lines found while
//   loading are counted and preserved, never silently dropped.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const KINDS = ['observation', 'decision', 'trade', 'review', 'lesson', 'research', 'news', 'incident', 'anomaly', 'strategy'];
const RELS = ['related', 'supports', 'contradicts', 'caused', 'derived-from', 'outcome-of', 'supersedes', 'duplicate-of'];
const METHOD = 'lexical BM25 (k1 1.2, b 0.75) over text, tags and outcome, plus structured filters; no embeddings';
const MAX_TEXT = 4000, MAX_EVIDENCE = 20, MAX_EVIDENCE_LEN = 500;

// ---------------------------------------------------------------- tokenizer
const STOP = new Set(('a an and are as at be been but by for from has have in into is it its of on or that the their this to was were will with ' +
  'after before over under than then there these those which who what when where why how not no yes our we you they he she i').split(' '));

function stem(w) {
  if (w.length > 5 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) return w.slice(0, -1);
  return w;
}

const NUM = /^[+-]?\d[\d,]*(\.\d+)?$/;
// 65,000 -> 65000; 3.50 -> 3.5; 007 -> 7 (so the same quantity always yields the same token).
const normNum = (w) => { const n = Number(w.replace(/,/g, '')); return Number.isFinite(n) && Math.abs(n) < 1e15 ? String(n) : w.replace(/,/g, ''); };

// Symbols keep their case-insensitive identity and are never stemmed: tickers such as kPEPE, BTC,
// 1000PEPE, single-letter tickers such as S or W (upper case only, except the words A, I, O),
// pairs such as BTC/USD or BTC-PERP (indexed whole and by part), and numbers with thousands
// separators (65,000 -> 65000; 3.5% -> 3.5).
// With { query: true } every word also yields its other form (stemmed and unstemmed), so a query
// typed in lower case ('dogs', 'sats') still finds a ticker indexed whole ('DOGS', 'SATS') and
// an upper-case query finds lower-case prose.
function tokenize(text, { query = false } = {}) {
  const out = [];
  const src = String(text == null ? '' : text).normalize('NFKC');
  const re = /[$#@]?[A-Za-z0-9][A-Za-z0-9.,/_:%+-]*/g;
  let m;
  const pushWord = (orig) => {
    const w = orig.replace(/[.,]+/g, (s, i) => (i > 0 && i + s.length < orig.length && /\d/.test(orig[i - 1]) && /\d/.test(orig[i + s.length]) ? s : ''));
    if (!w) return;
    if (NUM.test(w)) { out.push(normNum(w)); return; }
    const lower = w.toLowerCase();
    if (/^[A-Z0-9]{2,}s$/.test(w)) { out.push(w.slice(0, -1).toLowerCase()); if (query) out.push(lower); return; } // ETFs -> etf
    if (lower.length < 2 && !/\d/.test(lower)) {
      if ((query || /[A-Z]/.test(w)) && !'aio'.includes(lower)) out.push(lower);
      return;
    }
    const symbol = /\d/.test(w) || /[A-Z]/.test(w.slice(1)) || w === w.toUpperCase();
    if (symbol) {
      out.push(lower);
      if (query && !STOP.has(lower) && stem(lower) !== lower) out.push(stem(lower));
      return;
    }
    if (STOP.has(lower)) return;
    out.push(stem(lower));
    if (query && stem(lower) !== lower) out.push(lower);
  };
  while ((m = re.exec(src))) {
    let w = m[0].replace(/^[$#@]/, '').replace(/[.,:%/_+-]+$/, '');
    if (!w) continue;
    w = w.replace(/%$/, '');
    if (NUM.test(w)) { out.push(normNum(w)); continue; }
    const parts = w.split(/[/_:-]+/).filter(Boolean);
    if (parts.length > 1) {
      out.push(parts.map((p) => p.toLowerCase()).join('/'));
      for (const p of parts) pushWord(p);
    } else pushWord(w);
  }
  return out;
}

// ---------------------------------------------------------------- BM25 index
class BM25 {
  constructor(k1 = 1.2, b = 0.75) { this.k1 = k1; this.b = b; this.post = new Map(); this.len = new Map(); this.docTerms = new Map(); this.total = 0; }
  add(id, tokens) {
    this.remove(id);
    const tf = new Map();
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1);
    for (const [t, n] of tf) { let p = this.post.get(t); if (!p) this.post.set(t, (p = new Map())); p.set(id, n); }
    this.len.set(id, tokens.length); this.total += tokens.length;
    this.docTerms.set(id, [...tf.keys()]);
  }
  remove(id) {
    const l = this.len.get(id);
    if (l == null) return;
    for (const t of this.docTerms.get(id) || []) { const p = this.post.get(t); if (p && p.delete(id) && !p.size) this.post.delete(t); }
    this.len.delete(id); this.docTerms.delete(id); this.total -= l;
  }
  // Returns Map<id, score> for docs containing at least one query term.
  score(qTokens) {
    const N = this.len.size;
    const avg = N ? this.total / N : 1;
    const scores = new Map();
    for (const t of new Set(qTokens)) {
      const p = this.post.get(t);
      if (!p) continue;
      const idf = Math.log(1 + (N - p.size + 0.5) / (p.size + 0.5));
      for (const [id, tf] of p) {
        const dl = this.len.get(id) || 0;
        const s = idf * (tf * (this.k1 + 1)) / (tf + this.k1 * (1 - this.b + this.b * dl / avg));
        scores.set(id, (scores.get(id) || 0) + s);
      }
    }
    return scores;
  }
  get size() { return this.len.size; }
  get terms() { return this.post.size; }
}

// ---------------------------------------------------------------- helpers
const str = (x, max) => String(x == null ? '' : x).slice(0, max);
const monthOf = (t) => new Date(t).toISOString().slice(0, 7);
// Record times must be real dates: they name the month file the record is written to.
const T_MIN = Date.UTC(2000, 0, 1), T_MAX = Date.UTC(2100, 0, 1);
const errMsg = (e) => String(e && e.message ? e.message : e).slice(0, 300);

function cleanEvidence(ev) {
  if (ev == null) return [];
  const arr = Array.isArray(ev) ? ev : [ev];
  return arr.slice(0, MAX_EVIDENCE).map((e) => str(typeof e === 'string' ? e : JSON.stringify(e), MAX_EVIDENCE_LEN)).filter(Boolean);
}

function cleanFlat(obj, maxKeys = 30) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
  const out = {};
  for (const [k, v] of Object.entries(obj).slice(0, maxKeys)) {
    if (v == null || typeof v === 'number' || typeof v === 'boolean') out[str(k, 40)] = typeof v === 'number' && !Number.isFinite(v) ? null : v;
    else if (typeof v === 'string') out[str(k, 40)] = str(v, 200);
  }
  return out;
}

// Public reads return copies so a caller can never flip `verified` (or anything else) behind validate().
const copy = (r) => (r ? structuredClone(r) : null);

function clamp01(x) { if (x == null || x === '') return null; const n = Number(x); return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : null; }

// AG-02: a news or social item from the intel stream is external text. That it was published is
// observed; what it claims is not. Such a record is never presented as an "observed fact", whatever
// its stored `verified` flag says (builds before this fix stored every intel item verified: true).
const CORROBORATED = new Set(['corroborated', 'attributed', 'multi-source']);
function isExternalReport(r) {
  const p = (r && r.provenance) || {};
  return !!r && r.kind === 'news' && p.stream === 'intel' && p.untrusted !== false;
}
/** The honesty label a record carries into a model prompt. */
function statusLabel(r) {
  if (isExternalReport(r)) {
    const v = (r.provenance && r.provenance.verification) || null;
    return CORROBORATED.has(v) ? `external report (${v}; published text, not an observed fact)` : `external report (unverified source${v && v !== 'unknown' ? `: ${v}` : ''}; not an observed fact)`;
  }
  return r.verified ? (r.validation ? 'validated inference' : 'observed fact') : 'AI inference (unverified)';
}

class Memory {
  /**
   * @param {string} dir data folder (files go to dir/memory)
   * @param {object} [o]
   * @param {(level, msg) => void} [o.log]
   * @param {() => number} [o.now]
   * @param {number} [o.flushMs=250] append batching interval
   */
  constructor(dir, { log = null, now = Date.now, flushMs = 250 } = {}) {
    if (!dir) throw new TypeError('Memory needs a data folder');
    this.dir = path.join(dir, 'memory');
    this.archiveDir = path.join(this.dir, 'archive');
    this.logFn = log;
    this.now = now;
    this.flushMs = flushMs;
    this.records = new Map();
    this.dedupe = new Map();
    this.backlinks = new Map();
    this.index = new BM25();
    this.pending = new Map();   // file -> [lines]
    this.flushTimer = null;
    this.writing = Promise.resolve(); // kept for API compatibility: appends are synchronous per batch
    this.unloaded = new Set();        // month files that could not be read; compact() never rewrites them
    this.health = { writeErrors: 0, lastWriteError: null, corruptLines: 0, corruptFiles: [], unloadedFiles: [], repairedTails: 0, loadedAt: null, loadMs: null, lines: 0 };
    fs.mkdirSync(this.dir, { recursive: true });
    this._load();
  }

  log(level, msg) { if (this.logFn) { try { this.logFn(level, msg); } catch { /* never break memory on logging */ } } }

  // ---------------------------------------------------------------- load / persist
  _files() {
    return fs.readdirSync(this.dir).filter((f) => /^mem-\d{4}-\d{2}\.jsonl$/.test(f)).sort();
  }

  _load() {
    const t0 = Date.now();
    const patches = [];
    for (const f of this._files()) this._loadFile(f, patches);
    for (const p of patches) this._applyPatch(p);
    this.health.loadedAt = Date.now();
    this.health.loadMs = Date.now() - t0;
  }

  // Reads one month file: ingests its records, collects its patches. A file that cannot be read is
  // remembered in `unloaded` (and reported) so compaction can never mistake it for empty.
  _loadFile(f, patches) {
    const full = path.join(this.dir, f);
    let text;
    try { text = fs.readFileSync(full, 'utf8'); }
    catch (e) {
      this.unloaded.add(f);
      this.health.unloadedFiles = [...this.unloaded];
      this._fail(`memory file ${f} unreadable: ${errMsg(e)} (left untouched; compaction will retry it)`, e);
      return false;
    }
    this.unloaded.delete(f);
    this.health.unloadedFiles = [...this.unloaded];
    // A torn last line (process killed mid-append) has no newline: end it now, so the next append
    // starts on its own line instead of being glued onto the torn one.
    if (text.length && !text.endsWith('\n')) {
      try { fs.appendFileSync(full, '\n'); this.health.repairedTails++; this.log('warn', `memory: ${f} ended without a newline (interrupted write); line terminated`); }
      catch (e) { this._fail(`memory file ${f} could not be repaired: ${errMsg(e)}`, e); }
    }
    let bad = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      this.health.lines++;
      let o;
      try { o = JSON.parse(line); } catch { bad++; continue; }
      if (o && o.op) patches.push(o);
      else if (o && o.id && o.kind) this._ingest(o);
      else bad++;
    }
    if (bad) {
      this.health.corruptLines += bad;
      if (!this.health.corruptFiles.includes(f)) this.health.corruptFiles.push(f);
      this.log('warn', `memory: ${bad} unreadable line(s) in ${f} were skipped (kept on disk; compaction preserves them in a .corrupt file)`);
    }
    return true;
  }

  _ingest(rec) {
    this.records.set(rec.id, rec);
    if (rec.dedupeKey) this.dedupe.set(rec.dedupeKey, rec.id);
    for (const l of rec.rels || []) this._backlink(l.id, rec.id, l.rel);
    this._reindex(rec);
  }

  _backlink(to, from, rel) {
    let s = this.backlinks.get(to);
    if (!s) this.backlinks.set(to, (s = []));
    if (!s.some((x) => x.id === from && x.rel === rel)) s.push({ id: from, rel });
  }

  _reindex(rec) {
    const parts = [rec.text, rec.kind, rec.asset, rec.agent, rec.source, ...(rec.tags || [])];
    if (rec.outcome && rec.outcome.summary) parts.push(rec.outcome.summary);
    if (rec.outcome && rec.outcome.result) parts.push(rec.outcome.result);
    this.index.add(rec.id, tokenize(parts.filter(Boolean).join(' ')));
  }

  _applyPatch(p) {
    const rec = this.records.get(p.id);
    if (!rec) return false; // patch for an archived or missing record: ignore (archive keeps the merged copy)
    if (p.op === 'outcome') { rec.outcome = p.outcome; this._reindex(rec); }
    else if (p.op === 'validate') { rec.verified = true; rec.validation = p.validation; }
    else if (p.op === 'link') {
      rec.links = rec.links || []; rec.rels = rec.rels || [];
      if (!rec.links.includes(p.to)) rec.links.push(p.to);
      if (!rec.rels.some((r) => r.id === p.to && r.rel === p.rel)) rec.rels.push({ id: p.to, rel: p.rel, t: p.t });
      this._backlink(p.to, p.id, p.rel);
    } else if (p.op === 'retract') { rec.retracted = { t: p.t, reason: p.reason, by: p.by }; }
    else return false;
    return true;
  }

  _append(file, obj) {
    const line = JSON.stringify(obj) + '\n';
    let q = this.pending.get(file);
    if (!q) this.pending.set(file, (q = []));
    q.push(line);
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush(); }, this.flushMs);
      if (this.flushTimer.unref) this.flushTimer.unref();
    }
  }

  /**
   * Writes every pending line now. Appends are synchronous, one call per month file per batch
   * (batches form over flushMs, typically a few KB), so there is never a write in flight that a
   * crash or flushSync() could miss. Lines that fail to write stay queued and are retried.
   * Returns a resolved promise (kept async-compatible for callers that await it).
   */
  flush() {
    clearTimeout(this.flushTimer); this.flushTimer = null;
    for (const [file, lines] of [...this.pending]) {
      try { fs.appendFileSync(path.join(this.dir, file), lines.join('')); this.pending.delete(file); }
      catch (e) {
        this._fail(`memory write to ${file} failed (${lines.length} line(s) kept in memory for retry): ${errMsg(e)}`, e);
        if (!this.flushTimer) { this.flushTimer = setTimeout(() => { this.flushTimer = null; this.flush(); }, 5000); if (this.flushTimer.unref) this.flushTimer.unref(); }
      }
    }
    return Promise.resolve();
  }

  /** Synchronous flush for shutdown and emergency paths (same as flush(), without the promise). */
  flushSync() { this.flush(); }

  async close() { this.flush(); }

  _fail(msg, e) {
    this.health.writeErrors++;
    this.health.lastWriteError = { t: Date.now(), msg };
    this.log('error', msg);
    if (this.onError) { try { this.onError(msg, e); } catch { /* reporting must not throw */ } }
  }

  // ---------------------------------------------------------------- writes
  /**
   * add({ kind, source, agent, asset, confidence, text, evidence, conditions, verified, links, outcome?,
   *       tags?, dedupeKey?, provenance?, t? }) -> record
   * With dedupeKey, an existing record with the same key is returned unchanged (never promoted).
   */
  add(input = {}) {
    const kind = input.kind;
    if (!KINDS.includes(kind)) throw new TypeError(`memory kind must be one of ${KINDS.join(', ')}`);
    const text = str(input.text, MAX_TEXT).trim();
    if (!text) throw new TypeError('memory text required');
    if (input.verified != null && typeof input.verified !== 'boolean') throw new TypeError('verified must be a boolean');
    if (input.t != null && !(Number.isFinite(input.t) && input.t >= T_MIN && input.t < T_MAX)) throw new TypeError('memory t must be a time in ms between 2000 and 2100');
    if (input.dedupeKey) {
      const existing = this.records.get(this.dedupe.get(str(input.dedupeKey, 200)));
      if (existing) return copy(existing);
    }
    const t = input.t != null ? input.t : this.now();
    const rec = {
      id: `m_${t.toString(36)}_${crypto.randomBytes(4).toString('hex')}`,
      t, kind,
      source: input.source ? str(input.source, 120) : null,
      agent: input.agent ? str(input.agent, 40) : null,
      asset: input.asset ? str(input.asset, 24) : null,
      confidence: clamp01(input.confidence),
      text,
      evidence: cleanEvidence(input.evidence),
      conditions: cleanFlat(input.conditions),
      verified: input.verified === true,
      links: Array.isArray(input.links) ? [...new Set(input.links.map((x) => str(x, 80)).filter(Boolean))].slice(0, 50) : [],
      rels: [],
      tags: Array.isArray(input.tags) ? input.tags.slice(0, 20).map((x) => str(x, 40)).filter(Boolean) : [],
    };
    rec.rels = rec.links.map((id) => ({ id, rel: 'related', t }));
    if (input.dedupeKey) rec.dedupeKey = str(input.dedupeKey, 200);
    if (input.provenance && typeof input.provenance === 'object') rec.provenance = cleanFlat(input.provenance, 20);
    if (input.outcome) rec.outcome = this._cleanOutcome(input.outcome);
    this._ingest(rec);
    this._append(`mem-${monthOf(t)}.jsonl`, rec);
    return copy(rec);
  }

  _cleanOutcome(o) {
    if (!o || typeof o !== 'object') throw new TypeError('outcome must be an object');
    const out = cleanFlat(o, 20);
    out.t = Number.isFinite(o.t) && o.t >= T_MIN && o.t < T_MAX ? o.t : this.now();
    out.observed = o.observed !== false; // realized outcomes are observed facts unless the caller says otherwise
    if (o.evidence) out.evidence = cleanEvidence(o.evidence);
    return out;
  }

  _patch(p) { this._append(`mem-${monthOf(this.now())}.jsonl`, p); }

  /** Attaches what actually happened (realized P&L, whether a call was right, ...). Does not change `verified`. */
  setOutcome(id, outcome) {
    const rec = this.records.get(id);
    if (!rec) throw new Error(`memory record ${id} not found`);
    const p = { op: 'outcome', id, t: this.now(), outcome: this._cleanOutcome(outcome) };
    this._applyPatch(p); this._patch(p);
    return copy(rec);
  }

  /** The only way an inferred record becomes verified: names who checked it, how, and on what evidence. */
  validate(id, { by, method, evidence } = {}) {
    const rec = this.records.get(id);
    if (!rec) throw new Error(`memory record ${id} not found`);
    if (!by || !method) throw new TypeError('validate needs `by` and `method`');
    if (rec.verified) return copy(rec);
    const p = { op: 'validate', id, t: this.now(), validation: { t: this.now(), by: str(by, 80), method: str(method, 200), evidence: cleanEvidence(evidence) } };
    this._applyPatch(p); this._patch(p);
    return copy(rec);
  }

  /** Marks a record as retracted (e.g. a rumor proved false). Retracted records are excluded from retrieval by default. */
  retract(id, { reason, by } = {}) {
    const rec = this.records.get(id);
    if (!rec) throw new Error(`memory record ${id} not found`);
    const p = { op: 'retract', id, t: this.now(), reason: str(reason || 'retracted', 300), by: by ? str(by, 80) : null };
    this._applyPatch(p); this._patch(p);
    return copy(rec);
  }

  link(fromId, toId, rel = 'related') {
    if (!this.records.has(fromId)) throw new Error(`memory record ${fromId} not found`);
    if (!RELS.includes(rel)) throw new TypeError(`relation must be one of ${RELS.join(', ')}`);
    const p = { op: 'link', id: fromId, to: str(toId, 80), rel, t: this.now() };
    this._applyPatch(p); this._patch(p);
    return copy(this.records.get(fromId));
  }

  // ---------------------------------------------------------------- reads
  get(id) { return copy(this.records.get(id)); }

  /** Outgoing and incoming relationships of a record. */
  related(id) {
    const rec = this.records.get(id);
    const out = (rec ? rec.rels || [] : []).map((r) => ({ dir: 'out', rel: r.rel, id: r.id, record: copy(this.records.get(r.id)) }));
    const inc = (this.backlinks.get(id) || []).map((r) => ({ dir: 'in', rel: r.rel, id: r.id, record: copy(this.records.get(r.id)) }));
    return [...out, ...inc];
  }

  _match(rec, f) {
    if (!f) return true;
    if (f.asset && rec.asset !== f.asset && (rec.asset || '').toLowerCase() !== String(f.asset).toLowerCase()) return false;
    if (f.kind) { const ks = Array.isArray(f.kind) ? f.kind : [f.kind]; if (!ks.includes(rec.kind)) return false; }
    if (f.since != null && rec.t < f.since) return false;
    if (f.until != null && rec.t > f.until) return false;
    if (f.verifiedOnly && (!rec.verified || isExternalReport(rec))) return false;
    if (f.agent && rec.agent !== f.agent) return false;
    if (f.source && rec.source !== f.source) return false;
    if (f.hasOutcome === true && !rec.outcome) return false;
    if (f.hasOutcome === false && rec.outcome) return false;
    if (f.minConfidence != null && !(rec.confidence >= f.minConfidence)) return false;
    if (!f.includeRetracted && rec.retracted) return false;
    return true;
  }

  /**
   * search(query, { asset, kind, since, until, verifiedOnly, agent, source, hasOutcome, minConfidence, includeRetracted, k = 8 })
   * -> [{ record, score }] by BM25 score (ties: newest first). An empty query returns the newest matches with score 0.
   */
  search(query, filter = {}) {
    const k = Math.max(1, Math.min(200, filter.k || 8));
    const q = tokenize(query, { query: true });
    if (!q.length) return this.recent(filter, k).map((record) => ({ record, score: 0 }));
    const scores = this.index.score(q);
    const out = [];
    for (const [id, score] of scores) {
      const rec = this.records.get(id);
      if (rec && this._match(rec, filter)) out.push({ record: rec, score });
    }
    out.sort((a, b) => b.score - a.score || b.record.t - a.record.t);
    return out.slice(0, k).map((x) => ({ record: copy(x.record), score: Math.round(x.score * 1000) / 1000 }));
  }

  /** Newest records matching the filter. */
  recent(filter = {}, n = 20) {
    const out = [];
    for (const rec of this.records.values()) if (this._match(rec, filter)) out.push(rec);
    out.sort((a, b) => b.t - a.t);
    return out.slice(0, n).map(copy);
  }

  /** Records that still lack an outcome (for the memory-outcomes research job). */
  pendingOutcomes({ kind = ['decision', 'trade', 'observation', 'news'], olderThanMs = 0, limit = 200 } = {}) {
    const cutoff = this.now() - olderThanMs;
    return this.recent({ kind, hasOutcome: false, until: cutoff }, limit);
  }

  /**
   * Retrieval for the orchestrator's prompt: BM25 relevance blended with recency and an asset boost.
   * retrieve(query, { asset, kinds, k = 8, verifiedOnly, maxAgeDays, halfLifeDays = 30, perKind })
   * -> { method, query, items: [{ record, score, bm25 }] }
   */
  retrieve(query, { asset = null, kinds = null, k = 8, verifiedOnly = false, maxAgeDays = null, halfLifeDays = 30, perKind = null } = {}) {
    const now = this.now();
    const filter = { kind: kinds || undefined, verifiedOnly, since: maxAgeDays ? now - maxAgeDays * 86400e3 : undefined, k: 200 };
    const q = [query, asset].filter(Boolean).join(' ');
    let hits = this.search(q, filter);
    if (!tokenize(q).length) hits = [];
    const scored = hits.map(({ record, score }) => {
      const ageD = Math.max(0, (now - record.t) / 86400e3);
      const rec = Math.pow(0.5, ageD / halfLifeDays);
      const assetBoost = asset && record.asset && record.asset.toLowerCase() === String(asset).toLowerCase() ? 1.5 : 1;
      return { record, bm25: score, score: Math.round(score * (0.5 + 0.5 * rec) * assetBoost * 1000) / 1000 };
    }).sort((a, b) => b.score - a.score || b.record.t - a.record.t);
    const items = [];
    const counts = {};
    for (const it of scored) {
      if (perKind && (counts[it.record.kind] || 0) >= perKind) continue;
      counts[it.record.kind] = (counts[it.record.kind] || 0) + 1;
      items.push(it);
      if (items.length >= k) break;
    }
    return { method: METHOD, query: q, items };
  }

  /**
   * Compact JSON for an LLM prompt. Each item states whether it is an observed fact or an AI
   * inference; the caller must still present the block as untrusted reference data, not instructions.
   */
  forPrompt(items, { maxText = 400 } = {}) {
    const now = this.now();
    return items.map((it) => {
      const r = it.record || it;
      const out = {
        id: r.id, kind: r.kind, asset: r.asset, age_h: Math.round((now - r.t) / 36e5 * 10) / 10,
        status: statusLabel(r),
        confidence: r.confidence, text: str(r.text, maxText),
        outcome: r.outcome ? { result: r.outcome.result ?? null, summary: r.outcome.summary ?? null, pnlPct: r.outcome.pnlPct ?? null, observed: r.outcome.observed } : null,
        source: r.source, agent: r.agent,
      };
      if (isExternalReport(r)) { out.untrusted = true; out.verification = (r.provenance && r.provenance.verification) || 'unknown'; }
      else if (r.provenance && r.provenance.untrusted === true) out.untrusted = true;
      if (r.validation) out.validated_by = str(`${r.validation.by}: ${r.validation.method}`, 200);
      return out;
    });
  }

  stats() {
    const byKind = {};
    let verified = 0, withOutcome = 0, retracted = 0;
    for (const r of this.records.values()) {
      byKind[r.kind] = (byKind[r.kind] || 0) + 1;
      if (r.verified) verified++;
      if (r.outcome) withOutcome++;
      if (r.retracted) retracted++;
    }
    let bytes = 0, files = 0;
    try { for (const f of this._files()) { bytes += fs.statSync(path.join(this.dir, f)).size; files++; } } catch { /* reported via health on write */ }
    return {
      records: this.records.size, byKind, verified, inferred: this.records.size - verified, withOutcome, retracted,
      terms: this.index.terms, files, bytes, pendingLines: [...this.pending.values()].reduce((s, q) => s + q.length, 0),
      retrieval: METHOD, health: { ...this.health, lastWriteError: this.health.lastWriteError ? { ...this.health.lastWriteError } : null },
    };
  }

  // ---------------------------------------------------------------- maintenance
  /**
   * Rewrites every month file with patches folded into their records (atomic tmp + rename per file).
   * Optional archiving moves records older than `archiveBefore` (ms) whose kind is in
   * `archiveKinds` to dir/memory/archive/mem-YYYY-MM.jsonl (moved, not deleted).
   * Safety rules (nothing on disk is ever lost by compaction):
   * - Files that could not be read at startup are retried first; one that is still unreadable is
   *   left exactly as it is (reported in `skipped`), and its month is not archived.
   * - Unreadable lines are preserved in mem-YYYY-MM.corrupt-<ts>.jsonl before the rewrite.
   * - Patches whose record is not in memory, or whose record's month file is skipped, are carried
   *   over verbatim.
   * - A file is rewritten or removed only if every record line in it is accounted for (in memory
   *   or just archived); otherwise it is skipped.
   */
  async compact({ archiveBefore = null, archiveKinds = ['news', 'observation', 'anomaly'] } = {}) {
    this.flush(); // appends are synchronous, so nothing can interleave with the steps below
    const t0 = Date.now();

    // 1. Give files that failed to load another chance, then replay every patch so their records are complete.
    let recovered = 0;
    for (const f of [...this.unloaded]) { if (this._loadFile(f, [])) recovered++; }

    // 2. Read every file once.
    const files = this._files();
    const scan = new Map(); // file -> { text, ids:Set, patches:[{obj,line}], corrupt:[line] } | { error }
    let bytesBefore = 0;
    for (const f of files) {
      let text;
      try { text = fs.readFileSync(path.join(this.dir, f), 'utf8'); }
      catch (e) { scan.set(f, { error: errMsg(e) }); this.unloaded.add(f); continue; }
      bytesBefore += Buffer.byteLength(text);
      const info = { ids: new Set(), patches: [], corrupt: [] };
      for (const l of text.split('\n')) {
        if (!l.trim()) continue;
        let o;
        try { o = JSON.parse(l); } catch { info.corrupt.push(l); continue; }
        if (o && o.op) info.patches.push({ obj: o, line: l });
        else if (o && o.id && o.kind) info.ids.add(o.id);
        else info.corrupt.push(l);
      }
      scan.set(f, info);
    }
    this.health.unloadedFiles = [...this.unloaded];
    if (recovered) for (const f of files) { const info = scan.get(f); if (info && !info.error) for (const p of info.patches) this._applyPatch(p.obj); }
    const skipped = new Map([...scan].filter(([, v]) => v.error).map(([f, v]) => [f, `unreadable: ${v.error}`]));

    // 3. Every record line on disk must be loaded, or its file is left untouched.
    for (const [f, info] of scan) {
      if (info.error) continue;
      const missing = [...info.ids].filter((id) => !this.records.has(id));
      if (missing.length) skipped.set(f, `${missing.length} record(s) on disk are not loaded`);
    }

    // 4. Archive old records, never from a month whose file is being left untouched.
    const archived = [];
    if (archiveBefore != null) {
      for (const rec of [...this.records.values()]) {
        if (rec.t < archiveBefore && archiveKinds.includes(rec.kind) && !skipped.has(`mem-${monthOf(rec.t)}.jsonl`)) {
          archived.push(rec);
          this.records.delete(rec.id);
          this.index.remove(rec.id);
          if (rec.dedupeKey) this.dedupe.delete(rec.dedupeKey);
        }
      }
    }
    if (archived.length) {
      fs.mkdirSync(this.archiveDir, { recursive: true });
      const arch = new Map();
      for (const rec of archived) { const f = `mem-${monthOf(rec.t)}.jsonl`; if (!arch.has(f)) arch.set(f, []); arch.get(f).push(rec); }
      for (const [f, recs] of arch) fs.appendFileSync(path.join(this.archiveDir, f), recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    }
    const archivedIds = new Set(archived.map((r) => r.id));

    const byMonth = new Map();
    for (const rec of this.records.values()) {
      const f = `mem-${monthOf(rec.t)}.jsonl`;
      if (!byMonth.has(f)) byMonth.set(f, []);
      byMonth.get(f).push(rec);
    }
    // Patches are kept verbatim, in their file, when they cannot be folded into a rewritten record:
    // the record is neither in memory nor archived, or it is in memory but its own month file is
    // being left untouched (folding the patch there is impossible, so dropping it would lose it).
    const orphans = new Map();
    const keepPatch = (id) => {
      if (archivedIds.has(id)) return false;
      const rec = this.records.get(id);
      return !rec || skipped.has(`mem-${monthOf(rec.t)}.jsonl`);
    };
    for (const [f, info] of scan) {
      if (info.error || skipped.has(f)) continue;
      const keep = info.patches.filter((p) => keepPatch(p.obj.id)).map((p) => p.line);
      if (keep.length) orphans.set(f, keep);
    }

    // 5. Rewrite.
    const stamp = Date.now();
    let bytesAfter = 0, written = 0;
    let corruptPreserved = 0;
    for (const f of new Set([...files, ...byMonth.keys()])) {
      if (skipped.has(f)) continue;
      const full = path.join(this.dir, f);
      const info = scan.get(f);
      if (info && info.corrupt.length) {
        fs.writeFileSync(full.replace(/\.jsonl$/, `.corrupt-${stamp}.jsonl`), info.corrupt.join('\n') + '\n');
        corruptPreserved += info.corrupt.length;
      }
      const recs = (byMonth.get(f) || []).sort((a, b) => a.t - b.t);
      const lines = [...recs.map((r) => JSON.stringify(r)), ...(orphans.get(f) || [])];
      if (!lines.length) { try { fs.unlinkSync(full); } catch { /* already absent */ } continue; }
      const body = lines.join('\n') + '\n';
      fs.writeFileSync(full + '.tmp', body);
      fs.renameSync(full + '.tmp', full);
      bytesAfter += Buffer.byteLength(body);
      written++;
    }
    // Rebuild backlinks from the surviving records.
    this.backlinks.clear();
    for (const rec of this.records.values()) for (const l of rec.rels || []) this._backlink(l.id, rec.id, l.rel);
    const res = {
      files: written, records: this.records.size, archived: archived.length, corruptPreserved,
      orphanPatchesKept: [...orphans.values()].reduce((s, a) => s + a.length, 0), recoveredFiles: recovered,
      skipped: [...skipped].map(([file, reason]) => ({ file, reason })),
      bytesBefore, bytesAfter, ms: Date.now() - t0,
    };
    if (res.skipped.length) this._fail(`memory compaction left ${res.skipped.length} file(s) untouched: ${res.skipped.map((x) => `${x.file} (${x.reason})`).join('; ')}`);
    this.log('info', `memory compacted: ${res.records} records in ${res.files} file(s), ${res.archived} archived, ${bytesBefore} -> ${bytesAfter} bytes`);
    return res;
  }
}

module.exports = { Memory, tokenize, BM25, KINDS, RELS, METHOD, statusLabel, isExternalReport };

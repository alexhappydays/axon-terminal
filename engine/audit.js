// Append-only trading journal (audit TRD-15, DESIGN-2).
// One JSON object per line in dir/audit/audit-YYYY-MM.jsonl (UTC month). Records are
// never rewritten or truncated; the UI pages through them with query().
// Reads go backwards from the end of a file in 64 KB chunks and stop when the page is full,
// so a page costs about its own size, not the size of the month file (the cursor is a byte
// offset). chain(intentId) stops at the intent record, the first record of every chain.
// Records link the whole chain with ids: decisionId -> intentId -> (risk) -> orderId -> fill -> close.
// write() never throws: a failed append is kept in memory, counted, reported through
// onError, and retried on the next write.
const fs = require('fs');
const path = require('path');

const TYPES = new Set(['decision', 'intent', 'risk', 'order', 'fill', 'cancel', 'close', 'partial', 'funding', 'kill', 'pause', 'env', 'proposal', 'config', 'incident', 'control', 'reconcile',
  // Integration: research jobs (A08), LLM decision records, price alerts and the lesson book.
  'research', 'llm', 'alert', 'lesson']);

const CHUNK = 64 * 1024;
const NL = 0x0a;

function monthKey(t) { return new Date(t).toISOString().slice(0, 7); }

// Values that JSON would mangle silently are converted explicitly.
function sanitize(v, depth = 0) {
  if (depth > 12) return '[depth]';
  if (v === Infinity) return 'Infinity';
  if (v === -Infinity) return '-Infinity';
  if (typeof v === 'number' && Number.isNaN(v)) return 'NaN';
  if (typeof v === 'bigint') return String(v);
  if (v instanceof Error) return { error: v.message, name: v.name };
  if (Array.isArray(v)) return v.map((x) => sanitize(x, depth + 1));
  if (v && typeof v === 'object') {
    const o = {};
    for (const [k, x] of Object.entries(v)) if (typeof x !== 'function' && x !== undefined) o[k] = sanitize(x, depth + 1);
    return o;
  }
  return v;
}

class Audit {
  constructor(dir, opts = {}) {
    this.dir = path.join(dir, 'audit');
    this.now = opts.now || (() => Date.now());
    this.onError = opts.onError || null;
    this.seq = 0;
    this.queue = [];               // lines that failed to append, retried on the next write
    this.counts = { writes: 0, errors: 0, retried: 0 };
    this.lastError = null;
    try { fs.mkdirSync(this.dir, { recursive: true }); } catch (e) { this.err(e); }
  }

  file(t) { return path.join(this.dir, `audit-${monthKey(t)}.jsonl`); }

  err(e) {
    this.counts.errors++;
    this.lastError = { t: Date.now(), error: String(e && e.message || e) };
    if (this.onError) try { this.onError(e); } catch { /* never throw from the journal */ }
  }

  // Appends { aid, t, type, ...data }. Returns the record (also when the append failed and was queued).
  write(type, data = {}) {
    let rec;
    try {
      const t = Number.isFinite(data.t) ? data.t : this.now();
      // `aid` is the journal's own record id; any `id` in data (e.g. a decision id) is kept as given.
      rec = sanitize({ ...data, aid: `${t.toString(36)}-${(++this.seq).toString(36)}`, t, type: String(type) });
      if (!TYPES.has(rec.type)) rec.unknownType = true;
      const line = JSON.stringify(rec) + '\n';
      this.flushQueue();
      try {
        fs.appendFileSync(this.file(t), line);
        this.counts.writes++;
      } catch (e) {
        this.queue.push({ t, line });
        if (this.queue.length > 10000) this.queue.shift();
        this.err(e);
      }
    } catch (e) { this.err(e); }
    return rec;
  }

  flushQueue() {
    while (this.queue.length) {
      const q = this.queue[0];
      try { fs.mkdirSync(this.dir, { recursive: true }); fs.appendFileSync(this.file(q.t), q.line); } catch { return; }
      this.queue.shift(); this.counts.retried++; this.counts.writes++;
    }
  }

  files() {
    try { return fs.readdirSync(this.dir).filter((f) => /^audit-\d{4}-\d{2}\.jsonl$/.test(f)).sort(); } catch { return []; }
  }

  // Lines of one file, newest first: yields { rec, end } where end is the byte offset of the
  // line's terminating newline (or EOF). `before` (a previous end) resumes just before that line.
  *linesBackward(f, before = null) {
    let fd;
    try { fd = fs.openSync(path.join(this.dir, f), 'r'); } catch (e) { if (e.code !== 'ENOENT') this.err(e); return; }
    try {
      const size = fs.fstatSync(fd).size;
      let lineEnd = before == null ? size : Math.min(Number(before) || 0, size);
      let bufStart = lineEnd, buf = Buffer.alloc(0);               // buf holds bytes [bufStart, lineEnd)
      const parse = (b) => { const line = b.toString('utf8'); try { return JSON.parse(line); } catch { return { type: 'unreadable', raw: line.slice(0, 200) }; } };
      while (lineEnd > 0) {
        const rel = lineEnd - bufStart;                               // length of the unread region in buf
        const k = rel > 0 ? buf.lastIndexOf(NL, rel - 1) : -1;
        if (k < 0 && bufStart > 0) {                                  // need more bytes before bufStart
          const n = Math.min(CHUNK, bufStart);
          const chunk = Buffer.alloc(n);
          fs.readSync(fd, chunk, 0, n, bufStart - n);
          buf = Buffer.concat([chunk, buf.subarray(0, lineEnd - bufStart)]);
          bufStart -= n;
          continue;
        }
        const start = k < 0 ? 0 : bufStart + k + 1;
        if (lineEnd > start) yield { rec: parse(buf.subarray(start - bufStart, lineEnd - bufStart)), end: lineEnd };
        lineEnd = start - 1;                                          // skip the newline before this line
        if (lineEnd < 0) break;
      }
    } catch (e) { this.err(e); } finally { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }

  // Every record of one file, oldest first (small files and tests).
  readFile(f) {
    const out = [];
    for (const { rec } of this.linesBackward(f)) out.push(rec);
    return out.reverse();
  }

  static matcher(filter) {
    if (!filter) return () => true;
    if (typeof filter === 'function') return filter;
    const types = filter.type ? new Set([].concat(filter.type)) : null;
    return (r) => {
      if (types && !types.has(r.type)) return false;
      for (const k of ['asset', 'intentId', 'orderId', 'strategyId', 'decisionId', 'positionId', 'by']) {
        if (filter[k] != null && r[k] !== filter[k]) return false;
      }
      if (filter.from != null && r.t < filter.from) return false;
      if (filter.to != null && r.t > filter.to) return false;
      if (filter.text) {
        const s = JSON.stringify(r).toLowerCase();
        if (!s.includes(String(filter.text).toLowerCase())) return false;
      }
      return true;
    };
  }

  // Most recent n records matching filter, newest first. Pages through query() (whose page size
  // is capped at 1000), so n is honoured.
  tail(n = 100, filter = null) {
    const base = { ...(filter && typeof filter === 'object' ? filter : {}), match: typeof filter === 'function' ? filter : null };
    const out = [];
    let cursor = null;
    do {
      const page = this.query({ ...base, limit: Math.min(1000, n - out.length), cursor });
      out.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor && out.length < n);
    return out;
  }

  // Records with t >= from, oldest first. Reads backwards and stops once it is clearly past
  // `from`: records are appended in time order, but a few carry their own (earlier) t, so the
  // scan ends only after 200 consecutive older records. The cost is about the size of the window,
  // not of the journal. filter: an Audit.matcher filter or a predicate.
  since(from, filter = null, max = 20000) {
    const match = Audit.matcher(filter);
    const out = [];
    const first = `audit-${monthKey(Math.max(0, Number(from) || 0))}.jsonl`;
    let older = 0;
    scan: for (const f of this.files().reverse()) {
      if (f < first) break;
      for (const { rec } of this.linesBackward(f)) {
        if (!(rec.t >= from)) { if (++older >= 200) break scan; continue; }
        older = 0;
        if (!match(rec)) continue;
        out.push(rec);
        if (out.length >= max) break scan;
      }
    }
    return out.reverse();
  }

  // Paged query, newest first. cursor is opaque ("<file>@<byte offset>") and comes from the
  // previous page. Returns { items, nextCursor } (nextCursor null at the end).
  query(q = {}) {
    const limit = Math.max(1, Math.min(1000, q.limit || 100));
    const match = q.match || Audit.matcher(q);
    const files = this.files().reverse();
    let startFile = 0, before = null;
    if (q.cursor) {
      const m = /^(audit-\d{4}-\d{2}\.jsonl)@(\d+)$/.exec(String(q.cursor));
      const k = m ? files.indexOf(m[1]) : -1;
      if (k >= 0) { startFile = k; before = Number(m[2]); }
    }
    const items = [];
    for (let fi = startFile; fi < files.length; fi++) {
      if (q.from != null && files[fi] < `audit-${monthKey(q.from)}.jsonl`) break;
      for (const { rec, end } of this.linesBackward(files[fi], fi === startFile ? before : null)) {
        if (!match(rec)) continue;
        if (items.length === limit) return { items, nextCursor: `${files[fi]}@${end}` };
        items.push(rec);
      }
    }
    return { items, nextCursor: null };
  }

  // Every record linked to one intent, oldest first: intent, risk, order, fills, partials,
  // stop moves, close, funding. Reads backwards and stops at the (non-duplicate) intent record.
  chain(intentId) {
    const out = [];
    const files = this.files().reverse();
    for (const f of files) {
      for (const { rec: r } of this.linesBackward(f)) {
        const isIntent = r.type === 'intent' && (r.intentId === intentId || (r.intent && r.intent.id === intentId));
        if (r.intentId === intentId || isIntent) out.push(r);
        if (isIntent && !r.duplicate) return out.reverse();
      }
    }
    return out.reverse();
  }

  stats() { return { ...this.counts, queued: this.queue.length, lastError: this.lastError, dir: this.dir }; }
}

module.exports = { Audit, sanitize, TYPES };

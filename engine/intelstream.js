'use strict';
// Intel stream: the right-panel feed of intelligence items (contract "Intel item").
// - Bounded ring (newest first), deduplicated by id. A re-sent id (a news cluster that gained an
//   outlet, a model score that arrived, a mined BTC transfer) replaces the stored item and is
//   re-emitted only when its content changed.
// - Every item is re-validated through sources.makeIntel: plain text only (tags stripped, capped),
//   https-only links, contract kinds and severities, an explicit observed flag. Items that fail are
//   logged and dropped, never shown half-formed.
// - Observed items are written to memory once (dedupeKey = item id). Measured items (exchange,
//   on-chain, risk) are stored verified: true. News and social posts are stored verified: false with
//   their verification status and source tier and provenance.untrusted: a headline being published
//   does not make its claim a fact. AI inferences (observed: false) are kept in the stream with
//   their label but are not stored at all.
// - Emission is batched ('intel' with an array) at most every batchMs.
const { EventEmitter } = require('events');
const S = require('./intel/sources');

// Memory kind per Intel kind (memory.js KINDS).
const MEM_KIND = { news: 'news', anomaly: 'anomaly', whale: 'observation', onchain: 'observation', macro: 'observation', risk: 'observation', liquidation: 'observation', signal: 'observation', analysis: 'observation' };
const SEV_RANK = { info: 0, notable: 1, high: 2 };

function sameContent(a, b) {
  try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
}

class IntelStream extends EventEmitter {
  /**
   * @param {object} o
   * @param {number} [o.max=600]       ring size
   * @param {object} [o.memory]        Memory (add) for observed items
   * @param {(level,msg)=>void} [o.log]
   * @param {number} [o.batchMs=250]
   * @param {() => number} [o.now]
   */
  constructor({ max = 600, memory = null, log = () => {}, batchMs = 250, now = Date.now } = {}) {
    super();
    this.max = max; this.memory = memory; this.log = log; this.batchMs = batchMs; this.now = now;
    this.items = [];              // newest first
    this.byId = new Map();
    this.pending = new Map();     // id -> item awaiting emission
    this.timer = null;
    this.stats = { added: 0, updated: 0, unchanged: 0, rejected: 0, remembered: 0, memoryErrors: 0 };
    this.lastReject = null;
  }

  /** Adds one item or an array. Returns the number of new or changed items. */
  add(input) {
    const list = Array.isArray(input) ? input : [input];
    let n = 0;
    for (const raw of list) {
      if (!raw) continue;
      let item;
      try {
        item = S.makeIntel({ ...raw, t: Number(raw.t) });
      } catch (e) {
        this.stats.rejected++;
        this.lastReject = { t: this.now(), error: e.message, id: raw && raw.id ? String(raw.id).slice(0, 80) : null };
        this.log('warn', `intel item rejected (${e.message}) from ${raw && raw.agent ? raw.agent : raw && raw.source ? String(raw.source).slice(0, 40) : 'unknown source'}`);
        continue;
      }
      const prev = this.byId.get(item.id);
      if (prev && sameContent(prev, item)) { this.stats.unchanged++; continue; }
      if (prev) {
        this.stats.updated++;
        const i = this.items.indexOf(prev);
        if (i >= 0) this.items.splice(i, 1);
      } else {
        this.stats.added++;
        this.remember(item);
      }
      this.byId.set(item.id, item);
      // Keep the ring ordered newest first by item time.
      let at = this.items.findIndex((x) => x.t <= item.t);
      if (at < 0) at = this.items.length;
      this.items.splice(at, 0, item);
      while (this.items.length > this.max) { const old = this.items.pop(); this.byId.delete(old.id); }
      this.pending.set(item.id, item);
      n++;
    }
    if (n) this.schedule();
    return n;
  }

  schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), this.batchMs);
    if (this.timer.unref) this.timer.unref();
  }

  flush() {
    clearTimeout(this.timer); this.timer = null;
    if (!this.pending.size) return;
    const batch = [...this.pending.values()];
    this.pending.clear();
    try { this.emit('intel', batch); } catch (e) { this.log('error', `intel listener failed: ${e.message}`); }
  }

  remember(item) {
    if (!this.memory || item.observed !== true) return;
    const kind = MEM_KIND[item.kind];
    if (!kind) return;
    // AG-02: for news and social posts, "observed" only means "this text was published". The claim
    // inside it is external and may be a rumour, so the record is NOT stored as a verified fact:
    // it keeps the feed's verification status and source tier and is marked untrusted, and
    // Memory.forPrompt labels it "external report", never "observed fact". Exchange, on-chain and
    // other measured items stay verified.
    const news = item.kind === 'news';
    const meta = (news && item.meta && typeof item.meta === 'object') ? item.meta : {};
    const verification = meta.verification && typeof meta.verification.status === 'string' ? meta.verification.status.slice(0, 40) : null;
    try {
      this.memory.add({
        kind, source: item.source, agent: item.agent || null, asset: item.assets[0] || null, confidence: item.confidence ?? null,
        text: [item.title, item.body].filter(Boolean).join(' — '), evidence: item.link ? [item.link] : [],
        conditions: { intelKind: item.kind, severity: item.severity, ...(news ? { verification: verification || 'unknown' } : {}) },
        verified: !news, t: Number.isFinite(item.t) && item.t > 946684800000 ? item.t : undefined,
        tags: ['intel', item.kind, ...item.assets.slice(0, 4)], dedupeKey: `intel:${item.id}`,
        provenance: news
          ? { stream: 'intel', id: item.id, source: item.source, observed: true, untrusted: true, verification: verification || 'unknown', tier: typeof meta.tier === 'string' ? meta.tier.slice(0, 8) : null }
          : { stream: 'intel', id: item.id, source: item.source, observed: true, untrusted: false },
      });
      this.stats.remembered++;
    } catch (e) {
      this.stats.memoryErrors++;
      this.log('warn', `intel item ${item.id} not stored in memory: ${e.message}`);
    }
  }

  /** Newest items, optionally filtered: { kind, asset, minSeverity, observed, since }. */
  list(n = 200, f = {}) {
    const out = [];
    for (const x of this.items) {
      if (f.kind && x.kind !== f.kind) continue;
      if (f.asset && !x.assets.includes(f.asset)) continue;
      if (f.minSeverity && SEV_RANK[x.severity] < SEV_RANK[f.minSeverity]) continue;
      if (typeof f.observed === 'boolean' && x.observed !== f.observed) continue;
      if (f.since && x.t < f.since) continue;
      out.push(x);
      if (out.length >= n) break;
    }
    return out;
  }

  get(id) { return this.byId.get(String(id)) || null; }
  status() { return { size: this.items.length, max: this.max, ...this.stats, lastReject: this.lastReject }; }
  stop() { this.flush(); }
}

module.exports = { IntelStream, MEM_KIND };

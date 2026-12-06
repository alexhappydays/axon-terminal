'use strict';
// Global news intelligence: the structured feed that is not a news wire.
//   - Security incidents: DefiLlama's public hacks dataset (protocol, date, amount, technique, chain).
// (Regulators, central banks and finance wires are ordinary news sources in sources.js.)
// Daily spot-ETF flow figures are NOT here: the one free public table (Farside Investors) refuses automated
// clients (HTTP 403 to this app's honest User-Agent, tested 2026-12-04), and this app does not disguise itself
// as a browser. ETF coverage is therefore ETF news from the wires (category 'etf'), not flow numbers.
// Everything emitted is what the source published: no figure is estimated, and a failed fetch is a failed
// poll (shown as such), never an empty result. Source text is untrusted and goes through clean()/makeIntel().
const path = require('path');
const { EventEmitter } = require('events');
const http = require('../net/http');
const { Poller, loadJson, saveJson, defaultLog, clean, makeIntel } = require('./sources');

const HACKS_URL = 'https://api.llama.fi/hacks';
const DAY = 86400e3;

const usdShort = (v) => {
  const a = Math.abs(v);
  return a >= 1e9 ? `$${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `$${(a / 1e6).toFixed(1)}M` : a >= 1e3 ? `$${(a / 1e3).toFixed(0)}K` : `$${a.toFixed(0)}`;
};

// ---------------------------------------------------------------- security incidents (pure)
/** DefiLlama hacks JSON → [{ id, t, name, amount, technique, classification, chains, link }] newest first. */
function parseHacks(raw) {
  if (!Array.isArray(raw)) throw new Error('hacks: unexpected reply (not a list)');
  const out = [];
  for (const h of raw) {
    if (!h || typeof h !== 'object') continue;
    const t = Number(h.date) * 1000;
    const name = clean(h.name, 80);
    if (!Number.isFinite(t) || t <= 0 || !name) continue;
    const amount = Number.isFinite(Number(h.amount)) && Number(h.amount) > 0 ? Number(h.amount) : null;
    out.push({
      id: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${Math.round(t / DAY)}`, t, name, amount,
      technique: clean(h.technique, 120) || null, classification: clean(h.classification, 60) || null,
      chains: (Array.isArray(h.chain) ? h.chain : []).map((c) => clean(c, 30)).filter(Boolean).slice(0, 6),
      link: typeof h.source === 'string' ? h.source : null,
    });
  }
  return out.sort((a, b) => b.t - a.t);
}
// Severity by the recorded loss: $25M+ high, $1M+ notable, smaller or unreported info.
function hackIntel(h, observedAt) {
  const sev = h.amount == null ? 'info' : h.amount >= 25e6 ? 'high' : h.amount >= 1e6 ? 'notable' : 'info';
  return makeIntel({
    id: `hack:${h.id}`, t: observedAt, kind: 'risk', severity: sev, observed: true, source: 'DefiLlama hacks', link: h.link,
    title: `Security incident: ${h.name} ${h.amount == null ? '(amount not reported)' : `lost ${usdShort(h.amount)}`}${h.technique ? ` · ${h.technique}` : ''}`,
    body: [`Incident date ${new Date(h.t).toISOString().slice(0, 10)}.`, h.classification ? `Type: ${h.classification}.` : '', h.chains.length ? `Chain: ${h.chains.join(', ')}.` : '',
      'Amount as recorded by DefiLlama; it can be revised.'].filter(Boolean).join(' '),
    assets: [], meta: { category: 'security', incidentAt: h.t, amountUsd: h.amount, technique: h.technique, chains: h.chains },
  });
}

// ---------------------------------------------------------------- module
class GlobalNews extends EventEmitter {
  /** opts: { dir, log, now, hacksMs, request } (request is the test seam for HTTP) */
  constructor({ dir = null, log = defaultLog, now = Date.now, hacksMs = 30 * 60e3, request = (o) => http.request(o) } = {}) {
    super();
    Object.assign(this, { log, now, request });
    this.file = dir ? path.join(dir, 'cache', 'globalnews.json') : null;
    const c = this.file ? loadJson(this.file, {}, log) : {};
    this.seen = c.seen && typeof c.seen === 'object' ? c.seen : {};      // intel id -> first seen
    this.hacks = Array.isArray(c.hacks) ? c.hacks : [];                  // last 30 incidents
    this.pollers = [new Poller({ id: 'global-hacks', name: 'DefiLlama hacks', everyMs: hacksMs, firstDelayMs: 4000, log, run: () => this.pollHacks() })];
  }
  start() { for (const p of this.pollers) p.start(); }
  stop() { for (const p of this.pollers) p.stop(); }
  _persist() {
    if (!this.file) return;
    const cut = this.now() - 120 * DAY;
    for (const [k, t] of Object.entries(this.seen)) if (t < cut) delete this.seen[k];
    saveJson(this.file, { seen: this.seen, hacks: this.hacks }, this.log);
  }
  _emit(items) {
    const fresh = items.filter((it) => !this.seen[it.id]);
    for (const it of fresh) this.seen[it.id] = this.now();
    if (fresh.length) this.emit('intel', fresh);
    return fresh.length;
  }

  async pollHacks() {
    const r = await this.request({ url: HACKS_URL, parse: 'json', timeoutMs: 30000, retries: 1 });
    const all = parseHacks(r.data);
    const now = this.now();
    this.hacks = all.slice(0, 30);
    // Only incidents from the last 14 days become stream items; older ones are history, not news.
    const n = this._emit(all.filter((h) => now - h.t <= 14 * DAY && h.t <= now + DAY).map((h) => hackIntel(h, now)));
    this._persist();
    return `${all.length} incidents on record, ${n} new`;
  }

  /** Recent incidents as fetched. */
  view() { return { hacks: this.hacks.slice(0, 15) }; }
  status() { return this.pollers.map((p) => p.status()); }
}

module.exports = { GlobalNews, parseHacks, hackIntel, HACKS_URL };

'use strict';
// Security master for US equities.
//
// - Identity: the internal instrument id is `us-eq:<Alpaca asset id>`. Alpaca's asset id is a UUID that
//   stays with the security when its ticker changes, so a rename keeps the same AXIOM instrument, and a
//   ticker later reused by a different security gets a different id (the two are never merged).
// - Ticker history: every symbol an instrument has carried, with the time AXIOM first and last saw it.
// - Issuer: SEC CIK joined by ticker from SEC's public company_tickers_exchange file (source recorded).
//   Several share classes (GOOG, GOOGL) can share one CIK: issuer and share class are kept apart.
// - Asset type: Alpaca does not flag ETFs, so ETF / leveraged-inverse labels come from the security name
//   and are marked as a heuristic (`typeSource`). Unknown stays unknown.
// - Instruments missing from the latest active listing are marked inactive, never deleted.

const ETF_RE = /\b(ETF|ETN|Exchange[- ]Traded|Index Fund|SPDR|iShares|Invesco QQQ)\b/i;
const LEV_RE = /\b(2x|3x|-1x|-2x|-3x|1\.5x|Ultra(Pro)?|Leveraged|Inverse|Daily (Bull|Bear)|Bull 2X|Bear 1X)\b/i;

function classify(name) {
  const n = String(name || '');
  if (!n) return { assetType: 'UNKNOWN', typeSource: 'no name from provider', leveraged: false };
  const etf = ETF_RE.test(n);
  return { assetType: etf ? 'ETF' : 'EQUITY', typeSource: 'name heuristic (Alpaca does not flag ETFs)', leveraged: etf && LEV_RE.test(n) };
}

class SecurityMaster {
  constructor({ store, now = Date.now, file = 'secmaster' } = {}) {
    Object.assign(this, { store, now, file });
    const d = (store && store.load(file, null)) || {};
    this.instruments = d.instruments || {};   // id -> instrument
    this.bySymbol = d.bySymbol || {};         // current symbol -> id
    this.sec = d.sec || { at: null, count: 0 };
    this.alpacaAt = d.alpacaAt || null;
    this.dirty = false;
  }
  save() { if (this.dirty && this.store) { this.store.save(this.file, { instruments: this.instruments, bySymbol: this.bySymbol, sec: this.sec, alpacaAt: this.alpacaAt }); this.dirty = false; } }

  /** Alpaca active-asset listing: [{ id, symbol, name, exchange, status, tradable, shortable, easyToBorrow, fractionable }]. */
  ingestAlpaca(assets) {
    const t = this.now();
    const seen = new Set();
    let added = 0, renamed = 0, reused = 0;
    for (const a of assets || []) {
      if (!a || !a.id || !a.symbol) continue;
      const id = `us-eq:${a.id}`;
      seen.add(id);
      let ins = this.instruments[id];
      const prevOwner = this.bySymbol[a.symbol];
      if (prevOwner && prevOwner !== id && this.instruments[prevOwner]) {
        // The ticker now belongs to a different security: the old one keeps its history, loses the symbol.
        const old = this.instruments[prevOwner];
        if (old.symbol === a.symbol) { old.symbol = null; old.status = 'symbol-reassigned'; old.statusAt = t; }
        reused++;
      }
      if (!ins) {
        ins = this.instruments[id] = { id, assetClass: 'US_EQUITY', venue: 'us', symbol: a.symbol, history: [{ symbol: a.symbol, from: t, to: null }], firstSeen: t };
        added++;
      } else if (ins.symbol !== a.symbol) {
        const h = ins.history[ins.history.length - 1];
        if (h && h.to == null) h.to = t;
        if (ins.symbol && this.bySymbol[ins.symbol] === id) delete this.bySymbol[ins.symbol];
        ins.history.push({ symbol: a.symbol, from: t, to: null });
        ins.symbol = a.symbol;
        renamed++;
      }
      Object.assign(ins, {
        name: a.name || ins.name || null, exchange: a.exchange || null, status: a.tradable === false ? 'not-tradable' : 'active', statusAt: t, lastSeen: t,
        shortable: !!a.shortable, easyToBorrow: !!a.easyToBorrow, fractionable: !!a.fractionable, currency: 'USD', ...classify(a.name),
      });
      this.bySymbol[a.symbol] = id;
    }
    let inactive = 0;
    if (seen.size) for (const ins of Object.values(this.instruments)) {
      if (!seen.has(ins.id) && ins.status === 'active') { ins.status = 'inactive'; ins.statusAt = t; inactive++; }
    }
    this.alpacaAt = t;
    this.dirty = true;
    return { added, renamed, reused, inactive, total: Object.keys(this.instruments).length };
  }

  /** SEC tickers: { 'BRK.B': { cik, name, exchange } } (symbols already in Alpaca form). */
  ingestSec(map) {
    let joined = 0;
    for (const ins of Object.values(this.instruments)) {
      if (!ins.symbol) continue;
      const s = map[ins.symbol] || map[ins.symbol.replace('.', '-')];
      if (s && s.cik) { ins.cik = s.cik; ins.issuer = s.name || null; ins.cikSource = 'SEC company_tickers_exchange.json'; joined++; }
    }
    this.sec = { at: this.now(), count: joined };
    this.dirty = true;
    return joined;
  }

  get(symbol) { const id = this.bySymbol[String(symbol || '').toUpperCase()]; return id ? this.instruments[id] : null; }
  byId(id) { return this.instruments[id] || null; }

  /** Symbol / name search. Exact symbol first, then symbol prefix, then name words. */
  search(q, limit = 20) {
    const s = String(q || '').trim().toUpperCase();
    if (!s) return [];
    const out = [], push = (i, why) => { if (i && !out.some((x) => x.id === i.id)) out.push({ ...pick(i), match: why }); };
    push(this.get(s), 'symbol');
    const all = Object.values(this.instruments).filter((i) => i.symbol);
    for (const i of all) { if (out.length >= limit) break; if (i.symbol.startsWith(s)) push(i, 'symbol prefix'); }
    if (s.length >= 3) for (const i of all) { if (out.length >= limit) break; if (String(i.name || '').toUpperCase().includes(s)) push(i, 'name'); }
    return out.slice(0, limit);
  }

  status() {
    const all = Object.values(this.instruments);
    const by = (k) => all.reduce((m, i) => { m[i[k]] = (m[i[k]] || 0) + 1; return m; }, {});
    return { total: all.length, byStatus: by('status'), byType: by('assetType'), withCik: all.filter((i) => i.cik).length, renamed: all.filter((i) => i.history.length > 1).length, alpacaAt: this.alpacaAt, sec: this.sec };
  }
}
const pick = (i) => ({ id: i.id, symbol: i.symbol, name: i.name, exchange: i.exchange, assetType: i.assetType, typeSource: i.typeSource, leveraged: i.leveraged, cik: i.cik || null, status: i.status, venue: 'us', assetClass: 'US_EQUITY', history: i.history });

module.exports = { SecurityMaster, classify };

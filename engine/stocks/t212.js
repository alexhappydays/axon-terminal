'use strict';
// Trading 212 Public API (v0, beta): READ-ONLY client for the swing desk.
//
// This module deliberately has no order methods. Stock trading is paper-only for now; a live adapter
// will sit behind its own gate (track record, per-entry approval in a native dialog), as the memecoin
// desk does. Facts that shape it (docs.trading212.com, checked 2026-12-07):
// - Hosts: demo https://demo.trading212.com/api/v0, live https://live.trading212.com/api/v0. Demo and
//   live keys are separate.
// - Auth: HTTP Basic, API key as the user name and API secret as the password.
// - Rate limits are per account: summary 1 per 5 s, positions 1 per 1 s, instruments 1 per 50 s.
// - Only Invest and Stocks ISA accounts; orders only in the account's main currency.
// - Order placement is not idempotent (a retried request can duplicate an order): when orders arrive,
//   they must never be retried blindly.
const http = require('../net/http');

const HOSTS = Object.freeze({ demo: 'https://demo.trading212.com/api/v0', live: 'https://live.trading212.com/api/v0' });
const MIN_GAP_MS = Object.freeze({ summary: 5500, positions: 1500, instruments: 55000 });

/** 'AAPL_US_EQ' -> 'AAPL'; 'BRK.B' style comes as 'BRK_B_US_EQ' -> 'BRK.B'. Non-US instruments -> null. */
function usSymbol(ticker) {
  const m = /^([A-Z]{1,5})(?:_([A-Z]))?_US_EQ$/.exec(String(ticker || ''));
  return m ? (m[2] ? `${m[1]}.${m[2]}` : m[1]) : null;
}

class Trading212 {
  /**
   * @param {object} o
   * @param {() => ({key?, secret?, env?})} o.getKeys   env 'demo' | 'live' (default demo)
   */
  constructor({ getKeys, request = http.request, now = Date.now } = {}) {
    Object.assign(this, { getKeys, request, now });
    this.last = {};          // endpoint -> last call time (rate-limit spacing)
    this.cache = {};         // endpoint -> { t, data }
    this.state = { ok: null, error: null, at: null, env: null };
  }
  keys() { const k = (this.getKeys && this.getKeys()) || {}; return { key: k.key || null, secret: k.secret || null, env: k.env === 'live' ? 'live' : 'demo' }; }
  configured() { const k = this.keys(); return !!(k.key && k.secret); }

  async get(name, path, { maxAgeMs = 0 } = {}) {
    const c = this.cache[name];
    if (c && this.now() - c.t < Math.max(maxAgeMs, MIN_GAP_MS[name] || 0)) return c.data;
    const k = this.keys();
    if (!k.key || !k.secret) throw new Error('No Trading 212 key. Add the API key and secret in Settings › API keys.');
    const auth = Buffer.from(`${k.key}:${k.secret}`, 'utf8').toString('base64');
    this.last[name] = this.now();
    try {
      const res = await this.request({ url: `${HOSTS[k.env]}${path}`, headers: { Authorization: `Basic ${auth}` }, timeoutMs: 20000, retries: 1 });
      const data = res && typeof res === 'object' && 'data' in res ? res.data : res;
      this.cache[name] = { t: this.now(), data };
      this.state = { ok: true, error: null, at: this.now(), env: k.env };
      return data;
    } catch (e) {
      const st = e.status;
      const msg = st === 401 ? `Trading 212 refused the key (HTTP 401). Check it, and that it is a ${k.env.toUpperCase()} key: demo and live keys are separate.`
        : st === 403 ? 'Trading 212 says this key lacks permission for this request (HTTP 403). Enable "Account data" and "Portfolio" scopes on the key.'
        : st === 429 ? 'Trading 212 rate limit (per account); retrying later.'
        : `Trading 212: ${e.message}`;
      this.state = { ok: false, error: msg, at: this.now(), env: k.env };
      throw new Error(msg);
    }
  }

  /** { currency, total, cash, invested, result } — numbers in the account currency. */
  async summary() {
    const r = await this.get('summary', '/equity/account/summary') || {};
    const num = (...xs) => { for (const x of xs) if (Number.isFinite(+x) && x != null) return +x; return null; };
    const cash = r.cash && typeof r.cash === 'object' ? r.cash : {};
    const inv = r.investments && typeof r.investments === 'object' ? r.investments : {};
    return {
      id: r.id != null ? String(r.id) : null, currency: typeof r.currency === 'string' ? r.currency : null,
      total: num(r.totalValue, r.total), cash: num(cash.availableToTrade, cash.free, r.free, r.cash), invested: num(inv.currentValue, inv.totalCost, r.invested),
      result: num(inv.unrealizedProfitLoss, r.ppl, r.result), raw: undefined,
    };
  }
  async positions() {
    const r = await this.get('positions', '/equity/positions');
    const arr = Array.isArray(r) ? r : (r && Array.isArray(r.items) ? r.items : []);
    return arr.map((p) => {
      const ins = p.instrument && typeof p.instrument === 'object' ? p.instrument : {};
      const ticker = ins.ticker || p.ticker;
      return { ticker, sym: usSymbol(ticker), qty: +p.quantity || 0, avg: +(p.averagePricePaid ?? p.averagePrice) || null, price: +p.currentPrice || null };
    });
  }
  /** Set of US symbols tradable on Trading 212 (cached for a day). */
  async usSymbols() {
    const c = this.cache.instrumentsSet;
    if (c && this.now() - c.t < 24 * 3600e3) return c.data;
    const r = await this.get('instruments', '/equity/metadata/instruments', { maxAgeMs: 24 * 3600e3 });
    const set = new Set();
    for (const x of Array.isArray(r) ? r : []) { if (x && (x.type === 'STOCK' || x.type === 'ETF' || !x.type)) { const s = usSymbol(x.ticker); if (s) set.add(s); } }
    this.cache.instrumentsSet = { t: this.now(), data: set };
    return set;
  }
  status() { const k = this.keys(); return { configured: this.configured(), env: k.env, ok: this.state.ok, error: this.state.error, at: this.state.at, instruments: this.cache.instrumentsSet ? this.cache.instrumentsSet.data.size : null }; }
}

module.exports = { Trading212, usSymbol, HOSTS };

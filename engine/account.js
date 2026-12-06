'use strict';
// Read-only view of a real Hyperliquid account.
//
// This uses only Hyperliquid's public info endpoint and a public wallet address. There is no key,
// no signature and no code path here that can place, change or cancel an order or move funds:
// the module can only read. Balances and positions shown are exactly what the exchange returned;
// a field the exchange did not return is null, never estimated.
const http = require('./net/http');

const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const CACHE_MS = 10000;

const num = (v) => { const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : typeof v === 'number' ? v : NaN; return Number.isFinite(n) ? n : null; };
const validAddress = (a) => typeof a === 'string' && ADDR_RE.test(a.trim());
const maskAddress = (a) => (validAddress(a) ? `${a.trim().slice(0, 6)}…${a.trim().slice(-4)}` : '');

// Hyperliquid clearinghouseState -> plain data. Pure; tested.
function parsePerps(raw) {
  if (!raw || typeof raw !== 'object' || !raw.marginSummary) throw new Error('unexpected reply from Hyperliquid (no marginSummary)');
  const m = raw.marginSummary;
  const positions = [];
  for (const row of Array.isArray(raw.assetPositions) ? raw.assetPositions : []) {
    const p = row && row.position;
    if (!p || typeof p.coin !== 'string') continue;
    const size = num(p.szi);
    if (!size) continue;
    positions.push({
      coin: p.coin.slice(0, 20), side: size > 0 ? 'long' : 'short', size: Math.abs(size),
      entry: num(p.entryPx), notional: num(p.positionValue), unrealized: num(p.unrealizedPnl),
      leverage: p.leverage ? num(p.leverage.value) : null, leverageType: p.leverage && typeof p.leverage.type === 'string' ? p.leverage.type.slice(0, 12) : null,
      liquidation: num(p.liquidationPx), margin: num(p.marginUsed), roe: num(p.returnOnEquity),
    });
  }
  positions.sort((a, b) => Math.abs(b.notional || 0) - Math.abs(a.notional || 0));
  return {
    accountValue: num(m.accountValue), marginUsed: num(m.totalMarginUsed), notional: num(m.totalNtlPos),
    withdrawable: num(raw.withdrawable), positions, exchangeTime: num(raw.time),
  };
}

// Hyperliquid spotClearinghouseState -> [{ coin, total, hold }]. Pure; tested.
function parseSpot(raw) {
  const out = [];
  for (const b of raw && Array.isArray(raw.balances) ? raw.balances : []) {
    const total = num(b && b.total);
    if (!b || typeof b.coin !== 'string' || !total) continue;
    out.push({ coin: b.coin.slice(0, 20), total, hold: num(b.hold) });
  }
  return out;
}

class Account {
  /** getAddress: () => string (settings.hlAddress). info: test seam for the HTTP call. */
  constructor({ getAddress, info = (body) => http.hlInfo(body), now = () => Date.now(), log = () => {} } = {}) {
    this.getAddress = getAddress || (() => '');
    this.info = info; this.now = now; this.log = log;
    this.cache = null; this.pending = null;
  }

  /** Always resolves. { configured, address (masked), readOnly: true, asOf, perps, spot, error } */
  async get({ force = false } = {}) {
    const address = String(this.getAddress() || '').trim();
    if (!address) return { configured: false, readOnly: true, address: '', asOf: null, perps: null, spot: [], error: null };
    if (!validAddress(address)) return { configured: false, readOnly: true, address: '', asOf: null, perps: null, spot: [], error: 'The saved wallet address is not a valid 0x address.' };
    if (!force && this.cache && this.cache.key === address && this.now() - this.cache.at < CACHE_MS) return this.cache.value;
    if (this.pending && this.pending.key === address) return this.pending.p;
    const p = this._fetch(address).finally(() => { if (this.pending && this.pending.p === p) this.pending = null; });
    this.pending = { key: address, p };
    return p;
  }

  async _fetch(address) {
    const base = { configured: true, readOnly: true, address: maskAddress(address) };
    let value;
    try {
      const perps = parsePerps(await this.info({ type: 'clearinghouseState', user: address }));
      // Spot balances are a second, optional read: if it fails the perps data is still shown, with the reason.
      let spot = [], spotError = null;
      try { spot = parseSpot(await this.info({ type: 'spotClearinghouseState', user: address })); } catch (e) { spotError = String(e.message || e).slice(0, 200); }
      value = { ...base, asOf: this.now(), perps, spot, spotError, error: null };
    } catch (e) {
      const msg = String(e.message || e).slice(0, 200);
      this.log('warn', `account read failed: ${msg}`);
      // A failed read never shows stale numbers as current: the last good reading is passed along, labelled.
      const last = this.cache && this.cache.key === address && !this.cache.value.error ? this.cache.value : null;
      return { ...base, asOf: last ? last.asOf : null, perps: last ? last.perps : null, spot: last ? last.spot : [], stale: !!last, error: msg };
    }
    this.cache = { key: address, at: this.now(), value };
    return value;
  }
}

module.exports = { Account, parsePerps, parseSpot, validAddress, maskAddress, ADDR_RE };

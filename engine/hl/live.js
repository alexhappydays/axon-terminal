'use strict';
// Hyperliquid order adapter (the venue under Axiom's perps). Signs with an API (agent) wallet: Hyperliquid
// lets an agent place and cancel orders for your account but never withdraw or transfer funds.
//
// Safety rules (CLAUDE.md):
// - Every order action carries a client order id (cloid, derived from the intent id) and an
//   `expiresAfter` 30 s ahead. An action whose outcome is unknown (timeout, network error, 5xx) is NEVER
//   re-sent: we query its status by cloid until it is known, or until expiry makes it impossible.
// - Entries are IOC limits at a bounded slippage price; the stop-loss and take-profit are reduce-only
//   trigger orders sent in the SAME action (grouping normalTpsl), so a position is never naked on the
//   exchange, even if this app stops.
// - Isolated margin only: the most a position can lose is its margin.
// - The key is held in memory only while signing; it is never logged or returned.
const H = require('./sign');

const URL = Object.freeze({ mainnet: 'https://api.hyperliquid.xyz', testnet: 'https://api.hyperliquid-testnet.xyz' });
const EXPIRE_MS = 30e3;
const MIN_NOTIONAL = 10;          // Hyperliquid minimum order value, USD

class HLError extends Error { constructor(msg, { definite = true, status = null } = {}) { super(msg); this.definite = definite; this.status = status; } }

class HyperliquidLive {
  /**
   * getKey(network) -> hex private key of the API wallet for that network (or null)
   * getAccount() -> master account 0x address (the account the agent trades for)
   * request({ url, method, body, timeoutMs, retries }) -> { status, data } (engine/net/http.js)
   */
  constructor({ getKey, getAccount, request, now = Date.now, log = () => {} } = {}) {
    Object.assign(this, { getKey, getAccount, request, now, log });
    this.meta = { mainnet: null, testnet: null };   // { at, byCoin: { BTC: { asset, szDecimals, maxLeverage } } }
    this.lastNonce = 0;
  }
  url(net) { return URL[net === 'mainnet' ? 'mainnet' : 'testnet']; }
  nonce() { const n = Math.max(this.now(), this.lastNonce + 1); this.lastNonce = n; return n; }
  agentAddress(net) { const k = this.getKey(net); if (!k) return null; try { return H.addressOf(k); } catch { return null; } }
  configured(net) { return !!(this.getKey(net) && /^0x[0-9a-fA-F]{40}$/.test(String(this.getAccount() || ''))); }

  async info(net, body) {
    let r;
    try { r = await this.request({ url: `${this.url(net)}/info`, method: 'POST', body, timeoutMs: 10000, retries: 2 }); }
    catch (e) { throw new HLError(`Hyperliquid ${net} info: ${e.message}`, { definite: false, status: e.status }); }
    return r && 'data' in r ? r.data : r;
  }
  async loadMeta(net) {
    const m = this.meta[net];
    if (m && this.now() - m.at < 3600e3) return m;
    const r = await this.info(net, { type: 'meta' });
    const byCoin = {};
    (r && Array.isArray(r.universe) ? r.universe : []).forEach((u, i) => { if (u && typeof u.name === 'string') byCoin[u.name] = { asset: i, szDecimals: u.szDecimals | 0, maxLeverage: u.maxLeverage | 0, delisted: !!u.isDelisted }; });
    if (!Object.keys(byCoin).length) throw new HLError(`Hyperliquid ${net}: empty market list`, { definite: false });
    this.meta[net] = { at: this.now(), byCoin };
    return this.meta[net];
  }
  async coin(net, coin) { const m = await this.loadMeta(net); const c = m.byCoin[coin]; if (!c || c.delisted) throw new HLError(`${coin} is not tradable on Hyperliquid ${net}`); return c; }

  /** Account: equity, withdrawable, positions [{ coin, szi, entryPx, lev, liqPx, upnl }]. */
  async account(net) {
    const user = this.getAccount();
    const r = await this.info(net, { type: 'clearinghouseState', user });
    const ms = (r && r.marginSummary) || {};
    const positions = (r && Array.isArray(r.assetPositions) ? r.assetPositions : []).map((x) => x && x.position).filter(Boolean)
      .map((p) => ({ coin: p.coin, szi: Number(p.szi), entryPx: Number(p.entryPx), lev: p.leverage ? Number(p.leverage.value) : null, liqPx: p.liquidationPx == null ? null : Number(p.liquidationPx), upnl: Number(p.unrealizedPnl), margin: Number(p.marginUsed) }))
      .filter((p) => p.szi !== 0);
    return { user, accountValue: Number(ms.accountValue), withdrawable: Number(r && r.withdrawable), positions, at: this.now() };
  }
  async openOrders(net) { const r = await this.info(net, { type: 'frontendOpenOrders', user: this.getAccount() }); return Array.isArray(r) ? r : []; }
  async orderStatus(net, cloid) { return this.info(net, { type: 'orderStatus', user: this.getAccount(), oid: cloid }); }

  /**
   * Signs and posts one action. Never retries the POST. On an unknown outcome throws HLError with
   * definite=false; the caller resolves it by cloid (resolveUnknown), never by sending again.
   */
  async exchange(net, action) {
    const key = this.getKey(net);
    if (!key) throw new HLError(`no API wallet key for Hyperliquid ${net}`);
    const nonce = this.nonce(), expiresAfter = nonce + EXPIRE_MS;
    const signature = H.signL1Action(key, action, null, nonce, expiresAfter, net === 'mainnet');
    if (H.recoverL1Signer(action, signature, null, nonce, expiresAfter, net === 'mainnet') !== H.addressOf(key)) throw new HLError('signature self-check failed; nothing was sent');
    let r;
    try { r = await this.request({ url: `${this.url(net)}/exchange`, method: 'POST', body: { action, nonce, signature, vaultAddress: null, expiresAfter }, timeoutMs: 15000, retries: 0 }); }
    catch (e) {
      const st = e.status;
      // A 4xx is a definite refusal (nothing executed). Anything else might have executed.
      const err = new HLError(`Hyperliquid ${net}: ${e.message}`, { definite: st >= 400 && st < 500, status: st });
      err.expiresAfter = expiresAfter;
      throw err;
    }
    const d = r && 'data' in r ? r.data : r;
    if (!d || d.status !== 'ok') throw new HLError(`Hyperliquid refused: ${typeof (d && d.response) === 'string' ? d.response : JSON.stringify(d).slice(0, 200)}`);
    return { data: d.response, expiresAfter };
  }

  async setLeverage(net, coin, lev) {
    const c = await this.coin(net, coin);
    const L = Math.max(1, Math.min(Math.floor(lev), c.maxLeverage || 1));
    await this.exchange(net, { type: 'updateLeverage', asset: c.asset, isCross: false, leverage: L });
    return L;
  }

  /**
   * Entry + stop-loss + take-profit in one action.
   * { coin, side: 'long'|'short', sz, refPx, slippagePct, stopPx, tpPx, cloid }
   * Returns { status: 'filled'|'resting'|'rejected', entry: {...}, legs: [...], cloid }.
   */
  async placeBracket(net, o) {
    const c = await this.coin(net, o.coin);
    const isBuy = o.side === 'long';
    const sz = H.roundSz(o.sz, c.szDecimals);
    if (!(sz > 0)) throw new HLError('size rounds to zero');
    if (sz * o.refPx < MIN_NOTIONAL) throw new HLError(`order value $${(sz * o.refPx).toFixed(2)} is below Hyperliquid's $${MIN_NOTIONAL} minimum`);
    const slip = (o.slippagePct || 0.5) / 100;
    const px = (x) => H.roundPx(x, c.szDecimals);
    const limitPx = px(o.refPx * (isBuy ? 1 + slip : 1 - slip));
    const stop = px(o.stopPx), tp = px(o.tpPx);
    if (isBuy ? !(stop < o.refPx && tp > o.refPx) : !(stop > o.refPx && tp < o.refPx)) throw new HLError('stop and take-profit are on the wrong side of the price');
    // Market triggers: the limit price bounds the fill; 10% beyond the trigger so a fast market still exits.
    const exitLimit = (trig) => px(isBuy ? trig * 0.9 : trig * 1.1);
    const wires = [
      H.orderWire({ asset: c.asset, isBuy, limitPx, sz, reduceOnly: false, orderType: { limit: { tif: 'Ioc' } }, cloid: o.cloid }),
      H.orderWire({ asset: c.asset, isBuy: !isBuy, limitPx: exitLimit(stop), sz, reduceOnly: true, orderType: { trigger: { triggerPx: stop, isMarket: true, tpsl: 'sl' } } }),
      H.orderWire({ asset: c.asset, isBuy: !isBuy, limitPx: exitLimit(tp), sz, reduceOnly: true, orderType: { trigger: { triggerPx: tp, isMarket: true, tpsl: 'tp' } } }),
    ];
    const { data } = await this.exchange(net, H.orderAction(wires, 'normalTpsl'));
    const st = (data && data.data && Array.isArray(data.data.statuses)) ? data.data.statuses : [];
    const e = st[0] || {};
    const entry = e.filled ? { filled: true, sz: Number(e.filled.totalSz), avgPx: Number(e.filled.avgPx), oid: e.filled.oid } : e.resting ? { resting: true, oid: e.resting.oid } : { error: e.error || 'no status' };
    return { status: e.filled ? 'filled' : e.resting ? 'resting' : 'rejected', entry, legs: st.slice(1), cloid: o.cloid, sz, limitPx, stop, tp };
  }

  /** After an unknown outcome: poll by cloid until the order is known or the action has expired. */
  async resolveUnknown(net, cloid, expiresAfter, { waitMs = 2000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
    for (;;) {
      let s = null;
      try { s = await this.orderStatus(net, cloid); } catch { s = null; }
      if (s && s.status === 'order' && s.order) return { known: true, order: s.order };
      if (this.now() > expiresAfter + 5000) return { known: true, order: null };   // expired unexecuted: safe to treat as not placed
      await sleep(waitMs);
    }
  }

  /** Reduce-only market close of the whole position, then cancel that coin's remaining triggers. */
  async closePosition(net, coin, { slippagePct = 1 } = {}) {
    const a = await this.account(net);
    const p = a.positions.find((x) => x.coin === coin);
    if (!p) return { ok: true, note: 'no position' };
    const c = await this.coin(net, coin);
    const mid = await this.mid(net, coin);
    const isBuy = p.szi < 0;
    const limitPx = H.roundPx(mid * (isBuy ? 1 + slippagePct / 100 : 1 - slippagePct / 100), c.szDecimals);
    const { data } = await this.exchange(net, H.orderAction([H.orderWire({ asset: c.asset, isBuy, limitPx, sz: Math.abs(p.szi), reduceOnly: true, orderType: { limit: { tif: 'Ioc' } } })]));
    await this.cancelCoin(net, coin).catch(() => {});
    return { ok: true, response: data };
  }
  async cancelCoin(net, coin) {
    const c = await this.coin(net, coin);
    const os = (await this.openOrders(net)).filter((o) => o.coin === coin);
    if (!os.length) return 0;
    await this.exchange(net, { type: 'cancel', cancels: os.map((o) => ({ a: c.asset, o: o.oid })) });
    return os.length;
  }
  async mid(net, coin) { const r = await this.info(net, { type: 'allMids' }); const p = Number(r && r[coin]); if (!(p > 0)) throw new HLError(`no ${coin} price on ${net}`, { definite: false }); return p; }

  /**
   * Testnet validation, end to end, without taking a position: read markets and the account, set
   * leverage, place a resting post-only BTC buy far below the market (cannot fill), confirm it by cloid,
   * cancel it, confirm it is gone. Every step is reported.
   */
  async validate() {
    const net = 'testnet', steps = [];
    const step = async (name, fn) => { try { const d = await fn(); steps.push({ name, ok: true, detail: d }); return d; } catch (e) { steps.push({ name, ok: false, detail: e.message }); throw e; } };
    try {
      if (!this.configured(net)) throw new HLError('add your Hyperliquid account address and a TESTNET API wallet key first');
      await step('read markets', async () => `${Object.keys((await this.loadMeta(net)).byCoin).length} perps`);
      const acct = await step('read your testnet account', async () => { const a = await this.account(net); if (!(a.accountValue > 0)) throw new Error(`testnet account value is ${a.accountValue}: claim test USDC from the testnet faucet first`); return a; });
      await step('set BTC leverage (isolated)', async () => `${await this.setLeverage(net, 'BTC', 1)}x isolated`);
      const c = await this.coin(net, 'BTC');
      const mid = await this.mid(net, 'BTC');
      const px = H.roundPx(mid * 0.5, c.szDecimals);
      const sz = H.roundSz(Math.max(MIN_NOTIONAL * 1.2 / px, 10 ** -c.szDecimals), c.szDecimals);
      const cloid = H.cloidFrom(`validate-${this.now()}`);
      await step('place a resting order far below the market', async () => {
        const { data } = await this.exchange(net, H.orderAction([H.orderWire({ asset: c.asset, isBuy: true, limitPx: px, sz, reduceOnly: false, orderType: { limit: { tif: 'Alo' } }, cloid })]));
        const s = data.data.statuses[0];
        if (!s || !s.resting) throw new Error(`expected a resting order, got ${JSON.stringify(s).slice(0, 160)}`);
        return `resting buy ${sz} BTC at ${px} (oid ${s.resting.oid})`;
      });
      await step('find it by client order id', async () => { const s = await this.orderStatus(net, cloid); if (!s || s.status !== 'order') throw new Error('not found by cloid'); return s.order.status; });
      await step('cancel it', async () => { await this.exchange(net, { type: 'cancelByCloid', cancels: [{ asset: c.asset, cloid }] }); return 'cancelled'; });
      await step('confirm it is gone', async () => { const open = (await this.openOrders(net)).filter((o) => o.cloid === cloid); if (open.length) throw new Error('still open'); return 'no open order left'; });
      return { ok: true, network: net, agent: this.agentAddress(net), account: acct.user, at: this.now(), steps };
    } catch (e) {
      return { ok: false, network: net, error: e.message, at: this.now(), steps };
    }
  }
}

module.exports = { HyperliquidLive, HLError, URL, MIN_NOTIONAL };

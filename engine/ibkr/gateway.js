'use strict';
// Interactive Brokers through the Client Portal Gateway (IBKR Web API, the route IBKR gives individual
// accounts): a small Java program the user runs on THIS machine and logs into in a browser. AXIOM only
// talks to it on the loopback address; it holds no IBKR password or key.
//
// Endpoints used (IBKR Web API v1, checked 2026-12-15): /iserver/auth/status, /iserver/auth/ssodh/init,
// /tickle, /iserver/accounts, /portfolio/accounts, /portfolio/{acct}/summary, /portfolio/{acct}/positions/0,
// /trsrv/futures, /iserver/marketdata/snapshot, /iserver/account/{acct}/orders (+ /iserver/reply/{id}),
// /iserver/account/orders, /iserver/account/{acct}/order/{id} (DELETE), /iserver/account/{acct}/orders/whatif.
//
// Safety rules (CLAUDE.md):
// - An order request is sent ONCE. A timeout, network error or 5xx is an UNKNOWN outcome (definite:false):
//   the caller resolves it by the client order id (cOID), never by sending again. IBKR also refuses a
//   duplicate cOID.
// - The gateway uses a self-signed certificate; certificate checks are relaxed ONLY because the host is
//   fixed to 127.0.0.1 (nothing leaves the machine).
const https = require('https');

const HOST = '127.0.0.1';
const DEFAULT_PORT = 5000;

class IbkrError extends Error {
  constructor(message, { status = null, definite = true, body = null } = {}) {
    super(message);
    Object.assign(this, { name: 'IbkrError', status, definite, body });
  }
}

/** One HTTPS request to the local gateway. Resolves { status, data }; rejects on network errors. */
function loopbackRequest({ port, method, path, body, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = https.request({
      host: HOST, port, method, path: `/v1/api${path}`, timeout: timeoutMs,
      rejectUnauthorized: false,   // self-signed gateway certificate; host is loopback only (see header)
      headers: { 'User-Agent': 'AXIOM', Accept: 'application/json', ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}) },
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; if (raw.length > 4e6) req.destroy(new Error('reply too large')); });
      res.on('end', () => { let data = null; try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; } resolve({ status: res.statusCode, data }); });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error(`no reply within ${timeoutMs} ms`), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const num = (v) => { const n = Number(String(v ?? '').replace(/[^0-9.\-]/g, '')); return Number.isFinite(n) && String(v ?? '').trim() !== '' ? n : null; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class IbkrGateway {
  /** getPort() -> port; request(opts) -> { status, data } (tests inject); now(); sleep(ms). */
  constructor({ getPort = () => DEFAULT_PORT, request = loopbackRequest, now = Date.now, wait = sleep, log = () => {} } = {}) {
    Object.assign(this, { getPort, request, now, wait, log });
    this.portfolioPrimed = false;
  }

  async call(method, path, body = null, { timeoutMs = 15000, order = false } = {}) {
    let res;
    try { res = await this.request({ port: this.getPort(), method, path, body, timeoutMs }); }
    catch (e) {
      const down = e && (e.code === 'ECONNREFUSED' || e.code === 'ECONNRESET' || e.code === 'EHOSTUNREACH');
      // Connection refused before anything was sent is definite even for an order; a timeout is not.
      throw new IbkrError(down && e.code === 'ECONNREFUSED' ? `the IBKR Client Portal Gateway is not running on port ${this.getPort()}` : `IBKR gateway: ${e.message}`, { definite: !order || e.code === 'ECONNREFUSED' });
    }
    const { status, data } = res;
    if (status === 401) throw new IbkrError('the IBKR gateway is not logged in: open https://localhost:' + this.getPort() + ' in your browser and log in', { status });
    if (status >= 500) throw new IbkrError(`IBKR gateway error HTTP ${status}`, { status, definite: !order, body: data });
    if (status >= 400) throw new IbkrError(`IBKR refused (HTTP ${status}): ${String((data && (data.error || data.message)) || '').slice(0, 200)}`, { status, body: data });
    return data;
  }

  /* ------------------------------------------------------------------ session */
  async authStatus() {
    const d = await this.call('POST', '/iserver/auth/status', {});
    return { authenticated: !!(d && d.authenticated), connected: !!(d && d.connected), competing: !!(d && d.competing), message: d && d.message || '' };
  }
  tickle() { return this.call('POST', '/tickle', {}); }
  /** Authenticated brokerage session, initialising it once if the gateway is logged in but idle. */
  async ensureSession() {
    let s = await this.authStatus();
    if (!s.authenticated && s.connected) {
      await this.call('POST', '/iserver/auth/ssodh/init', { publish: true, compete: true }).catch(() => {});
      await this.wait(1500);
      s = await this.authStatus();
    }
    if (!s.authenticated) throw new IbkrError(`the IBKR gateway is not logged in${s.competing ? ' (another IBKR session is competing: close TWS or the mobile app session)' : ''}: open https://localhost:${this.getPort()} and log in`);
    return s;
  }

  /* ------------------------------------------------------------------ account */
  async account() {
    await this.ensureSession();
    const a = await this.call('GET', '/iserver/accounts');
    const id = (a && (a.selectedAccount || (Array.isArray(a.accounts) && a.accounts[0]))) || null;
    if (!id || !/^[A-Z0-9]{4,20}$/i.test(id)) throw new IbkrError('IBKR returned no trading account');
    if (!this.portfolioPrimed) { await this.call('GET', '/portfolio/accounts'); this.portfolioPrimed = true; }
    const sum = await this.call('GET', `/portfolio/${id}/summary`);
    const netLiq = num(sum && sum.netliquidation && sum.netliquidation.amount);
    const pos = await this.call('GET', `/portfolio/${id}/positions/0`);
    const positions = (Array.isArray(pos) ? pos : []).filter((p) => p && num(p.position)).map((p) => ({ conid: Number(p.conid), qty: num(p.position), mktPrice: num(p.mktPrice), avgCost: num(p.avgCost), desc: String(p.contractDesc || p.ticker || '').slice(0, 60), assetClass: p.assetClass || null }));
    return { id, paper: /^DU/i.test(id), netLiq, currency: (sum && sum.netliquidation && sum.netliquidation.currency) || 'USD', positions, asOf: this.now() };
  }

  /* ------------------------------------------------------------------ contracts and prices */
  async futures(symbol = 'MNQ') {
    const d = await this.call('GET', `/trsrv/futures?symbols=${encodeURIComponent(symbol)}`);
    const list = d && Array.isArray(d[symbol]) ? d[symbol] : [];
    return list.filter((c) => c && c.conid).map((c) => ({ conid: Number(c.conid), symbol: c.symbol || symbol, expirationDate: String(c.expirationDate || ''), ltd: String(c.ltd || '') }));
  }
  /** Last price (field 31; bid 84 / ask 86 midpoint as fallback). The first snapshot request only subscribes. */
  async price(conid, tries = 4) {
    for (let i = 0; i < tries; i++) {
      const d = await this.call('GET', `/iserver/marketdata/snapshot?conids=${Number(conid)}&fields=31,84,86`);
      const row = Array.isArray(d) ? d.find((x) => Number(x.conid) === Number(conid)) || d[0] : null;
      const last = row && num(row['31']), bid = row && num(row['84']), ask = row && num(row['86']);
      if (last > 0) return last;
      if (bid > 0 && ask > 0) return (bid + ask) / 2;
      await this.wait(1000);
    }
    throw new IbkrError('IBKR sent no price for the contract (is a CME market-data subscription active?)');
  }

  /* ------------------------------------------------------------------ orders */
  /**
   * Places ONE order. Answers IBKR's confirmation questions ("are you sure", price warnings) with yes, at
   * most 4 rounds, and returns the messages so they are recorded. Throws IbkrError; definite:false means
   * the outcome is unknown: resolve with findByCoid(), never send again.
   */
  async placeOrder(acct, { conid, side, qty, type = 'MKT', price = null, tif = 'DAY', cOID }) {
    if (!/^[A-Za-z0-9-]{6,40}$/.test(String(cOID || ''))) throw new IbkrError('an order needs a client order id');
    if (!(Number.isInteger(qty) && qty > 0)) throw new IbkrError('quantity must be a whole number of contracts');
    const o = { acctId: acct, conid: Number(conid), orderType: type, side, quantity: qty, tif, cOID };
    if (type === 'LMT') o.price = price;
    let r = await this.call('POST', `/iserver/account/${acct}/orders`, { orders: [o] }, { order: true, timeoutMs: 20000 });
    const messages = [];
    for (let round = 0; round < 4; round++) {
      const first = Array.isArray(r) ? r[0] : r;
      if (first && first.error) throw new IbkrError(`IBKR rejected the order: ${String(first.error).slice(0, 200)}`, { body: first });
      if (first && (first.order_id || first.orderId)) return { orderId: String(first.order_id || first.orderId), status: first.order_status || first.status || 'Submitted', messages };
      if (first && first.id && first.message) {
        messages.push(...[].concat(first.message).map((m) => String(m).slice(0, 300)));
        r = await this.call('POST', `/iserver/reply/${encodeURIComponent(first.id)}`, { confirmed: true }, { order: true, timeoutMs: 20000 });
        continue;
      }
      throw new IbkrError(`unexpected IBKR order reply: ${JSON.stringify(r).slice(0, 200)}`, { definite: false });
    }
    throw new IbkrError('IBKR kept asking for confirmation; the order state is unknown', { definite: false });
  }
  async orders() {
    const d = await this.call('GET', '/iserver/account/orders');
    const list = d && Array.isArray(d.orders) ? d.orders : [];
    return list.map((o) => ({ orderId: String(o.orderId), cOID: o.order_ref || o.cOID || null, status: String(o.status || ''), conid: Number(o.conid), side: String(o.side || '').toUpperCase(), filled: num(o.filledQuantity) || 0, remaining: num(o.remainingQuantity), avgPx: num(o.avgPrice), qty: num(o.totalSize) }));
  }
  async findByCoid(cOID) { return (await this.orders()).find((o) => o.cOID === cOID) || null; }
  /** Polls the order list for a client order id (after an unknown outcome). null if it never appears. */
  async resolveUnknown(cOID, { waitMs = 20000, everyMs = 2000 } = {}) {
    const until = this.now() + waitMs;
    for (;;) {
      const o = await this.findByCoid(cOID).catch(() => null);
      if (o) return o;
      if (this.now() >= until) return null;
      await this.wait(everyMs);
    }
  }
  cancel(acct, orderId) { return this.call('DELETE', `/iserver/account/${acct}/order/${encodeURIComponent(orderId)}`, null, { order: true }); }
  /** Initial margin the order would add (USD), or null if IBKR does not say. */
  async marginFor(acct, { conid, side, qty }) {
    const d = await this.call('POST', `/iserver/account/${acct}/orders/whatif`, { orders: [{ acctId: acct, conid: Number(conid), orderType: 'MKT', side, quantity: qty, tif: 'DAY' }] });
    return num(d && d.initial && (d.initial.change ?? d.initial.after));
  }

  /**
   * End-to-end check on an IBKR PAPER account (ids start "DU"): session, account, contract, price, then a
   * resting limit BUY 1 MNQ 15% under the market, found by its client order id, cancelled, and confirmed
   * gone. Refuses a real-money account.
   */
  async validate({ symbol = 'MNQ', pick }) {
    const steps = [];
    const step = async (name, fn) => { try { const v = await fn(); steps.push({ name, ok: true, detail: v && v.detail || '' }); return v; } catch (e) { steps.push({ name, ok: false, detail: e.message }); throw e; } };
    let acct = null, order = null;
    try {
      await step('gateway session', async () => ({ detail: (await this.ensureSession()).authenticated ? 'logged in' : '' }));
      const a = await step('paper account', async () => { const x = await this.account(); if (!x.paper) throw new IbkrError(`account ${x.id} is a real-money account: log the gateway into your IBKR PAPER account (id starts with DU) to validate`); return { ...x, detail: `${x.id} · net liquidation ${x.netLiq}` }; });
      acct = a.id;
      const c = await step('contract', async () => { const x = pick(await this.futures(symbol)); if (!x) throw new IbkrError(`no tradeable ${symbol} contract found`); return { ...x, detail: `${symbol} ${x.expirationDate} conid ${x.conid}` }; });
      const px = await step('price', async () => { const p = await this.price(c.conid); return { p, detail: String(p) }; });
      const limit = Math.round((px.p * 0.85) / 0.25) * 0.25;
      const cOID = `axval-${this.now().toString(36)}`;
      await step('place resting order', async () => {
        try { order = await this.placeOrder(acct, { conid: c.conid, side: 'BUY', qty: 1, type: 'LMT', price: limit, cOID }); }
        catch (e) { if (e.definite !== false) throw e; const f = await this.resolveUnknown(cOID); if (!f) throw new IbkrError('order outcome unknown and not found by its client order id'); order = { orderId: f.orderId, status: f.status }; }
        return { detail: `limit BUY 1 @ ${limit} · order ${order.orderId}` };
      });
      await step('find by client order id', async () => { const f = await this.resolveUnknown(cOID, { waitMs: 15000 }); if (!f) throw new IbkrError('the order did not appear in the order list'); return { detail: `${f.status}` }; });
      await step('cancel', async () => { await this.cancel(acct, order.orderId); return { detail: 'cancel sent' }; });
      await step('confirm cancelled', async () => {
        for (let i = 0; i < 8; i++) { const f = await this.findByCoid(cOID).catch(() => null); if (!f || /cancel/i.test(f.status)) return { detail: f ? f.status : 'gone from the list' }; await this.wait(1500); }
        throw new IbkrError('the order is still working after the cancel: cancel it in IBKR');
      });
      return { ok: true, at: this.now(), account: acct, steps };
    } catch (e) {
      if (order && acct) await this.cancel(acct, order.orderId).catch(() => {});
      return { ok: false, at: this.now(), account: acct, steps, error: e.message };
    }
  }
}

module.exports = { IbkrGateway, IbkrError, loopbackRequest, HOST, DEFAULT_PORT };

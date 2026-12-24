'use strict';
// Live wallet stream for the copy desk: one WebSocket to your Solana RPC with one logsSubscribe per
// watched wallet ("mentions" takes a single address per subscription). Each notification carries the
// signature of a transaction that touched the wallet, usually within a second of it landing; the desk
// then fetches and parses it. Polling still runs as a backstop, so a dropped socket only slows copying.
//
// The URL comes from your RPC URL (https -> wss), read on every connect so a key change applies.
// It holds your API key: it is never logged or sent to the renderer.

const PING_MS = 50e3;              // Helius closes a WebSocket after 10 idle minutes; keep it busy
const BACKOFF = [1e3, 2e3, 5e3, 10e3, 30e3];
const CONNECT_TIMEOUT_MS = 10e3;   // a socket that never opens is closed and retried

function wsUrlFrom(rpcUrl) {
  const u = String(rpcUrl || '').trim();
  if (/^https:\/\//i.test(u)) return 'wss://' + u.slice(8);
  if (/^http:\/\//i.test(u)) return 'ws://' + u.slice(7);
  return /^wss?:\/\//i.test(u) ? u : null;
}

class WalletStream {
  constructor({ url, onSig, log = () => {}, WS = globalThis.WebSocket, now = Date.now }) {
    Object.assign(this, { url, onSig, log, WS, now });
    this.want = new Set();          // addresses we should be subscribed to
    this.byReq = new Map();         // request id -> address
    this.bySub = new Map();         // subscription id -> address
    this.subOf = new Map();         // address -> subscription id
    this.ws = null; this.id = 0; this.tries = 0; this.timer = null; this.ping = null; this.closed = true;
    this.connected = false; this.connecting = false; this.lastMsg = 0; this.lastErr = null; this.events = 0; this.ctimer = null;
  }

  start() { this.closed = false; this.connect(); }
  stop() {
    this.closed = true; clearTimeout(this.timer); clearTimeout(this.ctimer); clearInterval(this.ping); this.connecting = false;
    try { if (this.ws) this.ws.close(); } catch { /* already closed */ }
    this.ws = null; this.connected = false;
  }

  /** Watch exactly these addresses (subscribes new ones, unsubscribes removed ones). */
  set(addresses) {
    const next = new Set(addresses);
    for (const a of [...this.want]) if (!next.has(a)) { this.want.delete(a); this.unsub(a); }
    for (const a of next) if (!this.want.has(a)) { this.want.add(a); this.sub(a); }
    if (this.want.size && !this.ws && !this.closed) this.connect();
  }

  send(obj) { if (this.ws && this.connected) { try { this.ws.send(JSON.stringify(obj)); return true; } catch { /* reconnect handles it */ } } return false; }
  sub(a) { const id = ++this.id; if (this.send({ jsonrpc: '2.0', id, method: 'logsSubscribe', params: [{ mentions: [a] }, { commitment: 'confirmed' }] })) this.byReq.set(id, a); }
  unsub(a) {
    const s = this.subOf.get(a);
    if (s != null) { this.send({ jsonrpc: '2.0', id: ++this.id, method: 'logsUnsubscribe', params: [s] }); this.bySub.delete(s); this.subOf.delete(a); }
  }

  connect() {
    if (this.closed || this.ws || !this.want.size) return;
    if (typeof this.WS !== 'function') { this.lastErr = 'WebSocket not available: polling only'; return; }
    const url = wsUrlFrom(this.url());
    if (!url) { this.lastErr = 'no Solana RPC URL: polling only'; this.retry(); return; }
    let ws;
    try { ws = new this.WS(url); } catch (e) { this.lastErr = `connect: ${String(e.message).slice(0, 80)}`; this.retry(); return; }
    this.ws = ws; this.connecting = true;
    clearTimeout(this.ctimer);
    this.ctimer = setTimeout(() => { if (this.ws === ws && !this.connected) { this.lastErr = 'could not connect within 10 s (does your RPC support WebSocket?)'; try { ws.close(); } catch { /* closing */ } if (this.ws === ws) { this.ws = null; this.connecting = false; this.retry(); } } }, CONNECT_TIMEOUT_MS);
    ws.onopen = () => {
      clearTimeout(this.ctimer); this.connecting = false;
      this.connected = true; this.tries = 0; this.lastErr = null; this.lastMsg = this.now();
      this.byReq.clear(); this.bySub.clear(); this.subOf.clear();
      for (const a of this.want) this.sub(a);
      clearInterval(this.ping);
      this.ping = setInterval(() => this.send({ jsonrpc: '2.0', id: ++this.id, method: 'getHealth' }), PING_MS);
    };
    ws.onmessage = (ev) => this.onMessage(typeof ev.data === 'string' ? ev.data : String(ev.data));
    ws.onerror = (e) => { this.lastErr = `stream error${e && e.message ? ': ' + String(e.message).replace(/api-key=[^&\s]+/gi, 'api-key=…').slice(0, 80) : ''}`; };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      clearTimeout(this.ctimer); clearInterval(this.ping); this.ws = null; this.connected = false; this.connecting = false;
      if (ev && ev.code && ev.code !== 1000 && !this.closed) this.lastErr = `disconnected (code ${ev.code}${ev.reason ? ': ' + String(ev.reason).slice(0, 60) : ''}); retrying`;
      this.byReq.clear(); this.bySub.clear(); this.subOf.clear();
      if (!this.closed) this.retry();
    };
  }

  retry() {
    clearTimeout(this.timer);
    const ms = BACKOFF[Math.min(this.tries++, BACKOFF.length - 1)];
    this.timer = setTimeout(() => this.connect(), ms);
  }

  onMessage(text) {
    this.lastMsg = this.now();
    let m; try { m = JSON.parse(text); } catch { return; }
    if (m.id != null && this.byReq.has(m.id)) {
      const a = this.byReq.get(m.id); this.byReq.delete(m.id);
      if (m.error) { this.lastErr = `subscribe ${a.slice(0, 4)}: ${String(m.error.message || '').slice(0, 60)}`; return; }
      if (this.want.has(a)) { this.bySub.set(m.result, a); this.subOf.set(a, m.result); }
      return;
    }
    if (m.method !== 'logsNotification' || !m.params) return;
    const a = this.bySub.get(m.params.subscription);
    const v = m.params.result && m.params.result.value;
    if (!a || !v || v.err || typeof v.signature !== 'string') return;
    this.events++;
    try { this.onSig(a, v.signature); } catch { /* the desk logs its own errors */ }
  }

  status() { return { state: this.connected ? 'connected' : this.connecting ? 'connecting' : (this.want.size ? 'offline' : 'idle'), connected: this.connected, subscribed: this.subOf.size, watching: this.want.size, lastMsg: this.lastMsg, lastErr: this.lastErr, events: this.events }; }
}

module.exports = { WalletStream, wsUrlFrom };

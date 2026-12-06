// Reconnecting WebSocket used by every market-data venue.
// - Exponential backoff with jitter; the attempt counter resets only after a connection
//   stayed up for `stableMs`, so a server that accepts and immediately drops is not hammered.
// - `subscribe(send)` runs on every (re)connect so subscriptions are replayed.
// - Keepalive: an application ping (`ping()` result, e.g. Hyperliquid {method:'ping'}) or a
//   protocol ping frame when no `ping` is given.
// - State: connecting -> live (first data message) -> stale (no data for staleMs) -> down (closed,
//   waiting to reconnect) / stopped. A connection with no frames at all for `deadMs` is terminated.
// - Listener exceptions never escape: they are counted, recorded as lastError and logged.
const EventEmitter = require('events');

let DefaultWebSocket = null;
function wsImpl() { if (!DefaultWebSocket) DefaultWebSocket = require('ws'); return DefaultWebSocket; }

const OPEN = 1;

class Socket extends EventEmitter {
  constructor({
    id, name, url, subscribe = () => {}, parse = (raw) => JSON.parse(raw), isData = () => true,
    pingMs = 20000, ping = null, staleMs = 30000, deadMs = null, maxBackoffMs = 30000, minBackoffMs = 500,
    connectTimeoutMs = 10000, stableMs = 10000, tickMs = 1000, WebSocket = null, log = null, extra = null, now = Date.now,
  }) {
    super();
    if (!id || !url) throw new Error('Socket needs id and url');
    Object.assign(this, { id, name: name || id, url, pingMs, staleMs, maxBackoffMs, minBackoffMs, connectTimeoutMs, stableMs, tickMs });
    this.deadMs = deadMs ?? staleMs * 2;
    this._subscribe = subscribe; this._parse = parse; this._isData = isData; this._ping = ping;
    this._WS = WebSocket; this._log = log; this._extra = extra; this._now = now;
    this.state = 'stopped'; this.since = now();
    this.lastMsgAt = null;      // any inbound frame (data or control)
    this.lastDataAt = null;     // inbound data message (isData true)
    this.msgs = 0; this.reconnects = 0; this.lastError = null; this.handlerErrors = 0; this.parseErrors = 0;
    this.sent = 0; this.connectedAt = null; this.opens = 0;
    this._ws = null; this._attempt = 0; this._retryTimer = null; this._tick = null; this._lastPingAt = 0;
    this._connectTimer = null; this._running = false;
    this._lag = [];             // ring of recent lag samples (ms)
    this._rate = new Map();     // second -> message count
  }

  start() {
    if (this._running) return;
    this._running = true;
    this._tick = setInterval(() => this._onTick(), this.tickMs);
    if (this._tick.unref) this._tick.unref();
    this._connect();
  }

  stop() {
    this._running = false;
    clearInterval(this._tick); this._tick = null;
    clearTimeout(this._retryTimer); this._retryTimer = null;
    clearTimeout(this._connectTimer); this._connectTimer = null;
    const ws = this._ws; this._ws = null;
    if (ws) { try { ws.removeAllListeners(); ws.on('error', () => {}); ws.terminate(); } catch { /* already closed */ } }
    this._setState('stopped');
  }

  isOpen() { return !!this._ws && this._ws.readyState === OPEN; }

  // Sends an object (JSON-encoded) or a string. Returns false when not connected (the subscribe
  // callback replays desired state on the next open, so callers need not queue).
  send(obj) {
    if (!this.isOpen()) return false;
    try { this._ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); this.sent++; return true; }
    catch (e) { this._fault('send', e); return false; }
  }

  // Venues report exchange-time lag samples (receive time on the corrected clock minus event time).
  noteLag(ms) {
    if (!Number.isFinite(ms)) return;
    this._lag.push(ms);
    if (this._lag.length > 300) this._lag.splice(0, this._lag.length - 300);
  }

  // Forces a reconnect (used e.g. after a sequence/checksum problem that needs a clean snapshot).
  reconnect(reason = 'requested') {
    if (!this._running) return;
    this.lastError = `reconnect: ${reason}`;
    this._drop();
  }

  status() {
    const now = this._now();
    const lag = this._lag.slice().sort((a, b) => a - b);
    const p = (q) => (lag.length ? lag[Math.min(lag.length - 1, Math.floor(q * lag.length))] : null);
    let extra = {};
    if (this._extra) { try { extra = this._extra() || {}; } catch (e) { extra = { extraError: e.message }; } }
    return {
      id: this.id, name: this.name, kind: 'ws', state: this.state, since: this.since,
      lastMsgAt: this.lastMsgAt, lastDataAt: this.lastDataAt, msgs: this.msgs, rate: this._rateNow(now),
      reconnects: this.reconnects, lastError: this.lastError, lagMs: p(0.5), lagP90Ms: p(0.9),
      connectedAt: this.connectedAt, handlerErrors: this.handlerErrors, parseErrors: this.parseErrors, url: this.url,
      nextRetryAt: this.state === 'down' ? this.nextRetryAt ?? null : null,
      ...extra,
    };
  }

  // ---------------------------------------------------------------- internals
  _connect() {
    if (!this._running) return;
    this._setState('connecting');
    let ws;
    try {
      const WS = this._WS || wsImpl();
      ws = new WS(this.url, { handshakeTimeout: this.connectTimeoutMs, perMessageDeflate: false });
    } catch (e) {
      this._fault('connect', e);
      this._scheduleReconnect();
      return;
    }
    this._ws = ws;
    this._connectTimer = setTimeout(() => {
      if (this._ws === ws && ws.readyState !== OPEN) { this.lastError = `connect timeout after ${this.connectTimeoutMs} ms`; this._drop(); }
    }, this.connectTimeoutMs);
    ws.on('open', () => {
      if (this._ws !== ws) return;
      clearTimeout(this._connectTimer);
      this.connectedAt = this._now(); this.opens++;
      this._lastPingAt = this._now();
      this._safeEmit('open', { url: this.url, opens: this.opens });
      try { this._subscribe((m) => this.send(m)); } catch (e) { this._fault('subscribe', e); }
    });
    ws.on('message', (data) => this._onMessage(ws, data));
    ws.on('pong', () => { if (this._ws === ws) this.lastMsgAt = this._now(); });
    ws.on('ping', () => { if (this._ws === ws) this.lastMsgAt = this._now(); });
    ws.on('error', (e) => { if (this._ws === ws) this.lastError = `${e.code || 'error'}: ${e.message}`; });
    ws.on('close', (code, reason) => {
      if (this._ws !== ws) return;
      clearTimeout(this._connectTimer);
      const up = this.connectedAt ? this._now() - this.connectedAt : 0;
      this._ws = null;
      if (code !== 1000 && !this.lastError) this.lastError = `closed ${code}${reason && reason.length ? ' ' + reason : ''}`;
      this._safeEmit('close', { code, reason: reason ? String(reason) : '', upMs: up });
      if (up >= this.stableMs) this._attempt = 0;
      this.connectedAt = null;
      this._scheduleReconnect();
    });
  }

  _onMessage(ws, data) {
    if (this._ws !== ws) return;
    const now = this._now();
    this.lastMsgAt = now;
    let msg;
    try { msg = this._parse(typeof data === 'string' ? data : data.toString()); }
    catch (e) { this.parseErrors++; this.lastError = `parse: ${e.message}`; return; }
    if (msg === undefined) return;
    let isData = true;
    try { isData = this._isData(msg); } catch { isData = true; }
    if (isData) {
      this.msgs++;
      const sec = Math.floor(now / 1000);
      this._rate.set(sec, (this._rate.get(sec) || 0) + 1);
      this.lastDataAt = now;
      if (this.state !== 'live') this._setState('live');
    }
    this._safeEmit('message', msg);
  }

  _onTick() {
    if (!this._running) return;
    const now = this._now();
    // prune rate buckets
    const cut = Math.floor(now / 1000) - 12;
    for (const k of this._rate.keys()) if (k < cut) this._rate.delete(k);
    if (!this.isOpen()) return;
    if (this.pingMs && now - this._lastPingAt >= this.pingMs) {
      this._lastPingAt = now;
      if (this._ping) this.send(this._ping());
      else { try { this._ws.ping(); } catch (e) { this._fault('ping', e); } }
    }
    const lastData = this.lastDataAt && this.connectedAt && this.lastDataAt >= this.connectedAt ? this.lastDataAt : this.connectedAt;
    if (this.state === 'live' && now - lastData > this.staleMs) {
      this.lastError = `no data for ${Math.round((now - lastData) / 1000)} s`;
      this._setState('stale');
    }
    // No frames at all (not even pong) for deadMs, or data silent for 3x staleMs: reconnect.
    const lastAny = Math.max(this.lastMsgAt || 0, this.connectedAt || 0);
    if (now - lastAny > this.deadMs) { this.lastError = `no frames for ${Math.round((now - lastAny) / 1000)} s`; this._drop(); }
    else if (now - lastData > this.staleMs * 3) { this.lastError = `no data for ${Math.round((now - lastData) / 1000)} s`; this._drop(); }
  }

  _drop() {
    const ws = this._ws;
    if (!ws) return;
    // terminate() emits 'close' asynchronously which schedules the reconnect.
    try { ws.terminate(); } catch { this._ws = null; this._scheduleReconnect(); }
  }

  _scheduleReconnect() {
    if (!this._running) return;
    clearTimeout(this._retryTimer);
    const base = Math.min(this.maxBackoffMs, this.minBackoffMs * 2 ** this._attempt);
    const delay = Math.round(base * (0.5 + Math.random() * 0.5)); // "equal jitter"
    this._attempt = Math.min(this._attempt + 1, 30);
    this.reconnects++;
    this.nextRetryAt = this._now() + delay; // set before the state event so listeners see it
    this._setState('down');
    this._retryTimer = setTimeout(() => this._connect(), delay);
    if (this._retryTimer.unref) this._retryTimer.unref();
  }

  _setState(s) {
    if (this.state === s) return;
    this.state = s; this.since = this._now();
    this._safeEmit('state', this.status());
  }

  _rateNow(now) {
    const sec = Math.floor(now / 1000);
    let n = 0;
    for (let s = sec - 10; s < sec; s++) n += this._rate.get(s) || 0;
    return Math.round((n / 10) * 100) / 100;
  }

  _fault(where, e) {
    this.lastError = `${where}: ${e && e.message ? e.message : e}`;
    if (this._log) { try { this._log('warn', `[${this.id}] ${this.lastError}`); } catch { /* logging must not throw */ } }
  }

  // Calls listeners one by one so a throwing listener cannot break the socket or the others.
  _safeEmit(ev, arg) {
    for (const fn of this.listeners(ev)) {
      try { fn.call(this, arg); }
      catch (e) {
        this.handlerErrors++;
        this._fault(`handler(${ev})`, e);
      }
    }
  }
}

// Desired-subscription set with reference counts. Venues add/remove subscriptions at any time;
// messages go out immediately when connected, and `replay(send)` re-sends everything after a
// reconnect. `toMsgs(subs, 'subscribe'|'unsubscribe')` turns a batch into wire messages so venues
// that accept several symbols per message (Coinbase, Kraken, Binance) can batch.
class SubscriptionSet {
  constructor({ socket = null, key = (s) => JSON.stringify(s), toMsgs, batchMs = 0 }) {
    this.socket = socket; this.key = key; this.toMsgs = toMsgs; this.batchMs = batchMs;
    this.subs = new Map(); // key -> { sub, refs }
    this._pend = { subscribe: new Map(), unsubscribe: new Map() };
    this._timer = null;
  }
  has(sub) { return this.subs.has(this.key(sub)); }
  list() { return [...this.subs.values()].map((x) => x.sub); }
  size() { return this.subs.size; }
  add(sub) {
    const k = this.key(sub);
    const cur = this.subs.get(k);
    if (cur) { cur.refs++; return false; }
    this.subs.set(k, { sub, refs: 1 });
    this._queue('subscribe', k, sub);
    return true;
  }
  remove(sub) {
    const k = this.key(sub);
    const cur = this.subs.get(k);
    if (!cur) return false;
    if (--cur.refs > 0) return false;
    this.subs.delete(k);
    this._queue('unsubscribe', k, sub);
    return true;
  }
  // Re-sends a single subscription (e.g. Kraken book after a checksum mismatch).
  resend(sub) {
    if (!this.socket) return;
    for (const m of this.toMsgs([sub], 'unsubscribe')) this.socket.send(m);
    for (const m of this.toMsgs([sub], 'subscribe')) this.socket.send(m);
  }
  replay(send) {
    this._pend.subscribe.clear(); this._pend.unsubscribe.clear();
    const all = this.list();
    if (all.length) for (const m of this.toMsgs(all, 'subscribe')) send(m);
  }
  _queue(kind, k, sub) {
    const other = kind === 'subscribe' ? 'unsubscribe' : 'subscribe';
    if (this._pend[other].has(k)) { this._pend[other].delete(k); return; } // cancels out
    this._pend[kind].set(k, sub);
    if (!this.batchMs) return this.flush();
    if (!this._timer) {
      this._timer = setTimeout(() => this.flush(), this.batchMs);
      if (this._timer.unref) this._timer.unref();
    }
  }
  flush() {
    clearTimeout(this._timer); this._timer = null;
    if (!this.socket || !this.socket.isOpen()) { this._pend.subscribe.clear(); this._pend.unsubscribe.clear(); return; }
    for (const kind of ['unsubscribe', 'subscribe']) {
      const subs = [...this._pend[kind].values()];
      this._pend[kind].clear();
      if (subs.length) for (const m of this.toMsgs(subs, kind)) this.socket.send(m);
    }
  }
}

module.exports = { Socket, SubscriptionSet };

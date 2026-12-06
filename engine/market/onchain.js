// On-chain intelligence. Every item is an observed fact with a source and a link:
// - Large BTC transactions seen in the mempool, from mempool.space WS `track-mempool` (the contract's BTC
//   source; batched deltas of added/mined txs every ~1-2 s). Optional failover, OFF by default because the host
//   is not in the contract's source list: blockchain.info WS `unconfirmed_sub` (`allowBlockchainInfo: true`),
//   started when mempool.space is not live for 60 s. Measured side by side on 2026-12-03 over 75 s, both
//   streams carried the same transactions (151/151 seen by both, all 15 txs >= 1 BTC in both).
// - Confirmations: block height and time always come from mempool.space REST /tx/{txid}/status (never the
//   local clock); tip height and fee rates from mempool.space (WS `blocks` + REST).
// - DefiLlama stablecoin supply (total USD-pegged, USDT, USDC; 24h and 7d change) and chain TVL changes.
// Addresses are never called "exchange" unless the caller supplies a label with a verifiable public source;
// otherwise they are "unlabelled". AI explanations are not produced here (they are separate, observed:false).
const path = require('path');
const { EventEmitter } = require('events');
const http = require('../net/http');
const clock = require('../net/clock');
const { Poller, loadJson, saveJson, defaultLog, makeIntel } = require('../intel/sources');

const SAT = 1e8;
const BCINFO_WS = 'wss://ws.blockchain.info/inv';
const MEMPOOL_WS = 'wss://mempool.space/api/v1/ws';
const MEMPOOL_API = 'https://mempool.space/api';
const fmtBtc = (v) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtUsd = (v) => {
  const a = Math.abs(v), s = v < 0 ? '-' : '+';
  return a >= 1e9 ? `${s}$${(a / 1e9).toFixed(2)}B` : a >= 1e6 ? `${s}$${(a / 1e6).toFixed(0)}M` : `${s}$${Math.round(a).toLocaleString('en-US')}`;
};
const utcDay = (t) => new Date(t).toISOString().slice(0, 10);

// ------------------------------------------------------------------ minimal reconnecting WS
// Engine-wide sockets live in engine/net/ws.js (Track A). This module keeps its own small client so it
// has no load-order dependency; status() follows the same Feed status contract.
class WsFeed extends EventEmitter {
  constructor({ id, name, url, onOpen, parse = JSON.parse, ping, pingMs = 25000, staleMs = 45000, maxBackoffMs = 60000, WebSocket, log = defaultLog }) {
    super();
    Object.assign(this, { id, name, url, onOpen, parse, ping, pingMs, staleMs, maxBackoffMs, log });
    this.WS = WebSocket || require('ws');
    this.ws = null; this.stopped = true; this.attempt = 0; this.timers = [];
    this.st = { state: 'stopped', since: Date.now(), lastMsgAt: 0, msgs: 0, reconnects: 0, lastError: null, rx: [] };
  }
  _set(state) { if (this.st.state !== state) { this.st.state = state; this.st.since = Date.now(); this.emit('state', this.status()); } }
  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this._connect();
    const iv = setInterval(() => this._watch(), 5000); if (iv.unref) iv.unref(); this.timers.push(iv);
    if (this.ping) { const pv = setInterval(() => this.send(this.ping()), this.pingMs); if (pv.unref) pv.unref(); this.timers.push(pv); }
  }
  stop() {
    this.stopped = true;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.ws) { try { this.ws.removeAllListeners(); this.ws.on('error', () => {}); this.ws.terminate(); } catch { /* already closed */ } }
    this.ws = null;
    this._set('stopped');
  }
  send(obj) {
    if (!this.ws || this.ws.readyState !== 1) return false;
    try { this.ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); return true; } catch (e) { this.st.lastError = e.message; return false; }
  }
  _connect() {
    if (this.stopped) return;
    this._set('connecting');
    let ws;
    try { ws = new this.WS(this.url, { handshakeTimeout: 10000 }); } catch (e) { this._fail(e); return; }
    this.ws = ws;
    ws.on('open', () => {
      try { this.onOpen && this.onOpen((o) => this.send(o)); } catch (e) { this.log('warn', `${this.name} subscribe failed: ${e.message}`); }
      this.st.lastMsgAt = Date.now();
      this._set('live');
      this.emit('open');
    });
    ws.on('message', (raw) => {
      const now = Date.now();
      this.st.lastMsgAt = now; this.st.msgs++; this.attempt = 0;
      this.st.rx.push(now); if (this.st.rx.length > 2000) this.st.rx.splice(0, 1000);
      if (this.st.state !== 'live') this._set('live');
      let msg;
      try { msg = this.parse(raw.toString()); } catch (e) { this.st.lastError = `parse: ${e.message}`; return; }
      try { this.emit('message', msg, now); } catch (e) { this.st.lastError = `handler: ${e.message}`; this.log('error', `${this.name} handler: ${e.stack || e.message}`); }
    });
    ws.on('error', (e) => { this.st.lastError = e.message; });
    ws.on('close', (code) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.st.lastError = `closed (${code})${this.st.lastError && !/^closed/.test(this.st.lastError) ? `: ${this.st.lastError}` : ''}`;
      this.emit('close', code);
      this._fail(null);
    });
  }
  _fail(e) {
    if (e) this.st.lastError = e.message;
    if (this.stopped) return;
    this._set('down');
    const delay = Math.min(this.maxBackoffMs, 1000 * 2 ** Math.min(this.attempt, 8)) * (0.75 + Math.random() * 0.5);
    this.attempt++; this.st.reconnects++;
    this.retryTimer = setTimeout(() => this._connect(), delay);
    if (this.retryTimer.unref) this.retryTimer.unref();
  }
  _watch() {
    // A socket still handshaking is covered by handshakeTimeout; lastMsgAt belongs to the previous connection.
    if (this.stopped || !this.ws || this.st.state === 'connecting') return;
    const age = Date.now() - this.st.lastMsgAt;
    if (age > this.staleMs * 2.5) { this.st.lastError = `no message for ${Math.round(age / 1000)}s; reconnecting`; try { this.ws.terminate(); } catch { /* close handler reconnects */ } }
    else if (age > this.staleMs && this.st.state === 'live') this._set('stale');
  }
  status() {
    const now = Date.now(), s = this.st;
    const rate = s.rx.filter((t) => now - t <= 10000).length / 10;
    return { id: this.id, name: this.name, kind: 'ws', state: s.state, since: s.since, lastMsgAt: s.lastMsgAt || null, msgs: s.msgs, rate,
      reconnects: s.reconnects, lastError: s.lastError, lagMs: null };
  }
}

// ------------------------------------------------------------------ tx normalisation (pure)
// Both sources report values in satoshis. Output: { txid, firstSeen (ms, source clock), inputs:[{addr,value}], outputs:[{addr,value}], fee, vsize }.
function normBcinfo(msg) {
  const x = msg && msg.op === 'utx' && msg.x;
  if (!x || !x.hash) return null;
  return {
    txid: String(x.hash), firstSeen: Number.isFinite(x.time) ? x.time * 1000 : null,
    inputs: (x.inputs || []).map((i) => ({ addr: i.prev_out && i.prev_out.addr ? String(i.prev_out.addr) : null, value: +(i.prev_out && i.prev_out.value) || 0 })),
    outputs: (x.out || []).map((o) => ({ addr: o.addr ? String(o.addr) : null, value: +o.value || 0 })),
    fee: null, vsize: Number.isFinite(x.size) ? x.size : null,
  };
}
function normMempool(tx) {
  if (!tx || !tx.txid) return null;
  return {
    txid: String(tx.txid), firstSeen: Number.isFinite(tx.firstSeen) ? tx.firstSeen * 1000 : null,
    inputs: (tx.vin || []).map((i) => ({ addr: i.prevout && i.prevout.scriptpubkey_address ? String(i.prevout.scriptpubkey_address) : null, value: +(i.prevout && i.prevout.value) || 0 })),
    outputs: (tx.vout || []).map((o) => ({ addr: o.scriptpubkey_address ? String(o.scriptpubkey_address) : null, value: +o.value || 0 })),
    fee: Number.isFinite(tx.fee) ? tx.fee : null, vsize: Number.isFinite(tx.vsize) ? tx.vsize : null,
  };
}

/**
 * Value analysis of a normalised tx. "moved" excludes outputs paying back to one of the tx's own input
 * addresses (provable change); everything else is reported as-is. Returns BTC amounts.
 */
function analyzeTx(tx) {
  const inAddrs = new Set(tx.inputs.map((i) => i.addr).filter(Boolean));
  let total = 0, change = 0;
  const dests = [];
  for (const o of tx.outputs) {
    total += o.value;
    if (o.addr && inAddrs.has(o.addr)) change += o.value;
    else dests.push(o);
  }
  dests.sort((a, b) => b.value - a.value);
  return { totalBtc: total / SAT, changeBtc: change / SAT, movedBtc: (total - change) / SAT, inputs: tx.inputs.length, outputs: tx.outputs.length,
    fromAddrs: [...inAddrs], to: dests.slice(0, 5).map((o) => ({ addr: o.addr, btc: o.value / SAT })) };
}

const short = (a) => (a && a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || 'non-standard');

// ------------------------------------------------------------------ DefiLlama parsing (pure)
function parseStablecoins(j, t) {
  const list = j && Array.isArray(j.peggedAssets) ? j.peggedAssets : null;
  if (!list || !list.length) throw new Error('DefiLlama stablecoins: no peggedAssets');
  const usd = (o) => (o && Number.isFinite(+o.peggedUSD) ? +o.peggedUSD : null);
  const row = (cur, d1, d7) => ({
    usd: cur, chg24hUsd: d1 != null ? cur - d1 : null, chg24hPct: d1 ? (cur / d1 - 1) * 100 : null,
    chg7dUsd: d7 != null ? cur - d7 : null, chg7dPct: d7 ? (cur / d7 - 1) * 100 : null,
  });
  // Totals compare like with like: an asset without a prior value is left out of that comparison.
  let cur = 0, c1 = 0, p1 = 0, c7 = 0, p7 = 0, n = 0;
  for (const a of list) {
    if (a.pegType !== 'peggedUSD') continue;
    const v = usd(a.circulating); if (v == null) continue;
    n++; cur += v;
    const d = usd(a.circulatingPrevDay), w = usd(a.circulatingPrevWeek);
    if (d != null) { c1 += v; p1 += d; }
    if (w != null) { c7 += v; p7 += w; }
  }
  const total = { usd: cur, chg24hUsd: c1 - p1, chg24hPct: p1 ? (c1 / p1 - 1) * 100 : null, chg7dUsd: c7 - p7, chg7dPct: p7 ? (c7 / p7 - 1) * 100 : null, assets: n };
  const pick = (sym) => {
    const a = list.filter((x) => x.symbol === sym && x.pegType === 'peggedUSD').sort((x, y) => (usd(y.circulating) || 0) - (usd(x.circulating) || 0))[0];
    if (!a || usd(a.circulating) == null) return null;
    return row(usd(a.circulating), usd(a.circulatingPrevDay), usd(a.circulatingPrevWeek));
  };
  return { total, USDT: pick('USDT'), USDC: pick('USDC'), t, src: 'DefiLlama stablecoins' };
}

// `hist` is DefiLlama's daily series: the last point (dated today 00:00 UTC) is today's running value,
// earlier points are daily closes. Changes compare the live /v2/chains TVL with those closes.
function chainChange(name, current, hist) {
  if (!Array.isArray(hist) || hist.length < 2 || !(current > 0)) return null;
  const last = hist[hist.length - 1];
  const at = (d) => hist.find((p) => p.date === d);
  const d1 = at(last.date - 86400), d7 = at(last.date - 7 * 86400);
  return {
    chain: name, tvlUsd: current,
    chg1dPct: d1 && d1.tvl > 0 ? (current / d1.tvl - 1) * 100 : null, chg7dPct: d7 && d7.tvl > 0 ? (current / d7.tvl - 1) * 100 : null,
    base1d: d1 ? { date: utcDay(d1.date * 1000), tvl: d1.tvl } : null, base7d: d7 ? { date: utcDay(d7.date * 1000), tvl: d7.tvl } : null,
  };
}

// DATA-TVL-CAVEAT: the caveat must not point at price alone. A chain's USD TVL also moves when one
// protocol's deposits leave (measured: Bitcoin -68% in 7 d was one staking protocol unbonding while
// BTC fell ~14%), and this feed does not say which it was. Chain TVL is DeFi protocols only.
const TVL_CAVEAT = 'cause not shown: USD TVL moves with token prices, deposits/withdrawals and single protocols; DeFi protocols only (no exchange or bridged balances)';

const lastModified = (headers) => { const v = headers && headers.get && headers.get('last-modified'); const t = v ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };

// ------------------------------------------------------------------ OnChain
class OnChain extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dir
   * @param {(level,msg)=>void} o.log
   * @param {number} [o.thresholdBtc=100]   minimum BTC moved (outputs not returning to an input address)
   * @param {(asset)=>({p,t}|number|null)} [o.getPrice]  USD price for valueUsd (null → valueUsd null)
   * @param {object} [o.labels]   { address: { label, source } } — only publicly verifiable labels belong here
   * @param {boolean} [o.allowBlockchainInfo=false]  enable the blockchain.info WS failover (needs the owner's
   *   sign-off: it is a third-party host outside the contract's source list)
   */
  constructor({ dir, log = defaultLog, thresholdBtc = 100, getPrice, labels = {}, WebSocket, stableMinUsd = 250e6, tvlMinPct = 5, tvlChains = 10,
    feesMs = 60e3, stablesMs = 10 * 60e3, tvlMs = 30 * 60e3, failoverMs = 60e3, allowBlockchainInfo = false } = {}) {
    super();
    Object.assign(this, { dir, log, getPrice, labels, stableMinUsd, tvlMinPct, tvlChains, failoverMs });
    this.thresholdBtc = thresholdBtc;
    this.file = dir ? path.join(dir, 'cache', 'onchain.json') : null;
    const c = this.file ? loadJson(this.file, {}, log) : {};
    this.list = Array.isArray(c.items) ? c.items : [];   // on-chain items, newest first
    this.stable = c.stable || null; this.tvl = c.tvl || null; this.feesSnap = c.fees || null;
    this.seen = new Map(this.list.filter((i) => i.txid).map((i) => [i.txid, i.r || i.t]));
    this.tip = c.tip || null; this.txCount = { mempool: 0, bcinfo: 0 }; this.active = 'mempool'; this.unhealthySince = 0; this.healthySince = 0;

    const mk = (o) => new WsFeed({ WebSocket, log, ...o });
    this.mpTx = mk({ id: 'ws-mempool-tx', name: 'mempool.space mempool WS', url: MEMPOOL_WS, staleMs: 30000, ping: () => ({ action: 'ping' }),
      onOpen: (send) => send({ 'track-mempool': true }) });
    this.mpBlocks = mk({ id: 'ws-mempool-blocks', name: 'mempool.space blocks WS', url: MEMPOOL_WS, staleMs: 90000, pingMs: 30000, ping: () => ({ action: 'ping' }),
      onOpen: (send) => send({ action: 'want', data: ['blocks'] }) });
    this.bcinfo = allowBlockchainInfo ? mk({ id: 'ws-bcinfo', name: 'blockchain.info mempool WS (failover)', url: BCINFO_WS, staleMs: 30000, ping: () => ({ op: 'ping' }),
      onOpen: (send) => send({ op: 'unconfirmed_sub' }) }) : null;
    this.mpTx.on('message', (m, r) => this._onMempoolMsg(m, r));
    this.mpBlocks.on('message', (m) => this._onBlocksMsg(m));
    if (this.bcinfo) this.bcinfo.on('message', (m, r) => { const tx = normBcinfo(m); if (tx) { this.txCount.bcinfo++; this._onTx(tx, 'blockchain.info', r); } });
    for (const f of this._feeds()) f.on('state', (s) => this.emit('feed', s));

    // Snapshots are published from the pollers' hooks, after the outcome is recorded, so `stale` is current.
    const mkp = (o, ev, view) => new Poller({ log, ...o, onSuccess: () => { const v = view(); if (v) this.emit(ev, v); }, onFailure: () => { const v = view(); if (v) this.emit(ev, v); } });
    this.pollers = [
      mkp({ id: 'mempool-fees', name: 'mempool.space fees+tip', everyMs: feesMs, run: () => this.refreshFees() }, 'fees', () => this.fees()),
      mkp({ id: 'llama-stables', name: 'DefiLlama stablecoins', everyMs: stablesMs, firstDelayMs: 1500, run: () => this.refreshStables() }, 'stablecoins', () => this.stablecoins()),
      mkp({ id: 'llama-tvl', name: 'DefiLlama chain TVL', everyMs: tvlMs, firstDelayMs: 4000, run: () => this.refreshTvl() }, 'tvl', () => this.chainTvl()),
    ];
  }

  _feeds() { return [this.mpTx, this.mpBlocks, this.bcinfo].filter(Boolean); }

  start() {
    this.mpTx.start(); this.mpBlocks.start();
    for (const p of this.pollers) p.start();
    if (this.bcinfo) { this.sup = setInterval(() => this._supervise(), 5000); if (this.sup.unref) this.sup.unref(); }
  }
  stop() {
    clearInterval(this.sup);
    for (const f of this._feeds()) f.stop();
    for (const p of this.pollers) p.stop();
    this._persist();
  }
  setThreshold(btc) { if (Number.isFinite(btc) && btc > 0) this.thresholdBtc = btc; return this.thresholdBtc; }

  // Only with allowBlockchainInfo: start the blockchain.info stream when mempool.space's tx stream is not live
  // for failoverMs; stop it once mempool.space has been healthy for failoverMs again (mempool.space keeps
  // reconnecting meanwhile; duplicates are dropped by txid).
  _supervise() {
    if (!this.bcinfo) return;
    const now = Date.now(), live = this.mpTx.status().state === 'live';
    if (!live) { this.healthySince = 0; if (!this.unhealthySince) this.unhealthySince = now; }
    else { this.unhealthySince = 0; if (!this.healthySince) this.healthySince = now; }
    if (this.active === 'mempool' && this.unhealthySince && now - this.unhealthySince >= this.failoverMs) {
      this.active = 'bcinfo'; this.bcinfo.start();
      this.log('warn', `mempool.space tx stream ${this.mpTx.status().state} for ${Math.round((now - this.unhealthySince) / 1000)}s; failing over to blockchain.info`);
    } else if (this.active === 'bcinfo' && this.healthySince && now - this.healthySince >= this.failoverMs) {
      this.active = 'mempool'; this.bcinfo.stop();
      this.log('info', 'mempool.space tx stream healthy again; blockchain.info failover stopped');
    }
  }

  _onMempoolMsg(m, r) {
    const mt = m && m['mempool-transactions'];
    if (!mt) return;
    for (const tx of mt.added || []) { const n = normMempool(tx); if (n) { this.txCount.mempool++; this._onTx(n, 'mempool.space', r); } }
    if (Array.isArray(mt.mined) && mt.mined.length) {
      // The mined list says *that* a tracked tx confirmed, not in which block (the blocks WS is a separate
      // connection and can lag). Height and block time are looked up from mempool.space REST.
      const mined = new Set(mt.mined.map((x) => (typeof x === 'string' ? x : x && x.txid)).filter(Boolean));
      const ours = this.list.filter((i) => i.kind === 'btc-transfer' && !i.confirmed && mined.has(i.txid)).map((i) => i.txid);
      if (ours.length) this.lookupConfirmations(ours).catch((e) => this.log('warn', `confirmation lookup failed: ${e.message}`));
    }
  }

  /** Asks mempool.space REST for the confirmation status of the given txids and updates matching items. */
  async lookupConfirmations(txids) {
    let confirmed = 0, failed = 0;
    for (const txid of txids) {
      try {
        const s = await http.getJson(`${MEMPOOL_API}/tx/${txid}/status`, { timeoutMs: 10000, retries: 1 });
        if (s && s.confirmed) { this._markMined([txid], Number.isFinite(s.block_height) ? s.block_height : null, Number.isFinite(s.block_time) ? s.block_time * 1000 : null); confirmed++; }
      } catch (e) { failed++; if (failed === 1) this.log('warn', `mempool.space tx status ${txid.slice(0, 10)}…: ${e.message}`); }
    }
    return { checked: txids.length, confirmed, failed };
  }

  _onBlocksMsg(m) {
    const b = m && (m.block || (Array.isArray(m.blocks) && m.blocks[m.blocks.length - 1]));
    if (!b || !Number.isFinite(b.height)) return;
    const isNew = !this.tip || b.height > this.tip.height;
    this.tip = { height: b.height, hash: b.id || null, t: Number.isFinite(b.timestamp) ? b.timestamp * 1000 : null, src: 'mempool.space WS' };
    if (isNew && m.block) this.checkConfirmations().catch((e) => this.log('warn', `confirmation check failed: ${e.message}`));
  }

  _price(asset) {
    if (!this.getPrice) return null;
    try {
      const v = this.getPrice(asset);
      if (v == null) return null;
      if (typeof v === 'number') return v > 0 ? { p: v, t: null, src: 'caller' } : null;
      return v.p > 0 ? { p: v.p, t: v.t ?? null, src: v.src || 'caller' } : null;
    } catch { return null; }
  }
  _label(addr) {
    const l = addr && this.labels[addr];
    return l && l.label && l.source ? { label: String(l.label), source: String(l.source) } : null;
  }

  _onTx(tx, source, r = Date.now()) {
    if (this.seen.has(tx.txid)) return;
    const a = analyzeTx(tx);
    if (a.movedBtc < this.thresholdBtc) return;
    this.seen.set(tx.txid, r);
    const px = this._price('BTC');
    const fromL = a.fromAddrs.map((x) => this._label(x)).filter(Boolean);
    const toL = a.to.map((o) => this._label(o.addr));
    const fromTxt = fromL.length ? fromL.map((l) => l.label).join('/') : 'unlabelled';
    const toTxt = toL.some(Boolean) ? a.to.map((o, i) => (toL[i] ? toL[i].label : short(o.addr))).slice(0, 2).join(', ') : 'unlabelled';
    const item = {
      id: `btc:${tx.txid}`, t: tx.firstSeen || r, r, kind: 'btc-transfer', chain: 'bitcoin', asset: 'BTC',
      valueNative: a.movedBtc, valueUsd: px ? a.movedBtc * px.p : null, price: px,
      totalOutBtc: a.totalBtc, changeBtc: a.changeBtc, inputs: a.inputs, outputs: a.outputs,
      from: a.fromAddrs.slice(0, 5).map((x) => ({ addr: x, label: this._label(x) })), to: a.to.map((o, i) => ({ ...o, label: toL[i] })),
      feeSats: tx.fee, vsize: tx.vsize, txid: tx.txid, confirmed: false, blockHeight: null, confirmedAt: null,
      summary: `${fmtBtc(a.movedBtc)} BTC moved (unconfirmed) · ${a.inputs} in → ${a.outputs} out · ${fromTxt} → ${toTxt}`
        + (a.changeBtc > 0 ? ` · ${fmtBtc(a.changeBtc)} BTC returned to sender` : ''),
      observed: true, source: `${source} WS (unconfirmed tx)`, timeBasis: tx.firstSeen ? `${source} first-seen` : 'local receive',
      link: `https://mempool.space/tx/${tx.txid}`,
    };
    this._add(item);
  }

  _add(item) {
    const i = this.list.findIndex((x) => x.id === item.id);
    if (i >= 0) this.list[i] = item; else this.list.unshift(item);
    this.list.sort((a, b) => b.t - a.t);
    if (this.list.length > 300) this.list.length = 300;
    if (this.seen.size > 5000) { const cut = Date.now() - 24 * 3600e3; for (const [k, v] of this.seen) if (v < cut) this.seen.delete(k); }
    this._persistSoon();
    this.emit('onchain', item);
    this.emit('intel', [toIntel(item)]);
  }

  _markMined(txids, height, blockTime) {
    const set = new Set(txids);
    for (const it of this.list) {
      if (it.kind !== 'btc-transfer' || it.confirmed || !set.has(it.txid)) continue;
      // Block height/time are mempool.space's (REST tx status); never filled from the local clock.
      this._add({ ...it, confirmed: true, blockHeight: height ?? null, confirmedAt: blockTime ?? null, confirmSource: 'mempool.space REST tx status',
        summary: it.summary.replace('(unconfirmed)', height ? `(confirmed in block ${height})` : '(confirmed)'), source: it.source.replace('unconfirmed tx', 'confirmed') });
    }
  }

  // For pending large txs, ask mempool.space whether they confirmed (called on each new block).
  async checkConfirmations() {
    // One check per new tip (the WS block event and the REST tip poll can both report the same block).
    const h = this.tip ? this.tip.height : null;
    if (h != null && this.checkedHeight === h) return { checked: 0, confirmed: 0, failed: 0, skipped: true };
    this.checkedHeight = h;
    const cut = Date.now() - 24 * 3600e3;
    const pending = this.list.filter((i) => i.kind === 'btc-transfer' && !i.confirmed && i.t > cut).slice(0, 40);
    return this.lookupConfirmations(pending.map((i) => i.txid));
  }

  async refreshFees() {
    const [fees, tip] = await Promise.all([
      http.getJson(`${MEMPOOL_API}/v1/fees/recommended`, { timeoutMs: 10000 }),
      http.request({ url: `${MEMPOOL_API}/blocks/tip/height`, parse: 'text', timeoutMs: 10000 }).then((r) => Number(r.data)),
    ]);
    if (!fees || !Number.isFinite(fees.fastestFee)) throw new Error('mempool.space fees: unexpected body');
    const prevTip = this.tip ? this.tip.height : null;
    this.feesSnap = { fastestFee: fees.fastestFee, halfHourFee: fees.halfHourFee, hourFee: fees.hourFee, economyFee: fees.economyFee, minimumFee: fees.minimumFee,
      tipHeight: Number.isFinite(tip) ? tip : null, t: Date.now(), src: 'mempool.space REST', unit: 'sat/vB' };
    if (Number.isFinite(tip) && (prevTip == null || tip > prevTip)) {
      this.tip = { height: tip, hash: null, t: null, src: 'mempool.space REST' };
      if (prevTip != null) await this.checkConfirmations();
    }
    return `fastest ${fees.fastestFee} sat/vB, tip ${tip}`;
  }

  async refreshStables() {
    const r = await http.request({ url: 'https://stablecoins.llama.fi/stablecoins?includePrices=true', timeoutMs: 30000, retries: 2 });
    const lm = lastModified(r.headers);
    const snap = parseStablecoins(r.data, lm);
    snap.fetchedAt = Date.now();
    snap.timeBasis = lm ? 'DefiLlama Last-Modified' : 'fetch time (DefiLlama sent no Last-Modified)';
    this.stable = snap;
    const day = utcDay(snap.t || snap.fetchedAt);
    for (const [sym, label] of [['total', 'USD stablecoin'], ['USDT', 'USDT'], ['USDC', 'USDC']]) {
      const s = snap[sym];
      if (!s || s.chg24hUsd == null || Math.abs(s.chg24hUsd) < this.stableMinUsd) continue;
      const id = `stable:${sym}:${day}`;
      const prev = this.list.find((x) => x.id === id);
      if (prev && Math.abs(prev.valueUsd - s.chg24hUsd) < Math.abs(prev.valueUsd) * 0.1) continue; // unchanged enough
      this._add({
        id, t: snap.t || snap.fetchedAt, kind: 'stablecoin-supply', chain: 'multi', asset: sym === 'total' ? 'USD-stables' : sym,
        valueUsd: s.chg24hUsd, valueNative: null, supplyUsd: s.usd, chg24hPct: s.chg24hPct, chg7dUsd: s.chg7dUsd, chg7dPct: s.chg7dPct,
        summary: `${label} supply ${fmtUsd(s.chg24hUsd)} (${s.chg24hPct >= 0 ? '+' : ''}${s.chg24hPct.toFixed(2)}%) over 24h to $${(s.usd / 1e9).toFixed(2)}B`
          + (s.chg7dUsd != null ? `; 7d ${fmtUsd(s.chg7dUsd)}` : ''),
        observed: true, source: 'DefiLlama stablecoins', link: 'https://defillama.com/stablecoins', timeBasis: snap.timeBasis,
      });
    }
    this._persistSoon();
    return `total $${(snap.total.usd / 1e9).toFixed(1)}B (24h ${fmtUsd(snap.total.chg24hUsd)})`;
  }

  async refreshTvl() {
    const r = await http.request({ url: 'https://api.llama.fi/v2/chains', timeoutMs: 20000, retries: 2 });
    if (!Array.isArray(r.data)) throw new Error('DefiLlama /v2/chains: expected an array');
    const t = lastModified(r.headers);
    const top = r.data.filter((c) => c && c.name && c.tvl > 0).sort((a, b) => b.tvl - a.tvl);
    const pick = top.slice(0, this.tvlChains);
    const hl = top.find((c) => c.name === 'Hyperliquid L1');
    if (hl && !pick.includes(hl)) pick.push(hl);
    const rows = [], failed = [];
    for (const c of pick) {
      try {
        const h = await http.getJson(`https://api.llama.fi/v2/historicalChainTvl/${encodeURIComponent(c.name)}`, { timeoutMs: 20000, retries: 2 });
        const row = chainChange(c.name, c.tvl, h);
        if (row) rows.push(row); else failed.push(`${c.name}: short history`);
      } catch (e) { failed.push(`${c.name}: ${e.message}`); }
    }
    if (!rows.length) throw new Error(`no chain TVL history (${failed[0] || 'empty'})`);
    if (failed.length) this.log('warn', `DefiLlama chain TVL: ${failed.length} chain(s) failed: ${failed.slice(0, 3).join('; ')}`);
    const fetchedAt = Date.now();
    const timeBasis = t ? 'DefiLlama Last-Modified' : 'fetch time (DefiLlama sent no Last-Modified)';
    this.tvl = { rows, t, fetchedAt, timeBasis, failed, src: 'DefiLlama /v2/chains + historicalChainTvl' };
    for (const row of rows) {
      if (row.chg1dPct == null || Math.abs(row.chg1dPct) < this.tvlMinPct) continue;
      const id = `tvl:${row.chain}:${utcDay(t || fetchedAt)}`;
      const prev = this.list.find((x) => x.id === id);
      if (prev && Math.abs(prev.chg1dPct - row.chg1dPct) < 1) continue;
      this._add({
        id, t: t || fetchedAt, kind: 'chain-tvl', chain: row.chain, asset: null, valueUsd: row.tvlUsd - row.base1d.tvl, valueNative: null,
        tvlUsd: row.tvlUsd, chg1dPct: row.chg1dPct, chg7dPct: row.chg7dPct,
        summary: `${row.chain} TVL ${row.chg1dPct >= 0 ? '+' : ''}${row.chg1dPct.toFixed(1)}% vs ${row.base1d.date} close to $${(row.tvlUsd / 1e9).toFixed(2)}B`
          + (row.chg7dPct != null ? ` (7d ${row.chg7dPct >= 0 ? '+' : ''}${row.chg7dPct.toFixed(1)}%)` : '') + `; ${TVL_CAVEAT}`,
        observed: true, source: 'DefiLlama chain TVL', link: `https://defillama.com/chain/${encodeURIComponent(row.chain)}`, timeBasis,
      });
    }
    this._persistSoon();
    return `${rows.length} chains`;
  }

  _persistSoon() {
    if (!this.file || this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this._persist(); }, 2000);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }
  _persist() {
    if (!this.file) return;
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    saveJson(this.file, { items: this.list.slice(0, 300), stable: this.stable, tvl: this.tvl, fees: this.feesSnap, tip: this.tip }, this.log);
  }

  // ---- views
  items(n = 100, kind) { return (kind ? this.list.filter((i) => i.kind === kind) : this.list).slice(0, n); }
  stablecoins() { if (!this.stable) return null; const p = this.pollers[1].status(); return { ...this.stable, stale: p.state !== 'live' }; }
  chainTvl() { if (!this.tvl) return null; const p = this.pollers[2].status(); return { ...this.tvl, stale: p.state !== 'live' }; }
  fees() { if (!this.feesSnap) return null; const p = this.pollers[0].status(); return { ...this.feesSnap, tip: this.tip, stale: p.state !== 'live' }; }
  status() {
    return {
      feeds: [...this._feeds().map((f) => f.status()), ...this.pollers.map((p) => p.status())],
      txSource: this.active === 'bcinfo' ? 'blockchain.info (failover)' : 'mempool.space',
      failover: this.bcinfo ? 'blockchain.info WS (enabled)' : 'none (blockchain.info failover not enabled)',
      thresholdBtc: this.thresholdBtc, txsScanned: { ...this.txCount }, largeTxs: this.list.filter((i) => i.kind === 'btc-transfer').length,
      pendingConfirm: this.list.filter((i) => i.kind === 'btc-transfer' && !i.confirmed).length, tip: this.tip, now: clock.serverNow(),
      labels: Object.keys(this.labels).length ? `${Object.keys(this.labels).length} caller-supplied labels` : 'none: all addresses unlabelled',
    };
  }
}

// On-chain item → contract Intel item.
function toIntel(it) {
  let severity = 'info';
  if (it.kind === 'btc-transfer') severity = it.valueNative >= 1000 ? 'high' : it.valueNative >= 500 ? 'notable' : 'info';
  else if (it.kind === 'stablecoin-supply') severity = Math.abs(it.valueUsd) >= 1e9 ? 'high' : 'notable';
  else if (it.kind === 'chain-tvl') severity = Math.abs(it.chg1dPct) >= 10 ? 'high' : 'notable';
  const usd = it.kind === 'btc-transfer' && it.valueUsd != null ? ` (~$${(it.valueUsd / 1e6).toFixed(1)}M at ${it.price && it.price.src || 'live'} price)` : '';
  return makeIntel({
    id: it.id, t: it.t, kind: 'onchain', title: it.summary + usd, assets: it.asset && !/stables/.test(it.asset) ? [it.asset] : [],
    severity, source: it.source, link: it.link, observed: true, agent: 'A05',
    meta: { onchainKind: it.kind, chain: it.chain, valueNative: it.valueNative, valueUsd: it.valueUsd, confirmed: it.confirmed, timeBasis: it.timeBasis },
  });
}

module.exports = { OnChain, WsFeed, normBcinfo, normMempool, analyzeTx, parseStablecoins, chainChange, toIntel, TVL_CAVEAT };

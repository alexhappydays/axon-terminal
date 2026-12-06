// Rate-limited HTTP client shared by every engine module.
// - Per-host weight budget (token bucket refilled per minute) so bursts never trip exchange limits.
// - Retries 429, 5xx and network errors with exponential backoff and jitter, honouring Retry-After.
// - On final failure throws an HttpError the caller must surface: missing data is never turned into zero.
const HOSTS = {
  'api.hyperliquid.xyz': { perMin: 1100, conc: 4 },      // Hyperliquid info: 1200 weight/min per IP
  'api.coingecko.com': { perMin: 25, conc: 1 },           // free tier is ~30 calls/min
  'api.exchange.coinbase.com': { perMin: 500, conc: 4 },
  'api.kraken.com': { perMin: 50, conc: 2 },
  'api.binance.us': { perMin: 1000, conc: 4 },
  default: { perMin: 120, conc: 3 },
};

class HttpError extends Error {
  constructor(message, { host, status, url, attempts, retryAfterMs } = {}) {
    super(message);
    this.name = 'HttpError';
    Object.assign(this, { host, status, url, attempts, retryAfterMs });
  }
}

const buckets = new Map();
function bucket(host) {
  let b = buckets.get(host);
  if (!b) {
    const cfg = HOSTS[host] || HOSTS.default;
    b = { cfg, tokens: cfg.perMin, last: Date.now(), active: 0, waiters: [], blockedUntil: 0,
      stats: { requests: 0, ok: 0, retries: 0, failures: 0, rateLimited: 0, lastError: null, lastOkAt: 0, weightUsed: 0 } };
    buckets.set(host, b);
  }
  return b;
}

function refill(b) {
  const now = Date.now();
  b.tokens = Math.min(b.cfg.perMin, b.tokens + ((now - b.last) / 60000) * b.cfg.perMin);
  b.last = now;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Waits until the host has budget for `weight` and a free concurrency slot.
// Interactive and risk-critical requests (priority 'high': a chart the user just opened, the
// universe context poll the risk circuit depends on) may use the whole budget;
// background requests leave RESERVE of the per-minute budget and one concurrency slot free for
// them, so bulk loads (agents, scanners, research) cannot make the UI wait behind a long queue.
const RESERVE = 0.15;
async function acquire(b, weight, high = false) {
  for (;;) {
    refill(b);
    const now = Date.now();
    if (now < b.blockedUntil) { await sleep(b.blockedUntil - now); continue; }
    const reserve = high ? 0 : b.cfg.perMin * RESERVE;
    const slots = high || b.cfg.conc < 2 ? b.cfg.conc : b.cfg.conc - 1;
    const need = Math.min(weight, b.cfg.perMin - reserve);
    if (b.active < slots && b.tokens - reserve >= need) {
      b.tokens -= weight; b.active++; b.stats.weightUsed += weight;
      return;
    }
    const short = Math.max(0, need + reserve - b.tokens);
    await sleep(Math.min(high ? 250 : 5000, Math.max(50, (short / b.cfg.perMin) * 60000)));
  }
}
function release(b) { b.active = Math.max(0, b.active - 1); }

function retryAfterMs(res) {
  const ra = res.headers.get('retry-after');
  if (!ra) return null;
  const s = Number(ra);
  if (Number.isFinite(s)) return s * 1000;
  const d = Date.parse(ra);
  return Number.isFinite(d) ? Math.max(0, d - Date.now()) : null;
}

/**
 * request({ url, method = 'GET', body, headers, weight = 1, timeoutMs = 12000, retries = 4, parse = 'json', priority })
 * priority 'high' is for requests a person is waiting on (see acquire).
 * Returns { data, status, headers, ms, attempts }. Throws HttpError after retries are exhausted.
 */
async function request({ url, method = 'GET', body, headers = {}, weight = 1, timeoutMs = 12000, retries = 4, parse = 'json', priority = 'normal' }) {
  const host = new URL(url).host;
  const b = bucket(host);
  let attempt = 0, lastErr = null;
  while (attempt <= retries) {
    attempt++;
    await acquire(b, weight, priority === 'high');
    const t0 = Date.now();
    let res;
    try {
      b.stats.requests++;
      res = await fetch(url, {
        method,
        headers: { 'User-Agent': 'axon-terminal/0.2', ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
        body: body == null ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      release(b);
      lastErr = new HttpError(`${host}: ${e.name === 'TimeoutError' ? 'timeout' : e.message}`, { host, url, attempts: attempt });
      b.stats.lastError = lastErr.message;
      if (attempt > retries) break;
      b.stats.retries++;
      await sleep(backoff(attempt));
      continue;
    }
    release(b);
    if (res.ok) {
      let data;
      try { data = parse === 'json' ? await res.json() : parse === 'text' ? await res.text() : res; }
      catch (e) { lastErr = new HttpError(`${host}: invalid ${parse} body (${e.message})`, { host, url, status: res.status, attempts: attempt }); break; }
      b.stats.ok++; b.stats.lastOkAt = Date.now();
      return { data, status: res.status, headers: res.headers, ms: Date.now() - t0, attempts: attempt };
    }
    const ra = retryAfterMs(res);
    if (res.status === 429) { b.stats.rateLimited++; b.blockedUntil = Date.now() + (ra ?? backoff(attempt) * 2); }
    lastErr = new HttpError(`${host}: HTTP ${res.status}`, { host, url, status: res.status, attempts: attempt, retryAfterMs: ra });
    b.stats.lastError = lastErr.message;
    const retryable = res.status === 429 || res.status >= 500 || res.status === 408;
    if (!retryable || attempt > retries) break;
    b.stats.retries++;
    await sleep(ra ?? backoff(attempt));
  }
  b.stats.failures++;
  throw lastErr || new HttpError(`${host}: request failed`, { host, url, attempts: attempt });
}

function backoff(attempt) { return Math.min(30000, 500 * 2 ** (attempt - 1)) * (0.75 + Math.random() * 0.5); }

const getJson = (url, opts = {}) => request({ url, ...opts }).then((r) => r.data);
const postJson = (url, body, opts = {}) => request({ url, method: 'POST', body, ...opts }).then((r) => r.data);

// Hyperliquid info endpoint helper with request weights from their docs
// (most info requests weigh 2; candleSnapshot/fundingHistory and similar weigh 20; allMids, l2Book, clearinghouseState weigh 2).
const HL_WEIGHT = { candleSnapshot: 20, fundingHistory: 20, userFills: 20, recentTrades: 20, metaAndAssetCtxs: 20, spotMetaAndAssetCtxs: 20 };
const hlInfo = (body, opts = {}) => postJson('https://api.hyperliquid.xyz/info', body, { weight: HL_WEIGHT[body && body.type] || 2, ...opts });

function stats() {
  const out = {};
  for (const [host, b] of buckets) { refill(b); out[host] = { ...b.stats, budgetLeft: Math.round(b.tokens), perMin: b.cfg.perMin, active: b.active, blockedUntil: b.blockedUntil }; }
  return out;
}

// Tests can override host limits.
function configureHost(host, cfg) { HOSTS[host] = { ...(HOSTS[host] || HOSTS.default), ...cfg }; buckets.delete(host); }

module.exports = { request, getJson, postJson, hlInfo, stats, configureHost, HttpError, RESERVE };

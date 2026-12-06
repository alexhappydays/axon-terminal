// Exchange clock offset. The local clock was measured ~1 s behind every venue, which
// makes WS lag look negative and shifts candle buckets, funding hours and order expiry.
// serverNow() = Date.now() + offset, where offset is estimated from the sample with the
// smallest round-trip time (its midpoint is the tightest bound on the true offset).
const SOURCES = [
  { name: 'coinbase', url: 'https://api.exchange.coinbase.com/time', read: (j) => Date.parse(j.iso) },
  { name: 'binanceus', url: 'https://api.binance.us/api/v3/time', read: (j) => j.serverTime },
  { name: 'kraken', url: 'https://api.kraken.com/0/public/Time', read: (j) => j.result.unixtime * 1000, coarse: true },
];

let offset = 0;          // ms to add to Date.now()
let best = null;         // { name, rtt, offset, t }
let samples = [];
let timer = null;

async function sampleOnce(src) {
  const t0 = Date.now();
  const r = await fetch(src.url, { signal: AbortSignal.timeout(5000), headers: { 'User-Agent': 'axon-terminal/0.2' } });
  const t1 = Date.now();
  if (!r.ok) throw new Error(`${src.name} HTTP ${r.status}`);
  const server = src.read(await r.json());
  if (!Number.isFinite(server)) throw new Error(`${src.name} bad time`);
  const rtt = t1 - t0;
  // Kraken reports whole seconds: widen its uncertainty so it only wins when nothing better exists.
  return { name: src.name, rtt: src.coarse ? rtt + 1000 : rtt, offset: server - (t0 + rtt / 2), t: t1 };
}

// Takes a few samples from each source and keeps the minimum-RTT estimate.
async function sync({ rounds = 3 } = {}) {
  const got = [];
  for (let i = 0; i < rounds; i++) {
    const res = await Promise.allSettled(SOURCES.map(sampleOnce));
    for (const r of res) if (r.status === 'fulfilled') got.push(r.value);
  }
  if (!got.length) throw new Error('clock sync failed: no time source reachable');
  got.sort((a, b) => a.rtt - b.rtt);
  best = got[0];
  offset = Math.round(best.offset);
  samples = got.slice(0, 10);
  return status();
}

function start({ everyMs = 15 * 60e3 } = {}) {
  stop();
  const run = () => sync().catch(() => { /* keep last offset; status() reports age */ });
  timer = setInterval(run, everyMs);
  if (timer.unref) timer.unref();
  return sync();
}
function stop() { if (timer) clearInterval(timer); timer = null; }

const serverNow = () => Date.now() + offset;
const toServer = (localMs) => localMs + offset;
function status() { return { offsetMs: offset, source: best?.name || null, rttMs: best?.rtt ?? null, syncedAt: best?.t ?? null, samples: samples.length }; }
// Tests only.
function _setOffset(ms) { offset = ms; }

module.exports = { sync, start, stop, serverNow, toServer, status, _setOffset };

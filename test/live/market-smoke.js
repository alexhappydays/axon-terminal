// Live smoke test for the market-data layer (network required; not part of `node --test`).
//   node test/live/market-smoke.js [seconds=60]
// Runs MarketHub against the real venues in a temporary data folder and prints: boot steps, feed
// states, message rates, lag p50 after clock correction, BTC/ETH/SOL cross-venue basis in bps, a 5 s
// candle series built from live Hyperliquid trades (checked against the trades themselves), and a
// history probe per venue/timeframe.
const fs = require('fs');
const os = require('os');
const path = require('path');
const clock = require('../../engine/net/clock');
const http = require('../../engine/net/http');
const { MarketHub } = require('../../engine/market/hub');
const { bucketStart } = require('../../engine/market/candles');

const secs = Number(process.argv[2] || 60);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-market-smoke-'));
const t0 = Date.now();
const ts = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;
const logs = [];
const hub = new MarketHub({ dir, log: (lvl, msg) => { logs.push(`${lvl} ${msg}`); if (lvl !== 'info') console.log(`  ${ts()} [${lvl}] ${msg}`); } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad = (s, n) => String(s).padEnd(n);
const fmt = (x, d = 2) => (x == null || !Number.isFinite(x) ? 'n/a' : x.toFixed(d));

(async () => {
  console.log(`MarketHub live smoke, ${secs} s, data dir ${dir}`);
  hub.on('boot', (e) => console.log(`  ${ts()} boot ${pad(e.step, 15)} ${pad(e.status, 8)} ${e.detail}`));
  let midsEvents = 0, midsCoins = 0, ctxEvents = 0, feedsEvents = 0;
  hub.on('mids', (m) => { midsEvents++; midsCoins += Object.keys(m).length; });
  hub.on('ctx', () => ctxEvents++);
  hub.on('feeds', () => feedsEvents++);

  await hub.start();
  console.log(`  ${ts()} start() resolved`);
  hub.focus(['BTC', 'ETH', 'SOL']);
  hub.watchSpot(['BTC', 'ETH', 'SOL']);

  // Live 5 s bars from Hyperliquid trades, and the raw trades to verify them.
  const bars5 = []; const forming = { n: 0 };
  const hlTrades = [];
  const unT = hub.subscribeTrades('hl:BTC', (tr) => hlTrades.push(tr));
  const un5 = hub.subscribe('hl:BTC', '5s', (b) => { if (b.closed) bars5.push(b); else forming.n++; });
  const cbBars = []; const unCb = hub.subscribe('cb:BTC-USD', '1m', (b) => cbBars.push(b));
  let books = 0, lastBook = null; const unBook = hub.watchBook('kr:BTC/USD', (b) => { books++; lastBook = b; });
  // Other books: Hyperliquid l2Book (cadence matters for the risk engine's depth check), Coinbase
  // level2_batch (public), Binance.US partial depth.
  const bk = { hl: { n: 0, last: null, ts: [] }, cb: { n: 0, last: null, ts: [] }, bus: { n: 0, last: null, ts: [] } };
  const unBooks = [['hl', 'hl:BTC'], ['cb', 'cb:BTC-USD'], ['bus', 'bus:BTCUSD']].map(([v, k]) => hub.watchBook(k, (b) => { bk[v].n++; bk[v].last = b; bk[v].ts.push(b.t); }));

  await sleep(secs * 1000);

  console.log('\nFeeds (state, msgs, rate msg/s over 10 s, lag p50/p90 ms after clock correction, reconnects, last error)');
  for (const f of hub.feeds()) console.log(`  ${pad(f.id, 16)} ${pad(f.kind, 5)} ${pad(f.state, 10)} msgs ${pad(f.msgs, 7)} rate ${pad(fmt(f.rate, 1), 6)} lag p50 ${pad(f.lagMs ?? 'n/a', 5)} p90 ${pad(f.lagP90Ms ?? 'n/a', 5)} reconn ${f.reconnects} ${f.lastError ? 'err: ' + f.lastError : ''}${f.offsetMs != null ? ` offset ${f.offsetMs} ms` : ''}${f.checksumOk != null ? ` checksum ok ${f.checksumOk} fail ${f.checksumFail}` : ''}${f.outOfOrder != null ? ` outOfOrder ${f.outOfOrder} gaps ${f.tradeGaps}` : ''}`);
  console.log(`  events: mids ${midsEvents} (${(midsEvents / secs).toFixed(2)}/s, ${midsCoins} coin updates), ctx ${ctxEvents}, feeds ${feedsEvents}`);

  console.log('\nCross-venue basis vs Hyperliquid perp mid (USD-converted with live stablecoin rates)');
  for (const a of ['BTC', 'ETH', 'SOL']) {
    const b = hub.basis(a);
    console.log(`  ${a}: HL ${b.refPx} USDC (${fmt(b.refUsd)} USD)${b.stale ? ' STALE' : ''}`);
    for (const s of b.spreads) console.log(`     ${pad(s.v, 4)} ${pad(s.market, 9)} ${pad(s.quote, 5)} px ${pad(s.px, 12)} usd ${pad(fmt(s.usdPx), 12)} ${pad(fmt(s.bps), 8)} bps${s.converted ? '' : ' (unconverted)'}${s.stale ? ' STALE' : ''}`);
  }
  const fx = hub.basis('BTC').fx;
  console.log(`  FX: USDT ${fmt(fx.USDT?.rate, 5)} (${fx.USDT?.src}), USDC ${fmt(fx.USDC?.rate, 5)} (${fx.USDC?.src})`);

  console.log('\nHyperliquid BTC 5 s bars built live from trades (closed bars; checked against the raw trades)');
  let mismatches = 0;
  const store = hub.candles.feeds.get('hl:BTC').store; // deduplicated trades (WS snapshot + live)
  for (const b of bars5) {
    const tr = store.range(b.t, b.t + 5000);
    void bucketStart;
    const o = tr[0]?.p, c = tr[tr.length - 1]?.p, v = tr.reduce((s, x) => s + x.q, 0);
    const h = Math.max(...tr.map((x) => x.p)), l = Math.min(...tr.map((x) => x.p));
    const ok = tr.length === b.n && o === b.o && c === b.c && h === b.h && l === b.l && Math.abs(v - b.v) < 1e-9;
    if (!ok) mismatches++;
  }
  for (const b of bars5.slice(-12)) console.log(`  ${new Date(b.t).toISOString().slice(11, 19)} o ${b.o} h ${b.h} l ${b.l} c ${b.c} v ${b.v} n ${b.n} buyV ${b.buyV}`);
  const s5 = un5.status();
  console.log(`  closed 5 s bars ${bars5.length}, forming updates delivered ${forming.n}, trades seen ${hlTrades.length}, mismatches vs raw trades ${mismatches}, lateDropped ${s5.lateDropped}, corrected ${s5.corrected}, gap bars ${s5.gapBars}`);
  const h5 = await hub.history('hl:BTC', '5s', { limit: 500 });
  console.log(`  history('hl:BTC','5s'): ${h5.bars.length} bars; note: ${h5.note}`);

  console.log(`\nCoinbase BTC-USD 1m live (REST candles + trades): ${cbBars.length} updates, last ${JSON.stringify(cbBars[cbBars.length - 1] || null)}; status ${JSON.stringify(unCb.status())}`);
  console.log(`Kraken BTC/USD book: ${books} throttled updates, last spread ${fmt(lastBook?.spreadBps)} bps, imbalance ${fmt(lastBook?.imbalance)}, verified ${lastBook?.verified}`);
  for (const [v, x] of Object.entries(bk)) {
    const gaps = x.ts.slice(1).map((t, i) => t - x.ts[i]).sort((a, b) => a - b);
    console.log(`${v} book: ${x.n} updates (${(x.n / secs).toFixed(2)}/s), median interval ${gaps.length ? gaps[gaps.length >> 1] : 'n/a'} ms, max ${gaps.length ? gaps[gaps.length - 1] : 'n/a'} ms, levels ${x.last ? x.last.bids.length + '/' + x.last.asks.length : 'n/a'}, spread ${fmt(x.last?.spreadBps)} bps`);
  }
  console.log(`hub.book('BTC') for the risk engine: ${hub.book('BTC') ? 'fresh (' + (hub.now() - hub.book('BTC').r) + ' ms old)' : 'none fresh'}`);
  const rt = await hub.recentTrades('cb:BTC-USD', { limit: 5 });
  console.log(`recentTrades cb:BTC-USD: ${rt.trades.length} trades, coverage from ${new Date(rt.from).toISOString()}, ${rt.note}`);
  // REST backfill / live stream seam per trade feed (contiguous-id venues), and id continuity in the store.
  for (const tf of hub.candles.status().tradeFeeds) {
    const ids = hub.candles.feeds.get(tf.key).store.trades.map((x) => x.id).filter((x) => typeof x === 'number').sort((a, b) => a - b);
    let holes = 0; if (!tf.key.startsWith('hl:')) for (let i = 1; i < ids.length; i++) holes += ids[i] - ids[i - 1] - 1;
    console.log(`trade feed ${tf.key}: ${tf.trades} trades (backfilled ${tf.backfilled}, live ${tf.live}), gaps ${tf.gaps}, seam ${JSON.stringify(tf.seam)}${tf.key.startsWith('hl:') ? '' : `, missing ids in store ${holes}`}`);
  }
  console.log(`mids BTC ${JSON.stringify(hub.mids().BTC)}; ctx BTC src ${hub.ctx().BTC?.src} feed ${hub.ctx().BTC?.feed}`);

  console.log('\nHistory probes');
  const probes = [['hl:BTC', '1m'], ['hl:BTC', '1w'], ['hl:ETH', '1M'], ['cb:BTC-USD', '3m'], ['cb:BTC-USD', '4h'], ['cb:BTC-USD', '30s'], ['kr:BTC/USD', '3m'], ['kr:BTC/USD', '1w'], ['bus:BTCUSD', '1M'], ['bus:BTCUSD', '15s'], ['kr:BTC/USD', '15s'], ['hl:BTC', '1s']];
  for (const [k, tf] of probes) {
    const tq = Date.now();
    try {
      const h = await hub.history(k, tf, { limit: 300 });
      const last = h.bars[h.bars.length - 1];
      console.log(`  ${pad(k, 12)} ${pad(tf, 4)} ${pad(h.bars.length, 4)} bars in ${Date.now() - tq} ms, complete ${h.complete}, more ${h.more}, last closed ${last ? last.closed : 'n/a'} | ${h.note}`);
    } catch (e) { console.log(`  ${pad(k, 12)} ${pad(tf, 4)} ERROR ${e.message}`); }
  }
  const fh = await hub.fundingHistory('BTC', Date.now() - 3 * 864e5);
  console.log(`  fundingHistory BTC 3d: ${fh.length} hourly rows, last ${JSON.stringify(fh[fh.length - 1])}, coveredTo ${new Date(fh.coveredTo).toISOString()} expectedTo ${new Date(fh.expectedTo).toISOString()}`);
  console.log(`  clock ${JSON.stringify(clock.status())}`);
  const hs = http.stats();
  console.log(`  http: ${Object.entries(hs).map(([h, s]) => `${h} ok ${s.ok} retries ${s.retries} 429 ${s.rateLimited} fail ${s.failures}`).join('; ')}`);

  unT(); un5(); unCb(); unBook(); for (const u of unBooks) u();
  hub.stop(); clock.stop();
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`\ndone in ${ts()}; warnings logged: ${logs.filter((l) => !l.startsWith('info')).length}`);
  setTimeout(() => process.exit(0), 200);
})().catch((e) => { console.error('SMOKE FAILED', e); try { hub.stop(); clock.stop(); } catch { /* ignore */ } process.exit(1); });

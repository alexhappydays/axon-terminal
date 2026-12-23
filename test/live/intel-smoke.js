// Live smoke check for Track B (global stats, on-chain, news, whales, calendar, unlocks).
// Runs every source once against the real endpoints, using a throw-away data folder (never the user's),
// and prints counts, newest timestamps and every failure. Exit code 1 if any source failed outright.
//   node test/live/intel-smoke.js [--ws-seconds=60] [--with-bcinfo]
// --with-bcinfo also runs the (opt-in, off by default) blockchain.info failover stream side by side for comparison.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('../../engine/net/http');
const clock = require('../../engine/net/clock');
const { GlobalStats } = require('../../engine/market/global');
const { OnChain } = require('../../engine/market/onchain');
const { News } = require('../../engine/intel/news');
const { Whales } = require('../../engine/intel/whales');
const { Calendar } = require('../../engine/intel/calendar');
const { Unlocks } = require('../../engine/intel/unlocks');

const WITH_BCINFO = process.argv.includes('--with-bcinfo');
const WS_SECONDS = Number((process.argv.find((a) => a.startsWith('--ws-seconds=')) || '=60').split('=')[1]) || 60;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-intel-smoke-'));
const failures = [];
const logs = [];
const log = (level, msg) => { logs.push(`${level}: ${msg}`); if (level === 'error' || level === 'warn') console.log(`   [${level}] ${msg}`); };
const iso = (t) => (t ? new Date(t).toISOString().replace('.000Z', 'Z') : 'n/a');
const age = (t) => (t ? `${Math.round((clock.serverNow() - t) / 1000)}s ago` : 'n/a');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function step(name, fn) {
  const t0 = Date.now();
  console.log(`\n== ${name}`);
  try { await fn(); console.log(`   (${Date.now() - t0} ms)`); } catch (e) { failures.push(`${name}: ${e.message}`); console.log(`   FAILED: ${e.message}`); }
}

(async () => {
  console.log(`AXIOM Track B live smoke  ${new Date().toISOString()}  data dir ${dir}`);
  try { const c = await clock.sync({ rounds: 1 }); console.log(`clock offset ${c.offsetMs} ms via ${c.source}`); } catch (e) { console.log(`clock sync failed: ${e.message}`); }
  let globalStats;

  await step('CoinGecko global / markets / categories / 2 sectors', async () => {
    const g = new GlobalStats({ dir, log });
    globalStats = g;
    // Driven through the pollers (as in the app) so the published snapshot's stale flag is checked too.
    for (const p of g.pollers) p.stopped = false;
    const pub = {};
    for (const ev of ['global', 'markets', 'sectors']) g.on(ev, (x) => { pub[ev] = x; });
    const run = async (i) => { const r = await g.pollers[i].runNow(); g.pollers[i].stop(); if (!r.ok) throw new Error(r.error); };
    await run(0);
    const v = g.global();
    console.log(`   global: mcap $${(v.mcapUsd / 1e12).toFixed(3)}T (${v.mcapChgPct24h.toFixed(2)}% 24h), vol $${(v.volUsd24h / 1e9).toFixed(1)}B, BTC dom ${v.btcDom.toFixed(2)}%, ETH dom ${v.ethDom.toFixed(2)}%`);
    console.log(`   updated_at ${iso(v.t)} (${age(v.t)}), stale=${v.stale}, published stale=${pub.global && pub.global.stale}${v.fng ? `, CoinGecko F&G ${v.fng.value} ${v.fng.label}` : ''}`);
    await run(1);
    const m = g.markets();
    console.log(`   markets: ${m.list.length} coins, newest last_updated ${iso(m.t)}; mapped to Hyperliquid: ${Object.keys(g.assetMap()).length}, unmapped ${g.unmapped().length}`);
    const amb = g.unmapped().filter((u) => !/no CoinGecko coin/.test(u.reason));
    if (amb.length) console.log(`   not mapped (ambiguous/price): ${amb.map((u) => `${u.coin} (${u.reason})`).join('; ')}`);
    await run(2);
    const s = g.sectors();
    console.log(`   categories: ${s.all.length} with market cap, newest ${iso(s.t)}; published markets stale=${pub.markets && pub.markets.stale}, sectors stale=${pub.sectors && pub.sectors.stale}`);
    console.log(`   sector-member refresh would start in ${Math.round(g._sectorsDueInMs(Date.now()) / 1000)} s (cached lists: ${Object.keys(g.sectorMembers).length})`);
    const SECT = require('../../engine/market/global').SECTORS;
    // Two sector-membership requests only (the full set is 18 requests spaced 3 s apart).
    for (const id of ['meme-token', 'layer-1']) {
      const r = await http.request({ url: `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&category=${id}&per_page=100&page=1`, timeoutMs: 20000 });
      console.log(`   sector ${id}: ${r.data.length} members (${SECT.includes(id) ? 'in heatmap set' : 'extra'})`);
    }
    for (const t of s.tiles.slice(0, 6)) console.log(`     ${t.id.padEnd(28)} ${t.missing ? 'missing' : `$${(t.mcapUsd / 1e9).toFixed(1)}B ${t.chgPct24h == null ? 'n/a' : t.chgPct24h.toFixed(2) + '%'}`}`);
  });

  await step(`On-chain: mempool.space streams (${WS_SECONDS}s)${WITH_BCINFO ? ' + blockchain.info comparison' : ''}, fees, DefiLlama`, async () => {
    const oc = new OnChain({ dir, log, thresholdBtc: 100, allowBlockchainInfo: WITH_BCINFO, getPrice: () => {
      const m = globalStats && globalStats.markets();
      const btc = m && m.list.find((c) => c.id === 'bitcoin');
      return btc ? { p: btc.priceUsd, t: btc.t, src: 'CoinGecko' } : null;
    } });
    const items = [];
    oc.on('onchain', (i) => items.push(i));
    // The app's sockets (mempool.space tx + blocks); with --with-bcinfo the failover stream runs alongside for comparison.
    oc.mpBlocks.start(); oc.mpTx.start();
    if (oc.bcinfo) oc.bcinfo.start();
    let maxBc = 0, maxMp = 0;
    const OCm = require('../../engine/market/onchain');
    if (oc.bcinfo) oc.bcinfo.on('message', (m) => { const tx = OCm.normBcinfo(m); if (tx) maxBc = Math.max(maxBc, OCm.analyzeTx(tx).movedBtc); });
    const pub = {};
    for (const ev of ['fees', 'stablecoins', 'tvl']) oc.on(ev, (x) => { pub[ev] = x; });
    const run = async (i) => { oc.pollers[i].stopped = false; const r = await oc.pollers[i].runNow(); oc.pollers[i].stop(); if (!r.ok) throw new Error(r.error); };
    oc.mpTx.on('message', (m) => { for (const tx of (m['mempool-transactions'] && m['mempool-transactions'].added) || []) maxMp = Math.max(maxMp, OCm.analyzeTx(OCm.normMempool(tx)).movedBtc); });
    await run(0);
    await sleep(WS_SECONDS * 1000);
    const st = oc.status();
    for (const f of st.feeds.filter((x) => x.kind === 'ws')) console.log(`   ${f.name}: state ${f.state}, msgs ${f.msgs}, rate ${f.rate}/s, reconnects ${f.reconnects}${f.lastError ? `, lastError ${f.lastError}` : ''}`);
    console.log(`   tx source ${st.txSource}; failover ${st.failover}`);
    console.log(`   txs scanned: mempool.space ${st.txsScanned.mempool}${oc.bcinfo ? `, blockchain.info ${st.txsScanned.bcinfo}` : ''}; largest moved: mempool ${maxMp.toFixed(2)} BTC${oc.bcinfo ? `, bcinfo ${maxBc.toFixed(2)} BTC` : ''}`);
    console.log(`   large (>=100 BTC moved) items: ${items.filter((i) => i.kind === 'btc-transfer').length}`);
    for (const i of items.filter((x) => x.kind === 'btc-transfer').slice(0, 5)) console.log(`     ${iso(i.t)} ${i.summary}${i.valueUsd ? ` ~$${(i.valueUsd / 1e6).toFixed(1)}M` : ''}  ${i.link}`);
    const fees = oc.fees();
    console.log(`   fees: fastest ${fees.fastestFee}, 30m ${fees.halfHourFee}, 1h ${fees.hourFee} sat/vB; tip ${fees.tipHeight} (tip via ${oc.tip && oc.tip.src}); published stale=${pub.fees && pub.fees.stale}`);
    if (oc.bcinfo && st.txsScanned.bcinfo === 0) failures.push('blockchain.info stream delivered no transactions');
    if (st.txsScanned.mempool === 0) failures.push('mempool.space stream delivered no transactions');
    await run(1);
    const s = oc.stablecoins();
    const f = (r) => `$${(r.usd / 1e9).toFixed(2)}B (24h ${r.chg24hUsd >= 0 ? '+' : ''}${(r.chg24hUsd / 1e6).toFixed(0)}M, 7d ${r.chg7dUsd >= 0 ? '+' : ''}${(r.chg7dUsd / 1e6).toFixed(0)}M)`;
    console.log(`   stablecoins (DefiLlama, ${s.timeBasis} ${iso(s.t || s.fetchedAt)}, published stale=${pub.stablecoins && pub.stablecoins.stale}): total ${f(s.total)}; USDT ${f(s.USDT)}; USDC ${f(s.USDC)}`);
    await run(2);
    const tv = oc.chainTvl();
    console.log(`   chain TVL (${tv.timeBasis} ${iso(tv.t || tv.fetchedAt)}, published stale=${pub.tvl && pub.tvl.stale}): ${tv.rows.length} chains, ${tv.failed.length} failed`);
    for (const r of tv.rows.slice(0, 6)) console.log(`     ${r.chain.padEnd(16)} $${(r.tvlUsd / 1e9).toFixed(2)}B  1d ${r.chg1dPct == null ? 'n/a' : r.chg1dPct.toFixed(2) + '%'} vs ${r.base1d && r.base1d.date}  7d ${r.chg7dPct == null ? 'n/a' : r.chg7dPct.toFixed(2) + '%'}`);
    console.log(`   on-chain items emitted: ${items.length} (${[...new Set(items.map((i) => i.kind))].join(', ') || 'none'})`);
    oc.stop();
  });

  await step('Hyperliquid whales (leaderboard + clearinghouseState)', async () => {
    const w = new Whales({ dir, log });
    let published = null;
    w.on('whales', (x) => { published = x; });
    w.poller.stopped = false;
    const r = await w.poller.runNow();
    w.poller.stop();
    if (!r.ok) throw new Error(r.error);
    const v = w.view();
    console.log(`   published view stale=${published && published.stale}`);
    console.log(`   leaderboard rows ${w.leaders.rows}, tracked ${w.leaders.list.length}; coverage ${v.coverage.ok}/${v.coverage.total}${v.coverage.failed.length ? ` failed: ${v.coverage.failed.map((f) => f.error).join('; ')}` : ''}`);
    console.log(`   newest snapshot time ${iso(v.t)} (${age(v.t)}); coins with positions ${v.agg.length}; verified liq levels ${Object.values(v.liq).flat().length}`);
    for (const a of v.agg.slice(0, 5)) console.log(`     ${a.coin.padEnd(8)} long $${(a.long / 1e6).toFixed(1)}M short $${(a.short / 1e6).toFixed(1)}M wallets ${a.n}`);
    console.log('   (move detection needs a second poll ~4 min later; covered by tests on two real snapshots)');
  });

  await step('News wires (RSS x7, CryptoPanic, X)', async () => {
    const n = new News({ dir, log, getAssets: () => Object.keys((globalStats && globalStats.assetMap()) || {}) });
    for (const p of n.pollers) { p.stopped = false; await p.runNow(); p.stop(); }
    const st = n.status();
    for (const s of st.sources) {
      const extra = s.disabled || s.configured === false ? s.reason : `items ${s.items ?? 0}, newest published ${iso(s.newestPublishedAt)}, undated ${s.undated ?? 0}${s.lastError ? `, error ${s.lastError}` : ''}`;
      console.log(`   ${s.name.padEnd(17)} tier ${s.tier} ${String(s.state).padEnd(9)} ${extra}`);
      if (s.state === 'down') failures.push(`news ${s.name}: ${s.lastError}`);
    }
    const intel = n.intel(500);
    const vs = {}; for (const i of intel) vs[i.meta.verification.status] = (vs[i.meta.verification.status] || 0) + 1;
    console.log(`   articles ${st.articles}, story clusters ${intel.length}, multi-outlet clusters ${intel.filter((i) => i.meta.outlets.length > 1).length}`);
    console.log(`   verification (heuristic): ${JSON.stringify(vs)}`);
    await n.scoreChain;
    console.log(`   scorer: ${n.status().scorer}; newest story ${iso(intel[0] && intel[0].t)}: ${intel[0] && intel[0].title}`);
    n.stop();
  });

  await step('Calendar (Nasdaq earnings 13 days, Forex Factory week)', async () => {
    const c = new Calendar({ dir, log });
    await c.runOnce();
    const s = c.snapshot();
    const by = {}; for (const d of s.days) by[d.status] = (by[d.status] || 0) + 1;
    console.log(`   earnings days: ${JSON.stringify(by)}; reports total ${s.days.reduce((a, d) => a + (d.total || 0), 0)}`);
    for (const d of s.days.filter((x) => x.status === 'failed')) console.log(`     ${d.date} FAILED ${d.error}`);
    const neg = s.days.flatMap((d) => d.items).filter((r) => (r.epsF != null && r.epsF < 0) || (r.eps != null && r.eps < 0));
    console.log(`   rows with negative EPS (sign kept): ${neg.length}${neg[0] ? `, e.g. ${neg[0].sym} est ${neg[0].epsF} actual ${neg[0].eps}` : ''}`);
    console.log(`   econ: ${s.econ.status}, ${s.econ.items.length} US high/medium events, fetched ${iso(s.econ.fetchedAt)}${s.econ.error ? `, error ${s.econ.error}` : ''}`);
    for (const l of c.upcoming(48)) console.log(`     ${l}`);
    if (s.econ.status === 'failed') failures.push(`econ calendar: ${s.econ.error}`);
  });

  await step('Token unlocks (DefiLlama emissions)', async () => {
    const u = new Unlocks({ dir, log, getCirculating: (coin) => {
      const m = globalStats && globalStats.assetMap()[coin];
      return m && m.circulating ? { value: m.circulating, src: 'CoinGecko circulating supply' } : null;
    } });
    await u.runOnce();
    const v = u.view();
    console.log(`   datasets ok ${Object.keys(u.good).length}/${Object.keys(u.slugs).length}; with upcoming unlocks ${v.events.filter((e) => !e.none).length}; failed ${v.failed.length}`);
    for (const f of v.failed) console.log(`     FAILED ${f.coin} (${f.slug}): ${f.error}`);
    for (const e of v.events.filter((x) => !x.none).slice(0, 6)) console.log(`     ${e.coin.padEnd(6)} ${e.pct30 == null ? 'n/a' : e.pct30.toFixed(2) + '%'} in 30d, biggest ${iso(e.cliffT).slice(0, 10)} (${e.cliffPct == null ? 'n/a' : e.cliffPct.toFixed(2) + '%'}) basis: ${e.denominator && e.denominator.basis}`);
    const hype = v.events.find((e) => e.coin === 'HYPE');
    console.log(`   HYPE: ${hype ? (hype.none ? hype.note : `${hype.pct30.toFixed(2)}% in 30d`) : 'dataset missing'}`);
  });

  console.log('\n== http.js per-host stats');
  for (const [h, s] of Object.entries(http.stats())) console.log(`   ${h.padEnd(34)} req ${s.requests} ok ${s.ok} retries ${s.retries} fail ${s.failures} 429 ${s.rateLimited}${s.lastError ? ` last error: ${s.lastError}` : ''}`);
  console.log(`\nwarnings/errors logged: ${logs.filter((l) => /^(warn|error)/.test(l)).length}`);
  console.log(failures.length ? `FAILURES (${failures.length}):\n - ${failures.join('\n - ')}` : 'All sources answered.');
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(failures.length ? 1 : 0);
})();

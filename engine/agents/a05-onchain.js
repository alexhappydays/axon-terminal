'use strict';
// A05 On-Chain Intelligence (~5 min).
//
// Sources: OnChain (mempool.space large BTC transfers, DefiLlama stablecoin supply and chain TVL),
// Whales (Hyperliquid top-wallet positions) and Unlocks. A05 forwards their Intel items (it owns
// kinds 'onchain', 'whale' and unlock 'risk' items) and, each run, turns what changed into
// observations (observed: true) and whale-positioning signals. Optional Claude explanations
// (setting onchainExplain, off by default) are separate objects marked observed: false and never
// alter the observed items.
const { ONCHAIN_SYSTEM, ONCHAIN_SCHEMA } = require('./prompts');
const { forwardIntel } = require('./a01-market');

const r2 = (x) => Math.round(x * 100) / 100;
const usdM = (x) => `$${(x / 1e6).toFixed(1)}M`;
const errMsg = (e) => String((e && e.message) || e || 'unknown error').slice(0, 200);

function create(ctx) {
  const now = () => ctx.clock.serverNow();
  const st = { lastMoveT: 0, lastTxT: 0, bias: new Map(), stableKey: null, feedState: new Map(), explained: new Set(), explanations: [] };
  for (const src of [ctx.onchain, ctx.whales, ctx.unlocks]) if (src && typeof src.on === 'function') src.on('intel', (items) => forwardIntel(ctx, items, 'onchain'));
  const settings = () => { try { return ctx.settings() || {}; } catch { return {}; } };

  function feedChange(t, id, name, state, err) {
    const prev = st.feedState.get(id);
    st.feedState.set(id, state);
    if (prev && prev !== state) t.observe({ summary: `${name} is now ${state}${err ? ` (${String(err).slice(0, 120)})` : ''}`, observed: true, source: name });
  }

  async function explain(t, items) {
    if (!ctx.llm || !ctx.llm.ready) return 'explanations off: no Claude API key';
    const s = ctx.llm.status();
    if (s.spend && s.spend.callsOff) return 'explanations off: Claude calls are off (daily spend cap is $0)';
    if (s.spend && s.spend.capReached) return 'explanations off: daily Claude spend cap reached';
    const { json, record } = await ctx.llm.call({ role: 'analysis', system: ONCHAIN_SYSTEM, schema: ONCHAIN_SCHEMA, user: { items }, effort: 'low', maxTokens: 3000, agent: 'A05', purpose: 'onchain-explain', runId: t.runId, signal: t.signal });
    if (record) t.trackLLM({ model: record.model || record.modelRequested, inTok: record.usage ? record.usage.inTok : 0, outTok: record.usage ? record.usage.outTok : 0, usd: record.usd });
    const ids = new Set(items.map((i) => i.id));
    let n = 0;
    for (const r of (json && json.items) || []) {
      if (!r || !ids.has(r.id) || typeof r.text !== 'string') continue;
      const ex = { id: `ex:${r.id}`, refId: r.id, text: r.text.slice(0, 400), agent: 'A05', by: record ? record.model : null, confidence: Math.max(0, Math.min(1, Number(r.confidence) || 0)), t: now(), observed: false };
      st.explanations.unshift(ex);
      t.observe({ summary: `Explanation (AI inference) of ${r.id}: ${ex.text}`, observed: false, source: ex.by || 'Claude' });
      n++;
    }
    st.explanations.length = Math.min(st.explanations.length, 100);
    return `${n} explanation(s)`;
  }

  async function run(t) {
    const T = now();
    const parts = [];
    const toExplain = [];

    // Whales: positioning bias and moves.
    if (ctx.whales) {
      t.step('whale positioning');
      const ws = ctx.whales.status();
      feedChange(t, 'whales', 'Hyperliquid top-wallet poller', ws.state, ws.lastError);
      const v = ctx.whales.view();
      if (!v.t) parts.push('no whale snapshot yet');
      else {
        const ageMin = Math.round((T - v.t) / 60e3);
        let nSig = 0;
        // Never signal from a stale snapshot (and do not advance the baseline from one either).
        for (const a of v.stale ? [] : v.agg || []) {
          const tot = a.long + a.short;
          if (tot < 5e6 || a.bias == null) continue;
          const cls = a.bias >= 0.6 ? 'long' : a.bias <= -0.6 ? 'short' : 'neutral';
          const prev = st.bias.get(a.coin);
          st.bias.set(a.coin, cls);
          if (prev === cls || (!prev && cls === 'neutral')) continue;
          t.emitSignal({
            // AG-08: a heuristic score, not a probability: 0.3 plus up to 0.3 for the size of the bias,
            // scaled down when fewer than 10 positions back it (a handful of wallets is thin evidence).
            asset: a.coin, dir: cls, confidence: cls === 'neutral' ? 0.3 : whaleConfidence(a.bias, a.n), horizon: '1-3d',
            summary: `Top Hyperliquid wallets ${cls === 'neutral' ? 'no longer one-sided' : `net ${cls}`} on ${a.coin}: bias ${r2(a.bias)} (${usdM(a.long)} long vs ${usdM(a.short)} short, ${a.n} position(s))`,
            evidence: [`Hyperliquid clearinghouseState of ${v.coverage ? `${v.coverage.ok}/${v.coverage.total}` : '?'} tracked wallets, snapshot ${ageMin} min old`, 'tracked wallets are the top of the 30-day PnL leaderboard plus user-added addresses; positioning is not a forecast', `confidence is a heuristic score of the bias size${Number(a.n) < 10 ? `, reduced because only ${a.n} position(s) back it` : ''}; it is not a probability`],
          });
          nSig++;
        }
        const moves = (v.events || []).filter((e) => e.t > st.lastMoveT).sort((a, b) => a.t - b.t);
        for (const e of moves) {
          if (e.usd >= 1e6) {
            t.observe({ asset: e.coin, summary: `Whale ${e.kind} ${e.side} ${e.coin}: ${usdM(e.usd)} changed${e.posUsd != null ? `, position now ${usdM(e.posUsd)}` : ''}`, evidence: [`wallet ${String(e.addr).slice(0, 10)}…${e.rank ? ` rank ${e.rank}` : ''}`, `between snapshots ${new Date(e.prevT).toISOString().slice(11, 19)} and ${new Date(e.t).toISOString().slice(11, 19)} UTC`], observed: true, source: 'Hyperliquid clearinghouseState' });
            if (!st.explained.has(e.id)) toExplain.push({ id: e.id, kind: 'whale-move', coin: e.coin, move: e.kind, side: e.side, prevSide: e.prevSide || null, changedUsd: e.usd, positionUsd: e.posUsd, leverage: e.lev || null });
          }
          st.lastMoveT = Math.max(st.lastMoveT, e.t);
        }
        parts.push(`whales: ${(v.agg || []).length} coins aggregated (${ageMin} min old${v.stale ? ', STALE' : ''}), ${moves.length} new move(s), ${nSig} signal(s)`);
      }
    }

    // On-chain: large BTC transfers and stablecoin supply.
    if (ctx.onchain) {
      t.step('on-chain flows');
      const os = ctx.onchain.status();
      for (const f of os.feeds || []) feedChange(t, `oc:${f.id}`, f.name || f.id, f.state, f.lastError);
      const txs = ctx.onchain.items(200, 'btc-transfer').filter((i) => i.t > st.lastTxT);
      if (txs.length) {
        const btc = txs.reduce((a, x) => a + (Number(x.valueNative) || 0), 0);
        const big = txs.filter((x) => x.valueNative >= 500);
        t.observe({ asset: 'BTC', summary: `${txs.length} BTC transfer(s) ≥ ${os.thresholdBtc} BTC since the last check, ${Math.round(btc).toLocaleString('en-US')} BTC in total${big.length ? `; largest ${Math.round(Math.max(...big.map((x) => x.valueNative)))} BTC` : ''}`, evidence: [`source ${os.txSource}`, `addresses: ${os.labels}`], observed: true, source: os.txSource });
        for (const x of big.slice(0, 3)) if (!st.explained.has(x.id)) toExplain.push({ id: x.id, kind: 'btc-transfer', btc: x.valueNative, usd: x.valueUsd, summary: x.summary });
        st.lastTxT = Math.max(st.lastTxT, ...txs.map((x) => x.t));
      }
      const sc = ctx.onchain.stablecoins();
      if (sc && sc.total && sc.total.chg24hUsd != null && !sc.stale) {
        const key = Math.round(sc.total.chg24hUsd / 1e8);
        if (key !== st.stableKey) {
          st.stableKey = key;
          t.observe({ summary: `Stablecoin supply ${sc.total.chg24hUsd >= 0 ? '+' : '-'}$${(Math.abs(sc.total.chg24hUsd) / 1e9).toFixed(2)}B over 24h to $${(sc.total.usd / 1e9).toFixed(1)}B`, evidence: [`DefiLlama stablecoins (${sc.timeBasis || 'fetch time'})`], observed: true, source: 'DefiLlama' });
        }
      }
      parts.push(`on-chain: ${txs.length} new large BTC transfer(s), tx source ${os.txSource}`);
    }

    if (settings().onchainExplain === true && toExplain.length) {
      t.step('explanations (AI inference)');
      for (const x of toExplain) st.explained.add(x.id);
      try { parts.push(await explain(t, toExplain.slice(0, 6))); } catch (e) { parts.push(`explanations failed: ${errMsg(e)}`); ctx.log('onchain', 'warn', `on-chain explanations failed: ${errMsg(e)}`); }
    }
    if (st.explained.size > 3000) st.explained = new Set([...st.explained].slice(-1500));
    if (!parts.length) throw new Error('no on-chain or whale source is connected');
    return parts.join('; ');
  }

  return {
    def: {
      id: 'A05', key: 'onchain', name: 'On-Chain Intelligence', llm: true,
      role: 'Large BTC transfers, stablecoin supply, chain TVL, token unlocks and Hyperliquid top-wallet positioning; observed facts kept separate from AI explanations.',
      sources: ['mempool.space', 'DefiLlama (stablecoins, TVL, emissions)', 'Hyperliquid clearinghouseState (top wallets)', 'Claude explanations (optional, observed: false)'],
      freqMs: 5 * 60e3, minFreqMs: 60e3, run,
    },
    explanations: () => st.explanations.slice(),
  };
}

// AG-08: whale-positioning confidence. bias = (long - short) / (long + short) over the tracked
// wallets, n = positions behind it. Capped at 0.6 and weighted by n / 10 below ten positions.
function whaleConfidence(bias, n) {
  const b = Math.min(1, Math.abs(Number(bias) || 0));
  const w = Number.isFinite(Number(n)) ? Math.max(0, Math.min(1, Number(n) / 10)) : 1;
  return r2(Math.min(0.6, 0.3 + 0.3 * b * w));
}

module.exports = { create, whaleConfidence };

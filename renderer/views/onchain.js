// ON-CHAIN (F3): large BTC transactions, stablecoin supply, chain TVL and Hyperliquid whale moves.
// Source: the engine's OnChain module (blockchain.info / mempool.space streams, DefiLlama) and the whale
// tracker. Observed facts and AI-inferred explanations are kept visually separate: inferred text is
// dashed/magenta, badged INFERRED, attributed to its agent with confidence, and is never mixed into
// the observed rows. Addresses are "unlabelled" unless the engine supplies a label with its public source.
import { h, mountKids, setText, fmtNum, fmtPct, fmtBig, fmtAge, fmtTime, bus, state, invoke, select, registerView, perFrame, logo } from '../ui/core.js';

// =====================================================================================
// Pure helpers (exported for tests)
// =====================================================================================

// DATA-TVL-CAVEAT: what a chain TVL change can and cannot tell. It must not point at price alone:
// one protocol's withdrawals can move a whole chain (measured on Bitcoin: one staking protocol).
// The footer is one line: the short text is shown, the full one is its tooltip.
export const TVL_FOOT_SHORT = 'Cause not shown: price, flows or a single protocol. DeFi only (no CEX/bridges).';
export const TVL_FOOT = 'USD TVL of a chain moves with token prices, with deposits and withdrawals, and with single protocols: one large protocol leaving can move a whole chain. This table does not break the cause down. DefiLlama chain TVL counts DeFi protocols only, not exchange or bridged balances, so it is not a measure of flows in the coin of the chain.';

// Splits the on-chain snapshot into observed items by kind and inferred explanations keyed by the
// item they explain (refId). Anything flagged observed:false is inference even inside an observed list.
export function splitObserved(snap) {
  const byKind = { transfer: [], stable: [], tvl: [], other: [] };
  const inferred = new Map(), unlinked = [];
  const seen = new Set();
  for (const it of [...(snap?.items || []), ...(snap?.transfers || [])]) {
    if (!it) continue;
    if (it.observed === false) {
      if (!it.refId) unlinked.push(it);
      else { if (!inferred.has(it.refId)) inferred.set(it.refId, []); inferred.get(it.refId).push(it); }
      continue;
    }
    if (it.id && seen.has(it.id)) continue;
    if (it.id) seen.add(it.id);
    const k = it.kind === 'btc-transfer' || it.kind === 'transfer' ? 'transfer' : it.kind === 'stablecoin-supply' ? 'stable' : it.kind === 'chain-tvl' ? 'tvl' : 'other';
    byKind[k].push(it);
  }
  for (const e of snap?.explanations || []) {
    if (!e) continue;
    const ref = e.refId || e.ref || null;
    if (ref) { if (!inferred.has(ref)) inferred.set(ref, []); inferred.get(ref).push({ ...e, observed: false }); } else unlinked.push({ ...e, observed: false });
  }
  for (const k of Object.keys(byKind)) byKind[k].sort((a, b) => (b.t || 0) - (a.t || 0));
  return { ...byKind, inferred, unlinked };
}

// Address display: a label only when it carries its public source; otherwise "unlabelled" + short address.
export function addrText(a) {
  if (!a) return 'unlabelled';
  if (typeof a === 'string') return a === 'unlabelled' ? a : `${a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a}`;
  if (a.label && a.label.label && a.label.source) return `${a.label.label} (${a.label.source})`;
  const s = a.addr ? (a.addr.length > 14 ? `${a.addr.slice(0, 6)}…${a.addr.slice(-4)}` : a.addr) : 'non-standard';
  return `${s} · unlabelled`;
}

// Feed rows for the status strip: OnChain.status().feeds (Feed status shape) plus the whale tracker.
export function sourceRows(snap, whales, now = Date.now()) {
  const rows = (snap?.status?.feeds || []).filter((f) => f && f.state !== 'stopped').map((f) => ({ id: f.id, name: f.name, state: f.state, lastMsgAt: f.lastMsgAt || null, lastError: f.lastError || null, age: f.lastMsgAt ? now - f.lastMsgAt : null }));
  if (whales) rows.push({ id: 'whales', name: 'Hyperliquid top wallets', state: whales.stale ? 'stale' : whales.t ? 'live' : 'connecting', lastMsgAt: whales.t || null, lastError: whales.coverage?.failed?.length ? `${whales.coverage.failed.length} wallet(s) failed` : null, age: whales.t ? now - whales.t : null });
  return rows;
}

// =====================================================================================
// View
// =====================================================================================
const V = { visible: false, dirty: true, els: {}, timer: null };

function panel(title, { cls = '', tools = null } = {}) {
  const meta = h('span.vp-meta'), body = h('div.vp-b');
  const el = h(`section.vp${cls ? '.' + cls : ''}`, h('header.vp-h', h('span.vp-t', title), meta, tools ? h('span.vp-tools', tools) : null), body);
  return { el, body, meta };
}
const td = (text, c = '') => h(`td${c ? '.' + c.split(' ').filter(Boolean).join('.') : ''}`, text);
const cls = (v) => (v > 0 ? 'up' : v < 0 ? 'dn' : '');
const badge = (observed) => (observed ? h('span.vbadge.obs', { title: 'Observed: read directly from a public source' }, 'OBSERVED') : h('span.vbadge.inf', { title: 'Inferred: an AI explanation, not a verified fact' }, 'INFERRED'));
const signedBig = (v) => (v == null || !Number.isFinite(v) ? '—' : `${v >= 0 ? '+' : '−'}$${fmtBig(Math.abs(v))}`);
const openLink = (url) => { if (/^https:\/\//i.test(String(url || ''))) invoke('open:external', String(url)).catch(() => {}); };

function inferredBlock(list) {
  return list.map((e) => h('div.oc-inf', badge(false), ' ', e.text || e.summary || e.title || '',
    h('span.oc-inf-meta', `${e.agent ? e.agent + ' · ' : ''}${e.confidence != null ? `confidence ${Math.round(e.confidence * 100)}% · ` : ''}${fmtTime(e.t)} UTC`)));
}

function mount(root) {
  const wrap = h('div.vw.oc');  // own wrapper: never overrides the shell's show/hide of the section
  root.appendChild(wrap);
  const legend = h('span.oc-legend', badge(true), h('span', 'fact read from a public source'), badge(false), h('span', 'AI explanation (agent, confidence), not verified'));
  const body = h('div.vw-body');
  mountKids(wrap, h('div.vw-bar', h('span.vw-code', 'CHAIN'), h('span.vw-title', 'On-chain'), h('span.vw-note', legend)), body);
  const pane = h('div.vw-pane.on.oc-grid');
  body.appendChild(pane);

  const status = h('section.vp.oc-status', h('div.vstats'));
  const tx = panel('Large BTC transactions', { cls: 'oc-tx' });
  const txb = h('tbody');
  tx.body.appendChild(h('table.vt', h('thead', h('tr', h('th', 'Seen UTC'), h('th', ''), h('th', 'BTC moved'), h('th', 'USD'), h('th.l', 'Transaction'), h('th.l', 'From → to'), h('th', 'Status'))), txb));
  txb.addEventListener('click', (e) => { const a = e.target.closest('[data-link]'); if (a) { e.preventDefault(); openLink(a.dataset.link); } });
  const txFoot = h('div.vp-foot');
  tx.el.appendChild(txFoot);

  const wh = panel('Hyperliquid whale moves', { cls: 'oc-wh' });
  const whb = h('tbody');
  wh.body.appendChild(h('table.vt', h('thead', h('tr', h('th', 'Time UTC'), h('th', ''), h('th.l', 'Move'), h('th', 'Perp'), h('th', 'Notional'), h('th', 'Wallet'))), whb));
  whb.addEventListener('click', (e) => { const tr = e.target.closest('tr[data-asset]'); if (tr) select(tr.dataset.asset); });

  const st = panel('Stablecoin supply', { cls: 'oc-st' });
  const stKv = h('div.vstats');
  const stb = h('tbody');
  st.body.append(stKv, h('table.vt', h('thead', h('tr', h('th', 'Asset'), h('th', 'Circulating'), h('th', '24h'), h('th', '24h $'), h('th', '7d'), h('th', '7d $'))), stb));

  const ch = panel('Chain TVL', { cls: 'oc-ch' });
  const chb = h('tbody');
  ch.body.appendChild(h('table.vt', h('thead', h('tr', h('th', 'Chain'), h('th', 'TVL'), h('th', '1d'), h('th', '7d'), h('th', 'vs close of'))), chb));
  // DATA-TVL-CAVEAT: do not point at price alone; a single protocol's outflow can move a chain.
  const chFoot = h('div.vp-foot', { title: TVL_FOOT }, TVL_FOOT_SHORT);
  ch.el.appendChild(chFoot);

  const ev = panel('Supply & TVL events', { cls: 'oc-ev' });
  const evb = h('tbody');
  ev.body.appendChild(h('table.vt', h('thead', h('tr', h('th', 'Time UTC'), h('th', ''), h('th.l', 'Observation'))), evb));

  pane.append(status, tx.el, wh.el, st.el, ch.el, ev.el);
  V.els = { status: status.firstChild, tx, txb, txFoot, wh, whb, st, stKv, stb, ch, chb, ev, evb };

  const mark = () => { V.dirty = true; if (V.visible) schedule(); };
  bus.on('onchain', mark);
  bus.on('whales', mark);
}
const schedule = perFrame(() => { if (V.visible && V.dirty) { V.dirty = false; try { render(); } catch (e) { console.error('[onchain]', e); } } });
// show() can be called again while visible (same F-key or topbar button): never stack timers.
function show() {
  V.visible = true; V.dirty = true; schedule();
  clearInterval(V.timer);
  V.timer = setInterval(() => { V.dirty = true; schedule(); }, 5000);
}
function hide() { V.visible = false; clearInterval(V.timer); V.timer = null; }

function render() {
  const E = V.els, now = Date.now(), snap = state.onchain, w = state.whales;
  const S = snap?.status || {};
  // ---- status strip
  const srcs = sourceRows(snap, w, now);
  const cell = (k, v, sub, c = '') => h('div.vstat', h('span', k), h(`b${c ? '.' + c : ''}`, v), h('small', sub || ''));
  const fees = snap?.fees;
  mountKids(E.status,
    srcs.length ? srcs.map((s) => h('div.vstat', { title: s.lastError || '' }, h('span', s.name), h('b', { style: { fontSize: '12px' } }, h(`i.vdot.${s.state}`), String(s.state).toUpperCase()),
      h('small', { class: s.lastError && s.state !== 'live' ? 'dn' : '' }, s.lastError && s.state !== 'live' ? s.lastError : s.lastMsgAt ? `last ${fmtAge(s.lastMsgAt, now)} ago` : 'no data yet')))
      : cell('On-chain sources', 'WAITING', 'no on-chain snapshot from the engine yet'),
    snap ? cell('Large-tx stream', S.txSource || '—', `${fmtNum((S.txsScanned?.bcinfo || 0) + (S.txsScanned?.mempool || 0), 0)} unconfirmed txs scanned`) : null,
    fees ? cell('BTC fees', `${fees.fastestFee} sat/vB`, `30m ${fees.halfHourFee} · 1h ${fees.hourFee} · tip ${fees.tip?.height ?? fees.tipHeight ?? '—'}${fees.stale ? ' · STALE' : ''}`, fees.stale ? 'warn' : '') : null);

  const O = splitObserved(snap);
  // ---- large BTC transactions
  const thr = S.thresholdBtc ?? 100;
  const rows = [];
  for (const x of O.transfer.slice(0, 150)) {
    const tid = String(x.txid || x.id || '');
    const fl = x.from || [], tl = x.to || [];
    const from = fl.length ? `${addrText(fl[0])}${fl.length > 1 ? ` +${fl.length - 1}` : ''}` : 'unlabelled';
    const to = tl.length ? `${addrText(tl[0])}${tl.length > 1 ? ` +${tl.length - 1}` : ''}` : 'unlabelled';
    rows.push(h('tr', { title: `${x.summary || ''}\nsource: ${x.source || ''} · time basis: ${x.timeBasis || '—'}${x.price ? ` · USD at ${x.price.src} ${fmtNum(x.price.p, 0)}` : ''}` },
      td(fmtTime(x.t), 'dim'), h('td', badge(true)), td(fmtNum(x.valueNative, 2), 'num hi'), td(x.valueUsd == null ? '—' : `$${fmtBig(x.valueUsd)}`, 'num'),
      h('td.l.mono', x.link ? h('a.oc-link', { href: '#', dataset: { link: x.link }, title: x.link }, `${tid.slice(0, 10)}…${tid.slice(-6)}`) : `${tid.slice(0, 10)}…`),
      h('td.l.mut', { title: [...fl.map(addrText).map((a) => 'from ' + a), ...tl.map((o) => `to ${addrText(o)} ${o.btc != null ? fmtNum(o.btc, 2) + ' BTC' : ''}`)].join('\n') }, `${from} → ${to}`),
      td(x.confirmed ? `block ${x.blockHeight ?? '?'}` : 'mempool', x.confirmed ? 'up' : 'warn')));
    const inf = O.inferred.get(x.id);
    if (inf) rows.push(h('tr.oc-row-inf', h('td', { colspan: 7 }, inferredBlock(inf))));
  }
  mountKids(E.txb, rows.length ? rows : h('tr', h('td', { colspan: 7 }, snap ? `No BTC transaction moving ≥ ${thr} BTC seen yet (${S.txSource || 'stream'} since the tracker started).` : 'Waiting for the on-chain tracker.')));
  setText(E.tx.meta, `≥ ${thr} BTC moved (excludes change back to an input address) · ${O.transfer.length} seen · ${S.pendingConfirm ?? 0} unconfirmed`);
  setText(E.txFoot, `Addresses: ${S.labels || 'unlabelled unless a public label is supplied'}. Exchange attribution is never guessed. Click a txid to open it on mempool.space.`);

  // ---- whales (Hyperliquid positions, observed)
  const evs = (w?.events || []).slice(0, 80);
  const VERB = { open: 'opened', add: 'added', reduce: 'reduced', flip: 'flipped to', close: 'closed' };
  const wRows = [];
  for (const e of evs) {
    wRows.push(h('tr.click', { dataset: { asset: e.coin }, title: e.prevT ? `change seen between snapshots ${fmtTime(e.prevT)} and ${fmtTime(e.t)} UTC${e.liq ? ` · Hyperliquid liquidation price ${e.liq}` : ''}` : '' },
      td(fmtTime(e.t), 'dim'), h('td', badge(true)), td(`${VERB[e.kind] || e.kind} ${e.side}${e.lev ? ` ${e.lev}x` : ''}`, `l ${e.side === 'long' ? 'up' : 'dn'}`), td([logo(e.coin, 12), e.coin], 'sym'), td(`$${fmtBig(e.usd)}`, 'num'), td(`${String(e.addr).slice(0, 6)}…${String(e.addr).slice(-4)}${e.rank ? ` #${e.rank}` : ''}`, 'dim')));
    const inf = e.id ? O.inferred.get(e.id) : null;
    if (inf) wRows.push(h('tr.oc-row-inf', h('td', { colspan: 6 }, inferredBlock(inf))));
  }
  const cov = w?.coverage;
  mountKids(E.whb, wRows.length ? wRows : h('tr', h('td', { colspan: 6 }, w ? `No moves yet across ${cov ? cov.ok : (w.wallets || []).length} tracked wallets. A move is a change of ≥ $250K between two position polls.` : 'Waiting for the whale tracker (Hyperliquid clearinghouseState).')));
  setText(E.wh.meta, w ? `${cov ? `${cov.ok}/${cov.total}` : (w.wallets || []).length} wallets · ${evs.length} moves${w.t ? ` · polled ${fmtAge(w.t, now)} ago` : ''}${w.stale ? ' · STALE' : ''}` : '');

  // ---- stablecoins
  const sc = snap?.stablecoins;
  if (sc && sc.total) {
    const T = sc.total;
    mountKids(E.stKv, cell('Total USD-pegged', `$${fmtBig(T.usd, 2)}`, `${T.assets ?? '—'} assets`),
      cell('24h', fmtPct(T.chg24hPct, 2), signedBig(T.chg24hUsd), cls(T.chg24hPct)),
      cell('7d', fmtPct(T.chg7dPct, 2), signedBig(T.chg7dUsd), cls(T.chg7dPct)));
    mountKids(E.stb, [['USDT', sc.USDT], ['USDC', sc.USDC], ['All USD-pegged', T]].map(([k, r]) => (r ? h('tr', td(k, 'sym'), td(`$${fmtBig(r.usd, 2)}`, 'num'), td(fmtPct(r.chg24hPct, 2), `num ${cls(r.chg24hPct)}`), td(signedBig(r.chg24hUsd), `num ${cls(r.chg24hUsd)}`), td(fmtPct(r.chg7dPct, 2), `num ${cls(r.chg7dPct)}`), td(signedBig(r.chg7dUsd), `num ${cls(r.chg7dUsd)}`))
      : h('tr', td(k, 'sym'), h('td', { colspan: 5, class: 'dim' }, 'not reported')))));
    setText(E.st.meta, `${sc.src || 'DefiLlama stablecoins'} · data ${sc.t ? fmtAge(sc.t, now) + ' old' : 'time unknown'} · fetched ${fmtAge(sc.fetchedAt, now)} ago${sc.stale ? ' · STALE' : ''}`);
    E.st.meta.classList.toggle('warn', !!sc.stale);
  } else { mountKids(E.stKv); mountKids(E.stb, h('tr', h('td', { colspan: 6 }, 'Waiting for DefiLlama stablecoin supply.'))); setText(E.st.meta, ''); }

  // ---- chains
  const tv = snap?.tvl;
  const list = (tv?.rows || []).slice().sort((a, b) => (b.tvlUsd || 0) - (a.tvlUsd || 0));
  if (list.length) {
    mountKids(E.chb, list.map((c) => h('tr', td(c.chain, 'sym'), td(`$${fmtBig(c.tvlUsd, 2)}`, 'num'), td(c.chg1dPct == null ? '—' : fmtPct(c.chg1dPct, 2), `num ${cls(c.chg1dPct)}`), td(c.chg7dPct == null ? '—' : fmtPct(c.chg7dPct, 2), `num ${cls(c.chg7dPct)}`), td(c.base1d?.date || '—', 'dim'))),
      (tv.failed || []).length ? h('tr', h('td', { colspan: 5, class: 'dn' }, `Failed: ${tv.failed.slice(0, 3).join('; ')}`)) : null);
    setText(E.ch.meta, `${tv.src || 'DefiLlama'} · fetched ${fmtAge(tv.fetchedAt, now)} ago${tv.stale ? ' · STALE' : ''}`);
    E.ch.meta.classList.toggle('warn', !!tv.stale);
  } else { mountKids(E.chb, h('tr', h('td', { colspan: 5 }, 'Waiting for DefiLlama chain TVL.'))); setText(E.ch.meta, ''); }

  // ---- supply/TVL events (observed thresholds crossed), then AI notes not tied to one observation
  const evItems = [...O.stable, ...O.tvl, ...O.other].sort((a, b) => (b.t || 0) - (a.t || 0)).slice(0, 60);
  const eRows = [];
  for (const x of evItems) {
    eRows.push(h('tr', td(fmtTime(x.t), 'dim'), h('td', badge(true)), h('td.l.wrap', x.link ? h('a.oc-link', { href: '#', dataset: { link: x.link }, onclick: (e) => { e.preventDefault(); openLink(x.link); } }, x.summary || '') : x.summary || '')));
    const inf = O.inferred.get(x.id);
    if (inf) eRows.push(h('tr.oc-row-inf', h('td', { colspan: 3 }, inferredBlock(inf))));
  }
  if (O.unlinked.length) eRows.push(h('tr.oc-row-inf', h('td', { colspan: 3 }, h('div.ag-sec', 'AI notes (not linked to one observation)'), inferredBlock(O.unlinked.slice(0, 8)))));
  mountKids(E.evb, eRows.length ? eRows : h('tr', h('td', { colspan: 3 }, 'No stablecoin supply move ≥ $250M (24h) or chain TVL move ≥ 5% (1d) observed.')));
  setText(E.ev.meta, 'thresholds: stablecoin 24h ≥ $250M · chain TVL 1d ≥ 5%');
}

registerView({ id: 'onchain', title: 'ON-CHAIN', key: 'F3', mount, show, hide });

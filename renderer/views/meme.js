// MEMECOINS: the Solana memecoin desk (engine/solana/desk.js). The markets Axiom's Pulse shows,
// traded directly on-chain through Jupiter. Paper by default; LIVE only when the live gate's checks
// all pass, with a native confirmation on every entry. Everything shown comes from the engine's
// 'meme' push or meme:status; nothing here invents a value.
import { h, mountKids, bus, state, invoke, registerView, toast, perFrame } from '../ui/core.js';

// =====================================================================================
// Pure helpers (exported for tests)
// =====================================================================================
export const fmtSol = (v, d = 4) => (v == null || !Number.isFinite(v) ? '—' : `${v >= 0 ? '' : '−'}${Math.abs(v).toFixed(d)}`);
export const fmtSignedSol = (v, d = 4) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(d)}`);
export const fmtUsdShort = (v) => (v == null || !Number.isFinite(v) ? '—' : v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}k` : `$${v.toFixed(0)}`);
export const fmtPx = (v) => (v == null || !Number.isFinite(v) ? '—' : v >= 1 ? v.toFixed(4) : v >= 0.0001 ? v.toPrecision(4) : v.toExponential(2));
export const fmtChg = (v) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(1)}%`);
export const fmtAgo = (t, now = Date.now()) => { if (!t) return '—'; const s = Math.max(0, (now - t) / 1000); return s < 60 ? `${s.toFixed(0)}s` : s < 3600 ? `${(s / 60).toFixed(0)}m` : `${(s / 3600).toFixed(1)}h`; };
export const fmtDur = (ms) => { const s = Math.max(0, ms / 1000); return s < 60 ? `${s.toFixed(0)}s` : s < 3600 ? `${(s / 60).toFixed(0)}m` : `${(s / 3600).toFixed(1)}h`; };
export const signCls = (v) => (v > 0 ? 'up' : v < 0 ? 'dn' : '');
export const STAGE_CLS = { SIGNAL: 'up', ENTERED: 'up', HOLDING: 'up', PROPOSED: 'amb', RISK_BLOCKED: 'warn', RISK_REJECTED: 'dn', UNSAFE: 'dn', FILTERED: 'dim' };
export const solscan = (sig) => (typeof sig === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,100}$/.test(sig) ? `https://solscan.io/tx/${sig}` : null);
export function sortCandidates(rows, key, dir) {
  if (!key) return rows;
  return rows.slice().sort((a, b) => { const x = a[key], y = b[key]; if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1; return (x > y ? 1 : x < y ? -1 : 0) * dir; });
}
export function perfLine(p) {
  if (!p || !p.trades) return 'no closed trades yet';
  return `${p.trades} trades · win ${(p.winRate * 100).toFixed(0)}% · PF ${p.pfInfinite ? '∞' : p.pf == null ? '—' : p.pf.toFixed(2)} · exp ${fmtSignedSol(p.expectancySol)} SOL · max DD ${fmtSol(p.maxDdSol, 3)} SOL`;
}

// Editable parameters (bounds mirror engine/solana clamps; the engine clamps again and the form shows what it applied).
export const FIELDS = [
  ['risk', 'sizeSol', 'Size per trade', 'SOL', 0.005, 5, 0.005],
  ['risk', 'maxOpen', 'Max open (paper)', '', 1, 10, 1],
  ['risk', 'maxDailyLossSol', 'Daily loss stop', 'SOL', 0.01, 50, 0.01],
  ['risk', 'maxEntriesPerHour', 'Entries / hour cap', '', 1, 20, 1],
  ['exits', 'stopPct', 'Stop-loss', '%', 3, 60, 1],
  ['exits', 'takePct', 'Take-profit', '%', 5, 1000, 1],
  ['exits', 'trailPct', 'Trailing stop', '%', 2, 60, 1],
  ['exits', 'maxHoldMin', 'Max hold', 'min', 5, 1440, 1],
  ['exits', 'breakevenFromPct', 'Lock breakeven after', '%', 3, 500, 1],
  ['strategy', 'minR60Pct', 'Last-minute move ≥', '%', -20, 50, 0.5],
  ['strategy', 'maxDrawFromHighPct', 'Max below 5m high', '%', 1, 90, 1],
  ['strategy', 'minPairAgeMin', 'Min pair age', 'min', 20, 1440, 1],
  ['strategy', 'minLiqUsd', 'Min liquidity', '$', 5000, 1e7, 1000],
];

// =====================================================================================
// View
// =====================================================================================
const V = { visible: false, dirty: true, els: null, sel: null, sort: { key: null, dir: -1 }, tab: 'open', timer: null };
const td = (text, c = '') => h(`td${c ? '.' + c.split(' ').filter(Boolean).join('.') : ''}`, text);
const open = (url) => { if (/^https:\/\//.test(String(url || ''))) invoke('open:external', String(url)).catch(() => {}); };
function panel(title, { cls = '', tools = null } = {}) {
  const meta = h('span.vp-meta'), body = h('div.vp-b');
  const el = h(`section.vp${cls ? '.' + cls : ''}`, h('header.vp-h', h('span.vp-t', title), meta, tools ? h('span.vp-tools', tools) : null), body);
  return { el, body, meta };
}
// Actions never drop each other: only the same action already in flight is skipped (double clicks).
const inflight = new Set();
async function act(ch, arg, okMsg) {
  const key = ch + JSON.stringify(arg ?? null);
  if (inflight.has(key)) return null;
  inflight.add(key);
  try {
    const r = await invoke(ch, arg);
    if (r && r.ok === false) toast(r.reason || 'refused', 'error'); else if (okMsg) toast(okMsg, 'ok');
    const s = await invoke('meme:status').catch(() => null);
    if (s) { state.meme = s; V.dirty = true; schedule(); }
    return r;
  } catch (e) { toast(e.message, 'error'); return null; } finally { inflight.delete(key); }
}

function mount(root) {
  const wrap = h('div.vw.mm');
  root.appendChild(wrap);
  const env = h('span.vseg');
  const btnRun = h('button.vbtn', { type: 'button', onclick: () => { const s = state.meme; act('meme:config', { running: !(s && s.running) }); } }, 'START');
  const btnPause = h('button.vbtn', { type: 'button', onclick: () => { const s = state.meme; act('meme:config', { paused: !(s && s.cfg.paused) }); } }, 'PAUSE');
  const btnAdapt = h('button.vbtn', { type: 'button', title: 'Adaptive filter: tightens entries after recent signals lost money or the market is weak, relaxes momentum filters when signals pay. Never touches pair age, survivor or safety checks.', onclick: () => { const s = state.meme; act('meme:config', { adaptive: !(s && s.adaptive && s.adaptive.enabled) }); } }, 'ADAPTIVE');
  const btnFlat = h('button.vbtn.bad', { type: 'button', title: 'Exit every open position in the current environment now', onclick: () => { const e = state.meme?.cfg.env || 'paper'; if (confirm(`Exit every open ${e.toUpperCase()} memecoin position now?`)) act('meme:flatten', { env: e }, 'flatten sent'); } }, 'FLATTEN');
  const note = h('span.vw-note.mm-note');
  const body = h('div.vw-body');
  mountKids(wrap, h('div.vw-bar', h('span.vw-code', 'MEME'), h('span.vw-title', 'Memecoins · Solana'), note, h('span.mm-ctl', env, btnRun, btnPause, btnAdapt, btnFlat)), body);
  const pane = h('div.vw-pane.on.mm-grid');
  body.appendChild(pane);

  const stats = h('section.vp.mm-stats', h('div.vstats'));
  const scan = panel('Scanner', { cls: 'mm-scan' });
  const scanT = h('table.vt');
  scan.body.appendChild(scanT);
  scanT.addEventListener('click', (e) => {
    const th = e.target.closest('th[data-k]');
    if (th) { const k = th.dataset.k; V.sort = V.sort.key === k ? { key: k, dir: -V.sort.dir } : { key: k, dir: -1 }; V.dirty = true; schedule(); return; }
    const tr = e.target.closest('tr[data-m]'); if (tr) { V.sel = tr.dataset.m; V.dirty = true; schedule(); }
  });
  const det = panel('Token', { cls: 'mm-det' });
  const canvas = h('canvas.mm-spark');
  const detKv = h('div.vstats.mm-kv'), why = h('ul.mm-why'), link = h('a.mm-link', { href: '#' });
  link.addEventListener('click', (e) => { e.preventDefault(); open(link.dataset.url); });
  det.body.append(detKv, h('div.mm-chart', canvas), why);
  det.meta.appendChild(link);
  const prop = panel('Live approvals', { cls: 'mm-prop' });
  const dec = panel('Decision stream', { cls: 'mm-dec' });
  const gate = panel('Live gate', { cls: 'mm-gate' });
  const selfBtn = h('button.vbtn', { type: 'button', title: 'Builds and signs a tiny order with your wallet without sending it', onclick: () => act('meme:selftest', undefined, 'self-test finished') }, 'SELF-TEST');
  gate.meta.appendChild(selfBtn);
  const pos = panel('Positions', { cls: 'mm-pos', tools: h('span.vseg.mm-tabs', ...['open', 'closed', 'perf', 'params'].map((t) => h('button', { type: 'button', 'data-t': t, onclick: () => { V.tab = t; V.dirty = true; schedule(); } }, t.toUpperCase()))) });
  pane.append(stats, scan.el, det.el, prop.el, dec.el, gate.el, pos.el);
  // Editable controls are built ONCE. The view re-renders every second; rebuilding inputs there would
  // wipe what is being typed and drop focus (the bug the stock watchlist had).
  const inputs = new Map();
  const params = h('div.mm-params', ...FIELDS.map(([grp, key, label, unit, min, max, step]) => {
    const el = h('input', { type: 'number', min, max, step });
    el.addEventListener('input', () => { el.dataset.dirty = '1'; });
    el.addEventListener('change', async () => { await act('meme:config', { [grp]: { [key]: Number(el.value) } }, `${label} saved`); delete el.dataset.dirty; });
    el.addEventListener('blur', () => { setTimeout(() => { delete el.dataset.dirty; }, 0); });
    inputs.set(`${grp}.${key}`, el);
    return h('label', h('span', label), el, h('span.dim', unit));
  }));
  const paramsWrap = h('div', params, h('div.mm-foot.dim', 'Values are clamped by the engine; the form shows what it applied. Research basis: docs/SOLANA_MEMECOIN.md.'));
  const capIn = h('input', { type: 'number', min: 0, max: 1, step: 0.01 });
  capIn.addEventListener('input', () => { capIn.dataset.dirty = '1'; });
  capIn.addEventListener('change', async () => { await act('meme:config', { liveCapSol: Number(capIn.value) }, 'cap saved'); delete capIn.dataset.dirty; });
  capIn.addEventListener('blur', () => { setTimeout(() => { delete capIn.dataset.dirty; }, 0); });
  const authBtn = h('button.vbtn', { type: 'button', onclick: () => act('meme:config', { liveAuthorized: !(state.meme && state.meme.cfg.liveAuthorized) }) }, 'AUTHORIZE LIVE');
  const gateTable = h('div');
  mountKids(gate.body, gateTable, h('div.mm-gatectl', h('label', 'Live cap ', capIn, ' SOL'), authBtn));
  V.els = { note, env, btnRun, btnPause, btnAdapt, btnFlat, stats: stats.firstChild, scan, scanT, det, detKv, why, link, canvas, prop, dec, gate, pos, inputs, paramsWrap, capIn, authBtn, gateTable };
  bus.on('meme', () => { V.dirty = true; if (V.visible) schedule(); });
}

const schedule = perFrame(() => { if (V.visible && V.dirty) { V.dirty = false; try { render(); } catch (e) { console.error('[meme]', e); } } });
function show() {
  V.visible = true; V.dirty = true;
  invoke('meme:status').then((s) => { state.meme = s; V.dirty = true; schedule(); }).catch((e) => toast(`memecoin desk: ${e.message}`, 'error'));
  schedule();
  clearInterval(V.timer);
  V.timer = setInterval(() => { V.dirty = true; schedule(); }, 1000);
}
function hide() { V.visible = false; clearInterval(V.timer); V.timer = null; }

function render() {
  const E = V.els, S = state.meme, now = Date.now();
  if (!S) { mountKids(E.stats, h('div.vstat', h('span', 'Memecoin desk'), h('b', 'loading…'))); return; }
  const env = S.cfg.env, book = S[env];
  // ---- bar
  mountKids(E.env, ...['paper', 'live'].map((e) => h(`button${e === env ? '.on' : ''}`, {
    type: 'button', title: e === 'live' && !S.readiness.available ? `locked: ${S.readiness.blockers[0]}` : '', disabled: e === 'live' && !S.readiness.available && env !== 'live',
    onclick: () => { if (e !== env) act('meme:config', { env: e }, `environment: ${e}`); },
  }, e.toUpperCase())));
  E.btnRun.textContent = S.running ? 'STOP' : 'START';
  E.btnRun.className = `vbtn${S.running ? '' : '.pri'}`.replace('.', ' ');
  E.btnPause.textContent = S.cfg.paused ? 'RESUME' : 'PAUSE';
  const A = S.adaptive || null;
  E.btnAdapt.textContent = A && A.enabled ? 'ADAPTIVE ON' : 'ADAPTIVE OFF';
  E.btnAdapt.classList.toggle('on', !!(A && A.enabled));
  const feeds = Object.values(S.health).map((x) => h(`span.mm-feed.${x.status === 'READY' ? 'up' : x.status === 'UNKNOWN' ? 'dim' : 'dn'}`, { title: x.lastErr || '' }, `${x.source.toUpperCase()} ${x.status}`));
  mountKids(E.note, h(`b.mm-env.${env}`, env.toUpperCase()), S.killed ? h('b.mm-kill', 'KILL SWITCH') : null, S.cfg.paused ? h('b.warn', 'PAUSED') : null,
    h('span.dim', `${S.strategy.id} v${S.strategy.version}`), ...feeds);
  // ---- stats
  const p = book.perf;
  const cell = (k, v, sub, c = '') => h('div.vstat', h('span', k), h(`b${c ? '.' + c : ''}`, v), h('small', sub || ''));
  mountKids(E.stats,
    cell(`${env} equity`, `${fmtSol(env === 'live' ? S.wallet.balanceSol : book.equitySol, 3)} SOL`, env === 'live' ? (S.wallet.address ? `wallet ${S.wallet.address.slice(0, 4)}…${S.wallet.address.slice(-4)}` : 'no wallet') : `start ${book.startSol} SOL`),
    cell('Today (UTC)', `${fmtSignedSol(book.todaySol, 3)}`, 'realized SOL', signCls(book.todaySol)),
    cell('Unrealized', `${fmtSignedSol(book.unrealizedSol, 3)}`, `${book.positions.length} position(s)`, signCls(book.unrealizedSol)),
    cell('Net (all)', `${fmtSignedSol(p.netSol, 3)}`, perfLine(p), signCls(p.netSol)),
    cell('Scanner', `${S.candidates.filter((c) => c.pass).length} / ${S.tracked}`, `signals / tracked · ${S.discovery && S.discovery.hot != null ? `${S.discovery.hot} hot` : ''}`),
    A ? cell('Strategy mode', A.enabled ? A.name : 'OFF', A.enabled ? (A.n >= A.minOutcomes ? `last ${A.n} signals: median ${A.median >= 0 ? '+' : ''}${A.median.toFixed(1)}% net of ${A.costPct}% · breadth ${A.breadth == null ? '—' : Math.round(A.breadth * 100) + '%'}` : `learning: ${A.n}/${A.minOutcomes} signal outcomes (${A.horizonMin} min each)`) : 'fixed thresholds', A.enabled ? ({ HOT: 'up', CAUTIOUS: 'warn', DEFENSIVE: 'dn' }[A.name] || '') : 'dim') : null,
    cell('Last refresh', S.lastTick.refresh ? fmtAgo(S.lastTick.refresh, now) : (S.running ? 'starting' : '—'), S.running ? 'running' : 'stopped — press START', S.running ? '' : 'warn'));
  // ---- scanner
  const cols = [['symbol', 'Token', 'l'], ['stage', 'State', 'l'], ['score', 'Score'], ['priceUsd', 'Price'], ['m5', '5m'], ['h1', '1h'], ['sinceLaunch', 'Launch'], ['bs', 'B/S 5m'], ['h1Buys', 'Buys1h'], ['liq', 'Liq'], ['ageMin', 'Age'], ['t', 'Upd']];
  const rows = sortCandidates(S.candidates.map((c) => ({ ...c, bs: c.sells ? c.buys / c.sells : null })), V.sort.key, V.sort.dir);
  const head = h('thead', h('tr', ...cols.map(([k, l, c]) => h(`th.sort${c ? '.' + c : ''}${V.sort.key === k ? '.sorted' : ''}`, { 'data-k': k }, l + (V.sort.key === k ? (V.sort.dir > 0 ? ' ▲' : ' ▼') : '')))));
  const tb = h('tbody', ...(rows.length ? rows.map((c) => h(`tr${c.mint === V.sel ? '.sel' : ''}${now - c.t > 30000 ? '.stale' : ''}`, { 'data-m': c.mint, title: c.reasons.join(' | ') },
    td(h('span', c.symbol, c.setup === 'established' ? h('span.dim', ' · EST') : null), 'l hi'), td(h(`span.mm-tag.${STAGE_CLS[c.stage] || 'dim'}`, c.stage), 'l'), td(String(c.score), c.pass ? '' : 'dim'), td(fmtPx(c.priceUsd)), td(fmtChg(c.m5), signCls(c.m5)), td(fmtChg(c.h1), signCls(c.h1)),
    td(fmtChg(c.sinceLaunch), signCls(c.sinceLaunch)), td(c.bs == null ? '—' : c.bs.toFixed(2), c.bs >= 1 ? 'up' : 'dn'), td(c.h1Buys == null ? '—' : String(c.h1Buys)), td(fmtUsdShort(c.liq)), td(c.ageMin == null ? '—' : fmtDur(c.ageMin * 60000), 'dim'), td(fmtAgo(c.t, now), 'dim')))
    : [h('tr', h('td.wrap.dim', { colspan: cols.length }, S.running ? 'Discovering tokens… Zero signals is normal: every filter and safety check must pass.' : 'Desk stopped. Press START to scan (paper mode places no real orders).'))]));
  mountKids(E.scanT, head, tb);
  const D = S.discovery || {}, C = S.cadence || {};
  const J = D.jupiter, F = S.funnel || {};
  const topBlock = Object.entries(F.reasons || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${k.replace(/#/g, '…')} (${n})`).join(' · ');
  E.scan.meta.textContent = `funnel: ${F.evaluated ?? 0} checked → ${F.passed ?? 0} signals (survivor ${F.bySetup ? F.bySetup.survivor : 0}, established ${F.bySetup ? F.bySetup.established : 0})${topBlock ? ` · top blockers: ${topBlock}` : ''} · discovery: Jupiter ${J ? (J.error ? J.error : `${(J.counts.toptraded || 0) + (J.counts.toporganicscore || 0) + (J.counts.toptrending || 0)} ranked`) : '—'} + GeckoTerminal ${D.trendingError ? 'unavailable' : `trending ${D.trending ?? '—'} (${D.trending5m ?? 0} moving in 5m)`} + DexScreener · hot tokens every ${C.hotMs ? C.hotMs / 1000 : '—'}s, all every ${C.fullMs ? C.fullMs / 1000 : '—'}s · ${S.quarantined} malformed dropped · data: DexScreener, GeckoTerminal (CoinGecko), Jupiter · not affiliated with Axiom · not investment advice`;
  // ---- detail
  const c = S.candidates.find((x) => x.mint === V.sel) || S.candidates[0];
  if (c) {
    V.sel = c.mint;
    E.det.el.querySelector('.vp-t').textContent = `${c.symbol} · ${c.name || ''}`.slice(0, 48);
    E.link.textContent = c.url ? 'DEXSCREENER ↗' : ''; E.link.dataset.url = c.url || '';
    const kv = (k, v, cl = '') => h('div.vstat', h('span', k), h(`b${cl ? '.' + cl : ''}`, v));
    mountKids(E.detKv, kv('Price', fmtPx(c.priceUsd)), kv('5m / 1h', `${fmtChg(c.m5)} / ${fmtChg(c.h1)}`, signCls(c.m5)), kv('Buys/sells 5m', `${c.buys ?? '—'}/${c.sells ?? '—'}`),
      kv('Liquidity', fmtUsdShort(c.liq)), kv('FDV', fmtUsdShort(c.fdv)), kv('Vol accel', c.volAccel == null ? '—' : `${c.volAccel.toFixed(2)}x`));
    mountKids(E.why, ...c.reasons.map((r) => h('li', r)), h('li.dim', `mint ${c.mint}`));
    drawSpark(E.canvas, c.spark);
  } else { mountKids(E.detKv); mountKids(E.why); drawSpark(E.canvas, []); }
  // ---- proposals
  mountKids(E.prop.body, ...(S.proposals.length ? S.proposals.map((pr) => h('div.mm-pr',
    h('div', h('b.hi', pr.symbol), h('span.mono', ` ${pr.sizeSol} SOL`), h('span.dim', ` · score ${pr.score} · expires ${fmtDur(pr.expiresIn)}`)),
    h('div.dim.mm-prr', pr.reasons.join(' · ')),
    h('div.mm-pra', h('button.vbtn.good', { type: 'button', onclick: () => act('meme:approve', { id: pr.id, approve: true }, 'live entry sent') }, 'APPROVE (LIVE)'),
      h('button.vbtn', { type: 'button', onclick: () => act('meme:approve', { id: pr.id, approve: false }, 'rejected') }, 'REJECT'))))
    : [h('div.mm-empty.dim', env === 'live' ? 'No proposals. Live entries appear here and need your approval within 60 s.' : 'Paper mode enters automatically. Live entries would appear here for approval.')]));
  // ---- decisions
  mountKids(E.dec.body, ...(S.decisions.length ? S.decisions.slice(0, 60).map((d) => h('div.mm-ev', h('span.dim.mono', new Date(d.t).toISOString().slice(11, 19)), ' ',
    h(`b.${d.approved ? 'up' : 'dn'}`, d.approved ? 'APPROVED' : 'REJECT'), ' ', h('span.dim', d.stage), ' ', h('b', d.symbol), h('div.dim.mm-evr', (d.reasons || []).join(' · '))))
    : [h('div.mm-empty.dim', 'Tokens reach this stream only after passing the strategy filters.')]));
  // ---- live gate
  const R = S.readiness;
  E.gate.el.querySelector('.vp-t').textContent = R.available ? 'Live gate · OPEN' : 'Live gate · LOCKED';
  mountKids(E.gateTable, h('table.vt', h('tbody', ...R.checks.map((ck) => h('tr', td(ck.ok ? '✓' : '✗', ck.ok ? 'up' : 'dn'), td(ck.label, 'wrap'), td(ck.detail, 'wrap dim'))))));
  const editing = (el) => el === document.activeElement || el.dataset.dirty;
  if (!editing(E.capIn)) E.capIn.value = S.cfg.liveCapSol;
  E.capIn.max = R.limits.hardCapSol;
  E.authBtn.textContent = S.cfg.liveAuthorized ? 'REVOKE AUTHORIZATION' : 'AUTHORIZE LIVE';
  // ---- positions / closed / perf / params
  E.pos.el.querySelectorAll('.mm-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.t === V.tab));
  E.pos.meta.textContent = env.toUpperCase();
  const posT = (list, closed) => list.length ? h('table.vt', h('thead', h('tr', h('th.l', 'Token'), h('th.l', 'Status'), h('th', 'Opened'), h('th', 'Held'), h('th', 'Cost SOL'), h('th', closed ? 'Exit SOL' : 'Value SOL'), h('th', 'P&L SOL'), h('th', 'P&L %'), h('th.l', closed ? 'Exit reason' : 'Entry rationale'), h('th.l', 'Tx'))),
    h('tbody', ...list.map((x) => { const v = closed ? x.exitSol : x.valueSol, pp = x.costSol && v != null ? ((v - x.costSol) / x.costSol) * 100 : null, sig = solscan(closed ? x.exitSig : x.entrySig);
      return h('tr', td(x.symbol, 'l hi'), td(x.status, 'l dim'), td(new Date(x.opened).toISOString().slice(11, 19)), td(fmtDur((closed ? x.closedAt : now) - x.opened)), td(fmtSol(x.costSol)), td(fmtSol(v)),
        td(fmtSignedSol(x.pnlSol), signCls(x.pnlSol)), td(fmtChg(pp), signCls(pp)), td(closed ? x.exitReason : x.rationale, 'l dim mm-ell'),
        td(sig ? h('a.mm-link', { href: '#', onclick: (e) => { e.preventDefault(); open(sig); } }, 'solscan ↗') : env, 'l dim')); })))
    : h('div.mm-empty.dim', closed ? 'No closed trades yet.' : 'No open positions.');
  if (V.tab === 'open') mountKids(E.pos.body, posT(book.positions, false));
  else if (V.tab === 'closed') mountKids(E.pos.body, posT(book.closed, true));
  else if (V.tab === 'perf') {
    const pc = (k, v, cl = '') => h('div.vstat', h('span', k), h(`b${cl ? '.' + cl : ''}`, v));
    mountKids(E.pos.body, p.trades < 30 ? h('div.mm-warn', `Only ${p.trades} closed trades: far too few to judge an edge (aim for 100+). ${env === 'paper' ? 'Paper fills use real Jupiter quotes with a conservative haircut, but they are still simulated.' : ''}`) : null,
      h('div.vstats', pc('Net SOL', fmtSignedSol(p.netSol), signCls(p.netSol)), pc('Trades', String(p.trades)), pc('Win rate', p.winRate == null ? '—' : `${(p.winRate * 100).toFixed(1)}%`),
        pc('Profit factor', p.pfInfinite ? '∞' : p.pf == null ? '—' : p.pf.toFixed(2)), pc('Expectancy', fmtSignedSol(p.expectancySol)), pc('Max DD', `${fmtSol(p.maxDdSol, 3)} SOL`)),
      h('div.mm-foot.dim', `Voided entries (never filled): ${book.voids}. The live gate needs ${100}+ paper trades of ${S.strategy.id} v${S.strategy.version} with PF ≥ 1.2.`));
  } else {
    if (E.pos.body.firstChild !== E.paramsWrap || E.pos.body.childNodes.length !== 1) mountKids(E.pos.body, E.paramsWrap);
    for (const [grp, key] of FIELDS) { const el = E.inputs.get(`${grp}.${key}`); if (el && !editing(el)) el.value = S.cfg[grp][key]; }
  }
}

function drawSpark(cv, pts) {
  const r = cv.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
  if (!r.width || !r.height) return;
  cv.width = r.width * dpr; cv.height = r.height * dpr;
  const g = cv.getContext('2d'); g.scale(dpr, dpr); g.clearRect(0, 0, r.width, r.height);
  const P = (pts || []).filter((p) => p[1] != null);
  g.fillStyle = '#7d8592'; g.font = '10px Consolas, monospace';
  if (P.length < 2) { g.fillText(P.length ? 'collecting snapshots…' : 'no data', 8, r.height / 2); return; }
  const W = r.width - 56, H = r.height - 16, t0 = P[0][0], t1 = P[P.length - 1][0];
  const vs = P.map((p) => p[1]), lo = Math.min(...vs), hi = Math.max(...vs), span = hi - lo || hi * 0.01 || 1;
  const X = (t) => 4 + W * ((t - t0) / (t1 - t0 || 1)), Y = (v) => 6 + H * (1 - (v - lo) / span);
  g.fillStyle = 'rgba(245,166,35,.10)';
  for (let i = 1; i < P.length; i++) if (P[i][0] - P[i - 1][0] > 45000) g.fillRect(X(P[i - 1][0]), 6, X(P[i][0]) - X(P[i - 1][0]), H); // feed gap, not flat price
  g.strokeStyle = vs[vs.length - 1] >= vs[0] ? '#16c784' : '#ea3943'; g.lineWidth = 1.3; g.beginPath();
  P.forEach((p, i) => (i ? g.lineTo(X(p[0]), Y(p[1])) : g.moveTo(X(p[0]), Y(p[1])))); g.stroke();
  g.fillStyle = '#7d8592'; g.fillText(fmtPx(hi), W + 8, 12); g.fillText(fmtPx(lo), W + 8, H + 6);
  g.fillText(`${P.length} real snapshots · no interpolation`, 6, r.height - 2);
}

registerView({ id: 'meme', title: 'MEMECOINS', key: '', mount, show, hide });

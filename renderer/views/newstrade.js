// NEWS TRADER: headlines -> Claude's read -> price confirmation -> BTC/ETH/SOL perp trades (paper book
// 'newsflash'). Everything comes from newstrade:status or the 'newstrade' push.
import { h, mountKids, bus, state, invoke, registerView, toast, perFrame } from '../ui/core.js';

// =====================================================================================
// Pure helpers (exported for tests)
// =====================================================================================
export const pct = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(d)}%`);
export const usd = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`);
export const ago = (t, now) => { if (!t) return '—'; const s = Math.max(0, (now - t) / 1000); return s < 60 ? `${Math.round(s)}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`; };
export const STAGE = { queued: 'dim', analysing: 'amb', filtered: 'dim', 'no-trade': 'dim', skipped: 'dim', watching: 'amb', traded: 'up', rejected: 'dn', expired: 'dim', error: 'dn' };
/** "SOL ▲ large 0.90" for each coin Claude gave a direction. */
export function readText(read) {
  if (!read) return '—';
  const xs = (read.coins || []).filter((c) => c.direction !== 'none').map((c) => `${c.coin} ${c.direction === 'up' ? '▲' : '▼'} ${c.magnitude} ${Number(c.confidence).toFixed(2)}`);
  return xs.length ? xs.join(' · ') : `no direction (${read.novelty})`;
}
// Editable settings; bounds mirror engine/newstrade/logic.js clampCfg (the engine clamps again).
export const FIELDS = [
  ['minConfidence', 'Min Claude confidence', '', 0.5, 0.95, 0.05],
  ['maxLev', 'Max leverage', 'x', 1, 3, 0.5],
  ['maxAgeMin', 'Ignore news older than', 'min', 2, 120, 1],
  ['confirmWindowMin', 'Wait for price up to', 'min', 1, 60, 1],
  ['minMoveSigma', 'Price move needed', 'σ', 0.5, 6, 0.1],
  ['takeR', 'Take-profit', 'R', 1, 6, 0.5],
  ['maxHoldMin', 'Max hold', 'min', 5, 1440, 5],
  ['cooldownMin', 'Cooldown per coin', 'min', 0, 1440, 5],
  ['maxTradesPerDay', 'Trades per day cap', '', 1, 50, 1],
];

// =====================================================================================
// View
// =====================================================================================
const V = { visible: false, dirty: true, els: null, timer: null, filter: 'all', hlAt: 0 };
const td = (text, c = '') => h(`td${c ? '.' + c.split(' ').filter(Boolean).join('.') : ''}`, text);
function panel(title, { cls = '', tools = null } = {}) {
  const meta = h('span.vp-meta'), body = h('div.vp-b');
  return { el: h(`section.vp${cls ? '.' + cls : ''}`, h('header.vp-h', h('span.vp-t', title), meta, tools ? h('span.vp-tools', tools) : null), body), body, meta };
}
const inflight = new Set();
async function act(ch, arg, okMsg) {
  const key = ch + JSON.stringify(arg ?? null);
  if (inflight.has(key)) return;
  inflight.add(key);
  try {
    const r = await invoke(ch, arg);
    if (r && r.ok === false) toast(r.reason || 'refused', 'error'); else if (okMsg) toast(okMsg, 'ok');
    const s = await invoke('newstrade:status').catch(() => null);
    if (s) { state.newstrade = s; V.dirty = true; schedule(); }
    refreshHl(true);
  } catch (e) { toast(e.message, 'error'); } finally { inflight.delete(key); }
}
/** Live adapter status (keys, validation, go-live checklist): every 5 s while visible. */
async function refreshHl(force = false) {
  if (!force && Date.now() - V.hlAt < 5000) return;
  V.hlAt = Date.now();
  try { state.hl = await invoke('hl:status'); V.dirty = true; schedule(); } catch { /* shown as unknown */ }
}
// Subscribed at module load (CLAUDE.md): the push only marks the view dirty.
bus.on('newstrade', (s) => { if (s && typeof s === 'object') state.newstrade = s; V.dirty = true; if (V.visible) schedule(); });

function mount(root) {
  const wrap = h('div.vw.nt');
  root.appendChild(wrap);
  const note = h('span.vw-note.sw-note');
  const btnOn = h('button.vbtn', { type: 'button', onclick: () => act('newstrade:config', { enabled: !(state.newstrade && state.newstrade.cfg.enabled) }) }, 'ON');
  const btnPause = h('button.vbtn', { type: 'button', onclick: () => act('newstrade:config', { paused: !(state.newstrade && state.newstrade.cfg.paused) }) }, 'PAUSE');
  const body = h('div.vw-body');
  mountKids(wrap, h('div.vw-bar', h('span.vw-code', 'NEWS'), h('span.vw-title', 'News trader · BTC ETH SOL perps'), note, h('span.sw-ctl', btnOn, btnPause)), body);
  const pane = h('div.vw-pane.on.nt-grid');
  body.appendChild(pane);
  const stats = h('section.vp.nt-stats', h('div.vstats'));
  const seg = h('span.vseg', ...[['all', 'ALL'], ['live', 'IN PLAY'], ['traded', 'TRADED']].map(([k, l]) => h('button', { type: 'button', 'data-f': k, onclick: () => { V.filter = k; V.dirty = true; schedule(); } }, l)));
  const pipe = panel('Headline pipeline', { cls: 'nt-pipe', tools: seg });
  const pipeT = h('table.vt.nt-table');
  pipe.body.appendChild(pipeT);
  const pos = panel('Position & trades', { cls: 'nt-pos' });
  const study = panel('Are Claude\'s reads worth trading?', { cls: 'nt-study' });
  const set = panel('Settings', { cls: 'nt-set' });
  const modeSeg = h('span.vseg', ...[['paper', 'PAPER'], ['live', 'LIVE']].map(([m, l]) => h('button', { type: 'button', 'data-m': m, onclick: () => { const S = state.newstrade; if (S && S.cfg.mode !== m) act('newstrade:config', { mode: m }, m === 'live' ? 'live mode on: trades need your approval' : 'paper only'); } }, l)));
  const btnVal = h('button.vbtn', { type: 'button', title: 'Places and cancels a resting BTC order far below the market on Hyperliquid TESTNET (test funds). Needed once before live.', onclick: async () => { btnVal.disabled = true; btnVal.textContent = 'VALIDATING…'; const r = await invoke('hl:validate').catch((e) => ({ ok: false, error: e.message })); btnVal.disabled = false; btnVal.textContent = 'VALIDATE ON TESTNET'; toast(r.ok ? 'testnet validation passed' : `testnet validation failed: ${r.error}`, r.ok ? 'ok' : 'error'); V.lastVal = r; refreshHl(true); } }, 'VALIDATE ON TESTNET');
  const live = panel('Live · Hyperliquid', { cls: 'nt-live', tools: h('span', modeSeg, btnVal) });
  pane.append(stats, pipe.el, pos.el, study.el, live.el, set.el);
  // Settings built ONCE (re-rendered views would lose focus).
  const inputs = new Map();
  const grid = h('div.mm-params', ...FIELDS.map(([k, label, unit, min, max, step]) => {
    const el = h('input', { type: 'number', min, max, step });
    el.addEventListener('input', () => { el.dataset.dirty = '1'; });
    el.addEventListener('change', async () => { await act('newstrade:config', { strategy: { [k]: Number(el.value) } }, `${label.toLowerCase()} saved`); delete el.dataset.dirty; });
    inputs.set(k, el);
    return h('label', h('span', label), el, h('span.dim', unit));
  }));
  set.body.append(grid, h('div.mm-foot.dim', 'Leverage is capped at 3x whatever is typed. Risk per trade comes from the engine\'s risk settings (F7): the stop distance sets the size, so leverage changes margin, not the loss at the stop. Trades go to the "newsflash" paper book.'));
  V.els = { note, btnOn, btnPause, stats: stats.firstChild, pipe, pipeT, seg, pos, study, set, inputs, live, modeSeg, btnVal };
}

const schedule = perFrame(() => { if (V.visible && V.dirty) { V.dirty = false; try { render(); } catch (e) { console.error('[newstrade]', e); } } });
function show() {
  V.visible = true; V.dirty = true;
  invoke('newstrade:status').then((s) => { state.newstrade = s; V.dirty = true; schedule(); }).catch((e) => toast(`news trader: ${e.message}`, 'error'));
  schedule();
  clearInterval(V.timer);
  V.timer = setInterval(() => { V.dirty = true; schedule(); refreshHl(); }, 1000);
  refreshHl(true);
}
function hide() { V.visible = false; clearInterval(V.timer); V.timer = null; }

function render() {
  const E = V.els, S = state.newstrade, now = Date.now();
  if (!S || !S.cfg || !Array.isArray(S.pipe)) { mountKids(E.stats, h('div.vstat', h('span', 'News trader'), h('b', 'loading…'))); return; }
  E.btnOn.textContent = S.cfg.enabled ? 'ON' : 'OFF';
  E.btnOn.classList.toggle('on', !!S.cfg.enabled);
  E.btnPause.textContent = S.cfg.paused ? 'RESUME' : 'PAUSE';
  const llmOk = S.llm && S.llm.ok;
  mountKids(E.note, h('b.mm-env.paper', 'PAPER'), S.killed ? h('b.mm-kill', 'KILL SWITCH') : null, S.cfg.paused ? h('b.warn', 'PAUSED') : null,
    h('span.dim', `Claude ${S.llm ? S.llm.model : '—'}`), h(`span.${llmOk === false ? 'warn' : llmOk ? 'up' : 'dim'}`, llmOk === false ? `error: ${S.llm.error}` : llmOk ? `ok ${S.llm.latencyMs ? `${(S.llm.latencyMs / 1000).toFixed(1)}s` : ''}` : 'waiting for a headline'),
    ...['BTC', 'ETH', 'SOL'].map((c) => { const p = S.prices && S.prices[c]; return h('span.dim', `${c} ${p && p.p ? p.p.toLocaleString('en-US', { maximumFractionDigits: c === 'BTC' ? 0 : 2 }) : '—'}`); }));
  // ---- stats
  const cell = (k, v, sub, c = '') => h('div.vstat', h('span', k), h(`b${c ? '.' + c : ''}`, v), h('small', sub || ''));
  const P = S.position || {}, openPos = P.positions || [];
  const st = S.study && S.study.tradeable && S.study.tradeable[15];
  const analysed = S.pipe.filter((r) => r.read).length;
  mountKids(E.stats,
    cell('Book equity', usd(P.equity, 0), P.equity != null ? `paper · ${usd(P.pnl, 0)} since start` : 'paper book newsflash'),
    cell('Open', String(openPos.length), openPos.map((p) => `${p.coin} ${p.side} ${p.lev}x`).join(' · ') || 'no position'),
    cell('Today', `${S.day && S.day.date === new Date(now).toISOString().slice(0, 10) ? S.day.n : 0} / ${S.cfg.strategy.maxTradesPerDay}`, 'trades / daily cap (UTC)'),
    cell('Pipeline', `${S.watching} watching`, `${S.queue} queued · ${S.analysing} with Claude · ${analysed} read`),
    cell('Claude reads, 15 min later', st ? `${(st.hit * 100).toFixed(0)}% right` : 'learning', st ? `${st.n} tradeable reads · median ${pct(st.median)} after costs` : 'needs reads that are 15 min old', st ? (st.median > 0 ? 'up' : 'dn') : ''));
  // ---- pipeline
  E.seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.f === V.filter));
  const rows = S.pipe.filter((r) => V.filter === 'all' || (V.filter === 'traded' ? r.stage === 'traded' : ['queued', 'analysing', 'watching', 'traded'].includes(r.stage)));
  E.pipe.meta.textContent = `${S.pipe.length} headlines · publisher RSS feeds every 45 s, news via CryptoPanic every 60 s · prices: Hyperliquid · not investment advice`;
  const check = (r) => { const w = (r.watch || []).find((x) => x.m) || (r.watch || [])[0]; if (!w) return '—'; return w.m && w.m.movePct != null ? `${w.coin} ${pct(w.m.movePct)} · ${w.m.sigmas != null ? w.m.sigmas.toFixed(1) + 'σ' : ''}` : w.coin; };
  const reason = (r) => { const w = (r.watch || []).find((x) => x.state === r.stage) || (r.watch || [])[0]; return (w && w.reasons && w.reasons.length ? w.reasons : r.reasons || []).join('; ') || (r.read && r.read.summary) || ''; };
  mountKids(E.pipeT, h('thead', h('tr', h('th.l', 'Age'), h('th.l', 'Source'), h('th.l', 'Headline'), h('th.l', 'Claude'), h('th.l', 'Price check'), h('th.l', 'State'))),
    h('tbody', ...(rows.length ? rows.slice(0, 80).map((r) => h('tr', { title: `${r.title}\n${r.read ? `Claude: ${r.read.summary} (${r.read.novelty}, ${r.read.verification})` : ''}\n${reason(r)}` },
      td(ago(r.t, now), 'dim'), td(`${r.source || ''} ${r.tier || ''}`, 'l dim'), td(r.title, 'l nt-title'), td(readText(r.read), 'l mono'), td(check(r), 'l mono'),
      td(h('div', h(`span.mm-tag.${STAGE[r.stage] || 'dim'}`, r.stage.toUpperCase()), h('div.dim.nt-why', reason(r).slice(0, 160))), 'l nt-state')))
      : [h('tr', h('td.wrap.dim', { colspan: 6 }, 'Waiting for headlines. Feeds are polled continuously; only fresh, market-relevant news reaches Claude.'))])));
  // ---- position & trades
  const posRows = openPos.map((p) => h('tr', td(p.coin, 'l hi'), td(p.side, p.side === 'long' ? 'up' : 'dn'), td(`${p.lev}x`), td(p.entry ? p.entry.toPrecision(6) : '—'), td(p.stop ? p.stop.toPrecision(6) : '—', 'dim'), td(p.tp ? p.tp.toPrecision(6) : '—', 'dim'), td(usd(p.upnl ?? p.unrealized), (p.upnl ?? p.unrealized) >= 0 ? 'up' : 'dn')));
  mountKids(E.pos.body,
    posRows.length ? h('table.vt', h('thead', h('tr', h('th.l', 'Coin'), h('th', 'Side'), h('th', 'Lev'), h('th', 'Entry'), h('th', 'Stop'), h('th', 'Take'), h('th', 'P&L'))), h('tbody', ...posRows)) : h('div.mm-empty.dim', 'No open position.'),
    h('div.nt-sub', 'Recent trades'),
    S.trades.length ? h('div', ...S.trades.slice(0, 12).map((t) => h('div.mm-ev', h('span.dim.mono', new Date(t.t).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })), ' ', h(`b.${t.side === 'long' ? 'up' : 'dn'}`, `${t.side.toUpperCase()} ${t.coin} ${t.lev}x`), h('span.dim', ` stop ${t.stopPct}% · take ${t.takePct}% · conf ${Number(t.confidence).toFixed(2)}`), h('div.dim.mm-evr', t.title)))) : h('div.mm-empty.dim', 'No trades yet. Most headlines are not tradeable: that is the point of the filters.'));
  // ---- study
  const sr = (x) => (x ? [td(String(x.n)), td(`${(x.hit * 100).toFixed(0)}%`, x.hit > 0.5 ? 'up' : 'dn'), td(pct(x.median), x.median > 0 ? 'up' : 'dn')] : [td('—'), td('—'), td('—')]);
  const block = (label, o) => [5, 15, 60].map((m) => h('tr', td(`${label} · +${m} min`, 'l'), ...sr(o && o[m])));
  E.study.meta.textContent = `price after each read vs Claude's direction, minus ${S.study ? S.study.costPct : '—'}% costs`;
  mountKids(E.study.body, h('table.vt', h('thead', h('tr', h('th.l', 'Reads'), h('th', 'n'), h('th', 'Right'), h('th', 'Median'))), h('tbody', ...block('Tradeable', S.study && S.study.tradeable), ...block('All', S.study && S.study.all))),
    h('div.mm-foot.dim', 'Includes reads that were never traded. If "Tradeable" stays at or below 50% right, or its median stays negative, the reads are not worth trading: raise the confidence bar or stop.'));
  // ---- live
  const LV = S.live || {}, HS = state.hl || null;
  E.modeSeg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.m === (LV.mode || 'paper')));
  const rd = HS && HS.readiness;
  E.live.meta.textContent = rd ? (rd.available ? 'UNLOCKED: each trade still needs your approval' : `locked · ${rd.checks.filter((c) => c.ok).length}/${rd.checks.length} checks`) : 'status unknown';
  const val = HS && HS.validation;
  const props = (LV.proposals || []).map((p) => h('div.mm-pr.nt-prop',
    h('div', h(`b.${p.side === 'long' ? 'up' : 'dn'}`, `LIVE ${p.side.toUpperCase()} ${p.coin} ${p.lev}x`), h('span.mono', ` $${p.notional} · margin $${p.margin} · at stop $${p.risk}`), h('span.dim', ` · ${Math.max(0, Math.round((p.expiresAt - now) / 1000))}s left`), h('div.dim.mm-evr', p.title)),
    h('div.mm-pra', h('button.vbtn.good', { type: 'button', onclick: () => act('newstrade:approve', { id: p.id, approve: true }, 'sent to Hyperliquid') }, 'APPROVE'), h('button.vbtn', { type: 'button', onclick: () => act('newstrade:approve', { id: p.id, approve: false }, 'rejected') }, 'REJECT'))));
  const acct = LV.account;
  mountKids(E.live.body,
    ...props,
    LV.error ? h('div.mm-warn', `Hyperliquid: ${LV.error}`) : null,
    h('div.nt-checks', ...(rd ? rd.checks : []).map((c) => h('div.nt-check', h(`b.${c.ok ? 'up' : 'dn'}`, c.ok ? '✓' : '✗'), ' ', h('span', c.label), h('div.dim', c.detail)))),
    h('div.nt-keys.dim', HS ? `Account ${HS.account || 'not set (Settings › Hyperliquid wallet address)'} · testnet key ${HS.testnetKey ? `✓ ${String(HS.agentTestnet).slice(0, 10)}…` : '✗'} · mainnet key ${HS.mainnetKey ? `✓ ${String(HS.agentMainnet).slice(0, 10)}…` : '✗'}${val ? ` · testnet validated ${new Date(val.at).toLocaleDateString('en-GB')}` : ''}` : 'loading…'),
    V.lastVal && !V.lastVal.ok ? h('div.mm-warn', `Validation failed at "${(V.lastVal.steps || []).filter((x) => !x.ok).map((x) => x.name)[0] || 'start'}": ${V.lastVal.error}`) : null,
    acct ? h('div.dim.nt-keys', `Live account $${Number(acct.accountValue).toFixed(2)} · ${acct.positions.length} position(s)${acct.positions.map((p) => ` · ${p.coin} ${p.szi > 0 ? 'long' : 'short'} ${Math.abs(p.szi)} @ ${p.entryPx}`).join('')}`) : null,
    (LV.trades || []).length ? h('div', h('div.nt-sub', 'Live orders'), ...LV.trades.slice(0, 8).map((t) => h('div.mm-ev', h('span.dim.mono', new Date(t.t).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })), ' ', h('b', `${t.side.toUpperCase()} ${t.coin} ${t.lev}x`), h('span.dim', ` ${t.status} · ${t.sz ?? ''} @ ${t.avgPx ?? '—'} · stop ${t.stop} · take ${t.tp}`)))) : null,
    h('div.mm-foot.dim', `Live unlocks only when every check passes. The news trader needs ${LV.gate ? `${LV.gate.minTrades} paper trades over ${LV.gate.minDays}+ days` : 'its paper record'}, profit factor ≥ 1.2, under 15% drawdown. Risk ${LV.liveRiskPct ?? '—'}% of the account per trade, margin (isolated) within your cap. Stop and take-profit sit on the exchange. Hyperliquid is on the FCA warning list.`));
  // ---- settings (values only; never rebuilt)
  for (const [k] of FIELDS) { const el = E.inputs.get(k); if (el && el !== document.activeElement && !el.dataset.dirty) el.value = S.cfg.strategy[k]; }
}

registerView({ id: 'newstrade', title: 'NEWS TRADER', key: '', mount, show, hide });

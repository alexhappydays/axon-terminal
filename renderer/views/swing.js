// STOCK BOT: the US stock swing desk (engine/stocks/swing/desk.js). Two long-only paper books with
// separate capital and limits: CORE (large caps and ETFs, buy sharp dips in an uptrend) and SMALL
// (smaller names, buy 52-week-high breakouts). Decisions once a day after the US close; orders fill at
// the next open. Trading 212 is connected read-only. Everything shown comes from swing:status or the
// 'swing' push; nothing here invents a value.
import { h, mountKids, bus, state, invoke, registerView, toast, perFrame } from '../ui/core.js';

// =====================================================================================
// Pure helpers (exported for tests)
// =====================================================================================
export const usd = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : `${v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`);
export const sUsd = (v, d = 2) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}$${Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`);
export const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${(v * 100).toFixed(d)}%`);
export const signCls = (v) => (v > 0 ? 'up' : v < 0 ? 'dn' : '');
/** UK-facing local time ("Mon 21:20"); the app runs on the user's machine, so local = their time. */
export const localWhen = (t) => (t ? new Date(t).toLocaleString('en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
export function perfLine(p) {
  if (!p || !p.trades) return 'no closed trades yet';
  return `${p.trades} trades · win ${(p.winRate * 100).toFixed(0)}% · PF ${p.pf == null ? '—' : p.pf.toFixed(2)} · net ${sUsd(p.net, 0)}`;
}
export const BOOK_LABEL = { core: 'CORE · large caps & ETFs', small: 'SMALL · smaller names' };
// Editable book limits (bounds mirror engine/stocks/swing/risk.js BOUNDS; the engine clamps again).
export const FIELDS = [
  ['capital', 'Capital (on reset)', '$', 500, 1e7, 100],
  ['riskPct', 'Risk per trade', '% eq', 0.1, 2, 0.05],
  ['maxPosPct', 'Max position', '% eq', 2, 40, 1],
  ['maxPositions', 'Max positions', '', 1, 15, 1],
  ['maxNewPerDay', 'New entries / day', '', 1, 10, 1],
  ['dailyLossPct', 'Daily loss stop', '%', 0.5, 10, 0.5],
  ['maxDrawdownPct', 'Drawdown stop', '%', 3, 40, 1],
  ['fxBps', 'FX fee per side', 'bps', 0, 100, 1],
  ['slipBps', 'Slippage per side', 'bps', 0, 100, 1],
];

// =====================================================================================
// View
// =====================================================================================
const V = { visible: false, dirty: true, els: null, tab: 'signals', sigBook: 'core', timer: null };
const td = (text, c = '') => h(`td${c ? '.' + c.split(' ').filter(Boolean).join('.') : ''}`, text);
function panel(title, { cls = '', tools = null } = {}) {
  const meta = h('span.vp-meta'), body = h('div.vp-b');
  const el = h(`section.vp${cls ? '.' + cls : ''}`, h('header.vp-h', h('span.vp-t', title), meta, tools ? h('span.vp-tools', tools) : null), body);
  return { el, body, meta };
}
const inflight = new Set();
async function act(ch, arg, okMsg) {
  const key = ch + JSON.stringify(arg ?? null);
  if (inflight.has(key)) return null;
  inflight.add(key);
  try {
    const r = await invoke(ch, arg);
    if (r && r.ok === false) toast(r.reason || 'refused', 'error'); else if (okMsg) toast(okMsg, 'ok');
    const s = await invoke('swing:status').catch(() => null);
    if (s) { state.swing = s; V.dirty = true; schedule(); }
    return r;
  } catch (e) { toast(e.message, 'error'); return null; } finally { inflight.delete(key); }
}
// The push only marks the view dirty; subscribed at module load so it never depends on mount().
bus.on('swing', (s) => { if (s && typeof s === 'object') state.swing = s; V.dirty = true; if (V.visible) schedule(); });

function mount(root) {
  const wrap = h('div.vw.sw');
  root.appendChild(wrap);
  const note = h('span.vw-note.sw-note');
  const modeSeg = h('span.vseg');
  const btnPause = h('button.vbtn', { type: 'button', onclick: () => act('swing:config', { paused: !(state.swing && state.swing.cfg.paused) }) }, 'PAUSE');
  const btnScan = h('button.vbtn', { type: 'button', title: 'Run the daily scan now. During US market hours it only previews (no orders).', onclick: () => act('swing:scan', {}, 'scan finished') }, 'SCAN NOW');
  const body = h('div.vw-body');
  mountKids(wrap, h('div.vw-bar', h('span.vw-code', 'SWING'), h('span.vw-title', 'Stock bot · US swing'), note, h('span.sw-ctl', modeSeg, btnPause, btnScan)), body);
  const pane = h('div.vw-pane.on.sw-grid');
  body.appendChild(pane);

  const stats = h('section.vp.sw-stats', h('div.vstats'));
  const books = {};
  for (const b of ['core', 'small']) {
    const flat = h('button.vbtn.bad', { type: 'button', title: `Sell every ${b.toUpperCase()} position (at the next open if the market is closed)`, onclick: () => { if (confirm(`Sell every ${b.toUpperCase()} paper position?`)) act('swing:flatten', { book: b }, 'sell orders placed'); } }, 'FLATTEN');
    books[b] = panel(BOOK_LABEL[b], { cls: `sw-book sw-${b}`, tools: flat });
  }
  const prop = panel('Approvals', { cls: 'sw-prop' });
  const t212 = panel('Trading 212', { cls: 'sw-t212', tools: h('button.vbtn', { type: 'button', onclick: () => act('swing:t212', undefined) }, 'REFRESH') });
  const dec = panel('Decision stream', { cls: 'sw-dec' });
  const tabs = h('span.vseg.sw-tabs', ...['signals', 'trades', 'settings', 'research'].map((t) => h('button', { type: 'button', 'data-t': t, onclick: () => { V.tab = t; V.dirty = true; schedule(); } }, t.toUpperCase())));
  const main = panel('Signals', { cls: 'sw-main', tools: tabs });
  pane.append(stats, books.core.el, books.small.el, h('div.sw-side', prop.el, t212.el), main.el, dec.el);

  // Settings: built ONCE (the view re-renders every second; rebuilt inputs would lose focus and typing).
  const inputs = new Map();
  const mkInput = (b, key, label, unit, min, max, step) => {
    const el = h('input', { type: 'number', min, max, step });
    el.addEventListener('input', () => { el.dataset.dirty = '1'; });
    el.addEventListener('change', async () => { await act('swing:config', { books: { [b]: { [key]: Number(el.value) } } }, `${b} ${label.toLowerCase()} saved`); delete el.dataset.dirty; });
    el.addEventListener('blur', () => { setTimeout(() => { delete el.dataset.dirty; }, 0); });
    inputs.set(`${b}.${key}`, el);
    return h('label', h('span', label), el, h('span.dim', unit));
  };
  const toggles = new Map();
  const bookCols = ['core', 'small'].map((b) => {
    const en = h('input', { type: 'checkbox' });
    en.addEventListener('change', () => act('swing:config', { books: { [b]: { enabled: en.checked } } }, `${b} ${en.checked ? 'on' : 'off'}`));
    toggles.set(b, en);
    const reset = h('button.vbtn.bad', { type: 'button', title: 'Delete this book\'s paper positions and history and restart from its capital (asks to confirm)', onclick: () => act('swing:reset', { book: b }, `${b} book reset`) }, 'RESET BOOK');
    return h('div.sw-col', h('div.sw-colh', h('b', b.toUpperCase()), h('label.sw-en', en, ' trading on'), reset), h('div.mm-params', ...FIELDS.map(([k, l, u, mi, ma, st]) => mkInput(b, k, l, u, mi, ma, st))));
  });
  const envSel = h('select', h('option', { value: 'demo' }, 'Demo (practice account)'), h('option', { value: 'live' }, 'Live (real account, read-only)'));
  envSel.addEventListener('change', () => act('swing:config', { t212Env: envSel.value }, `Trading 212: ${envSel.value} key`));
  const filt = h('input', { type: 'checkbox' });
  filt.addEventListener('change', () => act('swing:config', { t212Filter: filt.checked }, filt.checked ? 'only Trading 212 instruments' : 'all US stocks'));
  const settings = h('div.sw-settings', h('div.sw-cols', ...bookCols),
    h('div.sw-t212set', h('label', 'Trading 212 key type ', envSel), h('label', filt, ' only trade stocks Trading 212 offers')),
    h('div.mm-foot.dim', 'The engine clamps every value; the form shows what it applied. The FX fee default is Trading 212\'s 0.15% per side on a GBP account. Keys: Settings › API keys.'));
  V.els = { note, modeSeg, btnPause, btnScan, stats: stats.firstChild, books, prop, t212, dec, main, inputs, toggles, envSel, filt, settings };
}

const schedule = perFrame(() => { if (V.visible && V.dirty) { V.dirty = false; try { render(); } catch (e) { console.error('[swing]', e); } } });
function show() {
  V.visible = true; V.dirty = true;
  invoke('swing:status').then((s) => { state.swing = s; V.dirty = true; schedule(); }).catch((e) => toast(`stock bot: ${e.message}`, 'error'));
  schedule();
  clearInterval(V.timer);
  V.timer = setInterval(() => { V.dirty = true; schedule(); }, 1000);
}
function hide() { V.visible = false; clearInterval(V.timer); V.timer = null; }

function render() {
  const E = V.els, S = state.swing;
  if (!S || !S.books || !S.cfg) { mountKids(E.stats, h('div.vstat', h('span', 'Stock bot'), h('b', 'loading…'))); return; }
  const editing = (el) => el === document.activeElement || el.dataset.dirty;
  // ---- bar
  mountKids(E.modeSeg, ...[['auto', 'AUTO'], ['approve', 'APPROVE']].map(([m, l]) => h(`button${S.cfg.mode === m ? '.on' : ''}`, {
    type: 'button', title: m === 'auto' ? 'Paper orders are placed automatically after the close' : 'Entries wait overnight for your approval; unapproved ones lapse at the open',
    onclick: () => { if (S.cfg.mode !== m) act('swing:config', { mode: m }, `mode: ${m}`); },
  }, l)));
  E.btnPause.textContent = S.cfg.paused ? 'RESUME' : 'PAUSE';
  E.btnScan.disabled = !!S.scanning;
  const reg = (k, name) => { const r = S.regime && S.regime[k]; return h(`span.sw-reg.${r ? (r.up ? 'up' : 'dn') : 'dim'}`, { title: r ? `${name} ${r.close.toFixed(2)} vs 200-day ${r.sma200.toFixed(2)}` : 'known after the first scan' }, `${name} ${r ? (r.up ? '▲ above 200d' : '▼ below 200d') : '—'}`); };
  mountKids(E.note, h('b.mm-env.paper', 'PAPER'), S.killed ? h('b.mm-kill', 'KILL SWITCH') : null, S.cfg.paused ? h('b.warn', 'PAUSED') : null,
    h('span.dim', `${S.strategy.id} v${S.strategy.version}`), reg('core', 'SPY'), reg('small', 'IWM'),
    S.configured ? null : h('b.warn', 'add Alpaca keys in Settings'));
  // ---- stats
  const cell = (k, v, sub, c = '') => h('div.vstat', h('span', k), h(`b${c ? '.' + c : ''}`, v), h('small', sub || ''));
  const C = S.books.core, M = S.books.small;
  const tot = C.equity + M.equity, start = C.startCash + M.startCash;
  const ls = S.lastScan;
  const scanTxt = S.scanning ? `${S.scanning.phase}${S.scanning.total ? ` ${S.scanning.done}/${S.scanning.total}` : ''}` : ls ? `${ls.session}${ls.dataFresh ? '' : ' (stale data)'}` : 'not yet';
  mountKids(E.stats,
    cell('Both books', usd(tot, 0), `${sUsd(tot - start, 0)} since start`, signCls(tot - start)),
    cell('Core', usd(C.equity, 0), perfLine(C.perf), signCls(C.equity - C.startCash)),
    cell('Small', usd(M.equity, 0), perfLine(M.perf), signCls(M.equity - M.startCash)),
    cell('Today', sUsd(C.dayPnl + M.dayPnl, 0), 'both books, marked to market', signCls(C.dayPnl + M.dayPnl)),
    cell(S.scanning ? 'Scanning' : 'Last scan', scanTxt, S.lastScanError ? `error: ${S.lastScanError.error}`.slice(0, 80) : ls ? `${ls.symbols} symbols · ${localWhen(ls.at)}` : 'runs after the US close', S.lastScanError ? 'warn' : ''),
    cell('Next scan', S.scanning ? 'running' : !S.configured ? 'needs Alpaca keys' : S.nextScanAfter && S.nextScanAfter <= Date.now() + 30e3 ? 'due now' : localWhen(S.nextScanAfter), `US market ${S.session ? S.session.state : '—'}`, S.configured ? '' : 'warn'),
    cell('Trading 212', S.t212.configured ? (S.t212.ok ? 'connected' : S.t212.error ? 'error' : 'checking') : 'not connected', S.t212.configured ? `${S.t212.env} key · read-only` : 'add the key in Settings', S.t212.configured && S.t212.ok ? 'up' : S.t212.error ? 'warn' : ''));
  // ---- books
  for (const b of ['core', 'small']) {
    const B = S.books[b], P = E.books[b];
    P.meta.textContent = `${B.cfg.enabled ? '' : 'OFF · '}${B.positions.length}/${B.cfg.maxPositions} positions · risk ${B.cfg.riskPct}%/trade · cash ${usd(B.cash, 0)}`;
    const pend = B.orders.filter((o) => o.side === 'buy');
    const rows = B.positions.map((p) => h('tr', td(p.sym, 'l hi'), td(String(p.qty)), td(usd(p.avg)), td(usd(p.px)), td(p.stop == null ? '—' : usd(p.stop), 'dim'), td(sUsd(p.unrealized), signCls(p.unrealized)),
      td(p.avg && p.px ? pct(p.px / p.avg - 1) : '—', signCls(p.px - p.avg)), td(p.entrySession || '—', 'dim'), td(p.exitPending ? 'selling at open' : 'holding', `l ${p.exitPending ? 'warn' : 'dim'}`)))
      .concat(pend.map((o) => h('tr.sw-pend', td(o.sym, 'l'), td(String(o.qty)), td('—'), td('—'), td('—'), td('—'), td('—'), td('—'), td('buy at next open', 'l amb'))));
    mountKids(P.body, rows.length ? h('table.vt', h('thead', h('tr', h('th.l', 'Symbol'), h('th', 'Shares'), h('th', 'Avg'), h('th', 'Last'), h('th', 'Stop'), h('th', 'P&L'), h('th', '%'), h('th', 'Since'), h('th.l', 'State'))), h('tbody', ...rows))
      : h('div.mm-empty.dim', B.cfg.enabled ? (b === 'core' ? 'No positions. Core buys sharp dips in liquid stocks and ETFs that are above their 200-day average, while SPY is too.' : 'No positions. Small buys new 52-week closing highs on heavy volume, while IWM is above its 200-day average.') : 'This book is switched off (Settings tab).'));
  }
  // ---- approvals
  mountKids(E.prop.body, ...(S.proposals.length ? S.proposals.map((p) => h('div.mm-pr',
    h('div', h('b.hi', p.sym), h('span.dim', ` ${p.book.toUpperCase()}`), h('span.mono', ` ${p.shares} sh ≈ ${usd(p.shares * p.close, 0)}`), h('span.dim', ` · stop ${usd(p.stop)}`)),
    h('div.mm-pra', h('button.vbtn.good', { type: 'button', onclick: () => act('swing:approve', { id: p.id, approve: true }, 'queued for the open') }, 'APPROVE'),
      h('button.vbtn', { type: 'button', onclick: () => act('swing:approve', { id: p.id, approve: false }, 'rejected') }, 'REJECT'))))
    : [h('div.mm-empty.dim', S.cfg.mode === 'approve' ? 'No proposals. After each US close, entries wait here until the next open.' : 'AUTO mode: paper entries are placed for you. Switch to APPROVE to decide each one.')]));
  // ---- Trading 212
  const T = S.t212;
  const kv = (k, v, cl = '') => h('div.vstat', h('span', k), h(`b${cl ? '.' + cl : ''}`, v));
  if (!T.configured) mountKids(E.t212.body, h('div.mm-empty.dim', 'Add your Trading 212 API key and secret in Settings › API keys. Read-only: the bot shows your account and positions, and only scans stocks Trading 212 offers. It places no orders there.'));
  else {
    const sm = T.summary, cur = (sm && sm.currency) || '';
    const money = (v) => (v == null ? '—' : `${v.toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${cur}`);
    mountKids(E.t212.body, T.error ? h('div.mm-warn', T.error) : null,
      h('div.vstats.mm-kv', kv('Account value', money(sm && sm.total)), kv('Cash', money(sm && sm.cash)), kv('Invested', money(sm && sm.invested))),
      h('div.mm-foot.dim', `${T.env.toUpperCase()} key · ${T.instruments != null ? `${T.instruments.toLocaleString('en-US')} US instruments listed · ` : ''}${T.positions ? `${T.positions.length} position(s) in your account` : ''} · checked ${localWhen(T.at)}`));
  }
  // ---- main tabs
  E.main.el.querySelectorAll('.sw-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.t === V.tab));
  E.main.el.querySelector('.vp-t').textContent = { signals: 'Signals', trades: 'Closed trades', settings: 'Settings', research: 'Research' }[V.tab];
  if (V.tab === 'signals') {
    const sc = S.preview && (!ls || S.preview.at > ls.at) ? S.preview : ls;
    E.main.meta.textContent = sc ? `${sc === S.preview ? 'PREVIEW (no orders) · ' : ''}session ${sc.session} · ${sc.symbols} symbols` : '';
    const seg = h('span.vseg.sw-sub', ...['core', 'small'].map((b) => h(`button${V.sigBook === b ? '.on' : ''}`, { type: 'button', onclick: () => { V.sigBook = b; V.dirty = true; schedule(); } }, b.toUpperCase())));
    const bk = sc && sc.books && sc.books[V.sigBook];
    const cand = bk ? bk.candidates : [];
    const exits = bk ? bk.exits : [];
    mountKids(E.main.body, h('div.sw-subbar', seg, bk ? h('span.dim', `${bk.scanned} scanned · ${cand.length} setups · ${bk.entries.length + bk.proposals.length} taken · ${exits.length} exits`) : null),
      exits.length ? h('div.sw-exits', ...exits.map((x) => h('div', h('b.warn', 'EXIT '), h('b', x.sym), h('span.dim', ` ${x.reason}`)))) : null,
      cand.length ? h('table.vt', h('thead', h('tr', h('th.l', 'Symbol'), h('th', 'Score'), h('th', 'Close'), h('th', 'Stop'), h('th', 'Shares'), h('th.l', 'Decision'))),
        h('tbody', ...cand.map((c) => h('tr', { title: Object.entries(c.f || {}).map(([k, v]) => `${k} ${v}`).join(' · ') }, td(c.sym, 'l hi'), td(String(c.score)), td(usd(c.close)), td(usd(c.stop), 'dim'), td(String(c.shares)),
          td(c.approved ? (sc.placed ? 'taken' : 'would take') : c.reasons.join('; '), `l ${c.approved ? 'up' : 'dim'} wrap`)))))
        : h('div.mm-empty.dim', sc ? `No ${V.sigBook} setups at the last close. Most days have none: the rules are strict on purpose.` : 'The first scan runs after the US close (from 21:20 UK time). The first run downloads about 15 months of daily history for every US stock; it takes a few minutes.'));
  } else if (V.tab === 'trades') {
    E.main.meta.textContent = 'paper';
    const all = [...S.books.core.trades, ...S.books.small.trades].sort((a, b) => b.exitAt - a.exitAt);
    mountKids(E.main.body, all.length ? h('table.vt', h('thead', h('tr', h('th.l', 'Book'), h('th.l', 'Symbol'), h('th', 'Opened'), h('th', 'Closed'), h('th', 'Shares'), h('th', 'Cost'), h('th', 'P&L'), h('th', '%'), h('th.l', 'Exit reason'))),
      h('tbody', ...all.map((t) => h('tr', td(t.book.toUpperCase(), 'l dim'), td(t.sym, 'l hi'), td(new Date(t.entryAt).toLocaleDateString('en-GB')), td(new Date(t.exitAt).toLocaleDateString('en-GB')), td(String(t.qty)), td(usd(t.cost, 0)),
        td(sUsd(t.pnl), signCls(t.pnl)), td(pct(t.ret), signCls(t.ret)), td(t.reason, 'l dim mm-ell')))))
      : h('div.mm-empty.dim', 'No closed trades yet. Swing trades last days to weeks; judge the books after 100+ trades, not a handful.'));
  } else if (V.tab === 'settings') {
    E.main.meta.textContent = 'per book';
    if (E.main.body.firstChild !== E.settings || E.main.body.childNodes.length !== 1) mountKids(E.main.body, E.settings);
    for (const b of ['core', 'small']) {
      for (const [k] of FIELDS) { const el = E.inputs.get(`${b}.${k}`); if (el && !editing(el)) el.value = S.cfg.books[b][k]; }
      const t = E.toggles.get(b); if (t !== document.activeElement) t.checked = !!S.cfg.books[b].enabled;
    }
    if (E.envSel !== document.activeElement) E.envSel.value = S.cfg.t212Env;
    if (E.filt !== document.activeElement) E.filt.checked = !!S.cfg.t212Filter;
  } else {
    const RS = S.research;
    E.main.meta.textContent = RS ? `${RS.symbols.toLocaleString('en-US')} stocks · ${RS.from} → ${RS.to}` : '';
    if (!RS) { mountKids(E.main.body, h('div.mm-empty.dim', 'No research summary in this build.')); return; }
    const r = (x) => h('tr', td(String(x.trades)), td(x.winRate == null ? '—' : `${(x.winRate * 100).toFixed(0)}%`), td(pct(x.avgRet, 2), signCls(x.avgRet)), td(x.pf == null ? '—' : x.pf.toFixed(2), x.pf >= 1.2 ? 'up' : x.pf < 1 ? 'dn' : ''), td(pct(x.cagr), signCls(x.cagr)), td(pct(x.maxDD, 0), 'dn'));
    const rowsFor = (sc) => ['core', 'small'].flatMap((b) => [['first', `before ${RS.split.slice(0, 4)}`], ['second', `${RS.split.slice(0, 4)} on`]].map(([k, l]) => { const tr = r(sc[b][k]); tr.prepend(td(`${b.toUpperCase()} · ${l}`, 'l')); return tr; }));
    mountKids(E.main.body, h('div.mm-warn', RS.verdict),
      ...RS.scenarios.map((sc) => h('div.sw-rs', h('div.sw-rsh', sc.label), h('table.vt', h('thead', h('tr', h('th.l', 'Book · period'), h('th', 'Trades'), h('th', 'Win'), h('th', 'Avg/trade'), h('th', 'PF'), h('th', 'CAGR'), h('th', 'Max DD'))), h('tbody', ...rowsFor(sc))))),
      h('div.mm-foot.dim', `Benchmark (${RS.benchmark.label}): CAGR ${pct(RS.benchmark.first.cagr)} / ${pct(RS.benchmark.second.cagr)}, max drawdown ${pct(RS.benchmark.first.maxDD, 0)} / ${pct(RS.benchmark.second.maxDD, 0)}.`),
      h('ul.mm-why', ...RS.caveats.map((c) => h('li', c))),
      h('div.mm-foot.dim', 'Method and code: docs/STOCK_SWING.md and scripts/swing_backtest.js. Not investment advice.'));
  }
  // ---- decisions
  mountKids(E.dec.body, ...(S.decisions.length ? S.decisions.slice(0, 80).map((d) => h('div.mm-ev', h('span.dim.mono', new Date(d.t).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })), ' ',
    h(`b.${['entry', 'filled', 'proposal'].includes(d.kind) ? 'up' : ['exit', 'closed', 'blocked', 'cancel'].includes(d.kind) ? 'warn' : 'dim'}`, d.kind.toUpperCase()), ' ', d.book ? h('span.dim', d.book.toUpperCase()) : null, ' ', d.sym ? h('b', d.sym) : null, h('div.dim.mm-evr', d.text || '')))
    : [h('div.mm-empty.dim', 'Scans, entries, stops and exits appear here.')]));
}

registerView({ id: 'swing', title: 'STOCK BOT', key: '', mount, show, hide });

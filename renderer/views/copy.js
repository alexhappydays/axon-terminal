// COPY: copies Solana wallets that buy early and are proven profitable (the wallet scout), plus wallets
// you add. Everything comes from copy:status or the 'copy' push. Inputs are built ONCE in mount
// (CLAUDE.md): a refresh only writes .value when the field is not focused and not being edited.
import { h, mountKids, bus, state, invoke, registerView, toast, perFrame } from '../ui/core.js';

// =====================================================================================
// Pure helpers (exported for tests)
// =====================================================================================
export const solf = (v, d = 4) => (v == null || !Number.isFinite(v) ? '—' : `${v < 0 ? '−' : ''}${Math.abs(v).toFixed(d)} SOL`);
export const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(d)}%`);
export const short = (m) => (m ? `${m.slice(0, 4)}…${m.slice(-4)}` : '');
export const ago = (t, now = Date.now()) => { if (!t) return '—'; const s = Math.max(0, Math.round((now - t) / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`; };
export const ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** One-line summary of a wallet score (or why it failed). */
export function scoreLine(r) {
  if (!r || !r.stats) return 'not scored yet';
  const s = r.stats;
  const parts = [`${s.trips} trades`, `net ${solf(s.netSol, 2)}`, `win ${s.winRate == null ? '—' : Math.round(s.winRate * 100) + '%'}`, `copier ${pct(s.copyRetPct)}/trade`, `early ${s.earlyShare == null ? '—' : Math.round(s.earlyShare * 100) + '%'}`];
  return r.pass ? `PASS · ${parts.join(' · ')}` : `${(r.fails && r.fails[0]) || 'fails a gate'} · ${parts.join(' · ')}`;
}
export const FIELDS = [
  ['sizeSol', 'Buy size', 'SOL', 0.005, 1, 0.005],
  ['minLeaderSol', 'Copy buys of at least', 'SOL', 0.01, 50, 0.05],
  ['maxAgeSec', 'Skip if seen later than', 's', 10, 600, 5],
  ['tpPct', 'Take profit (backstop)', '%', 5, 2000, 5],
  ['slPct', 'Stop loss (backstop)', '%', 3, 90, 1],
  ['partialPct', 'Sell at target', '%', 0, 100, 5],
  ['trailPct', 'Trail the rest by', '%', 5, 80, 1],
  ['maxOpen', 'Max open positions', '', 1, 5, 1],
  ['maxAuto', 'Auto wallets to copy', '', 1, 15, 1],
  ['slippageBps', 'Max slippage', 'bps', 50, 2500, 50],
  ['maxTop10Pct', 'Max top-10 holders', '%', 10, 100, 5],
  ['maxRoundTripLossPct', 'Max buy+sell loss', '%', 1, 30, 1],
  ['maxImpactPct', 'Max price impact', '%', 0.5, 20, 0.5],
  ['pollSec', 'Check wallets every', 's', 2, 30, 1],
  ['rpcPerMin', 'Scout RPC budget', '/min', 30, 600, 10],
];
const STAGE_CLS = { BOUGHT: 'up', MIRRORED: 'up', UNSAFE: 'dn', FAILED: 'dn', UNKNOWN: 'dn', SKIPPED: 'dim', RETRY: 'dim' };

// =====================================================================================
// View
// =====================================================================================
const V = { visible: false, dirty: true, els: null, timer: null };
const td = (text, c = '') => h(`td${c ? '.' + c.split(' ').filter(Boolean).join('.') : ''}`, text);
function panel(title, cls) {
  const meta = h('span.vp-meta'), body = h('div.vp-b');
  return { el: h(`section.vp.${cls}`, h('header.vp-h', h('span.vp-t', title), meta), body), body, meta };
}
async function refresh() { const s = await invoke('copy:status').catch(() => null); if (s) { state.copy = s; V.dirty = true; schedule(); } }
const busy = new Set();
async function act(ch, arg, okMsg) {
  const key = ch + JSON.stringify(arg || {});
  if (busy.has(key)) return null;
  busy.add(key);
  try {
    const r = await invoke(ch, arg);
    if (r && r.ok === false) toast(r.reason || 'refused', 'error'); else if (okMsg) toast(okMsg, 'ok');
    await refresh();
    return r;
  } catch (e) { toast(e.message, 'error'); return null; } finally { busy.delete(key); }
}
bus.on('copy', (s) => { if (s && typeof s === 'object') state.copy = s; V.dirty = true; if (V.visible) schedule(); });

function field(label, el, unit = '') { return h('label', h('span', label), el, h('span.dim', unit)); }
function numInput(min, max, step) { const el = h('input', { type: 'number', min, max, step }); el.addEventListener('input', () => { el.dataset.dirty = '1'; }); return el; }

function mount(root) {
  const wrap = h('div.vw.cp');
  root.appendChild(wrap);
  const note = h('span.vw-note');
  const body = h('div.vw-body');
  mountKids(wrap, h('div.vw-bar', h('span.vw-code', 'COPY'), h('span.vw-title', 'Copy early, proven wallets → Jupiter · Solana'), note), body);
  const pane = h('div.vw-pane.on.cp-grid');
  body.appendChild(pane);
  const stats = h('section.vp.cp-stats', h('div.vstats'));
  const wal = panel('Your wallets', 'cp-wal'), lead = panel('Scout: proven early wallets', 'cp-lead'), set = panel('Strategy', 'cp-set'), live = panel('Live session', 'cp-live');
  const pos = panel('Open positions', 'cp-pos'), feed = panel('Wallet activity', 'cp-feed'), done = panel('Closed trades', 'cp-done');
  pane.append(stats, wal.el, lead.el, set.el, live.el, pos.el, feed.el, done.el);

  // ---- Your wallets (built once)
  const addr = h('input', { type: 'text', placeholder: 'Solana wallet address', autocomplete: 'off', spellcheck: 'false' });
  const label = h('input', { type: 'text', placeholder: 'Label (optional)', maxlength: 32, autocomplete: 'off' });
  const add = h('button.btn.primary', 'Add & copy'), check = h('button.btn', 'Check first');
  const verdict = h('div.cp-verdict.dim');
  const valid = () => { const a = addr.value.trim(); if (!ADDRESS_RE.test(a)) { toast('enter a Solana wallet address', 'error'); return null; } return a; };
  add.addEventListener('click', async () => { const a = valid(); if (!a) return; const r = await act('copy:wallet', { action: 'add', address: a, label: label.value.trim() }, 'Wallet added'); if (r && r.ok !== false) { addr.value = ''; label.value = ''; } });
  check.addEventListener('click', async () => {
    const a = valid(); if (!a) return;
    mountKids(verdict, h('span.dim', 'Reading the last ~150 transactions…'));
    const r = await act('copy:evaluate', { address: a }, null);
    mountKids(verdict, r && r.ok ? h(`span.${r.result.pass ? 'up' : 'dn'}`, scoreLine(r.result)) : h('span.dim', ''));
  });
  const list = h('div.cp-list');
  list.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-w]'); if (!b) return;
    const action = b.dataset.act;
    act('copy:wallet', { action, address: b.dataset.w }, action === 'remove' ? 'Removed' : 'Saved');
  });
  wal.body.append(h('div.cp-add', addr, label, add, check), verdict, list,
    h('div.mm-foot.dim', 'Wallets you add are copied whatever their score; the score is shown so you can judge. "Check first" scores a wallet on its last ~150 transactions without adding it. The desk only starts copying from the wallet\'s next trade, never its history.'));

  // ---- Scout (built once, rows re-rendered)
  const scoutNow = h('button.btn', 'Scan now');
  scoutNow.addEventListener('click', () => act('copy:scout', null, 'Scout scan started'));
  const scoutState = h('div.sn-livestate');
  const leadList = h('div.cp-list');
  lead.body.append(scoutState, leadList, h('div.sn-actions', scoutNow),
    h('div.mm-foot.dim', 'How wallets are found: tokens under 45 minutes old are scanned and their first buyers recorded (buyers in the creation second are skipped: bundles and bots). 6 and 24 hours later the desk checks which tokens rose 3x or more. Wallets early in at least 2 of those winners are scored on their last 150 transactions, on what COPYING them would have earned (buying ~8% higher, selling ~4% lower, fees, trades under 45 s counted as losses), and must pass every gate. Promoted wallets are copied on paper first; a wallet whose copies lose over 6 trades is dropped.'));

  // ---- Strategy (built once)
  const inputs = new Map();
  const enabled = h('input', { type: 'checkbox' });
  enabled.addEventListener('change', () => act('copy:config', { enabled: enabled.checked }, enabled.checked ? 'Copy desk on' : 'Copy desk off'));
  const env = h('select', h('option', { value: 'paper' }, 'Paper'), h('option', { value: 'live' }, 'Live (needs arming)'));
  env.addEventListener('change', () => act('copy:config', { env: env.value }, `Copy desk: ${env.value}`));
  const autoCopy = h('input', { type: 'checkbox' }), scout = h('input', { type: 'checkbox' });
  autoCopy.addEventListener('change', () => act('copy:config', { autoCopy: autoCopy.checked }, autoCopy.checked ? 'Copying promoted wallets' : 'Only your wallets'));
  scout.addEventListener('change', () => act('copy:config', { scout: scout.checked }, scout.checked ? 'Scout on' : 'Scout off'));
  const mintRev = h('input', { type: 'checkbox' }), frzRev = h('input', { type: 'checkbox' });
  mintRev.addEventListener('change', () => act('copy:config', { requireMintRevoked: mintRev.checked }, 'saved'));
  frzRev.addEventListener('change', () => act('copy:config', { requireFreezeRevoked: frzRev.checked }, 'saved'));
  for (const [k, el] of [['enabled', enabled], ['env', env], ['autoCopy', autoCopy], ['scout', scout], ['requireMintRevoked', mintRev], ['requireFreezeRevoked', frzRev]]) inputs.set(k, el);
  const fields = FIELDS.map(([k, lbl, unit, min, max, step]) => {
    const el = numInput(min, max, step);
    el.addEventListener('change', async () => { await act('copy:config', { [k]: Number(el.value) }, `${lbl} saved`); delete el.dataset.dirty; });
    inputs.set(k, el);
    return field(lbl, el, unit);
  });
  set.body.append(h('div.mm-params', field('Copy desk', enabled, 'on'), field('Mode', env), field('Copy promoted wallets', autoCopy), field('Scout for wallets', scout), ...fields, field('Require mint revoked', mintRev), field('Require freeze revoked', frzRev)),
    h('div.mm-foot.dim', 'When a copied wallet buys, the desk buys the same token with your size after the safety check (sell route, buy+sell loss, price impact, holders, authorities). When it sells, the desk sells the same share of its position. The take-profit, stop loss and trailing stop also run, as a backstop. One position per token; a token already copied in the last 7 days is not bought again.'));

  // ---- Live session (built once)
  const budget = numInput(0.005, 10, 0.01), trades = numInput(1, 50, 1);
  budget.value = '1'; trades.value = '4';
  const arm = h('button.btn.primary', 'Arm live'), disarm = h('button.btn', 'Disarm');
  arm.addEventListener('click', () => act('copy:arm', { budgetSol: Number(budget.value), maxTrades: Number(trades.value) }, 'Live copying armed'));
  disarm.addEventListener('click', () => act('copy:disarm', null, 'Disarmed'));
  const liveState = h('div.sn-livestate');
  live.body.append(liveState, h('div.mm-params', field('Total budget', budget, 'SOL'), field('Max buys', trades, ''), h('div.sn-actions', arm, disarm)),
    h('div.mm-foot.dim', 'Prove it on paper first. Arming lets the desk buy with real SOL from your hot wallet without asking each time, inside these limits, confirmed in a system dialog. It disarms after 12 hours, when the budget or buy count is used, on restart, with the kill switch or with Disarm. Sells always run automatically.'));

  pos.body.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-sell]'); if (b) act('copy:sell', { id: b.dataset.sell }, 'Sell sent');
    const f = e.target.closest('button[data-flatten]'); if (f) act('copy:flatten', { env: f.dataset.flatten }, 'Selling all');
  });

  V.els = { note, stats: stats.firstChild, list, scoutState, leadList, lead, wal, inputs, liveState, pos, feed, done };
}

const schedule = perFrame(() => { if (V.visible && V.dirty) { V.dirty = false; try { render(); } catch (e) { console.error('[copy]', e); } } });
function show() {
  V.visible = true; V.dirty = true;
  refresh().catch((e) => toast(`copy desk: ${e.message}`, 'error'));
  clearInterval(V.timer);
  V.timer = setInterval(() => { V.dirty = true; schedule(); }, 1000);
  schedule();
}
function hide() { V.visible = false; clearInterval(V.timer); V.timer = null; }

function render() {
  const E = V.els, S = state.copy, now = Date.now();
  if (!S || !S.cfg) { mountKids(E.stats, h('div.vstat', h('span', 'Copy desk'), h('b', 'loading…'))); return; }
  const C = S.cfg, sess = S.session, sc = S.scout || {};
  const cls = (v) => (v == null ? '' : v >= 0 ? 'up' : 'dn');
  mountKids(E.note,
    h(`b.mm-env.${C.env === 'live' ? 'live' : 'paper'}`, C.env === 'live' ? (sess ? 'LIVE · ARMED' : 'LIVE · NOT ARMED') : 'PAPER'),
    S.killed ? h('b.mm-kill', 'KILL SWITCH') : null,
    h('span.dim', C.enabled ? `on · copying ${S.watched.length} wallet${S.watched.length === 1 ? '' : 's'}` : 'off'));
  const cell = (k, v, sub, c = '') => h('div.vstat', h('span', k), h(`b${c ? '.' + c : ''}`, v), h('small', sub || ''));
  const P = S.perf.paper, L = S.perf.live;
  mountKids(E.stats,
    cell('Watching', String(S.watched.length), S.watchErr ? `RPC: ${S.watchErr}` : (S.lastWatch ? `checked ${ago(S.lastWatch, now)} ago` : 'starting…'), S.watchErr ? 'dn' : ''),
    cell('Scout', `${(sc.promoted || []).length} proven`, `${sc.tokens || 0} tokens scanned · ${sc.ran || 0} ran · ${sc.candidates || 0} candidates`),
    cell('Paper result', solf(P.netSol, 3), `${P.trades} trades · win rate ${P.winRate == null ? '—' : Math.round(P.winRate * 100) + '%'} · PF ${P.pf == null ? '—' : P.pf.toFixed(2)}`, cls(P.netSol)),
    cell('Live result', solf(L.netSol, 3), `${L.trades} trades · win rate ${L.winRate == null ? '—' : Math.round(L.winRate * 100) + '%'}`, cls(L.netSol)),
    cell('Open', String(S.positions.length), `max ${C.maxOpen} · ${C.sizeSol} SOL each`),
    cell('Hot wallet', S.wallet.balanceSol == null ? '—' : solf(S.wallet.balanceSol, 3), S.wallet.address ? short(S.wallet.address) : 'no wallet key'));

  // ---- Your wallets
  E.wal.meta.textContent = `${S.wallets.length} / ${S.limits.maxWallets}`;
  mountKids(E.list, S.wallets.length ? h('table.vt', h('tbody', ...S.wallets.map((w) => h('tr',
    td(w.label, 'l'), td(short(w.address), 'l mono dim'),
    td(w.perf ? `${w.perf.trades} copied · ${solf(w.perf.netSol, 3)}` : 'no copies yet', w.perf ? cls(w.perf.netSol) : 'dim'),
    td(w.score ? scoreLine(w.score) : 'not scored', `l ${w.score ? (w.score.pass ? 'up' : 'dim') : 'dim'}`),
    td(h('span', h('button.btn.xs', { 'data-w': w.address, 'data-act': 'toggle' }, w.enabled ? 'Pause' : 'Resume'), ' ', h('button.btn.xs', { 'data-w': w.address, 'data-act': 'remove' }, 'Remove'))),
  ))))
    : h('div.mm-empty.dim', 'No wallets of your own yet. Paste one above.'));

  // ---- Scout
  mountKids(E.scoutState,
    h('div', h(`b.${sc.busy ? 'up' : 'dim'}`, C.scout ? (sc.busy ? 'Scanning' : 'Idle') : 'Off'), ` · ${sc.lastCycle ? `last run ${ago(sc.lastCycle, now)} ago` : 'first run within a minute'} · ${sc.scannedToday || 0}/${sc.perDay || 0} tokens today · ${sc.pending || 0} awaiting outcome`),
    sc.lastErr ? h('div.dn', sc.lastErr) : null);
  E.lead.meta.textContent = `${(S.leaders || []).length} proven`;
  mountKids(E.leadList, (S.leaders || []).length ? h('table.vt', h('thead', h('tr', h('th.l', 'Wallet'), h('th', 'Score'), h('th', 'Hits'), h('th.l', 'Record'), h('th', 'Copied'), h('th', ''))),
    h('tbody', ...S.leaders.slice(0, 20).map((l) => h('tr',
      td(short(l.address), 'l mono'), td(l.score.toFixed(1)), td(String(l.hits || 0)),
      td(scoreLine({ pass: true, stats: l.stats }).replace('PASS · ', ''), 'l dim'),
      td(l.perf ? `${l.perf.trades} · ${solf(l.perf.netSol, 3)}` : '—', l.perf ? cls(l.perf.netSol) : 'dim'),
      td(l.demoted ? 'dropped' : l.watching ? 'copying' : 'standby', l.demoted ? 'dn' : l.watching ? 'up' : 'dim')))))
    : h('div.mm-empty.dim', C.scout ? 'No wallet has passed every gate yet. The scout needs about a day of live data before the first outcomes come in.' : 'The scout is off.'));

  // ---- Live session
  mountKids(E.liveState, sess
    ? h('div', h('b.dn', 'ARMED'), ` · ${solf(sess.spentSol, 3)} of ${solf(sess.budgetSol, 3)} used · ${sess.trades}/${sess.maxTrades} buys · ends in ${ago(now, sess.expiresAt)}`)
    : h('div.dim', C.env === 'live' ? 'Not armed: live copies are skipped until you arm a session.' : 'Switch the mode to Live to arm a session.'),
    S.wallet.selfTest ? h('div.dim', `Swap self-test: ${S.wallet.selfTest.ready ? 'passed' : 'failed'} ${ago(S.wallet.selfTest.t, now)} ago`) : h('div.dim', 'Swap self-test not run (MEMECOINS screen).'));

  // ---- Positions
  E.pos.meta.textContent = `${S.positions.length} open`;
  mountKids(E.pos.body, S.positions.length
    ? h('table.vt', h('thead', h('tr', h('th.l', 'Token'), h('th', ''), h('th.l', 'Copying'), h('th', 'Cost'), h('th', 'Value'), h('th', 'P&L'), h('th', 'Held'), h('th', ''))),
      h('tbody', ...S.positions.map((p) => h('tr', td(p.symbol || short(p.mint), 'l mono'), td(p.env, p.env === 'live' ? 'dn' : 'dim'), td(p.channel || '', 'l dim'),
        td(solf(p.costSol)), td(solf(p.valueSol)), td(pct(p.pnlPct), cls(p.pnlPct)),
        td(`${ago(p.opened, now)}${p.tpDone ? ' · trailing' : ''}${p.status !== 'OPEN' ? ' · ' + p.status : ''}`, 'dim'),
        td(p.status === 'OPEN' ? h('button.btn.xs', { 'data-sell': p.id }, 'Sell') : '')))))
    : h('div.mm-empty.dim', C.enabled ? 'Waiting for a copied wallet to buy.' : 'The copy desk is off.'),
    S.positions.some((p) => p.env === C.env && p.status === 'OPEN') ? h('div.sn-actions', h('button.btn', { 'data-flatten': C.env }, `Sell all ${C.env}`)) : null);

  // ---- Feed
  E.feed.meta.textContent = `${S.feed.length} recent`;
  mountKids(E.feed.body, S.feed.length ? h('table.vt', h('tbody', ...S.feed.slice(0, 40).map((f) => h('tr',
    td(ago(f.t, now), 'dim mono'), td(f.channel || '', 'l dim'), td(f.symbol || short(f.mint), 'l mono'),
    td(f.stage, STAGE_CLS[f.stage] || ''), td(f.reason || f.text || '', 'l dim')))))
    : h('div.mm-empty.dim', 'Buys and sells by the wallets you copy show up here with what the desk did and why.'));

  // ---- Closed
  E.done.meta.textContent = `${S.closed.length} shown`;
  mountKids(E.done.body, S.closed.length ? h('table.vt', h('tbody', ...S.closed.slice(0, 30).map((c) => h('tr',
    td(new Date(c.closedAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }), 'l dim mono'),
    td(c.symbol || short(c.mint), 'l mono'), td(c.env, c.env === 'live' ? 'dn' : 'dim'), td(c.channel || '', 'l dim'), td(c.exitReason, 'dim'), td(solf(c.pnlSol), cls(c.pnlSol)),
    td(c.costTotalSol > 0 ? pct((c.pnlSol / c.costTotalSol) * 100) : '—', cls(c.pnlSol))))))
    : h('div.mm-empty.dim', 'No closed trades yet.'));

  // ---- settings values (never rebuilt)
  for (const [k, el] of E.inputs) {
    if (el === document.activeElement || el.dataset.dirty) continue;
    const v = C[k];
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v == null ? '' : String(v);
  }
}

registerView({ id: 'copy', title: 'COPY · PROVEN EARLY WALLETS', key: '', mount, show, hide });

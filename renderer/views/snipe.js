// SNIPER: buys tokens posted in Telegram channels you pick, sells at your take-profit / stop-loss.
// Everything comes from snipe:status or the 'snipe' push. Inputs are built ONCE in mount (CLAUDE.md):
// a refresh only writes .value when the field is not focused and not being edited.
import { h, mountKids, bus, state, invoke, registerView, toast, perFrame } from '../ui/core.js';

// =====================================================================================
// Pure helpers (exported for tests)
// =====================================================================================
export const solf = (v, d = 4) => (v == null || !Number.isFinite(v) ? '—' : `${v < 0 ? '−' : ''}${Math.abs(v).toFixed(d)} SOL`);
export const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(d)}%`);
export const short = (m) => (m ? `${m.slice(0, 4)}…${m.slice(-4)}` : '');
export const ago = (t, now = Date.now()) => { const s = Math.max(0, Math.round((now - t) / 1000)); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`; };
export const TG_STATE = {
  'no-keys': 'Add your Telegram API id and hash',
  'logged-out': 'Not logged in',
  'code-sent': 'Code sent: check your Telegram app',
  'password-needed': 'Enter your 2-step password',
  connecting: 'Connecting…', listening: 'Listening', error: 'Error', off: 'Off',
};
export const FIELDS = [
  ['sizeSol', 'Buy size', 'SOL', 0.005, 1, 0.005],
  ['tpPct', 'Take profit', '%', 5, 2000, 5],
  ['slPct', 'Stop loss', '%', 3, 90, 1],
  ['partialPct', 'Sell at target', '%', 0, 100, 5],
  ['trailPct', 'Trail the rest by', '%', 5, 80, 1],
  ['maxOpen', 'Max open positions', '', 1, 5, 1],
  ['maxAgeSec', 'Ignore posts older than', 's', 10, 600, 5],
  ['slippageBps', 'Max slippage', 'bps', 50, 2500, 50],
  ['maxTop10Pct', 'Max top-10 holders', '%', 10, 100, 5],
  ['maxRoundTripLossPct', 'Max buy+sell loss', '%', 1, 30, 1],
  ['maxImpactPct', 'Max price impact', '%', 0.5, 20, 0.5],
];
const STAGE_CLS = { BOUGHT: 'up', UNSAFE: 'dn', FAILED: 'dn', UNKNOWN: 'dn', SKIPPED: 'dim', RETRY: 'dim' };

// =====================================================================================
// View
// =====================================================================================
const V = { visible: false, dirty: true, els: null, timer: null, channels: null };
const td = (text, c = '') => h(`td${c ? '.' + c.split(' ').filter(Boolean).join('.') : ''}`, text);
function panel(title, cls) {
  const meta = h('span.vp-meta'), body = h('div.vp-b');
  return { el: h(`section.vp.${cls}`, h('header.vp-h', h('span.vp-t', title), meta), body), body, meta };
}
async function refresh() { const s = await invoke('snipe:status').catch(() => null); if (s) { state.snipe = s; V.dirty = true; schedule(); } }
const busy = new Set();
async function act(ch, arg, okMsg) {
  const key = ch + JSON.stringify(arg || {});
  if (busy.has(key)) return null;
  busy.add(key);
  try {
    const r = await invoke(ch, arg);
    if (r && r.ok === false) toast(r.reason || 'refused', r.needPassword ? 'info' : 'error'); else if (okMsg) toast(okMsg, 'ok');
    await refresh();
    return r;
  } catch (e) { toast(e.message, 'error'); return null; } finally { busy.delete(key); }
}
bus.on('snipe', (s) => { if (s && typeof s === 'object') state.snipe = s; V.dirty = true; if (V.visible) schedule(); });

function field(label, el, unit = '') { return h('label', h('span', label), el, h('span.dim', unit)); }
function numInput(min, max, step) { const el = h('input', { type: 'number', min, max, step }); el.addEventListener('input', () => { el.dataset.dirty = '1'; }); return el; }

function mount(root) {
  const wrap = h('div.vw.sn');
  root.appendChild(wrap);
  const note = h('span.vw-note');
  const body = h('div.vw-body');
  mountKids(wrap, h('div.vw-bar', h('span.vw-code', 'SNIPER'), h('span.vw-title', 'Telegram callouts → Jupiter · Solana'), note), body);
  const pane = h('div.vw-pane.on.sn-grid');
  body.appendChild(pane);
  const stats = h('section.vp.sn-stats', h('div.vstats'));
  const tg = panel('Telegram', 'sn-tg'), set = panel('Strategy', 'sn-set'), live = panel('Live session', 'sn-live');
  const pos = panel('Open positions', 'sn-pos'), feed = panel('Callouts', 'sn-feed'), done = panel('Closed trades', 'sn-done');
  pane.append(stats.el || stats, tg.el, set.el, live.el, pos.el, feed.el, done.el);

  // ---- Telegram login (built once)
  const apiId = h('input', { type: 'text', inputmode: 'numeric', placeholder: 'e.g. 1234567', autocomplete: 'off' });
  const apiHash = h('input', { type: 'password', placeholder: '32 characters', autocomplete: 'off' });
  const phone = h('input', { type: 'tel', placeholder: '+447700900123', autocomplete: 'off' });
  const code = h('input', { type: 'text', inputmode: 'numeric', placeholder: 'code', autocomplete: 'one-time-code', maxlength: 8 });
  const pw = h('input', { type: 'password', placeholder: '2-step password (if set)', autocomplete: 'off' });
  const saveKeys = h('button.btn', 'Save API keys');
  saveKeys.addEventListener('click', async () => {
    if (!apiId.value.trim() || !apiHash.value.trim()) { toast('enter both the API id and the API hash', 'error'); return; }
    try {
      await invoke('keys:set', { name: 'tgApiId', value: apiId.value.trim() });
      await invoke('keys:set', { name: 'tgApiHash', value: apiHash.value.trim().toLowerCase() });
      apiHash.value = ''; toast('Telegram API keys saved (encrypted)', 'ok'); refresh();
    } catch (e) { toast(e.message, 'error'); }
  });
  const sendCode = h('button.btn', 'Send code');
  sendCode.addEventListener('click', () => act('tg:code', { phone: phone.value.trim() }, 'Code sent to your Telegram app'));
  const login = h('button.btn.primary', 'Log in');
  login.addEventListener('click', async () => {
    const r = await act('tg:verify', { code: code.value.trim(), password: pw.value || undefined }, null);
    if (r && r.ok) { code.value = ''; pw.value = ''; toast('Logged in to Telegram', 'ok'); }
  });
  const loadCh = h('button.btn', 'Load my channels');
  const chList = h('div.sn-chlist');
  loadCh.addEventListener('click', async () => {
    const r = await act('tg:channels', null, null);
    if (r && r.ok) { V.channels = r.channels; buildChannels(chList); }
  });
  const reconnect = h('button.btn', 'Reconnect'), logout = h('button.btn', 'Log out');
  reconnect.addEventListener('click', () => act('tg:connect', null, null));
  logout.addEventListener('click', () => act('tg:logout', null, 'Logged out of Telegram'));
  const tgStatus = h('div.sn-tgstate');
  const keysRow = h('div.mm-params', field('API id', apiId), field('API hash', apiHash), h('div', saveKeys));
  const loginRow = h('div.mm-params', field('Phone', phone), h('div', sendCode), field('Code', code), field('Password', pw), h('div', login));
  tg.body.append(tgStatus, keysRow, loginRow, h('div.sn-actions', loadCh, reconnect, logout), chList,
    h('div.mm-foot.dim', 'Get the API id and hash at my.telegram.org › API development tools. You log in as yourself, so the app can read channels you have joined. Only the channels ticked here are read; it never posts or joins anything. The login is stored encrypted on this PC.'));

  // ---- Strategy settings (built once)
  const inputs = new Map();
  const enabled = h('input', { type: 'checkbox' });
  enabled.addEventListener('change', () => act('snipe:config', { enabled: enabled.checked }, enabled.checked ? 'Sniper on' : 'Sniper off'));
  const env = h('select', h('option', { value: 'paper' }, 'Paper'), h('option', { value: 'live' }, 'Live (needs arming)'));
  env.addEventListener('change', () => act('snipe:config', { env: env.value }, `Sniper: ${env.value}`));
  const mintRev = h('input', { type: 'checkbox' }), frzRev = h('input', { type: 'checkbox' });
  mintRev.addEventListener('change', () => act('snipe:config', { requireMintRevoked: mintRev.checked }, 'saved'));
  frzRev.addEventListener('change', () => act('snipe:config', { requireFreezeRevoked: frzRev.checked }, 'saved'));
  inputs.set('enabled', enabled); inputs.set('env', env); inputs.set('requireMintRevoked', mintRev); inputs.set('requireFreezeRevoked', frzRev);
  const fields = FIELDS.map(([k, label, unit, min, max, step]) => {
    const el = numInput(min, max, step);
    el.addEventListener('change', async () => { await act('snipe:config', { [k]: Number(el.value) }, `${label} saved`); delete el.dataset.dirty; });
    inputs.set(k, el);
    return field(label, el, unit);
  });
  set.body.append(h('div.mm-params', field('Sniper', enabled, 'on'), field('Mode', env), ...fields, field('Require mint revoked', mintRev), field('Require freeze revoked', frzRev)),
    h('div.mm-foot.dim', 'Exits: stop loss on the whole position; at the take-profit it sells the share you set (100 = all), and the rest rides a trailing stop that sells when it falls that far from its peak. Slippage is in basis points (100 = 1%). Holders: the top 10 wallets apart from the pool, as a share of supply. A take-profit is confirmed on a real Jupiter quote before selling. Every buy first passes the safety check: a sell route exists, buy+sell loss and price impact within your limits, holder concentration, and the authorities you require.'));

  // ---- Live session (built once)
  const budget = numInput(0.005, 10, 0.01), trades = numInput(1, 50, 1);
  budget.value = '0.5'; trades.value = '5';
  const arm = h('button.btn.primary', 'Arm live'), disarm = h('button.btn', 'Disarm');
  arm.addEventListener('click', () => act('snipe:arm', { budgetSol: Number(budget.value), maxTrades: Number(trades.value) }, 'Live sniping armed'));
  disarm.addEventListener('click', () => act('snipe:disarm', null, 'Disarmed'));
  const liveState = h('div.sn-livestate');
  live.body.append(liveState, h('div.mm-params', field('Total budget', budget, 'SOL'), field('Max buys', trades, ''), h('div.sn-actions', arm, disarm)),
    h('div.mm-foot.dim', 'Arming lets the sniper buy with real SOL from your hot wallet without asking each time, inside these limits. You confirm it in a system dialog. It disarms after 12 hours, when the budget or buy count is used, on restart, with the kill switch, or when you press Disarm. Sells always run automatically.'));

  // ---- Position actions: delegated (rows are re-rendered)
  pos.body.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-sell]');
    if (b) act('snipe:sell', { id: b.dataset.sell }, 'Sell sent');
    const f = e.target.closest('button[data-flatten]');
    if (f) act('snipe:flatten', { env: f.dataset.flatten }, 'Selling all');
  });

  V.els = { note, stats: stats.firstChild, tg, tgStatus, keysRow, loginRow, chList, loadCh, reconnect, logout, set, inputs, live, liveState, pos, feed, done };
}

function buildChannels(list) {
  const S = state.snipe, picked = new Set(((S && S.cfg && S.cfg.channels) || []).map((c) => c.id));
  const chans = V.channels || [];
  if (!chans.length) { mountKids(list, h('div.dim', 'No channels or groups found on this account.')); return; }
  const boxes = chans.map((c) => {
    const cb = h('input', { type: 'checkbox' }); cb.checked = picked.has(c.id);
    cb.addEventListener('change', () => {
      const cur = new Map(((state.snipe && state.snipe.cfg.channels) || []).map((x) => [x.id, x]));
      if (cb.checked) cur.set(c.id, { id: c.id, title: c.title }); else cur.delete(c.id);
      act('snipe:config', { channels: [...cur.values()] }, cb.checked ? `Watching ${c.title}` : `Stopped watching ${c.title}`);
    });
    return h('label.sn-ch', cb, h('span', c.title || c.id), h('span.dim', c.kind));
  });
  mountKids(list, h('div.dim', 'Tick the channels to snipe from:'), ...boxes);
}

const schedule = perFrame(() => { if (V.visible && V.dirty) { V.dirty = false; try { render(); } catch (e) { console.error('[snipe]', e); } } });
function show() {
  V.visible = true; V.dirty = true;
  refresh().catch((e) => toast(`sniper: ${e.message}`, 'error'));
  clearInterval(V.timer);
  V.timer = setInterval(() => { V.dirty = true; schedule(); }, 1000);
  schedule();
}
function hide() { V.visible = false; clearInterval(V.timer); V.timer = null; }

function render() {
  const E = V.els, S = state.snipe, now = Date.now();
  if (!S || !S.cfg) { mountKids(E.stats, h('div.vstat', h('span', 'Sniper'), h('b', 'loading…'))); return; }
  const C = S.cfg, T = S.tg || {}, sess = S.session;
  const cls = (v) => (v == null ? '' : v >= 0 ? 'up' : 'dn');
  mountKids(E.note,
    h(`b.mm-env.${C.env === 'live' ? 'live' : 'paper'}`, C.env === 'live' ? (sess ? 'LIVE · ARMED' : 'LIVE · NOT ARMED') : 'PAPER'),
    S.killed ? h('b.mm-kill', 'KILL SWITCH') : null,
    h('span.dim', C.enabled ? `on · ${C.channels.length} channel${C.channels.length === 1 ? '' : 's'}` : 'off'));
  const cell = (k, v, sub, c = '') => h('div.vstat', h('span', k), h(`b${c ? '.' + c : ''}`, v), h('small', sub || ''));
  const P = S.perf.paper, L = S.perf.live;
  mountKids(E.stats,
    cell('Telegram', T.state === 'no-keys' ? 'Setup needed' : TG_STATE[T.state] || T.state || '—', T.state === 'listening' ? `${T.me || ''} · ${T.messages || 0} posts read${T.lastAt ? ` · last ${ago(T.lastAt, now)} ago` : ''}` : (T.error || ''), T.state === 'listening' ? 'up' : T.state === 'error' ? 'dn' : ''),
    cell('Paper result', solf(P.netSol, 3), `${P.trades} trades · win rate ${P.winRate == null ? '—' : Math.round(P.winRate * 100) + '%'} · PF ${P.pf == null ? '—' : P.pf.toFixed(2)}`, cls(P.netSol)),
    cell('Live result', solf(L.netSol, 3), `${L.trades} trades · win rate ${L.winRate == null ? '—' : Math.round(L.winRate * 100) + '%'}`, cls(L.netSol)),
    cell('Open', String(S.positions.length), `max ${C.maxOpen} · ${C.sizeSol} SOL each`),
    cell('Hot wallet', S.wallet.balanceSol == null ? '—' : solf(S.wallet.balanceSol, 3), S.wallet.address ? short(S.wallet.address) : 'no wallet key'));

  // ---- Telegram state
  mountKids(E.tgStatus, h(`b.${T.state === 'listening' ? 'up' : T.state === 'error' ? 'dn' : 'dim'}`, TG_STATE[T.state] || T.state || '—'), T.error ? h('span.dn', ` · ${T.error}`) : null,
    C.channels.length ? h('div.dim', `Watching: ${C.channels.map((c) => c.title || c.id).join(', ')}`) : h('div.dim', 'No channels picked yet.'));
  E.keysRow.hidden = !!T.hasKeys && T.state === 'listening';
  E.loginRow.hidden = T.state === 'listening' || !T.hasKeys;
  E.loadCh.hidden = T.state !== 'listening';
  E.reconnect.hidden = !T.loggedIn || T.state === 'listening' || T.state === 'connecting';
  E.logout.hidden = !T.loggedIn;
  E.chList.hidden = T.state !== 'listening';

  // ---- Live session
  mountKids(E.liveState, sess
    ? h('div', h('b.dn', 'ARMED'), ` · ${solf(sess.spentSol, 3)} of ${solf(sess.budgetSol, 3)} used · ${sess.trades}/${sess.maxTrades} buys · ends in ${ago(now, sess.expiresAt)}`)
    : h('div.dim', C.env === 'live' ? 'Not armed: live callouts are skipped until you arm a session.' : 'Switch the mode to Live to arm a session.'),
    S.wallet.selfTest ? h('div.dim', `Swap self-test: ${S.wallet.selfTest.ready ? 'passed' : 'failed'} ${ago(S.wallet.selfTest.t, now)} ago`) : h('div.dim', 'Swap self-test not run (MEMECOINS screen).'));

  // ---- Positions
  E.pos.meta.textContent = `${S.positions.length} open`;
  mountKids(E.pos.body, S.positions.length
    ? h('table.vt', h('thead', h('tr', h('th.l', 'Token'), h('th', ''), h('th.l', 'From'), h('th', 'Cost'), h('th', 'Value'), h('th', 'P&L'), h('th', 'Held'), h('th', ''))),
      h('tbody', ...S.positions.map((p) => h('tr', td(p.symbol || short(p.mint), 'l mono'), td(p.env, p.env === 'live' ? 'dn' : 'dim'), td(p.channel || '', 'l dim'),
        td(solf(p.costSol)), td(solf(p.valueSol)), td(pct(p.pnlPct), cls(p.pnlPct)),
        td(`${ago(p.opened, now)}${p.tpDone ? ' · trailing' : ''}${p.status !== 'OPEN' ? ' · ' + p.status : ''}`, 'dim'),
        td(p.status === 'OPEN' ? h('button.btn.xs', { 'data-sell': p.id }, 'Sell') : '')))))
    : h('div.mm-empty.dim', C.enabled ? 'Waiting for a callout.' : 'The sniper is off.'),
    S.positions.some((p) => p.env === C.env && p.status === 'OPEN') ? h('div.sn-actions', h('button.btn', { 'data-flatten': C.env }, `Sell all ${C.env}`)) : null);

  // ---- Feed
  E.feed.meta.textContent = `${S.feed.length} recent`;
  mountKids(E.feed.body, S.feed.length ? h('table.vt', h('tbody', ...S.feed.slice(0, 40).map((f) => h('tr',
    td(ago(f.t, now), 'dim mono'), td(f.channel || '', 'l dim'), td(f.symbol || short(f.mint), 'l mono'),
    td(f.stage, STAGE_CLS[f.stage] || ''), td(f.reason || '', 'l dim')))))
    : h('div.mm-empty.dim', 'Token addresses posted in your channels show up here with what the sniper did and why.'));

  // ---- Closed
  E.done.meta.textContent = `${S.closed.length} shown`;
  mountKids(E.done.body, S.closed.length ? h('table.vt', h('tbody', ...S.closed.slice(0, 30).map((c) => h('tr',
    td(new Date(c.closedAt).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }), 'l dim mono'),
    td(c.symbol || short(c.mint), 'l mono'), td(c.env, c.env === 'live' ? 'dn' : 'dim'), td(c.exitReason, 'dim'), td(solf(c.pnlSol), cls(c.pnlSol)),
    td(c.costTotalSol > 0 ? pct((c.pnlSol / c.costTotalSol) * 100) : '—', cls(c.pnlSol))))))
    : h('div.mm-empty.dim', 'No closed trades yet.'));

  // ---- settings values (never rebuilt)
  for (const [k, el] of E.inputs) {
    if (el === document.activeElement || el.dataset.dirty) continue;
    const v = C[k];
    if (el.type === 'checkbox') el.checked = !!v; else el.value = v == null ? '' : String(v);
  }
}

registerView({ id: 'snipe', title: 'SNIPER · TELEGRAM CALLOUTS', key: '', mount, show, hide });

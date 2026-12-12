// SETTINGS (F7): environment status with the live blockers, kill switch state and high-water mark,
// risk limits, LLM spend cap and per-role models, data-source status, alerts, unattended running
// and API keys (set/remove only: a key is never sent back to the renderer or displayed).
// Saved forms show the values the engine actually applied (it clamps), not what was typed (RND-8).
import { h, mountKids, setText, fmtNum, fmtPct, fmtUsd, fmtAge, fmtTime, fmtDateTime, bus, state, setState, invoke, registerView, toast, perFrame } from '../ui/core.js';

// =====================================================================================
// Pure helpers (exported for tests)
// =====================================================================================
// Bounds mirror engine/risk.js RISK_BOUNDS; the engine clamps again and the form shows what it applied.
export const RISK_FIELDS = [
  { key: 'riskPct', label: 'Risk per trade', unit: '% equity at the stop', type: 'number', min: 0.05, max: 3, step: 0.05 },
  { key: 'maxLeverage', label: 'Max leverage', unit: '×', type: 'number', min: 1, max: 20, step: 1 },
  { key: 'marginPct', label: 'Max margin per trade', unit: '% equity', type: 'number', min: 1, max: 50, step: 1 },
  { key: 'maxMarginPct', label: 'Max total margin in use', unit: '% equity', type: 'number', min: 10, max: 90, step: 1 },
  { key: 'maxPositions', label: 'Max positions + working orders', type: 'number', min: 1, max: 12, step: 1 },
  { key: 'maxAssetPct', label: 'Max notional per asset', unit: '% equity', type: 'number', min: 10, max: 500, step: 5 },
  { key: 'maxCorrelated', label: 'Max same-direction correlated', type: 'number', min: 1, max: 10, step: 1 },
  { key: 'corrThreshold', label: 'Correlation counted above', unit: 'ρ', type: 'number', min: 0.5, max: 0.99, step: 0.01 },
  { key: 'dailyLossPct', label: 'Daily loss halt', unit: '% of UTC-day start', type: 'number', min: 0.5, max: 20, step: 0.5 },
  { key: 'killPct', label: 'Kill switch drawdown', unit: '% from high-water mark', type: 'number', min: 2, max: 40, step: 0.5 },
  { key: 'maxVolPct', label: 'Max notional vs 24h volume', unit: '%', type: 'number', min: 0.01, max: 0.5, step: 0.01 },
  { key: 'maxDepthPct', label: 'Max notional vs top-10 depth', unit: '%', type: 'number', min: 1, max: 25, step: 1 },
  { key: 'maxSlippageBps', label: 'Max estimated slippage', unit: 'bp', type: 'number', min: 1, max: 100, step: 1 },
  { key: 'maxStopPct', label: 'Max stop distance', unit: '%', type: 'number', min: 0.5, max: 15, step: 0.5 },
  { key: 'minStopAtr', label: 'Min stop distance', unit: '× hourly ATR', type: 'number', min: 1, max: 5, step: 0.1 },
  { key: 'maxTradesPerHour', label: 'Trade-rate cap', unit: 'per hour', type: 'number', min: 1, max: 60, step: 1 },
  { key: 'minRR', label: 'Min reward : risk', type: 'number', min: 1.5, max: 10, step: 0.1 },
  { key: 'entryMode', label: 'Entry orders', type: 'select', options: [['limit', 'Limit (maker, may miss)'], ['market', 'Market (taker, fills)']] },
  { key: 'limitTimeoutMin', label: 'Cancel unfilled limit after', unit: 'min', type: 'number', min: 2, max: 240, step: 1 },
  { key: 'regimeFilter', label: 'Regime filter (sit out high volatility)', type: 'bool' },
  { key: 'mgmtBreakeven', label: 'Stop to breakeven at 1R', type: 'bool' },
  { key: 'mgmtPartial', label: 'Take half off at 1.5R', type: 'bool' },
  { key: 'mgmtTrail', label: 'Trail the stop from 2R', type: 'bool' },
  { key: 'startEquity', label: 'Paper starting balance', unit: '$', type: 'number', min: 100, max: 1e8, step: 100 },
];
// Status line under the LLM spend figures. A cap of 0 means the owner switched Claude off: the
// engine's gateway refuses every call (AG-01), so the label "0 = no LLM calls" below is literal.
export function llmCapStatus(u, cap) {
  if (!u) return null;
  if (u.callsOff === true || cap === 0) return { cls: 'warn', text: 'LLM CALLS OFF: the daily cap is $0, so no Claude request is sent. Raise the cap to turn LLM work back on.' };
  if (u.capHit) return { cls: 'dn', text: 'CAP HIT: LLM work paused until tomorrow (UTC)' };
  return null;
}
export const LLM_FIELDS = [
  { key: 'llmDailyCapUsd', label: 'Daily LLM spend cap', unit: '$ · 0 = no LLM calls', type: 'number', min: 0, max: 1000, step: 0.5 },
  // AG-09: these two are the schedules of A09 and A02; `agent` links the row to the agent whose
  // real cadence is shown under the field (cycleNote).
  { key: 'brainEveryMin', label: 'Orchestrator cycle', unit: 'min', type: 'number', min: 2, max: 240, step: 1, agent: 'orchestrator' },
  { key: 'newsEveryMin', label: 'News cycle', unit: 'min', type: 'number', min: 2, max: 120, step: 1, agent: 'news' },
  { key: 'autoTrade', label: 'Auto-trade the paper desk', type: 'bool' },
];
// AG-09: the cadence the agent registry is really running, next to the saved setting. A change
// saved here re-schedules the agent at once; a frequency set in the AI Command Center is written
// back to this setting. When the two cannot agree (a value outside this field's range, or not a
// whole minute) the line says which one is in force. Pure; tested.
export function cycleNote(f, s, agents) {
  const a = f && f.agent && Array.isArray(agents) ? agents.find((x) => x && x.key === f.agent) : null;
  if (!a) return { text: '', cls: '' };
  if (!a.freqMs) return { text: `${a.id}: no schedule reported`, cls: 'dim' };
  const min = a.freqMs / 60000;
  const shown = Number.isInteger(min) ? String(min) : min.toFixed(min < 10 ? 2 : 1);
  const state = a.status === 'disabled' ? ` · ${a.id} is disabled` : a.paused || a.status === 'paused' ? ` · ${a.id} is paused` : '';
  const saved = Number(s && s[f.key]);
  if (Math.abs(a.freqMs - saved * 60000) < 1000) return { text: `in effect now: ${a.id} runs every ${shown} min${state}`, cls: 'dim' };
  return { text: `in effect now: ${a.id} runs every ${shown} min, set in the AI Command Center (this field shows ${Number.isFinite(saved) ? saved : '—'}); saving a new value here replaces it${state}`, cls: 'warn' };
}
// UI-6: what saving the Telegram chat ID field does. An empty field clears the ID (Telegram alerts
// off) and says so; anything that is not a numeric ID or an @channel name is not sent. Pure; tested.
export function tgChatSave(raw) {
  const v = String(raw ?? '').trim();
  if (!v) return { ok: true, value: '', cleared: true, text: 'Telegram chat ID cleared: Telegram alerts are off until an ID is saved', level: 'warn' };
  if (!/^-?\d{3,20}$|^@[A-Za-z0-9_]{4,40}$/.test(v)) return { ok: false, text: 'Not saved: a Telegram chat ID is a number (group IDs start with -) or an @channel name', level: 'error' };
  return { ok: true, value: v, cleared: false, text: 'Telegram chat ID saved', level: 'info' };
}
// UI-7: why a kill-switch button is unavailable. Pure; tested.
export function killButtonTitles(ks) {
  return {
    reset: ks === 'armed' ? 'Nothing to acknowledge: the kill switch is armed, not tripped' : ks === 'unknown' ? 'Waiting for the risk engine to report the kill switch state' : 'Acknowledge the trip and re-arm; the high-water mark is re-based to current equity. Click twice.',
    kill: ks === 'tripped' || ks === 'acknowledged' ? `Already ${ks}: re-arm first to trip it again` : 'Stops all new orders and cancels working ones. Needs a reason. Click twice.',
  };
}
export const RUN_FIELDS = [
  { key: 'keepAwake', label: 'Keep the PC awake while running', type: 'bool' },
  { key: 'background', label: 'Keep running in the tray when the window closes', type: 'bool' },
  { key: 'autoStart', label: 'Start with Windows (installed app only)', type: 'bool' },
  { key: 'pauseOnBattery', label: 'Pause heavy research on battery', type: 'bool' },
  { key: 'briefHour', label: 'Morning briefing hour', unit: 'local 0–23', type: 'number', min: 0, max: 23, step: 1 },
  { key: 'name', label: 'Welcome name', type: 'text', max: 24 },
  { key: 'liveCapUsd', label: 'Live trading hard dollar cap (0 = none; live trading stays locked until every go-live check passes)', unit: 'USD, max 500', type: 'number', min: 0, max: 500, step: 5 },
  { key: 'liveAuthorized', label: 'I authorize live trading once every go-live check passes (does not unlock it by itself)', type: 'bool' },
  { key: 'hlAddress', label: 'Your Hyperliquid wallet address (read-only view, public 0x address, never a key)', type: 'text', max: 42 },
  { key: 'whaleAddrs', label: 'Extra whale wallets (0x…, comma separated)', type: 'text', max: 600 },
  { key: 'xAccounts', label: 'X accounts to follow', type: 'text', max: 600 },
  { key: 'xQuery', label: 'X search query', type: 'text', max: 600 },
];
// Status badge for one API key. A stored key that this Windows account cannot decrypt is not in
// use and is shown as UNREADABLE, not as NOT SET (SEC-2). Pure; tested.
export function keyBadge(s, name) {
  if (s?.keys?.[name]) return { text: 'SET', cls: 'ok', title: '' };
  if (s?.keyStates?.[name] === 'unreadable') {
    // AG-11: say why when the shell reported a cause (plain text; shown through the title attribute).
    const why = typeof s?.keyReasons?.[name] === 'string' && s.keyReasons[name] ? ` Cause: ${s.keyReasons[name].slice(0, 300)}` : ' The shell reported no cause; see the shell log in the data folder.';
    return { text: 'UNREADABLE', cls: 'bad', title: `A key is stored but cannot be decrypted on this Windows account (safeStorage); it is not in use. Save it again.${why}` };
  }
  return { text: 'NOT SET', cls: 'idle', title: '' };
}
export const ROLE_LABEL = { orchestrator: 'Orchestrator (A09)', brain: 'Orchestrator (A09)', news: 'News scoring (A02)', quant: 'Quant (A03)', research: 'Strategy research (A08)', review: 'Trade reviewer', lessons: 'Lesson audit', lesson: 'Lesson audit', analysis: 'On-chain notes (A05)', briefing: 'Briefing', ask: 'Ask the desk', onchain: 'On-chain notes (A05)', agent: 'Subagents' };
export const ALERT_KINDS = { desktop: 'Desktop notifications', trade: 'Trades opened and closed', stop: 'Stop-outs', news: 'High-impact news', risk: 'Risk limits and feed loss', whale: 'Large whale moves', briefing: 'Morning briefing' };
export const KEYS = [['anthropic', 'Claude (Anthropic) API key', 'sk-ant-…'], ['x', 'X API bearer token', 'paid X API access'], ['cryptopanic', 'CryptoPanic token', 'optional'], ['telegram', 'Telegram bot token', 'from BotFather'], ['discord', 'Discord webhook URL', 'https://discord.com/api/webhooks/…'], ['databento', 'Databento API key (CME history, paid per download)', 'db-…'], ['alpacaKey', 'Alpaca API key ID (US stock data, free account)', 'PK…'], ['alpacaSecret', 'Alpaca API secret key', 'from the same Alpaca key pair'], ['secContact', 'SEC EDGAR contact (your name and email, sent only to sec.gov as the User-Agent the SEC requires)', 'Jane Doe jane@example.com'], ['solRpc', 'Solana RPC URL (memecoin desk; free Helius/QuickNode mainnet URL)', 'https://mainnet.helius-rpc.com/?api-key=…'], ['jupiter', 'Jupiter API key (optional; keyless is ~0.5 req/s)', 'from portal.jup.ag'], ['t212Key', 'Trading 212 API key (stock bot; read-only for now: account and positions)', 'from the Trading 212 app › Settings › API'], ['t212Secret', 'Trading 212 API secret', 'shown once when you create the key'], ['hlAgentKeyTestnet', 'Hyperliquid TESTNET API wallet key (news trader validation; test funds only)', '64 hex, from app.hyperliquid-testnet.xyz/API'], ['hlAgentKey', 'Hyperliquid MAINNET API wallet key (news trader LIVE; can trade, cannot withdraw)', '64 hex, from app.hyperliquid.xyz/API'], ['solWallet', 'Solana HOT WALLET private key (LIVE memecoin trading only; use a dedicated wallet holding only what you can lose)', 'base58, ~88 characters']];

// Reads a typed value from an input according to its field definition. Returns { ok, value, error }.
export function readField(f, raw) {
  if (f.type === 'bool') return { ok: true, value: !!raw };
  if (f.type === 'select') return f.options.some(([v]) => v === raw) ? { ok: true, value: raw } : { ok: false, error: `${f.label}: invalid choice` };
  if (f.type === 'text') return { ok: true, value: String(raw ?? '').slice(0, f.max || 600) };
  const n = Number(raw);
  if (raw === '' || !Number.isFinite(n)) return { ok: false, error: `${f.label}: enter a number` };
  if (n < f.min || n > f.max) return { ok: false, error: `${f.label}: must be between ${f.min} and ${f.max}` };
  return { ok: true, value: n };
}
// Fields the engine changed while saving (it clamps); used to tell the user what is actually in effect.
export function clampedDiff(sent, applied) {
  return Object.entries(sent).filter(([k, v]) => typeof v !== 'object' && applied && k in applied && applied[k] !== v).map(([k, v]) => ({ key: k, sent: v, applied: applied[k] }));
}
// Risk state (engine/risk.js view(): kill, control.books, circuit, heartbeat, limits; plus the lead book's
// equity when the engine attaches it) -> one display model. Missing numbers stay null.
export function riskModel(r, { equity = null, book = 'lead', now = Date.now() } = {}) {
  if (!r) return null;
  const k = r.kill || r.control?.kill || {};
  const state = ['armed', 'tripped', 'acknowledged'].includes(k.state) ? k.state : r.killed ? 'tripped' : 'unknown';
  const b = r.books?.[book] || null, cb = r.control?.books?.[book] || null;
  const eq = b && Number.isFinite(b.equity) ? b.equity : Number.isFinite(equity) ? equity : null;
  const hwm = b?.hwm ?? cb?.hwm ?? null;
  const dayStart = b?.day?.startEq ?? cb?.day?.startEq ?? null;
  const lim = r.limits || {};
  const hb = r.heartbeat || {};
  const lastPass = hb.lastPass ?? hb.lastPassAt ?? null;
  return {
    state, reason: k.reason || '', by: k.by || '', t: k.t || null, ackBy: k.ackBy || null, ackT: k.ackT || null, history: Array.isArray(k.history) ? k.history.slice(-6).reverse() : [],
    equity: eq, hwm, drawdownPct: eq != null && hwm ? (1 - eq / hwm) * 100 : null, killPct: lim.killPct ?? null, tripAt: hwm && lim.killPct != null ? hwm * (1 - lim.killPct / 100) : null,
    dayDate: b?.day?.date ?? cb?.day?.date ?? null, dayStart, dailyPct: eq != null && dayStart ? (eq / dayStart - 1) * 100 : null, dailyLossPct: lim.dailyLossPct ?? null,
    halted: !!(b?.halted?.on ?? cb?.halted?.on), haltReason: b?.halted?.reason ?? cb?.halted?.reason ?? '',
    paused: !!(r.paused ?? r.control?.paused), pauseReason: r.control?.pause?.reason || '',
    circuitOk: r.circuit ? !!r.circuit.ok : null, blockers: r.circuit?.blockers || [],
    lastPass, passAge: lastPass ? now - lastPass : null, heartbeatOk: hb.ok ?? null, breakersOpen: hb.breakersOpen || [],
    unclean: !!r.control?.unclean,
  };
}
export function feedRows(feeds, now = Date.now()) {
  return (feeds || []).map((f) => ({ ...f, age: f.lastMsgAt ? now - f.lastMsgAt : null })).sort((a, b) => {
    const rank = { down: 0, stale: 1, connecting: 2, live: 3, stopped: 4 };
    return (rank[a.state] ?? 5) - (rank[b.state] ?? 5) || String(a.name).localeCompare(String(b.name));
  });
}

// =====================================================================================
// View
// =====================================================================================
const V = { visible: false, dirty: true, els: {}, env: null, envErr: null, alerts: null, alertsErr: null, timer: null, armed: new Map(), forms: [] };

function panel(title, { cls = '', tools = null } = {}) {
  const meta = h('span.vp-meta'), body = h('div.vp-b');
  const el = h(`section.vp${cls ? '.' + cls : ''}`, h('header.vp-h', h('span.vp-t', title), meta, tools ? h('span.vp-tools', tools) : null), body);
  return { el, body, meta };
}
const td = (text, c = '') => h(`td${c ? '.' + c.split(' ').filter(Boolean).join('.') : ''}`, text);
function armedBtn(btn, id, label, action) {
  btn.addEventListener('click', async () => {
    const t = V.armed.get(id);
    if (t && Date.now() - t < 4000) {
      V.armed.delete(id); btn.classList.remove('armed'); btn.disabled = true;
      try { await action(); } finally { btn.disabled = false; btn.textContent = label; }
      return;
    }
    V.armed.set(id, Date.now()); btn.classList.add('armed'); btn.textContent = `Click again: ${label.toLowerCase()}`;
    setTimeout(() => { if (V.armed.has(id) && Date.now() - V.armed.get(id) >= 3900) { V.armed.delete(id); btn.classList.remove('armed'); btn.textContent = label; } }, 4000);
  });
  return btn;
}

// A form over a list of field definitions. Only fields that exist in the engine's settings are shown,
// so nothing on screen is a control the engine does not implement.
function form(fields, { extra = null } = {}) {
  const box = h('div.st-form'), msg = h('span.st-msg');
  const save = h('button.vbtn.pri', { type: 'button' }, 'Save');
  const inputs = new Map();
  const acts = h('div.st-acts', save, msg);
  const F = { box, inputs, fields, msg, save, built: '', extra, effs: new Map() };
  save.addEventListener('click', async () => {
    const s = state.settings || {};
    const patch = {}, errs = [];
    for (const f of fields) {
      const el = inputs.get(f.key);
      if (!el) continue;
      const r = readField(f, f.type === 'bool' ? el.checked : el.value);
      if (!r.ok) errs.push(r.error); else if (s[f.key] !== r.value) patch[f.key] = r.value;
    }
    if (extra) Object.assign(patch, extra.collect(s, errs));
    if (errs.length) { setText(msg, errs[0]); msg.className = 'st-msg dn'; return; }
    if (!Object.keys(patch).length) { setText(msg, 'no changes'); msg.className = 'st-msg'; return; }
    save.disabled = true;
    try {
      const applied = await invoke('settings:set', patch);
      if (applied && typeof applied === 'object') setState('settings', applied);
      const diff = clampedDiff(patch, applied);
      setText(msg, diff.length ? `saved; engine applied ${diff.map((d) => `${d.key} = ${d.applied}`).join(', ')}` : `saved ${fmtTime(Date.now())} UTC`);
      msg.className = `st-msg ${diff.length ? 'warn' : 'up'}`;
      for (const el of inputs.values()) delete el.dataset.dirty;
      fill(F, true);
    } catch (e) { setText(msg, `not saved: ${e.message}`); msg.className = 'st-msg dn'; }
    save.disabled = false;
  });
  V.forms.push(F);
  return { F, el: h('div', box, acts) };
}
function fill(F, force = false) {
  const s = state.settings || {};
  const present = F.fields.filter((f) => f.key in s);
  const sig = present.map((f) => f.key).join(',') + (F.extra ? '|' + F.extra.sig(s) : '');
  if (sig !== F.built) {
    F.built = sig;
    F.inputs.clear(); F.effs.clear();
    mountKids(F.box, present.map((f) => {
      let el;
      if (f.type === 'bool') el = h('input', { type: 'checkbox' });
      else if (f.type === 'select') el = h('select', f.options.map(([v, l]) => h('option', { value: v }, l)));
      else if (f.type === 'text') el = h('input', { type: 'text', maxlength: f.max || 600, spellcheck: 'false' });
      else el = h('input', { type: 'number', min: f.min, max: f.max, step: f.step });
      el.addEventListener('input', () => { el.dataset.dirty = '1'; });
      el.addEventListener('change', () => { el.dataset.dirty = '1'; });
      F.inputs.set(f.key, el);
      const eff = f.agent ? h('small.st-eff') : null;
      if (eff) F.effs.set(f.key, eff);
      return h('div.st-row', h('label', { title: `${f.label}${f.unit ? ' (' + f.unit + ')' : ''}${f.min != null ? ` · ${f.min}–${f.max}` : ''}` }, f.label, f.unit ? h('small', f.unit) : null, eff), el);
    }), F.extra ? F.extra.build(s) : null, present.length || F.extra ? null : h('div.vempty', 'The engine does not expose these settings.'));
    force = true;
  }
  for (const f of present) {
    const el = F.inputs.get(f.key);
    if (!el || (!force && (el.dataset.dirty || el === document.activeElement))) continue;
    if (f.type === 'bool') el.checked = !!s[f.key]; else el.value = s[f.key] ?? '';
  }
  for (const f of present) {
    const eff = F.effs.get(f.key);
    if (!eff) continue;
    const n = cycleNote(f, s, state.agents);
    setText(eff, n.text);
    eff.className = `st-eff ${n.cls}`;
  }
  if (F.extra) F.extra.fill(s, force);
}

// Per-role model selects (settings.roleModels) or the two legacy model settings.
const roleExtra = {
  sel: new Map(),
  sig: (s) => (s.roleModels ? Object.keys(s.roleModels).join(',') : 'legacy') + '|' + (s.models || []).join(','),
  build(s) {
    this.sel.clear();
    const models = s.models || [];
    const roles = s.roleModels ? Object.keys(s.roleModels) : ['brainModel', 'agentModel'].filter((k) => k in s);
    return [h('div.ag-sec', 'Model per role'), ...roles.map((r) => {
      const el = h('select', models.map((m) => h('option', { value: m }, m)));
      el.addEventListener('change', () => { el.dataset.dirty = '1'; });
      this.sel.set(r, el);
      return h('div.st-row', h('label', ROLE_LABEL[r] || (r === 'brainModel' ? 'Orchestrator model' : r === 'agentModel' ? 'Subagent model' : r)), el);
    })];
  },
  fill(s, force) {
    for (const [r, el] of this.sel) if (force || !el.dataset.dirty) el.value = s.roleModels ? s.roleModels[r] : s[r];
  },
  collect(s) {
    const out = {};
    if (s.roleModels) {
      const rm = {};
      let changed = false;
      for (const [r, el] of this.sel) { rm[r] = el.value; if (el.value !== s.roleModels[r]) changed = true; }
      if (changed) out.roleModels = rm;
    } else for (const [r, el] of this.sel) if (el.value !== s[r]) out[r] = el.value;
    for (const el of this.sel.values()) delete el.dataset.dirty;
    return out;
  },
};

function mount(root) {
  const wrap = h('div.vw.st');  // own wrapper: never overrides the shell's show/hide of the section
  root.appendChild(wrap);
  const note = h('span.vw-note');
  const body = h('div.vw-body');
  mountKids(wrap, h('div.vw-bar', h('span.vw-code', 'SETT'), h('span.vw-title', 'Settings'), note), body);
  const pane = h('div.vw-pane.on.st-grid');
  body.appendChild(pane);

  // Environment and kill switch
  const env = panel('Environment & kill switch');
  const envBox = h('div'), killBox = h('div.st-kill');
  const reason = h('input', { type: 'text', placeholder: 'reason (required)', maxlength: 200, style: { width: '100%' } });
  const killBtn = armedBtn(h('button.vbtn.bad', { type: 'button' }, 'Trip kill switch'), 'kill', 'Trip kill switch', async () => {
    const r = reason.value.trim();
    if (!r) { toast('Give a reason for tripping the kill switch', 'error'); return; }
    try {
      const res = await invoke('risk:kill', { reason: r.slice(0, 200) }); reason.value = '';
      if (res && res.persisted === false) toast(`Kill switch tripped · NOT SAVED. ${res.warning || 'The state could not be written to disk and is lost if the app closes.'}`, 'error', 60000);
      else toast(`Kill switch tripped${res && Number.isFinite(res.cancelled) ? `: ${res.cancelled} working order(s) cancelled` : ''}`, 'info');
    } catch { /* toast shown */ }
  });
  // risk:reset acknowledges a tripped switch and re-arms it (re-basing the HWM); the engine refuses while the circuit is open.
  const resetBtn = armedBtn(h('button.vbtn', { type: 'button' }, 'Acknowledge & re-arm'), 'reset', 'Acknowledge & re-arm', async () => {
    try { const res = await invoke('risk:reset', {}); if (res && res.ok === false) toast(`Not re-armed: ${res.reason || 'refused by the risk engine'}`, 'error', 8000); else if (res && res.persisted === false) toast(`Kill switch re-armed · NOT SAVED. ${res.warning || 'The state could not be written to disk.'}`, 'error', 30000); else toast('Kill switch re-armed; high-water mark re-based to current equity', 'info'); } catch { /* toast */ }
  });
  const flatBtn = armedBtn(h('button.vbtn.bad', { type: 'button' }, 'Flatten all positions'), 'flat', 'Flatten all positions', async () => {
    try { const res = await invoke('exec:flatten', {}); toast(`Flatten done${res && Number.isFinite(res.closed) ? `: ${res.closed} position(s) closed` : ''}`, 'info'); } catch { /* toast */ }
  });
  // Clears a desk pause (engine/control.js). A pause set by the system (unclean shutdown, unreadable
  // state) can only be cleared by a person, so it needs this button; the kill switch is not touched.
  const resumeBtn = armedBtn(h('button.vbtn.good', { type: 'button', style: { display: 'none' } }, 'Resume desk'), 'resume', 'Resume desk', async () => {
    try {
      const res = await invoke('engine:control', 'resume');
      if (res && res.ok === false) toast(`Desk not resumed: ${res.reason || 'refused by the engine'}`, 'error', 8000);
      else if (res && res.persisted === false) toast(`Desk resumed · NOT SAVED. ${res.warning || 'The state could not be written to disk.'}`, 'error', 30000);
      else toast('Desk resumed. The kill switch state is unchanged.', 'info');
    } catch { /* toast shown by invoke */ }
  });
  env.body.append(envBox, h('div.ag-sec', 'Kill switch'), killBox, h('div.st-acts', { style: { flexWrap: 'wrap' } }, reason, killBtn, resetBtn, flatBtn, resumeBtn));

  const risk = panel('Risk limits');
  const riskForm = form(RISK_FIELDS);
  risk.body.appendChild(riskForm.el);

  const llm = panel('LLM & agents');
  const llmUsage = h('div.vkv');
  const llmForm = form(LLM_FIELDS, { extra: roleExtra });
  llm.body.append(llmUsage, llmForm.el);

  const keys = panel('API keys');
  const keyRows = KEYS.map(([name, label, ph]) => {
    const inp = h('input', { type: 'password', placeholder: ph, autocomplete: 'off', spellcheck: 'false' });
    const stat = h('span.vbadge.idle');
    const saveK = h('button.vbtn.pri', { type: 'button', onclick: async () => {
      const v = inp.value.trim();
      if (!v) { toast(`Paste the ${label} first`, 'error'); return; }
      try { await invoke('keys:set', { name, value: v }); toast(`${label} saved (encrypted)`, 'info', 2500); } catch { /* toast */ }
      inp.value = '';                                          // never keep the secret in the DOM
    } }, 'Save');
    const rm = armedBtn(h('button.vbtn', { type: 'button' }, 'Remove'), `key:${name}`, 'Remove', async () => { try { await invoke('keys:set', { name, value: '' }); } catch { /* toast */ } });
    return { name, stat, el: h('div', { style: { padding: '3px 8px', borderBottom: '1px solid #111317' } }, h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '2px' } }, h('span', label), stat), h('div', { style: { display: 'flex', gap: '4px' } }, inp, saveK, rm)) };
  });
  keys.body.append(h('div.rs-note', 'Stored encrypted with the OS (safeStorage) and only sent to the service they belong to. Keys are write-only here: the app never shows a saved key.'), ...keyRows.map((k) => k.el));

  const feeds = panel('Data sources', { cls: 'st-wide' });
  const fb = h('tbody');
  feeds.body.appendChild(h('table.vt', h('thead', h('tr', h('th', 'Source'), h('th', 'Kind'), h('th', 'State'), h('th', 'Since'), h('th', 'Last msg'), h('th', 'Msgs'), h('th', 'Rate/s'), h('th', 'Lag p50'), h('th', 'Reconnects'), h('th.l', 'Last error'))), fb));

  const alerts = panel('Alerts');
  const alertKinds = h('div');
  const aKey = h('input', { type: 'text', placeholder: 'hl:BTC', style: { width: '90px' }, spellcheck: 'false' });
  const aPx = h('input', { type: 'number', placeholder: 'price', step: 'any', style: { width: '90px' } });
  const aDir = h('select', h('option', { value: 'above' }, 'above'), h('option', { value: 'below' }, 'below'));
  const aNote = h('input', { type: 'text', placeholder: 'note', maxlength: 120, style: { width: '110px' } });
  const aAdd = h('button.vbtn.pri', { type: 'button', onclick: addAlert }, 'Add');
  const aList = h('tbody');
  const tgChat = h('input', { type: 'text', placeholder: 'Telegram chat ID', style: { width: '140px' } });
  alerts.body.append(h('div.ag-sec', 'Notify me about'), alertKinds, h('div.ag-sec', 'Price alerts'),
    h('div.st-acts', { style: { flexWrap: 'wrap' } }, aKey, aDir, aPx, aNote, aAdd),
    h('table.vt', h('thead', h('tr', h('th', 'Market'), h('th', 'Condition'), h('th.l', 'Note'), h('th', ''))), aList),
    h('div.ag-sec', 'Telegram'), h('div.st-acts', tgChat, h('button.vbtn', { type: 'button', onclick: async () => {
      const r = tgChatSave(tgChat.value);
      if (!r.ok) { toast(r.text, r.level, 6000); return; }
      try { await invoke('settings:set', { tgChat: r.value }); toast(r.text, r.level, r.cleared ? 6000 : 2500); } catch { /* toast */ }
    } }, 'Save chat ID')));
  // Discord: paper trades post as full cards. The webhook URL itself is saved under API keys.
  const dcOnly = h('input', { type: 'checkbox' });
  dcOnly.addEventListener('change', async () => { try { await invoke('settings:set', { discordTradesOnly: dcOnly.checked }); } catch { dcOnly.checked = !dcOnly.checked; } });
  const dcStat = h('span.mut', { style: { fontSize: '11px' } }, '');
  const dcTest = h('button.vbtn', { type: 'button', onclick: async () => {
    dcTest.disabled = true; setText(dcStat, 'Sending…');
    try { const r = await invoke('alerts:test'); setText(dcStat, r && r.ok ? 'Delivered. Check the channel.' : `Not delivered: ${(r && r.error) || 'unknown error'}`); }
    catch (e) { setText(dcStat, `Not delivered: ${e.message}`); }
    dcTest.disabled = false;
  } }, 'Send test post');
  alerts.body.append(h('div.ag-sec', 'Discord'),
    h('div.rs-note', 'Lead-desk paper trades post to your Discord webhook as cards with token, side, size, entry, stop, target and P&L. Every card is labelled as a paper trade.'),
    h('label', { style: { display: 'flex', gap: '6px', alignItems: 'center', fontSize: '11.5px', padding: '3px 8px' } }, dcOnly, 'Post trade cards only (keep news, risk and system alerts out of Discord)'),
    h('div.st-acts', dcTest, dcStat));
  aList.addEventListener('click', async (e) => { const b = e.target.closest('[data-rm]'); if (!b) return; b.disabled = true; try { await invoke('alerts:remove', { id: b.dataset.rm }); } catch { /* toast */ } loadAlerts(); });

  const run = panel('Running unattended & personal');
  const runForm = form(RUN_FIELDS);
  run.body.appendChild(runForm.el);

  pane.append(env.el, risk.el, llm.el, keys.el, feeds.el, alerts.el, run.el);
  V.els = { note, env, envBox, killBox, killBtn, resetBtn, flatBtn, resumeBtn, reason, risk, llm, llmUsage, keys, keyRows, feeds, fb, alerts, alertKinds, aKey, aPx, aDir, aNote, aList, tgChat, dcOnly, dcTest, run };

  const mark = () => { V.dirty = true; if (V.visible) schedule(); };
  bus.on('settings', mark);
  bus.on('risk', mark);
  bus.on('feeds', mark);
  bus.on('brain', mark);
  bus.on('alert', () => { if (V.visible) loadAlerts(); });
}
const schedule = perFrame(() => { if (V.visible && V.dirty) { V.dirty = false; try { render(); } catch (e) { console.error('[settings]', e); } } });
// show() can be called again while visible (same F-key or topbar button): never stack timers.
function show() {
  V.visible = true; V.dirty = true; schedule(); loadEnv(); loadAlerts();
  clearInterval(V.timer);
  V.timer = setInterval(() => { V.dirty = true; schedule(); }, 1000);
}
function hide() { V.visible = false; clearInterval(V.timer); V.timer = null; }

async function loadEnv() {
  try { V.env = await invoke('env:status'); V.envErr = null; } catch (e) { V.envErr = e.message; }
  V.dirty = true; schedule();
}
async function loadAlerts() {
  try { V.alerts = await invoke('alerts:list'); V.alertsErr = null; } catch (e) { V.alertsErr = e.message; }
  V.dirty = true; schedule();
}
async function addAlert() {
  const E = V.els;
  const key = E.aKey.value.trim(), price = Number(E.aPx.value);
  if (!/^(hl|cb|kr|bus|us):[A-Za-z0-9/\-_.]{1,30}$/.test(key)) { toast('Market must look like hl:BTC, cb:BTC-USD, kr:BTC/USD, bus:BTCUSDT or us:AAPL', 'error'); return; }
  if (!(price > 0)) { toast('Enter a positive price', 'error'); return; }
  try { await invoke('alerts:add', { key, price, dir: E.aDir.value, note: E.aNote.value.trim().slice(0, 120) }); E.aPx.value = ''; E.aNote.value = ''; loadAlerts(); } catch { /* toast */ }
}

function render() {
  const E = V.els, s = state.settings, now = Date.now();
  setText(E.note, s ? 'Values shown are the ones in effect (the engine clamps out-of-range input)' : 'waiting for settings from the engine');
  for (const F of V.forms) fill(F);

  // ---- environment
  const env = V.env;
  mountKids(E.envBox,
    h('div.vstats', h('div.vstat', h('span', 'Active environment'), h('b.up', String(env?.env || 'paper').toUpperCase()), h('small', 'simulated fills on live prices')),
      h('div.vstat', h('span', 'Live trading'), h('b.dn', env?.live?.available ? 'AVAILABLE' : 'LOCKED'), h('small', env ? `${(env.live?.blockers || []).length} blockers` : V.envErr ? 'env:status failed' : 'checking…'))),
    V.envErr ? h('div.verr', `env:status: ${V.envErr}`) : null,
    env && (env.live?.blockers || []).length ? h('ul.st-blk', { style: { margin: '4px 0', padding: 0 } }, env.live.blockers.map((b) => h('li', String(b)))) : null);

  // ---- kill switch / risk state
  const r = state.risk;
  const R = riskModel(r, { equity: state.portfolio?.equity ?? state.portfolio?.lead?.equity ?? null, now });
  if (!R) mountKids(E.killBox, h('div.vempty', 'Waiting for the risk engine state.'));
  else {
    const ks = R.state;
    const ksCls = ks === 'armed' ? 'up' : ks === 'tripped' ? 'dn' : 'warn';
    mountKids(E.killBox,
      h('div', h('span.state', { class: ksCls }, ks.toUpperCase()), R.reason ? h('span.mut', ` · ${R.reason}`) : null, R.t && ks !== 'armed' ? h('span.dim.mono', ` · ${fmtDateTime(R.t)} UTC${R.by ? ' by ' + R.by : ''}`) : null,
        ks === 'acknowledged' && R.ackBy ? h('span.dim.mono', ` · acknowledged by ${R.ackBy}`) : null),
      h('div.st-states', ['armed', 'tripped', 'acknowledged'].map((x) => h(`span${x === ks ? '.on' : ''}`, x.toUpperCase()))),
      h('div.vkv', { style: { padding: 0 } },
        h('span', 'Lead book equity'), h('span', R.equity == null ? 'not reported' : fmtUsd(R.equity, 2)),
        h('span', 'High-water mark'), h('span', R.hwm == null ? '—' : fmtUsd(R.hwm, 2)),
        h('span', 'Drawdown from HWM'), h('span', { class: R.drawdownPct > 0 ? 'dn' : '' }, R.drawdownPct == null ? '—' : fmtPct(-Math.abs(R.drawdownPct), 2)),
        h('span', 'Trips at'), h('span', R.killPct == null ? '—' : `${fmtPct(-R.killPct, 1)} from HWM${R.tripAt != null ? ` (${fmtUsd(R.tripAt, 2)})` : ''}`),
        h('span', `Daily P&L (${R.dayDate || 'UTC day'})`), h('span', { class: R.halted ? 'dn' : '' }, R.dailyPct == null ? '—' : `${fmtPct(R.dailyPct, 2)} of ${fmtUsd(R.dayStart, 2)} · halt at ${fmtPct(-(R.dailyLossPct ?? 0), 1)}${R.halted ? ' · HALTED' : ''}`),
        h('span', 'Circuit'), h('span', { class: R.circuitOk === false ? 'dn' : R.circuitOk ? 'up' : '' }, R.circuitOk == null ? '—' : R.circuitOk ? 'OK' : `BLOCKED (${R.blockers.length})`),
        h('span', 'Risk loop heartbeat'), h('span', { class: R.passAge == null || R.passAge > 15000 ? 'dn' : 'up' }, R.passAge == null ? 'no pass yet' : `last pass ${fmtAge(R.lastPass, now)} ago${R.breakersOpen.length ? ` · breakers open: ${R.breakersOpen.join(', ')}` : ''}`),
        h('span', 'Desk'), h('span', { class: R.paused ? 'warn' : '' }, R.paused ? `PAUSED${R.pauseReason ? ': ' + R.pauseReason : ''}` : 'running')),
      R.blockers.length ? h('ul.st-blk', { style: { margin: '2px 0', padding: 0 } }, R.blockers.map((b) => h('li', String(b)))) : null,
      R.history.length ? h('div.st-hist', R.history.map((x) => h('div', h('span.dim', `${fmtDateTime(x.t)} `), `${x.from} → ${x.to}`, x.by ? h('span.mut', ` by ${x.by}`) : null, x.reason ? h('span.mut', ` · ${x.reason}`) : null))) : null);
    E.resetBtn.disabled = ks === 'armed';
    E.killBtn.disabled = ks === 'tripped' || ks === 'acknowledged';
    const kt = killButtonTitles(ks);
    E.resetBtn.title = kt.reset; E.killBtn.title = kt.kill;
  }
  // Resume is offered only while the desk is paused; the pause reason is shown in the Desk row above.
  const showResume = !!(R && R.paused);
  if (E.resumeBtn.style.display !== (showResume ? '' : 'none')) E.resumeBtn.style.display = showResume ? '' : 'none';
  E.resumeBtn.title = showResume ? `Clear the desk pause${R.pauseReason ? ` (${R.pauseReason})` : ''}. Does not re-arm a tripped kill switch.` : '';
  setText(E.env.meta, r ? `risk state ${fmtAge(r.t || r.circuit?.t || now, now)} ago` : '');

  // ---- LLM usage
  const u = s?.llmUsage || state.brain?.usage || null;
  const capSt = llmCapStatus(u, s?.llmDailyCapUsd);
  mountKids(E.llmUsage, u ? [h('span', 'Spend today'), h('span', `${fmtUsd(u.dayCost ?? u.day ?? 0, 2)}${Number.isFinite(s?.llmDailyCapUsd) ? ` of ${fmtUsd(s.llmDailyCapUsd, 2)} cap` : ''}`), h('span', 'All time'), h('span', `${fmtUsd(u.cost ?? u.total ?? 0, 2)} · ${u.calls ?? 0} calls`),
    capSt ? [h('span', 'Status'), h(`span.${capSt.cls}`, capSt.text)] : null] : [h('span', 'Spend'), h('span.dim', 'no usage reported yet')]);
  setText(E.llm.meta, s?.keys?.anthropic ? 'Claude key set' : 'no Claude key: deterministic fallbacks only');

  // ---- keys (status only)
  for (const k of E.keyRows) {
    const b = keyBadge(s, k.name);
    setText(k.stat, b.text);
    k.stat.className = `vbadge ${b.cls}`;
    k.stat.title = b.title;
  }

  // ---- data sources
  const rows = feedRows(state.feeds, now);
  mountKids(E.fb, rows.length ? rows.map((f) => h('tr', { title: f.id }, td(f.name || f.id, 'sym'), td(String(f.kind || '').toUpperCase(), 'dim'),
    h('td', h(`i.vdot.${f.state}`), h('span', { class: f.state === 'live' ? 'up' : f.state === 'down' ? 'dn' : f.state === 'stopped' ? 'dim' : 'warn' }, String(f.state).toUpperCase())),
    td(f.since ? fmtAge(f.since, now) : '—', 'num dim'), td(f.age == null ? '—' : fmtAge(f.lastMsgAt, now), `num ${f.age != null && f.age > 30000 ? 'warn' : ''}`),
    td(f.msgs == null ? '—' : fmtNum(f.msgs, 0), 'num'), td(f.rate == null ? '—' : fmtNum(f.rate, 1), 'num'), td(f.lagMs == null ? '—' : `${Math.round(f.lagMs)}ms`, 'num'),
    td(String(f.reconnects ?? 0), `num ${f.reconnects ? 'warn' : 'dim'}`), td(f.lastError || '', 'l dn')))
    : h('tr', h('td', { colspan: 10 }, 'No feed status reported by the market hub yet.')));
  const live = rows.filter((f) => f.state === 'live').length;
  setText(E.feeds.meta, `${live}/${rows.length} live · ages from the hub's receive time`);

  // ---- alerts
  // The checkboxes are (re)built whenever the set of alert kinds differs from what is on screen,
  // including the first time settings arrive after the 'Waiting for settings.' placeholder.
  const ak = s?.alerts || null;
  const akSig = ak ? Object.keys(ALERT_KINDS).filter((id) => id in ak).join(',') : '';
  if (ak && E.alertKinds.dataset.built !== akSig) {
    E.alertKinds.dataset.built = akSig;
    mountKids(E.alertKinds, h('div.checks', { style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0 10px', padding: '3px 8px' } }, Object.entries(ALERT_KINDS).filter(([id]) => id in ak).map(([id, label]) => {
      const cb = h('input', { type: 'checkbox', dataset: { alert: id } });
      cb.checked = ak[id] !== false;
      cb.addEventListener('change', async () => { try { await invoke('settings:set', { alerts: { [id]: cb.checked } }); } catch { cb.checked = !cb.checked; } });
      return h('label', { style: { display: 'flex', gap: '6px', alignItems: 'center', fontSize: '11.5px', height: '20px' } }, cb, label);
    })));
  } else if (ak) E.alertKinds.querySelectorAll('input[data-alert]').forEach((cb) => { if (cb !== document.activeElement) cb.checked = ak[cb.dataset.alert] !== false; });
  else if (!ak && E.alertKinds.dataset.built !== 'waiting') { E.alertKinds.dataset.built = 'waiting'; mountKids(E.alertKinds, h('div.vempty', 'Waiting for settings.')); }
  // The price-alert list (with its Remove buttons) is rebuilt only when the list itself changed.
  const al = Array.isArray(V.alerts) ? V.alerts : [];
  const alSig = JSON.stringify([V.alertsErr, V.alerts == null, al.map((a) => [a.id, a.key, a.dir, a.price, a.note])]);
  if (alSig !== V.alertsSig) {
    V.alertsSig = alSig;
    mountKids(E.aList, V.alertsErr ? h('tr', h('td', { colspan: 4, class: 'dn' }, `alerts:list failed: ${V.alertsErr}`)) : al.length ? al.map((a) => h('tr', td(a.key, 'sym'), td(`${a.dir} ${fmtNum(a.price, a.price < 1 ? 6 : 2)}`, 'num'), td(a.note || '', 'l mut'), h('td', h('button.vbtn', { type: 'button', dataset: { rm: a.id } }, 'Remove'))))
      : h('tr', h('td', { colspan: 4, class: 'dim' }, V.alerts ? 'No price alerts.' : 'Loading…')));
  }
  if (s && E.tgChat !== document.activeElement && !E.tgChat.value) E.tgChat.value = s.tgChat || '';
  if (s && E.dcOnly !== document.activeElement) E.dcOnly.checked = s.discordTradesOnly === true;
  E.dcOnly.disabled = !s;
  E.dcTest.title = s?.keys?.discord ? '' : 'Save a Discord webhook URL under API keys first';
  setText(E.alerts.meta, 'desktop + Telegram/Discord when keys are set');
}

registerView({ id: 'settings', title: 'SETTINGS', key: 'F7', mount, show, hide });

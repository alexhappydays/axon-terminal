// AXIOM Terminal: Electron main process.
//
// A thin, hardened shell around the engine. All market data, agents, risk and the paper desk
// run in an Electron utilityProcess (engine/host.js). This file only owns:
//   - the window (frameless, sandboxed, context-isolated, no navigation) and the tray,
//   - safeStorage: secrets are decrypted HERE and nowhere else, then handed to the engine over
//     its parent port. They never reach the renderer or any log,
//   - the renderer -> engine invoke bridge (sender check, channel allowlist, argument
//     validation and size limits, request ids, timeouts),
//   - the engine -> renderer MessagePort hand-off (a fresh port per renderer document),
//   - desktop notifications, powerSaveBlocker, idle time, login item,
//   - crash handling: engine restarts with backoff (max 5 per 10 min), bounded renderer reloads
//     (max 3 per 5 min) then an error page, and an orderly engine shutdown on quit.
//
// Main <-> engine protocol (fixed):
//   main -> engine  {k:'init', dataDir, secrets, userName, env}  {k:'invoke', id, ch, arg}
//                   {k:'secret', name, value}  {k:'idle', ms}  {k:'port'} + MessagePortMain  {k:'quit'}
//   engine -> main  {k:'ready'}  {k:'result', id, ok, data|error}  {k:'evt', type, data}
//                   {k:'notify', title, body}  {k:'log', level, msg}  {k:'fatal', error}  {k:'bye'}
// Additive fields (ignored by an engine that does not read them): init.secretStates, init.secretReasons
// { name: 'set'|'unreadable' } so a stored key that cannot be decrypted is reported (SEC-2),
// and idle.onBattery (powerMonitor.onBatteryPower) for the research scheduler.
//
// Test hooks (all optional): AXON_DATA (data folder; also moves Chromium userData into a
// sibling folder unless AXON_USERDATA is given), AXON_USERDATA, AXON_SHOT (PNG path: capture
// the window after AXON_SHOT_DELAY ms, default 9000, then quit), AXON_VIEW (open this view),
// AXON_SKIP_WELCOME (skip the welcome animation), AXON_TEST (tell the engine it is a test run).
// AXON_ENGINE_ENTRY replaces engine/host.js, and is honoured only in an unpackaged dev run.
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const crypto = require('crypto');

// ====================================================================== pure helpers
// Everything in this section is plain Node so test/shell-*.test.js can exercise it without
// Electron. require('electron') from plain Node returns the executable path (a string), and
// the app below only starts when it returns the Electron API object.

// Every invoke channel the renderer may use. preload.js carries an identical frozen copy
// (a sandboxed preload cannot require local files); test/shell-channels.test.js keeps the two
// lists and the renderer's actual invoke calls in step.
const CHANNELS = Object.freeze([
  'state:get', 'ui:get', 'ui:set', 'env:status', 'env:set',
  'chart:history', 'chart:sub', 'chart:unsub', 'trades:sub', 'trades:unsub', 'book:watch',
  'funding:history', 'oi:history', 'market:basis', 'market:watch', 'market:focus',
  'alerts:list', 'alerts:add', 'alerts:remove', 'alerts:test',
  'risk:kill', 'risk:reset', 'risk:ack', 'risk:rebase', 'exec:flatten', 'exec:cancel', 'position:close',
  'order:place', 'perf:query', 'track:record', 'history:study', 'account:get', 'journal:query', 'journal:chain', 'agent:control', 'proposal:decide', 'memory:search',
  'research:result', 'research:rerun',
  'settings:set', 'keys:set', 'engine:control',
  'ask', 'backtest', 'model:train', 'evolve:run', 'flow:watch', 'liq:watch', 'liq:heatmap', 'flow:footprint',
  'databento:status', 'databento:estimate', 'databento:download', 'databento:cancel',
  'stocks:status', 'stocks:order', 'stocks:cancel', 'stocks:close', 'stocks:watchlist',
  'stocks:search', 'stocks:providers', 'company:profile', 'company:filings', 'company:financials',
  'meme:status', 'meme:config', 'meme:approve', 'meme:flatten', 'meme:selftest',
  'newstrade:status', 'newstrade:config', 'newstrade:approve', 'hl:validate', 'hl:status',
  'overnight:status', 'overnight:config', 'overnight:approve', 'ibkr:status', 'ibkr:validate',
  'trend:status', 'trend:config',
  'snipe:status', 'snipe:config', 'snipe:arm', 'snipe:disarm', 'snipe:sell', 'snipe:flatten',
  'copy:status', 'copy:config', 'copy:wallet', 'copy:evaluate', 'copy:scout', 'copy:arm', 'copy:disarm', 'copy:sell', 'copy:flatten',
  'tg:code', 'tg:verify', 'tg:channels', 'tg:connect', 'tg:logout',
  'swing:status', 'swing:config', 'swing:scan', 'swing:approve', 'swing:flatten', 'swing:reset', 'swing:t212',
  'open:external', 'win',
]);
// Channels main answers itself; everything else goes to the engine.
const MAIN_CHANNELS = Object.freeze(['keys:set', 'win', 'open:external']);
const SECRET_NAMES = Object.freeze(['anthropic', 'x', 'cryptopanic', 'telegram', 'discord', 'databento', 'alpacaKey', 'alpacaSecret', 'secContact', 'solRpc', 'jupiter', 'solWallet', 't212Key', 't212Secret', 'hlAgentKey', 'hlAgentKeyTestnet', 'tgApiId', 'tgApiHash', 'tgSession']);

const KB = 1024;
const MAX_ARG_BYTES = 64 * KB;          // default cap on one invoke argument (JSON size)
const MAX_UI_VALUE_BYTES = 512 * KB;    // ui:set value (workspaces, drawings, chart state)
const ARG_LIMITS = { 'ui:set': MAX_UI_VALUE_BYTES + 4 * KB };

const ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/;                     // BTC, kPEPE, 1000PEPE
const MARKET_KEY_RE = /^(hl|cb|kr|bus|us):[A-Za-z0-9][A-Za-z0-9._/-]{0,31}$/; // hl:BTC, kr:BTC/USD
const UI_KEY_RE = /^[\x21-\x7e]{1,200}$/;                                  // printable ASCII, no spaces
// SEC-1: names that collide with Object.prototype machinery are not UI keys ('__proto__' used to be
// accepted, answered 'saved', and stored nothing).
const UI_KEY_RESERVED = Object.freeze(['__proto__', 'constructor', 'prototype']);
const uiKey = (v) => { const k = str(v, 'key', { re: UI_KEY_RE }); if (UI_KEY_RESERVED.includes(k)) fail(`key '${k}' is a reserved name and cannot be used as a UI key`); return k; };
const ID_RE = /^[\w.:-]{1,80}$/;
const TIMEFRAMES = Object.freeze(['1s', '5s', '15s', '30s', '1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '8h', '12h', '1d', '3d', '1w', '1M']);
const AGENT_ACTIONS = Object.freeze(['pause', 'resume', 'runNow', 'setFreq', 'setPermissions']);
// 'reset' (flatten and wipe every paper book) is only forwarded after a confirmation dialog in main.
// 'restart' is handled by the shell itself (REL-1): it starts the engine process again after the
// shell gave up restarting it. It never reaches the engine.
const ENGINE_ACTIONS = Object.freeze(['pause', 'resume', 'brain', 'briefing', 'reset', 'restart']);
const CONFIRM_ACTIONS = Object.freeze(['reset']);

class ArgError extends Error {}
const fail = (msg) => { throw new ArgError(msg); };
const isPlainObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v)
  && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

// JSON size of a value, or a thrown ArgError when it cannot be serialised (cycles, BigInt).
function jsonBytes(v, what = 'argument') {
  if (v === undefined) return 0;
  let s;
  try { s = JSON.stringify(v); } catch (e) { fail(`${what} is not plain JSON data (${e.message})`); }
  return s === undefined ? 0 : Buffer.byteLength(s, 'utf8');
}

function obj(v, name) {
  if (v == null) return {};
  if (!isPlainObject(v)) fail(`${name} must be an object`);
  return v;
}
function str(v, name, { max = 200, min = 1, re = null } = {}) {
  if (typeof v !== 'string') fail(`${name} must be a string`);
  if (v.length < min) fail(`${name} must not be empty`);
  if (v.length > max) fail(`${name} is longer than ${max} characters`);
  if (re && !re.test(v)) fail(`${name} has an invalid format`);
  return v;
}
const optStr = (v, name, o) => (v == null ? undefined : str(v, name, o));
function num(v, name, { min = -Infinity, max = Infinity, int = false } = {}) {
  if (typeof v !== 'number' || !Number.isFinite(v)) fail(`${name} must be a finite number`);
  if (int && !Number.isInteger(v)) fail(`${name} must be an integer`);
  if (v < min || v > max) fail(`${name} must be between ${min} and ${max}`);
  return v;
}
const optNum = (v, name, o) => (v == null ? undefined : num(v, name, o));
function bool(v, name) { if (typeof v !== 'boolean') fail(`${name} must be true or false`); return v; }
function oneOf(v, name, list) { if (!list.includes(v)) fail(`${name} must be one of ${list.join(', ')}`); return v; }
function strList(v, name, { maxItems, re, maxLen = 24 }) {
  if (!Array.isArray(v)) fail(`${name} must be an array`);
  if (v.length > maxItems) fail(`${name} has more than ${maxItems} items`);
  return v.map((x, i) => str(x, `${name}[${i}]`, { max: maxLen, re }));
}
// Drop undefined fields so the engine sees exactly what was validated.
const clean = (o) => { for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]; return o; };
const none = (v, ch) => { if (v != null && !(isPlainObject(v) && Object.keys(v).length === 0)) fail(`${ch} takes no argument`); return v == null ? undefined : {}; };

const asset = (v, name = 'coin') => str(v, name, { max: 24, re: ASSET_RE });
const mkey = (v, name = 'key') => str(v, name, { max: 36, re: MARKET_KEY_RE });
const tf = (v) => oneOf(v, 'tf', TIMEFRAMES);

// Per-channel validators: each returns the sanitised argument the engine receives, or throws.
const VALIDATORS = {
  'state:get': (a) => none(a, 'state:get'),
  'env:status': (a) => none(a, 'env:status'),
  'alerts:list': (a) => none(a, 'alerts:list'),
  'alerts:test': (a) => none(a, 'alerts:test'),
  'track:record': (a) => none(a, 'track:record'),
  'history:study': (a) => none(a, 'history:study'),
  'account:get': (a) => none(a, 'account:get'),
  'risk:reset': (a) => none(a, 'risk:reset'),
  'risk:ack': (a) => none(a, 'risk:ack'),
  'exec:flatten': (a) => none(a, 'exec:flatten'),
  'model:train': (a) => none(a, 'model:train'),
  'evolve:run': (a) => none(a, 'evolve:run'),
  'ui:get': (a) => { a = obj(a, 'ui:get'); return { key: uiKey(a.key) }; },
  'ui:set': (a) => {
    a = obj(a, 'ui:set');
    const key = uiKey(a.key);
    if (a.value === undefined) fail('value is required (use null to clear)');
    if (jsonBytes(a.value, 'value') > MAX_UI_VALUE_BYTES) fail(`value is larger than ${MAX_UI_VALUE_BYTES / KB} KB`);
    return { key, value: a.value };
  },
  'chart:history': (a) => {
    a = obj(a, 'chart:history');
    // bulk: true marks background loads (sparklines, scanners) so they do not use the interactive lane.
    return clean({ key: mkey(a.key), tf: tf(a.tf), before: optNum(a.before, 'before', { min: 0 }), limit: optNum(a.limit, 'limit', { min: 1, max: 5000, int: true }), bulk: a.bulk == null ? undefined : bool(a.bulk, 'bulk') || undefined });
  },
  'chart:sub': (a) => { a = obj(a, 'chart:sub'); return { key: mkey(a.key), tf: tf(a.tf) }; },
  'chart:unsub': (a) => { a = obj(a, 'chart:unsub'); return { key: mkey(a.key), tf: tf(a.tf) }; },
  'trades:sub': (a) => { a = obj(a, 'trades:sub'); return { key: mkey(a.key) }; },
  'trades:unsub': (a) => { a = obj(a, 'trades:unsub'); return { key: mkey(a.key) }; },
  'book:watch': (a) => { if (typeof a === 'string') return { key: mkey(a) }; a = obj(a, 'book:watch'); return { key: a.key == null ? null : mkey(a.key) }; },
  'funding:history': (a) => { a = obj(a, 'funding:history'); return clean({ coin: asset(a.coin), days: optNum(a.days, 'days', { min: 0.01, max: 365 }) }); },
  'oi:history': (a) => { a = obj(a, 'oi:history'); return clean({ coin: asset(a.coin), since: optNum(a.since, 'since', { min: 0 }) }); },
  'market:basis': (a) => { a = obj(a, 'market:basis'); return { assets: strList(a.assets, 'assets', { maxItems: 25, re: ASSET_RE, maxLen: 19 }) }; },
  'market:watch': (a) => { a = obj(a, 'market:watch'); return { assets: strList(a.assets, 'assets', { maxItems: 200, re: ASSET_RE }) }; },
  'market:focus': (a) => {
    a = obj(a, 'market:focus');
    return a.assets != null ? { assets: strList(a.assets, 'assets', { maxItems: 5, re: ASSET_RE }) } : { asset: asset(a.asset, 'asset') };
  },
  'env:set': (a) => (typeof a === 'string' ? oneOf(a, 'env', ['paper', 'live']) : { env: oneOf(obj(a, 'env:set').env, 'env', ['paper', 'live']) }),
  'exec:cancel': (a) => { a = obj(a, 'exec:cancel'); return { orderId: str(a.orderId, 'orderId', { re: ID_RE }) }; },
  'journal:chain': (a) => { a = obj(a, 'journal:chain'); return { intentId: str(a.intentId, 'intentId', { re: ID_RE }) }; },
  'journal:query': (a) => {
    a = obj(a, 'journal:query');
    const type = a.type == null ? undefined : Array.isArray(a.type) ? strList(a.type, 'type', { maxItems: 20, re: /^[a-z]+$/, maxLen: 20 }) : str(a.type, 'type', { max: 20, re: /^[a-z]+$/ });
    return clean({
      type, asset: a.asset == null || a.asset === '' ? undefined : asset(a.asset, 'asset'),
      intentId: optStr(a.intentId, 'intentId', { re: ID_RE }), strategyId: optStr(a.strategyId, 'strategyId', { max: 64, re: ID_RE }),
      text: optStr(a.text, 'text', { min: 0, max: 100 }), from: optNum(a.from, 'from', { min: 0 }), to: optNum(a.to, 'to', { min: 0 }),
      cursor: optStr(a.cursor, 'cursor', { max: 60, re: /^audit-\d{4}-\d{2}\.jsonl@\d+$/ }), limit: optNum(a.limit, 'limit', { min: 1, max: 500, int: true }),
    });
  },
  'research:rerun': (a) => { a = obj(a, 'research:rerun'); return { id: str(a.id, 'id', { max: 80, re: /^[\w-]+$/ }) }; },
  'alerts:add': (a) => {
    a = obj(a, 'alerts:add');
    return { key: mkey(a.key), price: num(a.price, 'price', { min: Number.MIN_VALUE }), dir: oneOf(a.dir, 'dir', ['above', 'below']), note: a.note == null ? '' : str(a.note, 'note', { min: 0, max: 200 }) };
  },
  'alerts:remove': (a) => {
    a = obj(a, 'alerts:remove');
    return { id: typeof a.id === 'number' ? num(a.id, 'id', { min: 0, int: true }) : str(a.id, 'id', { re: ID_RE }) };
  },
  'risk:rebase': (a) => { a = obj(a, 'risk:rebase'); return { book: str(a.book, 'book', { max: 40, re: ID_RE }) }; },
  'risk:kill': (a) => { a = obj(a, 'risk:kill'); return clean({ reason: optStr(a.reason, 'reason', { min: 0, max: 200 }) }); },
  'position:close': (a) => {
    if (typeof a === 'string') return asset(a);
    a = obj(a, 'position:close');
    return clean({ coin: asset(a.coin ?? a.asset), book: optStr(a.book, 'book', { max: 40, re: ID_RE }) });
  },
  'order:place': (a) => {
    a = obj(a, 'order:place');
    const px = (v, name) => optNum(v, name, { min: 1e-9, max: 1e12 });
    return clean({ asset: asset(a.asset, 'asset'), side: oneOf(a.side, 'side', ['long', 'short']), type: oneOf(a.type, 'type', ['market', 'limit']),
      price: px(a.price, 'price'), stop: num(a.stop, 'stop', { min: 1e-9, max: 1e12 }), target: num(a.target, 'target', { min: 1e-9, max: 1e12 }),
      lev: optNum(a.lev, 'lev', { min: 1, max: 50, int: true }), riskUsd: optNum(a.riskUsd, 'riskUsd', { min: 0.01, max: 1e9 }), dryRun: a.dryRun == null ? undefined : bool(a.dryRun, 'dryRun') || undefined });
  },
  'perf:query': (a) => {
    a = obj(a, 'perf:query');
    return clean({
      env: oneOf(a.env, 'env', ['paper', 'backtest']),
      strategy: optStr(a.strategy, 'strategy', { max: 80, re: ID_RE }),
      agent: optStr(a.agent, 'agent', { max: 40, re: ID_RE }),
      asset: a.asset == null || a.asset === '' ? undefined : asset(a.asset, 'asset'),
      from: optNum(a.from, 'from', { min: 0 }),
      to: optNum(a.to, 'to', { min: 0 }),
    });
  },
  'agent:control': (a) => {
    a = obj(a, 'agent:control');
    const key = str(a.key, 'key', { max: 40, re: /^[A-Za-z0-9_-]+$/ });
    const action = oneOf(a.action, 'action', AGENT_ACTIONS);
    let value;
    if (action === 'setFreq') value = num(a.value, 'value', { min: 1, max: 7 * 86400e3 });
    else if (action === 'setPermissions') {
      const p = obj(a.value, 'value');
      const list = (v, n, max) => (v === 'all' ? 'all' : strList(v, n, { maxItems: max, re: ID_RE, maxLen: 80 }));
      value = { assets: list(p.assets ?? 'all', 'assets', 500), strategies: list(p.strategies ?? 'all', 'strategies', 200) };
    } else if (a.value != null) fail(`${action} takes no value`);
    return clean({ key, action, value });
  },
  'proposal:decide': (a) => { a = obj(a, 'proposal:decide'); return { id: str(a.id, 'id', { re: ID_RE }), approve: bool(a.approve, 'approve') }; },
  'memory:search': (a) => {
    a = obj(a, 'memory:search');
    return clean({
      q: str(a.q ?? '', 'q', { min: 0, max: 500 }),
      asset: a.asset == null || a.asset === '' ? undefined : asset(a.asset, 'asset'),
      kind: a.kind == null || a.kind === '' ? undefined : str(a.kind, 'kind', { max: 20, re: /^[a-z]+$/ }),
      k: a.k == null ? undefined : Math.min(50, Math.max(1, Math.round(num(a.k, 'k')))),
      verifiedOnly: a.verifiedOnly == null ? undefined : bool(a.verifiedOnly, 'verifiedOnly'),
    });
  },
  'research:result': (a) => { a = obj(a, 'research:result'); return { id: str(a.id, 'id', { max: 80, re: /^[\w-]+$/ }) }; },
  'settings:set': (a) => {
    if (!isPlainObject(a)) fail('settings:set needs an object of settings');
    const keys = Object.keys(a);
    if (keys.length > 120) fail('settings:set has too many fields');
    for (const k of keys) if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(k)) fail(`settings:set field name "${k.slice(0, 40)}" is invalid`);
    return a;
  },
  'keys:set': (a) => {
    a = obj(a, 'keys:set');
    const name = oneOf(a.name, 'name', SECRET_NAMES);
    const value = typeof a.value === 'string' ? a.value.trim() : a.value == null ? '' : fail('value must be a string');
    if (value.length > 4096) fail('value is longer than 4096 characters');
    // The SEC contact is "Name email" by design (SEC fair-access User-Agent), so it alone may contain
    // single spaces; it must still be printable ASCII and include an email address.
    if (name === 'secContact') { if (value && (!/^[\x20-\x7e]+$/.test(value) || /\s{2,}/.test(value) || !/[^\s@]+@[^\s@]+\.[A-Za-z]{2,}/.test(value))) fail('the SEC contact is your name and email, for example: Jane Doe jane@example.com'); }
    else if (/[\x00-\x1f\x7f\s]/.test(value)) fail('value contains spaces or control characters');
    if (value && name === 'discord' && !/^https:\/\/(discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\/\d+\/[\w-]+$/.test(value)) fail('a Discord webhook URL looks like https://discord.com/api/webhooks/<id>/<token>');
    if (value && name === 'telegram' && !/^\d{5,}:[\w-]{30,}$/.test(value)) fail('a Telegram bot token looks like 123456789:AA… (from BotFather)');
    if (value && name === 'tgApiId' && !/^\d{3,12}$/.test(value)) fail('a Telegram API id is a number (my.telegram.org › API development tools)');
    if (value && name === 'tgApiHash' && !/^[0-9a-f]{32}$/.test(value)) fail('a Telegram API hash is 32 characters, 0-9 and a-f (my.telegram.org › API development tools)');
    // The login session is created by the engine after you sign in; from the window it can only be removed.
    if (value && name === 'tgSession') fail('the Telegram session is created by logging in on the SNIPER screen');
    if (value && name === 'solRpc' && !/^https:\/\/[A-Za-z0-9.-]+(:\d{1,5})?(\/[\x21-\x7e]*)?$/.test(value)) fail('a Solana RPC URL starts with https:// (for example a Helius or QuickNode mainnet URL)');
    if (value && name === 'jupiter' && !/^[\w-]{8,200}$/.test(value)) fail('a Jupiter API key is letters, digits, - and _ (from portal.jup.ag)');
    if (value && (name === 't212Key' || name === 't212Secret') && !/^[\x21-\x7e]{10,200}$/.test(value)) fail('a Trading 212 API key or secret is the text shown once when you create the key (Settings › API in the Trading 212 app)');
    if (value && (name === 'hlAgentKey' || name === 'hlAgentKeyTestnet') && !/^(0x)?[0-9a-fA-F]{64}$/.test(value)) fail('a Hyperliquid API wallet private key is 64 hex characters (shown once when you create the API wallet at app.hyperliquid.xyz/API). Never paste your main wallet key.');
    if (value && name === 'solWallet' && !/^[1-9A-HJ-NP-Za-km-z]{85,90}$/.test(value)) fail('a Solana private key is the base58 text (about 88 characters) that Phantom or Axiom exports. Use a dedicated hot wallet.');
    return { name, value };
  },
  'engine:control': (a) => {
    if (typeof a === 'string') return oneOf(a, 'action', ENGINE_ACTIONS);
    a = obj(a, 'engine:control');
    return clean({ action: oneOf(a.action, 'action', ENGINE_ACTIONS), reason: optStr(a.reason, 'reason', { min: 0, max: 200 }) });
  },
  'ask': (a) => {
    a = obj(a, 'ask');
    const q = str(a.q, 'q', { max: 4000 });
    const hist = a.history == null ? [] : a.history;
    if (!Array.isArray(hist)) fail('history must be an array');
    if (hist.length > 40) fail('history has more than 40 turns');
    const history = hist.map((m, i) => {
      m = obj(m, `history[${i}]`);
      // Any non-assistant turn is a user turn (no system-role injection); text may be content|text|q.
      const role = m.role === 'assistant' || m.role === 'a' ? 'assistant' : 'user';
      return { role, content: str(m.content ?? m.text ?? m.q ?? '', `history[${i}].content`, { min: 0, max: 8000 }) };
    });
    return { q, history };
  },
  'backtest': (a) => {
    a = obj(a, 'backtest');
    return clean({
      days: num(a.days, 'days', { min: 1, max: 400, int: true }),
      entry: a.entry == null ? undefined : oneOf(a.entry, 'entry', ['limit', 'market']),
      profiles: a.profiles == null ? undefined : strList(a.profiles, 'profiles', { maxItems: 20, re: ID_RE, maxLen: 40 }),
      coins: a.coins == null ? undefined : strList(a.coins, 'coins', { maxItems: 60, re: ASSET_RE }),
    });
  },
  'liq:watch': (a) => { if (a == null) return null; a = obj(a, 'liq:watch'); return a.key == null ? { key: null } : clean({ key: mkey(a.key), res: a.res == null ? undefined : str(a.res, 'res', { max: 6, re: /^(fine|coarse)$/ }) }); },
  'liq:heatmap': (a) => { a = obj(a, 'liq:heatmap'); return clean({ key: mkey(a.key), since: optNum(a.since, 'since', { min: 0, int: true }) }); },
  'trend:status': (a) => none(a, 'trend:status'),
  'snipe:status': (a) => none(a, 'snipe:status'),
  'copy:status': (a) => none(a, 'copy:status'),
  'copy:disarm': (a) => none(a, 'copy:disarm'),
  'copy:scout': (a) => none(a, 'copy:scout'),
  'copy:arm': (a) => { a = obj(a, 'copy:arm'); return { budgetSol: num(a.budgetSol, 'budgetSol', { min: 0.005, max: 10 }), maxTrades: num(a.maxTrades, 'maxTrades', { min: 1, max: 50, int: true }) }; },
  'copy:sell': (a) => { a = obj(a, 'copy:sell'); return { id: str(a.id, 'id', { max: 64, re: /^[0-9a-f-]{36}$/ }) }; },
  'copy:flatten': (a) => { a = obj(a, 'copy:flatten'); return { env: oneOf(a.env, 'env', ['paper', 'live']) }; },
  'copy:wallet': (a) => { a = obj(a, 'copy:wallet'); return { action: oneOf(a.action, 'action', ['add', 'remove', 'toggle']), address: str(a.address, 'address', { max: 44, re: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ }), label: a.label == null || a.label === '' ? '' : str(a.label, 'label', { max: 32 }) }; },
  'copy:evaluate': (a) => { a = obj(a, 'copy:evaluate'); return { address: str(a.address, 'address', { max: 44, re: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ }) }; },
  'copy:config': (a) => {
    a = obj(a, 'copy:config');
    const NUM = { sizeSol: [0.005, 1], tpPct: [5, 2000], slPct: [3, 90], partialPct: [0, 100], trailPct: [5, 80], maxOpen: [1, 5], maxAgeSec: [10, 600], slippageBps: [50, 2500], maxTop10Pct: [10, 100], maxRoundTripLossPct: [1, 30], maxImpactPct: [0.5, 20], pollSec: [2, 30], maxAuto: [1, 15], minLeaderSol: [0.01, 50], rpcPerMin: [30, 600] };
    const out = {};
    for (const [k, v] of Object.entries(a)) {
      if (NUM[k]) out[k] = num(v, k, { min: NUM[k][0], max: NUM[k][1] });
      else if (['enabled', 'requireMintRevoked', 'requireFreezeRevoked', 'autoCopy', 'scout'].includes(k)) { if (typeof v !== 'boolean') fail(`${k} must be true or false`); out[k] = v; }
      else if (k === 'env') out.env = oneOf(v, 'env', ['paper', 'live']);
      else fail(`copy:config: unknown setting ${String(k).slice(0, 30)}`);   // wallets change through copy:wallet only
    }
    return out;
  },
  'snipe:disarm': (a) => none(a, 'snipe:disarm'),
  'tg:channels': (a) => none(a, 'tg:channels'),
  'tg:connect': (a) => none(a, 'tg:connect'),
  'tg:logout': (a) => none(a, 'tg:logout'),
  'snipe:arm': (a) => { a = obj(a, 'snipe:arm'); return { budgetSol: num(a.budgetSol, 'budgetSol', { min: 0.005, max: 10 }), maxTrades: num(a.maxTrades, 'maxTrades', { min: 1, max: 50, int: true }) }; },
  'snipe:sell': (a) => { a = obj(a, 'snipe:sell'); return { id: str(a.id, 'id', { max: 64, re: /^[0-9a-f-]{36}$/ }) }; },
  'snipe:flatten': (a) => { a = obj(a, 'snipe:flatten'); return { env: oneOf(a.env, 'env', ['paper', 'live']) }; },
  'tg:code': (a) => { a = obj(a, 'tg:code'); return { phone: str(a.phone, 'phone', { max: 16, re: /^\+\d{7,15}$/ }) }; },
  'tg:verify': (a) => { a = obj(a, 'tg:verify'); return clean({ code: str(a.code, 'code', { max: 8, re: /^\d{4,8}$/ }), password: a.password == null || a.password === '' ? undefined : str(a.password, 'password', { max: 256 }) }); },
  'snipe:config': (a) => {
    a = obj(a, 'snipe:config');
    const NUM = { sizeSol: [0.005, 1], tpPct: [5, 2000], slPct: [3, 90], partialPct: [0, 100], trailPct: [5, 80], maxOpen: [1, 5], maxAgeSec: [10, 600], slippageBps: [50, 2500], maxTop10Pct: [10, 100], maxRoundTripLossPct: [1, 30], maxImpactPct: [0.5, 20], pollSec: [2, 30] };
    const out = {};
    for (const [k, v] of Object.entries(a)) {
      if (NUM[k]) out[k] = num(v, k, { min: NUM[k][0], max: NUM[k][1] });
      else if (k === 'enabled' || k === 'requireMintRevoked' || k === 'requireFreezeRevoked') { if (typeof v !== 'boolean') fail(`${k} must be true or false`); out[k] = v; }
      else if (k === 'env') out.env = oneOf(v, 'env', ['paper', 'live']);
      else if (k === 'channels') {
        if (!Array.isArray(v) || v.length > 20) fail('channels must be a list of up to 20');
        out.channels = v.map((c) => { c = obj(c, 'channel'); return { id: str(String(c.id), 'channel id', { max: 21, re: /^-?\d{1,20}$/ }), title: typeof c.title === 'string' ? c.title.slice(0, 64) : '' }; });
      } else fail(`snipe:config: unknown setting ${String(k).slice(0, 30)}`);
    }
    return out;
  },
  'trend:config': (a) => {
    a = obj(a, 'trend:config');
    const out = {};
    const RANGE = { volTarget: [0.1, 1.5], maxGross: [0.25, 3], minTradeFrac: [0, 0.5] };
    for (const [id, v] of Object.entries(a)) {
      if (id !== 'majors' && id !== 'memes') fail(`trend:config: unknown sleeve ${id.slice(0, 20)}`);
      const x = obj(v, id); out[id] = {};
      for (const [k, val] of Object.entries(x)) {
        if (k === 'enabled' || k === 'longShort') { if (typeof val !== 'boolean') fail(`${k} must be true or false`); out[id][k] = val; continue; }
        if (!RANGE[k]) fail(`trend:config: unknown setting ${k.slice(0, 30)}`);
        out[id][k] = num(val, `${id}.${k}`, { min: RANGE[k][0], max: RANGE[k][1] });
      }
    }
    return out;
  },
  'overnight:status': (a) => none(a, 'overnight:status'),
  'overnight:approve': (a) => { a = obj(a, 'overnight:approve'); if (typeof a.approve !== 'boolean') fail('approve must be true or false'); return { id: str(a.id, 'id', { max: 64, re: /^[0-9a-f-]{36}$/ }), approve: a.approve }; },
  'ibkr:status': (a) => none(a, 'ibkr:status'),
  'ibkr:validate': (a) => none(a, 'ibkr:validate'),
  'overnight:config': (a) => {
    a = obj(a, 'overnight:config');
    for (const k of Object.keys(a)) if (!['enabled', 'paused', 'mode', 'strategy'].includes(k)) fail(`overnight:config: unknown key ${k.slice(0, 30)}`);
    const out = {};
    if (a.mode != null) out.mode = oneOf(a.mode, 'mode', ['paper', 'live']);
    for (const k of ['enabled', 'paused']) if (a[k] != null) { if (typeof a[k] !== 'boolean') fail(`${k} must be true or false`); out[k] = a[k]; }
    if (a.strategy != null) {
      const s = obj(a.strategy, 'strategy'); out.strategy = {};
      const RANGE = { lev: [0.25, 2], rateApr: [0, 15], capUsd: [0, 6000], approvalLeadMin: [5, 360], entryLeadSec: [5, 120], exitDelaySec: [0, 120], ibkrPort: [1024, 65535] };
      for (const [k, v] of Object.entries(s)) {
        if (k === 'venue') { out.strategy.venue = oneOf(v, 'venue', ['mnq', 'qqq', 'spreadbet', 'xyz100']); continue; }
        if (!RANGE[k]) fail(`strategy: unknown key ${k.slice(0, 30)}`);
        if (k === 'capUsd' && (v === null || v === '')) { out.strategy.capUsd = null; continue; }
        out.strategy[k] = num(v, `strategy.${k}`, { min: RANGE[k][0], max: RANGE[k][1] });
      }
    }
    return out;
  },
  'newstrade:status': (a) => none(a, 'newstrade:status'),
  'newstrade:approve': (a) => { a = obj(a, 'newstrade:approve'); if (typeof a.approve !== 'boolean') fail('approve must be true or false'); return { id: str(a.id, 'id', { max: 64, re: /^[0-9a-f-]{36}$/ }), approve: a.approve }; },
  'hl:validate': (a) => none(a, 'hl:validate'),
  'hl:status': (a) => none(a, 'hl:status'),
  'newstrade:config': (a) => {
    a = obj(a, 'newstrade:config');
    for (const k of Object.keys(a)) if (!['enabled', 'paused', 'strategy', 'mode', 'liveRiskPct'].includes(k)) fail(`newstrade:config: unknown key ${k.slice(0, 30)}`);
    const out = {};
    if (a.mode != null) out.mode = oneOf(a.mode, 'mode', ['paper', 'live']);
    if (a.liveRiskPct != null) out.liveRiskPct = num(a.liveRiskPct, 'liveRiskPct', { min: 0.1, max: 2 });
    for (const k of ['enabled', 'paused']) if (a[k] != null) { if (typeof a[k] !== 'boolean') fail(`${k} must be true or false`); out[k] = a[k]; }
    if (a.strategy != null) {
      const s = obj(a.strategy, 'strategy'); out.strategy = {};
      const NUM = ['maxAgeMin', 'minConfidence', 'confirmWindowMin', 'minMoveSigma', 'maxGiveBackFrac', 'maxLev', 'stopSigma', 'stopMoveFrac', 'takeR', 'takeRLarge', 'maxHoldMin', 'cooldownMin', 'maxTradesPerDay'];
      for (const [k, v] of Object.entries(s)) {
        if (k === 'minMagnitude') { out.strategy.minMagnitude = oneOf(v, 'minMagnitude', ['small', 'medium', 'large']); continue; }
        if (!NUM.includes(k)) fail(`strategy: unknown key ${k.slice(0, 30)}`);
        out.strategy[k] = num(v, `strategy.${k}`, { min: 0, max: 1440 });
      }
    }
    return out;
  },
  'swing:status': (a) => none(a, 'swing:status'),
  'swing:t212': (a) => none(a, 'swing:t212'),
  'swing:scan': (a) => { if (a == null) return {}; a = obj(a, 'swing:scan'); if (a.force != null && typeof a.force !== 'boolean') fail('force must be true or false'); return clean({ force: a.force }); },
  'swing:approve': (a) => { a = obj(a, 'swing:approve'); if (typeof a.approve !== 'boolean') fail('approve must be true or false'); return { id: str(a.id, 'id', { max: 64, re: /^[0-9a-f-]{36}$/ }), approve: a.approve }; },
  'swing:flatten': (a) => { a = obj(a, 'swing:flatten'); return { book: oneOf(a.book, 'book', ['core', 'small']) }; },
  'swing:reset': (a) => { a = obj(a, 'swing:reset'); return { book: oneOf(a.book, 'book', ['core', 'small']) }; },
  'swing:config': (a) => {
    a = obj(a, 'swing:config');
    const allowed = ['paused', 'mode', 't212Env', 't212Filter', 'books'];
    for (const k of Object.keys(a)) if (!allowed.includes(k)) fail(`swing:config: unknown key ${k.slice(0, 30)}`);
    const bool = (v, n) => { if (v == null) return undefined; if (typeof v !== 'boolean') fail(`${n} must be true or false`); return v; };
    let books;
    if (a.books != null) {
      const b = obj(a.books, 'books'); books = {};
      for (const [id, o] of Object.entries(b)) {
        if (id !== 'core' && id !== 'small') fail('books: core or small');
        const x = obj(o, `books.${id}`), out = {};
        for (const [k, v] of Object.entries(x)) {
          if (k === 'enabled') { out.enabled = bool(v, `books.${id}.enabled`); continue; }
          if (!['capital', 'riskPct', 'maxPosPct', 'maxPositions', 'maxNewPerDay', 'dailyLossPct', 'maxDrawdownPct', 'slipBps', 'fxBps'].includes(k)) fail(`books.${id}: unknown key ${k.slice(0, 30)}`);
          out[k] = num(v, `books.${id}.${k}`, { min: 0, max: 1e7 });
        }
        books[id] = out;
      }
    }
    return clean({ paused: bool(a.paused, 'paused'), mode: a.mode == null ? undefined : oneOf(a.mode, 'mode', ['auto', 'approve']), t212Env: a.t212Env == null ? undefined : oneOf(a.t212Env, 't212Env', ['demo', 'live']), t212Filter: bool(a.t212Filter, 't212Filter'), books });
  },
  'meme:status': (a) => none(a, 'meme:status'),
  'meme:selftest': (a) => none(a, 'meme:selftest'),
  'meme:flatten': (a) => { a = obj(a, 'meme:flatten'); return clean({ env: a.env == null ? undefined : oneOf(a.env, 'env', ['paper', 'live']) }); },
  'meme:approve': (a) => { a = obj(a, 'meme:approve'); if (typeof a.approve !== 'boolean') fail('approve must be true or false'); return { id: str(a.id, 'id', { max: 64, re: /^[0-9a-f-]{36}$/ }), approve: a.approve }; },
  'meme:config': (a) => {
    a = obj(a, 'meme:config');
    const allowed = ['strategy', 'exits', 'risk', 'liveCapSol', 'liveAuthorized', 'env', 'running', 'paused', 'adaptive'];
    for (const k of Object.keys(a)) if (!allowed.includes(k)) fail(`meme:config: unknown key ${k.slice(0, 30)}`);
    const nums = (o, name) => { if (o == null) return undefined; o = obj(o, name); const out = {}; for (const [k, v] of Object.entries(o)) { if (!/^[A-Za-z]{1,40}$/.test(k)) fail(`${name}: bad key`); out[k] = num(v, `${name}.${k}`, { min: -1e9, max: 1e9 }); } return out; };
    const bool = (v, n) => { if (v == null) return undefined; if (typeof v !== 'boolean') fail(`${n} must be true or false`); return v; };
    return clean({ strategy: nums(a.strategy, 'strategy'), exits: nums(a.exits, 'exits'), risk: nums(a.risk, 'risk'), liveCapSol: optNum(a.liveCapSol, 'liveCapSol', { min: 0, max: 1 }),
      liveAuthorized: bool(a.liveAuthorized, 'liveAuthorized'), env: a.env == null ? undefined : oneOf(a.env, 'env', ['paper', 'live']), running: bool(a.running, 'running'), paused: bool(a.paused, 'paused'), adaptive: bool(a.adaptive, 'adaptive') });
  },
  'flow:footprint': (a) => { a = obj(a, 'flow:footprint'); return clean({ key: mkey(a.key), tf: a.tf == null ? undefined : str(a.tf, 'tf', { max: 4, re: /^(1m|5m|15m)$/ }), stepBps: optNum(a.stepBps, 'stepBps', { min: 0.1, max: 100 }), candles: optNum(a.candles, 'candles', { min: 1, max: 120, int: true }), largeUsd: optNum(a.largeUsd, 'largeUsd', { min: 1000, max: 1e8 }) }); },
  'databento:status': (a) => none(a, 'databento:status'),
  'databento:estimate': (a) => none(a, 'databento:estimate'),
  'databento:download': (a) => { a = obj(a, 'databento:download'); return { approvedUsd: num(a.approvedUsd, 'approvedUsd', { min: 0, max: 100000 }) }; },
  'databento:cancel': (a) => none(a, 'databento:cancel'),
  'stocks:status': (a) => none(a, 'stocks:status'),
  'stocks:search': (a) => { a = obj(a, 'stocks:search'); return { q: str(a.q, 'q', { max: 40, re: /^[A-Za-z0-9 .&'-]{1,40}$/ }) }; },
  'stocks:providers': (a) => none(a, 'stocks:providers'),
  'company:profile': (a) => { a = obj(a, 'company:profile'); return { sym: str(a.sym, 'sym', { max: 7, re: /^[A-Z]{1,5}(\.[A-Z])?$/ }) }; },
  'company:filings': (a) => { a = obj(a, 'company:filings'); return clean({ sym: str(a.sym, 'sym', { max: 7, re: /^[A-Z]{1,5}(\.[A-Z])?$/ }), forms: a.forms == null ? undefined : strList(a.forms, 'forms', { maxItems: 20, re: /^[A-Z0-9-]{1,10}(\/A)?$/, maxLen: 12 }) }); },
  'company:financials': (a) => { a = obj(a, 'company:financials'); return { sym: str(a.sym, 'sym', { max: 7, re: /^[A-Z]{1,5}(\.[A-Z])?$/ }) }; },
  'stocks:order': (a) => { a = obj(a, 'stocks:order'); return clean({ sym: str(a.sym, 'sym', { max: 7, re: /^[A-Za-z]{1,5}(\.[A-Za-z])?$/ }), side: oneOf(a.side, 'side', ['buy', 'sell']), qty: num(a.qty, 'qty', { min: 1, max: 1e7, int: true }), type: a.type == null ? undefined : oneOf(a.type, 'type', ['market', 'limit', 'stop']), limitPx: optNum(a.limitPx, 'limitPx', { min: 0.0001, max: 1e7 }), stopPx: optNum(a.stopPx, 'stopPx', { min: 0.0001, max: 1e7 }), tif: a.tif == null ? undefined : oneOf(a.tif, 'tif', ['day', 'gtc']) }); },
  'stocks:cancel': (a) => { a = obj(a, 'stocks:cancel'); return { id: str(a.id, 'id', { max: 12, re: /^S\d{1,9}$/ }) }; },
  'stocks:close': (a) => { a = obj(a, 'stocks:close'); return { sym: str(a.sym, 'sym', { max: 7, re: /^[A-Z]{1,5}(\.[A-Z])?$/ }) }; },
  'stocks:watchlist': (a) => { a = obj(a, 'stocks:watchlist'); return { list: strList(a.list, 'list', { maxItems: 30, re: /^[A-Za-z]{1,5}(\.[A-Za-z])?$/, maxLen: 7 }) }; },
  'flow:watch': (a) => (a == null ? null : typeof a === 'string' ? asset(a) : { coin: asset(obj(a, 'flow:watch').coin) }),
  'open:external': (a) => { const u = safeExternalUrl(a); if (!u) fail('only https:// links can be opened'); return u; },
  'win': (a) => oneOf(a, 'action', ['min', 'max', 'close']),
};

// Validates one renderer invoke. Returns { ok: true, ch, arg } or { ok: false, error }.
function validateInvoke(msg) {
  try {
    if (!isPlainObject(msg)) fail('invoke message must be { ch, arg }');
    const ch = msg.ch;
    if (typeof ch !== 'string' || !CHANNELS.includes(ch)) fail(`blocked channel: ${String(ch).slice(0, 60)}`);
    const limit = ARG_LIMITS[ch] || MAX_ARG_BYTES;
    const size = jsonBytes(msg.arg);
    if (size > limit) fail(`${ch} argument is ${Math.ceil(size / KB)} KB; the limit is ${Math.round(limit / KB)} KB`);
    return { ok: true, ch, arg: VALIDATORS[ch](msg.arg) };
  } catch (e) {
    if (e instanceof ArgError) return { ok: false, error: e.message };
    return { ok: false, error: `invalid argument: ${e.message}` };
  }
}

// An https URL safe to hand to the OS browser, or null.
function safeExternalUrl(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) return null;
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password || !u.hostname) return null;
  return u.href;
}

// Is `url` exactly the app's own page (file URL of renderer/index.html, ignoring query and hash)?
function isAppPageUrl(url, indexPath) {
  if (typeof url !== 'string' || !url.startsWith('file:')) return false;
  try {
    const got = decodeURIComponent(new URL(url).pathname).replace(/\\/g, '/');
    const want = decodeURIComponent(new URL(require('url').pathToFileURL(indexPath).href).pathname).replace(/\\/g, '/');
    return process.platform === 'win32' ? got.toLowerCase() === want.toLowerCase() : got === want;
  } catch { return false; }
}

// Sliding-window counter: hit() records an event and says whether it is within the budget.
class RateWindow {
  constructor(max, windowMs) { this.max = max; this.windowMs = windowMs; this.times = []; }
  prune(now) { while (this.times.length && now - this.times[0] >= this.windowMs) this.times.shift(); }
  count(now = Date.now()) { this.prune(now); return this.times.length; }
  hit(now = Date.now()) { this.prune(now); this.times.push(now); return this.times.length <= this.max; }
}

// Engine restart delay for the n-th restart inside the window (n starts at 1): 1, 2, 4, 8, 16 s.
const restartDelayMs = (n) => Math.min(30000, 1000 * 2 ** Math.max(0, n - 1));

// REL-1: the engine process state as the window is told it ('shell' event). 'stopped' is final until
// a person restarts it: the paper desk is not running and nothing on screen is being updated.
// e: { gaveUp, ready, child, restartTimer, lastExit, restarts: { n, max } }. Pure; tested.
function shellEngineState(e, now = Date.now()) {
  const x = e || {};
  const exit = x.lastExit && Number.isFinite(x.lastExit.t) ? { code: x.lastExit.code ?? null, t: x.lastExit.t } : null;
  const base = { t: now, lastExit: exit, restarts: x.restarts && Number.isFinite(x.restarts.n) ? { n: x.restarts.n, max: x.restarts.max } : null };
  if (x.gaveUp) return { ...base, engine: 'stopped', canRestart: true, detail: String(x.detail || 'The engine process stopped and will not be restarted automatically.').slice(0, 400) };
  if (x.ready) return { ...base, engine: 'running', canRestart: false, detail: '' };
  if (x.child) return { ...base, engine: 'starting', canRestart: false, detail: exit ? `The engine process stopped (exit code ${exit.code}) and is starting again.` : 'The engine process is starting.' };
  if (x.restartTimer) return { ...base, engine: 'restarting', canRestart: false, detail: `The engine process stopped${exit ? ` (exit code ${exit.code})` : ''}; the shell is restarting it.` };
  return { ...base, engine: 'down', canRestart: false, detail: 'The engine process is not running.' };
}

// UI-4: window size for a given work area (screen minus taskbar, in DIPs). The default 1680x1020
// with a 1280x780 minimum does not fit a 1366x768 laptop or a 1080p panel at 150% scaling: the
// window opened taller than the screen and could not be shrunk, leaving its bottom rows under the
// taskbar. Both the size and the minimum are clamped to the work area. Pure; tested.
const WINDOW_DEFAULT = Object.freeze({ width: 1680, height: 1020, minWidth: 1280, minHeight: 780 });
function windowBounds(workArea) {
  const w = workArea && Number.isFinite(workArea.width) && workArea.width >= 200 ? Math.floor(workArea.width) : null;
  const h = workArea && Number.isFinite(workArea.height) && workArea.height >= 200 ? Math.floor(workArea.height) : null;
  if (!w || !h) return { ...WINDOW_DEFAULT };
  const minWidth = Math.min(WINDOW_DEFAULT.minWidth, w), minHeight = Math.min(WINDOW_DEFAULT.minHeight, h);
  return { width: Math.max(minWidth, Math.min(WINDOW_DEFAULT.width, w)), height: Math.max(minHeight, Math.min(WINDOW_DEFAULT.height, h)), minWidth, minHeight };
}

// Invoke timeouts. Long research jobs legitimately take many minutes (a fresh 30-day
// point-in-time backtest is ~16 min under the Hyperliquid budget).
function invokeTimeoutMs(ch) {
  if (ch === 'backtest' || ch === 'model:train' || ch === 'evolve:run') return 3 * 3600e3;
  if (ch === 'ask') return 10 * 60e3;
  if (ch === 'chart:history' || ch === 'funding:history' || ch === 'perf:query' || ch === 'memory:search' || ch === 'research:result') return 120e3;
  if (ch === 'state:get' || ch === 'exec:flatten' || ch === 'risk:kill' || ch === 'meme:approve' || ch === 'meme:selftest' || ch === 'newstrade:approve' || ch === 'hl:validate' || ch === 'overnight:approve' || ch === 'ibkr:validate' || ch === 'ibkr:status') return 90e3;
  if (ch === 'meme:flatten') return 180e3;
  if (ch === 'copy:flatten' || ch === 'copy:sell' || ch === 'copy:arm' || ch === 'copy:evaluate' || ch === 'snipe:flatten' || ch === 'snipe:sell' || ch === 'snipe:arm' || ch === 'tg:code' || ch === 'tg:verify' || ch === 'tg:connect' || ch === 'tg:channels') return 120e3;
  return 45e3;
}

// Removes secrets from text before it is logged: known secret values plus common token shapes.
function redact(text, secretValues = []) {
  let s = String(text ?? '');
  for (const v of secretValues) if (typeof v === 'string' && v.length >= 6) s = s.split(v).join('[redacted]');
  return s
    .replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, 'sk-ant-[redacted]')
    .replace(/(https:\/\/(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks\/)\S+/gi, '$1[redacted]')
    .replace(/\bbot\d{5,}:[\w-]{20,}/g, 'bot[redacted]')
    .replace(/\b\d{5,}:[\w-]{30,}\b/g, '[redacted-token]')
    .replace(/(Bearer\s+)[\w.~+/=-]{12,}/gi, '$1[redacted]');
}

// Static error page shown after the renderer keeps crashing. Every dynamic string is escaped.
function errorPageHtml({ crashes, windowMin, reason, engineState }) {
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>AXIOM Terminal: display stopped</title>
<style>body{background:#07080a;color:#d6d9de;font:13px/1.5 Consolas,'Cascadia Mono',monospace;margin:0;padding:48px;-webkit-app-region:drag}
h1{color:#f5a623;font-size:15px;letter-spacing:.08em;margin:0 0 16px}p{max-width:760px}b{color:#ea3943}code{color:#fff}</style></head>
<body><h1>AXIOM TERMINAL: DISPLAY STOPPED</h1>
<p><b>The window's renderer process stopped ${esc(crashes)} times within ${esc(windowMin)} minutes</b> (last reason: <code>${esc(reason)}</code>), so it is no longer reloaded automatically.</p>
<p>Engine process: <code>${esc(engineState)}</code>. The paper desk runs in the engine, not in this window.</p>
<p>To try again, use <code>Reload window</code> in the AXIOM tray menu, or quit from the tray menu (or press Alt+F4) and restart the app. Details are in the shell log in the data folder (logs/shell-*.log).</p>
</body></html>`;
}

// Reads every stored key through the store (the only place safeStorage is used). Returns
// { secrets: name -> plaintext (main only), states: name -> 'set'|'unreadable', reasons: name ->
// why an unreadable key could not be decrypted }. A key that cannot be read always has a reason
// (AG-11): the exception class and message and whether safeStorage.isEncryptionAvailable() was
// true. Reasons never contain a key value.
function collectSecrets(store, names) {
  const secrets = {}, states = {}, reasons = {};
  for (const name of names) {
    let info;
    try { info = store.secretInfo(name); } catch (e) { info = { state: 'unreadable', reason: `the key check itself failed with ${(e && e.name) || 'Error'}: ${String(e && e.message || e).slice(0, 160)}` }; }
    if (info.state === 'set') {
      let v = '';
      try { v = store.getSecret(name); } catch (e) { info = { state: 'unreadable', reason: `reading the key failed with ${(e && e.name) || 'Error'}: ${String(e && e.message || e).slice(0, 160)}` }; }
      if (v) { secrets[name] = v; states[name] = 'set'; continue; }
      if (info.state === 'set') info = { state: 'unreadable', reason: 'the key decrypted on the first read but came back empty on the second' };
    }
    if (info.state === 'unreadable') {
      states[name] = 'unreadable';
      reasons[name] = String(info.reason || 'the store gave no reason').slice(0, 300);
    }
  }
  return { secrets, states, reasons };
}

module.exports = {
  CHANNELS, MAIN_CHANNELS, SECRET_NAMES, CONFIRM_ACTIONS, TIMEFRAMES, MAX_ARG_BYTES, MAX_UI_VALUE_BYTES,
  validateInvoke, safeExternalUrl, isAppPageUrl, RateWindow, restartDelayMs, invokeTimeoutMs, redact, errorPageHtml, collectSecrets,
  shellEngineState, windowBounds, WINDOW_DEFAULT, ENGINE_ACTIONS,
};

// ====================================================================== Electron app
const electron = require('electron');
if (typeof electron === 'object' && electron && electron.app) runApp(electron);

function runApp({ app, BrowserWindow, ipcMain, shell, safeStorage, Tray, Menu, Notification, nativeImage, powerSaveBlocker, powerMonitor, utilityProcess, MessageChannelMain, dialog, session, screen }) {
  const ROOT = __dirname;
  const INDEX = path.join(ROOT, 'renderer', 'index.html');
  const TEST = !!(process.env.AXON_SHOT || process.env.AXON_TEST);
  const ENV_DATA = process.env.AXON_DATA ? path.resolve(process.env.AXON_DATA) : null;

  // Test runs (AXON_DATA) keep Chromium's userData out of the real profile too, so the
  // single-instance lock, cookies and caches never touch %APPDATA%\AXIOM Terminal.
  if (ENV_DATA) app.setPath('userData', process.env.AXON_USERDATA ? path.resolve(process.env.AXON_USERDATA) : path.join(path.dirname(ENV_DATA), path.basename(ENV_DATA) + '-userdata'));
  // Rename AXON -> AXIOM: the product name decides the userData folder. An install that already has
  // data under the old name keeps using it, so keys, settings and paper books carry over.
  if (!ENV_DATA) {
    const legacy = path.join(app.getPath('appData'), 'AXON Terminal');
    try { if (!fs.existsSync(app.getPath('userData')) && fs.existsSync(legacy)) app.setPath('userData', legacy); } catch { /* keep the default */ }
  }
  const DATA_DIR = ENV_DATA || path.join(app.getPath('userData'), 'data');

  // ------------------------------------------------------------ single instance (REL-9)
  if (!app.requestSingleInstanceLock()) { app.exit(0); return; }
  app.setAppUserModelId('com.axon.terminal');

  // ------------------------------------------------------------ state
  let win = null, tray = null, store = null;
  let quitting = false, shutdownDone = false, shuttingDown = false;
  let awakeId = null, toldTray = false, toldUnreadable = false, onErrorPage = false;
  const sys = { known: false, keepAwake: false, background: true, autoStart: false };
  const risk = { known: false, paused: false, kill: 'unknown' };
  let secretMap = {};                       // decrypted secrets by name, kept only for init and log redaction
  let secretValues = [];

  const engine = {
    child: null, ready: false, gen: 0, readyGen: 0, gaveUp: false, stopping: false,
    lastExit: null, restarts: new RateWindow(5, 10 * 60e3), restartTimer: null, readyTimer: null,
    pending: new Map(), queue: [], nextId: 1, byeResolve: null, hadRenderer: false,
  };
  const renderer = { doc: 0, alive: false, connected: { gen: -1, doc: -1 }, crashes: new RateWindow(3, 5 * 60e3), lastReason: '' };
  const incidents = [];                     // shell-level notices replayed to each new renderer document
  const notifyRate = new RateWindow(8, 60e3);

  // ------------------------------------------------------------ logging (never silent, never secrets)
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const LOG_DIR = path.join(DATA_DIR, 'logs');
  try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (e) { console.error('[main] cannot create log folder:', e.message); }
  function log(level, msg, src = 'main') {
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${src}] ${redact(msg, secretValues)}`;
    if (TEST || !app.isPackaged) (level === 'error' ? console.error : console.log)(`[${src}:${level}] ${redact(msg, secretValues)}`);
    try { fs.appendFileSync(path.join(LOG_DIR, `shell-${new Date().toISOString().slice(0, 10)}.log`), line + '\n'); }
    catch (e) { console.error('[main] log write failed:', e.message, '|', line); }
  }
  function incident(level, msg) {
    log(level, msg);
    const item = { t: Date.now(), level, msg: redact(msg, secretValues), agent: 'shell' };
    incidents.push(item);
    while (incidents.length > 20) incidents.shift();
    sendRenderer('log', item);
  }

  process.on('uncaughtException', (e) => { log('error', `uncaught exception in main: ${e && e.stack || e}`); notify('AXIOM shell error', String(e && e.message || e).slice(0, 200)); });
  process.on('unhandledRejection', (e) => { log('error', `unhandled rejection in main: ${e && e.stack || e}`); });

  // ------------------------------------------------------------ renderer messaging
  function sendRenderer(type, data) {
    // Only a live app document receives events; shell incidents are replayed to the next one.
    if (win && !win.isDestroyed() && !onErrorPage && renderer.alive) {
      try { win.webContents.send('evt', { type, data }); } catch (e) { log('warn', `evt ${type} not delivered: ${e.message}`); }
    }
  }

  // REL-1: the window is told the engine process state in its own 'shell' event, which the app
  // renders as a persistent banner and top-bar badge (the loading screen is long gone by then).
  let shellDetail = '';
  function pushShell() {
    sendRenderer('shell', shellEngineState({ gaveUp: engine.gaveUp, ready: engine.ready, child: !!engine.child, restartTimer: !!engine.restartTimer, lastExit: engine.lastExit, detail: shellDetail, restarts: { n: engine.restarts.count(), max: engine.restarts.max } }));
  }
  // The owner's "Restart engine" button after the shell gave up. A new start is allowed its own
  // restart budget; if it keeps crashing the shell gives up again and says so again.
  function restartEngineByUser() {
    if (quitting) return { ok: false, reason: 'AXIOM is quitting' };
    if (!engine.gaveUp) return { ok: false, reason: `the engine is ${engineState()}; there is nothing to restart` };
    engine.gaveUp = false;
    engine.restarts = new RateWindow(engine.restarts.max, engine.restarts.windowMs);
    shellDetail = '';
    incident('warn', 'engine restart requested from the window after repeated crashes; starting the engine process again');
    startEngine();
    pushShell();
    refreshTray();
    return engine.gaveUp ? { ok: false, reason: 'the engine process could not be started; see the system log' } : { ok: true, started: true };
  }

  function notify(title, body) {
    log('info', `notification: ${title}: ${body}`);
    if (TEST) return;
    if (!notifyRate.hit()) { log('warn', 'notification rate limit reached; notification not shown'); return; }
    if (!Notification.isSupported()) return;
    try {
      const n = new Notification({ title: redact(String(title).slice(0, 120), secretValues), body: redact(String(body).slice(0, 400), secretValues) });
      n.on('click', showWindow);
      n.show();
    } catch (e) { log('warn', `notification failed: ${e.message}`); }
  }

  // ------------------------------------------------------------ data-folder lock (REL-9)
  // A named pipe (Windows) or unix socket keyed to the data folder: the OS releases it when this
  // process dies, so a crash never leaves a stale lock, and a second process using the same data
  // folder through a different userData (AXON_DATA) is refused.
  function lockDataFolder() {
    const id = crypto.createHash('sha256').update(path.resolve(DATA_DIR).toLowerCase()).digest('hex').slice(0, 24);
    const where = process.platform === 'win32' ? `\\\\.\\pipe\\axon-terminal-${id}` : path.join(os.tmpdir(), `axon-terminal-${id}.sock`);
    return new Promise((resolve) => {
      const srv = net.createServer((c) => c.end());
      srv.on('error', (e) => {
        if (e.code !== 'EADDRINUSE') { log('warn', `data-folder lock unavailable (${e.message}); continuing with the single-instance lock only`); resolve(true); return; }
        if (process.platform === 'win32') { resolve(false); return; }
        // A unix socket file can outlive its process: probe it before treating it as held.
        const probe = net.connect(where);
        probe.on('connect', () => { probe.destroy(); resolve(false); });
        probe.on('error', () => { try { fs.unlinkSync(where); } catch { /* raced */ } srv.listen(where, () => resolve(true)); });
      });
      srv.listen(where, () => { srv.unref(); resolve(true); });
    });
  }

  // ------------------------------------------------------------ secrets (safeStorage lives only here)
  function readSecrets() {
    const { secrets, states, reasons } = collectSecrets(store, SECRET_NAMES);
    secretMap = { ...secrets };
    secretValues = Object.values(secrets);
    const bad = Object.keys(states).filter((n) => states[n] === 'unreadable');
    if (bad.length) {
      // AG-11: the cause (exception class and message, and whether safeStorage was available) is
      // logged with the incident, never the value.
      const msg = `Stored key(s) ${bad.join(', ')} cannot be decrypted on this Windows account (safeStorage). They are NOT in use; save them again in Settings. Cause: ${bad.map((n) => `${n}: ${reasons[n]}`).join(' | ')}`;
      incident('error', msg);
      if (!toldUnreadable) { toldUnreadable = true; notify('AXIOM: stored key unreadable', msg); }
    }
    return { secrets, states, reasons };
  }

  async function setKey({ name, value }) {
    if (!value) store.setSecret(name, '');
    else {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage (safeStorage) is unavailable on this PC; the key was not saved');
      store.setSecret(name, value);          // throws if it cannot be written; nothing is half-saved
    }
    const info = store.secretInfo(name);
    const state = info.state;
    if (value && state !== 'set') throw new Error(`the ${name} key was written but cannot be read back (${state}${info.reason ? `: ${info.reason}` : ''})`);
    if (value) secretMap[name] = value; else delete secretMap[name];
    secretValues = Object.values(secretMap);
    log('info', `key ${name} ${value ? 'saved (encrypted)' : 'removed'}`);
    postEngine({ k: 'secret', name, value });
    return { ok: true, name, state };
  }

  // ------------------------------------------------------------ engine process
  function engineEntry() {
    if (process.env.AXON_ENGINE_ENTRY && !app.isPackaged) return path.resolve(process.env.AXON_ENGINE_ENTRY);
    return path.join(ROOT, 'engine', 'host.js');
  }
  function engineState() {
    if (engine.gaveUp) return 'stopped (too many crashes)';
    if (engine.ready) return 'running';
    if (engine.child) return 'starting';
    if (engine.restartTimer) return 'restarting';
    return 'not running';
  }
  function postEngine(msg, transfer) {
    if (!engine.child) return false;
    try { engine.child.postMessage(msg, transfer); return true; } catch (e) { log('error', `post to engine failed (${msg.k}): ${e.message}`); return false; }
  }

  function startEngine() {
    if (engine.child || quitting) return;
    const entry = engineEntry();
    if (!fs.existsSync(entry)) {
      engine.gaveUp = true;
      incident('error', `Engine entry not found: ${entry}. The desk cannot start.`);
      sendRenderer('boot', { step: 'engine-process', status: 'fail', detail: `engine entry missing: ${path.basename(entry)}`, t: Date.now() });
      shellDetail = `Engine entry not found (${path.basename(entry)}). The paper desk cannot start.`;
      pushShell();
      return;
    }
    engine.gen++;
    engine.ready = false;
    const gen = engine.gen;
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE; delete env.NODE_OPTIONS;
    let child;
    try {
      child = utilityProcess.fork(entry, [], { serviceName: 'AXIOM Engine', stdio: 'pipe', env });
    } catch (e) {
      incident('error', `engine process could not be started: ${e.message}`);
      scheduleRestart(null);
      return;
    }
    engine.child = child;
    log('info', `engine process starting (generation ${gen}, ${path.relative(ROOT, entry) || entry})`);
    sendRenderer('boot', { step: 'engine-process', status: 'pending', detail: 'starting engine process', t: Date.now() });
    pipeLines(child.stdout, 'info');
    pipeLines(child.stderr, 'warn');
    child.on('spawn', () => {
      log('info', `engine process spawned (pid ${child.pid})`);
      const { secrets, states, reasons } = readSecrets();
      postEngine({
        k: 'init', dataDir: DATA_DIR, secrets, secretStates: states, secretReasons: reasons,
        userName: safeUserName(), env: TEST ? { AXON_TEST: '1' } : {},
      });
    });
    child.on('message', (m) => { if (engine.child === child) onEngineMessage(m); });
    child.on('error', (type, location) => log('error', `engine process ${type} at ${location}`));
    child.on('exit', (code) => { if (engine.child === child) onEngineExit(code); });
    clearTimeout(engine.readyTimer);
    engine.readyTimer = setTimeout(() => {
      if (engine.child === child && !engine.ready) {
        incident('error', 'engine process did not report ready within 90 s; stopping it');
        try { child.kill(); } catch (e) { log('error', `engine kill failed: ${e.message}`); }
      }
    }, 90e3);
  }

  function pipeLines(stream, level) {
    if (!stream) return;
    let buf = '';
    stream.setEncoding('utf8');
    stream.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1); if (line) log(level, line, 'engine:stdio'); }
      if (buf.length > 16 * KB) { log(level, buf, 'engine:stdio'); buf = ''; }
    });
  }

  function safeUserName() { try { return os.userInfo().username || ''; } catch { return ''; } }

  function onEngineMessage(m) {
    if (!m || typeof m !== 'object') { log('warn', 'engine sent a non-object message'); return; }
    switch (m.k) {
      case 'ready': return onEngineReady();
      case 'result': {
        const p = engine.pending.get(m.id);
        if (!p) { log('warn', `engine result for unknown or timed-out request ${m.id}`); return; }
        engine.pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.ok) p.resolve(m.data);
        else p.reject(new Error(String(m.error || `${p.ch} failed in the engine`)));
        return;
      }
      case 'evt': return onEngineEvt(m.type, m.data);
      case 'notify': return notify(m.title, m.body);
      case 'savesecret': {
        // Only the Telegram login session, created by the engine after you sign in.
        if (m.name !== 'tgSession' || typeof m.value !== 'string' || m.value.length > 4096) { log('warn', 'engine sent an unexpected secret; ignored'); return; }
        return setKey({ name: 'tgSession', value: m.value }).catch((e) => incident('error', `Telegram session could not be saved: ${e.message}`));
      }
      case 'log': return log(['error', 'warn', 'info', 'debug'].includes(m.level) ? m.level : 'info', String(m.msg ?? ''), 'engine');
      case 'fatal': {
        incident('error', `engine reported a fatal error: ${m.error}`);
        // The engine exits after 'fatal'; if it does not, stop it so the restart policy applies.
        const child = engine.child;
        setTimeout(() => { if (engine.child === child && child) { log('error', 'engine still running 5 s after its fatal error; stopping it'); try { child.kill(); } catch { /* gone */ } } }, 5000);
        return;
      }
      case 'bye':
        log('info', 'engine confirmed shutdown (bye)');
        if (engine.byeResolve) engine.byeResolve('bye');
        return;
      default: log('warn', `engine sent unknown message kind ${String(m.k).slice(0, 40)}`);
    }
  }

  function onEngineReady() {
    clearTimeout(engine.readyTimer);
    engine.ready = true;
    engine.readyGen = engine.gen;
    log('info', `engine ready (generation ${engine.gen})`);
    sendRenderer('boot', { step: 'engine-process', status: 'ok', detail: `engine process running (pid ${engine.child && engine.child.pid})`, t: Date.now() });
    pushShell();
    sendIdle();
    // Requests the renderer made while the engine was starting.
    const q = engine.queue.splice(0);
    for (const r of q) dispatchInvoke(r);
    refreshTray();
    if (engine.gen > 1 && engine.hadRenderer && win && !win.isDestroyed() && !onErrorPage) {
      // A restarted engine holds none of the old subscriptions: reload the window so every panel
      // takes a fresh snapshot and subscribes again (no panel silently waits on a dead stream).
      log('info', 'reloading the window after the engine restart');
      win.webContents.reload();
    } else connectRenderer();
  }

  function onEngineEvt(type, data) {
    if (type === 'settings' && data && typeof data === 'object') applySystem(data);
    else if (type === 'risk' && data && typeof data === 'object') {
      risk.known = true;
      risk.paused = !!(data.paused ?? data.control?.pause?.on);
      risk.kill = String(data.kill?.state ?? data.control?.kill?.state ?? 'unknown');
      refreshTray();
    } else if (type === 'alert') {
      if (win && !win.isDestroyed() && !win.isFocused()) try { win.flashFrame(true); } catch { /* cosmetic */ }
    } else if (type === 'boot' && data && (TEST || !app.isPackaged)) {
      log('info', `boot ${data.step}: ${data.status}${data.detail ? ' · ' + data.detail : ''}`, 'engine');
    }
  }

  function onEngineExit(code) {
    const wasReady = engine.ready;
    clearTimeout(engine.readyTimer);
    engine.child = null;
    engine.ready = false;
    engine.lastExit = { code, t: Date.now() };
    if (engine.byeResolve) engine.byeResolve('exit');
    const why = `engine process exited (code ${code})`;
    for (const [id, p] of engine.pending) { clearTimeout(p.timer); p.reject(new Error(`${why} before answering ${p.ch}`)); engine.pending.delete(id); }
    for (const r of engine.queue.splice(0)) { clearTimeout(r.timer); r.reject(new Error(`${why}; ${r.ch} was not sent`)); }
    refreshTray();
    if (quitting || engine.stopping) { log('info', why); return; }
    incident('error', `${why}${wasReady ? '' : ' before it was ready'}`);
    scheduleRestart(code);
    pushShell();   // 'restarting' or, when the shell gave up, 'stopped'
  }

  function scheduleRestart(code) {
    if (quitting) return;
    if (!engine.restarts.hit()) {
      engine.gaveUp = true;
      const msg = `The engine stopped ${engine.restarts.max} times within 10 minutes (last exit code ${code}). It will not be restarted automatically; quit and restart AXIOM. The paper desk is NOT running.`;
      incident('error', msg);
      notify('AXIOM engine stopped', msg);
      sendRenderer('boot', { step: 'engine-process', status: 'fail', detail: msg, t: Date.now() });
      shellDetail = msg;
      pushShell();
      refreshTray();
      return;
    }
    const n = engine.restarts.count();
    const delay = restartDelayMs(n);
    incident('warn', `restarting the engine in ${Math.round(delay / 1000)} s (restart ${n} of ${engine.restarts.max} allowed per 10 min)`);
    notify('AXIOM engine restarting', `The engine process stopped (code ${code}). Restarting in ${Math.round(delay / 1000)} s (${n}/${engine.restarts.max} in 10 min).`);
    clearTimeout(engine.restartTimer);
    engine.restartTimer = setTimeout(() => { engine.restartTimer = null; startEngine(); }, delay);
    refreshTray();
  }

  // ------------------------------------------------------------ invoke bridge
  function engineInvoke(ch, arg, timeoutMs = invokeTimeoutMs(ch)) {
    return new Promise((resolve, reject) => {
      if (engine.gaveUp) { reject(new Error('the engine is stopped after repeated crashes; restart AXIOM')); return; }
      if (engine.pending.size + engine.queue.length >= 500) { reject(new Error('too many engine requests in flight')); return; }
      const r = { id: engine.nextId++, ch, arg, resolve, reject, timer: null };
      r.timer = setTimeout(() => {
        engine.pending.delete(r.id);
        const qi = engine.queue.indexOf(r);
        if (qi >= 0) engine.queue.splice(qi, 1);
        log('warn', `${ch} timed out after ${Math.round(timeoutMs / 1000)} s (engine ${engineState()})`);
        reject(new Error(`${ch} timed out after ${Math.round(timeoutMs / 1000)} s (engine ${engineState()})`));
      }, timeoutMs);
      if (engine.ready) dispatchInvoke(r);
      else engine.queue.push(r);
    });
  }
  function dispatchInvoke(r) {
    engine.pending.set(r.id, r);
    if (!postEngine({ k: 'invoke', id: r.id, ch: r.ch, arg: r.arg })) {
      engine.pending.delete(r.id);
      clearTimeout(r.timer);
      r.reject(new Error(`${r.ch} could not be sent to the engine`));
    }
  }

  function trustedSender(e) {
    if (!win || win.isDestroyed() || onErrorPage || e.sender !== win.webContents) return false;
    const f = e.senderFrame;
    if (!f || f.parent) return false;           // main frame only
    return isAppPageUrl(f.url, INDEX);
  }

  ipcMain.handle('axon', async (e, msg) => {
    if (!trustedSender(e)) {
      log('warn', `invoke refused: untrusted sender ${e.senderFrame ? String(e.senderFrame.url).slice(0, 120) : '(no frame)'}`);
      throw new Error('blocked: request did not come from the AXIOM window');
    }
    const v = validateInvoke(msg);
    if (!v.ok) { log('warn', `invoke refused: ${v.error}`); throw new Error(v.error); }
    const { ch, arg } = v;
    if (ch === 'keys:set') return setKey(arg);
    if (ch === 'win') return winAction(arg);
    if (ch === 'open:external') { await shell.openExternal(arg); return { ok: true }; }
    if (ch === 'engine:control') {
      const action = typeof arg === 'string' ? arg : arg.action;
      if (action === 'restart') return restartEngineByUser();
      if (CONFIRM_ACTIONS.includes(action) && !(await confirmDestructive(action))) return { ok: false, reason: `${action} cancelled: not confirmed in the AXIOM confirmation dialog` };
    }
    if (ch === 'swing:reset' && !(await confirmDestructive(`reset the ${arg.book.toUpperCase()} swing book`, { button: 'Reset this book', message: `Reset the ${arg.book.toUpperCase()} stock swing book?`, detail: 'Its paper positions, orders and trade history are deleted and it restarts from its configured capital. The other book is not touched. This cannot be undone.' }))) return { ok: false, reason: 'cancelled: not confirmed in the AXIOM confirmation dialog' };
    if (ch === 'snipe:arm') {
      // Arming is the consent for automatic live buys: confirmed natively with the exact limits, never by the renderer alone.
      let st = null;
      try { st = await engineInvoke('snipe:status'); } catch { /* shown as unknown */ }
      const size = st && st.cfg ? st.cfg.sizeSol : null, tp = st && st.cfg ? st.cfg.tpPct : null, sl = st && st.cfg ? st.cfg.slPct : null;
      const chans = st && st.cfg && Array.isArray(st.cfg.channels) ? st.cfg.channels.map((c) => c.title || c.id).join(', ').slice(0, 200) : 'unknown';
      if (!(await confirmLive(`ARM the callout sniper with real SOL: up to ${arg.maxTrades} buys, ${arg.budgetSol} SOL in total`,
        `Every new token address posted in: ${chans}\nwill be bought automatically with ${size == null ? '?' : size} SOL from your hot wallet, with no further click, after the safety checks pass. Sells run automatically (take profit ${tp == null ? '?' : tp}%, stop loss ${sl == null ? '?' : sl}%). Callout tokens are extremely risky: many go to zero within minutes, and the channel owner may be selling into your buy. The session ends after 12 hours, when the budget or trade count is used, on restart or with the kill switch.`)))
        return { ok: false, reason: 'cancelled: not confirmed in the AXIOM confirmation dialog' };
    }
    if (ch === 'copy:arm') {
      // Arming is the consent for automatic live copy buys: confirmed natively with the exact limits.
      let st = null;
      try { st = await engineInvoke('copy:status'); } catch { /* shown as unknown */ }
      const c = st && st.cfg ? st.cfg : {};
      const who = st && Array.isArray(st.watched) ? st.watched.map((w) => w.label).join(', ').slice(0, 300) : 'unknown';
      if (!(await confirmLive(`ARM the copy desk with real SOL: up to ${arg.maxTrades} buys, ${arg.budgetSol} SOL in total`,
        `Whenever one of these wallets buys a token: ${who || 'none yet'}\nthe desk buys it too with ${c.sizeSol == null ? '?' : c.sizeSol} SOL from your hot wallet, with no further click, after the safety checks pass. When the wallet sells, the desk sells the same share; take profit ${c.tpPct == null ? '?' : c.tpPct}%, stop loss ${c.slPct == null ? '?' : c.slPct}% stay on as a backstop.${c.autoCopy ? ' Wallets the scout promotes are added automatically while armed.' : ''} You always buy after the wallet, at a worse price, and a copied wallet may sell into its followers. The session ends after 12 hours, when the budget or trade count is used, on restart or with the kill switch.`)))
        return { ok: false, reason: 'cancelled: not confirmed in the AXIOM confirmation dialog' };
    }
    if (ch === 'meme:config' && (arg.env === 'live' || arg.liveAuthorized === true) && !(await confirmLive(arg.env === 'live' ? 'switch the memecoin desk to LIVE trading' : 'authorize live memecoin trading', arg.env === 'live' ? 'Entries still need your approval one by one; exits run automatically. Real SOL from your hot wallet is at risk.' : 'This alone sends no order. Live still needs the paper track record, a cap, a funded wallet and the swap self-test.'))) return { ok: false, reason: 'cancelled: not confirmed in the AXIOM confirmation dialog' };
    if (ch === 'newstrade:config' && arg.mode === 'live' && !(await confirmLive('switch the news trader to LIVE (Hyperliquid mainnet)', 'Each live trade still needs your approval in a dialog like this one. Live only unlocks once the paper record, cap, funded account, your authorization and the testnet validation all pass. Hyperliquid is on the FCA warning list: no FSCS or Ombudsman protection. Hyperliquid\'s own terms bar US persons and some other jurisdictions; you confirm you are allowed to use it where you live.'))) return { ok: false, reason: 'cancelled: not confirmed in the AXIOM confirmation dialog' };
    if (ch === 'overnight:config' && arg.mode === 'live' && !(await confirmLive('switch the overnight Nasdaq desk to LIVE (IBKR micro futures)', 'Nothing is sent by this switch. Each night\'s buy still needs your approval in a dialog like this one; the sell at the open is automatic. Live unlocks only when the paper record, your cap, a funded IBKR account, your authorization and the IBKR paper-account validation all pass (on an IBKR paper account the record and funds checks are waived: simulated money). Futures are leveraged: a 10% overnight gap on one MNQ contract loses about $5,000.'))) return { ok: false, reason: 'cancelled: not confirmed in the AXIOM confirmation dialog' };
    if (ch === 'overnight:approve' && arg.approve === true) {
      let pr = null;
      try { const st = await engineInvoke('overnight:status'); pr = st && st.live && st.live.proposal && st.live.proposal.id === arg.id ? st.live.proposal : null; } catch { /* refused below */ }
      if (!pr) return { ok: false, reason: 'proposal not found or expired' };
      if (!(await confirmLive(`${pr.paperAccount ? 'IBKR PAPER' : 'LIVE'}: BUY ${Number(pr.qty)} MNQ at tonight's close`, `Account ${String(pr.account).slice(0, 20)}${pr.paperAccount ? ' (paper, simulated money)' : ' (REAL MONEY)'}. About $${pr.notional} of Nasdaq-100 exposure (${pr.lev}x), contract ${String(pr.expiry).slice(0, 8)}. A 10% overnight gap would lose about $${pr.stress}. The buy goes in seconds before the close; the sell goes in automatically at the ${String(pr.nextDate).slice(0, 10)} open. Keep the IBKR gateway logged in until then.`))) return { ok: false, reason: 'cancelled: not confirmed in the AXIOM confirmation dialog' };
    }
    if (ch === 'newstrade:approve' && arg.approve === true) {
      let pr = null;
      try { const st = await engineInvoke('newstrade:status'); pr = st && st.live && Array.isArray(st.live.proposals) ? st.live.proposals.find((p) => p.id === arg.id) : null; } catch { /* refused below */ }
      if (!pr) return { ok: false, reason: 'proposal not found or expired' };
      if (!(await confirmLive(`LIVE ${String(pr.side).toUpperCase()} ${String(pr.coin).slice(0, 8)} ${pr.lev}x on Hyperliquid`, `Notional $${pr.notional}, margin $${pr.margin} (isolated), loss at the stop about $${pr.risk}. Stop ${pr.stop}, take-profit ${pr.tp}, both placed on the exchange with the entry. News: ${String(pr.title || '').slice(0, 160)}. The engine refuses to send if the price moved more than half the stop distance since the proposal.`))) return { ok: false, reason: 'cancelled: not confirmed in the AXIOM confirmation dialog' };
    }
    if (ch === 'meme:approve' && arg.approve === true) {
      let pr = null;
      try { const st = await engineInvoke('meme:status'); pr = st && Array.isArray(st.proposals) ? st.proposals.find((p) => p.id === arg.id) : null; } catch { /* refused below */ }
      if (!pr) return { ok: false, reason: 'proposal not found or expired' };
      if (!(await confirmLive(`BUY ${String(pr.symbol).slice(0, 24)} for ${pr.sizeSol} SOL (live)`, `Mint ${String(pr.mint).slice(0, 44)}. Real SOL from your hot wallet. The engine re-quotes and re-checks risk before sending; it aborts if the price moved more than 3% against you.`))) return { ok: false, reason: 'cancelled: not confirmed in the AXIOM confirmation dialog' };
    }
    const res = await engineInvoke(ch, arg);
    if (ch === 'settings:set' && res && typeof res === 'object') applySystem(res.settings && typeof res.settings === 'object' ? res.settings : res);
    if (ch === 'state:get' && res && typeof res === 'object' && res.settings) applySystem(res.settings);
    return res;
  });

  // The preload asks for an engine port once per document; the answer is a fresh channel.
  ipcMain.on('engine-port:request', (e) => {
    if (!trustedSender(e)) { log('warn', 'engine-port request refused: untrusted sender'); return; }
    renderer.doc++;
    renderer.alive = true;
    engine.hadRenderer = true;
    connectRenderer();
    for (const it of incidents) if (Date.now() - it.t < 10 * 60e3) sendRenderer('log', it);
    if (engine.gaveUp) sendRenderer('boot', { step: 'engine-process', status: 'fail', detail: 'the engine is stopped after repeated crashes; restart AXIOM', t: Date.now() });
    pushShell();   // every new document learns the engine process state, stopped included
  });

  function connectRenderer() {
    if (!engine.ready || !engine.child || !win || win.isDestroyed() || onErrorPage || renderer.doc === 0) return;
    if (renderer.connected.gen === engine.readyGen && renderer.connected.doc === renderer.doc) return;
    const { port1, port2 } = new MessageChannelMain();
    if (!postEngine({ k: 'port' }, [port1])) return;
    try { win.webContents.postMessage('engine-port', null, [port2]); } catch (e) { log('error', `engine port could not be handed to the window: ${e.message}`); return; }
    renderer.connected = { gen: engine.readyGen, doc: renderer.doc };
    log('info', `engine port connected (engine generation ${engine.readyGen}, document ${renderer.doc})`);
  }

  // Live memecoin actions need a native confirmation that the renderer cannot click through.
  async function confirmLive(what, detail) {
    if (TEST) { log('warn', `live action refused: no confirmation dialog in a test run (${what})`); return false; }
    const opts = { type: 'warning', buttons: ['Cancel', 'Confirm'], defaultId: 0, cancelId: 0, noLink: true, title: 'AXIOM: live trading', message: `Confirm: ${what}?`, detail };
    const { response } = win && !win.isDestroyed() && win.isVisible() ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    log('info', `live action ${response === 1 ? 'confirmed' : 'cancelled'}: ${what}`);
    return response === 1;
  }

  // Destructive engine actions need a native confirmation that the renderer cannot click through.
  async function confirmDestructive(action, custom = null) {
    if (TEST) { log('warn', `${action} refused: no confirmation dialog in a test run`); return false; }
    const opts = custom ? { type: 'warning', buttons: ['Cancel', custom.button], defaultId: 0, cancelId: 0, noLink: true, title: `AXIOM: ${action}`, message: custom.message, detail: custom.detail } : {
      type: 'warning', buttons: ['Cancel', 'Reset paper accounts'], defaultId: 0, cancelId: 0, noLink: true,
      title: 'AXIOM: reset paper accounts', message: 'Reset every paper account?',
      detail: 'All paper positions are closed at current prices and every paper book restarts from the starting equity. The journal keeps the history. This cannot be undone.',
    };
    const { response } = win && !win.isDestroyed() && win.isVisible() ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    log('info', `${action} ${response === 1 ? 'confirmed' : 'cancelled'} in the confirmation dialog`);
    return response === 1;
  }

  function winAction(action) {
    if (!win || win.isDestroyed()) return { ok: false, reason: 'no window' };
    if (action === 'min') win.minimize();
    else if (action === 'max') { if (win.isMaximized()) win.unmaximize(); else win.maximize(); }
    else if (action === 'close') win.close();
    return { ok: true };
  }

  // ------------------------------------------------------------ system settings (main-side)
  function applySystem(s) {
    if (!s || typeof s !== 'object') return;
    sys.known = true;
    if (typeof s.keepAwake === 'boolean') sys.keepAwake = s.keepAwake;
    if (typeof s.background === 'boolean') sys.background = s.background;
    if (typeof s.autoStart === 'boolean') sys.autoStart = s.autoStart;
    try {
      if (sys.keepAwake && awakeId === null) { awakeId = powerSaveBlocker.start('prevent-app-suspension'); log('info', 'keep-awake on (prevent-app-suspension)'); }
      else if (!sys.keepAwake && awakeId !== null) { powerSaveBlocker.stop(awakeId); awakeId = null; log('info', 'keep-awake off'); }
    } catch (e) { log('error', `powerSaveBlocker: ${e.message}`); }
    if (app.isPackaged && !TEST) {
      try {
        const cur = app.getLoginItemSettings().openAtLogin;
        if (cur !== sys.autoStart) { app.setLoginItemSettings({ openAtLogin: sys.autoStart }); log('info', `start with Windows ${sys.autoStart ? 'on' : 'off'}`); }
      } catch (e) { log('error', `login item: ${e.message}`); }
    }
  }

  function sendIdle() {
    let ms = null, onBattery = false;
    try { ms = powerMonitor.getSystemIdleTime() * 1000; onBattery = !!powerMonitor.onBatteryPower; } catch (e) { log('warn', `idle time unavailable: ${e.message}`); return; }
    if (engine.ready) postEngine({ k: 'idle', ms, onBattery });
  }

  // ------------------------------------------------------------ window
  function showWindow() {
    if (!win || win.isDestroyed()) { createWindow(); return; }
    if (win.isMinimized()) win.restore();
    if (TEST) win.showInactive(); else { win.show(); win.focus(); }
  }

  function loadApp() {
    onErrorPage = false;
    const query = {};
    if (process.env.AXON_SKIP_WELCOME) query.skip = '1';
    if (process.env.AXON_VIEW && /^[a-z]{1,20}$/.test(process.env.AXON_VIEW)) query.view = process.env.AXON_VIEW;
    win.loadFile(INDEX, { query }).catch((e) => log('error', `window load failed: ${e.message}`));
  }

  function createWindow() {
    // UI-4: never larger than the screen's work area, and never a minimum the screen cannot hold.
    let area = null;
    try { area = screen.getPrimaryDisplay().workAreaSize; } catch (e) { log('warn', `work area not readable (${e.message}); using the default window size`); }
    const wb = windowBounds(area);
    win = new BrowserWindow({
      width: wb.width, height: wb.height, minWidth: wb.minWidth, minHeight: wb.minHeight,
      ...(TEST ? { x: -4000, y: 40 } : {}),
      frame: false, backgroundColor: '#02030a', show: false, title: 'AXIOM Terminal',
      webPreferences: {
        preload: path.join(ROOT, 'preload.js'),
        contextIsolation: true, sandbox: true, nodeIntegration: false, nodeIntegrationInWorker: false,
        webSecurity: true, allowRunningInsecureContent: false, webviewTag: false,
        navigateOnDragDrop: false, spellcheck: false, backgroundThrottling: false,
      },
    });
    const wc = win.webContents;
    // A main-frame navigation (reload, crash recovery) ends the current document: stop sending to
    // it until the new document's preload asks for its engine port.
    wc.on('did-start-navigation', (d, _url, isInPlace, isMainFrame) => {
      const main = d && typeof d.isMainFrame === 'boolean' ? d.isMainFrame : isMainFrame;
      const same = d && typeof d.isSameDocument === 'boolean' ? d.isSameDocument : isInPlace;
      if (main && !same) renderer.alive = false;
    });
    if (TEST) win.setPosition(-4000, 40);
    win.once('ready-to-show', () => (TEST ? win.showInactive() : win.show()));

    // No navigation, no new windows, no webviews: links open in the OS browser (https only).
    wc.setWindowOpenHandler(({ url }) => {
      const u = safeExternalUrl(url);
      if (u) shell.openExternal(u).catch((e) => log('warn', `openExternal failed: ${e.message}`));
      else log('warn', `blocked window.open to ${String(url).slice(0, 120)}`);
      return { action: 'deny' };
    });
    wc.on('will-navigate', (e, url) => { e.preventDefault(); log('warn', `blocked navigation to ${String(url).slice(0, 120)}`); });
    wc.on('will-redirect', (e, url) => { e.preventDefault(); log('warn', `blocked redirect to ${String(url).slice(0, 120)}`); });
    wc.on('will-attach-webview', (e) => { e.preventDefault(); log('warn', 'blocked a webview'); });
    wc.on('did-fail-load', (_e, code, desc, url, isMain) => { if (isMain) log('error', `window failed to load ${url}: ${desc} (${code})`); });
    wc.on('preload-error', (_e, p, err) => log('error', `preload error in ${p}: ${err && err.message}`));
    wc.on('unresponsive', () => log('warn', 'window became unresponsive'));
    wc.on('responsive', () => log('info', 'window responsive again'));
    wc.on('console-message', (e, ...legacy) => {
      // Electron 45: a single details object; older builds passed (level, message, line, source).
      const d = e && typeof e.level !== 'undefined' ? e : { level: legacy[0], message: legacy[1], lineNumber: legacy[2], sourceId: legacy[3] };
      const lvl = typeof d.level === 'number' ? ['debug', 'info', 'warning', 'error'][d.level] : d.level;
      if (lvl === 'error' || lvl === 'warning') log(lvl === 'error' ? 'error' : 'warn', `${d.message} (${String(d.sourceId || '').split('/').slice(-2).join('/')}:${d.lineNumber})`, 'renderer');
    });
    wc.on('render-process-gone', (_e, d) => {
      if (quitting) return;
      renderer.lastReason = `${d.reason}${d.exitCode != null ? ` (exit ${d.exitCode})` : ''}`;
      renderer.connected = { gen: -1, doc: -1 };
      renderer.alive = false;
      if (renderer.crashes.hit()) {
        incident('error', `window renderer stopped: ${renderer.lastReason}; reloading (${renderer.crashes.count()}/${renderer.crashes.max} in 5 min)`);
        setTimeout(() => { if (win && !win.isDestroyed() && !quitting) loadApp(); }, 1000);
      } else {
        incident('error', `window renderer stopped ${renderer.crashes.count()} times in 5 min (last: ${renderer.lastReason}); showing the error page`);
        onErrorPage = true;
        notify('AXIOM display stopped', 'The window kept crashing and is no longer reloaded automatically. Use "Reload window" in the tray menu. The engine keeps running.');
        const html = errorPageHtml({ crashes: renderer.crashes.count(), windowMin: 5, reason: renderer.lastReason, engineState: engineState() });
        win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)).catch((err) => log('error', `error page failed: ${err.message}`));
      }
    });

    // Closing the window: with background on, the desk keeps running in the tray; otherwise the
    // app quits and the engine shuts down in order (REL-7).
    win.on('close', (e) => {
      if (quitting) return;
      if (TEST || !sys.background || !tray) { quitting = true; app.quit(); return; }
      e.preventDefault();
      win.hide();
      if (!toldTray) { toldTray = true; notify('AXIOM is still running', 'The paper desk keeps running in the system tray. Right-click the tray icon to quit.'); }
    });
    win.on('session-end', () => { log('info', 'Windows session ending'); quitting = true; app.quit(); });
    win.on('closed', () => { win = null; });

    loadApp();
    if (process.env.AXON_SHOT) scheduleShot();
  }

  function scheduleShot() {
    const delay = Math.max(1000, Number(process.env.AXON_SHOT_DELAY) || 9000);
    setTimeout(async () => {
      try {
        const img = await win.webContents.capturePage();
        fs.writeFileSync(process.env.AXON_SHOT, img.toPNG());
        log('info', `screenshot written: ${process.env.AXON_SHOT}`);
      } catch (e) { log('error', `screenshot failed: ${e.message}`); }
      quitting = true;
      app.quit();
    }, delay);
    // Hard cap so a test run can never linger: orderly quit first, then exit.
    setTimeout(() => { log('error', 'test run exceeded its time cap; forcing exit'); if (engine.child) try { engine.child.kill(); } catch { /* gone */ } app.exit(3); }, delay + 60e3).unref();
  }

  // ------------------------------------------------------------ tray
  function trayIcon() {
    const n = 32, buf = Buffer.alloc(n * n * 4);
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      const d = Math.hypot(x - 15.5, y - 15.5), i = (y * n + x) * 4;
      if (d < 6.5) { buf[i] = 35; buf[i + 1] = 166; buf[i + 2] = 245; buf[i + 3] = 255; }            // BGRA amber core
      else if (d > 10.5 && d < 13.5) { buf[i] = buf[i + 1] = buf[i + 2] = 255; buf[i + 3] = 255; }   // white ring
    }
    return nativeImage.createFromBitmap(buf, { width: n, height: n });
  }

  function buildTray() {
    if (TEST || tray) return;
    try {
      tray = new Tray(trayIcon());
      tray.on('click', showWindow);
      refreshTray();
    } catch (e) { log('error', `tray could not be created: ${e.message}`); tray = null; }
  }

  function deskLine() {
    if (!engine.ready) return `Engine: ${engineState()}`;
    if (!risk.known) return 'Desk: state not reported yet';
    if (risk.kill !== 'armed' && risk.kill !== 'unknown') return `Kill switch: ${risk.kill.toUpperCase()}`;
    return risk.paused ? 'Desk: PAUSED (paper)' : 'Desk: running (paper)';
  }

  function refreshTray() {
    if (!tray) return;
    const line = deskLine();
    tray.setToolTip(`AXIOM Terminal · ${line}`);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open AXIOM Terminal', click: showWindow },
      { label: 'Reload window', click: () => { renderer.crashes = new RateWindow(3, 5 * 60e3); if (!win || win.isDestroyed()) createWindow(); else { loadApp(); showWindow(); } } },
      { type: 'separator' },
      { label: line, enabled: false },
      { label: risk.paused ? 'Resume desk' : 'Pause desk', enabled: engine.ready && risk.known, click: () => trayControl(risk.paused ? 'resume' : 'pause') },
      { label: 'Kill switch…', enabled: engine.ready, click: trayKill },
      { type: 'separator' },
      { label: 'Quit AXIOM (stops the paper desk)', click: () => { quitting = true; app.quit(); } },
    ]));
  }

  async function trayControl(action) {
    try {
      const r = await engineInvoke('engine:control', action);
      if (r === false || (r && r.ok === false)) notify(`AXIOM: ${action} refused`, (r && r.reason) || 'the engine refused and gave no reason');
      else log('info', `desk ${action} from the tray`);
    } catch (e) { notify(`AXIOM: ${action} failed`, e.message); }
  }

  async function trayKill() {
    const opts = {
      type: 'warning', buttons: ['Cancel', 'Trip kill switch'], defaultId: 0, cancelId: 0, noLink: true,
      title: 'AXIOM kill switch', message: 'Trip the kill switch?',
      detail: 'Every working paper order in every book is cancelled and new entries are blocked until you acknowledge and re-arm the switch in AXIOM.',
    };
    const { response } = win && !win.isDestroyed() && win.isVisible() ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
    if (response !== 1) return;
    try {
      const r = await engineInvoke('risk:kill', { reason: 'manual: tray' });
      if (r === false || (r && r.ok === false)) notify('AXIOM kill switch: refused', (r && r.reason) || 'the engine refused and gave no reason');
      else notify('AXIOM kill switch tripped', `${r && Number.isFinite(r.cancelled) ? r.cancelled : 'Working'} orders cancelled. State: ${(r && r.state) || 'tripped'}.`);
    } catch (e) { notify('AXIOM kill switch: FAILED', e.message); }
  }

  // ------------------------------------------------------------ session hardening
  function hardenSession() {
    const ses = session.defaultSession;
    ses.setPermissionRequestHandler((_wc, permission, cb) => { cb(permission === 'clipboard-sanitized-write'); });
    ses.setPermissionCheckHandler((_wc, permission) => permission === 'clipboard-sanitized-write');
    ses.on('will-download', (e, item) => { e.preventDefault(); log('warn', `blocked download of ${String(item.getURL()).slice(0, 120)}`); });
  }

  // ------------------------------------------------------------ lifecycle
  app.on('second-instance', () => showWindow());

  app.on('web-contents-created', (_e, contents) => {
    contents.on('will-attach-webview', (e) => e.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });

  app.whenReady().then(async () => {
    if (!(await lockDataFolder())) {
      const msg = `Another AXIOM process is already using the data folder ${DATA_DIR}.`;
      log('error', msg);
      if (!TEST) dialog.showErrorBox('AXIOM Terminal', msg);
      app.exit(0);
      return;
    }
    log('info', `AXIOM shell starting (Electron ${process.versions.electron}, Node ${process.versions.node}, ${app.isPackaged ? 'packaged' : 'dev'}${TEST ? ', test run' : ''}); data folder ${DATA_DIR}`);
    const { Store } = require('./engine/store');
    store = new Store(DATA_DIR, safeStorage, { log: (level, msg) => log(level, `store: ${msg}`) });
    store.onError = (name, e) => log('error', `store ${name}: ${e && e.message || e}`);
    hardenSession();
    buildTray();
    createWindow();
    startEngine();
    setInterval(sendIdle, 30e3).unref();
    powerMonitor.on('on-battery', sendIdle);
    powerMonitor.on('on-ac', sendIdle);
  }).catch((e) => { log('error', `startup failed: ${e && e.stack || e}`); dialog.showErrorBox('AXIOM Terminal', `Startup failed: ${e && e.message || e}`); app.exit(1); });

  // Orderly shutdown: the engine flushes every store and replies 'bye' (max 5 s).
  function stopEngine() {
    return new Promise((resolve) => {
      clearTimeout(engine.restartTimer);
      const child = engine.child;
      if (!child) { resolve('not running'); return; }
      engine.stopping = true;
      let done = false;
      const finish = (how) => { if (done) return; done = true; clearTimeout(t); engine.byeResolve = null; resolve(how); };
      const t = setTimeout(() => {
        log('error', 'engine did not confirm shutdown within 5 s; stopping the process');
        try { child.kill(); } catch (e) { log('error', `engine kill failed: ${e.message}`); }
        finish('timeout');
      }, 5000);
      let gotBye = false;
      engine.byeResolve = (how) => {
        if (how === 'exit') { finish(gotBye ? 'bye, then exited' : 'exited without bye'); return; }
        // 'bye': give the process a moment to exit by itself, then make sure it is gone.
        gotBye = true;
        setTimeout(() => { if (engine.child === child) { log('warn', 'engine sent bye but did not exit within 1 s; stopping it'); try { child.kill(); } catch { /* exited */ } } finish('bye'); }, 1000);
      };
      if (!postEngine({ k: 'quit' })) finish('post failed');
    });
  }

  app.on('before-quit', (e) => {
    quitting = true;
    if (shutdownDone) return;
    e.preventDefault();
    if (shuttingDown) return;
    shuttingDown = true;
    log('info', 'quitting: stopping the engine');
    stopEngine().then((how) => {
      log('info', `engine stop: ${how}`);
      for (const r of engine.queue.splice(0)) { clearTimeout(r.timer); r.reject(new Error('AXIOM is quitting')); }
      shutdownDone = true;
      app.quit();
    });
  });

  app.on('will-quit', () => {
    if (awakeId !== null) try { powerSaveBlocker.stop(awakeId); } catch { /* exiting */ }
    if (tray) try { tray.destroy(); } catch { /* exiting */ }
  });

  app.on('window-all-closed', () => {
    // With the tray the desk keeps running; the window close handler decides when to quit.
    if (quitting || TEST || !tray) app.quit();
  });
}

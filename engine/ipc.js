'use strict';
// Invoke channel handlers (renderer -> main -> engine). Every argument is validated for type,
// range and length here, in the engine, whatever main already checked. Unknown channels are an
// error (Engine.invoke). Refusals from the risk/execution layer are returned as values
// ({ ok: false, reason }) so the UI can show the reason; malformed input throws.
//
// Channels: the contract's list, the F1/F2 additions from BUILD-NOTES, and a few engine extras
// (risk:ack, exec:cancel, env:set, journal:query, journal:chain, research:rerun, market:watch,
// market:focus). keys:set, win and open:external are handled by main and refused here.
const perf = require('./perf');
const clock = require('./net/clock');
const { LIVE_BLOCKERS } = require('./orders');

const DAY = 86400e3;
const TFS = new Set(['1s', '5s', '15s', '30s', '1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '8h', '12h', '1d', '3d', '1w', '1M']);
const KEY_RE = /^(hl|cb|kr|bus|us):[A-Za-z0-9./_-]{1,40}$/;
const COIN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,23}$/;
const ID_RE = /^[\w.:-]{1,80}$/;
const UI_KEY_RE = /^[\x21-\x7e]{1,200}$/;           // printable ASCII, no spaces (same rule as main)
// SEC-1: names that collide with Object.prototype machinery are not UI keys (same rule as main).
// '__proto__' used to be accepted and answered true while nothing was stored.
const UI_KEY_RESERVED = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ARG = 64 * 1024;
const UI_MAX = 512 * 1024;
const UI_TOTAL_MAX = 16 * 1024 * 1024;
// agent:control runNow answers within this time: with the run's result if it has ended, else "started".
const RUN_NOW_WAIT_MS = 2500;

// REL-2: a control-plane change that did not reach disk is never returned as a plain success.
// The reply keeps ok (the change is in force for this session) and adds persisted: false plus a
// warning the window shows; the reason comes from the store's own error, not from a guess.
// "EPERM: operation not permitted, rename 'C:...control.json.tmp' -> ..." -> "EPERM: operation not permitted":
// the cause without the paths, so the whole warning fits a toast.
const shortErr = (e) => String(e || '').replace(/,\s+\w+\s+'[\s\S]*$/, '').slice(0, 80);
function withSaveWarning(E, r, what) {
  if (!r || typeof r !== 'object' || r.persisted !== false) return r;
  let why = '';
  try { const u = E.store && E.store.health().unsaved.find((x) => x.name === 'control'); if (u) why = ` (${shortErr(u.error)})`; } catch { /* the warning below still stands */ }
  return { ...r, warning: `${what} is in force for this session, but it could not be saved to disk${why}. If the app closes before the disk problem is fixed, this change is lost.` };
}

class ArgError extends Error {}
const bad = (ch, what) => { throw new ArgError(`${ch}: ${what}`); };
// SEC-1: a book id is known only when it is an OWN property of the books map. E.books['__proto__'],
// ['constructor'] and ['toString'] are inherited and truthy; they are not books.
const hasBook = (E, id) => typeof id === 'string' && !!E.books && Object.prototype.hasOwnProperty.call(E.books, id) && !!E.books[id];
const uiKey = (ch, v) => { const k = str(ch, v, 'key', { max: 200, re: UI_KEY_RE }); if (UI_KEY_RESERVED.has(k)) bad(ch, `key '${k}' is a reserved name and cannot be used as a UI key`); return k; };
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
function obj(ch, a, { optional = false } = {}) {
  if (a == null && optional) return {};
  if (!isObj(a)) bad(ch, 'argument must be an object');
  return a;
}
function str(ch, v, name, { max = 200, re = null, optional = false } = {}) {
  if (v == null || v === '') { if (optional) return null; bad(ch, `${name} is required`); }
  if (typeof v !== 'string') bad(ch, `${name} must be text`);
  if (v.length > max) bad(ch, `${name} is longer than ${max} characters`);
  if (re && !re.test(v)) bad(ch, `${name} has an invalid format`);
  return v;
}
function num(ch, v, name, { min = -Infinity, max = Infinity, int = false, optional = false, def = null } = {}) {
  if (v == null || v === '') { if (optional) return def; bad(ch, `${name} is required`); }
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  if (!Number.isFinite(n)) bad(ch, `${name} must be a number`);
  if (int && !Number.isInteger(n)) bad(ch, `${name} must be a whole number`);
  if (n < min || n > max) bad(ch, `${name} must be between ${min} and ${max}`);
  return n;
}
function bool(ch, v, name, { optional = false } = {}) {
  if (v == null) { if (optional) return null; bad(ch, `${name} is required`); }
  if (typeof v !== 'boolean') bad(ch, `${name} must be true or false`);
  return v;
}
function strList(ch, v, name, { maxItems = 50, max = 20, re = COIN_RE } = {}) {
  if (!Array.isArray(v)) bad(ch, `${name} must be a list`);
  if (v.length > maxItems) bad(ch, `${name} has more than ${maxItems} entries`);
  return [...new Set(v.map((x, i) => str(ch, x, `${name}[${i}]`, { max, re })))];
}
function sizeOk(ch, a, limit = MAX_ARG) {
  let n = 0;
  try { n = JSON.stringify(a === undefined ? null : a).length; } catch { bad(ch, 'argument is not serialisable'); }
  if (n > limit) bad(ch, `argument is larger than ${Math.round(limit / 1024)} KB`);
}

function createHandlers(engine) {
  const E = engine;
  let ui = null, uiFailed = null;
  const uiSetSince = new Set();
  const uiLoad = () => {
    if (ui) return ui;
    const info = E.store.loadInfo('ui', {});
    ui = info.data && typeof info.data === 'object' && !Array.isArray(info.data) ? info.data : {};
    if (info.state === 'corrupt') uiFailed = `ui.json could not be read (${info.error})${info.quarantined ? '; the file was moved aside' : ''}`;
    else if (info.state === 'restored') E.log('warn', `ui.json restored from a backup (${info.error})`);
    return ui;
  };

  const H = {
    // ------------------------------------------------------------ state
    'state:get': () => E.snapshot(),
    'env:status': () => E.envStatus(),
    'env:set': (a) => {
      const env = str('env:set', isObj(a) ? a.env : a, 'env', { max: 10, re: /^(paper|live)$/ });
      if (env === 'paper') return { ok: true, env: 'paper' };
      const blockers = E.exec ? E.exec.liveStatus().blockers : LIVE_BLOCKERS.slice();
      const r = E.control.setEnv('live', 'user', blockers);
      E.log('warn', `live trading requested and refused: ${blockers.join('; ')}`);
      return { ok: false, env: 'paper', reason: `live trading is locked: ${blockers.join('; ')}`, blockers: r.blockers };
    },

    // ------------------------------------------------------------ charts and market data
    'chart:history': async (a) => {
      const ch = 'chart:history';
      obj(ch, a);
      const key = str(ch, a.key, 'key', { max: 44, re: KEY_RE });
      const tf = str(ch, a.tf, 'tf', { max: 4 });
      if (!TFS.has(tf)) bad(ch, `unknown timeframe ${tf}`);
      const before = num(ch, a.before, 'before', { min: 0, max: 4102444800000, optional: true });
      const limit = num(ch, a.limit, 'limit', { min: 1, max: 5000, int: true, optional: true, def: 500 });
      // A person is waiting on a chart: it may use the request budget reserved for interactive loads.
      // Background loads (sparklines, scanners) say bulk: true and queue with everything else.
      const bulk = a.bulk == null || a.bulk === false ? false : a.bulk === true ? true : bad(ch, 'bulk must be true or false');
      return E.hub.history(key, tf, { before: before == null ? undefined : before, limit, ...(bulk ? {} : { priority: 'high' }) });
    },
    'chart:sub': (a) => {
      const ch = 'chart:sub';
      obj(ch, a);
      const key = str(ch, a.key, 'key', { max: 44, re: KEY_RE });
      const tf = str(ch, a.tf, 'tf', { max: 4 });
      if (!TFS.has(tf)) bad(ch, `unknown timeframe ${tf}`);
      try { return E.subBars(key, tf, true); } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 200) }; }
    },
    'chart:unsub': (a) => {
      const ch = 'chart:unsub';
      obj(ch, a);
      const key = str(ch, a.key, 'key', { max: 44, re: KEY_RE });
      const tf = str(ch, a.tf, 'tf', { max: 4 });
      return E.subBars(key, tf, false);
    },
    'trades:sub': (a) => {
      const key = str('trades:sub', obj('trades:sub', a).key, 'key', { max: 44, re: KEY_RE });
      try { return E.subTrades(key, true); } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 200) }; }
    },
    'trades:unsub': (a) => E.subTrades(str('trades:unsub', obj('trades:unsub', a).key, 'key', { max: 44, re: KEY_RE }), false),
    'book:watch': (a) => {
      const ch = 'book:watch';
      const k = isObj(a) ? a.key : a;
      if (k == null) return E.watchBook(null);
      const key = str(ch, k, 'key', { max: 44, re: KEY_RE });
      try { return E.watchBook(key); } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 200) }; }
    },
    // LIQ heatmap and FLOW footprint for one watched market (engine/market/liqwatch.js).
    'stocks:status': () => E.stocks.status(),
    'stocks:search': (a) => E.stocks.search(a.q),
    'stocks:providers': () => E.stocks.providers(),
    'company:profile': (a) => E.stocks.company('profile', a.sym),
    'company:filings': (a) => E.stocks.company('filings', a.sym, { forms: a.forms || null }),
    'company:financials': (a) => E.stocks.company('financials', a.sym),
    'stocks:order': (a) => E.stocks.order(a),
    'stocks:cancel': (a) => E.stocks.cancel(a.id),
    'stocks:close': (a) => E.stocks.close(a.sym),
    'stocks:watchlist': (a) => { try { return { ok: true, list: E.stocks.setWatchlist(a.list) }; } catch (e) { return { ok: false, reason: e.message }; } },
    'databento:status': () => E.databento.status(),
    'databento:estimate': async () => { try { return { ok: true, quote: await E.databento.estimate() }; } catch (e) { return { ok: false, reason: e.message }; } },
    'databento:download': (a) => { try { return { ok: true, status: E.databento.download({ approvedUsd: a && a.approvedUsd }) }; } catch (e) { return { ok: false, reason: e.message }; } },
    'databento:cancel': () => E.databento.cancel(),
    // MEMECOIN desk (engine/solana/desk.js). main.js validated the shapes and asked for native
    // confirmation on live actions; the desk re-checks everything (person-only, clamps, live gate).
    'newstrade:status': () => E.newstrade.status(),
    'newstrade:approve': (a) => { obj('newstrade:approve', a); const id = str('newstrade:approve', a.id, 'id', { max: 64, re: /^[0-9a-f-]{36}$/ }); if (typeof a.approve !== 'boolean') bad('newstrade:approve', 'approve must be a boolean'); return E.newstrade.decideLive(id, a.approve, 'user'); },
    'hl:validate': async () => { const r = await E.hlLive.validate(); if (r.ok) E.store.save('hl-validation', { ok: true, at: r.at, agent: r.agent, account: r.account, steps: r.steps }); E._live = null; return r; },
    'hl:status': () => { const v = E.store.load('hl-validation', null); return { account: E.settings.hlAddress || null, mainnetKey: !!E.secretsMap.hlAgentKey, testnetKey: !!E.secretsMap.hlAgentKeyTestnet, agentMainnet: E.hlLive.agentAddress('mainnet'), agentTestnet: E.hlLive.agentAddress('testnet'), validation: v, readiness: E.liveReadiness() }; },
    'newstrade:config': (a) => { obj('newstrade:config', a); return E.newstrade.configure(a, 'user'); },
    // NT: overnight Nasdaq desk (engine/overnight/trader.js). main.js asked for native confirmation on live actions.
    'trend:status': () => E.trend.status(),
    'trend:config': (a) => {
      obj('trend:config', a);
      for (const [k, v] of Object.entries(a)) {
        if (k !== 'majors' && k !== 'memes') bad('trend:config', `unknown sleeve ${k.slice(0, 20)}`);
        obj('trend:config', v);
        for (const f of Object.keys(v)) if (!['enabled', 'longShort', 'volTarget', 'maxGross', 'minTradeFrac'].includes(f)) bad('trend:config', `unknown setting ${f.slice(0, 30)}`);
      }
      return E.trend.configure(a, 'user');
    },
    'overnight:status': () => E.overnight.status(),
    'overnight:config': (a) => {
      obj('overnight:config', a);
      for (const k of Object.keys(a)) if (!['enabled', 'paused', 'mode', 'strategy'].includes(k)) bad('overnight:config', `unknown key ${k.slice(0, 30)}`);
      if (a.strategy != null) { obj('overnight:config', a.strategy); for (const k of Object.keys(a.strategy)) if (!['lev', 'venue', 'rateApr', 'capUsd', 'approvalLeadMin', 'entryLeadSec', 'exitDelaySec', 'ibkrPort'].includes(k)) bad('overnight:config', `unknown setting ${k.slice(0, 30)}`); }
      if (a.mode != null && a.mode !== 'paper' && a.mode !== 'live') bad('overnight:config', 'mode must be paper or live');
      return E.overnight.configure(a, 'user');
    },
    'overnight:approve': (a) => { obj('overnight:approve', a); const id = str('overnight:approve', a.id, 'id', { max: 64, re: /^[0-9a-f-]{36}$/ }); if (typeof a.approve !== 'boolean') bad('overnight:approve', 'approve must be a boolean'); return E.overnight.decideLive(id, a.approve, 'user'); },
    'ibkr:status': () => E.overnight.ibkrStatus(),
    'ibkr:validate': () => E.overnight.validate(),
    'swing:status': () => E.swing.status(),
    'swing:config': (a) => { obj('swing:config', a); return E.swing.configure(a, 'user'); },
    'swing:scan': async (a) => { const o = obj('swing:scan', a, { optional: true }); try { const r = await E.swing.scan({ placeOrders: true, force: o.force === true }); return { ok: r.ok, reason: r.reason, placed: r.summary ? r.summary.placed : undefined }; } catch (e) { return { ok: false, reason: e.message }; } },
    'swing:approve': (a) => { obj('swing:approve', a); const id = str('swing:approve', a.id, 'id', { max: 64, re: /^[0-9a-f-]{36}$/ }); if (typeof a.approve !== 'boolean') bad('swing:approve', 'approve must be a boolean'); return E.swing.approve(id, a.approve, 'user'); },
    'swing:flatten': (a) => { obj('swing:flatten', a); return E.swing.flatten(str('swing:flatten', a.book, 'book', { max: 5, re: /^(core|small)$/ }), 'user'); },
    'swing:reset': (a) => { obj('swing:reset', a); return E.swing.reset(str('swing:reset', a.book, 'book', { max: 5, re: /^(core|small)$/ }), 'user'); },
    'swing:t212': () => E.swing.refreshT212(),
    'snipe:status': () => ({ ...E.sniper.status(), tg: E.tg.status() }),
    'snipe:config': (a) => { obj('snipe:config', a); return E.sniper.configure(a, 'user'); },
    'snipe:arm': (a) => { obj('snipe:arm', a); return E.sniper.arm({ budgetSol: a.budgetSol, maxTrades: a.maxTrades }, 'user'); },
    'snipe:disarm': () => E.sniper.disarm('by you'),
    'snipe:sell': (a) => { obj('snipe:sell', a); return E.sniper.sellNow(str('snipe:sell', a.id, 'id', { max: 64, re: /^[0-9a-f-]{36}$/ }), 'user'); },
    'snipe:flatten': (a) => { obj('snipe:flatten', a); return E.sniper.flatten(str('snipe:flatten', a.env, 'env', { max: 5, re: /^(paper|live)$/ }), 'user'); },
    'copy:status': () => E.copy.status(),
    'copy:config': (a) => { obj('copy:config', a); return E.copy.configure(a, 'user'); },
    'copy:wallet': (a) => { obj('copy:wallet', a); return E.copy.setWallet({ action: str('copy:wallet', a.action, 'action', { max: 6, re: /^(add|remove|toggle)$/ }), address: str('copy:wallet', a.address, 'address', { max: 44, re: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ }), label: a.label == null || a.label === '' ? '' : str('copy:wallet', a.label, 'label', { max: 32 }) }, 'user'); },
    'copy:evaluate': (a) => { obj('copy:evaluate', a); return E.copy.evaluateWallet(str('copy:evaluate', a.address, 'address', { max: 44, re: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/ }), 'user'); },
    'copy:scout': () => { E.copy.scout.cycle(true).catch(() => {}); return { ok: true }; },
    'copy:arm': (a) => { obj('copy:arm', a); return E.copy.arm({ budgetSol: a.budgetSol, maxTrades: a.maxTrades }, 'user'); },
    'copy:disarm': () => E.copy.disarm('by you'),
    'copy:sell': (a) => { obj('copy:sell', a); return E.copy.sellNow(str('copy:sell', a.id, 'id', { max: 64, re: /^[0-9a-f-]{36}$/ }), 'user'); },
    'copy:flatten': (a) => { obj('copy:flatten', a); return E.copy.flatten(str('copy:flatten', a.env, 'env', { max: 5, re: /^(paper|live)$/ }), 'user'); },
    'tg:code': (a) => { obj('tg:code', a); return E.tg.sendCode(str('tg:code', a.phone, 'phone', { max: 16, re: /^\+\d{7,15}$/ })); },
    'tg:verify': (a) => { obj('tg:verify', a); return E.tg.verify(str('tg:verify', a.code, 'code', { max: 10, re: /^\d{4,8}$/ }), a.password == null || a.password === '' ? null : str('tg:verify', a.password, 'password', { max: 256 })); },
    'tg:channels': () => E.tg.channels(),
    'tg:connect': () => E.tg.connect(),
    'tg:logout': () => E.tg.logout(),
    'meme:status': () => E.meme.status(),
    'meme:selftest': () => E.meme.selfTest(),
    'meme:config': (a) => {
      const ch = 'meme:config';
      obj(ch, a);
      for (const k of Object.keys(a)) if (!['strategy', 'exits', 'risk', 'liveCapSol', 'liveAuthorized', 'env', 'running', 'paused'].includes(k)) bad(ch, `unknown key ${k.slice(0, 30)}`);
      for (const k of ['strategy', 'exits', 'risk']) if (a[k] != null) { if (!isObj(a[k])) bad(ch, `${k} must be an object`); for (const [kk, v] of Object.entries(a[k])) if (!/^[A-Za-z]{1,40}$/.test(kk) || typeof v !== 'number' || !Number.isFinite(v)) bad(ch, `${k}.${String(kk).slice(0, 40)} must be a number`); }
      return E.meme.configure(a, 'user');
    },
    'meme:approve': (a) => { obj('meme:approve', a); const id = str('meme:approve', a.id, 'id', { max: 64, re: /^[0-9a-f-]{36}$/ }); if (typeof a.approve !== 'boolean') bad('meme:approve', 'approve must be a boolean'); return E.meme.decide(id, a.approve, 'user'); },
    'meme:flatten': (a) => { const o = obj('meme:flatten', a, { optional: true }); const env = o.env == null ? undefined : str('meme:flatten', o.env, 'env', { max: 5, re: /^(paper|live)$/ }); return E.meme.flatten(env, 'user'); },
    'liq:watch': (a) => {
      const ch = 'liq:watch';
      if (a == null || (isObj(a) && a.key == null)) { E.liq.stop(); return { watching: false }; }
      obj(ch, a);
      const key = str(ch, a.key, 'key', { max: 44, re: KEY_RE });
      const res = a.res == null ? 'fine' : str(ch, a.res, 'res', { max: 6, re: /^(fine|coarse)$/ });
      try { return E.liq.watch({ key, res }); } catch (e) { return { watching: false, error: String(e.message || e).slice(0, 200) }; }
    },
    'liq:heatmap': (a) => {
      const ch = 'liq:heatmap';
      obj(ch, a);
      return E.liq.heatmap(str(ch, a.key, 'key', { max: 44, re: KEY_RE }), num(ch, a.since, 'since', { min: 0, int: true, optional: true, def: 0 }));
    },
    'flow:footprint': (a) => {
      const ch = 'flow:footprint';
      obj(ch, a);
      return E.liq.footprint(str(ch, a.key, 'key', { max: 44, re: KEY_RE }), {
        tf: a.tf == null ? '1m' : str(ch, a.tf, 'tf', { max: 4, re: /^(1m|5m|15m)$/ }),
        stepBps: num(ch, a.stepBps, 'stepBps', { min: 0.1, max: 100, optional: true, def: 1 }),
        candles: num(ch, a.candles, 'candles', { min: 1, max: 120, int: true, optional: true, def: 30 }),
        largeUsd: num(ch, a.largeUsd, 'largeUsd', { min: 1000, max: 1e8, optional: true, def: 50000 }),
      });
    },
    'flow:watch': (a) => {
      if (a == null || (isObj(a) && a.coin == null)) return E.watchBook(null);
      const coin = str('flow:watch', isObj(a) ? a.coin : a, 'coin', { max: 20, re: COIN_RE });
      return E.watchBook(`hl:${coin}`);
    },
    'funding:history': async (a) => {
      const ch = 'funding:history';
      obj(ch, a);
      const coin = str(ch, a.coin, 'coin', { max: 20, re: COIN_RE });
      const days = num(ch, a.days, 'days', { min: 0.01, max: 365, optional: true, def: 7 });
      const rows = await E.hub.fundingHistory(coin, clock.serverNow() - days * DAY);
      const out = rows.slice();
      out.coveredTo = rows.coveredTo; out.expectedTo = rows.expectedTo;
      return out;
    },
    'oi:history': (a) => {
      const ch = 'oi:history';
      obj(ch, a);
      const coin = str(ch, a.coin, 'coin', { max: 20, re: COIN_RE });
      const since = num(ch, a.since, 'since', { min: 0, optional: true, def: 0 });
      return E.recorder.oiHistory(coin, { since });
    },
    candles: async (a) => {
      const ch = 'candles';
      obj(ch, a);
      const coin = str(ch, a.coin, 'coin', { max: 20, re: COIN_RE });
      const tf = str(ch, a.interval, 'interval', { max: 4 });
      if (!TFS.has(tf)) bad(ch, `unknown interval ${tf}`);
      const h = await E.hub.history(`hl:${coin}`, tf, { limit: 170 });
      return h.bars;
    },
    'market:basis': (a) => {
      const assets = strList('market:basis', obj('market:basis', a).assets, 'assets', { maxItems: 25, max: 19 });
      const out = {};
      for (const x of assets) { try { out[x] = E.hub.basis(x); } catch (e) { out[x] = { asset: x, refPx: null, spreads: [], note: String(e.message).slice(0, 120) }; } }
      return out;
    },
    'market:watch': (a) => E.setWatch(strList('market:watch', obj('market:watch', a).assets, 'assets', { maxItems: 200 }).slice(0, 80)),
    'market:focus': (a) => {
      const o = obj('market:focus', a);
      const list = o.assets != null ? strList('market:focus', o.assets, 'assets', { maxItems: 5 }) : [str('market:focus', o.asset, 'asset', { max: 20, re: COIN_RE })];
      return E.setFocus(list);
    },

    // ------------------------------------------------------------ UI persistence (dataDir/ui.json)
    'ui:get': (a) => {
      const key = uiKey('ui:get', obj('ui:get', a).key);
      const all = uiLoad();
      if (uiFailed && !uiSetSince.has(key)) throw new Error(`ui:get: ${uiFailed}`);
      return Object.prototype.hasOwnProperty.call(all, key) ? all[key] : null;
    },
    'ui:set': (a) => {
      const ch = 'ui:set';
      obj(ch, a);
      const key = uiKey(ch, a.key);
      if (!('value' in a)) bad(ch, 'value is required (null deletes)');
      let json;
      try { json = JSON.stringify(a.value === undefined ? null : a.value); } catch { bad(ch, 'value is not JSON'); }
      if (json.length > UI_MAX) bad(ch, `value is larger than 512 KB (${Math.round(json.length / 1024)} KB)`);
      const all = uiLoad();
      const next = { ...all };
      if (a.value === null) delete next[key]; else next[key] = JSON.parse(json);
      if (JSON.stringify(next).length > UI_TOTAL_MAX) bad(ch, 'UI state would exceed 16 MB; remove old workspaces or drawings first');
      ui = next;
      uiSetSince.add(key);
      E.store.save('ui', ui);
      return true;
    },

    // ------------------------------------------------------------ alerts
    'alerts:list': () => E.alerts.list(),
    'alerts:test': () => E.alerts.test(),
    'alerts:add': (a) => {
      const ch = 'alerts:add';
      obj(ch, a);
      return E.alerts.add({ key: str(ch, a.key, 'key', { max: 44, re: KEY_RE }), price: num(ch, a.price, 'price', { min: 1e-12, max: 1e12 }), dir: str(ch, a.dir, 'dir', { max: 5, re: /^(above|below)$/ }), note: str(ch, a.note, 'note', { max: 200, optional: true }) || '' });
    },
    'alerts:remove': (a) => {
      const id = obj('alerts:remove', a).id;
      return E.alerts.remove(str('alerts:remove', typeof id === 'number' && Number.isInteger(id) ? String(id) : id, 'id', { max: 40, re: /^[\w-]+$/ }));
    },

    // ------------------------------------------------------------ agents, research, proposals
    'agent:control': async (a) => {
      const ch = 'agent:control';
      obj(ch, a);
      const key = str(ch, a.key, 'key', { max: 40, re: /^[\w-]+$/ });
      if (!E.registry.agents.has(key)) bad(ch, `unknown agent ${key}`);
      const R = E.registry;
      switch (a.action) {
        case 'pause': return R.pause(key);
        case 'resume': return R.resume(key);
        case 'runNow': {
          // UI-5: answer as soon as the run is accepted. A cycle can take minutes (A01 loads bars for
          // ~30 coins); awaiting it here ran into the shell's IPC timeout and showed a stray error
          // long after the click. A run that ends (or is refused) within RUN_NOW_WAIT_MS returns its
          // real result; otherwise the caller is told it started, and its progress and result reach
          // the UI through the registry's 'agents' updates. A failure is recorded by the registry.
          const run = R.runNow(key);
          let timer = null;
          const waitMs = E.opt && Number.isFinite(E.opt.runNowWaitMs) ? Math.max(0, E.opt.runNowWaitMs) : RUN_NOW_WAIT_MS;
          const quick = await Promise.race([run, new Promise((res) => { timer = setTimeout(() => res(null), waitMs); })]);
          clearTimeout(timer);
          if (quick) return quick;
          run.catch((e) => { if (typeof E.log === 'function') E.log('error', `manual run of ${key} failed unexpectedly: ${e && e.message ? e.message : e}`, key); });
          return { ok: true, started: true, running: true, key };
        }
        case 'setFreq': {
          const r = R.setFreq(key, num(ch, a.value, 'value (ms)', { min: 1, max: 7 * DAY }));
          // AG-09: A09's and A02's frequency is the 'Orchestrator cycle' / 'News cycle' setting; keep Settings showing the value in force.
          if (typeof E.syncCycleSetting === 'function') { try { E.syncCycleSetting(key, 'user'); } catch (e) { if (typeof E.log === 'function') E.log('warn', `cycle setting for ${key} not updated: ${e.message}`); } }
          return r;
        }
        case 'setPermissions': {
          const v = obj(ch, a.value);
          const list = (x, n) => (x === 'all' ? 'all' : strList(ch, x, n, { maxItems: 300, max: 64, re: /^[\w.:-]+$/ }));
          return R.setPermissions(key, { assets: list(v.assets ?? 'all', 'assets'), strategies: list(v.strategies ?? 'all', 'strategies') });
        }
        default: bad(ch, `unknown action ${String(a.action).slice(0, 20)}`);
      }
      return null;
    },
    'proposal:decide': (a) => {
      const ch = 'proposal:decide';
      obj(ch, a);
      const id = str(ch, a.id, 'id', { max: 80, re: /^[\w-]+$/ });
      const approve = bool(ch, a.approve, 'approve');
      const p = E.research.decide(id, approve, 'user');
      const applied = approve ? E.applyProposal(p) : { applied: false, note: 'rejected' };
      E.audit.write('proposal', { id: p.id, kind: p.kind, status: p.status, by: 'user', applied: applied.applied, note: applied.note });
      // RV-1: the outcome is stored on the proposal and pushed with the list, so the row shows it.
      if (approve && typeof E.research.noteApplied === 'function') { try { E.research.noteApplied(p.id, applied); } catch (e) { if (typeof E.log === 'function') E.log('warn', `proposal ${p.id}: outcome not stored (${e.message})`); } }
      return { ...p, applied };
    },
    backtest: async (a) => {
      const ch = 'backtest';
      obj(ch, a, { optional: true });
      const o = a || {};
      const days = num(ch, o.days, 'days', { min: 7, max: 365, int: true, optional: true, def: 90 });
      const entry = str(ch, o.entry, 'entry', { max: 6, re: /^(limit|market)$/, optional: true });
      const params = { days, ...(entry ? { settings: { entryMode: entry } } : {}) };
      if (o.profiles != null) params.profiles = strList(ch, o.profiles, 'profiles', { maxItems: 20, max: 40, re: /^[\w.:-]+$/ });
      if (o.coins != null) params.coins = strList(ch, o.coins, 'coins', { maxItems: 60, max: 24 });
      return E.research.wait(E.research.enqueue('backtest', params).id);
    },
    'model:train': () => E.research.wait(E.research.enqueue('model-retrain', {}).id),
    'evolve:run': () => E.research.wait(E.research.enqueue('evolution', {}).id),
    'research:result': (a) => E.research.result(str('research:result', obj('research:result', a).id, 'id', { max: 80, re: /^[\w-]+$/ })),
    'research:rerun': (a) => E.research.rerun(str('research:rerun', obj('research:rerun', a).id, 'id', { max: 80, re: /^[\w-]+$/ })),
    'memory:search': (a) => {
      const ch = 'memory:search';
      obj(ch, a);
      const q = str(ch, a.q, 'q', { max: 500, optional: true }) || '';
      return E.memory.search(q, {
        asset: str(ch, a.asset, 'asset', { max: 24, re: /^[\w/-]+$/, optional: true }) || undefined,
        kind: str(ch, a.kind, 'kind', { max: 20, re: /^[a-z]+$/, optional: true }) || undefined,
        k: num(ch, a.k, 'k', { min: 1, max: 50, int: true, optional: true, def: 8 }), verifiedOnly: a.verifiedOnly === true,
      });
    },
    ask: async (a) => {
      const ch = 'ask';
      obj(ch, a);
      const q = str(ch, a.q, 'q', { max: 4000 }).trim().slice(0, 2000);
      if (!q) bad(ch, 'question is empty');
      let history = [];
      if (a.history != null) {
        if (!Array.isArray(a.history)) bad(ch, 'history must be a list');
        history = a.history.slice(-8).map((m, i) => {
          if (!isObj(m)) bad(ch, `history[${i}] must be an object`);
          const role = m.role === 'assistant' || m.role === 'a' ? 'assistant' : 'user';
          return { role, text: (str(ch, m.text ?? m.content ?? m.q ?? '', `history[${i}].text`, { max: 8000, optional: true }) || '').slice(0, 2000) };
        });
      }
      const m = E.agentMods.orchestrator;
      if (!m || typeof m.ask !== 'function') {
        const why = E.agentLoad && E.agentLoad.missing ? E.agentLoad.missing.find((x) => x.startsWith('A09')) : null;
        throw new Error(`the A09 orchestrator cannot answer: ${why || 'its module has no ask()'}`);
      }
      // A09.ask(question, history) -> { ok, text, model, t } | { ok: false, reason } (refusals are values).
      return m.ask(q, history);
    },

    // ------------------------------------------------------------ risk and execution
    'risk:kill': (a) => {
      const ch = 'risk:kill';
      const o = obj(ch, a, { optional: true });
      const reason = (str(ch, o.reason, 'reason', { max: 200, optional: true }) || 'manual kill').replace(/[\u0000-\u001f]/g, ' ');
      const before = E.exec.om.working().length;
      const r = E.risk.kill(reason, 'user');
      const after = E.exec.om.working().length;
      E.push('risk', () => E.riskView());
      E.push('portfolio', E.portfolio());   // the books' resting orders are gone now: do not show them as working
      return withSaveWarning(E, { ...r, state: E.control.killState, cancelled: Math.max(0, before - after) }, 'The kill switch trip');
    },
    'risk:reset': (a) => { obj('risk:reset', a, { optional: true }); const r = E.risk.reset('user'); E.push('risk', () => E.riskView()); return withSaveWarning(E, r, 'The re-arm'); },
    'risk:ack': (a) => { obj('risk:ack', a, { optional: true }); const r = E.risk.acknowledge('user'); E.push('risk', () => E.riskView()); return withSaveWarning(E, r, 'The acknowledgement'); },
    // TRD-V6: re-base the high-water mark of one sandbox book (never the lead desk) at its current
    // equity. A user action: the caller id is fixed here, so no agent can reach it.
    'risk:rebase': (a) => {
      const ch = 'risk:rebase';
      const book = str(ch, obj(ch, a).book, 'book', { max: 40, re: ID_RE });
      if (!hasBook(E, book)) bad(ch, `unknown book ${book}`);
      const r = E.exec.rebaseBook(book, 'user');
      E.push('risk', () => E.riskView());
      E.push('portfolio', E.portfolio());
      return withSaveWarning(E, r, 'The re-base');
    },
    'exec:flatten': (a) => { obj('exec:flatten', a, { optional: true }); const r = E.exec.flattenAll('manual flatten', 'user'); E.push('portfolio', E.portfolio()); return r; },
    'exec:cancel': (a) => { const r = E.exec.cancel(str('exec:cancel', obj('exec:cancel', a).orderId, 'orderId', { max: 80, re: ID_RE }), 'manual cancel', 'user'); E.push('portfolio', E.portfolio()); return r; },
    'position:close': (a) => {
      const ch = 'position:close';
      const coin = str(ch, isObj(a) ? a.asset || a.coin : a, 'asset', { max: 20, re: COIN_RE });
      const book = isObj(a) && a.book != null ? str(ch, a.book, 'book', { max: 40, re: ID_RE }) : 'lead';
      if (!hasBook(E, book)) bad(ch, `unknown book ${book}`);
      const r = E.exec.closePosition(book, coin, 'manual', 'user');
      E.push('portfolio', E.portfolio());
      return r;
    },
    // Manual paper order from the ticket. The user chooses asset, side, entry, stop, target, leverage
    // and the most they are willing to lose; the risk engine sizes it and can refuse it like any other
    // order. Paper only: the environment is fixed here, not taken from the caller.
    'order:place': async (a) => {
      const ch = 'order:place';
      obj(ch, a);
      const coin = str(ch, a.asset, 'asset', { max: 20, re: COIN_RE });
      if (a.side !== 'long' && a.side !== 'short') bad(ch, 'side must be long or short');
      if (a.type !== 'market' && a.type !== 'limit') bad(ch, 'type must be market or limit');
      const pos = (v, name, req) => { if (v == null || v === '') { if (req) bad(ch, `${name} is required`); return null; } const n = Number(v); if (!Number.isFinite(n) || n <= 0 || n > 1e12) bad(ch, `${name} must be a positive number`); return n; };
      const price = pos(a.price, 'limit price', a.type === 'limit');
      const stop = pos(a.stop, 'stop', true), target = pos(a.target, 'target', true);
      const lev = pos(a.lev, 'leverage', false) || 1, riskUsd = pos(a.riskUsd, 'max risk', false);
      const dryRun = a.dryRun === true;
      const id = `man-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      const intent = { id, env: 'paper', strategyId: 'lead', agentIds: ['USER'], asset: coin, side: a.side, entry: { type: a.type, price: a.type === 'limit' ? price : null }, stop, targets: [target],
        lev, confidence: 1, rationale: 'Manual paper order placed by the user on the order ticket', evidence: [], horizonH: 0 };
      const r = await E.exec.submit(intent, { manual: true, maxRiskUsd: riskUsd || undefined, dryRun });
      if (!dryRun) E.push('portfolio', E.portfolio());
      const k = r.risk || {};
      return { ok: !!r.ok, preview: dryRun, reason: r.reason || '', orderId: r.orderId || null, state: r.state || null,
        sizeUsd: k.sizeUsd ?? null, marginUsd: k.marginUsd ?? null, lev: k.lev ?? null, rr: k.rr ?? null, liqPx: k.liqPx ?? null,
        fillPx: r.fill ? r.fill.px : null,
        checks: Array.isArray(k.checks) ? k.checks.map((c) => ({ name: String(c.name), pass: !!c.pass, detail: String(c.detail || '').slice(0, 240) })) : [] };
    },
    'perf:query': (a) => perfQuery(E, a),
    // Per-book paper track record and the go-live gate (engine/trackrecord.js).
    // Read-only: public info endpoint and a public wallet address; no key, no order path.
    'account:get': () => E.account.get(),
    // The long-history study (engine/history.js): a model fitted only on data up to the end of 2020 and
    // tested on everything after. The result file is produced offline by scripts/long-history.js and shipped
    // with the app; this channel only reads it. Nothing here trades.
    'history:study': () => {
      try { return { ok: true, study: JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'data', 'long-history.json'), 'utf8')) }; }
      catch (e) { return { ok: false, reason: e.code === 'ENOENT' ? 'No long-history study is included in this build.' : `The study file could not be read: ${String(e.message).slice(0, 160)}` }; }
    },
    'track:record': () => {
      const tr = require('./trackrecord').trackRecord(E.books, require('./engine').BOOK_DEFS, { mids: E.hub.numericMids() });
      // Each row says whether that book is trading, off, or halted (and why), so a frozen book is not shown like a live one.
      if (typeof E.bookStatus === 'function') for (const row of tr.rows) row.status = E.bookStatus(row.id);
      return tr;
    },
    'journal:query': (a) => {
      const ch = 'journal:query';
      const o = obj(ch, a, { optional: true });
      return E.audit.query({
        type: o.type == null ? undefined : Array.isArray(o.type) ? strList(ch, o.type, 'type', { maxItems: 20, re: /^[a-z]+$/ }) : str(ch, o.type, 'type', { max: 20, re: /^[a-z]+$/ }),
        asset: str(ch, o.asset, 'asset', { max: 20, re: COIN_RE, optional: true }) || undefined,
        intentId: str(ch, o.intentId, 'intentId', { max: 80, re: ID_RE, optional: true }) || undefined,
        strategyId: str(ch, o.strategyId, 'strategyId', { max: 64, re: ID_RE, optional: true }) || undefined,
        text: str(ch, o.text, 'text', { max: 100, optional: true }) || undefined,
        from: num(ch, o.from, 'from', { min: 0, optional: true }) ?? undefined, to: num(ch, o.to, 'to', { min: 0, optional: true }) ?? undefined,
        cursor: str(ch, o.cursor, 'cursor', { max: 60, re: /^audit-\d{4}-\d{2}\.jsonl@\d+$/, optional: true }) || undefined,
        limit: num(ch, o.limit, 'limit', { min: 1, max: 500, int: true, optional: true, def: 100 }),
      });
    },
    'journal:chain': (a) => E.audit.chain(str('journal:chain', obj('journal:chain', a).intentId, 'intentId', { max: 80, re: ID_RE })),

    // ------------------------------------------------------------ settings and control
    'settings:set': (a) => E.setSettings(obj('settings:set', a), 'user'),
    'engine:control': (a) => E.control_(str('engine:control', isObj(a) ? a.action : a, 'action', { max: 20, re: /^[a-z]+$/ })),
    'keys:set': () => { throw new Error('keys:set is handled by the main process (keys are encrypted there and never reach the renderer)'); },
  };

  // Every handler: argument size check first, then the handler.
  const out = {};
  for (const [ch, fn] of Object.entries(H)) {
    out[ch] = (arg) => { sizeOk(ch, arg, ch === 'ui:set' ? UI_MAX + 1024 : MAX_ARG); return fn(arg); };
  }
  return out;
}

// perf:query { env: 'paper'|'backtest', strategy?, agent?, asset?, from?, to? }
function perfQuery(E, a) {
  const ch = 'perf:query';
  obj(ch, a);
  const env = str(ch, a.env, 'env', { max: 10, re: /^(paper|backtest)$/ });
  const strategyId = str(ch, a.strategy, 'strategy', { max: 64, re: ID_RE, optional: true });
  const agent = str(ch, a.agent, 'agent', { max: 40, re: ID_RE, optional: true });
  const asset = str(ch, a.asset, 'asset', { max: 20, re: COIN_RE, optional: true });
  const from = num(ch, a.from, 'from', { min: 0, optional: true });
  const to = num(ch, a.to, 'to', { min: 0, optional: true });
  if (env === 'backtest') {
    const h = E.research.history(200).find((j) => j.status === 'done' && (j.kind === 'backtest' || j.kind === 'rolling-backtest'));
    if (!h) return null;
    const r = E.research.result(h.id);
    return { env: 'backtest', asOf: h.finishedAt, job: { id: h.id, kind: h.kind, finishedAt: h.finishedAt }, result: r, note: 'backtest results are per profile and phase; see RESEARCH for the full report' };
  }
  const bookId = strategyId && hasBook(E, strategyId) ? strategyId : 'lead';
  const book = E.books[bookId];
  const mids = E.hub.numericMids();
  const journal = E.audit.tail(5000, { type: 'close' });
  // UPG-1: a ledger written by an earlier build has closed trades and no journal (that build had
  // none), so the journal alone reported "0 closed trades, $0.00 realized" next to an equity that
  // already contained their P&L. Every trade in the book's ledger that has no journal close record
  // is counted from the ledger, in the journal's shape, and the reply says how many there are.
  const legacy = ledgerOnlyCloses(book, bookId, journal);
  const all = legacy.length ? [...journal, ...legacy] : journal;
  const closes = all.filter((r) => (strategyId ? (r.book || r.strategyId) === bookId : (r.book || 'lead') === 'lead')
    && (!agent || (Array.isArray(r.agentIds) && r.agentIds.includes(agent))) && (!asset || r.asset === asset));
  const fromLedger = closes.filter((r) => r.source === 'ledger').length;
  const positions = Object.values(book.s.positions).filter((p) => !asset || p.coin === asset);
  const s = perf.summarize(closes, book.s.curve, { from: from ?? undefined, to: to ?? undefined, positions, mids });
  // The curve is sampled once a minute, so its last point can predate the latest fill, fee or mark.
  // An open-ended query reports the ledger's equity now (balance + unrealized at live mids), which is
  // what the 'as of' time in the reply means; a query with an end time keeps the curve value.
  if (to == null) {
    const live = book.equity(mids);
    if (Number.isFinite(live)) { s.equity = live; s.equitySource = 'ledger balance + unrealized P&L at live mids'; }
  }
  const attribution = {};
  for (const by of ['strategy', 'agent', 'asset', 'side', 'regime', 'hour']) attribution[by] = perf.attribute(closes, by);
  const c = book.s.curve.filter((p) => (from == null || p.t >= from) && (to == null || p.t <= to));
  const step = Math.max(1, Math.floor(c.length / 500));
  return {
    env: 'paper', book: bookId, asOf: Date.now(), ...s, curve: c.filter((_, i) => i % step === 0 || i === c.length - 1), curveInfo: book.curveInfo(),
    attribution, options: { strategies: Object.keys(E.books), agents: [...new Set(all.flatMap((r) => r.agentIds || []))], assets: [...new Set(all.map((r) => r.asset).filter(Boolean))] },
    unsupported: { exchange: 'all paper fills are simulated on Hyperliquid prices', timeframe: 'trade records do not carry a timeframe yet' },
    ledgerOnlyTrades: fromLedger,
    ...(fromLedger ? { note: `${fromLedger} closed trade(s) come from the ${bookId} ledger and have no journal record (closed by an earlier build): their P&L is counted; exit fees, slippage and agent attribution were not recorded per trade` } : {}),
    source: `journal close records (${closes.length - fromLedger})${fromLedger ? ` + ${fromLedger} ledger trade(s) without a journal record` : ''} + ${bookId} ledger equity curve`,
  };
}

// UPG-1: closed trades in a paper ledger that the journal does not know (see perfQuery). A journal
// close record carries the ledger trade's id as positionId and the same closedAt; a trade matched
// by either its id or its asset at that close time is already counted and is skipped here.
function ledgerOnlyCloses(book, bookId, journal) {
  const trades = book && book.s && Array.isArray(book.s.trades) ? book.s.trades : [];
  if (!trades.length) return [];
  const seen = new Set();
  for (const r of journal) {
    if ((r.book || r.strategyId || 'lead') !== bookId) continue;
    if (r.positionId != null) seen.add(`id:${r.positionId}@${r.closedAt}`);
    if (r.asset != null) seen.add(`a:${r.asset}@${r.closedAt}`);
  }
  const out = [];
  for (const t of trades) {
    if (!t || !Number.isFinite(t.pnl) || !Number.isFinite(t.closedAt)) continue;
    if ((t.id != null && seen.has(`id:${t.id}@${t.closedAt}`)) || seen.has(`a:${t.coin}@${t.closedAt}`)) continue;
    const intent = t.meta && t.meta.intent;
    out.push({
      type: 'close', source: 'ledger', t: t.closedAt, book: bookId, positionId: t.id ?? null, strategyId: (intent && intent.strategyId) || bookId,
      agentIds: intent && Array.isArray(intent.agentIds) ? intent.agentIds : [], regime: (t.meta && t.meta.regime) || null, asset: t.coin, side: t.side, reason: t.reason,
      entry: t.entry, exit: t.exit, size: t.size, notional: t.notional, lev: t.lev, pnl: t.pnl, pnlPct: t.pnlPct,
      feeIn: t.feeIn || 0, feeOut: t.feeOut || 0, feePartial: t.feePartial || 0, ...(t.fees != null ? { fees: t.fees } : {}), funding: t.funding || 0,
      slipIn: t.slipIn || 0, slipOut: t.slipOut || 0, ...(t.slippageUsd != null ? { slippageUsd: t.slippageUsd } : {}), gapLossUsd: t.gapLossUsd || 0,
      riskUsd0: t.riskUsd0 || t.riskUsd || null, openedAt: t.openedAt, closedAt: t.closedAt,
    });
  }
  return out;
}

module.exports = { createHandlers, perfQuery, ledgerOnlyCloses, ArgError, TFS, KEY_RE, shortErr };

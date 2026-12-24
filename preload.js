// AXIOM preload (sandboxed, context-isolated). Exposes exactly:
//   window.axon = { invoke(channel, arg), on(fn) }
// invoke() goes renderer -> main ('axon' IPC: sender check, allowlist, argument validation) -> engine.
// on(fn) receives { type, data } from the engine's MessagePort (high-frequency push events) and
// from main's 'evt' IPC (shell notices). The port is requested once per document and replaced
// whenever main hands over a fresh one (engine restart).
//
// The allowlist must stay identical to CHANNELS in main.js (a sandboxed preload cannot require
// local files); test/shell-channels.test.js enforces it.
'use strict';
const { contextBridge, ipcRenderer } = require('electron');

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
const ALLOWED = new Set(CHANNELS);

const listeners = new Set();
// Events that arrive before the page registers its first listener are kept (bounded) and
// delivered on registration, so nothing pushed during start-up is silently lost.
const early = [];
const EARLY_MAX = 5000;
let earlyDropped = 0;
let port = null;

function dispatch(msg) {
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
  const ev = { type: msg.type, data: msg.data };
  if (!listeners.size) {
    early.push(ev);
    if (early.length > EARLY_MAX) { early.shift(); earlyDropped++; }
    return;
  }
  for (const fn of listeners) {
    try { fn(ev); } catch (e) { console.error(`[axon] listener failed on ${ev.type}:`, e); }
  }
}

ipcRenderer.on('engine-port', (e) => {
  const p = e.ports && e.ports[0];
  if (!p) { console.error('[axon] engine-port message carried no port'); return; }
  if (port) { try { port.close(); } catch { /* already closed */ } }
  port = p;
  p.onmessage = (ev) => dispatch(ev.data);
  p.onmessageerror = () => console.error('[axon] an engine message could not be decoded');
  if (typeof p.start === 'function') p.start();
});
ipcRenderer.on('evt', (_e, msg) => dispatch(msg));
ipcRenderer.send('engine-port:request');

contextBridge.exposeInMainWorld('axon', Object.freeze({
  invoke(channel, arg) {
    if (typeof channel !== 'string' || !ALLOWED.has(channel)) return Promise.reject(new Error(`blocked channel: ${String(channel).slice(0, 60)}`));
    return ipcRenderer.invoke('axon', { ch: channel, arg });
  },
  on(fn) {
    if (typeof fn !== 'function') throw new TypeError('axon.on(fn) needs a function');
    const first = listeners.size === 0;
    listeners.add(fn);
    if (first && early.length) {
      if (earlyDropped) console.warn(`[axon] ${earlyDropped} start-up events were dropped before a listener was registered`);
      for (const ev of early.splice(0)) dispatch(ev);
    }
    return () => { listeners.delete(fn); };
  },
}));

// Preload for the F2 views harness: the same window.axon surface the product preload exposes
// (invoke with a channel allowlist, on for 'evt' pushes). Context isolation stays on.
const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = new Set([
  'state:get', 'chart:history', 'funding:history', 'oi:history', 'book:watch', 'trades:sub', 'trades:unsub', 'market:basis',
  'ui:get', 'ui:set', 'alerts:list', 'alerts:add', 'alerts:remove', 'agent:control', 'proposal:decide', 'risk:kill', 'risk:reset',
  'exec:flatten', 'env:status', 'memory:search', 'perf:query', 'settings:set', 'keys:set', 'open:external', 'backtest', 'research:result', 'model:train', 'evolve:run',
  'engine:control',
]);

contextBridge.exposeInMainWorld('axon', {
  invoke: (channel, arg) => (CHANNELS.has(channel) ? ipcRenderer.invoke(channel, arg) : Promise.reject(new Error('blocked channel'))),
  on: (fn) => ipcRenderer.on('evt', (_e, msg) => fn(msg)),
});

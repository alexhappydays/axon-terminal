// Preload for the chart harness window. Exposes the same window.axon surface the app's preload
// does (invoke + push events), backed by the harness main's real-data handlers, plus a small
// `harness` bridge the scenario runner uses.
const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = new Set([
  'chart:history', 'chart:sub', 'chart:unsub', 'trades:sub', 'trades:unsub', 'funding:history', 'oi:history',
  'book:watch', 'ui:get', 'ui:set', 'alerts:list', 'alerts:add', 'alerts:remove', 'open:external', 'harness:stats', 'harness:fault',
]);

contextBridge.exposeInMainWorld('axon', {
  invoke: (channel, arg) => {
    if (!CHANNELS.has(channel)) return Promise.reject(new Error('blocked channel'));
    return ipcRenderer.invoke('axon', channel, arg);
  },
  on: (fn) => ipcRenderer.on('evt', (_e, msg) => fn(msg)),
});

contextBridge.exposeInMainWorld('harness', {
  ready: () => ipcRenderer.send('harness:ready'),
  onRun: (fn) => ipcRenderer.on('harness:run', (_e, name) => fn(name)),
  done: (result) => ipcRenderer.send('harness:done', result),
  input: (ev) => ipcRenderer.invoke('harness:input', ev),      // real input events via webContents.sendInputEvent
  log: (...a) => ipcRenderer.send('harness:log', a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')),
});

// DEV HARNESS preload: same window.axon surface as the app's preload (invoke + on), routed to
// the harness main process. Channel names are passed through unchanged so the shell exercises
// exactly the calls it makes against the real engine.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('axon', {
  invoke: (channel, arg) => {
    if (typeof channel !== 'string' || channel.length > 40) return Promise.reject(new Error('blocked channel'));
    return ipcRenderer.invoke('harness:invoke', channel, arg);
  },
  on: (fn) => ipcRenderer.on('evt', (_e, msg) => fn(msg)),
});

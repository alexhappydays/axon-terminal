'use strict';
// Engine host: the Electron utilityProcess entry (main starts it with
// utilityProcess.fork('engine/host.js', [], { serviceName: 'AXIOM Engine', stdio: 'pipe' })).
//
// Protocol over process.parentPort (fixed; main implements the other side):
//   main -> engine  { k: 'init', dataDir, secrets: { anthropic, x, cryptopanic, telegram, discord }, userName, env: { AXON_TEST? } }
//                   { k: 'invoke', id, ch, arg }
//                   { k: 'secret', name, value }            value '' = removed
//                   { k: 'idle', ms, onBattery? }           every 30 s from powerMonitor
//                   { k: 'port' } + MessagePortMain in ports (the renderer holds the other end)
//                   { k: 'quit' }                           flush everything, reply bye, exit
//   engine -> main  { k: 'ready' } | { k: 'result', id, ok, data | error } | { k: 'evt', type, data }
//                   { k: 'notify', title, body } | { k: 'log', level, msg } | { k: 'fatal', error } | { k: 'bye' }
//                   { k: 'savesecret', name: 'tgSession', value }  (stored encrypted by main; never to the renderer)
//   engine -> renderer (port)  { type, data } for every push event.
//
// Crash safety: an uncaught exception is reported as { k: 'fatal' } and to the engine log, then
// the engine flushes its stores and exits (a half-broken desk must not keep trading). Unhandled
// promise rejections are reported as errors; a burst of them (20 in a minute) is treated as fatal.
const { Engine } = require('./engine');

function runHost(parentPort, { exit = (code) => process.exit(code), EngineClass = Engine, proc = process } = {}) {
  let engine = null, port = null, quitting = false, fatalSent = false;
  const rejections = [];
  const send = (m) => {
    try { parentPort.postMessage(m); return true; }
    catch (e) {
      // Usually a value that cannot be cloned; report it rather than lose the message silently.
      if (m && m.k === 'result') { try { parentPort.postMessage({ k: 'result', id: m.id, ok: false, error: `result could not be sent: ${e.message}` }); } catch { /* main gone */ } }
      return false;
    }
  };
  const mainLog = (level, msg) => send({ k: 'log', level, msg: String(msg).slice(0, 2000) });
  const portErr = new Set();

  async function shutdown(code, why) {
    if (quitting) return;
    quitting = true;
    let res = null;
    try {
      if (engine) {
        res = await Promise.race([engine.stop(), new Promise((r) => { const t = setTimeout(() => r({ ok: false, problems: ['stop timed out after 8 s'] }), 8000); if (t.unref) t.unref(); })]);
        if (res && res.ok === false) mainLog('error', `engine stop: ${(res.problems || []).join('; ') || 'incomplete'}`);
      }
    } catch (e) { mainLog('error', `engine stop failed: ${e.stack || e.message}`); }
    send({ k: 'bye', reason: why, stop: res ? { ok: res.ok, problems: res.problems || [] } : null });
    try { if (port) port.close(); } catch { /* closing */ }
    exit(code);
  }

  function fatal(err, where, { stop = true } = {}) {
    const msg = `${where}: ${err && err.stack ? err.stack : err}`.slice(0, 4000);
    if (!fatalSent) { fatalSent = true; send({ k: 'fatal', error: msg }); }
    else mainLog('error', msg);
    try { if (engine) engine.log('error', msg); } catch { /* logging is best effort here */ }
    if (stop) shutdown(1, 'fatal');
  }

  const onUncaught = (e) => fatal(e, 'uncaughtException');
  const onRejection = (e) => {
    const now = Date.now();
    rejections.push(now);
    while (rejections.length && now - rejections[0] > 60e3) rejections.shift();
    const msg = `unhandledRejection: ${e && e.stack ? e.stack : e}`;
    mainLog('error', msg.slice(0, 2000));
    try { if (engine) engine.log('error', msg.slice(0, 400)); } catch { /* best effort */ }
    if (rejections.length >= 20) fatal(new Error(`${rejections.length} unhandled promise rejections in one minute; last: ${e && e.message || e}`), 'unhandledRejection burst');
  };
  proc.on('uncaughtException', onUncaught);
  proc.on('unhandledRejection', onRejection);

  function toRenderer(type, data) {
    if (!port) return;
    try { port.postMessage({ type, data }); }
    catch (e) { if (!portErr.has(type)) { portErr.add(type); mainLog('error', `push '${type}' could not be posted to the renderer: ${e.message}`); } }
  }

  function init(m) {
    if (engine) { mainLog('warn', 'init received twice; ignored'); return; }
    if (!m.dataDir || typeof m.dataDir !== 'string') { fatal(new Error('init without dataDir'), 'init'); return; }
    const secrets = {};
    for (const [k, v] of Object.entries(m.secrets || {})) if (typeof v === 'string' && v) secrets[k] = v;
    try {
      engine = new EngineClass({ dataDir: m.dataDir, secrets, secretStates: m.secretStates && typeof m.secretStates === 'object' ? m.secretStates : {}, secretReasons: m.secretReasons && typeof m.secretReasons === 'object' ? m.secretReasons : {}, userName: typeof m.userName === 'string' ? m.userName : '', env: m.env || {} });
    } catch (e) { fatal(e, 'engine construction'); return; }
    engine.on('evt', (type, data, toMain) => {
      toRenderer(type, data);
      if (toMain) send({ k: 'evt', type, data });
    });
    engine.on('notify', (n) => send({ k: 'notify', title: n.title, body: n.body }));
    // A secret the engine created (the Telegram login session): to main only, which stores it with safeStorage.
    engine.on('savesecret', (s) => { if (s && s.name === 'tgSession' && typeof s.value === 'string') send({ k: 'savesecret', name: s.name, value: s.value }); });
    engine.on('logline', (e) => { if (e.level === 'warn' || e.level === 'error') send({ k: 'log', level: e.level, msg: `${e.agent ? `[${e.agent}] ` : ''}${e.msg}` }); });
    let p;
    try { p = engine.start(); } catch (e) { fatal(e, 'engine start'); return; }
    p.then(() => mainLog('info', 'engine started')).catch((e) => fatal(e, 'engine start'));
    // Everything the invoke handlers need is built synchronously at the top of start(); the slow
    // parts (feeds, history) report through 'boot' events afterwards.
    if (engine.exec && engine.ctx) send({ k: 'ready' });
    else p.then(() => { if (!fatalSent) send({ k: 'ready' }); }, () => {});
  }

  async function invoke(m) {
    const id = m.id;
    if (!engine) { send({ k: 'result', id, ok: false, error: 'engine not initialised' }); return; }
    if (quitting) { send({ k: 'result', id, ok: false, error: 'engine is shutting down' }); return; }
    try {
      const data = await engine.invoke(m.ch, m.arg);
      send({ k: 'result', id, ok: true, data: data === undefined ? null : data });
    } catch (e) {
      send({ k: 'result', id, ok: false, error: String(e && e.message || e).slice(0, 1000) });
    }
  }

  parentPort.on('message', (e) => {
    const m = e && e.data;
    if (!m || typeof m !== 'object') { mainLog('warn', 'malformed message from main ignored'); return; }
    try {
      switch (m.k) {
        case 'init': init(m); break;
        case 'invoke': invoke(m); break;
        case 'secret':
          if (!engine) { mainLog('warn', 'secret received before init; ignored'); break; }
          try { engine.setSecret(String(m.name), typeof m.value === 'string' ? m.value : ''); } catch (err) { mainLog('error', `secret ${String(m.name).slice(0, 20)}: ${err.message}`); }
          break;
        case 'idle': if (engine) engine.setIdle(Number(m.ms), typeof m.onBattery === 'boolean' ? m.onBattery : undefined); break;
        case 'port': {
          const np = e.ports && e.ports[0];
          if (!np) { mainLog('error', 'port message without a MessagePort'); break; }
          const replaced = !!port;
          if (port) { try { port.close(); } catch { /* old renderer gone */ } }
          port = np;
          port.on('close', () => { if (port === np) port = null; });
          if (typeof port.start === 'function') port.start();
          portErr.clear();
          // A new port means the renderer (re)loaded: its chart/trade/book subscriptions are gone.
          if (replaced && engine && engine.started) engine.resetRendererSubs();
          break;
        }
        case 'quit': shutdown(0, 'quit'); break;
        default: mainLog('warn', `unknown message kind ${String(m.k).slice(0, 20)}`);
      }
    } catch (err) { fatal(err, `handling ${String(m.k).slice(0, 20)}`); }
  });
  if (typeof parentPort.start === 'function') parentPort.start();
  return { get engine() { return engine; }, shutdown, detach: () => { proc.off('uncaughtException', onUncaught); proc.off('unhandledRejection', onRejection); } };
}

if (process.parentPort) runHost(process.parentPort);

module.exports = { runHost };

// Engine process state in the window (REL-1). The shell (main.js) pushes a 'shell' event whenever
// the engine process starts, stops, restarts or is given up on. Once the loading screen is gone
// nothing else on screen says so: prices, agent counts and badges simply stop updating. This module
// turns that state into a persistent banner under the top bar (and the top bar shows it as a badge):
// it stays for as long as the engine is not running and offers the restart the shell allows.
import { h, bus, state, invoke, toast, fmtTime } from './core.js';

// shell: { engine: 'running'|'starting'|'restarting'|'stopped'|'down', detail, canRestart, lastExit, t }
// -> null when the engine is running (or nothing was reported), else what to show. Pure; tested.
export function engineBannerModel(shell) {
  if (!shell || typeof shell !== 'object' || typeof shell.engine !== 'string' || shell.engine === 'running') return null;
  const at = Number.isFinite(shell.lastExit?.t) ? ` Engine stopped at ${fmtTime(shell.lastExit.t)} UTC.` : '';
  const detail = shell.detail ? ` ${String(shell.detail).slice(0, 400)}` : '';
  if (shell.engine === 'stopped' || shell.engine === 'down') {
    return {
      level: 'error', badge: 'ENGINE STOPPED', title: 'ENGINE STOPPED · PAPER DESK NOT RUNNING', canRestart: shell.canRestart === true,
      text: `Stops, targets, working orders and the risk loop are not being managed, and no agent is running. Every price and status on screen is the last one received, not live.${at}${detail}`,
    };
  }
  return {
    level: 'warn', badge: shell.engine === 'starting' ? 'ENGINE STARTING' : 'ENGINE RESTARTING', title: shell.engine === 'starting' ? 'ENGINE STARTING · PAPER DESK NOT RUNNING YET' : 'ENGINE RESTARTING · PAPER DESK NOT RUNNING', canRestart: false,
    text: `The engine process is not answering yet; what is on screen is the last state received, not live. The window reloads by itself when the engine is back.${at}${detail}`,
  };
}

let el = null, lastKey = '';
function render() {
  const app = document.getElementById('app');
  if (!app) return;
  const m = engineBannerModel(state.shell);
  if (!m) { if (el) { el.remove(); el = null; } lastKey = ''; return; }
  const key = `${m.level}|${m.title}|${m.text}|${m.canRestart}`;
  if (el && key === lastKey) return;
  lastKey = key;
  const btn = m.canRestart ? h('button.eb-btn', { type: 'button', title: 'Start the engine process again. The window reloads when it is ready; a desk paused by an unclean stop stays paused until you resume it.' }, 'RESTART ENGINE') : null;
  if (btn) btn.addEventListener('click', async () => {
    btn.disabled = true; btn.textContent = 'STARTING…';
    try {
      const r = await invoke('engine:control', 'restart');
      if (r && r.ok === false) { toast(`Engine not restarted: ${r.reason || 'refused by the shell'}`, 'error', 10000); btn.disabled = false; btn.textContent = 'RESTART ENGINE'; }
    } catch { btn.disabled = false; btn.textContent = 'RESTART ENGINE'; /* invoke() toasts the reason */ }
  });
  const node = h(`div.eb.${m.level}`, { id: 'engine-banner', role: 'alert' }, h('b.eb-t', m.title), h('span.eb-x', m.text), btn, m.level === 'error' ? h('span.eb-h', m.canRestart ? 'or quit AXIOM from the tray and start it again' : 'quit AXIOM from the tray and start it again') : null);
  if (el) el.replaceWith(node); else { const views = document.getElementById('views'); app.insertBefore(node, views || null); }
  el = node;
  bus.emit('panel:resize', { reason: 'engine-banner' });
}

// Call once at startup. Works before and after the loading screen.
export function mountEngineBanner() {
  bus.on('shell', render);
  render();
}

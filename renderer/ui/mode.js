// Market mode: STOCKS | CRYPTO | GLOBAL. A display choice only: switching mode changes which workspace and
// context strip are shown. It never starts or stops agents, never changes the execution environment, open
// orders or risk limits (those live in the engine and do not read this value).
import { state, setState, bus, showView, uiGet, uiSet } from './core.js';

export const MODES = ['STOCKS', 'CRYPTO', 'GLOBAL'];
export const HOME = { STOCKS: 'equities', CRYPTO: 'terminal', GLOBAL: 'global' };
// Which mode a view belongs to; views not listed (research, settings) keep the current mode.
const VIEW_MODE = { equities: 'STOCKS', terminal: 'CRYPTO', markets: 'CRYPTO', onchain: 'CRYPTO', agents: 'CRYPTO', portfolio: 'CRYPTO', meme: 'CRYPTO', swing: 'STOCKS', overnight: 'STOCKS', trend: 'CRYPTO', global: 'GLOBAL' };

export function modeForView(view, current = 'CRYPTO') { return VIEW_MODE[view] || current; }

export function setMode(m, { go = true } = {}) {
  if (!MODES.includes(m)) return false;
  if (state.mode !== m) { setState('mode', m); uiSet('mode', m); }
  if (go && modeForView(state.view, m) !== m) showView(HOME[m]);
  return true;
}

export async function initMode() {
  const saved = await uiGet('mode', null);
  setState('mode', MODES.includes(saved) ? saved : modeForView(state.view, 'CRYPTO'));
  // Following the view keeps the switcher truthful when F-keys or commands change the workspace.
  bus.on('view', (v) => { const m = modeForView(v, state.mode); if (m !== state.mode) { setState('mode', m); uiSet('mode', m); } });
}

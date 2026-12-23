// DEV HARNESS (not the app): an Electron main that runs the real renderer shell
// (renderer/index.html) against the real engine modules on live public data
// (test/harness/shell-data.js: MarketHub, News, AgentRegistry, Control + RiskEngine, Paper), takes
// screenshots of the loading screen and the terminal, prints a DOM probe, and quits itself.
//
//   node test/harness/shell-harness.js     (recommended: launches Electron, then deletes the temp folder)
//   node_modules/electron/dist/electron.exe test/harness/shell-harness.js   (direct; see cleanup below)
//   env: AXON_SHOT_DIR=<folder for PNGs>  AXON_HARNESS_KEEP=1 (stay open, still off-screen)
//        AXON_HARNESS_VIEWS=1 (F2-F7 screenshots)  AXON_HARNESS_GRID=1 (2x2 grid screenshot)
//
// Safety: userData and AXON_DATA point at a fresh temp folder, the window opens off-screen
// (x = -4000) with showInactive(), and the process exits on its own (hard cap 150 s).
// Cleanup: Chromium keeps files in userData open until the Electron process has exited, so a
// delete from inside Electron cannot remove everything. Run through plain node, this file acts
// as a wrapper: it creates the temp folder, runs Electron on itself, and deletes the folder after
// Electron has exited, reporting anything it could not remove.
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');

if (!process.versions.electron) {
  // ---------------------------------------------------------------- node wrapper
  const { spawn } = require('child_process');
  const electronExe = require('electron'); // from plain node this resolves to the executable path
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-shell-'));
  const child = spawn(electronExe, [__filename], { stdio: 'inherit', env: { ...process.env, AXON_HARNESS_TMP: dir }, windowsHide: true });
  const finish = (code) => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } catch (e) { console.error(`[harness] temp folder cleanup error: ${e.message}`); }
    if (fs.existsSync(dir)) console.error(`[harness] LEFTOVER temp folder (could not be deleted): ${dir}`);
    else console.log(`[harness] temp folder removed: ${dir}`);
    process.exit(code ?? 1);
  };
  child.on('exit', (code) => setTimeout(() => finish(code), 500)); // let Chromium helpers exit too
  child.on('error', (e) => { console.error(`[harness] could not start Electron: ${e.message}`); finish(1); });
  return; // eslint-disable-line no-useless-return -- CommonJS: the Electron part below is not loaded
}

const { app, BrowserWindow, ipcMain } = require('electron');
const OWN_TMP = !process.env.AXON_HARNESS_TMP;
const tmp = process.env.AXON_HARNESS_TMP || fs.mkdtempSync(path.join(os.tmpdir(), 'axon-shell-'));
app.setPath('userData', path.join(tmp, 'userData'));
process.env.AXON_DATA = path.join(tmp, 'data');
fs.mkdirSync(process.env.AXON_DATA, { recursive: true });
app.commandLine.appendSwitch('force-device-scale-factor', '1');

const { ShellData } = require('./shell-data');
const ROOT = path.join(__dirname, '..', '..');
const OUT = process.env.AXON_SHOT_DIR || path.join(tmp, 'shots');
fs.mkdirSync(OUT, { recursive: true });
const KEEP = !!process.env.AXON_HARNESS_KEEP;
const t0 = Date.now();
const say = (...a) => console.log(`[harness +${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let win = null;
const data = new ShellData({ dir: process.env.AXON_DATA });
data.on('evt', (msg) => { if (win && !win.isDestroyed()) win.webContents.send('evt', msg); });
ipcMain.handle('harness:invoke', async (e, ch, arg) => {
  if (ch === 'win') {
    if (arg === 'min') win.minimize(); else if (arg === 'max') (win.isMaximized() ? win.unmaximize() : win.maximize()); else if (arg === 'close') win.close();
    return true;
  }
  return data.invoke(ch, arg);
});

async function shot(name) {
  const img = await win.webContents.capturePage();
  const file = path.join(OUT, `${name}.png`);
  fs.writeFileSync(file, img.toPNG());
  const s = img.getSize();
  say(`screenshot ${file} (${s.width}x${s.height})`);
  return file;
}
const js = (code) => win.webContents.executeJavaScript(code, true);
async function waitFor(code, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await js(code)) return true; } catch { /* page loading */ } await sleep(250); }
  return false;
}
async function key(k, mods = []) {
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: k, modifiers: mods });
  if (k.length === 1 || k === 'Space') win.webContents.sendInputEvent({ type: 'char', keyCode: k === 'Space' ? ' ' : k, modifiers: mods });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: k, modifiers: mods });
  await sleep(60);
}

// DOM probe: what the shell is actually displaying (numbers for the report).
const PROBE = `(() => {
  const t = (s) => [...document.querySelectorAll(s)].map((e) => e.textContent.trim());
  const cells = Object.fromEntries([...document.querySelectorAll('.mc')].map((e) => [e.dataset.id, { text: e.textContent.trim(), state: e.dataset.state, title: e.title.split('\\n')[0] }]));
  return {
    boardBTC: t('.bd[data-asset="BTC"]')[0], boardETH: t('.bd[data-asset="ETH"]')[0], boardSOL: t('.bd[data-asset="SOL"]')[0],
    clocks: t('.ck').map((s) => s.replace(/\\s+/g, ' ')), cells,
    watchlistCount: t('[data-panel="watchlist"] .pnl-count')[0], watchlistRowsRendered: document.querySelectorAll('[data-panel="watchlist"] .vtab-r:not([style*="display: none"])').length,
    firstRows: [...document.querySelectorAll('[data-panel="watchlist"] .vtab-r')].slice(0, 4).map((r) => r.textContent.replace(/\\s+/g, ' ').trim()),
    intelCount: t('[data-panel="intel"] .pnl-count')[0], intelFirst: t('[data-panel="intel"] .it-title').slice(0, 3),
    execTabs: t('[data-panel="exec"] .tab'), chart: t('.chart-cell .chart-unavail').concat(document.querySelectorAll('.chart-cell canvas').length ? ['canvas x' + document.querySelectorAll('.chart-cell canvas').length] : []),
    nav: t('.fk-b'), badges: t('.tb-badge'), views: t('.view.on').length,
    monitor: { count: t('[data-panel="monitor"] .pnl-count')[0], legend: t('.mon-leg')[0], rows: [...document.querySelectorAll('[data-panel="monitor"] .vtab-r')].slice(0, 3).map((r) => r.textContent.replace(/\\s+/g, ' ').trim()) },
    exec: { emptyOrRows: t('[data-panel="exec"] .tab-pane.on .vtab-empty:not(.hidden), [data-panel="exec"] .tab-pane.on .vtab-r').slice(0, 3) },
  };
})()`;

async function run() {
  data.start().catch((e) => say('data start error', e.message));
  win = new BrowserWindow({
    x: -4000, y: 0, width: 1920, height: 1080, useContentSize: true, show: false, frame: false, backgroundColor: '#000000', title: 'AXIOM shell harness',
    // offscreen rendering: exact 1920x1080 / 1366x768 frames regardless of the physical display's work area
    webPreferences: { preload: path.join(__dirname, 'shell-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false, offscreen: !process.env.AXON_HARNESS_ONSCREEN },
  });
  // Electron 33 passes (event, level, message, line, source); newer versions put them on the event.
  win.webContents.on('console-message', (e, level, message, line, source) => {
    const lvl = e.level ?? level, msg = e.message ?? message;
    if (lvl === 'error' || lvl === 'warning' || lvl >= 2) say('[renderer]', msg, `${e.sourceId ?? source}:${e.lineNumber ?? line}`);
  });
  win.webContents.on('render-process-gone', (_e, d) => say('renderer gone', d.reason));
  win.once('ready-to-show', () => win.showInactive());
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  if (!process.env.AXON_HARNESS_ONSCREEN) win.webContents.setFrameRate(30);
  await win.loadFile(path.join(ROOT, 'renderer', 'index.html'));
  win.setPosition(-4000, 0);

  const shots = [];
  await sleep(2600);
  shots.push(await shot('boot-1920'));
  const left = await waitFor('!document.getElementById("boot")', 40000);
  say(left ? 'loading screen exited' : 'loading screen still up after 40 s');
  await sleep(14000);
  shots.push(await shot('terminal-1920'));
  const probe = await js(PROBE);
  say('PROBE 1920', JSON.stringify(probe, null, 1));

  // Command line with suggestions
  await key('/'); await sleep(150); await key('E'); await key('T'); await sleep(400);
  shots.push(await shot('cmdline-1920'));
  await key('Escape');

  // F8 reference
  await key('F8'); await sleep(300);
  shots.push(await shot('help-1920'));
  await key('Escape');

  // The other views mounted inside the shell (F2-F7), then back to the terminal.
  if (process.env.AXON_HARNESS_VIEWS) {
    for (const [k, id] of [['F2', 'markets'], ['F3', 'onchain'], ['F4', 'agents'], ['F5', 'portfolio'], ['F6', 'research'], ['F7', 'settings']]) {
      await key(k); await sleep(2500);
      shots.push(await shot(`view-${id}-1920`));
    }
    await key('F1'); await sleep(800);
  }
  // Command line: real commands that exercise the chart grid (normalised panes, then 2x2).
  const cmd = async (text) => { await key('/'); for (const c of text) await key(c === ' ' ? 'Space' : c); await key('Return'); };
  await cmd('NORM'); await sleep(7000);
  shots.push(await shot('terminal-norm-1920'));
  say('NORM panes', JSON.stringify(await js(`[...document.querySelectorAll('.chart-cell')].map((c) => (c.querySelector('.cell-tag')?.textContent || '') + ' | ' + [...c.querySelectorAll('.axc-lname, .axc-sym')].map((e) => e.textContent).join(', '))`)));
  if (process.env.AXON_HARNESS_GRID) {
    await cmd('GRID 4'); await sleep(5000);
    shots.push(await shot('terminal-grid4-1920'));
  }
  await cmd('GRID 1'); await sleep(1500);

  // Smaller laptop size
  win.setContentSize(1366, 768); win.setPosition(-4000, 0);
  await sleep(3000);
  shots.push(await shot('terminal-1366'));
  say('PROBE 1366', JSON.stringify(await js(PROBE)));

  // Fresh loading screen at 1366x768 (boot history replays from the snapshot, live events continue)
  await win.webContents.reload();
  await sleep(2600);
  shots.push(await shot('boot-1366'));
  await waitFor('!document.getElementById("boot")', 30000);
  await sleep(6000);
  shots.push(await shot('terminal-1366-reload'));

  // Safety actions through the real UI paths: KILL (confirm), re-arm from the risk badge (confirm),
  // FLAT (confirm). Prints the toasts the operator would read, refusals included.
  const toasts = () => js(`[...document.querySelectorAll('#toasts .toast')].map((t) => t.className.replace('toast ', '') + ': ' + t.textContent)`);
  const clearToasts = () => js(`document.querySelectorAll('#toasts .toast').forEach((t) => t.remove())`);
  const confirmTop = async () => { await sleep(300); return js(`(() => { const b = [...document.querySelectorAll('.scrim .dlg .dlg-f .btn')].pop(); if (!b) return 'no dialog'; const t = b.textContent; b.click(); return t; })()`); };
  await clearToasts();
  await cmd('KILL'); say('KILL dialog ->', await confirmTop()); await sleep(1500);
  say('KILL toasts', JSON.stringify(await toasts()), 'badge', await js(`document.querySelector('.tb-badge.risk').textContent`));
  await clearToasts();
  await js(`document.querySelector('.tb-badge.risk').click()`); say('RE-ARM dialog ->', await confirmTop()); await sleep(1500);
  say('RE-ARM toasts', JSON.stringify(await toasts()), 'badge', await js(`document.querySelector('.tb-badge.risk').textContent`));
  await clearToasts();
  await cmd('FLAT'); say('FLAT dialog body', JSON.stringify(await js(`[...document.querySelectorAll('.scrim .dlg .dlg-b p')].map((p) => p.textContent)`)), '->', await confirmTop()); await sleep(1500);
  say('FLAT toasts', JSON.stringify(await toasts()));
  // position:close through the bridge with the same outcome rules the CLOSE button applies.
  say('position:close BTC (no position) ->', JSON.stringify(await js(`window.axon.invoke('position:close', 'BTC')`)));

  say('SHOTS', JSON.stringify(shots));
  say('HTTP', JSON.stringify(require('../../engine/net/http').stats()));
}

app.whenReady().then(async () => {
  const cap = setTimeout(() => { say('hard time cap reached, exiting'); app.exit(2); }, 150000);
  try { await run(); } catch (e) { say('harness error', e.stack || e); }
  if (KEEP) return;
  clearTimeout(cap);
  data.stop();
  // Temp userData / AXON_DATA (screenshots live in AXON_SHOT_DIR when set). Under the node wrapper
  // the wrapper deletes it after exit; run directly, delete what can be deleted and name the rest.
  try { win?.destroy(); } catch { /* already gone */ }
  setTimeout(() => {
    if (OWN_TMP) {
      try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch (e) { say(`temp cleanup incomplete: ${e.code || e.message}`); }
      if (fs.existsSync(tmp)) say(`LEFTOVER temp folder (Chromium still holds files; run the harness through node to clean up): ${tmp}`);
    }
    app.exit(0);
  }, 500);
});
app.on('window-all-closed', () => app.exit(0));

// App-run harness: launches the REAL app (main.js -> engine utilityProcess -> renderer) once per
// view, off-screen, with a throwaway data folder and Chromium userData, takes a screenshot of each
// view (AXON_SHOT), and collects renderer console errors plus main and engine logs.
//
//   node test/harness/app-run.js [--views terminal,markets,onchain,agents,portfolio,research,settings]
//        [--delay 15000] [--out <dir>] [--keep] [--engine <path>] [--exe <packaged exe>] [--strict] [--welcome]
//
//   --delay   ms after window creation before the screenshot (AXON_SHOT_DELAY), default 15000
//   --out     folder for PNGs and report.json (default: a new folder under the OS temp dir)
//   --keep    keep the temp data folder (default: deleted after the run, leftovers reported)
//   --engine  alternative engine entry (AXON_ENGINE_ENTRY; honoured only by an unpackaged run)
//   --exe     run a packaged build (e.g. build/AXIOM Terminal-win32-x64/AXIOM Terminal.exe) instead
//   --welcome run the loading screen / welcome sequence (default: skipped with AXON_SKIP_WELCOME)
//   --strict  exit 1 when any renderer or main error was logged (default: only on a missing
//             screenshot or a non-zero exit)
//
// Safety: every run uses AXON_DATA/AXON_USERDATA in a fresh temp folder (never the real
// %APPDATA%\AXIOM Terminal), the window is off-screen (x -4000, showInactive), the app quits itself
// after the screenshot, and only the process tree this script started is ever killed.
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const ALL_VIEWS = ['terminal', 'markets', 'onchain', 'agents', 'portfolio', 'research', 'settings'];

function parseArgs(argv) {
  const o = { views: ALL_VIEWS, delay: 15000, out: null, keep: false, engine: null, exe: null, strict: false, welcome: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => argv[++i];
    if (a === '--views') o.views = next().split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--delay') o.delay = Number(next());
    else if (a === '--out') o.out = path.resolve(next());
    else if (a === '--keep') o.keep = true;
    else if (a === '--engine') o.engine = path.resolve(next());
    else if (a === '--exe') o.exe = path.resolve(next());
    else if (a === '--strict') o.strict = true;
    else if (a === '--welcome') o.welcome = true;
    else throw new Error(`unknown option ${a}`);
  }
  if (!Number.isFinite(o.delay) || o.delay < 1000) throw new Error('--delay must be >= 1000 ms');
  for (const v of o.views) if (!/^[a-z]{1,20}$/.test(v)) throw new Error(`bad view name ${v}`);
  return o;
}

// Kill only the process tree we started.
function killTree(child) {
  if (!child || child.exitCode != null) return;
  try {
    if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-child.pid, 'SIGKILL');
  } catch { try { child.kill('SIGKILL'); } catch { /* already gone */ } }
}

// Parses shell log lines: "<iso> LEVEL [src] message".
function readShellLog(dataDir, sinceMs) {
  const dir = path.join(dataDir, 'logs');
  const out = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => /^shell-.*\.log$/.test(f)); } catch { return out; }
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split(/\r?\n/)) {
      const m = /^(\S+) (\w+)\s+\[([^\]]+)\] (.*)$/.exec(line);
      if (!m) continue;
      const t = Date.parse(m[1]);
      if (Number.isFinite(sinceMs) && t < sinceMs) continue;
      out.push({ t, level: m[2].toLowerCase(), src: m[3], msg: m[4] });
    }
  }
  return out;
}

function runView(o, view, dirs) {
  return new Promise((resolve) => {
    const shot = path.join(dirs.out, `${view}.png`);
    try { fs.rmSync(shot, { force: true }); } catch { /* none */ }
    const env = {
      ...process.env,
      AXON_DATA: dirs.data, AXON_USERDATA: dirs.userData, AXON_SHOT: shot, AXON_SHOT_DELAY: String(o.delay),
      AXON_VIEW: view, AXON_TEST: '1',
    };
    if (!o.welcome) env.AXON_SKIP_WELCOME = '1'; else delete env.AXON_SKIP_WELCOME;
    delete env.ELECTRON_RUN_AS_NODE;
    if (o.engine) env.AXON_ENGINE_ENTRY = o.engine;
    const exe = o.exe || require('electron');           // from plain node: path to electron.exe
    const args = o.exe ? [] : ['.'];
    const t0 = Date.now();
    const child = spawn(exe, args, { cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    const stdout = [];
    const onData = (d) => { for (const l of String(d).split(/\r?\n/)) if (l.trim()) { stdout.push(l); if (process.env.APP_RUN_VERBOSE) console.log(`  ${view} | ${l}`); } };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const cap = setTimeout(() => { stdout.push(`[app-run] ${view}: time cap reached, killing the process tree`); killTree(child); }, o.delay + 100e3);
    child.on('error', (e) => { clearTimeout(cap); resolve({ view, ok: false, error: `could not start: ${e.message}`, ms: Date.now() - t0 }); });
    child.on('exit', (code) => {
      clearTimeout(cap);
      setTimeout(() => {
        const log = readShellLog(dirs.data, t0 - 1000);
        const pick = (src, levels) => log.filter((r) => r.src.startsWith(src) && levels.includes(r.level)).map((r) => r.msg);
        let shotBytes = 0;
        try { shotBytes = fs.statSync(shot).size; } catch { /* missing */ }
        resolve({
          view, exitCode: code, ms: Date.now() - t0, shot: shotBytes ? shot : null, shotBytes,
          renderer: { errors: pick('renderer', ['error']), warnings: pick('renderer', ['warn']) },
          engine: { errors: pick('engine', ['error']), warnings: pick('engine', ['warn']) },
          main: { errors: pick('main', ['error']), warnings: pick('main', ['warn']) },
          engineReady: log.some((r) => r.src === 'main' && /^engine ready/.test(r.msg)),
          portConnected: log.some((r) => r.src === 'main' && /^engine port connected/.test(r.msg)),
          engineStop: (log.filter((r) => r.src === 'main' && /^engine stop:/.test(r.msg)).pop() || {}).msg || null,
          stdoutTail: stdout.slice(-15),
        });
      }, 400);
    });
  });
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'axon-run-'));
  const dirs = { tmp, data: path.join(tmp, 'data'), userData: path.join(tmp, 'userdata'), out: o.out || fs.mkdtempSync(path.join(os.tmpdir(), 'axon-run-shots-')) };
  fs.mkdirSync(dirs.data, { recursive: true });
  fs.mkdirSync(dirs.out, { recursive: true });
  console.log(`[app-run] data ${dirs.data}`);
  console.log(`[app-run] output ${dirs.out}`);
  const results = [];
  for (const view of o.views) {
    process.stdout.write(`[app-run] ${view} ... `);
    const r = await runView(o, view, dirs);
    results.push(r);
    console.log(`${r.shot ? 'shot ' + Math.round(r.shotBytes / 1024) + ' KB' : 'NO SHOT'} · exit ${r.exitCode} · ${(r.ms / 1000).toFixed(1)} s · engine ${r.engineReady ? 'ready' : 'NOT READY'} · port ${r.portConnected ? 'ok' : 'NO'} · renderer errors ${r.renderer?.errors.length ?? '?'} · main errors ${r.main?.errors.length ?? '?'} · engine errors ${r.engine?.errors.length ?? '?'} · ${r.engineStop || ''}`);
    for (const e of (r.renderer?.errors || []).slice(0, 8)) console.log(`    renderer: ${e.slice(0, 300)}`);
    for (const e of (r.main?.errors || []).slice(0, 8)) console.log(`    main: ${e.slice(0, 300)}`);
    for (const e of (r.engine?.errors || []).slice(0, 8)) console.log(`    engine: ${e.slice(0, 300)}`);
  }
  const report = { t: new Date().toISOString(), options: { ...o, out: dirs.out }, results };
  fs.writeFileSync(path.join(dirs.out, 'report.json'), JSON.stringify(report, null, 2));
  if (!o.keep) {
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } catch (e) { console.error(`[app-run] cleanup error: ${e.message}`); }
    console.log(fs.existsSync(tmp) ? `[app-run] LEFTOVER temp folder: ${tmp}` : '[app-run] temp data folder removed');
  } else console.log(`[app-run] kept temp folder ${tmp}`);
  const hardFail = results.some((r) => !r.shot || r.exitCode !== 0);
  const softFail = results.some((r) => (r.renderer?.errors.length || 0) + (r.main?.errors.length || 0) > 0);
  process.exitCode = hardFail || (o.strict && softFail) ? 1 : 0;
}

if (require.main === module) main().catch((e) => { console.error(`[app-run] ${e.stack || e}`); process.exitCode = 2; });
module.exports = { parseArgs, readShellLog };

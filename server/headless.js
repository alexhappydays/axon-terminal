#!/usr/bin/env node
'use strict';
// AXIOM headless runner: the same trading engine as the desktop app, without Electron, for an always-on
// machine (a free cloud VM, a Raspberry Pi, a spare PC), so the desks keep running while your own
// computer is off or asleep.
//
//   node server/headless.js --data /srv/axiom/data --secrets /srv/axiom/secrets.env [--status-port 8787] [--no-meme]
//
// What runs: market data, the AI agents, the news trader, the memecoin desk (started automatically
// unless --no-meme), the stock swing desk, alerts (Telegram/Discord if their keys are set: that is how
// you see trades on your phone).
//
// PAPER ONLY, by design. Live trading needs your approval in a native dialog on your own computer, so
// this runner refuses to load any key that can move money (Solana hot wallet, Hyperliquid API wallets);
// without them no live order can be built. The desktop app keeps its own data folder and paper books.
//
// Secrets file: plain `name=value` lines, readable only by you (chmod 600; the runner refuses a file
// other users can read). Names are the same as in Settings › API keys: anthropic, cryptopanic, telegram,
// discord, x, alpacaKey, alpacaSecret, secContact, solRpc, jupiter, t212Key, t212Secret, databento.
//
// Status page: http://127.0.0.1:<port>/ on the server only (never exposed to the internet). Reach it
// from your computer with an SSH tunnel: ssh -L 8787:127.0.0.1:8787 you@server, then open
// http://localhost:8787 in a browser.
const fs = require('fs');
const path = require('path');
const http = require('http');
const { EventEmitter } = require('events');
const { runHost } = require('../engine/host');

const ALLOWED = new Set(['anthropic', 'cryptopanic', 'telegram', 'discord', 'x', 'alpacaKey', 'alpacaSecret', 'secContact', 'solRpc', 'jupiter', 't212Key', 't212Secret', 'databento']);
const REFUSED = new Set(['solWallet', 'hlAgentKey', 'hlAgentKeyTestnet']);

function parseArgs(argv) {
  const o = { data: process.env.AXON_DATA || path.join(process.cwd(), 'data'), secrets: null, statusPort: 8787, meme: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data') o.data = argv[++i];
    else if (a === '--secrets') o.secrets = argv[++i];
    else if (a === '--status-port') o.statusPort = Number(argv[++i]);
    else if (a === '--no-status') o.statusPort = 0;
    else if (a === '--no-meme') o.meme = false;
    else if (a === '--help' || a === '-h') o.help = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (o.statusPort && !(Number.isInteger(o.statusPort) && o.statusPort > 1023 && o.statusPort < 65536)) throw new Error('--status-port must be 1024-65535');
  return o;
}

/** name=value lines; # comments; refuses money-moving keys and files other users can read. */
function readSecrets(file, { platform = process.platform, stat = fs.statSync, read = fs.readFileSync } = {}) {
  if (!file) return { secrets: {}, refused: [], ignored: [] };
  const st = stat(file);
  if (platform !== 'win32' && (st.mode & 0o077)) throw new Error(`${file} can be read by other users: run  chmod 600 ${file}`);
  const secrets = {}, refused = [], ignored = [];
  for (const raw of String(read(file, 'utf8')).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) { ignored.push('(malformed line)'); continue; }
    const name = line.slice(0, i).trim(), value = line.slice(i + 1).trim().replace(/^(['"])(.*)\1$/, '$2');
    if (REFUSED.has(name)) { refused.push(name); continue; }
    if (!ALLOWED.has(name)) { ignored.push(name); continue; }
    if (value) secrets[name] = value;
  }
  return { secrets, refused, ignored };
}

/** A parentPort stand-in: the host's protocol (see engine/host.js) over an in-process channel. */
class Port extends EventEmitter {
  constructor() { super(); this.pending = new Map(); this.seq = 0; this.onEngine = () => {}; }
  postMessage(m) { this.onEngine(m); }                             // engine -> runner
  send(m) { setImmediate(() => this.emit('message', { data: m })); } // runner -> engine
  invoke(ch, arg, timeoutMs = 60000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`${ch}: timed out`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, t });
      this.send({ k: 'invoke', id, ch, arg });
    });
  }
  result(m) { const p = this.pending.get(m.id); if (!p) return; clearTimeout(p.t); this.pending.delete(m.id); if (m.ok) p.resolve(m.data); else p.reject(new Error(m.error)); }
}

const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const log = (level, msg) => process.stdout.write(`${ts()} ${level.toUpperCase().padEnd(5)} ${String(msg).replace(/\s+/g, ' ').slice(0, 1000)}\n`);

/** Small read-only summary of the desks, for the status page. */
async function summary(port) {
  const safe = async (ch) => { try { return await port.invoke(ch, undefined, 15000); } catch (e) { return { error: e.message }; } };
  const [meme, swing, night, trend] = await Promise.all([safe('meme:status'), safe('swing:status'), safe('overnight:status'), safe('trend:status')]);
  const mp = meme && meme.books && meme.books.paper;
  return {
    at: new Date().toISOString(), mode: 'headless, paper only',
    meme: meme.error ? meme : { running: meme.running, env: meme.env, tracked: meme.tracked, signals: (meme.candidates || []).filter((c) => c.pass).length, funnel: meme.funnel && { checked: meme.funnel.evaluated, signals: meme.funnel.passed }, equitySol: mp && mp.equitySol, open: mp && mp.positions && mp.positions.length, perf: meme.perf, adaptive: meme.adaptive && meme.adaptive.name },
    swing: swing.error ? swing : { lastScan: swing.lastScan && swing.lastScan.session, core: swing.books && { equity: swing.books.core.equity, positions: swing.books.core.positions.length }, small: swing.books && { equity: swing.books.small.equity, positions: swing.books.small.positions.length } },
    trend: trend.error ? trend : Object.fromEntries(Object.entries(trend.sleeves || {}).map(([k, v]) => [k, { enabled: v.cfg && v.cfg.enabled, equity: v.equity, positions: (v.positions || []).length, lastRebalance: v.lastRebal }])),
    overnight: night.error ? night : { enabled: night.cfg && night.cfg.enabled, holding: !!(night.paper && night.paper.pending), equity: night.paper && night.paper.cash, nights: night.paper && night.paper.nTrades, next: night.next && night.next.date, data: night.data && (night.data.error || 'ok') },
  };
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
function page(s) {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="15"><title>AXIOM headless</title>
<style>body{font:14px ui-monospace,monospace;background:#0b0d10;color:#d7dde4;margin:24px}h1{font-size:16px;color:#f5a623}pre{background:#13171c;padding:12px;border-radius:6px;white-space:pre-wrap}</style>
<h1>AXIOM headless · paper only · ${esc(s.at)}</h1><pre>${esc(JSON.stringify(s, null, 2))}</pre>`;
}

function startStatus(port, listenPort) {
  const srv = http.createServer(async (req, res) => {
    // Loopback only, GET only, no caching. Nothing here can change anything.
    if (req.method !== 'GET') { res.writeHead(405).end(); return; }
    const s = await summary(port);
    if (req.url === '/status.json') { res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(s)); return; }
    if (req.url !== '/') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" }).end(page(s));
  });
  srv.listen(listenPort, '127.0.0.1', () => log('info', `status page on http://127.0.0.1:${listenPort}/ (server only; use an SSH tunnel)`));
  return srv;
}

async function main(argv = process.argv.slice(2)) {
  const o = parseArgs(argv);
  if (o.help) { process.stdout.write(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 24).join('\n') + '\n'); return; }
  fs.mkdirSync(o.data, { recursive: true });
  const { secrets, refused, ignored } = readSecrets(o.secrets);
  if (refused.length) log('warn', `refused money-moving key(s) ${refused.join(', ')}: the headless runner is paper only`);
  if (ignored.length) log('warn', `ignored unknown secret name(s): ${ignored.join(', ')}`);
  log('info', `data ${o.data} · keys: ${Object.keys(secrets).join(', ') || 'none'}`);

  const port = new Port();
  let ready = false;
  port.onEngine = (m) => {
    if (m.k === 'result') port.result(m);
    else if (m.k === 'log') log(m.level, m.msg);
    else if (m.k === 'notify') log('note', `${m.title}: ${m.body}`);
    else if (m.k === 'fatal') log('error', `FATAL ${m.error}`);
    else if (m.k === 'ready') ready = true;
    else if (m.k === 'bye') log('info', `engine stopped (${m.reason})`);
  };
  runHost(port, { exit: (code) => process.exit(code) });
  port.send({ k: 'init', dataDir: o.data, secrets, userName: 'headless', env: { AXON_HEADLESS: '1' } });
  for (let i = 0; i < 600 && !ready; i++) await new Promise((r) => setTimeout(r, 100));
  if (!ready) throw new Error('engine did not become ready within 60 s');
  log('info', 'engine ready');
  if (o.meme) {
    try { await port.invoke('meme:config', { running: true }); log('info', 'memecoin desk started (paper)'); }
    catch (e) { log('warn', `memecoin desk: ${e.message}`); }
  }
  const srv = o.statusPort ? startStatus(port, o.statusPort) : null;
  const stop = (sig) => { log('info', `${sig}: stopping`); if (srv) srv.close(); port.send({ k: 'quit' }); setTimeout(() => process.exit(0), 12000).unref(); };
  process.on('SIGINT', () => stop('SIGINT'));
  process.on('SIGTERM', () => stop('SIGTERM'));
  // A short status line every 10 minutes, so the service log shows it is alive.
  setInterval(async () => { const s = await summary(port); log('info', `alive · meme ${s.meme.running ? 'running' : 'stopped'} ${s.meme.signals ?? 0} signals, ${s.meme.open ?? 0} open · news ${s.news.trades ?? 0} trades · swing last scan ${s.swing.lastScan || '—'}`); }, 600e3).unref();
  return { port, srv };
}

if (require.main === module) main().catch((e) => { log('error', e.message); process.exit(1); });

module.exports = { parseArgs, readSecrets, Port, summary, main, ALLOWED, REFUSED };

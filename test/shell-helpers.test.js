// main.js helpers: external URL filter, app-page sender check, crash/restart budgets, timeouts,
// secret redaction, error page escaping, packaging config and the app-run harness options.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');
const m = require('../main.js');

test('safeExternalUrl allows plain https only', () => {
  assert.equal(m.safeExternalUrl('https://www.coindesk.com/x?y=1#z'), 'https://www.coindesk.com/x?y=1#z');
  for (const u of ['http://a.com', 'file:///C:/x', 'javascript:alert(1)', 'https://u:p@a.com', 'https://', '', null, 5, 'https://' + 'a'.repeat(2100) + '.com', 'data:text/html,<b>x']) {
    assert.equal(m.safeExternalUrl(u), null, String(u).slice(0, 40));
  }
});

test('isAppPageUrl matches only the app index.html (query and hash ignored)', () => {
  const idx = path.join(__dirname, '..', 'renderer', 'index.html');
  const url = pathToFileURL(idx).href;
  assert.ok(m.isAppPageUrl(url, idx));
  assert.ok(m.isAppPageUrl(url + '?view=markets&skip=1', idx));
  assert.ok(m.isAppPageUrl(url + '#x', idx));
  if (process.platform === 'win32') assert.ok(m.isAppPageUrl(url.replace(/^file:\/\/\/(\w)/, (s, d) => `file:///${d.toLowerCase()}`), idx));
  assert.ok(!m.isAppPageUrl(pathToFileURL(path.join(__dirname, '..', 'renderer', 'other.html')).href, idx));
  assert.ok(!m.isAppPageUrl(pathToFileURL(path.join(__dirname, 'harness', 'chart.html')).href, idx));
  assert.ok(!m.isAppPageUrl('data:text/html,hi', idx));
  assert.ok(!m.isAppPageUrl('https://example.com/renderer/index.html', idx));
  assert.ok(!m.isAppPageUrl(undefined, idx));
});

test('RateWindow: 3 renderer reloads per 5 min, then refuse; window slides', () => {
  const w = new m.RateWindow(3, 5 * 60e3);
  const t = 1_000_000;
  assert.equal(w.hit(t), true);
  assert.equal(w.hit(t + 1000), true);
  assert.equal(w.hit(t + 2000), true);
  assert.equal(w.hit(t + 3000), false);
  assert.equal(w.count(t + 3000), 4);
  assert.equal(w.count(t + 5 * 60e3 + 2500), 1);   // the first three have aged out
  assert.equal(w.hit(t + 5 * 60e3 + 3500), true);
});

test('engine restarts: max 5 per 10 min with 1-16 s backoff', () => {
  const w = new m.RateWindow(5, 10 * 60e3);
  const t = 5_000_000;
  const delays = [];
  for (let i = 0; i < 5; i++) { assert.equal(w.hit(t + i * 1000), true); delays.push(m.restartDelayMs(w.count(t + i * 1000))); }
  assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000]);
  assert.equal(w.hit(t + 6000), false, 'sixth crash inside 10 minutes gives up');
  assert.equal(m.restartDelayMs(20), 30000, 'capped');
});

test('invoke timeouts: long research jobs get hours, ordinary calls under a minute', () => {
  assert.ok(m.invokeTimeoutMs('backtest') >= 3600e3);
  assert.ok(m.invokeTimeoutMs('model:train') >= 3600e3);
  assert.ok(m.invokeTimeoutMs('ask') >= 5 * 60e3);
  assert.ok(m.invokeTimeoutMs('ui:get') <= 60e3);
  assert.ok(m.invokeTimeoutMs('chart:history') >= 60e3);
});

test('redact removes known secret values and common token shapes', () => {
  const s = m.redact('key=sk-ant-api03-abcdefghijklmnop and MYSECRETVALUE and https://discord.com/api/webhooks/123/tok-en and bot123456:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA Bearer abcdefghijklmnopqrstu', ['MYSECRETVALUE']);
  assert.ok(!s.includes('abcdefghijklmnop'));
  assert.ok(!s.includes('MYSECRETVALUE'));
  assert.ok(!s.includes('tok-en'));
  assert.ok(!s.includes('AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'));
  assert.ok(!s.includes('abcdefghijklmnopqrstu'));
  assert.equal(m.redact('BTC 51712.0 at 20:00', ['ab']), 'BTC 51712.0 at 20:00', 'short values are not used as patterns');
  assert.equal(m.redact(undefined), '');
});

test('error page escapes every dynamic value and runs no script', () => {
  const html = m.errorPageHtml({ crashes: 4, windowMin: 5, reason: '<img src=x onerror=alert(1)>', engineState: '"running"' });
  assert.ok(!html.includes('<img'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('&quot;running&quot;'));
  assert.ok(!/<script/i.test(html));
  assert.match(html, /default-src 'none'/);
});

test('package.json scripts, Electron 45 and fuses tooling', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.main, 'main.js');
  assert.equal(pkg.scripts.start, 'electron .');
  assert.equal(pkg.scripts.test, 'node --test test/*.test.js test/*.test.mjs');
  assert.equal(pkg.scripts.package, 'node scripts/package.js');
  assert.match(pkg.devDependencies.electron, /^\^?45\./);
  assert.ok(pkg.devDependencies['@electron/fuses']);
  assert.ok(pkg.devDependencies['@electron/packager']);
  const installed = require('../node_modules/electron/package.json').version;
  assert.match(installed, /^45\./);
});

test('packaging script: output build/, never dist/ or release/; fuses as required', () => {
  const p = require('../scripts/package.js');
  assert.equal(path.basename(p.OUT_DIR), 'build');
  assert.ok(p.IGNORE.some((re) => re.test('/dist')) && p.IGNORE.some((re) => re.test('/release/x')) && p.IGNORE.some((re) => re.test('/test/a.js')));
  assert.ok(p.IGNORE.some((re) => re.test('/build')));
  assert.ok(!p.IGNORE.some((re) => re.test('/renderer/index.html')) && !p.IGNORE.some((re) => re.test('/engine/host.js')) && !p.IGNORE.some((re) => re.test('/main.js')));
  const { FuseV1Options } = require('@electron/fuses');
  const f = p.FUSES;
  assert.equal(f[FuseV1Options.RunAsNode], false);
  assert.equal(f[FuseV1Options.EnableNodeOptionsEnvironmentVariable], false);
  assert.equal(f[FuseV1Options.EnableNodeCliInspectArguments], false);
  assert.equal(f[FuseV1Options.OnlyLoadAppFromAsar], true);
  assert.equal(f[FuseV1Options.EnableEmbeddedAsarIntegrityValidation], true);
  assert.equal(f[FuseV1Options.EnableCookieEncryption], true);
  assert.throws(() => p.assertOutDir(path.join(__dirname, '..', 'dist')), /refusing/);
  assert.throws(() => p.assertOutDir(path.join(__dirname, '..', 'release')), /refusing/);
});

test('app-run harness option parsing', () => {
  const { parseArgs } = require('./harness/app-run.js');
  const o = parseArgs(['--views', 'terminal,markets', '--delay', '12000', '--strict']);
  assert.deepEqual(o.views, ['terminal', 'markets']);
  assert.equal(o.delay, 12000);
  assert.equal(o.strict, true);
  assert.throws(() => parseArgs(['--views', '../x']), /bad view/);
  assert.throws(() => parseArgs(['--delay', '10']), /delay/);
  assert.throws(() => parseArgs(['--nope']), /unknown option/);
});

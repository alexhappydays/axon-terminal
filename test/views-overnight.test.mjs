// NT · OVERNIGHT view: helpers, registration, CLAUDE.md renderer rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pct, usd, until, cycle, FIELDS } from '../renderer/views/overnight.js';

test('helpers never invent values', () => {
  assert.equal(pct(null), '—'); assert.equal(usd(NaN), '—'); assert.equal(pct(1.234), '+1.23%'); assert.equal(usd(-1234.5, 2), '−$1,234.50');
  assert.equal(until(NaN, 0), '—');
  assert.equal(until(3 * 3600e3 + 12 * 60e3, 0), '3h 12m'); assert.equal(until(245e3, 0), '4m 05s'); assert.equal(until(0, 5000), '0m 00s');
});

test('cycle: day part then night part, now marker clamped', () => {
  const next = { closeMs: 10 * 3600e3, openMs: 27.5 * 3600e3 };
  const c = cycle(next, 5 * 3600e3, 3.5 * 3600e3);
  assert.equal(c.phase, 'day'); assert.ok(c.dayFrac > 0.25 && c.dayFrac < 0.3); assert.ok(c.nowFrac > 0 && c.nowFrac < c.dayFrac);
  assert.equal(cycle(next, 20 * 3600e3, 3.5 * 3600e3).phase, 'night');
  assert.equal(cycle(next, 99 * 3600e3, 3.5 * 3600e3).nowFrac, 1);
  assert.equal(cycle(null, 0), null);
});

test('settings fields mirror the engine bounds: 2x leverage, $6,000 cap', () => {
  assert.equal(FIELDS.find((f) => f[0] === 'lev')[4], 2);
  assert.equal(FIELDS.find((f) => f[0] === 'capUsd')[4], 6000);
  for (const f of FIELDS) assert.ok(f[3] < f[4]);
});

test('registered with a container, STOCKS mode, NT command; inputs only in mount; push listener at module load', () => {
  const app = fs.readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../renderer/index.html', import.meta.url), 'utf8');
  assert.match(app, /\['overnight', '\.\/views\/overnight\.js'/);
  assert.match(html, /id="view-overnight"/);
  assert.match(fs.readFileSync(new URL('../renderer/ui/mode.js', import.meta.url), 'utf8'), /overnight: 'STOCKS'/);
  assert.match(fs.readFileSync(new URL('../renderer/ui/keys.js', import.meta.url), 'utf8'), /code: 'NT'/);
  const src = fs.readFileSync(new URL('../renderer/views/overnight.js', import.meta.url), 'utf8');
  const render = src.slice(src.indexOf('\nfunction render()'));
  const mount = src.slice(src.indexOf('\nfunction mount('), src.indexOf('\nconst schedule'));
  assert.ok(!/h\('input|h\('select|h\('textarea/.test(render));
  assert.ok(/h\('input/.test(mount) && /h\('select/.test(mount));
  assert.ok(!/bus\.on\(/.test(mount));
  assert.ok(!/style: `/.test(src), 'styles set through CSSOM objects');
});

test('channels: preload allowlist, main validators and engine handlers agree', () => {
  const pre = fs.readFileSync(new URL('../preload.js', import.meta.url), 'utf8');
  const main = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8');
  const ipc = fs.readFileSync(new URL('../engine/ipc.js', import.meta.url), 'utf8');
  for (const ch of ['overnight:status', 'overnight:config', 'overnight:approve', 'ibkr:status', 'ibkr:validate']) {
    assert.ok(pre.includes(`'${ch}'`), `preload ${ch}`); assert.ok(main.includes(`'${ch}': (a)`), `main ${ch}`); assert.ok(ipc.includes(`'${ch}':`), `ipc ${ch}`);
  }
  // Live actions need the native confirmation in main.
  assert.match(main, /ch === 'overnight:config' && arg\.mode === 'live' && !\(await confirmLive/);
  assert.match(main, /ch === 'overnight:approve' && arg\.approve === true/);
});

// TREND view: helpers, registration, CLAUDE.md renderer rules, channel wiring.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pct, usd, until, sleeveRet, SETTINGS } from '../renderer/views/trend.js';

test('helpers never invent values', () => {
  assert.equal(pct(null), '—'); assert.equal(usd(undefined), '—'); assert.equal(pct(12.34), '+12.3%');
  assert.equal(sleeveRet({ equity: null, start: 100 }), null); assert.equal(sleeveRet({ equity: 110, start: 100 }).toFixed(6), '10.000000');
  assert.equal(until(NaN, 0), '—'); assert.equal(until(3725e3, 0), '1h 02m');
  assert.equal(SETTINGS.find((s) => s[0] === 'maxGross')[4], 3);
});

test('registered with a container, CRYPTO mode, TREND command; inputs only in mount; push listener at load; channels wired', () => {
  const app = fs.readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../renderer/index.html', import.meta.url), 'utf8');
  assert.match(app, /\['trend', '\.\/views\/trend\.js'/);
  assert.match(html, /id="view-trend"/);
  assert.match(fs.readFileSync(new URL('../renderer/ui/mode.js', import.meta.url), 'utf8'), /trend: 'CRYPTO'/);
  assert.match(fs.readFileSync(new URL('../renderer/ui/keys.js', import.meta.url), 'utf8'), /code: 'TREND'/);
  const src = fs.readFileSync(new URL('../renderer/views/trend.js', import.meta.url), 'utf8');
  const render = src.slice(src.indexOf('\nfunction render()'));
  const mount = src.slice(src.indexOf('\nfunction mount('), src.indexOf('\nconst schedule'));
  assert.ok(!/h\('input|h\('select|h\('textarea/.test(render));
  assert.ok(/h\('input/.test(mount));
  assert.ok(!/bus\.on\(/.test(mount));
  assert.ok(!/style: `/.test(src));
  const pre = fs.readFileSync(new URL('../preload.js', import.meta.url), 'utf8');
  const main = fs.readFileSync(new URL('../main.js', import.meta.url), 'utf8');
  const ipc = fs.readFileSync(new URL('../engine/ipc.js', import.meta.url), 'utf8');
  for (const ch of ['trend:status', 'trend:config']) { assert.ok(pre.includes(`'${ch}'`)); assert.ok(main.includes(`'${ch}': (a)`)); assert.ok(ipc.includes(`'${ch}':`)); }
});

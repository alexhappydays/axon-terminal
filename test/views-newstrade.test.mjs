// NEWS TRADER view: helpers, registration, CLAUDE.md renderer rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { pct, usd, readText, FIELDS, STAGE } from '../renderer/views/newstrade.js';

test('helpers never invent values', () => {
  assert.equal(pct(null), '—'); assert.equal(usd(NaN), '—'); assert.equal(pct(0.5), '+0.50%');
  assert.equal(readText(null), '—');
  assert.equal(readText({ novelty: 'new', coins: [{ coin: 'SOL', direction: 'up', magnitude: 'large', confidence: 0.9 }, { coin: 'BTC', direction: 'none', magnitude: 'small', confidence: 0.2 }] }), 'SOL ▲ large 0.90');
  assert.match(readText({ novelty: 'recap', coins: [] }), /no direction \(recap\)/);
  for (const s of ['queued', 'analysing', 'watching', 'traded', 'rejected', 'expired', 'error', 'filtered', 'no-trade']) assert.ok(STAGE[s]);
});

test('leverage field cannot exceed 3x and every field has engine bounds', () => {
  const lev = FIELDS.find((f) => f[0] === 'maxLev');
  assert.equal(lev[4], 3);
  for (const f of FIELDS) assert.ok(f[3] < f[4]);
});

test('registered with a container, CRYPTO mode, commands; inputs only in mount; push listener at module load', () => {
  const app = fs.readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../renderer/index.html', import.meta.url), 'utf8');
  assert.match(app, /\['newstrade', '\.\/views\/newstrade\.js'/);
  assert.match(html, /id="view-newstrade"/);
  assert.match(fs.readFileSync(new URL('../renderer/ui/mode.js', import.meta.url), 'utf8'), /newstrade: 'CRYPTO'/);
  assert.match(fs.readFileSync(new URL('../renderer/ui/keys.js', import.meta.url), 'utf8'), /code: 'NT'/);
  const src = fs.readFileSync(new URL('../renderer/views/newstrade.js', import.meta.url), 'utf8');
  const render = src.slice(src.indexOf('\nfunction render()'));
  const mount = src.slice(src.indexOf('\nfunction mount('), src.indexOf('\nconst schedule'));
  assert.ok(!/h\('input|h\('select|h\('textarea/.test(render));
  assert.ok(/h\('input/.test(mount));
  assert.ok(!/bus\.on\(/.test(mount));
});

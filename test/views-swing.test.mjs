// STOCK BOT view: pure helpers, shell registration, and the CLAUDE.md renderer rules.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { usd, sUsd, pct, signCls, perfLine, FIELDS, BOOK_LABEL } from '../renderer/views/swing.js';

test('formatting never invents a value: missing stays a dash', () => {
  for (const f of [usd, sUsd, pct]) { assert.equal(f(null), '—'); assert.equal(f(NaN), '—'); }
  assert.equal(usd(1234.5), '$1,234.50'); assert.equal(usd(-5, 0), '−$5');
  assert.equal(sUsd(12), '+$12.00'); assert.equal(sUsd(-0.5), '−$0.50'); assert.equal(sUsd(0), '$0.00');
  assert.equal(pct(0.0123), '+1.2%'); assert.equal(pct(-0.2, 0), '-20%');
  assert.equal(signCls(2), 'up'); assert.equal(signCls(-2), 'dn');
  assert.equal(perfLine({ trades: 0 }), 'no closed trades yet');
  assert.match(perfLine({ trades: 3, winRate: 2 / 3, pf: 1.5, net: 40 }), /3 trades · win 67% · PF 1.50 · net \+\$40/);
});

test('editable fields match the engine bounds', async () => {
  const { BOUNDS } = await import('../engine/stocks/swing/risk.js');
  for (const [key, , , min, max] of FIELDS) { assert.ok(BOUNDS[key], `${key} has engine bounds`); assert.deepEqual([min, max], BOUNDS[key], `${key} bounds`); }
  assert.ok(BOOK_LABEL.core && BOOK_LABEL.small);
});

test('registered in the shell with a container, STOCKS mode and commands', () => {
  const app = fs.readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../renderer/index.html', import.meta.url), 'utf8');
  assert.match(app, /\['swing', '\.\/views\/swing\.js', 'STOCK BOT', ''\]/);
  assert.match(html, /<section class="view" id="view-swing"/);
  assert.match(fs.readFileSync(new URL('../renderer/ui/mode.js', import.meta.url), 'utf8'), /swing: 'STOCKS'/);
  assert.match(fs.readFileSync(new URL('../renderer/ui/keys.js', import.meta.url), 'utf8'), /code: 'SWING'/);
});

test('renderer rules: inputs are built in mount only, the push listener is at module load', () => {
  const src = fs.readFileSync(new URL('../renderer/views/swing.js', import.meta.url), 'utf8');
  const render = src.slice(src.indexOf('\nfunction render()'));
  const mount = src.slice(src.indexOf('\nfunction mount('), src.indexOf('\nconst schedule'));
  assert.ok(!/h\('input|h\('select|h\('textarea/.test(render), 'render() must not create inputs (they would lose focus on every refresh)');
  assert.ok(/h\('input/.test(mount), 'inputs are created in mount()');
  assert.ok(!/bus\.on\(/.test(mount), 'bus subscription is not inside mount()');
  assert.match(src.slice(0, src.indexOf('\nfunction mount(')), /bus\.on\('swing'/);
});

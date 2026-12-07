// MEMECOINS view: pure helpers (formatting, sorting, links) and registration in the shell.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fmtSol, fmtSignedSol, fmtUsdShort, fmtPx, fmtChg, fmtDur, signCls, sortCandidates, solscan, perfLine, FIELDS, STAGE_CLS } from '../renderer/views/meme.js';

test('formatting never invents a value: missing stays a dash', () => {
  for (const f of [fmtSol, fmtSignedSol, fmtUsdShort, fmtPx, fmtChg]) { assert.equal(f(null), '—'); assert.equal(f(NaN), '—'); }
  assert.equal(fmtSignedSol(0.12345), '+0.1235'); assert.equal(fmtSignedSol(-0.5, 2), '−0.50');
  assert.equal(fmtUsdShort(1234567), '$1.23M'); assert.equal(fmtUsdShort(950), '$950');
  assert.equal(fmtPx(0.000012345), '1.23e-5'); assert.equal(fmtPx(0.0012345), '0.001234'); assert.equal(fmtPx(2.5), '2.5000');
  assert.equal(fmtChg(3.14), '+3.1%'); assert.equal(fmtDur(90e3), '2m');
  assert.equal(signCls(1), 'up'); assert.equal(signCls(-1), 'dn'); assert.equal(signCls(0), '');
});

test('sorting keeps missing values last in both directions', () => {
  const rows = [{ s: 2 }, { s: null }, { s: 5 }, { s: 1 }];
  assert.deepEqual(sortCandidates(rows, 's', -1).map((r) => r.s), [5, 2, 1, null]);
  assert.deepEqual(sortCandidates(rows, 's', 1).map((r) => r.s), [1, 2, 5, null]);
  assert.equal(sortCandidates(rows, null, 1), rows);
});

test('solscan links only for real signatures; perf line handles no trades', () => {
  assert.equal(solscan('5'.repeat(88)), `https://solscan.io/tx/${'5'.repeat(88)}`);
  assert.equal(solscan('javascript:alert(1)'), null); assert.equal(solscan(null), null);
  assert.equal(perfLine({ trades: 0 }), 'no closed trades yet');
  assert.match(perfLine({ trades: 4, winRate: 0.5, pf: 1.5, expectancySol: 0.01, maxDdSol: 0.02 }), /4 trades · win 50% · PF 1.50/);
  assert.ok(FIELDS.every((f) => f.length === 7 && f[4] < f[5]));
  assert.ok(['SIGNAL', 'UNSAFE', 'PROPOSED', 'HOLDING'].every((k) => STAGE_CLS[k]));
});

test('view is registered in the shell: module list, CRYPTO mode, command line', () => {
  const app = fs.readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8');
  assert.match(app, /\['meme', '\.\/views\/meme\.js', 'MEMECOINS', ''\]/);
  assert.match(fs.readFileSync(new URL('../renderer/ui/mode.js', import.meta.url), 'utf8'), /meme: 'CRYPTO'/);
  assert.match(fs.readFileSync(new URL('../renderer/ui/keys.js', import.meta.url), 'utf8'), /code: 'MEME'/);
});

test('every registered view module has its container in index.html (regression: MEME view not available)', () => {
  const app = fs.readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../renderer/index.html', import.meta.url), 'utf8');
  const ids = [...app.matchAll(/\['([a-z]+)', '\.\/views\//g)].map((m) => m[1]);
  assert.ok(ids.includes('meme'));
  for (const id of ids) assert.match(html, new RegExp(`id="view-${id}"`), `index.html is missing <section id="view-${id}">`);
});

// Stock watchlist editing: list helpers, and the regression where the panel's periodic refresh
// rebuilt the edit box (losing focus and anything typed), so the watchlist could not be saved.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { normalizeList, addToList, removeFromList } from '../renderer/views/stocks.js';

test('list helpers: uppercase, dedupe, any separator; add and remove', () => {
  assert.deepEqual(normalizeList(' spy,,qqq; aapl  spy '), ['SPY', 'QQQ', 'AAPL']);
  assert.deepEqual(addToList(['AAPL'], 'tsla, pltr aapl'), ['AAPL', 'TSLA', 'PLTR']);
  assert.deepEqual(removeFromList(['A', 'B', 'C'], 'B'), ['A', 'C']);
  assert.deepEqual(normalizeList(''), []);
});

test('regression: renderStocks never rebuilds the watchlist inputs', () => {
  const src = fs.readFileSync(new URL('../renderer/views/stocks.js', import.meta.url), 'utf8');
  const render = src.slice(src.indexOf('export function renderStocks'));
  const body = render.slice(0, render.indexOf('\nfunction ') > 0 ? render.indexOf('\nfunction ') : undefined);
  assert.ok(!/h\('input'/.test(body.slice(0, body.indexOf('const b = st.book;'))), 'the watchlist part of renderStocks must not create inputs');
  assert.match(src, /function buildWatchEditor\(\)/);
  assert.match(src, /document\.activeElement !== E\.wlIn/, 'the bulk box is only refreshed when not being edited');
});

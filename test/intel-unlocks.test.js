// Unlock calendar on DefiLlama emissions datasets recorded 2026-12-03 (trimmed to ±60 days around capture).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('../engine/net/http');
const U = require('../engine/intel/unlocks');

const fx = (n) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', `intel-${n}.json`), 'utf8'));
const HYPE = fx('emissions-hype'), ARB = fx('emissions-arb'), SUI = fx('emissions-sui');
const NOW = ARB.capturedAt;
const DAY = 86400e3;

test('HYPE is mapped', () => assert.equal(U.UNLOCK_SLUGS.HYPE, 'hyperliquid'));

test('analyzeEmissions: only future days, sums match the documented series', () => {
  const a = U.analyzeEmissions(ARB.body, NOW, 30);
  assert.ok(a.daily.length > 0);
  assert.ok(a.daily.every((d) => d.t > NOW && d.t <= NOW + 30 * DAY && d.tokens > 0));
  // Recompute one day directly from the raw sections.
  const d0 = a.daily[0];
  let expect = 0;
  for (const s of ARB.body.documentedData.data) {
    const i = s.data.findIndex((p) => p.timestamp * 1000 === d0.t);
    if (i > 0 && s.data[i].unlocked > s.data[i - 1].unlocked) expect += s.data[i].unlocked - s.data[i - 1].unlocked;
  }
  assert.ok(Math.abs(d0.tokens - expect) < 1e-6);
  assert.ok(a.documentedNow > 0);
  assert.throws(() => U.analyzeEmissions({}, NOW), /no documentedData/);
});

test('HYPE: no documented upcoming unlocks is reported as such, with the schedule end and TBD supply', () => {
  const a = U.analyzeEmissions(HYPE.body, NOW, 31);
  const r = U.summarize('HYPE', 'hyperliquid', a, NOW, null);
  if (r.none) {
    assert.match(r.note, /No documented unlocks in the next 30 days/);
    if (a.tbdTokens) assert.match(r.note, /TBD/);
    assert.equal(r.pct30, 0);
  } else {
    assert.ok(r.tokens30 > 0); // if DefiLlama documented some, they are reported normally
  }
});

test('summarize: past days dropped as time passes; denominator basis stated', () => {
  const a = U.analyzeEmissions(ARB.body, NOW, 31);
  const r0 = U.summarize('ARB', 'arbitrum-foundation', a, NOW, null);
  assert.match(r0.denominator.basis, /DefiLlama-documented/);
  assert.ok(Math.abs(r0.pct30 - (r0.tokens30 / a.documentedNow) * 100) < 1e-9);
  const later = U.summarize('ARB', 'arbitrum-foundation', a, NOW + 15 * DAY, null);
  assert.ok(later.days.every((d) => d.t > NOW + 15 * DAY));
  assert.ok(later.days.length < r0.days.length);
  const withCg = U.summarize('ARB', 'arbitrum-foundation', a, NOW, { value: 5e9, src: 'CoinGecko circulating supply' });
  assert.equal(withCg.denominator.basis, 'CoinGecko circulating supply');
  assert.ok(Math.abs(withCg.pct30 - (withCg.tokens30 / 5e9) * 100) < 1e-9);
  assert.ok(withCg.cliffT > NOW);
});

test('summarize: the window is exactly horizonDays even though the analysis carries a day of slack', () => {
  const a = U.analyzeEmissions(ARB.body, NOW, 31); // as runOnce analyses it
  const r = U.summarize('ARB', 'arbitrum-foundation', a, NOW, null, 30);
  assert.ok(r.days.every((d) => d.t > NOW && d.t <= NOW + 30 * DAY));
  const exact = U.analyzeEmissions(ARB.body, NOW, 30).daily.reduce((s, d) => s + d.tokens, 0);
  assert.ok(Math.abs(r.tokens30 - exact) < 1e-6, `tokens30 ${r.tokens30} vs 30-day ${exact}`);
  assert.ok(r.events.every((e) => e.t <= NOW + 30 * DAY));
  // A schedule with an unlock on day 30.5 only: not in a 30-day window.
  const synthetic = { daily: [{ t: NOW + 30.5 * DAY, tokens: 1000, sections: [] }], events: [], documentedNow: 1e6, docEnd: NOW + 400 * DAY, tbdTokens: null, geckoId: null };
  const none = U.summarize('X', 'x', synthetic, NOW, null, 30);
  assert.equal(none.none, true);
  assert.match(none.note, /next 30 days/);
});

test('Unlocks.runOnce: per-dataset failures reported; successes cached; view never shows past days', async (t) => {
  const saved = http.getJson;
  t.after(() => { http.getJson = saved; });
  const bodies = { 'hyperliquid': HYPE.body, 'arbitrum-foundation': ARB.body, 'sui-foundation': SUI.body };
  http.getJson = async (url) => {
    const slug = url.split('/').pop();
    if (bodies[slug]) return bodies[slug];
    throw new http.HttpError('defillama-datasets.llama.fi: HTTP 404', { status: 404 });
  };
  const logs = [];
  const u = new U.Unlocks({ spacingMs: 0, slugs: { HYPE: 'hyperliquid', ARB: 'arbitrum-foundation', SUI: 'sui-foundation', XYZ: 'missing-slug' },
    getAssets: () => ['HYPE', 'ARB', 'SUI'], getCirculating: (coin) => (coin === 'SUI' ? { value: 3.5e9, src: 'CoinGecko circulating supply' } : null), log: (l, m) => logs.push(m) });
  const realNow = Date.now;
  Date.now = () => NOW; // the fixtures are trimmed to ±60 days around capture
  t.after(() => { Date.now = realNow; });
  await u.runOnce(NOW);
  const v = u.view(NOW);
  assert.deepEqual(v.failed.map((f) => f.coin), ['XYZ']);
  assert.match(v.failed[0].error, /404/);
  assert.ok(logs.some((m) => /1\/4 dataset\(s\) failed/.test(m)));
  const coins = v.events.map((e) => e.coin);
  assert.deepEqual(coins.slice().sort(), ['ARB', 'HYPE', 'SUI']);
  const sui = v.events.find((e) => e.coin === 'SUI');
  if (!sui.none) assert.equal(sui.denominator.basis, 'CoinGecko circulating supply');
  assert.ok(v.events.every((e) => e.onHyperliquid === true));
  assert.ok(v.events.every((e) => e.days.every((d) => d.t > NOW)));
  // Rows with upcoming unlocks come before "none" rows.
  const firstNone = v.events.findIndex((e) => e.none);
  if (firstNone >= 0) assert.ok(v.events.slice(firstNone).every((e) => e.none));
});

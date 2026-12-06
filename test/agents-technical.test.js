'use strict';
// Runs A04 on real Hyperliquid candleSnapshot rows recorded 2026-12-03 (test/fixtures/agents-hl-candles.json:
// BTC, ETH, kPEPE x 1h/4h/1d, 501 rows each; the last row of every series is the still-forming bar).
const test = require('node:test');
const assert = require('node:assert/strict');
const ti = require('technicalindicators');
const T = require('../engine/technical');
const fx = require('./fixtures/agents-hl-candles.json');

const NOW = fx.recordedAt;
const COINS = Object.keys(fx.coins);
const close = (a, b, rel = 1e-9) => Math.abs(a - b) <= rel * Math.max(1, Math.abs(a), Math.abs(b));

test('fixture is real recorded data with a forming last bar', () => {
  assert.equal(fx.source, 'Hyperliquid POST /info candleSnapshot');
  for (const c of COINS) for (const tf of ['1h', '4h', '1d']) {
    const rows = fx.coins[c][tf];
    assert.ok(rows.length >= 500, `${c} ${tf}`);
    const last = rows[rows.length - 1];
    assert.ok(last.T >= NOW - 1000 || last.t + T.TF_MS[tf] > NOW, `${c} ${tf} last bar should be forming at record time`);
  }
});

test('closedBars drops the forming bar, flagged or not, and normalises string prices', () => {
  const raw = fx.coins.BTC['1h'];
  const bars = T.closedBars(raw, '1h', NOW);
  assert.equal(bars.length, raw.length - 1);
  assert.equal(typeof bars[0].c, 'number');
  const flagged = raw.map((r, i) => ({ ...r, closed: i < raw.length - 1 }));
  assert.equal(T.closedBars(flagged, '1h', Number.MAX_SAFE_INTEGER).length, raw.length - 1, 'closed:false is dropped even when its time has passed');
  const dup = [...raw.slice(0, 10), ...raw.slice(5, 10)];
  assert.equal(T.closedBars(dup, '1h', NOW).length, 10, 'duplicate open times are removed');
});

test('local indicators match technicalindicators on real BTC 1h closes', () => {
  const bars = T.closedBars(fx.coins.BTC['1h'], '1h', NOW);
  const closes = bars.map((b) => b.c);
  const tail = (arr, n) => arr.slice(-n);

  const e = T.ema(closes, 20), te = ti.EMA.calculate({ period: 20, values: closes });
  tail(e, 200).forEach((v, i) => assert.ok(close(v, tail(te, 200)[i]), `ema ${i}`));

  const r = T.rsi(closes, 14), tr = ti.RSI.calculate({ period: 14, values: closes });
  // technicalindicators rounds RSI to 2 decimals.
  tail(r, 200).forEach((v, i) => assert.ok(Math.abs(v - tail(tr, 200)[i]) <= 0.006, `rsi ${i}: ${v} vs ${tail(tr, 200)[i]}`));

  const m = T.macd(closes), tm = ti.MACD.calculate({ values: closes, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, SimpleMAOscillator: false, SimpleMASignal: false });
  tail(m.hist, 200).forEach((v, i) => assert.ok(close(v, tail(tm, 200)[i].histogram, 1e-7), `macd hist ${i}`));

  const a = T.atr(bars, 14), ta = ti.ATR.calculate({ period: 14, high: bars.map((b) => b.h), low: bars.map((b) => b.l), close: closes });
  tail(a, 100).forEach((v, i) => assert.ok(close(v, tail(ta, 100)[i], 1e-6), `atr ${i}: ${v} vs ${tail(ta, 100)[i]}`));
});

test('swing pivots are true local extremes on real bars', () => {
  for (const c of COINS) {
    const bars = T.closedBars(fx.coins[c]['4h'], '4h', NOW);
    const piv = T.pivots(bars, 3);
    assert.ok(piv.length > 20, `${c} pivots ${piv.length}`);
    for (const p of piv) {
      for (let j = p.i - 3; j <= p.i + 3; j++) {
        if (j === p.i) continue;
        if (p.type === 'high') assert.ok(bars[p.i].h >= bars[j].h);
        else assert.ok(bars[p.i].l <= bars[j].l);
      }
      assert.ok(p.i <= bars.length - 4, 'only confirmed pivots (3 bars to the right)');
    }
  }
});

test('analyze returns the contract shape with consistent levels and hypotheses', () => {
  for (const c of COINS) {
    const r = T.analyze(c, fx.coins[c], { now: NOW });
    assert.equal(r.asset, c);
    for (const tf of ['1h', '4h', '1d']) {
      assert.ok(['up', 'down', 'range'].includes(r.trend[tf]), `${c} ${tf} trend`);
      assert.equal(r.coverage[tf].closedBars, 500);
    }
    assert.ok(r.levels.length > 0);
    for (const l of r.levels) {
      assert.ok(l.price > 0 && Number.isFinite(l.price));
      assert.ok(['support', 'resistance'].includes(l.kind));
      assert.equal(l.kind, l.price < r.ref.price ? 'support' : 'resistance');
      assert.ok(Number.isInteger(l.touches) && l.touches >= 1);
      assert.ok(l.strength >= 0 && l.strength <= 1);
      assert.ok(['1h', '4h', '1d'].includes(l.tf));
    }
    for (const b of r.breakouts) {
      assert.ok(['up', 'down'].includes(b.dir));
      assert.equal(typeof b.volumeConfirmed, 'boolean');
      assert.ok(b.t <= NOW);
      if (b.dir === 'up') assert.ok(b.close > b.level); else assert.ok(b.close < b.level);
    }
    for (const h of r.hypotheses) {
      assert.equal(h.asset, c);
      assert.ok(['long', 'short'].includes(h.dir));
      assert.ok(h.entry.low <= h.entry.high);
      assert.ok(h.targets.length >= 1);
      if (h.dir === 'long') {
        assert.ok(h.invalidation.price < h.entry.low && h.targets[0] > h.entry.high);
        assert.match(h.invalidation.rule, /close below/);
      } else {
        assert.ok(h.invalidation.price > h.entry.high && h.targets[0] < h.entry.low);
        assert.match(h.invalidation.rule, /close above/);
      }
      const mid = (h.entry.low + h.entry.high) / 2;
      const rr = Math.abs(h.targets[0] - mid) / Math.abs(mid - h.invalidation.price);
      assert.ok(Math.abs(rr - h.rr) < 0.02, `${c} rr ${rr} vs ${h.rr}`);
      assert.ok(h.rr >= 1);
      assert.ok(h.confidence >= 0.05 && h.confidence <= 0.85);
      assert.ok(h.evidence.length >= 5 && h.evidence.every((e) => typeof e === 'string' && e.length > 0));
    }
    assert.match(r.method, /closed bars only/);
    assert.match(r.method, /not a calibrated probability/);
  }
});

test('analysis of the recorded sell-off is what the data shows', () => {
  // On 2026-12-03 BTC traded ~51.3k after falling from ~59k: every timeframe in a downtrend.
  const r = T.analyze('BTC', fx.coins.BTC, { now: NOW });
  assert.deepEqual(r.trend, { '1h': 'down', '4h': 'down', '1d': 'down' });
  assert.equal(r.ref.price, 51334);
  assert.equal(r.ref.tf, '1h');
  assert.ok(r.hypotheses.length >= 1);
  assert.ok(r.hypotheses.every((h) => h.dir === 'short'), 'never fades a higher-timeframe downtrend with longs');
  const brk = r.breakouts.find((b) => b.tf === '4h');
  assert.ok(brk && brk.dir === 'down' && brk.volumeConfirmed && brk.volRatio > 1.5);
  // kPEPE prices keep enough precision (6 significant digits).
  const k = T.analyze('kPEPE', fx.coins.kPEPE, { now: NOW });
  assert.ok(k.levels.every((l) => l.price > 0.001 && l.price < 0.01));
  assert.ok(k.hypotheses.every((h) => String(h.entry.low).replace(/^0\.0*/, '').length <= 6));
});

test('deterministic and free of look-ahead: the forming bar never changes the result', () => {
  for (const c of COINS) {
    const a = T.analyze(c, fx.coins[c], { now: NOW });
    const b = T.analyze(c, fx.coins[c], { now: NOW });
    assert.deepEqual(a, b);
    // Replace every forming bar with an absurd spike: output must not move.
    const spiked = {};
    for (const tf of ['1h', '4h', '1d']) {
      const rows = fx.coins[c][tf].slice();
      const last = { ...rows[rows.length - 1] };
      last.h = String(Number(last.h) * 3); last.c = String(Number(last.c) * 3); last.v = String(Number(last.v) * 50);
      rows[rows.length - 1] = last;
      spiked[tf] = rows;
    }
    assert.deepEqual(T.analyze(c, spiked, { now: NOW }), a);
  }
});

test('breakout levels come only from bars before the breakout bar', () => {
  const bars = T.closedBars(fx.coins.ETH['4h'], '4h', NOW);
  const r = T.analyze('ETH', fx.coins.ETH, { now: NOW });
  for (const b of r.breakouts.filter((x) => x.tf === '4h')) {
    const i = bars.findIndex((x) => x.t === b.t);
    assert.ok(i > 0);
    const prev = bars[i - 1].c;
    if (b.dir === 'up') assert.ok(prev <= b.level && bars[i].c > b.level);
    else assert.ok(prev >= b.level && bars[i].c < b.level);
    // Truncating history at the breakout bar reproduces the same breakout.
    const cut = T.analyze('ETH', { '4h': bars.slice(0, i + 1).map((x) => ({ ...x, closed: true })) }, { now: NOW });
    assert.ok(cut.breakouts.some((x) => x.t === b.t && x.level === b.level && x.dir === b.dir));
  }
});

test('insufficient or missing timeframes are reported, not guessed', () => {
  const r = T.analyze('BTC', { '1h': fx.coins.BTC['1h'].slice(0, 40) }, { now: NOW });
  assert.deepEqual(r.trend, {});
  assert.match(r.coverage['1h'].note, /insufficient closed bars/);
  assert.equal(r.coverage['4h'].closedBars, 0);
  assert.equal(r.coverage['4h'].note, 'no bars supplied');
  assert.deepEqual(r.hypotheses, []);
  assert.equal(r.ref, null);
});

test('stale candles produce no trade ideas and say so', () => {
  const fresh = T.analyze('BTC', fx.coins.BTC, { now: NOW });
  assert.equal(fresh.stale, false);
  assert.ok(fresh.hypotheses.length >= 1);
  assert.deepEqual(fresh.warnings, []);
  for (const days of [3, 30]) {
    const r = T.analyze('BTC', fx.coins.BTC, { now: NOW + days * 86400e3 });
    assert.deepEqual(r.hypotheses, [], `${days} d old`);
    assert.equal(r.stale, true);
    assert.equal(r.ref.stale, true);
    assert.equal(r.coverage['1h'].stale, true);
    assert.match(r.coverage['1h'].note, /stale: last closed bar ended/);
    assert.ok(r.warnings.some((w) => /no trade ideas/.test(w)));
    assert.deepEqual(r.trend, fresh.trend, 'what the old data shows is still reported, flagged');
  }
  // One bar late is normal (the forming bar is excluded); two bar lengths late is stale.
  assert.equal(T.analyze('BTC', fx.coins.BTC, { now: NOW + 3600e3 }).coverage['1h'].stale, false);
  assert.equal(T.analyze('BTC', fx.coins.BTC, { now: NOW + 3 * 3600e3 }).coverage['1h'].stale, true);
});

test('invalid rows are dropped and counted, never analysed', () => {
  const rows = fx.coins.BTC['1h'].slice();
  const i = rows.length - 3; // two closed bars before the end
  rows[i] = { ...rows[i], o: '0', h: '0', l: '0', c: '0' };
  const j = rows.length - 10;
  rows[j] = { ...rows[j], c: String(Number(rows[j].h) * 1.5) }; // close above the high
  const st = {};
  const bars = T.closedBars(rows, '1h', NOW, st);
  assert.equal(st.rejected, 2);
  assert.equal(st.gaps, 2);
  assert.equal(bars.length, rows.length - 3);
  assert.ok(!T.validBar({ t: 1, o: 5, h: 4, l: 3, c: 3.5, v: 1 }), 'open above high');
  const r = T.analyze('BTC', { ...fx.coins.BTC, '1h': rows }, { now: NOW });
  assert.equal(r.coverage['1h'].rejected, 2);
  assert.match(r.coverage['1h'].note, /2 invalid row\(s\) dropped; 2 missing bar\(s\)/);
  assert.ok(r.breakouts.every((b) => b.close > 0));
  const clean = T.analyze('BTC', fx.coins.BTC, { now: NOW });
  assert.ok(Math.abs(r.indicators['1h'].atr - clean.indicators['1h'].atr) / clean.indicators['1h'].atr < 0.2, 'ATR is not wrecked by a zero bar');
});

test('ideas never oppose ANY higher-timeframe trend (walk-forward over the recorded bars)', () => {
  let ideas = 0, runs = 0, vs1d = 0;
  for (const c of COINS) {
    const s = fx.coins[c];
    for (let k = 0; k < 40; k++) {
      const end = NOW - k * 5 * 3600e3; // step back 5 hours at a time
      const cut = {};
      for (const tf of ['1h', '4h', '1d']) cut[tf] = s[tf].filter((r) => r.t + T.TF_MS[tf] <= end);
      const r = T.analyze(c, cut, { now: end });
      runs++;
      for (const h of r.hypotheses) {
        ideas++;
        const against = h.dir === 'long' ? 'down' : 'up';
        const TFS = ['1h', '4h', '1d'];
        for (const tf of TFS.slice(TFS.indexOf(h.tf) + 1)) {
          assert.notEqual(r.trend[tf], against, `${c} ${h.tf} ${h.dir} vs ${tf} ${r.trend[tf]} at ${new Date(end).toISOString()}`);
          if (h.tf === '1h' && tf === '1d') vs1d++;
        }
      }
    }
  }
  assert.equal(runs, 120);
  assert.ok(ideas > 30 && vs1d > 10, `ideas checked: ${ideas}, 1h ideas checked against 1d: ${vs1d}`);
});

test('a higher timeframe that exists but is too short is named in the evidence and costs confidence', () => {
  const rows1d = fx.coins.BTC['1d'].slice(-41); // 40 closed + the forming bar
  const r = T.analyze('BTC', { ...fx.coins.BTC, '1d': rows1d }, { now: NOW });
  assert.match(r.coverage['1d'].note, /insufficient closed bars \(40 < 60\)/);
  assert.ok(r.hypotheses.length >= 1);
  for (const h of r.hypotheses) {
    assert.ok(h.evidence.some((e) => e.includes('1d trend unavailable: insufficient closed bars (40 < 60)')), h.evidence.join(' | '));
    assert.ok(h.evidence.some((e) => /confidence -0\.05: 1 higher timeframe/.test(e)));
    assert.ok(!h.evidence.some((e) => /no higher timeframe above/.test(e)));
  }
});

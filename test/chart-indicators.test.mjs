// Chart indicators validated against the `technicalindicators` package on REAL Hyperliquid
// candles (test/fixtures/chart-hl-*.json, recorded with `node test/harness/chart-harness.js
// --record`) and against hand-worked references where that package uses another convention
// or has no equivalent.
//
// Conventions pinned here:
//   SMA / EMA      EMA seeded with the SMA of the first n closes, alpha = 2/(n+1)   (= package)
//   RSI            Wilder smoothing, first value at index n. The package rounds RSI to 2
//                  decimals, so it is compared at +/-0.005 and the exact value is pinned by a
//                  hand-worked example and an independent reference implementation.
//   ATR            Wilder smoothing of the true range, first value at index n      (= package)
//   Bollinger      POPULATION standard deviation (divide by n)                     (= package);
//                  the sample (n-1) estimator is opt-in and pinned by hand.
//   MACD           EMA(12) - EMA(26), signal EMA(9) seeded with an SMA             (= package)
//   Stoch RSI      on unrounded RSI; the package feeds its 2-decimal RSI in, so it is compared
//                  loosely and the exact value comes from the reference implementation.
//   VWAP           typical price (H+L+C)/3; anchor 'none' = package's cumulative VWAP; the
//                  UTC day/week/month resets are checked against a per-session recomputation.
//   Ichimoku       unshifted arrays (= package) + explicit plotting shift of disp-1 bars
//   OBV            starts at 0 on the first bar (the package omits the first bar)
//   Heikin-Ashi    first haOpen = (O+C)/2                                          (= package)
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as I from '../renderer/chart/indicators.js';

const require = createRequire(import.meta.url);
const TI = require('technicalindicators');
const { aggregateTrades } = require('./harness/chart-harness.js');

const BTC = require('./fixtures/chart-hl-BTC-1h.json').bars;      // 1h closed candles
const ETH = require('./fixtures/chart-hl-ETH-15m.json').bars;     // 15m closed candles
const TRADES = require('./fixtures/chart-hl-BTC-trades.json').trades;
const FUNDING = require('./fixtures/chart-hl-BTC-funding.json').rows;
const SETS = [['BTC 1h', BTC], ['ETH 15m', ETH]];

const col = (bars, k) => bars.map((b) => b[k]);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
// Package outputs are shorter than the input (no warm-up entries): right-align them.
const pad = (arr, n) => new Array(n - arr.length).fill(null).concat(arr.map((v) => (isNum(v) ? v : null)));
const firstIdx = (arr) => arr.findIndex(isNum);

/** Element-wise comparison: nulls must coincide, numbers must agree within abs or rel tolerance. */
function assertSeries(ours, ref, { abs = 0, rel = 1e-9, label = '' } = {}) {
  assert.equal(ours.length, ref.length, `${label}: length`);
  let compared = 0;
  for (let i = 0; i < ours.length; i++) {
    const a = ours[i], b = ref[i];
    if (b == null) { assert.equal(a, null, `${label}[${i}]: expected warm-up null, got ${a}`); continue; }
    assert.ok(isNum(a), `${label}[${i}]: expected ${b}, got ${a}`);
    const tol = Math.max(abs, rel * Math.max(1, Math.abs(b)));
    assert.ok(Math.abs(a - b) <= tol, `${label}[${i}]: ${a} vs reference ${b} (diff ${Math.abs(a - b)}, tol ${tol})`);
    compared++;
  }
  return compared;
}
const near = (a, b, tol = 1e-9, msg = '') => assert.ok(Math.abs(a - b) <= tol, `${msg} ${a} vs ${b}`);

test('fixtures are real recorded Hyperliquid data in the expected shape', () => {
  assert.ok(BTC.length >= 500 && ETH.length >= 500);
  for (const [name, bars] of SETS) {
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      assert.ok([b.t, b.o, b.h, b.l, b.c, b.v].every(isNum), `${name}[${i}] numeric`);
      assert.ok(b.h >= Math.max(b.o, b.c) && b.l <= Math.min(b.o, b.c), `${name}[${i}] OHLC consistent`);
      if (i) assert.ok(b.t > bars[i - 1].t, `${name}[${i}] ascending`);
    }
  }
  assert.ok(TRADES.length > 100 && TRADES.every((t) => ['A', 'B'].includes(t.side) && isNum(+t.px) && isNum(+t.sz) && isNum(t.time)));
  assert.equal(new Set(TRADES.map((t) => t.tid)).size, TRADES.length, 'trade ids unique');
});

// ------------------------------------------------------------------ moving averages
test('sma matches technicalindicators and has n-1 warm-up nulls', () => {
  for (const [name, bars] of SETS) {
    const closes = col(bars, 'c');
    for (const n of [5, 20, 50, 200]) {
      const ours = I.sma(closes, n);
      const cnt = assertSeries(ours, pad(TI.SMA.calculate({ period: n, values: closes }), closes.length), { label: `${name} SMA${n}` });
      assert.equal(firstIdx(ours), n - 1);
      assert.equal(cnt, closes.length - n + 1);
    }
  }
  assert.deepEqual(I.sma([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);            // by hand
  assert.deepEqual(I.sma([1, 2], 3), [null, null]);                              // shorter than the window
});

test('ema matches technicalindicators (SMA seed)', () => {
  for (const [name, bars] of SETS) {
    const closes = col(bars, 'c');
    for (const n of [9, 12, 26, 50]) {
      const ours = I.ema(closes, n);
      assertSeries(ours, pad(TI.EMA.calculate({ period: n, values: closes }), closes.length), { label: `${name} EMA${n}` });
      assert.equal(firstIdx(ours), n - 1);
    }
  }
  // By hand, n = 3, alpha = 0.5: seed (1+2+3)/3 = 2; then 4*.5 + 2*.5 = 3; 5*.5 + 3*.5 = 4.
  assert.deepEqual(I.ema([1, 2, 3, 4, 5], 3), [null, null, 2, 3, 4]);
});

// ------------------------------------------------------------------ RSI (Wilder)
// Independent reference written straight from Wilder's definition.
function rsiRef(closes, n) {
  const out = new Array(closes.length).fill(null);
  if (closes.length <= n) return out;
  const ups = [], downs = [];
  for (let i = 1; i < closes.length; i++) { const d = closes[i] - closes[i - 1]; ups.push(Math.max(d, 0)); downs.push(Math.max(-d, 0)); }
  let ag = ups.slice(0, n).reduce((a, b) => a + b, 0) / n, al = downs.slice(0, n).reduce((a, b) => a + b, 0) / n;
  for (let i = n; i < closes.length; i++) {
    if (i > n) { ag = (ag * (n - 1) + ups[i - 1]) / n; al = (al * (n - 1) + downs[i - 1]) / n; }
    out[i] = al === 0 ? (ag === 0 ? null : 100) : 100 - 100 / (1 + ag / al);
  }
  return out;
}

test('rsi is Wilder RSI: hand-worked example, reference implementation, technicalindicators', () => {
  // By hand, n = 2. Changes: +1, -0.5, +1, -0.5.
  //   i=2: avgGain (1+0)/2 = .5,        avgLoss (0+.5)/2 = .25      RS 2    RSI 100 - 100/3   = 66.6667
  //   i=3: avgGain (.5+1)/2 = .75,      avgLoss (.25+0)/2 = .125    RS 6    RSI 100 - 100/7   = 85.7143
  //   i=4: avgGain (.75+0)/2 = .375,    avgLoss (.125+.5)/2 = .3125 RS 1.2  RSI 100 - 100/2.2 = 54.5455
  const hand = I.rsi([10, 11, 10.5, 11.5, 11], 2);
  assert.deepEqual(hand.slice(0, 2), [null, null]);
  near(hand[2], 100 - 100 / 3); near(hand[3], 100 - 100 / 7); near(hand[4], 100 - 100 / 2.2);

  for (const [name, bars] of SETS) {
    const closes = col(bars, 'c');
    for (const n of [7, 14, 21]) {
      const ours = I.rsi(closes, n);
      assert.equal(firstIdx(ours), n, `${name} RSI${n} first value at index n`);
      assertSeries(ours, rsiRef(closes, n), { label: `${name} RSI${n} vs reference`, abs: 1e-9 });
      // The package rounds to two decimals.
      assertSeries(ours, pad(TI.RSI.calculate({ period: n, values: closes }), closes.length), { label: `${name} RSI${n} vs package`, abs: 0.0051, rel: 0 });
      for (const v of ours) if (v != null) assert.ok(v >= 0 && v <= 100);
    }
  }
});

test('rsi edge cases: only gains = 100, only losses = 0, flat = undefined (null)', () => {
  assert.deepEqual(I.rsi([1, 2, 3, 4, 5], 2).slice(2), [100, 100, 100]);
  assert.deepEqual(I.rsi([5, 4, 3, 2, 1], 2).slice(2), [0, 0, 0]);
  assert.deepEqual(I.rsi([3, 3, 3, 3], 2), [null, null, null, null]);
  assert.deepEqual(I.rsi([1, 2], 14), [null, null]);
});

// ------------------------------------------------------------------ MACD
test('macd matches technicalindicators (line, signal, histogram)', () => {
  for (const [name, bars] of SETS) {
    const closes = col(bars, 'c');
    for (const [f, s, g] of [[12, 26, 9], [5, 35, 5]]) {
      const ours = I.macd(closes, f, s, g);
      const ref = TI.MACD.calculate({ values: closes, fastPeriod: f, slowPeriod: s, signalPeriod: g, SimpleMAOscillator: false, SimpleMASignal: false });
      assertSeries(ours.macd, pad(ref.map((r) => r.MACD), closes.length), { label: `${name} MACD line` });
      assertSeries(ours.signal, pad(ref.map((r) => r.signal), closes.length), { label: `${name} MACD signal` });
      assertSeries(ours.hist, pad(ref.map((r) => r.histogram), closes.length), { label: `${name} MACD hist` });
      assert.equal(firstIdx(ours.macd), s - 1);
      assert.equal(firstIdx(ours.signal), s - 1 + g - 1);
      assert.equal(firstIdx(ours.hist), s - 1 + g - 1);
    }
  }
});

// ------------------------------------------------------------------ Bollinger
test('bollinger uses the population standard deviation (matches technicalindicators); sample is opt-in', () => {
  // By hand: 2,4,4,4,5,5,7,9 has mean 5, squared deviations sum 32 -> population sd sqrt(32/8) = 2,
  // sample sd sqrt(32/7) = 2.13809.
  const v = [2, 4, 4, 4, 5, 5, 7, 9];
  const pop = I.bollinger(v, 8, 2), smp = I.bollinger(v, 8, 2, { sample: true });
  assert.equal(pop.mid[7], 5); near(pop.upper[7], 9); near(pop.lower[7], 1);
  near(smp.upper[7], 5 + 2 * Math.sqrt(32 / 7)); near(smp.lower[7], 5 - 2 * Math.sqrt(32 / 7));
  assert.deepEqual(pop.upper.slice(0, 7), new Array(7).fill(null));

  for (const [name, bars] of SETS) {
    const closes = col(bars, 'c');
    for (const [n, k] of [[20, 2], [50, 2.5]]) {
      const ours = I.bollinger(closes, n, k);
      const ref = TI.BollingerBands.calculate({ period: n, values: closes, stdDev: k });
      assertSeries(ours.mid, pad(ref.map((r) => r.middle), closes.length), { label: `${name} BB mid` });
      assertSeries(ours.upper, pad(ref.map((r) => r.upper), closes.length), { label: `${name} BB upper`, rel: 1e-8 });
      assertSeries(ours.lower, pad(ref.map((r) => r.lower), closes.length), { label: `${name} BB lower`, rel: 1e-8 });
      // The sample estimator is wider by exactly sqrt(n/(n-1)).
      const s = I.bollinger(closes, n, k, { sample: true }), last = closes.length - 1;
      near((s.upper[last] - s.mid[last]) / (ours.upper[last] - ours.mid[last]), Math.sqrt(n / (n - 1)), 1e-9, 'sample/population ratio');
    }
  }
});

// ------------------------------------------------------------------ ATR (Wilder)
test('atr is Wilder ATR: hand-worked example and technicalindicators', () => {
  // By hand, n = 2:
  //   TR1 = max(11-9, |11-9|, |9-9|) = 2      TR2 = max(1, |10.5-10|, |9.5-10|) = 1     TR3 = max(3, |13-10|, |10-10|) = 3
  //   ATR[2] = (2+1)/2 = 1.5                  ATR[3] = (1.5*1 + 3)/2 = 2.25
  const hand = [{ h: 10, l: 8, c: 9 }, { h: 11, l: 9, c: 10 }, { h: 10.5, l: 9.5, c: 10 }, { h: 13, l: 10, c: 12 }];
  assert.deepEqual(I.trueRange(hand), [null, 2, 1, 3]);
  assert.deepEqual(I.atr(hand, 2), [null, null, 1.5, 2.25]);

  for (const [name, bars] of SETS) {
    for (const n of [7, 14]) {
      const ours = I.atr(bars, n);
      assert.equal(firstIdx(ours), n, `${name} ATR${n} first value at index n`);
      assertSeries(ours, pad(TI.ATR.calculate({ high: col(bars, 'h'), low: col(bars, 'l'), close: col(bars, 'c'), period: n }), bars.length), { label: `${name} ATR${n}` });
    }
  }
});

// ------------------------------------------------------------------ Stochastic RSI
function stochRsiRef(closes, rsiN, stochN, k, d) {
  const r = rsiRef(closes, rsiN), n = closes.length;
  const raw = new Array(n).fill(null);
  for (let i = 0; i < n; i++) {
    const w = r.slice(Math.max(0, i - stochN + 1), i + 1);
    if (w.length < stochN || w.some((v) => v == null)) continue;
    const lo = Math.min(...w), hi = Math.max(...w);
    if (hi > lo) raw[i] = ((r[i] - lo) / (hi - lo)) * 100;
  }
  const avg = (arr, len) => arr.map((_, i) => { const w = arr.slice(Math.max(0, i - len + 1), i + 1); return w.length < len || w.some((v) => v == null) ? null : w.reduce((a, b) => a + b, 0) / len; });
  const kLine = avg(raw, k);
  return { raw, k: kLine, d: avg(kLine, d) };
}

test('stochRsi matches the reference exactly and technicalindicators within its RSI rounding', () => {
  for (const [name, bars] of SETS) {
    const closes = col(bars, 'c');
    const ours = I.stochRsi(closes, 14, 14, 3, 3), ref = stochRsiRef(closes, 14, 14, 3, 3);
    assertSeries(ours.raw, ref.raw, { label: `${name} stochRSI raw`, abs: 1e-7 });
    assertSeries(ours.k, ref.k, { label: `${name} stochRSI %K`, abs: 1e-7 });
    assertSeries(ours.d, ref.d, { label: `${name} stochRSI %D`, abs: 1e-7 });
    assert.equal(firstIdx(ours.raw), 14 + 13);            // RSI warm-up + stochastic window
    assert.equal(firstIdx(ours.k), 14 + 13 + 2);
    assert.equal(firstIdx(ours.d), 14 + 13 + 2 + 2);
    for (const v of ours.k) if (v != null) assert.ok(v >= 0 && v <= 100);

    // The package computes the stochastic of a 2-decimal RSI, so individual values can differ by
    // (0.01 / RSI range) * 100. Compare where both are defined, away from tiny RSI ranges.
    const pkg = TI.StochasticRSI.calculate({ values: closes, rsiPeriod: 14, stochasticPeriod: 14, kPeriod: 3, dPeriod: 3 });
    const pk = pad(pkg.map((r) => r.k), closes.length), pd = pad(pkg.map((r) => r.d), closes.length);
    let cmp = 0, worst = 0;
    for (let i = 0; i < closes.length; i++) {
      if (pk[i] == null || ours.k[i] == null || pd[i] == null || ours.d[i] == null) continue;
      worst = Math.max(worst, Math.abs(pk[i] - ours.k[i]), Math.abs(pd[i] - ours.d[i]));
      cmp++;
    }
    assert.ok(cmp > closes.length - 60, `${name}: compared ${cmp} points against the package`);
    assert.ok(worst < 0.6, `${name}: worst %K/%D difference vs package ${worst}`);
  }
});

// ------------------------------------------------------------------ VWAP
test('vwap: cumulative (anchor none) matches technicalindicators; UTC-day anchor resets at 00:00 UTC', () => {
  for (const [name, bars] of SETS) {
    const none = I.vwap(bars, { anchor: 'none' });
    assertSeries(none, pad(TI.VWAP.calculate({ high: col(bars, 'h'), low: col(bars, 'l'), close: col(bars, 'c'), volume: col(bars, 'v') }), bars.length), { label: `${name} VWAP cumulative`, rel: 1e-9 });

    const day = I.vwap(bars), DAY = 86400000;
    let resets = 0;
    for (let i = 0; i < bars.length; i++) {
      const start = Math.floor(bars[i].t / DAY) * DAY;
      let pv = 0, vol = 0;
      for (let j = i; j >= 0 && bars[j].t >= start; j--) { pv += ((bars[j].h + bars[j].l + bars[j].c) / 3) * bars[j].v; vol += bars[j].v; }
      near(day[i], pv / vol, Math.abs(pv / vol) * 1e-9, `${name} day VWAP[${i}]`);
      if (bars[i].t === start) { resets++; near(day[i], (bars[i].h + bars[i].l + bars[i].c) / 3, 1e-9 * bars[i].c, `${name} first bar of the UTC day`); }
      assert.ok(day[i] >= Math.min(...bars.slice(Math.max(0, i - 100), i + 1).map((b) => b.l)) * 0.5);
    }
    assert.ok(resets >= 5, `${name}: saw ${resets} UTC-day resets`);
  }
});

test('vwap week anchor resets on Monday 00:00 UTC, month anchor on the 1st', () => {
  const week = I.vwap(BTC, { anchor: 'week' }), month = I.vwap(BTC, { anchor: 'month' });
  let mondays = 0, firsts = 0;
  for (let i = 0; i < BTC.length; i++) {
    const d = new Date(BTC[i].t), tp = (BTC[i].h + BTC[i].l + BTC[i].c) / 3;
    if (d.getUTCDay() === 1 && d.getUTCHours() === 0) { mondays++; near(week[i], tp, 1e-9 * tp, 'Monday reset'); }
    if (d.getUTCDate() === 1 && d.getUTCHours() === 0) { firsts++; near(month[i], tp, 1e-9 * tp, 'month reset'); }
  }
  assert.ok(mondays >= 3, `Mondays in the fixture: ${mondays}`);
  assert.ok(firsts >= 1, `month starts in the fixture: ${firsts}`);
  assert.equal(I.vwap([{ t: 0, h: 2, l: 1, c: 1.5, v: 0 }])[0], null, 'no volume -> undefined');
});

// ------------------------------------------------------------------ Ichimoku
test('ichimoku: unshifted lines match technicalindicators; displacement is reported separately', () => {
  for (const [name, bars] of SETS) {
    const ours = I.ichimoku(bars, { conv: 9, base: 26, spanB: 52, disp: 26 });
    const ref = TI.IchimokuCloud.calculate({ high: col(bars, 'h'), low: col(bars, 'l'), conversionPeriod: 9, basePeriod: 26, spanPeriod: 52, displacement: 26 });
    const n = bars.length, from = n - ref.length;
    assert.equal(from, 51, 'package starts once the longest window (52) is full');
    for (const [k, rk] of [['tenkan', 'conversion'], ['kijun', 'base'], ['spanA', 'spanA'], ['spanB', 'spanB']]) {
      for (let i = from; i < n; i++) near(ours[k][i], ref[i - from][rk], 1e-9 * bars[i].c, `${name} ${k}[${i}]`);
    }
    // Our arrays also cover the bars before the package starts, with honest warm-up.
    assert.equal(firstIdx(ours.tenkan), 8); assert.equal(firstIdx(ours.kijun), 25); assert.equal(firstIdx(ours.spanA), 25); assert.equal(firstIdx(ours.spanB), 51);
    assert.deepEqual(ours.chikou, col(bars, 'c'));
    assert.deepEqual(ours.shift, { tenkan: 0, kijun: 0, spanA: 25, spanB: 25, chikou: -25 });
    for (const k of ['tenkan', 'kijun', 'spanA', 'spanB', 'chikou']) assert.equal(ours[k].length, n);
  }
  // By hand: highs 1..5, lows 0..4, conv = 2 -> tenkan[i] = (max(h[i-1..i]) + min(l[i-1..i])) / 2 = ((i+1) + (i-1)) / 2 = i.
  const hand = [0, 1, 2, 3, 4].map((i) => ({ h: i + 1, l: i, c: i + 0.5 }));
  assert.deepEqual(I.ichimoku(hand, { conv: 2, base: 3, spanB: 4, disp: 2 }).tenkan, [null, 1, 2, 3, 4]);
});

// ------------------------------------------------------------------ OBV, momentum, ROC
test('obv starts at 0 and matches technicalindicators from the second bar', () => {
  for (const [name, bars] of SETS) {
    const ours = I.obv(bars);
    assert.equal(ours[0], 0);
    const ref = TI.OBV.calculate({ close: col(bars, 'c'), volume: col(bars, 'v') });
    assert.equal(ref.length, bars.length - 1);
    for (let i = 1; i < bars.length; i++) near(ours[i], ref[i - 1], 1e-6, `${name} OBV[${i}]`);
  }
  // By hand: up +20, down -30, flat 0.
  assert.deepEqual(I.obv([{ c: 1, v: 10 }, { c: 2, v: 20 }, { c: 1.5, v: 30 }, { c: 1.5, v: 40 }]), [0, 20, -10, -10]);
});

test('momentum (hand-computed: the package has no plain momentum) and roc (matches technicalindicators)', () => {
  assert.deepEqual(I.momentum([1, 3, 6, 10], 2), [null, null, 5, 7]);
  assert.deepEqual(I.roc([100, 110, 121], 1), [null, 10.000000000000009, 10.000000000000009]);
  for (const [name, bars] of SETS) {
    const closes = col(bars, 'c');
    for (const n of [1, 10, 30]) {
      const mom = I.momentum(closes, n);
      for (let i = 0; i < closes.length; i++) assert.equal(mom[i], i >= n ? closes[i] - closes[i - n] : null, `${name} MOM${n}[${i}]`);
      assertSeries(I.roc(closes, n), pad(TI.ROC.calculate({ period: n, values: closes }), closes.length), { label: `${name} ROC${n}`, abs: 1e-9 });
    }
  }
});

// ------------------------------------------------------------------ Heikin-Ashi
test('heikinAshi matches technicalindicators and keeps time / volume / closed', () => {
  for (const [name, bars] of SETS) {
    const ours = I.heikinAshi(bars);
    const ref = TI.HeikinAshi.calculate({ open: col(bars, 'o'), high: col(bars, 'h'), low: col(bars, 'l'), close: col(bars, 'c'), volume: col(bars, 'v'), timestamp: col(bars, 't') });
    assert.equal(ours.length, bars.length);
    for (let i = 0; i < bars.length; i++) {
      const tol = 1e-9 * bars[i].c;
      near(ours[i].o, ref.open[i], tol, `${name} HA open[${i}]`); near(ours[i].h, ref.high[i], tol, `${name} HA high[${i}]`);
      near(ours[i].l, ref.low[i], tol, `${name} HA low[${i}]`); near(ours[i].c, ref.close[i], tol, `${name} HA close[${i}]`);
      assert.equal(ours[i].t, bars[i].t); assert.equal(ours[i].v, bars[i].v);
      assert.ok(ours[i].h >= Math.max(ours[i].o, ours[i].c) && ours[i].l <= Math.min(ours[i].o, ours[i].c));
    }
  }
  // By hand: bar0 O10 H12 L9 C11 -> haC 10.5, haO (10+11)/2 = 10.5; bar1 O11 H13 L10 C12 -> haC 11.5, haO (10.5+10.5)/2 = 10.5.
  const ha = I.heikinAshi([{ t: 1, o: 10, h: 12, l: 9, c: 11, v: 1 }, { t: 2, o: 11, h: 13, l: 10, c: 12, v: 2, closed: false }]);
  assert.deepEqual(ha[0], { t: 1, o: 10.5, h: 12, l: 9, c: 10.5, v: 1, closed: undefined });
  assert.deepEqual(ha[1], { t: 2, o: 10.5, h: 13, l: 10, c: 11.5, v: 2, closed: false });
});

test('heikinAshiStep (the chart\'s live path) reproduces the full recomputation bar by bar', () => {
  for (const [name, bars] of SETS) {
    const full = I.heikinAshi(bars);
    const live = [];
    // Replay as a live stream: each bar first arrives as a partial update (open only), then final.
    for (let i = 0; i < bars.length; i++) {
      const b = bars[i];
      live[i] = I.heikinAshiStep(i ? live[i - 1] : null, { ...b, h: Math.max(b.o, b.c), l: Math.min(b.o, b.c) });
      live[i] = I.heikinAshiStep(i ? live[i - 1] : null, b);
    }
    for (let i = 0; i < bars.length; i++) assert.deepEqual(live[i], full[i], `${name} HA[${i}]`);
  }
});

// ------------------------------------------------------------------ volume profile
test('volumeProfile: hand-worked rows, volume conservation on real bars, buyVol only with buyV', () => {
  // By hand, 2 rows over [0, 10]: bar A (0..10, vol 100) puts 50 in each row; bar B (5..10, vol 50) puts 50 in the upper row.
  const rows = I.volumeProfile([{ l: 0, h: 10, c: 5, v: 100 }, { l: 5, h: 10, c: 7, v: 50 }], { rows: 2 });
  assert.deepEqual(rows, [{ low: 0, high: 5, vol: 50 }, { low: 5, high: 10, vol: 100 }]);
  // A single-price bar puts all of its volume in the row holding that price.
  assert.deepEqual(I.volumeProfile([{ l: 0, h: 10, c: 5, v: 0 }, { l: 7, h: 7, c: 7, v: 9 }], { rows: 2 }).map((r) => r.vol), [0, 9]);
  assert.deepEqual(I.volumeProfile([], { rows: 24 }), []);

  for (const [name, bars] of SETS) {
    const slice = bars.slice(-240), vp = I.volumeProfile(slice, { rows: 24 });
    assert.equal(vp.length, 24);
    const total = slice.reduce((a, b) => a + b.v, 0), sum = vp.reduce((a, r) => a + r.vol, 0);
    near(sum, total, total * 1e-9, `${name} profile conserves volume`);
    near(vp[0].low, Math.min(...slice.map((b) => b.l)), 1e-9); near(vp[23].high, Math.max(...slice.map((b) => b.h)), 1e-9);
    for (let i = 1; i < 24; i++) near(vp[i].low, vp[i - 1].high, 1e-6, 'rows are contiguous');
    assert.ok(vp.every((r) => !('buyVol' in r)), 'exchange candles carry no aggressor side');
  }

  // Trade-built bars carry buyV: buy volume is split the same way and conserved.
  const tb = aggregateTrades(TRADES, 5000);
  const vp = I.volumeProfile(tb, { rows: 12 });
  near(vp.reduce((a, r) => a + r.buyVol, 0), tb.reduce((a, b) => a + b.buyV, 0), 1e-9, 'buy volume conserved');
  assert.ok(vp.every((r) => r.buyVol <= r.vol + 1e-12));
});

// ------------------------------------------------------------------ CVD
test('cvd: null on exchange candles; on trade-built bars equals the signed sum of the real trades', () => {
  assert.ok(I.cvd(BTC).every((v) => v === null), 'candles without buyV give nulls, never zeros');

  for (const step of [1000, 5000, 15000, 30000]) {
    const bars = aggregateTrades(TRADES, step), ours = I.cvd(bars);
    assert.equal(ours.length, bars.length);
    let run = 0;
    for (let i = 0; i < bars.length; i++) {
      for (const t of TRADES) if (Math.floor(t.time / step) * step === bars[i].t) run += (t.side === 'B' ? 1 : -1) * +t.sz;
      near(ours[i], run, 1e-9, `CVD ${step}ms [${i}]`);
    }
    const signed = TRADES.reduce((a, t) => a + (t.side === 'B' ? 1 : -1) * +t.sz, 0);
    near(ours[ours.length - 1], signed, 1e-9, 'final CVD = net aggressor volume of the recording');
  }
  // A bar without buyV inside a trade-built series stays null and does not reset the sum.
  assert.deepEqual(I.cvd([{ v: 2, buyV: 2 }, { v: 1 }, { v: 4, buyV: 1 }]), [2, null, 0]);
});

// ------------------------------------------------------------------ external series alignment (funding, open interest)
test('alignSeries: real funding settlements land on their hourly bar; nothing is carried forward', () => {
  const H = 3600e3;
  const pts = FUNDING.map((r) => ({ t: Math.floor(r.time / H) * H, value: +r.fundingRate }));
  const hourly = I.alignSeries(BTC, pts, H, 'sum');
  assert.equal(hourly.length, BTC.length);
  const byT = new Map(pts.map((p) => [p.t, p.value]));
  let hits = 0;
  for (let i = 0; i < BTC.length; i++) {
    if (byT.has(BTC[i].t)) { near(hourly[i], byT.get(BTC[i].t), 1e-15); hits++; } else assert.equal(hourly[i], null, 'bars outside the funding window stay empty');
  }
  assert.ok(hits >= 100, `bars with a settlement: ${hits}`);

  // 4h bars built from the same candles: the settlements inside a bar are summed.
  const four = BTC.filter((b) => b.t % (4 * H) === 0);
  const sum4 = I.alignSeries(four, pts, 4 * H, 'sum');
  for (let i = 0; i < four.length; i++) {
    const inside = pts.filter((p) => p.t >= four[i].t && p.t < four[i].t + 4 * H);
    if (!inside.length) assert.equal(sum4[i], null); else near(sum4[i], inside.reduce((a, p) => a + p.value, 0), 1e-15);
  }
  // 'last' takes the latest sample in the bar and leaves bars without a sample empty.
  assert.deepEqual(I.alignSeries([{ t: 0 }, { t: 10 }, { t: 20 }], [{ t: 1, value: 5 }, { t: 9, value: 7 }, { t: 25, value: 9 }], 10, 'last'), [7, null, 9]);
  assert.deepEqual(I.alignSeries([{ t: 0 }], [], 10), [null]);
});

// ------------------------------------------------------------------ catalog used by the chart
test('every catalog indicator returns one array per plot, aligned to the bars', () => {
  const tb = aggregateTrades(TRADES, 5000);
  for (const [type, def] of Object.entries(I.INDICATORS)) {
    const params = I.indicatorParams(type);
    for (const bars of [BTC, tb, BTC.slice(0, 3), []]) {
      const ext = { funding: new Array(bars.length).fill(null), oi: new Array(bars.length).fill(null) };
      const out = def.calc(bars, params, ext);
      if (def.special === 'profile') continue;
      for (const plot of def.plots) {
        assert.ok(Array.isArray(out[plot.key]), `${type}.${plot.key} is an array`);
        assert.equal(out[plot.key].length, bars.length, `${type}.${plot.key} aligned (${bars.length} bars)`);
        for (const v of out[plot.key]) assert.ok(v === null || isNum(v), `${type}.${plot.key} holds numbers or null, got ${v}`);
      }
    }
    assert.equal(typeof def.label(params), 'string');
  }
  // The contract's indicator list is fully covered.
  for (const t of ['sma', 'ema', 'rsi', 'macd', 'bollinger', 'atr', 'stochRsi', 'vwap', 'ichimoku', 'obv', 'momentum', 'roc', 'volume', 'volumeProfile', 'cvd', 'funding', 'oi']) assert.ok(I.INDICATORS[t], `catalog has ${t}`);
});

test('indicatorParams applies defaults and clamps user input', () => {
  assert.deepEqual(I.indicatorParams('rsi'), { n: 14, src: 'close' });
  assert.deepEqual(I.indicatorParams('rsi', { n: 0, src: 'nope' }), { n: 1, src: 'close' });
  assert.deepEqual(I.indicatorParams('bollinger', { n: '30', k: 99 }), { n: 30, k: 10, src: 'close' });
  assert.deepEqual(I.indicatorParams('macd', { fast: 5.6, slow: NaN }), { fast: 6, slow: 26, signal: 9 });
  assert.throws(() => I.indicatorParams('nope'), /unknown indicator/);
});

test('source() derives the price input; gaps never bridge', () => {
  const b = [{ o: 1, h: 4, l: 0, c: 2 }];
  assert.deepEqual([I.source(b, 'open'), I.source(b, 'high'), I.source(b, 'low'), I.source(b), I.source(b, 'hl2'), I.source(b, 'hlc3'), I.source(b, 'ohlc4')], [[1], [4], [0], [2], [2], [2], [1.75]]);
  // A null inside the input ends an EMA rather than interpolating across it.
  assert.deepEqual(I.ema([1, 2, 3, null, 5, 6], 2), [null, 1.5, 2.5, null, null, null]);
  assert.deepEqual(I.sma([1, 2, null, 4, 5], 2), [null, 1.5, null, null, 4.5]);
});

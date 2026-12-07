'use strict';
// Backtest summary shown in the STOCK BOT view (research tab). Produced by scripts/swing_backtest.js on
// 2,403 US stocks with daily history (2010-01-01 to 2026-12-04), signals at the close, fills at the next
// open, split at 2020-01-01 (rules were fixed before looking at the second half). Details and caveats:
// docs/STOCK_SWING.md. Regenerate rather than edit by hand.
const row = (trades, winRate, avgRet, pf, cagr, maxDD) => ({ trades, winRate, avgRet, pf, cagr, maxDD });

module.exports = Object.freeze({
  strategy: 'swing-2book v1', run: '2026-12-07', symbols: 2403, from: '2010-01-01', to: '2026-12-04', split: '2020-01-01',
  // Book: core 1% risk/trade, max 6 positions; small 0.75% risk/trade, max 6. Starting capital 10,000 each.
  scenarios: [
    { id: 'tradingRealistic', label: 'Trading 212, GBP account (0.15% FX each way + slippage)',
      core: { first: row(1784, 0.559, -0.002, 0.84, -0.047, -0.386), second: row(1459, 0.567, -0.000, 0.87, -0.042, -0.350) },
      small: { first: row(367, 0.488, 0.002, 1.12, 0.015, -0.114), second: row(558, 0.457, 0.001, 1.00, -0.000, -0.266) } },
    { id: 'noFx', label: 'No FX fee (slippage only: core 0.05%, small 0.15% each way)',
      core: { first: row(1776, 0.627, 0.001, 1.12, 0.034, -0.240), second: row(1478, 0.625, 0.003, 1.06, 0.019, -0.186) },
      small: { first: row(366, 0.500, 0.006, 1.28, 0.033, -0.106), second: row(561, 0.474, 0.002, 1.04, 0.011, -0.226) } },
    { id: 'noCost', label: 'No costs at all (the raw signal)',
      core: { first: row(1776, 0.648, 0.002, 1.21, 0.062, -0.201), second: row(1473, 0.635, 0.003, 1.12, 0.040, -0.151) },
      small: { first: row(364, 0.555, 0.010, 1.46, 0.048, -0.109), second: row(558, 0.491, 0.008, 1.18, 0.054, -0.184) } },
  ],
  benchmark: { label: 'Equal-weight top-500 by traded value (buy and hold)', first: { cagr: 0.142, maxDD: -0.276 }, second: { cagr: 0.086, maxDD: -0.429 } },
  verdict: 'The signals have a small real edge before costs, in both halves of the data. After Trading 212\'s 0.15% FX fee on each side it is gone: neither book beat holding the market. Paper trading here measures it live; nothing goes live without a proven record.',
  caveats: [
    'Survivorship: the dataset holds only stocks listed today, so delisted losers are missing. This flatters the SMALL book most.',
    'Market filters used equal-weight proxies built from the same data; the app uses the real SPY and IWM.',
    'Fills at the next open with fixed slippage; real small-cap opens can be wider.',
    'Tested alternatives (deeper dips, no market filter, shorter holds, other volume and trailing settings, monthly momentum rotation) did not do better out of sample.',
  ],
});

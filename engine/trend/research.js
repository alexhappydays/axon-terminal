'use strict';
// Recorded result of scripts/trend_backtest.js (2026-12-18) for the majors sleeve. Re-run and update this
// file when ./logic.js changes.
//
// Data: BTC (2014-09-17), ETH (2017-11-09) and SOL (2020-04-10) daily closes to 2026-12-18 (Yahoo Finance
// history; two independent copies of BTC agreed to 0.0001%). Costs: Hyperliquid taker 0.045% + 0.02%
// slippage per side, longs pay 10%/yr funding, shorts receive 5%. Split: the rules and settings were fixed
// on the period to 2021; 2022-2026 (a bear, a bull and a second bear) is the out-of-sample check.
module.exports = Object.freeze({
  ranAt: '2026-12-18',
  majors: {
    cfg: 'long/short · vol target 60% · gross <= 2x · skip changes < 10%',
    all: { from: '2014-12', cagr: 88.9, sharpe: 1.5, maxDD: -45.7 },
    inSample: { to: '2021-12', cagr: 146.2, sharpe: 1.94, maxDD: -37.9 },
    outOfSample: { from: '2022-01', cagr: 29.9, sharpe: 0.79, maxDD: -45.7 },
    buyHold: { outOfSample: { cagr: -8.3, sharpe: 0.19, maxDD: -80.4 }, all: { cagr: 62.5, maxDD: -87.9 } },
    longOnly: { outOfSample: { cagr: 14.9, sharpe: 0.56, maxDD: -44.1 } },
    years: { 2015: 108.4, 2016: 147.7, 2017: 476.2, 2018: 84.6, 2019: 125.8, 2020: 108.6, 2021: 109.2, 2022: 22.1, 2023: 23.1, 2024: 23.6, 2025: 10.0, 2026: 78.9 },
    stress: [
      ['2x fees, longs pay 20% funding, shorts earn 0', 17.9, -53.1],
      ['2x fees, longs pay 30%, shorts PAY 10%', 9.4, -57.3],
    ],
  },
  // Owner's run of scripts/trend_backtest.js on Hyperliquid daily history (2026-12-19), split 2025-07-01, 2x gross.
  // Before 2023 only DOGE has data, so the early years are mostly DOGE.
  memes: {
    longOnly: { before: { cagr: 79.0, sharpe: 1.3, maxDD: -44.7 }, after: { cagr: -18.7, sharpe: -0.77, maxDD: -42.7 } },
    longShort: { before: { cagr: 53.0, sharpe: 1.0, maxDD: -55.1 }, after: { cagr: 5.9, sharpe: 0.35, maxDD: -30.3 } },
    buyHold: { before: { cagr: 203.4, sharpe: 1.12, maxDD: -95.6 }, after: { cagr: -67.8, sharpe: -0.77, maxDD: -90.4 } },
    choice: 'long/short at 1x gross: the only variant positive after the split, and only weakly (Sharpe 0.35)',
  },
  memecoinScalperRecord: { trades: 44, avgPct: -13.0, wins: 17, totalLosses: 3, note: 'your MEME desk paper record, 7-18 Dec 2026' },
  caveats: [
    'The 2015-2021 numbers come from an era that will not repeat; judge it by 2022-2026.',
    'Drawdowns of 45-60% happened and will happen again; it is a high-risk strategy.',
    'Memecoins: Hyperliquid has only 1-2 years of history per meme perp, shown in the app as it is.',
    'Past results do not predict future results. Not investment advice.',
  ],
});

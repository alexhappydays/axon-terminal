'use strict';
// Recorded result of scripts/overnight_backtest.js (2026-12-15). The app shows these numbers next to the
// paper record so the two can be compared. Re-run the script and update this file when the rules or cost
// models in ./logic.js change.
//
// Data: QQQ daily OHLC, split- and dividend-adjusted (Yahoo Finance history), 2009-12-14 close to
// 2026-12-14 open, 4,275 holds. Three independently published copies of the series agreed on every
// overnight return to within 0.0001% on average; an unadjusted copy differed only on ex-dividend days
// (by the dividend), as it should. Price data is not shipped with the app.
module.exports = Object.freeze({
  ranAt: '2026-12-15',
  window: { from: '2009-12-14', to: '2026-12-14', holds: 4275, years: 17 },
  rule: 'Buy at the official close, sell at the next official open. No filters, no stops.',
  gross: { cagr: 12.76, sharpe: 1.0, maxDD: -27.4, winRate: 56.4, avgBp: 5.09 },
  buyHold: { cagr: 17.93, sharpe: 0.9, maxDD: -35.1 },
  daytime: { cagr: 4.58, sharpe: 0.36, maxDD: -24.7 },
  halves: [{ from: '2009-12', cagr: 13.47, sharpe: 1.3, avgBp: 5.22 }, { from: '2018-06', cagr: 12.06, sharpe: 0.83, avgBp: 4.97 }],
  breakEvenBp: 5.09,
  // Net of each venue's modelled costs (engine/overnight/logic.js VENUES), financing at the year's average rate.
  venues: {
    mnq: { costBp: 0.86, x1: { cagr: 10.34, sharpe: 0.83, maxDD: -28.5 }, x2: { cagr: 19.72, sharpe: 0.83, maxDD: -50.7 } },
    qqq: { costBp: 0.30, x1: { cagr: 11.91, sharpe: 0.94, maxDD: -27.5 }, x2: null },
    spreadbet: { costBp: 2.83, x1: { cagr: 5.0, sharpe: 0.44, maxDD: -33.5 }, x2: { cagr: 8.41, sharpe: 0.44, maxDD: -57.3 } },
    xyz100: { costBp: 4.08, x1: { cagr: 1.74, sharpe: 0.2, maxDD: -35.5 }, x2: { cagr: 1.8, sharpe: 0.2, maxDD: -59.9 } },
  },
  worstNights: [['2020-03-13', -9.46], ['2015-08-21', -7.98], ['2020-03-06', -6.99], ['2020-03-11', -6.73], ['2020-03-17', -5.78]],
  caveats: [
    'The whole edge is about 5 bp a night: anything costing more than that per round trip loses money.',
    'Two "night effect" ETFs (NightShares NSPY, NIWM) closed in 2023 after a year behind their benchmarks.',
    'Leverage scales the drawdown: about -51% at 2x over this window.',
    'Past results do not predict future results. Not investment advice.',
  ],
});

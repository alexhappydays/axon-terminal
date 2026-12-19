# TREND · crypto trend desk

Daily trend following on Hyperliquid perpetuals, in two paper sleeves: **majors** (BTC, ETH, SOL) and
**memecoins** (DOGE, kPEPE, kBONK, WIF, FARTCOIN, POPCAT, PENGU, TRUMP, SPX). Command `TREND`.

Built on 2026-12-18 after a review of every desk's real paper record. Paper only. Not investment advice.

## Why this strategy

Of the strategies tested, this is the only one that made money out of sample after costs.

- **Research:** studies of crypto momentum that count transaction costs find strong evidence for time-series
  momentum (each coin against its own past) and weak evidence for cross-sectional momentum (ranking coins
  against each other).
- **Out-of-sample result:** the rules were fixed on 2014–2021 data. Over 2022–2026 they made **+29.9% a year**,
  while buying and holding the same coins lost 8.3% a year.

## The rule

For each coin, using closed UTC daily candles only:

1. **Five votes:** is the close above its 20-, 50- and 100-day averages, and are the 30- and 90-day returns
   above zero? A yes is +1. A no is −1 in long/short mode and 0 in long-only mode. The score is the average
   of the five votes.
2. **Size:** score × (volatility target ÷ the coin's 30-day volatility) ÷ the number of coins. All coins are
   then scaled down together until gross exposure is within the cap.
3. **Rebalance:** once a day at 00:05 UTC. Changes smaller than 10% of the target are skipped to save fees.

## Evidence (majors, net of fees and funding)

| Period | Annual return | Sharpe | Worst drawdown |
|---|---|---|---|
| 2014–2021: the rules were fixed on this period | +146% | 1.94 | −38% |
| **2022–2026: out of sample** | **+29.9%** | **0.79** | **−46%** |
| Buy & hold the same coins, 2022–2026 | −8.3% | 0.19 | −80% |

- **Positive every year:** 2022 +22%, 2023 +23%, 2024 +24%, 2025 +10%, 2026 +79% (shorting in the bear).
- **Long-only, out of sample:** +14.9% a year.
- **Cost stress:**
  - Fees doubled and longs paying 20% funding: +17.9% a year.
  - Fees doubled, longs paying 30% and shorts paying 10%: +9.4% a year.
- **Settings:** neighbouring settings (other volatility targets and caps, single averages) were also
  positive out of sample. The result does not hinge on one lucky setting.
- **Data:** daily closes from Yahoo Finance; two independent copies of BTC agreed. Reproduce with:
  `node scripts/trend_backtest.js --csv BTC=btc.csv --csv ETH=eth.csv --csv SOL=sol.csv --split 2022-01-01`

## Memecoins

Tested on Hyperliquid's own daily history with `scripts/trend_backtest.js --hyperliquid ... --split 2025-07-01`
(run 2026-12-19, 2x gross). Before 2023 only DOGE has data.

| Variant | Before Jul 2025 | **Jul 2025 to Dec 2026** |
|---|---|---|
| Long-only | +79%/yr, worst fall −45% | **−18.7%/yr**, worst fall −43% |
| Long/short | +53%/yr, worst fall −55% | **+5.9%/yr**, Sharpe 0.35, worst fall −30% |
| Buy & hold | +203%/yr, worst fall −96% | −67.8%/yr, worst fall −90% |

- **Default: long/short at 1x gross**, half the majors' cap. It is the only variant that made money after the
  split, and only weakly. Shorting memecoins risks squeezes.
- **Treat this sleeve as the speculative one.** The majors sleeve has the stronger evidence.
- **The app keeps checking:** it re-runs the test on Hyperliquid history every day.

### The old memecoin scalper (MEME desk)

Its paper record, 7–18 December 2026: 44 trades, an average of −13% each, 17 wins, and three total losses
(rugs, or no sell route).

- **Why it loses:** stops filled 3–13 points beyond their level, and the rugs alone cost about 7 points per
  trade on average.
- **Why its data can't fix it:** a backtest on its own recorded snapshots is inconclusive. Over half the
  simulated trades lose their price series mid-hold, because tokens drop out of tracking.
- **Recommendation:** stop it (STOP in MEMECOINS) and use the memecoin trend sleeve instead.

## Paper book details

- **Fills:** at Hyperliquid's live mid ± 0.02% slippage, plus the 0.045% taker fee. Hyperliquid's $10
  minimum order applies.
- **Funding:** charged hourly at Hyperliquid's live rate, for all the time a paper position is held, app open
  or not.
- **Data safety:** a coin whose daily data is missing or stale is left exactly as it is, so a feed problem
  never closes a position. A held coin that is delisted is sold.
- **Kill switch:** skips the rebalance.

## Live

Not wired yet. The Hyperliquid order adapter already exists (`engine/hl/live.js`). Live will use the same
gate as the other desks once the paper record passes (20 closing trades over 30+ days, net positive, drawdown
≤ 35%). Each rebalance will need your approval.

## Risks

- **Drawdowns of 45–60% happened** in testing and will happen again.
- **2015–2021 will not repeat:** judge the strategy by 2022–2026.
- **Trend following loses in choppy, sideways markets.**

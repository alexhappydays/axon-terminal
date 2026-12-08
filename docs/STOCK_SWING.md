# Stock bot: US swing desk (research and design)

Status: **paper only.** Trading 212 is connected read-only. No live stock order path exists in the code.

## What it does

Two long-only books with separate capital and limits, decided once a day after the US close and filled at the next open.

| Book | Universe | Entry | Exit | Default risk |
|---|---|---|---|---|
| CORE | Stocks trading ≥ $100M a day (20-day average), price ≥ $10, plus 18 liquid ETFs | Close above its 200-day average, 2-day RSI below 10, SPY above its 200-day average | Close back above the 5-day average; 10-session time stop; 3×ATR stop | 1% of book equity per trade, max 6 positions, max 25% in one |
| SMALL | Stocks trading $5M–$100M a day, price ≥ $3 | New 252-day closing high, close > 50-day > 200-day (50-day rising), volume ≥ 1.5× its 50-day average, close in the top 40% of the day's range, one-day jump ≤ 15%, IWM above its 200-day average | 2×ATR initial stop, 3×ATR trailing stop from the highest close, close below the 10-day average once in profit, 30-session time stop | 0.5% per trade, max 6 positions, max 12% in one |

Each book also has these limits: new entries per day, a daily loss stop, and a drawdown stop from the book's peak. The drawdown stop halts new entries until you raise it or reset the book. The other limits are the kill switch, pause, a fresh-data check, a known market regime, a check that a symbol is not held in the other book, and (optionally) that Trading 212 lists the stock. See `engine/stocks/swing/risk.js`.

**Modes.** In AUTO, paper orders are placed after the close. In APPROVE, entries wait overnight for you to approve, and unapproved entries lapse at the open.

## Data

- **Daily bars:** Alpaca `/v2/stocks/bars`, `1Day`, adjusted, `feed=sip` (all US exchanges). The free plan serves full-market data as long as it is more than 15 minutes old. Requests end 20 minutes in the past, and the scan runs after 16:20 New York time (21:20 UK).
- **Universe:** active, tradable Alpaca assets on NYSE, Nasdaq, NYSE Arca, NYSE American and Cboe BZX. Warrants, units, rights, preferreds and notes are excluded. When Trading 212 is connected, only stocks it lists are kept.
- **Bar storage:** the first run fetches about 15 months of bars for the whole universe and keeps symbols trading at least $2M a day at a price of at least $2. Later runs top up the last 10 days, and the full refresh repeats weekly. The cache is `data/stocks/swing-bars.json`.
- **Marks and paper fills:** prices come from the free IEX feed (one exchange). A queued order fills at the first IEX print after the open. Entries that have not filled 30 minutes after the open are cancelled, not chased.

## Backtest (`scripts/swing_backtest.js`)

The test used daily history for 2,403 US stocks from 2010-01-01 to 2026-12-04, from the public dataset `eshaanmattoo/us_stocks` (adjusted OHLCV, one file per listed symbol).

- Signals are read at the close and filled at the next open.
- Resting stops fill at the stop, or at the open if the price gaps through it.
- The rules were fixed first, then checked on 2010–2019 and 2020–2026 separately.

| Scenario | CORE PF (before 2020 / from 2020) | SMALL PF |
|---|---|---|
| No costs | 1.21 / 1.12 | 1.46 / 1.18 |
| Slippage only (core 0.05%, small 0.15% each way) | 1.12 / 1.06 | 1.28 / 1.04 |
| Trading 212 on a GBP account (+0.15% FX each way) | **0.84 / 0.87** | **1.12 / 1.00** |

For comparison, the benchmark (equal-weight top 500 by traded value, buy and hold) returned 14.2% / 8.6% a year, with maximum drawdowns of −28% / −43%.

**Verdict.** The signals have a small edge before costs, in both periods. On a GBP Trading 212 account, the per-trade FX fee wipes it out. Neither book beat holding the market.

**Alternatives tested, none better out of sample:**
- 2-day RSI below 5 or below 15
- no market filter
- a 5-session time stop
- volume ×1.2 or ×2
- trailing stops of 2 or 4 ATR
- a 15-session hold
- no cap on traded value for SMALL
- no stop for CORE
- monthly momentum rotation (CORE returned 8.6% a year, but with a −57% drawdown)
- monthly 52-week-high rotation

**Caveats:**
- **Survivorship bias:** only stocks listed today are in the dataset, so delisted losers are missing. This flatters SMALL most.
- **Market filters:** the backtest used equal-weight proxies built from the same data; the app uses the real SPY and IWM.
- **Slippage:** it is fixed per book. Real small-cap opens can be wider.

To reproduce:

```
node scripts/swing_backtest.js <csv-dir> --grid                   # defaults plus neighbours
node scripts/swing_backtest.js <csv-dir> --only --bcore '{"fxBps":0}' --bsmall '{"fxBps":0}'
node scripts/swing_backtest.js <csv-dir> --rotation
```

## What would have to change before live

1. **Costs.** The edge only survives without the per-trade FX fee. Check whether Trading 212 offers you an account whose main currency is USD (US shares would then need no conversion per trade), or accept that this strategy cannot pay its costs on a GBP account.
2. **A paper record.** Before anything goes live: 100+ closed paper trades per book, profit factor ≥ 1.2 after costs, and drawdown inside the book limit. Live would use APPROVE mode only, with a native confirmation for every entry.
3. **A live adapter.** Trading 212 order placement is not idempotent (a retried request can duplicate an order). A live adapter must never retry an order blindly, and must reconcile from Trading 212's positions and order history.

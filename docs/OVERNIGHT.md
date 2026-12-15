# NT · Overnight Nasdaq

**The rule:** buy the Nasdaq-100 at the US close, sell it at the next open. Every trading day, nothing else.
No filters, no stops, no forecasts. Command `NT` (or `NIGHT`).

This replaced the headline news trader on 2026-12-15. The headline trader's code and records are kept, but it
is no longer started or shown.

Not investment advice. Past and simulated results say nothing about the future.

## Why it might work

Over long periods, almost all of the US stock market's return has come while the exchange is closed, not
during the trading day. Researchers at the LSE (Lou, Polk and Skouras, *A tug of war: overnight versus
intraday expected returns*, Journal of Financial Economics, 2019) link the split to different investor
groups trading near the open and the close. The effect is documented and persistent. It is also small per
night, which makes costs the whole question.

It has failed in practice before: two NightShares ETFs (NSPY, NIWM) that held stocks only overnight closed in
2023 after a year behind their benchmarks. Implementation costs were part of the reason.

## 17-year backtest

`scripts/overnight_backtest.js` uses the same rules and cost models as the desk (`engine/overnight/logic.js`);
the recorded result is in `engine/overnight/research.js`.

- **Data:** QQQ daily open and close, split- and dividend-adjusted.
- **Window:** close of 2009-12-14 to the open of 2026-12-14, 4,275 nights.
- **Cross-check:** three independently published copies of the series agreed on every overnight return to
  within 0.0001% on average.

| Before costs | Overnight only | Buy & hold | Daytime only |
|---|---|---|---|
| Annual return | 12.8% | 17.9% | 4.6% |
| Sharpe ratio | 1.00 | 0.90 | 0.36 |
| Worst drawdown | −27% | −35% | −25% |

- Nights up: 56.4%. Average night: **+5.1 bp** (0.051%). That figure is also the break-even cost per round trip.
- Both halves of the window earn about 5 bp a night (5.2 and 5.0).
- **Worst night:** −9.5%, the close of 13 March 2020 to the open of 16 March 2020.

### Net of costs, by venue (1x; 2x in brackets)

| Venue | Cost a night | Annual return | Sharpe | Worst drawdown |
|---|---|---|---|---|
| **Nasdaq micro futures (MNQ) via IBKR**: the live venue | 0.86 bp | 10.3% (19.7%) | 0.83 | −29% (−51%) |
| QQQ through a US broker | 0.30 bp | 11.9% | 0.94 | −28% |
| IG spread bet, US Tech 100 | 2.83 bp | 5.0% (8.4%) | 0.44 | −34% (−57%) |
| Hyperliquid XYZ100 perp (temporary fee discount) | 4.08 bp | 1.7% (1.8%) | 0.20 | −36% (−60%) |

- **Futures:** the contract is priced off the index plus financing (the US rate minus the index's dividend
  yield). That financing is charged by the hour held, at each year's average rate. Interest the cash collateral
  earns at the broker is not credited, so these figures are conservative.
- **QQQ:** UK brokers cannot sell US-listed ETFs to retail clients (PRIIPs).
- **Spread bets and CFDs:** funding is charged on every position held past 22:00 UK, and three times on
  Fridays. That alone takes most of the edge.
- **Hyperliquid XYZ100:** standard fees are ten times the discounted ones, and at standard fees the strategy
  loses heavily.

## How the desk trades

### Paper (always on)

- **Book:** `overnight`, starting at $30,000 (enough for one MNQ contract at 2x).
- **Commit:** at each close (from 2 minutes before to 15 minutes after), the book goes long its equity × leverage.
  If the app was not running then, that night is not traded and is never back-filled.
- **Fills:** the QQQ last trade before the close and the first trade after the open, from Alpaca's
  full-market (SIP) minute bars. They are read 20 minutes later, because the free plan only serves SIP data
  older than 15 minutes. The fills are real prints, not estimates.
- **Costs:** the chosen venue's cost model (default MNQ), using the US rate set in Settings.
- **Calendar:** NYSE holidays, early closes (13:00 New York) and weekends are handled. A Friday hold is three
  nights.
- **Without Alpaca keys:** the book waits, and after 4 days drops the hold instead of guessing.

### Live (IBKR micro Nasdaq futures)

Owner's choices (2026-12-15):
- At most **2x** leverage, and at most **one MNQ contract**.
- A hard cap of at most **$6,000** on the loss from a 10% overnight gap.
- One MNQ contract is about $50,000 of Nasdaq exposure. At 2x the IBKR account needs roughly $25,000 or more.
  A smaller account is told so, and no trade is proposed.

Each night:
1. **Proposal.** An hour before the close (setting), the desk reads the IBKR account and picks the front MNQ
   contract (rolling 8 days before expiry). It sizes the trade, runs the live gate, and asks for your approval
   in the app and on Telegram or Discord.
2. **Approval.** You approve in the app and confirm in a native dialog. Nothing an agent or the window sends
   can approve. An unapproved night is skipped.
3. **Buy.** The approved buy goes in 20 seconds before the close, as a market order with a client order id.
4. **Sell.** The sell goes in automatically 5 seconds after the open. A sale never needs approval. It sells at
   most what this desk bought and IBKR shows as held, so your own MNQ positions are never touched.

**Order safety.** Orders are sent once. A timeout or server error is an unknown outcome: it is resolved by the
client order id, never by sending again (IBKR also refuses a duplicate id). A failed sell is retried at most 5
times, each with a new id, and only once IBKR shows no working sell. After that it alerts you to sell by hand.

### The live gate (all must pass)

- **Paper record:** 20 settled nights over 30+ days, net positive, drawdown ≤ 15%, profit factor ≥ 1.0.
  This is a lower bar than the general 1.2, because the strategy's own long-run profit factor is about 1.2. The
  backtest is the evidence of edge; the paper record is the evidence that the desk runs correctly.
- **Cap:** your cap is set, ≤ $6,000.
- **Account:** the IBKR account is readable, and its net liquidation covers the cap.
- **Authorization:** you have authorized live trading.
- **Adapter:** validated within 30 days on an IBKR **paper** account. The validation places a resting MNQ buy
  15% under the market, finds it by its id, cancels it, and confirms it is gone.

**IBKR paper accounts** (ids starting `DU`) waive the paper-record and funds checks. This gives a full
end-to-end run with simulated money, still with your nightly approval.

## Setting up IBKR

1. Open an IBKR Pro account (IBKR's Web API supports Pro accounts only). Enable futures trading permissions.
   Subscribe to CME real-time data, which is needed for the price.
2. Download IBKR's **Client Portal Gateway**. It needs Java. Run it on the same computer as AXIOM.
3. Open `https://localhost:5000` in your browser and log in to your IBKR **paper** account.
4. In NT, press **VALIDATE ON IBKR PAPER**.
5. Set your cap, authorize live trading, and switch NT to **LIVE**. Each night you approve the trade; you can
   run a full test on the paper account this way.
6. For real money, log the gateway into your live account once the paper record has passed.

Keep the gateway logged in from the approval until the next open. It logs out once a day and after
inactivity; the desk keeps the session alive while in LIVE mode and alerts you if the sell is blocked. The
headless server never trades live.

## Risks

- **Gaps.** Futures are leveraged. A −9.5% night on one contract loses about $4,800.
- **Missed exits.** If the gateway is logged out or the computer is asleep at the open, the sell waits until
  it can run. Keep the machine awake.
- **The edge can shrink.** Costs matter more than anything else.
- **Tax.** Futures gains are taxable in the UK. Records are in the app's audit log and IBKR statements.

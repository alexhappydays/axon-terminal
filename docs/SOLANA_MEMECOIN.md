# Solana memecoin desk (MEMECOINS view)

The desk trades the markets that Axiom's Pulse shows: Solana memecoins after they leave the launchpad. Axiom has no public trading API, so the desk trades the same pools directly on-chain through Jupiter Swap V2. It starts in **paper** mode. Live mode exists only behind its own gate (below).

> Not financial advice. Most memecoin strategies lose money once fees, slippage, MEV and rugs are counted. This desk is built to measure whether its strategy has an edge on real quotes before any SOL is at risk, not to promise one.

## 1. What the historical data says

### MELT / MemeTrans dataset (41,470 Pump.fun migrations, Dec 2024 to Feb 2025)

Source: github.com/git-disl/MELT, paper arXiv:2602.13480. The analysis below uses the repository's `label.csv` (per-token `min_ratio` and `return_ratio`), `memecoin_list.jsonl`, `metadata.jsonl` and `sol_hourly.txt`. Returns are capped at the 1st and 99th percentile because a handful of corrupt records (up to +38,000,000x) distort the mean.

- `min_ratio`: lowest price within 20 minutes after migration, divided by the migration price.
- `return_ratio`: buy at the migration price, sell at a random time within the next hour.

| Finding | Number |
|---|---|
| Labelled high-risk (min_ratio < 0.3 or manipulated) | 84.1% |
| Median return, buying at migration and selling within 1 h | **-68.4%** |
| Share of those trades that were profitable | 19.7% |
| Share losing more than half | 62.8% |
| Traded at least 12% below migration price within 20 min | **91.1%** |
| Mean return with a 12% stop (optimistic: no gap slippage, no fees) | +2.3%, 6.7% win rate |

Survivors behave differently:

| Lowest price in first 20 min (vs migration price) | Tokens | Median 1 h return | Win rate |
|---|---|---|---|
| below 30% | 27,988 | -81.8% | 3.4% |
| 30–50% | 4,011 | -33.0% | 28.3% |
| 50–70% | 3,022 | -1.3% | 49.4% |
| 70–88% | 2,757 | +25.3% | 65.0% |
| never below 88% | 3,692 | +57.5% | 75.5% |

These buckets condition on the first 20 minutes, which overlap the 1 h window, so they are partly mechanical and cannot be traded as shown. They support one design rule: wait out the dump window, and only consider tokens that have held up.

Other findings:
- Having Twitter, website or Telegram links did **not** lower risk. With Twitter, 81.8% were high-risk; without, 72.2%.
- The SOL 24 h trend at launch made no measurable difference (19–20% win rate in every bucket).
- Launch hour mattered somewhat: 08–12 UTC cohorts had a median of -45.9% and a capped mean of +2.4%, against about -70% for 16–24 UTC. This is from one 3-month window, so it is recorded as a feature and not used as a filter.
- The paper reports that high-risk launches have shorter sales, fewer buy transactions, larger average buys, fewer holders at migration, and more concentrated early holdings (first 10 buyers hold about 17 points more supply; bundling lifts top-10 share by about 24 points).

To reproduce: clone the MELT repository and run `python3 scripts/melt_analysis.py path/to/MELT` (pandas, numpy). It uses only files in the MELT repository.

### Wider context
- Pump.fun graduation (reaching the DEX) has mostly run below 1–2% of launches, with spikes after incentive changes in 2026.
- Survival trackers report that most new tokens stop trading within a day or two, and only a few percent are still traded after a week.
- A study of 655,770 Pump.fun tokens (Sep 2025, arXiv:2602.14860) found fast liquidity accumulation is the strongest predictor of graduation, and bot-dominated trading lowers it. Neither applies directly: this desk does not trade the bonding curve.

## 2. Strategy: `survivor-momentum` v2

`engine/solana/strategy.js`. Pure, deterministic, unit-tested. Each rule maps to a finding above.

| Rule | Default | Why |
|---|---|---|
| Pair age | ≥ 45 min, ≤ 72 h | 91% of migration buys trade 12% under entry within 20 min |
| Survivor filter | change since launch ≥ -30% (h6 window under 6 h, h24 under 24 h) | Observable proxy for "held ≥ 70% of migration price" |
| Participation | ≥ 150 buys in 1 h, ≥ 30 in 5 min | High-risk launches have fewer buys and holders |
| Buy pressure | 5 min buy/sell ≥ 1.25 | Momentum continuation |
| Move | 5 min change +2% to +25%; 1 h change ≥ 0 | Momentum without chasing a vertical candle |
| Volume acceleration | (5 min vol × 12) / 1 h vol ≥ 1.5 | Activity is rising now |
| Liquidity | $40k – $3M; FDV/liquidity ≤ 25 | Executable size, not a thin trap |
| Confirmation | 2 snapshots ≥ 20 s apart, both passing | Filters one-print spikes |
| Socials | not used | No protective value in the data |

The score (0–100) only ranks candidates. It is not a probability.

**Safety** (`safety.js`), fail closed: mint authority revoked; freeze authority revoked; top-10 token accounts excluding the largest (normally the pool vault) ≤ 30% of supply; Jupiter buy-then-sell round-trip loss ≤ 6% (catches sell taxes and honeypots); entry price impact ≤ 2%.

**Exits**: stop 15%, take-profit 35%, trailing 10% once +20%, liquidity collapse 50%, maximum hold 45 min, and exit when there has been no sell route for 3 checks. The exits are **not** calibrated by the dataset. MELT has no entry-after-45-min price paths, so treat them as starting points and use the recorded snapshots to calibrate them.

**Risk gate** (`risk.js`), independent and fail closed: kill switch, desk pause, feed health, snapshot ≤ 30 s and quote ≤ 5 s old, max 3 open in paper (1 in live), 5 entries/hour, 60 min per-token cooldown, 0.5 SOL daily loss stop, a 60 min pause after 4 losses in a row, and size = min(0.1 SOL, 0.25 SOL, 5% of equity, live cap).

## 3. Paper fills

Paper fills are priced from a real Jupiter executable quote at decision time, then charged a 1% haircut per side (latency/MEV), priority and signature fees, and about 0.002 SOL token-account rent. Open positions are marked at their executable sell value. A token with no sell route is booked as a total loss. These are conservative, but still simulated.

## 4. Live mode

`engine/solana/livegate.js` keeps live locked until **every** check passes:

1. Paper record for the current strategy version: 100+ closed trades, profit factor ≥ 1.2, net positive, max drawdown ≤ 30%.
2. A dedicated hot-wallet key is stored (Settings › API keys; encrypted with Windows `safeStorage`; it never leaves the engine process).
3. A hard cap per trade of at most 1 SOL.
4. The wallet holds the cap plus fees and a reserve.
5. You have authorized live trading (native confirmation dialog).
6. The swap self-test passed in the last 24 h: a real order is built for your wallet and signed, but **not sent**.
7. The kill switch is armed.

In live mode, entries become **proposals**. Each needs your approval within 60 s through a native confirmation dialog that the web UI cannot click through. On approval the engine re-runs the strategy on current data, re-quotes, re-runs the risk gate and the live gate, and aborts if the price moved more than 3% against the approved quote. One live position at a time. **Exits are automatic**, because getting out must never wait for a click. A send whose outcome is unknown is marked UNKNOWN and reconciled from on-chain balances; it is never re-sent. Live P&L is measured from wallet balance changes.

Transactions are signed with node:crypto ed25519 (`engine/solana/signer.js`, no added dependency). During development the signer was cross-checked against `@solana/kit` in 225 cases (base58, legacy and v0 messages, fee-payer and non-fee-payer slots) and produced byte-identical signed transactions.

## 5. Data and limits

- DexScreener (discovery: token profiles and boosts; pairs by token), Jupiter Swap V2 `/order` and `/execute` (`api.jup.ag/swap/v2`, keyless at about 0.5 req/s or with your key), and your Solana RPC.
- Assumption to verify on first run: Jupiter's `priceImpact` is read as a percent. Risk does not depend on it alone; the round-trip check is unit-free.
- Snapshots are written to `%APPDATA%\AXIOM Terminal\data\solana\snap-YYYY-MM-DD.jsonl` with 14-day retention, so a replay backtester can be built on real data.
- Not yet built: a replay backtester for this desk, token-account rent reclaim after exits, Jito tips, wallet-cluster and bundle detection (the strongest MELT feature group needs transaction-level data).
- UK: unregulated crypto, with no FCA or FOS protection. Each swap is a disposal for HMRC.

## 6. Verification

`npm test` runs these suites: `test/solana-units.test.js` (signer, parsing, strategy, safety, risk, book, live gate, live swap), `test/solana-desk.test.js` (paper pipeline, unsafe tokens, rug handling, kill switch, person-only controls, snapshot recording, full live approval path, reconciliation), `test/solana-ipc.test.js` (channel validation and key formats) and `test/views-meme.test.mjs`. All use fixture data (`test/harness/solana-mock.js`), never a live market.

## v3 (2026-12-08): faster, and adapts to live data

**Why.** v2 found tokens by GeckoTerminal's *24-hour* trending list. It judged momentum only by DexScreener's rolling 5-minute and 1-hour windows, which lag by minutes. It also required two snapshots 20 s apart, capped Jupiter at 28 calls/min even with a key, and never adjusted its thresholds.

**Changes.**

Cadence:
- **Discovery:** GeckoTerminal trending, ranked by `duration=5m` and `1h` once a minute each, and by `24h` every 5 minutes. GeckoTerminal's public cache is 60 s, so faster polling gains nothing. DexScreener's promoted lists are read once a minute.
- **Refresh:** "hot" tokens (held, signalling, near a signal, or moving in the last 5 minutes) refresh every 4 s; all tracked tokens refresh every 12 s. Positions are checked every 3 s, with exit quotes at high priority.
- **Jupiter budget:** 55 calls/min with a key (the free key allows 60), 28 without one (keyless allows 30).

Live features, from the desk's own history (`liveFeatures`):
- **1-minute and 3-minute price change**, in the quote token.
- **Distance below the token's own 5-minute high.**
- **3-minute liquidity trend.**

An entry now also needs 45 s of the desk's own history and a last minute that isn't falling. The price must be within 8% of its 5-minute high, so a fading spike is refused, and liquidity must not be draining. Confirmation now takes 8 s instead of 20 s.

New exits:
- **Breakeven lock:** once a trade reaches +12%, it is closed if it falls back to +1%.
- **Momentum died:** after 8 minutes, a 3-minute fall of 6% or more while not in profit.
- **Liquidity drain:** liquidity down 25% in 3 minutes.
- **Max hold:** cut from 45 to 30 minutes.

**Adaptive layer** (`engine/solana/adaptive.js`): every passing signal is scored by the price 10 minutes later, net of an estimated 3% round-trip cost. The median of the last 20 outcomes, plus market breadth (the share of tracked tokens up over 5 minutes), sets the level:

| Level | When | What changes |
|---|---|---|
| HOT | median ≥ +4% net, ≥ 55% positive, breadth ≥ 50% | relaxes volume acceleration, the 5-minute move and confirmation |
| NORMAL | otherwise | base strategy |
| CAUTIOUS | median < −1.5% net, or breadth < 30% | min score 55, last minute ≥ +0.5%, 5-minute move ≤ 20%, stronger buy/sell ratio |
| DEFENSIVE | median ≤ −6% net | min score 65, last minute ≥ +1.5%, 5-minute move ≤ 15%, 1.5× buyers, within 5% of the 5-minute high |

Guards on the adaptive layer:
- It needs 8 outcomes before it can move.
- It moves one level at a time, at most every 3 minutes.
- It never changes pair age, the survivor filter, liquidity or the safety checks.
- Every change is logged in the decision stream.
- It can be switched off with ADAPTIVE in the view.

The strategy version is now 3. The live gate counts only v3 paper trades, so the 100-trade record starts again.

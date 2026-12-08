# AXIOM implementation plan

Source: *AXIOM / Institutional Crypto Intelligence Terminal – Master implementation directive* and the
13-page visual reference book. This file is the task ledger. Status values: **DONE** (built, tested,
in the app), **PARTIAL** (some of the module exists and works; listed gaps remain), **BLOCKED** (needs a
decision or a data source we may not use), **NOT STARTED**.

Ground rules carried from the directive: paper trading is the default and live execution stays off;
no fabricated data; fixtures are labelled; zero trades is a valid outcome (the 1–5 trades/hour figure
is an exploration target, never a quota); provider restrictions are never bypassed.

## Ledger (updated 2026-12-05)

| # | Module | Status | What exists | What is left |
|---|--------|--------|-------------|--------------|
| 01 | LIQ book heatmap | **DONE (slice 1)** | `engine/market/depth.js`, `engine/market/liqwatch.js`, Markets › Liquidity tab, palette `LIQ`. Real L2 snapshots (Hyperliquid aggregated REST every 2 s; other venues via their book stream), stale hatching, gap shading, trade bubbles, depth bands 10/25/50/100 bps, wall *candidates*, added/removed liquidity per interval. 7 + 4 tests. | No stored history (starts when the tab opens). No spoof/iceberg detection (not provable from L2 snapshots; deliberately not claimed). |
| 02 | Liquidation engine | **BLOCKED** | Top bar shows "N/A, no feed". | Observed liquidations need Binance/Bybit streams, which are geo-restricted here (HTTP 451 / 403). An *estimated* leverage-cluster model may be built later, labelled "estimated", never shown as observed. |
| 03 | FLOW footprint | **DONE (slice 1)** | `engine/market/footprint.js`, Markets › Footprint tab, palette `FP`. Bid×ask per level, delta, CVD (UTC reset), POC, value area, diagonal imbalances, absorption *candidates*, large-trade tape, volume profile. 8 tests. Existing Order-flow tab kept. | Stacked-imbalance overlay, session profiles beyond the held trades. |
| 04 | WHALE | PARTIAL | Markets › Whales (Hyperliquid large trades / tracked wallets). | Entity labelling with confidence; cross-venue. |
| 05 | DERIV | PARTIAL | Hyperliquid funding/OI; Binance/Bybit *predicted* funding via Hyperliquid's own endpoint. | Multi-venue OI/basis needs OKX / Deribit / Kraken Futures / dYdX: waiting on the user's eligibility decision. |
| 06 | OPT | BLOCKED | — | Deribit is the only usable options source; gated on the same eligibility decision. |
| 07 | RADAR | PARTIAL | Scanner, alerts, news intelligence. | Unified anomaly ranking with reasons. |
| 08 | CAP | PARTIAL | On-chain view (DefiLlama stablecoins, fees, protocols). | Capital-rotation view across sectors (CoinGecko categories). |
| 09 | MEM | PARTIAL | Research › Memory (BM25 search). | Similar-situation retrieval with outcomes. |
| 10 | REGIME | PARTIAL | `strategy.js` regime classification used by the desk. | A view showing the current regime, its inputs and history. |
| 11 | XVEN | PARTIAL | `hub.quotes` / basis in the scanner. | Fee-adjusted cross-venue spread view. |
| 12 | FUND/CAL | PARTIAL | Markets › Funding and Calendar. | Settled-vs-predicted reconciliation across venues (depends on 05). |
| 13 | LAB | DONE | Research › Backtest, Model, Evolve, Long history. | — |
| 14 | ORACLE | PARTIAL | Agent forecasts. | Calibration (Brier / reliability) per agent. |
| 15 | ALPHA | NOT STARTED | — | Research queue that turns findings into testable, gated hypotheses. |

## Waves

- **A – foundations:** docs (this set), data catalog, risk policy. *Done in this slice.*
- **B – market microstructure:** 01 LIQ, 03 FLOW. *Slice 1 done.*
- **C – cross-venue:** 11 XVEN, 05 DERIV, 12 FUND. *Next; 05 needs the eligibility decision.*
- **D – positioning:** 02 liquidations (estimated, labelled), 04 WHALE.
- **E – context:** 08 CAP, 10 REGIME, 07 RADAR.
- **F – learning:** 09 MEM, 14 ORACLE calibration, 15 ALPHA.
- **G – options:** 06 OPT (gated).

## Rollback

Each install keeps the previous build in `app-prev` and a data backup in `data-backup/<name>`
(secrets excluded). To roll back: close AXIOM, rename `app` → `app-broken`, rename `app-prev` → `app`,
relaunch. The new tabs add no stored data and no settings, so data needs no rollback for this slice.

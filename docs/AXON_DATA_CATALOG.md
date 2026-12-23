# AXIOM data catalog

Every number on screen comes from one of these sources. Nothing is synthesised; test fixtures live
only under `test/` and are named as fixtures. Credentials are referenced by **name only**; values live
in the app's encrypted secrets store and are never written to docs, logs or the renderer.

## In use

| Source | What | How | Freshness / limits | Used by |
|--------|------|-----|--------------------|---------|
| Hyperliquid info API | Perp mids, candles, funding, OI, predicted funding (incl. Binance/Bybit *as reported by Hyperliquid*), L2 book (aggregated via `nSigFigs`) | REST + WebSocket | WS live; REST L2 polled every 2 s for LIQ (fine = 4 sig figs ≈ ±0.45%, wide = 3 ≈ ±4.5%; 20 levels/side) | Terminal, Markets, LIQ, FLOW, desk |
| Hyperliquid trades | Executions with aggressor side | WebSocket | Live; history starts when the app starts | FLOW, LIQ bubbles, Whales |
| Coinbase, Kraken (spot), Binance.US | Spot quotes, trades, books | Public WS/REST | Live | Scanner, XVEN, LIQ/FLOW venue switch |
| DefiLlama | Stablecoins, fees, protocols / TVL | Public REST | Hourly-ish | On-chain |
| CoinGecko | Categories | Public REST | Rate-limited | On-chain, CAP (planned) |
| Binance public archive (data.binance.vision) | Historical spot 1 h klines since 2017-08 | Static files | Historical only | Long-history study |
| Bitstamp | BTC 1 h history since 2012 | Public REST | Historical only | Long-history study |
| News feeds | Headlines (untrusted text, never instructions) | RSS/REST | Minutes | News intelligence |

## Probed and not used

| Source | Result from this machine | Decision |
|--------|--------------------------|----------|
| Binance futures | HTTP 451 (restricted location) | **Not used. Will not be bypassed.** |
| Bybit | HTTP 403 (country) | **Not used. Will not be bypassed.** |
| OKX, Deribit, Kraken Futures, dYdX indexer | Reachable | **Disabled until the user confirms eligibility** under each venue's terms for their jurisdiction. |

## Credential names (values never shown)

Secret store names (`engine/engine.js` `SECRET_NAMES`): `anthropic`, `x`, `cryptopanic`, `telegram`,
`discord`. All optional; each feature that needs one says so when it is missing. Paper trading needs no
exchange keys; live-trading keys are not configured and live execution is disabled.

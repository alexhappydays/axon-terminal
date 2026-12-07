# AXIOM 2.0 equities: architecture decisions

## ADR-1: Stocks are a separate path that shares infrastructure, not models

**Context.** The crypto desk is tied to Hyperliquid throughout: risk checks "market known" through `hub.ctx`, the agents' pickers, the backtester and funding.

**Decision.** US equities have their own pieces:

- venue `us`
- `StockDesk`
- `StockPaper` book
- security master
- EDGAR connector

Equities share these with crypto:

- the HTTP and WebSocket helpers
- the store
- the candle service and charts
- the audit log
- the global kill switch, which blocks opening stock orders

Stock models, evaluation histories and execution policies are separate. Automatic stock trading stays off until a session-aware stock retest passes (P5.3).

## ADR-2: The market mode is a display state

`STOCKS | CRYPTO | GLOBAL` lives in the renderer, stored as `ui.json` `mode`.

- It follows the visible view.
- The engine never reads it.
- Switching mode cannot start or stop agents, change the environment, open orders or risk limits.

## ADR-3: Instrument identity

- An equity's id is `us-eq:<Alpaca asset UUID>`.
- Alpaca keeps the asset id when a ticker changes.
- When a ticker is reused, the new security has a new id, and the old instrument keeps its history with status `symbol-reassigned`.
- The SEC CIK identifies the issuer; share classes stay separate instruments.

**Limitations**

- Delisted names are not loaded yet.
- The ETF flag is a name heuristic, labelled as one.

## ADR-4: Honest coverage over implied coverage

- IEX is labelled single-exchange.
- Index levels are replaced by labelled ETF proxies.
- Movers come from Alpaca's screener and are labelled as such.
- Each capability in `providers.js` is one of: `yes`, `partial`, `no`, `not integrated`, `needs plan`.
- Missing values display `N/A` and are never zero-filled.

## ADR-5: EDGAR fair access

- The User-Agent is the user's own contact, stored encrypted as the secret `secContact`.
- The contact is sent only to sec.gov and is never written to caches or logs.
- Requests are spaced at least 150 ms apart.
- Responses are cached: tickers for 24 h, submissions for 6 h, company facts for 24 h, trimmed to the concepts AXIOM uses.
- When a fetch fails, the cached copy is served and marked stale.

## ADR-6: Derived numbers are marked

AXIOM derives three kinds of value; each carries its method and is shown marked as derived:

- Q2 and Q3 from year-to-date cash-flow facts
- Q4 as full year − Q1 − Q2 − Q3
- free cash flow, margins and TTM

EPS is never derived. Restated values keep the first-reported number alongside.

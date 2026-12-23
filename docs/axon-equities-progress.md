# AXIOM 2.0 equities: implementation ledger

The source of truth for progress on the AXIOM 2.0 multi-asset directive (`AXON_2_0_Stocks_Multi_Asset_Master_Prompt.md`).
Each item has one status:

- **DONE**: built and tested in this repo.
- **PARTIAL**: works, but with the stated gaps.
- **BLOCKED**: needs a credential, a licence or a decision.
- **TODO**: not started.

Nothing marked DONE was claimed without a test run. "Verified live" means it was checked against the real provider. Everything else was tested against fakes only.

## Phase 0 audit (2026-12-05)

### Stack

- Electron 45.
- The engine runs in a utilityProcess (`engine/`). The renderer uses plain ES modules (`renderer/`).
- IPC is validated in three places, `main.js`, `preload.js` and `engine/ipc.js`, and each channel must be listed in all three.
- No database. JSON files are kept by `engine/store.js`, with atomic writes and quarantine on corruption.
- Tests run on `node:test` with `npm test`.

### Baseline

734/734 tests passed before any AXIOM 2.0 change.

### Crypto systems preserved

Nothing below was changed or removed:

- Hyperliquid, Coinbase, Kraken and Binance.US venues; the hub; candles; depth; footprint; the liquidity heatmap.
- Risk engine, kill switch, live gate, paper books, execution.
- Agents A01–A09, memory, research, backtester, evolution, model.
- News and intel, on-chain, alerts, Discord and Telegram.

### Stocks code that existed before this directive

- Alpaca IEX data venue `us`.
- NYSE calendar (`uscal.js`).
- A separate stock paper book.
- Databento CME history downloader.

### Security findings

1. **Fixed: stock order cancel and close were refused.** The `stocks:cancel` validator in `main.js` had lost its backslashes (`/^Sd{1,9}$/`), so every Cancel was refused. The stock-symbol regexes also used an unescaped `.`. The renderer swallowed the refusal silently. All three are fixed and covered by a regression test in `test/equities.test.js`.
2. **Open, needs review: the agent context exposes every stored secret.** It offers `secrets: () => ({...secretsMap})` (`engine/engine.js`). No file in `engine/agents/` calls it today (checked 2026-12-05), but the directive says agents must not have access to secrets at all. The plan is to remove it in P5.0.
3. **Open, needs review: agents can change settings.** Agents can call `setSettings(patch, 'agent')`. This must be limited so agents can never change risk policy or credentials (Phase 5 / Phase 6).

### Credentials and data

| Credential | State |
|---|---|
| Alpaca free keys | Present on the user's machine (13,523 instruments listed) |
| SEC EDGAR contact | **Not set.** EDGAR stays off until the user enters it |
| Databento | Key optional. Downloads are bought per use, after an in-app price confirmation |
| FRED, options, SIP, estimates, short interest | None |

## Dependency-ordered task list

Each line is `ID: task [STATUS]`. An arrow (`→`) lists what the task depends on.

### Phase 0: audit and foundations

- **P0.1** Repo audit and baseline tests [DONE]
- **P0.2** Ledger, ADR, provider matrix, data dictionary, test report (`docs/axon-equities-*.md`) [DONE]
- **P0.3** Performance baseline (p50/p95 of event lag and renderer frame time) [TODO]
- **P0.4** Screenshots of the existing crypto workspaces for the regression record [PARTIAL: earlier sessions have them]

### Phase 1: market modes and security master

- **P1.1** STOCKS | CRYPTO | GLOBAL switcher in the header [DONE]
  - The mode is persisted (`ui.json` key `mode`) and follows the visible view.
  - It is display-only: it never touches agents, orders, the environment or risk limits.
- **P1.2** EQUITIES workspace with Market, Company, Paper desk and Data sources tabs, plus the GLOBAL workspace [DONE] → P1.1
- **P1.3** Stock context strip in the header [DONE] → P1.1
  - Shows US session, ETF proxies, feed state, paper equity, AUTO off.
- **P1.4** Security master (`engine/stocks/secmaster.js`) [DONE]
  - Immutable id `us-eq:<Alpaca asset UUID>`; ticker history; ticker reuse kept apart; inactive status.
  - SEC CIK join; ETF and leveraged/inverse flags by name heuristic, labelled as such.
- **P1.5** Provider capability registry (`engine/market/providers.js`) and the Data sources page [DONE]
- **P1.6** Instrument search with crypto-ticker collision warning (`stocks:search`) [DONE] → P1.4
- **P1.7** Command bar [PARTIAL]
  - Added: `STOCKS`, `CRYPTO`, `GLOBAL`, `MKT`, `CO`, `FIN`, `FIL`, `EXEC`, `DATA`; `STK` now opens the EQUITIES paper desk.
  - Not done: mode-aware routing of shared codes (`SCAN`, `FLOW`, `NEWS`, `CAL`); a typed ticker in the command line resolving to equities.
- **P1.8** Per-mode workspace state [PARTIAL]
  - Tabs and the open company are saved per view.
  - Not done: drawings per asset class, deep links (`?view=` works; `?mode=` does not).
- **P1.9** Live status for the crypto providers on the Data page [TODO] (they show UNKNOWN today)
- **P1.10** Resizable / detachable dock layout for STOCKS [TODO] (uses the existing fixed grids)

### Phase 2: data and core stock terminal

- **P2.1** Alpaca IEX stream, REST bars, snapshots, listing [DONE earlier; verified live 2026-12-05]
- **P2.2** Benchmark ETF proxies, one call a minute [DONE; not yet verified live]
- **P2.3** Alpaca screener: movers and most active [DONE against fakes; not yet verified live]
  - The page shows the error text if the free plan refuses the call.
- **P2.4** Stock charts through the existing chart (`us:SYMBOL`) [PARTIAL]
  - Missing: session shading, extended-hours toggle, split/earnings markers.
- **P2.5** Raw vs adjusted bars; corporate actions store [TODO] → P1.4
- **P2.6** Trade corrections/cancels, halts (stream `x` / `s` messages are parsed but not acted on) [TODO]
- **P2.7** Time and sales with trade conditions; quote-rule side inference labelled "inferred" [TODO]
- **P2.8** Broad scanner (low-frequency snapshots in batches across the listing) [TODO] → P1.4, P2.3
- **P2.9** SIP / consolidated data [BLOCKED: paid plan, needs the user's decision]

### Phase 3: visualisation and fundamentals

- **P3.1** SEC EDGAR connector (`engine/stocks/edgar.js`) [DONE against fakes; NOT verified live]
  - Profile, filings, XBRL financials, derived Q4 and YTD quarters, TTM, restatements, stale cache.
  - Live use needs the user's SEC contact.
- **P3.2** Company page: profile, statements, revenue and net income chart, filings list [DONE] → P3.1
- **P3.3** Filing text and section-level diff [TODO] → P3.1
- **P3.4** Sector treemap and breadth over a declared universe [TODO] → P2.8, plus SIC codes per CIK
- **P3.5** Earnings calendar [BLOCKED for estimates (licensed); TODO for reported dates from 8-K item 2.02]
- **P3.6** Valuation and peer comparison [TODO] → P3.1, P2.2

### Phase 4: advanced research

- **P4.1** Options chains / IV / OI [BLOCKED: licensed OPRA feed]
- **P4.2** 13F ownership, Form 4 insiders (EDGAR) [TODO] → P3.1
- **P4.3** Short interest (FINRA files) [TODO]
- **P4.4** Macro with vintages (FRED/ALFRED) [BLOCKED: free FRED key from the user]
- **P4.5** ETF profiles and holdings [TODO, licence-dependent]
- **P4.6** Factor analytics [TODO] → P2.8, P3.1

### Phase 5: AI and Alpha Lab (equities)

- **P5.0** Scope agent capabilities [TODO, first]
  - Remove the secrets map from the agent context.
  - Read-only tool schemas per agent.
  - Tests that agents cannot change risk settings.
- **P5.1** Equity research agents (market, filings, fundamentals) producing `ResearchFinding` with evidence refs [TODO] → P5.0, P3.1
- **P5.2** Stock dataset builder: point-in-time universe, delisted names, availability timestamps [TODO] → P2.5
- **P5.3** Session-aware stock backtester and walk-forward retest (prerequisite for any automatic stock trading) [TODO] → P5.2
- **P5.4** Model registry, champion/challenger, promotion lifecycle for equities [TODO] → P5.3
- **P5.5** Equity memory namespace, kept separate from crypto [TODO]

### Phase 6: paper execution and risk (equities)

- **P6.1** Stock paper book: market/limit/stop, session-only fills, fees, borrow, kill switch, daily loss [DONE earlier]
- **P6.2** Explicit order state machine with idempotency keys and restart reconciliation [TODO]
- **P6.3** T+1 settlement ledger; account-policy table, including the FINRA intraday-margin transition [TODO]
  - Fail closed if the policy is unknown.
  - Today the book only warns about the legacy pattern-day-trading rule.
- **P6.4** Stock pre-trade checks [TODO]
  - Present: quote freshness, position cap.
  - To add: halts, liquidity, concentration, turnover.
- **P6.5** Automatic stock paper trading [BLOCKED by design until P5.3 passes]

### Phase 7: global mode and polish

- **P7.1** GLOBAL workspace: sessions, equity proxies, crypto majors, list of what is missing [DONE (first version)]
- **P7.2** Cross-asset correlation on synchronised timestamps [TODO] → P2.5
- **P7.3** Unified portfolio risk view, kept separate per environment [TODO]
- **P7.4** Alerts for filings and screeners [TODO]

## Changelog

### 2026-12-05, wave 1

**New files**

- `engine/stocks/secmaster.js`
- `engine/stocks/edgar.js` (written by a subagent against the contract in this ledger)
- `engine/market/providers.js`
- `renderer/ui/mode.js`
- `renderer/views/equities.js`
- `renderer/views/global.js`
- `test/equities.test.js`
- `test/edgar.test.js`
- `docs/axon-equities-*.md`

**Changed files**

- `engine/stocks/desk.js`: security master, context, screener, search, providers, company.
- `engine/market/alpaca.js`: asset id, screener.
- `engine/market/venues/alpaca.js`
- `engine/engine.js`: EDGAR, secret `secContact`.
- `engine/ipc.js`, `main.js`, `preload.js`: 5 new channels, regex fixes.
- `renderer/app.js`, `renderer/index.html`, `renderer/ui/topbar.js`, `renderer/ui/keys.js`.
- `renderer/views/markets.js`: the Stocks tab moved to EQUITIES.
- `renderer/views/stocks.js`: cancel errors are shown.
- `renderer/views/settings.js`, `renderer/views/views.css`, `renderer/styles.css`.

**Migrations**

None. New JSON files `secmaster.json` and `edgar/*` are created on first use.

**Rollback**

1. Reinstall the previous build from `app-prev`.
2. Delete `secmaster.json` and `edgar/` from the data folder; both are optional caches.

**Tests**

753/753 (`npm test`, 2026-12-05).

# AXIOM 2.0 equities: provider matrix and data dictionary

## Provider entitlement matrix

The live, authoritative version is `engine/market/providers.js`, shown under EQUITIES › Data sources.

| Provider | Plan | Used for | Not covered | Secret names |
|---|---|---|---|---|
| Alpaca Market Data | Free (IEX) | IEX trades and quotes; 1-minute+ bars from 2016 (adjusted); snapshots; listing; screener | SIP consolidated data; depth; options; fundamentals; news; corporate actions (not wired) | `alpacaKey`, `alpacaSecret` |
| SEC EDGAR | Public | Profile, filings index, XBRL financials | Filing text and diff; 13F; Form 4 (not wired yet) | `secContact` (a User-Agent contact, not a key) |
| Databento | Pay per download | CME 1-minute history (GLOBAL context) | Live CME data | `databento` |
| Hyperliquid, Coinbase, Kraken, Binance.US, CoinGecko | Public | Crypto (unchanged) | n/a | none |

Not connected:

- SIP consolidated data
- Index levels and VIX
- OPRA options
- Consensus estimates
- FINRA short interest
- FRED/ALFRED
- Licensed sector data

The reason for each is listed in the app.

## Data dictionary (stock objects as returned to the renderer)

### Instrument (`secmaster`)

| Field | Meaning |
|---|---|
| `id` | `us-eq:<uuid>`, immutable |
| `symbol` | The current ticker, or `null` if it was reassigned |
| `history[]` | `{symbol, from, to}`, in ms UTC |
| `name`, `exchange` | From Alpaca |
| `status` | `active`, `inactive`, `not-tradable` or `symbol-reassigned` |
| `assetType` | `EQUITY`, `ETF` or `UNKNOWN`, with `typeSource` |
| `leveraged` | Boolean, set by the name heuristic |
| `cik`, `issuer`, `cikSource` | From SEC `company_tickers_exchange.json` |
| `shortable`, `easyToBorrow`, `fractionable` | From Alpaca |

### Context row (benchmark proxy)

| Field | Meaning |
|---|---|
| `sym`, `label` | The proxy ticker and what it tracks, e.g. "S&P 500 (ETF proxy)" |
| `p` | Last IEX trade price |
| `t` | Trade time (ms UTC) |
| `prevClose` | Previous regular-session daily close |
| `change` | Percent change vs `prevClose` |

### Screener

- `movers`: `{ gainers[], losers[], t, src }`, where each row is `{ sym, p, change, pct }`.
- `active`: `{ rows[], t, src }`, where each row is `{ sym, volume, trades }`.
- `t` is Alpaca's own `last_updated`.

### Financials (`company:financials` → `data`)

**`concepts.<field>`**

- Fields: `revenue`, `netIncome`, `operatingIncome`, `grossProfit`, `epsDiluted`, `cfo`, `capex`, `cash`, `longTermDebt`, `equity`, `sharesOutstanding`, `dilutedShares`.
- Each field holds `{ label, tag, unit, kind: duration|instant, annual[], quarterly[], ttm }`.

**Point**

- Always present: `{ start?, end, value, fy, fp, form, filed, accn, tag }`.
- Optional: `restated` and `firstReported`; `derived` and `method`.

**`derived`**

- `fcf`, `grossMargin`, `operatingMargin` and `netMargin`.
- Each holds `{ annual, quarterly, ttm, method }`.

**`ttm`**

- When available: `{ value, start, end, quarters[], usesDerived }`.
- Otherwise: `{ value: null, reason }`.

**Other fields**

- `notes[]`: concepts that were not reported, other currencies, financial-institution caveats.
- `source`: `{ url, fetchedAt }`.
- `stale` and `error`: present when a cached copy is served.

### Filing

| Field | Meaning |
|---|---|
| `accession`, `form`, `filingDate` | Filing identity |
| `acceptedAt` | SEC acceptance time, ISO UTC; this is the "available at" time |
| `reportDate` | The period the filing covers |
| `primaryDocument`, `description` | The main document and its description |
| `isAmendment` | `true` when the form ends in `/A` |
| `url`, `indexUrl` | Links to the document and the filing index |

### Session (`uscal.status`)

`{ state: open|pre|post|closed, reason, closeMs, nextOpenMs, early }`. Calendar: NYSE holidays, early closes at 13:00, daylight saving.

### Price semantics

- **Last:** the last IEX trade.
- **Mid:** (IEX bid + IEX ask) / 2, used only when there is no trade.
- **Previous close:** Alpaca's previous daily bar close.
- **Official closing auction prices and consolidated last sale:** not available on this plan.

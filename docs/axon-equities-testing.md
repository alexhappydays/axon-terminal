# AXIOM 2.0 equities: testing report

| Date | Run | Result |
|---|---|---|
| 2026-12-05 | Baseline before AXIOM 2.0 changes (`npm test`) | 734 / 734 pass |
| 2026-12-05 | After wave 1 (`npm test`) | 753 / 753 pass, including all earlier crypto tests |

## New tests in wave 1

**`test/edgar.test.js` (14 tests)**

- No User-Agent means no request.
- Ticker normalisation.
- Filings: order, amendments, URLs.
- Annual vs quarterly split by duration.
- Restatements keep the first-reported value.
- Q4 derivation only when the quarters tile the year, and never for EPS.
- Year-to-date quarter derivation.
- TTM requires contiguous quarters.
- Tag fallback.
- Margins only on matching periods.
- Cache TTL.
- A stale cache is served on network failure.
- Requests are serialised.
- Error mapping.

**`test/equities.test.js` (5 tests)**

- Security master:
  - a rename keeps the instrument id
  - a reused ticker gets a new id
  - inactive marking
  - persistence
  - CIK join for class shares
- Provider registry:
  - IEX is never labelled consolidated
  - every capability value is from the fixed set
- Alpaca screener parsing.
- Desk:
  - proxies are labelled
  - missing values stay missing
  - screener errors are surfaced
  - crypto ticker collision warning
- Shell validators for the new channels, plus the `stocks:cancel` regression.

## Manual checks

- Screenshots of EQUITIES › Company and EQUITIES › Data sources, taken with a throwaway data folder and no keys. They show the mode switcher, the stock strip and the honest "no keys" states.

## Not verified live yet

- SEC EDGAR against sec.gov: needs the user's contact.
- Alpaca screener and proxy snapshots: verified only after install with the user's keys.
- Market-hours behaviour (stream data while the market is open).

# AXIOM acceptance matrix

PASS = verified by automated test and/or a live run on this machine. Not yet = not built.

| Module | Criterion | Evidence | Status |
|--------|-----------|----------|--------|
| 01 LIQ | Refuses crossed, empty, older or malformed books | `test/depth-heatmap.test.js` | PASS |
| 01 LIQ | Stale snapshots marked when the venue feed is down; gaps flagged | `test/depth-heatmap.test.js`, `test/liqwatch.test.js` | PASS |
| 01 LIQ | Trades assigned to the interval between snapshots | `test/depth-heatmap.test.js` | PASS |
| 01 LIQ | Walls need size ≥ 4× median **and** ≥ 5 snapshots; shown as candidates | `test/depth-heatmap.test.js`, UI copy | PASS |
| 01 LIQ | Book request errors reported, not hidden | `test/liqwatch.test.js` | PASS |
| 01 LIQ | Watch stops when the tab is closed / idle | `test/liqwatch.test.js` | PASS |
| 01 LIQ | Live render on real Hyperliquid data | throwaway run 2026-12-05, 83 snapshots, 0 refused, 1 wall candidate | PASS |
| 03 FLOW | Live render on real Hyperliquid trades | throwaway run 2026-12-05, 1830 trades, 0 unknown side | PASS |
| 03 FLOW | Totals, delta, VWAP, OHLC, POC match hand calculation | `test/footprint.test.js` | PASS |
| 03 FLOW | Value area, POC tie rule | `test/footprint.test.js` | PASS |
| 03 FLOW | CVD resets 00:00 UTC; flagged after feed gaps | `test/footprint.test.js` | PASS |
| 03 FLOW | Duplicates dropped; out-of-order trades placed correctly | `test/footprint.test.js` | PASS |
| 03 FLOW | Unknown aggressor side kept apart, excluded from delta | `test/footprint.test.js` | PASS |
| 03 FLOW | Diagonal imbalances; one-sided reported, not infinite | `test/footprint.test.js` | PASS |
| Shell | New IPC channels validated in main and allowed in preload | `test/shell-*.test.js` | PASS |
| Risk | Flat desk feed outage → feed hold, not kill | `test/risk-engine.test.js` | PASS |
| 02, 06 | Liquidations / options | — | BLOCKED (data access) |
| 15 | ALPHA queue | — | Not yet |
| Others | See ledger in `AXON_IMPLEMENTATION_PLAN.md` | — | PARTIAL |

Full suite on 2026-12-05: 709 tests, 0 failures.

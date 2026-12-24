# AXIOM Terminal: rules for changes

Lessons from bugs already found in this codebase. Each has a regression test.

## Renderer
- **Never create inputs, selects or textareas inside a function that runs on a timer or an engine push.** Views re-render every second or so; rebuilding an input wipes what the user is typing and drops focus. Build editable controls once (in `mount`/`build*`), and on refresh only set `.value` when the element is not focused and not marked dirty. Do not re-attach a persistent element on every render either (`replaceChildren` with the same node also drops focus). Tests: `test/views-stocks-watchlist.test.mjs`, `test/views-meme.test.mjs`.
- **Every view module in `renderer/app.js` needs a `<section class="view" id="view-<id>">` in `renderer/index.html`**, or `showView` reports it as unavailable. Test: `test/views-meme.test.mjs`.
- **Global listeners (keyboard shortcuts, bus subscriptions that keep baselines) belong at module load, not in `mount()`**: `mount` only runs the first time a view is opened. Test: `test/views-rest.test.mjs`.
- **Engine replies can be partial** (`{ ok: true, note }` before data exists). Guard nested fields (`r.stats?.x`) before formatting them.
- Animate opacity only on `.view`: a transform there re-anchors `position: fixed` popovers inside it.

## Memecoin desk (engine/solana)
- **Only a definite answer is evidence about a token.** A 429, timeout, 5xx or network error must never count as "no sell route" or mark a token unsafe. See `isDefiniteNoRoute` and `safety.transient`.
- **A live send in flight is untouchable**: reconciliation skips ids in `desk.inflight`; exits go through `desk.exit`, which holds a per-position lock so a position is never sold twice.
- **Never re-send** a live swap whose outcome is unknown; mark it UNKNOWN and reconcile from chain balances.
- **The adaptive layer (`engine/solana/adaptive.js`) may only tighten, or relax momentum thresholds**: never pair age, the survivor filter, liquidity floors or safety checks. Test: `test/meme-v3.test.js`.
- Live stays behind `engine/solana/livegate.js`; nothing an agent or the renderer sends can approve a live entry (`by` must be `'user'`, plus the native confirmation in `main.js`).

## Callout sniper (engine/solana/callouts.js, telegram.js)
- **A Telegram post is untrusted**: only a Solana address is read from it; nothing in a post can change a setting, size or limit. Posts naming more than one token are skipped.
- **Live buys only inside a session the user armed** (`snipe:arm` + native confirm in `main.js`): per-trade size <= `HARD_CAP_SOL`, budget <= 10 SOL, 1-50 buys, 12 h. The session is memory-only: restart, kill switch, wallet change, paper switch or a used budget disarm it. The headless runner cannot arm. Test: `test/snipe.test.js`.
- The Telegram session is a login to the user's account: engine -> main only (`savesecret`), stored with safeStorage; `keys:set` from the window may only clear it. Never send it to the renderer, logs or audit.
- Same live rules as the desk: never re-send an unknown swap (reconcile from the token balance); one sell path per position (`exiting` lock); a feed error is not evidence about a token.

## Copy desk (engine/solana/copy.js, wallets.js, stream.js)
- **Manual traders only**: the user adds wallets (an address, or a profile link it is extracted from by `extractAddress`); there is no auto-discovery. Axiom usernames cannot be resolved to wallets.
- **A wallet's transaction is untrusted data**: only the mint and amounts are read (`parseSwap`); our size, limits and settings never come from it. Ambiguous txs (two tokens moved, stablecoin legs, transfers) are ignored.
- **Start from now**: trades from before a wallet was added or resumed (`since`) are never copied. Every signature is handled once (`done`), whether the stream or the backup poll saw it first. A tx the node has not served yet or an RPC error is not evidence: nothing is bought or sold and the poll retries it. Leader trades go through one queue (`enqueue`) so a buy and its sell are never reordered. Test: `test/copy.test.js`.
- **Safety is honeypot-only (owner's choice, 2026-12-24)**: `HONEYPOT_ONLY` keeps a buy quote, a sell-back quote and a sell-back loss <= 50%; authorities, holders and impact are not checked. No 7-day no-rebuy and no max-open cap; one position per token at a time stays (sells are mirrored per position). The kill switch, armed live session and `HARD_CAP_SOL` stay. Test: `test/copy.test.js` (safety).
- **The stream URL holds the RPC key**: `stream.js` never logs it or sends it to the renderer. One `logsSubscribe` per wallet (mentions takes one address).
- Execution reuses `CalloutSniper` (`kind: 'copy'`): same live session gate, hard cap, never re-send, one sell path per position. Mirrored sells go through `exit()` and run even when the desk is off. Wallet lists change only through `copy:wallet`.

## Stock swing desk (engine/stocks/swing)
- **One sell path per position.** A filled stop cancels a pending exit and vice versa (`reconcile`), and swing paper books are `longOnly` (a sell larger than the shares held is rejected). Test: `test/swing.test.js`.
- **Orders only for the open.** A scan during market hours is a preview; buys not filled 30 min after the open are cancelled, never chased.
- **Free Alpaca SIP history must end >15 min ago** (requests end 20 min back); live marks and fills use IEX.
- The backtest (`scripts/swing_backtest.js`) imports the same `strategy.js` the desk runs: change rules there, then re-run and update `engine/stocks/swing/research.js` and `docs/STOCK_SWING.md`.
- Trading 212 orders are not idempotent: a future live adapter must never retry an order blindly.

## News trader (engine/newstrade): retired 2026-12-15, kept but not started
- **Never trade the headline alone**: a Claude read trades only after the price confirms it (`confirm`), and never against the move. Test: `test/newstrade.test.js`.
- **Leverage ceiling 3x** is enforced in `clampCfg`, whatever settings or Claude say. Claude's output is untrusted: only schema fields are read, and none can change a limit.
- Work in flight (queued, analysing, watching) is expired on restart, never resumed with stale prices.
- **Hyperliquid (`engine/hl/`)**: signing must keep matching the official SDK vectors (`test/hl-sign.test.js`). Exchange actions are sent once (`retries: 0`), carry a cloid and `expiresAfter`; an unknown outcome is resolved by cloid (`resolveUnknown`), never re-sent. Entry, stop and take-profit go in one `normalTpsl` action; margin is isolated. Test: `test/hl-live.test.js`.

## NT · Overnight Nasdaq (engine/overnight, engine/ibkr)
- **The rule is the strategy**: buy at the close, sell at the open, nothing else. Rules and costs live in `engine/overnight/logic.js`, shared with `scripts/overnight_backtest.js`; change them there, re-run, and update `research.js` and `docs/OVERNIGHT.md`.
- **Owner's limits**: leverage ≤ 2x (`LEV_MAX`), one MNQ contract (`MAX_CONTRACTS`), a cap of ≤ $6,000 on the loss from a 10% gap (`CAP_MAX_USD`). Enforced in `clampCfg`, `liveContracts` and `livegate.guardOrder`. Test: `test/overnight.test.js`.
- **Paper fills are real prints** (Alpaca SIP minute bars once 20 min old). A night the app missed is never back-filled; missing data drops the hold, never guesses.
- **Live**: each night's buy needs the user's approval (native confirm in main.js); the sell at the open is automatic and sells at most what the desk bought AND IBKR shows held. Orders are sent once with a cOID; unknown outcomes are resolved by cOID (`resolveUnknown`), never re-sent. The proposal is judged against its own close, not "the next close". Test: `test/overnight.test.js`.
- **IBKR gateway is loopback only** (`127.0.0.1`); certificate checks are relaxed only for that request. Validation refuses any account that is not an IBKR paper account (`DU…`). Test: `test/ibkr-gateway.test.js`.

## TREND desk (engine/trend)
- **Rules live in `engine/trend/logic.js`**, shared with `scripts/trend_backtest.js`; change them there, re-run, and update `research.js` and `docs/TREND.md`. Signals use CLOSED daily candles only.
- **A data problem never trades**: a coin whose history fails, is empty or ends before yesterday is left as it is; only a coin that is too young (no signal) or delisted goes to 0. Equity marks a held coin at its last mid when the live one is missing. Test: `test/trend.test.js` (review fixes).
- Gross exposure ≤ 3x (`LEV_MAX`), whatever settings say. Paper only until a live path is added behind the gate.

## Control plane
- The engine's control plane gates paper books only, so it is built with `haltOnUncleanShutdown: false` (a closed laptop froze every paper book for 11 days). Live desks keep their own gates. Test: `test/trend.test.js` (control).

## Headless server (server/headless.js)
- **Paper only**: the runner refuses money-moving keys (`REFUSED`: solWallet, hlAgentKey, hlAgentKeyTestnet) and the secrets file must be mode 600. Never add a live-approval path to it. Test: `test/headless.test.js`.
- The engine must stay Electron-free (no `require('electron')` under engine/); the server installs production dependencies only.
- Timers that call async work (`tick`) guard against overlap (`this.ticking`); claim state before any await. Test: `test/newstrade.test.js` (overlapping ticks).

## Verifying UI changes
- Run the real app headless: `AXON_DATA=<tmp>/data AXON_SHOT=out.png AXON_SKIP_WELCOME=1 AXON_VIEW=<view> xvfb-run -a electron --no-sandbox .`
- Exercise flows, not just screenshots: drive the app (Playwright `_electron`) through every view and sub-tab and fail on renderer errors.
- `npm test`: some suites need live Hyperliquid data or are async-timing sensitive and fail in sandboxes; compare the failure set with a baseline instead of the count.

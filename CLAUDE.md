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
- Live stays behind `engine/solana/livegate.js`; nothing an agent or the renderer sends can approve a live entry (`by` must be `'user'`, plus the native confirmation in `main.js`).

## Verifying UI changes
- Run the real app headless: `AXON_DATA=<tmp>/data AXON_SHOT=out.png AXON_SKIP_WELCOME=1 AXON_VIEW=<view> xvfb-run -a electron --no-sandbox .`
- Exercise flows, not just screenshots: drive the app (Playwright `_electron`) through every view and sub-tab and fail on renderer errors.
- `npm test`: some suites need live Hyperliquid data or are async-timing sensitive and fail in sandboxes; compare the failure set with a baseline instead of the count.

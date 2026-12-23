# SNIPER: Telegram callout sniper

Buys a Solana token as soon as a Telegram channel you picked posts its contract address, then sells it automatically at your take-profit or stop-loss. Swaps go through Jupiter from the memecoin desk's hot wallet. Axiom Trade itself has no public trading API, so the sniper doesn't use it.

## Set up

1. **Telegram API keys.** At my.telegram.org, open *API development tools* and create an app. Paste the API id and API hash on the SNIPER screen and press *Save API keys*. They're stored encrypted.
2. **Log in.** Enter your phone number in international format, press *Send code*, then type the code Telegram sends to your app. If your account has a 2-step password, enter that too. The login session is stored encrypted on this PC (safeStorage), never shown in the window and never logged.
3. **Pick channels.** Press *Load my channels* and tick the ones to snipe from. The sniper only reads those channels. It never posts, joins or leaves anything.
4. **Settings.** Set the buy size, take profit, stop loss and how much to sell at the target. Whatever is left rides a trailing stop. Then switch the sniper on.

## What happens when a channel posts

1. The sniper reads only a Solana address from the post, from the text, link previews and URL buttons. Nothing else in a post can change a setting. It skips:
   - posts that name more than one token
   - tokens it has already seen in the last 7 days
   - posts older than *Ignore posts older than*
2. **Safety check** (`engine/solana/safety.js`, with your limits):
   - a sell route exists
   - the loss on a buy followed by an immediate sell is within your limit (catches honeypots and taxes)
   - price impact is within your limit
   - the top-10 holders, apart from the pool, own no more than your limit
   - mint and freeze authorities are revoked, if you require it

   If the check fails because of a feed error (rate limit, timeout or outage), the token isn't marked unsafe and a later post about it can try again.
3. **Buy.**
   - **Paper:** priced from the real Jupiter quote, then made worse by the desk's latency haircut and fees.
   - **Live:** a Jupiter swap that aborts if the price has moved more than 3% against the quote.
4. **Exits** are checked every few seconds using Jupiter's Price API. Jupiter's executable quote is the fallback for tokens with no price yet.
   - **Stop loss:** sells everything.
   - **Take profit:** sells your share, but only once a real quote confirms the target.
   - **Trailing stop:** the rest sells when it falls your trail % from its peak.

## Live mode

Live buys happen only during a session you **arm** on the screen. You confirm it in a system dialog that the window can't click through. A session has:
- a per-trade size of at most 1 SOL (the desk's hard cap)
- a total budget of at most 10 SOL
- a maximum number of buys, from 1 to 50
- a 12-hour limit

The session lives in memory only. It ends when the budget or buy count is used up, on restart, when you trip the kill switch, when the wallet key changes or when you switch to paper. Arming needs a loaded hot wallet, the swap self-test passed within 24 hours (on the MEMECOINS screen), the kill switch armed, and funds for one trade plus 0.06 SOL.

Sells never wait for a person, including after a restart. A swap whose outcome is unknown is marked UNKNOWN and settled from the wallet's token balance. It's never sent again. Each position has one sell path, held by a per-position lock. The headless server can't arm live.

There's no paper track-record requirement: you chose that. Run it on paper first anyway. Callout tokens are among the riskiest trades there are. Many go to zero within minutes, and whoever posts the call may be selling into the buys it brings.

## Files

| Concern | File |
| --- | --- |
| Sniper (parse, safety, buy, exits, session, reconcile) | `engine/solana/callouts.js` |
| Telegram user login and listener (GramJS) | `engine/solana/telegram.js` |
| Batched prices | `engine/solana/data.js` `prices()` |
| IPC | `engine/ipc.js` (`snipe:*`, `tg:*`), `main.js` validators and the arming dialog, `preload.js` |
| Screen | `renderer/views/snipe.js` |
| Tests | `test/snipe.test.js` |

## Dependency note

`telegram` (GramJS 2.26.22) depends on `htmlparser2@6`, whose `domutils` has published CPU and stack-depth issues. That code runs only when GramJS formats outgoing HTML messages. The sniper never sends a message, so the code is never reached. Overriding it to v10 changes GramJS's parsing, so the dependency stays as it is.

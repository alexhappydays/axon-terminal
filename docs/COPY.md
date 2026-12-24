# Copy desk

Copies the Solana traders you choose: when one buys a token, the desk buys it with your size; when they sell part or all of it, the desk sells the same share. Paper by default; live only inside a session you arm.

## Adding a trader
Copy trading needs the trader's **Solana wallet address**. That's what actually trades.
- **Axiom:** open a trade by the trader (their profile, or the Trades tab of a token), click their wallet and copy the address. Axiom usernames and referral codes can't be looked up, because Axiom publishes no lookup.
- **GMGN, Photon, Solscan, Birdeye, DexScreener:** paste the address, or the whole profile link; the address is read out of it.
- **Check first** scores a wallet on its last ~150 transactions by what a copier would have made: buying ~8% higher, selling ~4% lower, 1% fees each side, and trades under 45 s counted as losses. It shows whether the wallet buys early, how fast it trades and whether one trade carries its record.

Copying starts from the trader's next trade, never their history. Pausing and resuming also starts from now. Up to 15 traders.

## Speed
Each trader is streamed live from your Solana RPC over a WebSocket (one `logsSubscribe` per wallet), so a trade is usually seen within about a second of landing. A backup check of every trader runs every 2 s in case the stream drops. The COPY screen shows the stream state and the median delay from the trader's trade to the desk acting on it. Set your RPC URL in Settings › API keys; a free Helius key is enough.

## Copying
- **Trader buys:** the desk buys the same token with your size (0.25 SOL by default, hard cap 1 SOL). The only token check is the honeypot check: the token must have a sell route that gives back at least half its value. Holder concentration, mint/freeze authorities and price impact are not checked. It skips buys under 0.2 SOL, buys it sees more than 20 s late, and a token it already holds. Tokens can be re-bought, and there is no cap on open positions.
- **Trader sells:** the desk sells the same share of its position.
- **Backstop:** the take-profit (150%, half sold), stop loss (30%) and 25% trailing stop also run.

## Limits
- You always buy after the trader, at a worse price.
- Traders who know they are followed can sell into their followers. Watch each trader's copied result in the list, and run on paper first.

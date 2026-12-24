# Copy desk

Copies Solana wallets that buy tokens early and are proven profitable on live on-chain data, plus wallets you add yourself. Paper by default; live only inside a session you arm.

## How wallets are found (free: your Solana RPC + DexScreener)
1. Every 5 minutes the scout takes new tokens from DexScreener's discovery feeds and GeckoTerminal trending, and picks those under 45 minutes old with at least $5k liquidity (4 a cycle, 60 a day).
2. For each, it reads the first ~60 transactions and records the wallets that bought. Buyers in the creation second are skipped: deployer bundles and bots cannot be copied.
3. 6 and 24 hours later it checks each token's price. A token at 3x or more of the price at the scan is a winner.
4. Wallets early in 2 or more winners are scored on their last 150 transactions.

## The score (what a copier would have earned)
Each closed round trip is re-priced as a follower would get it: buy 8% higher, sell 4% lower, 1% fees each side; a trade held under 45 s counts as a 15% loss (too fast to copy). A wallet is promoted only if, over 14 days, it has:
- at least 8 closed trades and at least +2 SOL net
- a win rate of 35% or more, and at least +10% a trade for a copier
- no single trade worth more than 60% of its profit
- a median hold of at least 60 s, and no more than 60 buys a day (not a bot)
- a first buy within 60 minutes of the token's launch in at least half of the tokens it traded

## Forward proof
Promoted wallets are copied on paper. A wallet whose copies lose over 6 trades is dropped. Your own wallets are copied whatever their score; "Check first" scores any wallet before you add it.

## Copying
The desk polls each watched wallet (yours first, then up to 8 promoted ones; 15 at most) every 4 s.
- **Leader buys:** the desk buys the same token with your size (0.25 SOL by default; hard cap 1 SOL) after the safety check. It skips buys under 0.2 SOL, buys it sees more than 30 s late, a token it holds already, and a token it copied in the last 7 days.
- **Leader sells:** the desk sells the same share of its position.
- **Backstop:** the take-profit (150%, half sold), stop loss (30%) and 25% trailing stop also run.

## Limits and honesty
- You always buy after the leader, so expect worse results than the leader's own.
- Wallets that know they are followed can sell into their followers. The safety check and the forward paper record are the defence.
- RPC use: about one call a wallet every 4 s, plus the scout's budget (120 a minute by default). A free Helius key covers this.

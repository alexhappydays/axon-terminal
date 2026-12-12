# News trader (BTC, ETH, SOL perps)

Status: **paper** (book `newsflash`). Live trading is planned on Hyperliquid, which is where Axiom's perps actually trade. It needs a signing adapter (see "Live" below).

## Research (2026-12-12)

- **Venue.** Axiom's perpetuals tab is Hyperliquid's market under Axiom branding: Axiom adds a fee, while matching, margin and settlement happen on Hyperliquid. Axiom has no public trading API, so automated orders go to Hyperliquid's own API: `POST /exchange`, with EIP-712 signatures from the wallet or an **API (agent) wallet** that can trade but cannot withdraw. Leverage is set per coin with `updateLeverage`. Testnet: `api.hyperliquid-testnet.xyz`.
- **UK status.** On 21 May 2026 the FCA added Hyperliquid and the Hyper Foundation to its **warning list of unauthorised firms**. Using it means no FSCS or Financial Ombudsman protection. Hyperliquid's own terms restrict the US, Ontario and sanctioned territories, not the UK.
- **Does news move these coins, and can we act on it?**
  - Language models judge the *immediate* direction of a headline well. One study found GPT-4 got the direction of the initial reaction right about 90% of the time on daily portfolios.
  - The same research finds strategy returns shrink as more traders use these models.
  - For Bitcoin, headline sentiment lines up with same-day returns, and the effect fades within days.
  - Free feeds (RSS, aggregators) arrive minutes after the fastest paid feeds (for example Tree News, about $500 per 30 days). By then part of the move has usually happened.
  - **Design consequence:** never trade the headline alone. Trade only when the price is already moving the way Claude reads it, has not moved too far, and is not reversing.
- **Sources (free stack).**
  - Crypto wires: CoinDesk, The Block, Decrypt, Cointelegraph, The Defiant, CryptoSlate and Bitcoin Magazine.
  - Official sources: Federal Reserve, ECB, BIS, SEC and CFTC.
  - Finance wires: CNBC and MarketWatch.
  - CryptoPanic, with your free key.
  - X is pay-per-use (about $0.005 per post read) and is off unless you add a token.
  - Polling: RSS every 45 s and CryptoPanic every 60 s (previously every 2 and 5 minutes).

## How it decides (`engine/newstrade/logic.js`)

1. **Prefilter.** A headline goes on only if it meets all of these:
   - It is at most 20 minutes old (by wire time, or by when we first saw it).
   - It concerns BTC, ETH or SOL, or the market as a whole (macro, regulation, ETFs, exchanges, hacks).
   - It is not a price recap or opinion: those describe a move, they don't cause one.
2. **Claude reads it** (default model Sonnet 5.5, as untrusted data, with a strict output schema). For each coin it returns a direction, the size of move expected, a confidence, whether the news is new, and how verified it is. A read is tradeable only if all of these hold:
   - The news is new, not old or a recap.
   - It is not a rumour.
   - Confidence is at least 0.65.
   - The move expected is at least "medium".
3. **Price confirmation.** The desk watches for up to 10 minutes from the headline time. All of these must hold:
   - The price has moved Claude's way by at least the minimum (0.15% for BTC, 0.25% ETH, 0.35% SOL) and at least 1.5σ of its normal noise for that time span.
   - It has not already moved too far (2%, 3% or 4% respectively).
   - It has not given back more than 40% of the move.
   - The price has not moved against the read. If it has, the read is rejected outright.
   - No conflicting headline on the same coin points the other way.
4. **Plan.**
   - **Leverage:** 1x at the minimum confidence, rising to 3x at 0.95. Small expected moves are capped at 2x. **3x is a hard ceiling**: the settings cannot raise it.
   - **Stop:** the widest of a coin minimum, 2.5σ of 15-minute noise, and 60% of the move so far.
   - **Take-profit:** 2R, or 2.5R for "large" reads. Both orders are placed with the entry.
   - **Time stop:** the read's horizon, at most 120 minutes.
   - **Size:** set by the risk engine from the stop distance, so leverage changes the margin, not the loss at the stop.
5. **Guards.**
   - Kill switch and pause.
   - The engine's risk checks.
   - One position per coin.
   - A 20-minute cooldown per coin.
   - At most 10 trades a day.

**Study of Claude's reads.** Every read is scored at +5, +15 and +60 minutes against Claude's direction, net of 0.12% costs, including reads that were never traded. If tradeable reads aren't right more than half the time, with a positive median, they aren't worth trading.

## Live (next step)

The live adapter needs:
- **Signing:** secp256k1 signatures, Keccak hashing and msgpack encoding. These come from three small libraries (`@noble/curves`, `@noble/hashes`, `@msgpack/msgpack`), which need your approval to add.
- **Keys:** a Hyperliquid **API wallet**, which can trade but cannot withdraw, stored in the encrypted key store.
- **Testnet:** a run on testnet first.

Live trading stays behind the existing live gate: a paper track record, a cap, and per-trade confirmation.

# AXIOM Terminal

> **Not affiliated with Axiom.** This is an independent, non-commercial fork of [shinxylmao/axon-terminal](https://github.com/shinxylmao/axon-terminal) (originally named AXON Terminal), renamed AXIOM Terminal. It has no connection to, and is not endorsed by, Axiom Exchange / axiom.trade. Its memecoin desk trades the same public Solana markets directly through Jupiter; it does not use or access Axiom's platform.

## Running while your computer is off

The engine can run headless on an always-on machine (free: Oracle Cloud Always Free), paper only, with alerts to your phone. See [`docs/SERVER.md`](docs/SERVER.md).

## Legal and compliance notes (read before relying on this app)

Not legal, tax or investment advice. These are the points found in an audit on 2026-12-12.

- **Licence: PolyForm Noncommercial 1.0.0** (inherited from the upstream project).
  - Personal use is allowed "without any anticipated commercial application". Trading your own money with it may or may not count as that; if it matters to you, get advice.
  - Never sell this app, its signals or a trading service built on it.
  - Keep `LICENSE.md` and its `Required Notice:` line in every copy you share.
- **Name.** "AXIOM" is also the name of a trading platform (axiom.trade). This fork is not affiliated with it. Rename the app before distributing it to anyone, to avoid trademark confusion.
- **Exchanges.**
  - **Hyperliquid:** on the FCA's warning list of unauthorised firms, so no FSCS or Financial Ombudsman protection. Its own terms bar some jurisdictions; check yours. UK-authorised firms may not sell crypto derivatives to retail clients; you would be trading on an overseas venue at your own risk.
  - **Trading 212:** this app uses Trading 212's official API, read-only.
  - **Interactive Brokers (NT live):** FCA-authorised in the UK (IBKR UK). Futures are leveraged and can lose more than the margin posted. The app talks only to IBKR's own Client Portal Gateway on your computer; your IBKR login never passes through AXIOM.
  - **Solana and Jupiter:** on-chain trading has no investor protection.
- **Data providers.** These are free tiers for personal use. Keep their credits visible and their rate limits respected; the app does both.
  - DexScreener, GeckoTerminal (CoinGecko), Jupiter and CryptoPanic.
  - Publisher RSS feeds: headlines and links only, with no full articles stored or republished.
  - SEC EDGAR: identified User-Agent, ≤ 2 requests a second (the SEC allows 10).
  - Alpaca: free IEX and delayed SIP data.
- **Do not broadcast signals.** Telegram and Discord alerts are meant for you alone. Sending trade calls to other people can be a regulated financial promotion in the UK.
- **Tax.** UK disposals of crypto and shares are taxable. The app's journal and trade logs help with records, but HMRC reporting is yours.
- **Test orders.** The Hyperliquid validation places an order that cannot fill, and only on TESTNET. The IBKR validation places a resting order 15% under the market, and only on an IBKR PAPER account. The app never places orders it does not intend to execute on a real market.


AXIOM is a desktop market-intelligence and research terminal for crypto and US stocks, with AI agents that research the market and trade **on paper**.

> **Paper trading by default. Not financial advice.**
> Every perps, stock and agent order is simulated inside the app and never sent to an exchange or broker.
> The one exception is the **Solana memecoin desk** (MEMECOINS view), which can send real swaps through Jupiter only after its live gate opens: a 100+ trade paper track record, a dedicated hot wallet, a hard cap of at most 1 SOL, your explicit authorization, a passing self-test, and a native confirmation from you on **every** entry. It starts in paper mode and stays there unless you do all of that. See [`docs/SOLANA_MEMECOIN.md`](docs/SOLANA_MEMECOIN.md).
>
> **TREND** (command `TREND`) is a crypto trend desk on Hyperliquid perps, with majors and memecoin sleeves, paper only. It was the only strategy that held up out of sample: over 2022–2026, +29.9% a year net of costs on BTC/ETH/SOL, against −8.3% a year for buy and hold. See [`docs/TREND.md`](docs/TREND.md).
>
> **NT · Overnight Nasdaq** (command `NT`) buys the Nasdaq-100 at the US close and sells at the next open. It trades a paper book from real QQQ prints. Optionally it trades live on IBKR micro futures (MNQ), but only behind its own gate (paper record, cap of at most $6,000 on a 10% gap, one contract, 2x at most, validation on an IBKR paper account) and with your approval of every night's buy in a native dialog. The 17-year backtest and the costs per venue are in [`docs/OVERNIGHT.md`](docs/OVERNIGHT.md).
>
> The **stock bot** (command `SWING`) runs two paper swing books on US stocks (large caps and ETFs; smaller names) with separate limits. It is paper only, and Trading 212 is connected read-only. Its backtest found no edge after Trading 212's FX fee, so the paper record decides what happens next. See [`docs/STOCK_SWING.md`](docs/STOCK_SWING.md).
> Simulated results are not real results, and past or simulated performance says nothing about the future. You alone are responsible for any decision you make.

## What it does

### Crypto (CRYPTO mode)

- Live charts from Hyperliquid, Coinbase, Kraken and Binance.US, with drawings and indicators.
- Order-book liquidity heatmap, footprint charts and order flow.
- Funding rates, whale positions, correlations and an on-chain view.
- A news and macro calendar.

### Solana memecoins (MEMECOINS view, command `MEME`)

- The markets Axiom's Pulse shows, traded directly on-chain through Jupiter (Axiom has no public trading API).
- Scanner from DexScreener, a research-calibrated strategy (`survivor-momentum` v2), rug and honeypot checks, an independent risk gate, a SOL paper book priced from real executable quotes, and snapshot recording for later backtests.
- Optional live mode behind its own live gate, with your approval on every entry. Research basis and limits: [`docs/SOLANA_MEMECOIN.md`](docs/SOLANA_MEMECOIN.md).

### US stocks (STOCKS mode)

- **Data:** US market session, benchmark ETF proxies, market movers and a stock watchlist, from Alpaca's free plan, which covers the IEX exchange only.
- **Company research:** from the SEC's public EDGAR service, covering the profile, financial statements and filings.
- **Practice trading:** a separate stock paper book.

### Global (GLOBAL mode)

Market sessions plus stock and crypto context side by side.

### AI agents

Market, news, quant, technical, on-chain, risk, execution and research agents, plus an orchestrator. They run on the Claude API with **your own** key.

### Research

A backtester, walk-forward strategy evolution, a prediction model, agent memory, and CME history downloads (Databento, pay-per-download).

### Risk controls

Position and loss limits, a kill switch, feed-outage handling and an audit log.

### Status and data sources

Each panel shows where its data comes from and how old it is. Data AXIOM has no source for is shown as unavailable, never invented.

What is built and what is not is tracked in [`docs/axon-equities-progress.md`](docs/axon-equities-progress.md).

## Requirements

- **Windows 10 or 11.** That is the platform it is developed and tested on. Electron also runs on macOS and Linux, but those are untested.
- **Node.js 20 or newer**, from [nodejs.org](https://nodejs.org). This is only needed to run from source.

## Install and run

```powershell
git clone <this repository URL>
cd axon-terminal
npm install
npm start
```

Other commands:

- **Run the tests:** `npm test`
- **Build a standalone Windows app:** `npm run package`. The output goes to `build\AXIOM Terminal-win32-x64\AXIOM Terminal.exe`.

If a prebuilt download is attached to a release, it is not code-signed. Windows SmartScreen will warn you before it runs; choose "More info", then "Run anyway", only if you trust the source.

## Keys: everyone uses their own

AXIOM ships with no keys. Add yours in the app under **Settings › API keys**. Keys are encrypted with your Windows account (Electron `safeStorage`) and stored in your own data folder. They are never sent anywhere except the service they belong to.

| Key | Needed for | Cost |
|---|---|---|
| Claude (Anthropic) API key | AI agents, briefings and research | Paid per use, billed by Anthropic to your account. Agents run on a schedule, so watch your usage. |
| Alpaca key ID and secret | US stock prices, listing and movers | Free account at alpaca.markets (paper keys are fine) |
| SEC EDGAR contact (your name and email) | Company profiles, financials and filings | Free. The SEC requires every program to identify itself, so it is sent only to sec.gov. |
| Databento API key | CME futures history | You are charged only for downloads you confirm in the app |
| Discord webhook, Telegram bot | Alerts | Free |
| X bearer token, CryptoPanic token | Extra news sources | Optional |
| Trading 212 API key + secret | Stock bot: your account and positions (read-only), and which stocks it may scan | Free, from the Trading 212 app (Invest or Stocks ISA) |
| Solana RPC URL | Memecoin desk (mint checks, holders, balances) | Free Helius or QuickNode plan |
| Jupiter API key | Memecoin desk quotes (keyless works at ~0.5 req/s) | Optional, free tier |
| Solana hot wallet private key | **Live** memecoin trading only | Use a dedicated wallet holding only what you can afford to lose |

Crypto market data from the exchanges and CoinGecko needs no key.

Follow the terms of every data provider you connect, and the rules where you live.

## Where your data lives

By default, AXIOM keeps settings, paper books, logs and caches in `%APPDATA%\AXIOM Terminal\data`. Nothing in that folder belongs in git.

## Project layout

| Path | Contents |
|---|---|
| `main.js`, `preload.js` | The Electron shell: windows, encrypted keys, IPC validation |
| `engine/` | Market data, agents, risk, paper books, research. Runs in a separate process. |
| `renderer/` | The user interface (plain ES modules, no framework) |
| `test/` | `node:test` suites (`npm test`) |
| `docs/` | Plans, data catalogue, risk policy, progress ledger |

## Contributing

Issues and pull requests are welcome. Please run `npm test` before opening a pull request, and never include keys, logs or files from your data folder.

## Third-party software

- **Charts:** [TradingView Lightweight Charts™](https://www.tradingview.com/lightweight-charts/), Copyright (c) TradingView, Inc. (https://www.tradingview.com/). Licensed under the Apache License 2.0. A copy is vendored at `renderer/vendor/lightweight-charts.mjs` with its licence header intact. Charts in the app show the TradingView attribution logo.
- **Electron, ws, @anthropic-ai/sdk, fast-xml-parser, technicalindicators:** each under its own licence, installed by `npm install`.

## License

AXIOM Terminal is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE.md).

- **Allowed:** using, studying, changing and sharing it for any non-commercial purpose. That covers personal use, learning, research, hobby projects, and community, charity or educational groups.
- **Not allowed:** commercial use without separate written permission from the authors. That includes selling it, offering it as a paid service, and building it into a paid product.

The full terms are in [LICENSE.md](LICENSE.md).

Required Notice: Copyright (c) 2026 the AXON Terminal authors

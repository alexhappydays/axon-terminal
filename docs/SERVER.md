# Keep AXIOM running while your computer is off

A computer that is off or asleep cannot run anything. To keep the desks running, the same engine runs on
a machine that is always on. It runs **headless**: no window, just the trading engine. The desktop app stays
as it is: it has its own data and its own paper books.

## What runs on the server

| Runs | Doesn't run |
|---|---|
| Market data and the AI agents | **Live trading.** Live entries need your approval in a pop-up on your own computer. The server refuses to load any key that can move money (Solana hot wallet, Hyperliquid API wallets), so it cannot build a live order. NT's IBKR live mode is switched off on the server. |
| NT · Overnight Nasdaq, paper (needs `alpacaKey` and `alpacaSecret` in secrets.env for its QQQ fills) | The desktop window |
| TREND desk, paper (started automatically) | |
| Memecoin desk, paper (started automatically) | |
| Stock swing desk, paper | |
| Alerts to **Telegram or Discord**: this is how you see trades on your phone | |

## Where to run it (free)

**Oracle Cloud Always Free (recommended).**
- Allowance: an Arm (Ampere A1) VM with up to 2 CPU cores and 12 GB of RAM, free indefinitely. Oracle halved this in mid-2026, but it is still plenty: the engine uses well under 1 GB.
- **London (UK South)** is an available home region.
- Sign-up asks for a card to verify you; Always Free resources are not charged.
- Arm capacity is often "out of capacity" in busy regions. Retry at quiet hours, or create a smaller VM (1 core, 6 GB).
- Keep the VM's total within the Always Free limits. Oracle disables A1 instances on free accounts that go over.

**A spare PC or a Raspberry Pi 4/5 at home** also works: Ubuntu Server plus the same steps.

**Paid fallback**, if Oracle has no capacity for you: any small Linux VPS (about £4 a month) runs it the same way.

## Setup on Ubuntu (about 15 minutes)

1. **Create the VM.** Ubuntu 24.04, shape `VM.Standard.A1.Flex`, 2 cores and 12 GB (or less). Save the SSH key it gives you. Don't open any extra ports: the engine needs none.
2. **Connect** from PowerShell on your computer:
   `ssh -i <key-file> ubuntu@<vm-public-ip>`
3. **Install** (one command):
   ```
   curl -fsSLO https://raw.githubusercontent.com/alexhappydays/axon-terminal/solana-memecoin-desk/server/setup.sh
   bash setup.sh https://github.com/alexhappydays/axon-terminal solana-memecoin-desk
   ```
   This installs Node.js 22 and a locked-down `axiom` user, puts the app in `/opt/axiom/app` (without Electron), and installs the `axiom` service.
4. **Add your keys.** Run `sudo -u axiom nano /opt/axiom/secrets.env`, write one `name=value` per line, then save with Ctrl+O, Enter, Ctrl+X:
   ```
   anthropic=sk-ant-...
   cryptopanic=...
   jupiter=...
   solRpc=https://mainnet.helius-rpc.com/?api-key=...
   alpacaKey=...
   alpacaSecret=...
   secContact=Your Name you@example.com
   telegram=123456:ABC...
   ```
   - The file is readable only by the `axiom` user (mode 600); the runner refuses to start otherwise.
   - Never put `solWallet` or Hyperliquid API wallet keys here: they are refused.
   - Phone alerts: for Telegram also set your chat (step 7); for Discord add `discord=<webhook URL>`.
5. **Start:** `sudo systemctl start axiom`. Watch it with `journalctl -u axiom -f`, which prints an "alive" line every 10 minutes. It restarts by itself after a crash or a reboot.
6. **Status page.** It is on the server only (never on the internet). From your computer run:
   `ssh -i <key-file> -L 8787:127.0.0.1:8787 ubuntu@<vm-public-ip>`
   then open http://localhost:8787 in a browser.
7. **Settings.**
   - The server uses its own defaults.
   - To start it with the settings you already use (strategy settings, Telegram chat id, watchlist), copy your desktop's `settings.json` from `%APPDATA%\AXIOM Terminal\data\` to `/opt/axiom/data/settings.json` with `scp`, before step 5. Keys are not in that file: they stay encrypted on your PC.
   - Change a setting later by editing that file and running `sudo systemctl restart axiom`.

## Updating

```
cd ~ && bash setup.sh https://github.com/alexhappydays/axon-terminal solana-memecoin-desk && sudo systemctl restart axiom
```

## Both running at once

That's fine. The server and the desktop keep separate paper books. The overnight desk makes no Claude calls,
so running both costs nothing extra.

If you only want the server, close the desktop app, or switch its desks off (STOP in MEMECOINS, OFF in
NT).

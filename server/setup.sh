#!/usr/bin/env bash
# One-time setup of the AXIOM headless runner on Ubuntu 22.04/24.04 (x86-64 or Arm, e.g. Oracle Cloud
# Always Free Ampere A1). Run as a user with sudo:   bash setup.sh https://github.com/<you>/axon-terminal <branch>
# It installs Node.js 22 LTS from NodeSource, creates a locked-down 'axiom' system user, clones the repo
# to /opt/axiom/app (without Electron: the server needs only the engine), and installs the systemd service.
# It does NOT start trading until you have written /opt/axiom/secrets.env (see docs/SERVER.md).
set -euo pipefail
REPO="${1:?usage: bash setup.sh <git-repo-url> [branch]}"
BRANCH="${2:-solana-memecoin-desk}"

if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
sudo apt-get install -y git
id axiom >/dev/null 2>&1 || sudo useradd --system --home /opt/axiom --shell /usr/sbin/nologin axiom
sudo mkdir -p /opt/axiom/data
if [ -d /opt/axiom/app/.git ]; then
  sudo -u axiom git -C /opt/axiom/app fetch --depth 1 origin "$BRANCH" && sudo -u axiom git -C /opt/axiom/app reset --hard "origin/$BRANCH"
else
  sudo chown axiom:axiom /opt/axiom
  sudo -u axiom git clone --depth 1 --branch "$BRANCH" "$REPO" /opt/axiom/app
fi
# Production dependencies only: Electron (a devDependency) is not downloaded on the server.
(cd /opt/axiom/app && sudo -u axiom npm ci --omit=dev --no-audit --no-fund)
sudo chown -R axiom:axiom /opt/axiom
if [ ! -f /opt/axiom/secrets.env ]; then
  sudo install -m 600 -o axiom -g axiom /dev/null /opt/axiom/secrets.env
  echo "Created an empty /opt/axiom/secrets.env (mode 600). Add your keys:  sudo -u axiom nano /opt/axiom/secrets.env"
fi
sudo cp /opt/axiom/app/server/axiom.service /etc/systemd/system/axiom.service
sudo systemctl daemon-reload
sudo systemctl enable axiom
echo "Installed. After adding keys:  sudo systemctl start axiom   ·   logs: journalctl -u axiom -f"

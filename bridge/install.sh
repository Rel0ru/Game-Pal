#!/usr/bin/env bash
# Installs the Market Lab rules bridge on the VM (run as the ubuntu user with sudo rights). Re-running is safe.
# Reuses CLAUDE_CODE_OAUTH_TOKEN and CLAUDE_BIN from the latin-suno bridge's /etc/claude-bridge.env when present.
set -euo pipefail
cd "$HOME"
[ -d Game-Pal ] || git clone https://github.com/Rel0ru/Game-Pal
cd Game-Pal && git pull --ff-only
if [ ! -f /etc/market-lab-bridge.env ]; then
  TOKEN=$(sudo grep -oP '(?<=^CLAUDE_CODE_OAUTH_TOKEN=).*' /etc/claude-bridge.env 2>/dev/null || true)
  BIN=$(sudo grep -oP '(?<=^CLAUDE_BIN=).*' /etc/claude-bridge.env 2>/dev/null || echo /usr/bin/claude)
  [ -n "$TOKEN" ] || { echo "No CLAUDE_CODE_OAUTH_TOKEN found in /etc/claude-bridge.env; run: claude setup-token, then re-run with TOKEN=<token>"; TOKEN=${TOKEN_OVERRIDE:-}; }
  printf 'BRIDGE_SECRET=%s\nCLAUDE_CODE_OAUTH_TOKEN=%s\nCLAUDE_BIN=%s\n' "$(openssl rand -base64 32 | tr -d /+=)" "$TOKEN" "$BIN" | sudo tee /etc/market-lab-bridge.env >/dev/null
  sudo chmod 600 /etc/market-lab-bridge.env
fi
sudo cp bridge/market-lab-bridge.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now market-lab-bridge && sudo systemctl restart market-lab-bridge
sleep 2 && curl -sS localhost:8791/health && echo
echo "Next: add a Cloudflare Tunnel public hostname (e.g. market-lab-bridge.crosbynews.com) -> http://localhost:8791,"
echo "then give the Worker the URL and secret. The secret is:"
sudo grep -oP '(?<=^BRIDGE_SECRET=).*' /etc/market-lab-bridge.env

#!/usr/bin/env bash
# Installs the Market Lab rules bridge on the VM (run as the ubuntu user with sudo rights). Re-running is safe.
# Reuses CLAUDE_CODE_OAUTH_TOKEN and CLAUDE_BIN from the latin-suno bridge's /etc/claude-bridge.env when present.
set -euo pipefail
cd "$HOME"
[ -d Game-Pal ] || git clone https://github.com/Rel0ru/Game-Pal
cd Game-Pal && git pull --ff-only
# BRIDGE_SECRET may be passed in (the Worker already holds the same value); otherwise a new one is generated.
if [ ! -f /etc/market-lab-bridge.env ] || [ -n "${BRIDGE_SECRET:-}" ]; then
  TOKEN=$(sudo grep -oP '(?<=^CLAUDE_CODE_OAUTH_TOKEN=).*' /etc/claude-bridge.env 2>/dev/null || true)
  BIN=$(sudo grep -oP '(?<=^CLAUDE_BIN=).*' /etc/claude-bridge.env 2>/dev/null || echo /usr/bin/claude)
  [ -n "$TOKEN" ] || { echo "No CLAUDE_CODE_OAUTH_TOKEN found in /etc/claude-bridge.env; run: claude setup-token, then re-run with TOKEN_OVERRIDE=<token>"; TOKEN=${TOKEN_OVERRIDE:-}; }
  SECRET=${BRIDGE_SECRET:-$(openssl rand -base64 32 | tr -d /+=)}
  printf 'BRIDGE_SECRET=%s\nCLAUDE_CODE_OAUTH_TOKEN=%s\nCLAUDE_BIN=%s\n' "$SECRET" "$TOKEN" "$BIN" | sudo tee /etc/market-lab-bridge.env >/dev/null
  sudo chmod 600 /etc/market-lab-bridge.env
fi
sudo cp bridge/market-lab-bridge.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now market-lab-bridge && sudo systemctl restart market-lab-bridge
sleep 2 && curl -sS localhost:8791/health && echo
echo "Next: add a Cloudflare Tunnel public hostname (e.g. market-lab-bridge.crosbynews.com) -> http://localhost:8791,"
echo "then send the hostname to Claude (the Worker already has the secret if you passed BRIDGE_SECRET)."

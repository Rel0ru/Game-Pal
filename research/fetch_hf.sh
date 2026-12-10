#!/usr/bin/env bash
# Downloads the Kalshi trade/market history (5.3 GB) to $1 (default /home/user/data/kalshi_hf).
set -euo pipefail
D=${1:-/home/user/data/kalshi_hf}; mkdir -p "$D"; cd "$D"
for f in markets-000{0..3} $(seq -f "trades-%04g" 0 15); do
  [ -s "$f.parquet" ] || curl -sfL ${HF_TOKEN:+-H "Authorization: Bearer $HF_TOKEN"} -o "$f.parquet" \
    "https://huggingface.co/datasets/TrevorJS/kalshi-trades/resolve/main/$f.parquet"
done
ls -la "$D"

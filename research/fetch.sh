#!/usr/bin/env bash
# Downloads Kalshi's 2021–Jan 2026 trade history (5.3 GB, Hugging Face TrevorJS/kalshi-trades, CC-BY-4.0) and nflverse data.
# Eight at a time; finished files are kept, so it can be re-run.
set -euo pipefail
D=${DATA:-/home/user/data}; mkdir -p "$D/kalshi_hf" "$D/nfl"
get() { [ -s "$2" ] && return 0; curl -sfL --retry 4 ${3:+-H "Authorization: Bearer $HF_TOKEN"} -o "$2.part" "$1" && mv "$2.part" "$2" && echo "$2"; }
export -f get
N=https://github.com/nflverse/nflverse-data/releases/download
{ for f in markets-000{0..3} $(seq -f "trades-%04g" 0 15); do echo "https://huggingface.co/datasets/TrevorJS/kalshi-trades/resolve/main/$f.parquet $D/kalshi_hf/$f.parquet ${HF_TOKEN:+auth}"; done
  for y in $(seq 2012 2026); do echo "$N/pbp/play_by_play_$y.parquet $D/nfl/pbp_$y.parquet"; done
  for y in 2025 2026; do echo "$N/weekly_rosters/roster_weekly_$y.parquet $D/nfl/roster_$y.parquet"; done
  echo "$N/players/players.parquet $D/nfl/players.parquet"; } | xargs -P 8 -L 1 bash -c 'get "$@"' _
python3 - "$D" <<'P'
import sys, duckdb
D = sys.argv[1]; c = duckdb.connect(); W = "ticker LIKE 'KXNFL%' AND ticker NOT LIKE 'KXNFLX%'"
c.execute(f"COPY (SELECT DISTINCT ON (ticker) * FROM read_parquet('{D}/kalshi_hf/markets-*.parquet') WHERE {W}) TO '{D}/nfl_mk25.parquet' (FORMAT parquet)")
c.execute(f"COPY (SELECT * FROM read_parquet('{D}/kalshi_hf/trades-*.parquet') WHERE {W}) TO '{D}/nfl_tr25.parquet' (FORMAT parquet)")
P

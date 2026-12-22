"""Minute-by-minute bid/ask during every 2025-season game for the player props Kalshi listed then (one call per market).
Resumable: one file per game in q25/. The trade history only shows prices someone took; this shows prices on offer."""
import sys, numpy as np, pandas as pd
from concurrent.futures import ThreadPoolExecutor
import pmclient
from pmclient import kget
from states import DATA
from fetch_quotes import row, COLS
pmclient._k = pmclient.Throttle(24)      # 30/s allowed; no game is on, so the live runner is idle
if __name__ == "__main__":
    (DATA / "q25").mkdir(exist_ok=True); m = pd.read_parquet(DATA / "mk_2025.parquet"); m = m[m.kind.isin(["TD", "RUYD", "REYD", "REC", "PAYD", "PATD"]) & m.player.notna() & m.line.notna()]
    v = pd.read_parquet(DATA / "nfl_mk25.parquet", columns=["ticker", "volume"]); m = m.merge(v, on="ticker"); m = m[m.volume >= 300]
    k = pd.read_parquet(DATA / "gs_full_2025.parquet", columns=["game_id", "ts"]); k = k[k.ts > 0].groupby("game_id").ts.agg(t0="min", t1="max").reset_index(); m = m.merge(k, on="game_id")
    gs = list(m.game_id.unique()); np.random.default_rng(7).shuffle(gs); print(len(m), "markets", len(gs), "games", m.groupby("kind").size().to_dict(), flush=True)
    if "--core" in sys.argv:      # only the lines the switch tests need: passing yards, rushing yards, quarterback touchdowns
        from states import positions
        m = m[m.kind.isin(["PAYD", "RUYD"]) | ((m.kind == "TD") & m.player.map(positions()).eq("QB"))]
    if "--count" in sys.argv: sys.exit()
    def f(r):
        try: return [row(r.ticker, c) for c in kget(f"/historical/markets/{r.ticker}/candlesticks", start_ts=int(r.t0) // 60 * 60 - 300, end_ts=int(r.t1) // 60 * 60 + 300, period_interval=1)["candlesticks"]]
        except RuntimeError as e: print(str(e)[:120], flush=True); return []
    with ThreadPoolExecutor(40) as ex:
        for g in gs:
            o = DATA / "q25" / f"{g}.parquet"
            if not o.exists(): d = pd.DataFrame([z for r in ex.map(f, list(m[m.game_id == g].itertuples())) for z in r], columns=COLS); d.to_parquet(o); print(g, len(d), d.ticker.nunique(), flush=True)

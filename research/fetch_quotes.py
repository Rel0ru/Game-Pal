"""Every 2026 NFL market Kalshi lists for the modelled stats, and its minute-by-minute bid and ask during its game.
Recent games use the batch endpoint; games older than Kalshi's historical cutoff need one call per market (slow, resumable).
Usage: fetch_quotes.py markets|recent|archived"""
import os, sys, numpy as np, pandas as pd
from concurrent.futures import ThreadPoolExecutor
import pmclient
from pmclient import kget
from states import DATA
from prices import SER, KT
pmclient._k = pmclient.Throttle(12)   # the account allows 30 reads/s and the live runner needs its share
F = lambda c, k: next((float(c[x]) for x in (k + "_dollars", k) if c.get(x) not in (None, "")), np.nan)
row = lambda t, c: (t, c["end_period_ts"], F(c["yes_ask"], "close"), F(c["yes_ask"], "high"), F(c["yes_bid"], "close"), F(c["yes_bid"], "low"), float(c.get("volume_fp") or c.get("volume") or 0))
COLS = ["ticker", "ts", "ask", "ask_hi", "bid", "bid_lo", "vol"]

def pages(path, **p):
    cur, out = None, []
    while True:
        d = kget(path, limit=1000, cursor=cur, **p); out += d.get("markets") or []; cur = d.get("cursor")
        if not cur or not d.get("markets") or (path.startswith("/hist") and out[-1].get("close_time", "9") < "2026-08-01"): return out
def markets():
    def f(a):
        s, tier = a; cs = lambda m, k: (m.get("custom_strike") or {}).get(k)
        return [dict(ticker=m["ticker"], event=m["event_ticker"], series=s, tier=tier, sub=m.get("yes_sub_title"), floor=m.get("floor_strike"), result=m.get("result"), status=m["status"], vol=float(m.get("volume_fp") or 0), close=m["close_time"],
                     player=cs(m, "football_player"), team=cs(m, "football_team"), title=m.get("title")) for m in pages("/historical/markets" if tier == "h" else "/markets", series_ticker=s)]
    with ThreadPoolExecutor(12) as ex: d = pd.DataFrame([r for x in ex.map(f, [(s, t) for s in SER for t in "lh"]) for r in x])
    d.to_parquet(DATA / "nfl_mk26_all.parquet"); p = pd.read_parquet(DATA / "nfl" / "pbp_2026.parquet", columns=["game_id", "home_team", "away_team", "time_of_day", "game_date"]).dropna(subset=["time_of_day"])
    p["ts"] = pd.to_datetime(p.time_of_day, utc=True, format="ISO8601").astype("datetime64[s, UTC]").astype("int64"); g = p.groupby("game_id").agg(h=("home_team", "first"), a=("away_team", "first"), t0=("ts", "min"), t1=("ts", "max"), date=("game_date", "first")).reset_index()
    g["key"] = pd.to_datetime(g.date).dt.strftime("%y%b%d").str.upper() + g.a.replace(KT) + g.h.replace(KT); d["key"] = d.event.str.split("-").str[1]
    x = d[d.vol > 0].merge(g, on="key"); x.to_parquet(DATA / "nfl_mk26.parquet"); print(len(d), "markets,", len(x), "traded in", x.game_id.nunique(), "finished games")
def recent():
    x = pd.read_parquet(DATA / "nfl_mk26.parquet"); x = x[x.tier == "l"]; jobs = []
    for _, d in x.groupby("game_id"):
        a, b = int(d.t0.iloc[0]) // 60 * 60 - 300, int(d.t1.iloc[0]) // 60 * 60 + 300; n = min(100, int(9900 // ((b - a) / 60 + 2))); tk = list(d.ticker); jobs += [(tk[i:i + n], a, b) for i in range(0, len(tk), n)]
    f = lambda j: [row(q["market_ticker"], c) for q in kget("/markets/candlesticks", market_tickers=",".join(j[0]), start_ts=j[1], end_ts=j[2], period_interval=1)["markets"] for c in q["candlesticks"]]
    with ThreadPoolExecutor(12) as ex: pd.DataFrame([r for x in ex.map(f, jobs) for r in x], columns=COLS).to_parquet(DATA / "candles26.parquet")
def archived():
    (DATA / "ch").mkdir(exist_ok=True); x = pd.read_parquet(DATA / "nfl_mk26.parquet"); x = x[(x.tier == "h") & (x.close > "2026-08-30") & (x.vol >= 200)]
    f = lambda r: [row(r.ticker, c) for c in kget(f"/historical/markets/{r.ticker}/candlesticks", start_ts=int(r.t0) // 60 * 60 - 300, end_ts=int(r.t1) // 60 * 60 + 300, period_interval=1)["candlesticks"]]
    with ThreadPoolExecutor(16) as ex:
        for g, d in x.groupby("game_id"):
            o = DATA / "ch" / f"{g}.parquet"
            if not o.exists(): pd.DataFrame([z for r in ex.map(f, list(d.itertuples())) for z in r], columns=COLS).to_parquet(o); print(g, flush=True)
if __name__ == "__main__": {"markets": markets, "recent": recent, "archived": archived}[sys.argv[1]]()

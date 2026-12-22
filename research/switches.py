"""Detects mid-game switches and measures whether they last.

A switch: a player has taken so many of his team's plays in one situation that his season share makes it unlikely
(binomial tail <= alpha), with at least MIN touches. *Working*: at least half of those touches succeeded (goal line: scored;
short yardage: moved the chains; otherwise: gained expected points). It fires once, at the first play that qualifies."""
import sys, json, numpy as np, pandas as pd
from concurrent.futures import ProcessPoolExecutor
from scipy.stats import binom
from states import DATA
MIN = {"GL": 2, "SY": 2, "CAR": 4, "TGT": 4, "QBR": 3}; NAME = {"GL": "Goal line (inside the 5)", "SY": "Short yardage (3rd/4th and 1-2)", "CAR": "Backfield carries", "TGT": "Targets", "QBR": "Quarterback runs"}
BAL = {o["s"]: o for o in json.load(open(DATA / "balance.json"))} if (DATA / "balance.json").exists() else {}
def load(y):
    x = pd.read_parquet(DATA / f"us_{y}.parquet"); x = x[x.qtr <= 4].copy(); x["K"] = x.k + x.y; x["N"] = x.i + 1; x["pv"] = binom.sf(x.K - 1, x.N, x.ps)
    g = x.groupby(["s", "game_id", "team", "who"], sort=False); x["G"] = g.good.shift(-1); return x
def future(x):
    """Own and team plays of the stream in later drives of the same game, for every row."""
    e = x.groupby(["s", "game_id", "team", "drive", "who"], sort=False).agg(o=("y", "sum"), n=("y", "size")).reset_index().sort_values(["s", "game_id", "team", "who", "drive"]); g = e.groupby(["s", "game_id", "team", "who"], sort=False)
    e["fo"] = g.o.transform("sum") - g.o.cumsum(); e["fn"] = g.n.transform("sum") - g.n.cumsum(); return x.merge(e[["s", "game_id", "team", "who", "drive", "fo", "fn"]], on=["s", "game_id", "team", "who", "drive"])
def events(y, alpha=.10):
    x = future(load(y)); ok = (x.pv <= alpha) & (x.y == 1) & (x.K >= x.s.map(MIN)); e = x[ok].drop_duplicates(["s", "game_id", "team", "who"]).copy()
    # success of the touch that fired it is only in the next row's running count; recover it from the play table when it is his last
    last = x.groupby(["s", "game_id", "team", "who"], sort=False).tail(1).set_index(["s", "game_id", "team", "who"]); u = pd.read_parquet(DATA / f"us_ok_{y}.parquet") if (DATA / f"us_ok_{y}.parquet").exists() else None
    if u is not None: e = e.merge(u, on=["game_id", "team", "row"], how="left"); e["G"] = e.good + e.ok.fillna(0)
    e["working"] = e.G >= .5 * e.K; b = e.s.map(lambda s: BAL[s]["success"]["K"]); w1 = e.s.map(lambda s: BAL[s]["success"]["worked"]); w0 = e.s.map(lambda s: BAL[s]["success"]["failed"])
    q = w1 * e.G + w0 * (e.K - e.G); e["bal"] = (b * e.ps + q) / (b + e.N - e.K + q); e["season"] = y; return e
def ok_table(y):
    from usage import load as L, plays; from states import positions
    x = plays(L(y), positions()); x[["game_id", "posteam", "row", "ok", "td", "yardline_100", "ts"]].rename(columns={"posteam": "team"}).to_parquet(DATA / f"us_ok_{y}.parquet"); return y
if __name__ == "__main__":
    ys = range(2013, 2027); a = float(sys.argv[1]) if len(sys.argv) > 1 else .10
    with ProcessPoolExecutor(4) as ex:
        if not (DATA / "us_ok_2026.parquet").exists(): list(ex.map(ok_table, ys))
        e = pd.concat(ex.map(events, ys, [a] * len(ys)), ignore_index=True)
    e.to_parquet(DATA / "switch_events.parquet"); e["era"] = np.where(e.season <= 2022, "2013-22", "2023-26"); f = e[e.fn > 0]; r = []
    for (s, w, era), g in f.groupby(["s", "working", "era"]): r.append(dict(kind=s, working=w, era=era, n=len(g), in_game=round(g.K.sum() / g.N.sum(), 3), season=round((g.ps * g.fn).sum() / g.fn.sum(), 3), balance=round((g.bal * g.fn).sum() / g.fn.sum(), 3), later=round(g.fo.sum() / g.fn.sum(), 3)))
    t = pd.DataFrame(r); t["sticks"] = ((t.later - t.season) / (t.in_game - t.season)).round(2); print(f"alpha {a}"); print(t.to_string(index=False))
    f = f.assign(part=np.select([f.qtr == 1, f.qtr == 2, f.qtr == 3], ["Q1", "Q2", "Q3"], "Q4")); t = f[f.working].groupby(["s", "part"]).apply(lambda g: pd.Series(dict(n=len(g), season=(g.ps * g.fn).sum() / g.fn.sum(), balance=(g.bal * g.fn).sum() / g.fn.sum(), later=g.fo.sum() / g.fn.sum())), include_groups=False).round(3); print(t.unstack("part").to_string())

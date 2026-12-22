"""Shared evaluation: calibration tables, and first-flag-per-market samples with player-clustered intervals."""
import numpy as np, pandas as pd
from states import DATA
lg = lambda p: np.log(np.clip(p, 1e-4, 1 - 1e-4) / (1 - np.clip(p, 1e-4, 1 - 1e-4)))
def load(year, tag, kinds):
    x = pd.concat([pd.read_parquet(DATA / f"bt_{year}_{tag}_{k}.parquet") for k in kinds if (DATA / f"bt_{year}_{tag}_{k}.parquet").exists()], ignore_index=True)
    x["mid"] = (x.ya + 1 - x.na) / 2; x["spread"] = x.ya + x.na - 1; return x
def sides(x):
    """Long form: one row per buyable side with its own ask, next-minute ask, probability and outcome."""
    a = x.assign(side="yes", ask=x.ya, ask1=x.ya1, pm=x.p, hit=x.y, mkt=x.mid); b = x.assign(side="no", ask=x.na, ask1=x.na1, pm=1 - x.p, hit=1 - x.y, mkt=1 - x.mid)
    return pd.concat([a, b], ignore_index=True)
def first(f, slip=0.02):
    """First qualifying minute per market side, kept only if the next minute's ask was still within `slip`."""
    f = f.sort_values("ts").drop_duplicates(["ticker", "side"]); return f[f.ask1.notna() & (f.ask1 <= f.ask + slip) & (f.ask1 > 0)]
def boot(f, p, n=400, seed=3):
    if not len(f): return (np.nan, np.nan)
    c = (f.player.fillna("") if "player" in f else "") + f.game_id; g = pd.DataFrame({"c": c, "d": f.hit - f[p], "n": 1}).groupby("c").sum(); r = np.random.default_rng(seed); i = r.integers(0, len(g), (n, len(g)))
    b = g.d.values[i].sum(1) / g.n.values[i].sum(1); return tuple(np.quantile(b, [.025, .975]).round(3))
def line(f, p="pm"):
    lo, hi = boot(f, "ask1"); return dict(n=len(f), games=f.game_id.nunique(), ask=round(f.ask1.mean(), 3), model=round(f[p].mean(), 3), hit=round(f.hit.mean(), 3), hit_minus_ask=round((f.hit - f.ask1).mean(), 3), lo=lo, hi=hi)

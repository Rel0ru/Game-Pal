"""Team-level switch: far more passing (or running) than this offense normally does in the same down, distance, score and
clock. Expected pass rate = nflverse xpass plus the team's own season habit. Writes tend_{year}.parquet (first switch only)."""
import sys, numpy as np, pandas as pd
from concurrent.futures import ProcessPoolExecutor
from states import DATA, positions
from usage import load, plays
TAG = sys.argv[2] if len(sys.argv) > 2 else ""
LIVE = TAG == "live"
def base(y):
    x = plays(load(y), positions())
    if LIVE: x = x.drop(columns="xpass").merge(pd.read_parquet(DATA / f"xp_{y}.parquet").rename(columns={"xp": "xpass"}), on=["game_id", "row"], how="left")     # the number the live runner can compute (xpass.py)
    x = x[x.xpass.notna()]; x["dev"] = x.qb_dropback - x.xpass; g = x.groupby(["game_id", "posteam", "season", "game_date"]).dev.agg(["sum", "size"]).reset_index(); return x[["game_id", "posteam", "row", "ts", "qtr", "game_seconds_remaining", "xpass", "qb_dropback", "epa", "passer_player_id", "rusher_player_id", "qbrun", "fixed_drive", "season"]], g
def run(a):
    y, z0, hab = a; x, _ = base(y); x = x.merge(hab, on=["game_id", "posteam"]); x["p"] = (x.xpass + x.habit).clip(.05, .97); x = x[x.qtr <= 4]; out = []
    for (gid, tm), g in x.groupby(["game_id", "posteam"], sort=False):
        d = (g.qb_dropback - g.p).to_numpy(); v = (g.p * (1 - g.p)).to_numpy(); S, V = np.cumsum(d), np.cumsum(v); n = np.arange(1, len(g) + 1); z = S / np.sqrt(V)
        for sgn, nm in ((1, "pass"), (-1, "run")):
            i = np.flatnonzero((sgn * z >= z0) & (n >= 12) & (d * sgn > 0)); 
            if not len(i): continue
            i = i[0]; h = g.iloc[:i + 1]; f = g.iloc[i + 1:]; f = f[f.fixed_drive > g.fixed_drive.iloc[i]]; fav = h[h.qb_dropback == (1 if sgn > 0 else 0)]; qb = h.passer_player_id.dropna(); rb = h[~h.qbrun & h.rusher_player_id.notna()].rusher_player_id
            out.append(dict(s="PASS" if sgn > 0 else "RUN", game_id=gid, team=tm, row=g.row.iloc[i], ts=g.ts.iloc[i], qtr=g.qtr.iloc[i], t=g.game_seconds_remaining.iloc[i], n=i + 1, over=S[i] / (i + 1) * sgn, working=bool(fav.epa.mean() > 0), later=(f.qb_dropback - f.p).mean() * sgn if len(f) else np.nan, fn=len(f), qb=qb.iloc[-1] if len(qb) else None, rb=rb.mode().iloc[0] if len(rb) else None, season=y))
    o = pd.DataFrame(out); o.to_parquet(DATA / f"tend{TAG}_{y}.parquet"); return o
if __name__ == "__main__":
    z0 = float(sys.argv[1]) if len(sys.argv) > 1 else 1.4; ys = range(2013, 2027)
    with ProcessPoolExecutor(4) as ex:
        g = pd.concat([r[1] for r in ex.map(base, range(2012, 2027))]).sort_values(["posteam", "game_date"]); dec = .5 ** .25; h = []; prev = None
        for tm, s, n in zip(g.posteam, g["sum"], g["size"]):
            if tm != prev: a = b = 0.0; prev = tm
            h.append(a / (b + 60)); a = a * dec + s; b = b * dec + n
        hab = g.assign(habit=h)[["game_id", "posteam", "habit"]]; o = pd.concat(ex.map(run, [(y, z0, hab) for y in ys]))
    o["era"] = np.where(o.season <= 2022, "13-22", "23-26"); f = o[o.fn >= 5]; t = f.groupby(["s", "working", "era"]).apply(lambda g: pd.Series(dict(n=len(g), over_so_far=g.over.mean(), over_later=(g.later * g.fn).sum() / g.fn.sum())), include_groups=False); t["sticks"] = t.over_later / t.over_so_far; print(t.round(3).to_string())

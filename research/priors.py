"""Nightly: what to expect from every active player before kickoff, for the live runner (src/nfl/priors.js).
Downloads the latest nflverse play-by-play and rosters. Usage: priors.py <out.json> [season]"""
import sys, json, datetime as dt, urllib.request, numpy as np, pandas as pd
from states import DATA, PRIOR, POS, boxes, add_priors, positions
from prices import norm, KT
R = "https://github.com/nflverse/nflverse-data/releases/download"
def get(tag, name, out):
    (DATA / "nfl").mkdir(parents=True, exist_ok=True); urllib.request.urlretrieve(f"{R}/{tag}/{name}", DATA / "nfl" / out)
def habits(years):
    """How much more (or less) each team passes than nflverse expects, recent games weighing most: tendency.py's season habit."""
    from usage import load, plays
    g = []
    for y in years: x = plays(load(y), positions()); x = x[x.xpass.notna()]; g.append((x.qb_dropback - x.xpass).groupby([x.posteam, x.game_date, x.game_id]).agg(["sum", "size"]))
    g = pd.concat(g).sort_index(); out = {}
    for t, z in g.groupby(level=0):
        a = b = 0.0
        for s, n in zip(z["sum"], z["size"]): a, b = a * .5 ** .25 + s, b * .5 ** .25 + n
        out[KT.get(t, t)] = round(a / (b + 60), 4)
    return out
if __name__ == "__main__":
    now = dt.date.today(); args = [a for a in sys.argv[2:] if a.isdigit()]; season = int(args[0]) if args else (now.year if now.month >= 8 else now.year - 1); years = [season - 1, season]
    if "--no-fetch" not in sys.argv:
        for y in years: get("pbp", f"play_by_play_{y}.parquet", f"pbp_{y}.parquet")
        get("weekly_rosters", f"roster_weekly_{season}.parquet", f"roster_{season}.parquet"); get("players", "players.parquet", "players.parquet")
    b = pd.concat([boxes(y) for y in years], ignore_index=True); base = pd.DataFrame(json.load(open(__file__.replace("priors.py", "base.json")))["base"]).set_index("pos"); _, nxt, _ = add_priors(b, positions(), base)
    r = pd.read_parquet(DATA / "nfl" / f"roster_{season}.parquet", columns=["team", "position", "full_name", "football_name", "first_name", "last_name", "gsis_id", "week"]).dropna(subset=["gsis_id"]).sort_values("week").drop_duplicates("gsis_id", keep="last")
    P = {}; cols = PRIOR[1:]
    for x in r.itertuples():
        if x.position not in ("QB", "RB", "FB", "WR", "TE") and x.gsis_id not in nxt: continue
        v = nxt.get(x.gsis_id); pos = POS.get(x.position, 4); vals = v[1:1 + len(cols)] if v else base.loc[pos].tolist()
        for n in {x.full_name, f"{x.football_name} {x.last_name}", f"{x.first_name} {x.last_name}"}: P[f"{KT.get(x.team, x.team)}|{norm(n)}"] = [int(v[-1]) if v else pos, *[round(float(z), 3) for z in vals]]
    out = {"built": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"), "season": season, "through": str(b.date.max()), "cols": cols, "base": {str(p): [round(float(z), 3) for z in base.loc[p]] for p in range(5)}, "players": P, "habit": habits(years)}
    assert len(P) > 500 and len(out["habit"]) == 32, (len(P), len(out["habit"])); json.dump(out, open(sys.argv[1], "w"), separators=(",", ":")); print(len(P), "names through", out["through"])

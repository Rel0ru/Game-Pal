"""Cuts one real game's halftime out of the research data for the end-to-end replay (tests/replay/run.mjs).
"half" cuts at halftime; "q1" at the play where the team turned out pass-heavy.
Usage: build.py <game_id> <espn summary.json> <out.json> half|q1"""
import sys, json, numpy as np, pandas as pd
sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parents[2] / "research"))
from states import DATA, matrices, load, IX, PRIOR
from prices import SER, KT, norm
gid, espn, out, mode = sys.argv[1:5]; d = load(2026); g = d[d.game_id == gid].reset_index(drop=True); P, team, C = matrices(g); T_ = pd.read_parquet(DATA / 'tendlive_2026.parquet'); T_ = T_[(T_.game_id == gid) & (T_.s == 'PASS') & (T_.t > 2700)]
h = int(np.flatnonzero(g.qtr >= 3)[0]) if mode == 'half' else int(T_.row.iloc[0]) + 1; box = C[h]
m = pd.read_parquet(DATA / "nfl_mk26.parquet"); m = m[(m.game_id == gid) & m.series.isin(SER)]; a = DATA / "ch" / f"{gid}.parquet"; c = pd.read_parquet(a if a.exists() else DATA / "candles26.parquet"); c = c[c.ticker.isin(m.ticker)]
t0 = int(g.ts[g.ts > 0].min()); last = int(g.ts[(g.qtr == 2) & (g.ts > 0)].max()) if mode == "half" else int(g.ts[h - 1]); half = [last // 60 * 60 + 60 * i for i in range(1, 9)]; Q = lambda t: {r.ticker: [r.bid, r.ask] for r in c[c.ts <= t].sort_values("ts").drop_duplicates("ticker", keep="last").itertuples() if r.ts > t - 900}
S = json.load(open(espn)); ids = pd.read_parquet(DATA / "nfl" / "players.parquet").set_index("gsis_id"); comp = S["header"]["competitions"][0]; e2k = {}
drives = []; n = 0
for x in S["drives"]["previous"]:
    ps = [{k: p.get(k) for k in ("id", "type", "text", "scoringPlay", "period", "clock", "homeScore", "awayScore", "start", "end", "wallclock")} for p in x["plays"] if (p["period"]["number"] <= 2 if mode == "half" else int(p["id"][len(S["header"]["id"]):]) <= int(g.play_id[h - 1]))]
    if ps: drives.append({"id": x["id"], "team": {"id": x["team"]["id"]}, "plays": ps})
L = drives[-1]["plays"][-1]; col = lambda j, s: int(box[j, IX[s]]); T = {KT.get(x["team"]["abbreviation"], x["team"]["abbreviation"]).replace("WSH", "WAS"): x["id"] for x in comp["competitors"]}
players = []
for ab in T:
    a = {"passing": [], "rushing": [], "receiving": []}
    for j, p in enumerate(P):
        if KT.get(team[j], team[j]) != ab: continue
        at = {"id": str(ids.espn_id.get(p)), "displayName": ids.display_name[p]}
        if col(j, "patt"): a["passing"].append({"athlete": at, "stats": [f"{col(j,'pcmp')}/{col(j,'patt')}", str(col(j, "payd")), "0", str(col(j, "patd")), "0", "0-0"]})
        if col(j, "car"): a["rushing"].append({"athlete": at, "stats": [str(col(j, "car")), str(col(j, "ruyd")), "0", str(col(j, "rutd")), "0"]})
        if col(j, "tgt"): a["receiving"].append({"athlete": at, "stats": [str(col(j, "rec")), str(col(j, "reyd")), "0", str(col(j, "retd")), "0", str(col(j, "tgt"))]})
    players.append({"team": {"id": T[ab], "abbreviation": ab}, "statistics": [{"name": k, "labels": l, "athletes": a[k]} for k, l in {"passing": ["C/ATT", "YDS", "AVG", "TD", "INT", "SACKS"], "rushing": ["CAR", "YDS", "AVG", "TD", "LONG"], "receiving": ["REC", "YDS", "AVG", "TD", "LONG", "TGTS"]}.items()]})
u = m.dropna(subset=["player"]).drop_duplicates("player"); nm = {(s.split("-")[2][:3], sub.split(":")[0]): p for s, sub, p in zip(u.ticker, u["sub"], u.player)}; stats = {}
for j, p in enumerate(P):
    k = nm.get((KT.get(team[j], team[j])[:3], ids.display_name[p]))
    if k: stats[k] = {"touchdowns": col(j, "td"), "rushing_yards": col(j, "ruyd"), "rushing_attempts": col(j, "car"), "receiving_yards": col(j, "reyd"), "receptions": col(j, "rec"), "targets": col(j, "tgt"), "passing_yards": col(j, "payd"), "passing_attempts": col(j, "patt"), "passing_completions": col(j, "pcmp"), "passing_touchdowns": col(j, "patd")}
pr = pd.read_parquet(DATA / "priors.parquet"); pr = pr[pr.game_id == gid].set_index("player"); tm = dict(zip(P, team)); base = pd.DataFrame(json.load(open(DATA.parent / "Game-Pal" / "research" / "base.json"))["base"]).set_index("pos")
priors = {"built": "as of kickoff", "cols": PRIOR[1:], "base": {str(i): base.loc[i].tolist() for i in range(5)}, "players": {f"{KT.get(tm[p], tm[p])}|{norm(ids.display_name[p])}": [int(pr.pos[p]), *[round(float(v), 4) for v in pr.loc[p, PRIOR[1:]]]] for p in P}}
R = {"game": gid, "mode": mode, "clock": L["clock"]["displayValue"], "habit": {KT.get(k, k): v for k, v in json.load(open(DATA.parent / "Game-Pal" / "public" / "model" / "priors.json"))["habit"].items()}, "priors": priors, "key": m.key.iloc[0], "hs": L["homeScore"], "as": L["awayScore"], "competitors": [{"id": x["id"], "homeAway": x["homeAway"], "team": {"abbreviation": x["team"]["abbreviation"]}} for x in comp["competitors"]], "pickcenter": [{k: S["pickcenter"][0][k] for k in ("spread", "overUnder")}],
     "drives": drives, "players": players, "stats": stats, "pre": Q(t0), "half": [Q(t) for t in half[:8]], "results": dict(zip(m.ticker, m.result)),
     "markets": [{"ticker": r.ticker, "event_ticker": r.event, "yes_sub_title": r.sub, "title": r.title, "floor_strike": r.floor, "custom_strike": {"football_player": r.player}} for r in m.itertuples()]}
json.dump(json.loads(pd.Series([R]).to_json(orient="values"))[0], open(out, "w"), separators=(",", ":")); print(len(R["markets"]), "markets,", len(stats), "players,", [len(x) for x in R["half"]])

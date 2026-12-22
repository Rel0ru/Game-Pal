"""Builds tests/fixtures/game.json: one real game as the live runner would have seen it before every play, with the
probabilities the research code gives. tests/parity.test.js must reproduce them. Usage: fixture.py <game_id> <tag> <out>"""
import sys, json, numpy as np, pandas as pd, lightgbm as lgb
from states import DATA, STATS, PRIOR
from train import features, SPECS
from prices import KT
gid, tag, out = sys.argv[1:4]; y = int(gid[:4]); d = pd.read_parquet(DATA / f"ps_full_{y}.parquet"); d = d[d.game_id == gid]; g = pd.read_parquet(DATA / f"gs_full_{y}.parquet"); g = g[g.game_id == gid].set_index("play")
pl = pd.read_parquet(DATA / "nfl" / "players.parquet").set_index("gsis_id"); b = pd.read_parquet(DATA / "boxes.parquet"); team = b[b.game_id == gid].set_index("player").team.replace(KT); home, away = KT.get(gid.split("_")[3], gid.split("_")[3]), KT.get(gid.split("_")[2], gid.split("_")[2])
KIND = ["TD", "RUYD", "REYD", "PAYD"]; NEED = {"TD": 1, "RUYD": 12, "REYD": 15, "PAYD": 60}; M = {k: lgb.Booster(model_file=str(DATA / f"m_{tag}_{k}.txt")) for k in KIND}
P = d.drop_duplicates("player").set_index("player"); ids = {p: str(pl.espn_id.get(p) or i) for i, p in enumerate(P.index)}
F = {"game": gid, "home": home, "away": away, "spread": float(g.spread.iloc[0]), "ou": float(g.ou.iloc[0]), "cols": PRIOR[1:], "priors": {}, "names": {}, "plays": []}
for p in P.index: nm = pl.display_name[p]; F["names"][ids[p]] = [nm, team[p]]; F["priors"][ids[p]] = [int(P.pos[p]), *[round(float(v), 5) for v in P.loc[p, PRIOR[1:]]]]
E = {k: pd.Series(M[k].predict(d.assign(need=NEED[k])[features(k)].to_numpy(np.float32)), index=d.index) for k in KIND}
kick = d.play.min()
for i, x in d[d.play > kick].groupby("play"):
    s = g.loc[i]; F["plays"].append({"t": int(s.t), "hs": int(s.hs), "as": int(s["as"]), "ball": home if s.ball else away, "yl": int(s.yl), "down": int(s.down), "togo": int(s.togo),
        "tplays": {tm: int(x[x.player.map(team) == tm].tplays.max()) if (x.player.map(team) == tm).any() else 0 for tm in (home, away)},
        "box": {ids[r.player]: [int(getattr(r, c)) for c in STATS] for r in x.itertuples()}, "want": {ids[r.player]: [round(float(E[k][r.Index]), 5) for k in KIND] for r in x.itertuples()}, "since": {ids[r.player]: int(r.since) for r in x.itertuples()}, "hurt": [ids[r.player] for r in x.itertuples() if r.hurt]})
F["stats"], F["kinds"], F["need"] = STATS, KIND, NEED; json.dump(F, open(out, "w"), separators=(",", ":")); print(len(F["plays"]), "plays")

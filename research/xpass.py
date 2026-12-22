"""A live stand-in for nflverse's expected pass rate, which is only published after games. Learns nflverse's own xpass number
from what a live feed shows before each play. Trained on 2018-2024; writes m_xp.txt and xp_{year}.parquet for every play."""
import numpy as np, pandas as pd, lightgbm as lgb
from concurrent.futures import ProcessPoolExecutor
from states import DATA
F = ["down", "togo", "yl", "qtr", "t", "half", "diff", "spread", "ou", "home"]
def rows(y):
    d = pd.read_parquet(DATA / "nfl" / f"pbp_{y}.parquet", columns=["game_id", "order_sequence", "play_id", "down", "ydstogo", "yardline_100", "qtr", "game_seconds_remaining", "half_seconds_remaining", "score_differential", "spread_line", "total_line", "posteam", "home_team", "xpass"])
    d = d.sort_values(["game_id", "order_sequence", "play_id"], kind="stable").reset_index(drop=True); d["row"] = d.groupby("game_id").cumcount(); h = d.posteam == d.home_team
    return pd.DataFrame({"game_id": d.game_id, "row": d.row, "down": d.down, "togo": d.ydstogo, "yl": d.yardline_100, "qtr": d.qtr, "t": d.game_seconds_remaining, "half": d.half_seconds_remaining, "diff": d.score_differential, "spread": np.where(h, d.spread_line, -d.spread_line), "ou": d.total_line, "home": h.astype(int), "xpass": d.xpass, "season": y})
if __name__ == "__main__":
    with ProcessPoolExecutor(4) as ex: d = pd.concat(ex.map(rows, range(2012, 2027)), ignore_index=True)
    d = d[d.down.notna() & d.yl.notna()].fillna({"diff": 0, "spread": 0, "ou": 45}); tr = d[d.season.between(2018, 2024) & d.xpass.notna()]
    m = lgb.train(dict(objective="regression", learning_rate=.08, num_leaves=48, min_data_in_leaf=200, feature_fraction=.9, verbosity=-1, num_threads=4, seed=5), lgb.Dataset(tr[F], tr.xpass), 260); m.save_model(str(DATA / "m_xp.txt"))
    d["xp"] = np.clip(m.predict(d[F]), .02, .98)
    for y, g in d.groupby("season"): g[["game_id", "row", "xp"]].to_parquet(DATA / f"xp_{y}.parquet")
    for y in (2025, 2026): g = d[(d.season == y) & d.xpass.notna()]; q = g[g.qtr == 1]; print(y, "unseen season: correlation", round(np.corrcoef(g.xp, g.xpass)[0, 1], 4), "avg miss", round((g.xp - g.xpass).abs().mean(), 4), "| 1st quarter:", round(np.corrcoef(q.xp, q.xpass)[0, 1], 4), round((q.xp - q.xpass).abs().mean(), 4))

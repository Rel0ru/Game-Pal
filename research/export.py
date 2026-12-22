"""Packs the trained LightGBM models into one JSON the Worker evaluates (src/nfl/model.js), plus parity cases for tests.
Usage: export.py <tag> <version> <blend.json> <out.json>"""
import sys, json, numpy as np, pandas as pd, lightgbm as lgb
from states import DATA
from train import SPECS, GSPECS, GCTX, features
from backtest import SCALE, RGRID

def pack(path):
    """Each tree becomes flat arrays; child index >= 0 is a node, < 0 is leaf ~i. All inputs are finite, so no missing-value logic."""
    b = lgb.Booster(model_file=str(path)); trees = []
    for t in b.dump_model()["tree_info"]:
        F, T, L, R, V = [], [], [], [], []
        def walk(n):
            if "leaf_value" in n and "split_feature" not in n: V.append(round(n["leaf_value"], 5)); return ~(len(V) - 1)
            i = len(F); F.append(n["split_feature"]); T.append(float(f"{n['threshold']:.7g}")); L.append(0); R.append(0); assert n["decision_type"] == "<="
            L[i] = walk(n["left_child"]); R[i] = walk(n["right_child"]); return i
        walk(t["tree_structure"]); trees.append([F, T, L, R, V])
    return b, trees

if __name__ == "__main__":
    tag, ver, blend, out = sys.argv[1:5]; M = {"version": ver, "blend": json.load(open(blend)), "rgrid": RGRID.tolist(), "models": {}}; cases = []
    for k in [*SPECS, *GSPECS]:
        b, trees = pack(DATA / f"m_{tag}_{k}.txt"); f = b.feature_name() if k in GSPECS else features(k)
        assert list(b.feature_name()) == list(f); M["models"][k] = {"features": f, "scale": SCALE.get(k, []), "cur": SPECS[k][0] if k in SPECS else None, "trees": trees}
        rng = np.random.default_rng(4); d = pd.read_parquet(DATA / f"{'gs' if k in GSPECS else 'ps'}_train_2026.parquet").rename(columns={"hs": "pts"}); d = d.sample(12, random_state=3); d["need"] = rng.integers(1, 40, 12) + (.5 if k in GSPECS else 0) if k not in ("TD", "PATD", "REC") else rng.integers(1, 4, 12)
        X = d[f].to_numpy(np.float32)
        for r, p in zip(X, b.predict(X)): cases.append({"kind": k, "x": [round(float(v), 6) for v in r], "p": round(float(p), 6)})
    json.dump(M, open(out, "w"), separators=(",", ":")); json.dump(cases, open(out.replace(".json", "_cases.json"), "w"), separators=(",", ":")); print(out, sum(len(m["trees"]) for m in M["models"].values()), "trees")

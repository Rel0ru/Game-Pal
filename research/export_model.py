"""Freeze the live model used by the app's research-driven signals (CAL-SURFACE v1, LATE-FAV v1).
Fitted on discovery + validation (markets closing before 2025-11-01); the lockbox is never used here."""
import json, os, numpy as np, pandas as pd
from pathlib import Path
f = pd.read_parquet(os.path.join(os.environ.get("DATA", "/home/user/data"), "features.parquet"))
f = f[(f.p_last >= 1) & (f.p_last <= 99) & f.age_s.notna()].copy()
f["close"] = pd.to_datetime(f.close_time, utc=True)
f = f[f.close < "2025-11-01"].copy()
f["category"] = f.category.fillna("Other"); f["y"] = f.y.astype(float); f["p"] = f.p_last / 100
f["w"] = 1.0 / f.groupby(["event_ticker", "hname"]).ticker.transform("count")
f["b"] = np.minimum(f.p_last // 5, 19).astype(int)
glob = f.groupby("b").apply(lambda g: (g.y * g.w).sum() / g.w.sum(), include_groups=False)
K = 30.0
cell = f.groupby(["category", "hname", "b"]).apply(lambda g: pd.Series({"ys": (g.y * g.w).sum(), "n": g.w.sum()}), include_groups=False).reset_index()
cell["q"] = (cell.ys + K * cell.b.map(glob)) / (cell.n + K)
surface = {}
for r in cell.itertuples():
    surface.setdefault(r.category, {}).setdefault(r.hname, {})[int(r.b)] = [round(float(r.q), 4), round(float(r.n), 1)]
age_q80 = {h: float(f[f.hname == h].age_s.quantile(.8)) for h in ["1h", "6h", "1d"]}
model = {"id": "calibration-surface", "version": 1, "fitted_on": "Kalshi HF corpus, markets closing 2021-06..2025-10 (discovery+validation)",
         "bucket_cents": 5, "shrinkage_events": K, "global": {int(k): round(float(v), 4) for k, v in glob.items()},
         "surface": surface, "live_horizons": ["10m", "1h"], "stale_age_q80_s": age_q80,
         "note": "q = event-weighted realized YES rate per (category, horizon, 5-cent bucket), shrunk toward the price-only curve with 30 pseudo-events."}
Path("results").mkdir(exist_ok=True)
json.dump(model, open("results/model_calibration_v1.json", "w"))
print("categories", len(surface), "age q80", age_q80, "size", len(json.dumps(model)))

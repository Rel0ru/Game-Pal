"""First pass over pre-registered hypotheses H001-H004, H006-H008 (discovery -> validation; lockbox untouched).
Writes research/results/study_v1.json. Costs: taker fee 0.07*mult*p(1-p) + 1c spread penalty per contract."""
import json, math, os, sys, numpy as np, pandas as pd
from pathlib import Path
rng = np.random.default_rng(7)
OUT = Path(__file__).parent / "results"; OUT.mkdir(exist_ok=True)
f = pd.read_parquet(os.path.join(os.environ.get("DATA", "/home/user/data"), "features.parquet"))
f = f[(f.p_last >= 1) & (f.p_last <= 99) & f.age_s.notna()].copy()
f["p"] = f.p_last / 100.0
f["close"] = pd.to_datetime(f.close_time, utc=True)
f["split"] = np.where(f.close < "2025-07-01", "disc", np.where(f.close < "2025-11-01", "val", "lock"))
f = f[f.split != "lock"].copy()                      # lockbox stays closed in this study
f["category"] = f.category.fillna("Other")
f["mult"] = f.fee_multiplier.fillna(1.0)
f["w"] = 1.0 / f.groupby(["event_ticker", "hname"]).ticker.transform("count")
f["y"] = f.y.astype(float)
SPREAD = 0.01
def fee(p, mult): return 0.07 * mult * p * (1 - p)
def trade_returns(d, side):
    """side: +1 buy YES, -1 buy NO, 0 no trade. Returns per-dollar return and cost arrays for traded rows."""
    px = np.where(side > 0, d.p + SPREAD, (1 - d.p) + SPREAD).clip(0.01, 0.995)
    cost = px + fee(px, d.mult)
    pay = np.where(side > 0, d.y, 1 - d.y)
    return (pay - cost) / cost, cost
def boot_mean(r, w, ev, n=400):
    """Event-clustered bootstrap of a weighted mean."""
    df = pd.DataFrame({"r": r, "w": w, "ev": ev})
    g = df.groupby("ev").apply(lambda x: pd.Series({"rw": (x.r * x.w).sum(), "w": x.w.sum()}), include_groups=False)
    rw, ww = g.rw.values, g.w.values
    est = rw.sum() / ww.sum()
    idx = rng.integers(0, len(g), (n, len(g)))
    bs = rw[idx].sum(1) / ww[idx].sum(1)
    p_le0 = (bs <= 0).mean()
    return dict(mean=round(float(est), 4), lo=round(float(np.quantile(bs, .025)), 4), hi=round(float(np.quantile(bs, .975)), 4),
                p_one_sided=round(float(max(p_le0, 1 / n)), 4), events=int(len(g)))
def evaluate(d, side, label):
    m = side != 0
    if m.sum() < 30: return dict(label=label, trades=int(m.sum()), note="too few trades")
    r, cost = trade_returns(d[m], side[m])
    out = boot_mean(r, d.w[m].values, d.event_ticker[m].values)
    out.update(label=label, trades=int(m.sum()))
    return out
results = {"generated": pd.Timestamp.now("UTC").isoformat(), "rows": {s: int((f.split == s).sum()) for s in ["disc", "val"]}, "tests": []}
disc, val = f[f.split == "disc"], f[f.split == "val"]
print(results["rows"], flush=True)

# ---- Calibration tables (event-weighted) ----
BK = np.arange(0, 101, 5)
f["b"] = pd.cut(f.p_last, BK, labels=False, include_lowest=True)
disc, val = f[f.split == "disc"], f[f.split == "val"]
def wmean(g): return (g.y * g.w).sum() / g.w.sum()
price_curve = disc.groupby("b").apply(lambda g: pd.Series({"yr": wmean(g), "n": g.w.sum(), "p": (g.p * g.w).sum() / g.w.sum()}), include_groups=False)
results["calibration_price_only_disc"] = price_curve.round(4).reset_index().to_dict("records")
cal_by_h = f.groupby(["split", "hname", "b"]).apply(lambda g: pd.Series({"yr": wmean(g), "n": g.w.sum(), "p": (g.p * g.w).sum() / g.w.sum()}), include_groups=False)
results["calibration_by_horizon"] = cal_by_h.round(4).reset_index().to_dict("records")

# Baseline rule (known FLB): trade the price-only curve where |curve - price| beats costs
def curve_side(d, curve, thr=0.0):
    q = d.b.map(curve.yr).astype(float).values
    ey = q - (d.p.values + SPREAD) - fee(d.p.values + SPREAD, d.mult.values)
    en = (1 - q) - (1 - d.p.values + SPREAD) - fee(1 - d.p.values + SPREAD, d.mult.values)
    return np.where(ey > thr, 1, np.where(en > thr, -1, 0)), q
side0, _ = curve_side(val, price_curve)
results["tests"].append({"id": "BASE", **evaluate(val, side0, "price-only calibration curve (known favorite-longshot bias), validation")})

# ---- H001: surface (bucket x horizon x category) shrunk toward the price-only curve ----
K = 30.0
cell = disc.groupby(["b", "hname", "category"]).apply(lambda g: pd.Series({"ys": (g.y * g.w).sum(), "n": g.w.sum()}), include_groups=False).reset_index()
cell["prior"] = cell.b.map(price_curve.yr)
cell["q"] = (cell.ys + K * cell.prior) / (cell.n + K)
qmap = cell.set_index(["b", "hname", "category"]).q
def surface_side(d, thr=0.0):
    q = pd.Series(list(zip(d.b, d.hname, d.category))).map(qmap).astype(float).values
    q = np.where(np.isnan(q), d.b.map(price_curve.yr).astype(float).values, q)
    ey = q - (d.p.values + SPREAD) - fee(d.p.values + SPREAD, d.mult.values)
    en = (1 - q) - (1 - d.p.values + SPREAD) - fee(1 - d.p.values + SPREAD, d.mult.values)
    return np.where(ey > thr, 1, np.where(en > thr, -1, 0))
for thr in [0.0, 0.02]:
    s = surface_side(val, thr)
    results["tests"].append({"id": "H001", **evaluate(val, s, f"surface side, edge > {thr:.2f}, validation")})
# per-horizon breakdown for the surface rule
for h in ["7d", "1d", "6h", "1h", "10m"]:
    d = val[val.hname == h]; s = surface_side(d, 0.0)
    results["tests"].append({"id": "H001-" + h, "exploratory": True, **evaluate(d, s, f"surface side at {h}, validation")})
# per-category breakdown (exploratory)
for c in val.category.value_counts().index[:10]:
    d = val[val.category == c]; s = surface_side(d, 0.0)
    results["tests"].append({"id": "H001-cat", "exploratory": True, **evaluate(d, s, f"surface side, {c}, validation")})

# ---- H002 / H004: logistic models (statsmodels) ----
import statsmodels.api as sm
def logit(x): x = np.clip(x, 0.005, 0.995); return np.log(x / (1 - x))
def prep(d):
    X = pd.DataFrame({"lp": logit(d.p.values)}, index=d.index)
    X["flow24"] = (d.flow_24h / (d.vol_24h + 10)).fillna(0).values
    X["flow1"] = (d.flow_1h / (d.vol_1h + 10)).fillna(0).values
    X["mom1"] = (logit(d.p.values) - logit((d.p_1h_ago.fillna(d.p_last) / 100).values))
    X["mom24"] = (logit(d.p.values) - logit((d.p_24h_ago.fillna(d.p_last) / 100).values))
    return X
def ll(y, q, w): q = np.clip(q, 1e-4, 1 - 1e-4); return float(-(w * (y * np.log(q) + (1 - y) * np.log(1 - q))).sum() / w.sum())
for h in ["1d", "6h", "1h"]:
    dtr, dte = disc[disc.hname == h], val[val.hname == h]
    Xtr, Xte = prep(dtr), prep(dte)
    for name, cols in [("price", ["lp"]), ("price+flow", ["lp", "flow24", "flow1"]), ("price+momentum", ["lp", "mom1", "mom24"])]:
        m = sm.GLM(dtr.y.values, sm.add_constant(Xtr[cols]), family=sm.families.Binomial(), freq_weights=dtr.w.values).fit()
        q = m.predict(sm.add_constant(Xte[cols], has_constant="add"))
        rec = {"horizon": h, "model": name, "coef": {k: round(float(v), 4) for k, v in m.params.items()},
               "z": {k: round(float(v), 2) for k, v in (m.params / m.bse).items()}, "val_logloss": round(ll(dte.y.values, q, dte.w.values), 5)}
        results.setdefault("models", []).append(rec)
        if name != "price":
            ey = q - (dte.p.values + SPREAD) - fee(dte.p.values + SPREAD, dte.mult.values)
            en = (1 - q) - (1 - dte.p.values + SPREAD) - fee(1 - dte.p.values + SPREAD, dte.mult.values)
            s = np.where(ey > 0.02, 1, np.where(en > 0.02, -1, 0))
            hid = "H002" if "flow" in name else "H004"
            results["tests"].append({"id": hid, **evaluate(dte, s, f"{name} model side (edge > 0.02) at {h}, validation")})
    # fade top/bottom flow decile directly (H002 simple rule)
    fr = (dte.flow_24h / (dte.vol_24h + 10)).fillna(0)
    hi, lo = fr.quantile(.9), fr.quantile(.1)
    s = np.where(fr >= hi, -1, np.where(fr <= lo, 1, 0)) * (dte.vol_24h.fillna(0) > 50)
    results["tests"].append({"id": "H002", **evaluate(dte, s.values if hasattr(s, 'values') else s, f"fade top-decile 24h taker flow at {h}, validation")})

# ---- H003 stale price: top age quintile, buy the favored side ----
for h in ["1d", "6h", "1h"]:
    d = val[val.hname == h]
    stale = d.age_s >= d.age_s.quantile(.8)
    s = np.where(stale & (d.p >= 0.6), 1, np.where(stale & (d.p <= 0.4), -1, 0))
    results["tests"].append({"id": "H003", **evaluate(d, s, f"stale (top-quintile age) favorite at {h}, validation")})
    s2 = np.where(~stale & (d.p >= 0.6), 1, np.where(~stale & (d.p <= 0.4), -1, 0))
    results["tests"].append({"id": "H003-ctl", "exploratory": True, **evaluate(d, s2, f"fresh favorite (control) at {h}, validation")})

# ---- H006 overnight ----
lt = pd.to_datetime(f.t, utc=True) - pd.to_timedelta(f.age_s, unit="s")
f["lt_hour_et"] = lt.dt.tz_convert("America/New_York").dt.hour
disc, val = f[f.split == "disc"], f[f.split == "val"]
night = val.lt_hour_et < 7
s, _ = curve_side(val, price_curve)
results["tests"].append({"id": "H006", **evaluate(val, np.where(night, s, 0), "price-curve side, last trade 00-07 ET, validation")})
results["tests"].append({"id": "H006-ctl", "exploratory": True, **evaluate(val, np.where(~night, s, 0), "price-curve side, last trade 07-24 ET (control), validation")})

# ---- H007 round numbers ----
rnd = f.p_last.isin([10, 20, 25, 50, 75, 80, 90])
adj = f.p_last.isin([9, 11, 19, 21, 24, 26, 49, 51, 74, 76, 79, 81, 89, 91])
def abserr(d): return float((((d.y - d.p).abs()) * d.w).sum() / d.w.sum())
dv = f[f.split == "val"]
results["round_numbers"] = {"val_abs_err_round": round(abserr(dv[rnd[dv.index]]), 4), "val_abs_err_adjacent": round(abserr(dv[adj[dv.index]]), 4),
  "val_signed_err_round": round(float((((dv.y - dv.p) * dv.w)[rnd[dv.index]]).sum() / dv.w[rnd[dv.index]].sum()), 4),
  "val_signed_err_adjacent": round(float((((dv.y - dv.p) * dv.w)[adj[dv.index]]).sum() / dv.w[adj[dv.index]].sum()), 4)}

# ---- H008 volume surge continuation ----
for h in ["1d", "6h", "1h"]:
    d = val[val.hname == h]
    surge = (d.vol_1h.fillna(0) >= 4 * d.vol_24h.fillna(0) / 24) & (d.vol_1h.fillna(0) >= 100)
    mv = d.p - d.p_1h_ago.fillna(d.p_last) / 100
    s = np.where(surge & (mv > 0.02), 1, np.where(surge & (mv < -0.02), -1, 0))
    results["tests"].append({"id": "H008", **evaluate(d, s, f"follow a 1h move on a volume surge at {h}, validation")})

# ---- Holm across registered (non-exploratory) tests ----
reg = [t for t in results["tests"] if not t.get("exploratory") and "p_one_sided" in t]
reg.sort(key=lambda t: t["p_one_sided"])
m = len(reg)
for i, t in enumerate(reg):
    t["holm_threshold"] = round(0.05 / (m - i), 5)
    t["passes_holm"] = all(r["p_one_sided"] <= 0.05 / (m - j) for j, r in enumerate(reg[: i + 1]))
results["registered_test_count"] = m
json.dump(results, open(OUT / "study_v1.json", "w"), indent=1, default=str)
for t in results["tests"]:
    print(t.get("id"), "|", t.get("label"), "| trades", t.get("trades"), "| mean", t.get("mean"), "[", t.get("lo"), ",", t.get("hi"), "] p", t.get("p_one_sided"), "holm", t.get("passes_holm"))
print("round:", results["round_numbers"])
for r in results["models"]: print(r)

"""Study v2: does the near-close edge survive real asks? And the one-time lockbox look for frozen rules.

1. Taker-side check (all rows): keep entries whose last trade was a taker buying the same side we buy, so the last
   price was that side's ask at that moment.
2. Ask re-pricing (samples): entry at the Kalshi 1-minute candle's yes_ask / (1 - yes_bid) close at decision time,
   from /historical/markets/{ticker}/candlesticks, instead of last trade + 1 cent.
3. Lockbox (markets closing 2025-11-01..2026-01-29), opened once for rules frozen before this script was written:
   H001 CAL-SURFACE v1 (model_calibration_v1.json), H003 stale favorite at 1h, H004 fade the 1h move, H011 follow
   24h flow within price buckets, H013 fade surge moves at 1d/6h, H014 calibration slope by horizon.
Writes research/results/study_v2.json."""
import json, os, sys, time, numpy as np, pandas as pd, statsmodels.api as sm
from pathlib import Path
sys.path.insert(0, str(Path(__file__).parent))
from pmclient import kget
rng = np.random.default_rng(11)
OUT = Path(__file__).parent / "results"
DATA = os.environ.get("DATA", "/home/user/data")
model = json.load(open(OUT / "model_calibration_v1.json"))
f = pd.read_parquet(os.path.join(DATA, "features.parquet"))
f = f[(f.p_last >= 1) & (f.p_last <= 99) & f.age_s.notna()].copy()
f["p"] = f.p_last / 100; f["y"] = f.y.astype(float)
f["close"] = pd.to_datetime(f.close_time, utc=True)
f["split"] = np.where(f.close < "2025-07-01", "disc", np.where(f.close < "2025-11-01", "val", "lock"))
f["category"] = f.category.fillna("Other"); f["mult"] = f.fee_multiplier.fillna(1.0)
f["w"] = 1.0 / f.groupby(["event_ticker", "hname"]).ticker.transform("count")
f["b"] = np.minimum(f.p_last // 5, 19).astype(int)
fee = lambda p, m: 0.07 * m * p * (1 - p)

def surface_q(d):
    q = [model["surface"].get(c, {}).get(h, {}).get(str(b)) or model["surface"].get(c, {}).get(h, {}).get(b) for c, h, b in zip(d.category, d.hname, d.b)]
    g = [model["global"].get(str(b)) or model["global"].get(b) for b in d.b]
    return np.array([x[0] if x else gg for x, gg in zip(q, g)], dtype=float)

def side_for(d, q, pen=0.01):
    ey = q - (d.p.values + pen) - fee(d.p.values + pen, d.mult.values)
    en = (1 - q) - (1 - d.p.values + pen) - fee(1 - d.p.values + pen, d.mult.values)
    return np.where(ey > 0, 1, np.where(en > 0, -1, 0))

def returns(d, side, entry):
    """entry: price paid for the side bought (dollars)."""
    entry = np.clip(entry, 0.001, 0.999)
    cost = entry + fee(entry, d.mult.values)
    pay = np.where(side > 0, d.y.values, 1 - d.y.values)
    return (pay - cost) / cost

def boot(r, w, ev, n=500):
    df = pd.DataFrame({"r": r, "w": w, "ev": ev}).dropna()
    if len(df) < 20: return {"n": int(len(df)), "note": "too few"}
    g = df.assign(rw=df.r * df.w).groupby("ev")[["rw", "w"]].sum()
    rw, ww = g.rw.values, g.w.values
    idx = rng.integers(0, len(g), (n, len(g))); bs = rw[idx].sum(1) / ww[idx].sum(1)
    return {"mean": round(float(rw.sum() / ww.sum()), 4), "lo": round(float(np.quantile(bs, .025)), 4), "hi": round(float(np.quantile(bs, .975)), 4),
            "p_one_sided": round(float(max((bs <= 0).mean(), 1 / n)), 4), "events": int(len(g)), "trades": int(len(df))}

res = {"generated": pd.Timestamp.now("UTC").isoformat(), "taker_check": [], "ask_repricing": [], "lockbox": [], "slopes": []}

# ---------- 1. taker-side check on validation and lockbox ----------
for split in ["val", "lock"]:
    for h in ["10m", "1h"]:
        d = f[(f.split == split) & (f.hname == h)]
        q = surface_q(d); s = side_for(d, q)
        m = s != 0
        dm = d[m]; sm_ = s[m]
        matched = np.where(sm_ > 0, dm.last_taker_yes == True, dm.last_taker_yes == False)
        entry_last = np.where(sm_ > 0, dm.p.values, 1 - dm.p.values)
        for name, mask, pen in [("all (last + 1c)", np.ones(len(dm), bool), 0.01), ("last trade at our side (entry = last)", matched, 0.0), ("last trade at the other side (last + 1c)", ~matched, 0.01)]:
            r = returns(dm[mask], sm_[mask], entry_last[mask] + pen)
            res["taker_check"].append({"split": split, "h": h, "subset": name, **boot(r, dm.w.values[mask], dm.event_ticker.values[mask])})

# ---------- 2. ask re-pricing on samples ----------
def candle_quote(ticker, t):
    try:
        d = kget(f"/historical/markets/{ticker}/candlesticks", start_ts=int(t) - 900, end_ts=int(t), period_interval=1)
    except Exception as e:
        return None
    cs = [c for c in d.get("candlesticks", []) if c.get("end_period_ts", 0) <= t]
    if not cs: return None
    c = cs[-1]; ya = c.get("yes_ask", {}).get("close"); yb = c.get("yes_bid", {}).get("close")
    return (float(ya) if ya is not None else None, float(yb) if yb is not None else None, t - c["end_period_ts"])

def reprice(split, h, rule, nmax):
    d = f[(f.split == split) & (f.hname == h)]
    if rule == "surface":
        s = side_for(d, surface_q(d))
    else:   # H003 stale favorite (1h): top-quintile age from the frozen model
        thr = model["stale_age_q80_s"]["1h"]
        stale = d.age_s >= thr
        s = np.where(stale & (d.p >= 0.6), 1, np.where(stale & (d.p <= 0.4), -1, 0))
    m = np.flatnonzero(s != 0)
    if len(m) > nmax: m = rng.choice(m, nmax, replace=False)
    dd = d.iloc[m].copy(); ss = s[m]
    tt = ((pd.to_datetime(dd.t, utc=True) - pd.Timestamp("1970-01-01", tz="UTC")) // pd.Timedelta("1s")).astype(int)
    quotes = [candle_quote(tk, t) for tk, t in zip(dd.ticker, tt)]
    ya = np.array([q[0] if q and q[0] is not None else np.nan for q in quotes]); yb = np.array([q[1] if q and q[1] is not None else np.nan for q in quotes])
    ask = np.where(ss > 0, ya, 1 - yb)
    ok = ~np.isnan(ask) & (ask > 0) & (ask < 1)
    last = np.where(ss > 0, dd.p.values, 1 - dd.p.values) + 0.01
    out = {"split": split, "h": h, "rule": rule, "sampled": int(len(dd)), "with_quote": int(ok.sum()),
           "ask_minus_last_cents_median": round(float(np.nanmedian((ask - (last - 0.01))[ok]) * 100), 2),
           "share_ask_at_or_above_99c": round(float((ask[ok] >= 0.99).mean()), 3),
           "last_plus_1c": boot(returns(dd[ok], ss[ok], last[ok]), dd.w.values[ok], dd.event_ticker.values[ok]),
           "at_real_ask": boot(returns(dd[ok], ss[ok], ask[ok]), dd.w.values[ok], dd.event_ticker.values[ok])}
    # excluding entries priced at 97c or more (near-decided contracts with no room to profit)
    keep = ok & (ask < 0.97)
    out["at_real_ask_ex97"] = boot(returns(dd[keep], ss[keep], ask[keep]), dd.w.values[keep], dd.event_ticker.values[keep])
    print(json.dumps(out), flush=True)
    return out

for split in ["val", "lock"]:
    for h, rule, n in [("10m", "surface", 900), ("1h", "surface", 900), ("1h", "stale", 500)]:
        res["ask_repricing"].append(reprice(split, h, rule, n))

# ---------- 3. lockbox, frozen rules, registered costs (last + 1c) ----------
L = f[f.split == "lock"]
for h in ["10m", "1h", "6h", "1d"]:
    d = L[L.hname == h]; s = side_for(d, surface_q(d)); m = s != 0
    r = returns(d[m], s[m], np.where(s[m] > 0, d.p.values[m], 1 - d.p.values[m]) + 0.01)
    res["lockbox"].append({"id": "H001", "rule": f"CAL-SURFACE v1 at {h}", **boot(r, d.w.values[m], d.event_ticker.values[m])})
d = L[L.hname == "1h"]; thr = model["stale_age_q80_s"]["1h"]; st = d.age_s >= thr
s = np.where(st & (d.p >= 0.6), 1, np.where(st & (d.p <= 0.4), -1, 0)); m = s != 0
res["lockbox"].append({"id": "H003", "rule": "stale favorite at 1h", **boot(returns(d[m], s[m], np.where(s[m] > 0, d.p.values[m], 1 - d.p.values[m]) + 0.01), d.w.values[m], d.event_ticker.values[m])})
lg = lambda x: np.log(np.clip(x, .005, .995) / (1 - np.clip(x, .005, .995)))
mv = d.p - d.p_1h_ago.fillna(d.p_last) / 100
s = np.where(mv > 0.05, -1, np.where(mv < -0.05, 1, 0)); m = s != 0
res["lockbox"].append({"id": "H004", "rule": "fade a 1h move of more than 5c, at 1h", **boot(returns(d[m], s[m], np.where(s[m] > 0, d.p.values[m], 1 - d.p.values[m]) + 0.01), d.w.values[m], d.event_ticker.values[m])})
fr = (d.flow_24h / (d.vol_24h + 10)).fillna(0)
hi, lo = fr.quantile(.9), fr.quantile(.1)
s = np.where((fr >= hi) & (d.vol_24h > 50), 1, np.where((fr <= lo) & (d.vol_24h > 50), -1, 0)); m = s != 0
r_follow = returns(d[m], s[m], np.where(s[m] > 0, d.p.values[m], 1 - d.p.values[m]) + 0.01)
# price-matched baseline: same rows, side chosen by the frozen surface instead of flow
sb = side_for(d[m], surface_q(d[m])); mb = sb != 0
res["lockbox"].append({"id": "H011", "rule": "follow top/bottom-decile 24h flow at 1h", **boot(r_follow, d.w.values[m], d.event_ticker.values[m])})
yr_hi = float(np.average(d[m & (s > 0)].y - d[m & (s > 0)].p, weights=d[m & (s > 0)].w)) if (m & (s > 0)).sum() else None
yr_lo = float(np.average(d[m & (s < 0)].y - d[m & (s < 0)].p, weights=d[m & (s < 0)].w)) if (m & (s < 0)).sum() else None
res["lockbox"].append({"id": "H011-detail", "rule": "realized minus price: heavy YES flow rows vs heavy NO flow rows", "yes_flow_excess": yr_hi, "no_flow_excess": yr_lo})
for h in ["1d", "6h"]:
    d = L[L.hname == h]
    surge = (d.vol_1h.fillna(0) >= 4 * d.vol_24h.fillna(0) / 24) & (d.vol_1h.fillna(0) >= 100)
    mv = d.p - d.p_1h_ago.fillna(d.p_last) / 100
    s = np.where(surge & (mv > 0.02), -1, np.where(surge & (mv < -0.02), 1, 0)); m = s != 0
    res["lockbox"].append({"id": "H013", "rule": f"fade a surge move at {h}", **boot(returns(d[m], s[m], np.where(s[m] > 0, d.p.values[m], 1 - d.p.values[m]) + 0.01), d.w.values[m], d.event_ticker.values[m])})
for split in ["disc", "val", "lock"]:
    for h in ["1d", "6h", "1h", "10m"]:
        d = f[(f.split == split) & (f.hname == h)]
        X = sm.add_constant(pd.DataFrame({"lp": lg(d.p.values)}))
        mm = sm.GLM(d.y.values, X, family=sm.families.Binomial(), freq_weights=d.w.values).fit()
        d2 = d[(d.p >= 0.05) & (d.p <= 0.95)]
        mm2 = sm.GLM(d2.y.values, sm.add_constant(pd.DataFrame({"lp": lg(d2.p.values)})), family=sm.families.Binomial(), freq_weights=d2.w.values).fit()
        res["slopes"].append({"split": split, "h": h, "slope": round(float(mm.params["lp"]), 3), "se": round(float(mm.bse["lp"]), 3),
                              "slope_5_95": round(float(mm2.params["lp"]), 3), "se_5_95": round(float(mm2.bse["lp"]), 3), "n": int(len(d))})
json.dump(res, open(OUT / "study_v2.json", "w"), indent=1, default=str)
for k in ["taker_check", "lockbox", "slopes"]:
    print("==", k)
    for r in res[k]: print(r)

"""Study v2b: execution test (real asks from 1-minute candles) for the CAL-SURFACE rule at 6h and 1d, which the
lockbox showed at +23% and +30% per dollar on last-trade prices. Merges into results/study_v2.json."""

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


add = []
for split in ["val", "lock"]:
    for h in ["6h", "1d"]:
        add.append(reprice(split, h, "surface", 700))
prev = json.load(open(OUT / "study_v2.json"))
prev["ask_repricing"] = [x for x in prev["ask_repricing"] if x["h"] not in ("6h", "1d")] + add
json.dump(prev, open(OUT / "study_v2.json", "w"), indent=1, default=str)
print("merged", len(prev["ask_repricing"]))

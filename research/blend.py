"""Second stage: the real chance, given both the play-by-play model and the current price.

Where the raw model disagrees with Kalshi, the price is usually closer, so alerts use
    logit(chance) = a + b * logit(price) + c * (logit(model) + logit(anchored model)) / 2
fitted per stat. Quarterback rushing has its own fit: it is the one place the plain model beats the price.
The part of the remaining gap that past flags actually delivered (`keep`) then scales what an alert claims.

  blend.py dev   <tag>   cross-validate by week on the development games; prints flag results by gap size
  blend.py test  <tag>   fit on development games only, score once on held-out 2026 games and the 2025 season
  blend.py ship  <tag> <blend.json> <backtest.json>   fit on every 2026 game and write what the live runner uses
"""
import sys, json, numpy as np, pandas as pd
from concurrent.futures import ProcessPoolExecutor
from sklearn.metrics import log_loss
from evalkit import DATA, load, lg, line, boot
KINDS = ["TD", "RUYD", "REYD", "REC", "RRYD", "PAYD", "PATD", "PATT", "PCMP", "CAR"]
SEGS = [*KINDS, "QBRUN"]
RULE = dict(minAsk=.02, maxAsk=.95, maxSpread=.10, steady=.03)
# Fixed on the development games before the held-out games were scored
LIST_GAP, PUSH_GAP, HALF_GAP, KEEP = .08, .15, .08, .5
MIN_GAP = .12
DEV = DATA / "dev_games.json"
COLS = ["ticker", "kind", "game_id", "player", "line", "need", "ts", "t", "cur", "pos", "ya", "na", "ya1", "na1", "mid", "spread", "p", "p_raw", "y", "hurt"]

def design(x): return np.column_stack([np.ones(len(x)), lg(x.mid.to_numpy()), (lg(x.p.to_numpy()) + lg(x.p_raw.to_numpy())) / 2])
def fit(x, ridge=1e-3):
    """Weighted logistic fit, shrunk toward "the price is right". Weight = 1 / lines shown for the player at that minute;
    never a market's lifetime, because markets that clear their line end early."""
    x = x[x.ts // 60 % 5 == 0]; X, y = design(x), x.y.to_numpy(float); w = (1 / x.groupby(["game_id", "player", "ts"]).ticker.transform("size")).to_numpy(); w = w / w.sum(); x0 = np.array([0, 1., 0]); b = x0.copy()
    for _ in range(30):
        p = 1 / (1 + np.exp(-X @ b)); g = X.T @ (w * (p - y)) + ridge * (b - x0); s = np.linalg.solve((X * (w * p * (1 - p))[:, None]).T @ X + ridge * np.eye(3), g); b -= s
        if np.abs(s).max() < 1e-8: break
    return b
apply = lambda x, b: 1 / (1 + np.exp(-design(x) @ b))
def rows(seg, year, tag):
    kinds = ["RUYD", "CAR"] if seg == "QBRUN" else [seg]; out = []
    for k in kinds:
        if not (DATA / f"bt_{year}_{tag}_{k}.parquet").exists(): continue
        x = load(year, tag, [k]); qb = x.pos == 0
        if k in ("RUYD", "CAR"): x = x[qb] if seg == "QBRUN" else x[~qb]
        if year == 2025:   # one-sided trade prints: the other side of the book is taken as one cent away
            x["mid"] = np.where(x.ya.notna(), x.ya - .005, 1 - x.na + .005); x["spread"] = .01
        out.append(x[x.spread.between(-.001, RULE["maxSpread"]) & x.mid.between(.015, .985) & (x.t > 0) & (x.hurt == 0)][COLS])
    return pd.concat(out, ignore_index=True) if out else pd.DataFrame(columns=COLS)
def held(x, year=2026):
    """Buyable sides whose gap held for a minute at a steady price: exactly what the live runner requires."""
    out = []
    for sd in ("yes", "no"):
        z = x.assign(side=sd, ask=x.ya if sd == "yes" else x.na, ask1=x.ya1 if sd == "yes" else x.na1, q1=x.q if sd == "yes" else 1 - x.q, pm=x.p_raw if sd == "yes" else 1 - x.p_raw, hit=x.y if sd == "yes" else 1 - x.y); z = z[z.ask.notna()].sort_values(["ticker", "ts"])
        g = z.groupby("ticker"); d = z.ts - g.ts.shift(1); ok = d.between(60, 60) if year == 2026 else d.between(45, 240); z["gap"] = np.minimum(z.q1 - z.ask, (g.q1.shift(1) - g.ask.shift(1)).where(ok)); z["mv"] = (z.mid - g.mid.shift(1)).abs()
        out.append(z[(z.gap >= .05) & (z.mv <= RULE["steady"]) & z.ask.between(RULE["minAsk"], RULE["maxAsk"])])
    return pd.concat(out)
def first(f, lo, slip=.02):
    f = f[f.gap >= lo].sort_values("ts").drop_duplicates(["ticker", "side"]); return f[f.ask1.notna() & (f.ask1 > 0) & (f.ask1 <= f.ask + slip)]
def seg_job(a):
    seg, tag, mode = a; dev = set(json.load(open(DEV))); x = rows(seg, 2026, tag); D = x[x.game_id.isin(dev)]; r = {"seg": seg}
    if mode == "dev":
        x = D.assign(q=np.nan); wk = x.game_id.str[5:7]
        for w in wk.unique(): x.loc[wk == w, "q"] = apply(x[wk == w], fit(x[wk != w]))
        z = x[x.ts // 60 % 5 == 0]; r |= dict(price=log_loss(z.y, z.mid), model=log_loss(z.y, z.p_raw), blend=log_loss(z.y, z.q)); return r, held(x), None
    b = fit(D if mode == "test" else x); H = x[~x.game_id.isin(dev)].copy(); r["coef"] = b.round(4).tolist()
    if len(H): H["q"] = apply(H, b); z = H[H.ts // 60 % 5 == 0]; r |= dict(price=log_loss(z.y, z.mid), model=log_loss(z.y, z.p_raw), blend=log_loss(z.y, z.q))
    y25 = rows(seg, 2025, tag); 
    if len(y25): y25["q"] = apply(y25, b); r |= dict(n25=len(y25), price25=log_loss(y25.y, y25.mid, labels=[0, 1]), model25=log_loss(y25.y, y25.p_raw, labels=[0, 1]), blend25=log_loss(y25.y, y25.q, labels=[0, 1]))
    return r, (held(H) if len(H) else None), (held(y25, 2025) if len(y25) else None)
def alerts(f): return first(f[(f.gap >= PUSH_GAP) | (f.t.between(1795, 1825) & (f.gap >= HALF_GAP))], 0)
def table(f, gaps=(.05, .08, .10, .12, .15)): return pd.DataFrame([dict(gap=g, **line(first(f, g), "q1")) for g in gaps if len(first(f, g)) > 10])
keep_of = lambda f: float((f.hit - f.ask1).dot(f.q1 - f.ask1) / (f.q1 - f.ask1).pow(2).sum())
def run(tag, mode):
    with ProcessPoolExecutor(3) as ex: R = list(ex.map(seg_job, [(s, tag, mode) for s in SEGS]))
    cat = lambda i: pd.concat([r[i] for r in R if r[i] is not None], ignore_index=True) if any(r[i] is not None for r in R) else None
    print(pd.DataFrame([r[0] for r in R]).round(4).to_string()); return R, cat(1), cat(2)
if __name__ == "__main__":
    mode, tag = sys.argv[1:3]; R, a, b = run(tag, mode); pd.set_option("display.width", 220)
    if mode == "dev":
        a.to_parquet(DATA / "flags_dev.parquet"); print(table(a).to_string()); f = first(a, MIN_GAP); print("keep", {g: round(keep_of(first(a, g)), 3) for g in (.08, .10, .12, .15)}); print("per game", round(len(f) / f.game_id.nunique(), 1), "distinct player-stat per game", round(len(f.drop_duplicates(["game_id", "player", "kind"])) / f.game_id.nunique(), 1))
        print(pd.DataFrame([dict(by=n, **line(f[m], "q1")) for n, m in {"halftime": f.t.between(1795, 1825), "1st half": f.t > 1825, "2nd half": f.t < 1795, "yes": f.side == "yes", "no": f.side == "no", "QB rushing": f.pos.eq(0) & f.kind.isin(["RUYD", "CAR"]), "ask<25c": f.ask1 < .25}.items() if m.sum() > 10]).to_string())
    if mode == "ship":
        dev, new, old = (pd.read_parquet(DATA / f"flags_{x}.parquet") for x in ("dev", "test26", "test25")); out = []   # written by the dev and test stages
        for name, f in (("Games used to build the rule", alerts(dev)), ("48 games it had never seen", alerts(new)), ("2025 season (few trades to test on)", alerts(old))):
            out.append(dict(name=name, n=len(f), games=int(f.game_id.nunique()), ask=round(float(f.ask1.mean()), 4), chance=round(float((f.ask1 + KEEP * (f.q1 - f.ask1)).mean()), 4), hit=round(float(f.hit.mean()), 4), interval=[float(v) for v in boot(f, "ask1")]))
        json.dump({"rows": out}, open(sys.argv[4], "w"), indent=1)
        coef = {r[0]["seg"]: r[0]["coef"] for r in R}; json.dump({"coef": coef, "keep": KEEP, "listGap": LIST_GAP, "pushGap": PUSH_GAP, "halfGap": HALF_GAP}, open(sys.argv[3], "w"), indent=1); print("wrote", sys.argv[3])
    if mode == "test":
        if a is not None: a.to_parquet(DATA / "flags_test26.parquet"); print("HELD-OUT 2026", a.game_id.nunique(), "games"); print(table(a).to_string()); print("ALERT RULE", line(alerts(a), "q1"))
        if b is not None: b.to_parquet(DATA / "flags_test25.parquet"); print("2025 SEASON"); print(table(b).to_string()); print("ALERT RULE", line(alerts(b), "q1"))

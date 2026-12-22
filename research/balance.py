"""How much should this game count against the season? Fits, per stream and quarter, the season's worth in plays (K):
    share = (K * season share + this game's count) / (K + this game's plays)
on 2013-2022, then checks it on 2023-24 and 2025-26. Also tests recency and whether success matters. Writes balance.json"""
import json, numpy as np, pandas as pd
from concurrent.futures import ProcessPoolExecutor
from scipy.optimize import minimize
from states import DATA
S = ["GL", "SY", "CAR", "TGT", "QBR"]; ll = lambda y, p: -(np.where(y, np.log(np.clip(p, 1e-4, 1)), np.log(np.clip(1 - p, 1e-4, 1)))).mean()
def load(s, ys): x = pd.concat([pd.read_parquet(DATA / f"us_{y}.parquet", filters=[("s", "==", s)]) for y in ys]); x = x[(x.id >= 1) & (x.qtr <= 4)].copy(); x['i'], x['k'], x['good'] = x.id, x.kd, x.gd; return x      # only what earlier drives showed: a back staying in for one series is not a switch
def share(x, K): return (K * x.ps + x.k) / (K + x.i)
def succ(x, v): K, a, b = np.exp(v); e = a * x.good + b * (x.k - x.good); return np.clip((K * x.ps + e) / (K + x.i - x.k + e), 1e-4, .999)      # a, b: weight of a chance that worked / failed
def job(s):
    f = load(s, range(2013, 2023)); v = load(s, [2023, 2024]); c = load(s, [2025, 2026]); G = np.exp(np.linspace(np.log(.5), np.log(400), 40)); o = {"s": s}
    best = lambda x: float(G[np.argmin([ll(x.y.to_numpy(bool), share(x, K).to_numpy()) for K in G])]); K = best(f); o["K"] = round(K, 1); o["K_by_quarter"] = {int(q): round(best(f[f.qtr == q]), 1) for q in (1, 2, 3, 4)}; o["K_check"] = {"2023-24": round(best(v), 1), "2025-26": round(best(c), 1)}
    r = minimize(lambda p: ll(f.y.to_numpy(bool), succ(f, p).to_numpy()), np.log([K, 1, 1]), method="Nelder-Mead", options=dict(maxiter=120)); o["success"] = dict(zip(("K", "worked", "failed"), np.exp(r.x).round(2).tolist()))
    t = {}
    for n, x in (("2023-24", v), ("2025-26", c)):
        y = x.y.to_numpy(bool); t[n] = {"season only": ll(y, x.ps.to_numpy()), "game only": ll(y, ((x.k + .3 * x.ps * 3) / (x.i + .9)).to_numpy()), "balance": ll(y, share(x, K).to_numpy()), "+success": ll(y, succ(x, r.x).to_numpy())}
    o["loss"] = t; o["typical_n"] = {q: float(f[f.qtr == q].i.median()) for q in (2, 3, 4)}; o["game_weight_at_n"] = {n: round(n / (K + n), 2) for n in (2, 3, 5, 10, 20)}; return o
if __name__ == "__main__":
    with ProcessPoolExecutor(4) as ex: R = list(ex.map(job, S))
    json.dump(R, open(DATA / "balance.json", "w"), indent=1)
    for o in R:
        print(f"\n{o['s']}: season worth {o['K']} plays | by quarter {o['K_by_quarter']} | refit on newer years {o['K_check']} | game weight after n plays {o['game_weight_at_n']}"); print("  success:", o["success"], "| typical plays by Q2,Q3,Q4:", list(o["typical_n"].values()))
        for n, t in o["loss"].items(): print("  ", n, {k: round(v, 4) for k, v in t.items()})

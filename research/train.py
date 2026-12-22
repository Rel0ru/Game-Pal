"""Trains the in-game models: P(final stat >= line | what the box score shows now), one gradient-boosted model per stat.

Each training row is a real player in a real game at a random moment, asked "did he go on to clear this line?". `need`
(line minus current) is constrained so a higher line can never be more likely. Usage: train.py <last_train_season> <tag>
"""
import sys, json, time, numpy as np, pandas as pd, lightgbm as lgb
from concurrent.futures import ProcessPoolExecutor
from states import DATA
Y10 = [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 150, 175, 200, 225, 250]
CTX = ["t", "margin", "ball", "yl", "down", "togo", "tot", "spread", "ou", "pts", "tplays", "since", "hurt", "pos"]
SPECS = {   # stat: (current value columns, line grid, stat-specific features, rows it applies to)
  "TD":   (["td"], [1, 2, 3, 4], ["td", "rutd", "retd", "car", "tgt", "ruyd", "reyd", "patt", "tcar", "ttgt", "p_car", "p_tgt", "p_rutd", "p_retd", "p_td", "p_gl", "p_patt"], lambda d: d.car + d.tgt >= 0),
  "RUYD": (["ruyd"], Y10, ["ruyd", "car", "tcar", "rutd", "patt", "p_car", "p_ruyd", "p_gl", "p_patt"], lambda d: (d.car >= 1) | (d.p_car >= 1)),
  "REYD": (["reyd"], Y10, ["reyd", "rec", "tgt", "ttgt", "car", "tcar", "p_tgt", "p_rec", "p_reyd", "p_car"], lambda d: (d.tgt >= 1) | (d.p_tgt >= 1)),
  "REC":  (["rec"], list(range(1, 15)), ["rec", "reyd", "tgt", "ttgt", "car", "tcar", "p_tgt", "p_rec", "p_reyd", "p_car"], lambda d: (d.tgt >= 1) | (d.p_tgt >= 1)),
  "RRYD": (["ruyd", "reyd"], Y10, ["ruyd", "reyd", "car", "tgt", "tcar", "ttgt", "rec", "p_car", "p_tgt", "p_ruyd", "p_reyd"], lambda d: d.pos != 0),
  "PAYD": (["payd"], list(range(75, 476, 25)), ["payd", "patt", "pcmp", "patd", "tcar", "car", "p_patt", "p_pcmp", "p_payd", "p_patd"], lambda d: (d.patt >= 1) & (d.pos == 0)),
  "PATD": (["patd"], [1, 2, 3, 4, 5], ["patd", "patt", "pcmp", "payd", "rutd", "tcar", "p_patt", "p_payd", "p_patd", "p_rutd"], lambda d: (d.patt >= 1) & (d.pos == 0)),
  "PATT": (["patt"], list(range(10, 61, 2)), ["patt", "pcmp", "payd", "tcar", "p_patt", "p_pcmp"], lambda d: (d.patt >= 1) & (d.pos == 0)),
  "PCMP": (["pcmp"], list(range(6, 45, 2)), ["pcmp", "patt", "payd", "tcar", "p_patt", "p_pcmp"], lambda d: (d.patt >= 1) & (d.pos == 0)),
  "CAR":  (["car"], list(range(1, 32)), ["car", "ruyd", "tcar", "patt", "p_car", "p_ruyd", "p_patt"], lambda d: (d.car >= 1) | (d.p_car >= 2)),
}
GCTX = ["t", "margin", "ball", "yl", "down", "togo", "tot", "spread", "ou"]
GSPECS = {"MARGIN": ["need"], "TOTAL": ["need"], "TTOT": ["need", "pts"]}
PAR = dict(objective="binary", learning_rate=0.05, num_leaves=31, min_data_in_leaf=300, feature_fraction=0.8, bagging_fraction=0.7, bagging_freq=1,
           lambda_l2=10, max_bin=127, verbosity=-1, num_threads=1, seed=5)

def derive(d, stat):
    cur = sum(d[c] for c in SPECS[stat][0]).to_numpy(np.float32); fin = sum(d["f_" + c] for c in SPECS[stat][0]).to_numpy(np.float32); return cur, fin
def features(stat): return ["need", *CTX, *SPECS[stat][2]]
def rows(d, stat, k=2, seed=1):
    """Pairs each state with k random lines above the current value: 60% among the next eight, 40% anywhere on the ladder,
    so no live line is ever outside the range the model was trained on."""
    d = d[SPECS[stat][3](d)].reset_index(drop=True); cur, fin = derive(d, stat); G = np.array(SPECS[stat][1], np.float32); rng = np.random.default_rng(seed)
    lo = np.searchsorted(G, cur, side="right"); out = []
    for _ in range(k):
        near = rng.random(len(d)) < .6; ix = lo + (rng.random(len(d)) * np.where(near, np.minimum(8, len(G)), np.maximum(1, len(G) - lo))).astype(int); ok = ix < len(G); L = G[np.minimum(ix, len(G) - 1)]
        x = d.loc[ok, CTX + SPECS[stat][2]].copy(); x.insert(0, "need", (L - cur)[ok]); out.append((x, (fin >= L)[ok].astype(np.int8), d.season[ok].to_numpy(), L[ok]))
    return pd.concat([o[0] for o in out], ignore_index=True), np.concatenate([o[1] for o in out]), np.concatenate([o[2] for o in out]), np.concatenate([o[3] for o in out])
def grows(g, stat, k=4, seed=1):
    """Game states from both teams' points of view (MARGIN: own margin >= x; TOTAL: total >= x; TTOT: own points >= x)."""
    rng = np.random.default_rng(seed); a = g.copy(); b = g.copy()
    b["margin"] = -b.margin; b["ball"] = 1 - b.ball; b["spread"] = -b.spread; b["tmo"], b["otmo"] = g.otmo, g.tmo; b["f_margin"] = -g.f_margin; b["hs"], b["as"] = g["as"], g["hs"]; b["f_hs"], b["f_as"] = g.f_as, g.f_hs
    d = a if stat == "TOTAL" else pd.concat([a, b], ignore_index=True); d = d.rename(columns={"hs": "pts"}); out = []
    for _ in range(k):
        n = len(d); sd = 3 + 11 * np.sqrt(np.clip(d.t.to_numpy(), 0, 3600) / 3600)
        if stat == "MARGIN": L = np.round(d.margin + rng.normal(0, 1, n) * sd) + .5; ok = np.ones(n, bool); y = d.f_margin > L; need = L - d.margin
        elif stat == "TOTAL": L = np.floor(d.tot + 1 + rng.random(n) * (2 + 60 * d.t / 3600)) + .5; ok = np.ones(n, bool); y = d.f_tot > L; need = L - d.tot
        else: L = np.floor(d.pts + rng.random(n) * (2 + 38 * d.t / 3600)) + .5; ok = np.ones(n, bool); y = d.f_hs > L; need = L - d.pts
        x = d[GCTX + (["pts"] if stat == "TTOT" else [])].copy(); x.insert(0, "need", need.astype(np.float32)); out.append((x[ok], y[ok].to_numpy(np.int8), d.season.to_numpy()[ok], L.to_numpy()[ok]))
    return pd.concat([o[0] for o in out], ignore_index=True), np.concatenate([o[1] for o in out]), np.concatenate([o[2] for o in out]), np.concatenate([o[3] for o in out])

def fit(a):
    stat, last, tag = a; t0 = time.time(); kind = "gs" if stat in GSPECS else "ps"
    d = pd.concat([pd.read_parquet(DATA / f"{kind}_train_{y}.parquet").assign(season=y) for y in range(2013, last + 1)], ignore_index=True)
    X, y, s, _ = (grows if kind == "gs" else rows)(d, stat); mono = [-1 if c == "need" else 0 for c in X.columns]
    par = {**PAR, "monotone_constraints": mono}
    va = s >= last - 1
    m = lgb.train(par, lgb.Dataset(X[~va], y[~va]), 700, valid_sets=[lgb.Dataset(X[va], y[va])], callbacks=[lgb.early_stopping(40, verbose=False)])
    n = max(60, m.best_iteration); m = lgb.train(par, lgb.Dataset(X, y), n)
    m.save_model(str(DATA / f"m_{tag}_{stat}.txt")); return stat, len(X), n, round(time.time() - t0)

if __name__ == "__main__":
    last, tag = int(sys.argv[1]), sys.argv[2]; stats = sys.argv[3].split(",") if len(sys.argv) > 3 else [*SPECS, *GSPECS]
    with ProcessPoolExecutor(4) as ex:
        for r in ex.map(fit, [(s, last, tag) for s in stats]): print(*r, flush=True)

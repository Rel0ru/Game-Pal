"""Scores every in-game price against the model. Output: one row per (market, minute) with model probability, the ask
on each side, the ask one minute later (what a person buying by hand would actually get) and the settled result.
Usage: backtest.py <season> <model tag>"""
import sys, time, numpy as np, pandas as pd, lightgbm as lgb
from concurrent.futures import ProcessPoolExecutor
from states import DATA
from train import SPECS, GSPECS, GCTX, features, derive
FEED = 25      # seconds from the snap of a play until the live runner has its result (play ~6 s, feed ~4 s, poll ~12 s)

def candles():
    """2026 minute quotes: bulk download for recent weeks plus one file per archived game."""
    return pd.concat([pd.read_parquet(DATA / "candles26.parquet"), *[pd.read_parquet(f) for f in sorted((DATA / "ch").glob("*.parquet"))]], ignore_index=True)

def quotes(year):
    """ticker, minute (end), yes_ask, no_ask, and both one minute later."""
    if year == 2026:
        q = candles(); q = q.assign(ya=q.ask, na=1 - q.bid)[["ticker", "ts", "ya", "na", "vol"]]
    else:
        t = pd.read_parquet(DATA / "nfl_tr25.parquet", columns=["ticker", "created_time", "yes_price", "count", "taker_side"]); t = t[t.ticker.isin(set(pd.read_parquet(DATA / "mk_2025.parquet", columns=["ticker"]).ticker))]
        # exact trade seconds, never the end of the minute: a price must not be joined to a play that happened after it
        t["ts"] = t.created_time.astype("datetime64[s, UTC]").astype("int64"); t["min"] = t.ts // 60; t["yes"] = t.taker_side == "yes"; t = t.sort_values("ts")
        q = t.groupby(["ticker", "min", "yes"], sort=False).agg(ts=("ts", "last"), px=("yes_price", "last"), vol=("count", "sum")).reset_index().sort_values("ts"); out = []
        for side, col in ((True, "ya"), (False, "na")):
            z = q[q.yes == side].copy(); z[col] = z.px / 100 if side else 1 - z.px / 100; nx = t.loc[t.yes == side, ["ticker", "ts", "yes_price"]].rename(columns={"yes_price": "n"}); nx["ts2"] = nx.ts
            z["at"] = z.ts + 45; z = pd.merge_asof(z.sort_values("at"), nx.drop(columns="ts"), left_on="at", right_on="ts2", by="ticker", direction="forward", tolerance=120)
            z[col + "1"] = z.n / 100 if side else 1 - z.n / 100; out.append(z[["ticker", "ts", col, col + "1", "vol"]])
        return pd.concat(out, ignore_index=True)
    q = q.sort_values(["ticker", "ts"]).reset_index(drop=True); same = q.ticker.eq(q.ticker.shift(-1)) & ((q.ts.shift(-1) - q.ts) <= (120 if year == 2026 else 180))
    q["ya1"], q["na1"] = q.ya.shift(-1).where(same), q.na.shift(-1).where(same); return q

SCALE = {"TD": ["p_car", "p_tgt", "p_rutd", "p_retd", "p_td", "p_gl"], "RUYD": ["p_car", "p_ruyd", "p_gl"], "REYD": ["p_tgt", "p_rec", "p_reyd"], "REC": ["p_tgt", "p_rec", "p_reyd"],
         "RRYD": ["p_car", "p_tgt", "p_ruyd", "p_reyd"], "PAYD": ["p_patt", "p_pcmp", "p_payd", "p_patd"], "PATD": ["p_patt", "p_payd", "p_patd"], "PATT": ["p_patt", "p_pcmp"], "PCMP": ["p_patt", "p_pcmp"], "CAR": ["p_car", "p_ruyd"]}
RGRID = np.round(np.exp(np.linspace(np.log(.3), np.log(3.2), 17)), 4)
logit = lambda p: np.log(np.clip(p, .005, .995) / (1 - np.clip(p, .005, .995)))

def pregame(year):
    """Last YES mid before kickoff for every market."""
    f = DATA / f"pre_{year}.parquet"
    if f.exists(): return pd.read_parquet(f)
    m = pd.read_parquet(DATA / f"mk_{year}.parquet", columns=["ticker", "game_id"]); k = pd.read_parquet(DATA / f"gs_full_{year}.parquet", columns=["game_id", "ts"]); k = k[k.ts > 0].groupby("game_id").ts.min().rename("t0").reset_index(); m = m.merge(k, on="game_id")
    if year == 2026:
        q = candles()[["ticker", "ts", "ask", "bid"]].merge(m, on="ticker"); q = q[(q.ts <= q.t0 + 60) & (q.ask - q.bid <= .12) & (q.bid > 0) & (q.ask < 1)]; q["mid0"] = (q.ask + q.bid) / 2
    else:
        q = pd.read_parquet(DATA / "nfl_tr25.parquet", columns=["ticker", "created_time", "yes_price", "taker_side"]); q["ts"] = q.created_time.astype("datetime64[s, UTC]").astype("int64"); q = q.merge(m, on="ticker"); q = q[(q.ts <= q.t0) & (q.ts > q.t0 - 4 * 3600)]; q["mid0"] = q.yes_price / 100 + np.where(q.taker_side == "yes", -.005, .005)
    q = q.sort_values("ts").groupby("ticker").mid0.last().reset_index(); q.to_parquet(f); return q

def anchor(b, kind, x, s, pre):
    """Per player: the factor on his volume priors that best reproduces the pregame ladder at kickoff. NaN without one."""
    feats = features(kind); k = s.sort_values("play").drop_duplicates(["game_id", "player"])   # s holds only kickoff rows
    l = x[["ticker", "game_id", "player", "line"]].drop_duplicates("ticker").merge(pre, on="ticker").merge(k, on=["game_id", "player"])
    if not len(l): return pd.DataFrame(columns=["game_id", "player", "r"])
    l["need"] = l.line.astype(np.float32); tgt = logit(l.mid0.to_numpy()); w = (l.mid0 * (1 - l.mid0)).to_numpy(); X = l[feats].copy(); E = []
    for r in RGRID:
        Z = X.copy(); Z[SCALE[kind]] = Z[SCALE[kind]] * r; E.append(w * (logit(b.predict(Z.to_numpy(np.float32), num_threads=1)) - tgt) ** 2)
    e = pd.DataFrame(np.array(E).T, columns=range(len(RGRID))); e["g"] = (l.game_id + "|" + l.player).to_numpy(); e = e.groupby("g").sum(); e = e + .02 * np.log(RGRID) ** 2; best = RGRID[e.to_numpy().argmin(1)]
    return pd.DataFrame({"game_id": e.index.str.split("|").str[0], "player": e.index.str.split("|").str[1], "r": best})

def one(a):
    kind, year, tag = a; m = pd.read_parquet(DATA / f"mk_{year}.parquet"); m = m[(m.kind == kind) & m.line.notna()].drop(columns=["sub", "week"]); game = kind in GSPECS
    if not game: m = m[m.player.notna()]
    q = pd.read_parquet(DATA / f"q_{year}.parquet"); q = q[q.ticker.isin(set(m.ticker))].merge(m, on="ticker")
    s = pd.read_parquet(DATA / f"{'gs' if game else 'ps'}_full_{year}.parquet"); kick = s if game else s[s.car + s.tgt + s.patt == 0]; s = s[s.ts_prev > 0].copy(); s["known"] = (s.ts_prev + FEED).astype("int64"); by = ["game_id"] if game else ["game_id", "player"]
    s = s.sort_values("known"); q = q.sort_values("ts"); s = s.rename(columns={"ts": "ts_next"}); x = pd.merge_asof(q, s, left_on="ts", right_on="known", by=by, tolerance=600, direction="backward"); x = x[x.play.notna()].copy()
    if game:
        if kind != "TOTAL":
            f = ~x.is_home.astype(bool); x.loc[f, "margin"] *= -1; x.loc[f, "ball"] = 1 - x.loc[f, "ball"]; x.loc[f, "spread"] *= -1; x.loc[f, ["tmo", "otmo"]] = x.loc[f, ["otmo", "tmo"]].to_numpy(); x["pts"] = np.where(f, x["as"], x.hs)
        line = np.where(x.series == "KXNFLGAME", 0.5, x.line); cur = x.margin if kind == "MARGIN" else x.tot if kind == "TOTAL" else x.pts; x["need"] = (line - cur).astype(np.float32); feats = ["need", *GCTX] + (["pts"] if kind == "TTOT" else [])
        if kind != "MARGIN": x = x[x.need > 0]
    else:
        cur, _ = derive(x, kind); x["cur"] = cur; x["need"] = (x.line - cur).astype(np.float32); x = x[(x.need > 0) & SPECS[kind][3](x)]; feats = features(kind)
    b = lgb.Booster(model_file=str(DATA / f"m_{tag}_{kind}.txt")); x["p"] = b.predict(x[feats].to_numpy(np.float32), num_threads=1); pre = pregame(year); x = x.merge(pre, on="ticker", how="left")
    if not game:
        x["p_raw"] = x.p; r = anchor(b, kind, x, kick, pre); x = x.merge(r, on=["game_id", "player"], how="left"); h = x.r.notna()
        if h.any(): Z = x.loc[h, feats].copy(); Z[SCALE[kind]] = Z[SCALE[kind]].mul(x.r[h], axis=0); x.loc[h, "p"] = b.predict(Z.to_numpy(np.float32), num_threads=1)
    x["y"] = (x.result == "yes").astype(np.int8); keep = ["ticker", "series", "kind", "game_id", "player", "line", "need", "ts", "t", "margin", "ball", "ya", "na", "ya1", "na1", "vol", "p", "y", "mid0"] + ([] if game else ["p_raw", "r", "cur", "since", "hurt", "pos", "tplays", "car", "tgt", "patt", "p_g"])
    x[keep].to_parquet(DATA / f"bt_{year}_{tag}_{kind}.parquet"); return kind, len(x), x.ticker.nunique()

if __name__ == "__main__":
    year, tag = int(sys.argv[1]), sys.argv[2]; t0 = time.time(); f = DATA / f"q_{year}.parquet"
    if not f.exists(): quotes(year).to_parquet(f)
    pregame(year); kinds = sys.argv[3].split(",") if len(sys.argv) > 3 else [*SPECS, *GSPECS]
    with ProcessPoolExecutor(3) as ex:
        for r in ex.map(one, [(k, year, tag) for k in kinds if k in set(pd.read_parquet(DATA / f"mk_{year}.parquet", columns=["kind"]).kind)]): print(*r, round(time.time() - t0), flush=True)

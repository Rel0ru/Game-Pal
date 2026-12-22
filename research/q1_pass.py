"""The trial alert's evidence: a team that comes out pass-heavy in the 1st quarter, and its quarterback's passing yards lines.

1. Low lines: how each price band did, and which single low line to name in the alert.
2. Comparison: every other quarterback whose team had also run at least 12 plays in the 1st quarter, at that same moment.
Plays are counted one way for both groups: runs, passes, sacks and scrambles; no kneels, spikes, penalties or two-point tries.
Bets are bought at the ask one minute after the moment. Discovery = the 176 development games; unseen = 48 later-held 2026
games and 2025. Uses the trigger the live runner can compute (xpass.py). Usage: q1_pass.py   (writes public/trial.json for the app)"""
import sys, json, numpy as np, pandas as pd
from concurrent.futures import ProcessPoolExecutor
sys.argv = [sys.argv[0], "x", "0.1"]      # switch_props reads its settings from argv
from states import DATA, positions
from usage import load, plays
from switch_props import quotes
SETS = {"2026dev": "discovery", "2026new": "unseen", "2025": "unseen"}; MIN = 12

def moments(y):
    """One row per quarterback whose team reached 12 plays in the 1st quarter: the trigger play, or play 12 if none came."""
    x = plays(load(y), positions()); x = x[(x.qtr == 1) & (x.game_seconds_remaining > 2700)].copy(); x["n"] = x.groupby(["game_id", "posteam"]).cumcount() + 1
    T = pd.read_parquet(DATA / f"tendlive_{y}.parquet"); T = T[(T.s == "PASS") & (T.t > 2700)].set_index(["game_id", "team"]).row; out = []
    for (g, t), z in x.groupby(["game_id", "posteam"]):
        if len(z) < MIN: continue
        k = (g, t) in T.index; r = z[z.row == T[(g, t)]] if k else z[z.n == MIN]
        if not len(r): continue
        r = r.iloc[0]; qb = z[(z.row <= r.row) & z.passer_player_id.notna()].passer_player_id
        if len(qb): out.append(dict(game_id=g, team=t, player=qb.iloc[-1], row=r.row, ts=r.ts, n=int(r.n), switch=k))
    return pd.DataFrame(out)
def bets(w):
    y = 2025 if w == "2025" else 2026; q = quotes(w); m = pd.read_parquet(DATA / f"mk_{y}.parquet"); m = m[(m.kind == "PAYD") & m.player.notna() & m.line.notna() & m.ticker.isin(set(q.ticker))]; e = moments(y); e = e[e.game_id.isin(set(m.game_id)) & (e.ts > 0)]
    s = pd.read_parquet(DATA / f"ps_full_{y}.parquet", columns=["game_id", "play", "player", "payd", "patt", "hurt"]).sort_values("play"); e["play"] = e.row + 1; e = pd.merge_asof(e.sort_values("play"), s, on="play", by=["game_id", "player"], direction="backward"); e = e[e.hurt.fillna(0) == 0]; e["known"] = (e.ts + 25).astype("int64")
    b = e.merge(m[["ticker", "line", "game_id", "player", "result"]], on=["game_id", "player"]); b = b[b.line > b.payd]; b = pd.merge_asof(b.sort_values("known"), q.rename(columns={"ts": "qts"}).sort_values("qts"), left_on="known", right_on="qts", by="ticker", direction="forward", tolerance=240)
    b["ask"], b["hit"] = b.ya1, (b.result == "yes").astype(int); sp = b.ya + b.na - 1; return b[b.ask.between(.10, .97) & sp.between(-.001, .10) & (b.ask <= b.ya + .03)].assign(set=w, which=SETS[w])
def score(b, by=None, n=2000):
    """Every quarterback-game counts once; its lines share the weight. 90% interval from resampling games."""
    r = []; rng = np.random.default_rng(4)
    for k, g in (b.groupby(by, observed=True) if by else [("all", b)]):
        c = g.assign(d=g.hit - g.ask).groupby(["game_id", "player"])[["ask", "hit", "d"]].mean(); i = rng.integers(0, len(c), (n, len(c))); bs = c.d.to_numpy()[i].mean(1)
        r.append(dict(group=" / ".join(map(str, k)) if isinstance(k, tuple) else str(k), qbs=len(c), price=round(c.ask.mean(), 3), hit=round(c.hit.mean(), 3), gap=round(c.d.mean(), 3), lo=round(np.quantile(bs, .05), 3), hi=round(np.quantile(bs, .95), 3)))
    return pd.DataFrame(r)
def pick(b, lo, hi, how):
    z = b[b.ask.between(lo, hi)]; z = z.assign(k=z.line if how == "lowest" else -z.line); return z.sort_values("k").drop_duplicates(["game_id", "player"])
if __name__ == "__main__":
    with ProcessPoolExecutor(3) as ex: b = pd.concat(ex.map(bets, SETS), ignore_index=True)
    b["band"] = pd.cut(b.ask, [0, .35, .5, .65, .8, .9, .98], labels=["10-35c", "36-50c", "51-65c", "66-80c", "81-90c", "91-97c"]); b["who"] = np.where(b.switch, "pass-heavy", "comparison"); b.to_parquet(DATA / "q1_pass.parquet"); S, C = b[b.switch], b[~b.switch]
    print("plays run at the moment:", b.drop_duplicates(["game_id", "player"]).groupby("who").n.agg(["count", "min", "median", "max"]).to_string()); core = b[b.ask <= .90]
    print("\nAll lines 10-90c"); print(score(core, ["who", "which"]).to_string(index=False)); print(score(core, ["who"]).to_string(index=False))
    print("\nPass-heavy by price band"); print(score(S, ["band"]).to_string(index=False)); print(score(S, ["band", "which"]).to_string(index=False)); print("\nComparison by price band"); print(score(C, ["band"]).to_string(index=False))
    print("\nOne low line per quarterback")
    for lo, hi in ((.60, .75), (.65, .80), (.70, .85), (.75, .90), (.80, .95), (.90, .97)):
        for how in ("lowest", "highest"): z = pick(S, lo, hi, how); d = score(z, ["which"]).set_index("group"); a = score(z).iloc[0]; c = score(pick(C, lo, hi, how)).iloc[0]; print(f"{int(lo*100)}-{int(hi*100)}c {how:8s} all {a.qbs:3d} price {a.price:.3f} hit {a.hit:.3f} gap {a.gap:+.3f} [{a.lo:+.3f},{a.hi:+.3f}] | " + " | ".join(f"{k} {v.qbs} {v.price:.2f}->{v.hit:.2f}" for k, v in d.iterrows()) + f" | comparison {c.price:.2f}->{c.hit:.2f} (n {c.qbs})")
    # the rule the alert uses: the highest line asking 80-95 cents, else the highest at 65-80
    a, c = (pd.concat([pick(z, .80, .95, "highest"), pick(z, .65, .80, "highest")]).drop_duplicates(["game_id", "player"]) for z in (S, C)); print("\nLine the alert names"); print(score(a, ["which"]).to_string(index=False)); print(score(a).to_string(index=False), "| of", S.drop_duplicates(["game_id", "player"]).shape[0], "quarterbacks"); print("comparison", score(c).to_string(index=False, header=False))
    pl = pd.read_parquet(DATA / "nfl" / "players.parquet").set_index("gsis_id").display_name; print(a.assign(name=a.player.map(pl)).sort_values("game_id")[["which", "game_id", "name", "payd", "line", "ask", "hit"]].to_string(index=False))
    names = {"10-35c": "10–35¢", "36-50c": "36–50¢", "51-65c": "51–65¢", "66-80c": "66–80¢", "81-90c": "81–90¢", "91-97c": "91–97¢"}; x, y = score(S, ["band"]), score(C, ["band"]).set_index("group")
    json.dump({"qbs": int(S.drop_duplicates(["game_id", "player"]).shape[0]), "bands": [dict(band=names[r.group], qbs=int(r.qbs), price=float(r.price), hit=float(r.hit), other=float(y.hit[r.group])) for r in x.iloc[::-1].itertuples()]}, open(__file__.replace("research/q1_pass.py", "public/trial.json"), "w"), indent=1)

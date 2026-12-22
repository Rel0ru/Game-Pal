"""Do the props a switch affects hit more often than their price? One bet per event, prop type and line, bought at the ask a
minute after the switch shows in the box score. Up = the player taking over (YES); down = the one losing the work (NO).
Usage: switch_props.py discover | confirm   (discover: the 176 development games; confirm: 48 held-out games and 2025)"""
import sys, json, numpy as np, pandas as pd
from concurrent.futures import ProcessPoolExecutor
from states import DATA
from switches import events
from fetch_quotes import COLS
AFF = {"GL": ["TD", "RUYD", "CAR"], "SY": ["CAR", "RUYD", "RRYD", "TD"], "CAR": ["CAR", "RUYD", "RRYD", "TD", "REC"], "TGT": ["REC", "REYD", "RRYD", "TD"], "QBR": ["RUYD", "CAR", "TD", "PAYD", "PATD", "PATT"]}
AFF |= {"PASS-wr": ["REC", "REYD"], "RUN-wr": ["REC", "REYD"], "PASS": ["PATT", "PCMP", "PAYD", "PATD"], "RUN": ["CAR", "RUYD"], "PASS-rb": ["CAR", "RUYD"], "RUN-qb": ["PATT", "PCMP", "PAYD", "PATD"], "QBR-pass": ["PAYD", "PATT", "PCMP", "PATD"]}
STAT = {"TD": ["td"], "RUYD": ["ruyd"], "REYD": ["reyd"], "REC": ["rec"], "RRYD": ["ruyd", "reyd"], "PAYD": ["payd"], "PATD": ["patd"], "PATT": ["patt"], "PCMP": ["pcmp"], "CAR": ["car"]}
FEED = 25
TAG = sys.argv[3] if len(sys.argv) > 3 else ""
def quotes(which):
    if which == "2026dev": q = pd.read_parquet(DATA / "q_2026.parquet"); return q
    if which == "2026new": return pd.read_parquet(DATA / "hold" / "q_2026.parquet")
    from backtest import DATA as _; q = pd.concat([pd.read_parquet(f) for f in sorted((DATA / "q25").glob("*.parquet"))]); q = q.assign(ya=q.ask, na=1 - q.bid)[["ticker", "ts", "ya", "na", "vol"]].sort_values(["ticker", "ts"]).reset_index(drop=True)
    same = q.ticker.eq(q.ticker.shift(-1)) & ((q.ts.shift(-1) - q.ts) <= 120); q["ya1"], q["na1"] = q.ya.shift(-1).where(same), q.na.shift(-1).where(same); return q
def with_displaced(e, y):
    """Adds a row for whoever was expected to get the work and is not."""
    u = pd.read_parquet(DATA / f"us_{y}.parquet", columns=["s", "game_id", "team", "row", "who", "pos", "ps", "k", "y"]); m = e[["s", "game_id", "team", "row", "who", "K", "N", "G", "pv", "working", "qtr", "t"]].rename(columns={"who": "taker"}); z = m.merge(u, on=["s", "game_id", "team", "row"]); z = z[z.who != z.taker]
    z["short"] = z.ps * z.N - z.k; z = z.sort_values("short", ascending=False).drop_duplicates(["s", "game_id", "team", "taker"]); z = z[z.short >= .5]; tp = e.set_index(["s", "game_id", "team", "who"]).pos
    z["tpos"] = [tp.get(k) for k in zip(z.s, z.game_id, z.team, z.taker)]; return pd.concat([e.assign(dir="up", tpos=e.pos), z.drop(columns=["y", "k", "short"]).assign(dir="down")], ignore_index=True)
def team_events(e, y):
    """Pass- or run-heavy teams, and the passing side of a quarterback-run switch, as extra rows."""
    t = pd.read_parquet(DATA / f"tend{TAG}_{y}.parquet"); mk = lambda d, s, who, pos, dr: d.assign(s=s, who=d[who], pos=pos, tpos=pos, dir=dr).dropna(subset=["who"]); p, r = t[t.s == "PASS"], t[t.s == "RUN"]; q = e[(e.s == "QBR") & (e.dir == "up")].assign(s="QBR-pass", dir="down")
    u = pd.read_parquet(DATA / f"us_{y}.parquet", columns=["game_id", "team", "row", "who", "pos", "ps", "k", "i", "s"]); u = u[u.s == "TGT"].sort_values("row"); w = []
    for sg, d in (("PASS-wr", p), ("RUN-wr", r)):      # his three likeliest targets then: season share and this game's, at the fitted balance (season worth 85 targets)
        z = pd.merge_asof(u, d[["game_id", "team", "row"]].assign(ev=d.row).sort_values("row"), on="row", by=["game_id", "team"], direction="forward").dropna(subset=["ev"]); z = z.sort_values("row").drop_duplicates(["game_id", "team", "who"], keep="last"); z["sh"] = (85 * z.ps + z.k) / (85 + z.i)
        z = z[z.pos != "QB"].sort_values("sh", ascending=False).groupby(["game_id", "team"]).head(3); w.append(d.merge(z[["game_id", "team", "who", "pos"]], on=["game_id", "team"]).assign(s=sg, tpos="WR", dir="up" if sg == "PASS-wr" else "down"))
    return pd.concat([e, q, *w, mk(p, "PASS", "qb", "QB", "up"), mk(p, "PASS-rb", "rb", "RB", "down"), mk(r, "RUN", "rb", "RB", "up"), mk(r, "RUN-qb", "qb", "QB", "down")], ignore_index=True)
def bets(which, alpha):
    y = 2025 if which == "2025" else 2026; e = events(y, alpha); q = quotes(which); m = pd.read_parquet(DATA / f"mk_{y}.parquet"); m = m[m.player.notna() & m.line.notna() & m.ticker.isin(set(q.ticker))]; e = e[e.game_id.isin(set(m.game_id))]; e = with_displaced(e, y); e = e[["s", "game_id", "team", "row", "who", "pos", "tpos", "dir", "ps", "K", "N", "G", "pv", "bal", "working", "qtr", "t"]]; e = team_events(e, y); e = e[e.game_id.isin(set(m.game_id))].drop(columns=["ts", "n", "over", "later", "fn", "qb", "rb", "season"], errors="ignore")     # drop columns the box score also uses
    ts = pd.read_parquet(DATA / f"us_ok_{y}.parquet", columns=["game_id", "team", "row", "ts"]); e = e.merge(ts, on=["game_id", "team", "row"]); e = e[e.ts > 0]; e["known"] = e.ts + FEED; e["play"] = e.row + 1
    s = pd.read_parquet(DATA / f"ps_full_{y}.parquet", columns=["game_id", "play", "player", "margin", "hurt", *dict.fromkeys(c for v in STAT.values() for c in v)]); b = e.merge(m[["ticker", "kind", "line", "game_id", "player", "result"]], left_on=["game_id", "who"], right_on=["game_id", "player"]); b = b[[k in AFF[x] for k, x in zip(b.kind, b.s)]]
    s = s.sort_values("play"); b = b.sort_values("play"); b = pd.merge_asof(b, s, on="play", by=["game_id", "player"], direction="backward"); b["cur"] = np.select([b.kind == k for k in STAT], [b[v].sum(axis=1) for v in STAT.values()]); b = b[(b.line > b.cur.fillna(0)) & (b.hurt.fillna(0) == 0)]
    b = pd.merge_asof(b.sort_values("known"), q.rename(columns={"ts": "qts"}).sort_values("qts"), left_on="known", right_on="qts", by="ticker", direction="forward", tolerance=240); yes = b.dir == "up"
    b["ask0"] = np.where(yes, b.ya, b.na); b["ask"] = np.where(yes, b.ya1, b.na1); b["hit"] = np.where(yes, b.result == "yes", b.result == "no").astype(int); sp = b.ya + b.na - 1
    return b[b.ask.between(.10, .90) & sp.between(-.001, .10) & (b.ask <= b.ask0 + .03)].assign(set=which)
def score(b, by, nmin=12, n=600, seed=2):
    """Each event-and-prop counts once (its lines share the weight); 90% intervals resample player-games."""
    b = b.assign(w=1 / b.groupby(["set", "s", "game_id", "who", "dir", "kind"]).ticker.transform("size"), d=b.hit - b.ask); r = []; rng = np.random.default_rng(seed)
    for k, g in b.groupby(by):
        g = g.assign(wd=g.w * g.d, wa=g.w * g.ask, wh=g.w * g.hit); c = g.groupby(["game_id", "who"])[["wd", "w", "wa", "wh"]].sum(); 
        if len(c) < nmin: continue
        i = rng.integers(0, len(c), (n, len(c))); v = c.to_numpy(); bs = v[:, 0][i].sum(1) / v[:, 1][i].sum(1); r.append((*(k if isinstance(k, tuple) else (k,)), len(c), g.game_id.nunique(), round(v[:, 2].sum() / v[:, 1].sum(), 3), round(v[:, 3].sum() / v[:, 1].sum(), 3), round(v[:, 0].sum() / v[:, 1].sum(), 3), *np.quantile(bs, [.05, .95]).round(3), round(float((bs <= 0).mean()), 3)))
    return pd.DataFrame(r, columns=[*([by] if isinstance(by, str) else by), "events", "games", "ask", "hit", "gap", "lo", "hi", "p"])
def holm(p):
    o = np.argsort(p); m = len(p); a = np.maximum.accumulate([min(1, p[i] * (m - r)) for r, i in enumerate(o)]); q = np.empty(m); q[o] = a; return q
def tested(b, plan, by=("set",)):
    r = []
    for name, t in plan["tests"].items():
        x = b[(b.s == t["s"]) & b.kind.isin(t["kinds"])].assign(test=name); r.append(x)
    return pd.concat(r)
if __name__ == "__main__":
    mode = sys.argv[1]; a = float(sys.argv[2]) if len(sys.argv) > 2 else .10
    if mode == "discover": sets = ["2026dev"]
    else: sets = sys.argv[4].split(",") if len(sys.argv) > 4 else ["2026new", "2025"]
    b = pd.concat([bets(w, a) for w in sets], ignore_index=True); b["pg"] = np.where(b.tpos == "QB", "QB", np.where(b.tpos == "RB", "RB", "WR/TE")); b.to_parquet(DATA / f"sb_{mode}_{a}{TAG}.parquet"); print(f"alpha {a} tag {TAG!r}: {len(b)} lines", b.groupby("set").game_id.nunique().to_dict())
    if mode == "confirm":
        plan = json.load(open(__file__.replace("switch_props.py", "switch_plan.json"))); x = tested(b, plan); t = score(x, ["test"], 5, n=4000).set_index("test"); t["holm"] = holm(t.p.to_numpy()); s = score(x, ["test", "set"], 5).pivot(index="test", columns="set", values=["events", "ask", "hit", "gap"]); pd.set_option("display.width", 250, "display.max_colwidth", 70)
        print(t.to_string()); print(s.to_string())
    print(score(b, ["s", "dir", "pg", "kind"], 10).sort_values("gap", ascending=False).to_string(index=False))

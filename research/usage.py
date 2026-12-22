"""Who gets the ball, by situation: the raw material for detecting a mid-game switch.

A *stream* is a sequence of plays in one situation for one offense: goal line, short yardage, backfield carries, targets,
quarterback runs. For every play in a stream and every player who could have been used, one row says what the season
predicted, what this game had shown before the play, and who got it. Output: us_{year}.parquet
"""
import sys, numpy as np, pandas as pd
from concurrent.futures import ProcessPoolExecutor
from states import DATA, positions
COLS = ["game_id", "season", "week", "game_date", "order_sequence", "play_id", "home_team", "away_team", "posteam", "qtr", "game_seconds_remaining", "yardline_100", "down", "ydstogo", "play_type", "yards_gained", "first_down",
        "touchdown", "td_player_id", "epa", "passer_player_id", "rusher_player_id", "receiver_player_id", "pass_attempt", "rush_attempt", "sack", "complete_pass", "qb_kneel", "qb_spike", "qb_scramble", "qb_dropback", "two_point_attempt",
        "xpass", "fixed_drive", "time_of_day", "score_differential", "total_home_score", "total_away_score", "desc"]
STREAMS = ["GL", "SY", "CAR", "TGT", "QBR"]
HALF, PRIOR_PLAYS = 4.0, {"GL": 6.0, "SY": 6.0, "CAR": 12.0, "TGT": 20.0, "QBR": 40.0}   # season memory: games to halve, plays of league average mixed in

def load(y):
    d = pd.read_parquet(DATA / "nfl" / f"pbp_{y}.parquet", columns=COLS).sort_values(["game_id", "order_sequence", "play_id"], kind="stable").reset_index(drop=True)
    d["ts"] = pd.to_datetime(d.time_of_day, utc=True, errors="coerce", format="ISO8601").astype("datetime64[s, UTC]").astype("int64").where(d.time_of_day.notna(), 0)
    d["row"] = d.groupby("game_id").cumcount()     # same play index as states.py
    return d

def plays(d, pos):
    """One row per real offensive play: who it went to and whether it worked in that situation."""
    x = d[d.play_type.isin(["run", "pass"]) & (d.two_point_attempt != 1) & (d.qb_kneel != 1) & (d.qb_spike != 1) & d.posteam.notna()].copy()
    run = x.rush_attempt.eq(1) & x.rusher_player_id.notna(); x["who"] = np.where(run, x.rusher_player_id, x.receiver_player_id); x["who"] = x.who.where(pd.notna(x.who), None)
    x["run"] = run; x["qbrun"] = run & x.rusher_player_id.map(pos).eq("QB"); td = x.touchdown.eq(1) & x.td_player_id.eq(x.who); conv = x.first_down.eq(1) | td
    x["gl"] = x.yardline_100 <= 5; x["sy"] = x.down.isin([3, 4]) & (x.ydstogo <= 2) & ~x.gl
    x["td"] = td; x["ok"] = np.where(x.gl, td, np.where(x.sy, conv, x.epa.fillna(0) > 0)); return x
def member(x, s): return {"GL": x.gl, "SY": x.sy, "CAR": x.run & ~x.qbrun, "TGT": x.receiver_player_id.notna() & ~x.run, "QBR": np.ones(len(x), bool)}[s]
def owner(x, s): return x.who.where(x.qbrun, None) if s == "QBR" else x.who

def counts(y):
    """Per game, team, player and stream: opportunities he got and the team had (season memory is built from these)."""
    x = plays(load(y), positions()); out = []
    for s in STREAMS:
        m = member(x, s); z = x[m].assign(who=owner(x[m], s)); n = z.groupby(["game_id", "posteam"]).size().rename("team"); k = z.dropna(subset=["who"]).groupby(["game_id", "posteam", "who"]).size().rename("own").reset_index()
        k = k.merge(n.reset_index(), on=["game_id", "posteam"]); k["s"] = s; out.append(k)
    o = pd.concat(out); a = x.dropna(subset=["who"]).groupby(["game_id", "posteam", "who"]).size().reset_index()[["game_id", "posteam", "who"]]     # everyone who touched or was thrown the ball
    q = x[x.passer_player_id.notna()][["game_id", "posteam", "passer_player_id"]].drop_duplicates().rename(columns={"passer_player_id": "who"}); a = pd.concat([a, q]).drop_duplicates()
    t = pd.concat([x[member(x, s)].groupby(["game_id", "posteam"]).size().rename("team").reset_index().assign(s=s) for s in STREAMS]); f = a.merge(t, on=["game_id", "posteam"]).merge(o.drop(columns="team"), on=["game_id", "posteam", "who", "s"], how="left").fillna({"own": 0})
    return f.merge(x[["game_id", "season", "game_date"]].drop_duplicates("game_id"), on="game_id")

def season_shares(c, pos):
    """Expected share before each game: decayed counts from his own earlier games, mixed with the position's usual share."""
    c = c.sort_values(["s", "who", "game_date"], kind="stable").reset_index(drop=True); c["pos"] = c.who.map(pos).fillna("OT"); c.loc[~c.pos.isin(["QB", "RB", "WR", "TE"]), "pos"] = np.where(c.pos == "FB", "RB", "OT")[~c.pos.isin(["QB", "RB", "WR", "TE"])]
    base = c[c.season <= 2022].groupby(["s", "pos"]).apply(lambda g: g.own.sum() / g.team.sum(), include_groups=False); b = pd.MultiIndex.from_arrays([c.s, c.pos]).map(base.to_dict()).to_numpy(float); b = np.nan_to_num(b, nan=.02)
    dec = .5 ** (1 / HALF); own, team, key = c.own.to_numpy(float), c.team.to_numpy(float), (c.s + c.who).to_numpy(); S = c.s.map(PRIOR_PLAYS).to_numpy(float); p, w = np.zeros(len(c)), np.zeros(len(c)); a = t = 0.0; prev = None
    for i in range(len(c)):
        if key[i] != prev: a = t = 0.0; prev = key[i]
        p[i] = (a + S[i] * b[i]) / (t + S[i]); w[i] = t; a = a * dec + own[i]; t = t * dec + team[i]
    return c.assign(ps=p, seen=w)

def table(y):
    pos = positions(); x = plays(load(y), pos); C = pd.read_parquet(DATA / "us_shares.parquet"); C = C[C.game_id.isin(x.game_id.unique())]; P = {k: g for k, g in C.groupby(["game_id", "posteam", "s"])}; out = []
    for s in STREAMS:
        m = member(x, s); z = x[m].assign(who=owner(x[m], s))
        for (gid, tm), g in z.groupby(["game_id", "posteam"], sort=False):
            c = P.get((gid, tm, s)); 
            if c is None: continue
            c = c[c.pos == "QB"] if s == "QBR" else c
            if not len(c): continue
            who = c.who.to_numpy(); Y = (g.who.to_numpy()[:, None] == who[None, :]); ok = g.ok.to_numpy(bool)[:, None]; n = len(g); before = lambda A: np.vstack([np.zeros((1, A.shape[1])), np.cumsum(A, 0)[:-1]])
            k = before(Y.astype(float)); good = before((Y & ok).astype(float)); mm = np.arange(n)[:, None]
            dr = g.fixed_drive.to_numpy(); st = np.searchsorted(dr, dr, side="left") if (np.diff(dr) >= 0).all() else np.array([np.flatnonzero(dr == v)[0] for v in dr])   # first play of this drive in the stream
            run = np.zeros_like(k); r = np.zeros(len(who))
            for i in range(n): run[i] = r; r = np.where(Y[i], r + 1, 0)
            rec = np.zeros_like(k); q = np.zeros(len(who)); rm = np.zeros(n); u = 0.0; d = .5 ** (1 / 3)      # in-game memory that halves every three plays of the stream
            for i in range(n): rec[i] = q; rm[i] = u; q = q * d + Y[i]; u = u * d + 1
            ps = np.clip(c.ps.to_numpy(float), .002, .95); tot = ps.sum(); ps = ps / tot * min(tot, .97) if s != "QBR" else ps
            rep = lambda v: np.repeat(np.asarray(v)[:, None], len(who), 1).ravel()
            out.append(pd.DataFrame({"s": s, "game_id": gid, "team": tm, "row": rep(g.row), "i": rep(np.arange(n)), "n": n, "qtr": rep(g.qtr), "t": rep(g.game_seconds_remaining), "who": np.tile(who, n), "pos": np.tile(c.pos.to_numpy(), n), "ps": np.tile(ps, n), "seen": np.tile(c.seen.to_numpy(float), n),
                                     "k": k.ravel(), "good": good.ravel(), "id": rep(st), "kd": k[st].ravel(), "gd": good[st].ravel(), "drive": rep(dr), "run": run.ravel(), "rec": rec.ravel(), "rm": rep(rm), "y": Y.ravel().astype(np.int8)}))
    o = pd.concat(out, ignore_index=True).assign(season=y); o.to_parquet(DATA / f"us_{y}.parquet"); return y, len(o)

if __name__ == "__main__":
    ys = range(2012, 2027)
    with ProcessPoolExecutor(4) as ex:
        c = pd.concat(ex.map(counts, ys), ignore_index=True); season_shares(c, positions()).to_parquet(DATA / "us_shares.parquet"); print("shares", len(c), flush=True)
        for r in ex.map(table, sorted(range(2013, 2027), reverse=True)): print(*r, flush=True)

"""Game states from nflverse play-by-play: what a live box score showed before every play, and how each game ended.

Used for training (sampled plays, all seasons) and for the price backtest (every play, with wall-clock times). The
feature names and definitions here are the contract with src/model/features.js: change both or neither.
"""
import os, re, sys, numpy as np, pandas as pd
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
DATA = Path(os.environ.get("DATA", "/home/user/data"))
COLS = ["game_id", "season", "season_type", "week", "game_date", "order_sequence", "play_id", "home_team", "away_team", "posteam", "qtr",
        "quarter_seconds_remaining", "game_seconds_remaining", "yardline_100", "down", "ydstogo", "play_type", "total_home_score",
        "total_away_score", "spread_line", "total_line", "home_timeouts_remaining", "away_timeouts_remaining", "passer_player_id", "pass_attempt",
        "complete_pass", "passing_yards", "sack", "receiver_player_id", "receiving_yards", "rusher_player_id", "rushing_yards", "rush_attempt",
        "lateral_receiver_player_id", "lateral_receiving_yards", "lateral_rusher_player_id", "lateral_rushing_yards", "td_player_id",
        "touchdown", "pass_touchdown", "rush_touchdown", "two_point_attempt", "qb_kneel", "time_of_day", "home_score", "away_score",
        "desc", "passer_player_name", "rusher_player_name", "receiver_player_name"]
INJ = re.compile(r"\b([A-Z]{2,3})-(?:\d+-)?([A-Z][A-Za-z.'\- ]*?\.[A-Za-z.'\- ]+?) (was injured|has returned)")
# per-player counters, in box-score terms
STATS = ["car", "ruyd", "rutd", "tgt", "rec", "reyd", "retd", "patt", "pcmp", "payd", "patd", "td"]
IX = {s: i for i, s in enumerate(STATS)}
PRIOR = ["p_g", "p_car", "p_ruyd", "p_rutd", "p_tgt", "p_rec", "p_reyd", "p_retd", "p_patt", "p_pcmp", "p_payd", "p_patd", "p_td", "p_gl"]
POS = {"QB": 0, "RB": 1, "FB": 1, "WR": 2, "TE": 3}

def load(year):
    d = pd.read_parquet(DATA / "nfl" / f"pbp_{year}.parquet", columns=COLS)
    d = d.sort_values(["game_id", "order_sequence", "play_id"], kind="stable").reset_index(drop=True)
    d["ts"] = pd.to_datetime(d.time_of_day, utc=True, errors="coerce", format="ISO8601").astype("datetime64[s, UTC]").astype("int64").where(d.time_of_day.notna(), 0)
    return d

def positions():
    p = pd.read_parquet(DATA / "nfl" / "players.parquet")
    return dict(zip(p.gsis_id, p.position))

def deltas(g):
    """Long list of (row, player, team, stat, value) for one game's plays."""
    out = []
    A = g.to_dict("list"); n = len(g); isn = lambda x: x is None or x != x
    for i in range(n):
        if A["two_point_attempt"][i] == 1: continue
        tm = A["posteam"][i]
        r = A["rusher_player_id"][i]
        if not isn(r) and A["rush_attempt"][i] == 1:
            out.append((i, r, tm, "car", 1)); y = A["rushing_yards"][i]
            if not isn(y): out.append((i, r, tm, "ruyd", y))
            l = A["lateral_rusher_player_id"][i]
            if not isn(l) and not isn(A["lateral_rushing_yards"][i]): out.append((i, l, tm, "ruyd", A["lateral_rushing_yards"][i]))
        q = A["passer_player_id"][i]
        if not isn(q) and A["pass_attempt"][i] == 1 and A["sack"][i] != 1:
            out.append((i, q, tm, "patt", 1))
            if A["complete_pass"][i] == 1:
                out.append((i, q, tm, "pcmp", 1))
                if not isn(A["passing_yards"][i]): out.append((i, q, tm, "payd", A["passing_yards"][i]))
                if A["pass_touchdown"][i] == 1: out.append((i, q, tm, "patd", 1))
        w = A["receiver_player_id"][i]
        if not isn(w) and A["pass_attempt"][i] == 1 and A["sack"][i] != 1:
            out.append((i, w, tm, "tgt", 1))
            if A["complete_pass"][i] == 1:
                out.append((i, w, tm, "rec", 1))
                if not isn(A["receiving_yards"][i]): out.append((i, w, tm, "reyd", A["receiving_yards"][i]))
                l = A["lateral_receiver_player_id"][i]
                if not isn(l) and not isn(A["lateral_receiving_yards"][i]): out.append((i, l, tm, "reyd", A["lateral_receiving_yards"][i]))
        t = A["td_player_id"][i]
        if A["touchdown"][i] == 1 and not isn(t):
            out.append((i, t, tm, "td", 1))
            if A["rush_touchdown"][i] == 1: out.append((i, t, tm, "rutd", 1))
            elif A["pass_touchdown"][i] == 1: out.append((i, t, tm, "retd", 1))
    return out

def hurt_flags(g, P, team, touches):
    """H[play, player]: reported injured in the play text and neither announced back nor seen touching the ball since."""
    H = np.zeros(touches.shape, np.int8); ids = {}
    for a, b in (("passer_player_name", "passer_player_id"), ("rusher_player_name", "rusher_player_id"), ("receiver_player_name", "receiver_player_id")):
        for n, p in zip(g[a], g[b]):
            if isinstance(n, str) and p in P: ids[n.replace(" ", "")] = P[p]
    for i, d in enumerate(g.desc):
        if isinstance(d, str) and ("injured" in d or "has returned" in d):
            for _, n, what in INJ.findall(d):
                j = ids.get(n.replace(" ", ""))
                if j is None: continue
                H[i + 1:, j] = 1 if what == "was injured" else 0
                if what == "was injured":
                    later = np.flatnonzero(touches[i + 1:, j] > touches[i + 1, j])
                    if len(later): H[i + 1 + later[0]:, j] = 0
    return H

def matrices(g):
    """players, team per player, and cumulative stats C[play, player, stat] *before* each play (one extra final row)."""
    dl = deltas(g); n = len(g)
    P = {}; team = []
    for _, p, tm, _, _ in dl:
        if p not in P: P[p] = len(P); team.append(tm)
    # a defender's return touchdown carries the offense's team here; only players with an offensive touch are modelled
    D = np.zeros((n + 1, len(P), len(STATS)), np.float32)
    for i, p, tm, s, v in dl: D[i + 1, P[p], IX[s]] += v
    return list(P), team, np.cumsum(D, 0)

def boxes(year):
    """Final box score per player-game (for priors)."""
    d = load(year); rows = []
    for gid, g in d.groupby("game_id", sort=False):
        P, team, C = matrices(g); gl = {}
        m = (g.yardline_100 <= 5) & (g.rush_attempt == 1) & (g.two_point_attempt != 1)
        for r in g.rusher_player_id[m].dropna(): gl[r] = gl.get(r, 0) + 1
        for j, p in enumerate(P): rows.append((gid, year, int(g.week.iloc[0]), g.game_date.iloc[0], p, team[j], *C[-1, j].tolist(), gl.get(p, 0)))
    return pd.DataFrame(rows, columns=["game_id", "season", "week", "date", "player", "team", *STATS, "gl"])

HALF = 5.0      # games: weight halves every five appearances
SHRINK = 2.0    # position-average games mixed into every prior
def add_priors(b, pos, base=None):
    """Pre-game expectation per player-game: exponentially weighted per-game averages of earlier appearances only."""
    b = b.sort_values(["player", "date"], kind="stable").reset_index(drop=True)
    b["pos"] = b.player.map(pos).map(POS).fillna(4).astype(int)
    S = ["car", "ruyd", "rutd", "tgt", "rec", "reyd", "retd", "patt", "pcmp", "payd", "patd", "td", "gl"]
    if base is None: base = b[b.season <= 2024].groupby("pos")[S].mean().reindex(range(5)).fillna(0) if (b.season <= 2024).any() else b.groupby("pos")[S].mean().reindex(range(5)).fillna(0)
    V = b[S].to_numpy(float); pid = b.player.to_numpy(); ps = b.pos.to_numpy(); B = base.to_numpy()
    out = np.zeros((len(b), len(S) + 1)); dec = 0.5 ** (1 / HALF); w = 0.0; acc = np.zeros(len(S)); prev = None
    nxt = {}
    for i in range(len(b)):
        if pid[i] != prev: w, acc, prev = 0.0, np.zeros(len(S)), pid[i]
        out[i, 0] = w; out[i, 1:] = (acc + SHRINK * B[ps[i]]) / (w + SHRINK)
        w = w * dec + 1; acc = acc * dec + V[i]
        nxt[pid[i]] = (w, *((acc + SHRINK * B[ps[i]]) / (w + SHRINK)), ps[i])
    P = pd.DataFrame(out, columns=PRIOR); return pd.concat([b[["game_id", "player", "pos"]], P], axis=1), nxt, base

def surrounding(b, pos):
    """Training-only expectation: the games on both sides of this one (never this one). Live, a player's expected volume
    comes from Kalshi's pregame ladder, which is far sharper than his past averages; training on averages alone would
    teach the model to distrust that number."""
    b = b.sort_values(["player", "date"], kind="stable").reset_index(drop=True); fwd, _, base = add_priors(b, pos); n = len(b); w0 = fwd.p_g.to_numpy()
    back = b.iloc[::-1].reset_index(drop=True); dec = 0.5 ** (1 / HALF); S = ["car", "ruyd", "rutd", "tgt", "rec", "reyd", "retd", "patt", "pcmp", "payd", "patd", "td", "gl"]
    V = back[S].to_numpy(float); pid = back.player.to_numpy(); acc = np.zeros(len(S)); w = 0.0; prev = None; A = np.zeros((n, len(S))); W = np.zeros(n)
    for i in range(n):
        if pid[i] != prev: w, acc, prev = 0.0, np.zeros(len(S)), pid[i]
        A[i], W[i] = acc, w; w = w * dec + 1; acc = acc * dec + V[i]
    A, W = A[::-1], W[::-1]; f = fwd[PRIOR[1:]].to_numpy() * (w0 + SHRINK)[:, None]   # undo the division: forward sums plus the position prior
    out = fwd.copy(); out[PRIOR[1:]] = (f + A) / (w0 + W + SHRINK)[:, None]; return out

def all_priors(training=False):
    f = DATA / ("priors2.parquet" if training else "priors.parquet")
    if f.exists(): return pd.read_parquet(f)
    g = DATA / "boxes.parquet"
    if not g.exists():
        with ProcessPoolExecutor(4) as ex: pd.concat(ex.map(boxes, range(2012, 2027)), ignore_index=True).to_parquet(g)
    b = pd.read_parquet(g); pr = surrounding(b, positions()) if training else add_priors(b, positions())[0]; pr.to_parquet(f); return pr

GAME = ["t", "margin", "ball", "yl", "down", "togo", "tot", "spread", "ou", "tmo", "otmo"]
def snapshots(year, every=None, per_game=None, seed=0):
    """Rows (player-state) and (game-state). `per_game` samples that many plays per game; None keeps every play."""
    d = load(year); pr = all_priors(training=per_game is not None); pr = pr[pr.game_id.isin(d.game_id.unique())].set_index(["game_id", "player"])
    rng = np.random.default_rng(seed + year); prow, grow = [], []
    for gi, (gid, g) in enumerate(d.groupby("game_id", sort=False)):
        P, team, C = matrices(g); n = len(g)
        A = {c: g[c].to_numpy() for c in ["qtr", "game_seconds_remaining", "yardline_100", "down", "ydstogo", "total_home_score", "total_away_score", "home_timeouts_remaining", "away_timeouts_remaining", "ts", "posteam"]}
        home = g.home_team.iloc[0]; away = g.away_team.iloc[0]
        ok = np.flatnonzero((A["qtr"][:] <= 4) & (np.arange(n) > 0) & ~pd.isna(A["posteam"]))
        if per_game: ok = np.unique(np.concatenate([[ok[0]], rng.choice(ok, min(per_game, len(ok)), replace=False)])); kick = ok[0]
        else: kick = ok[0]
        fin = C[-1]; ishome = np.array([t == home for t in team]); T = np.array(team)
        touches = C[:, :, IX["car"]] + C[:, :, IX["tgt"]] + C[:, :, IX["patt"]]
        # plays (of the player's own team) since the last touch: the live runner tracks this the same way
        tp = {tm: np.concatenate([[0], np.cumsum(np.where((g.posteam == tm) & g.play_type.isin(["run", "pass", "qb_kneel", "qb_spike"]), 1, 0))]) for tm in (home, away)}
        last = np.zeros_like(touches, dtype=np.int32)
        ch = np.diff(touches, axis=0) > 0
        for j in range(len(P)):
            v = np.where(np.concatenate([[False], ch[:, j]]), tp[team[j]] if team[j] in tp else 0, 0); last[:, j] = np.maximum.accumulate(v)
        H = hurt_flags(g, {p: j for j, p in enumerate(P)}, team, touches)
        try: pp = pr.loc[gid].reindex(P)
        except KeyError: continue
        PV = pp[["pos", *PRIOR]].to_numpy(float)
        sp = float(g.spread_line.iloc[0]) if g.spread_line.iloc[0] == g.spread_line.iloc[0] else 0.0
        ou = float(g.total_line.iloc[0]) if g.total_line.iloc[0] == g.total_line.iloc[0] else 45.0
        fh, fa = float(g.home_score.iloc[0]), float(g.away_score.iloc[0])
        for i in ok:
            hs, as_ = float(A["total_home_score"][i - 1]), float(A["total_away_score"][i - 1])
            t = float(A["game_seconds_remaining"][i]); yl = float(A["yardline_100"][i]); dn = float(A["down"][i]); tg = float(A["ydstogo"][i])
            pos_home = A["posteam"][i] == home
            tsk = A["ts"][i - 1]; tsn = A["ts"][i]
            dn = 0.0 if dn != dn else dn; yl = 65.0 if yl != yl else yl
            ho, ao = float(A["home_timeouts_remaining"][i]), float(A["away_timeouts_remaining"][i])
            grow.append((gid, i, tsk, tsn, t, hs - as_, 1 if pos_home else 0, yl, dn, tg, hs + as_, sp, ou, ho, ao, fh - fa, fh + fa, hs, as_, fh, fa))
            # at kickoff every player who will touch the ball is a row (Kalshi voids markets on players who never appear)
            act = np.flatnonzero(touches[-1] >= 1) if i == kick else np.flatnonzero(touches[i] >= 1)
            for j in act:
                h = ishome[j]; tm = T[j]
                if tm not in tp: continue
                mates = T == tm; c = C[i, j]
                prow.append((gid, i, tsk, tsn, j, P[j], t, (hs - as_) if h else (as_ - hs), 1 if pos_home == h else 0, yl, dn, tg, hs + as_, sp if h else -sp, ou,
                             hs if h else as_, *c, C[i, mates, IX["car"]].sum(), C[i, mates, IX["tgt"]].sum(), C[i, mates, IX["patt"]].sum(), tp[tm][i], tp[tm][i] - last[i, j], int(H[i, j]), *PV[j], *fin[j]))
    pc = ["game_id", "play", "ts_prev", "ts", "j", "player", "t", "margin", "ball", "yl", "down", "togo", "tot", "spread", "ou", "pts", *STATS, "tcar", "ttgt", "tpatt", "tplays", "since", "hurt", "pos", *PRIOR, *["f_" + s for s in STATS]]
    gc = ["game_id", "play", "ts_prev", "ts", "t", "margin", "ball", "yl", "down", "togo", "tot", "spread", "ou", "tmo", "otmo", "f_margin", "f_tot", "hs", "as", "f_hs", "f_as"]
    P_ = pd.DataFrame(prow, columns=pc); G_ = pd.DataFrame(grow, columns=gc)
    for df in (P_, G_):
        for c in df.columns:
            if df[c].dtype == np.float64: df[c] = df[c].astype(np.float32)
    return P_, G_

def job(a):
    y, per = a; p, g = snapshots(y, per_game=per); tag = "full" if per is None else "train"
    p.to_parquet(DATA / f"ps_{tag}_{y}.parquet"); g.to_parquet(DATA / f"gs_{tag}_{y}.parquet"); return y, tag, len(p), len(g)

if __name__ == "__main__":
    all_priors(); all_priors(True); jobs = [(y, 14) for y in range(2013, 2027)] + [(2025, None), (2026, None)]
    if len(sys.argv) > 1: jobs = [(int(a.split(":")[0]), None if a.endswith("full") else 14) for a in sys.argv[1:]]
    with ProcessPoolExecutor(4) as ex:
        for r in ex.map(job, sorted(jobs, key=lambda j: j[1] is not None)): print(*r, flush=True)

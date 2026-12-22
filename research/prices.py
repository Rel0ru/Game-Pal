"""Joins real Kalshi prices to game states: one row per (market, minute) with the ask a buyer could have paid.

2025 season: executed trades from TrevorJS/kalshi-trades (a taker who bought YES at p paid the YES ask, p).
2026 season: Kalshi's own 1-minute bid/ask candles, in-game only.
"""
import re, unicodedata, numpy as np, pandas as pd
from states import DATA
KT = {"LA": "LAR", "JAX": "JAC"}
SER = {"KXNFLTD": "TD", "KXNFLANYTD": "TD", "KXNFL2TD": "TD", "KXNFLRSHYDS": "RUYD", "KXNFLRECYDS": "REYD", "KXNFLREC": "REC", "KXNFLRRYDS": "RRYD", "KXNFLPASSYDS": "PAYD",
       "KXNFLPASSTDS": "PATD", "KXNFLPASSATT": "PATT", "KXNFLPASSCOMP": "PCMP", "KXNFLRSHATT": "CAR", "KXNFLGAME": "MARGIN", "KXNFLSPREAD": "MARGIN", "KXNFLTOTAL": "TOTAL", "KXNFLTEAMTOTAL": "TTOT"}
norm = lambda s: re.sub(r"\s+(jr|sr|ii|iii|iv|v)$", "", re.sub(r"[^a-z ]", "", unicodedata.normalize("NFKD", str(s)).encode("ascii", "ignore").decode().lower().replace("-", " ")).strip()).replace(" ", "")

def games(year):
    p = pd.read_parquet(DATA / "nfl" / f"pbp_{year}.parquet", columns=["game_id", "home_team", "away_team", "game_date", "week"]).drop_duplicates("game_id")
    p["key"] = pd.to_datetime(p.game_date).dt.strftime("%y%b%d").str.upper() + p.away_team.replace(KT) + p.home_team.replace(KT); return p

def roster(year):
    r = pd.read_parquet(DATA / "nfl" / f"roster_{year}.parquet", columns=["team", "full_name", "football_name", "first_name", "last_name", "gsis_id", "week"]).dropna(subset=["gsis_id"])
    m = {}
    for t, f, fb, fn, ln, g in zip(r.team, r.full_name, r.football_name, r.first_name, r.last_name, r.gsis_id):
        for nm in (f, f"{fb} {ln}", f"{fn} {ln}"): m[(KT.get(t, t), norm(nm))] = g
    return m

def markets(year):
    """ticker, series kind, line, game_id, player (gsis), team side, settled result."""
    if year == 2025:
        m = pd.read_parquet(DATA / "nfl_mk25.parquet", columns=["ticker", "event_ticker", "title", "yes_sub_title", "result", "close_time"]).rename(columns={"event_ticker": "event", "yes_sub_title": "sub"})
    else: m = pd.read_parquet(DATA / "nfl_mk26_all.parquet")
    m["series"] = m.ticker.str.split("-").str[0]; m["kind"] = m.series.map(SER); m = m[m.kind.notna() & m.result.isin(["yes", "no"])].copy()
    g = games(year); m["key"] = m.event.str.split("-").str[1]; m = m.merge(g[["key", "game_id", "home_team", "away_team", "week"]], on="key"); R = roster(year); suf = m.ticker.str.split("-").str[2].fillna("")
    last = m.ticker.str.split("-").str[-1]; m["line"] = pd.to_numeric(last.where(last.str.fullmatch(r"\d+"), m["sub"].fillna("").str.extract(r": (\d+)\+")[0]), errors="coerce")
    m.loc[m.series == "KXNFLANYTD", "line"] = 1; m.loc[m.series == "KXNFL2TD", "line"] = 2
    prop = ~m.kind.isin(["MARGIN", "TOTAL", "TTOT"]); nm = m["sub"].fillna("").str.split(":").str[0]
    tm = [next((KT.get(t, t) for t in (h, a) if s.startswith(KT.get(t, t)) and not (KT.get(t, t) == "LA" and s.startswith(("LAR", "LAC")))), None) for s, h, a in zip(suf, m.home_team, m.away_team)]
    m["side"] = tm; m["player"] = [R.get((t, norm(n))) if p else None for t, n, p in zip(tm, nm, prop)]
    num = m["sub"].fillna("").str.extract(r"(?i)over ([\d.]+)")[0].astype(float)
    if "floor" in m: num = num.fillna(pd.to_numeric(m.floor, errors="coerce"))
    sp = m.series.isin(["KXNFLSPREAD", "KXNFLTOTAL", "KXNFLTEAMTOTAL"]); m.loc[sp, "line"] = num[sp]; m.loc[m.series == "KXNFLGAME", "line"] = 0.0
    m["is_home"] = [t == KT.get(h, h) for t, h in zip(tm, m.home_team)]
    return m[["ticker", "series", "kind", "line", "game_id", "week", "player", "side", "is_home", "result", "sub"]].reset_index(drop=True)

if __name__ == "__main__":
    for y in (2025, 2026):
        m = markets(y); prop = ~m.kind.isin(["MARGIN", "TOTAL", "TTOT"]); print(y, len(m), "prop rows matched to a player:", m[prop].player.notna().mean().round(4), "line missing:", m.line.isna().sum())
        b = pd.read_parquet(DATA / "boxes.parquet"); b = b[b.season == y]; x = m[prop & m.player.notna()].merge(b.drop(columns=["season", "week"]), on=["game_id", "player"])
        cur = np.select([x.kind == k for k in ("TD", "RUYD", "REYD", "REC", "RRYD", "PAYD", "PATD", "PATT", "PCMP", "CAR")], [x.td, x.ruyd, x.reyd, x.rec, x.ruyd + x.reyd, x.payd, x.patd, x.patt, x.pcmp, x.car])
        x["agree"] = (cur >= x.line) == (x.result == "yes"); print(x.groupby("kind").agree.agg(["mean", "size"]).round(4).T.to_string())
        print("unmatched:", m[prop & m.player.isna()]["sub"].str.split(":").str[0].value_counts().head(12).to_dict()); m.to_parquet(DATA / f"mk_{y}.parquet")

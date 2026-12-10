"""Point-in-time feature table for settled Kalshi binary markets (HF corpus, 2021-06 .. 2026-01).

Every feature at decision time t uses only trades with created_time <= t. Market-table price fields
(captured at fetch time) are never used. Output: /home/user/data/features.parquet, one row per
(market, horizon).
"""
import duckdb, sys, time
import os
DATA = os.environ.get("DATA", "/home/user/data")
con = duckdb.connect(f"{DATA}/k.duckdb")
con.execute("SET threads=4; SET memory_limit='" + os.environ.get('DUCKDB_MEM', '10GB') + "'; SET enable_progress_bar=false; SET preserve_insertion_order=false")
con.execute(f"SET temp_directory='{DATA}/tmp'")
t0 = time.time()
def step(name, sql):
    t = time.time(); con.execute(sql); print(f"{name}: {time.time()-t:.0f}s", flush=True)

step("series", f"CREATE OR REPLACE TABLE series AS SELECT * FROM read_json_auto('{DATA}/series.json')")
if not con.execute("SELECT count(*) FROM information_schema.tables WHERE table_name = 'mk'").fetchone()[0]:
  step("mk", f"""
CREATE OR REPLACE TABLE mk AS
SELECT ticker, any_value(event_ticker) AS event_ticker, split_part(any_value(event_ticker), '-', 1) AS series,
       any_value(title) AS title, any_value(yes_sub_title) AS sub, any_value(result) AS result,
       any_value(open_time) AS open_time, any_value(close_time) AS close_time
FROM read_parquet('{DATA}/kalshi_hf/markets-*.parquet')
WHERE status IN ('finalized', 'determined') AND result IN ('yes', 'no') AND ticker NOT LIKE 'KXMV%'
GROUP BY ticker""")
if not con.execute("SELECT count(*) FROM information_schema.tables WHERE table_name = 'tr'").fetchone()[0]:
  step("tr", f"""
CREATE OR REPLACE TABLE tr AS
SELECT t.ticker, t.created_time AS ts, t.yes_price AS p, t.count AS c, t.taker_side = 'yes' AS ty
FROM read_parquet('{DATA}/kalshi_hf/trades-*.parquet') t SEMI JOIN mk USING (ticker)""")
if not con.execute("SELECT count(*) FROM information_schema.tables WHERE table_name = 'cum'").fetchone()[0]:
  step("cum", """
CREATE OR REPLACE TABLE cum AS
SELECT ticker, ts, p, c, ty,
  sum(CASE WHEN ty THEN c ELSE -c END) OVER w AS cs,   -- cumulative signed taker flow (contracts)
  sum(c) OVER w AS cv, count(*) OVER w AS cn, sum(p * c) OVER w AS cpv
FROM tr WINDOW w AS (PARTITION BY ticker ORDER BY ts ROWS UNBOUNDED PRECEDING)""")
step("agg", """
CREATE OR REPLACE TABLE magg AS
SELECT ticker, count(*) AS n_trades, sum(c) AS volume, min(ts) AS first_ts, max(ts) AS last_ts FROM tr GROUP BY ticker""")
step("probes", """
CREATE OR REPLACE TABLE probes AS
WITH h(hname, secs) AS (VALUES ('7d', 604800), ('1d', 86400), ('6h', 21600), ('1h', 3600), ('10m', 600))
SELECT m.ticker, h.hname, h.secs, m.close_time - to_seconds(h.secs) AS t
FROM mk m JOIN magg a USING (ticker) CROSS JOIN h
WHERE m.close_time - to_seconds(h.secs) > a.first_ts""")
def asof(tag, offset_secs):
    return f"""(SELECT pr.ticker, pr.hname, c.cs AS cs_{tag}, c.cv AS cv_{tag}, c.cn AS cn_{tag}, c.cpv AS cpv_{tag}, c.ts AS ts_{tag}, c.p AS p_{tag}, c.ty AS ty_{tag}
      FROM probes pr ASOF LEFT JOIN cum c ON pr.ticker = c.ticker AND pr.t - to_seconds({offset_secs}) >= c.ts)"""
step("features", f"""
CREATE OR REPLACE TABLE feat AS
SELECT pr.ticker, pr.hname, pr.secs, pr.t, m.event_ticker, m.series, s.category, s.frequency, s.fee_multiplier,
       m.result = 'yes' AS y, m.close_time, m.open_time, a.n_trades, a.volume,
       x0.p_0 AS p_last, x0.ty_0 AS last_taker_yes, epoch(pr.t) - epoch(x0.ts_0) AS age_s,
       x0.cn_0 AS n_before, x0.cv_0 AS vol_before,
       x0.cs_0 - coalesce(x1.cs_1, 0) AS flow_1h, x0.cv_0 - coalesce(x1.cv_1, 0) AS vol_1h, x0.cn_0 - coalesce(x1.cn_1, 0) AS n_1h,
       x0.cs_0 - coalesce(x2.cs_2, 0) AS flow_24h, x0.cv_0 - coalesce(x2.cv_2, 0) AS vol_24h, x0.cn_0 - coalesce(x2.cn_2, 0) AS n_24h,
       (x0.cpv_0 - coalesce(x2.cpv_2, 0)) / nullif(x0.cv_0 - coalesce(x2.cv_2, 0), 0) AS vwap_24h,
       x1.p_1 AS p_1h_ago, x2.p_2 AS p_24h_ago
FROM probes pr
JOIN mk m USING (ticker) JOIN magg a USING (ticker)
LEFT JOIN series s ON s.series = m.series
LEFT JOIN {asof('0', 0)} x0 ON x0.ticker = pr.ticker AND x0.hname = pr.hname
LEFT JOIN {asof('1', 3600)} x1 ON x1.ticker = pr.ticker AND x1.hname = pr.hname
LEFT JOIN {asof('2', 86400)} x2 ON x2.ticker = pr.ticker AND x2.hname = pr.hname""")
step("export", f"COPY feat TO '{DATA}/features.parquet' (FORMAT parquet, COMPRESSION zstd)")
print(con.execute("SELECT hname, count(*), avg(y::int) FROM feat GROUP BY 1 ORDER BY 1").fetchall())
print(f"total {time.time()-t0:.0f}s")

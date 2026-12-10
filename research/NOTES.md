# Research notes (working)

- Kalshi history: HF dataset `TrevorJS/kalshi-trades` (CC-BY-4.0), 154.5M trades, 2021-06-30 to 2026-01-29,
  plus market results. Download: `research/fetch_hf.sh`. Market price fields in that dataset were captured at
  fetch time (lookahead): use only result, times and tickers; build every price feature from trades.
- Kalshi public REST is rate-limited per IP; from shared egress keep to ~2.5 req/s. Historical cutoff
  (2026-12-09): markets settled and trades before 2026-10-10 are under `/historical/*`.
- Polymarket US: 58,677 active markets on 2026-12-09, 86% sports. `/v1/markets` carries no prices; quotes come
  from `/v1/markets/{slug}/bbo`, `/book`, `/v1/price-history` or the authenticated markets WebSocket.
- Fees. Kalshi: per order ceil_cent(N*P + m*N*P*(1-P)), m usually 0.07 (series-specific). PM US: Θ*C*p*(1-p),
  app Tier 1 Θ=0.11 (hand trades), API Θ=0.0695 with 70% rebate until 2026-12-31 only.

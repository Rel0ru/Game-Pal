# CLAUDE.md

Prediction-market research app (Kalshi + Polymarket US) on Cloudflare Workers. README.md has the product, signals,
research protocol and architecture; this file has what a session needs to work on it.

## Checks (run before every push)

- `node scripts/check.mjs` (syntax of every JS file) and `node --test` (unit tests in `tests/`).
- Local run: `npx wrangler@4.172.1 dev --port 8787`. Needs `.dev.vars` (gitignored) with `KALSHI_API_KEY_ID`,
  `KALSHI_PRIVATE_KEY_B64` (or `KALSHI_PRIVATE_KEY` PEM), `POLYMARKET_US_KEY_ID`, `POLYMARKET_US_SECRET_KEY`,
  `ADMIN_TOKEN`. Seed local R2 with `python3 research/publish.py --local`. Local dev evicts Durable Objects within
  seconds, so feeds restore their catalogs from SQLite blobs (`src/lib/blob.js`); first full cycle takes ~1 minute.

## Deploy

- The repository uses SHA-256 object ids: `actions/checkout` fails on it, so workflows clone by branch name with git.
- Push/merge to `main` → `.github/workflows/deploy.yml` (check, test, `wrangler deploy --var BUILD --var BUILD_N`).
  Work on a branch, open a PR, squash-merge.
- Worker secrets, set once with `wrangler secret put` (deploys keep them): `KALSHI_API_KEY_ID`,
  `KALSHI_PRIVATE_KEY_B64`, `POLYMARKET_US_KEY_ID`, `POLYMARKET_US_SECRET_KEY`, `ADMIN_TOKEN`. The workflow does not
  upload secrets, so a missing or renamed Actions secret cannot break or overwrite them.
- The frozen live model is `models/calibration_v1.json` in R2; publish a model only with a version bump.
- Verify: `curl -s https://game-pal.reloru.workers.dev/api/status` → `build` = merged SHA, feeds' `hotAt` and
  `quotesAt` recent.

## Conventions

- Production Durable Objects hibernate after ~10 s idle and lose memory. Anything needed across ticks is persisted
  (gzip blobs, `meta` table); KalshiFeed drives Core through `feedReady()` at the end of each tick. Never add state
  that only lives in memory between ticks.
- Quotes live in memory; SQLite holds only the ledger, orders, twins, strategies and small gzip blobs. DO SQLite
  bills every written row past 50M/month: never write per-market rows on a timer.
- Kalshi key is shared with other apps (btc-window): the REST client stays at ~12 req/s; no Kalshi WebSocket here.
- Polymarket US gateway edge-caches GETs for 30 s; `Poly.get(..., {fresh: true})` adds a cache-busting `_` param.
  `/v1/markets` filter that works: `marketTypes=moneyline`; `sportsMarketTypes=` is silently ignored.
- Kalshi strike quirks: "exactly N" markets carry `strike_type: less` with floor = cap = N (normalized to `exact` in
  `compactMarket`); ladders are keyed by ticker-suffix stem + `custom_strike` + subtitle-without-digits + close time.
- Fees: Kalshi 0.07 × series multiplier × C·P(1−P) rounded up to $0.0001 (direct members); PM US Θ·C·p(1−p) rounded
  half-even per fill, Θ = 0.11 for hand trades. Never let a signal depend on the PM API rebate (ends 2026-12-31).
- Signals are versioned: a rule change is a new `v` in `src/signals/catalog.js`; ledger rows are never edited
  except settlement fields and persistence counters.
- Quote timing: XV-GAP v2 compares venues only when both quotes are within 20 s; guaranteed-payoff emissions are
  re-checked on fresh books and research emissions re-quoted on fresh books before they count.
- A backtest counts only after re-pricing entries at historical asks (Kalshi 1-minute candles, `study_v2.py`):
  last trade + 1 cent produced a fake near-close edge (bid-ask bounce). `research.yml` is manual and has never run.
- Research: hypotheses go into `research/registry.json` before the test runs; the lockbox split (Nov 2025 – Jan 2026)
  is opened once per frozen rule. Failed tests stay in the registry and in the app.
- AI checks: `src/ai.js` (rules entailment) prefers the VM bridge (`bridge/`, Worker secrets `BRIDGE_URL`,
  `BRIDGE_SECRET`) and falls back to Workers AI `gpt-oss-120b`. The bridge spawns the claude CLI on untrusted venue
  text: any change to `bridge/lockdown.js` or its prompt must be followed by the canary in `bridge/README.md`.
- Live trading: not built. Requires a Kalshi trading key and the owner's explicit approval before any strategy leaves
  paper mode; risk limits and the kill switch in `src/risk.js` apply to every mode.

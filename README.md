# Game-Pal Market Lab

An experimental research app for prediction markets on **Kalshi** and **Polymarket US**. It looks for patterns that
ordinary analysis misses, tests them on data they were not discovered on, and turns the ones that hold up into live
signals. Every signal shows its own record: each emission is logged at the price seen and scored at settlement,
failures included.

Live at **https://game-pal.reloru.workers.dev** (Cloudflare Workers).

## What it does

- **Now**: live opportunities, net of taker fees at 10 contracts (Polymarket US at the app's Tier 1 fee, Θ = 0.11),
  each with its signal's forward record.
- **Signals**: every signal's frozen rule, risk, the research behind it and how it has held up.
- **Research**: the pre-registered hypotheses, what passed and what failed, the calibration chart and every test run.
- **Twins**: contracts matched across venues (NBA/NHL/college basketball moneylines, crypto 15-minute windows).
- **Auto**: paper trading against fresh order books under hard limits (per order, daily loss, total exposure, orders
  per hour) and a kill switch, all editable; every order attempt is logged. Live trading is off: the Kalshi key is
  read-only and live mode requires a trading key and the owner's explicit approval.

## Signals (v1)

| Id | Family | Idea |
|---|---|---|
| K-LADDER | structural | "above X" / "below X" strikes on one underlying priced out of order: a pair that pays at least $1 |
| K-MUTEX-NO | structural | mutually exclusive outcomes whose YES bids sum above $1: NO on all of them |
| K-BRACKET-YES | structural | a complete bracket set that costs less than $1 to buy in full |
| XV-ARB | cross-venue | the same outcome on both venues, YES on one + NO on the other below $1 after fees |
| XV-GAP | cross-venue | the venues disagree by 4 cents or more: which one is right? |
| CAL-SURFACE | research | near close, the historical realized rate for (category, horizon, price) beats the live ask |
| LATE-FAV | research | a favorite whose last trade is stale in the final hours before close |

## Research protocol

`research/registry.json` is written before any outcome analysis. Kalshi history (154.5M trades, June 2021 to January
2026, Hugging Face `TrevorJS/kalshi-trades`, CC-BY-4.0) is split by close date into discovery (before July 2025),
validation (July to October 2025) and a lockbox (November 2025 to January 2026) that is opened once per hypothesis
after its rule is frozen. Features at 7d/1d/6h/1h/10m before close use only trades before that moment. Costs: Kalshi
taker fee plus a one-cent spread penalty. Events are weighted equally and confidence intervals come from an
event-clustered bootstrap; all registered tests are Holm-corrected together. The live ledger is the final,
forward-only test.

First results (validation split, see the Research tab for all of them):

- Prices become under-confident near close: the slope of outcomes on market log-odds rises from 1.02 one day out to
  1.22 one hour out. A calibration surface by category, horizon and price earns +4.3% per dollar after costs, entirely
  in the last hour and in Crypto and Financials. It is live as CAL-SURFACE, scored on real asks.
- Stale favorites in the last hour: +2.2% per dollar; fresh favorites at the same prices earn nothing.
- Did not hold: contrarian taker flow, overnight mispricing, round-number anchoring, volume-surge continuation
  (surge moves reverse instead, registered as H013 for the lockbox).

## Architecture

- `src/index.js`: Worker. Serves `public/`, routes `/api/*` to the Core Durable Object, cron every minute keeps the
  objects' alarm loops alive. Admin routes need the `ADMIN_TOKEN` secret.
- `src/feeds/kalshiFeed.js`: Kalshi markets near close (every minute), the full open universe (every 20 minutes,
  checked page by page), and the public trade tape (every minute, archived to R2 every 10 minutes).
- `src/feeds/polyFeed.js`: Polymarket US moneyline and crypto catalog (every 2 hours) and order books for matched
  markets (every minute).
- `src/core.js`: SQLite ledger of emissions, twins, strategies, paper orders and positions, risk limits, audit log.
- R2 bucket `game-pal-lake`: trade tape, quote snapshots, twin quotes (for the lead-lag study), research results and
  the frozen live model.
- `research/`: the Python research pipeline (DuckDB over the Hugging Face corpus) and `publish.py`.

## Deploy

Pushes to `main` run `.github/workflows/deploy.yml`: syntax check, tests, then `wrangler deploy` with the Kalshi and
Polymarket US secrets. `ADMIN_TOKEN` is a Worker secret set once with `wrangler secret put`. Research results are
published to R2 by `python3 research/publish.py --remote` (also run weekly by `research.yml`).

Confirm a deploy: `curl -s https://game-pal.reloru.workers.dev/api/status` returns `build` equal to the merged commit.

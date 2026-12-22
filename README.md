# Game-Pal

Finds Kalshi prices that look wrong during live NFL games and sends an alert to your phone while you can still buy.

Live at **https://game-pal.reloru.workers.dev**. On an iPhone, add it to the Home Screen, open it from there and tap
**Turn on alerts** (iOS only allows notifications for apps on the Home Screen).

## What it does

During games, every 12 seconds, it reads the box score, score and clock and compares every player prop on Kalshi
(touchdowns, rushing, receiving and passing yards, receptions, passing touchdowns, attempts, completions, carries) with
what happened to players in the same spot since 2013.

- **Live** lists flagged prices, and for each game the five widest gaps between price and chance.
- **Record** scores every flag when Kalshi settles it, and also every price it saw at the end of the 1st quarter,
  halftime and the end of the 3rd, so the probabilities can be checked against results.
- An alert names the bet, the ask, the chance and why, and opens the market in Kalshi with the side selected.

## How a chance is estimated

1. **History.** Gradient-boosted models trained on nflverse play-by-play (2013–2024) give the share of players in this
   spot who went on to clear the line: current stats, usage, clock, score, field position, injuries, the betting line, and
   the player's expected workload. The workload is set so the model agrees with Kalshi's own prices at kickoff.
2. **Price.** Where history and the price disagree, the price is usually closer, so the two are blended, with weights
   fitted per stat. Quarterback rushing leans on history the most.
3. **Honesty cut.** Only half of the remaining gap held up in testing, so only half is shown.

A price is flagged when the blended gap is at least 8 points for a full minute and the ask is still there on a fresh
order book. An alert needs 15 points, or 8 at halftime. Nothing is flagged while ESPN and Kalshi's own feed disagree on
the score, quarter, clock or the player's stat, or while the player is hurt.

## Evidence

Bets priced at the real ask one minute after the alert, one per market. 2026 uses Kalshi's minute-by-minute quotes; 2025
uses executed trades from [TrevorJS/kalshi-trades](https://huggingface.co/datasets/TrevorJS/kalshi-trades).

| Alert rule on | Bets | Average ask | Chance shown | Hit | Hit minus ask (95% interval) |
|---|---|---|---|---|---|
| 176 games of 2026 used to build it | 1,082 | 49.0¢ | 55.6% | 57.7% | +8.7 (5.4 to 12.3) |
| 48 games of 2026 it had never seen | 181 | 49.3¢ | 55.8% | 58.0% | +8.7 (−0.4 to 17.7) |
| 2025 season | 27 | 41.5¢ | 49.5% | 51.9% | +10.3 (−10.1 to 26.4) |

What testing ruled out:

- **The raw model.** On its own it finds plenty of "bargains", but running-back yardage bets it put at 60% hit 42% of the
  time, against a 41¢ ask (1,638 bets). The price already knew.
- **Game winner, spread and total prices.** History added nothing to them. They are shown, never flagged.
- **A lower bar for quarterback rushing.** Better than the price in development, worse on the unseen games.
- **Mid-game switches.** New lead backs, goal-line backs, short yardage and targets showed no gap in the first 176 games.
  Pass-heavy teams, run-heavy teams and quarterback runs did, but failed all six planned tests on 206 unseen games
  (`research/switch_plan.json`). One lead is unproven: a pass-heavy start in the 1st quarter, where passing overs hit 66%
  at 47¢ in 16 unseen games.

The night that prompted this, Cowboys at Rams on 2026-12-20: Dallas ran four plays inside the 5. Javonte Williams was
stopped at the 1, then Dak Prescott scored from the 1, the 1 and the 4. Only one earlier game since 2013 matches (runner
stopped inside the 5, then the quarterback runs in the next two there, all by halftime): the Eagles in the 2022 season's
Super Bowl. Both quarterbacks ran in another after halftime. Two games are too few for a rate or a verdict, so Game-Pal
reports this one as it happens and lists the plays, with no odds (`src/nfl/goalline.js`).

## Architecture

- `src/core.js`: one Durable Object. An alarm loop ticks through games; a one-minute cron re-arms it if it ever stops.
  Schedule, pregame prices, comparison, flags, alerts, settlement, and a phone notice if live stats stop.
- `src/venues/`: Kalshi (signed REST) and ESPN. `src/nfl/`: features, model, blend, market parsing, wording.
  `src/push.js`: Web Push. `src/archive.js`: one-time move of the retired Market Lab ledger to R2.
- `public/`: the app, the model and the test results. `research/`: how the model is built and tested.
- R2 bucket `game-pal-lake`: nightly player data, every live comparison (`nfl/eval/`), the old ledger (`archive/`).

It runs on Cloudflare rather than a VM: both feeds answer in under 100 ms from there, the loop restarts itself, and
state survives restarts and deploys.

## Deploy

Pushes to `main` run `.github/workflows/deploy.yml`: syntax check, tests, then `wrangler deploy`. The Kalshi key is a
Worker secret. `.github/workflows/priors.yml` refreshes player data every morning in season.

Confirm: `curl -s https://game-pal.reloru.workers.dev/api/status` returns `build` equal to the merged commit.

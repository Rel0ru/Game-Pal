# Game-Pal

Finds Kalshi prices that look wrong during live NFL games and sends an alert to your phone while you can still buy.

Live at **https://game-pal.reloru.workers.dev**. On an iPhone, add it to the Home Screen, open it from there and tap
**Turn on alerts** (iOS only allows notifications for apps on the Home Screen).

## What it does

During games, every 12 seconds, it reads the box score, score and clock and compares every player prop on Kalshi
(touchdowns, rushing, receiving and passing yards, receptions, passing touchdowns, attempts, completions, carries) with
what happened to players in the same spot since 2013.

- **Live** shows up to five bets as cards: the player, the stat and line, YES or NO, a bar of his current stat against the
  line, the chance that side hits, and what it pays. Likeliest first, one per player and stat. Every number updates live,
  a card goes when its price stops being good, and tapping one opens it on Kalshi.
- **Record** scores every flag when Kalshi settles it, with the number the player finished on, and also every price it saw
  at the end of the 1st quarter, halftime and the end of the 3rd, so the probabilities can be checked against results. It
  also keeps past Trial and Goal line alerts.
- Alerts come in three kinds:
  - **Price:** worded like a card: "Woody Marks 60+ rushing yards, YES, 33%, pays 3.18x".
  - **Trial:** a team comes out far more pass-heavy than it normally is in the 1st quarter. Names one of the quarterback's
    lower passing-yards lines, in the same wording. Promising in testing, not proven. One or two a week.
  - **Goal line:** a runner is stopped inside the 5 and the quarterback runs in the team's next carry there, through the 3rd
    quarter. An update follows if he runs in the next one too. Lists the plays, with no odds.

## How a Price chance is estimated

1. **History.** Gradient-boosted models trained on nflverse play-by-play (2013–2024) give the share of players in this
   spot who went on to clear the line: current stats, usage, clock, score, field position, injuries, the betting line, and
   the player's expected workload. The workload is set so the model agrees with Kalshi's own prices at kickoff.
2. **Price.** Where history and the price disagree, the price is usually closer, so the two are blended, with weights
   fitted per stat. Quarterback rushing leans on history the most.
3. **Honesty cut.** Only half of the remaining gap held up in testing, so only half is shown.

A price is flagged when the blended gap is at least 8 points for a full minute and the ask is still there on a fresh
order book. An alert needs 15 points, or 8 at halftime. Nothing is flagged while ESPN and Kalshi's own feed disagree on
the score, quarter, clock or the player's stat, or while the player is hurt.

### When a card is on Live

It goes up when its flag is confirmed on a fresh order book. It comes down when the blended gap falls under 5 points, when
the player clears the line or is hurt, or when that side gets more than 3 cents cheaper within a minute, which usually means
traders saw a play the box score doesn't have yet. At 5 points the chance shown still beats the price plus the fee.

**Pays** is the multiple on Kalshi's order screen: 1 / (price + fee), where the fee is 0.07 × price × (1 − price) times the
series' `fee_multiplier`, read from Kalshi every hour. Prices on cards are at most about 3 seconds old while the page is open.

## Evidence

Bets priced at the real ask one minute after the alert, one per market. 2026 uses Kalshi's minute-by-minute quotes; 2025
uses executed trades from [TrevorJS/kalshi-trades](https://huggingface.co/datasets/TrevorJS/kalshi-trades).

| Price alert rule on | Bets | Average ask | Chance shown | Hit | Hit minus ask (95% interval) |
|---|---|---|---|---|---|
| 176 games of 2026 used to build it | 1,082 | 49.0¢ | 55.6% | 57.7% | +8.7 (5.4 to 12.3) |
| 48 games of 2026 it had never seen | 181 | 49.3¢ | 55.8% | 58.0% | +8.7 (−0.4 to 17.7) |
| 2025 season | 27 | 41.5¢ | 49.5% | 51.9% | +10.3 (−10.1 to 26.4) |

What testing ruled out:

- **The raw model.** On its own it finds plenty of "bargains", but running-back yardage bets it put at 60% hit 42% of the
  time, against a 41¢ ask (1,638 bets). The price already knew.
- **Game winner, spread and total prices.** History added nothing to them. They are never flagged or shown.
- **A lower bar for quarterback rushing.** Better than the price in development, worse on the unseen games.
- **Mid-game switches.** New lead backs, goal-line backs, short yardage and targets showed no gap in the first 176 games.
  Pass-heavy teams, run-heavy teams and quarterback runs did, but failed all six planned tests on 206 unseen games
  (`research/switch_plan.json`). One lead became the Trial alert.

### Trial alerts: pass-heavy in the 1st quarter

Found by narrowing one of the failed tests to the 1st quarter, so it carries about a 15% chance of being luck.
`research/q1_pass.py` scores it against every other quarterback whose team had also run 12 plays, at that moment:

| Passing-yards lines | Pass-heavy: price → hit | Others: price → hit |
|---|---|---|
| All, 10–90¢ | 49¢ → 69% (35 quarterbacks) | 48¢ → 47% (340) |
| 66–80¢ | 74¢ → 89% (18) | 73¢ → 68% (222) |
| 81–90¢ | 86¢ → 100% (19) | 86¢ → 85% (213) |
| 91–97¢ | 94¢ → 100% (20) | 94¢ → 91% (149) |
| The line the alert names | 84¢ → 96% (25 of 26) | 84¢ → 81% (304) |

On unseen games the named line hit 10 of 11. The alert names the highest line asking 80–95¢, else the highest at 65–80¢.
nflverse's expected pass rate comes out after games, so the live runner uses a stand-in (`research/xpass.py`). Run on
ESPN's own play feed for all 509 games of 2025 and 2026, it fired on all 76 of the research cases at the same play, plus one.

### Goal line

The sequence came up in 224 team-games from 2013 to week 15 of 2026, 19 of them in 2026, and the quarterback ran in the next
one too in 12. The live rule finds the same 19 from ESPN's feed.

## Architecture

- `src/core.js`: one Durable Object. An alarm loop ticks through games; a one-minute cron re-arms it if it ever stops.
  Schedule, pregame prices, comparison, flags, alerts, settlement, and a phone notice if live stats stop.
- `src/venues/`: Kalshi (signed REST) and ESPN. `src/nfl/`: features, model, blend, market parsing, wording.
  `src/push.js`: Web Push. `src/archive.js`: one-time move of the retired Market Lab ledger to R2.
- `src/nfl/tilt.js`: the pass-heavy check. `src/nfl/goalline.js`: the goal-line sequence.
- `src/nfl/cards.js`: when a card is up, what a bet pays, and the alert wording.
- `public/`: the app, the models and the test results. `research/`: how the model is built and tested.
- R2 bucket `game-pal-lake`: nightly player data, every live comparison (`nfl/eval/`), the old ledger (`archive/`).

It runs on Cloudflare rather than a VM: both feeds answer in under 100 ms from there, the loop restarts itself, and
state survives restarts and deploys.

## Deploy

Pushes to `main` run `.github/workflows/deploy.yml`: syntax check, tests, then `wrangler deploy`. The Kalshi key is a
Worker secret. `.github/workflows/priors.yml` refreshes player data every morning in season.

Confirm: `curl -s https://game-pal.reloru.workers.dev/api/status` returns `build` equal to the merged commit.

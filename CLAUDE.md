# CLAUDE.md

Finds mispriced Kalshi markets during live NFL games and alerts the owner's phone. README.md has the product, the
evidence and the architecture; this file has what a session needs to work on it.

## Checks (run before every push)

- `node scripts/check.mjs` (syntax) and `node --test tests/*.test.js` (unit and parity tests).
- `node tests/replay/run.mjs` (about a minute): the real Worker under `wrangler dev` against a mock Kalshi and ESPN that
  replays Dallas–Rams (2026-12-20, halftime) and Atlanta–Green Bay (2026-09-24, 1st quarter) with those nights' prices. Run it after any change to `src/core.js`.

## Deploy

- The repository uses SHA-256 object ids: `actions/checkout` fails on it, so workflows clone by branch name with git.
- Push/merge to `main` → `.github/workflows/deploy.yml` (check, test, `wrangler deploy`). Work on a branch, open a PR,
  squash-merge. After a deploy the Durable Object can run the old code for several minutes, longer while it is being polled; state survives.
- Worker secrets, set once with `wrangler secret put`: `KALSHI_API_KEY_ID`, `KALSHI_PRIVATE_KEY_B64`.
- `.github/workflows/priors.yml` refreshes player expectations in R2 (`nfl/priors.json`) nightly in season.
- Verify: `curl -s https://game-pal.reloru.workers.dev/api/status` → `build` = merged SHA, `st.errors` empty, `next` lists
  the coming games with an ESPN match.

## Live runner

- One Durable Object (`src/core.js`). Its alarm runs a loop of 12-second ticks during games and wakes every few minutes
  otherwise; the cron only re-arms the alarm. Anything needed after a restart is in the `games` blob, `flags` or `meta`.
- ESPN is the source for the box score, clock and injuries. Kalshi's `live_data` is the cross-check: nothing is flagged
  unless both agree on score, quarter, clock and the player's own stat. Kalshi's provider varies by game (Sportradar or
  Stats Perform); the latter has no timeouts, possession or yard line.
- ESPN merges extra points into the touchdown play, so the state after a score is already the next kickoff.
- Three alert kinds: price alerts (`flags`), worded like the cards by `alertNote`, with no label; `Trial:` (`trials`,
  `src/nfl/tilt.js`), same wording; `Goal line:` (`notices`, `src/nfl/goalline.js`), which lists plays and carries no odds.
- The Live page shows cards from `g.up` (`src/nfl/cards.js`), not `flags` rows: a card's numbers are recomputed every tick,
  and its price again when `/api/live` is read. The app shows prices as "pays 3.18x" or as a %, with no ¢.
- `/api/board` lists every live comparison, flagged or not.
- `src/tests-once.js` sends one test alert of each kind when `BATCH` changes. Keep it off any public route.
- `flags` rows are written once, at the ask on a fresh order book. Only the alert, follow-up price, settlement and
  `final` columns change later. `final` is the number the player finished on, from ESPN's final box score (`finals()`).
  Never re-score old flags with a new model: `ver` says which model made them.

## Model

- `src/nfl/state.js` and `research/states.py` define the same features. `tests/parity.test.js` replays a whole game and
  requires equal probabilities. After changing either, rerun `research/fixture.py` and `research/export.py`.
- `public/model/nfl_v1.json` holds the trees and the price blend. A new model is a new file name and version.
- `public/model/xp_v1.json` is the expected pass rate behind Trial alerts (`research/xpass.py`); `priors.json` carries each
  team's own passing habit. `research/q1_pass.py` rescores the trial and writes `public/trial.json`.
- Evaluation rules that prevented false results; keep them:
  - Price a flag at the ask one minute later, never at the price that triggered it.
  - Join trades to plays by exact trade second. Minute buckets leak the play that caused the trade.
  - Never weight a market by its lifetime: markets that clear their line end early, which biases YES upward.
  - Train on lines from the whole ladder. Trees extrapolate flat beyond the lines they saw.
  - The raw model's gap is not the real gap. Where it disagrees with the price, about half is real.
- Alert thresholds were fixed on 176 development games before the held-out games were scored.

## Research pipeline (needs ~8 GB of disk; `DATA` defaults to /home/user/data)

`fetch.sh` → `states.py` → `train.py 2024 <tag>` → `prices.py` → `backtest.py <season> <tag>` → `blend.py dev|test|ship` →
`export.py`. `fetch_quotes.py` pulls 2026 minute quotes from Kalshi (batch endpoint for recent games, one call per market
for games older than the cutoff in `GET /historical/cutoff`).

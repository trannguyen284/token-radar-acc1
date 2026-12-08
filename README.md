[![make.fun · token-radar-01](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/trannguyen284/token-radar-acc1/rank.svg)](https://make.fun/bounty/token-radar-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/trannguyen284/token-radar-acc1/reward.svg)](https://make.fun/bounty/token-radar-01?utm_source=github&utm_medium=readme&utm_campaign=token-radar-01)

# Token Radar

Which protocol without a token yet is worth farming — and what its launch would
be worth. Built for the [Token Radar bounty on make.fun](https://make.fun/bounty/token-radar-01).

## What it does

`main.ts` reads the sealed snapshot of 758 DeFi protocols (as of 2026-11-14)
and builds a dashboard that ranks the 342 protocols that record no token by
an implied launch value, with launch odds, expected value and a 5-step farm
plan for each.

- **Implied value:** size curve fitted on the 128 token-bearing protocols
  that record a market cap — log-log OLS of market cap on TVL (R² = 0.19).
- **Launch odds:** logistic regression on all 758 protocols (age, category
  token-share, TVL, 7-day change). 5-fold CV AUC 0.72.
- **Farm plans:** 5 concrete steps each, $1,000 starter budget, cost + time
  on every step, gas estimated per chain.

The dashboard is static (no network): a sortable/filterable board, a detail
view per protocol, and a filtered view. See `STRATEGY.md` for the full model,
its validation and its honest misses.

## Run it

```sh
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts --input <path to snapshot.json>
```

This writes `out/board.json`, `out/dashboard/`, `out/screenshots/` and
`out/dossier.json`. The program is deterministic: two runs write the same bytes.

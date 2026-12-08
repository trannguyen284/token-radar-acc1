# STRATEGY.md — Token Radar

## Idea in one line

Rank every protocol that records no token — and is not a wrapped, staked or
bridged product of a token that already trades — by what its token would be
worth if its record stayed as it is, show how likely it is to launch at all,
and give a concrete farm plan for each — all derived from the snapshot's own
figures, with the model's misses reported honestly.

## What the radar reads

The sealed snapshot (`input/snapshot.json`, as of 2026-11-14): 758 protocols at
or above $5M TVL, each with slug, name, category, chains, `tvl_usd`, `change_7d`,
`mcap_usd` (null when it records no token), `listed_at`, `gecko_id`, `symbol`.
342 protocols record no token; 416 record one. The watchlist (40) is the
house's floor (TVL ≥ $50M, no token, not a wrapped/staked/bridged product) —
a floor, never a ceiling: the board ranks all 342 pre-token protocols.

## The value model

**Implied value (the rank).** A size curve fitted on the 128 token-bearing
protocols that record a market cap: log-log OLS of market cap on TVL,
`log(mcap) = 6.965 + 0.522 · log(TVL)`, R² = 0.19. A protocol's implied value
is the curve's prediction at its TVL. It is the value *if* it launches, not a
prediction that it will.

**Launch odds.** A logistic regression on all 758 protocols (records a token
vs not), from log(age), the category's token share (leave-one-out, shrunk
toward the global 55%), log(TVL), and the 7-day change clipped to ±50%.
Coefficients (standardised): intercept 0.19, log(age) +0.49, category share
+0.65, log(TVL) +0.18, 7-day change −0.26. 5-fold cross-validated AUC 0.72
(folds 0.70 / 0.78 / 0.73 / 0.67 / 0.72).

**Expected value** = implied value × launch odds. The page can sort by it;
the rank itself is by implied value, as the gate requires.

**Uncertainty.** 200 bootstrap resamples of the size-curve comps (seeded)
give a p10–p90 range for every implied value, shown in the detail view.

## The honest miss

The size curve is weak: TVL explains only ~19% of market-cap variance
(mcap/TVL ratios run from 0.01 to 2.95, median 0.20). A walk-forward test —
fit on protocols listed before 2025, test on those listed after (n=31) —
misses by a median of 89% (p80: 160%). A typical implied value is therefore
wrong by roughly a factor of two; the ranking is a size-ordered prior, not a
price target. The 7-day change carries almost no signal for the multiple
(fitted slope ≈ −0.03, R² ≈ 0.02), so it does not tilt the value — it enters
the launch odds, where the snapshot genuinely shows it: pre-token protocols
grew +8.7% on average last week while token-bearing ones fell −8.0%. Age is
the strongest launch signal (token-bearing protocols average 926 days old,
pre-token 566).

## Farm plans

Five concrete steps per protocol, from category templates, assuming a $1,000
starter budget: each step states an amount, a cost (gas estimated per chain)
and a time. Steps are parameterised by the protocol's category, main chain,
TVL and age — no protocol is hardcoded by name, and no step is a slogan.

## Coverage

758 protocols accounted for: ranked pre-token protocols (all 40 watchlist
slugs included) plus 416 already trading, listed separately and never ranked
— their value is a market price, not a claim — plus the pre-token protocols
excluded as wrapped, staked or bridged products of a token that already
trades (category Bridge / Canonical Bridge / Liquid Staking / Liquid
Restaking / Restaked BTC / CEX, a versioned name, a wrapped/staked/staking
word, or a name beginning with an exchange's name). That is the house's own
watchlist rule, applied to the whole board: without it the top rows would be
Bybit, Bitfinex, WBTC and Binance staked ETH — exchanges and wrappers, not
protocols awaiting a launch. A protocol "records no token" is never stated as
"has no token": DefiLlama's record is not proof.

## How it runs

`main.ts` (Node 22, stdlib only) reads the snapshot, fits both models at
runtime from the snapshot itself, writes `board.json`, the dashboard and its
data, copies the screenshots, and writes `dossier.json` with `buildDossier`
from the kit's `vendor/makefun-board.ts`. Deterministic: seeded bootstrap,
total sort order, no clock or unseeded randomness.

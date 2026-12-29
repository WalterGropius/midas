# Pool weights, slope and market weight — pre-registration

Written 2026-12-29, before one swarm forecast had resolved (there is no paper
record yet) and before the public price sample of part C was scored. Results
are reported whatever they are, in `docs/research/2026-12-29-pooling.md`.

The code that runs this is `packages/core/src/pooling.ts`. A change to a rule
below is a new rule: it gets a new key, and the old result stays.

## A. The swarm's three numbers (#77, #78)

**Evidence.** Swarm forecasts whose question has resolved, with the market
price recorded at the same moment. The two-hour price is not used. The unit is
the venue event: every forecast on one event shares a weight of 1, in fits and
in tests. Events are ordered by their first forecast; the oldest 60% are
fitted on, the newest 40% are scored. Fits minimize log loss with a pull of 4
pseudo-observations toward the default; tests compare Brier scores.

| Number | Fitted | Default it must beat |
|---|---|---|
| Pool weights | one weight per model, ≥ 0, summing to 1, for one line-up of models | equal weights, 10% trimmed; and the fitness-weighted pool in use |
| Slope on the pool's log-odds | 0.7–2.5, no intercept | the slope in use (1.5) |
| Model weight against the price | 0–1, per liquidity × time bucket and for all buckets together; applied only up to 0.25 | 0.25 |

Buckets, by what was recorded at the forecast: Gamma `liquidity` under
$10,000 / $10,000–100,000 / over; time to the published end 3–14 days / 14 days
or more. The model weight is fitted at prices of 15–85¢ and three days or more
from the end, the only place the value playbook uses it.

**Extremizers.** The question asked is extremize ∈ {1.0, 1.3} × slope ∈ {1.0,
fitted}. Two facts, from the code, narrow it. The engine calls the pool with
extremize = 1, so the ×1.3 default of `aggregateForecasts` is never applied
live and the total before data is ×1.5, not ×1.95. And a fitted slope divides
out any factor in front of it, so (1.0, fitted) and (1.3, fitted) are one
setting. The table therefore has four rows: 1.5 (in use), 1.0, 1.3, fitted.
Only fitted against 1.5 is a test; the other rows are descriptive.

**When.** A test is made at 100, 200, 400, 800… resolved events of its own kind
(at least 40 held out) and never in between.

**Rule.** The fitted value replaces the default only if the paired bootstrap
over held-out events (4,000 resamples, seed 42) puts it ahead with probability
1 − 0.025/m, where m counts every test of that kind so far, this one included,
and the plain 95% interval of the gain is above zero. Every test is written to
`strategy_trial`, passed or not. A later test that fails takes the value out of
use. A model weight that comes out above 0.25 changes nothing; it is stored as
evidence.

**Limits, stated now.**
- Power. Brier differences between good forecasters are about 0.005 and swing
  by about 0.1 per event, so the first tests can only find large effects: an
  effect of 0.005 needs roughly 1,500 held-out events. A test that does not
  pass at 100 events is not evidence that the default is right.
- Resolved questions are the short ones first. A weight fitted early speaks
  for questions that end soon.
- Seats and agents are not separated: the second family always answers in the
  second agent's style.

## B. Report

Every report prints, on the same held-out events, Brier against the market's
price for Flash only / + second family with equal weights / learned weights,
in all and per liquidity and time bucket; the four slopes; and the model
weight at 0.25 and as fitted per bucket. Intervals are 95%, resampling events;
under 20 events none is given. Losing and undecided rows stay in.

## C. The price alone, on public data (descriptive, no test, changes nothing)

There are no forecasts to score yet, but the other half of the blend can be
looked at: is the price itself less reliable where little has been traded?

- Sample: `scripts/strategy/fetch-resolved.mjs` with end dates 2026-08-01 to
  2026-12-14, every third 3-day window, final volume ≥ $1,000, published life
  ≥ 6 days, whole events by hash. One market per event (lowest hash of its id).
- Moment: the first 12-hour midpoint at least 48 h after opening, at least 72 h
  before the published end and 12 h before the market closed; 2–98¢ only.
- Liquidity cannot be read back (Gamma shows 0 once a market has closed), so
  the bucket is the USD traded **before** that moment, from the public trade
  tape: under $1,000 / $1,000–10,000 / over. Tapes longer than 20 pages of
  1,000 trades that have not reached the moment count as over $10,000.
- Per bucket: events, Brier of the price, and the slope a of
  P(YES) = σ(a · logit(price)) with a 95% interval from 2,000 resamples of
  events. A slope above 1 means prices sit too close to 50¢.
- What it can say: how much a formula could gain from the price alone. What it
  cannot say: what a forecaster with other information adds. The final-volume
  floor also selects markets that traded late, which favours upsets.

## Amendment, 2026-12-29, before any forecast had resolved

The bar for test number m is the repository's shared one (`trialAlpha` in
`packages/core/src/trials.ts`): a one-sided p-value of at most 0.05 / (m(m+1)),
on top of the paired bootstrap above at 97.5%. It equals the bar above for the
first test (0.025) and is stricter for every later one (0.0083 against 0.0125 at
m = 2).

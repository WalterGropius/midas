# <name of the search> — pre-registration

Copy this file next to the script that will run (`scripts/<topic>/PREREGISTRATION.md`),
fill it in and commit it **before** the data is downloaded or a candidate is
run on anything. The commit is the proof of the order. A null result is
reported as a null and leaves the default alone. Example:
`scripts/sota/PREREGISTRATION.md`.

Written <date, UTC time>, at commit <hash>. What is already known about this
data, from which earlier look: <…, or "nothing">.

## Question

One sentence that can be answered yes or no, and what changes in the engine if
the answer is yes.

## Family and count

- Trial family (`strategy_trial.family`): `<backtest:… | evolution:… | shadow:… | fit:…>`.
  Everything that could be reported instead of the winner belongs to the same
  family. A new name for a new variant would reset the count.
- Trials in the family so far: <k>, from the STRATEGY TRIALS section of
  `npm run report`.
- Variants tried now: <m>, all listed below, all recorded whatever they show.
- Threshold each variant's one-sided p-value has to stay under:
  `trialAlpha(k, m)` = 0.05 / ((k + 1)(k + m + 1)) = <…>.

## Baseline and candidates

All fixed now; nothing is tuned on the data. Baseline: <function and settings>.
Candidate 1: <…, with every parameter>. …

## Data

- Universe and how a market enters it, by something known at decision time
  (never by final volume or by outcome).
- Period, sources, grain. What each rule may see at each moment.
- What is dropped and why; dropped rows are counted.
- Prices: executable quotes, or midpoints plus which spread. If midpoints: the
  spread control and the volume-tier control that will be run.

## Statistic

- Primary: <one number, with its sign convention: above 0 = better>.
- Interval: 95%, the widest of resampling markets, events and UTC days
  (`eventDayBootstrap`), <n> resamples, seed <s>.
- Smallest sample that gets a verdict: at least 20 events and 5 days; below it
  the result is "too little data".
- Secondary numbers, for description only.

## Verdict

- **Adopt** only if the *deflated* verdict passes (`judgeTrial`), and <any
  guard, for example coverage of at least …>.
- Otherwise **null**: <what stays as it is>.
- What a pass earns: <a shadow or paper trial, never live money directly>.

## Known limits, stated in advance

<…>

---

## Result (added after the run; nothing above is edited)

Run <date> at commit <hash>: n = <…>, <…> events, <…> days. Effect <…> [<low>,
<high>], p = <…>, threshold <…>. Alone: pass/fail. Deflated: pass/fail.
Deviations from the plan: <none, or each one with its reason>.

# MIDAS explainer (motion graphic)

A 2:15 motion graphic: a hook short enough to share on social, then the
architecture, what makes MIDAS different, the markets it targets, and what
$500 could do in six months if its forecasts are worse than the market price,
no better, or somewhat better. No strategy has a proven edge yet.

| File | What it is |
|---|---|
| `midas-explainer.html` | The animation. One self-contained page (fonts and data inlined) drawing every frame on a canvas as a pure function of time. Open it in a browser to play, scrub or jump between chapters. |
| `midas-explainer.mp4` | 1920×1080, 30 fps, H.264, silent. Fits X/Twitter's 2:20 limit. |
| `roi-sim.ts` | The Monte Carlo behind the $500 chapter. Writes its results into the page. |
| `measure-markets.mjs` | Samples live Polymarket quotes for the model and writes `market-sample.json`. |
| `market-sample.json` | The sample in use: price, spread, fee rate, tick and depth per market, with its date. |
| `render.mjs` | Renders the page to MP4 frame by frame (no screen recording, so no dropped frames). |

## Storyboard

| Time | Chapter | Point |
|---|---|---|
| 0:00 | Hook | 6 frontier models lost money trading live (Prediction Arena: −16% to −31% on Kalshi). The only rigorously reported winner had the same forecasts and better rules (Raven-Agent: −10.7% naive vs +15.9% with ¼-Kelly, filters and caps). |
| 0:15 | The loop | News → System 1 → swarm → supervisor → rules → order, with learning feeding back. |
| 0:25 | System 1 | Jev/Laya reflexes on every headline × market pair; typed, calibrated questions. |
| 0:35 | System 2 | Blind Flash swarm, pooled in log-odds, Platt-calibrated, blended with the market at w = 0.25; Pro supervisor for contested cases. |
| 0:49 | Decision plane | A reaction trade rejected as already priced; a value trade clearing 10 gates, then ¼-Kelly sizing; the live triple gate. |
| 1:05 | Learning | Graph memory, evolution ratchet, reflex coach, lessons, analog prior — ground truth only. |
| 1:16 | Infrastructure | Vercel + SpacetimeDB + Modal; the engine is killed and resumes from the tables. |
| 1:26 | Why it's different | Six documented failure modes of LLM traders and MIDAS's answer to each. |
| 1:37 | Where it hunts | 15–85¢, 3–90 days out, thinner and second-order markets, neg-risk sets, low fees. |
| 1:48 | $500 × 6 months | Nobody knows yet: fan chart of three what-ifs including the losing one, the LLM bill, how often the kill switch trips, and the live gate. |
| 2:08 | Outro | Paper by default. Live behind a triple gate. Only ground truth teaches. |

## What the $500 chapter does and does not say

MIDAS has no track record, no backtest result and no shadow-book result yet,
so no strategy has a proven edge and the chapter is not a forecast of returns.
It shows what happens **if** the forecasts mislead, add nothing, or add
something. Live trading stays refused until the paper record passes the
readiness gate.

Every input in `roi-sim.ts` is a named constant tagged with its source and date:

- **CODE** — taken from this repo: `sizePosition`, `maxStakeUsd` and
  `circuitBreaker` from `@midas/core` with the balanced preset, the gates and
  exit rule in `trade/strategies.ts`, the depth cap in `trade/decide.ts`, the
  live bankroll and order caps in `config.ts`.
- **MEASURED** — `market-sample.json`: 161 open markets at 15–85¢ and at least
  72 h from resolution, out of the 993 busiest, on 2026-12-21. Spread 1¢ at the
  median and 3¢ at the 90th percentile. Busy markets are tighter than the rest,
  so this flatters execution slightly.
- **DOCS** — Polymarket's fee formula and rates, and maker rebates that start
  at $200,000 of 30-day volume, so zero here (checked 2026-12-21).
- **ASSUMPTION** — how much of the claimed edge is real, trades per day, size
  of moves, holding times, that resting orders keep none of the spread they
  appear to earn, and $1/day of LLM calls. Nobody has measured these for MIDAS.

Results of the run in the page (4,000 paths each, $500 start, before LLM cost):

| What if the forecasts… | Median | Middle 80% | Paths that lose | Kill switch tripped |
|---|---|---|---|---|
| mislead (w* = −0.10) | $418 | $347–$520 | 86% | 100% |
| add nothing (w* = 0) | $459 | $372–$625 | 67% | 99% |
| deserve half the best published weight (w* = 0.10) | $544 | $408–$979 | 38% | 91% |

w* is the weight the forecast deserves against the market price; the code uses
0.25, so the real edge is w*/0.25 of what the system claims. The middle 80%
shows luck within one what-if, not uncertainty about which one is true.

Not modelled: correlated markets, per-strategy capital budgets, exits of value
trades before resolution.

When backtest or shadow-book numbers exist, use them in place of the
assumptions.

## Regenerate

```bash
NODE_USE_ENV_PROXY=1 node docs/explainer/measure-markets.mjs   # fresh quotes (the variable matters only behind a proxy)
npx tsx docs/explainer/roi-sim.ts            # re-run the Monte Carlo, update the page
npm install --no-save playwright-core        # once; uses an installed Chromium
CHROMIUM_PATH=/path/to/chromium node docs/explainer/render.mjs
node docs/explainer/render.mjs --stills 3,60,120   # PNG stills for a quick look
node docs/explainer/render.mjs --from 0 --to 15 --out hook.mp4   # the hook alone
```

`render.mjs` needs `ffmpeg` on the PATH. Fonts are Inter Tight, JetBrains Mono
and Instrument Serif (SIL Open Font License), embedded as WOFF2.

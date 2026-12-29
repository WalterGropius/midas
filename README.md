# MIDAS

**A self-hosted, open-source, multi-agent trading harness for prediction
markets.** It reads the news as it breaks, predicts how each market will react,
sizes trades with calibrated probabilities and hard risk limits, and gets
better from every outcome.

> Status: v0.1 — paper trading end to end; live trading exists behind a
> deliberately hard triple gate. Nothing here is financial advice. Most live
> LLM trading experiments to date have lost money (see
> [docs/RESEARCH.md](docs/RESEARCH.md)); MIDAS is built to find out honestly
> whether an edge exists before risking capital.

**Where it stands (measured 2026-12-21):** no strategy has shown an edge yet.
Carry on 95–99¢ favourites: +0.33 points [−0.91, +1.20] over 4,182 markets,
so it buys nothing. TimesFM, audited and correctly configured, does not beat
a random walk (+1.2% [−2.0%, +5.8%] pinball loss, 310 markets). Naive reward quoting netted ≈ 0. The equity rules have no result yet.
The full table is in [docs/RESEARCH.md](docs/RESEARCH.md#what-midas-has-measured-itself).

**2-minute explainer:** [`docs/explainer/`](docs/explainer/) — a motion
graphic of the architecture, the target markets and a $500 × 6-month scenario
model built on MIDAS's own sizing code. Its headline — the 15% drawdown stop
ends most runs — was audited: with the default per-strategy caps the best
case is 77.5% [76.2, 78.8] of runs stopped, not the 91% the video shows (the
video has not been re-rendered).

## What it does

1. **You bring money, markets and a seed folder.** Onboarding asks for a
   bankroll, a risk preset, the Polymarket markets you care about, your thesis
   and sources, and compiles them into a seed folder (an "LLM wiki": `raw/`
   you own, `wiki/` the agents keep compiling).
2. **It reads the news.** Bloomberg, WSJ, CNBC, Fed, SEC, ECB, the White
   House, gov.uk, the EU Commission and more (`npm run feeds:check`; each
   feed's health is tracked), plus anything you push via HTTP or Telegram.
3. **System 1 reacts in milliseconds.** Jev or Laya decision models (or
   fallbacks) fire typed, calibrated reflexes over every headline × market
   pair in parallel: relevant? which direction? how urgent? new? — and can
   take a small reflex position before the slow thinking finishes.
4. **System 2 thinks in seconds.** A diverse Gemini Flash swarm forecasts
   blind to the market price (fair value, news impact as a log-odds shift,
   reaction half-life); a Gemini Pro supervisor resolves disagreements with
   search, faces an adversarial critic and a groundedness check. Everything is
   combined by formula, calibrated, and blended with the market price.
5. **A deterministic evaluator decides.** Reaction and value strategies,
   research-backed gates (already-priced, fees, spread, ensemble agreement,
   a confirmation from outside the headline, no scheduled event inside the
   trade's window), fractional Kelly on fresh order books,
   per-market / cluster / gross limits, circuit breakers, kill switch.
6. **It takes the edges that need no forecast.** A scanner walks the busiest
   multi-outcome events for baskets that cost less than they must pay — YES on
   every outcome of an exhaustive set, or NO on every outcome of an exclusive
   one — after fees and the time value of the locked capital, and buys them
   whole on paper (live sessions are alerted).
7. **It learns on slow timescales.** Realized reactions become graph memory
   and an empirical prior for similar news; forecasters evolve through a
   GEPA-style keep-or-revert ratchet; a Pro "coach" rewrites System-1 reflexes
   from their misfires (the skateboarder loop); lessons are credited only by
   ground truth.

Parallel sessions (each with its own bankroll, markets, risk and seed folder)
share one intelligence layer and one live dashboard.

## Stack

| | |
|---|---|
| State & realtime | **SpacetimeDB** 2.10.1 (Maincloud) — task-ledger DAG, graph memory, role-based access (admin / engine / member) |
| UI | **Next.js 16** static export on **Vercel** — talks to SpacetimeDB directly |
| Compute | **Modal** — always-on Node engine + scale-to-zero GPU models |
| System 2 | **Gemini** 3.8 Flash (swarm, triage, wiki) · 3.1 Pro (supervisor, evolution, coach) · embeddings 2 — direct or via **Vercel AI Gateway** |
| System 1 | **Jev** (TypeSafe, direct or via AI Gateway) · **Laya** (Convai, self-hosted on Modal) · Flash-Lite / heuristic fallback |
| Forecasting | **TimesFM 2.5** on Modal, logit-space: a baseline with no measured edge over the random walk, whose (over-wide, uncalibrated) band the trade gate uses |
| Markets | **Polymarket** (Gamma, CLOB V2, WebSocket), Manifold (play-money sandbox), Kalshi (read-only) |
| Connectors | HTTP control API, MCP server (Claude/agents drive MIDAS as tools), Telegram (commands + alerts), Discord/Slack/webhooks |

## Repository

```
spacetimedb/          SpacetimeDB module (schema + reducers)
packages/core/        pure, tested math: aggregation, calibration, Kelly, risk,
                      graph PPR, reaction model, reflexes, evolution, seed folders
packages/stdb-bindings/  generated client bindings
apps/engine/          the harness (Node): ingest → reflexes → swarm → supervisor
                      → decide → execute → score → learn
apps/web/             static Next.js UI
modal/                TimesFM + Laya service, engine host on Modal
seeds/                example seed folder
docs/                 ARCHITECTURE · RESEARCH · DEPLOY · research reports
```

## Quick start (local)

```bash
npm install
curl -sSf https://install.spacetimedb.com | sh && spacetime start   # local DB on :3000
npm run stdb:publish:local      # the login that publishes becomes the first admin
cp .env.example .env            # set AI_GATEWAY_API_KEY (one key: Gemini + Jev), or GEMINI_API_KEY
npm run seed:import -- seeds/example-macro-geopolitics
#   ↑ the first run stops and prints the engine's identity and the one command
#     that grants it the `engine` role; run that as the publisher, then repeat.
npm run engine                  # engine + control API on :8080
npm run web                     # UI on http://localhost:3001  (Settings → Operators to get a role)
```

Nothing has a role until an admin grants one — there is no "first visitor
becomes admin". Full steps, and how to upgrade a database published before
this change: [docs/DEPLOY.md](docs/DEPLOY.md).

## Commands

| | |
|---|---|
| `npm run report [-- --json]` | the record per strategy, each section labelled *result* or *estimate*; also `GET /api/report` and the UI's `/record` page |
| `npm run backtest -- carry \| premium \| reaction \| value \| equity-supply \| equity-ipo [--from --to --dry]` | stores one `backtest_run` row; a carry run over 12,000 markets takes about 20 minutes and needs no key. **Run `carry` once against your real database** — until a run is stored, carry sessions buy on an unproven 0.005 edge |
| `npm run record:export -- out/record.json` / `record:import` | save and restore the paper record around a breaking schema change (import after the publish, before the engine starts) |
| `npm run venues:check` · `feeds:check` · `equities:check -- TICKER` | ask the live public APIs once through the adapters; exit 1 on a mismatch |
| `npm run keys:check` | which providers are configured, with one free read each; never prints a key ([docs/KEYS.md](docs/KEYS.md)) |
| `scripts/smoke.sh` | publish to a throwaway local database and run the engine for 75 s without keys |

One `AI_GATEWAY_API_KEY` is enough: Vercel AI Gateway serves Jev, Gemini,
embeddings and any second model family. Without any model key the engine
still ingests news, streams prices, fires heuristic reflexes, writes graph
memory and forecasts price paths — the swarm and supervisor stay idle.

Deploying to your own Vercel + Modal + SpacetimeDB accounts:
[docs/DEPLOY.md](docs/DEPLOY.md).

## Safety model

- **Paper by default.** Paper fills walk the real order book and pay the real
  taker fee (`shares × rate × p(1−p)`); maker orders fill only when the market
  trades through them.
- **Live needs three keys:** `MIDAS_LIVE_TRADING=true`, an admin approval per
  session, and the readiness gate (≥300 resolved markets where the model
  beats the market price at 95% confidence, counted by market, event and day;
  a calibration test shown by interval: bias within ±6 points, slope within
  0.65–1.54; paper PnL 95% CI > 0) — plus per-order and per-session USD
  caps. Expect 600–1,000 resolved markets before a good forecaster passes.
  Trades on a single headline need a positive paper record of their own.
  Live sessions never execute baskets, never run carry, and rest orders only
  once three conditions hold in the ledger (none does yet). The live client books fills only from venue trade records; it has
  **not** been run against a real account.
- **Capital budgets per strategy** (`session.strategyCaps`): new sessions get
  20% reaction, 20% value, 10% arb, 10% carry.
- **Roles.** Every reducer checks the caller's role; owner data is visible
  only to its owner, admins and the engine. Signals, forecasts, agents,
  opportunities and LLM usage are readable by anyone who knows the database.
- **Money rules are code.** Limits, breakers and gates live in
  `packages/core/src/risk.ts` and `apps/engine/src/trade/`; no prompt, agent
  or evolution step can change them.
- **Global halt** from the UI, Telegram (`/halt`), MCP or `POST /api/halt`.
  Engaging it is open to every channel; **releasing it needs an admin** (the
  Command page, or `MIDAS_ADMIN_TOKEN`).

## Tests

```bash
npm test          # core math + engine + web record page (1,000+ tests)
npm run typecheck
python -m pytest modal                     # intel service math and the band tests
cd apps/engine && npx vitest run --config test/stdb/vitest.config.ts   # reducers on a real server (spacetime 2.10.1 + faketime)
scripts/smoke.sh                           # 75 s engine run, no keys
```

## License

Not yet chosen — see the pull request that introduced this code.

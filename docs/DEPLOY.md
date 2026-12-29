# Deploy MIDAS on your own accounts

Target: **SpacetimeDB Maincloud** (state) + **Modal** (engine and GPU models)
+ **Vercel** (static UI). Everything runs on your accounts with your keys.
Paper trading needs no wallet.

## 0. Prerequisites

```bash
curl -sSf https://install.spacetimedb.com | sh   # SpacetimeDB CLI — use 2.10.1, the version in spacetimedb/package.json;
                                                  # a newer CLI generates different bindings
pip install modal && modal token new             # Modal CLI
npm install                                       # Node ≥ 22.4
```

## 1. Database — SpacetimeDB Maincloud

```bash
spacetime login
spacetime publish <your-db-name> --module-path spacetimedb --server maincloud --yes
npm run stdb:generate          # only if you changed the module
```

**The login that publishes becomes the first admin**, so don't publish with
a throwaway login. Nobody else has a role until an admin grants one: an
identity without a role is refused by every reducer and sees the owner tables
(sessions, positions, orders, equity…) as empty. Signals, forecasts, agents,
`opportunity`, shadow quotes and `llm_usage` are still readable by anyone who
knows the database name, so treat the name as private.

## 2. Engine identity

The engine needs a stable SpacetimeDB identity (it holds the `engine` role;
Modal containers have no persistent disk):

```bash
MIDAS_STDB_URI=wss://maincloud.spacetimedb.com MIDAS_STDB_DB=<your-db-name> npm run engine:token
# prints identity + MIDAS_STDB_TOKEN=…  (keep it secret)
```

The engine cannot give itself a role. Started without one (the engine,
`seed:import` or `engine:token`), it stops and prints its identity and the
command that grants it; run that as the publisher, then start it again:

```bash
spacetime call --server maincloud <your-db-name> grant_operator '"0x<identity>"' '"engine"'
```

The role stays with the token (`MIDAS_STDB_TOKEN` or the token file).

## 3. Models and engine — Modal

See `modal/README.md` for every option. In short:

```bash
# GPU models (scale to zero): TimesFM 2.5 + Laya with a Jev-compatible /v1/systemone
modal secret create midas-intel MIDAS_MODAL_TOKEN="$(openssl rand -hex 32)"
modal deploy modal/midas_intel.py        # → https://<workspace>--midas-intel-api.modal.run

# the engine (always-on Node container, control API on :8080).
# AI_GATEWAY_API_KEY alone covers Gemini, Jev, embeddings and alt models;
# or set GEMINI_API_KEY (+ TYPESAFE_API_KEY for Jev) instead.
modal secret create midas-engine \
  MIDAS_STDB_URI=wss://maincloud.spacetimedb.com MIDAS_STDB_DB=<your-db-name> MIDAS_STDB_TOKEN=<from step 2> \
  AI_GATEWAY_API_KEY=<key> \
  MIDAS_MODAL_URL=<intel url> MIDAS_MODAL_TOKEN=<intel token> \
  MIDAS_CONTROL_TOKEN="$(openssl rand -hex 32)" \
  TELEGRAM_BOT_TOKEN=<optional> TELEGRAM_ALLOWED_CHATS=<optional>
modal deploy modal/engine_app.py         # → https://<workspace>--midas-engine-engine-serve.modal.run
```

### Model access: one key through Vercel AI Gateway

With only `AI_GATEWAY_API_KEY` (create it under **AI Gateway → API keys** in
the Vercel dashboard) the engine reaches everything through
`https://ai-gateway.vercel.sh`:

| | via the gateway |
|---|---|
| System 1 | **Jev** as `typesafe-ai/jev` on the TypeSafe-compatible `/typesafe/v1/systemone` |
| Swarm, triage, critic, wiki | `google/gemini-3.8-flash` · `google/gemini-3.5-flash-lite` (exact `thinkingLevel` passed through) |
| Pro supervisor, evolution, coach | `google/gemini-3.1-pro-preview`; the supervisor gets a server-side web search tool (`MIDAS_GATEWAY_SEARCH`, default Perplexity) in place of Google Search grounding |
| Embeddings | `google/gemini-embedding-2` at 768 dimensions |
| Second model family | one swarm member on `openai/gpt-6.1-terra`; name other gateway ids in `MIDAS_ALT_MODELS` to give them every other seat, or `none` for Gemini only |

Spend and traces show up in the Vercel dashboard, and the engine records the
gateway's billed cost per call in `llm_usage`. When `GEMINI_API_KEY` is also
set the engine calls Gemini directly and keeps the gateway for Jev and alt
models; `MIDAS_GEMINI_VIA=gateway` sends Gemini through the gateway anyway.

Scale out ledger workers with the `worker` function described in
`modal/README.md` (`MIDAS_ROLE=worker`); they pull from the same SpacetimeDB
ledger, so no coordination is needed.

## 4. UI — Vercel

Import the repository in Vercel with:

- Root directory: `apps/web` (framework: Next.js; output is a static export)
- Install command: `cd ../.. && npm install`
- Build command: `npm run build`
- Environment:
  - `NEXT_PUBLIC_STDB_URI=wss://maincloud.spacetimedb.com`
  - `NEXT_PUBLIC_STDB_DB=<your-db-name>`
  - `NEXT_PUBLIC_ENGINE_URL=<engine url>` (optional)

Open the site → **Settings → Operators**. A browser without a role shows its
identity and the `grant_operator` command with `"admin"` filled in; run it as
the publisher and the role arrives without a reload. Grant everyone else in
that card — `member` (own sessions only), `engine` or `admin` — and remove
access with **Revoke** (or `spacetime call … revoke_operator '"0x…"'`).

Check a deployment from outside:
`cd apps/engine && node --import tsx src/access-check.ts` connects as a
stranger, calls every reducer, subscribes to every table and exits 1 on any
leak. (Run on a local 2.10.1 server on 2026-12-21; Maincloud was not tested.)

### Upgrading a database published before the wave

1. With the **old** code: `npm run record:export -- out/record.json`. The file
   holds positions and owner identities — do not commit it.
2. `spacetime sql <db> "DELETE FROM operator_request"` — that table is
   removed, and the publish is refused while it has rows.
3. Publish with `--delete-data=never`: the wave's schema migrates in place
   (new tables, new last columns with defaults; measured on a local 2.10.1
   server, 2026-12-21). Clients are disconnected once; the engine exits and
   its supervisor restarts it. Only if the publish is refused: publish with
   `--delete-data=always`, then `npm run record:import -- out/record.json`
   **before the engine starts** — it exits non-zero if any row is missing or
   different, and live sessions need admin approval again.
4. Look at who is admin: `spacetime sql <db> "SELECT identity, role FROM operator"`.
   Before this change the first visitor could take the role; revoke anyone
   you don't know. If the publisher is not admin:
   `spacetime sql <db> "INSERT INTO operator_invite (identity, role) VALUES (0x<publisher identity>, 'admin')"`
   (only the database owner can write that table; the role arrives with that
   identity's next connection).
5. Identities that ran their own sessions without a role now need `member`.
6. Sessions created before the wave have no per-strategy caps (`strategyCaps`
   is empty = no budget). New sessions get 20/20/10/10.
7. `npm run backtest -- carry` once, so carry trades on a measured edge
   instead of the 0.005 default.

## 5. First session

**New session** → bankroll, risk preset, markets (search Polymarket), thesis
and sources, intelligence budget → **Launch**. The onboarding also offers the
seed folder as a `.zip`; `npm run seed:import -- <folder>` recreates a session
from it.

## 6. Talking to it

- Telegram: `/status`, `/pause 3`, `/kill 3`, `/halt`, `/news <headline>`.
  Commands that write need `MIDAS_CONTROL_TOKEN` to be set on the engine.
  There is no `/unhalt`: a halt is released by an admin only.
- A daily digest of the report goes to every configured alert channel from
  `MIDAS_DIGEST_UTC_HOUR` (default 7; `-1` turns it off).
- HTTP (`Authorization: Bearer $MIDAS_CONTROL_TOKEN`):

  ```bash
  curl -H "Authorization: Bearer $T" $ENGINE/api/status
  curl -X POST -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
       $ENGINE/api/news -d '{"title":"…","summary":"…","url":"…","source":"desk"}'
  curl -X POST -H "Authorization: Bearer $T" $ENGINE/api/halt -d '{"on":true}'
  curl -H "Authorization: Bearer $T" $ENGINE/api/report        # the typed results report
  # releasing a halt needs the separate admin token:
  curl -X POST -H "Authorization: Bearer $MIDAS_ADMIN_TOKEN" $ENGINE/api/halt -d '{"on":false}'
  ```

- Webhooks out: `DISCORD_WEBHOOK_URL`, `SLACK_WEBHOOK_URL`, `MIDAS_WEBHOOKS`.
- MCP (Claude Code or any MCP client operates MIDAS as tools — status, push
  news, pause/kill sessions, engage the global halt; it cannot release one):

  ```bash
  claude mcp add midas -e MIDAS_ENGINE_URL=$ENGINE -e MIDAS_CONTROL_TOKEN=$T \
    -- npm run --silent mcp -w @midas/engine
  ```

## 7. Going live (real money) — deliberately hard

0. **Not yet verified with a real account.** The live client (start-up
   recovery, the user channel, fill reconciliation) was built from the docs
   and SDK 1.2.0 and tested against a faked venue only. Before any real use,
   place one small real order by hand and compare wallet, venue trade record
   and ledger. The live wallet must hold nothing but MIDAS positions.
1. Run paper sessions until the readiness card (`/record`) is green: ≥300
   resolved markets on which the model beats the market price sampled at
   forecast time, a calibration test (the whole interval of the bias within
   ±6 points and of the slope within 0.65–1.54, error beyond noise ≤ 0.04;
   `docs/research/2026-12-29-calibration-gate.md`), and paper PnL whose 95%
   interval lies above zero. Forecasts and trades must each come from ≥20
   events and ≥5 days, and every interval is the widest of resampling
   markets, events and days. Expect 600–1,000 markets, not 300, before a
   well-calibrated forecaster passes reliably. (The engine enforces this unless `MIDAS_LIVE_REQUIRE_READINESS=false`.)
2. Add to the `midas-engine` secret: `MIDAS_LIVE_TRADING=true`,
   `POLYMARKET_PRIVATE_KEY`, `POLYMARKET_FUNDER`,
   `POLYMARKET_SIGNATURE_TYPE` (3 for deposit wallets created since
   2026-05-04), and caps `MIDAS_LIVE_MAX_ORDER_USD`,
   `MIDAS_LIVE_MAX_BANKROLL_USD`.
3. Switch the session to live in the UI; an admin approves it.
4. Keep the halt switch within reach (UI, Telegram `/halt`, `POST /api/halt`).
5. Live fills are booked only from the venue's trade records
   (`MIDAS_LIVE_RECONCILE_SEC`, default 30). A session paused with
   `reconcile: …` means wallet and ledger disagree: a person compares them
   before resuming. Live orders never rest unless the owner sets
   `MIDAS_LIVE_RESTING_ORDERS=true`; while `MIDAS_LIVE_TRADING` is off a live
   session's SELLs are refused too, so switch a session back to paper or
   close its positions at the venue before turning the flag off.

Prediction-market trading carries a real risk of loss, and venues restrict
access by jurisdiction — check that you are allowed to trade before enabling
live mode. Use the Manifold adapter (`MANIFOLD_API_KEY`, play money) to
exercise the live order path without real money.

## Local development

```bash
spacetime start                                   # local server on :3000
npm run stdb:publish:local && npm run stdb:generate
cp .env.example .env                              # add GEMINI_API_KEY or AI_GATEWAY_API_KEY
npm run seed:import -- seeds/example-macro-geopolitics   # first run prints the grant_operator command; run it, repeat
npm run engine                                    # engine + control API on :8080
npm run web                                       # UI on :3001
MIDAS_MODAL_TOKEN=dev python modal/serve_local.py # optional: TimesFM + Laya locally
```

No keys yet? `node apps/engine/scripts/mock-gemini.mjs` serves canned,
schema-shaped answers for both the Gemini API and the AI Gateway endpoints.
Start the engine with `GEMINI_API_KEY=mock MIDAS_GEMINI_BASE_URL=http://127.0.0.1:8799`
(direct) or `AI_GATEWAY_API_KEY=mock MIDAS_GATEWAY_URL=http://127.0.0.1:8799`
(gateway), push a headline through `/api/news`, and watch the whole path
(triage → reflexes → swarm → Pro → decide → paper fill) run;
`curl localhost:8799/__requests` shows what the engine sent. Paper sessions only.

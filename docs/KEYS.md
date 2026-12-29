# Keys: what each one makes possible

MIDAS runs without any of these. Each missing key leaves something unverified,
listed here. Set keys as environment secrets of the deployment, never in the
repository, an issue or a chat. `npm run keys:check` says which are set and
whether each service accepts its key; it makes one free read per service and
prints no key.

| Variable | Without it | With it, still to be verified |
|---|---|---|
| `GEMINI_API_KEY` or `AI_GATEWAY_API_KEY` | No swarm, supervisor, wiki, evolution or coach; triage uses the heuristic reflexes | The swarm's forecasts and their cost, prefix caching, the coach's rewrites |
| `AI_GATEWAY_API_KEY`, `TYPESAFE_API_KEY` or `OPENROUTER_API_KEY` | Reflexes answer from word rules | Jev's answers and latency; image input (also needs `MIDAS_JEV_VISION_MODELS`) |
| `ALPACA_API_KEY_ID`, `ALPACA_API_SECRET_KEY` (**paper** account) | No daily bars, so no equity signal is formed or scored | Price history (`npm run equities:check`), both equity backtests (`npm run backtest -- equity-supply`, `equity-ipo`), and orders on the paper account with `MIDAS_EQUITY_PAPER_ORDERS=true` |
| `MIDAS_SEC_USER_AGENT` (a contact, as the SEC asks) | No supplier filings are read | Customer links from current filings; `equity-supply` |
| `TELEGRAM_BOT_TOKEN` | No Telegram alerts or commands | Delivery to your chat |
| `POLYMARKET_PRIVATE_KEY`, `POLYMARKET_FUNDER` | No live trading | Everything about live orders and fills. **Leave unset until the paper record opens the live gate.** |

Alpaca is the broker for equities, on its paper endpoint only. There is no live
equities path.

// Engine configuration — every knob comes from the environment (see
// .env.example at the repo root). Secrets never touch SpacetimeDB.
import os from 'node:os';

function str(name: string, dflt = ''): string {
  const v = process.env[name];
  return v === undefined || v === '' ? dflt : v;
}

function num(name: string, dflt: number): number {
  const v = process.env[name];
  if (v === undefined || v === '') return dflt;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`env ${name} must be a number, got "${v}"`);
  return n;
}

function bool(name: string, dflt: boolean): boolean {
  const v = process.env[name];
  if (v === undefined || v === '') return dflt;
  const s = v.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  // a typo must not quietly switch a safety flag off
  throw new Error(`env ${name} must be true or false, got "${v}"`);
}

function list(name: string, dflt: string[]): string[] {
  const v = process.env[name];
  if (!v) return dflt;
  return v
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
}

export const config = {
  version: '0.1.0',
  workerId: str('MIDAS_WORKER_ID', `${os.hostname()}-${process.pid}`),
  // 'all' = leader loops + task workers; 'leader' = ingest/markets/scheduler/portfolio
  // only; 'worker' = ledger task execution only (scale these horizontally on Modal)
  role: (['all', 'leader', 'worker'].includes(str('MIDAS_ROLE', 'all')) ? str('MIDAS_ROLE', 'all') : 'all') as
    | 'all'
    | 'leader'
    | 'worker',

  stdb: {
    uri: str('MIDAS_STDB_URI', 'ws://127.0.0.1:3000'),
    database: str('MIDAS_STDB_DB', 'midas'),
    // On Modal set MIDAS_STDB_TOKEN (a stable identity across container restarts);
    // locally the token is persisted to a file after the first connect.
    token: str('MIDAS_STDB_TOKEN'),
    tokenFile: str('MIDAS_STDB_TOKEN_FILE', '.midas-engine-token'),
  },

  gemini: {
    apiKey: str('GEMINI_API_KEY', str('GOOGLE_API_KEY')),
    // optional: point the native Gemini client at a proxy (or a local mock in tests)
    baseUrl: str('MIDAS_GEMINI_BASE_URL'),
    // how Gemini is reached: 'auto' = GEMINI_API_KEY if set, else Vercel AI
    // Gateway; 'direct' or 'gateway' force one
    via: str('MIDAS_GEMINI_VIA', 'auto') as 'auto' | 'direct' | 'gateway',
    // Model ids move fast; override without code changes.
    flash: str('MIDAS_GEMINI_FLASH', 'gemini-3.8-flash'),
    flashLite: str('MIDAS_GEMINI_FLASH_LITE', 'gemini-3.5-flash-lite'),
    pro: str('MIDAS_GEMINI_PRO', 'gemini-3.1-pro-preview'),
    embed: str('MIDAS_GEMINI_EMBED', 'gemini-embedding-2'),
    embedDims: num('MIDAS_GEMINI_EMBED_DIMS', 768),
    // USD per 1M tokens (input, cached input, output) — keep in sync with Google's pricing page.
    price: {
      // the list price from 2027-01-01; the promotion at half of it ends 2026-12-31,
      // and a budget that counts too much for two days beats one that counts half after them
      flash: [num('MIDAS_PRICE_FLASH_IN', 1.5), num('MIDAS_PRICE_FLASH_CACHED', 0.15), num('MIDAS_PRICE_FLASH_OUT', 7.5)],
      flashLite: [num('MIDAS_PRICE_LITE_IN', 0.3), num('MIDAS_PRICE_LITE_CACHED', 0.03), num('MIDAS_PRICE_LITE_OUT', 2.5)],
      pro: [num('MIDAS_PRICE_PRO_IN', 2), num('MIDAS_PRICE_PRO_CACHED', 0.2), num('MIDAS_PRICE_PRO_OUT', 12)],
      embed: [num('MIDAS_PRICE_EMBED_IN', 0.2), 0, 0],
    } as Record<string, [number, number, number]>,
    // USD per Google search a grounded call runs
    groundingQueryUsd: num('MIDAS_PRICE_GROUNDING_QUERY', 0.014),
    maxConcurrent: num('MIDAS_GEMINI_CONCURRENCY', 16),
    // other model families mixed into the swarm for independent errors
    // (AI Gateway ids like anthropic/claude-sonnet-5 when AI_GATEWAY_API_KEY
    // is set, else OpenRouter ids)
    // unset with a gateway key = one member on altDefault; 'none' = Gemini only
    altModels: list('MIDAS_ALT_MODELS', []),
    // Checked 2026-12-29: listed by the gateway with structured output and low
    // reasoning effort at $1 / $5 per 1M tokens (gemini-3.8-flash: $1.50 / $7.50 from 2027-01-01),
    // and level with it on Prophet Arena (86.32 ± 0.56 against 86.37 ± 0.51).
    altDefault: 'openai/gpt-6.1-terra',
    globalDailyBudgetUsd: num('MIDAS_LLM_DAILY_BUDGET_USD', 25),
  },

  // Vercel AI Gateway: one key reaches Jev, Gemini (when there is no
  // GEMINI_API_KEY) and any other model family for the swarm, with spend and
  // traces in one dashboard.
  gateway: {
    apiKey: str('AI_GATEWAY_API_KEY'),
    baseUrl: str('MIDAS_GATEWAY_URL', 'https://ai-gateway.vercel.sh'),
    // server-side web search for grounded calls: perplexity | exa | parallel | tako | none
    search: str('MIDAS_GATEWAY_SEARCH', 'perplexity'),
  },

  // System-1 decision models (Jev / Laya). 'auto' = first configured of
  // jev → jev-gateway → jev-openrouter → laya → flash → heuristic.
  s1: {
    provider: str('MIDAS_S1_PROVIDER', 'auto'),
    // All three speak the same "System One" wire protocol (POST …/v1/systemone).
    jevApiKey: str('TYPESAFE_API_KEY'),
    jevBaseUrl: str('MIDAS_JEV_BASE_URL', 'https://api.typesafe.ai'),
    jevModel: str('MIDAS_JEV_MODEL', 'jev-latest'),
    openRouterKey: str('OPENROUTER_API_KEY'),
    openRouterJevModel: str('MIDAS_OPENROUTER_JEV_MODEL', '~typesafe/jev-latest'),
    gatewayJevModel: str('MIDAS_GATEWAY_JEV_MODEL', 'typesafe-ai/jev'),
    // self-hosted Laya: `laya-serve` or the MIDAS intel sidecar (defaults to MIDAS_MODAL_URL)
    layaBaseUrl: str('MIDAS_LAYA_URL', str('MIDAS_MODAL_URL')),
    layaApiKey: str('MIDAS_LAYA_API_KEY', str('MIDAS_MODAL_TOKEN')),
    maxConcurrent: num('MIDAS_S1_CONCURRENCY', 32),
    timeoutMs: num('MIDAS_S1_TIMEOUT_MS', 4000),
  },

  // Image input for System-1 reflexes (s1/systemone.ts). Off while the list is empty.
  s1Vision: {
    // exact model ids that may be sent images (GET https://ai-gateway.vercel.sh/v1/models, tag "vision")
    models: list('MIDAS_JEV_VISION_MODELS', []),
    maxImages: num('MIDAS_JEV_MAX_IMAGES', 2),
    maxImageBytes: num('MIDAS_JEV_MAX_IMAGE_BYTES', 2_000_000),
    // $ per 1M input tokens, used when the provider reports tokens but no cost
    jevPriceIn: num('MIDAS_JEV_PRICE_IN', 0.042),
  },

  modal: {
    url: str('MIDAS_MODAL_URL'),
    token: str('MIDAS_MODAL_TOKEN'),
    timeoutMs: num('MIDAS_MODAL_TIMEOUT_MS', 30_000),
    // candidate band = the model's width around the last price (modal/eval/PREREG-leads.md); the gate default is unchanged
    bandHybrid: bool('MIDAS_BAND_HYBRID', false),
    // a second forecaster whose bands are recorded beside TimesFM's and never set the gate, e.g. amazon/chronos-3-base; '' = none
    challenger: str('MIDAS_FORECAST_CHALLENGER'),
  },

  polymarket: {
    gammaUrl: str('MIDAS_GAMMA_URL', 'https://gamma-api.polymarket.com'),
    clobUrl: str('MIDAS_CLOB_URL', 'https://clob.polymarket.com'),
    wsUrl: str('MIDAS_CLOB_WS_URL', 'wss://ws-subscriptions-clob.polymarket.com/ws/market'),
    userWsUrl: str('MIDAS_CLOB_USER_WS_URL', 'wss://ws-subscriptions-clob.polymarket.com/ws/user'),
    dataApiUrl: str('MIDAS_DATA_API_URL', 'https://data-api.polymarket.com'),
    // fallback when a market carries no feeSchedule (Fee Structure V2 default)
    defaultFeeRate: num('MIDAS_DEFAULT_TAKER_FEE_RATE', 0.05),
  },

  // Live trading is triple-gated: this flag, a per-session admin approval in
  // SpacetimeDB, and the hard caps below. Paper trading needs none of it.
  live: {
    enabled: bool('MIDAS_LIVE_TRADING', false),
    privateKey: str('POLYMARKET_PRIVATE_KEY'),
    funder: str('POLYMARKET_FUNDER'),
    // 0 EOA, 1 POLY_PROXY, 2 POLY_GNOSIS_SAFE, 3 POLY_1271 (deposit wallet, accounts since 2026-05-04)
    signatureType: num('POLYMARKET_SIGNATURE_TYPE', 3),
    // hard research-backed gate: refuse live orders until the paper track record qualifies
    requireReadiness: bool('MIDAS_LIVE_REQUIRE_READINESS', true),
    maxOrderUsd: num('MIDAS_LIVE_MAX_ORDER_USD', 25),
    maxSessionBankrollUsd: num('MIDAS_LIVE_MAX_BANKROLL_USD', 500),
    // OWNER ONLY, leave off: one of the things a live order needs to rest on the book. Agents
    // never turn this on, and alone it does nothing: trade/resting.ts also wants its three
    // conditions met (npm run report lists them).
    restingOrders: bool('MIDAS_LIVE_RESTING_ORDERS', false),
    // how often fills, open orders and positions are read back from the venue
    reconcileSec: num('MIDAS_LIVE_RECONCILE_SEC', 30),
  },

  // Structural arbitrage (intel/arb.ts → trade/basket.ts). Paper sessions
  // execute baskets; live sessions are alerted (multi-leg live fills are manual).
  // Scanners for income that does not depend on news (intel/structural.ts).
  structural: {
    everyMin: num('MIDAS_STRUCTURAL_EVERY_MIN', 30),
    // pages of 100 markets, busiest first (0 = off)
    pages: num('MIDAS_STRUCTURAL_PAGES', 20),
    rewardTop: num('MIDAS_REWARD_TOP', 10),
    // cash per side the reward estimate assumes
    rewardBudgetUsd: num('MIDAS_REWARD_BUDGET_USD', 250),
    carryTop: num('MIDAS_CARRY_TOP', 25),
    carryBuysPerScan: num('MIDAS_CARRY_BUYS_PER_SCAN', 3),
    // how much more often than its price a 95–99¢ favourite is assumed to win
    carryEdge: num('MIDAS_CARRY_EDGE', 0.005),
  },

  // One week of counting structural violations (intel/violations.ts). Read-only;
  // it stops by itself and a longer window reopens it.
  violations: {
    // length of the window in days, from the first scan (0 = off)
    days: num('MIDAS_VIOLATION_SCAN_DAYS', 7),
  },

  // Crypto threshold markets against listed options (intel/options-implied.ts).
  // Read-only; it stops by itself once its verdict is in the trial ledger.
  optionsImplied: {
    enabled: bool('MIDAS_OPTIONS_IMPLIED', true),
    deribitUrl: str('MIDAS_DERIBIT_URL', 'https://www.deribit.com/api/v2'),
  },

  // Forward record of the long-dated YES premium (intel/premium.ts). Shadow
  // only: it writes down what NO cost and rests one hypothetical bid.
  premium: {
    everyMin: num('MIDAS_PREMIUM_EVERY_MIN', 30),
    // new markets written down per scan, one book and one price history each (0 = off)
    perScan: num('MIDAS_PREMIUM_PER_SCAN', 40),
  },

  // Equities research plane (equities/run.ts): supplier → customer links from
  // SEC filings, a rules-based IPO playbook, every signal recorded before the
  // fact and scored against realized prices. Orders go to the broker's PAPER
  // endpoint only, and only when asked for.
  equities: {
    // suppliers whose filings are read for customer links (empty = plane off)
    suppliers: list('MIDAS_EQUITY_SUPPLIERS', []),
    // SEC fair-access policy wants a contact in the User-Agent, e.g. "my-app me@example.com"
    secUserAgent: str('MIDAS_SEC_USER_AGENT'),
    ipo: bool('MIDAS_EQUITY_IPO', true),
    benchmark: str('MIDAS_EQUITY_BENCHMARK', 'SPY'),
    horizonDays: num('MIDAS_EQUITY_HORIZON_DAYS', 21),
    // notional account the shadow signals are sized against
    equityUsd: num('MIDAS_EQUITY_ACCOUNT_USD', 10_000),
    alpacaKeyId: str('ALPACA_API_KEY_ID'),
    alpacaSecretKey: str('ALPACA_API_SECRET_KEY'),
    alpacaDataUrl: str('MIDAS_ALPACA_DATA_URL', 'https://data.alpaca.markets'),
    // send each candidate to the Alpaca paper account as well as recording it
    paperOrders: bool('MIDAS_EQUITY_PAPER_ORDERS', false),
  },

  // Daily bars (equities/prices.ts). Alpaca is used whenever its keys are set.
  equityPrices: {
    // Yahoo answers without a key, but its robots.txt disallows automated access: the operator's call
    yahoo: bool('MIDAS_EQUITY_YAHOO', false),
    // a series whose last bar is older than this is refused (covers long weekends)
    maxStaleDays: num('MIDAS_EQUITY_MAX_STALE_DAYS', 6),
  },

  arb: {
    execute: bool('MIDAS_ARB_EXECUTE', true),
    everyMin: num('MIDAS_ARB_EVERY_MIN', 2),
    // beyond the watched events, scan this many of the busiest multi-outcome events (0 = watched only)
    universe: num('MIDAS_ARB_UNIVERSE', 25),
    maxLegs: num('MIDAS_ARB_MAX_LEGS', 40),
    // locked profit per $1 of payout a basket must clear after fees
    minProfitPerSet: num('MIDAS_ARB_MIN_PROFIT', 0.005),
    // annual return the locked capital must beat until resolution
    hurdleApr: num('MIDAS_ARB_HURDLE_APR', 0.15),
    // horizon assumed when an event has no end date, and days added for the resolution process
    defaultDays: num('MIDAS_ARB_DEFAULT_DAYS', 90),
    resolutionLagDays: num('MIDAS_ARB_RESOLUTION_LAG_DAYS', 2),
    // share of a session's gross-exposure budget baskets may occupy (arb-only sessions use all of it)
    grossShare: num('MIDAS_ARB_GROSS_SHARE', 0.5),
  },

  // Bidirectional connectors. Everything inbound becomes a SpacetimeDB reducer
  // call, so the UI, Telegram, webhooks and agents share one audit trail.
  connectors: {
    httpPort: num('MIDAS_HTTP_PORT', num('PORT', 8080)),
    // bearer token for the engine control API (required for every write route)
    controlToken: str('MIDAS_CONTROL_TOKEN'),
    // a second secret, held by a person and never given to an agent: the only
    // thing over HTTP that can lift a global halt (unset = lift it in the UI)
    adminToken: str('MIDAS_ADMIN_TOKEN'),
    telegramToken: str('TELEGRAM_BOT_TOKEN'),
    // comma-separated chat ids allowed to command the engine
    telegramChats: list('TELEGRAM_ALLOWED_CHATS', []),
    discordWebhook: str('DISCORD_WEBHOOK_URL'),
    slackWebhook: str('SLACK_WEBHOOK_URL'),
    // generic JSON webhooks receiving every alert (comma-separated)
    webhooks: list('MIDAS_WEBHOOKS', []),
    // alert levels to push out: trade, risk, lesson, evolution, error
    alertKinds: list('MIDAS_ALERT_KINDS', ['trade', 'risk', 'error']),
  },

  venues: {
    manifoldApiKey: str('MANIFOLD_API_KEY'),
    manifoldUrl: str('MIDAS_MANIFOLD_URL', 'https://api.manifold.markets/v0'),
    kalshiUrl: str('MIDAS_KALSHI_URL', 'https://api.elections.kalshi.com/trade-api/v2'),
  },

  feeds: {
    pollSec: num('MIDAS_RSS_POLL_SEC', 30),
    extra: list('MIDAS_RSS_EXTRA', []),
    userAgent: str('MIDAS_HTTP_UA', 'Mozilla/5.0 (compatible; MIDAS/0.1; +https://github.com/waltergropius/midas)'),
    maxAgeMin: num('MIDAS_NEWS_MAX_AGE_MIN', 180),
  },

  // Requests to news feeds (feeds/rss.ts): a plain client name, with nothing that identifies the operator.
  feedHttp: {
    userAgent: str('MIDAS_HTTP_UA', 'Mozilla/5.0 (compatible; rss-reader/1.0)'),
  },

  loops: {
    heartbeatSec: num('MIDAS_HEARTBEAT_SEC', 10),
    marketRefreshSec: num('MIDAS_MARKET_REFRESH_SEC', 60),
    markSec: num('MIDAS_MARK_SEC', 20),
    forecastEveryMin: num('MIDAS_FORECAST_EVERY_MIN', 10),
    forecastHorizonSteps: num('MIDAS_FORECAST_HORIZON', 24),
    forecastStepSec: num('MIDAS_FORECAST_STEP_SEC', 300),
    scoreEverySec: num('MIDAS_SCORE_EVERY_SEC', 60),
    calibrateEveryMin: num('MIDAS_CALIBRATE_EVERY_MIN', 30),
    wikiEveryMin: num('MIDAS_WIKI_EVERY_MIN', 20),
    dreamEveryMin: num('MIDAS_DREAM_EVERY_MIN', 60),
    evolveEveryMin: num('MIDAS_EVOLVE_EVERY_MIN', 90),
    coachEveryMin: num('MIDAS_COACH_EVERY_MIN', 60),
    confirmWeightsEveryMin: num('MIDAS_CONFIRM_WEIGHTS_EVERY_MIN', 360),
    decisionScoreEveryMin: num('MIDAS_DECISION_SCORE_EVERY_MIN', 30),
  },

  // the daily report sent to the alert channels
  digest: {
    // UTC hour from which the day's digest goes out; -1 = never
    hourUtc: num('MIDAS_DIGEST_UTC_HOUR', 7),
  },

  workers: {
    // concurrency per task kind — the parallelism knob
    triage: num('MIDAS_WORKERS_TRIAGE', 4),
    swarm: num('MIDAS_WORKERS_SWARM', 6),
    deliberate: num('MIDAS_WORKERS_DELIBERATE', 2),
    decide: num('MIDAS_WORKERS_DECIDE', 4),
    background: num('MIDAS_WORKERS_BACKGROUND', 2),
    leaseSec: num('MIDAS_LEASE_SEC', 120),
  },

  intel: {
    maxActiveAgents: num('MIDAS_MAX_ACTIVE_AGENTS', 12),
    // recalibration slope applied to pooled log-odds before blending (≈1.5, refit from data)
    extremize: num('MIDAS_EXTREMIZE', 1.5),
    trim: num('MIDAS_TRIM', 0.1),
    // reflex quick-trade: act on System 1 before deliberation finishes
    reflexTrades: bool('MIDAS_REFLEX_TRADES', true),
    reflexStakeFrac: num('MIDAS_REFLEX_STAKE_FRAC', 0.25),
    // one swarm call first so the others hit Gemini's implicit prefix cache
    warmCacheFirst: bool('MIDAS_SWARM_WARM_CACHE', true),
  },

  // Search-source experiment (intel/evidence.ts): while it runs, a coin per market
  // decides between Google grounding and the gateway's search tool.
  evidence: {
    // a name starts a new experiment; empty = off. A finished one never restarts under its old name.
    experiment: str('MIDAS_EVIDENCE_EXPERIMENT'),
    days: num('MIDAS_EVIDENCE_DAYS', 60),
  },

  // Path-forecast bands as the trade gate reads them (intel/forecast.ts writes
  // one every MIDAS_FORECAST_EVERY_MIN; trade/decide.ts never waits for one).
  bands: {
    maxAgeMin: num('MIDAS_BAND_MAX_AGE_MIN', 30),
  },

  // Shadow book for liquidity rewards (intel/shadowbook.ts): hypothetical
  // quotes on the best markets of the structural scan. Never places an order.
  shadow: {
    // markets quoted at once, under every policy (0 = off)
    markets: num('MIDAS_SHADOW_MARKETS', 8),
    // cash each hypothetical bid commits, and the most one policy may hold in a market
    budgetUsd: num('MIDAS_SHADOW_BUDGET_USD', 250),
    capUsd: num('MIDAS_SHADOW_CAP_USD', 500),
    // how long the pulling policy stays out after news, and after a fast move
    newsPauseMin: num('MIDAS_SHADOW_NEWS_PAUSE_MIN', 30),
    movePauseMin: num('MIDAS_SHADOW_MOVE_PAUSE_MIN', 10),
  },

  // Order books at the moment of a decision (trade/decide.ts).
  books: {
    // a book read longer ago than this is not what the order would meet
    maxAgeMs: num('MIDAS_MAX_BOOK_AGE_MS', 5000),
  },

  // Decisions that wait for a condition to pass are made again (core/recheck.ts).
  rechecks: {
    waitMax: num('MIDAS_WAIT_MAX_RECHECKS', 2),
  },

  // Calendar of scheduled decisive events (intel/catalysts.ts).
  catalysts: {
    // 0 = off: reaction trades are then not checked against known events
    everyMin: num('MIDAS_CATALYSTS_EVERY_MIN', 360),
  },
};

export type Config = typeof config;

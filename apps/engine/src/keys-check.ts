// `npm run keys:check` — which outside services are configured, and does each
// one accept its key. One read per service that costs nothing and changes
// nothing: no model call, no order, no message. What a key makes possible is
// in docs/KEYS.md. A key is never printed: every line goes through `redact`,
// because error texts like to quote the request that failed.
import { config } from './config';
import { gatewayUrl } from './llm/gateway';
import { HttpError, withTimeout } from './util/async';
import { ALPACA_PAPER_URL } from './equities/alpaca';

const TIMEOUT_MS = 10_000;

interface Request {
  url: string;
  headers?: Record<string, string>;
}

export interface Provider {
  name: string;
  /** the variables that configure it */
  env: string;
  configured(): boolean;
  /** the harmless read, or why there is none */
  read: (() => Request) | string;
  secrets(): string[];
}

const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });

export const PROVIDERS: Provider[] = [
  {
    name: 'Gemini',
    env: 'GEMINI_API_KEY',
    configured: () => Boolean(config.gemini.apiKey),
    read: () => ({ url: `${config.gemini.baseUrl || 'https://generativelanguage.googleapis.com'}/v1beta/models?pageSize=1`, headers: { 'x-goog-api-key': config.gemini.apiKey } }),
    secrets: () => [config.gemini.apiKey],
  },
  {
    name: 'AI Gateway',
    env: 'AI_GATEWAY_API_KEY',
    configured: () => Boolean(config.gateway.apiKey),
    read: () => ({ url: gatewayUrl('/v1/credits'), headers: bearer(config.gateway.apiKey) }),
    secrets: () => [config.gateway.apiKey],
  },
  {
    name: 'TypeSafe (Jev)',
    env: 'TYPESAFE_API_KEY',
    configured: () => Boolean(config.s1.jevApiKey),
    read: () => ({ url: `${config.s1.jevBaseUrl}/v1/models`, headers: bearer(config.s1.jevApiKey) }),
    secrets: () => [config.s1.jevApiKey],
  },
  {
    name: 'OpenRouter',
    env: 'OPENROUTER_API_KEY',
    configured: () => Boolean(config.s1.openRouterKey),
    read: () => ({ url: 'https://openrouter.ai/api/v1/key', headers: bearer(config.s1.openRouterKey) }),
    secrets: () => [config.s1.openRouterKey],
  },
  {
    name: 'Alpaca (paper)',
    env: 'ALPACA_API_KEY_ID, ALPACA_API_SECRET_KEY',
    configured: () => Boolean(config.equities.alpacaKeyId && config.equities.alpacaSecretKey),
    read: () => ({ url: `${ALPACA_PAPER_URL}/v2/clock`, headers: { 'APCA-API-KEY-ID': config.equities.alpacaKeyId, 'APCA-API-SECRET-KEY': config.equities.alpacaSecretKey } }),
    secrets: () => [config.equities.alpacaKeyId, config.equities.alpacaSecretKey],
  },
  {
    name: 'SEC filings',
    env: 'MIDAS_SEC_USER_AGENT',
    configured: () => Boolean(config.equities.secUserAgent),
    read: () => ({ url: 'https://www.sec.gov/files/company_tickers.json', headers: { 'User-Agent': config.equities.secUserAgent } }),
    // a contact, not a key, but no log needs it either
    secrets: () => [config.equities.secUserAgent],
  },
  {
    name: 'Telegram',
    env: 'TELEGRAM_BOT_TOKEN',
    configured: () => Boolean(config.connectors.telegramToken),
    read: () => ({ url: `https://api.telegram.org/bot${config.connectors.telegramToken}/getMe` }),
    secrets: () => [config.connectors.telegramToken],
  },
  {
    name: 'Polymarket (live)',
    env: 'POLYMARKET_PRIVATE_KEY',
    configured: () => Boolean(config.live.privateKey),
    read: 'signing in would create an API key at the venue',
    secrets: () => [config.live.privateKey, config.live.privateKey.replace(/^0x/, '')],
  },
];

export interface CheckResult {
  name: string;
  state: 'not configured' | 'accepted' | 'refused' | 'no answer' | 'configured, not called';
  /** one line, free of keys */
  detail: string;
}

export function redact(text: string, secrets: readonly string[]): string {
  // longest first, so that no part of one is left standing
  const all = secrets.flatMap(s => [s, encodeURIComponent(s)]).filter(s => s.length > 0).sort((a, b) => b.length - a.length);
  return all.reduce((t, s) => t.replaceAll(s, '[redacted]'), text);
}

export async function checkKeys(providers: readonly Provider[] = PROVIDERS, fetchFn: typeof fetch = fetch): Promise<CheckResult[]> {
  const secrets = providers.flatMap(p => p.secrets());
  return Promise.all(
    providers.map(async (p): Promise<CheckResult> => {
      if (!p.configured()) return { name: p.name, state: 'not configured', detail: p.env };
      if (typeof p.read === 'string') return { name: p.name, state: 'configured, not called', detail: p.read };
      const { url, headers } = p.read();
      try {
        const res = await withTimeout(fetchFn(url, { headers, redirect: 'error' }), TIMEOUT_MS, p.name);
        void res.body?.cancel().catch(() => undefined);
        if (!res.ok) throw new HttpError(`HTTP ${res.status}`, res.status);
        return { name: p.name, state: 'accepted', detail: `HTTP ${res.status}` };
      } catch (err) {
        const status = err instanceof HttpError ? err.status : 0;
        const refused = status >= 400 && status < 500 && status !== 408 && status !== 429;
        return { name: p.name, state: refused ? 'refused' : 'no answer', detail: redact(String((err as Error)?.message ?? err), secrets).slice(0, 160) };
      }
    })
  );
}

async function main() {
  const results = await checkKeys();
  for (const r of results) console.log(`${r.name.padEnd(18)} ${r.state.padEnd(23)} ${r.detail}`);
  console.log('What each key makes possible: docs/KEYS.md');
  process.exitCode = results.some(r => r.state === 'refused') ? 1 : 0;
}

if (process.argv[1] && /keys-check\.ts$/.test(process.argv[1])) await main();

import { afterEach, expect, it, vi } from 'vitest';
import { config } from '../src/config';
import { checkKeys, PROVIDERS, redact } from '../src/keys-check';

const saved = structuredClone({ gemini: config.gemini, gateway: config.gateway, s1: config.s1, equities: config.equities, connectors: config.connectors, live: config.live });
const restore = () => {
  for (const [k, v] of Object.entries(saved)) Object.assign(config[k as keyof typeof saved], v);
};
afterEach(restore);

const configure = () => {
  config.gemini.apiKey = 'gem-SECRET';
  config.gateway.apiKey = 'gw-SECRET';
  config.s1.jevApiKey = 'jev-SECRET';
  config.s1.openRouterKey = 'or-SECRET';
  Object.assign(config.equities, { alpacaKeyId: 'id-SECRET', alpacaSecretKey: 'alp-SECRET', secUserAgent: 'me SECRET@example.com' });
  config.connectors.telegramToken = '12:SECRET';
  config.live.privateKey = '0xSECRET';
};
const clear = () => {
  config.gemini.apiKey = config.gateway.apiKey = config.s1.jevApiKey = config.s1.openRouterKey = config.connectors.telegramToken = config.live.privateKey = '';
  Object.assign(config.equities, { alpacaKeyId: '', alpacaSecretKey: '', secUserAgent: '' });
};

it('asks nobody without keys', async () => {
  clear();
  const fetchFn = vi.fn();
  expect((await checkKeys(PROVIDERS, fetchFn)).every(r => r.state === 'not configured')).toBe(true);
  expect(fetchFn).not.toHaveBeenCalled();
});

it('makes one read each, never an order endpoint or the live venue', async () => {
  configure();
  const asked: [string, string][] = [];
  const res = await checkKeys(PROVIDERS, (async (url: string, init?: RequestInit) => (asked.push([init?.method ?? 'GET', url]), new Response('{}'))) as typeof fetch);
  expect(res.filter(r => r.state === 'accepted')).toHaveLength(PROVIDERS.length - 1);
  expect(res.at(-1)).toMatchObject({ name: 'Polymarket (live)', state: 'configured, not called' });
  expect(asked).toHaveLength(PROVIDERS.length - 1);
  expect(asked.every(([m, u]) => m === 'GET' && !/order|polymarket/.test(u))).toBe(true);
});

it('tells a refused key from a silent service, and prints neither key nor contact', async () => {
  configure();
  const refused = await checkKeys(PROVIDERS, (async () => new Response('bad key', { status: 401 })) as typeof fetch);
  expect(refused.filter(r => r.state === 'refused')).toHaveLength(PROVIDERS.length - 1);
  // fetch errors quote the address, and Telegram's address is the key
  const silent = await checkKeys(PROVIDERS, (async (url: string, init?: RequestInit) => Promise.reject(new Error(`failed ${url} ${JSON.stringify(init?.headers)}`))) as typeof fetch);
  expect(silent.filter(r => r.state === 'no answer')).toHaveLength(PROVIDERS.length - 1);
  expect(JSON.stringify([refused, silent])).not.toContain('SECRET');
  expect(redact('a%2Bb and a+b', ['a+b'])).toBe('[redacted] and [redacted]');
});

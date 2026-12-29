// The real Gemini SDK over a stubbed network: which backend a grounded call
// takes, what comes back about its searches, and what they cost.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import plain from './fixtures/search/gateway-perplexity.json';
import grounded from './fixtures/search/gemini-grounded.json';
import { config } from '../src/config';
import { generateJson } from '../src/llm/gemini';
import { costOf } from '../src/llm/usage';

const saved = { gemini: { ...config.gemini }, gateway: { ...config.gateway } };
const asked: string[] = [];
beforeEach(() => {
  Object.assign(config.gemini, { apiKey: 'k', via: 'auto', groundingQueryUsd: 0.014 });
  Object.assign(config.gateway, { apiKey: 'v', search: 'perplexity' });
  asked.length = 0;
  vi.stubGlobal('fetch', async (url: unknown) => {
    const host = new URL(String((url as Request).url ?? url)).hostname;
    asked.push(host);
    return new Response(JSON.stringify(host.includes('vercel') ? plain : grounded), { headers: { 'content-type': 'application/json' } });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(config.gemini, saved.gemini);
  Object.assign(config.gateway, saved.gateway);
});

const call = { route: 'deliberate', tier: 'pro' as const, system: 's', prefix: 'p', schema: {} };

it('a grounded Google call reports its results and is charged for each search', async () => {
  const r = await generateJson({ ...call, search: { query: 'q' } });
  expect(r.search).toMatchObject({ source: 'gemini-grounding', queries: 2 });
  expect(r.search!.results).toHaveLength(4);
  const tokens = costOf('pro', { tokensIn: 9000, tokensOut: 300, cachedTokens: 0, thoughtTokens: 1200 });
  expect(r.costUsd).toBeCloseTo(tokens + 0.028, 10);
});

it('a call without search reports none and pays for none', async () => {
  const r = await generateJson(call);
  expect(r.search).toBeUndefined();
  expect(r.costUsd).toBeCloseTo(costOf('pro', { tokensIn: 9000, tokensOut: 300, cachedTokens: 0, thoughtTokens: 1200 }), 10);
});

it('goes direct by default and through the gateway when the experiment says so', async () => {
  await generateJson({ ...call, search: { query: 'q' } });
  const r = await generateJson({ ...call, search: { query: 'q' }, via: 'gateway' });
  expect(asked).toEqual(['generativelanguage.googleapis.com', 'ai-gateway.vercel.sh']);
  expect(r.search).toMatchObject({ source: 'perplexity', queries: 1 });
});

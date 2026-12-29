// What triage asks the model about time and what it stores: the publication
// time travels with the item, never in the cached system prompt.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const calls: { system: string; suffix: string }[] = [];
let eventTime: string | undefined;
let available = true;
vi.mock('../src/llm/gemini', () => ({
  geminiAvailable: () => available,
  embed: async () => [[1]],
  generateJson: async (c: { system: string; suffix: string }) => {
    calls.push(c);
    return { data: { items: [{ index: 0, eventType: 'court', entities: [], sentiment: 0, novelty: 1, summary: 's', links: [], eventTime }] }, model: 'm', tokensIn: 0, tokensOut: 0, cachedTokens: 0, costUsd: 0 };
  },
}));
const { triage } = await import('../src/intel/triage');

const stamp = (iso: string) => ({ microsSinceUnixEpoch: BigInt(Date.parse(iso)) * 1000n });
const PUBLISHED = '2026-12-29T15:00:00.000Z';

async function run(publishedAt = PUBLISHED) {
  const updates: any[] = [];
  const news = { id: 1n, hash: 'h', title: 'Court ruled on the tariff case', summary: '', source: 's', urgency: 0, publishedAt: stamp(publishedAt) };
  const market = { conditionId: '0xm', question: 'Will the court strike down the tariffs?', description: '', endDate: '', active: true, resolved: false };
  const ctx: any = {
    conn: {
      db: { newsItem: { hash: { find: () => news }, iter: () => [news] }, sessionMarket: { conditionId: { filter: () => [] } } },
      reducers: { updateNewsTriage: async ({ updates: us }: any) => void updates.push(...us) },
    },
    hub: { watched: () => new Set(['0xm']), market: () => market, fresh: () => true },
    reflexes: { fireMany: async () => [{ 'news.relevance': { fire: true, prob: 0.9 } }], fire: async () => ({ 'news.novelty': { fire: true, prob: 0.9 } }) },
    graph: { upsertNodes: async () => {}, upsertEdges: async () => {} },
  };
  await triage(ctx, {} as never, { hash: 'h' });
  return updates[0];
}

beforeEach(() => {
  calls.length = 0;
  available = true;
  eventTime = '';
});

describe('event time in triage', () => {
  it('stores when the thing happened', async () => {
    eventTime = '2026-12-29T09:00:00Z';
    expect((await run()).eventMs).toBe(Date.parse(eventTime));
  });

  it('stores 0 when the text does not say, the model leaves the field out, or there is no model', async () => {
    expect((await run()).eventMs).toBe(0);
    eventTime = undefined;
    expect((await run()).eventMs).toBe(0);
    available = false;
    expect((await run()).eventMs).toBe(0);
  });

  it('gives the publication time with the item and keeps the system prompt the same', async () => {
    await run();
    await run('2026-12-28T10:00:00.000Z');
    // the time is ours and stays outside the marks around the source's text
    expect(calls[0].suffix).toMatch(/\[0\] \(published 2026-12-29T15:00:00\.000Z\)\n<<<SOURCE[^]*Court ruled/);
    expect(calls[1].suffix).toContain('(published 2026-12-28T10:00:00.000Z)');
    expect(calls[1].system).toBe(calls[0].system);
    expect(calls[0].system).not.toMatch(/20\d\d-\d\d/);
  });
});

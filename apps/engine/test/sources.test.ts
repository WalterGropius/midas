// The supervisor's claim about its primary source, from the provider's response
// to the decision. The fixtures follow the providers' documentation; they are
// not recordings (see fixtures/search/README.md).
import { afterEach, describe, expect, it, vi } from 'vitest';
import annotated from './fixtures/search/gateway-annotations.json';
import plain from './fixtures/search/gateway-perplexity.json';
import grounded from './fixtures/search/gemini-grounded.json';
import { deliberate, judgeSources } from '../src/intel/deliberate';
import { gatewayJson } from '../src/llm/gateway';
import type { JsonCall } from '../src/llm/gemini';
import { extractJson } from '../src/llm/json';
import type { DeliberateOut } from '../src/llm/prompts';
import { googleOutcome, type SearchOutcome } from '../src/llm/search';
import { decide } from '../src/trade/decide';
import { tsFromMs } from '../src/util/time';
import { decideCtx, payload, task } from './helpers/decide-ctx';
import { intelCtx } from './helpers/intel-ctx';

const supervisor = vi.hoisted(() => ({ calls: [] as JsonCall[], data: {} as unknown, search: undefined as unknown }));
vi.mock('../src/llm/gemini', () => ({
  generateJson: async (call: JsonCall) => {
    supervisor.calls.push(call);
    const spent = { model: 'fake', tokensIn: 1, tokensOut: 1, cachedTokens: 0, costUsd: 0.02, latencyMs: 1 };
    return call.route === 'critic' ? { ...spent, data: { flaws: [], probAdjustment: 0, severity: 0 } } : { ...spent, data: supervisor.data, search: supervisor.search };
  },
}));
afterEach(() => vi.unstubAllGlobals());

const HEADLINE = 'https://www.example-news.com/fed';
const answerOf = (text: string) => extractJson(text) as DeliberateOut;
const viaGateway = async (body: unknown) => {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body)));
  return gatewayJson<DeliberateOut>({ route: 'deliberate', model: 'google/x', system: 's', prefix: 'p', schema: {}, search: { query: 'q' } });
};

describe('what the search returned', () => {
  it('direct Gemini: publishers are known, pages are not', () => {
    const s = googleOutcome(grounded);
    expect(s).toMatchObject({ source: 'gemini-grounding', queries: 2 });
    expect(s.results.map(r => r.site)).toEqual(['federalreserve.gov', 'reuters.com', 'reuters.com', 'apnews.com']);
    // so the claimed page is not confirmed, and the count is of publishers
    expect(judgeSources(answerOf(grounded.candidates[0].content.parts[0].text), s.results, HEADLINE)).toMatchObject({ primarySource: false, contradictedBy: undefined, sourceCount: 3 });
    expect(googleOutcome({ candidates: [{}] })).toEqual({ source: 'gemini-grounding', results: [], queries: 0 });
  });
  it('gateway: no results come back, so nothing is confirmed', async () => {
    const r = await viaGateway(plain);
    expect(r.search).toEqual({ source: 'perplexity', results: [], queries: 1 });
    expect(r.costUsd).toBeCloseTo(0.0432, 10);
    expect(judgeSources(r.data, r.search!.results, HEADLINE)).toMatchObject({ primarySource: false, sourceCount: 0 });
  });
  it('with page addresses, the primary source is confirmed and a syndicated story counts once', async () => {
    const r = await viaGateway(annotated);
    expect(judgeSources(r.data, r.search!.results, HEADLINE)).toMatchObject({ primarySource: true, sourceCount: 2 });
  });
});

describe('the supervisor signal', () => {
  const run = async (o: { data?: Partial<DeliberateOut>; search?: SearchOutcome } = {}) => {
    const swarmSignal = { id: 7n, ref: 'sw', newsId: 1n, conditionId: '0xm', layer: 'swarm', probYes: 0.6, expectedDelta: 0.05, disagreement: 0.6, nAgents: 6 };
    const w = intelCtx({ signals: [swarmSignal], nodes: [{ id: 1n, key: 'market:0xm', kind: 'market', label: 'm', summary: '', status: 'canonical', salience: 1, mentionCount: 1, embedding: [], createdAt: tsFromMs(0), updatedAt: tsFromMs(0) }] });
    const answer = answerOf(annotated.choices[0].message.content);
    supervisor.calls = [];
    supervisor.data = { ...answer, ...o.data };
    supervisor.search = o.search ?? { source: 'perplexity', queries: 1, results: [{ url: answer.primarySource.url, title: '' }] };
    await deliberate(w.ctx, task, { signalRef: 'sw', entityKeys: [], reasons: ['edge'] });
    const signal = w.signals.find(s => s.layer === 'pro')!;
    const d = decideCtx({ signal: { layer: 'pro', confidence: signal.confidence, rationale: signal.rationale } });
    await decide(d.ctx, task, payload);
    return { ...w, signal, decision: d.decisions[0] };
  };
  const primary = answerOf(annotated.choices[0].message.content).primarySource;

  it('carries the check, the tool and the cost', async () => {
    const { signal, decision } = await run();
    expect(signal).toMatchObject({ primarySource: true, sourceCount: 1, evidenceSource: 'perplexity' });
    expect(signal.costUsd).toBeCloseTo(0.04, 10);
    expect(decision.verdict).toBe('approved');
  });
  it('a contradicting primary source stops the trade, by name', async () => {
    const contradicted = { primarySource: { ...primary, verdict: 'contradicted' as const } };
    for (const search of [undefined, googleOutcome(grounded)]) {
      const { signal, decision } = await run({ data: contradicted, search });
      expect(signal).toMatchObject({ confidence: 0, primarySource: false });
      expect(decision.verdict).toBe('rejected');
      expect(decision.codes).toContain('primary_contradicted');
      expect(decision.reasons.join()).toContain('federalreserve.gov');
    }
  });
  it('a contradiction from a page nobody returned is only an opinion', async () => {
    const { signal } = await run({ data: { primarySource: { url: 'https://invented.gov/x', publisher: '', publishedAt: '', verdict: 'contradicted' } } });
    expect(signal.confidence).toBeGreaterThan(0);
    expect(signal.rationale).not.toContain('contradicted');
  });
  it('planted instructions the supervisor reports stop the trade too', async () => {
    const { decision, nodes } = await run({ data: { injectionSuspected: true } });
    expect(decision.codes).toContain('injection_suspected');
    expect(nodes.filter(n => n.kind === 'note')).toHaveLength(0);
  });
  it("leaves a note for the market, except from Google's grounded answers", async () => {
    const kept = await run();
    expect(kept.nodes.filter(n => n.kind === 'note').map(n => n.summary)).toEqual([expect.stringContaining('Board published its statement')]);
    expect(kept.edges).toEqual([expect.objectContaining({ rel: 'note_on', weight: 0 })]);
    expect((await run({ search: googleOutcome(grounded) })).nodes.filter(n => n.kind === 'note')).toHaveLength(0);
  });
});

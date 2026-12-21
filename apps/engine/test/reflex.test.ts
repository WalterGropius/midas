// System-1 reflexes: the wire shape of image requests, the carry reflex and its
// ground truth, and the scoreboard that says whether coaching pays.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_REFLEXES } from '@midas/core';
import { config } from '../src/config';
import type { EngineCtx } from '../src/ctx';
import { HELD_OUT_UTILITY, LIVE_UTILITY, liveUtilityTrials } from '../src/learn/evolve';
import { usage } from '../src/llm/usage';
import { CARRY_REFLEX, carryOutcomes, carrySettledScore, favouredSide } from '../src/s1/carry-reflex';
import { ReflexEngine } from '../src/s1/reflexes';
import { decide, wireRequest } from '../src/s1/systemone';

const saved = { s1: { ...config.s1 }, vision: { ...config.s1Vision }, gateway: { ...config.gateway } };
beforeEach(() => {
  Object.assign(config.s1, { provider: 'auto', jevApiKey: '', openRouterKey: '', layaBaseUrl: '' });
  config.gateway.apiKey = '';
});
afterEach(() => {
  Object.assign(config.s1, saved.s1);
  Object.assign(config.s1Vision, saved.vision);
  Object.assign(config.gateway, saved.gateway);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const def = DEFAULT_REFLEXES.find(r => r.key === CARRY_REFLEX)!;
const PNG = 'iVBORw0KGgo=';
const answer = (noul: number) => ({ model: 'm-vision', answers: { q: { type: 'noul', noul } }, usage: { input_tokens: 1_000_000, output_tokens: 0 } });

function stub(responses: { status: number; body: unknown }[]) {
  const calls: { url: string; headers: Record<string, string>; body: any }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    return new Response(JSON.stringify(r.body), { status: r.status });
  });
  return calls;
}

describe('image input', () => {
  it('follows the documented request shape', () => {
    const img = { format: 'png' as const, base64: PNG };
    let n = 0;
    const w = wireRequest({ state: 'S', questions: {} }, 'm', {}, [img, img], () => `ref-${++n}`);
    expect(w.headers).toEqual({ 'TypeSafe-Danger-Zone-Images': 'true' });
    expect(w.body.assets).toEqual({ 'ref-1': { type: 'image', format: 'png', data_base64: PNG }, 'ref-2': { type: 'image', format: 'png', data_base64: PNG } });
    // an asset the state does not mention is rejected by the API
    expect(w.body.state).toBe('S\nIMAGES: ref-1 ref-2');
    expect(wireRequest({ state: { a: 1 }, questions: {} }, 'm', {}, [img], () => 'r').body.state).toEqual({ a: 1, images: ['r'] });
    expect(wireRequest({ state: 'S', questions: {} }, 'm', { q: 1 })).toEqual({ headers: {}, body: { state: 'S', model: 'm', questions: { q: 1 } } });
  });

  it('is off by default, limited when on, and costed', async () => {
    Object.assign(config.s1, { jevApiKey: 'k', jevModel: 'm-vision' });
    const cost = vi.spyOn(usage, 'recordCost');
    const req = { state: 'S', questions: { q: { def } }, images: [{ format: 'png' as const, base64: PNG }, { format: 'png' as const, base64: 'not base64!' }] };
    const calls = stub([{ status: 200, body: answer(0.2) }]);
    await decide(req);
    expect(calls[0].body.assets).toBeUndefined();
    expect(calls[0].headers['TypeSafe-Danger-Zone-Images']).toBeUndefined();
    config.s1Vision.models = ['m-vision'];
    expect((await decide(req)).answers.q.noul).toBe(0.2);
    expect(Object.keys(calls[1].body.assets)).toHaveLength(1);
    expect(calls[1].headers['TypeSafe-Danger-Zone-Images']).toBe('true');
    expect(cost).toHaveBeenLastCalledWith(expect.objectContaining({ route: 's1', model: 'jev:m-vision', tokensIn: 1_000_000, costUsd: config.s1Vision.jevPriceIn }));
    config.s1Vision.maxImageBytes = 3;
    await decide(req);
    expect(calls[2].body.assets).toBeUndefined();
  });

  it('asks again with text only when the picture is refused', async () => {
    Object.assign(config.s1, { jevApiKey: 'k', jevModel: 'm-vision' });
    config.s1Vision.models = ['m-vision'];
    const calls = stub([{ status: 400, body: { error: 'image' } }, { status: 200, body: answer(0.7) }]);
    const r = await decide({ state: 'S', questions: { q: { def } }, images: [{ format: 'png', base64: PNG }] });
    expect(r.answers.q).toMatchObject({ noul: 0.7, provider: 'jev' });
    expect(calls[1].body.assets).toBeUndefined();
  });
});

const market = { conditionId: '0xabc', question: 'Will Acme win the Springfield election?', description: 'Resolves YES if Acme is certified.', endDate: '2027-01-05', bestBid: 0.96, bestAsk: 0.98, lastPrice: 0.97 };

function engine(calibrators: Record<string, { a: number; b: number; n: number }> = {}) {
  const conn = { db: { reflex: { key: { find: () => undefined } }, calibrator: { component: { find: (c: string) => calibrators[c] } } }, reducers: { addCalibrationSamples: vi.fn(async () => {}), recordReflexStats: vi.fn(async () => {}) } };
  const reflexes = new ReflexEngine(conn as never);
  return { ctx: { reflexes } as unknown as EngineCtx, reflexes, conn };
}

describe('carry.settled', () => {
  it('answers from the heuristic when no provider is configured', async () => {
    const calls = stub([]);
    const { ctx, reflexes, conn } = engine();
    const calm = await carrySettledScore(ctx, market, ['Acme wins Springfield election by 12 points']);
    const alarm = await carrySettledScore(ctx, market, ['Rival contests Springfield election result, demands recount']);
    const other = await carrySettledScore(ctx, market, ['Court overturns fishing quota in Norway']);
    expect(calm).toBeLessThan(def.threshold);
    expect(other).toBe(calm);
    expect(alarm).toBeGreaterThanOrEqual(def.threshold);
    expect(calls).toEqual([]);
    await reflexes.flush();
    expect(conn.reducers.addCalibrationSamples).toHaveBeenCalledWith({ samples: expect.arrayContaining([expect.objectContaining({ component: 'reflex:carry.settled', refId: 'carry:YES|0xabc', outcome: undefined })]) });
  });

  it('gives no answer when there is nothing to judge', async () => {
    const { ctx } = engine();
    expect(await carrySettledScore(ctx, market, [])).toBeUndefined();
    expect(await carrySettledScore(ctx, market, ['  '])).toBeUndefined();
    expect(await carrySettledScore(ctx, { ...market, bestBid: 0.4, bestAsk: 0.42 }, ['x'])).toBeUndefined();
    expect(await carrySettledScore({ reflexes: { fire: async () => { throw new Error('down'); } } } as never, market, ['x'])).toBeUndefined();
    expect(favouredSide({ bestBid: 0.02, bestAsk: 0.04, lastPrice: 0.5 })).toBe('NO');
    expect(favouredSide({ bestBid: NaN, bestAsk: NaN, lastPrice: 0.97 })).toBe('YES');
    expect(favouredSide({ bestBid: NaN, bestAsk: NaN, lastPrice: NaN })).toBeUndefined();
  });

  it('learns from the resolution, once per market, from the earliest sample', () => {
    const s = (id: bigint, refId: string, at: bigint, outcome?: number) => ({ id, refId, outcome, createdAt: { microsSinceUnixEpoch: at } });
    const y: Record<string, number | undefined> = { a: 1, b: 0, c: 0.5, d: undefined, e: 1, f: 0 };
    const got = carryOutcomes(
      [s(2n, 'carry:YES|a', 20n), s(1n, 'carry:YES|a', 10n), s(3n, 'carry:YES|b', 1n), s(4n, 'carry:YES|c', 1n), s(5n, 'carry:NO|d', 1n), s(6n, 'carry:NO|e', 1n), s(7n, 'carry:NO|f', 1n, 0), s(8n, 'carry:NO|f', 2n), s(9n, 'news:1|a', 1n)],
      id => y[id]
    );
    expect(got).toEqual([{ sampleId: 1n, outcome: 0 }, { sampleId: 3n, outcome: 1 }, { sampleId: 6n, outcome: 1 }]);
  });

  it('keeps the selection-biased reflexes uncalibrated', () => {
    const cal = { a: 1, b: -3, n: 500 };
    const { reflexes } = engine({ 'reflex:news.relevance': cal, 'reflex:news.urgency': cal, 'reflex:carry.settled': cal });
    expect(reflexes.calibratorFor('news.relevance')).toBeUndefined();
    expect(reflexes.calibratorFor('news.urgency')).toBeUndefined();
    expect(reflexes.calibratorFor('carry.settled')).toEqual({ a: 1, b: -3 });
  });
});

describe('coach scoreboard', () => {
  const trial = (id: bigint, over = {}) => ({ id, subject: 'reflex:position.exit', metric: HELD_OUT_UTILITY, generation: 2, baselineScore: 0.1, candidateScore: 0.3, mutation: 'kept: new question', createdAt: { microsSinceUnixEpoch: 100n }, ...over });
  const live = (n: number, version: number, at: bigint, y = 1) => Array.from({ length: n }, () => ({ p: 0.9, y, version, at }));

  it('compares what was promised with what later cases earned, once', () => {
    const samples = [...live(50, 2, 50n, 0), ...live(39, 2, 200n), ...live(30, 1, 200n, 0)];
    expect(liveUtilityTrials([trial(7n)], () => samples, () => 0.6)).toEqual([]);
    const enough = [...samples, ...live(1, 2, 300n, 0), ...live(9, 2, 400n, 0)];
    const [row, ...rest] = liveUtilityTrials([trial(7n)], () => enough, () => 0.6);
    expect(rest).toEqual([]);
    // 39 hits and one false alarm among the first 40 cases after the trial
    expect(row).toMatchObject({ metric: LIVE_UTILITY, generation: 2, baselineScore: 0.3, nEval: 40, decision: 'measured' });
    expect(row.candidateScore).toBeCloseTo((39 - 0.5) / 40);
    expect(liveUtilityTrials([trial(7n), { ...trial(8n), ...row }], () => enough, () => 0.6)).toEqual([]);
  });

  it('for a rejected rewrite, follows the question that stayed', () => {
    const t = trial(9n, { generation: 1, mutation: 'reverted: worse question' });
    expect(liveUtilityTrials([t], () => live(40, 1, 200n), () => 0.6)[0]).toMatchObject({ baselineScore: 0.1, candidateScore: 1, generation: 1 });
  });
});

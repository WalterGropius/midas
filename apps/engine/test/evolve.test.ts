import { describe, expect, it, vi } from 'vitest';
import type { EngineCtx } from '../src/ctx';
import { AGENT_FAMILY, evolveAgents, replayPrefix, skillCases, splitCases } from '../src/learn/evolve';
import { generateJson } from '../src/llm/gemini';
import { agentFitness, groundTruth, skillRows } from '../src/learn/score';
import { GraphMemory } from '../src/memory/graph';
import type { Conn } from '../src/stdb';
import { READINESS_MARKET } from '../src/trade/readiness';
import { tsFromMs } from '../src/util/time';

vi.mock('../src/llm/gemini', async original => ({ ...(await original<object>()), geminiAvailable: () => true, generateJson: vi.fn() }));

// Stand-ins for the client cache: only what scoring and replay read.
const MIN = 60_000;
const DAY = 86_400_000;
const NEWS = Date.UTC(2026, 5, 10, 12);

type Row = Record<string, unknown>;
const table = (rows: Row[], keys: string[]) => ({
  iter: () => rows[Symbol.iterator](),
  count: () => BigInt(rows.length),
  ...Object.fromEntries(keys.map(k => [k, { find: (v: unknown) => rows.find(r => r[k] === v), filter: (v: unknown) => rows.filter(r => r[k] === v) }])),
});

function world(o: { signals?: Row[]; forecasts?: Row[]; prices?: Row[]; markets?: Row[]; nodes?: Row[]; edges?: Row[]; agents?: Row[] } = {}): EngineCtx {
  const markets = o.markets ?? [market('0xm')];
  const conn = {
    db: {
      signal: table(o.signals ?? [], ['id', 'ref']),
      agentForecast: table(o.forecasts ?? [], ['id', 'signalId']),
      calibrationSample: table(o.prices ?? [], ['component']),
      market: table(markets, ['conditionId']),
      newsItem: table([{ id: 1n, publishedAt: tsFromMs(NEWS), title: 'Minister resigns', summary: '', source: 'wire', url: '', entities: ['Minister'] }], ['id']),
      fittedParam: table([], ['key']),
      memNode: table(o.nodes ?? [], ['id', 'key']),
      memEdge: table(o.edges ?? [], ['id']),
      sessionMarket: table([{ sessionId: 1n, conditionId: '0xm', note: 'I already know how this ends' }], ['conditionId']),
      session: table([{ id: 1n, status: 'running', name: 's', thesis: '' }], ['id']),
      agent: table(o.agents ?? [], ['id', 'status']),
    },
  } as unknown as Conn;
  const hub = { market: (id: string) => markets.find(m => m.conditionId === id) };
  return { conn, hub, graph: new GraphMemory(conn) } as unknown as EngineCtx;
}

const market = (conditionId: string, o: Row = {}): Row => ({
  conditionId, eventId: `ev-${conditionId}`, question: 'Will the cabinet fall?', outcomeLabel: '', description: 'Resolves YES if…', category: 'politics',
  endDate: new Date(NEWS + 30 * DAY).toISOString(), resolved: false, outcomeYes: undefined, ...o,
});
const signal = (id: number, conditionId: string, o: Row = {}): Row => ({
  id: BigInt(id), ref: `s${id}`, newsId: 1n, conditionId, layer: 'swarm', status: 'scored', probMarket: 0.4, realizedLong: 0.1, createdAt: tsFromMs(NEWS + 2 * MIN + id), ...o,
});
const forecast = (signalId: number, agentId: number, conditionId: string, probYes: number): Row => ({ id: BigInt(signalId * 100 + agentId), signalId: BigInt(signalId), agentId: BigInt(agentId), conditionId, probYes });
const priceAt = (signalId: number, conditionId: string, prob: number): Row => ({ component: READINESS_MARKET, refId: `s${signalId}|${conditionId}`, prob });

describe('what fitness is measured on', () => {
  it('is judged against the price when the forecast was made, not the price before the news', () => {
    const ctx = world({ signals: [signal(1, '0xm')], forecasts: [forecast(1, 7, '0xm', 0.6)], prices: [priceAt(1, '0xm', 0.48)] });
    expect(skillRows(ctx)).toEqual([{ agent: '7', market: '0xm', prob: 0.6, benchmark: 0.48, y: 0.5 }]);
  });
  it('uses the resolution once there is one, and nothing before anything has happened', () => {
    const sig = signal(1, '0xm');
    expect(groundTruth(world({ markets: [market('0xm', { resolved: true, outcomeYes: 1 })] }), sig as never)).toBe(1);
    expect(groundTruth(world(), sig as never)).toBeCloseTo(0.5, 12);
    expect(groundTruth(world(), signal(1, '0xm', { status: 'open' }) as never)).toBeUndefined();
    // made three hours after the news: the two-hour price was already history
    expect(groundTruth(world(), signal(1, '0xm', { createdAt: tsFromMs(NEWS + 180 * MIN) }) as never)).toBeUndefined();
  });
  it('leaves out forecasts whose market price was never recorded', () => {
    expect(skillRows(world({ signals: [signal(1, '0xm')], forecasts: [forecast(1, 7, '0xm', 0.6)] }))).toEqual([]);
  });
  it('ten headlines on one market are one observation', () => {
    const ids = Array.from({ length: 10 }, (_, i) => i + 1);
    const agent = { id: 7n } as never;
    const ctx = world({ signals: ids.map(i => signal(i, '0xm')), forecasts: ids.map(i => forecast(i, 7, '0xm', 0.6)), prices: ids.map(i => priceAt(i, '0xm', 0.48)) });
    expect(agentFitness(ctx, [agent]).agents.get('7')!.markets).toBe(1);
    expect(skillCases(ctx)).toHaveLength(1);
    expect(skillCases(ctx)[0].signal.ref).toBe('s10');
  });
  it('holds out newer markets, and none from an event already studied', () => {
    const ids = Array.from({ length: 30 }, (_, i) => i + 1);
    const ctx = world({
      markets: ids.map(i => market(`0x${i}`, { eventId: i === 1 || i === 30 ? 'shared' : `e${i}` })),
      signals: ids.map(i => signal(i, `0x${i}`)),
      prices: ids.map(i => priceAt(i, `0x${i}`, 0.5)),
    });
    const { train, heldOut } = splitCases(ctx, skillCases(ctx));
    expect(train.map(c => c.signal.conditionId)).toEqual(ids.slice(0, 19).map(i => `0x${i}`));
    expect(heldOut.map(c => c.signal.conditionId)).toEqual(ids.slice(19, 29).map(i => `0x${i}`));
  });
});

describe('promotion of a rewritten forecaster', () => {
  /** 90 resolved markets; the rewrite is better on two out of three held-out ones, worse on the third. */
  async function trial(earlier: Row[], evolutionTrial: Row[] = []) {
    const ids = Array.from({ length: 90 }, (_, i) => i + 1);
    const agent = { id: 7n, name: 'macro', persona: 'OLD', instructions: 'old', tier: 'flash', niche: 'macro', status: 'active', generation: 0, lineageNote: '' };
    const agents: Row[] = [agent];
    const ctx = world({
      agents,
      markets: ids.map(i => market(`0x${i}`, { resolved: true, outcomeYes: 1 })),
      signals: ids.map(i => signal(i, `0x${i}`)),
      prices: ids.map(i => priceAt(i, `0x${i}`, 0.4)),
      forecasts: ids.map(i => forecast(i, 7, `0x${i}`, 0.42)),
    });
    let replayed = 0;
    vi.mocked(generateJson).mockImplementation((async (o: { route: string; suffix: string }) => {
      if (o.route === 'mutate') return { data: { persona: 'NEW', instructions: 'new', rationale: 'r' } };
      const probYes = o.suffix.includes('NEW') ? 0.42 * Math.exp(replayed++ % 3 ? 0.2 : -0.1) : 0.42;
      return { data: { probYes } };
    }) as never);
    const ledger: Row[] = [...earlier];
    const events: string[] = [];
    const db = ctx.conn.db as unknown as Record<string, unknown>;
    db.strategyTrial = table(ledger, ['id']);
    db.evolutionTrial = table(evolutionTrial, ['id']);
    Object.assign(ctx.conn, {
      reducers: {
        recordStrategyTrials: async ({ trials }: { trials: Row[] }) => void (ledger.push(...trials), events.push('counted')),
        upsertAgents: async (a: { agents: Row[] }) => void (agents.push(...a.agents.map(x => ({ ...x, id: 8n }))), events.push('promoted')),
        recordTrial: async () => void events.push('recorded'),
      },
    });
    Object.assign(ctx, { alerts: { send: async () => 0 } });
    await evolveAgents(ctx, {} as never, {} as never);
    return { row: ledger.at(-1)!, events };
  }
  const old = (n: number, o: Row = {}) => Array.from({ length: n }, (_, i) => ({ id: `t${i}`, family: AGENT_FAMILY, createdAt: tsFromMs(NEWS), ...o }));

  it('keeps a first try that is clearly better, and counts it before acting', async () => {
    const { row, events } = await trial([]);
    expect(row).toMatchObject({ family: AGENT_FAMILY, source: 'evolution', n: 30, clusters: 30, passedRaw: true, passedDeflated: true });
    expect(events).toEqual(['counted', 'promoted', 'recorded']);
  });
  it('refuses the same evidence as the two hundredth try, and still counts it', async () => {
    const { row, events } = await trial(old(200));
    expect(row).toMatchObject({ passedRaw: true, passedDeflated: false });
    expect(events).toEqual(['counted', 'recorded']);
  });
  it('pays for no try on markets an earlier one was judged on', async () => {
    const asked = async (judgedToMs: number) => {
      vi.mocked(generateJson).mockClear();
      const { events } = await trial(old(1, { detail: JSON.stringify({ about: { judgedToMs } }) }));
      return { events, calls: vi.mocked(generateJson).mock.calls.length };
    };
    expect(await asked(NEWS + 999 * DAY)).toEqual({ events: [], calls: 0 });
    expect((await asked(NEWS - 999 * DAY)).events).toContain('counted');
  });
  it('writes down how far it judged', async () => {
    expect(JSON.parse(String((await trial([])).row.detail)).about.judgedToMs).toBeGreaterThan(0);
  });
  it('counts the trials from before the ledger, but not reflex rows or replays that judged nothing', async () => {
    const before = old(200, { metric: 'log loss vs market', nEval: 30, subject: 'agent:1' });
    expect((await trial([], before)).row.passedDeflated).toBe(false);
    expect((await trial([], before.map(t => ({ ...t, nEval: 3 })))).row.passedDeflated).toBe(true);
    expect((await trial([], before.map(t => ({ ...t, metric: 'Brier (replayed)' })))).row.passedDeflated).toBe(true);
  });
});

describe('replay', () => {
  const node = (id: number, key: string, kind: string, atMs: number, o: Row = {}): Row => ({
    id: BigInt(id), key, kind, label: key, summary: '', salience: 1, mentionCount: 1, status: 'canonical', helpful: 0, harmful: 0,
    embedding: kind === 'event' ? [1, 0] : [], createdAt: tsFromMs(atMs), updatedAt: tsFromMs(atMs), ...o,
  });
  const edge = (id: number, src: number, dst: number, rel: string, atMs: number, value = 0): Row => ({
    id: BigInt(id), src: BigInt(src), dst: BigInt(dst), rel, weight: 1, value, status: 'canonical', invalidatedAt: undefined, createdAt: tsFromMs(atMs),
  });
  const past = {
    nodes: [
      node(1, 'market:0xm', 'market', NEWS - 9 * DAY),
      node(2, 'event:news-1', 'event', NEWS),
      node(3, 'event:news-0', 'event', NEWS - 5 * DAY, { label: 'Earlier resignation' }),
    ],
    edges: [edge(1, 3, 1, 'moved', NEWS - 5 * DAY, 0.04)],
  };
  const future = {
    nodes: [
      node(4, 'event:news-2', 'event', NEWS + DAY, { label: 'Cabinet falls' }),
      node(5, 'lesson:later', 'lesson', NEWS + 2 * DAY, { label: 'It fell the next day' }),
    ],
    // the reaction to the very headline being replayed, and what came after
    edges: [edge(2, 2, 1, 'moved', NEWS + 130 * MIN, 0.5), edge(3, 4, 1, 'moved', NEWS + DAY, 0.6), edge(4, 5, 1, 'lesson_for', NEWS + 2 * DAY)],
  };
  const c = { signal: signal(1, '0xm') as never, benchmark: 0.48, y: 1 };

  it('cannot see anything recorded after the news', () => {
    const then = replayPrefix(world(past), c)!;
    const now = replayPrefix(world({ nodes: [...past.nodes, ...future.nodes], edges: [...past.edges, ...future.edges] }), c)!;
    expect(then).toContain('Earlier resignation');
    expect(then).toContain('moved related markets by 4.0 points');
    expect(now).toBe(then);
  });
  it('counts the time left from the news, not from today, and shows no undated notes', () => {
    const p = replayPrefix(world({ ...past, markets: [market('0xm', { resolved: true, outcomeYes: 1 })] }), c)!;
    expect(p).toContain('(time left: 30.0 days)');
    expect(p).not.toContain('awaiting resolution');
    expect(p).not.toContain('I already know');
  });
});

describe('coach thresholds', () => {
  it('never retunes a selection-biased gate from the outcomes it let through', async () => {
    const { thresholdRetunable } = await import('../src/learn/evolve');
    expect(thresholdRetunable('news.relevance')).toBe(false);
    expect(thresholdRetunable('news.urgency')).toBe(false);
    expect(thresholdRetunable('carry.settled')).toBe(true);
  });
});

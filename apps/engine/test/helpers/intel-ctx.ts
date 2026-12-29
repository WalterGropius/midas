// An in-memory stand-in for what triage, the swarm and the supervisor read and
// write, so the real handlers run with a fake model and no database.
import { DEFAULT_INTEL } from '@midas/core';
import type { EngineCtx } from '../../src/ctx';
import { GraphMemory } from '../../src/memory/graph';
import type { Conn } from '../../src/stdb';
import { tsFromMs } from '../../src/util/time';
import { RISK } from './decide-ctx';

export type Row = Record<string, any>;

export const table = (rows: Row[], keys: string[]) => ({
  iter: () => rows[Symbol.iterator](),
  count: () => BigInt(rows.length),
  ...Object.fromEntries(keys.map(k => [k, { find: (v: unknown) => rows.find(r => r[k] === v), filter: (v: unknown) => rows.filter(r => r[k] === v) }])),
});

export function intelCtx(o: { news?: Row; market?: Row; nodes?: Row[]; edges?: Row[]; params?: Row[]; signals?: Row[]; samples?: Row[]; agents?: number } = {}) {
  const now = Date.now();
  const market: Row = {
    conditionId: '0xm', eventId: 'ev', question: 'Will the Fed cut in December?', slug: 'fed', outcomeLabel: '', description: 'Resolves YES if…', category: 'economics',
    endDate: new Date(now + 30 * 86_400_000).toISOString(), active: true, resolved: false, ...o.market,
  };
  const news: Row = {
    id: 1n, hash: 'h', source: 'wire', feed: 'wire', title: 'Fed cuts rates by a quarter point', summary: 'The vote was split.', url: 'https://www.example-news.com/fed',
    publishedAt: tsFromMs(now - 60_000), urgency: 0.5, entities: [], ...o.news,
  };
  const signals: Row[] = o.signals ?? [];
  const samples: Row[] = o.samples ?? [];
  const forecasts: Row[] = [];
  const params: Row[] = o.params ?? [];
  const trials: Row[] = [];
  const nodes: Row[] = o.nodes ?? [];
  const edges: Row[] = o.edges ?? [];
  const triaged: Row[] = [];
  const activity: Row[] = [];
  const agents = Array.from({ length: o.agents ?? 6 }, (_, i): Row => ({ id: BigInt(i + 1), name: `a${i}`, tier: 'flash', status: 'active', niche: 'general', persona: `p${i}`, instructions: `style ${i}`, weight: 1 }));
  const conn = {
    db: {
      newsItem: table([news], ['id', 'hash']),
      market: table([market], ['conditionId']),
      session: table([{ id: 1n, status: 'running', name: 's', thesis: '', risk: RISK, intel: DEFAULT_INTEL }], ['id']),
      sessionMarket: table([{ sessionId: 1n, conditionId: '0xm', note: '' }], ['conditionId', 'sessionId']),
      agent: table(agents, ['id', 'status']),
      signal: table(signals, ['id', 'ref']),
      agentForecast: table(forecasts, ['id', 'signalId']),
      calibrationSample: table(samples, ['component']),
      calibrator: table([], ['component']),
      fittedParam: table(params, ['key', 'kind']),
      strategyTrial: table(trials, ['id']),
      memNode: table(nodes, ['id', 'key']),
      memEdge: table(edges, ['id']),
    },
    reducers: {
      insertSignal: async (x: { signal: Row; forecasts: Row[] }) => void (signals.push({ id: BigInt(signals.length + 1), createdAt: tsFromMs(Date.now()), status: 'open', ...x.signal }), forecasts.push(...x.forecasts)),
      addCalibrationSamples: async (x: { samples: Row[] }) => void samples.push(...x.samples),
      updateNewsTriage: async (x: { updates: Row[] }) => void triaged.push(...x.updates),
      upsertFittedParams: async ({ rows }: { rows: Row[] }) => {
        for (const r of rows) {
          const i = params.findIndex(p => p.key === r.key);
          if (i >= 0) params[i] = r;
          else params.push(r);
        }
      },
      upsertMemNodes: async (x: { nodes: Row[] }) => void nodes.push(...x.nodes.map((n, i) => ({ id: BigInt(1000 + nodes.length + i), salience: 0, mentionCount: 1, helpful: 0, harmful: 0, createdAt: tsFromMs(Date.now()), updatedAt: tsFromMs(Date.now()), ...n }))),
      upsertMemEdges: async (x: { edges: Row[] }) => {
        const id = (key: string) => nodes.find(n => n.key === key)?.id;
        for (const e of x.edges) if (id(e.srcKey) && id(e.dstKey)) edges.push({ id: BigInt(edges.length + 1), src: id(e.srcKey), dst: id(e.dstKey), createdAt: tsFromMs(Date.now()), ...e });
      },
      recordTrial: async () => {},
      recordStrategyTrials: async (x: { trials: Row[] }) => void trials.push(...x.trials.map(t => ({ createdAt: tsFromMs(Date.now()), ...t }))),
    },
  } as unknown as Conn;
  const reflex = { prob: 0.9, fire: true, answer: { probs: { up: 0.9, down: 0.05 } } };
  const all = { 'news.relevance': reflex, 'news.direction': reflex, 'news.urgency': reflex, 'news.novelty': reflex };
  const ctx = {
    conn,
    hub: {
      market: (id: string) => (id === '0xm' ? market : undefined),
      watched: () => new Set(['0xm']),
      bars1m: () => [],
      price: () => ({ mid: 0.5, bid: 0.49, ask: 0.51 }),
      fresh: () => true,
    },
    graph: new GraphMemory(conn),
    reflexes: { fire: async () => all, fireMany: async (_k: string[], xs: unknown[]) => xs.map(() => all) },
    alerts: { send: async () => 0 },
    activity: (a: Row) => void activity.push(a),
  } as unknown as EngineCtx;
  return { ctx, news, market, signals, samples, params, trials, nodes, edges, triaged, activity };
}

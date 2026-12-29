// An in-memory stand-in for the parts of the engine context a signal decision
// touches, so the real `decide` handler runs end to end — gates, sizing, paper
// fill, booking — without a database or a venue.
import type { RiskLimits } from '@midas/core';
import type { AgentTask } from '@midas/stdb-bindings/types';

export const RISK: RiskLimits = {
  kellyFraction: 0.25,
  maxPositionPct: 0.03,
  maxGrossExposurePct: 0.4,
  maxDailyLossPct: 0.05,
  maxDrawdownPct: 0.15,
  minEdge: 0.02,
  maxSpread: 0.05,
  modelTrust: 0.25,
  maxOpenPositions: 15,
  strategy: 'both',
};

export const CID = '0xm';

export function decideCtx(o: { risk?: Partial<RiskLimits>; session?: Record<string, unknown>; signal?: Record<string, unknown>; positions?: any[]; orders?: any[]; fitted?: any[]; others?: { signal: Record<string, unknown>; news: Record<string, unknown> }[] } = {}) {
  const ts = { microsSinceUnixEpoch: BigInt(Date.now()) * 1000n };
  const session: any = {
    id: 1n, name: 's', status: 'running', mode: 'paper',
    cashUsd: 1000, equityUsd: 1000, peakEquityUsd: 1000, dayStartEquityUsd: 1000,
    risk: { ...RISK, ...o.risk },
    ...o.session,
  };
  // strong enough on both readings of the news to pass either playbook, with past reactions as the outside confirmation
  const signal: any = {
    id: 1n, ref: 'sig1', newsId: 1n, conditionId: CID, layer: 'pro', confidence: 0.8, disagreement: 0.1,
    probMarket: 0.5, probYes: 0.85, expectedDelta: 0.12, halfLifeMin: 60, analogCount: 3, analogMeanDelta: 0.1, primarySource: false, createdAt: ts,
    ...o.signal,
  };
  const market: any = {
    conditionId: CID, question: 'Q?', slug: 'q', eventId: '', yesTokenId: 'y', noTokenId: 'n',
    tickSize: 0.01, minOrderSize: 5, feeRate: 0, active: true, resolved: false,
    endDate: new Date(Date.now() + 30 * 86_400_000).toISOString(),
  };
  const news: any[] = [{ id: 1n, source: 'bbc', title: 'Central bank cuts its key rate by a quarter point', publishedAt: ts }, ...(o.others ?? []).map(x => ({ publishedAt: ts, ...x.news }))];
  const others: any[] = (o.others ?? []).map(x => ({ conditionId: CID, newsId: x.news.id, ...x.signal }));
  const positions: any[] = [...(o.positions ?? [])];
  const orders: any[] = [...(o.orders ?? [])];
  const decisions: any[] = [];
  const book = { bids: [{ price: 0.495, size: 5000 }], asks: [{ price: 0.505, size: 5000 }], minOrderSize: 5, tsMs: Date.now() };
  const unique = (find: (k: any) => any) => ({ find });
  const none = { filter: () => [] };
  const ctx: any = {
    conn: {
      db: {
        session: { id: unique(() => session) },
        signal: { ref: unique(k => (k === signal.ref ? signal : undefined)), conditionId: { filter: () => [signal, ...others] } },
        decision: { ref: unique(k => decisions.find(d => d.ref === k)) },
        newsItem: { id: unique(k => news.find(n => n.id === k)), iter: () => [] },
        confirmWeight: { iter: () => [] },
        backtestRun: { iter: () => [] },
        position: { sessionId: { filter: () => positions }, iter: () => positions },
        tradeOrder: { sessionId: { filter: () => orders } },
        globalFlag: { key: unique(() => undefined) },
        pathForecast: { conditionId: none },
        agentForecast: { signalId: none },
        calibrationSample: { component: none },
        fittedParam: { key: unique(k => o.fitted?.find(f => f.key === k)) },
        catalyst: { iter: () => [] },
      },
      reducers: {
        recordDecision: async ({ decision }: any) => void decisions.push(decision),
        upsertOrders: async ({ orders: os }: any) => void orders.push(...os),
        bookFill: async ({ fill: f }: any) => {
          positions.push({ conditionId: f.conditionId, outcome: f.outcome, shares: f.shares, costUsd: f.shares * f.price + f.fee, markPrice: f.price, closed: false, strategy: f.strategy });
          session.cashUsd -= f.shares * f.price + f.fee;
        },
      },
    },
    hub: {
      market: (cid: string) => (cid === CID ? market : undefined),
      freshBook: async () => book,
      observe: () => {},
      price: () => undefined,
      bars1m: () => [],
    },
    activity: () => {},
    alerts: { send: async () => {} },
  };
  return { ctx, session, signal, positions, orders, decisions };
}

export const task = {} as AgentTask;
export const payload = { signalRef: 'sig1', sessionId: '1', mode: 'signal' as const };

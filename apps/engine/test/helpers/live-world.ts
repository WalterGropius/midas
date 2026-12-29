// A live session, its ledger tables and a venue that says what the test tells
// it to: the parts trade/reconcile.ts and the live path of trade/executor.ts
// touch, with the semantics of the module's reducers.
import { vi } from 'vitest';
import type { LiveVenue, VenueOrderState, VenuePosition, VenueTrade } from '../../src/trade/reconcile';
import { tsFromMs } from '../../src/util/time';

export const T0 = Date.parse('2026-12-21T12:00:00Z');
/** the clock of both the test and the ledger */
export const clock = { now: T0 };

export function world() {
  const t = {
    session: [{ id: 1n, name: 'live one', mode: 'live', status: 'running', statusReason: '', liveApproved: true, cashUsd: 100, bankrollUsd: 100 }] as any[],
    market: [{ conditionId: '0xm', question: 'Will it?', slug: 'm', yesTokenId: 'Y', noTokenId: 'N', tickSize: 0.01, feeRate: 0.05, resolved: false, closed: false, active: true }] as any[],
    tradeOrder: [] as any[],
    venueFill: [] as any[],
    position: [] as any[],
    globalFlag: [] as any[],
    reconcileDay: [] as any[],
    shadowQuote: [] as any[],
    shadowQuoteDay: [] as any[],
  };
  const listeners: Record<string, ((ctx: unknown, a: any, b?: any) => void)[]> = {};
  /** insert a row the way another process would, with the callbacks */
  const set = (name: keyof typeof t, row: any) => {
    t[name].push(row);
    for (const f of listeners[name] ?? []) f({}, row);
  };
  const table = (name: string, rows: () => any[]) => ({
    onInsert: (f: (ctx: unknown, row: any) => void) => void (listeners[name] ??= []).push(f),
    onUpdate: () => undefined,
    iter: () => rows()[Symbol.iterator](),
    id: { find: (id: unknown) => rows().find(r => r.id === id) },
    key: { find: (key: unknown) => rows().find(r => r.key === key) },
    conditionId: { find: (id: unknown) => rows().find(r => r.conditionId === id) },
    sessionId: { filter: (id: unknown) => rows().filter(r => r.sessionId === id) },
  });
  const reducers = {
    upsertOrders: async ({ orders }: any) => {
      for (const o of orders) {
        const i = t.tradeOrder.findIndex(x => x.ref === o.ref);
        if (i >= 0) t.tradeOrder[i] = { ...t.tradeOrder[i], ...o };
        else t.tradeOrder.push({ ...o, createdAt: tsFromMs(clock.now) });
      }
    },
    bookVenueFill: async ({ key, orderRef, tradeId, fill: f }: any) => {
      if (t.venueFill.some(x => x.key === key)) return;
      const s = t.session.find(x => x.id === f.sessionId);
      const p = t.position.find(x => !x.closed && x.sessionId === f.sessionId && x.outcome === f.outcome);
      if (f.side === 'BUY') {
        if (f.shares * f.price + f.fee > s.cashUsd) throw new Error('insufficient cash');
        s.cashUsd -= f.shares * f.price + f.fee;
        if (p) p.shares += f.shares;
        else t.position.push({ sessionId: f.sessionId, conditionId: f.conditionId, outcome: f.outcome, shares: f.shares, closed: false, strategy: f.strategy });
      } else if (p) {
        s.cashUsd += f.shares * f.price - f.fee;
        p.shares -= f.shares;
        p.closed = p.shares <= 1e-6;
      }
      t.venueFill.push({ key, sessionId: f.sessionId, orderRef, tradeId, shares: f.shares, price: f.price, fee: f.fee, bookedAt: tsFromMs(clock.now) });
      const i = t.tradeOrder.findIndex(x => x.ref === orderRef);
      t.tradeOrder[i] = { ...t.tradeOrder[i], filledSize: t.tradeOrder[i].filledSize + f.shares };
    },
    setSessionStatus: vi.fn(async ({ sessionId, status, reason }: any) => {
      Object.assign(t.session.find(x => x.id === sessionId), { status, statusReason: reason });
    }),
    bookFill: vi.fn(async () => undefined),
    recordReconcileChecks: async ({ sessionId, checks, mismatches, venueFills }: any) => {
      const utcDay = Math.floor(clock.now / 86_400_000);
      const key = `${utcDay}:${sessionId}`;
      const old = t.reconcileDay.find(x => x.key === key);
      if (old) Object.assign(old, { checks: old.checks + checks, mismatches: old.mismatches + mismatches, venueFills: old.venueFills + venueFills });
      else t.reconcileDay.push({ key, sessionId, utcDay, checks, mismatches, venueFills });
    },
  };
  const alerts: string[] = [];
  const ctx = {
    conn: {
      db: Object.fromEntries(Object.keys(t).map(k => [k, table(k, () => (t as any)[k])])),
      reducers,
    },
    hub: { market: (id: string) => t.market.find(m => m.conditionId === id) },
    activity: () => undefined,
    alerts: { send: async (_k: string, text: string) => void alerts.push(text) },
  } as any;
  return { t, ctx, reducers, alerts, set };
}

/** A venue that says what the test tells it to. */
export function fakeVenue() {
  const v = {
    list: [] as VenueTrade[],
    states: new Map<string, VenueOrderState>(),
    resting: [] as VenueOrderState[],
    held: [] as VenuePosition[],
    cancelled: [] as string[],
    on: undefined as Parameters<LiveVenue['stream']>[0] | undefined,
  };
  const venue: LiveVenue = {
    id: 'polymarket',
    configured: () => true,
    status: () => ({ state: 'ready', error: '', failures: 0 }),
    trades: async after => v.list.filter(t => t.tMs >= after),
    order: async id => v.states.get(id),
    openOrders: async () => v.resting,
    positions: async () => v.held,
    cancel: async id => void v.cancelled.push(id),
    stream: on => ((v.on = on), () => undefined),
  };
  return { v, venue };
}

export const order = (o: Record<string, unknown> = {}) => ({
  ref: 'ord_1', sessionId: 1n, decisionRef: 'd', conditionId: '0xm', tokenId: 'Y', outcome: 'YES', side: 'BUY', price: 0.5, size: 20, status: 'open', mode: 'live',
  externalId: '0xo1', filledSize: 0, avgFillPrice: 0, feeUsd: 0, note: 'n', strategy: 'reaction', targetPrice: 0.7, stopPrice: 0.4, timeStopMicros: 0n, queueAhead: 0,
  createdAt: tsFromMs(T0), ...o,
});

export const trade = (id: string, shares: number, o: Partial<VenueTrade> & { price?: number; orderId?: string; maker?: boolean } = {}): VenueTrade => ({
  id, tokenId: o.tokenId ?? 'Y', side: o.side ?? 'BUY', failed: o.failed ?? false, tMs: o.tMs ?? T0,
  fills: [{ orderId: o.orderId ?? '0xo1', maker: o.maker ?? false, legs: [{ shares, price: o.price ?? 0.5 }] }],
});

export const state = (matched: number, s: VenueOrderState['state'], o: Partial<VenueOrderState> = {}): VenueOrderState => ({ id: '0xo1', tokenId: 'Y', side: 'BUY', matched, state: s, ...o });

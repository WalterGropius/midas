// A session runs the playbooks its strategy setting names and no other, and
// money already promised to resting orders is never spent twice.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scanStructural } from '../src/intel/structural';
import { strategyEnabled } from '../src/trade/account';
import { decide, restingBuys } from '../src/trade/decide';
import { polymarket } from '../src/venues/polymarket';
import { CID, decideCtx, payload, task } from './helpers/decide-ctx';

const buy = (o: Record<string, unknown> = {}) => ({ status: 'open', side: 'BUY', conditionId: CID, size: 100, filledSize: 0, price: 0.4, strategy: 'value', ...o });

describe('strategy setting', () => {
  it("'both' means every playbook, a name means only that one", () => {
    for (const id of ['reaction', 'value', 'arb']) {
      expect(strategyEnabled('both', id)).toBe(true);
      expect(strategyEnabled(id, id)).toBe(true);
      expect(strategyEnabled('carry', id)).toBe(false);
    }
  });

  it('a carry session takes no reaction or value trade from a signal that others trade', async () => {
    const other = decideCtx({ risk: { strategy: 'both' } });
    await decide(other.ctx, task, payload);
    expect(other.decisions[0].verdict).toBe('approved');

    const carry = decideCtx({ risk: { strategy: 'carry' } });
    const out = await decide(carry.ctx, task, payload);
    expect(out.result).toEqual({ skipped: 'session runs no signal strategy' });
    expect(carry.decisions).toHaveLength(0);
    expect(carry.orders).toHaveLength(0);
  });
});

describe('carry scan', () => {
  afterEach(() => vi.restoreAllMocks());

  const row = {
    id: '1', conditionId: '0xcarry', question: 'Will the ceasefire hold?', slug: 'c', clobTokenIds: '["y","n"]', outcomes: '["Yes","No"]', outcomePrices: '["0.97","0.03"]',
    active: true, closed: false, acceptingOrders: true, endDate: new Date(Date.now() + 20 * 86_400_000).toISOString(), bestBid: 0.965, bestAsk: 0.97, feeSchedule: { rate: 0 },
    volume24hr: 1000, liquidity: 1000,
  };

  async function scan(session: Record<string, unknown>, strategy: string) {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify([row]), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.spyOn(polymarket, 'getBook').mockResolvedValue({ bids: [{ price: 0.965, size: 5000 }], asks: [{ price: 0.97, size: 5000 }], tsMs: Date.now(), minOrderSize: 5 });
    const f = decideCtx({ risk: { strategy }, session });
    const rows = new Map<string, unknown>();
    f.ctx.conn.db.session.iter = () => [f.session];
    f.ctx.conn.reducers.replaceOpportunities = async () => {};
    f.ctx.conn.reducers.upsertMarkets = async ({ markets }: any) => markets.forEach((m: any) => rows.set(m.conditionId, { ...m, resolved: false }));
    f.ctx.hub.market = (cid: string) => rows.get(cid);
    try {
      await scanStructural(f.ctx, task, {});
    } finally {
      vi.unstubAllGlobals();
    }
    return f;
  }

  it('buys for a paper session that asked for carry', async () => {
    const f = await scan({}, 'carry');
    expect(f.positions).toHaveLength(1);
    expect(f.positions[0]).toMatchObject({ conditionId: '0xcarry', strategy: 'carry' });
  });

  it("buys nothing for any other strategy, 'both' included, nor for a live session", async () => {
    for (const s of ['reaction', 'value', 'arb', 'both']) expect((await scan({}, s)).orders).toHaveLength(0);
    expect((await scan({ mode: 'live' }, 'carry')).orders).toHaveLength(0);
    expect((await scan({ status: 'paused' }, 'carry')).orders).toHaveLength(0);
  });
});

describe('resting buys', () => {
  it('counts only the unfilled part of open BUY orders, per market', () => {
    const { ctx } = decideCtx({
      orders: [
        buy(),
        buy({ filledSize: 75, price: 0.8 }),
        buy({ conditionId: '0xother', size: 50, price: 0.2 }),
        buy({ side: 'SELL' }),
        buy({ status: 'filled', filledSize: 100 }),
        buy({ status: 'cancelled' }),
        // a venue can report more filled than ordered; that must not free cash
        buy({ conditionId: '0xover', filledSize: 120 }),
      ],
    });
    const r = restingBuys(ctx, 1n);
    expect(r.usd).toBeCloseTo(40 + 20 + 10, 9);
    expect(r.byMarket.get(CID)).toBeCloseTo(60, 9);
    expect(r.byMarket.get('0xother')).toBeCloseTo(10, 9);
    expect(r.byMarket.get('0xover')).toBe(0);
  });

  it('blocks a second order on the market and shrinks what other orders may spend', async () => {
    const same = decideCtx({ orders: [buy()] });
    await decide(same.ctx, task, payload);
    expect(same.decisions[0].verdict).toBe('rejected');
    expect(same.decisions[0].reasons.join(' | ')).toContain('a resting order is already working on this market');

    // $1,000 cash with $988 promised elsewhere: at most $12 is left
    const elsewhere = decideCtx({ risk: { maxGrossExposurePct: 1 }, orders: [buy({ conditionId: '0xother', size: 2470 })] });
    await decide(elsewhere.ctx, task, payload);
    expect(elsewhere.decisions[0].verdict).toBe('approved');
    expect(elsewhere.decisions[0].sizeUsd).toBeLessThanOrEqual(12 + 1e-9);

    const gross = decideCtx({ orders: [buy({ conditionId: '0xother', size: 1000 })] });
    await decide(gross.ctx, task, payload);
    expect(gross.decisions[0].verdict).toBe('rejected');
    expect(gross.decisions[0].reasons.join(' | ')).toContain('gross exposure');
  });
});

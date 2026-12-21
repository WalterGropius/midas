import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OutcomeGroup, VenueMarket } from '../src/venues';
import { polymarket } from '../src/venues/polymarket';
import { executeBasket } from '../src/trade/basket';
import { decide, openByStrategy } from '../src/trade/decide';
import { decideCtx, payload, task } from './helpers/decide-ctx';

const held = (strategy: string, usd: number, o: Record<string, unknown> = {}) => ({
  conditionId: `0x${strategy}`, outcome: 'YES', shares: usd / 0.5, markPrice: 0.5, costUsd: usd, closed: false, strategy, ...o,
});

describe('capital committed per strategy', () => {
  it('counts positions at the larger of cost and mark, and resting buys, but nothing closed or filled', () => {
    const { ctx } = decideCtx({
      positions: [held('arb', 50, { markPrice: 0.25 }), held('value', 50, { markPrice: 0.8 }), held('carry', 40, { closed: true })],
      orders: [
        { status: 'open', side: 'BUY', size: 100, filledSize: 40, price: 0.5, strategy: 'value' },
        { status: 'filled', side: 'BUY', size: 100, filledSize: 100, price: 0.5, strategy: 'value' },
        { status: 'open', side: 'SELL', size: 100, filledSize: 0, price: 0.5, strategy: 'arb' },
      ],
    });
    // a losing basket still ties up its cost; a gain uses budget; 60 shares are still working at 0.50
    expect(openByStrategy(ctx, 1n)).toEqual({ arb: 50, value: 80 + 30 });
  });
});

describe('strategy budgets in signal decisions', () => {
  const strategyCaps = [{ strategy: 'reaction', maxPct: 0.1 }];

  it('refuses a strategy at its cap with a reason that names it', async () => {
    const { ctx, decisions, orders } = decideCtx({ risk: { strategy: 'reaction' }, session: { strategyCaps }, positions: [held('reaction', 100)] });
    await decide(ctx, task, payload);
    expect(decisions).toHaveLength(1);
    expect(decisions[0].verdict).toBe('rejected');
    expect(decisions[0].reasons.join(' | ')).toContain('strategy budget: reaction');
    expect(orders).toHaveLength(0);
  });

  it('lets another strategy trade the same signal', async () => {
    const free = decideCtx({ session: { strategyCaps } });
    await decide(free.ctx, task, payload);
    expect(free.decisions[0]).toMatchObject({ verdict: 'approved', strategy: 'reaction' });
    const capped = decideCtx({ session: { strategyCaps }, positions: [held('reaction', 100)] });
    await decide(capped.ctx, task, payload);
    expect(capped.decisions[0]).toMatchObject({ verdict: 'approved', strategy: 'value' });
  });

  it('sizes into what is left of the budget', async () => {
    const { ctx, decisions } = decideCtx({ risk: { strategy: 'reaction' }, session: { strategyCaps }, positions: [held('reaction', 90)] });
    await decide(ctx, task, payload);
    expect(decisions[0].verdict).toBe('approved');
    expect(decisions[0].sizeUsd).toBeLessThanOrEqual(10 + 1e-9);
    expect(decisions[0].sizeUsd).toBeGreaterThan(0);
  });

  it('behaves as before without caps', async () => {
    const { ctx, decisions } = decideCtx({ risk: { strategy: 'reaction' }, positions: [held('reaction', 200)] });
    await decide(ctx, task, payload);
    expect(decisions[0].verdict).toBe('approved');
  });

  it('does not let one strategy add to a position owned by another that is at its cap', async () => {
    const own = held('reaction', 10, { conditionId: '0xm' });
    const { ctx, decisions } = decideCtx({ risk: { strategy: 'value' }, session: { strategyCaps }, positions: [own, held('reaction', 90)] });
    await decide(ctx, task, payload);
    expect(decisions[0].verdict).toBe('rejected');
    expect(decisions[0].reasons.join(' | ')).toContain('belongs to reaction');
  });
});

describe('strategy budgets in baskets', () => {
  afterEach(() => vi.restoreAllMocks());
  const market = (i: number, ask: number) => ({ conditionId: `0x${i}`, yesTokenId: `y${i}`, noTokenId: `n${i}`, question: `Outcome ${i}?`, slug: `o${i}`, eventId: 'ev1', feeRate: 0, minOrderSize: 5, tickSize: 0.01, active: true, bestAsk: ask, bestBid: ask - 0.02 }) as unknown as VenueMarket;
  const markets = [market(1, 0.3), market(2, 0.3), market(3, 0.35)];
  const group = { venue: 'stub', eventId: 'ev1', title: 'Three-way', markets, mutuallyExclusive: true, exhaustive: true, endDate: new Date(Date.now() + 10 * 86_400_000).toISOString(), volumeDay: 0 } as OutcomeGroup;
  const run = async (capPct: number | undefined, open: number) => {
    vi.spyOn(polymarket, 'getBook').mockImplementation(async m => ({ bids: [{ price: m.bestBid, size: 1000 }], asks: [{ price: m.bestAsk, size: 1000 }], tsMs: Date.now(), minOrderSize: 5 }));
    const f = decideCtx({ session: { strategyCaps: capPct === undefined ? [] : [{ strategy: 'arb', maxPct: capPct }] }, positions: open ? [held('arb', open)] : [] });
    const rows = new Map<string, unknown>();
    f.ctx.conn.reducers.upsertMarkets = async ({ markets: ms }: any) => ms.forEach((m: any) => rows.set(m.conditionId, { ...m, resolved: false }));
    f.ctx.hub.market = (cid: string) => rows.get(cid);
    return { r: await executeBasket(f.ctx, 1n, { group, kind: 'yes' }), f };
  };

  it('refuses at the cap and spends only the room under it', async () => {
    const full = await run(0.05, 50);
    expect(full.r.verdict).toBe('rejected');
    expect(full.r.reasons.join(' | ')).toContain('strategy budget: arb');
    expect(full.f.orders).toHaveLength(0);
    const part = await run(0.05, 35);
    expect(part.r.verdict).toBe('approved');
    expect(part.r.plan!.costUsd).toBeLessThanOrEqual(15 + 1e-9);
    const uncapped = await run(undefined, 35);
    expect(uncapped.r.plan!.costUsd).toBeGreaterThan(20);
  });
});

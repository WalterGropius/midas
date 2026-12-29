import { describe, expect, it, vi } from 'vitest';
import type { BookLevel } from '@midas/core';
import { fromGamma, groupFromGammaEvent, parsePriceHistory, polymarket } from '../src/venues/polymarket';
import { carryIdea, rewardIdea, scanGammaPage } from '../src/intel/structural';
import { findBaskets } from '../src/intel/arb';
import { executeBasket } from '../src/trade/basket';
import { STRATEGIES } from '../src/trade/strategies';
import type { Book, OutcomeGroup, Venue, VenueMarket } from '../src/venues';

const gammaMarket = (i: number, o: Record<string, unknown> = {}) => ({
  id: String(100 + i),
  conditionId: `0x${String(i).padStart(4, '0')}`,
  question: `Outcome ${i}?`,
  clobTokenIds: JSON.stringify([`y${i}`, `n${i}`]),
  outcomes: '["Yes","No"]',
  outcomePrices: '["0.3","0.7"]',
  active: true,
  closed: false,
  acceptingOrders: true,
  negRisk: true,
  endDate: `2027-01-0${i + 1}T00:00:00Z`,
  bestBid: 0.29,
  bestAsk: 0.31,
  feeSchedule: { rate: 0.01 },
  ...o,
});

describe('outcome groups from Gamma events', () => {
  it('only neg-risk events vouch for a single winner', () => {
    expect(groupFromGammaEvent({ id: '1', negRisk: false, markets: [gammaMarket(0), gammaMarket(1)] })).toBeUndefined();
    const g = groupFromGammaEvent({ id: '1', title: 'T', negRisk: true, volume24hr: 5, markets: [gammaMarket(0), gammaMarket(1), gammaMarket(2)] })!;
    expect(g.mutuallyExclusive).toBe(true);
    expect(g.exhaustive).toBe(true);
    expect(g.markets).toHaveLength(3);
    expect(g.markets[0].eventId).toBe('1');
    // capital comes back when the last outcome ends
    expect(g.endDate).toBe('2027-01-03T00:00:00.000Z');
  });

  it('is not exhaustive when something outside the tradeable list could still win', () => {
    const augmented = groupFromGammaEvent({ id: '1', negRisk: true, negRiskAugmented: true, markets: [gammaMarket(0), gammaMarket(1)] })!;
    expect(augmented.exhaustive).toBe(false);
    // a paused outcome without a clean NO might yet resolve YES
    const paused = groupFromGammaEvent({ id: '1', negRisk: true, markets: [gammaMarket(0), gammaMarket(1), gammaMarket(2, { acceptingOrders: false })] })!;
    expect(paused.exhaustive).toBe(false);
    expect(paused.markets).toHaveLength(2);
    // an outcome already resolved NO cannot win: the rest is still exhaustive
    const eliminated = groupFromGammaEvent({ id: '1', negRisk: true, markets: [gammaMarket(0), gammaMarket(1), gammaMarket(2, { closed: true, outcomePrices: '["0","1"]' })] })!;
    expect(eliminated.exhaustive).toBe(true);
    expect(eliminated.markets).toHaveLength(2);
  });

  it('drops a decided event', () => {
    expect(groupFromGammaEvent({ id: '1', negRisk: true, markets: [gammaMarket(0), gammaMarket(1, { closed: true, outcomePrices: '["1","0"]' })] })).toBeUndefined();
  });
});

// ── a three-outcome event on a stub venue ────────────────────────────────────

const market = (i: number, bid: number, ask: number): VenueMarket => ({
  conditionId: `0x${i}`,
  marketId: String(i),
  question: `Outcome ${i}?`,
  slug: `o${i}`,
  description: '',
  category: 'test',
  endDate: new Date(Date.now() + 10 * 86_400_000).toISOString(),
  yesTokenId: `y${i}`,
  noTokenId: `n${i}`,
  tickSize: 0.01,
  minOrderSize: 5,
  negRisk: true,
  eventId: 'ev1',
  negRiskMarketId: '',
  outcomeLabel: `o${i}`,
  feeRate: 0,
  active: true,
  closed: false,
  bestBid: bid,
  bestAsk: ask,
  lastPrice: (bid + ask) / 2,
  volumeDay: 0,
  liquidity: 0,
});

function groupOf(quotes: [number, number][], exhaustive = true): OutcomeGroup {
  const markets = quotes.map(([b, a], i) => market(i, b, a));
  return { venue: 'stub', eventId: 'ev1', title: 'Three-way', markets, mutuallyExclusive: true, exhaustive, endDate: markets[0].endDate, volumeDay: 0 };
}

function stubVenue(group: OutcomeGroup, depth = 1000): Venue {
  const book = (asked: VenueMarket, outcome: 'YES' | 'NO'): Book => {
    // quotes come from this venue's own state, not from the caller's copy of the market
    const m = group.markets.find(x => x.conditionId === asked.conditionId) ?? asked;
    const yes: { bids: BookLevel[]; asks: BookLevel[] } = { bids: [{ price: m.bestBid, size: depth }], asks: [{ price: m.bestAsk, size: depth }] };
    const side = outcome === 'YES' ? yes : { bids: [{ price: 1 - m.bestAsk, size: depth }], asks: [{ price: Number((1 - m.bestBid).toFixed(6)), size: depth }] };
    return { ...side, tsMs: Date.now(), minOrderSize: 5 };
  };
  return {
    id: 'stub',
    canTrade: () => false,
    owns: () => true,
    getMarkets: async () => group.markets,
    search: async () => [],
    getBook: async (m, o) => book(m, o),
    priceHistory: async () => [],
    outcomeGroup: async () => group,
    placeOrder: async () => ({ ok: false, externalId: '', status: 'rejected', filledSize: 0, avgPrice: 0 }),
    cancelOrder: async () => {},
    cancelAll: async () => {},
  };
}

describe('basket scanner', () => {
  it('finds a YES basket when the asks sum under 1, and nothing when they do not', async () => {
    const cheap = groupOf([[0.28, 0.3], [0.28, 0.3], [0.33, 0.35]]);
    const found = (await findBaskets(stubVenue(cheap), ['ev1'])).found;
    expect(found.map(f => f.kind)).toEqual(['yes']);
    expect(found[0].capacity.topCostPerSet).toBeCloseTo(0.95, 9);
    const fair = groupOf([[0.32, 0.34], [0.32, 0.34], [0.32, 0.34]]);
    expect((await findBaskets(stubVenue(fair), ['ev1'])).found).toHaveLength(0);
  });

  it('never proposes a YES basket on a set that is not exhaustive', async () => {
    const open = groupOf([[0.28, 0.3], [0.28, 0.3], [0.33, 0.35]], false);
    expect((await findBaskets(stubVenue(open), ['ev1'])).found).toHaveLength(0);
  });

  it('finds a NO basket when the YES bids sum past 1, exhaustive or not', async () => {
    const rich = groupOf([[0.42, 0.44], [0.4, 0.42], [0.25, 0.27]], false);
    const found = (await findBaskets(stubVenue(rich), ['ev1'])).found;
    expect(found.map(f => f.kind)).toEqual(['no']);
    // NO asks 0.58 + 0.60 + 0.75 = 1.93 against a payout of 2
    expect(found[0].capacity.topCostPerSet).toBeCloseTo(1.93, 9);
    expect(found[0].capacity.payoutPerSet).toBe(2);
  });
});

// ── execution against an in-memory stand-in for the SpacetimeDB cache ────────

function fakeCtx(session: Record<string, any>, opts: { halt?: boolean } = {}) {
  const markets = new Map<string, any>();
  const positions: any[] = [];
  const orders: any[] = [];
  const decisions: any[] = [];
  const alerts: string[] = [];
  const ctx: any = {
    conn: {
      db: {
        session: { id: { find: () => session } },
        position: { sessionId: { filter: () => positions } },
        tradeOrder: { sessionId: { filter: () => orders } },
        globalFlag: { key: { find: () => (opts.halt ? { value: 'true' } : undefined) } },
      },
      reducers: {
        recordDecision: async ({ decision }: any) => void decisions.push(decision),
        upsertMarkets: async ({ markets: ms }: any) => ms.forEach((m: any) => markets.set(m.conditionId, { ...m, resolved: false })),
        upsertOrders: async ({ orders: os }: any) => void orders.push(...os),
        bookFill: async ({ fill: f }: any) => {
          positions.push({ conditionId: f.conditionId, outcome: f.outcome, shares: f.shares, avgPrice: f.price, markPrice: f.price, closed: false, strategy: f.strategy });
          session.cashUsd -= f.shares * f.price + f.fee;
        },
      },
    },
    hub: { market: (cid: string) => markets.get(cid) },
    activity: () => {},
    alerts: { send: async (_k: string, text: string) => void alerts.push(text) },
  };
  return { ctx, positions, orders, decisions, alerts };
}

const paperSession = (o: Record<string, unknown> = {}) => ({
  id: 1n,
  name: 's',
  status: 'running',
  mode: 'paper',
  cashUsd: 1000,
  equityUsd: 1000,
  peakEquityUsd: 1000,
  dayStartEquityUsd: 1000,
  risk: { kellyFraction: 0.25, maxPositionPct: 0.03, maxGrossExposurePct: 0.4, maxDailyLossPct: 0.05, maxDrawdownPct: 0.15, minEdge: 0.02, maxSpread: 0.05, modelTrust: 0.25, maxOpenPositions: 15, strategy: 'both' },
  ...o,
});

describe('basket execution', () => {
  const yesGroup = () => groupOf([[0.28, 0.3], [0.28, 0.3], [0.33, 0.35]]);
  const noGroup = () => groupOf([[0.42, 0.44], [0.4, 0.42], [0.25, 0.27]], false);
  const through = (g: OutcomeGroup) => vi.spyOn(polymarket, 'getBook').mockImplementation(stubVenue(g).getBook);

  it('buys every leg in the same size and caps a YES basket at the per-position limit', async () => {
    const g = yesGroup();
    const spy = through(g);
    const s = paperSession();
    const { ctx, positions, decisions } = fakeCtx(s);
    const r = await executeBasket(ctx, 1n, { group: g, kind: 'yes' });
    spy.mockRestore();
    expect(r.verdict).toBe('approved');
    expect(positions).toHaveLength(3);
    expect(new Set(positions.map(p => p.shares)).size).toBe(1);
    expect(positions.every(p => p.outcome === 'YES' && p.strategy === 'arb')).toBe(true);
    // a broken structure would lose the whole cost, so the cost is what the 3% limit bounds
    expect(r.plan!.costUsd).toBeLessThanOrEqual(30 + 1e-9);
    expect(r.plan!.costUsd).toBeGreaterThan(29);
    expect(s.cashUsd).toBeCloseTo(1000 - r.plan!.costUsd, 6);
    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toMatchObject({ verdict: 'approved', strategy: 'arb', action: 'BUY_YES_BASKET' });
    expect(decisions[0].marketPrice).toBeCloseTo(0.95, 6);
  });

  it('caps a NO basket by what a broken structure would lose, within the arbitrage share of gross exposure', async () => {
    const g = noGroup();
    const spy = through(g);
    const { ctx, positions } = fakeCtx(paperSession());
    const r = await executeBasket(ctx, 1n, { group: g, kind: 'no' });
    spy.mockRestore();
    expect(r.verdict).toBe('approved');
    expect(positions.every(p => p.outcome === 'NO')).toBe(true);
    // two YES resolutions cost $1 a set: at most $30 of sets on a $1,000 account
    expect(r.plan!.sets).toBeLessThanOrEqual(30);
    expect(r.plan!.breakLossUsd).toBeLessThanOrEqual(30);
    // …and no more than half of the 40% gross budget
    expect(r.plan!.costUsd).toBeLessThanOrEqual(200 + 1e-9);
    expect(r.plan!.profitUsd).toBeGreaterThan(0);
  });

  it('refuses live sessions, halts and tripped breakers without placing an order', async () => {
    const g = yesGroup();
    const spy = through(g);
    for (const [session, opts, why] of [
      [paperSession({ mode: 'live' }), {}, 'live multi-leg'],
      [paperSession(), { halt: true }, 'global halt'],
      [paperSession({ status: 'paused' }), {}, 'session not running'],
      [paperSession({ equityUsd: 800 }), {}, 'circuit breaker'],
    ] as const) {
      const { ctx, positions, orders, decisions } = fakeCtx(session, opts);
      const r = await executeBasket(ctx, 1n, { group: g, kind: 'yes' });
      expect(r.verdict).toBe('rejected');
      expect(r.reasons.join(' | ')).toContain(why);
      expect(positions).toHaveLength(0);
      expect(orders).toHaveLength(0);
      expect(decisions.every(d => d.verdict === 'rejected')).toBe(true);
    }
    spy.mockRestore();
  });

  it('keeps baskets apart from markets the session already trades', async () => {
    const g = yesGroup();
    const spy = through(g);
    const held = fakeCtx(paperSession());
    held.positions.push({ conditionId: '0x1', outcome: 'YES', shares: 10, avgPrice: 0.3, markPrice: 0.3, closed: false, strategy: 'value' });
    expect((await executeBasket(held.ctx, 1n, { group: g, kind: 'yes' })).verdict).toBe('skipped');
    const resting = fakeCtx(paperSession());
    resting.orders.push({ conditionId: '0x2', status: 'open' });
    expect((await executeBasket(resting.ctx, 1n, { group: g, kind: 'yes' })).verdict).toBe('skipped');
    const optedOut = fakeCtx(paperSession({ risk: { ...paperSession().risk, strategy: 'value' } }));
    expect((await executeBasket(optedOut.ctx, 1n, { group: g, kind: 'yes' })).verdict).toBe('skipped');
    spy.mockRestore();
  });

  it('refuses a basket when one leg was priced two minutes ago', async () => {
    const g = yesGroup();
    const fresh = stubVenue(g).getBook;
    const spy = vi.spyOn(polymarket, 'getBook').mockImplementation(async (m, o) => ({ ...(await fresh(m, o)), tsMs: Date.now() - (m.conditionId === '0x1' ? 120_000 : 0) }));
    const { ctx, orders } = fakeCtx(paperSession());
    const r = await executeBasket(ctx, 1n, { group: g, kind: 'yes' });
    spy.mockRestore();
    expect(r).toMatchObject({ verdict: 'rejected', reasons: ['stale price (120s old)'] });
    expect(orders).toHaveLength(0);
  });

  it('re-prices on fresh books: a basket that has closed is not bought', async () => {
    const g = yesGroup();
    // the scanner saw 0.95; by execution time the books have moved to 1.02
    const moved = groupOf([[0.32, 0.34], [0.32, 0.34], [0.32, 0.34]]);
    const spy = vi.spyOn(polymarket, 'getBook').mockImplementation(stubVenue(moved).getBook);
    const { ctx, positions } = fakeCtx(paperSession());
    const r = await executeBasket(ctx, 1n, { group: g, kind: 'yes' });
    spy.mockRestore();
    expect(r.verdict).toBe('rejected');
    expect(positions).toHaveLength(0);
  });
});

describe('reaction strategy', () => {
  const reaction = STRATEGIES.find(s => s.id === 'reaction')!;
  const risk = paperSession().risk;
  const input = (expectedDelta: number, feeRate: number) => ({
    market: { feeRate, tickSize: 0.01, endDate: '' } as any,
    signal: { expectedDelta, probMarket: 0.5, halfLifeMin: 60, probYes: 0.5, confidence: 0.5, disagreement: 0.2 } as any,
    risk,
    mode: 'signal' as const,
    mid: 0.5,
    spread: 0.01,
    newsMs: Date.now(),
    nowMs: Date.now(),
  });

  it('charges the round trip: a move that only beats the entry fee is not an edge', () => {
    // +4 pts from 0.50 with a 5% fee: 3.5 pts over the ask, 1.25 in and 1.24 out → 1.0 pt net
    const thin = reaction.propose(input(0.04, 0.05))!;
    expect(thin.reasons.map(r => r.text).join(' ')).toContain('planned exit');
    // the same move on a fee-free market keeps its edge
    expect(reaction.propose(input(0.04, 0))!.reasons).toHaveLength(0);
    // a big enough move clears both fees
    expect(reaction.propose(input(0.08, 0.05))!.reasons).toHaveLength(0);
  });

  it('writes the exit plan in bid terms: a correct forecast reaches the target and the first mark cannot hit the stop', () => {
    const c = reaction.propose(input(0.08, 0))!;
    const entry = 0.505;
    // if the mid ends exactly at the forecast (0.58) the bid is 0.575: the target must be at or under it
    expect(c.plan.targetPrice).toBeLessThanOrEqual(0.575);
    expect(c.plan.targetPrice).toBeGreaterThan(entry);
    // the bid starts one spread under the entry (0.495): the stop sits below that
    expect(c.plan.stopPrice).toBeLessThan(0.495);
  });

  it('refuses a spread that is a large part of the predicted move', () => {
    const wide = reaction.propose({ ...input(0.04, 0), spread: 0.04 })!;
    expect(wide.reasons.map(r => r.text).join(' ')).toContain('spread');
  });

  it('sees a move that happened before the article was published', () => {
    // the signal's reference price already contains the move; the hour before does not
    const late = reaction.propose({ ...input(0.06, 0), preNewsMids: [0.45] })!;
    expect(late.reasons.map(r => r.text).join(' ')).toContain('already priced');
    expect(reaction.propose({ ...input(0.06, 0), preNewsMids: [0.5] })!.reasons).toHaveLength(0);
  });

  it('goes stale quickly: RSS is late', () => {
    const old = reaction.propose({ ...input(0.06, 0), newsMs: Date.now() - 130 * 60_000 })!;
    expect(old.reasons.map(r => r.text).join(' ')).toContain('stale');
  });
});

describe('structural scanners', () => {
  const raw = (o: Record<string, unknown> = {}) => ({
    ...gammaMarket(1, { negRisk: false }),
    endDate: new Date(Date.now() + 20 * 86_400_000).toISOString(),
    bestBid: 0.965,
    bestAsk: 0.97,
    feesEnabled: false,
    rewardsMinSize: 20,
    rewardsMaxSpread: 4.5,
    clobRewards: [{ rewardsDailyRate: 30 }, { rewardsDailyRate: 10 }],
    ...o,
  });

  it('reads the reward programme: band in price units, pools summed', () => {
    const [s] = scanGammaPage([raw()], Date.now());
    expect(s.market.rewardsMaxSpread).toBeCloseTo(0.045);
    expect(s.market.rewardsDailyRate).toBe(40);
    expect(s.market.rewardsMinSize).toBe(20);
  });

  it('proposes the favourite side as carry, and never a sports or disputed market', () => {
    const [ok] = scanGammaPage([raw()], Date.now());
    const idea = carryIdea(ok, 0.005)!;
    expect(idea.outcome).toBe('YES');
    expect(idea.ok).toBe(true);
    expect(idea.yieldAnnual).toBeGreaterThan(0.3);
    // the NO side is the favourite when YES trades near zero
    const [no] = scanGammaPage([raw({ bestBid: 0.03, bestAsk: 0.035 })], Date.now());
    expect(carryIdea(no, 0.005)!.outcome).toBe('NO');
    const [sports] = scanGammaPage([raw({ sportsMarketType: 'moneyline' })], Date.now());
    expect(carryIdea(sports, 0.005)!.ok).toBe(false);
    const [disputed] = scanGammaPage([raw({ umaResolutionStatus: 'disputed' })], Date.now());
    expect(carryIdea(disputed, 0.005)!.ok).toBe(false);
    // a mid-priced market is not a carry candidate at all
    const [mid] = scanGammaPage([raw({ bestBid: 0.5, bestAsk: 0.52 })], Date.now());
    expect(carryIdea(mid, 0.005)).toBeUndefined();
  });

  it('estimates reward income for a two-sided quote and none on a one-sided book', () => {
    const [s] = scanGammaPage([raw({ bestBid: 0.49, bestAsk: 0.51 })], Date.now());
    const book = { bids: [{ price: 0.49, size: 500 }], asks: [{ price: 0.51, size: 500 }] };
    const idea = rewardIdea(s.market, book, 250);
    expect(idea.perDayUsd).toBeGreaterThan(0);
    expect(idea.perDayUsd).toBeLessThanOrEqual(40);
    expect(idea.capitalUsd).toBeLessThanOrEqual(500);
    expect(rewardIdea(s.market, { bids: [], asks: book.asks }, 250).perDayUsd).toBe(0);
  });

  it('settles a fractional resolution only on the oracle\'s word', () => {
    const half = { closed: true, active: false, outcomePrices: '["0.5","0.5"]' };
    expect(fromGamma(raw(half))!.resolvedYes).toBeUndefined();
    expect(fromGamma(raw({ ...half, umaResolutionStatus: 'resolved' }))!.resolvedYes).toBe(0.5);
  });

  it('reads the data-API price history and drops rows that are not prices', () => {
    const rows = parsePriceHistory({ data: [{ timestamp: 100, price: 0.4 }, { timestamp: 160, price: '0.45' }, { timestamp: 220, price: 7 }, { price: 0.5 }] });
    expect(rows).toEqual([{ tMs: 100_000, p: 0.4 }, { tMs: 160_000, p: 0.45 }]);
  });
});

import { describe, expect, it } from 'vitest';
import { heldBids, premiumForward, premiumListed, premiumPriced, type ForwardCandidate, type OpenMarketFacts, type QuoteFacts } from '../src';

const DAY = 86_400_000;
const NOW = Date.UTC(2027, 5, 1);

describe('which open markets the forward record takes', () => {
  const m = (o: Partial<OpenMarketFacts> = {}): OpenMarketFacts => ({ yesNo: true, negRisk: false, sports: false, startMs: NOW - 3 * DAY, endMs: NOW + 60 * DAY, volumeUsd: 1_500, ...o });
  it('applies the rule to what is known now', () => {
    expect(premiumListed(m(), NOW)).toBe('');
    expect(premiumListed(m({ startMs: NOW - 47 * 3_600_000 }), NOW)).toBe('too new');
    expect(premiumListed(m({ startMs: NOW - 31 * DAY }), NOW)).toBe('too old');
    expect(premiumListed(m({ endMs: NOW + 44 * DAY }), NOW)).toBe('horizon');
    expect(premiumListed(m({ volumeUsd: 999 }), NOW)).toBe('volume');
    expect(premiumListed(m({ volumeUsd: NaN }), NOW)).toBe('volume');
    expect(premiumListed(m({ negRisk: true }), NOW)).toBe('neg-risk');
    expect([0.09, 0.1, 0.9, 0.91].map(premiumPriced)).toEqual([false, true, true, false]);
  });
});

/** YES at 40¢ a midpoint; NO asked at 61¢. `paid` is what a NO share paid. */
const taker = (i: number, foundDaysAgo: number, paid?: number, o: Partial<ForwardCandidate> = {}): ForwardCandidate => ({
  conditionId: `c${i}`,
  event: `e${i}`,
  ask: 0.61,
  mid: 0.6,
  fee: 0,
  foundMs: NOW - foundDaysAgo * DAY,
  endMs: NOW - foundDaysAgo * DAY + 50 * DAY,
  payout: paid,
  scoredMs: paid === undefined ? undefined : NOW - 1 * DAY,
  ...o,
});
/** `yes` in ten of `n` markets paid YES, the rest NO */
const takers = (n: number, daysAgo: number, yes: number, o: Partial<ForwardCandidate> = {}) => Array.from({ length: n }, (_, i) => taker(i, daysAgo, i % 10 < yes ? 0 : 1, o));

describe('the forward verdict', () => {
  it('collects for sixty days, whatever the early losses say', () => {
    const r = premiumForward(takers(50, 59, 10), NOW);
    expect(r.verdict).toBe('collecting: day 59 of 60');
  });

  it('stops when YES pays as often as it was priced', () => {
    expect(premiumForward(takers(50, 61, 4), NOW).verdict).toMatch(/^failed: 40\.0% of the aged/);
    expect(premiumForward(takers(50, 61, 3), NOW).verdict).toMatch(/^collecting: past the first check/);
  });

  it('reads the loss rate on aged entries only, and counts unresolved ones as not yet lost', () => {
    const young = takers(200, 10, 10).map(r => ({ ...r, conditionId: `y${r.conditionId}`, event: `y${r.event}` }));
    const waiting = Array.from({ length: 50 }, (_, i) => taker(1000 + i, 70));
    const r = premiumForward([...takers(50, 61, 4), ...waiting, ...young], NOW);
    expect(r.aged.n).toBe(100);
    expect(r.aged.yesRate).toBeCloseTo(0.2, 9);
  });

  it('stops when NO costs more than half the edge', () => {
    expect(premiumForward(takers(50, 61, 0, { ask: 0.65 }), NOW).verdict).toMatch(/not collectable as a taker/);
    // the fee is part of the cost
    expect(premiumForward(takers(50, 61, 0, { ask: 0.64, fee: 0.012 }), NOW).verdict).toMatch(/not collectable as a taker/);
  });

  it('passes only at full length, on markets whose end date has passed, with unruled ones as losses', () => {
    expect(premiumForward(takers(60, 121, 1), NOW).verdict).toMatch(/^passed/);
    const r = premiumForward([...takers(60, 121, 1), ...Array.from({ length: 30 }, (_, i) => taker(500 + i, 121))], NOW);
    expect(r.dueNet.n).toBe(90);
    expect(r.dueNet.mean).toBeCloseTo((54 - 90 * 0.61) / 90, 9);
    expect(r.verdict).toMatch(/^failed: the interval/);
    // resolved early but not due: a sample of early YES would decide otherwise
    const early = takers(60, 121, 1, { endMs: NOW + 30 * DAY });
    expect(premiumForward(early, NOW).verdict).toMatch(/^collecting: past the first check; 0 of 40/);
  });

  it('says nothing about an empty record', () => {
    expect(premiumForward([], NOW).verdict).toBe('collecting: day 0 of 60');
  });
});

const bid = (i: number, daysAgo: number, o: Partial<QuoteFacts> = {}): QuoteFacts => ({ policy: 'premium-no', conditionId: `c${i}`, event: `e${i}`, price: 0.59, filledShares: 40, placedMs: NOW - daysAgo * DAY, ...o });
const held = (quotes: QuoteFacts[], ts: ForwardCandidate[] = []) => heldBids(quotes, ts, NOW)[0];

describe('the held NO bid', () => {
  it('stops when too few bids fill, judged only on those two weeks old', () => {
    const old = Array.from({ length: 40 }, (_, i) => bid(i, 15, { filledShares: i < 7 ? 40 : 0 }));
    expect(held(old).verdict).toMatch(/^failed: 17\.5% of quotes filled/);
    expect(held(old.map(q => ({ ...q, placedMs: NOW - 13 * DAY }))).verdict).toMatch(/^collecting/);
    expect(held(old.map((q, i) => ({ ...q, filledShares: i < 8 ? 1 : 0 }))).verdict).toMatch(/^collecting/);
  });

  it('stops when the price moves against the fills, and not before there are enough of them', () => {
    const picked = (n: number, cents: number) => held(Array.from({ length: n }, (_, i) => bid(i, 5, { event: `e${i % 60}`, markoutThirtyMin: cents / 100 + (i % 2 ? 0.001 : -0.001) }))).verdict;
    expect(picked(300, 0)).toMatch(/adverse selection/);
    expect(picked(299, 0)).toMatch(/^collecting/);
    expect(picked(300, 1)).toMatch(/^collecting/);
  });

  it('is worth it only above what taking earned on every market, not just the filled ones', () => {
    const ts = takers(60, 121, 1);
    // adversely chosen: the bid fills where YES went on to win more often
    const settled = (yes: number) => ts.map((t, i) => bid(i, 121, { filledShares: 40, settledPnlUsd: 40 * ((i % 10 < yes ? 0 : 1) - 0.59) }));
    const worse = held(settled(3), ts);
    expect(worse.settled!.mean).toBeCloseTo(0.7 - 0.59, 9);
    expect(worse.overTaker!.mean).toBeCloseTo(0.11 - 0.29, 9);
    expect(worse.verdict).toMatch(/^failed: a filled bid earned/);
    const same = held(settled(1), ts);
    expect(same.overTaker).toMatchObject({ events: 60 });
    expect(same.overTaker!.mean).toBeCloseTo(0.02, 9);
    expect(same.verdict).toMatch(/^passed/);
  });

  it('sets the other policies beside it over the same days, their fill rate from the last day', () => {
    const naive = (daysAgo: number, filled: number) => bid(1, daysAgo, { policy: 'edge-a', filledShares: filled });
    const rows = heldBids([bid(0, 10), naive(20, 40), naive(5, 40), naive(0.5, 40), naive(0.4, 0)], [], NOW);
    expect(rows.map(r => r.policy)).toEqual(['premium-no', 'edge-a']);
    expect(rows[1]).toMatchObject({ quotes: 3, fillRate: 0.5, fillRateOf: 2 });
    expect(rows[1].verdict).toBeUndefined();
    expect(heldBids([naive(1, 40)], [], NOW)).toEqual([]);
  });
});

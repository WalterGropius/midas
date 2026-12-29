// What the scanner writes down about a favourite, and that it buys nothing.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordCarryCandidates, type CarryPick } from '../src/intel/carry-shadow';
import { carryPicks, scanGammaPage } from '../src/intel/structural';
import { tsFromMs } from '../src/util/time';
import { polymarket } from '../src/venues/polymarket';

const DAY = 86_400_000;
const row = (id: string, o: Record<string, unknown> = {}) => ({
  id, conditionId: `0x${id}`, question: `Will the ${id} accord hold?`, slug: id, clobTokenIds: `["y${id}","n${id}"]`, outcomes: '["Yes","No"]',
  active: true, closed: false, acceptingOrders: true, endDate: new Date(Date.now() + 20 * DAY).toISOString(), bestBid: 0.965, bestAsk: 0.97, feesEnabled: true, feeSchedule: { rate: 0.05 },
  events: [{ id: `ev-${id}` }], tags: [{ label: 'Politics' }], ...o,
});
const picks = (...rows: object[]) => carryPicks(scanGammaPage(rows, Date.now()));
const headline = { source: 'Reuters', url: 'https://example.org/a', title: 'Both sides sign the accord', publishedAt: tsFromMs(Date.now()) };

function setup(answer: { prob: number; provider: string } | 'down', seen: string[] = []) {
  const written: any[] = [];
  const calls: string[] = [];
  const fired: string[] = [];
  const conn: any = {
    db: {
      strategyTrial: { id: { find: () => undefined } },
      shadowCandidate: { key: { find: (k: string) => (seen.includes(k) ? {} : undefined) }, kind: { filter: () => [] } },
    },
    reducers: new Proxy({}, { get: (_, name: string) => async (a: any) => { calls.push(name); if (name === 'insertShadowCandidates') written.push(...a.rows); } }),
  };
  const reflexes = {
    def: () => ({ threshold: 0.3, version: 4 }),
    fire: async (_: string[], __: unknown, ref: string) => {
      fired.push(ref);
      if (answer === 'down') throw new Error('provider down');
      return { 'carry.settled': { prob: answer.prob, answer: { provider: answer.provider } } };
    },
  };
  const book = vi.spyOn(polymarket, 'getBook').mockResolvedValue({ bids: [{ price: 0.96, size: 100 }], asks: [{ price: 0.98, size: 100 }], tsMs: Date.now() });
  const record = (ps: CarryPick[], news: any[] = [headline]) => recordCarryCandidates({ conn, reflexes } as any, ps, () => news);
  return { record, written, calls, fired, book };
}

afterEach(() => void vi.restoreAllMocks());

describe('which favourites are recorded', () => {
  it('takes the band and horizon of carry, whatever edge the category has', () => {
    const soon = new Date(Date.now() + DAY).toISOString();
    const got = picks(row('a'), row('b', { bestBid: 0.03, bestAsk: 0.035 }), row('c', { bestAsk: 0.9 }), row('d', { endDate: soon }), row('e', { umaResolutionStatus: 'disputed' }), row('f', { sportsMarketType: 'moneyline' }));
    expect(got.map(p => [p.market.conditionId, p.outcome])).toEqual([['0xa', 'YES'], ['0xb', 'NO']]);
  });
});

describe('what is written', () => {
  it('keeps the verdict, its probability and its source next to the price really offered', async () => {
    const f = setup({ prob: 0.04, provider: 'jev' });
    expect(await f.record(picks(row('a')))).toBe(1);
    const [c] = f.written;
    expect(c).toMatchObject({ key: 'carry:0xa', kind: 'carry', conditionId: '0xa', eventId: 'ev-a', grp: 'verified', outcome: 'YES', entryPrice: 0.98, midPrice: 0.97 });
    expect(c.feePerShare).toBeCloseTo(0.05 * 0.98 * 0.02, 12);
    expect(JSON.parse(c.detail)).toMatchObject({ prob: 0.04, provider: 'jev', reflexVersion: 4, source: { name: 'Reuters', url: 'https://example.org/a' } });
    // it writes the candidate and nothing else: no order, no decision
    expect(f.calls).toEqual(['insertShadowCandidates']);
  });

  it('buys the side that is favoured', async () => {
    const f = setup({ prob: 0.5, provider: 'jev' });
    await f.record(picks(row('b', { bestBid: 0.03, bestAsk: 0.035 })));
    expect(f.book.mock.calls[0][1]).toBe('NO');
    expect(f.fired).toEqual(['carry:NO|0xb']);
    expect(f.written[0]).toMatchObject({ outcome: 'NO', grp: 'not-verified' });
  });

  it.each([
    ['the word list answered', { prob: 0.03, provider: 'heuristic' }, [headline]],
    ['the provider is down', 'down', [headline]],
    ['there is no news to read', { prob: 0.03, provider: 'jev' }, []],
  ] as const)('is unsure, without a source, when %s', async (_, answer, news) => {
    const f = setup(answer);
    await f.record(picks(row('a')), [...news]);
    expect(f.written[0].grp).toBe('unsure');
    expect(JSON.parse(f.written[0].detail)).toMatchObject({ prob: null, source: 'none' });
  });

  it('asks once per market, and not about one that left the band meanwhile', async () => {
    const f = setup({ prob: 0.04, provider: 'jev' }, ['carry:0xa']);
    expect(await f.record(picks(row('a')))).toBe(0);
    f.book.mockResolvedValue({ bids: [{ price: 0.8, size: 1 }], asks: [{ price: 0.9, size: 1 }], tsMs: Date.now() });
    expect(await f.record(picks(row('g')))).toBe(0);
    expect(f.fired).toEqual([]);
  });
});

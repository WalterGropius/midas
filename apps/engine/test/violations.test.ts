// The violation scan end to end with a scripted venue: what one event offers to
// check, what counts as a violation, and how a week of scans becomes a record.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { recordScan, scanStructures, scanViolations, structuresOf, violationsDue, WINDOW_KEY, type Market, type Structure } from '../src/intel/violations';
import { tsFromMs } from '../src/util/time';

const MIN = 60_000;
const DAY = 1440 * MIN;
const NOW = Date.UTC(2026, 11, 30, 12);

const market = (id: string, question: string, o: Record<string, unknown> = {}) => ({
  id, conditionId: `0x${id}`, question, slug: id, clobTokenIds: `["y${id}","n${id}"]`, outcomes: '["Yes","No"]', outcomePrices: '["0.5","0.5"]',
  active: true, closed: false, acceptingOrders: true, endDate: '2027-01-31T00:00:00Z', orderMinSize: 5, feesEnabled: false, ...o,
});
const ladderEvent = { id: '7', title: 'BTC on January 31', markets: [market('a', 'Will Bitcoin be above $100k?'), market('b', 'Will Bitcoin be above $110k?'), market('c', 'Will Bitcoin be above $120k?')] };
const negRisk = (o: Record<string, unknown> = {}) => ({ id: '9', title: 'Winner', negRisk: true, markets: [market('p', 'Will P win?'), market('q', 'Will Q win?')], ...o });

/** quotes per YES token as [bid, ask, size]; a token left out has no answer */
function venue(q: Record<string, [number, number, number]>): Market {
  const known = (tokens: Iterable<string>) => [...tokens].filter(t => q[t]);
  return {
    prices: async tokens => new Map(known(tokens).map(t => [t, { bid: q[t][0], ask: q[t][1] }])),
    books: async tokens => new Map(known(tokens).map(t => [t, { bids: [{ price: q[t][0], size: q[t][2] }], asks: [{ price: q[t][1], size: q[t][2] }], tsMs: NOW }])),
  };
}

describe('structures of an event', () => {
  it('trusts only neg-risk for baskets, and only a complete one for YES', () => {
    expect(structuresOf(negRisk()).map(s => s.id)).toEqual(['no:9', 'yes:9']);
    expect(structuresOf(negRisk({ negRiskAugmented: true })).map(s => s.id)).toEqual(['no:9']);
    expect(structuresOf({ ...negRisk(), negRisk: false })).toEqual([]);
  });
  it('finds the ladder, without the markets that no longer trade', () => {
    expect(structuresOf(ladderEvent)[0]).toMatchObject({ kind: 'ladder', legs: { length: 3 }, pairs: { length: 3 } });
    const closed = { ...ladderEvent, markets: ladderEvent.markets.map((m, i) => ({ ...m, acceptingOrders: i !== 1 })) };
    expect(structuresOf(closed)[0].pairs).toHaveLength(1);
  });
});

describe('one scan', () => {
  const ladder = structuresOf(ladderEvent);

  it('finds a wide question cheaper than the narrow one inside it, once per market', async () => {
    // above 100k offered at 0.40 while above 110k and above 120k are bid 0.45 and 0.44
    const r = await scanStructures(ladder, venue({ ya: [0.39, 0.4, 100], yb: [0.45, 0.46, 60], yc: [0.44, 0.45, 100] }));
    expect(r.found).toHaveLength(1);
    // the 0.40 offer is sold once, to the pair that earns most: min(100, 100) × 0.04 beats 60 × 0.05
    expect(r.found[0].profitUsd).toBeCloseTo(4, 9);
    expect(r.found[0].legs).toMatchObject([{ conditionId: '0xa', buy: 'YES' }, { conditionId: '0xc', buy: 'NO' }]);
  });

  it('is quiet when prices are nested, and when the fee eats the gap', async () => {
    expect((await scanStructures(ladder, venue({ ya: [0.5, 0.52, 100], yb: [0.4, 0.42, 100], yc: [0.3, 0.32, 100] }))).screened).toBe(0);
    const paid = structuresOf({ ...ladderEvent, markets: ladderEvent.markets.map(m => ({ ...m, feesEnabled: true, feeSchedule: { rate: 0.05 } })) });
    expect((await scanStructures(paid, venue({ ya: [0.49, 0.5, 100], yb: [0.52, 0.53, 100], yc: [0.1, 0.2, 100] }))).found).toEqual([]);
  });

  it('prices both kinds of basket', async () => {
    const both = structuresOf(negRisk());
    const no = await scanStructures(both, venue({ yp: [0.6, 0.61, 50], yq: [0.45, 0.46, 50] }));
    expect(no.found.map(v => [v.structure.id, v.profitUsd.toFixed(2)])).toEqual([['no:9', '2.50']]);
    const yes = await scanStructures(both, venue({ yp: [0.5, 0.51, 50], yq: [0.4, 0.45, 50] }));
    expect(yes.found.map(v => [v.structure.id, v.profitUsd.toFixed(2)])).toEqual([['yes:9', '2.00']]);
  });

  it('does not call a market it could not ask about quiet', async () => {
    const r = await scanStructures(ladder, venue({ ya: [0.39, 0.4, 100], yb: [0.45, 0.46, 60] }));
    expect([...r.unknown]).toEqual([ladder[0].id]);
  });
});

describe('the record', () => {
  const [s] = structuresOf(ladderEvent);
  const seen = (structure: Structure, profitUsd = 3) => ({ structure, sets: 10, costUsd: 9, feeUsd: 0, profitUsd, topCost: 0.9, payoutPerSet: 1, legs: [] });
  const open = (ageMin: number) => ({ key: `violation:${s.id}:123`, lastSeenAt: tsFromMs(NOW - ageMin * MIN) });

  it('opens a row that no resolution can score', () => {
    const { rows } = recordScan([], [seen(s)], new Set(), NOW);
    expect(rows).toMatchObject([{ key: `violation:${s.id}:${NOW / MIN}`, conditionId: '', grp: 'ladder', edgeUsd: 3 }]);
  });

  it('extends it on the next scan, ends it when it is gone, and keeps it over scans that never ran', () => {
    expect(recordScan([open(5)], [seen(s, 4)], new Set(), NOW)).toEqual({ rows: [], sightings: [{ key: open(5).key, edgeUsd: 4, ended: false }] });
    expect(recordScan([open(5)], [], new Set(), NOW).sightings).toMatchObject([{ ended: true }]);
    // a new row after every missed scan would count one standing violation many times
    expect(recordScan([open(20)], [seen(s)], new Set(), NOW)).toMatchObject({ rows: [], sightings: [{ key: open(20).key, ended: false }] });
    // the venue did not answer this once: neither seen nor gone
    expect(recordScan([open(5)], [], new Set([s.id]), NOW)).toEqual({ rows: [], sightings: [] });
  });
});

describe('the week', () => {
  function fake(window?: object, candidates: any[] = []) {
    const calls: [string, any][] = [];
    const conn: any = {
      db: {
        fittedParam: { key: { find: (k: string) => (k === WINDOW_KEY && window ? { value: JSON.stringify(window) } : undefined) } },
        shadowCandidate: { kind: { filter: () => candidates } },
      },
      reducers: new Proxy({}, { get: (_, name: string) => async (args: any) => void calls.push([name, args]) }),
    };
    return { conn, calls, run: () => scanViolations({ conn } as any, {} as any, {}) };
  }
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('runs for seven days from the first scan, once more to close, and never again', () => {
    expect(violationsDue(fake().conn, NOW)).toBe(true);
    const at = (days: number, closedMs?: number) => violationsDue(fake({ startMs: NOW - days * DAY, scans: 1, days: 7, closedMs }).conn, NOW);
    expect(at(6.9)).toBe(true);
    expect(at(7.1)).toBe(true);
    expect(at(7.1, NOW)).toBe(false);
  });

  it('closes with the verdict in the trial ledger, asking the venue nothing', async () => {
    vi.useFakeTimers({ now: NOW });
    vi.stubGlobal('fetch', async () => { throw new Error('no request expected'); });
    const row = { key: 'violation:no:9:1', kind: 'violation', grp: 'no-basket', status: 'open', edgeUsd: 7, seenCount: 3, foundAt: tsFromMs(NOW - 10 * MIN), lastSeenAt: tsFromMs(NOW) };
    const f = fake({ startMs: NOW - 7 * DAY, scans: 2000, days: 7 }, [row]);
    await f.run();
    expect(f.calls.map(c => c[0])).toEqual(['sightShadowCandidates', 'recordStrategyTrials', 'upsertFittedParams']);
    expect(f.calls[0][1].sightings).toEqual([{ key: row.key, edgeUsd: 0, ended: true }]);
    expect(f.calls[1][1].trials[0]).toMatchObject({ passedRaw: false, n: 1 });
    expect(f.calls[1][1].trials[0].detail).toContain('retire the arbitrage line');
    expect(JSON.parse(f.calls[2][1].rows[0].value).closedMs).toBe(NOW);
  });

  it('writes no trial when the engine was off most of the week', async () => {
    vi.useFakeTimers({ now: NOW });
    const f = fake({ startMs: NOW - 7 * DAY, scans: 300, days: 7 });
    expect((await f.run()).result).toMatchObject({ closed: expect.stringMatching(/^inconclusive/) });
    expect(f.calls.map(c => c[0])).toEqual(['upsertFittedParams']);
  });
});

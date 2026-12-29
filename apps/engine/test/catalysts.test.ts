// The calendar sources against their recorded pages (2026-12-29), and the task
// that writes them down.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ombReleases, parseFomc, parseGames, parseNyFed, type Catalyst } from '../src/intel/catalyst-sources';
import { catalystKey, scanCatalysts } from '../src/intel/catalysts';

const load = (name: string) => readFileSync(fileURLToPath(new URL(`./fixtures/catalysts/${name}`, import.meta.url)), 'utf8');
const FOMC = load('fomccalendars.htm');
const NYFED = load('nyfed-calendar-2026-12.htm');
const GAMMA = JSON.parse(load('gamma-game.json')).markets;
const iso = (c: Catalyst) => new Date(c.startMs).toISOString();
const inYear = (rows: Catalyst[], y: string) => rows.map(iso).filter(t => t.startsWith(y));

describe('calendar sources', () => {
  it('fomc: the statement at 2 p.m. New York time on the last day of each meeting', () => {
    const rows = parseFomc(FOMC);
    expect(inYear(rows, '2027')).toEqual([
      '2027-01-27T19:00:00.000Z', '2027-03-17T18:00:00.000Z', '2027-04-28T18:00:00.000Z', '2027-06-09T18:00:00.000Z',
      '2027-07-28T18:00:00.000Z', '2027-09-15T18:00:00.000Z', '2027-10-27T18:00:00.000Z', '2027-11-17T19:00:00.000Z',
    ]);
    expect(inYear(rows, '2026').at(-1)).toBe('2026-12-09T19:00:00.000Z');
    // a notation vote is not a meeting; "Jan/Feb 31-1" ends in February
    expect(inYear(rows, '2025')).toHaveLength(8);
    expect(inYear(rows, '2023')[0]).toBe('2023-02-01T19:00:00.000Z');
  });

  it('nyfed: CPI and the jobs report of the month on the page', () => {
    expect(parseNyFed(NYFED).map(c => [c.key, iso(c)])).toEqual([
      ['nyfed:jobs:2026-12-04', '2026-12-04T13:30:00.000Z'],
      ['nyfed:cpi:2026-12-10', '2026-12-10T13:30:00.000Z'],
    ]);
    expect(() => parseNyFed('<html></html>')).toThrow('no month heading');
  });

  it('omb: twelve of each in 2027, on weekdays, in daylight and standard time', () => {
    const rows = ombReleases();
    expect(rows).toHaveLength(24);
    expect(rows.every(c => ![0, 6].includes(new Date(c.startMs).getUTCDay()))).toBe(true);
    // two dates the BLS calendar shows as well
    expect(rows.find(c => c.key === 'omb:jobs:2027-07-02')).toMatchObject({ startMs: Date.parse('2027-07-02T12:30:00Z') });
    expect(rows.find(c => c.key === 'omb:cpi:2027-07-14')).toMatchObject({ startMs: Date.parse('2027-07-14T12:30:00Z') });
  });

  it('polymarket: a game start by market, and nothing for a market without a game', () => {
    expect(parseGames(GAMMA)).toEqual([
      expect.objectContaining({ key: `polymarket:${GAMMA[0].conditionId}`, kind: 'sports', startMs: Date.parse('2026-12-29T19:00:00Z'), eventId: '1568500', conditionIds: [GAMMA[0].conditionId] }),
    ]);
  });
});

describe('the catalysts task', () => {
  beforeEach(() => void vi.useFakeTimers({ now: Date.parse('2026-12-29T12:00:00Z'), toFake: ['Date'] }));
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const markets: Record<string, any> = {
    [GAMMA[0].conditionId]: { conditionId: GAMMA[0].conditionId, eventId: '1568500', question: GAMMA[0].question },
    '0xfed': { conditionId: '0xfed', eventId: '', question: 'Will the Fed cut rates in January?' },
    '0xrain': { conditionId: '0xrain', eventId: '', question: 'Will it rain?' },
  };
  const world = (down: string[] = []) => {
    const table = new Map<string, any>();
    vi.stubGlobal('fetch', async (url: string) => {
      if (down.some(d => url.includes(d))) return new Response('no', { status: 404 });
      return new Response(url.includes('federalreserve') ? FOMC : url.includes('newyorkfed') ? NYFED : JSON.stringify(GAMMA));
    });
    const ctx: any = {
      hub: { watched: () => new Set(Object.keys(markets)), market: (id: string) => markets[id] },
      conn: { reducers: { upsertCatalysts: async ({ rows }: any) => rows.forEach((r: any) => table.set(r.key, r)) } },
      activity: () => {},
    };
    return { ctx, table, run: () => scanCatalysts(ctx, {} as never, {}) as Promise<{ result: any }> };
  };

  it('writes what is ahead, linked to watched markets, and repeats without new rows', async () => {
    const w = world();
    expect((await w.run()).result).toEqual({ counts: { polymarket: 1, fomc: 8, nyfed: 0, omb: 24 }, linkedMarkets: 2, watched: 3, failed: [] });
    expect(w.table.size).toBe(33);
    expect(w.table.get('fomc:fomc:2027-01-27').conditionIds).toEqual(['0xfed']);
    expect(w.table.get(`polymarket:${GAMMA[0].conditionId}`).conditionIds).toEqual([GAMMA[0].conditionId]);
    await w.run();
    expect(w.table.size).toBe(33);
  });

  it('keeps the other sources when one is down', async () => {
    const { result } = await world(['federalreserve']).run();
    expect(result).toMatchObject({ failed: ['fomc'], counts: { polymarket: 1, omb: 24 } });
  });

  it('runs again when the watched markets change, in any order of the set', () => {
    expect(catalystKey(['a', 'b'], 1)).toBe(catalystKey(['b', 'a'], 1));
    expect(catalystKey(['a', 'b'], 1)).not.toBe(catalystKey(['a'], 1));
    expect(catalystKey(['a', 'b'], 1)).not.toBe(catalystKey(['a', 'b'], 2));
  });
});

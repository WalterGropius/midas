// Options against crypto threshold markets, end to end with a scripted venue:
// what is compared, what is stored before the fact, and how it is settled when
// nobody watches the market.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LABELS, optionsImpliedDue, scanOptionsImplied, thresholdMarkets } from '../src/intel/options-implied';
import { tsFromMs } from '../src/util/time';
import { slicesFrom } from '../src/venues/deribit';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.UTC(2026, 11, 29, 20);
const EXPIRY = Date.UTC(2026, 11, 31, 17);

const option = (name: string, iv: number, o: object = {}) => ({ instrument_name: name, bid_price: 0.01, ask_price: 0.011, mark_iv: iv, underlying_price: 48_000, ...o });
const chain = ['31DEC26', '1JAN27'].flatMap(d => [40, 44, 48, 52, 56].flatMap(k => ['C', 'P'].map(t => option(`BTC-${d}-${k}000-${t}`, 50))));
const market = (id: string, question: string, o: Record<string, unknown> = {}) => ({
  id, conditionId: `0x${id}`, question, clobTokenIds: `["y${id}","n${id}"]`, outcomes: '["Yes","No"]', active: true, closed: false, acceptingOrders: true, endDate: new Date(EXPIRY).toISOString(), ...o,
});

describe('the smile', () => {
  it('takes the out-of-the-money side, only where it is quoted on both sides', () => {
    const [s] = slicesFrom([
      option('BTC-2JAN27-44000-P', 60), option('BTC-2JAN27-44000-C', 99),
      option('BTC-2JAN27-52000-C', 55), option('BTC-2JAN27-52000-P', 99),
      option('BTC-2JAN27-60000-C', 70, { bid_price: null }),
    ]);
    expect(s).toEqual({ expiryMs: Date.UTC(2027, 0, 2, 8), forward: 48_000, points: [{ strike: 44_000, iv: 0.6 }, { strike: 52_000, iv: 0.55 }] });
  });
});

describe('which markets', () => {
  it('takes thresholds that outlive the horizon and expire while their bands are kept', () => {
    const q = 'Will the price of Bitcoin be above $48,000 on December 31?';
    const at = (ms: number) => market('x', q, { endDate: new Date(NOW + ms).toISOString() });
    const ids = (raw: object) => thresholdMarkets([{ markets: [raw] }], NOW).length;
    expect([ids(at(2 * HOUR)), ids(at(5 * HOUR)), ids(at(9 * 24 * HOUR)), ids({ ...at(5 * HOUR), closed: true })]).toEqual([0, 1, 0, 0]);
  });
});

describe('the hourly task', () => {
  let bands: any[];
  let params: any[];
  let trials: any[];
  let history: { timestamp: number; price: number }[];
  let quotes: Record<string, { BUY: string; SELL: string }>;
  let ctx: any;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
    [bands, params, trials] = [[], [], []];
    history = Array.from({ length: 100 }, (_, i) => ({ timestamp: (NOW - (100 - i) * 5 * MIN) / 1000, price: 0.5 + 0.01 * (i % 2) }));
    quotes = { ya: { BUY: '0.55', SELL: '0.57' }, yb: { BUY: '0.01', SELL: '0.02' }, yc: { BUY: '0.3', SELL: '0.5' } };
    vi.stubGlobal('fetch', async (url: string) => {
      const u = String(url);
      const body = u.includes('/prices-history')
        ? { data: history }
        : u.includes('deribit')
          ? { result: u.includes('BTC') ? chain : [] }
          : u.includes('/events/keyset')
            ? { events: u.includes('=bitcoin') ? [{ id: '1', markets: [market('a', 'Will the price of Bitcoin be above $48,000 on December 31?'), market('b', 'Will the price of Bitcoin be above $55,000 on December 31?'), market('c', 'Will the price of Bitcoin be above $49,000 on December 31?'), market('d', 'Will Bitcoin reach $50,000 on December 31?')] }] : [] }
            : quotes;
      return new Response(JSON.stringify(body));
    });
    ctx = {
      conn: {
        db: {
          pathBand: { conditionId: { filter: (id: string) => bands.filter(b => b.conditionId === id) } },
          fittedParam: { key: { find: (k: string) => params.find(p => p.key === k) }, kind: { filter: (k: string) => params.filter(p => p.kind === k) } },
          strategyTrial: { id: { find: (id: string) => trials.find(t => t.id === id) } },
        },
        reducers: {
          insertPathBands: async ({ bands: bs }: any) => void bands.push(...bs.map((b: any) => ({ ...b, key: `${b.conditionId}:${b.madeAtMin}:${b.horizonMin}:${b.model}`, createdAt: tsFromMs(Date.now()) }))),
          scorePathBands: async ({ scores }: any) => scores.forEach((s: any) => Object.assign(bands.find(b => b.key === s.key), { realized: s.realized })),
          upsertFittedParams: async ({ rows }: any) => rows.forEach((r: any) => (params = [...params.filter(p => p.key !== r.key), r])),
          recordStrategyTrials: async ({ trials: ts }: any) => void trials.push(...ts),
        },
      },
    };
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const run = async () => (await scanOptionsImplied(ctx, {} as any, {})).result as any;

  it('stores three bands for a market with an open price and a tight quote, and only for that one', async () => {
    expect(await run()).toMatchObject({ listed: 3, compared: 1, bands: 3, verdict: expect.stringMatching(/^collecting/) });
    expect(bands.map(b => [b.conditionId, b.model, b.horizonMin])).toEqual([LABELS.options, LABELS.market, LABELS.walk].map(m => ['0xa', m, 240]));
    // at the money with 50% volatility and no skew: just under a coin flip, against a market at 56¢
    const [o, m] = bands;
    expect(o.priceAtMade).toBeCloseTo(0.56, 9);
    expect(o.q50).toBeGreaterThan(0.47);
    expect(o.q50).toBeLessThan(0.5);
    expect(m.q50).toBeGreaterThan(0.56);
  });

  it('settles them from the venue after four hours and keeps the sums of the event', async () => {
    await run();
    history = [{ timestamp: (NOW + 4 * HOUR - 2 * MIN) / 1000, price: 0.51 }, { timestamp: (NOW + 4 * HOUR + 5 * MIN) / 1000, price: 0.9 }];
    vi.setSystemTime(NOW + 2 * HOUR);
    expect((await run()).scored).toBe(0);
    vi.setSystemTime(NOW + 4 * HOUR + 10 * MIN);
    expect((await run()).scored).toBe(3);
    // the price at the horizon, not the one after it
    expect(bands.slice(0, 3).map(b => b.realized)).toEqual([0.51, 0.51, 0.51]);
    const [event] = params;
    expect(event.key).toBe(`options-implied:BTC:${EXPIRY}`);
    const sums = JSON.parse(event.value);
    expect(sums).toMatchObject({ asset: 'BTC', n: 1, markets: 1, nWalk: 1 });
    // options said ~49, the market 56, and it went to 51
    expect(sums.lossOptions).toBeLessThan(sums.lossMarket);
    expect(sums.closed / sums.gapSquared).toBeCloseTo(0.05 / 0.07, 1);
  });

  it('keeps what deleted bands once proved', async () => {
    await run();
    const [row] = params;
    Object.assign(row, { n: 500, value: JSON.stringify({ n: 500 }) });
    history = [{ timestamp: (NOW + 4 * HOUR) / 1000 - 60, price: 0.51 }];
    vi.setSystemTime(NOW + 4 * HOUR + 10 * MIN);
    await run();
    expect(params[0].n).toBe(500);
  });

  it('writes the verdict once and then asks for nothing more', async () => {
    params = Array.from({ length: 40 }, (_, i) => ({
      key: `k${i}`, kind: 'options-implied', n: 100, clusters: 5, detail: '{"asset":"BTC","expiryMs":0,"markets":{}}',
      value: JSON.stringify({ asset: 'BTC', expiryMs: NOW - (i + 1) * 12 * HOUR, firstMadeMin: NOW / MIN - 22 * 1440, n: 100, markets: 5, lossOptions: 1 + (i % 2), lossMarket: 1.5, coveredOptions: 80, coveredMarket: 80, nWalk: 0, lossWalk: 0, lossOptionsOnWalk: 0, absGap: 1, closed: 1, gapSquared: 1 }),
    }));
    expect(optionsImpliedDue(ctx.conn)).toBe(true);
    expect((await run()).verdict).toMatch(/^failed/);
    expect(trials).toMatchObject([{ n: 4000, clusters: 40, passedRaw: false }]);
    expect(bands).toEqual([]);
    expect(optionsImpliedDue(ctx.conn)).toBe(false);
  });
});

// The forecast task and what the trade path does with its result: bands are
// stored before the fact and scored once, the gate reads the band that has
// earned it, and a forecaster that never answers holds up no decision.
import { ADAPTIVE_BAND, DEFAULT_RISK, logit } from '@midas/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config';
import type { EngineCtx } from '../src/ctx';
import { bandReport, centredName, forecastPaths, NAIVE, realizedAt, scoreBands } from '../src/intel/forecast';
import { decide, noiseHalfWidth } from '../src/trade/decide';
import { tsFromMs } from '../src/util/time';

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0);
const MODEL = 'google/timesfm-2.5-200m-pytorch';

type Row = Record<string, any>;

/** A client cache over plain arrays: any table, any indexed column. */
function fakeCtx(tables: Record<string, Row[]>, bars: Record<string, { tsMs: number; close: number }[]> = {}) {
  const table = (rows: Row[]) =>
    new Proxy({} as Row, {
      get: (_, col: string) => {
        if (col === 'iter') return () => rows.values();
        if (col === 'count') return () => BigInt(rows.length);
        return { find: (v: unknown) => rows.find(r => r[col] === v), filter: (v: unknown) => rows.filter(r => r[col] === v) };
      },
    });
  const calls: { name: string; args: any }[] = [];
  const ctx = {
    conn: {
      db: new Proxy({}, { get: (_, name: string) => table((tables[name] ??= [])) }),
      reducers: new Proxy({}, {
        get: (_, name: string) => async (args: any) => {
          calls.push({ name, args });
          if (name === 'insertPathForecast') (tables.pathForecast ??= []).push({ ...args.forecast, createdAt: tsFromMs(Date.now()) });
          if (name === 'insertPathBands') {
            for (const b of args.bands) (tables.pathBand ??= []).push({ ...b, key: `${b.conditionId}:${b.madeAtMin}:${b.horizonMin}:${b.model}` });
          }
          if (name === 'scorePathBands') {
            for (const s of args.scores) {
              const b = tables.pathBand!.find(x => x.key === s.key)!;
              if (b.scoredAt === undefined) Object.assign(b, { realized: s.realized, scoredAt: tsFromMs(Date.now()) });
            }
          }
        },
      }),
    },
    hub: {
      watched: () => new Set(Object.keys(bars)),
      market: (id: string) => (tables.market ??= []).find(m => m.conditionId === id),
      bars1m: (id: string, since = 0) => (bars[id] ?? []).filter(b => b.tsMs >= since),
      price: () => ({ mid: 0.5, bid: 0.49, ask: 0.5 }),
      observe: () => undefined,
      freshBook: async (_: string, o: string) => (o === 'YES' ? { bids: [{ price: 0.495, size: 9000 }], asks: [{ price: 0.505, size: 9000 }], tsMs: Date.now() } : { bids: [{ price: 0.495, size: 9000 }], asks: [{ price: 0.505, size: 9000 }], tsMs: Date.now() }),
    },
    activity: () => undefined,
    alerts: { send: async () => undefined },
  };
  return { ctx: ctx as unknown as EngineCtx, calls, tables };
}

const market = (o: Row = {}): Row => ({ conditionId: '0xa', eventId: 'e', question: 'q', slug: 'q', active: true, resolved: false, tickSize: 0.01, minOrderSize: 5, feeRate: 0, endDate: '2027-06-01T00:00:00Z', category: 'politics', ...o });
const wiggle = (endMs: number, minutes: number) => Array.from({ length: minutes }, (_, i) => ({ tsMs: endMs - (minutes - i) * MIN, close: 0.5 + 0.01 * Math.sin(i / 7) }));

/** A service that answers every series with a band of the given half-width. */
const answer = (width: number) => async (_: unknown, init: { body: string }) => {
  const req = JSON.parse(init.body);
  const fill = (x: number) => Array(req.horizon).fill(x);
  return new Response(JSON.stringify({ forecasts: req.series.map((s: Row) => ({ id: s.id, point: fill(0.5), q10: fill(0.5 - width), q50: fill(0.5), q90: fill(0.5 + width), model: MODEL })) }), { status: 200 });
};

const run = (ctx: EngineCtx) => forecastPaths(ctx, {} as never, {} as never) as Promise<{ result: Row }>;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  config.modal.url = 'http://forecaster.test';
});
afterEach(() => {
  config.modal.url = '';
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('forecast task', () => {
  it('asks for every market in one request and stores the model’s band next to the random walk’s', async () => {
    const f = vi.fn(answer(0.07));
    vi.stubGlobal('fetch', f);
    const { ctx, tables } = fakeCtx({ market: [market(), market({ conditionId: '0xb' })] }, { '0xa': wiggle(NOW, 600), '0xb': wiggle(NOW, 600) });
    const r = await run(ctx);
    expect(f).toHaveBeenCalledTimes(1);
    expect(r.result).toMatchObject({ written: 2, sampled: 12, gateBand: NAIVE });
    expect(new Set(tables.pathBand!.map(b => `${b.horizonMin}:${b.model}`))).toEqual(new Set([NAIVE, ADAPTIVE_BAND, MODEL].flatMap(m => [`30:${m}`, `120:${m}`])));
    for (const b of tables.pathBand!) expect(b.q10 <= b.q50 && b.q50 <= b.q90).toBe(true);
    // an unproven model draws the line, the random walk still sets the gate
    const p = tables.pathForecast![0];
    expect(p.q90[0] - p.q10[0]).toBeLessThan(0.05);
    expect(p.model).toContain(`band ${NAIVE}`);
  });

  it('keeps the hybrid band off by default, and behind its own record when switched on', async () => {
    expect(config.modal.bandHybrid).toBe(false);
    // a model whose median is off (0.6 against a last price near 0.5) with a 7-point half-width
    const off = async (_: unknown, init: { body: string }) => {
      const req = JSON.parse(init.body);
      const fill = (x: number) => Array(req.horizon).fill(x);
      return new Response(JSON.stringify({ forecasts: req.series.map((s: Row) => ({ id: s.id, point: fill(0.6), q10: fill(0.53), q50: fill(0.6), q90: fill(0.67), model: MODEL })) }), { status: 200 });
    };
    vi.stubGlobal('fetch', vi.fn(off));
    const bars = { '0xa': wiggle(NOW, 600) };
    const last = bars['0xa'][bars['0xa'].length - 1].close;
    const HYBRID = centredName(MODEL);
    const now = NOW / MIN;
    // a scored record in which the hybrid has beaten the random walk and the model's own band has not
    const record = Array.from({ length: 400 }, (_, i) => {
      const tight = { q10: 0.49, q50: 0.5, q90: 0.51 };
      const wide = { q10: 0.3, q50: 0.45, q90: 0.7 };
      const at = { conditionId: `0x${i % 10}`, madeAtMin: now - 1440 * (1 + (i % 8)) - i, horizonMin: 30, realized: 0.5, scoredAt: tsFromMs(NOW) };
      return [{ ...at, key: `h${i}`, model: HYBRID, ...tight }, { ...at, key: `m${i}`, model: MODEL, ...wide }, { ...at, key: `n${i}`, model: NAIVE, ...wide }];
    }).flat();

    // flag off: the hybrid is neither sampled nor allowed to set the gate, whatever its record says
    const a = fakeCtx({ market: [market()], pathBand: [...record] }, bars);
    expect((await run(a.ctx)).result.gateBand).toBe(NAIVE);
    expect(a.tables.pathBand!.filter(b => b.key.endsWith(HYBRID) && b.realized === undefined)).toHaveLength(0);
    expect(a.tables.pathForecast![0].model).toBe(`${MODEL}, band ${NAIVE}`);

    config.modal.bandHybrid = true;
    try {
      // flag on, no record yet: the hybrid is sampled next to the others and the random walk keeps the gate
      const b = fakeCtx({ market: [market()] }, bars);
      expect((await run(b.ctx)).result.gateBand).toBe(NAIVE);
      const sampled = b.tables.pathBand!.filter(x => x.model === HYBRID);
      expect(sampled.map(x => x.horizonMin).sort((x, y) => x - y)).toEqual([30, 120]);
      for (const x of sampled) {
        expect(x.q50).toBeCloseTo(last, 9);
        expect(x.q10).toBeLessThan(last);
        expect(x.q90).toBeGreaterThan(last);
        expect(x.q90 - x.q10).toBeGreaterThan(0.1); // the model's width survives the move
      }
      expect(b.tables.pathForecast![0].model).toBe(`${MODEL}, band ${NAIVE}`);
      // flag on and the hybrid has earned it: its band, centred on the last price, reaches the gate
      const c = fakeCtx({ market: [market()], pathBand: [...record] }, bars);
      expect((await run(c.ctx)).result.gateBand).toBe(HYBRID);
      const p = c.tables.pathForecast![0];
      expect(p.model).toBe(`${MODEL}, band centred`);
      expect(p.q10[0]).toBeLessThan(last);
      expect(p.q90[0]).toBeGreaterThan(last);
      expect(p.q10[0]).toBeLessThan(0.53); // not the model's own band, which sits wholly above the price
    } finally {
      config.modal.bandHybrid = false;
    }
  });

  it('samples a market again only when its last sample has run its course', async () => {
    vi.stubGlobal('fetch', vi.fn(answer(0.07)));
    const bars = { '0xa': wiggle(NOW + 200 * MIN, 900) };
    const { ctx } = fakeCtx({ market: [market()] }, bars);
    expect((await run(ctx)).result.sampled).toBe(6);
    vi.setSystemTime(NOW + 10 * MIN);
    expect((await run(ctx)).result.sampled).toBe(0);
    vi.setSystemTime(NOW + 120 * MIN);
    expect((await run(ctx)).result.sampled).toBe(6);
  });

  it('writes the random walk when the service fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    const { ctx, tables } = fakeCtx({ market: [market()] }, { '0xa': wiggle(NOW, 600) });
    expect((await run(ctx)).result).toMatchObject({ written: 1, model: NAIVE, gateBand: NAIVE });
    expect(tables.pathForecast![0].model).toBe(NAIVE);
  });

  it('hands the gate to the model only once it has beaten the random walk', async () => {
    vi.stubGlobal('fetch', vi.fn(answer(0.07)));
    const now = NOW / MIN;
    // ten markets over eight days; the model's band is always right and tighter
    const record = (loss: 'model' | 'naive') =>
      Array.from({ length: 400 }, (_, i) => {
        const tight = { q10: 0.49, q50: 0.5, q90: 0.51 };
        const wide = { q10: 0.3, q50: 0.45, q90: 0.7 };
        const at = { conditionId: `0x${i % 10}`, madeAtMin: now - 1440 * (1 + (i % 8)) - i, horizonMin: 30, realized: 0.5, scoredAt: tsFromMs(NOW) };
        return [
          { ...at, key: `m${i}`, model: MODEL, ...(loss === 'naive' ? tight : wide) },
          { ...at, key: `n${i}`, model: NAIVE, ...(loss === 'naive' ? wide : tight) },
        ];
      }).flat();
    const good = fakeCtx({ market: [market()], pathBand: record('naive') }, { '0xa': wiggle(NOW, 600) });
    expect((await run(good.ctx)).result.gateBand).toBe(MODEL);
    expect(good.tables.pathForecast![0]).toMatchObject({ model: MODEL });
    expect(good.tables.pathForecast![0].q90[0]).toBeCloseTo(0.57, 9);
    // a model that has earned the gate still cannot hand it a band without width
    vi.stubGlobal('fetch', vi.fn(answer(0)));
    const flat = fakeCtx({ market: [market()], pathBand: record('naive') }, { '0xa': wiggle(NOW, 600) });
    expect((await run(flat.ctx)).result.gateBand).toBe(MODEL);
    expect(flat.tables.pathForecast![0]).toMatchObject({ model: `${MODEL}, band ${NAIVE}` });
    expect(flat.tables.pathForecast![0].q90[0]).toBeGreaterThan(flat.tables.pathForecast![0].q10[0]);
    vi.stubGlobal('fetch', vi.fn(answer(0.07)));
    const bad = fakeCtx({ market: [market()], pathBand: record('model') }, { '0xa': wiggle(NOW, 600) });
    expect((await run(bad.ctx)).result.gateBand).toBe(NAIVE);
    // the report says who sets the gate and why
    expect(bandReport(bad.ctx.conn, MODEL)).toMatchObject({ gateBand: NAIVE, models: [{ model: MODEL, n: 400, beats: false }] });
  });
});

describe('the recalibrated walk', () => {
  const scales = [{ key: `${ADAPTIVE_BAND}:30`, model: ADAPTIVE_BAND, horizonMin: 30, scale: 0.5 }, { key: `${ADAPTIVE_BAND}:120`, model: ADAPTIVE_BAND, horizonMin: 120, scale: 0.8 }];
  const width = (b: Row) => logit(b.q90) - logit(b.q10);
  const now = NOW / MIN;
  /** 1,000 cases on 20 events over 10 days: one price in five leaves the narrow band, `both` of them the raw one too */
  const record = (both: number) =>
    Array.from({ length: 1000 }, (_, i) => {
      const at = { conditionId: `0x${i % 40}`, madeAtMin: now - 1440 * (1 + (i % 10)) - i, horizonMin: 30, priceAtMade: 0.5, q50: 0.5, realized: outcome((i * 387) % 1000, both), scoredAt: tsFromMs(NOW) };
      return [{ ...at, key: `n${i}`, model: NAIVE, q10: 0.4, q90: 0.6 }, { ...at, key: `a${i}`, model: ADAPTIVE_BAND, q10: 0.45, q90: 0.55 }];
    }).flat();
  const outcome = (u: number, both: number) => (u < 1000 * both ? 0.61 : u < 200 ? 0.56 : u < 900 ? 0.53 : 0.5);
  const markets = () => [market(), ...Array.from({ length: 40 }, (_, i) => market({ conditionId: `0x${i}`, eventId: `e${i % 20}` }))];

  it('is stored beside the raw one, drawn with the scale each horizon has learned', async () => {
    config.modal.url = '';
    const { ctx, tables } = fakeCtx({ market: [market()], bandScale: scales }, { '0xa': wiggle(NOW, 600) });
    expect((await run(ctx)).result).toMatchObject({ sampled: 4, gateBand: NAIVE, adaptive: 'collecting' });
    const of = (model: string, horizonMin: number) => tables.pathBand!.find(b => b.model === model && b.horizonMin === horizonMin)!;
    expect(width(of(ADAPTIVE_BAND, 30)) / width(of(NAIVE, 30))).toBeCloseTo(0.5, 6);
    expect(width(of(ADAPTIVE_BAND, 120)) / width(of(NAIVE, 120))).toBeCloseTo(0.8, 6);
    expect(tables.pathForecast![0].model).toBe(NAIVE);
  });

  it('takes the gate only when the acceptance rule passes', async () => {
    config.modal.url = '';
    const gate = async (rows: Row[]) => {
      const { ctx, tables } = fakeCtx({ market: markets(), bandScale: scales, pathBand: rows }, { '0xa': wiggle(NOW, 600) });
      const { result } = await run(ctx);
      const raw = tables.pathBand!.find(b => b.conditionId === '0xa' && b.model === NAIVE && b.horizonMin === 30)!;
      return { result, model: tables.pathForecast![0].model, share: width({ q10: tables.pathForecast![0].q10[5], q90: tables.pathForecast![0].q90[5] }) / width(raw) };
    };
    const passed = await gate(record(0.12));
    expect(passed.result).toMatchObject({ gateBand: ADAPTIVE_BAND, adaptive: 'passed' });
    expect(passed.model).toBe(ADAPTIVE_BAND);
    expect(passed.share).toBeCloseTo(0.5, 6);
    // same coverage and a better loss, but it drops too many of the moves the raw band holds
    const failed = await gate(record(0));
    expect(failed.result.gateBand).toBe(NAIVE);
    expect(failed.result.adaptive).toMatch(/^failed: covers 77\.8% .* raw band 100\.0%$/);
    expect(failed.model).toBe(NAIVE);
    expect(failed.share).toBeCloseTo(1, 6);
  });
});

describe('the challenger', () => {
  const RIVAL = 'amazon/chronos-3-base';
  /** a service that knows both models, or an older one that ignores `model` */
  const service = (knows: boolean) => vi.fn(async (_: unknown, init: { body: string }) => {
    const res = await answer(0.02)(_, init);
    const { model } = JSON.parse(init.body);
    const { forecasts } = (await res.json()) as { forecasts: Row[] };
    return new Response(JSON.stringify({ forecasts: forecasts.map(f => ({ ...f, model: knows && model ? model : MODEL })) }), { status: 200 });
  });
  afterEach(() => {
    config.modal.challenger = '';
  });

  it('is off by default, and recorded without ever setting the gate when on', async () => {
    expect(config.modal.challenger).toBe('');
    config.modal.challenger = RIVAL;
    const f = service(true);
    vi.stubGlobal('fetch', f);
    // a record in which the challenger has beaten the walk
    const won = Array.from({ length: 400 }, (_, i) => {
      const at = { conditionId: `0x${i % 10}`, madeAtMin: NOW / MIN - 1440 * (1 + (i % 8)) - i, horizonMin: 30, realized: 0.5, priceAtMade: 0.5, scoredAt: tsFromMs(NOW) };
      return [{ ...at, key: `r${i}`, model: RIVAL, q10: 0.49, q50: 0.5, q90: 0.51 }, { ...at, key: `n${i}`, model: NAIVE, q10: 0.3, q50: 0.45, q90: 0.7 }];
    }).flat();
    const { ctx, tables } = fakeCtx({ market: [market()], pathBand: won }, { '0xa': wiggle(NOW, 600) });
    expect((await run(ctx)).result.gateBand).toBe(NAIVE);
    expect(bandReport(ctx.conn, MODEL).models.find(m => m.model === RIVAL)?.beats).toBe(true);
    expect(tables.pathBand!.filter(b => b.model === RIVAL && b.realized === undefined).map(b => b.horizonMin)).toEqual([30, 120]);
    expect(tables.pathForecast![0].model).toBe(`${MODEL}, band ${NAIVE}`);
    // it is asked only when a new sample is due
    vi.setSystemTime(NOW + 10 * MIN);
    f.mockClear();
    await run(ctx);
    expect(f.mock.calls.map(c => JSON.parse(c[1].body).model)).toEqual([undefined]);
  });

  it('files nothing under its name when the service answers with another model', async () => {
    config.modal.challenger = RIVAL;
    vi.stubGlobal('fetch', service(false));
    const { ctx, tables } = fakeCtx({ market: [market()] }, { '0xa': wiggle(NOW, 600) });
    await run(ctx);
    expect(new Set(tables.pathBand!.map(b => b.model))).toEqual(new Set([NAIVE, ADAPTIVE_BAND, MODEL]));
  });
});

describe('scoring', () => {
  const bar = (min: number, close: number) => ({ tsMs: min * MIN, close });

  it('takes the last price before the horizon, never one after it', () => {
    const bars = [bar(0, 0.4), bar(29, 0.45), bar(30, 0.9)];
    expect(realizedAt(bars, 30 * MIN)).toBe(0.45);
  });

  it('leaves a hole in our own tape unscored, and uses the outcome where the tape simply ends', () => {
    expect(realizedAt([bar(0, 0.4), bar(40, 0.5)], 30 * MIN, 1)).toBeUndefined();
    expect(realizedAt([bar(0, 0.4)], 30 * MIN)).toBeUndefined();
    expect(realizedAt([bar(0, 0.4)], 30 * MIN, 1)).toBe(1);
    expect(realizedAt([], 30 * MIN, 1)).toBeUndefined();
  });

  it('scores each band once, after its horizon', async () => {
    const made = NOW / MIN;
    const band = (horizonMin: number) => ({ key: `k${horizonMin}`, conditionId: '0xa', madeAtMin: made, horizonMin, model: NAIVE, q10: 0.4, q50: 0.5, q90: 0.6 });
    const { ctx, calls, tables } = fakeCtx({ market: [market()], pathBand: [band(30), band(120)] }, { '0xa': wiggle(NOW + 60 * MIN, 120) });
    expect(await scoreBands(ctx, NOW + 30 * MIN)).toBe(0);
    expect(await scoreBands(ctx, NOW + 40 * MIN)).toBe(1);
    expect(tables.pathBand![0].realized).toBeGreaterThan(0.4);
    expect(await scoreBands(ctx, NOW + 50 * MIN)).toBe(0);
    expect(calls.filter(c => c.name === 'scorePathBands')).toHaveLength(1);
  });

  it('does not take an outcome for a price when the engine itself was off', async () => {
    const band = { key: 'k', conditionId: '0xa', madeAtMin: NOW / MIN, horizonMin: 30, model: NAIVE, q10: 0.4, q50: 0.5, q90: 0.6 };
    const resolved = market({ resolved: true, outcomeYes: 1, active: false });
    const dark = fakeCtx({ market: [resolved], pathBand: [{ ...band }] }, { '0xa': wiggle(NOW, 60), '0xb': wiggle(NOW, 60) });
    expect(await scoreBands(dark.ctx, NOW + 600 * MIN)).toBe(0);
    const lit = fakeCtx({ market: [resolved], pathBand: [{ ...band }] }, { '0xa': wiggle(NOW, 60), '0xb': wiggle(NOW + 60 * MIN, 120) });
    expect(await scoreBands(lit.ctx, NOW + 600 * MIN)).toBe(1);
    expect(lit.tables.pathBand![0].realized).toBe(1);
  });
});

describe('the trade path', () => {
  const path = (ageMin: number, half: number) => ({ conditionId: '0xa', createdAt: tsFromMs(NOW - ageMin * MIN), stepSec: 300, q10: Array(24).fill(0.5 - half), q90: Array(24).fill(0.5 + half), model: NAIVE });
  const signal = { id: 1n, ref: 'sig', newsId: 9n, conditionId: '0xa', layer: 'swarm', expectedDelta: 0.1, halfLifeMin: 30, probMarket: 0.5, probYes: 0.6, confidence: 0.8, disagreement: 0.1, analogCount: 3, analogMeanDelta: 0.05, createdAt: tsFromMs(NOW) };
  const session = { id: 1n, mode: 'paper', status: 'running', risk: { ...DEFAULT_RISK, strategy: 'reaction' }, equityUsd: 1000, cashUsd: 1000, peakEquityUsd: 1000, dayStartEquityUsd: 1000 };
  const world = (paths: Row[]) => fakeCtx({ market: [market()], signal: [signal], session: [session], newsItem: [{ id: 9n, publishedAt: tsFromMs(NOW - MIN) }], pathForecast: paths }, { '0xa': wiggle(NOW, 600) });
  const verdict = async (w: ReturnType<typeof world>) => {
    await decide(w.ctx, {} as never, { signalRef: 'sig', sessionId: '1', mode: 'signal' } as never);
    return w.calls.find(c => c.name === 'recordDecision')!.args.decision as { verdict: string; reasons: string[] };
  };

  it('reads the newest stored band and ignores one that is too old', () => {
    const w = world([path(20, 0.2), path(5, 0.04)]);
    expect(noiseHalfWidth(w.ctx, '0xa', 30)).toBeCloseTo(0.04, 9);
    expect(noiseHalfWidth(world([path(config.bands.maxAgeMin + 1, 0.04)]).ctx, '0xa', 30)).toBeUndefined();
    expect(noiseHalfWidth(world([]).ctx, '0xa', 30)).toBeUndefined();
  });

  it('still rejects a move inside the noise', async () => {
    const d = await verdict(world([path(5, 0.3)]));
    expect(d.verdict).toBe('rejected');
    expect(d.reasons.join()).toMatch(/inside the market's normal noise/);
  });

  it('goes ahead without a fresh band and says so in the decision', async () => {
    const d = await verdict(world([path(300, 0.3)]));
    expect(d.verdict).toBe('approved');
    expect(d.reasons.join()).toMatch(/noise gate not applied/);
    expect((await verdict(world([path(5, 0.02)]))).reasons.join()).not.toMatch(/noise gate not applied/);
  });

  it('decides while the forecaster hangs, without a single model call of its own', async () => {
    let release: () => void = () => undefined;
    const hung = vi.fn(() => new Promise<Response>((_, reject) => { release = () => reject(new Error('gave up')); }));
    vi.stubGlobal('fetch', hung);
    const w = world([path(5, 0.02)]);
    const forecasting = run(w.ctx);
    await vi.waitFor(() => expect(hung).toHaveBeenCalledTimes(1));
    const t0 = performance.now();
    const d = await verdict(w);
    const ms = performance.now() - t0;
    expect(d.verdict).toBe('approved');
    expect(hung).toHaveBeenCalledTimes(1);
    // the forecaster is still hanging, so the decision cannot have waited for it
    expect(w.calls.some(c => c.name === 'insertPathForecast')).toBe(false);
    expect(ms).toBeLessThan(1000);
    release();
    // and once it is given up on, the random walk still gets written
    expect((await forecasting).result).toMatchObject({ written: 1, model: NAIVE });
  });
});

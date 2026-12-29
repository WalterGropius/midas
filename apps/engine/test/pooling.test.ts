import { logit, mulberry32, sigmoid } from '@midas/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// config reads the environment once, at import: a gateway key and nothing else
vi.hoisted(() => {
  for (const k of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'MIDAS_ALT_MODELS', 'MIDAS_GEMINI_VIA', 'OPENROUTER_API_KEY']) delete process.env[k];
  process.env.AI_GATEWAY_API_KEY = 'test';
});

import { config } from '../src/config';
import { swarm } from '../src/intel/swarm';
import { consensusCalibrator, fitPool, marketTrust, poolWeights } from '../src/learn/pooling';
import { altModelFor } from '../src/llm/alt';
import { usage } from '../src/llm/usage';
import { buildReportData, renderReport } from '../src/report';
import { decide } from '../src/trade/decide';
import { tsFromMs } from '../src/util/time';
import { decideCtx, payload, task } from './helpers/decide-ctx';

const ALT = config.gemini.altDefault;
const FLASH = config.gemini.flash;
const DAY = 86_400_000;

type Row = Record<string, any>;
const table = (rows: Row[], keys: string[] = []) => ({
  iter: () => rows[Symbol.iterator](),
  count: () => BigInt(rows.length),
  ...Object.fromEntries(keys.map(k => [k, { find: (v: unknown) => rows.find(r => r[k] === v), filter: (v: unknown) => rows.filter(r => r[k] === v) }])),
});

// ───────────────────────────── the swarm, over a fake gateway ─────────────────────────────

const market: Row = {
  conditionId: '0xm', question: 'Will it pass?', outcomeLabel: '', description: 'Resolves YES if it passes.', category: 'other', slug: 'pass', eventId: 'ev',
  active: true, resolved: false, liquidity: 250_000, endDate: new Date(Date.now() + 30 * DAY).toISOString(),
};

function swarmWorld(fitted: Row[] = [], quote = { bid: 0.41, ask: 0.43 }) {
  const written: { signals: Row[]; samples: Row[] } = { signals: [], samples: [] };
  const agents = Array.from({ length: 6 }, (_, i) => ({ id: BigInt(i + 1), name: `a${i}`, persona: 'p', instructions: `style ${i}`, status: 'active', tier: 'flash', niche: 'general', weight: 1 }));
  const ctx: any = {
    conn: {
      db: {
        newsItem: table([{ id: 1n, publishedAt: tsFromMs(Date.now()), title: 'Bill clears committee', summary: '', source: 'wire', url: '' }], ['id']),
        sessionMarket: table([{ sessionId: 1n, conditionId: '0xm', note: '' }], ['conditionId']),
        session: table([{ id: 1n, status: 'running', name: 's', thesis: '', intel: { swarmSize: 6, escalateDisagreement: 9, escalateEdge: 9 }, risk: { modelTrust: 0.25 } }], ['id']),
        agent: table(agents, ['status']),
        calibrator: table([], ['component']),
        fittedParam: table(fitted, ['key']),
      },
      reducers: {
        insertSignal: async (x: Row) => void written.signals.push(x),
        addCalibrationSamples: async ({ samples }: Row) => void written.samples.push(...samples),
      },
    },
    graph: { node: () => undefined, context: () => ({ text: '', lessons: [], lessonKeys: [], prior: { effN: 0, n: 0, mean: 0 } }) },
    hub: { market: () => market, bars1m: () => [], price: () => ({ mid: 0.42, ...quote }), fresh: () => true },
  };
  return { ctx, written };
}

/** Every request the engine sends, answered by `answer(model)`: a probability, or an error status. */
function gateway(answer: (model: string) => number | { status: number }) {
  const calls: { model: string; text: string }[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    calls.push({ model: body.model, text: JSON.stringify(body.messages) });
    const a = answer(body.model);
    if (typeof a !== 'number') return new Response('no', { status: a.status });
    const content = JSON.stringify({ probYes: a, shift: 0.1, shiftLow: 0, shiftHigh: 0.2, halfLifeMin: 20, confidence: 0.5, rationale: 'r' });
    return Response.json({ choices: [{ message: { content } }], usage: { prompt_tokens: 10, completion_tokens: 5 }, provider_metadata: { gateway: { cost: body.model === ALT ? '0.002' : '0.001' } } });
  });
  return calls;
}

const run = async (ctx: any) => (await swarm(ctx, task, { newsId: '1', conditionId: '0xm' })).result as Row;
const modelsOf = (w: { signals: Row[] }) => w.signals[0].forecasts.map((f: Row) => f.model);

describe('a second model family in the swarm', () => {
  beforeEach(() => vi.unstubAllGlobals());

  it('takes one seat when only a gateway key is set, blind to the price like the rest', async () => {
    const calls = gateway(m => (m === ALT ? 0.8 : 0.6));
    const { ctx, written } = swarmWorld();
    const before = usage.spent();
    await run(ctx);
    expect(modelsOf(written)).toEqual([FLASH, ALT, FLASH, FLASH, FLASH, FLASH]);
    for (const c of calls) expect(c.text).not.toMatch(/0\.42|42%|42¢/);
    // both the ledger and the signal carry the whole bill
    expect(usage.spent() - before).toBeCloseTo(0.007, 9);
    expect(written.signals[0].signal.costUsd).toBeCloseTo(0.007, 9);
  });

  it('is replaced by Flash when it fails, and the swarm goes on', async () => {
    const calls = gateway(m => (m === ALT ? { status: 400 } : 0.6));
    const { ctx, written } = swarmWorld();
    await run(ctx);
    expect(calls.filter(c => c.model === ALT)).toHaveLength(1);
    expect(modelsOf(written)).toEqual(Array(6).fill(FLASH));
    expect(written.signals[0].forecasts.map((f: Row) => f.agentId)).toEqual([1n, 2n, 3n, 4n, 5n, 6n]);
  });

  it('records what the fits need and a resolved market no longer shows', async () => {
    gateway(() => 0.6);
    const { ctx, written } = swarmWorld();
    await run(ctx);
    const state = JSON.parse(written.samples.find(s => s.component === 'market:resolution')!.state);
    expect(state).toMatchObject({ liquidityUsd: 250_000, weights: { 1: 1, 6: 1 } });
    expect(state.hoursLeft).toBeCloseTo(720, 0);
  });

  it('gives the live gate no benchmark from a book nobody quotes', async () => {
    gateway(() => 0.6);
    const { ctx, written } = swarmWorld([], { bid: 0.02, ask: 0.98 });
    await run(ctx);
    expect(written.samples.map(s => s.component)).toEqual(['consensus:resolution']);
  });

  it('is weighted as fitted only while the row is in use and the same models answered', async () => {
    const row = (inUse: boolean, line = `${FLASH}+${ALT}`) => ({ key: `pool:${line}`, inUse, value: JSON.stringify({ weights: { [FLASH]: 0, [ALT]: 1 } }) });
    const pooled = async (fitted: Row[], answer = (m: string): number | { status: number } => (m === ALT ? 0.8 : 0.6)) => {
      gateway(answer);
      const { ctx, written } = swarmWorld(fitted);
      await run(ctx);
      return written.samples.find(s => s.component === 'consensus:resolution')!.prob;
    };
    const today = await pooled([]);
    expect(today).toBeLessThan(0.65);
    expect(await pooled([row(false)])).toBe(today);
    expect(await pooled([row(true, `${FLASH}+other/model`)])).toBe(today);
    expect(await pooled([row(true)])).toBeCloseTo(0.8, 9);
    // the second family failed this time: its weight must not fall on nobody
    expect(await pooled([row(true)], m => (m === ALT ? { status: 400 } : 0.6))).toBeCloseTo(0.6, 9);
  });
});

describe('which seats another family gets', () => {
  const seats = () => [0, 1, 2, 3].map(altModelFor);
  const withConfig = (altModels: string[], apiKey: string, f: () => void) => {
    const old = [config.gemini.altModels, config.gateway.apiKey] as const;
    [config.gemini.altModels, config.gateway.apiKey] = [altModels, apiKey];
    try {
      f();
    } finally {
      [config.gemini.altModels, config.gateway.apiKey] = old;
    }
  };
  it('one by default, every other seat when models are named, none without a key or when switched off', () => {
    withConfig([], 'k', () => expect(seats()).toEqual([undefined, ALT, undefined, undefined]));
    withConfig(['x/a', 'x/b'], 'k', () => expect(seats()).toEqual([undefined, 'x/a', undefined, 'x/b']));
    withConfig(['none'], 'k', () => expect(seats()).toEqual(Array(4).fill(undefined)));
    withConfig([], '', () => expect(seats()).toEqual(Array(4).fill(undefined)));
    withConfig(['x/a'], '', () => expect(seats()).toEqual(Array(4).fill(undefined)));
  });
});

// ───────────────────────────── the fitted values on the live path ─────────────────────────────

describe('fitted market weight', () => {
  const at = (days: number, liquidity: number) => ({ liquidity, endDate: new Date(Date.now() + days * DAY).toISOString() });
  const ctx = (rows: Row[]) => ({ conn: { db: { fittedParam: table(rows, ['key']), calibrator: table([], ['component']) } } }) as any;
  const row = (key: string, trust: unknown, inUse = true) => ({ key, inUse, value: JSON.stringify({ trust }) });

  it('lowers modelTrust in its own bucket and never raises it', () => {
    const c = ctx([row('blend:deep:>=14d', 0.05), row('blend:thin:>=14d', 0.9), row('blend:medium:>=14d', 0.01, false)]);
    expect(marketTrust(c, at(30, 500_000), 'swarm', 0.25)).toBe(0.05);
    expect(marketTrust(c, at(30, 500), 'swarm', 0.25)).toBe(0.25);
    expect(marketTrust(c, at(30, 50_000), 'swarm', 0.25)).toBe(0.25);
    expect(marketTrust(c, at(5, 500_000), 'swarm', 0.25)).toBe(0.25);
    // fitted on swarm forecasts, silent about the supervisor's
    expect(marketTrust(c, at(30, 500_000), 'pro', 0.25)).toBe(0.25);
  });
  it('falls back to the weight for all markets, and ignores a broken row', () => {
    expect(marketTrust(ctx([row('blend:all', 0.1)]), at(30, 500), 'swarm', 0.25)).toBe(0.1);
    for (const bad of [-1, 'x', null]) expect(marketTrust(ctx([row('blend:all', bad)]), at(30, 500), 'swarm', 0.25)).toBe(0.25);
    expect(marketTrust(ctx([{ key: 'blend:all', inUse: true, value: '{' }]), at(30, 500), 'swarm', 0.25)).toBe(0.25);
  });
  it('turns a value trade down where the model has earned no weight', async () => {
    const o = { risk: { strategy: 'value' as const }, signal: { layer: 'swarm', analogCount: 3, analogMeanDelta: 0.1 }, session: { strategyCaps: [] } };
    const free = decideCtx(o);
    await decide(free.ctx, task, payload);
    const held = decideCtx({ ...o, fitted: [row('blend:all', 0)] });
    await decide(held.ctx, task, payload);
    expect(free.decisions[0].codes).not.toContain('below_hurdle');
    expect(free.decisions[0].fairProb).toBeGreaterThan(0.55);
    expect(held.decisions[0].codes).toContain('below_hurdle');
    expect(held.decisions[0].fairProb).toBeCloseTo(0.5, 9);
  });
  it('a fitted slope is applied inside the sane range, to the pool it was fitted on', () => {
    const slope = (a: number, learned = false) => consensusCalibrator(ctx([{ key: 'extremize:default-pool', inUse: true, value: JSON.stringify({ slope: a }) }]), learned).a;
    expect(slope(1.1)).toBe(1.1);
    expect(slope(9)).toBe(config.intel.extremize);
    // nor is one fitted on the other pool
    expect(slope(1.1, true)).toBe(config.intel.extremize);
  });
  it('pool weights that miss a model are not applied', () => {
    expect(poolWeights(ctx([{ key: 'pool:a+b', inUse: true, value: '{"weights":{"a":1}}' }]), ['a', 'b'])).toBeUndefined();
  });
});

// ───────────────────────────── the fit task and the report, from ledger rows ─────────────────────────────

/** Swarm forecasts on resolved questions; the second family is the one that knows something. */
function ledger(events: number) {
  const rng = mulberry32(3);
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
  const t = { calibrationSample: [] as Row[], signal: [] as Row[], agentForecast: [] as Row[], fittedParam: [] as Row[], strategyTrial: [] as Row[] };
  for (let i = 0; i < events; i++) {
    const truth = 1.2 * gauss();
    const outcome = rng() < sigmoid(truth) ? 1 : 0;
    const probs = [sigmoid(truth + 4 * gauss()), sigmoid(truth + 4 * gauss()), sigmoid(truth + 0.2 * gauss())];
    const pooled = sigmoid(probs.reduce((s, p) => s + logit(p), 0) / 3);
    const createdAt = tsFromMs(Date.UTC(2026, 5, 1) + i * 3_600_000);
    const sample = (component: string, prob: number, state = '') => t.calibrationSample.push({ component, refId: `s${i}|0x${i}`, prob, state, outcome, eventId: `e${i}`, createdAt });
    sample('consensus:resolution', pooled);
    sample('fair:resolution', pooled);
    sample('market:resolution', sigmoid(truth + 0.1 * gauss()), JSON.stringify({ liquidityUsd: 500_000, hoursLeft: 900, weights: {} }));
    t.signal.push({ id: BigInt(i), ref: `s${i}`, layer: 'swarm', costUsd: 0.007, createdAt });
    probs.forEach((probYes, k) => t.agentForecast.push({ signalId: BigInt(i), agentId: BigInt(k), probYes, model: k === 2 ? ALT : FLASH }));
  }
  return t;
}

describe('the fit task', () => {
  it('writes the trial first, puts only what passed in use, and does not test the same evidence twice', async () => {
    const t = ledger(800);
    const order: string[] = [];
    const db = Object.fromEntries(Object.entries({ ...t, calibrator: [] }).map(([k, rows]) => [k, table(rows, ['key', 'component'])]));
    const ctx: any = {
      conn: {
        db,
        reducers: {
          recordStrategyTrials: async ({ trials }: Row) => void (order.push('trials'), t.strategyTrial.push(...trials)),
          upsertFittedParams: async ({ rows }: Row) => void (order.push('params'), t.fittedParam.push(...rows)),
        },
      },
    };
    await fitPool(ctx, task, {});
    expect(order).toEqual(['trials', 'params']);
    const row = (key: string) => t.fittedParam.find(r => r.key === key)!;
    const pool = row(`pool:${[FLASH, ALT].sort().join('+')}`);
    expect(pool.inUse).toBe(true);
    expect(pool.low).toBeGreaterThan(0);
    expect(poolWeights(ctx, [FLASH, ALT, FLASH])![ALT]).toBeGreaterThan(0.8);
    // the model adds nothing to this price, but 273 events cannot show it: the default stays, and so does the record of the try
    expect(JSON.parse(row('blend:all').value).trust).toBeLessThan(0.05);
    expect(row('blend:all').low).toBeLessThan(0);
    expect(marketTrust(ctx, { liquidity: 500_000, endDate: new Date(Date.now() + 40 * DAY).toISOString() }, 'swarm', 0.25)).toBe(0.25);
    // one trial per fit, used or not
    expect(t.strategyTrial.map(x => x.variant).sort()).toEqual(t.fittedParam.map(r => r.key).sort());
    expect(t.strategyTrial.every(x => x.source === 'fit' && /@(400|800)$/.test(x.id))).toBe(true);
    expect((await fitPool(ctx, task, {})).result).toEqual({ fitted: [] });
  });
});

describe('the report', () => {
  const conn = (t: Record<string, Row[]>) => ({ db: new Proxy({}, { get: (_, k: string) => ({ ...table(t[k] ?? [], ['key', 'id', 'component', 'sessionId']) }) }) }) as any;
  it('prints all three pools against the market with their intervals, and what a question costs', () => {
    const text = renderReport(buildReportData(conn({ ...ledger(200) }), Date.now()));
    for (const s of ['Flash only', '+ second family, equal weights', 'learned weights', 'extremize 1.0, slope 1.0', 'model weight 0.25', 'deep book']) expect(text).toContain(s);
    expect(text).toMatch(/Flash only +all +0\.\d{4} vs market 0\.\d{4} +\+0\.\d{4} \[\+0\.\d{4}, \+0\.\d{4}\] +n=80/);
    expect(text).toMatch(/swarm of google and openai +\$0\.0070 per question/);
  });
  it('says nothing before a question has resolved', () => {
    const d = buildReportData(conn({}), Date.now());
    expect(d.extra).not.toHaveProperty('pooling');
    expect(d.extra).not.toHaveProperty('swarmCost');
  });
});

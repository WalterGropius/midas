import { describe, expect, it } from 'vitest';
import {
  blendKey, fitModelWeight, fitPooling, fitPoolWeights, logit, mulberry32, poolCases, poolingTable, poolKey, poolLearned, sigmoid, slopeKey, splitByEvent, swarmCost, testPoint,
  type FitOptionsAll, type PoolCase, type PoolRows,
} from '../src/index';

const FLASH = 'gemini-3.8-flash';
const ALT = 'openai/other';
const OPTS: FitOptionsAll = { trim: 0.1, defaultSlope: 1.5, weightsInUse: new Map(), tested: new Map(), tries: { pool: 0, extremize: 0, blend: 0 } };

/** Questions whose true log-odds are known; each reader sees them through its own noise. */
function world(n: number, o: { flash?: number; alt?: number; market?: number; seed?: number; perEvent?: number } = {}): PoolCase[] {
  const rng = mulberry32(o.seed ?? 7);
  const gauss = () => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
  return Array.from({ length: n }, (_, i) => {
    const truth = 1.2 * gauss();
    const seen = (sd: number) => sigmoid(truth + sd * gauss());
    const y = rng() < sigmoid(truth) ? 1 : 0;
    const flash = [seen(o.flash ?? 0.5), seen(o.flash ?? 0.5)];
    const alt = seen(o.alt ?? 0.5);
    const members = [...flash.map(prob => ({ model: FLASH, prob, weight: 1 })), { model: ALT, prob: alt, weight: 1 }];
    const pooled = sigmoid(members.reduce((s, m) => s + logit(m.prob), 0) / 3);
    return { event: `e${i}`, atMs: i, members, pooled, fair: pooled, market: seen(o.market ?? 0.3), y, liquidity: 'deep', time: '>=14d' };
  });
}

describe('what counts as evidence', () => {
  const at = (ms: number) => ({ microsSinceUnixEpoch: BigInt(ms) * 1000n });
  const sample = (ref: string, component: string, prob: number, outcome?: number, state = '') => ({ component, refId: `${ref}|0x${ref}`, prob, outcome, state, eventId: 'ev', createdAt: at(5) });
  const rows: PoolRows = {
    samples: [
      ...[['a', 1], ['b', undefined]].flatMap(([ref, y]) => [
        sample(ref as string, 'consensus:resolution', 0.6, y as number),
        sample(ref as string, 'fair:resolution', 0.65, y as number),
        sample(ref as string, 'market:resolution', 0.5, y as number, JSON.stringify({ liquidityUsd: 50_000, hoursLeft: 100, weights: { 7: 1.4 } })),
      ]),
      sample('c', 'consensus:resolution', 0.6, 1), // its market price was never recorded
    ],
    signals: [{ id: 1n, ref: 'a' }, { id: 2n, ref: 'b' }, { id: 3n, ref: 'c' }],
    forecasts: [{ signalId: 1n, agentId: 7n, probYes: 0.7, model: FLASH }, { signalId: 1n, agentId: 8n, probYes: 0.5, model: ALT }, { signalId: 2n, agentId: 7n, probYes: 0.9, model: FLASH }],
  };
  it('is a resolved question with the price at forecast time, and nothing else', () => {
    expect(poolCases(rows)).toEqual([
      { event: 'ev', atMs: 5, pooled: 0.6, fair: 0.65, market: 0.5, y: 1, liquidity: 'medium', time: '3-14d', members: [{ model: FLASH, prob: 0.7, weight: 1.4 }, { model: ALT, prob: 0.5, weight: 1 }] },
    ]);
  });
  it('keeps every forecast on one event on the same side of the split', () => {
    const cases = world(10).map((c, i) => ({ ...c, event: i === 9 ? 'e0' : c.event }));
    const { train, heldOut } = splitByEvent(cases);
    expect(train.map(c => c.event)).toContain('e0');
    expect(heldOut.map(c => c.event)).not.toContain('e0');
    expect(train.length + heldOut.length).toBe(10);
  });
});

describe('pool weights', () => {
  it('go to the model that knows something', () => {
    const w = fitPoolWeights(world(400, { flash: 4, alt: 0.2 }))!;
    expect(w[ALT]).toBeGreaterThan(0.8);
    expect(w[ALT] + w[FLASH]).toBeCloseTo(1, 9);
  });
  it('a model with weight 0 has no say', () => {
    const ms = [{ model: FLASH, prob: 0.9 }, { model: ALT, prob: 0.3 }];
    expect(poolLearned(ms, { [FLASH]: 0, [ALT]: 1 }, 0.1)).toBeCloseTo(0.3, 9);
  });
  it('are used after beating both the equal pool and the pool in use, on later questions', () => {
    const cases = world(800, { flash: 4, alt: 0.2 });
    const r = fitPooling(cases, OPTS).find(x => x.kind === 'pool')!;
    expect(r.key).toBe(poolKey(`${FLASH}+${ALT}`));
    expect(r.inUse).toBe(true);
    expect(r.test.events).toBe(320);
    // fitness weights that had already found the good model leave nothing to gain
    const known = cases.map(c => ({ ...c, members: c.members.map(m => ({ ...m, weight: m.model === ALT ? 1 : 1e-6 })) }));
    const again = fitPooling(known, OPTS).find(x => x.kind === 'pool')!;
    expect(again.test.passed).toBe(true);
    expect(again.inUse).toBe(false);
  });
  it('are not used when the models are equally good', () => {
    for (const seed of [1, 2, 3, 4]) expect(fitPooling(world(800, { seed }), OPTS).find(x => x.kind === 'pool')!.inUse).toBe(false);
  });
  it('never see the outcomes they are judged on', () => {
    const cases = world(400, { flash: 4, alt: 0.2 });
    const flipped = cases.map((c, i) => (i >= 240 ? { ...c, y: 1 - c.y } : c));
    const [a, b] = [cases, flipped].map(cs => fitPooling(cs, OPTS).find(x => x.kind === 'pool')!);
    expect(b.value).toEqual(a.value);
    expect(a.test.gain).toBeGreaterThan(0);
    expect(b.test.gain).toBeLessThan(a.test.gain / 2);
  });
});

describe('the slope', () => {
  it('belongs to the pool in use: a switch to a better pool brings its own', () => {
    // two noisy Flash members need flattening; the other model, alone, does not
    const cases = world(800, { flash: 4, alt: 0.2 });
    const r = fitPooling(cases, OPTS).filter(x => x.kind === 'extremize');
    expect(r.map(x => x.key)).toEqual([slopeKey(true)]);
    expect(r[0].value.slope!).toBeGreaterThan(0.85);
    // the same record while the equal pool stays in use
    const tested = new Map([[poolKey(`${FLASH}+${ALT}`), 800]]);
    const kept = fitPooling(cases, { ...OPTS, tested }).find(x => x.kind === 'extremize')!;
    expect(kept.key).toBe(slopeKey(false));
    expect(kept.value.slope!).toBeLessThan(0.75);
  });
});

describe('market weight', () => {
  it('drops to nothing when the model knows nothing the price does not, and is then used', () => {
    const r = fitPooling(world(1600, { flash: 5, alt: 5, market: 0.1 }), OPTS).find(x => x.key === blendKey('deep:>=14d'))!;
    expect(r.value.trust!).toBeLessThan(0.05);
    expect(r.inUse).toBe(true);
  });
  it('is capped at the default however good the model is', () => {
    const blends = fitPooling(world(1600, { flash: 0.05, alt: 0.05, market: 3 }), OPTS).filter(x => x.kind === 'blend');
    expect(blends).toHaveLength(2);
    for (const r of blends) {
      expect(r.uncapped!).toBeGreaterThan(0.6);
      expect(r.value.trust).toBe(0.25);
      expect(r.inUse).toBe(false);
    }
  });
  it('is fitted only where the value playbook trades', () => {
    const cases = world(400).map(c => ({ ...c, time: '<3d' as const }));
    expect(fitPooling(cases, OPTS).filter(x => x.kind === 'blend')).toEqual([]);
  });
  it('counts an event once however many forecasts it has', () => {
    const cases = world(200);
    const loud = cases.flatMap((c, i) => (i === 0 ? Array.from({ length: 200 }, () => c) : [c]));
    expect(fitModelWeight(loud)).toBeCloseTo(fitModelWeight(cases), 6);
    expect(testPoint(new Set(loud.map(c => c.event)).size)).toBe(200);
  });
});

describe('when a fit is tested', () => {
  it('waits for each doubling of the evidence', () => {
    expect([99, 100, 199, 200, 399, 400, 1000].map(testPoint)).toEqual([0, 100, 100, 200, 200, 400, 800]);
    const cases = world(150);
    const first = fitPooling(cases, OPTS);
    expect(first.length).toBeGreaterThan(0);
    const tested = new Map(first.map(r => [r.key, r.testPoint]));
    expect(fitPooling(cases, { ...OPTS, tested })).toEqual([]);
  });
  it('asks more of the hundredth try than of the first', () => {
    // seed chosen so that the slope test passes alone, but not by much
    const cases = world(400, { flash: 1.4, alt: 1.4, seed: 1 });
    const slopeTest = (tries: number) => fitPooling(cases, { ...OPTS, defaultSlope: 2, tries: { ...OPTS.tries, extremize: tries } }).find(x => x.key === slopeKey(false))!;
    expect(slopeTest(0).inUse).toBe(true);
    expect(slopeTest(2000).test.passed).toBe(true);
    expect(slopeTest(2000).inUse).toBe(false);
  });
});

describe('the table', () => {
  it('shows every setting on the same held-out questions, losers included', () => {
    const rows = poolingTable(world(300), { trim: 0.1, defaultSlope: 1.5 });
    const all = rows.filter(r => r.bucket === 'all');
    expect(all.filter(r => r.table === 'pool').map(r => r.setting)).toEqual(['Flash only', '+ second family, equal weights', 'learned weights']);
    expect(all.filter(r => r.table === 'slope')).toHaveLength(4);
    expect(new Set(all.filter(r => r.table !== 'blend').map(r => r.events))).toEqual(new Set([120]));
    const worse = all.find(r => r.setting === 'Flash only')!;
    expect(worse.diff).toBeCloseTo(worse.brier - worse.marketBrier, 9);
    expect(worse.diff).toBeGreaterThan(0);
  });
  it('gives no interval and no fit on a handful of events', () => {
    const rows = poolingTable(world(20), { trim: 0.1, defaultSlope: 1.5 });
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.low).toBeUndefined();
    expect(rows.some(r => /learned|fitted/.test(r.setting))).toBe(false);
  });
  it('has nothing to show before anything has resolved', () => {
    expect(poolingTable([], { trim: 0.1, defaultSlope: 1.5 })).toEqual([]);
  });
});

describe('cost of a question', () => {
  const at = (ms: number) => ({ microsSinceUnixEpoch: BigInt(ms) * 1000n });
  it('is split by family and compared between line-ups', () => {
    const rows = swarmCost({
      usage: [
        { route: 'swarm#s1', model: FLASH, hour: at(1000), costUsd: 0.04 },
        { route: 'swarm-alt#s1', model: ALT, hour: at(2000), costUsd: 0.03 },
        { route: 'deliberate#s1', model: 'gemini-pro', hour: at(2000), costUsd: 9 },
      ],
      signals: [
        { id: 1n, layer: 'swarm', costUsd: 0.02, createdAt: at(1500) },
        { id: 2n, layer: 'swarm', costUsd: 0.05, createdAt: at(2500) },
        { id: 3n, layer: 'pro', costUsd: 1, createdAt: at(2500) },
        { id: 4n, layer: 'swarm', costUsd: 0.04, createdAt: at(10) }, // before the ledger's first row
      ],
      forecasts: [{ signalId: 1n, model: FLASH }, { signalId: 2n, model: FLASH }, { signalId: 2n, model: ALT }, { signalId: 3n, model: 'gemini-pro' }, { signalId: 4n, model: FLASH }],
    });
    const per = (who: string, scope: string) => rows.find(r => r.who === who && r.scope === scope)?.usdPerQuestion;
    expect(per('google', 'family')).toBeCloseTo(0.02, 9);
    expect(per('openai', 'family')).toBeCloseTo(0.03, 9);
    expect(per('google', 'swarm')).toBeCloseTo(0.03, 9);
    expect(per('google+openai', 'swarm')).toBeCloseTo(0.05, 9);
  });
});

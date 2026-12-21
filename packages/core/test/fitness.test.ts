import { describe, expect, it } from 'vitest';
import { chooseReplacements, fitnessWeights, gainsByMarket, logScoreGain, mulberry32, populationFitness, type SkillObs } from '../src';

const LN2 = Math.log(2);

/** n markets priced at `m`, resolving at rate `truth`, on which the agent says `say`. */
function record(agent: string, n: number, say: number, truth: number, m = 0.5, from = 0): SkillObs[] {
  return Array.from({ length: n }, (_, i) => ({ agent, market: `m${from + i}`, prob: say, benchmark: m, y: i < Math.round(truth * n) ? 1 : 0 }));
}

describe('log-score gain', () => {
  it('is zero for repeating the market, and what the market missed otherwise', () => {
    expect(logScoreGain(0.3, 0.3, 1)).toBe(0);
    expect(logScoreGain(1, 0.5, 1)).toBeCloseTo(LN2, 5);
    expect(logScoreGain(0.4, 0.5, 1)).toBeLessThan(0);
  });
  it('is proper: against any truth, the honest probability scores best', () => {
    for (const truth of [0.1, 0.35, 0.5, 0.8]) {
      const expected = (p: number) => truth * logScoreGain(p, 0.5, 1) + (1 - truth) * logScoreGain(p, 0.5, 0);
      for (const p of [0.05, 0.2, 0.45, 0.6, 0.95]) if (p !== truth) expect(expected(truth)).toBeGreaterThan(expected(p));
    }
  });
  it('scores a realized price as the average over the outcomes it stands for', () => {
    expect(logScoreGain(0.7, 0.55, 0.6)).toBeCloseTo(0.6 * logScoreGain(0.7, 0.55, 1) + 0.4 * logScoreGain(0.7, 0.55, 0), 12);
  });
});

describe('population fitness', () => {
  const crowd = ['a', 'b', 'c', 'd', 'e', 'f'].flatMap(id => record(id, 60, 0.5 + (id.charCodeAt(0) % 2 ? 0.1 : -0.1), 0.5));

  it('a second forecast on the same market adds no evidence', () => {
    const steady = record('s', 100, 0.6, 0.6);
    const lucky = record('l', 5, 0.95, 1);
    const once = populationFitness(gainsByMarket([...crowd, ...steady, ...lucky]));
    const repeated = populationFitness(gainsByMarket([...crowd, ...steady, ...Array.from({ length: 40 }, () => lucky).flat()]));
    expect(repeated.agents.get('l')!.markets).toBe(5);
    for (const [id, f] of once.agents) {
      expect(repeated.agents.get(id)!.markets).toBe(f.markets);
      expect(repeated.agents.get(id)!.fitness).toBeCloseTo(f.fitness, 9);
    }
  });

  it('a lucky short run does not outrank a steady long one', () => {
    // three wins at 90% gain 0.59 nats a market; 200 markets of a real edge gain 0.08
    const steady = record('steady', 200, 0.7, 0.7);
    const lucky = record('lucky', 3, 0.9, 1);
    const fit = populationFitness(gainsByMarket([...crowd, ...steady, ...lucky]));
    const s = fit.agents.get('steady')!;
    const l = fit.agents.get('lucky')!;
    expect(l.raw).toBeGreaterThan(5 * s.raw);
    expect(l.fitness).toBeLessThan(s.fitness);
    const [ws, wl] = fitnessWeights(['steady', 'lucky'], fit);
    expect(ws).toBeGreaterThan(wl);
  });

  it('treats agents that differ only by chance as equals', () => {
    // eight coin flippers with forty markets each: the best and the worst look
    // 0.09 nats apart, which unshrunk would be a weight ratio near six
    const ratios: number[] = [];
    const unshrunk: number[] = [];
    for (let seed = 0; seed < 200; seed++) {
      const rng = mulberry32(seed);
      const rows = Array.from({ length: 8 }, (_, a) => Array.from({ length: 40 }, (_, i) => ({ agent: `${a}`, market: `${a}:${i}`, prob: 0.6, benchmark: 0.5, y: rng() < 0.5 ? 1 : 0 }))).flat();
      const fit = populationFitness(gainsByMarket(rows));
      const w = fitnessWeights([...fit.agents.keys()], fit);
      ratios.push(Math.max(...w) / Math.min(...w));
      const raw = [...fit.agents.values()].map(f => f.raw);
      unshrunk.push(Math.exp(20 * (Math.max(...raw) - Math.min(...raw))));
    }
    const q = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.floor(p * xs.length)];
    expect(q(unshrunk, 0.5)).toBeGreaterThan(4);
    expect(q(ratios, 0.5)).toBe(1);
    expect(q(ratios, 0.95)).toBeLessThan(2.5);
  });

  it('gives an agent without a record the average, and an empty population nothing', () => {
    const fit = populationFitness(gainsByMarket([...record('good', 300, 0.6, 0.65), ...record('bad', 300, 0.6, 0.45)]));
    const [g, n, b] = fitnessWeights(['good', 'new', 'bad'], fit);
    expect(g).toBeGreaterThan(n);
    expect(n).toBeGreaterThan(b);
    expect(populationFitness(new Map()).agents.size).toBe(0);
    expect(fitnessWeights(['x', 'y'], populationFitness(new Map()))).toEqual([1, 1]);
    expect(gainsByMarket([{ agent: 'x', market: 'm', prob: NaN, benchmark: 0.5, y: 1 }]).size).toBe(0);
  });
});

describe('replacement', () => {
  const steady = record('steady', 200, 0.7, 0.7);
  const weak = record('weak', 200, 0.7, 0.4);
  const lucky = record('lucky', 4, 0.9, 1);
  const parent = record('parent', 40, 0.55, 0.55);
  const fit = populationFitness(gainsByMarket([...steady, ...weak, ...lucky, ...parent]));
  const general = (...ids: string[]) => ids.map(id => ({ id, niche: 'general' }));

  it('the child takes the place of the parent it beat', () => {
    expect(chooseReplacements(general('steady', 'weak', 'lucky', 'parent', 'child'), fit, { parentId: 'parent', childId: 'child', maxActive: 4 })).toEqual(['parent']);
    expect(chooseReplacements(general('steady', 'parent', 'child'), fit, { parentId: 'parent', childId: 'child', maxActive: 4 })).toEqual([]);
  });
  it('beyond that only a proven below-average agent goes; a lucky newcomer never costs a steady one its place', () => {
    const all = general('steady', 'weak', 'lucky', 'parent', 'child');
    expect(chooseReplacements(all, fit, { parentId: 'parent', childId: 'child', maxActive: 3 })).toEqual(['parent', 'weak']);
    // the population stays one too large rather than lose an agent with a good record
    expect(chooseReplacements(all, fit, { parentId: 'parent', childId: 'child', maxActive: 2 })).toEqual(['parent', 'weak']);
  });
  it('never empties a niche', () => {
    const agents = [{ id: 'weak', niche: 'crypto' }, { id: 'parent', niche: 'politics' }, { id: 'child', niche: 'politics' }, { id: 'steady', niche: 'general' }];
    expect(chooseReplacements(agents, fit, { parentId: 'parent', childId: 'child', maxActive: 2 })).toEqual(['parent']);
  });
});

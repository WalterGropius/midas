// What a forecaster is worth: how much better than the market's own price it
// scored, on outcomes that really happened.
//
// The score is the log score, which only honest probabilities can maximize,
// taken as an improvement over the price at the moment of the forecast. Copying
// the market is worth exactly zero, so an agent cannot earn fitness by being
// shown easy questions. A market is one observation however many headlines were
// forecast on it, and a short record is pulled toward the population's average
// by an amount the population's own noise decides.
import { logLoss } from './prob';

export interface SkillObs {
  agent: string;
  /** cluster key: everything said about one market shares one outcome */
  market: string;
  /** the agent's probability of YES */
  prob: number;
  /** the market's price when that probability was produced */
  benchmark: number;
  /** what happened: 1 / 0 at resolution, or the realized price */
  y: number;
}

export interface Fitness {
  /** distinct markets */
  markets: number;
  /** mean log-score improvement per market, in nats, as measured */
  raw: number;
  /** the same after shrinkage: the number selection uses (higher is better) */
  fitness: number;
}

/**
 * Markets at which an agent's own record counts at most half. One market's
 * gain swings by about 0.3 nats and beating the price by 0.03 a market is
 * exceptional, so it takes (0.3 / 0.03)² = 100 of them to tell the two apart.
 */
export const SHRINK_MARKETS = 100;
/** A record this long is allowed to say what the population looks like. */
export const PROVEN_MARKETS = 20;

/**
 * Log-score improvement of `prob` over `benchmark`, in nats. It is linear in
 * y, so a realized price stands in for the outcome without bias as long as
 * prices are fair on average.
 */
export function logScoreGain(prob: number, benchmark: number, y: number): number {
  return logLoss(benchmark, y) - logLoss(prob, y);
}

/** agent → market → mean improvement: repeated forecasts on a market are averaged, not counted. */
export function gainsByMarket(rows: SkillObs[]): Map<string, Map<string, number>> {
  const acc = new Map<string, Map<string, { s: number; n: number }>>();
  for (const r of rows) {
    if (![r.prob, r.benchmark, r.y].every(Number.isFinite)) continue;
    let byMarket = acc.get(r.agent);
    if (!byMarket) acc.set(r.agent, (byMarket = new Map()));
    const e = byMarket.get(r.market) ?? { s: 0, n: 0 };
    e.s += logScoreGain(r.prob, r.benchmark, r.y);
    e.n++;
    byMarket.set(r.market, e);
  }
  return new Map([...acc].map(([agent, m]) => [agent, new Map([...m].map(([k, e]) => [k, e.s / e.n]))]));
}

/**
 * Fitness of every agent that has a record. The weight on an agent's own mean
 * is n / (n + k), where k is the noise in one market divided by the spread in
 * skill between agents (one-way ANOVA estimate over the proven ones). When
 * they differ by no more than chance would produce, everyone gets the
 * population mean. k is never below SHRINK_MARKETS: a dozen agents are too few
 * to show that little noise.
 */
export function populationFitness(gains: Map<string, Map<string, number>>): { agents: Map<string, Fitness>; populationMean: number; shrinkMarkets: number } {
  const stats = [...gains]
    .map(([id, m]) => {
      const xs = [...m.values()];
      const mean = xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
      return { id, n: xs.length, mean, ss: xs.reduce((a, x) => a + (x - mean) ** 2, 0) };
    })
    .filter(s => s.n > 0);
  if (stats.length === 0) return { agents: new Map(), populationMean: 0, shrinkMarkets: Infinity };
  const proven = stats.filter(s => s.n >= PROVEN_MARKETS);
  const base = proven.length ? proven : stats;
  const total = base.reduce((a, s) => a + s.n, 0);
  const mu = base.reduce((a, s) => a + s.n * s.mean, 0) / total;
  let k = Infinity;
  if (proven.length > 1) {
    const within = proven.reduce((a, s) => a + s.ss, 0) / (total - proven.length);
    const effective = total - proven.reduce((a, s) => a + s.n * s.n, 0) / total;
    const between = (proven.reduce((a, s) => a + s.n * (s.mean - mu) ** 2, 0) - (proven.length - 1) * within) / effective;
    if (between > 0) k = Math.max(SHRINK_MARKETS, within / between);
  }
  const agents = new Map(
    stats.map(s => {
      const w = Number.isFinite(k) ? s.n / (s.n + k) : 0;
      return [s.id, { markets: s.n, raw: s.mean, fitness: mu + w * (s.mean - mu) }];
    })
  );
  return { agents, populationMean: mu, shrinkMarkets: k };
}

/**
 * Ensemble weights, averaging 1. An agent's weight is the posterior odds a
 * Bayesian would give it after PROVEN_MARKETS more markets at its fitness, so
 * a real edge of a few hundredths of a nat matters and noise barely does.
 * Agents without a record get the population's average.
 */
export function fitnessWeights(ids: string[], fit: { agents: Map<string, Fitness>; populationMean: number }, floor = 0.05): number[] {
  if (ids.length === 0) return [];
  const f = ids.map(id => fit.agents.get(id)?.fitness ?? fit.populationMean);
  const best = Math.max(...f);
  const raw = f.map(x => Math.exp(PROVEN_MARKETS * (x - best)));
  const sum = raw.reduce((a, b) => a + b, 0);
  return raw.map(r => Math.max(floor, (r / sum) * ids.length));
}

/**
 * Who leaves when a child that beat its parent joins a full population. The
 * parent does: it is the one agent the evidence says is worse. If that still
 * leaves too many, agents go only when they have a record and it is below the
 * population's average, worst first, never the last of a niche. A steady agent
 * therefore cannot be pushed out by a newcomer's short lucky run.
 */
export function chooseReplacements(
  agents: { id: string; niche: string }[],
  fit: { agents: Map<string, Fitness>; populationMean: number },
  opts: { parentId: string; childId: string; maxActive: number; minMarkets?: number }
): string[] {
  let excess = agents.length - opts.maxActive;
  if (excess <= 0) return [];
  const out: string[] = [];
  const left = new Map<string, number>();
  for (const a of agents) left.set(a.niche, (left.get(a.niche) ?? 0) + 1);
  const drop = (a: { id: string; niche: string }) => {
    if (excess <= 0 || (left.get(a.niche) ?? 0) <= 1) return;
    left.set(a.niche, left.get(a.niche)! - 1);
    out.push(a.id);
    excess--;
  };
  const parent = agents.find(a => a.id === opts.parentId);
  if (parent) drop(parent);
  const weak = agents
    .filter(a => a.id !== opts.parentId && a.id !== opts.childId)
    .map(a => ({ a, f: fit.agents.get(a.id) }))
    .filter((x): x is { a: { id: string; niche: string }; f: Fitness } => x.f !== undefined && x.f.markets >= (opts.minMarkets ?? PROVEN_MARKETS) && x.f.fitness < fit.populationMean)
    .sort((x, y) => x.f.fitness - y.f.fitness);
  for (const x of weak) drop(x.a);
  return out;
}

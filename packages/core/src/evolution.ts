// Self-evolution primitives.
//
// The ratchet: propose a mutation, evaluate on held-out cases, KEEP only if it
// beats the parent by more than noise, otherwise REVERT. Parents are drawn from
// the Pareto front over per-case wins (GEPA-style), not from a single
// leaderboard, so specialists that are best on some slice of the world survive.
import { clusterSe, MIN_DAYS, studentTail } from './cluster';
import type { Rng } from './rng';
import { judgeTrial } from './trials';

export interface Candidate {
  id: string;
  /** loss per evaluation case (lower is better); same case order for everyone */
  caseLosses: number[];
}

/** Candidates that are strictly best (or tied best) on at least one case. */
export function paretoFront(cands: Candidate[]): { id: string; wins: number }[] {
  if (cands.length === 0) return [];
  const nCases = Math.max(...cands.map(c => c.caseLosses.length));
  const wins = new Map<string, number>();
  for (let j = 0; j < nCases; j++) {
    let best = Infinity;
    for (const c of cands) if (c.caseLosses[j] !== undefined) best = Math.min(best, c.caseLosses[j]);
    for (const c of cands) {
      if (c.caseLosses[j] !== undefined && c.caseLosses[j] <= best + 1e-12) wins.set(c.id, (wins.get(c.id) ?? 0) + 1);
    }
  }
  // drop candidates dominated on every case they share with another candidate
  const front = cands.filter(c => (wins.get(c.id) ?? 0) > 0 && !cands.some(o => o !== c && dominates(o, c)));
  return front.map(c => ({ id: c.id, wins: wins.get(c.id) ?? 0 }));
}

function dominates(a: Candidate, b: Candidate): boolean {
  let strictly = false;
  const n = Math.min(a.caseLosses.length, b.caseLosses.length);
  if (n === 0) return false;
  for (let j = 0; j < n; j++) {
    if (a.caseLosses[j] > b.caseLosses[j] + 1e-12) return false;
    if (a.caseLosses[j] < b.caseLosses[j] - 1e-12) strictly = true;
  }
  return strictly;
}

/** Sample a parent from the Pareto front proportionally to its case wins. */
export function sampleParent(rng: Rng, cands: Candidate[]): string | undefined {
  const front = paretoFront(cands);
  const total = front.reduce((s, f) => s + f.wins, 0);
  if (total === 0) return undefined;
  let r = rng() * total;
  for (const f of front) {
    r -= f.wins;
    if (r <= 0) return f.id;
  }
  return front[front.length - 1].id;
}

export interface RatchetResult {
  /** promote the child: better than luck even after every earlier trial of the family is counted */
  keep: boolean;
  /** the same trial judged alone, as if nothing had been tried before; never act on it */
  keepRaw: boolean;
  meanImprovement: number;
  /** bootstrap probability that the child is truly better: the lowest over the groupings */
  pBetter: number;
  /** one-sided p-value that it is not better: the highest over the groupings */
  pValue: number;
  /** what pValue has to stay under, given the trials before this one */
  threshold: number;
  n: number;
  /** distinct events behind the cases */
  clusters: number;
  reason: string;
}

/** Share of whole-cluster resamples in which the mean is above zero. */
function shareAboveZero(values: number[], keys: string[], resamples: number, rng: Rng): number {
  const sums = new Map<string, number>();
  values.forEach((v, i) => sums.set(keys[i], (sums.get(keys[i]) ?? 0) + v));
  const cs = [...sums.values()];
  let above = 0;
  for (let b = 0; b < resamples; b++) {
    let s = 0;
    for (let i = 0; i < cs.length; i++) s += cs[Math.floor(rng() * cs.length)];
    if (s > 0) above++;
  }
  return above / resamples;
}

/**
 * Paired acceptance test. parent/child losses are per shared case. Keep the
 * child only if it improves the mean loss by at least minImprovement, is
 * better with probability ≥ confidence, AND its p-value clears the bar that
 * the family's earlier trials set (core/trials.ts). Noisy fitness is the enemy
 * of self-improvement; this is the guard against drifting on luck.
 *
 * Cases of one event, or of one UTC day, are resampled together, and the
 * least favourable grouping counts. Days join in once there are MIN_DAYS of
 * them: resampling two or three says nothing.
 */
export function ratchetAccept(
  parentLosses: number[],
  childLosses: number[],
  rng: Rng,
  opts: {
    minImprovement?: number;
    confidence?: number;
    minN?: number;
    resamples?: number;
    /** trials this family ran before this one, kept or not */
    priorTrials?: number;
    /** event of each case; a case without one stands alone */
    events?: string[];
    /** UTC day of each case */
    days?: number[];
  } = {}
): RatchetResult {
  const n = Math.min(parentLosses.length, childLosses.length);
  const minN = opts.minN ?? 12;
  const alone = Array.from({ length: n }, (_, i) => `case ${i}`);
  const events = alone.map((k, i) => opts.events?.[i] || k);
  const clusters = new Set(events).size;
  const prior = opts.priorTrials ?? 0;
  if (n < minN) {
    const { threshold } = judgeTrial({ effect: 0, clusters }, prior);
    return { keep: false, keepRaw: false, meanImprovement: 0, pBetter: 0, pValue: 1, threshold, n, clusters, reason: `need ≥${minN} paired cases` };
  }
  const diffs = alone.map((_, i) => parentLosses[i] - childLosses[i]); // >0 = child better
  const mean = diffs.reduce((s, d) => s + d, 0) / n;
  const groupings = opts.events ? [alone, events] : [alone];
  if (opts.days && new Set(opts.days.slice(0, n)).size >= MIN_DAYS) groupings.push(opts.days.slice(0, n).map(String));
  let pBetter = 1;
  let pValue = 0;
  for (const keys of groupings) {
    pBetter = Math.min(pBetter, shareAboveZero(diffs, keys, opts.resamples ?? 1000, rng));
    const { se, clusters: g } = clusterSe(diffs, keys);
    pValue = Math.max(pValue, mean > 0 ? studentTail(mean / se, g - 1) : 1);
  }
  const minImp = opts.minImprovement ?? 0;
  const v = judgeTrial({ effect: mean, clusters, pValue, passedRaw: mean > minImp && pBetter >= (opts.confidence ?? 0.9) }, prior);
  return {
    keep: v.passedDeflated,
    keepRaw: v.passedRaw,
    meanImprovement: mean,
    pBetter,
    pValue,
    threshold: v.threshold,
    n,
    clusters,
    reason: v.passedDeflated
      ? 'improved'
      : v.passedRaw
        ? `would pass alone, but not as trial ${prior + 1} of its family (p=${pValue.toExponential(1)}, needs ≤ ${v.threshold.toExponential(1)})`
        : mean <= minImp
          ? 'no mean improvement'
          : `not confident (p=${pBetter.toFixed(2)})`,
  };
}

/** Diversity-preserving retirement: never retire the last member of a niche. */
export function chooseRetirements(
  agents: { id: string; niche: string; score: number; nScored: number }[],
  maxActive: number,
  minScored = 20
): string[] {
  if (agents.length <= maxActive) return [];
  const byNiche = new Map<string, number>();
  for (const a of agents) byNiche.set(a.niche, (byNiche.get(a.niche) ?? 0) + 1);
  const eligible = agents.filter(a => a.nScored >= minScored).sort((a, b) => b.score - a.score); // worst (highest loss) first
  const out: string[] = [];
  for (const a of eligible) {
    if (agents.length - out.length <= maxActive) break;
    if ((byNiche.get(a.niche) ?? 0) <= 1) continue;
    byNiche.set(a.niche, (byNiche.get(a.niche) ?? 0) - 1);
    out.push(a.id);
  }
  return out;
}

// How good a result has to look when it is not the first one that was tried.
//
// A rule judged at 95% passes by luck once in twenty tries, so whoever keeps
// trying gets a winner without an edge. The cure is to count the tries and
// raise the bar with the count. Each family of trials (one question asked in
// many variants) has one budget of false promotions, spent a little per trial:
//
//     trial k may pass by luck with probability  α / (k (k + 1))
//
// These add up to α however long the family runs, so an endless search is as
// safe as a single test. m variants tried together share what m trials in a
// row would get, which for a family's first batch is Bonferroni, α / (m + 1).
//   White 2000; Romano & Wolf 2005; Bailey & López de Prado 2014; Harvey, Liu & Zhu 2016
import { studentTail } from './cluster';

/** Probability that a family without any edge ever gets a trial promoted. */
export const FAMILY_ALPHA = 0.05;

/** z of the two-sided 95% interval that every stored result carries. */
const Z95 = 1.959964;

/** The one-sided p-value a trial must not exceed, given how many its family ran before this batch. */
export function trialAlpha(prior: number, batch = 1, alpha = FAMILY_ALPHA): number {
  if (!(prior >= 0) || !(batch >= 1)) return 0;
  return alpha / ((prior + 1) * (prior + batch + 1));
}

/**
 * One-sided p-value that the effect is not above zero, read off a stored 95%
 * interval: the lower arm gives the standard error, the clusters the degrees
 * of freedom. Works for any interval, however it was widened. 1 without one.
 */
export function intervalPValue(effect: number, low: number | undefined, clusters: number): number {
  if (low === undefined || !Number.isFinite(effect) || !Number.isFinite(low) || clusters < 2) return 1;
  const se = (effect - low) / Z95;
  return se > 0 ? studentTail(effect / se, clusters - 1) : effect > 0 ? 0 : 1;
}

export interface TrialEvidence {
  /** measured effect, oriented so that above 0 is better */
  effect: number;
  /** lower end of its 95% interval; absent = too little data for one */
  low?: number;
  /** independent clusters behind it */
  clusters: number;
  /** when the caller has a better one than the interval gives */
  pValue?: number;
  /** when the caller judged it by its own rule; default: the interval lies above zero */
  passedRaw?: boolean;
}

export interface TrialVerdict {
  pValue: number;
  /** what pValue had to stay under */
  threshold: number;
  /** judged alone at 95% */
  passedRaw: boolean;
  /** judged against the count of its family: the only verdict that promotes anything */
  passedDeflated: boolean;
}

/** `prior` = trials of the family before this batch; `batch` = variants tried together, this one included. */
export function judgeTrial(e: TrialEvidence, prior: number, batch = 1): TrialVerdict {
  const pValue = e.pValue ?? intervalPValue(e.effect, e.low, e.clusters);
  const threshold = trialAlpha(prior, batch);
  const passedRaw = e.passedRaw ?? (e.low !== undefined && e.low > 0);
  return { pValue, threshold, passedRaw, passedDeflated: passedRaw && pValue <= threshold };
}

export interface TrialRow {
  family: string;
  variant: string;
  effect: number;
  pValue?: number;
  passedRaw: boolean;
  passedDeflated: boolean;
  createdAt: { microsSinceUnixEpoch: bigint };
}

export interface TrialFamilyRow {
  family: string;
  trials: number;
  passedRaw: number;
  passedDeflated: number;
  /** what the next single trial must stay under */
  nextThreshold: number;
  latest: { variant: string; effect: number; pValue?: number; passedRaw: boolean; passedDeflated: boolean };
}

/** The ledger per family, for the report. */
export function trialFamilies(rows: Iterable<TrialRow>): TrialFamilyRow[] {
  const by = new Map<string, TrialRow[]>();
  for (const r of rows) by.set(r.family, [...(by.get(r.family) ?? []), r]);
  return [...by]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([family, rs]) => {
      const last = rs.reduce((a, b) => (b.createdAt.microsSinceUnixEpoch >= a.createdAt.microsSinceUnixEpoch ? b : a));
      return {
        family,
        trials: rs.length,
        passedRaw: rs.filter(r => r.passedRaw).length,
        passedDeflated: rs.filter(r => r.passedDeflated).length,
        nextThreshold: trialAlpha(rs.length),
        latest: { variant: last.variant, effect: last.effect, pValue: last.pValue, passedRaw: last.passedRaw, passedDeflated: last.passedDeflated },
      };
    });
}

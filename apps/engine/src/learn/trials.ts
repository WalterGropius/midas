// The one place that writes the trial ledger (`strategy_trial`).
//
// Whoever tests a variant of something — a backtest, a rewritten prompt, a
// shadow rule, a fitted parameter — records it here, kept or not, and acts on
// `passedDeflated` only. The rules are in packages/core/src/trials.ts; the
// template for writing a search down before running it is
// docs/research/PREREGISTRATION-TEMPLATE.md.
//
// A family is one question asked in many variants. Put everything that could
// have been reported instead of the winner in the same family: a new name for
// a new variant would reset the count.
import { judgeTrial, type TrialEvidence, type TrialVerdict } from '@midas/core';
import type { StrategyTrialInput } from '@midas/stdb-bindings/types';
import type { Conn } from '../stdb';
import { jsonStringify } from '../util/async';
import { input } from '../util/inputs';

export type TrialSource = 'backtest' | 'evolution' | 'shadow' | 'fit';

export interface Trial extends TrialEvidence {
  /** what was different this time, in a few words */
  variant: string;
  /** observations behind the effect */
  n: number;
  /** upper end of the 95% interval */
  high?: number;
  detail?: unknown;
}

interface Dated {
  createdAt: { microsSinceUnixEpoch: bigint };
}

/**
 * Trials a family has run so far. `legacy` = rows of an older table that hold
 * trials from before the ledger; those written since are in the ledger too,
 * so only the ones older than its first row are added.
 */
export function priorTrials(conn: Conn, family: string, legacy: Iterable<Dated> = []): number {
  const mine = [...conn.db.strategyTrial.iter()].filter(t => t.family === family);
  const first = mine.reduce<bigint | undefined>((lo, t) => (lo === undefined || t.createdAt.microsSinceUnixEpoch < lo ? t.createdAt.microsSinceUnixEpoch : lo), undefined);
  const before = [...legacy].filter(r => first === undefined || r.createdAt.microsSinceUnixEpoch < first).length;
  return mine.length + before;
}

const finite = (x: number | undefined) => (x !== undefined && Number.isFinite(x) ? x : undefined);

/**
 * Judges variants that were tried together against everything the family tried
 * before, and writes all of them down. Call it before acting on a verdict and
 * before writing the same result to a table passed as `legacy`: a trial that
 * was used and not counted would make every later one look better.
 */
export async function recordTrials(conn: Conn, family: string, source: TrialSource, trials: Trial[], opts: { legacy?: Iterable<Dated>; now?: Date } = {}): Promise<TrialVerdict[]> {
  if (trials.length === 0) return [];
  const prior = priorTrials(conn, family, opts.legacy);
  const verdicts = trials.map(t => judgeTrial(t, prior, trials.length));
  const stamp = (opts.now ?? new Date()).toISOString();
  await conn.reducers.recordStrategyTrials({
    trials: trials.map((t, i) =>
      input<StrategyTrialInput>({
        id: `${family}:${stamp}:${i}`,
        family,
        variant: t.variant.slice(0, 300),
        source,
        n: t.n,
        clusters: t.clusters,
        effect: finite(t.effect) ?? 0,
        low: finite(t.low),
        high: finite(t.high),
        pValue: verdicts[i].pValue,
        passedRaw: verdicts[i].passedRaw,
        passedDeflated: verdicts[i].passedDeflated,
        detail: jsonStringify({ prior, batch: trials.length, threshold: verdicts[i].threshold, ...(t.detail === undefined ? {} : { about: t.detail }) }),
      })
    ),
  });
  return verdicts;
}

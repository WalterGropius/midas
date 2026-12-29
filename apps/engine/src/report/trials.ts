// Every variant that was tried, per family, and what the count does to the
// verdicts. A result that passes alone and fails here is what luck looks like.
import { trialFamilies, type TrialFamilyRow } from '@midas/core';
import type { ExtraSection } from './extra';

const verdict = (ok: boolean) => (ok ? 'pass' : 'fail');

export const trialsSection: ExtraSection<TrialFamilyRow> = {
  id: 'trials',
  title: 'STRATEGY TRIALS (backtests and held-out replays, not trades)',
  build: conn => ({
    kind: 'estimate',
    basis: 'every variant tried, kept or not; "deflated" judges it against the number of tries in its family and is the verdict that counts',
    rows: trialFamilies(conn.db.strategyTrial.iter()),
  }),
  render: ({ rows }) =>
    rows.map(
      r =>
        `  ${r.family.padEnd(28)} ${String(r.trials).padStart(4)} tried  passed alone ${r.passedRaw}, deflated ${r.passedDeflated}  latest: alone ${verdict(r.latest.passedRaw)}, deflated ${verdict(r.latest.passedDeflated)}${r.latest.pValue === undefined ? '' : ` (p=${r.latest.pValue.toPrecision(2)})`}  next must reach p ≤ ${r.nextThreshold.toPrecision(2)}`
    ),
};

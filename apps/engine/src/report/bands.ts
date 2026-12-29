// Has the recalibrated random walk earned the trade gate? The coverage table
// in the main report shows each band on its own; this is the comparison the
// gate itself acts on (`acceptBand`), with the rule that is not met.
import { adaptiveBandRows, type AdaptiveBandRow } from '@midas/core';
import { storedScores } from '../intel/forecast';
import type { ExtraSection } from './extra';

const pct = (x: number) => `${(100 * x).toFixed(1)}%`;

export const adaptiveBandSection: ExtraSection<AdaptiveBandRow> = {
  id: 'adaptiveBand',
  title: 'Recalibrated random-walk band against the raw one',
  build: conn => ({
    kind: 'result',
    basis: 'both bands stored before the fact and scored on the same cases, last 14 days; the gate uses the recalibrated one only after it passes',
    rows: adaptiveBandRows(storedScores(conn), conn.db.bandScale.iter()),
  }),
  render: ({ rows }) =>
    rows.flatMap(r => [
      `  ${r.verdict}`,
      `  n ${r.n} on ${r.markets} markets, ${r.events} events, ${r.days} days  inside ${pct(r.coverage)} (raw ${pct(r.naiveCoverage)})  pinball loss ${pct(r.diff / r.naiveLoss)} [${pct(r.low / r.naiveLoss)}, ${pct(r.high / r.naiveLoss)}]`,
      ...r.horizons.map(h => {
        const scale = r.scales.find(s => s.horizonMin === h.horizonMin);
        return `  ${h.horizonMin} min  inside ${pct(h.coverage)} (raw ${pct(h.naiveCoverage)})  of prices that moved ${pct(h.movedCoverage)} (raw ${pct(h.naiveMovedCoverage)}), n ${h.moved}  width now × ${scale ? scale.scale.toFixed(2) : '1.00'}`;
      }),
    ]),
};

// Which search tool forecasts better, and at what price. Only the supervisor
// searches, so only its own probability is scored, against resolutions.
import { evidenceObs, evidenceRows, latestExperiment, type EvidenceRow } from '@midas/core';
import type { ExtraSection } from './extra';

const f = (x: number) => x.toFixed(4);

export const evidenceSection: ExtraSection<EvidenceRow> = {
  id: 'evidence',
  title: 'SEARCH SOURCE OF THE SUPERVISOR, Brier against resolutions (lower is better)',
  build(conn, nowMs) {
    const experiment = latestExperiment(conn.db.fittedParam.iter());
    return {
      kind: 'result',
      basis: experiment
        ? `experiment ${experiment.id}: tool drawn by lot per market; one observation per event; cost uses list prices for Google searches`
        : 'not randomized: the tools saw different questions, so the rows cannot be compared; one observation per event',
      rows: evidenceRows(evidenceObs(conn.db.signal.iter(), conn.db.calibrationSample.iter()), experiment, nowMs),
    };
  },
  render: s =>
    s.rows.map(r => {
      if (r.kind === 'verdict') return `  ${r.text}`;
      const { row } = r;
      const interval = row.low === undefined ? '' : ` [${f(row.low)}, ${f(row.high!)}]`;
      const score = row.brier === undefined ? 'nothing resolved' : `Brier ${f(row.brier)}${interval}, minus the price's ${f(row.vsPrice!)}, on ${row.resolvedEvents} events`;
      return `  ${row.source.padEnd(18)} ${score}  ${row.questions} questions at $${row.costPerQuestion.toFixed(4)}`;
    }),
};

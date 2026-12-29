// Which search tool forecasts better, and at what price. Only the supervisor
// searches, so only its own probability is scored, against resolutions.
import { evidenceTable, evidenceVerdict, experimentRows, type EvidenceObs, type EvidenceSourceRow, type SourceExperiment } from '@midas/core';
import { parseExperiment } from '../intel/evidence';
import type { Conn } from '../stdb';
import { msFromTs } from '../util/time';
import type { ExtraSection } from './extra';

export type EvidenceRow = { kind: 'source'; row: EvidenceSourceRow } | { kind: 'verdict'; experiment: string; text: string };

export function evidenceObs(conn: Conn): EvidenceObs[] {
  const samples = new Map([...conn.db.calibrationSample.iter()].filter(s => s.component === 'pro:resolution').map(s => [s.refId.split('|')[0], s]));
  const out: EvidenceObs[] = [];
  for (const s of conn.db.signal.iter()) {
    // '' = made before the source was recorded; 'none' = nothing was searched
    if (s.layer !== 'pro' || !s.evidenceSource || s.evidenceSource === 'none') continue;
    const x = samples.get(s.ref);
    if (!x) continue;
    out.push({
      source: s.evidenceSource,
      market: s.conditionId,
      event: x.eventId,
      atMs: msFromTs(s.createdAt),
      prob: x.prob,
      priceBefore: s.probMarket,
      costUsd: s.costUsd,
      y: x.outcome,
      resolvedMs: x.resolvedAt && msFromTs(x.resolvedAt),
    });
  }
  return out;
}

export function evidenceRows(obs: EvidenceObs[], experiment: SourceExperiment | undefined, nowMs: number): EvidenceRow[] {
  const rows: EvidenceRow[] = evidenceTable(experiment ? experimentRows(obs, experiment) : obs).map(row => ({ kind: 'source', row }));
  if (experiment) rows.push({ kind: 'verdict', experiment: experiment.id, text: evidenceVerdict(obs, experiment, nowMs) });
  return rows;
}

const f = (x: number) => x.toFixed(4);

export const evidenceSection: ExtraSection<EvidenceRow> = {
  id: 'evidence',
  title: 'SEARCH SOURCE OF THE SUPERVISOR, Brier against resolutions (lower is better)',
  build(conn, nowMs) {
    const experiment = [...conn.db.fittedParam.iter()]
      .map(parseExperiment)
      .filter((x): x is SourceExperiment => x !== undefined)
      .sort((a, b) => b.fromMs - a.fromMs)[0];
    return {
      kind: 'result',
      basis: experiment
        ? `experiment ${experiment.id}: tool drawn by lot per market; one observation per event; cost uses list prices for Google searches`
        : 'not randomized: the tools saw different questions, so the rows cannot be compared; one observation per event',
      rows: evidenceRows(evidenceObs(conn), experiment, nowMs),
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

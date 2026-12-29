// Report: where decisions end up, and what the refused ones would have earned.
// The definitions live in core/counterfactual.ts.
import { decisionFunnel, GATE_RULE, gateAttribution, type FunnelRow, type GateRow } from '@midas/core';
import type { ExtraSection } from './extra';

const pct = (x: number) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(1)}%`;

export const funnel: ExtraSection<FunnelRow> = {
  id: 'funnel',
  title: 'DECISIONS by strategy',
  build: conn => ({
    kind: 'result',
    basis: 'verdicts in the ledger; a decision that was looked at again counts once, under its last verdict',
    rows: decisionFunnel(conn.db.decision.iter()),
  }),
  render: s =>
    s.rows.map(r => {
      const old = r.uncoded ? `  rejected before codes ${r.uncoded}` : '';
      return `  ${(r.strategy === 'n/a' ? 'no candidate' : r.strategy).padEnd(18)} approved ${r.approved}  skip ${r.skip}  wait ${r.wait}  blocked ${r.blocked}${old}`;
    }),
};

export const gates: ExtraSection<GateRow> = {
  id: 'gates',
  title: 'GATES — what rejected trades would have earned (hypothetical, not a result)',
  build: conn => ({
    kind: 'estimate',
    basis: 'per $ staked, entry at the recorded offer, exit at the mid less half the spread, or at resolution; only trades one gate alone refused; never add to a result',
    rows: gateAttribution(conn.db.decision.iter(), conn.db.decisionScore.iter(), id => conn.db.market.conditionId.find(id)?.eventId),
  }),
  render: s => [
    ...s.rows.map(r => `  ${r.code.padEnd(24)} ${pct(r.mean).padStart(7)} [${pct(r.low)}, ${pct(r.high)}]  ${r.markets} markets, ${r.events} events  ${r.verdict ?? 'baseline: trades that were taken, scored the same way'}`),
    `  A verdict needs ${GATE_RULE.minMarkets} markets, ${GATE_RULE.minEvents} events and an interval without zero. No program changes a gate.`,
  ],
};

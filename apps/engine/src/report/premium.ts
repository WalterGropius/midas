// The forward record of the long-dated YES premium: what buying NO at the ask
// returned, and what a bid resting there would have caught.
import { FORWARD_KILL, heldBidRows, premiumForwardRows, type Interval, type PremiumForwardRow, type QuotePolicyResult } from '@midas/core';
import type { ExtraSection } from './extra';

const cents = (x: number) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(2)}¢`;
const interval = (r: Pick<Interval, 'mean' | 'low' | 'high' | 'n' | 'clusters'>) => (r.n ? `${cents(r.mean)} [${cents(r.low)}, ${cents(r.high)}] (n=${r.n}, ${r.clusters} events)` : 'none yet');

export const premiumSection: ExtraSection<PremiumForwardRow> = {
  id: 'premium',
  title: 'LONG-DATED PREMIUM (SHADOW)',
  build: (conn, nowMs) => ({
    // the ask and the payout are real, the purchase is not
    kind: 'estimate',
    basis: 'NO at the ask quoted when each market was found, paid out by the venue; no order was placed',
    rows: premiumForwardRows(conn.db.shadowCandidate.iter(), nowMs),
  }),
  render: s =>
    s.rows.flatMap(r => {
      const head = `  ${r.group}: ${r.n} markets, ${r.events} events, ${r.scored} resolved; NO cost a median ${cents(r.medianCost ?? 0)} over the midpoint (the backtest assumed 1¢ and the fee)`;
      if (r.group !== 'all') return [head];
      return [
        head,
        `    entries ${FORWARD_KILL.agedDays}+ days old: ${r.aged.n}, ${(100 * r.aged.yesRate).toFixed(1)}% already paid YES against a mean price of ${(100 * r.aged.meanYes).toFixed(1)}¢`,
        `    net per share where the end date has passed: ${interval(r.dueNet)}`,
        `    net per share of all resolved so far, which leans to losses: ${interval(r.scoredNet)}; per dollar-year locked ${(100 * r.scoredPerDollarYear.mean).toFixed(1)}%`,
        `    ${r.verdict}`,
      ];
    }),
};

export const heldBidSection: ExtraSection<QuotePolicyResult> = {
  id: 'held-bid',
  title: 'HELD NO BID, SHADOW BOOK (HYPOTHETICAL FILLS)',
  build: (conn, nowMs) => ({
    kind: 'estimate',
    basis: 'hypothetical bids filled from the real trade tape behind the real queue, beside the reward policies of the same days',
    rows: heldBidRows(conn.db.shadowQuote.iter(), conn.db.shadowCandidate.iter(), nowMs),
  }),
  render: s =>
    s.rows.flatMap(r => [
      `  ${r.policy.padEnd(12)} ${r.quotes} quotes, ${r.filled} filled in ${r.marketsFilled} markets, fill rate ${r.fillRate === undefined ? 'n/a' : `${(100 * r.fillRate).toFixed(0)}% of ${r.fillRateOf}`}`,
      `    markout 1 min ${interval(r.markoutOneMin)}; 5 min ${interval(r.markoutFiveMin)}; 30 min ${interval(r.markoutThirtyMin)}`,
      ...(r.settled ? [`    at resolution, per filled share: ${interval(r.settled)}${r.overTaker ? `; against taking ${cents(r.overTaker.mean)} [${cents(r.overTaker.low)}, ${cents(r.overTaker.high)}]` : ''}`] : []),
      ...(r.verdict ? [`    ${r.verdict}`] : []),
    ]),
};

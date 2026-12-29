// The forward record of the long-dated YES premium: what buying NO at the ask
// returned, and what a bid resting there would have caught.
import { FORWARD_KILL, heldBids, premiumForward, type ForwardCandidate, type ForwardResult, type Interval, type QuoteFacts, type QuotePolicyResult } from '@midas/core';
import type { ShadowCandidate, ShadowQuote } from '@midas/stdb-bindings/types';
import { PREMIUM, type PremiumFound } from '../intel/premium';
import type { Conn } from '../stdb';
import { safeJson } from '../util/async';
import { msFromTs } from '../util/time';
import type { ExtraSection } from './extra';

function toForward(c: ShadowCandidate): ForwardCandidate {
  return {
    conditionId: c.conditionId,
    event: c.eventId || c.conditionId,
    ask: c.entryPrice,
    mid: c.midPrice,
    fee: c.feePerShare,
    foundMs: msFromTs(c.foundAt),
    endMs: safeJson<Partial<PremiumFound>>(c.detail, {}).endMs ?? Infinity,
    payout: c.payout,
    scoredMs: c.scoredAt && msFromTs(c.scoredAt),
  };
}

function toQuote(q: ShadowQuote): QuoteFacts {
  return { ...q, event: q.eventId || q.conditionId, placedMs: msFromTs(q.placedAt) };
}

const candidates = (conn: Conn) => [...conn.db.shadowCandidate.iter()].filter(c => c.kind === PREMIUM);

const cents = (x: number) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(2)}¢`;
const interval = (r: Pick<Interval, 'mean' | 'low' | 'high' | 'n' | 'clusters'>) => (r.n ? `${cents(r.mean)} [${cents(r.low)}, ${cents(r.high)}] (n=${r.n}, ${r.clusters} events)` : 'none yet');

export type PremiumForwardRow = ForwardResult & { group: string };

export const premiumSection: ExtraSection<PremiumForwardRow> = {
  id: 'premium',
  title: 'LONG-DATED PREMIUM (SHADOW)',
  build(conn, nowMs) {
    const all = candidates(conn);
    const rows = all.length ? [{ group: 'all', ...premiumForward(all.map(toForward), nowMs) }] : [];
    for (const g of [...new Set(all.map(c => c.grp))].sort()) rows.push({ group: g, ...premiumForward(all.filter(c => c.grp === g).map(toForward), nowMs) });
    return { kind: 'result', basis: 'NO at the ask quoted when each market was found, paid out by the venue; no order was placed', rows };
  },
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
    rows: heldBids([...conn.db.shadowQuote.iter()].map(toQuote), candidates(conn).map(toForward), nowMs),
  }),
  render: s =>
    s.rows.flatMap(r => [
      `  ${r.policy.padEnd(12)} ${r.quotes} quotes, ${r.filled} filled in ${r.marketsFilled} markets, fill rate ${r.fillRate === undefined ? 'n/a' : `${(100 * r.fillRate).toFixed(0)}% of ${r.fillRateOf}`}`,
      `    markout 1 min ${interval(r.markoutOneMin)}; 5 min ${interval(r.markoutFiveMin)}; 30 min ${interval(r.markoutThirtyMin)}`,
      ...(r.settled ? [`    at resolution, per filled share: ${interval(r.settled)}${r.overTaker ? `; against taking ${cents(r.overTaker.mean)} [${cents(r.overTaker.low)}, ${cents(r.overTaker.high)}]` : ''}`] : []),
      ...(r.verdict ? [`    ${r.verdict}`] : []),
    ]),
};

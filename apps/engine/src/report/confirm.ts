// What the confirmations behind a trade are worth, and whether reflex trades
// have earned real money yet.
import { confirmReportRows, reflexRecord, type ConfirmReportRow, type ReflexRecord } from '@midas/core';
import { storedConfirmStats } from '../learn/confirm-weights';
import type { ExtraSection } from './extra';

const pct = (x: number) => `${(100 * x).toFixed(1)}%`;
const usd = (x: number) => `${x < 0 ? '-' : ''}$${Math.abs(x).toFixed(2)}`;

export const confirmSection: ExtraSection<ConfirmReportRow> = {
  id: 'confirmations',
  title: 'CONFIRMATIONS, how often the price then moved their way',
  build: conn => ({
    kind: 'result',
    basis: 'price 30 min after the news against the price at the decision, one observation per market; no move counts as wrong',
    rows: confirmReportRows(storedConfirmStats(conn)),
  }),
  render: s =>
    s.rows.map(
      r =>
        `  ${r.name.padEnd(20)} ${pct(r.hitRate).padStart(6)} [${pct(r.low)}, ${pct(r.high)}] of ${r.markets} markets  ` +
        `${r.inUse ? `weight ${r.low.toFixed(2)}, measured (was ${r.constant})` : `weight ${r.constant}, hand-set`}` +
        `${r.sameAs.length ? `  counted as one with ${r.sameAs.join(', ')}` : ''}`
    ),
};

export const reflexSection: ExtraSection<ReflexRecord> = {
  id: 'reflexTrades',
  title: 'REFLEX TRADES ON PAPER, the record live ones wait for',
  build: conn => ({
    kind: 'result',
    basis: 'net of fees, open positions at their mark, widest interval over markets, events and days; positions both paths bought are left out',
    rows: [reflexRecord(conn.db.position.iter())],
  }),
  render: s =>
    s.rows.flatMap(r => [
      `  ${r.proven ? 'PROVEN: live reflex buys pass this gate' : 'paper-only: live reflex buys are refused'}`,
      ...(r.events > 0 ? [`  closed ${r.closed}, open ${r.open}, ${usd(r.pnlUsd)} on ${r.events} events: ${usd(r.meanUsd)} per position [${usd(r.lowUsd)}, ${usd(r.highUsd)}]`] : []),
      ...r.reasons.map(why => `  - ${why}`),
    ]),
};

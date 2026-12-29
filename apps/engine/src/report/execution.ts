// Report: planned against actual fills, and what closed each position. The
// definitions live in core/shortfall.ts.
import { executionRows, exitRows, type Bar, type ExecutionRow, type ExitRow, type Interval } from '@midas/core';
import type { Conn } from '../stdb';
import { msFromTs } from '../util/time';
import type { ExtraSection } from './extra';

const usd = (x: number) => `${x < 0 ? '-' : ''}$${Math.abs(x).toFixed(2)}`;
const pts = (x: number) => (100 * x).toFixed(2);

/** One pass over the bar table, and none when nobody asks; an index read on the client would scan it once per market. */
function barsByMarket(conn: Conn): (conditionId: string) => Bar[] {
  let byMarket: Map<string, Bar[]> | undefined;
  const load = () => {
    const out = new Map<string, Bar[]>();
    for (const b of conn.db.priceBar.iter()) {
      const list = out.get(b.conditionId) ?? [];
      list.push({ tsMs: msFromTs(b.ts), close: b.close });
      out.set(b.conditionId, list);
    }
    for (const list of out.values()) list.sort((x, y) => x.tsMs - y.tsMs);
    return out;
  };
  return id => (byMarket ??= load()).get(id) ?? [];
}

const markoutText = (min: number, i: Interval | undefined) => (i ? `${min} min ${pts(i.mean)} pts [${pts(i.low)}, ${pts(i.high)}] n=${i.n}` : `${min} min n/a`);

export const execution: ExtraSection<ExecutionRow> = {
  id: 'execution',
  title: 'EXECUTION — planned vs actual',
  build: (conn, nowMs) => ({
    kind: 'result',
    basis: 'booked fills against the price each order was decided on; paper fills come from the simulator; markouts use minute prices, which are kept 14 days',
    rows: executionRows({ orders: conn.db.tradeOrder.iter(), positions: conn.db.position.iter(), venueFills: conn.db.venueFill.iter(), barsOf: barsByMarket(conn), nowMs }),
  }),
  render: s =>
    s.rows.flatMap(r => {
      const out: string[] = [];
      const name = `${r.mode} / ${r.strategy}`.padEnd(18);
      if (r.entries) {
        out.push(`  ${name} entries ${r.entries}: past the decision price by ${pts(r.meanShortfall)} pts on average, ${pts(r.p90Shortfall)} at the 90th percentile; cost ${usd(r.slippageUsd)} + fees ${usd(r.feesUsd)}`);
      }
      if (r.stops) out.push(`  ${name} stops ${r.stops}: filled ${pts(r.meanStopGap!)} pts under the stop on average, worst ${pts(r.worstStopGap!)}`);
      if (r.makerFills) out.push(`  ${name} maker fills ${r.makerFills}: worth against the price paid after ${markoutText(5, r.markoutShort)}; ${markoutText(60, r.markoutLong)}`);
      return out;
    }),
};

export const exits: ExtraSection<ExitRow> = {
  id: 'exits',
  title: 'EXITS by reason',
  build: conn => ({
    kind: 'result',
    basis: 'closed positions under the sale that closed them, net of fees; a settlement counts as resolution',
    rows: exitRows(conn.db.tradeOrder.iter(), conn.db.position.iter()),
  }),
  render: s => s.rows.map(r => `  ${`${r.mode} / ${r.strategy}`.padEnd(18)} ${r.reason.padEnd(12)} closed ${String(r.closed).padStart(4)} (${r.wins} won)  realized ${usd(r.realizedUsd)}`),
};

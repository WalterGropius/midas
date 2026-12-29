'use client';

import { useDeferredValue, useMemo, type ReactNode } from 'react';
import { useTable } from 'spacetimedb/react';
import { or, Timestamp } from 'spacetimedb';
import { tables } from '@midas/stdb-bindings';
import { exitRows, type ExecutionRow, type Interval } from '@midas/core';
import { ModeBadge } from '@/components/status';
import { Empty } from '@/components/ui';
import { int, pct, pnlClass, points, signedUsd, usd } from '@/lib/format';
import { useNow } from '@/lib/stdb';
import { DataTable, Heading, MemberNote, RecordCard, Subscribing, type Col } from './parts';
import { barWindows, executionTable, MAX_RESTING_FILLS, SECTION_KIND, type BarWindow } from './sections';

export function ExecutionCard() {
  return (
    <RecordCard
      title="Execution · planned against actual"
      kind={SECTION_KIND.execution}
      basis="Booked fills against the price each order was decided on. Paper fills come from the simulator."
    >
      <ExecutionTables />
    </RecordCard>
  );
}

/** Minute prices inside the windows, and nothing of the rest of that very large table. */
function useBars(windows: BarWindow[]) {
  const query = tables.priceBar.where(r => {
    const inside = windows.map(w => r.conditionId.eq(w.conditionId).and(r.ts.gte(at(w.fromMs))).and(r.ts.lte(at(w.toMs))));
    const [first = r.conditionId.eq(''), second = first, ...rest] = inside;
    // one flat list: nested pairs would hit the SQL parser's depth limit
    return or(first, second, ...rest);
  });
  return useTable(query, { enabled: windows.length > 0 });
}

const at = (ms: number) => new Timestamp(BigInt(ms) * 1000n);

function ExecutionTables() {
  const [orders, ordersReady] = useTable(tables.tradeOrder);
  const [positions, positionsReady] = useTable(tables.position);
  const [venueFills, fillsReady] = useTable(tables.venueFill);
  const resting = useMemo(() => barWindows(orders), [orders]);
  const [bars, barsReady] = useBars(resting.slice(0, MAX_RESTING_FILLS));
  const now = useNow(60_000);
  const d = useDeferredValue(useMemo(() => ({ orders, positions, venueFills, bars, nowMs: now }), [orders, positions, venueFills, bars, now]));
  const rows = useMemo(() => executionTable(d), [d]);
  if (!ordersReady || !positionsReady || !fillsReady || !barsReady) return <Subscribing />;
  if (rows.length === 0) return <Empty title="No fills with a known decision price">Each order now records the price it was decided on. Older orders do not have one and are left out.</Empty>;

  const name: Col<ExecutionRow> = {
    head: 'Strategy',
    cell: r => (
      <span className="flex items-center gap-2">
        {r.strategy} <ModeBadge mode={r.mode} />
      </span>
    ),
  };
  const rowKey = (r: ExecutionRow) => `${r.mode}/${r.strategy}`;
  const entries = rows.filter(r => r.entries > 0);
  const stops = rows.filter(r => r.stops > 0);
  const maker = rows.filter(r => r.makerFills > 0);
  return (
    <div className="space-y-5">
      <MemberNote>Your own sessions only.</MemberNote>
      <Part title="Entries" note="Distance from the offer the trade was decided on to the average fill. Plus means it cost more than planned." empty={entries.length === 0 && 'No filled entries yet.'}>
        <DataTable
          caption="Entry shortfall by mode and strategy"
          rows={entries}
          rowKey={rowKey}
          minWidth={660}
          cols={[
            name,
            { head: 'Entries', num: true, cell: r => int(r.entries) },
            { head: 'Mean', num: true, cell: r => points(r.meanShortfall, 2) },
            { head: 'Worst 10% from', num: true, title: '90th percentile', cell: r => points(r.p90Shortfall, 2) },
            { head: 'Cost past plan', num: true, cell: r => signedUsd(r.slippageUsd) },
            { head: 'Fees', num: true, cell: r => usd(r.feesUsd) },
          ]}
        />
      </Part>
      <Part title="Stops" note="How far under its stop price a stop was filled. The stop is checked, not guaranteed." empty={stops.length === 0 && 'No position was closed by its stop yet.'}>
        <DataTable
          caption="Gap between stop price and fill by mode and strategy"
          rows={stops}
          rowKey={rowKey}
          minWidth={420}
          cols={[
            name,
            { head: 'Stops', num: true, cell: r => int(r.stops) },
            { head: 'Mean gap', num: true, cell: r => points(r.meanStopGap, 2) },
            { head: 'Worst gap', num: true, cell: r => points(r.worstStopGap, 2) },
          ]}
        />
      </Part>
      <Part
        title="Resting orders"
        note="What a share was worth after a resting buy filled, against the price paid. Minus means the market moved against it. Minute prices are kept 14 days."
        empty={maker.length === 0 && 'No resting order has filled yet.'}
      >
        <DataTable
          caption="Markout of resting fills by mode and strategy"
          rows={maker}
          rowKey={rowKey}
          minWidth={620}
          cols={[
            name,
            { head: 'Fills', num: true, cell: r => int(r.makerFills) },
            { head: 'After 5 min', num: true, cell: r => <Markout of={r.markoutShort} /> },
            { head: 'After 60 min', num: true, cell: r => <Markout of={r.markoutLong} /> },
          ]}
        />
        {resting.length > MAX_RESTING_FILLS && <p className="mt-2 text-xs text-muted">Prices are loaded for the newest {MAX_RESTING_FILLS} resting orders only.</p>}
      </Part>
    </div>
  );
}

function Part({ title, note, empty, children }: { title: string; note: string; empty: string | false; children: ReactNode }) {
  return (
    <section>
      <Heading>{title}</Heading>
      <p className="mb-1.5 text-xs text-muted">{empty || note}</p>
      {!empty && children}
    </section>
  );
}

function Markout({ of: i }: { of?: Interval }) {
  if (!i) return <span className="font-sans text-xs text-muted">no price yet</span>;
  return (
    <>
      <span className="text-ink">{points(i.mean, 2)}</span>
      <span className="block text-[11px] text-muted">
        {i.clusters < 2 ? 'one event, no interval' : `95%: ${points(i.low, 2)} to ${points(i.high, 2)}`}, n={i.n}
      </span>
    </>
  );
}

export function ExitsCard() {
  const [orders, ordersReady] = useTable(tables.tradeOrder);
  const [positions, positionsReady] = useTable(tables.position);
  const deferred = useDeferredValue(positions);
  const rows = useMemo(() => exitRows(orders, deferred), [orders, deferred]);
  return (
    <RecordCard title="Exits by reason" kind={SECTION_KIND.exits} basis="Closed positions under the sale that closed them, net of fees. A settlement by the venue counts as resolution.">
      {!ordersReady || !positionsReady ? (
        <Subscribing />
      ) : rows.length === 0 ? (
        <Empty title="No position closed yet" />
      ) : (
        <DataTable
          caption="Closed positions by exit reason"
          rows={rows}
          rowKey={r => `${r.mode}/${r.strategy}/${r.reason}`}
          minWidth={560}
          cols={[
            {
              head: 'Strategy',
              cell: r => (
                <span className="flex items-center gap-2">
                  {r.strategy} <ModeBadge mode={r.mode} />
                </span>
              ),
            },
            { head: 'Closed by', cell: r => r.reason },
            { head: 'Closed', num: true, cell: r => int(r.closed) },
            { head: 'Won', num: true, title: 'With a profit after fees', cell: r => `${pct(r.wins / r.closed, 0)} (${r.wins})` },
            { head: 'Realized', num: true, cell: r => <span className={pnlClass(r.realizedUsd)}>{signedUsd(r.realizedUsd)}</span> },
          ]}
        />
      )}
    </RecordCard>
  );
}

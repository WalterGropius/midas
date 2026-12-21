'use client';

import { useMemo } from 'react';
import { useTable } from 'spacetimedb/react';
import { tables } from '@midas/stdb-bindings';
import type { EquityOrder, EquitySignal } from '@midas/stdb-bindings/types';
import { Empty, Expandable, Pill } from '@/components/ui';
import { dateOnly, int, pct, pnlClass, signedPct, signedUsd, tsMs, usd } from '@/lib/format';
import { equityRows, equitySignalLists, equityTripRows, sortLinks } from './data';
import { DataTable, OwnerOnly, RecordCard, Subscribing, Truncated, type Col } from './parts';

const MAX_ROWS = 25;
const day = (t: { microsSinceUnixEpoch: bigint }) => dateOnly(tsMs(t as Parameters<typeof tsMs>[0]));
const ret = (x: number | undefined) => <span className={pnlClass(x)}>{signedPct(x, 2)}</span>;

const signalCols: Col<EquitySignal>[] = [
  { head: 'Ticker', cell: s => <span className="font-mono">{s.ticker}</span> },
  { head: 'Rule', cell: s => s.strategy },
  { head: 'Recorded', cell: s => day(s.createdAt) },
  { head: 'Horizon', num: true, cell: s => `${s.horizonDays} d` },
];
const reasons: Col<EquitySignal> = { head: 'Why', cell: s => <Expandable text={s.reasons.join('; ')} n={120} className="text-xs" /> };

export function EquitiesTab() {
  const [signals, ready] = useTable(tables.equitySignal);
  const rows = useMemo(() => equityRows(signals), [signals]);
  const lists = useMemo(() => equitySignalLists(signals), [signals]);
  return (
    <div className="space-y-4">
      <p className="rounded-md border border-line bg-surface px-3 py-2 text-xs text-ink-2">
        Equities are a shadow plane: signals are written down first and scored later. Orders go to the broker’s paper account or a simulation. There is
        no live equity path.
      </p>

      <RecordCard title="Signal scores" kind="result" basis="Signals recorded in advance and scored once against realized prices, net of assumed costs. A score is a hypothetical return, not money made. No interval is computed yet, so read a mean over few signals as noise.">
        {!ready ? (
          <Subscribing />
        ) : (
          <DataTable
            caption="Equity signals by rule"
            rows={rows}
            rowKey={r => r.strategy}
            cols={[
              { head: 'Rule', cell: r => (r.strategy === 'ipo' ? 'IPO screen' : 'Supplier → customer') },
              { head: 'Recorded', num: true, cell: r => int(r.recorded) },
              { head: 'Actionable', num: true, cell: r => int(r.actionable) },
              { head: 'Scored', num: true, cell: r => int(r.scored) },
              { head: 'Mean return', num: true, cell: r => ret(r.meanReturn) },
              { head: 'Vs benchmark', num: true, cell: r => ret(r.meanExcess) },
              { head: 'Positive', num: true, cell: r => pct(r.positiveShare, 0) },
            ]}
          />
        )}
      </RecordCard>

      <OrdersCards signals={signals} signalsReady={ready} />

      {ready && (
        <div className="grid gap-4 xl:grid-cols-2">
          <RecordCard title={`Open signals · ${lists.open.length}`} kind="estimate" basis={`Predictions waiting for their horizon; nothing is known yet. Recorded but blocked by a rule, and so never scored: ${lists.blocked.length}.`}>
            {lists.open.length === 0 ? (
              <Empty title="No open signals" />
            ) : (
              <DataTable caption="Open equity signals" rows={lists.open.slice(0, MAX_ROWS)} rowKey={s => s.ref} minWidth={520} cols={[...signalCols, reasons]} />
            )}
            <Truncated shown={MAX_ROWS} total={lists.open.length} what="open signals" />
          </RecordCard>
          <RecordCard title={`Scored signals · ${lists.scored.length}`} kind="result" basis="Return from the recorded entry over the horizon, after assumed costs.">
            {lists.scored.length === 0 ? (
              <Empty title="Nothing scored yet">A signal is scored once its horizon has passed.</Empty>
            ) : (
              <DataTable
                caption="Scored equity signals"
                rows={lists.scored.slice(0, MAX_ROWS)}
                rowKey={s => s.ref}
                minWidth={520}
                cols={[
                  ...signalCols,
                  { head: 'Return', num: true, cell: s => ret(s.realizedReturn) },
                  { head: 'Vs benchmark', num: true, cell: s => ret(s.excessReturn) },
                ]}
              />
            )}
            <Truncated shown={MAX_ROWS} total={lists.scored.length} what="scored signals" />
          </RecordCard>
        </div>
      )}

      <LinksCard />
    </div>
  );
}

function OrdersCards({ signals, signalsReady }: { signals: readonly EquitySignal[]; signalsReady: boolean }) {
  const [orders, ordersReady] = useTable(tables.equityOrder);
  const ready = ordersReady && signalsReady;
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <RecordCard title="Paper account orders" kind="result" basis="Fills on the broker’s paper account. The prices are the broker’s; no real money moved.">
        <OwnerOnly what="Equity orders">{ready ? <OrdersOf mode="paper" orders={orders} signals={signals} /> : <Subscribing />}</OwnerOnly>
      </RecordCard>
      <RecordCard title="Simulated orders" kind="estimate" basis="Filled from daily bars with assumed slippage and fees, whenever broker paper orders are off. Never added to the paper account.">
        <OwnerOnly what="Equity orders">{ready ? <OrdersOf mode="sim" orders={orders} signals={signals} /> : <Subscribing />}</OwnerOnly>
      </RecordCard>
    </div>
  );
}

function OrdersOf({ mode, orders, signals }: { mode: 'paper' | 'sim'; orders: readonly EquityOrder[]; signals: readonly EquitySignal[] }) {
  const mine = useMemo(
    () => orders.filter(o => o.mode === mode).sort((a, b) => (a.submittedAt.microsSinceUnixEpoch < b.submittedAt.microsSinceUnixEpoch ? 1 : -1)),
    [orders, mode]
  );
  const trips = useMemo(() => equityTripRows(mine, signals), [mine, signals]);
  if (mine.length === 0) {
    return <Empty title={mode === 'paper' ? 'No paper orders' : 'No simulated orders'}>{mode === 'paper' ? 'Paper orders are off until the operator turns them on.' : undefined}</Empty>;
  }
  const money = (x: number) => (mode === 'paper' ? <span className={pnlClass(x)}>{signedUsd(x)}</span> : signedUsd(x));
  return (
    <div className="space-y-3">
      <DataTable
        caption="Round trips by rule"
        rows={trips}
        rowKey={r => r.strategy}
        minWidth={480}
        cols={[
          { head: 'Rule', cell: r => r.strategy },
          { head: 'Round trips', num: true, cell: r => int(r.roundTrips) },
          { head: 'Won', num: true, cell: r => (r.roundTrips ? pct(r.wins / r.roundTrips, 0) : '—') },
          { head: mode === 'paper' ? 'Realized' : 'Est. realized', num: true, cell: r => money(r.realizedUsd) },
          { head: 'Open, at cost', num: true, cell: r => (r.open ? `${r.open} · ${usd(r.openCostUsd)}` : '—') },
        ]}
      />
      <DataTable
        caption="Latest orders"
        rows={mine.slice(0, 10)}
        rowKey={o => o.ref}
        minWidth={480}
        cols={[
          { head: 'Symbol', cell: o => <span className="font-mono">{o.symbol}</span> },
          { head: 'Side', cell: o => (o.exitReason ? `${o.side} (${o.exitReason})` : o.side) },
          { head: 'Filled', num: true, cell: o => `${o.filledQty} / ${o.qty}` },
          { head: 'Price', num: true, cell: o => (o.filledQty > 0 ? usd(o.filledAvgPrice) : '—') },
          { head: 'Status', cell: o => <Pill>{o.status}</Pill> },
          { head: 'Sent', num: true, cell: o => day(o.submittedAt) },
        ]}
      />
      <Truncated shown={10} total={mine.length} what="orders" />
    </div>
  );
}

function LinksCard() {
  const [links, ready] = useTable(tables.equityLink);
  const sorted = useMemo(() => sortLinks(links), [links]);
  const matched = links.filter(l => l.customer).length;
  return (
    <RecordCard title={`Supplier → customer links · ${links.length}`} kind="result" basis={`Read from the suppliers’ own SEC filings. ${matched} matched to a ticker, ${links.length - matched} waiting for one.`}>
      {!ready ? (
        <Subscribing />
      ) : links.length === 0 ? (
        <Empty title="No links yet">The equities plane extracts them from annual and quarterly reports.</Empty>
      ) : (
        <>
          <DataTable
            caption="Supplier to customer links"
            rows={sorted.slice(0, MAX_ROWS)}
            rowKey={l => l.key}
            minWidth={760}
            cols={[
              { head: 'Supplier', cell: l => <span className="font-mono">{l.supplier}</span> },
              { head: 'Customer', cell: l => (l.customer ? <span className="font-mono text-ink">{l.customer}</span> : <span className="text-muted">{l.customerName} (no ticker)</span>) },
              { head: 'Revenue share', num: true, cell: l => (l.revenueShare === undefined ? 'not stated' : pct(l.revenueShare)) },
              { head: 'Filed', num: true, cell: l => day(l.asOf) },
              { head: 'Evidence', cell: l => <Expandable text={l.evidence} n={110} className="text-xs" /> },
            ]}
          />
          <Truncated shown={MAX_ROWS} total={links.length} what="links" />
        </>
      )}
    </RecordCard>
  );
}

'use client';

import { useMemo } from 'react';
import { useTable } from 'spacetimedb/react';
import { tables } from '@midas/stdb-bindings';
import { Empty } from '@/components/ui';
import { cents, int, pct, relTime, signedUsd, tsMs, usd } from '@/lib/format';
import { useNow } from '@/lib/stdb';
import { opportunityRows, shadowRows } from './data';
import { DataTable, RecordCard, Subscribing, Truncated } from './parts';

const MAX_ROWS = 25;

/** Everything here is modelled. PnL colours are left out on purpose: nobody earned or lost any of it. */
export function OpportunitiesTab() {
  const [opps, ready] = useTable(tables.opportunity);
  const [days, daysReady] = useTable(tables.shadowQuoteDay);
  const now = useNow(60_000);
  const { rewards, carry } = useMemo(() => opportunityRows(opps), [opps]);
  const shadow = useMemo(() => shadowRows(days), [days]);
  const scanned = opps.length ? relTime(Math.max(...opps.map(o => tsMs(o.updatedAt))), now) : undefined;
  const age = scanned && <span className="text-muted">scanned {scanned}</span>;

  return (
    <div className="space-y-4">
      <RecordCard
        title="Liquidity rewards"
        kind="estimate"
        right={age}
        basis="Modelled income of a quote nobody placed. Losses from being filled are not included; a replay of simple quoting lost about what the rewards paid."
      >
        {!ready ? (
          <Subscribing />
        ) : rewards.length === 0 ? (
          <Empty title="No reward markets listed">The engine’s structural scan fills this list.</Empty>
        ) : (
          <>
            <DataTable
              caption="Estimated liquidity rewards by market"
              rows={rewards.slice(0, MAX_ROWS)}
              rowKey={r => r.key}
              minWidth={760}
              cols={[
                { head: 'Market', cell: r => r.title },
                { head: 'Est. per day', num: true, cell: r => `≈ ${usd(r.usdPerDay)}` },
                { head: 'Est. range', num: true, cell: r => (r.lowUsd === undefined || r.highUsd === undefined ? '—' : `${usd(r.lowUsd)} to ${usd(r.highUsd)}`) },
                { head: 'Pool per day', num: true, cell: r => usd(r.poolUsdPerDay, 0) },
                { head: 'Capital', num: true, cell: r => usd(r.capitalUsd) },
                { head: 'Screen', cell: r => <Screen ok={r.ok} reasons={r.reasons} /> },
              ]}
            />
            <Truncated shown={MAX_ROWS} total={rewards.length} what="markets" />
          </>
        )}
      </RecordCard>

      <RecordCard title="Reward quoting, shadow book" kind="estimate" basis="Hypothetical quotes filled from the real trade tape; the reward share is modelled. Net = rewards + fills + inventory.">
        {!daysReady ? (
          <Subscribing />
        ) : shadow.length === 0 ? (
          <Empty title="The shadow book is empty">One row per quoting policy appears once the engine records shadow quotes.</Empty>
        ) : (
          <DataTable
            caption="Shadow quoting results by policy"
            rows={shadow}
            rowKey={r => r.policy}
            minWidth={760}
            cols={[
              { head: 'Policy', cell: r => r.policy },
              { head: 'Est. net', num: true, cell: r => <span className="text-ink">{signedUsd(r.netUsd)}</span> },
              { head: 'Rewards', num: true, cell: r => signedUsd(r.rewardUsd) },
              { head: 'Fills', num: true, cell: r => signedUsd(r.fillPnlUsd) },
              { head: 'Inventory', num: true, cell: r => signedUsd(r.inventoryMarkUsd) },
              { head: 'Markout', num: true, title: 'How the price moved after fills. Explains the net, never part of it.', cell: r => signedUsd(r.markoutUsd) },
              { head: 'Market-days', num: true, cell: r => `${r.marketDays.toFixed(2)} over ${int(r.days)} d` },
            ]}
          />
        )}
      </RecordCard>

      <RecordCard
        title={`Carry candidates · ${carry.filter(c => c.ok).length} of ${carry.length} pass`}
        kind="estimate"
        right={age}
        basis="Yearly yield if the favourite wins. The risk that it loses the whole stake is not included. What carry really earned is under Record by strategy."
      >
        {!ready ? (
          <Subscribing />
        ) : carry.length === 0 ? (
          <Empty title="No carry candidates">Favourites priced at 95–99¢ are listed after the next scan.</Empty>
        ) : (
          <>
            <DataTable
              caption="Carry candidates with their screening result"
              rows={carry.slice(0, MAX_ROWS)}
              rowKey={r => r.key}
              minWidth={760}
              cols={[
                { head: 'Market', cell: r => r.title },
                { head: 'Price', num: true, cell: r => cents(r.price) },
                { head: 'Days left', num: true, cell: r => (r.days === undefined ? '—' : r.days.toFixed(1)) },
                { head: 'Est. yield / yr', num: true, title: 'If the favourite wins', cell: r => `≈ ${pct(r.annualYield, 0)}` },
                { head: 'Must win', num: true, title: 'Win rate at which the trade breaks even after fees', cell: r => pct(r.breakEvenProb) },
                { head: 'Screen', cell: r => <Screen ok={r.ok} reasons={r.reasons} /> },
              ]}
            />
            <Truncated shown={MAX_ROWS} total={carry.length} what="candidates" />
          </>
        )}
      </RecordCard>
    </div>
  );
}

function Screen({ ok, reasons }: { ok: boolean; reasons: string[] }) {
  return (
    <span className="text-xs">
      <span className={ok ? 'text-ink' : 'text-muted'}>{ok ? 'passes' : 'refused'}</span>
      {reasons.length > 0 && <span className="text-muted">: {reasons.join('; ')}</span>}
    </span>
  );
}

'use client';

import { useMemo } from 'react';
import { useTable } from 'spacetimedb/react';
import { tables } from '@midas/stdb-bindings';
import type { FeedHealth } from '@midas/stdb-bindings/types';
import { Empty } from '@/components/ui';
import { cents, dateOnly, duration, int, pct, relTime, signedUsd, truncate, tsMs } from '@/lib/format';
import { useNow } from '@/lib/stdb';
import { backtestRows, bandRows } from './data';
import { DataTable, RecordCard, Subscribing, Truncated } from './parts';

const MAX_RUNS = 25;

export function EvidenceTab() {
  return (
    <div className="space-y-4">
      <Backtests />
      <Bands />
      <Feeds />
    </div>
  );
}

function Backtests() {
  const [runs, ready] = useTable(tables.backtestRun);
  const rows = useMemo(() => backtestRows(runs), [runs]);
  return (
    <RecordCard title={`Backtests · ${runs.length}`} kind="estimate" basis="Rules replayed on past prices. Every stored run is listed, newest first within a strategy, so a good run cannot hide a bad one.">
      {!ready ? (
        <Subscribing />
      ) : rows.length === 0 ? (
        <Empty title="No backtests stored" />
      ) : (
        <>
          <DataTable
            caption="Backtest runs"
            rows={rows.slice(0, MAX_RUNS)}
            rowKey={r => r.id}
            minWidth={760}
            cols={[
              { head: 'Strategy', cell: r => r.strategy },
              { head: 'Period', cell: r => `${dateOnly(Number(r.fromMs))} to ${dateOnly(Number(r.toMs))}` },
              { head: 'Trades', num: true, cell: r => int(r.trades) },
              { head: 'Markets', num: true, cell: r => int(r.markets) },
              { head: 'Clusters', num: true, title: 'Events (months for equities) the interval was resampled over', cell: r => (r.events ? int(r.events) : '—') },
              { head: 'Est. PnL', num: true, cell: r => <span className="text-ink">{signedUsd(r.pnlUsd)}</span> },
              {
                head: 'Interval',
                num: true,
                cell: r => (r.pnlLowUsd === undefined || r.pnlHighUsd === undefined ? <span className="font-sans text-xs text-muted">none computed</span> : `${signedUsd(r.pnlLowUsd)} to ${signedUsd(r.pnlHighUsd)}`),
              },
              { head: 'Settings', cell: r => <span className="num text-[11px] text-muted" title={r.params}>{truncate(r.params, 60)}</span> },
            ]}
          />
          <Truncated shown={MAX_RUNS} total={rows.length} what="runs" />
        </>
      )}
    </RecordCard>
  );
}

function Bands() {
  const [bands, ready] = useTable(tables.pathBand);
  const rows = useMemo(() => bandRows(bands), [bands]);
  return (
    <RecordCard title="Price bands" kind="result" basis="Stored 10–90% forecasts against the realized price, last 14 days. 80% inside is right: more means the band is too wide, less means too narrow. Forecasts on one market overlap.">
      {!ready ? (
        <Subscribing />
      ) : rows.length === 0 ? (
        <Empty title="No scored bands">{bands.length ? `${bands.length} are waiting for their horizon.` : 'A band is scored once its horizon has passed.'}</Empty>
      ) : (
        <DataTable
          caption="Share of realized prices inside the forecast band"
          rows={rows}
          rowKey={r => `${r.model}/${r.horizonMin}`}
          cols={[
            { head: 'Model', cell: r => r.model },
            { head: 'Horizon', num: true, cell: r => (r.horizonMin >= 60 ? `${+(r.horizonMin / 60).toFixed(1)} h` : `${r.horizonMin} min`) },
            { head: 'Inside', num: true, cell: r => <span className="text-ink">{pct(r.coverage)}</span> },
            { head: 'Mean width', num: true, cell: r => cents(r.meanWidth) },
            { head: 'Scored', num: true, cell: r => int(r.scored) },
            { head: 'Markets', num: true, cell: r => int(r.markets) },
            { head: 'Waiting', num: true, cell: r => int(r.waiting) },
          ]}
        />
      )}
    </RecordCard>
  );
}

function Feeds() {
  const [feeds, ready] = useTable(tables.feedHealth);
  const now = useNow(30_000);
  const rows = useMemo(() => [...feeds].sort((a, b) => b.consecutiveFailures - a.consecutiveFailures || (a.feed < b.feed ? -1 : 1)), [feeds]);
  return (
    <RecordCard title={`News feeds · ${feeds.length}`} kind="result" basis="Measured while polling. Lag is the time from publication to arrival, a delay every reaction trade pays.">
      {!ready ? (
        <Subscribing />
      ) : rows.length === 0 ? (
        <Empty title="No polls recorded">Each feed appears after the engine’s first poll.</Empty>
      ) : (
        <DataTable
          caption="News feed health"
          rows={rows}
          rowKey={f => f.feed}
          cols={[
            { head: 'Feed', cell: f => <span className="break-all">{f.feed}</span> },
            { head: 'State', cell: f => <FeedState feed={f} now={now} /> },
            { head: 'Items, 24 h', num: true, cell: f => int(f.itemsDay) },
            { head: 'Median lag', num: true, cell: f => (f.medianLagSec === undefined ? 'not measured' : duration(1000 * f.medianLagSec)) },
            { head: 'Last success', num: true, cell: f => (f.lastOkAt ? relTime(tsMs(f.lastOkAt), now) : 'never') },
          ]}
        />
      )}
    </RecordCard>
  );
}

function FeedState({ feed: f, now }: { feed: FeedHealth; now: number }) {
  if (f.consecutiveFailures === 0) {
    return (
      <span className="text-good">
        <span aria-hidden>●</span> ok
      </span>
    );
  }
  return (
    <span className="text-xs">
      <span className="text-crit">
        <span aria-hidden>✕</span> {f.consecutiveFailures} failed poll{f.consecutiveFailures === 1 ? '' : 's'}
        {f.failingSince && `, since ${relTime(tsMs(f.failingSince), now)}`}
      </span>
      {f.lastError && <span className="block break-words text-muted">{truncate(f.lastError, 160)}</span>}
    </span>
  );
}

'use client';

import { useDeferredValue, useMemo } from 'react';
import { useTable } from 'spacetimedb/react';
import { tables } from '@midas/stdb-bindings';
import type { FeedHealth } from '@midas/stdb-bindings/types';
import { Empty } from '@/components/ui';
import { cents, dateOnly, duration, fixed, int, pct, relTime, signedPct, signedUsd, truncate, tsMs } from '@/lib/format';
import { useNow } from '@/lib/stdb';
import { backtestRows, bandRows } from './data';
import { DataTable, RecordCard, Subscribing, Truncated, Verdict } from './parts';
import { adaptiveBand, SECTION_KIND, trialRows } from './sections';
import { useEventIndex } from './use-event-index';

const MAX_RUNS = 25;

export function EvidenceTab() {
  return (
    <div className="space-y-4">
      <Backtests />
      <Trials />
      <Bands />
      <AdaptiveBand />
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

function Trials() {
  const [trials, ready] = useTable(tables.strategyTrial);
  const rows = useMemo(() => trialRows(trials), [trials]);
  return (
    <RecordCard
      title={`Strategy trials · ${trials.length}`}
      kind={SECTION_KIND.trials}
      basis="Every variant tried on past or held-out data, kept or not. Trying more variants makes a lucky pass likelier, so the bar rises with each try in a family. Only a pass that counts the tries counts."
    >
      {!ready ? (
        <Subscribing />
      ) : rows.length === 0 ? (
        <Empty title="No trials recorded">Backtests, replays and fits are written down here as they are judged.</Empty>
      ) : (
        <DataTable
          caption="Strategy trials by family"
          rows={rows}
          rowKey={r => r.family}
          minWidth={820}
          cols={[
            { head: 'Family', cell: r => r.family },
            { head: 'Tried', num: true, cell: r => int(r.trials) },
            { head: 'Pass alone', num: true, title: 'Judged at 95% as if it were the only try', cell: r => int(r.passedRaw) },
            { head: 'Pass, tries counted', num: true, cell: r => <span className="text-ink">{int(r.passedDeflated)}</span> },
            {
              head: 'Latest',
              cell: r => (
                <>
                  {r.latest.variant}
                  <span className="block text-[11px] text-muted">{r.latest.passedDeflated ? 'passes with the tries counted' : r.latest.passedRaw ? 'passes alone, fails with the tries counted' : 'fails'}</span>
                </>
              ),
            },
            { head: 'Its p', num: true, cell: r => (r.latest.pValue === undefined ? '—' : r.latest.pValue.toPrecision(2)) },
            { head: 'Next needs p ≤', num: true, cell: r => r.nextThreshold.toPrecision(2) },
          ]}
        />
      )}
    </RecordCard>
  );
}

function AdaptiveBand() {
  const [bands, bandsReady] = useTable(tables.pathBand);
  const [scales, scalesReady] = useTable(tables.bandScale);
  const { eventOf, ready: eventsReady } = useEventIndex();
  const deferred = useDeferredValue(bands);
  const r = useMemo(() => adaptiveBand(deferred, scales, eventOf), [deferred, scales, eventOf]);
  const change = (x: number) => (r && Number.isFinite(x) ? signedPct(x / r.naiveLoss) : undefined);
  return (
    <RecordCard
      title="Recalibrated random-walk band against the raw one"
      kind={SECTION_KIND.adaptiveBand}
      basis="Both bands stored before the fact and scored on the same cases, last 14 days. The trade gate uses the recalibrated one only after it passes."
    >
      {!bandsReady || !scalesReady || !eventsReady ? (
        <Subscribing />
      ) : !r ? (
        <Empty title="Nothing scored for both bands yet" />
      ) : (
        <div className="space-y-2.5">
          <Verdict>{r.verdict}</Verdict>
          <p className="text-xs text-ink-2">
            {int(r.n)} cases on {int(r.markets)} markets, {int(r.events)} events, {int(r.days)} days. Pinball loss {change(r.diff) ?? '—'} against the raw band
            {change(r.low) && change(r.high) ? `, 95% interval ${change(r.low)} to ${change(r.high)}` : ', no interval yet'}; minus is better.
          </p>
          <DataTable
            caption="Coverage of the recalibrated and the raw band by horizon"
            rows={r.horizons}
            rowKey={h => String(h.horizonMin)}
            minWidth={640}
            cols={[
              { head: 'Horizon', cell: h => `${h.horizonMin} min` },
              { head: 'Inside', num: true, title: '80% is right', cell: h => <span className="text-ink">{pct(h.coverage)}</span> },
              { head: 'Raw', num: true, cell: h => pct(h.naiveCoverage) },
              { head: 'Inside, if it moved', num: true, title: 'Most prices do not move and sit inside any band', cell: h => (h.moved ? <span className="text-ink">{pct(h.movedCoverage)}</span> : '—') },
              { head: 'Raw, if it moved', num: true, cell: h => (h.moved ? pct(h.naiveMovedCoverage) : '—') },
              { head: 'Moved / cases', num: true, cell: h => `${int(h.moved)} / ${int(h.n)}` },
              { head: 'Width now', num: true, title: 'Multiplies the raw band’s half-width', cell: h => `× ${fixed(r.scales.find(s => s.horizonMin === h.horizonMin)?.scale ?? 1, 2)}` },
            ]}
          />
        </div>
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

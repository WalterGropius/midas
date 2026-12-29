'use client';

import { useDeferredValue, useMemo } from 'react';
import { useTable } from 'spacetimedb/react';
import { tables } from '@midas/stdb-bindings';
import { swarmCost, type PoolingRow } from '@midas/core';
import { Empty } from '@/components/ui';
import { fixed, int, usd, usdFine } from '@/lib/format';
import { useNow } from '@/lib/stdb';
import { DataTable, Heading, RecordCard, Subscribing } from './parts';
import { poolingRows, SECTION_KIND, searchSourceRows } from './sections';

export function ForecastsTab() {
  return (
    <div className="space-y-4">
      <PoolingCard />
      <SearchSourceCard />
      <CostCard />
    </div>
  );
}

/** Brier differences are small numbers whose sign is the message. */
const signed = (x: number) => `${x < 0 ? '−' : '+'}${Math.abs(x).toFixed(4)}`;

/** 'deep:>=14d' and '>=14d left' as words */
const bucketName = (b: string) => b.replace(/^(\w+):(.+)$/, '$1 book, $2 left').replace('>=', '≥ ').replace('<', '< ');

const POOL_TABLES: [PoolingRow['table'], string][] = [
  ['pool', 'Who to listen to'],
  ['slope', 'How far to stretch the pool'],
  ['blend', 'Blended with the price, at 15–85¢ and three days or more out'],
];

function PoolingCard() {
  const [samples, samplesReady] = useTable(tables.calibrationSample);
  const [signals, signalsReady] = useTable(tables.signal);
  const [forecasts, forecastsReady] = useTable(tables.agentForecast);
  const d = useDeferredValue(useMemo(() => ({ samples, signals, forecasts }), [samples, signals, forecasts]));
  const rows = useMemo(() => poolingRows(d.samples, d.signals, d.forecasts), [d]);
  return (
    <RecordCard
      title="Forecast settings against the market price"
      kind={SECTION_KIND.pooling}
      basis="Brier score of the swarm’s forecasts on resolved questions; lower is better. Fitted on the older 60% of events, scored on the newer 40%, one observation per event."
    >
      {!samplesReady || !signalsReady || !forecastsReady ? (
        <Subscribing />
      ) : rows.length === 0 ? (
        <Empty title="No resolved question with a swarm forecast yet" />
      ) : (
        <div className="space-y-5">
          {POOL_TABLES.map(([table, title]) => {
            const mine = rows.filter(r => r.table === table);
            if (mine.length === 0) return null;
            return (
              <section key={table}>
                <Heading>{title}</Heading>
                <DataTable
                  caption={title}
                  rows={mine}
                  rowKey={r => `${r.setting}/${r.bucket}`}
                  minWidth={760}
                  cols={[
                    { head: 'Setting', cell: r => r.setting },
                    { head: 'Questions', cell: r => bucketName(r.bucket) },
                    { head: 'Brier', num: true, cell: r => fixed(r.brier, 4) },
                    { head: 'Market’s', num: true, cell: r => fixed(r.marketBrier, 4) },
                    { head: 'Difference', num: true, title: 'Minus means better than the price', cell: r => <span className="text-ink">{signed(r.diff)}</span> },
                    { head: '95% interval', num: true, cell: r => <DiffInterval low={r.low} high={r.high} /> },
                    { head: 'Events', num: true, cell: r => int(r.events) },
                  ]}
                />
              </section>
            );
          })}
        </div>
      )}
    </RecordCard>
  );
}

function DiffInterval({ low, high }: { low?: number; high?: number }) {
  if (low === undefined || high === undefined) return <span className="font-sans text-xs text-muted">too few events</span>;
  return (
    <>
      {signed(low)} to {signed(high)}
      {low <= 0 && high >= 0 && <span className="block font-sans text-[11px] text-muted">no difference shown</span>}
    </>
  );
}

function SearchSourceCard() {
  const [samples, samplesReady] = useTable(tables.calibrationSample);
  const [signals, signalsReady] = useTable(tables.signal);
  const [params, paramsReady] = useTable(tables.fittedParam);
  const now = useNow(60_000);
  const { experiment, rows } = useMemo(() => searchSourceRows(signals, samples, params, now), [signals, samples, params, now]);
  const sources = rows.flatMap(r => (r.kind === 'source' ? [r.row] : []));
  const verdicts = rows.flatMap(r => (r.kind === 'verdict' ? [r] : []));
  return (
    <RecordCard
      title="Search source of the supervisor"
      kind={SECTION_KIND.evidence}
      basis={
        experiment
          ? `Experiment ${experiment.id}: the search tool is drawn by lot per market. Scored against resolutions, one observation per event; Google searches at list price.`
          : 'Scored against resolutions, one observation per event. The tools saw different questions, so the rows cannot be compared.'
      }
    >
      {!samplesReady || !signalsReady || !paramsReady ? (
        <Subscribing />
      ) : (
        <>
          {sources.length === 0 ? (
            <Empty title="No supervisor forecast with a recorded search yet" />
          ) : (
            <DataTable
              caption="Brier score and cost by search source"
              rows={sources}
              rowKey={r => r.source}
              minWidth={720}
              cols={[
                { head: 'Source', cell: r => r.source },
                { head: 'Brier', num: true, title: 'Lower is better', cell: r => (r.brier === undefined ? <span className="font-sans text-xs text-muted">nothing resolved</span> : fixed(r.brier, 4)) },
                { head: '95% interval', num: true, cell: r => (r.low === undefined || r.high === undefined ? '—' : `${fixed(r.low, 4)} to ${fixed(r.high, 4)}`) },
                { head: 'Minus the price’s', num: true, title: 'Minus means better than the price before the news', cell: r => (r.vsPrice === undefined ? '—' : signed(r.vsPrice)) },
                { head: 'Resolved events', num: true, cell: r => int(r.resolvedEvents) },
                { head: 'Questions', num: true, cell: r => int(r.questions) },
                { head: 'Cost each', num: true, cell: r => usdFine(r.costPerQuestion) },
              ]}
            />
          )}
          {verdicts.map(v => (
            <p key={v.experiment} className="mt-2 text-xs text-ink-2">
              Verdict: {v.text}
            </p>
          ))}
        </>
      )}
    </RecordCard>
  );
}

function CostCard() {
  const [usage, usageReady] = useTable(tables.llmUsage);
  const [signals, signalsReady] = useTable(tables.signal);
  const [forecasts, forecastsReady] = useTable(tables.agentForecast);
  const rows = useMemo(() => swarmCost({ usage, signals, forecasts }), [usage, signals, forecasts]);
  return (
    <RecordCard title="Cost per question of the swarm" kind={SECTION_KIND.swarmCost} basis="Billed model calls. Per model family from the usage ledger of the last 30 days, per line-up from the cost stored with each forecast.">
      {!usageReady || !signalsReady || !forecastsReady ? (
        <Subscribing />
      ) : rows.length === 0 ? (
        <Empty title="No swarm call billed yet" />
      ) : (
        <DataTable
          caption="Cost per question by model family and by line-up"
          rows={rows}
          rowKey={r => `${r.scope}/${r.who}`}
          minWidth={480}
          cols={[
            { head: 'Who', cell: r => (r.scope === 'family' ? `${r.who} members` : `whole swarm of ${r.who.split('+').join(' and ')}`) },
            { head: 'Per question', num: true, cell: r => <span className="text-ink">{usdFine(r.usdPerQuestion)}</span> },
            { head: 'Questions', num: true, cell: r => int(r.questions) },
            { head: 'Total', num: true, cell: r => usd(r.usd) },
          ]}
        />
      )}
    </RecordCard>
  );
}

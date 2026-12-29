'use client';

import { useDeferredValue, useMemo } from 'react';
import { useTable } from 'spacetimedb/react';
import { tables } from '@midas/stdb-bindings';
import { DEFAULT_READINESS_RULES } from '@midas/core';
import { Stat, cx } from '@/components/ui';
import { int, pnlClass, signedUsd } from '@/lib/format';
import { useNow } from '@/lib/stdb';
import { GATE_MARKET, GATE_MODEL, liveGate, type EventOf, type Gate, type GateRule } from './data';
import { Code, DataTable, MemberNote, RecordCard, Subscribing } from './parts';
import { restingRows, SECTION_KIND } from './sections';
import { useEventIndex } from './use-event-index';

const samplesQuery = tables.calibrationSample.where(r => r.component.eq(GATE_MODEL).or(r.component.eq(GATE_MARKET)));

/** The gate and what depends on it. Both cards need the same slow bootstrap, so it runs once. */
export function LiveCards() {
  const [samples, samplesReady] = useTable(samplesQuery);
  const [positions, positionsReady] = useTable(tables.position);
  const { eventOf, ready: eventsReady } = useEventIndex();
  // marks move every few seconds; the bootstrap must not hold up the page
  const rows = useDeferredValue(positions);
  const ready = samplesReady && positionsReady && eventsReady;
  const gate = useMemo(() => (ready ? liveGate(samples, rows, eventOf) : undefined), [ready, samples, rows, eventOf]);
  return (
    <>
      <ReadinessCard gate={gate} />
      <RestingCard gate={gate} eventOf={eventOf} />
    </>
  );
}

/** Why the live gate is shut: every rule, its value and how far along it is. */
function ReadinessCard({ gate }: { gate?: Gate }) {
  return (
    <RecordCard
      title="Live readiness"
      kind="result"
      basis="Real orders stay refused until every rule is met on the paper record. This is one of three locks: the operator must also switch live trading on, and an admin must approve each session."
    >
      {gate ? <GateDetails gate={gate} /> : <Subscribing />}
    </RecordCard>
  );
}

function RestingCard({ gate, eventOf }: { gate?: Gate; eventOf: EventOf }) {
  const [days, daysReady] = useTable(tables.reconcileDay);
  const [venueFills, fillsReady] = useTable(tables.venueFill);
  const [shadowDays, shadowReady] = useTable(tables.shadowQuoteDay);
  const [quotes, quotesReady] = useTable(tables.shadowQuote);
  const now = useNow(600_000);
  const d = useDeferredValue(useMemo(() => ({ days, venueFills, shadowDays, shadowQuotes: quotes }), [days, venueFills, shadowDays, quotes]));
  const readiness = gate?.report;
  const rows = useMemo(() => (readiness ? restingRows({ ...d, readiness, eventOf, nowMs: now }) : []), [d, readiness, eventOf, now]);
  return (
    <RecordCard
      title="Live resting orders"
      kind={SECTION_KIND.resting}
      basis="What must hold before a live order may wait in the book instead of taking the offer. Counted from the ledger; only the shadow-book line rests on hypothetical fills."
    >
      {!readiness || !daysReady || !fillsReady || !shadowReady || !quotesReady ? (
        <Subscribing />
      ) : (
        <>
          <MemberNote>You see your own sessions only. The engine compares ledger and venue for every session, and one mismatch counts for all.</MemberNote>
          <DataTable
            caption="Conditions for live resting orders with their present state"
            rows={rows}
            rowKey={r => r.id}
            minWidth={560}
            cols={[
              { head: 'Condition', cell: r => <span className="first-letter:uppercase inline-block">{r.need}</span> },
              { head: 'State', cell: r => <StateTag state={r.met ? 'met' : 'unmet'} /> },
              {
                head: 'Now',
                // the first condition lists every unmet rule of the card above it
                cell: r => <span className="text-xs">{r.id === 'readiness' && !r.met ? 'closed, for the reasons under Live readiness' : r.state}</span>,
              },
            ]}
          />
          <p className="mt-2 text-xs text-ink-2">
            Not shown here: the owner’s switch <Code>MIDAS_LIVE_RESTING_ORDERS</Code>. It is set where the engine runs and this page cannot read it. With the switch off, live orders never rest, whatever this table says.
          </p>
        </>
      )}
    </RecordCard>
  );
}

function GateDetails({ gate }: { gate: Gate }) {
  const { report: r, rules } = gate;
  const open = rules.filter(x => x.state !== 'met').length;
  return (
    <div className="space-y-3">
      <MemberNote>You see your own sessions only. The engine judges the paper trades of every session, so its verdict can differ from this one.</MemberNote>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat
          label="Gate"
          value={
            <span className={r.ready ? 'text-good' : 'text-warn'}>
              <span aria-hidden>{r.ready ? '●' : '▲'}</span> {r.ready ? 'Ready' : 'Not ready'}
            </span>
          }
          sub={r.ready ? 'all rules met' : `${open} of ${rules.length} rules not met`}
        />
        <Stat
          label="Observations"
          value={`${int(r.resolved)} / ${DEFAULT_READINESS_RULES.minResolved}`}
          sub={`${int(r.forecastEvents)} events, ${int(r.forecastRows)} forecasts, ${int(gate.unresolved)} unresolved`}
          title="Forecasts on one market share one outcome, so a market counts once; markets of one event are resampled together"
        />
        <Stat label="Paper PnL, open at mark" value={<span className={pnlClass(gate.totalPnlUsd)}>{signedUsd(gate.totalPnlUsd)}</span>} sub={`${int(gate.openPositions)} open, reaction and value`} />
        <Stat label="Closed trades only" value={<span className={pnlClass(gate.closedPnlUsd)}>{signedUsd(gate.closedPnlUsd)}</span>} sub={`${int(r.tradeCount)} trades, ${int(r.tradedMarkets)} markets, ${int(r.tradedEvents)} events`} />
      </div>
      <DataTable<GateRule>
        caption="Readiness rules with their current value and threshold"
        rows={rules}
        rowKey={x => x.id}
        minWidth={620}
        cols={[
          {
            head: 'Rule',
            cell: x => (
              <>
                {x.label}
                {x.note && <span className="block text-[11px] font-normal text-muted">{x.note}</span>}
              </>
            ),
          },
          { head: 'Now', num: true, cell: x => <span className="text-ink">{x.value}</span> },
          { head: 'Needed', cell: x => <span className="num text-[12px]">{x.threshold}</span> },
          { head: 'Progress', cell: x => (x.progress === undefined ? <span className="text-muted">—</span> : <Progress of={x} />) },
          { head: 'State', cell: x => <RuleState rule={x} /> },
        ]}
      />
    </div>
  );
}

function Progress({ of }: { of: GateRule }) {
  // floor: 299 of 300 is not 100%
  const pct = Math.floor(100 * (of.progress ?? 0));
  return (
    <div className="flex items-center gap-2">
      <div role="progressbar" aria-label={of.label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct} className="h-1.5 w-24 overflow-hidden rounded-full bg-line">
        <div className="h-full bg-s1" style={{ width: `${pct}%` }} />
      </div>
      <span className="num text-[11px] text-muted">{pct}%</span>
    </div>
  );
}

const STATES = {
  met: { cls: 'text-good', icon: '●', label: 'met' },
  soFar: { cls: 'text-ink-2', icon: '◌', label: 'met so far' },
  unmet: { cls: 'text-warn', icon: '▲', label: 'not met' },
  none: { cls: 'text-muted', icon: '○', label: 'no data yet' },
} as const;

function RuleState({ rule }: { rule: GateRule }) {
  // a pass on too few markets is not a pass yet, so it does not get the green
  return <StateTag state={rule.state === 'met' && rule.provisional ? 'soFar' : rule.state} />;
}

function StateTag({ state }: { state: keyof typeof STATES }) {
  const s = STATES[state];
  return (
    <span className={cx('whitespace-nowrap font-mono text-[11px] uppercase', s.cls)}>
      <span aria-hidden>{s.icon}</span> {s.label}
    </span>
  );
}

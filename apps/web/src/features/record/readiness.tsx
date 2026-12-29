'use client';

import { useDeferredValue, useMemo } from 'react';
import { useTable } from 'spacetimedb/react';
import { tables } from '@midas/stdb-bindings';
import { DEFAULT_READINESS_RULES } from '@midas/core';
import { Stat, cx } from '@/components/ui';
import { int, pnlClass, signedUsd } from '@/lib/format';
import { GATE_MARKET, GATE_MODEL, liveGate, type Gate, type GateRule } from './data';
import { DataTable, MemberNote, RecordCard, Subscribing } from './parts';
import { useEventIndex } from './use-event-index';

const samplesQuery = tables.calibrationSample.where(r => r.component.eq(GATE_MODEL).or(r.component.eq(GATE_MARKET)));

/** Why the live gate is shut: every rule, its value and how far along it is. */
export function ReadinessCard() {
  return (
    <RecordCard
      title="Live readiness"
      kind="result"
      basis="Real orders stay refused until every rule is met on the paper record. This is one of three locks: the operator must also switch live trading on, and an admin must approve each session."
    >
      <GateView />
    </RecordCard>
  );
}

function GateView() {
  const [samples, samplesReady] = useTable(samplesQuery);
  const [positions, positionsReady] = useTable(tables.position);
  const { eventOf, ready: eventsReady } = useEventIndex();
  // marks move every few seconds; the bootstrap must not hold up the page
  const rows = useDeferredValue(positions);
  const gate = useMemo(() => liveGate(samples, rows, eventOf), [samples, rows, eventOf]);
  if (!samplesReady || !positionsReady || !eventsReady) return <Subscribing />;
  return <GateDetails gate={gate} />;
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
  const s = rule.state === 'met' && rule.provisional ? STATES.soFar : STATES[rule.state];
  return (
    <span className={cx('whitespace-nowrap font-mono text-[11px] uppercase', s.cls)}>
      <span aria-hidden>{s.icon}</span> {s.label}
    </span>
  );
}

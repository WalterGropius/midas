'use client';

import { useDeferredValue, useMemo } from 'react';
import { useTable } from 'spacetimedb/react';
import { tables } from '@midas/stdb-bindings';
import { decisionFunnel, GATE_RULE, MIN_WEIGHT_MARKETS, type GateRow } from '@midas/core';
import { DecisionBadge } from '@/components/status';
import { Empty, Pill } from '@/components/ui';
import { DECISION_STATES } from '@/lib/decisions';
import { fixed, int, pct, signedPct } from '@/lib/format';
import { Code, DataTable, Heading, MemberNote, RecordCard, Subscribing, Truncated } from './parts';
import { SECTION_KIND, confirmRows, gateRows, refusalReasons } from './sections';

const TOP_REASONS = 12;

export function FunnelCard() {
  return (
    <RecordCard
      title="Decisions"
      kind={SECTION_KIND.funnel}
      basis="Where each signal ended up. A decision that was looked at again counts once, under its last verdict."
    >
      <FunnelTables />
    </RecordCard>
  );
}

function FunnelTables() {
  const [rows, ready] = useTable(tables.decision);
  const funnel = useMemo(() => decisionFunnel(rows), [rows]);
  const why = useMemo(() => refusalReasons(rows), [rows]);
  if (!ready) return <Subscribing />;
  if (rows.length === 0) return <Empty title="No decisions yet">Each signal gets one decision per session, approved or refused with its reasons.</Empty>;
  const old = funnel.some(r => r.uncoded > 0);
  return (
    <div className="space-y-4">
      <MemberNote>Your own sessions only.</MemberNote>
      <DataTable
        caption="Decisions by strategy and outcome"
        rows={funnel}
        rowKey={r => r.strategy}
        minWidth={old ? 500 : 340}
        cols={[
          { head: 'Strategy', cell: r => (r.strategy === 'n/a' ? 'no candidate' : r.strategy) },
          { head: 'Approved', num: true, cell: r => int(r.approved) },
          { head: 'Skip', num: true, cell: r => int(r.skip) },
          { head: 'Wait', num: true, cell: r => int(r.wait) },
          { head: 'Blocked', num: true, cell: r => int(r.blocked) },
          ...(old ? [{ head: 'Rejected, no code', num: true, title: 'Refused before the codes were recorded', cell: (r: (typeof funnel)[number]) => int(r.uncoded) }] : []),
        ]}
      />
      <Legend old={old} />
      <div>
        <Heading>Why trades were refused</Heading>
        {why.rows.length === 0 ? (
          <p className="text-xs text-muted">Nothing was refused.</p>
        ) : (
          <>
            <DataTable
              caption="Most frequent reasons for a refusal"
              rows={why.rows.slice(0, TOP_REASONS)}
              rowKey={r => `${r.coded}/${r.reason}`}
              minWidth={320}
              cols={[
                { head: 'Reason', cell: r => (r.coded ? <Code>{r.reason}</Code> : <span className="font-normal text-ink-2">{r.reason}</span>) },
                { head: 'Decisions', num: true, cell: r => int(r.cases) },
                { head: 'Of refused', num: true, cell: r => pct(r.cases / why.refused, 0) },
              ]}
            />
            <Truncated shown={TOP_REASONS} total={why.rows.length} what="reasons" />
            <p className="mt-2 text-xs text-muted">
              One decision can have several reasons, so the shares can add up to more than 100%.
              {old && ' Sentences are from before the codes, grouped by wording with # for the numbers.'}
            </p>
          </>
        )}
      </div>
    </div>
  );
}

const MEANING = {
  approved: 'passed every gate',
  skip: 'a rule said no; final',
  wait: 'a condition that may pass, such as a wide spread',
  blocked: 'data was missing or too old',
  rejected: 'refused before statuses were recorded',
};

function Legend({ old }: { old: boolean }) {
  return (
    <ul aria-label="What the outcomes mean" className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-muted">
      {DECISION_STATES.filter(s => old || s !== 'rejected').map(s => (
        <li key={s} className="flex items-center gap-1.5">
          <DecisionBadge state={s} /> {MEANING[s]}
        </li>
      ))}
    </ul>
  );
}

export function GatesCard() {
  return (
    <RecordCard
      title="What refused trades would have earned · hypothetical"
      kind={SECTION_KIND.gates}
      basis="Nobody made these trades. Return per $ staked: bought at the offer recorded with the decision, sold at the mid less half the spread, or held to resolution. Only trades that one gate alone refused."
    >
      <GatesTable />
    </RecordCard>
  );
}

function GatesTable() {
  const [decisions, decisionsReady] = useTable(tables.decision);
  const [scores, scoresReady] = useTable(tables.decisionScore);
  const [markets, marketsReady] = useTable(tables.market);
  // quotes in the market table move all the time; only its event ids matter here
  const deferred = useDeferredValue(markets);
  const rows = useMemo(() => gateRows(decisions, scores, deferred), [decisions, scores, deferred]);
  if (!decisionsReady || !scoresReady || !marketsReady) return <Subscribing />;
  return (
    <>
      {rows.length === 0 ? (
        <Empty title="Nothing scored yet">A decision is scored once its plan would have ended or its market has resolved.</Empty>
      ) : (
        <DataTable
          caption="Hypothetical return of refused trades by the gate that refused them"
          rows={rows}
          rowKey={r => r.code}
          minWidth={760}
          cols={[
            { head: 'Gate', cell: r => (r.verdict ? <Code>{r.code}</Code> : 'approved trades') },
            { head: 'Hypothetical, per $', num: true, title: 'Mean return per dollar staked, one observation per market', cell: r => signedPct(r.mean) },
            { head: '95% interval', num: true, title: 'Resampled over whole events', cell: r => <GateInterval row={r} /> },
            { head: 'Markets', num: true, cell: r => int(r.markets) },
            { head: 'Events', num: true, cell: r => int(r.events) },
            { head: 'Reading', cell: r => <span className="whitespace-nowrap">{r.verdict ?? 'baseline, scored the same way'}</span> },
          ]}
        />
      )}
      <p className="mt-2 text-xs text-muted">
        Never add these to a result. A reading needs {GATE_RULE.minMarkets} markets, {GATE_RULE.minEvents} events and an interval without zero. No program changes a gate because of it.
      </p>
    </>
  );
}

function GateInterval({ row: r }: { row: GateRow }) {
  // one event resampled is always itself: a point, not an interval
  if (r.events < 2) return <span className="font-sans text-xs text-muted">needs 2 events</span>;
  return (
    <>
      {signedPct(r.low)} to {signedPct(r.high)}
    </>
  );
}

export function ConfirmationsCard() {
  const [weights, ready] = useTable(tables.confirmWeight);
  const rows = useMemo(() => confirmRows(weights), [weights]);
  return (
    <RecordCard
      title="Confirmations"
      kind={SECTION_KIND.confirmations}
      basis="How often the price moved the way each confirmation said, from the decision to 30 minutes after the news. One observation per market; no move counts as wrong."
    >
      {!ready ? (
        <Subscribing />
      ) : rows.length === 0 ? (
        <Empty title="No confirmation measured yet">Until then each one counts with its hand-set weight.</Empty>
      ) : (
        <>
          <DataTable
            caption="Measured hit rate of each confirmation and the weight it has"
            rows={rows}
            rowKey={r => r.name}
            minWidth={760}
            cols={[
              { head: 'Confirmation', cell: r => r.name },
              { head: 'Right', num: true, cell: r => <span className="text-ink">{pct(r.hitRate)}</span> },
              { head: '95% interval', num: true, cell: r => `${pct(r.low)} to ${pct(r.high)}` },
              { head: 'Markets', num: true, cell: r => int(r.markets) },
              { head: 'Weight', num: true, cell: r => fixed(r.inUse ? r.low : r.constant, 2) },
              {
                head: 'Weight comes from',
                cell: r => (r.inUse ? <><Pill className="text-ink">measured</Pill> <span className="text-xs text-muted">in use, was {r.constant}</span></> : <><Pill className="border-dashed">hand-set</Pill> <span className="text-xs text-muted">measured one not in use</span></>),
              },
              { head: 'Counts as one with', cell: r => (r.sameAs.length ? r.sameAs.join(', ') : '—') },
            ]}
          />
          <p className="mt-2 text-xs text-muted">A measured weight is the low end of its interval. It is used from {MIN_WEIGHT_MARKETS} markets on, when that low end is above 50%.</p>
        </>
      )}
    </RecordCard>
  );
}

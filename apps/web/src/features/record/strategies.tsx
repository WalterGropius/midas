'use client';

import Link from 'next/link';
import { useDeferredValue, useMemo } from 'react';
import { useTable } from 'spacetimedb/react';
import { tables } from '@midas/stdb-bindings';
import { DEFAULT_READINESS_RULES, reflexRecord } from '@midas/core';
import { ModeBadge } from '@/components/status';
import { Empty, Stat, cx } from '@/components/ui';
import { int, pct, pnlClass, signedUsd, usd } from '@/lib/format';
import { budgetRows, strategyRows, type BudgetRow } from './data';
import { DataTable, MemberNote, RecordCard, Subscribing } from './parts';
import { SECTION_KIND } from './sections';
import { useEventIndex } from './use-event-index';

const { minEvents: MIN_EVENTS, minDays: MIN_DAYS } = DEFAULT_READINESS_RULES;
const pnl = (x: number) => <span className={pnlClass(x)}>{signedUsd(x)}</span>;

export function StrategyCard() {
  return (
    <RecordCard title="Record by strategy" kind="result" basis="Fills booked in the ledger, net of fees on both sides. Open positions are shown at their mark and kept out of realized PnL.">
      <StrategyTable />
    </RecordCard>
  );
}

function StrategyTable() {
  const [positions, ready] = useTable(tables.position);
  const { eventOf } = useEventIndex();
  const deferred = useDeferredValue(positions);
  const rows = useMemo(() => strategyRows(deferred, eventOf), [deferred, eventOf]);
  if (!ready) return <Subscribing />;
  if (rows.length === 0) return <Empty title="No positions yet">A strategy appears here with its first fill.</Empty>;
  return (
    <>
        <MemberNote>Your own sessions only.</MemberNote>
        <DataTable
          caption="Trading record by mode and strategy"
          rows={rows}
          rowKey={r => `${r.mode}/${r.strategy}`}
          minWidth={820}
          cols={[
            {
              head: 'Strategy',
              cell: r => (
                <span className="flex items-center gap-2">
                  {r.strategy} <ModeBadge mode={r.mode} />
                </span>
              ),
            },
            { head: 'Closed', num: true, cell: r => int(r.closed) },
            { head: 'Won', num: true, title: 'Closed positions with a profit after fees', cell: r => (r.closed ? `${pct(r.wins / r.closed, 0)} (${r.wins})` : '—') },
            { head: 'Realized', num: true, cell: r => pnl(r.realizedUsd) },
            { head: 'Open', num: true, cell: r => int(r.open) },
            { head: 'Open at mark', num: true, title: 'Value at the mark minus cost', cell: r => (r.open ? pnl(r.unrealizedUsd) : '—') },
            { head: 'Markets', num: true, cell: r => int(r.markets) },
            {
              head: 'Per market, 5% bound',
              num: true,
              title: 'Lower bound of the mean PnL per market, open positions at their mark, resampling markets, events and days. An edge needs this above zero.',
              cell: r => (r.pnlLowPerMarket === undefined ? <span className="font-sans text-xs text-muted">needs {MIN_EVENTS} events, {MIN_DAYS} days</span> : pnl(r.pnlLowPerMarket)),
            },
          ]}
        />
        <p className="mt-2 text-xs text-muted">A strategy has shown an edge only when its lower bound is above zero.</p>
    </>
  );
}

export function ReflexCard() {
  return (
    <RecordCard
      title="Reflex trades on paper"
      kind={SECTION_KIND.reflexTrades}
      basis="Trades opened on one headline, with no second confirmation. Real money stays off this path until its own paper record is positive. Net of fees, open positions at their mark, the widest interval over markets, events and days."
    >
      <ReflexView />
    </RecordCard>
  );
}

function ReflexView() {
  const [positions, ready] = useTable(tables.position);
  const deferred = useDeferredValue(positions);
  const r = useMemo(() => reflexRecord(deferred), [deferred]);
  if (!ready) return <Subscribing />;
  return (
    <div className="space-y-3">
      <MemberNote>Your own sessions only. The engine judges the paper trades of every session.</MemberNote>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat
          label="Live reflex buys"
          value={
            <span className={r.proven ? 'text-good' : 'text-warn'}>
              <span aria-hidden>{r.proven ? '●' : '▲'}</span> {r.proven ? 'Allowed' : 'Refused'}
            </span>
          }
          sub={r.proven ? 'the other live locks still apply' : 'paper only'}
        />
        <Stat label="Closed" value={int(r.closed)} sub={`on ${int(r.closedEvents)} events, ${int(r.open)} open`} />
        <Stat label="PnL, open at mark" value={pnl(r.pnlUsd)} />
        <Stat label="Mean per position" value={r.events > 0 ? pnl(r.meanUsd) : '—'} sub={r.events > 1 ? `95% interval ${signedUsd(r.lowUsd)} to ${signedUsd(r.highUsd)}` : 'no interval yet'} />
      </div>
      {r.reasons.length > 0 && (
        <div className="text-xs text-ink-2">
          <p className="text-muted">Still missing:</p>
          <ul className="list-disc space-y-0.5 pl-4">
            {r.reasons.map(why => (
              <li key={why}>{why}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

export function BudgetCard() {
  return (
    <RecordCard
      title="Capital budgets"
      kind="result"
      basis="Capital each strategy has at work, open positions plus resting buys, against the share of equity its session allows. New trades are refused or shrunk at the cap."
    >
      <BudgetTable />
    </RecordCard>
  );
}

const restingQuery = tables.tradeOrder.where(r => r.status.eq('open').and(r.side.eq('BUY')));

function BudgetTable() {
  const [sessions, sessionsReady] = useTable(tables.session);
  const [positions, positionsReady] = useTable(tables.position);
  const [orders, ordersReady] = useTable(restingQuery);
  const rows = useMemo(() => budgetRows(sessions, positions, orders), [sessions, positions, orders]);
  if (!sessionsReady || !positionsReady || !ordersReady) return <Subscribing />;
  if (rows.length === 0) {
    return <Empty title={sessions.length ? 'No budgets and no trades yet' : 'No sessions yet'}>Sessions created with strategy budgets are listed here, used or not.</Empty>;
  }
  const uncapped = sessions.filter(s => s.status !== 'archived' && s.strategyCaps.length === 0);
  return (
    <>
    <DataTable
      caption="Committed capital by session and strategy against its cap"
      rows={rows}
      rowKey={r => `${r.sessionId}/${r.strategy}`}
      minWidth={820}
      cols={[
        {
          head: 'Session',
          cell: r => (
            <span className="flex items-center gap-2">
              <Link className="hover:text-accent" href={`/session?id=${r.sessionId}`}>
                {r.session}
              </Link>
              <ModeBadge mode={r.mode} />
            </span>
          ),
        },
        { head: 'Strategy', cell: r => r.strategy },
        { head: 'At work', num: true, cell: r => usd(r.committedUsd) },
        { head: 'Cap', num: true, cell: r => (r.capPct === undefined ? <span className="font-sans text-xs text-muted">no cap set</span> : `${usd(r.capUsd)} (${pct(r.capPct, 0)})`) },
        { head: 'Used', cell: r => <Used row={r} /> },
        { head: 'Realized', num: true, cell: r => pnl(r.realizedUsd) },
        { head: 'Open at mark', num: true, cell: r => pnl(r.unrealizedUsd) },
      ]}
    />
    {uncapped.length > 0 && <p className="mt-2 text-xs text-muted">No strategy budgets set: {uncapped.map(s => s.name).join(', ')}. Only the session-wide limits apply there.</p>}
    </>
  );
}

function Used({ row: r }: { row: BudgetRow }) {
  if (r.capUsd === undefined) return <span className="text-muted">—</span>;
  const full = r.roomUsd === 0;
  const share = r.capUsd > 0 ? r.committedUsd / r.capUsd : full ? 1 : 0;
  return (
    <div className="flex items-center gap-2">
      <div aria-hidden className="h-1.5 w-20 overflow-hidden rounded-full bg-line">
        <div className={cx('h-full', full ? 'bg-warn' : 'bg-s1')} style={{ width: `${Math.min(100, 100 * share)}%` }} />
      </div>
      <span className={cx('num whitespace-nowrap text-[11px]', full ? 'text-warn' : 'text-muted')}>
        {pct(share, 0)}
        {full && ' full'}
      </span>
    </div>
  );
}

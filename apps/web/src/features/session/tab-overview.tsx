'use client';

import { useId, useMemo, useState } from 'react';
import { useTable } from 'spacetimedb/react';
import { tables } from '@midas/stdb-bindings';
import type { Decision } from '@midas/stdb-bindings/types';
import { TimeChart } from '@/components/charts/time-chart';
import { DecisionBadge } from '@/components/status';
import { Card, Empty, Pill, Segmented, TableWrap } from '@/components/ui';
import { decisionList, decisionState, reasonLines, DECISION_STATES, type DecisionCase, type DecisionState } from '@/lib/decisions';
import { cents, dateTime, duration, fixed, int, pnlClass, points, relTime, signedUsd, truncate, tsMs, usd } from '@/lib/format';
import { useCutoff, useNow } from '@/lib/stdb';
import { CatalystsCard } from './catalysts';
import type { SessionCtx } from './context';

const RANGES = { '24h': 86_400_000, '7d': 7 * 86_400_000, '30d': 30 * 86_400_000, all: null } as const;
type Range = keyof typeof RANGES;

export function OverviewTab({ ctx }: { ctx: SessionCtx }) {
  return (
    <div className="space-y-4">
      <EquityCard ctx={ctx} />
      <PositionsCard ctx={ctx} />
      <div className="grid gap-4 xl:grid-cols-2">
        <OrdersCard ctx={ctx} />
        <DecisionsCard ctx={ctx} />
      </div>
      <CatalystsCard ctx={ctx} />
    </div>
  );
}

function EquityCard({ ctx }: { ctx: SessionCtx }) {
  const [range, setRange] = useState<Range>('24h');
  const cutoff = useCutoff(RANGES[range], range === '24h' ? 10 * 60_000 : 3_600_000);
  const id = ctx.session.id;
  const q = useMemo(() => tables.equityPoint.where(r => r.sessionId.eq(id).and(r.ts.gte(cutoff))), [id, cutoff]);
  const [rows, ready] = useTable(q);
  const pts = useMemo(() => [...rows].sort((a, b) => Number(a.ts.microsSinceUnixEpoch - b.ts.microsSinceUnixEpoch)), [rows]);

  return (
    <Card
      title="Equity"
      right={
        <Segmented
          label="Range"
          options={(Object.keys(RANGES) as Range[]).map(r => ({ id: r, label: r }))}
          value={range}
          onChange={setRange}
        />
      }
    >
      <div className={ready ? undefined : 'opacity-50'}>
        <TimeChart
          ariaLabel={`Equity of ${ctx.session.name}, ${range}`}
          height={220}
          yFormat={v => usd(v, 0)}
          refLines={[{ v: ctx.session.bankrollUsd, label: 'bankroll' }]}
          series={[{ id: 'equity', label: 'equity', color: 'var(--s1)', area: true, points: pts.map(p => ({ t: tsMs(p.ts), v: p.equityUsd })) }]}
          table={{
            head: ['time', 'equity', 'cash', 'exposure'],
            rows: [...pts].reverse().slice(0, 500).map(p => [dateTime(tsMs(p.ts)), usd(p.equityUsd), usd(p.cashUsd), usd(p.exposureUsd)]),
          }}
        />
      </div>
      {ready && pts.length === 0 && (
        <p className="mt-2 text-xs text-muted">The engine records an equity point every accounting pass while the session runs.</p>
      )}
    </Card>
  );
}

function PositionsCard({ ctx }: { ctx: SessionCtx }) {
  const [showClosed, setShowClosed] = useState(false);
  const id = ctx.session.id;
  const now = useNow(30_000);
  const q = useMemo(() => tables.position.where(r => r.sessionId.eq(id)), [id]);
  const [rows, ready] = useTable(q);
  const shown = rows
    .filter(p => showClosed || !p.closed)
    .sort((a, b) => Number(b.updatedAt.microsSinceUnixEpoch - a.updatedAt.microsSinceUnixEpoch));
  const open = rows.filter(p => !p.closed);
  const unreal = open.reduce((s, p) => s + p.unrealizedPnlUsd, 0);

  return (
    <Card
      title={`Positions · ${open.length} open`}
      right={
        <>
          <span className={`num ${pnlClass(unreal)}`}>unrealized {signedUsd(unreal)}</span>
          <Segmented
            label="Positions"
            options={[
              { id: 'open', label: 'open' },
              { id: 'all', label: 'incl. closed' },
            ]}
            value={showClosed ? 'all' : 'open'}
            onChange={v => setShowClosed(v === 'all')}
          />
        </>
      }
    >
      {!ready ? (
        <div className="text-xs text-muted">subscribing…</div>
      ) : shown.length === 0 ? (
        <Empty title="No open positions">
          Positions appear when an approved decision fills. Paper fills are simulated against the live book, fees included.
        </Empty>
      ) : (
        <TableWrap>
          <table className="tbl min-w-[900px]">
            <thead>
              <tr>
                <th>Market</th>
                <th>Side</th>
                <th className="r">Shares</th>
                <th className="r">Avg</th>
                <th className="r">Mark</th>
                <th className="r">Cost</th>
                <th className="r">Unrealized</th>
                <th className="r">Realized</th>
                <th>Strategy</th>
                <th className="r">Target / stop</th>
                <th className="r">Time stop</th>
              </tr>
            </thead>
            <tbody>
              {shown.map(p => {
                const timeStop = Number(p.timeStopMicros / 1000n);
                return (
                  <tr key={p.id.toString()} className={p.closed ? 'opacity-55' : undefined}>
                    <td className="max-w-[280px]">
                      <div className="truncate" title={ctx.label(p.conditionId)}>
                        {ctx.label(p.conditionId)}
                      </div>
                      <div className="num text-[11px] text-muted">
                        opened {relTime(tsMs(p.openedAt), now)}
                        {p.closed ? ' · closed' : ''}
                      </div>
                    </td>
                    <td>
                      <Pill>{p.outcome}</Pill>
                    </td>
                    <td className="num r">{fixed(p.shares, 2)}</td>
                    <td className="num r">{cents(p.avgPrice)}</td>
                    <td className="num r">{cents(p.markPrice)}</td>
                    <td className="num r">{usd(p.costUsd)}</td>
                    <td className={`num r ${pnlClass(p.unrealizedPnlUsd)}`}>{signedUsd(p.unrealizedPnlUsd)}</td>
                    <td className={`num r ${pnlClass(p.realizedPnlUsd)}`}>{signedUsd(p.realizedPnlUsd)}</td>
                    <td className="text-ink-2">{p.strategy || '—'}</td>
                    <td className="num r text-ink-2">
                      {p.targetPrice > 0 ? cents(p.targetPrice) : '—'} / {p.stopPrice > 0 ? cents(p.stopPrice) : '—'}
                    </td>
                    <td className="num r text-ink-2">{timeStop > 0 ? relTime(timeStop, now) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableWrap>
      )}
    </Card>
  );
}

function OrdersCard({ ctx }: { ctx: SessionCtx }) {
  const id = ctx.session.id;
  const now = useNow(30_000);
  const q = useMemo(() => tables.tradeOrder.where(r => r.sessionId.eq(id)), [id]);
  const [rows, ready] = useTable(q);
  const shown = [...rows].sort((a, b) => Number(b.createdAt.microsSinceUnixEpoch - a.createdAt.microsSinceUnixEpoch)).slice(0, 30);
  return (
    <Card title={`Orders · ${rows.length}`}>
      {!ready ? (
        <div className="text-xs text-muted">subscribing…</div>
      ) : shown.length === 0 ? (
        <Empty title="No orders yet">Orders are placed only after a decision passes every risk gate and the evaluator approves it.</Empty>
      ) : (
        <TableWrap>
          <table className="tbl min-w-[640px]">
            <thead>
              <tr>
                <th>When</th>
                <th>Market</th>
                <th>Order</th>
                <th className="r">Price</th>
                <th className="r">Filled</th>
                <th className="r">Fee</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {shown.map(o => (
                <tr key={o.id.toString()}>
                  <td className="num whitespace-nowrap text-muted" title={dateTime(tsMs(o.createdAt))}>
                    {relTime(tsMs(o.createdAt), now)}
                  </td>
                  <td className="max-w-[200px]">
                    <div className="truncate" title={ctx.label(o.conditionId)}>
                      {ctx.label(o.conditionId)}
                    </div>
                    {o.note && <div className="truncate text-[11px] text-muted">{o.note}</div>}
                  </td>
                  <td className="whitespace-nowrap font-mono text-[12px]">
                    {o.side} {o.outcome}
                    {o.mode === 'live' && <span className="ml-1 text-serious">$</span>}
                  </td>
                  <td className="num r">{cents(o.price)}</td>
                  <td className="num r">
                    {fixed(o.filledSize, 1)}/{fixed(o.size, 1)}
                    {o.filledSize > 0 && <div className="text-[11px] text-muted">@ {cents(o.avgFillPrice)}</div>}
                  </td>
                  <td className="num r">{usd(o.feeUsd)}</td>
                  <td className="font-mono text-[11px] uppercase text-ink-2">{o.status}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      )}
    </Card>
  );
}

type DecisionFilter = 'all' | DecisionState;

function DecisionsCard({ ctx }: { ctx: SessionCtx }) {
  const id = ctx.session.id;
  const q = useMemo(() => tables.decision.where(r => r.sessionId.eq(id)), [id]);
  const [rows, ready] = useTable(q);
  const [filter, setFilter] = useState<DecisionFilter>('all');
  const cases = useMemo(() => decisionList(rows), [rows]);
  const shown = cases.filter(c => filter === 'all' || c.state === filter).slice(0, 40);
  // only a record that goes back to before the statuses has plain rejections
  const states = DECISION_STATES.filter(s => s !== 'rejected' || cases.some(c => c.state === s));
  return (
    <Card
      title={`Decisions · ${cases.length}`}
      right={<Segmented<DecisionFilter> label="Status" options={(['all', ...states] as const).map(s => ({ id: s, label: s }))} value={filter} onChange={setFilter} />}
    >
      {!ready ? (
        <div className="text-xs text-muted">subscribing…</div>
      ) : cases.length === 0 ? (
        <Empty title="No decisions yet">
          Every signal with enough edge becomes a decision: sized by Kelly, checked by the risk gates, then approved or refused with reasons.
        </Empty>
      ) : shown.length === 0 ? (
        <Empty title={`No decision ended as ${filter}`} />
      ) : (
        <ul className="max-h-[520px] divide-y divide-line overflow-y-auto">
          {shown.map(c => (
            <DecisionRow key={c.attempts[0].ref} c={c} label={ctx.label(c.last.conditionId)} />
          ))}
        </ul>
      )}
    </Card>
  );
}

const attemptName = (d: Decision) => (d.attempt === 0 ? 'first look' : `w${d.attempt}`);

function DecisionRow({ c, label }: { c: DecisionCase; label: string }) {
  const [open, setOpen] = useState(false);
  const now = useNow(30_000);
  const panel = useId();
  const d = c.last;
  return (
    <li className="py-2 text-xs">
      <button type="button" className="w-full rounded text-left focus-visible:!-outline-offset-2" onClick={() => setOpen(!open)} aria-expanded={open} aria-controls={open ? panel : undefined}>
        <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <DecisionBadge state={c.state} />
          <span className="font-mono uppercase text-ink">{d.action}</span>
          {d.strategy && d.strategy !== 'n/a' && <Pill>{d.strategy}</Pill>}
          {d.action !== 'HOLD' && (
            <>
              <span className="num text-ink-2">edge {points(d.edge)}</span>
              <span className="num text-ink-2">{usd(d.sizeUsd, 0)}</span>
              <span className="num text-muted" title="independent confirmations">
                ×{int(d.confirmations)} conf
              </span>
            </>
          )}
          <span className="num ml-auto text-muted">{relTime(tsMs(d.createdAt), now)}</span>
        </span>
        <span className="mt-0.5 block truncate text-muted" title={label}>
          {truncate(label, 110)}
        </span>
        {(d.codes.length > 0 || c.attempts.length > 1) && (
          <span className="mt-0.5 flex flex-wrap gap-x-3 font-mono text-[11px] text-ink-2">
            {c.attempts.length > 1 && <span>{c.attempts.map(a => `${a.attempt === 0 ? '' : `w${a.attempt} `}${decisionState(a)}`).join(' → ')}</span>}
            {d.codes.length > 0 && <span className="break-all">{d.codes.join(', ')}</span>}
          </span>
        )}
      </button>
      {open && (
        <div id={panel} className="mt-2 space-y-2.5 rounded-md bg-bg p-2.5">
          <Facts
            items={[
              ['fair', cents(d.fairProb)],
              ['market', cents(d.marketPrice)],
              ['kelly', fixed(d.kellyFraction, 3)],
              ['confidence', fixed(d.confidence, 2)],
            ]}
          />
          <ol className="space-y-2.5">
            {c.attempts.map(a => (
              <Attempt key={a.ref} d={a} alone={c.attempts.length === 1} />
            ))}
          </ol>
          <div className="num break-all text-[10.5px] text-muted">
            {c.attempts[0].ref}
            {d.signalRef && ` · signal ${d.signalRef}`}
          </div>
        </div>
      )}
    </li>
  );
}

/** One look at the trade: what was known then, and why it went the way it did. */
function Attempt({ d, alone }: { d: Decision; alone: boolean }) {
  return (
    <li className={alone ? 'space-y-1.5' : 'space-y-1.5 border-l-2 border-line-strong pl-2.5'}>
      {!alone && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-[11px] text-ink">{attemptName(d)}</span>
          <DecisionBadge state={decisionState(d)} />
          <span className="num text-[11px] text-muted">{dateTime(tsMs(d.createdAt))}</span>
        </div>
      )}
      {d.status === '' ? (
        <p className="text-muted">Made before the book, the ages and the codes were recorded.</p>
      ) : (
        <Facts
          items={[
            ['bid', d.bestBid > 0 ? cents(d.bestBid) : 'none'],
            ['ask', d.bestAsk > 0 ? cents(d.bestAsk) : 'none'],
            ['book age', d.bookAgeMs < 0 ? 'no book read' : duration(d.bookAgeMs)],
            ['news age', duration(d.newsAgeMin * 60_000)],
            ['confirmed by', d.confirmedBy.length ? d.confirmedBy.join(', ') : 'nothing'],
          ]}
        />
      )}
      {d.reasons.length > 0 ? (
        <ul className="list-disc space-y-0.5 pl-4 text-ink-2">
          {reasonLines(d).map((r, i) => (
            <li key={i} className="break-words">
              {r.code && <code className="mr-1.5 font-mono text-[11px] text-ink">{r.code}</code>}
              {r.text}
            </li>
          ))}
        </ul>
      ) : (
        <div className="text-muted">No reasons recorded.</div>
      )}
    </li>
  );
}

function Facts({ items }: { items: [string, string][] }) {
  return (
    <dl className="num flex flex-wrap gap-x-4 gap-y-0.5 text-[11px]">
      {items.map(([name, value]) => (
        <div key={name} className="flex gap-1.5">
          <dt className="text-muted">{name}</dt>
          <dd className="text-ink-2">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

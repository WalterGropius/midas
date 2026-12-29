'use client';

import { useMemo } from 'react';
import { useTable } from 'spacetimedb/react';
import { tables } from '@midas/stdb-bindings';
import { Card, Empty, Pill, TableWrap } from '@/components/ui';
import { upcomingCatalysts, type UpcomingCatalyst } from '@/lib/catalysts';
import { dateTime, relTime } from '@/lib/format';
import { useCutoff, useNow } from '@/lib/stdb';
import type { SessionCtx } from './context';

const MAX_ROWS = 20;
const MAX_NAMED = 3;

/** What is scheduled to decide or move this session's markets. */
export function CatalystsCard({ ctx }: { ctx: SessionCtx }) {
  const now = useNow(30_000);
  const since = useCutoff(0, 3_600_000);
  const q = useMemo(() => tables.catalyst.where(r => r.startsAt.gte(since)), [since]);
  const [rows, ready] = useTable(q);
  const { markets } = ctx;
  const upcoming = useMemo(() => upcomingCatalysts(rows, [...markets.values()], now), [rows, markets, now]);
  return (
    <Card title={`Scheduled events · ${upcoming.length}`}>
      <p className="mb-2.5 text-xs text-muted">Events that can decide one of this session’s markets. A reaction trade is refused when it could still be open at the start.</p>
      {!ready ? (
        <div className="text-xs text-muted">subscribing…</div>
      ) : upcoming.length === 0 ? (
        <Empty title="Nothing scheduled">No known event ahead touches these markets. The engine reads the calendars a few times a day.</Empty>
      ) : (
        <TableWrap>
          <table className="tbl min-w-[480px]">
            <caption className="sr-only">Scheduled events that can move this session’s markets, soonest first</caption>
            <thead>
              <tr>
                <th scope="col">Event</th>
                <th scope="col">Starts</th>
                <th scope="col">Markets</th>
              </tr>
            </thead>
            <tbody>
              {upcoming.slice(0, MAX_ROWS).map(u => (
                <EventRow key={u.catalyst.key} u={u} now={now} label={ctx.label} />
              ))}
            </tbody>
          </table>
        </TableWrap>
      )}
      {upcoming.length > MAX_ROWS && (
        <p className="mt-2 text-xs text-muted">
          Showing the next {MAX_ROWS} of {upcoming.length} events.
        </p>
      )}
    </Card>
  );
}

function EventRow({ u, now, label }: { u: UpcomingCatalyst; now: number; label: (conditionId: string) => string }) {
  const { catalyst: c, conditionIds: ids } = u;
  return (
    <tr>
      <td className="text-ink">
        {c.title}
        <span className="mt-0.5 flex items-center gap-1.5 text-[11px] text-muted">
          <Pill>{c.kind}</Pill>
          {/^https:\/\//.test(c.sourceUrl) ? (
            <a className="hover:text-accent hover:underline" href={c.sourceUrl} target="_blank" rel="noreferrer">
              {c.source}
            </a>
          ) : (
            c.source
          )}
        </span>
      </td>
      <td className="num whitespace-nowrap text-ink-2">
        {dateTime(u.startMs)}
        <span className="block text-[11px] text-muted">{relTime(u.startMs, now)}</span>
      </td>
      <td className="text-ink-2">
        <Names ids={ids.slice(0, MAX_NAMED)} label={label} />
        {ids.length > MAX_NAMED && (
          <details>
            <summary className="cursor-pointer text-muted">and {ids.length - MAX_NAMED} more</summary>
            <Names ids={ids.slice(MAX_NAMED)} label={label} />
          </details>
        )}
      </td>
    </tr>
  );
}

function Names({ ids, label }: { ids: string[]; label: (conditionId: string) => string }) {
  return (
    <ul className="space-y-0.5">
      {ids.map(id => (
        <li key={id}>{label(id)}</li>
      ))}
    </ul>
  );
}

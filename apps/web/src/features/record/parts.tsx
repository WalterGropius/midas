'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { useSpacetimeDB } from 'spacetimedb/react';
import { Card, Empty, Pill, TableWrap, cx } from '@/components/ui';
import { useMyRole } from '@/lib/stdb';
import type { NumberKind } from './data';

/** Says whether a number happened or was modelled. Every card on the page carries one. */
export function KindTag({ kind }: { kind: NumberKind }) {
  return kind === 'result' ? (
    <Pill className="border-line-strong text-ink" title="Booked in the ledger, or measured against what really happened">
      <span aria-hidden>■</span> result
    </Pill>
  ) : (
    <Pill className="border-dashed border-warn text-ink" title="A model, simulation or hypothetical fill. Nobody earned it.">
      <span aria-hidden className="text-warn">◇</span> estimate
    </Pill>
  );
}

/** A card that names the kind of its numbers and where they come from. Estimates get a dashed frame. */
export function RecordCard({ title, kind, basis, right, children }: { title: string; kind: NumberKind; basis: string; right?: ReactNode; children: ReactNode }) {
  return (
    <Card
      title={title}
      className={kind === 'estimate' ? 'border-dashed border-line-strong' : undefined}
      right={
        <>
          {right}
          <KindTag kind={kind} />
        </>
      }
    >
      <p className="mb-2.5 text-xs text-muted">{basis}</p>
      {children}
    </Card>
  );
}

export interface Col<T> {
  head: string;
  /** numbers are right-aligned in tabular figures */
  num?: boolean;
  title?: string;
  cell: (row: T) => ReactNode;
}

/** One table for the whole page: real headers, the first column heads its row. */
export function DataTable<T>({ caption, cols, rows, rowKey, minWidth = 640 }: { caption: string; cols: Col<T>[]; rows: readonly T[]; rowKey: (r: T) => string; minWidth?: number }) {
  return (
    <TableWrap>
      <table className="tbl" style={{ minWidth }}>
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            {cols.map(c => (
              <th key={c.head} scope="col" className={c.num ? 'r' : undefined} title={c.title}>
                {c.head}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, at) => (
            <tr key={rowKey(r)}>
              {cols.map((c, i) =>
                i === 0 ? (
                  <th key={c.head} scope="row" className={cx('!whitespace-normal !align-top !text-[13px] !normal-case !tracking-normal !text-ink', at === rows.length - 1 && '!border-b-0')}>
                    {c.cell(r)}
                  </th>
                ) : (
                  <td key={c.head} className={cx(c.num ? 'num r whitespace-nowrap' : 'text-ink-2')}>
                    {c.cell(r)}
                  </td>
                )
              )}
            </tr>
          ))}
        </tbody>
      </table>
    </TableWrap>
  );
}

/** A code from the ledger, spelled as the engine writes it. */
export function Code({ children }: { children: string }) {
  return <code className="whitespace-nowrap font-mono text-[12px] text-ink">{children}</code>;
}

export function Heading({ children }: { children: ReactNode }) {
  return <h3 className="mb-1 text-[13px] font-medium text-ink">{children}</h3>;
}

const VERDICT_ICON: Record<string, { icon: string; cls: string }> = {
  passed: { icon: '✓', cls: 'text-good' },
  failed: { icon: '✕', cls: 'text-crit' },
  collecting: { icon: '◷', cls: 'text-muted' },
};

/** A test's answer in its own words. The rule behind it was fixed before the first row, so it is quoted, not interpreted. */
export function Verdict({ children }: { children: string }) {
  const v = VERDICT_ICON[children.split(/\W/, 1)[0]] ?? { icon: '○', cls: 'text-muted' };
  return (
    <p className="rounded-md border border-line bg-surface-2 px-2.5 py-1.5 text-xs text-ink">
      <span aria-hidden className={v.cls}>
        {v.icon}
      </span>{' '}
      <span className="text-muted">Verdict:</span> {children}
    </p>
  );
}

export function Subscribing() {
  return <div className="text-xs text-muted">subscribing…</div>;
}

/** Shows only the first rows and says how many were left out. */
export function Truncated({ shown, total, what }: { shown: number; total: number; what: string }) {
  if (total <= shown) return null;
  return (
    <p className="mt-2 text-xs text-muted">
      Showing {shown} of {total} {what}.
    </p>
  );
}

/** Says that the database is out of reach instead of "subscribing…" for ever. */
export function Connected({ children }: { children: ReactNode }) {
  const { isActive, connectionError } = useSpacetimeDB();
  if (!isActive) {
    return (
      <Empty title={connectionError ? 'Not connected to SpacetimeDB' : 'Connecting to SpacetimeDB…'}>
        {connectionError ? 'The database did not answer. The page fills in once it does.' : 'The page fills in once the connection is up.'}{' '}
        <Link className="text-accent hover:underline" href="/settings">
          Connection settings
        </Link>
      </Empty>
    );
  }
  return <>{children}</>;
}

/**
 * Numbers that come from owner tables. Without a role those tables arrive
 * empty, and an empty record would read as "never traded".
 */
export function OwnerOnly({ what, children }: { what: string; children: ReactNode }) {
  const { role, ready } = useMyRole();
  if (!ready) return <Subscribing />;
  if (!role) {
    return (
      <Empty title="You have no role yet">
        {what} belong to session owners, so the database hides them from this browser. That does not mean there are none. An admin can grant you a
        role;{' '}
        <Link className="text-accent hover:underline" href="/settings">
          Settings
        </Link>{' '}
        shows the identity to send them.
      </Empty>
    );
  }
  return <>{children}</>;
}

/** A member sees their own sessions only; the totals must not pass for the deployment's. */
export function MemberNote({ children }: { children: ReactNode }) {
  const { role } = useMyRole();
  if (role !== 'member') return null;
  return <p className="mb-2.5 rounded-md border border-line bg-surface-2 px-2.5 py-1.5 text-xs text-ink-2">{children}</p>;
}

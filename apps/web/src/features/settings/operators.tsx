'use client';

import { useState } from 'react';
import { Identity } from 'spacetimedb';
import { useReducer, useSpacetimeDB, useTable } from 'spacetimedb/react';
import { reducers, tables } from '@midas/stdb-bindings';
import { Button, Card, ErrorText, Field, Pill, TableWrap, inputCls } from '@/components/ui';
import { connectionTarget } from '@/lib/config';
import { dateTime, relTime, shortHex, tsMs } from '@/lib/format';
import { sameIdentity, useAction, useMyRole, useNow } from '@/lib/stdb';

const ROLES = {
  member: 'runs their own sessions and sees only those',
  engine: 'the engine process: sees every session, writes orders and accounting',
  admin: 'sees every session, grants roles, approves live trading, lifts a halt',
} as const;
type Role = keyof typeof ROLES;

/** Operators: the publisher is the first admin; every other role is granted here or from the CLI, never claimed. */
export function OperatorsCard() {
  const { role, ready } = useMyRole();
  return (
    <Card title="Operators">
      <div className="space-y-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-ink-2">Your role:</span>
          {!ready ? <span className="text-muted">subscribing…</span> : role ? <Pill className="text-ink">{role}</Pill> : <span className="text-warn">none</span>}
          {role && role in ROLES && <span className="text-muted">{ROLES[role as Role]}</span>}
        </div>
        {role === 'admin' ? <ManageOperators /> : ready && <HowToGetARole hasRole={!!role} />}
      </div>
    </Card>
  );
}

function HowToGetARole({ hasRole }: { hasRole: boolean }) {
  const { identity } = useSpacetimeDB();
  const [copied, setCopied] = useState(false);
  if (!identity) return null;
  const { uri, db } = connectionTarget();
  const command = `spacetime call --server ${uri.replace(/^ws/, 'http')} ${db} grant_operator '"0x${identity.toHexString()}"' '"admin"'`;
  return (
    <>
      <p className="text-muted">
        {hasRole ? 'Only an admin can change roles.' : 'Without a role this browser sees no sessions and cannot start one.'} Send your identity (under
        Connection) to an admin. If this is your own deployment, run this with the login that published the module:
      </p>
      <div className="flex items-start gap-2 rounded-md border border-line px-3 py-2">
        <code className="num min-w-0 flex-1 break-all text-ink">{command}</code>
        <button
          type="button"
          className="shrink-0 text-accent hover:underline"
          onClick={() => {
            void navigator.clipboard?.writeText(command).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            });
          }}
        >
          {copied ? 'copied' : 'copy'}
        </button>
      </div>
    </>
  );
}

function ManageOperators() {
  const { identity: me } = useSpacetimeDB();
  const [ops, ready] = useTable(tables.operatorList);
  const grant = useReducer(reducers.grantOperator);
  const revoke = useReducer(reducers.revokeOperator);
  const { run, pending, error, clear } = useAction();
  const now = useNow(30_000);
  const [hex, setHex] = useState('');
  const [role, setRole] = useState<Role>('member');
  const id = hex.trim().replace(/^0x/i, '').toLowerCase();
  const valid = /^[0-9a-f]{64}$/.test(id);

  return (
    <>
      <form
        className="grid items-end gap-2 sm:grid-cols-[1fr_auto_auto]"
        onSubmit={e => {
          e.preventDefault();
          void run(() => grant({ identity: Identity.fromString(id), role })).then(ok => ok && setHex(''));
        }}
      >
        <Field label="Identity" hint={hex && !valid ? '64 hex digits, as shown under Connection' : undefined}>
          <input className={inputCls} value={hex} onChange={e => setHex(e.target.value)} placeholder="0x…" spellCheck={false} />
        </Field>
        <Field label="Role">
          <select className={inputCls} value={role} onChange={e => setRole(e.target.value as Role)}>
            {Object.keys(ROLES).map(r => (
              <option key={r}>{r}</option>
            ))}
          </select>
        </Field>
        <Button type="submit" variant="primary" disabled={!valid || pending}>
          Grant
        </Button>
      </form>
      <p className="text-muted">
        {role}: {ROLES[role]}.
      </p>
      <ErrorText error={error} onClose={clear} />

      {!ready ? (
        <div className="text-muted">subscribing…</div>
      ) : (
        <TableWrap>
          <table className="tbl">
            <thead>
              <tr>
                <th>Identity</th>
                <th>Role</th>
                <th className="r">Since</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {ops.map(o => (
                <tr key={o.identity.toHexString()}>
                  <td className="num text-ink" title={o.identity.toHexString()}>
                    {shortHex(o.identity.toHexString(), 16)}
                    {sameIdentity(o.identity, me) && <span className="ml-1.5 font-sans text-accent">(you)</span>}
                  </td>
                  <td className="font-mono text-[11px] uppercase">{o.role}</td>
                  <td className="num r text-muted" title={dateTime(tsMs(o.createdAt))}>
                    {relTime(tsMs(o.createdAt), now)}
                  </td>
                  <td className="r">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={pending}
                      onClick={() => {
                        if (window.confirm(`Revoke ${o.role} from ${shortHex(o.identity.toHexString(), 16)}?`)) void run(() => revoke({ identity: o.identity }));
                      }}
                    >
                      Revoke
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableWrap>
      )}
    </>
  );
}

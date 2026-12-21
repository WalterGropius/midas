// CLI: show what a stranger can do to, and read from, a running database.
//   cd apps/engine && node --import tsx src/access-check.ts
// Connects to MIDAS_STDB_URI / MIDAS_STDB_DB as an identity created for this
// run, calls every reducer and subscribes to every table. Exits 1 if a reducer
// lets it in or a row that belongs to somebody arrives. Row counts are compared
// with what this machine's own engine identity sees, so "0 rows" is only
// reported as hidden when there was something to hide.
//
// The calls carry empty arguments, so one that is wrongly let through does as
// little as possible. Still, try a new module on a scratch database first.
import { DbConnection, reducers, tables } from '@midas/stdb-bindings';
import { Timestamp, type Identity } from 'spacetimedb';
import { config } from './config';
import { connectStdb } from './stdb';

const REFUSED = /^(admin only|engine only|this identity has no role)/;

interface AlgebraicType {
  tag: string;
  value?: { elements?: { name: string; algebraicType: AlgebraicType }[]; variants?: { name: string }[] };
}

/** The emptiest value a reducer argument of this type can have. */
function emptyValue(type: AlgebraicType, me: Identity): unknown {
  if (type.tag === 'String') return '';
  if (type.tag === 'Bool') return false;
  if (type.tag === 'Array') return [];
  if (/^[UI](64|128|256)$/.test(type.tag)) return 0n;
  if (/^[UIF]\d+$/.test(type.tag)) return 0;
  if (type.tag === 'Sum') return undefined; // the only sums in reducer arguments are options
  const fields = type.value?.elements ?? [];
  if (fields[0]?.name === '__identity__') return me;
  if (fields[0]?.name === '__timestamp_micros_since_unix_epoch__') return new Timestamp(0n);
  return Object.fromEntries(fields.map(f => [f.name, emptyValue(f.algebraicType, me)]));
}

function connectStranger(): Promise<{ conn: DbConnection; identity: Identity }> {
  return new Promise((resolve, reject) => {
    DbConnection.builder()
      .withUri(config.stdb.uri)
      .withDatabaseName(config.stdb.database)
      .onConnect((conn, identity) => {
        conn
          .subscriptionBuilder()
          .onApplied(() => resolve({ conn, identity }))
          .onError(ctx => reject(new Error(`subscription refused: ${String((ctx as { event?: unknown }).event)}`)))
          .subscribeToAllTables();
      })
      .onConnectError((_ctx, err) => reject(err))
      .build();
  });
}

const count = (conn: DbConnection, table: string) =>
  [...(conn.db as unknown as Record<string, { iter(): Iterable<unknown> }>)[table].iter()].length;

/** Tables whose rows belong to somebody: they name a session, an owner or an operator. */
function ownedTables(): string[] {
  const all = tables as unknown as Record<string, { cols: Record<string, unknown> }>;
  return Object.keys(all).filter(t => t === 'operator' || t === 'operatorList' || ['sessionId', 'owner', 'viewer'].some(c => c in all[t].cols));
}

async function main() {
  const trusted = await connectStdb();
  const role = trusted.conn.db.operator.identity.find(trusted.identity)?.role;
  const { conn, identity } = await connectStranger();
  const problems: string[] = [];

  console.log(`stranger ${identity.toHexString().slice(0, 16)}… on ${config.stdb.database}\n\nreducers`);
  const said = new Map<string, string[]>();
  for (const [name, def] of Object.entries(reducers as unknown as Record<string, { paramsType: AlgebraicType['value'] }>)) {
    const args = emptyValue({ tag: 'Product', value: def.paramsType }, identity) as Record<string, unknown>;
    if (name === 'grantOperator') args.role = 'admin';
    let answer = 'ACCEPTED';
    try {
      await (conn.reducers as unknown as Record<string, (a: unknown) => Promise<void>>)[name](args);
    } catch (err) {
      answer = (err as Error).message;
    }
    if (!REFUSED.test(answer)) problems.push(`${name}: ${answer}`);
    said.set(answer, [...(said.get(answer) ?? []), name]);
  }
  for (const [answer, names] of said) console.log(`  ${answer} (${names.length})\n    ${names.join(', ')}`);

  const owned = ownedTables();
  console.log(`\nrows of somebody's tables        ${role ? `${role} sees` : ''}   stranger sees`);
  for (const t of owned) {
    const theirs = count(conn, t);
    if (theirs > 0) problems.push(`${t}: ${theirs} rows are readable by a stranger`);
    console.log(`  ${t.padEnd(24)} ${role ? String(count(trusted.conn, t)).padStart(12) : ' '.repeat(12)} ${String(theirs).padStart(15)}`);
  }
  if (!role) console.log('  (no comparison: this machine\'s own identity has no role either)');
  const open = Object.keys(tables).filter(t => !owned.includes(t));
  console.log(`\nreadable by anyone, by design\n  ${open.map(t => `${t} ${count(conn, t)}`).join(', ')}`);

  console.log(problems.length ? `\nFAILED\n  ${problems.join('\n  ')}` : '\nOK: every reducer refused, no row of anybody received');
  process.exit(problems.length ? 1 : 0);
}

main().catch(err => {
  console.error(String(err));
  process.exit(1);
});

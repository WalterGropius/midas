// CLI: save the paper record to a JSON file.
//   npm run record:export -- out/record.json
// The track record is the one thing here that cannot be bought back, and a
// schema change that cannot migrate in place has to wipe the database. This
// writes every table the record consists of; record-import.ts puts it back.
//
// Left out on purpose: work queues, heartbeats, the activity log, price bars
// and scanner lists (short-lived or fetched again), and the operator list —
// a file must never be a way to hand out roles.
import fs from 'node:fs';
import path from 'node:path';
import { Identity, Timestamp } from 'spacetimedb';
import { connectStdb, ensureEngineRole, type Conn } from './stdb';

export const RECORD_FORMAT = 'midas-record';
export const RECORD_VERSION = 1;

/** Every table of the record, in the order it is restored, with the column that identifies a row. */
export const RECORD_TABLES = {
  session: 'id',
  seedFile: 'id',
  sessionMarket: 'id',
  market: 'conditionId',
  newsItem: 'id',
  signal: 'id',
  agent: 'id',
  agentForecast: 'id',
  decision: 'id',
  tradeOrder: 'id',
  venueFill: 'key',
  position: 'id',
  equityPoint: 'id',
  evolutionTrial: 'id',
  memNode: 'id',
  memEdge: 'id',
  llmUsage: 'key',
  calibrationSample: 'id',
  calibrator: 'component',
  reflex: 'key',
  equityLink: 'key',
  equitySignal: 'id',
  equityOrder: 'ref',
  shadowQuote: 'ref',
  shadowQuoteDay: 'key',
  backtestRun: 'id',
  pathBand: 'key',
  bandScale: 'key',
  decisionScore: 'decisionRef',
  shadowCandidate: 'key',
  strategyTrial: 'id',
  fittedParam: 'key',
  reconcileDay: 'key',
} as const;

export type RecordTable = keyof typeof RECORD_TABLES;
export type Row = Record<string, unknown>;

export interface RecordFile {
  format: typeof RECORD_FORMAT;
  version: number;
  exportedAt: string;
  haltAll: boolean;
  tables: Record<RecordTable, unknown[]>;
}

// JSON has no 64-bit integers, timestamps, identities or non-finite numbers;
// each becomes a one-key object so the file reads back to exactly the same row.
export function encode(v: unknown): unknown {
  if (typeof v === 'bigint') return { $int: v.toString() };
  if (typeof v === 'number') return Number.isFinite(v) ? v : { $num: String(v) };
  if (v instanceof Timestamp) return { $time: v.microsSinceUnixEpoch.toString() };
  if (v instanceof Identity) return { $identity: v.toHexString() };
  if (Array.isArray(v)) return v.map(encode);
  if (v && typeof v === 'object') {
    // an absent optional column is left out and reads back as undefined
    return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, encode(x)]));
  }
  return v;
}

export function decode(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(decode);
  if (!v || typeof v !== 'object') return v;
  const o = v as Record<string, string>;
  if ('$int' in o) return BigInt(o.$int);
  if ('$num' in o) return Number(o.$num);
  if ('$time' in o) return new Timestamp(BigInt(o.$time));
  if ('$identity' in o) return Identity.fromString(o.$identity);
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, decode(x)]));
}

export function rowsOf(conn: Conn, table: RecordTable): Row[] {
  return [...(conn.db[table] as unknown as { iter(): Iterable<Row> }).iter()];
}

/** npm runs a workspace script in its own folder; paths are meant from where the user typed them. */
export function userPath(p: string): string {
  return path.resolve(process.env.INIT_CWD ?? process.cwd(), p);
}

export function buildRecord(conn: Conn): RecordFile {
  const tables = {} as RecordFile['tables'];
  for (const name of Object.keys(RECORD_TABLES) as RecordTable[]) tables[name] = rowsOf(conn, name).map(encode);
  return {
    format: RECORD_FORMAT,
    version: RECORD_VERSION,
    exportedAt: new Date().toISOString(),
    haltAll: conn.db.globalFlag.key.find('halt_all')?.value === 'true',
    tables,
  };
}

async function main() {
  const arg = process.argv[2];
  if (!arg) {
    console.error('usage: npm run record:export -- <file.json>');
    process.exit(1);
  }
  const file = userPath(arg);
  const stdb = await connectStdb();
  // an identity without a role sees no sessions, and would save a backup without them
  await ensureEngineRole(stdb);
  const record = buildRecord(stdb.conn);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // 'wx': an older export may be the only copy of a record, so never overwrite one
  fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
  for (const [name, rows] of Object.entries(record.tables)) if (rows.length) console.log(`  ${name.padEnd(18)} ${String(rows.length).padStart(7)}`);
  const total = Object.values(record.tables).reduce((n, rows) => n + rows.length, 0);
  console.log(`${total} rows written to ${file}`);
  process.exit(0);
}

if (process.argv[1]?.endsWith('record-export.ts')) {
  main().catch(err => {
    console.error(String(err));
    process.exit(1);
  });
}

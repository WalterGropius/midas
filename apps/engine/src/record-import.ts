// CLI: put an exported record back into a freshly published database.
//   npm run record:import -- out/record.json
// Run it after the publish and before the engine starts: a running engine
// creates its own agents and reflexes under the ids the record needs. Rows go
// back through the restoreRecord reducer, which only adds what is missing, so
// an import that was interrupted can simply be run again. Afterwards every
// row is read back and compared with the file.
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { decode, encode, RECORD_FORMAT, RECORD_TABLES, RECORD_VERSION, rowsOf, userPath, type RecordFile, type RecordTable, type Row } from './record-export';
import { connectStdb, ensureEngineRole, haltAll, type Conn } from './stdb';

type RestoreArgs = Parameters<Conn['reducers']['restoreRecord']>[0];

const TABLES = Object.keys(RECORD_TABLES) as RecordTable[];
/**
 * Columns added since the first record files were written, with the default the
 * schema gives them, so an older file still restores into the current tables.
 */
const ADDED_COLUMNS: Partial<Record<RecordTable, Row>> = {
  newsItem: { eventMs: 0, imageUrl: '' },
  signal: { primarySource: false, sourceCount: 0, evidenceSource: '', costUsd: 0 },
  agentForecast: { model: '' },
  decision: {
    status: '', codes: [], bestBid: 0, bestAsk: 0, bookAgeMs: -1, newsAgeMin: 0, attempt: 0, confirmedBy: [], origin: '',
    targetPrice: 0, stopPrice: 0, timeStopMicros: { $int: '0' },
  },
  tradeOrder: { refPrice: 0, exitReason: '', origin: '' },
  position: { eventId: '', origin: '' },
  calibrationSample: { eventId: '' },
  shadowQuote: { eventId: '' },
  backtestRun: { events: 0 },
};
const BATCH_ROWS = 500;
const BATCH_CHARS = 1_000_000;

export function parseRecord(text: string): RecordFile {
  const file = JSON.parse(text) as RecordFile;
  if (file.format !== RECORD_FORMAT) throw new Error('not a MIDAS record file');
  if (file.version !== RECORD_VERSION) throw new Error(`record version ${file.version} is not supported (expected ${RECORD_VERSION})`);
  const unknown = Object.keys(file.tables).filter(t => !(t in RECORD_TABLES));
  if (unknown.length) throw new Error(`record holds tables this version does not know: ${unknown.join(', ')}`);
  return file;
}

/** Splits rows so that no single reducer call is too large; order is kept. */
export function* batches(rows: unknown[]): Generator<unknown[]> {
  let batch: unknown[] = [];
  let chars = 0;
  for (const row of rows) {
    const size = JSON.stringify(row).length;
    if (batch.length > 0 && (batch.length >= BATCH_ROWS || chars + size > BATCH_CHARS)) {
      yield batch;
      batch = [];
      chars = 0;
    }
    batch.push(row);
    chars += size;
  }
  if (batch.length) yield batch;
}

/** What the reducer changes on purpose while restoring: live approval has to be given again. */
const REAPPROVED = ['liveApproved', 'status', 'statusReason'];

export interface TableCheck {
  table: RecordTable;
  inFile: number;
  before: number;
  after: number;
  missing: number;
  differs: number;
}

export function checkTable(table: RecordTable, fileRows: unknown[], before: number, dbRows: Row[]): TableCheck {
  const pk = RECORD_TABLES[table];
  const keyOf = (r: Row) => String(r[pk]);
  const byKey = new Map(dbRows.map(r => [keyOf(r), r]));
  let missing = 0;
  let differs = 0;
  for (const encoded of fileRows) {
    const want = decode(encoded) as Row;
    const have = byKey.get(keyOf(want));
    if (!have) {
      missing++;
      continue;
    }
    const comparable = (r: Row) => {
      const skip = table === 'session' && want.mode === 'live' ? REAPPROVED : [];
      return encode(Object.fromEntries(Object.entries(r).filter(([k]) => !skip.includes(k))));
    };
    if (!isDeepStrictEqual(comparable(want), comparable(have))) differs++;
  }
  return { table, inFile: fileRows.length, before, after: dbRows.length, missing, differs };
}

export async function importRecord(conn: Conn, file: RecordFile): Promise<TableCheck[]> {
  const empty = Object.fromEntries(TABLES.map(t => [t, []])) as unknown as RestoreArgs;
  // a halt that was on stays on; one that was off is not the file's to lift
  if (file.haltAll && !haltAll(conn)) await conn.reducers.setFlag({ key: 'halt_all', value: 'true' });
  const checks: TableCheck[] = [];
  for (const table of TABLES) {
    const rows = (file.tables[table] ?? []).map(r => ({ ...ADDED_COLUMNS[table], ...(r as Row) }));
    const before = rowsOf(conn, table).length;
    if (RECORD_TABLES[table] === 'id' && table !== 'backtestRun') {
      const id = (r: unknown) => BigInt((r as { id: { $int: string } }).id.$int);
      rows.sort((a, b) => (id(a) < id(b) ? -1 : 1));
    }
    for (const batch of batches(rows)) await conn.reducers.restoreRecord({ ...empty, [table]: batch.map(decode) } as RestoreArgs);
    checks.push(checkTable(table, rows, before, rowsOf(conn, table)));
  }
  return checks;
}

async function main() {
  const arg = process.argv[2];
  if (!arg) {
    console.error('usage: npm run record:import -- <file.json>');
    process.exit(1);
  }
  const file = parseRecord(fs.readFileSync(userPath(arg), 'utf8'));
  const stdb = await connectStdb();
  await ensureEngineRole(stdb);
  const checks = await importRecord(stdb.conn, file);
  console.log(`  ${'table'.padEnd(18)} ${['in file', 'before', 'after', 'missing', 'differs'].map(h => h.padStart(8)).join('')}`);
  for (const c of checks) {
    if (c.inFile || c.after) console.log(`  ${c.table.padEnd(18)} ${[c.inFile, c.before, c.after, c.missing, c.differs].map(n => String(n).padStart(8)).join('')}`);
  }
  const missing = checks.reduce((n, c) => n + c.missing, 0);
  const differs = checks.reduce((n, c) => n + c.differs, 0);
  if (missing || differs) {
    console.error(`NOT a clean restore: ${missing} rows missing, ${differs} rows already present with other values. Was the engine started before the import?`);
    process.exit(1);
  }
  console.log('restored: every row in the file is in the database, unchanged. Live sessions need admin approval again.');
  process.exit(0);
}

if (process.argv[1]?.endsWith('record-import.ts')) {
  main().catch(err => {
    console.error(String(err));
    process.exit(1);
  });
}

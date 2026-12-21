// SpacetimeDB connection for the engine. The engine subscribes to every table,
// so its client cache is a live replica of the whole world state; reads are
// local and instant, writes go through reducers.
import fs from 'node:fs';
import { DbConnection } from '@midas/stdb-bindings';
import type { Identity } from 'spacetimedb';
import { config } from './config';
import { logger } from './log';

const log = logger('stdb');

export type Conn = DbConnection;

function readToken(): string | undefined {
  if (config.stdb.token) return config.stdb.token;
  try {
    return fs.readFileSync(config.stdb.tokenFile, 'utf8').trim() || undefined;
  } catch {
    return undefined;
  }
}

function writeToken(token: string) {
  try {
    fs.writeFileSync(config.stdb.tokenFile, token, { mode: 0o600 });
  } catch (err) {
    log.warn('could not persist token', { err: String(err) });
  }
}

export interface Stdb {
  conn: Conn;
  identity: Identity;
}

/** Connect, persist the identity token, subscribe to everything, and wait for the initial sync. */
export async function connectStdb(): Promise<Stdb> {
  return new Promise<Stdb>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) reject(new Error(`SpacetimeDB connect timeout (${config.stdb.uri}/${config.stdb.database})`));
    }, 30_000);
    DbConnection.builder()
      .withUri(config.stdb.uri)
      .withDatabaseName(config.stdb.database)
      .withToken(readToken())
      .onConnect((conn, identity, token) => {
        writeToken(token);
        log.info('connected', { identity: identity.toHexString().slice(0, 16), db: config.stdb.database });
        conn
          .subscriptionBuilder()
          .onApplied(() => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (!conn.db.operator.identity.find(identity)) {
              log.warn('this identity has no role: sessions, orders and positions are hidden from it, not absent');
            }
            resolve({ conn, identity });
          })
          .onError(ctx => {
            log.error('subscription error', { err: String((ctx as { event?: unknown }).event ?? 'unknown') });
          })
          .subscribeToAllTables();
      })
      .onConnectError((_ctx, err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      })
      .onDisconnect((_ctx, err) => {
        log.error('disconnected from SpacetimeDB — exiting so the supervisor restarts us', { err: String(err ?? '') });
        // All state lives in SpacetimeDB: a clean restart is the recovery strategy.
        setTimeout(() => process.exit(2), 500);
      })
      .build();
  });
}

/**
 * Refuses to go on unless this identity may act as the engine. Roles are granted
 * by an admin, never claimed. Without one the owners' tables read as empty, so
 * carrying on would look like a database that holds no sessions.
 */
export async function ensureEngineRole({ conn, identity }: Stdb): Promise<void> {
  const role = conn.db.operator.identity.find(identity)?.role;
  if (role === 'engine' || role === 'admin') {
    log.info('operator role', { role });
    return;
  }
  const id = `0x${identity.toHexString()}`;
  const server = config.stdb.uri.replace(/^ws/, 'http');
  throw new Error(
    `this identity (${id}) ${role ? `is only a ${role}` : 'has no role'} in ${config.stdb.database}. ` +
      `An admin has to grant it 'engine', then start this again: in the UI (Settings → Operators), or with the login that published the module:\n` +
      `  spacetime call --server ${server} ${config.stdb.database} grant_operator '"${id}"' '"engine"'`
  );
}

export function haltAll(conn: Conn): boolean {
  return conn.db.globalFlag.key.find('halt_all')?.value === 'true';
}

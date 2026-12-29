// Live reflex trades wait for their own paper record (packages/core/src/reflexrecord.ts).
// Its own switch, not part of readiness: no setting turns it off.
import { reflexRecord, type ReflexRecord } from '@midas/core';
import type { Conn } from '../stdb';

const TTL_MS = 5 * 60_000;
const cache = new WeakMap<Conn, { at: number; r: ReflexRecord }>();

/** Why a live BUY decided by a reflex is refused, or undefined once the record allows it. */
export function reflexBlock(conn: Conn): string | undefined {
  let c = cache.get(conn);
  if (!c || Date.now() - c.at >= TTL_MS) cache.set(conn, (c = { at: Date.now(), r: reflexRecord(conn.db.position.iter()) }));
  return c.r.proven ? undefined : `reflex trades are paper-only until their own record is positive: ${c.r.reasons.join('; ')}`;
}

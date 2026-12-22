// One worker at a time per session, across processes. The in-process mutex in
// account.ts cannot see other containers, and two workers that size against the
// same cash both think it is theirs. A session_lease row in SpacetimeDB decides
// who may size; its time comes from the reducer's own clock, never from ours.
//
// The lease expires, so a worker that dies does not block the session. The
// price is that a worker can outlive its own lease (a long pause, a lost
// connection). It therefore keeps a pessimistic local estimate of how long the
// lease is certainly still its own, and `leaseProblem()` stops new risk once
// that has run out.
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { config } from '../config';
import { logger } from '../log';
import type { Conn } from '../stdb';
import { sleep } from '../util/async';

const log = logger('lease');

export interface LeaseStore {
  /** Take or renew the lease. May reject, or resolve without effect, when somebody else holds it. */
  acquire(sessionId: bigint, holder: string, ttlMs: number): Promise<unknown>;
  /** Must send its call before it first yields. */
  release(sessionId: bigint, holder: string): Promise<unknown>;
  /** Who the subscribed row names, if there is one. */
  holder(sessionId: bigint): string | undefined;
}

export interface LeaseOptions {
  ttlMs: number;
  /** give up after this long; the ledger task then retries */
  waitMs: number;
  /** how often to look at the row while waiting */
  pollMs: number;
  /** new risk needs at least this much certain lease time left */
  marginMs: number;
}

const DEFAULTS: LeaseOptions = { ttlMs: 15_000, waitMs: 30_000, pollMs: 50, marginMs: 2_000 };

/** Elapsed time by whichever clock moved further: the monotonic one can stand still while a container is frozen. */
function stopwatch(): () => number {
  const mono = performance.now();
  const wall = Date.now();
  return () => Math.max(performance.now() - mono, Date.now() - wall);
}

interface Held {
  sessionId: bigint;
  lost: boolean;
  /** time since the last confirmed acquire was SENT, so never later than the server's own start */
  since: () => number;
}

const current = new AsyncLocalStorage<{ held: Held; opts: LeaseOptions }>();

/** Settles with `p`, or rejects after `ms`: a reducer call has no timeout of its own. */
async function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('timed out')), Math.max(1, ms))))]);
  } finally {
    clearTimeout(timer);
  }
}

export class SessionLeases {
  private opts: LeaseOptions;

  constructor(
    private store: LeaseStore,
    readonly holder: string,
    opts: Partial<LeaseOptions> = {}
  ) {
    this.opts = { ...DEFAULTS, ...opts };
  }

  /** Run `fn` while holding the session's lease. Callers in this process must already be serialized. */
  async run<T>(sessionId: bigint, fn: () => Promise<T>): Promise<T> {
    const held = await this.acquire(sessionId);
    const renew = setInterval(() => void this.renew(held), this.opts.ttlMs / 3);
    try {
      return await current.run({ held, opts: this.opts }, fn);
    } finally {
      clearInterval(renew);
      // reducer calls of one connection run in order, so this also undoes a renewal still in flight
      this.release(sessionId);
    }
  }

  /**
   * Not awaited: the result of the section is final, and a lease that stays
   * behind expires by itself. But SENT before returning, or this process's
   * next acquire could overtake it and lose the lease it just got.
   */
  private release(sessionId: bigint) {
    this.store.release(sessionId, this.holder).catch(err => log.warn('release failed; the lease will expire', { session: sessionId.toString(), err: String(err) }));
  }

  private async acquire(sessionId: bigint): Promise<Held> {
    const waited = stopwatch();
    let attempt: (() => number) | undefined;
    let lastErr = '';
    for (;;) {
      const holder = this.store.holder(sessionId);
      // A named holder may be dead. Only the reducer can tell whether its lease
      // has expired, so ask now and then instead of comparing clocks here.
      if (!holder || holder === this.holder || !attempt || attempt() >= Math.min(1000, this.opts.ttlMs / 4)) {
        const since = (attempt = stopwatch());
        try {
          await within(this.store.acquire(sessionId, this.holder, this.opts.ttlMs), this.opts.waitMs - waited());
          if (this.store.holder(sessionId) === this.holder && since() < this.opts.ttlMs) return { sessionId, lost: false, since };
        } catch (err) {
          lastErr = String((err as Error)?.message ?? err);
        }
      }
      if (waited() >= this.opts.waitMs) {
        // the last attempt may still go through after we stopped listening
        this.release(sessionId);
        throw new Error(`session #${sessionId} is locked by ${this.store.holder(sessionId) ?? 'nobody'}; gave up after ${this.opts.waitMs} ms${lastErr ? ` (${lastErr})` : ''}`);
      }
      await sleep(this.opts.pollMs * (0.5 + Math.random()));
    }
  }

  private async renew(held: Held) {
    if (held.lost) return;
    const since = stopwatch();
    let ok = false;
    try {
      await this.store.acquire(held.sessionId, this.holder, this.opts.ttlMs);
      ok = true;
    } catch (err) {
      // perhaps passing: the lease stays good until its time is up
      log.warn('renewal failed', { session: held.sessionId.toString(), err: String(err) });
    }
    // Confirmed too late is lost, even if the row names us again: somebody else
    // may have held the lease, and traded, in between.
    if (held.since() >= this.opts.ttlMs || this.store.holder(held.sessionId) !== this.holder) {
      if (!held.lost) log.error('session lease lost while working', { session: held.sessionId.toString() });
      held.lost = true;
    } else if (ok) held.since = since;
  }
}

/**
 * Why the running critical section may no longer add risk, or undefined when
 * it may (also outside any section: exits do not take the lease). Checked
 * right before an order is placed.
 */
export function leaseProblem(): string | undefined {
  const c = current.getStore();
  if (!c) return undefined;
  if (c.held.lost || c.held.since() + c.opts.marginMs >= c.opts.ttlMs) return `the lock on session #${c.held.sessionId} was lost; another worker may be trading it`;
  return undefined;
}

let bound: SessionLeases | undefined;

/** Called once at boot. Without it (tests, one-off scripts) only the in-process mutex applies. */
export function bindSessionLeases(conn: Conn): SessionLeases {
  // worker ids can repeat (a fixed MIDAS_WORKER_ID on two containers), the suffix cannot
  bound = new SessionLeases(storeOver(conn), `${config.workerId}:${randomUUID().slice(0, 8)}`);
  return bound;
}

export function storeOver(conn: Conn): LeaseStore {
  return {
    acquire: async (sessionId, holder, ttlMs) => conn.reducers.acquireSessionLease({ sessionId, holder, ttlMs }),
    release: async (sessionId, holder) => conn.reducers.releaseSessionLease({ sessionId, holder }),
    holder: sessionId => conn.db.sessionLease.sessionId.find(sessionId)?.holder || undefined,
  };
}

export function withSessionLease<T>(key: string, fn: () => Promise<T>): Promise<T> {
  return bound ? bound.run(BigInt(key), fn) : fn();
}

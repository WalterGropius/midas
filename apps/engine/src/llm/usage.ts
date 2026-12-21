// LLM usage meter: per (route, model) tokens, cache hits and cost, flushed to
// SpacetimeDB so the UI can show spend and cache hit rate. "A cache you can't
// measure is a discount you don't get."
//
// Budgets are read back from that same ledger. A total kept in memory forgets
// the day's spend on a restart and sees only its own worker, so the daily
// budget could be spent once per process. Here the total is every worker's
// `llm_usage` rows for the UTC day plus what this process has not written yet.
import type { LlmUsage } from '@midas/stdb-bindings/types';
import type { Conn } from '../stdb';
import { config } from '../config';
import { logger } from '../log';
import { msFromTs, utcDay } from '../util/time';

const log = logger('usage');

export interface UsageDelta {
  route: string;
  model: string;
  tier: string;
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  thoughtTokens: number;
}

interface Bucket {
  route: string;
  model: string;
  calls: number;
  tokensIn: number;
  tokensOut: number;
  cachedTokens: number;
  thoughtTokens: number;
  costUsd: number;
}

export function costOf(tier: string, u: Omit<UsageDelta, 'route' | 'model' | 'tier'>): number {
  const [pin, pcached, pout] = config.gemini.price[tier] ?? config.gemini.price.flash;
  const uncached = Math.max(0, u.tokensIn - u.cachedTokens);
  return (uncached * pin + u.cachedTokens * pcached + (u.tokensOut + u.thoughtTokens) * pout) / 1_000_000;
}

// llm_usage has no session column, so a call made for a session says so in its
// route: `swarm#s12`. The session budget can then be rebuilt from the ledger.
const SESSION_TAG = /#s(\d+)$/;

export function routeFor(route: string, sessionId?: bigint): string {
  return sessionId === undefined ? route : `${route}#s${sessionId}`;
}

function sessionOf(route: string): string | undefined {
  return SESSION_TAG.exec(route)?.[1];
}

/** How long a finished call may wait so that a burst shares one reducer call. */
const COALESCE_MS = 250;

export class UsageMeter {
  /** recorded here, not yet handed to the ledger */
  private buckets = new Map<string, Bucket>();
  /** handed to the reducer, not yet confirmed: still counted, so a flush never dips the total */
  private sending = new Set<Bucket[]>();
  /** last cost seen per ledger row, so an update adds only its difference */
  private rows = new Map<string, { day: string; cost: number }>();
  /** `<day>` and `<day>|<session>` → USD in the ledger */
  private ledger = new Map<string, number>();
  private latestDay = '';
  private conn: Conn | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly nowMs: () => number = Date.now) {}

  /**
   * Follow the usage table, starting from the rows already in the cache. Call
   * once the subscription is loaded and before any work starts: until then the
   * meter only knows its own calls.
   */
  attach(conn: Conn) {
    if (this.conn) return;
    this.conn = conn;
    const t = conn.db.llmUsage;
    t.onInsert((_ctx, row) => this.see(row));
    t.onUpdate((_ctx, _old, row) => this.see(row));
    t.onDelete((_ctx, row) => this.forget(row));
    for (const row of t.iter()) this.see(row);
    if (this.buckets.size > 0) this.flushSoon();
  }

  private add(day: string, route: string, usd: number) {
    this.ledger.set(day, (this.ledger.get(day) ?? 0) + usd);
    const s = sessionOf(route);
    if (s) this.ledger.set(`${day}|${s}`, (this.ledger.get(`${day}|${s}`) ?? 0) + usd);
  }

  private see(row: LlmUsage) {
    // the row's own hour decides its day, not when this process heard about it
    const day = utcDay(msFromTs(row.hour));
    this.add(day, row.route, row.costUsd - (this.rows.get(row.key)?.cost ?? 0));
    this.rows.set(row.key, { day, cost: row.costUsd });
    if (day > this.latestDay) this.latestDay = day;
  }

  private forget(row: LlmUsage) {
    const r = this.rows.get(row.key);
    if (!r) return;
    this.add(r.day, row.route, -r.cost);
    this.rows.delete(row.key);
  }

  /** The later of this clock and the ledger's: a slow local clock must not keep reading yesterday. */
  private today(): string {
    const local = utcDay(this.nowMs());
    return local > this.latestDay ? local : this.latestDay;
  }

  /** Spend of this process the ledger does not show yet. */
  private unwritten(session?: string): number {
    let usd = 0;
    for (const list of [this.buckets.values(), ...this.sending]) {
      for (const b of list) if (session === undefined || sessionOf(b.route) === session) usd += b.costUsd;
    }
    return usd;
  }

  private merge(d: Bucket) {
    const key = `${d.route}|${d.model}`;
    const b = this.buckets.get(key);
    if (!b) {
      this.buckets.set(key, { ...d });
      return;
    }
    b.calls += d.calls;
    b.tokensIn += d.tokensIn;
    b.tokensOut += d.tokensOut;
    b.cachedTokens += d.cachedTokens;
    b.thoughtTokens += d.thoughtTokens;
    b.costUsd += d.costUsd;
  }

  record(u: UsageDelta, sessionId?: bigint): number {
    const { tier, ...rest } = u;
    const hit = u.tokensIn > 0 ? Math.round((100 * u.cachedTokens) / u.tokensIn) : 0;
    log.debug('[cache]', { route: u.route, model: u.model, cached: u.cachedTokens, in: u.tokensIn, hit: `${hit}%` });
    return this.recordCost({ ...rest, costUsd: costOf(tier, u) }, sessionId);
  }

  /** Record a call whose cost the provider reported directly (AI Gateway, OpenRouter). */
  recordCost(
    u: { route: string; model: string; tokensIn: number; tokensOut: number; cachedTokens: number; thoughtTokens?: number; costUsd: number },
    sessionId?: bigint
  ): number {
    this.merge({
      route: routeFor(u.route, sessionId),
      model: u.model,
      calls: 1,
      tokensIn: u.tokensIn,
      tokensOut: u.tokensOut,
      cachedTokens: u.cachedTokens,
      thoughtTokens: u.thoughtTokens ?? 0,
      costUsd: u.costUsd,
    });
    this.flushSoon();
    return u.costUsd;
  }

  spent(): number {
    return (this.ledger.get(this.today()) ?? 0) + this.unwritten();
  }

  spentForSession(sessionId: bigint): number {
    const s = sessionId.toString();
    return (this.ledger.get(`${this.today()}|${s}`) ?? 0) + this.unwritten(s);
  }

  overGlobalBudget(): boolean {
    return this.spent() >= config.gemini.globalDailyBudgetUsd;
  }

  /** Other workers budget against what is written, so a finished call is written right away. */
  private flushSoon() {
    if (!this.conn || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      // a failed write stays counted here and goes out with the periodic flush
      if (this.conn) this.flush(this.conn).catch(err => log.warn('usage flush failed; will retry', { err: String(err) }));
    }, COALESCE_MS);
    this.timer.unref?.();
  }

  async flush(conn: Conn) {
    if (this.buckets.size === 0) return;
    const usages = [...this.buckets.values()];
    this.buckets.clear();
    this.sending.add(usages);
    try {
      await conn.reducers.recordLlmUsage({ usages });
    } catch (err) {
      for (const u of usages) this.merge(u);
      throw err;
    } finally {
      this.sending.delete(usages);
    }
    const tokensIn = usages.reduce((s, u) => s + u.tokensIn, 0);
    const hit = usages.reduce((s, u) => s + u.cachedTokens, 0) / Math.max(1, tokensIn);
    log.info('[cache] flush', { routes: usages.length, hit: `${Math.round(hit * 100)}%`, spentToday: this.spent().toFixed(3) });
  }
}

export const usage = new UsageMeter();

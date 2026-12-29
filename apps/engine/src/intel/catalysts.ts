// The calendar of scheduled decisive events. The task reads the sources into
// the `catalyst` table; trade/decide.ts asks the table whether one falls inside
// the time a reaction trade would be held.
import { fnv1a64, linkCatalyst } from '@midas/core';
import type { EngineCtx } from '../ctx';
import { logger } from '../log';
import type { Handler } from '../ledger/types';
import { tsFromMs } from '../util/time';
import { CATALYST_SOURCES, type Catalyst } from './catalyst-sources';

const log = logger('catalysts');

/** Warn this long before the copied release schedule runs out. */
const SCHEDULE_ENDS_MS = 45 * 86_400_000;

/**
 * Sports starts are looked up for the watched markets only, so the key changes
 * with them: a market added at noon must not wait for the evening's run.
 */
export function catalystKey(watched: Iterable<string>, bucket: number): string {
  return `catalysts:${bucket}:${fnv1a64([...watched].sort().join())}`;
}

export const scanCatalysts: Handler = async (ctx: EngineCtx) => {
  const now = Date.now();
  const watched = [...ctx.hub.watched()];
  const markets = watched.map(id => ctx.hub.market(id)).filter(m => m !== undefined);
  const rows: Catalyst[] = [];
  const counts: Record<string, number> = {};
  const failed: string[] = [];
  for (const source of CATALYST_SOURCES) {
    try {
      const all = await source.load(watched);
      const upcoming = all.filter(c => c.startMs > now);
      counts[source.id] = upcoming.length;
      rows.push(...upcoming);
      if (source.id === 'omb' && Math.max(...all.map(c => c.startMs)) < now + SCHEDULE_ENDS_MS) log.warn('the copied release schedule is running out: add the next year in intel/catalyst-sources.ts');
      // a page that parses to nothing has changed its layout
      if (source.id === 'fomc' && all.length === 0) throw new Error('no meetings found on the page');
    } catch (err) {
      failed.push(source.id);
      log.warn('source failed; its earlier rows stay', { source: source.id, err: String(err) });
      ctx.activity({ sessionId: 0n, level: 'warn', kind: 'catalyst', message: `calendar source ${source.id} failed: ${String((err as Error)?.message ?? err).slice(0, 200)}` });
    }
  }
  // For people reading the table. The gate links again when it decides, so a
  // market watched since this run is covered too.
  const linked = new Set<string>();
  for (const r of rows) {
    r.conditionIds = [...new Set([...r.conditionIds, ...markets.filter(m => linkCatalyst(r, m)).map(m => m.conditionId)])];
    for (const id of r.conditionIds) linked.add(id);
  }
  if (rows.length > 0) {
    await ctx.conn.reducers.upsertCatalysts({ rows: rows.map(({ startMs, ...r }) => ({ ...r, startsAt: tsFromMs(startMs) })) });
  }
  log.info('calendar', { ...counts, linkedMarkets: linked.size, watched: watched.length });
  return { result: { counts, linkedMarkets: linked.size, watched: watched.length, failed } };
};

// Is each news source alive, and how late does it deliver? A dead feed is
// silent, so without this nobody notices. The poller reports every poll here;
// flush() writes them to `feed_health` (the failure streak lives in the
// database, so it survives restarts) and alerts once when a feed has been dead
// for a day.
import type { FeedHealth } from '@midas/stdb-bindings/types';
import type { EngineCtx } from '../ctx';
import { logger } from '../log';
import { msFromTs } from '../util/time';
import { median } from './lag';
import type { FeedItem } from './rss';

const log = logger('feeds');
const DAY_MS = 86_400_000;

interface Poll {
  feed: string;
  ok: boolean;
  itemsDay: number;
  medianLagSec: number | undefined;
  error: string;
}

interface Track {
  /** item key → when it counts from: publication, or first sight when undated */
  items: Map<string, number>;
  lags: { atMs: number; sec: number }[];
  primed: boolean;
}

export class FeedMonitor {
  private tracks = new Map<string, Track>();
  private polls: Poll[] = [];

  ok(feed: string, items: readonly FeedItem[], nowMs = Date.now()) {
    const t = this.tracks.get(feed) ?? { items: new Map(), lags: [], primed: false };
    this.tracks.set(feed, t);
    for (const it of items) {
      const key = it.url || it.title;
      if (t.items.has(key)) continue;
      t.items.set(key, it.dated ? it.publishedMs : nowMs);
      // The first answer after a start is a backlog: its age says when we
      // started, not how fast the feed is. Undated and future items say nothing.
      if (t.primed && it.dated && it.publishedMs <= nowMs) t.lags.push({ atMs: nowMs, sec: (nowMs - it.publishedMs) / 1000 });
    }
    if (items.length > 0) t.primed = true;
    t.lags = t.lags.filter(l => nowMs - l.atMs < DAY_MS);
    // remembered longer than counted, so an old item still in the feed is not "new" again
    const listed = new Set(items.map(i => i.url || i.title));
    if (items.length > 0) for (const [k, at] of t.items) if (nowMs - at > 2 * DAY_MS && !listed.has(k)) t.items.delete(k);
    this.push(feed, true, '', nowMs);
  }

  failed(feed: string, error: string, nowMs = Date.now()) {
    this.push(feed, false, error, nowMs);
  }

  private push(feed: string, ok: boolean, error: string, nowMs: number) {
    const s = this.stats(feed, nowMs);
    this.polls.push({ feed, ok, error: error.slice(0, 500), itemsDay: s.itemsDay, medianLagSec: s.medianLagSec });
    // the database may be away for a while; the newest polls matter most
    if (this.polls.length > 2_000) this.polls.splice(0, this.polls.length - 2_000);
  }

  stats(feed: string, nowMs = Date.now()): { itemsDay: number; medianLagSec: number | undefined; nLag: number } {
    const t = this.tracks.get(feed);
    if (!t) return { itemsDay: 0, medianLagSec: undefined, nLag: 0 };
    let itemsDay = 0;
    for (const at of t.items.values()) if (at <= nowMs && nowMs - at < DAY_MS) itemsDay++;
    return { itemsDay, medianLagSec: median(t.lags.map(l => l.sec)), nLag: t.lags.length };
  }

  async flush(ctx: Pick<EngineCtx, 'conn' | 'alerts' | 'activity'>) {
    if (this.polls.length === 0) return;
    const polls = this.polls.splice(0, 500);
    const feeds = new Set(polls.map(p => p.feed));
    const row = (f: string): FeedHealth | undefined => ctx.conn.db.feedHealth.feed.find(f) ?? undefined;
    const before = new Map([...feeds].map(f => [f, row(f)]));
    try {
      await ctx.conn.reducers.recordFeedPolls({ polls });
    } catch (err) {
      this.polls.unshift(...polls);
      throw err;
    }
    for (const f of feeds) {
      const now = row(f);
      if (!now || !crossedDead(before.get(f), now)) continue;
      const text = `feed ${f} has not answered for a day (${now.consecutiveFailures} failures, last: ${now.lastError.slice(0, 120)})`;
      log.warn('feed dead', { feed: f, failures: now.consecutiveFailures });
      ctx.activity({ sessionId: 0n, level: 'warn', kind: 'feed', message: text });
      await ctx.alerts.send('error', text);
    }
  }
}

const deadFor = (r: FeedHealth | undefined) => (r?.failingSince ? msFromTs(r.updatedAt) - msFromTs(r.failingSince) : 0);

/** True for the one update in which the streak passes a day; both rows come from the database, so restarts do not repeat it. */
export function crossedDead(before: FeedHealth | undefined, after: FeedHealth): boolean {
  return deadFor(before) < DAY_MS && deadFor(after) >= DAY_MS;
}

export const feedMonitor = new FeedMonitor();

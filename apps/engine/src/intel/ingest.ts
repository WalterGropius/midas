// L0 ingest: RSS (and pushed news) → dedupe → news_item rows → triage tasks.
// Pure code, no model calls: hashing, near-duplicate detection, freshness and
// regex urgency decide the queue order.
import { newsHash, parseSeedYaml, regexUrgency, truncate } from '@midas/core';
import type { NewsInput } from '@midas/stdb-bindings/types';
import type { EngineCtx } from '../ctx';
import { config } from '../config';
import { sameHeadline } from '../feeds/dedupe';
import { DEFAULT_FEED_IDS, RssPoller, type FeedItem } from '../feeds/rss';
import { logger } from '../log';
import { input } from '../util/inputs';
import { msFromTs, tsFromMs } from '../util/time';
import { byUnique } from '../util/rows';

const log = logger('ingest');
const LIVE = new Set(['running', 'paused']);
const MAX_AGE_MS = config.feeds.maxAgeMin * 60_000;

const triageKey = (hash: string) => `triage:${hash}`;

function triageTask(n: { hash: string; urgency: number }) {
  return {
    kind: 'triage',
    sessionId: 0n,
    priority: Math.round(100 * n.urgency) + 10, // urgent headlines jump the queue
    dependsOn: [],
    dedupeKey: triageKey(n.hash),
    payload: JSON.stringify({ hash: n.hash }),
    maxAttempts: 3,
    notBeforeMicros: 0n,
  };
}

export class Ingest {
  private recentTitles: string[] = [];
  /** Polled items whose save failed. Kept here because the feed may answer "not modified" next time. */
  private unsaved: FeedItem[] = [];

  constructor(private ctx: EngineCtx, private poller: Pick<RssPoller, 'poll'> = new RssPoller()) {}

  /** Union of default feeds, engine extras and every live session's seed.yaml feeds. */
  feeds(): string[] {
    const ids = new Set<string>([...DEFAULT_FEED_IDS, ...config.feeds.extra]);
    const live = new Set<bigint>();
    for (const s of this.ctx.conn.db.session.iter()) if (LIVE.has(s.status)) live.add(s.id);
    for (const f of this.ctx.conn.db.seedFile.iter()) {
      if (f.path !== 'seed.yaml' || !live.has(f.sessionId)) continue;
      try {
        for (const id of parseSeedYaml(f.content).feeds) ids.add(id);
      } catch {
        /* malformed seed.yaml: ignore its feeds */
      }
    }
    return [...ids];
  }

  async pollOnce(): Promise<number> {
    if (this.ctx.hub.watched().size === 0) return 0; // nothing to trade, nothing to read
    await this.queueUntriaged();
    const items = [...this.unsaved, ...(await this.poller.poll(this.feeds()))];
    try {
      const n = await this.accept(items);
      this.unsaved = [];
      return n;
    } catch (err) {
      const now = Date.now();
      const kept = new Map(items.filter(it => now - it.publishedMs <= MAX_AGE_MS).map(it => [newsHash(it.title, it.url), it]));
      this.unsaved = [...kept.values()];
      throw err;
    }
  }

  /**
   * Queues triage for stored news that has no task, because queueing failed or
   * the process died in between. A task row outlives the age limit by days and
   * the reducer ignores a known dedupeKey, so nothing is triaged twice.
   */
  private async queueUntriaged(): Promise<void> {
    const { newsItem, agentTask } = this.ctx.conn.db;
    const now = Date.now();
    const missed = [...newsItem.status.filter('new')].filter(
      n => now - msFromTs(n.publishedAt) <= MAX_AGE_MS && !byUnique(agentTask.dedupeKey, triageKey(n.hash))
    );
    if (missed.length === 0) return;
    await this.ctx.conn.reducers.enqueueTasks({ tasks: missed.map(triageTask) });
    log.warn('queued news that had no triage task', { n: missed.length });
  }

  /** Accept items from RSS, the HTTP API or Telegram. Returns the number queued. */
  async accept(items: FeedItem[]): Promise<number> {
    const fresh: (FeedItem & { hash: string; urgency: number })[] = [];
    for (const it of items) {
      if (Date.now() - it.publishedMs > MAX_AGE_MS) continue;
      const hash = newsHash(it.title, it.url);
      if (byUnique(this.ctx.conn.db.newsItem.hash, hash)) continue;
      if (fresh.some(f => f.hash === hash)) continue;
      // the same story from another outlet is not new information
      if (this.recentTitles.some(t => sameHeadline(t, it.title)) || fresh.some(f => sameHeadline(f.title, it.title))) continue;
      fresh.push({ ...it, hash, urgency: regexUrgency(`${it.title} ${it.summary}`) });
    }
    if (fresh.length === 0) return 0;
    // before the save, so a copy arriving meanwhile is caught; taken back if the save fails
    this.recentTitles.push(...fresh.map(f => f.title));
    if (this.recentTitles.length > 400) this.recentTitles.splice(0, this.recentTitles.length - 400);

    try {
      await this.ctx.conn.reducers.insertNews({
        items: fresh.map(f => input<NewsInput>({
          hash: f.hash,
          source: f.source,
          feed: f.feed,
          title: truncate(f.title, 480),
          summary: truncate(f.summary, 3800),
          url: f.url,
          publishedAt: tsFromMs(Math.min(f.publishedMs, Date.now())),
          urgency: f.urgency,
          imageUrl: f.imageUrl,
        })),
      });
    } catch (err) {
      const failed = new Set(fresh.map(f => f.title));
      this.recentTitles = this.recentTitles.filter(t => !failed.has(t));
      throw err;
    }
    await this.ctx.conn.reducers.enqueueTasks({ tasks: fresh.map(triageTask) });
    log.info('queued news', { n: fresh.length, top: truncate(fresh.sort((a, b) => b.urgency - a.urgency)[0].title, 90) });
    return fresh.length;
  }
}

// A story must reach triage exactly once, also when the database refuses a
// write halfway: a failed save may not mark the story as seen, and a stored
// row without a task must be found again.
import { describe, expect, it } from 'vitest';
import type { FeedItem } from '../src/feeds/rss';
import { Ingest } from '../src/intel/ingest';

const item = (title: string, o: Partial<FeedItem> = {}): FeedItem => ({
  feed: 'f', source: 'f', title, summary: '', url: `https://x.test/${title.length}`, publishedMs: Date.now() - 60_000, ...o,
});
const FED = item('Fed raises interest rates by 25 basis points');

/** Tables and reducers as the module has them: unique hash, idempotent dedupeKey. */
function setup(polls: FeedItem[][]) {
  const news = new Map<string, any>();
  const tasks = new Map<string, any>();
  const calls = { insert: 0, enqueue: 0 };
  const fail: { insert?: (n: number) => boolean; enqueue?: (n: number) => boolean } = {};
  const ctx: any = {
    hub: { watched: () => new Set(['0xm']) },
    conn: {
      db: {
        session: { iter: () => [] },
        seedFile: { iter: () => [] },
        newsItem: { hash: { find: (h: string) => news.get(h) }, status: { filter: (s: string) => [...news.values()].filter(n => n.status === s) } },
        agentTask: { dedupeKey: { find: (k: string) => tasks.get(k) } },
      },
      reducers: {
        insertNews: async ({ items }: any) => {
          await Promise.resolve();
          calls.insert++;
          if (fail.insert?.(calls.insert)) throw new Error('insert refused');
          for (const n of items) if (!news.has(n.hash)) news.set(n.hash, { ...n, status: 'new' });
        },
        enqueueTasks: async ({ tasks: ts }: any) => {
          calls.enqueue++;
          if (fail.enqueue?.(calls.enqueue)) throw new Error('enqueue refused');
          for (const t of ts) if (!tasks.has(t.dedupeKey)) tasks.set(t.dedupeKey, t);
        },
      },
    },
  };
  const ingest = new Ingest(ctx, { poll: async () => polls.shift() ?? [] });
  return { ingest, news, tasks, calls, fail };
}

describe('ingest', () => {
  it('keeps a story whose save failed, even when the feed does not send it again', async () => {
    const t = setup([[FED], []]);
    t.fail.insert = n => n === 1;
    await expect(t.ingest.pollOnce()).rejects.toThrow('insert refused');
    expect(t.news.size).toBe(0);
    expect(await t.ingest.pollOnce()).toBe(1);
    expect(t.news.size).toBe(1);
    expect(t.tasks.size).toBe(1);
    expect(await t.ingest.pollOnce()).toBe(0);
    expect(t.calls.insert).toBe(2);
  });

  it('holds one copy of a story through a long outage', async () => {
    const t = setup([[FED], [FED], [FED], []]);
    t.fail.insert = n => n <= 3;
    for (let i = 0; i < 3; i++) await expect(t.ingest.pollOnce()).rejects.toThrow();
    expect(await t.ingest.pollOnce()).toBe(1);
    expect(t.tasks.size).toBe(1);
  });

  it('accepts a pushed story again after its save failed', async () => {
    const t = setup([]);
    t.fail.insert = n => n === 1;
    await expect(t.ingest.accept([FED])).rejects.toThrow();
    expect(await t.ingest.accept([FED])).toBe(1);
  });

  it('triages a stored story exactly once after queueing failed', async () => {
    const t = setup([[FED], [FED], [FED]]);
    t.fail.enqueue = n => n === 1;
    await expect(t.ingest.pollOnce()).rejects.toThrow('enqueue refused');
    expect([t.news.size, t.tasks.size]).toEqual([1, 0]);
    await t.ingest.pollOnce();
    expect(t.tasks.size).toBe(1);
    await t.ingest.pollOnce();
    expect(t.calls).toEqual({ insert: 1, enqueue: 2 }); // the third poll writes nothing
  });

  it('leaves a stored story alone when it is too old to trade', async () => {
    const t = setup([]);
    t.news.set('h', { hash: 'h', urgency: 0, status: 'new', publishedAt: { microsSinceUnixEpoch: BigInt(Date.now() - 86_400_000) * 1000n } });
    await t.ingest.pollOnce();
    expect(t.tasks.size).toBe(0);
  });

  it('stores a story dated in the future as published now, and drops one past the age limit', async () => {
    const t = setup([]);
    const before = Date.now();
    expect(await t.ingest.accept([{ ...FED, publishedMs: before + 86_400_000 }, item('Senate passes the budget bill', { publishedMs: before - 86_400_000 })])).toBe(1);
    const [stored] = [...t.news.values()];
    const at = Number(stored.publishedAt.microsSinceUnixEpoch / 1000n);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });

  it('passes on one copy when two outlets push the same story at once', async () => {
    const t = setup([]);
    const copy = { ...FED, url: 'https://y.test/other' };
    expect(await Promise.all([t.ingest.accept([FED]), t.ingest.accept([copy])])).toEqual([1, 0]);
  });
});

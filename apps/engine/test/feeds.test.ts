// The news path before triage: backoff, health, lag and one story once.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config';
import { StoryFilter, canonicalUrl, sameHeadline } from '../src/feeds/dedupe';
import { FeedMonitor, crossedDead } from '../src/feeds/health';
import { lagBucket, lagSec, median, signalsByLag } from '../src/feeds/lag';
import { DEFAULT_FEED_IDS, FEED_REGISTRY, RETIRED_FEEDS, RssPoller, backoffMs, healthKey, parseFeed, type FeedItem } from '../src/feeds/rss';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = Date.UTC(2026, 11, 21, 12);
const ts = (ms: number) => ({ microsSinceUnixEpoch: BigInt(ms) * 1000n }) as never;
const item = (title: string, over: Partial<FeedItem> = {}): FeedItem => ({ feed: 'a', source: 'a', title, summary: '', url: `https://a.example/${encodeURIComponent(title)}`, publishedMs: T0, dated: true, ...over });
const rss = (...items: { title: string; at?: number }[]) =>
  `<rss version="2.0"><channel><title>x</title>${items.map(i => `<item><title>${i.title}</title><link>https://ex.example/${i.title.replace(/\W/g, '')}</link>${i.at ? `<pubDate>${new Date(i.at).toUTCString()}</pubDate>` : ''}</item>`).join('')}</channel></rss>`;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('backoff', () => {
  it('doubles to an hour and obeys a longer Retry-After, up to a day', () => {
    expect([1, 2, 3, 20, 500].map(n => backoffMs(n, 30_000))).toEqual([MIN, 2 * MIN, 4 * MIN, HOUR, HOUR]);
    expect(backoffMs(1, 30_000, '600')).toBe(10 * MIN);
    expect(backoffMs(1, 30_000, '5')).toBe(MIN);
    expect(backoffMs(1, 30_000, '99999999')).toBe(24 * HOUR);
    expect(backoffMs(1, 30_000, new Date(T0 + 2 * HOUR).toUTCString(), T0)).toBe(2 * HOUR);
    expect(backoffMs(1, 30_000, 'soon')).toBe(MIN);
  });

  it('leaves a failing feed alone until it is due, then recovers with conditional requests', async () => {
    vi.useFakeTimers({ now: T0 });
    const calls: { url: string; headers: Record<string, string> }[] = [];
    let mode: 'down' | 'up' | 'same' | 'html' = 'down';
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string> });
      if (mode === 'down') return new Response('no', { status: 403 });
      if (mode === 'same') return new Response(null, { status: 304 });
      if (mode === 'html') return new Response('<html>Are you a robot?</html>');
      return new Response(rss({ title: 'Fed holds rates steady today', at: T0 }), { headers: { etag: '"v1"' } });
    });
    const monitor = new FeedMonitor();
    const p = new RssPoller(monitor);
    const ids = ['fed:press'];
    expect(await p.poll(ids)).toEqual([]);
    vi.setSystemTime(T0 + 30_000);
    await p.poll(ids);
    expect(calls).toHaveLength(1);
    mode = 'up';
    vi.setSystemTime(T0 + 61_000);
    expect(await p.poll(ids)).toHaveLength(1);
    expect(p.schedule()).toMatchObject([{ feed: 'fed:press', failures: 0 }]);
    mode = 'same';
    vi.setSystemTime(T0 + 120_000);
    expect(await p.poll(ids)).toEqual([]);
    expect(calls[2].headers['If-None-Match']).toBe('"v1"');
    // the day's count survives an answer that says "nothing changed"
    expect(monitor.stats('fed:press', T0 + 120_000).itemsDay).toBe(1);
    mode = 'html';
    vi.setSystemTime(T0 + 180_000);
    await p.poll(ids);
    expect(p.schedule()[0].failures).toBe(1);
  });

  it('names nobody in its requests', async () => {
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => {
      seen.push((init.headers as Record<string, string>)['User-Agent']);
      return new Response(rss());
    });
    await new RssPoller(new FeedMonitor()).poll(['fed:press', 'sec:press']);
    expect(seen).toEqual([config.feedHttp.userAgent, config.feedHttp.userAgent]);
    if (!process.env.MIDAS_HTTP_UA) expect(seen[0]).not.toMatch(/@|github|midas/i);
  });

  it('skips retired ids and keeps query strings out of health keys', async () => {
    const fetchFn = vi.fn();
    vi.stubGlobal('fetch', fetchFn);
    expect(await new RssPoller(new FeedMonitor()).poll(Object.keys(RETIRED_FEEDS))).toEqual([]);
    expect(fetchFn).not.toHaveBeenCalled();
    for (const id of DEFAULT_FEED_IDS) expect(FEED_REGISTRY[id]).toBeDefined();
    expect(healthKey({ id: 'ex.example', url: 'https://ex.example/rss?token=abc' })).toBe('https://ex.example/rss');
  });
});

describe('health', () => {
  it('measures lag only on items that appear while watching', () => {
    const m = new FeedMonitor();
    m.ok('f', [item('old', { publishedMs: T0 - 5 * HOUR }), item('ancient', { publishedMs: T0 - 30 * HOUR })], T0);
    expect(m.stats('f', T0)).toEqual({ itemsDay: 1, medianLagSec: undefined, nLag: 0 });
    const t1 = T0 + 10 * MIN;
    const t = (title: string, ago: number, dated = true) => item(title, { publishedMs: t1 - ago, dated });
    m.ok('f', [t('a', 60_000), t('b', 180_000), t('undated', 0, false), t('future', -HOUR), item('old', { publishedMs: T0 - 5 * HOUR })], t1);
    expect(m.stats('f', t1)).toEqual({ itemsDay: 4, medianLagSec: 120, nLag: 2 });
    m.failed('f', 'HTTP 500', t1);
    expect(m.stats('f', t1).nLag).toBe(2);
    expect(m.stats('f', t1 + 25 * HOUR)).toMatchObject({ itemsDay: 0 });
  });

  it('writes every poll, and alerts once when a feed has been dead for a day', async () => {
    type Row = { feed: string; consecutiveFailures: number; failingSince: unknown; lastError: string; updatedAt: unknown };
    const rows = new Map<string, Row>();
    let now = T0;
    let up = true;
    const alerts = { send: vi.fn(async () => {}) };
    const ctx = {
      alerts,
      activity: vi.fn(),
      conn: {
        db: { feedHealth: { feed: { find: (f: string) => rows.get(f) ?? null } } },
        reducers: {
          // the module's rule (spacetimedb/src/index.ts, recordFeedPolls)
          recordFeedPolls: async ({ polls }: { polls: { feed: string; ok: boolean; error: string }[] }) => {
            if (!up) throw new Error('offline');
            for (const p of polls) {
              const old = rows.get(p.feed);
              rows.set(p.feed, { feed: p.feed, consecutiveFailures: p.ok ? 0 : (old?.consecutiveFailures ?? 0) + 1, failingSince: p.ok ? undefined : (old?.failingSince ?? ts(now)), lastError: p.error, updatedAt: ts(now) });
            }
          },
        },
      },
    } as never;
    const fail = async (m: FeedMonitor, at: number) => {
      now = at;
      m.failed('f', 'HTTP 403', at);
      await m.flush(ctx);
    };
    const m = new FeedMonitor();
    await fail(m, T0);
    await fail(m, T0 + 23 * HOUR);
    expect(alerts.send).not.toHaveBeenCalled();
    // a restart in between: the streak is the database's, not the process's
    const restarted = new FeedMonitor();
    await fail(restarted, T0 + 24 * HOUR);
    expect(alerts.send).toHaveBeenCalledTimes(1);
    expect(alerts.send).toHaveBeenCalledWith('error', expect.stringContaining('feed f has not answered for a day (3 failures'));
    await fail(restarted, T0 + 25 * HOUR);
    expect(alerts.send).toHaveBeenCalledTimes(1);
    // polls wait while the database is away
    up = false;
    restarted.ok('f', [], T0 + 26 * HOUR);
    await expect(restarted.flush(ctx)).rejects.toThrow('offline');
    up = true;
    await restarted.flush(ctx);
    expect(rows.get('f')?.consecutiveFailures).toBe(0);
    await fail(restarted, T0 + 30 * HOUR);
    await fail(restarted, T0 + 55 * HOUR);
    expect(alerts.send).toHaveBeenCalledTimes(2);
    expect(crossedDead(undefined, { updatedAt: ts(T0), failingSince: undefined } as never)).toBe(false);
  });
});

describe('one story, once', () => {
  const pass = (f: StoryFilter, items: FeedItem[], at = T0) => f.filter(items, at).map(i => `${i.feed}:${i.title}`);

  it('keeps the earliest copy across feeds and polls', () => {
    const f = new StoryFilter();
    expect(pass(f, [item('Iran and Israel agree ceasefire deal', { feed: 'b', publishedMs: T0 + MIN }), item('Iran and Israel agree to ceasefire deal', { feed: 'a', url: 'https://a.example/1' })])).toEqual(['a:Iran and Israel agree to ceasefire deal']);
    expect(pass(f, [item('Iran, Israel agree ceasefire deal', { feed: 'c' })], T0 + MIN)).toEqual([]);
    // the kept copy itself passes again, so a failed insert is retried
    expect(pass(f, [item('Iran and Israel agree to ceasefire deal', { feed: 'a', url: 'https://a.example/1' })], T0 + MIN)).toHaveLength(1);
    expect(pass(f, [item('Iran, Israel agree ceasefire deal', { feed: 'c' })], T0 + 30 * HOUR)).toHaveLength(1);
  });

  it('does not merge different numbers, short titles or unrelated news', () => {
    expect(pass(new StoryFilter(), [item('Fed raises interest rates by 25 basis points'), item('Fed raises interest rates by 50 basis points'), item('Market update', { url: 'https://a.example/1' }), item('Market update', { url: 'https://b.example/2' }), item('Oil slides as supply grows in Texas')])).toHaveLength(5);
  });

  it('recognises one address behind tracking parameters', () => {
    expect(canonicalUrl('https://www.x.example/a/?utm_source=rss&id=3')).toBe('x.example/a?id=3');
    expect(canonicalUrl('not a url')).toBe('');
    const f = new StoryFilter();
    expect(pass(f, [item('Senate passes the spending bill', { url: 'https://x.example/a?utm_medium=rss' }), item('Spending bill clears chamber after long night', { url: 'https://www.x.example/a' })])).toHaveLength(1);
  });
});

describe('lag', () => {
  it('buckets publication → decision and leaves undated items unknown', () => {
    expect(lagSec(T0, T0 + 90_000)).toBe(90);
    expect(lagSec(T0 + 1, T0)).toBeUndefined();
    expect(lagSec(T0, T0 + 90_000, T0 + 200)).toBeUndefined();
    expect([59, 60, 299, 300, 900, 3600, undefined].map(lagBucket)).toEqual(['<1m', '1-5m', '1-5m', '5-15m', '15-60m', '>60m', 'unknown']);
    expect([median([]), median([3, 1, 2]), median([1, 2])]).toEqual([undefined, 2, 1.5]);
    const news: Record<string, { publishedAt: never; ingestedAt: never }> = { 1: { publishedAt: ts(T0), ingestedAt: ts(T0 + 30_000) }, 2: { publishedAt: ts(T0), ingestedAt: ts(T0) } };
    const by = signalsByLag([1n, 2n, 3n].map(newsId => ({ newsId, createdAt: ts(T0 + 2 * MIN) })), id => news[String(id)]);
    expect(by['1-5m']).toMatchObject([{ lagSec: 120, signal: { newsId: 1n } }]);
    expect(by.unknown.map(x => x.signal.newsId)).toEqual([2n, 3n]);
  });

  it('marks items without a date and prefers the publication date over the last edit', () => {
    expect(parseFeed(rss({ title: 'One', at: T0 }, { title: 'Two' }), 'x').map(i => i.dated)).toEqual([true, false]);
    const [e] = parseFeed('<feed><entry><title>E</title><updated>2026-12-21T12:00:00Z</updated><published>2026-12-20T12:00:00Z</published></entry></feed>', 'x');
    expect(e.publishedMs).toBe(Date.UTC(2026, 11, 20, 12));
  });
});

describe('distinct news that looks alike', () => {
  const at = Date.parse('2026-12-21T12:00:00Z');
  const boe = (month: string, publishedMs: number): FeedItem => ({ source: 'rss', feed: 'boe:news', title: `Minutes of the Money Market Committee meeting – ${month} 2026`, summary: '', url: `https://boe.example/minutes-${month}`, publishedMs, dated: true });

  it('keeps a recurring release published months after the last one (Bank of England feed, 2026-12-21)', () => {
    const f = new StoryFilter();
    expect(f.filter([boe('September', at - 80 * 86_400_000), boe('December', at)], at)).toHaveLength(2);
  });

  it('still merges copies published within two days', () => {
    const f = new StoryFilter();
    expect(f.filter([boe('December', at - 3_600_000), { ...boe('December', at), feed: 'other', url: 'https://other.example/x' }], at)).toHaveLength(1);
  });

  it('ingest never merges headlines whose numbers differ', () => {
    expect(sameHeadline('Fed raises interest rates by 25 basis points', 'Fed raises interest rates by 50 basis points')).toBe(false);
    expect(sameHeadline('Fed raises interest rates by 25 basis points', 'Fed raises interest rates by 25 basis points today')).toBe(true);
  });
});

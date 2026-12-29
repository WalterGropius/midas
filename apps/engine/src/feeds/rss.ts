// RSS/Atom ingestion with conditional GETs. Feed ids like "bloomberg:markets"
// resolve through the registry; anything starting with http is used as is.
// URLs verified live on 2026-12-21; `npm run feeds:check` asks them again.
import { XMLParser } from 'fast-xml-parser';
import { config } from '../config';
import { logger } from '../log';
import { StoryFilter } from './dedupe';
import { feedMonitor, type FeedMonitor } from './health';

const log = logger('rss');

export const FEED_REGISTRY: Record<string, string> = {
  'bloomberg:markets': 'https://www.bloomberg.com/feeds/markets/news.rss',
  'bloomberg:politics': 'https://www.bloomberg.com/feeds/politics/news.rss',
  'bloomberg:technology': 'https://www.bloomberg.com/feeds/technology/news.rss',
  'bloomberg:economics': 'https://www.bloomberg.com/feeds/economics/news.rss',
  'bloomberg:industries': 'https://www.bloomberg.com/feeds/industries/news.rss',
  'bloomberg:opinion': 'https://www.bloomberg.com/feeds/bview/news.rss',
  'bloomberg:businessweek': 'https://www.bloomberg.com/feeds/businessweek/news.rss',
  'cnbc:top': 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=100003114',
  'cnbc:finance': 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=10000664',
  'cnbc:markets': 'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=20910258',
  'wsj:markets': 'https://feeds.content.dowjones.io/public/rss/RSSMarketsMain',
  'marketwatch:top': 'https://feeds.content.dowjones.io/public/rss/mw_topstories',
  'fed:press': 'https://www.federalreserve.gov/feeds/press_all.xml',
  'fed:monetary': 'https://www.federalreserve.gov/feeds/press_monetary.xml',
  'fed:speeches': 'https://www.federalreserve.gov/feeds/speeches.xml',
  'sec:press': 'https://www.sec.gov/news/pressreleases.rss',
  'ecb:press': 'https://www.ecb.europa.eu/rss/press.html',
  'boe:news': 'https://www.bankofengland.co.uk/rss/news',
  'coindesk': 'https://www.coindesk.com/arc/outboundfeeds/rss/',
  'cointelegraph': 'https://cointelegraph.com/rss',
  'theblock': 'https://www.theblock.co/rss.xml',
  'nyt:business': 'https://rss.nytimes.com/services/xml/rss/nyt/Business.xml',
  'guardian:business': 'https://www.theguardian.com/business/rss',
  'economist:finance': 'https://www.economist.com/finance-and-economics/rss.xml',
  'nasdaq:markets': 'https://www.nasdaq.com/feed/rssoutbound?category=Markets',
  // official sources whose terms allow reuse
  'whitehouse:news': 'https://www.whitehouse.gov/news/feed/',
  'ukgov:news': 'https://www.gov.uk/search/news-and-communications.atom',
  'eu:press': 'https://ec.europa.eu/commission/presscorner/api/rss?language=en',
};

/** Ids older seeds may still name. They are skipped, and the log says why. */
export const RETIRED_FEEDS: Record<string, string> = {
  'yahoo:finance': 'the feed is gone (404)',
  'bbc:business': "the BBC's terms exclude automated AI use",
  'bbc:world': "the BBC's terms exclude automated AI use",
  'ft:home': "the FT's terms exclude AI use",
  'ft:markets': "the FT's terms exclude AI use",
};

export const DEFAULT_FEED_IDS = [
  'bloomberg:markets',
  'bloomberg:politics',
  'bloomberg:economics',
  'bloomberg:technology',
  'cnbc:top',
  'wsj:markets',
  'fed:press',
  'whitehouse:news',
];

export function resolveFeed(id: string): { id: string; url: string } | undefined {
  if (/^https?:\/\//.test(id)) return { id: new URL(id).hostname, url: id };
  const url = FEED_REGISTRY[id];
  return url ? { id, url } : undefined;
}

export interface FeedItem {
  feed: string;
  source: string;
  title: string;
  summary: string;
  url: string;
  publishedMs: number;
  /** the feed gave a publication date; otherwise publishedMs is only the arrival time */
  dated?: boolean;
  /** https address of the item's picture, when the feed names one */
  imageUrl?: string;
}

/** Name under which a feed's health is kept. A custom URL loses its query, which may hold a token. */
export function healthKey(f: { id: string; url: string }): string {
  return FEED_REGISTRY[f.id] === f.url ? f.id : f.url.split('?')[0];
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  textNodeName: '#text',
  cdataPropName: '#cdata',
  trimValues: true,
});

function text(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string' || typeof v === 'number') return String(v);
  if (Array.isArray(v)) return text(v[0]);
  const o = v as Record<string, unknown>;
  return text(o['#cdata'] ?? o['#text'] ?? o['@href'] ?? '');
}

function stripHtml(s: string): string {
  return s
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function asArray<T>(v: T | T[] | undefined): T[] {
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
}

/** What the reducer keeps of an address; a longer one would be cut into a different one. */
const MAX_IMAGE_URL = 1000;

/** The first picture an item names: Media RSS content, an enclosure, then the thumbnail. */
function imageOf(it: Record<string, any>): string | undefined {
  const attr = (v: Record<string, unknown>, name: string) => String(v?.[`@${name}`] ?? '');
  const media = [it, ...asArray(it['media:group'])];
  const isImage = (v: Record<string, unknown>, url: string) => {
    const kind = attr(v, 'type') || attr(v, 'medium');
    return kind ? /^image\b/i.test(kind) : /\.(jpe?g|png)$/i.test(url.split('?')[0]);
  };
  const named = [
    ...media.flatMap(g => asArray(g['media:content'])).map(v => [v, attr(v, 'url')] as const),
    ...asArray(it.enclosure).map(v => [v, attr(v, 'url')] as const),
    ...asArray(it.link).filter(v => attr(v, 'rel') === 'enclosure').map(v => [v, attr(v, 'href')] as const),
  ].filter(([v, url]) => isImage(v, url));
  const urls = [...named.map(([, url]) => url), ...media.flatMap(g => asArray(g['media:thumbnail'])).map(v => attr(v, 'url'))];
  return urls.map(u => u.trim()).find(u => /^https:\/\/[^\s]+$/i.test(u) && u.length <= MAX_IMAGE_URL);
}

export function parseFeed(xml: string, feedId: string): FeedItem[] {
  const doc = parser.parse(xml) as Record<string, any>;
  const source = feedId.split(':')[0];
  const out: FeedItem[] = [];
  const rssItems = asArray(doc?.rss?.channel?.item ?? doc?.['rdf:RDF']?.item);
  for (const it of rssItems) {
    const title = stripHtml(text(it.title));
    if (!title) continue;
    const link = text(it.link) || text(it.guid);
    const date = Date.parse(text(it.pubDate) || text(it['dc:date']) || '');
    out.push({
      feed: feedId,
      source,
      title,
      summary: stripHtml(text(it.description) || text(it['content:encoded'])).slice(0, 1500),
      url: link,
      publishedMs: Number.isFinite(date) ? date : Date.now(),
      dated: Number.isFinite(date),
      imageUrl: imageOf(it),
    });
  }
  for (const e of asArray(doc?.feed?.entry)) {
    const title = stripHtml(text(e.title));
    if (!title) continue;
    const links = asArray(e.link) as Record<string, unknown>[];
    const link = text(links.find(l => (l['@rel'] ?? 'alternate') === 'alternate')?.['@href'] ?? links[0]);
    const date = Date.parse(text(e.published) || text(e.updated) || '');
    out.push({
      feed: feedId,
      source,
      title,
      summary: stripHtml(text(e.summary) || text(e.content)).slice(0, 1500),
      url: link,
      publishedMs: Number.isFinite(date) ? date : Date.now(),
      dated: Number.isFinite(date),
      imageUrl: imageOf(e),
    });
  }
  return out;
}

interface FeedState {
  etag?: string;
  lastModified?: string;
  failures: number;
  nextPollMs: number;
}

const MAX_BACKOFF_MS = 60 * 60_000;

/** Doubles with every failure up to an hour; a longer Retry-After from the server is obeyed, up to a day. */
export function backoffMs(failures: number, pollMs: number, retryAfter?: string | null, nowMs = Date.now()): number {
  const own = Math.min(MAX_BACKOFF_MS, pollMs * 2 ** Math.min(failures, 20));
  if (!retryAfter) return own;
  const asked = /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - nowMs;
  return asked > own ? Math.min(asked, 24 * 60 * 60_000) : own;
}

class FeedError extends Error {
  constructor(message: string, readonly retryAfter?: string | null) {
    super(message);
  }
}

function userAgent(url: string): string {
  // the SEC wants a contact; without a configured one the feed still answers a plain client name
  return /(^|\.)sec\.gov$/.test(new URL(url).hostname) && config.equities.secUserAgent ? config.equities.secUserAgent : config.feedHttp.userAgent;
}

/** Polls feeds politely (conditional GET, per-feed backoff on errors) and passes each story on once. */
export class RssPoller {
  private state = new Map<string, FeedState>();
  private stories = new StoryFilter();
  private told = new Set<string>();

  constructor(private monitor: FeedMonitor = feedMonitor) {}

  async poll(feedIds: string[]): Promise<FeedItem[]> {
    const now = Date.now();
    for (const id of feedIds) {
      if (resolveFeed(id) || this.told.has(id)) continue;
      this.told.add(id);
      log.warn('feed skipped', { feed: id, reason: RETIRED_FEEDS[id] ?? 'unknown id' });
    }
    const feeds = [...new Set(feedIds)].map(resolveFeed).filter((f): f is { id: string; url: string } => Boolean(f));
    const results = await Promise.all(feeds.map(f => this.pollFeed(f, now)));
    return this.stories.filter(results.flat(), now);
  }

  /** When each feed asked so far is due again, for reports. */
  schedule(): { feed: string; failures: number; nextPollMs: number }[] {
    return [...this.state].map(([url, s]) => ({ feed: healthKey({ id: Object.keys(FEED_REGISTRY).find(k => FEED_REGISTRY[k] === url) ?? '', url }), failures: s.failures, nextPollMs: s.nextPollMs }));
  }

  private async pollFeed(f: { id: string; url: string }, now: number): Promise<FeedItem[]> {
    const st = this.state.get(f.url) ?? { failures: 0, nextPollMs: 0 };
    if (st.nextPollMs > now) return [];
    const key = healthKey(f);
    const pollMs = config.feeds.pollSec * 1000;
    const ctrl = new AbortController();
    // covers the body too: a server that stalls mid-answer must not stall every feed
    const timer = setTimeout(() => ctrl.abort(), 12_000);
    try {
      const headers: Record<string, string> = {
        'User-Agent': userAgent(f.url),
        Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5',
      };
      if (st.etag) headers['If-None-Match'] = st.etag;
      if (st.lastModified) headers['If-Modified-Since'] = st.lastModified;
      const res = await fetch(f.url, { headers, redirect: 'follow', signal: ctrl.signal });
      if (res.status === 304) {
        this.state.set(f.url, { ...st, failures: 0, nextPollMs: now + pollMs });
        this.monitor.ok(key, [], now);
        return [];
      }
      if (!res.ok) throw new FeedError(`HTTP ${res.status}`, res.headers.get('retry-after'));
      const xml = await res.text();
      const items = parseFeed(xml, f.id);
      // a block page or a login form answers 200 too; an empty but real feed is fine
      if (items.length === 0 && !/<(rss|feed|rdf:RDF)[\s>]/i.test(xml)) throw new FeedError('answer is not a feed');
      this.state.set(f.url, {
        etag: res.headers.get('etag') ?? undefined,
        lastModified: res.headers.get('last-modified') ?? undefined,
        failures: 0,
        nextPollMs: now + pollMs,
      });
      this.monitor.ok(key, items, now);
      return items;
    } catch (err) {
      const failures = st.failures + 1;
      this.state.set(f.url, { ...st, failures, nextPollMs: now + backoffMs(failures, pollMs, err instanceof FeedError ? err.retryAfter : undefined, now) });
      this.monitor.failed(key, String((err as Error)?.message ?? err), now);
      if (failures <= 2 || failures % 10 === 0) log.warn('feed failed', { feed: key, failures, err: String(err) });
      return [];
    } finally {
      clearTimeout(timer);
    }
  }
}

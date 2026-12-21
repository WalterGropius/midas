// The same story from five outlets is one piece of news. It must reach triage
// once: every copy costs a round of reflexes and could trade the same fact
// again. The first copy seen wins; within one poll that is the earliest published.
import { hamming64, newsHash, simhash64, tokens } from '@midas/core';
import type { FeedItem } from './rss';

const KEEP_MS = 24 * 3_600_000;
const MAX_STORIES = 3_000;

interface Story {
  hash: string;
  url: string;
  words: Set<string>;
  numbers: string;
  sim: bigint;
  atMs: number;
}

/** Address without tracking parameters, scheme, "www." or a trailing slash. */
export function canonicalUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const k of [...u.searchParams.keys()]) if (/^(utm_|at_|cmp|mod$|ref|src$|smid|partner|taid)/i.test(k)) u.searchParams.delete(k);
    return `${u.hostname.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return '';
  }
}

function story(it: FeedItem, nowMs: number): Story {
  return {
    hash: newsHash(it.title, it.url),
    url: canonicalUrl(it.url),
    words: new Set(tokens(it.title)),
    // "raises rates by 25bp" and "by 50bp" are different news
    numbers: (it.title.match(/\d+(?:[.,]\d+)*/g) ?? []).sort().join(' '),
    sim: simhash64(it.title),
    atMs: nowMs,
  };
}

function sameStory(a: Story, b: Story): boolean {
  if (a.numbers !== b.numbers) return false;
  if (a.words.size < 3 || b.words.size < 3) return false; // "Market update" says nothing
  let inter = 0;
  for (const w of a.words) if (b.words.has(w)) inter++;
  return inter / (a.words.size + b.words.size - inter) >= 0.7 || hamming64(a.sim, b.sim) <= 6;
}

export class StoryFilter {
  private stories: Story[] = [];

  /**
   * Drops copies of stories already passed on. An item that is itself the
   * passed-on copy goes through again: ingest recognises it by its hash, and
   * must get it a second time if storing it failed the first.
   */
  filter(items: readonly FeedItem[], nowMs = Date.now()): FeedItem[] {
    this.stories = this.stories.filter(s => nowMs - s.atMs < KEEP_MS).slice(-MAX_STORIES);
    const out: FeedItem[] = [];
    for (const it of [...items].sort((a, b) => a.publishedMs - b.publishedMs)) {
      const s = story(it, nowMs);
      const known = this.stories.find(o => o.hash === s.hash);
      if (known) {
        known.atMs = nowMs;
        out.push(it);
        continue;
      }
      if (this.stories.some(o => (s.url !== '' && o.url === s.url && o.numbers === s.numbers) || sameStory(o, s))) continue;
      this.stories.push(s);
      out.push(it);
    }
    return out;
  }
}

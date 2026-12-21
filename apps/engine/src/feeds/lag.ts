// How late are we? Reaction trading is a race, so results only mean something
// next to the delay between publication and our decision. Nothing extra is
// stored: a signal's row and its news item already carry both times.

export const LAG_BUCKETS = ['<1m', '1-5m', '5-15m', '15-60m', '>60m', 'unknown'] as const;
export type LagBucket = (typeof LAG_BUCKETS)[number];

/** An item without a date is stamped with its arrival, which would read as a perfect zero. */
const UNDATED_MS = 1_000;

/** Seconds from publication to `atMs`; undefined when the publication time is not a real one. */
export function lagSec(publishedMs: number, atMs: number, ingestedMs?: number): number | undefined {
  if (!Number.isFinite(publishedMs) || !Number.isFinite(atMs) || atMs < publishedMs) return undefined;
  if (ingestedMs !== undefined && Math.abs(ingestedMs - publishedMs) < UNDATED_MS) return undefined;
  return (atMs - publishedMs) / 1000;
}

export function lagBucket(sec: number | undefined): LagBucket {
  if (sec === undefined) return 'unknown';
  return sec < 60 ? '<1m' : sec < 300 ? '1-5m' : sec < 900 ? '5-15m' : sec < 3600 ? '15-60m' : '>60m';
}

export function median(xs: readonly number[]): number | undefined {
  if (xs.length === 0) return undefined;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

interface Stamp {
  microsSinceUnixEpoch: bigint;
}
const ms = (t: Stamp) => Number(t.microsSinceUnixEpoch / 1000n);

/** Publication → decision for each signal, by bucket: the grouping a report needs. */
export function signalsByLag<S extends { newsId: bigint; createdAt: Stamp }>(
  signals: Iterable<S>,
  newsById: (id: bigint) => { publishedAt: Stamp; ingestedAt: Stamp } | undefined
): Record<LagBucket, { signal: S; lagSec: number | undefined }[]> {
  const out = Object.fromEntries(LAG_BUCKETS.map(b => [b, []])) as unknown as Record<LagBucket, { signal: S; lagSec: number | undefined }[]>;
  for (const signal of signals) {
    const n = newsById(signal.newsId);
    const sec = n && lagSec(ms(n.publishedAt), ms(signal.createdAt), ms(n.ingestedAt));
    out[lagBucket(sec)].push({ signal, lagSec: sec });
  }
  return out;
}

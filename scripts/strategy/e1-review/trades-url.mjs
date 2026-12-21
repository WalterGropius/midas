// Why this exists: the Data API caches /v2/trades answers for 300 s by URL
// (measured 2026-12-21), so a re-run inside five minutes can be handed an old
// tape. `limit` is part of the cache key: a page size taken from the second
// the run started gives every run in any 300 s window its own URLs. The size
// stays fixed for the whole run so cursor paging is not disturbed.
export const TRADES_CACHE_SEC = 300;
export const TRADES_MAX_LIMIT = 1000;

/** Page size in (1000 − 300, 1000], different for any two start seconds less than 300 s apart. */
export function tradesLimit(runStartMs) {
  return TRADES_MAX_LIMIT - (Math.floor(runStartMs / 1000) % TRADES_CACHE_SEC);
}

export function tradesUrl(condition, cursor, runStartMs, base = 'https://data-api.polymarket.com') {
  return `${base}/v2/trades?condition=${condition}&limit=${tradesLimit(runStartMs)}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
}

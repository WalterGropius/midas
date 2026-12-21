// The Data API caches /v2/trades by URL for 300 s: two runs inside that window
// must never ask for the same URL, and one run must keep one page size.
import { describe, expect, it } from 'vitest';
import { TRADES_CACHE_SEC, tradesLimit, tradesUrl } from '../../../scripts/strategy/e1-review/trades-url.mjs';

describe('tradesUrl', () => {
  const t0 = Date.UTC(2026, 11, 21, 22, 0, 0);

  it('gives every start second inside the cache window its own page size', () => {
    const seen = new Set<number>();
    for (let s = 0; s < TRADES_CACHE_SEC; s++) seen.add(tradesLimit(t0 + s * 1000));
    expect(seen.size).toBe(TRADES_CACHE_SEC);
    for (const l of seen) { expect(l).toBeGreaterThan(1000 - TRADES_CACHE_SEC); expect(l).toBeLessThanOrEqual(1000); }
  });

  it('differs between two runs less than 300 s apart, first page and cursor pages alike', () => {
    expect(tradesUrl('0xabc', '', t0)).not.toBe(tradesUrl('0xabc', '', t0 + 1000));
    expect(tradesUrl('0xabc', 'c1', t0)).not.toBe(tradesUrl('0xabc', 'c1', t0 + 299_000));
  });

  it('keeps one page size for a whole run and encodes the cursor', () => {
    const first = tradesUrl('0xabc', '', t0), next = tradesUrl('0xabc', 'a/b=', t0);
    expect(first).toBe(`https://data-api.polymarket.com/v2/trades?condition=0xabc&limit=${tradesLimit(t0)}`);
    expect(next).toBe(`${first}&cursor=a%2Fb%3D`);
  });
});

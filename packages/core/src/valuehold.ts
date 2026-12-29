// When does a value position stop being one?
//
// It was bought because the market-blended fair value lay beyond the price by
// more than a hurdle, and it has no stop: a price that falls makes the same
// thesis cheaper, not wrong. What does say it was wrong is the system's own
// later forecasts, once they put fair value under what the position can be
// sold for today.

/** Expected value per share of holding to resolution instead of selling now at `bid`, which pays the taker fee. */
export function holdEdge(o: { outcome: 'YES' | 'NO'; fairYes: number; /** best bid of the held outcome */ bid: number; feeRate: number }): number {
  const fair = o.outcome === 'YES' ? o.fairYes : 1 - o.fairYes;
  return fair - (o.bid - o.feeRate * o.bid * (1 - o.bid));
}

/** How long the forecasts must have said so. */
export const INVALIDATE_AFTER_MS = 30 * 60_000;

/**
 * True once the newest forecasts agree that selling beats holding by more than
 * `minEdge`: at least two in a row, the first and the last 30 minutes apart.
 * One forecast that disagrees starts the count again, so a noisy one cannot
 * churn the position.
 */
export function shouldInvalidate(history: { atMs: number; holdEdge: number }[], minEdge: number): boolean {
  const newestFirst = [...history].sort((a, b) => b.atMs - a.atMs);
  const ok = newestFirst.findIndex(h => !(h.holdEdge < -minEdge));
  const against = ok < 0 ? newestFirst : newestFirst.slice(0, ok);
  return against.length >= 2 && against[0].atMs - against[against.length - 1].atMs >= INVALIDATE_AFTER_MS;
}

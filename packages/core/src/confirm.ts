// Which lines of evidence back a trade, and how much they are worth together.
//
// Models that read the same headline are one witness, however many of them
// agree: one wrong or planted article misleads them all. So a confirmation
// carries its origin. Those from the headline count for as much as the best of
// them, and only evidence from outside the article adds to it.
import { independentConfirmation } from './aggregate';
import { isNearDuplicate } from './text';

export type Origin = 'headline' | 'outside';

export interface Confirmation {
  name: string;
  origin: Origin;
  /** how far to trust it, 0..1 */
  conf: number;
}

/** Every confirmation the decision plane knows. The confidences are judgement, used until one is measured (confirmstats.ts). */
export const CONFIRMATIONS = {
  'pro supervisor': { origin: 'headline', conf: 0.6 },
  'swarm agreement': { origin: 'headline', conf: 0.5 },
  'System-1 direction': { origin: 'headline', conf: 0.45 },
  'historical analogs': { origin: 'outside', conf: 0.5 },
  'price momentum': { origin: 'outside', conf: 0.35 },
  'independent outlet': { origin: 'outside', conf: 0.5 },
  'primary source': { origin: 'outside', conf: 0.6 },
} as const satisfies Record<string, { origin: Origin; conf: number }>;

export type ConfirmationName = keyof typeof CONFIRMATIONS;

/** A signal trade needs this many confirmations, and this many of them from outside the headline. */
export const MIN_CONFIRMATIONS = 2;
export const MIN_OUTSIDE_CONFIRMATIONS = 1;

/**
 * Confirmations that share the headline, or that were measured to be right and
 * wrong together (`correlated`), count once, at the strongest of them. The rest
 * multiply as independent evidence. `n` stays the plain count.
 */
export function combineConfirmations(
  cs: readonly Confirmation[],
  correlated: (a: string, b: string) => boolean = () => false
): { n: number; outside: number; conf: number; which: string[] } {
  const linked = (a: Confirmation, b: Confirmation) => (a.origin === 'headline' && b.origin === 'headline') || correlated(a.name, b.name);
  let groups: Confirmation[][] = [];
  for (const c of cs) {
    const mine = groups.filter(g => g.some(x => linked(x, c)));
    groups = [...groups.filter(g => !mine.includes(g)), [...mine.flat(), c]];
  }
  return {
    n: cs.length,
    outside: cs.filter(c => c.origin === 'outside').length,
    conf: independentConfirmation(groups.map(g => Math.max(...g.map(c => c.conf)))),
    which: cs.map(c => c.name),
  };
}

/** One signal another news item gave on the same market. */
export interface OutletReport {
  newsId: bigint;
  source: string;
  title: string;
  publishedMs: number;
  expectedDelta: number;
}

const OUTLET_WINDOW_MS = 6 * 3_600_000;

/**
 * Outlets that reported the same thing in their own words: other sources, up to
 * six hours older than the headline, whose reports point the way of the trade.
 * A near-identical title is one wire story printed twice, and an item read both
 * ways supports neither.
 */
export function independentOutlets(
  headline: { source: string; title: string; publishedMs: number },
  reports: readonly OutletReport[],
  dir: number,
  nowMs: number
): string[] {
  const against = new Set(reports.filter(r => Math.sign(r.expectedDelta) !== dir).map(r => r.newsId));
  const outlets = reports.filter(
    r =>
      !against.has(r.newsId) &&
      r.source !== headline.source &&
      r.publishedMs >= headline.publishedMs - OUTLET_WINDOW_MS &&
      r.publishedMs <= nowMs &&
      !isNearDuplicate(r.title, headline.title)
  );
  return [...new Set(outlets.map(r => r.source))];
}

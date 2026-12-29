// The carry reflex: before money sits on a 95–99¢ favourite until resolution,
// ask whether the news says the result is being contested or reversed. That is
// how these trades lose: rarely, and the whole stake at once.
//
// The only judge is the resolution (never another model, never the price):
// a sample's outcome is 1 when the favoured side turned out wrong.
import type { CarryJudgement } from '@midas/core';
import type { Market } from '@midas/stdb-bindings/types';
import type { EngineCtx } from '../ctx';
import { logger } from '../log';

const log = logger('carry-reflex');

export const CARRY_REFLEX = 'carry.settled';
const MAX_HEADLINES = 12;

type Side = 'YES' | 'NO';
type PricedMarket = Pick<Market, 'conditionId' | 'question' | 'description' | 'endDate' | 'bestBid' | 'bestAsk' | 'lastPrice'>;

/** The side the market treats as nearly certain; undefined when it treats neither so. */
export function favouredSide(m: Pick<Market, 'bestBid' | 'bestAsk' | 'lastPrice'>): Side | undefined {
  const quoted = m.bestBid > 0 && m.bestAsk > 0 && m.bestAsk < 1;
  const p = quoted ? (m.bestBid + m.bestAsk) / 2 : m.lastPrice;
  return p >= 0.85 && p < 1 ? 'YES' : p > 0 && p <= 0.15 ? 'NO' : undefined;
}

/**
 * Probability (calibrated once enough markets have resolved) that the favoured
 * outcome is contested and does not stand. Undefined = nothing to judge: no
 * clear favourite, no headlines, or the reflex is switched off. Undefined is
 * not "safe".
 */
export async function carrySettledScore(ctx: EngineCtx, market: PricedMarket, headlines: readonly string[]): Promise<number | undefined> {
  return (await judgeCarry(ctx, market, headlines))?.prob;
}

/** The same answer with who gave it: the built-in word list is good enough for a veto, not for calling a result verified. */
export async function judgeCarry(ctx: EngineCtx, market: PricedMarket, headlines: readonly string[]): Promise<CarryJudgement | undefined> {
  const side = favouredSide(market);
  const recent = [...new Set(headlines.map(h => h.trim()).filter(Boolean))].slice(0, MAX_HEADLINES).map(h => h.slice(0, 300));
  if (!side || recent.length === 0) return undefined;
  const text = `MARKET: ${market.question}\nRULES: ${market.description.slice(0, 1200)}\nENDS: ${market.endDate}\nFAVOURED: ${side}\nHEADLINES (newest first):\n${recent.map(h => `- ${h}`).join('\n')}`;
  try {
    const fired = await ctx.reflexes.fire([CARRY_REFLEX], { text, features: { question: market.question, headlines: recent } }, `carry:${side}|${market.conditionId}`);
    const f = fired[CARRY_REFLEX];
    return f && { prob: f.prob, provider: f.answer?.provider ?? 'none' };
  } catch (err) {
    log.warn('reflex failed', { conditionId: market.conditionId, err: String(err).slice(0, 160) });
    return undefined;
  }
}

/**
 * Settles samples of resolved markets. One observation per market: carry asks
 * about the same market many times, and counting each would overstate the
 * evidence. The earliest is used, because it had the most left to predict; the
 * others stay unresolved and expire.
 */
export function carryOutcomes(
  samples: Iterable<{ id: bigint; refId: string; outcome?: number | undefined; createdAt: { microsSinceUnixEpoch: bigint } }>,
  resolvedYes: (conditionId: string) => number | undefined
): { sampleId: bigint; outcome: number }[] {
  const first = new Map<string, { id: bigint; side: string; at: bigint; done: boolean }>();
  for (const s of samples) {
    const m = /^carry:(YES|NO)\|(.+)$/.exec(s.refId);
    if (!m) continue;
    const at = s.createdAt.microsSinceUnixEpoch;
    const old = first.get(m[2]);
    const done = s.outcome !== undefined || Boolean(old?.done);
    if (!old || at < old.at || (at === old.at && s.id < old.id)) first.set(m[2], { id: s.id, side: m[1], at, done });
    else old.done = done;
  }
  const out: { sampleId: bigint; outcome: number }[] = [];
  for (const [conditionId, s] of first) {
    const y = s.done ? undefined : resolvedYes(conditionId);
    // a split resolution (50/50) says neither "stood" nor "reversed"
    if (y === 0 || y === 1) out.push({ sampleId: s.id, outcome: (y === 1) === (s.side === 'YES') ? 0 : 1 });
  }
  return out;
}

export async function resolveCarrySamples(ctx: EngineCtx): Promise<number> {
  const outcomes = carryOutcomes(ctx.conn.db.calibrationSample.component.filter(`reflex:${CARRY_REFLEX}`), id => {
    const m = ctx.conn.db.market.conditionId.find(id);
    return m?.resolved ? m.outcomeYes : undefined;
  });
  for (let i = 0; i < outcomes.length; i += 500) await ctx.conn.reducers.resolveCalibrationSamples({ outcomes: outcomes.slice(i, i + 500) });
  return outcomes.length;
}

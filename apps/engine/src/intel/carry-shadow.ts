// Every favourite the structural scanner meets inside the carry band is written
// down once, with what the carry reflex thought of it at that moment, and
// scored when it resolves (intel/shadow-candidates.ts). That measures whether
// the reflex can tell a settled favourite from one that will still lose, which
// is the only edge carry could have. It buys nothing and changes no gate: the
// verdict is in core/carryverify.ts, with its kill criteria.
import { carryGroup, carryVerifyReport, DEFAULT_CARRY_LIMITS, DEFAULT_REFLEXES, isModelVerdict } from '@midas/core';
import type { NewsItem, ShadowCandidateInput, StrategyTrialInput } from '@midas/stdb-bindings/types';
import type { EngineCtx } from '../ctx';
import { logger } from '../log';
import { CARRY_REFLEX, judgeCarry } from '../s1/carry-reflex';
import type { Conn } from '../stdb';
import { limiter } from '../util/async';
import { input } from '../util/inputs';
import { msFromTs } from '../util/time';
import { venueFor, type VenueMarket } from '../venues';

const log = logger('carry-shadow');

const KIND = 'carry';
const TRIAL_ID = 'carry-verified:v1';

export interface CarryPick {
  market: VenueMarket;
  outcome: 'YES' | 'NO';
  days: number;
  category: string;
}

export const carryKey = (conditionId: string) => `${KIND}:${conditionId}`;

async function candidate(ctx: EngineCtx, p: CarryPick, news: NewsItem[]): Promise<ShadowCandidateInput | undefined> {
  const { market: m, outcome } = p;
  // the listing's quote is a hint: the price recorded is one that was really offered
  const book = await venueFor(m.conditionId).getBook(m, outcome);
  const ask = book.asks[0]?.price;
  if (ask === undefined || ask < DEFAULT_CARRY_LIMITS.minPrice || ask > DEFAULT_CARRY_LIMITS.maxPrice) return undefined;
  const judgement = await judgeCarry(ctx, m, news.map(n => n.title));
  const veto = ctx.reflexes.def(CARRY_REFLEX)?.threshold ?? DEFAULT_REFLEXES.find(d => d.key === CARRY_REFLEX)!.threshold;
  // the word list that answers when no model does has read nothing: no opinion, no source
  const model = isModelVerdict(judgement) ? judgement : undefined;
  return {
    key: carryKey(m.conditionId),
    kind: KIND,
    conditionId: m.conditionId,
    eventId: m.eventId || m.conditionId,
    grp: carryGroup(judgement, veto),
    outcome,
    title: m.question,
    entryPrice: ask,
    midPrice: book.bids[0] ? (ask + book.bids[0].price) / 2 : ask,
    feePerShare: m.feeRate * ask * (1 - ask),
    edgeUsd: 0,
    detail: JSON.stringify({
      // probability that the favourite is contested and does not stand; null = no model judged it
      prob: model ? model.prob : null,
      provider: judgement?.provider ?? 'none',
      reflexVersion: ctx.reflexes.def(CARRY_REFLEX)?.version ?? 0,
      veto,
      // the reflex reads headlines and does not cite one: the newest it was shown stands for its source
      source: model && news[0] ? { name: news[0].source, url: news[0].url, title: news[0].title.slice(0, 200), publishedMs: msFromTs(news[0].publishedAt) } : 'none',
      headlines: news.length,
      category: p.category,
      days: p.days,
    }),
  };
}

/** False once the verdict is in the trial ledger: the question is answered. */
const collecting = (conn: Conn) => !conn.db.strategyTrial.id.find(TRIAL_ID);

/** Records the picks not seen before. `newsFor` finds the headlines about one market. */
export async function recordCarryCandidates(ctx: EngineCtx, picks: CarryPick[], newsFor: (m: VenueMarket) => NewsItem[]): Promise<number> {
  const { conn } = ctx;
  if (!collecting(conn)) return 0;
  const gate = limiter(4);
  const rows = await Promise.all(
    picks
      .filter(p => !conn.db.shadowCandidate.key.find(carryKey(p.market.conditionId)))
      .map(p =>
        gate(async () => {
          try {
            return await candidate(ctx, p, newsFor(p.market));
          } catch (err) {
            log.debug('candidate skipped; the next scan tries again', { market: p.market.slug, err: String(err) });
            return undefined;
          }
        })
      )
  );
  const fresh = rows.filter((r): r is ShadowCandidateInput => r !== undefined);
  for (let i = 0; i < fresh.length; i += 200) await conn.reducers.insertShadowCandidates({ rows: fresh.slice(i, i + 200) });
  await conclude(ctx);
  return fresh.length;
}

/** Writes the verdict down, once, when there is one. */
async function conclude({ conn }: Pick<EngineCtx, 'conn'>) {
  const r = carryVerifyReport(conn.db.shadowCandidate.kind.filter(KIND), Date.now());
  if (r.verdict.startsWith('collecting')) return;
  const g = r.groups[0];
  const passed = r.verdict.startsWith('passed');
  await conn.reducers.recordStrategyTrials({
    trials: [
      input<StrategyTrialInput>({
        id: TRIAL_ID,
        family: 'carry-verified',
        variant: 'price-implied − actual loss rate of verified favourites',
        source: 'shadow',
        n: g.n,
        clusters: g.events,
        // the ledger reads "above zero = better", the report "below zero = fewer losses"
        effect: -g.diff,
        low: -g.high,
        high: -g.low,
        // the only variant of its family, so both bars are the same one
        passedRaw: passed,
        passedDeflated: passed,
        detail: JSON.stringify(r),
      }),
    ],
  });
}

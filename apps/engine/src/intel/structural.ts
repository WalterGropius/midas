// Structural opportunities: income that does not depend on forecasting news.
//
//   reward — Polymarket pays makers a daily pool per market for resting
//            two-sided quotes near the midpoint. This scanner estimates what a
//            modest quote would earn on the markets where the pool is large
//            against the competition. It is an income estimate only: a replay
//            of naive quoting against the trade tape measured fills losing
//            about what the rewards paid, so nothing is traded on it yet. The
//            list exists to pick markets for a shadow book and to compare the
//            estimate with real payouts later.
//   carry  — buying the 95–99¢ side of a near-settled market and holding to
//            resolution. One wrong resolution erases dozens of wins, so stakes
//            are sized as if the whole stake is lost (core/carry.ts), and a
//            session holds one position per cluster of related markets. The
//            edge comes from the stored backtest: a category is bought only
//            when the lower end of its measured interval clears the screen
//            after the fee. Sessions that opt in by name (`strategy: carry`)
//            trade it on paper.
//
// Both write `opportunity` rows; carry positions use the same ledger, gates
// and fresh-book rule as every other trade.
import {
  DEFAULT_CARRY_LIMITS,
  DEFAULT_REFLEXES,
  estimateReward,
  maxStakeUsd,
  normalizeTitle,
  planRewardQuotes,
  preTradeReasons,
  screenCarry,
  sizeCarry,
  strategyRoom,
  tokens,
  type RewardQuote,
  type RiskLimits,
} from '@midas/core';
import type { DecisionInput, NewsItem } from '@midas/stdb-bindings/types';
import { measuredCarryEdge } from '../backtest/carry';
import { marketCategory } from '../backtest/history';
import { latestRun } from '../backtest/store';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import { logger } from '../log';
import type { Handler } from '../ledger/types';
import { toMarketInput } from '../market/hub';
import { CARRY_REFLEX, carrySettledScore } from '../s1/carry-reflex';
import { haltAll, type Conn } from '../stdb';
import { accountFor, sessionLock } from '../trade/account';
import { openByStrategy, restingBuys } from '../trade/decide';
import { execute, openPosition, takerFee } from '../trade/executor';
import { closePosition } from '../trade/portfolio';
import { fetchJson } from '../util/async';
import { input } from '../util/inputs';
import { msFromTs } from '../util/time';
import { fromGamma } from '../venues/polymarket';
import { venueFor, type VenueMarket } from '../venues';
import { recordCarryCandidates, type CarryPick } from './carry-shadow';

const log = logger('structural');

export const CARRY = 'carry';

/**
 * Exit a carry position once even the cheapest offer for its side is below
 * this. It limits losses and earns nothing: replayed on the trades of 4,181
 * favourites (979 events, year to 2026-12-14) it changed the return by −0.05%
 * of stake [−0.50, +0.45] when sold at the next traded bid, and by −1% to −2%
 * when sold 2 to 10 points under the offer, while a loser lost 35% of its stake
 * instead of all of it. Floors from 0.8 to 0.9 did about the same. The same
 * floor on the midpoint cost 3.7%, so do not use the midpoint here.
 */
export const CARRY_FLOOR = 0.85;

/** What a market is a bet on, beyond its own question. */
interface MarketFacts {
  disputed: boolean;
  /** two markets that share a key are treated as one bet; empty = unknown */
  cluster: string[];
}

export interface Scanned extends MarketFacts {
  market: VenueMarket;
  sports: boolean;
  days: number;
  category: string;
}

/** Gamma marks sports markets in several ways; any of them is enough to leave one out. */
function isSports(raw: Record<string, any>): boolean {
  return Boolean(raw.sportsMarketType || raw.gameStartTime || raw.gameId) || marketCategory(raw) === 'sports' || /sports/i.test(String(raw.feeType ?? raw.category ?? ''));
}

export function isDisputed(raw: Record<string, any>): boolean {
  return /disput|challeng/i.test(`${raw.umaResolutionStatus ?? ''} ${raw.umaResolutionStatuses ?? ''}`);
}

/**
 * Tag words that say what kind of question a market is, or how the site lists
 * it, not what it depends on. Every word missing here links two markets, so an
 * unknown tag costs a trade and never stacks a loss. Crypto, economy and
 * elections are missing on purpose: those markets move together.
 */
const TOPIC_WORDS = new Set(
  (
    'politics geopolitics world global international culture tech technology science business finance ai big us usa united states ' +
    'recurring daily weekly monthly yearly ends jan feb mar apr may jun jul aug sep oct nov dec earn rewards deprec hide from new ' +
    'hit price prices up down updown multi strikes market markets props parlays derivatives post pre the of and or in out for on to by vs all'
  ).split(' ')
);

/**
 * Everything a market shares with others that would lose for the same reason:
 * its event, its series, and the words of its tags. Words, because one conflict
 * is tagged "Iran", "U.S. x Iran" and "Iran Ceasefire" on different events.
 */
export function clusterKeys(raw: Record<string, any>): string[] {
  const keys = new Set<string>();
  for (const e of (raw.events ?? []) as Record<string, any>[]) {
    if (e?.id) keys.add(`event:${e.id}`);
    for (const slug of [e?.seriesSlug, ...((e?.series ?? []) as { slug?: string }[]).map(s => s?.slug)]) if (slug) keys.add(`series:${slug}`);
  }
  for (const t of (raw.tags ?? []) as { label?: string }[]) {
    for (const w of normalizeTitle(String(t?.label ?? '')).split(/[ .]+/)) {
      if (w.length > 1 && !/^\d/.test(w) && !TOPIC_WORDS.has(w)) keys.add(`tag:${w}`);
    }
  }
  return [...keys];
}

export function scanGammaPage(rows: Record<string, any>[], nowMs: number): Scanned[] {
  const out: Scanned[] = [];
  for (const raw of rows) {
    const market = fromGamma(raw);
    if (!market || !market.active || market.closed) continue;
    const end = Date.parse(market.endDate);
    if (!Number.isFinite(end)) continue;
    out.push({ market, sports: isSports(raw), disputed: isDisputed(raw), days: (end - nowMs) / 86_400_000, category: marketCategory(raw), cluster: clusterKeys(raw) });
  }
  return out;
}

export interface RewardIdea {
  market: VenueMarket;
  perDayUsd: number;
  perDayLowUsd: number;
  perDayHighUsd: number;
  capitalUsd: number;
  reasons: string[];
}

/** What a two-sided quote of `budgetPerSideUsd` would earn on this book, if nothing moved. */
export function rewardIdea(market: VenueMarket, book: { bids: { price: number; size: number }[]; asks: { price: number; size: number }[] }, budgetPerSideUsd: number): RewardIdea {
  const none = (reasons: string[]): RewardIdea => ({ market, perDayUsd: 0, perDayLowUsd: 0, perDayHighUsd: 0, capitalUsd: 0, reasons });
  const bid = book.bids[0]?.price;
  const ask = book.asks[0]?.price;
  if (bid === undefined || ask === undefined) return none(['one-sided book']);
  const mid = (bid + ask) / 2;
  const maxSpread = market.rewardsMaxSpread ?? 0;
  const minSize = market.rewardsMinSize ?? 0;
  const plan = planRewardQuotes({
    mid,
    tick: market.tickSize || 0.01,
    maxSpread,
    minSize,
    budgetPerSideUsd,
    yesShares: 0,
    noShares: 0,
    inventoryCapShares: Math.max(minSize, budgetPerSideUsd / Math.max(0.05, Math.min(mid, 1 - mid))),
    bestBid: bid,
    bestAsk: ask,
  });
  const quotes: RewardQuote[] = [plan.yes, plan.no].filter((q): q is NonNullable<typeof q> => q !== null).map(q => ({ token: q.token, side: q.side, price: q.price, size: q.size }));
  if (quotes.length === 0) return none(plan.reasons);
  const est = estimateReward(quotes, book, { mid, maxSpread, minSize, dailyPoolUsd: market.rewardsDailyRate ?? 0 });
  const reasons = [...plan.reasons];
  if (est.belowMinPayout) reasons.push('estimate is under the $1 minimum payout');
  return {
    market,
    perDayUsd: est.perDayUsd,
    perDayLowUsd: est.perDayLowUsd,
    perDayHighUsd: est.perDayHighUsd,
    capitalUsd: (plan.yes?.costUsd ?? 0) + (plan.no?.costUsd ?? 0),
    reasons,
  };
}

export interface CarryEdge {
  /** how much more often than its price the favourite is assumed to win */
  edge: number;
  source: string;
}

/**
 * The edge a category has earned. Once a carry backtest is stored, that is the
 * lower end of the category's 95% interval (or of all non-sports markets, for a
 * category it did not meet); the configured prior stands in only until then.
 */
export function carryEdge(conn: Conn, category: string): CarryEdge {
  if (!latestRun(conn, CARRY)) return { edge: config.structural.carryEdge, source: 'assumed; no carry backtest is stored' };
  const own = measuredCarryEdge(conn, category);
  const m = own ?? measuredCarryEdge(conn, 'all');
  if (!m) return { edge: 0, source: 'the stored carry backtest measured nothing' };
  return { edge: m.low, source: `lower bound measured on ${m.n} ${own ? category : 'non-sports'} markets, ${m.events} events` };
}

export interface CarryIdea {
  market: VenueMarket;
  outcome: 'YES' | 'NO';
  price: number;
  days: number;
  category: string;
  cluster: string[];
  /** assumed win probability minus price, and where that number comes from */
  edge: number;
  edgeSource: string;
  yieldAnnual: number;
  breakEvenProb: number;
  ok: boolean;
  reasons: string[];
}

/** The favourite side of a market as a carry candidate, from its quoted prices. */
export function carryIdea(s: Scanned, edge: number, edgeSource = 'assumed'): CarryIdea | undefined {
  const { market: m } = s;
  if (!Number.isFinite(m.bestBid) || !Number.isFinite(m.bestAsk)) return undefined;
  const yesAsk = m.bestAsk;
  const noAsk = 1 - m.bestBid;
  const outcome: 'YES' | 'NO' = yesAsk >= noAsk ? 'YES' : 'NO';
  const price = outcome === 'YES' ? yesAsk : noAsk;
  if (price < DEFAULT_CARRY_LIMITS.minPrice || price > DEFAULT_CARRY_LIMITS.maxPrice) return undefined;
  // The only edge assumed is the tendency of favourites to win slightly more
  // often than their price; it is a base rate, not a forecast. The screen takes
  // the fee off it, so a market with a fee needs that much more measured edge.
  const screen = screenCarry({ price, daysToResolution: s.days, winProb: Math.min(0.999, price + edge), feeRate: m.feeRate, disputed: s.disputed, sports: s.sports });
  const reasons = edge > 0 ? screen.reasons : [`no edge in ${s.category}: ${(100 * edge).toFixed(2)} points, ${edgeSource}`, ...screen.reasons];
  return {
    market: m,
    outcome,
    price,
    days: s.days,
    category: s.category,
    cluster: s.cluster,
    edge,
    edgeSource,
    yieldAnnual: screen.yieldAnnual,
    breakEvenProb: screen.breakEvenProb,
    ok: reasons.length === 0,
    reasons,
  };
}

/**
 * The favourites whose resolution can teach something about carry: in its price
 * band and horizon, no sports, not already disputed. Whether their category has
 * an edge does not matter here, because nothing is bought.
 */
export function carryPicks(scanned: Scanned[]): CarryPick[] {
  const { minDays, maxDays } = DEFAULT_CARRY_LIMITS;
  return scanned
    .filter(s => !s.sports && !s.disputed && s.days >= minDays && s.days <= maxDays)
    .map(s => carryIdea(s, 0))
    .filter((c): c is CarryIdea => c !== undefined)
    .map(({ market, outcome, days, category }) => ({ market, outcome, days, category }));
}

/** Dispute status and cluster of particular markets, open or closed. Missing = the venue did not say. */
async function gammaFacts(conditionIds: string[]): Promise<Map<string, MarketFacts>> {
  const out = new Map<string, MarketFacts>();
  for (let i = 0; i < conditionIds.length; i += 20) {
    const qs = conditionIds.slice(i, i + 20).map(c => `condition_ids=${encodeURIComponent(c)}`).join('&');
    // Gamma answers for open markets unless asked for closed ones
    for (const closed of [false, true]) {
      const rows = await fetchJson<Record<string, any>[]>(`${config.polymarket.gammaUrl}/markets?${qs}&closed=${closed}&limit=100&include_tag=true`, { timeoutMs: 30_000 });
      for (const raw of rows ?? []) out.set(String(raw.conditionId), { disputed: isDisputed(raw), cluster: clusterKeys(raw) });
    }
  }
  return out;
}

async function gammaPages(pages: number): Promise<Scanned[]> {
  const out: Scanned[] = [];
  const now = Date.now();
  // Gamma serves at most 100 markets a page whatever limit is asked for
  for (let page = 0; page < pages; page++) {
    const rows = await fetchJson<Record<string, any>[]>(
      `${config.polymarket.gammaUrl}/markets?active=true&closed=false&limit=100&offset=${page * 100}&order=volume24hr&ascending=false&include_tag=true`,
      { timeoutMs: 30_000 }
    );
    if (!Array.isArray(rows) || rows.length === 0) break;
    out.push(...scanGammaPage(rows, now));
    if (rows.length < 100) break;
  }
  return out;
}

const NEWS_WINDOW_MS = 72 * 3_600_000;

/** Recent headlines about a market, newest first: linked to it by triage, or sharing two telling words with its question. */
export function headlinesFor(ctx: EngineCtx, m: Pick<VenueMarket, 'conditionId' | 'question'>, nowMs = Date.now()): string[] {
  return newsFor(ctx, m, nowMs).map(n => n.title);
}

function newsFor(ctx: EngineCtx, m: Pick<VenueMarket, 'conditionId' | 'question'>, nowMs = Date.now()): NewsItem[] {
  const words = (text: string) => new Set(tokens(text).filter(w => !/^[\d$%.]+$/.test(w) && !TOPIC_WORDS.has(w) && !/^(will|before|end|january|february|march|april|june|july|august|september|october|november|december)$/.test(w)));
  const subject = words(m.question);
  return [...ctx.conn.db.newsItem.iter()]
    .filter(n => {
      const at = msFromTs(n.publishedAt);
      if (at > nowMs || at < nowMs - NEWS_WINDOW_MS) return false;
      if (n.marketIds.includes(m.conditionId)) return true;
      let shared = 0;
      for (const w of words(n.title)) if (subject.has(w)) shared++;
      return shared >= Math.min(2, Math.max(1, subject.size));
    })
    .sort((a, b) => Number(b.publishedAt.microsSinceUnixEpoch - a.publishedAt.microsSinceUnixEpoch));
}

/** Does fresh news say the result is contested? No answer is no veto, and the reasons say so. */
async function contested(ctx: EngineCtx, m: VenueMarket): Promise<{ veto: boolean; note: string }> {
  const headlines = headlinesFor(ctx, m);
  const score = await carrySettledScore(ctx, m, headlines);
  if (score === undefined) return { veto: false, note: headlines.length ? 'contested-result reflex gave no answer; not checked against the news' : 'no recent headlines about this market; the contested-result reflex was not asked' };
  const threshold = ctx.reflexes.def(CARRY_REFLEX)?.threshold ?? DEFAULT_REFLEXES.find(d => d.key === CARRY_REFLEX)!.threshold;
  return { veto: score >= threshold, note: `news contests the result: p=${score.toFixed(2)} on ${headlines.length} headline(s), veto at ${threshold.toFixed(2)}` };
}

/**
 * Buy one carry candidate for one opted-in paper session, through the ordinary
 * trade plane. `clusters` holds the cluster keys of the markets the scan saw
 * and of those already held.
 */
export async function tradeCarry(ctx: EngineCtx, sessionId: bigint, idea: CarryIdea, clusters: ReadonlyMap<string, string[]>): Promise<string> {
  return sessionLock(sessionId.toString(), async () => {
    const s = ctx.conn.db.session.id.find(sessionId);
    if (!s || s.status !== 'running' || s.risk.strategy !== CARRY) return 'session not running carry';
    // carry holds to resolution on a base rate alone: paper only until it has a record of its own
    if (s.mode !== 'paper') return 'carry is paper-only';
    if (!idea.ok) return `screen: ${idea.reasons.join('; ')}`;
    const cid = idea.market.conditionId;
    // One purchase per market and session, ever: a repeated task must not buy
    // twice, and a position sold on a dispute must not be bought back.
    const decisionRef = `carry:${cid}:${s.id}`;
    if ([...ctx.conn.db.tradeOrder.sessionId.filter(s.id)].some(o => o.decisionRef === decisionRef && o.filledSize > 0)) return 'already traded';
    const mine = [...ctx.conn.db.position.sessionId.filter(s.id)].filter(p => !p.closed);
    if (mine.some(p => p.conditionId === cid)) return 'already held';
    // "ceasefire holds through the 17th / 19th / 21st" is one bet: one carry per event
    const ev = idea.market.eventId;
    const held = mine.filter(p => p.strategy === CARRY);
    if (ev && held.some(p => ctx.hub.market(p.conditionId)?.eventId === ev)) return 'event already held';
    // ... and so is the same conflict under another event. One position per
    // cluster also keeps the cluster's stake within one position's maximum.
    if (held.length > 0 && idea.cluster.length === 0) return 'cluster unknown: the market has no tags to compare with what is held';
    for (const p of held) {
      const keys = clusters.get(p.conditionId);
      if (!keys || keys.length === 0) return 'cluster unknown: a held market could not be looked up';
      const shared = keys.filter(k => idea.cluster.includes(k));
      if (shared.length > 0) return `cluster already held: ${shared.slice(0, 4).join(', ')}`;
    }
    const resting = restingBuys(ctx, s.id);
    if (resting.byMarket.has(cid)) return 'order already working';
    const news = await contested(ctx, idea.market);
    if (news.veto) return `vetoed: ${news.note}`;
    await ctx.conn.reducers.upsertMarkets({ markets: [toMarketInput(idea.market)] });
    const m = ctx.hub.market(cid);
    if (!m) return 'market row missing';
    // fresh book: the scan's quote is a hint
    const book = await venueFor(cid).getBook(idea.market, idea.outcome);
    const best = book.asks[0]?.price;
    const bid = book.bids[0]?.price;
    if (best === undefined || bid === undefined) return 'one-sided book';
    const fresh = screenCarry({ price: best, daysToResolution: idea.days, winProb: Math.min(0.999, best + idea.edge), feeRate: m.feeRate, disputed: false, sports: false });
    if (!fresh.ok) return `fresh book: ${fresh.reasons.join('; ')}`;
    const acct = accountFor(ctx, s, cid);
    acct.cashUsd -= resting.usd;
    acct.exposureUsd += resting.usd;
    const risk = s.risk as RiskLimits;
    const budget = { strategy: CARRY, caps: s.strategyCaps, openByStrategy: openByStrategy(ctx, s.id) };
    const blocked = preTradeReasons(acct, risk, { marketActive: m.active && !m.resolved, priceAgeSec: (Date.now() - book.tsMs) / 1000, spread: Math.max(0, best - bid), haltAll: haltAll(ctx.conn), sessionRunning: true, isNewPosition: true, budget });
    if (blocked.length) return blocked.map(r => r.text).join('; ');
    const sizing = sizeCarry({ bankrollUsd: acct.equityUsd, openStakesUsd: held.map(p => p.costUsd), cashUsd: acct.cashUsd, maxLossPct: Math.min(0.01, risk.maxPositionPct), maxTotalPct: risk.maxGrossExposurePct });
    if (!(sizing.stakeUsd > 0)) return `sizing: ${sizing.reason}`;
    const stake = Math.min(sizing.stakeUsd, strategyRoom({ ...budget, bankrollUsd: acct.equityUsd }), maxStakeUsd(acct, risk).usd);
    const limitPrice = Math.min(best + 0.005, DEFAULT_CARRY_LIMITS.maxPrice);
    const asks = book.asks.filter(l => l.price <= limitPrice + 1e-9);
    const depth = asks.reduce((sum, l) => sum + l.size, 0);
    // The stake is the most this can lose, so it is divided by the dearest share
    // the order may take. The fee per share is largest at the cheapest one.
    const shares = Math.floor(Math.min(stake / (limitPrice + takerFee(m, 1, best) + 1e-5), 0.2 * depth));
    if (!(shares >= (book.minOrderSize ?? m.minOrderSize))) return 'size under the minimum order';
    const note = `carry ${(100 * fresh.yieldAnnual).toFixed(0)}%/yr over ${idea.days.toFixed(0)}d`;
    await ctx.conn.reducers.recordDecision({
      decision: input<DecisionInput>({
        ref: decisionRef,
        sessionId: s.id,
        conditionId: cid,
        signalRef: '',
        action: `BUY_${idea.outcome}`,
        strategy: CARRY,
        fairProb: idea.outcome === 'YES' ? fresh.breakEvenProb + fresh.margin : 1 - fresh.breakEvenProb - fresh.margin,
        marketPrice: idea.outcome === 'YES' ? (best + bid) / 2 : 1 - (best + bid) / 2,
        edge: fresh.margin,
        kellyFraction: 0,
        sizeUsd: shares * best,
        confirmations: 0,
        confidence: 0,
        verdict: 'approved',
        reasons: [note, `edge ${(100 * idea.edge).toFixed(2)} points in ${idea.category}: ${idea.edgeSource}`, news.note, sizing.reason],
        status: 'approved',
        bestBid: idea.outcome === 'YES' ? bid : 1 - best,
        bestAsk: idea.outcome === 'YES' ? best : 1 - bid,
      }),
    });
    const fill = await execute(ctx, {
      session: s,
      market: m,
      outcome: idea.outcome,
      side: 'BUY',
      size: shares,
      limitPrice,
      orderType: 'FAK',
      postOnly: false,
      decisionRef,
      levels: asks,
      plan: { strategy: CARRY, targetPrice: 0, stopPrice: 0, timeStopMs: 0 },
      note,
    });
    if (fill.filled > 0) {
      ctx.activity({ sessionId: s.id, level: 'info', kind: 'trade', message: `PAPER carry BUY ${idea.outcome} ${fill.filled.toFixed(0)} @ ${fill.avgPrice.toFixed(3)} — ${m.question.slice(0, 90)}`, refId: decisionRef });
    }
    return fill.filled > 0 ? 'bought' : `not filled: ${fill.status}`;
  });
}

/** Open carry positions of paper sessions; the strategy setting may have changed since they were bought. */
function heldCarry(ctx: EngineCtx) {
  return [...ctx.conn.db.session.iter()]
    .filter(s => s.mode === 'paper' && s.status !== 'archived')
    .flatMap(s => [...ctx.conn.db.position.sessionId.filter(s.id)].filter(p => !p.closed && p.strategy === CARRY).map(p => ({ s, p })));
}

/**
 * Carry waits for the resolution, so it leaves early only when the reason it
 * was bought is gone: the resolution is disputed, or the outcome is no longer
 * a favourite. The offer decides, not the bid: a bid is pulled in any quiet
 * moment, while an offer under the floor means a holder wants out at that price.
 */
export async function exitCarry(ctx: EngineCtx, facts: ReadonlyMap<string, MarketFacts>): Promise<number> {
  let exits = 0;
  for (const { s, p } of heldCarry(ctx)) {
    const m = ctx.hub.market(p.conditionId);
    // a resolved market is settled at its payout by the portfolio loop
    if (!m || m.resolved) continue;
    try {
      let why = facts.get(p.conditionId)?.disputed ? 'carry: resolution disputed' : '';
      if (!why) {
        const ask = (await ctx.hub.freshBook(p.conditionId, p.outcome as 'YES' | 'NO'))?.asks[0]?.price;
        if (ask !== undefined && ask < CARRY_FLOOR) why = `carry: offered at ${ask.toFixed(3)}, under the ${CARRY_FLOOR} floor`;
      }
      if (!why) continue;
      const before = p.shares;
      await closePosition(ctx, s, p, 'invalidated', why);
      // with nobody bidding, the next scan tries again
      if ((openPosition(ctx, s.id, p.conditionId, p.outcome)?.shares ?? 0) < before) exits++;
    } catch (err) {
      log.warn('carry exit check failed', { market: m.slug, err: String(err) });
    }
  }
  return exits;
}

export const scanStructural: Handler = async ctx => {
  const cfg = config.structural;

  // ── carry already held comes first: an exit must not wait for, or fail with, the scan
  const heldIds = [...new Set(heldCarry(ctx).map(h => h.p.conditionId))];
  const heldFacts = await gammaFacts(heldIds).catch(err => {
    log.warn('held carry markets could not be looked up', { err: String(err) });
    return new Map<string, MarketFacts>();
  });
  const exits = await exitCarry(ctx, heldFacts);

  const scanned = await gammaPages(cfg.pages);

  // ── liquidity rewards: rank by pool against resting liquidity, then price the best on real books
  const rewardPool = scanned
    .filter(s => !s.sports && s.days > 14 && (s.market.rewardsDailyRate ?? 0) > 0 && (s.market.rewardsMaxSpread ?? 0) > 0)
    .filter(s => {
      const mid = (s.market.bestBid + s.market.bestAsk) / 2;
      return mid >= 0.15 && mid <= 0.85;
    })
    .sort((a, b) => (b.market.rewardsDailyRate ?? 0) / Math.max(100, b.market.liquidity) - (a.market.rewardsDailyRate ?? 0) / Math.max(100, a.market.liquidity))
    .slice(0, cfg.rewardTop);
  const rewards: RewardIdea[] = [];
  for (const s of rewardPool) {
    try {
      rewards.push(rewardIdea(s.market, await venueFor(s.market.conditionId).getBook(s.market, 'YES'), cfg.rewardBudgetUsd));
    } catch (err) {
      log.debug('book failed', { market: s.market.slug, err: String(err) });
    }
  }

  // ── carry
  const edges = new Map<string, CarryEdge>();
  const edgeOf = (category: string) => {
    const e = edges.get(category) ?? carryEdge(ctx.conn, category);
    edges.set(category, e);
    return e;
  };
  const carries = scanned
    .map(s => carryIdea(s, edgeOf(s.category).edge, edgeOf(s.category).source))
    .filter((c): c is CarryIdea => c !== undefined)
    .sort((a, b) => Number(b.ok) - Number(a.ok) || b.yieldAnnual - a.yieldAnnual)
    .slice(0, cfg.carryTop);

  await ctx.conn.reducers.replaceOpportunities({
    kinds: ['reward', CARRY],
    items: [
      ...rewards.map(r => ({
        kind: 'reward',
        conditionId: r.market.conditionId,
        title: r.market.question,
        score: r.perDayUsd,
        capitalUsd: r.capitalUsd,
        ok: r.perDayUsd > 0 && r.reasons.length === 0,
        reasons: r.reasons,
        detail: JSON.stringify({
          perDayLowUsd: r.perDayLowUsd,
          perDayHighUsd: r.perDayHighUsd,
          poolUsdPerDay: r.market.rewardsDailyRate,
          minSize: r.market.rewardsMinSize,
          band: r.market.rewardsMaxSpread,
          volumeDay: r.market.volumeDay,
          note: 'income estimate only; fills are not modelled',
        }),
      })),
      ...carries.map(c => ({
        kind: CARRY,
        conditionId: c.market.conditionId,
        title: `${c.outcome} — ${c.market.question}`,
        score: c.yieldAnnual,
        capitalUsd: 0,
        ok: c.ok,
        reasons: c.reasons,
        detail: JSON.stringify({ price: c.price, days: c.days, breakEvenProb: c.breakEvenProb, feeRate: c.market.feeRate, category: c.category, edge: c.edge, edgeSource: c.edgeSource }),
      })),
    ],
  });

  // ── paper carry for sessions that asked for it
  let bought = 0;
  const clusters = new Map([...scanned.map(s => [s.market.conditionId, s.cluster] as const), ...[...heldFacts].map(([id, f]) => [id, f.cluster] as const)]);
  const sessions = [...ctx.conn.db.session.iter()].filter(s => s.status === 'running' && s.mode === 'paper' && s.risk.strategy === CARRY);
  for (const s of sessions) {
    let mine = 0;
    for (const idea of carries.filter(c => c.ok)) {
      if (mine >= cfg.carryBuysPerScan) break;
      try {
        const outcome = await tradeCarry(ctx, s.id, idea, clusters);
        log.debug('carry', { session: s.id, market: idea.market.slug, outcome });
        if (outcome === 'bought') {
          mine++;
          bought++;
        }
      } catch (err) {
        log.warn('carry trade failed', { market: idea.market.slug, err: String(err) });
      }
    }
  }
  // last, because nothing waits for it: a measurement, never a trade
  const recorded = await recordCarryCandidates(ctx, carryPicks(scanned), m => newsFor(ctx, m)).catch(err => {
    log.warn('carry candidates were not recorded', { err: String(err) });
    return 0;
  });
  return { result: { scanned: scanned.length, rewards: rewards.length, carries: carries.length, carryOk: carries.filter(c => c.ok).length, bought, exits, recorded } };
};

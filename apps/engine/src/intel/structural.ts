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
//            resolution. Favourites win a little more often than their price
//            says, and one wrong resolution erases dozens of wins, so stakes
//            are sized as if the whole stake is lost (core/carry.ts). Sessions
//            that opt in by name (`strategy: carry`) trade it on paper.
//
// Both write `opportunity` rows; carry positions use the same ledger, gates
// and fresh-book rule as every other trade.
import {
  DEFAULT_CARRY_LIMITS,
  estimateReward,
  planRewardQuotes,
  preTradeReasons,
  screenCarry,
  sizeCarry,
  type RewardQuote,
  type RiskLimits,
} from '@midas/core';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import { logger } from '../log';
import type { Handler } from '../ledger/types';
import { toMarketInput } from '../market/hub';
import { haltAll } from '../stdb';
import { accountFor, sessionLock } from '../trade/account';
import { restingBuys } from '../trade/decide';
import { execute, takerFee } from '../trade/executor';
import { fetchJson } from '../util/async';
import { fromGamma } from '../venues/polymarket';
import { venueFor, type VenueMarket } from '../venues';

const log = logger('structural');

export const CARRY = 'carry';

interface Scanned {
  market: VenueMarket;
  sports: boolean;
  disputed: boolean;
  days: number;
}

/** Gamma marks sports markets in several ways; any of them is enough to leave one out. */
function isSports(raw: Record<string, any>): boolean {
  return Boolean(raw.sportsMarketType || raw.gameStartTime || raw.gameId) || /sports/i.test(String(raw.feeType ?? raw.category ?? ''));
}

function isDisputed(raw: Record<string, any>): boolean {
  return /disput|challeng/i.test(`${raw.umaResolutionStatus ?? ''} ${raw.umaResolutionStatuses ?? ''}`);
}

export function scanGammaPage(rows: Record<string, any>[], nowMs: number): Scanned[] {
  const out: Scanned[] = [];
  for (const raw of rows) {
    const market = fromGamma(raw);
    if (!market || !market.active || market.closed) continue;
    const end = Date.parse(market.endDate);
    if (!Number.isFinite(end)) continue;
    out.push({ market, sports: isSports(raw), disputed: isDisputed(raw), days: (end - nowMs) / 86_400_000 });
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

export interface CarryIdea {
  market: VenueMarket;
  outcome: 'YES' | 'NO';
  price: number;
  days: number;
  yieldAnnual: number;
  breakEvenProb: number;
  ok: boolean;
  reasons: string[];
}

/** The favourite side of a market as a carry candidate, from its quoted prices. */
export function carryIdea(s: Scanned, assumedEdge: number): CarryIdea | undefined {
  const { market: m } = s;
  if (!Number.isFinite(m.bestBid) || !Number.isFinite(m.bestAsk)) return undefined;
  const yesAsk = m.bestAsk;
  const noAsk = 1 - m.bestBid;
  const outcome: 'YES' | 'NO' = yesAsk >= noAsk ? 'YES' : 'NO';
  const price = outcome === 'YES' ? yesAsk : noAsk;
  if (price < DEFAULT_CARRY_LIMITS.minPrice || price > DEFAULT_CARRY_LIMITS.maxPrice) return undefined;
  // The only edge assumed is the measured tendency of favourites to win
  // slightly more often than their price; it is a prior, not a forecast.
  const screen = screenCarry({ price, daysToResolution: s.days, winProb: Math.min(0.999, price + assumedEdge), feeRate: m.feeRate, disputed: s.disputed, sports: s.sports });
  return { market: m, outcome, price, days: s.days, yieldAnnual: screen.yieldAnnual, breakEvenProb: screen.breakEvenProb, ok: screen.ok, reasons: screen.reasons };
}

async function gammaPages(pages: number): Promise<Scanned[]> {
  const out: Scanned[] = [];
  const now = Date.now();
  // Gamma serves at most 100 markets a page whatever limit is asked for
  for (let page = 0; page < pages; page++) {
    const rows = await fetchJson<Record<string, any>[]>(
      `${config.polymarket.gammaUrl}/markets?active=true&closed=false&limit=100&offset=${page * 100}&order=volume24hr&ascending=false`,
      { timeoutMs: 30_000 }
    );
    if (!Array.isArray(rows) || rows.length === 0) break;
    out.push(...scanGammaPage(rows, now));
    if (rows.length < 100) break;
  }
  return out;
}

/** Buy one carry candidate for one opted-in paper session, through the ordinary trade plane. */
async function tradeCarry(ctx: EngineCtx, sessionId: bigint, idea: CarryIdea): Promise<string> {
  return sessionLock(sessionId.toString(), async () => {
    const s = ctx.conn.db.session.id.find(sessionId);
    if (!s || s.status !== 'running' || s.risk.strategy !== CARRY) return 'session not running carry';
    // carry holds to resolution with no stop: paper only until it has a record of its own
    if (s.mode !== 'paper') return 'carry is paper-only';
    const cid = idea.market.conditionId;
    const mine = [...ctx.conn.db.position.sessionId.filter(s.id)].filter(p => !p.closed);
    if (mine.some(p => p.conditionId === cid)) return 'already held';
    // "ceasefire holds through the 17th / 19th / 21st" is one bet: one carry per event
    const ev = idea.market.eventId;
    if (ev && mine.some(p => p.strategy === CARRY && ctx.hub.market(p.conditionId)?.eventId === ev)) return 'event already held';
    const resting = restingBuys(ctx, s.id);
    if (resting.byMarket.has(cid)) return 'order already working';
    await ctx.conn.reducers.upsertMarkets({ markets: [toMarketInput(idea.market)] });
    const m = ctx.hub.market(cid);
    if (!m) return 'market row missing';
    // fresh book: the scan's quote is a hint
    const book = await venueFor(cid).getBook(idea.market, idea.outcome);
    const asks = book.asks.filter(l => l.price <= DEFAULT_CARRY_LIMITS.maxPrice + 1e-9);
    const best = book.asks[0]?.price;
    if (best === undefined || book.bids.length === 0) return 'one-sided book';
    const fresh = screenCarry({ price: best, daysToResolution: idea.days, winProb: Math.min(0.999, best + config.structural.carryEdge), feeRate: m.feeRate, disputed: false, sports: false });
    if (!fresh.ok) return `fresh book: ${fresh.reasons.join('; ')}`;
    const acct = accountFor(ctx, s, cid);
    acct.cashUsd -= resting.usd;
    const risk = s.risk as RiskLimits;
    const blocked = preTradeReasons(acct, risk, { marketActive: m.active && !m.resolved, priceAgeSec: 0, spread: 0, haltAll: haltAll(ctx.conn), sessionRunning: true, isNewPosition: true });
    if (blocked.length) return blocked.join('; ');
    const open = mine.filter(p => p.strategy === CARRY).map(p => p.costUsd);
    const sizing = sizeCarry({ bankrollUsd: acct.equityUsd, openStakesUsd: open, cashUsd: acct.cashUsd, maxLossPct: Math.min(0.01, risk.maxPositionPct), maxTotalPct: risk.maxGrossExposurePct });
    if (!(sizing.stakeUsd > 0)) return `sizing: ${sizing.reason}`;
    const depth = asks.filter(l => l.price <= best + 0.005).reduce((sum, l) => sum + l.size, 0);
    const shares = Math.floor(Math.min(sizing.stakeUsd / (best + takerFee(m, 1, best)), 0.2 * depth));
    if (shares < (book.minOrderSize ?? m.minOrderSize)) return 'size under the minimum order';
    const decisionRef = `carry:${cid}:${s.id}`;
    const fill = await execute(ctx, {
      session: s,
      market: m,
      outcome: idea.outcome,
      side: 'BUY',
      size: shares,
      limitPrice: best + 0.005,
      orderType: 'FAK',
      postOnly: false,
      decisionRef,
      levels: asks,
      plan: { strategy: CARRY, targetPrice: 0, stopPrice: 0, timeStopMs: 0 },
      note: `carry ${(100 * fresh.yieldAnnual).toFixed(0)}%/yr over ${idea.days.toFixed(0)}d`,
    });
    if (fill.filled > 0) {
      ctx.activity({ sessionId: s.id, level: 'info', kind: 'trade', message: `PAPER carry BUY ${idea.outcome} ${fill.filled.toFixed(0)} @ ${fill.avgPrice.toFixed(3)} — ${m.question.slice(0, 90)}`, refId: decisionRef });
    }
    return fill.filled > 0 ? 'bought' : `not filled: ${fill.status}`;
  });
}

export const scanStructural: Handler = async ctx => {
  const cfg = config.structural;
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
  const carries = scanned
    .map(s => carryIdea(s, cfg.carryEdge))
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
        detail: JSON.stringify({ price: c.price, days: c.days, breakEvenProb: c.breakEvenProb, feeRate: c.market.feeRate }),
      })),
    ],
  });

  // ── paper carry for sessions that asked for it
  let bought = 0;
  const sessions = [...ctx.conn.db.session.iter()].filter(s => s.status === 'running' && s.mode === 'paper' && s.risk.strategy === CARRY);
  for (const s of sessions) {
    let mine = 0;
    for (const idea of carries.filter(c => c.ok)) {
      if (mine >= cfg.carryBuysPerScan) break;
      try {
        if ((await tradeCarry(ctx, s.id, idea)) === 'bought') {
          mine++;
          bought++;
        }
      } catch (err) {
        log.warn('carry trade failed', { market: idea.market.slug, err: String(err) });
      }
    }
  }
  return { result: { scanned: scanned.length, rewards: rewards.length, carries: carries.length, carryOk: carries.filter(c => c.ok).length, bought } };
};

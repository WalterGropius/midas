// The long-dated YES premium, forward. The backtest entered at midpoints; this
// writes down what NO really cost when a market first met the rule, and what a
// bid resting on that side would have caught.
//
//   premium-scan — every half hour: each market that newly meets the rule gets
//                  one `shadow_candidate` row (kind `premium`) from a fresh
//                  book, and one hypothetical NO bid at the best bid, placed
//                  once (`shadow_quote`, policy `premium-no`).
//   premium-bids — hourly: replays the venue's trade tape past those bids,
//                  marks fills, takes bids down, settles what has paid out.
//
// The candidates are scored by intel/shadow-candidates.ts. Shadow only: neither
// task can place an order, and nothing here is read by the trade path.
//
// The bids do not live in the streaming shadow book. They rest for weeks on
// hundreds of markets, and a quote there comes down whenever the stream has a
// gap. The venue's trade history has no gaps, so each pass replays a bid's
// whole life from its placement; the reducer only lets fills grow, which makes
// a repeated or interrupted pass harmless.
//
// Checked live on 2026-12-29: Gamma's keyset listing takes `start_date_min/max`
// next to the end dates; `/v2/trades` stamps whole seconds.
import {
  HELD_BID,
  initialQueueAhead,
  markout,
  PREMIUM_FORWARD,
  PREMIUM_RULE,
  premiumListed,
  premiumPriced,
  replayQuotes,
  type BookLevel,
  type YesPrint,
} from '@midas/core';
import type { ShadowCandidateInput, ShadowMarkoutInput, ShadowQuote, ShadowQuoteInput, ShadowQuoteUpdateInput, ShadowSettlementInput } from '@midas/stdb-bindings/types';
import { lifeHistory, toUnsettled, windowHistory } from '../backtest/history';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import type { Handler } from '../ledger/types';
import { logger } from '../log';
import { toYesPrint } from '../market/tape';
import type { Conn } from '../stdb';
import { fetchJson, limiter, retry, safeJson } from '../util/async';
import { input } from '../util/inputs';
import { msFromTs } from '../util/time';
import { venueFor, type VenueMarket } from '../venues';
import { fromGamma } from '../venues/polymarket';

const log = logger('premium');
const MIN = 60_000;
const DAY = 86_400_000;
export const PREMIUM = 'premium';

const candidateKey = (conditionId: string) => `${PREMIUM}:${conditionId}`;

/** What `shadow_candidate.detail` holds for this kind. */
export interface PremiumFound {
  yesBid: number;
  yesAsk: number;
  /** dollars of NO on offer within 1¢ and 3¢ of the best ask */
  depthOneCentUsd: number;
  depthThreeCentsUsd: number;
  feeRate: number;
  category: string;
  endMs: number;
  volumeUsd: number;
  ageDays: number;
  /** the held bid, as placed */
  bid: { price: number; size: number; queueAhead: number };
}

type Raw = Record<string, any>;
type Row = NonNullable<ReturnType<typeof toUnsettled>>;

/** Open markets of the right age and horizon, youngest first. */
async function listCandidates(nowMs: number): Promise<{ market: VenueMarket; facts: Row }[]> {
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');
  const base =
    `${config.polymarket.gammaUrl}/markets/keyset?closed=false&limit=100&include_tag=true&volume_num_min=${PREMIUM_FORWARD.minVolumeUsd}` +
    `&end_date_min=${iso(nowMs + PREMIUM_RULE.minDaysLeft * DAY)}&start_date_min=${iso(nowMs - PREMIUM_FORWARD.maxAgeDays * DAY)}&start_date_max=${iso(nowMs - PREMIUM_RULE.minAgeMs)}`;
  const out: { market: VenueMarket; facts: Row }[] = [];
  let cursor = '';
  for (;;) {
    const url = cursor ? `${base}&after_cursor=${encodeURIComponent(cursor)}` : base;
    const res = await retry(() => fetchJson<{ markets?: Raw[]; next_cursor?: string }>(url, { timeoutMs: 45_000 }), { label: 'gamma.premium' });
    const page = res.markets ?? [];
    for (const raw of page) {
      const market = fromGamma(raw);
      const facts = toUnsettled(raw, nowMs);
      if (!market?.active || !facts || premiumListed(facts, nowMs)) continue;
      // the listing's own quote saves a book request; the fresh book decides
      const mid = (market.bestBid + market.bestAsk) / 2;
      if (Number.isFinite(mid) && !premiumPriced(mid)) continue;
      out.push({ market, facts });
    }
    if (page.length < 100 || !res.next_cursor || res.next_cursor === cursor) break;
    cursor = res.next_cursor;
  }
  return out.sort((a, b) => b.facts.startMs - a.facts.startMs);
}

const depthUsd = (asks: BookLevel[], within: number) => asks.filter(l => l.price <= asks[0].price + within + 1e-9).reduce((s, l) => s + l.price * l.size, 0);

/** The row and the bid for one market, given its NO book at this moment. Undefined when the rule is not met or NO cannot be bought. */
export function foundPremium(market: VenueMarket, facts: Row, book: { bids: BookLevel[]; asks: BookLevel[] }, nowMs: number): { candidate: ShadowCandidateInput; quote: ShadowQuoteInput } | undefined {
  const bid = book.bids[0]?.price;
  const ask = book.asks[0]?.price;
  if (bid === undefined || ask === undefined || !(bid < ask)) return undefined;
  const mid = (bid + ask) / 2;
  if (!premiumPriced(1 - mid)) return undefined;
  const held = { price: bid, size: HELD_BID.notionalUsd / bid, queueAhead: initialQueueAhead(book.bids, bid) };
  const detail: PremiumFound = {
    yesBid: 1 - ask,
    yesAsk: 1 - bid,
    depthOneCentUsd: depthUsd(book.asks, 0.01),
    depthThreeCentsUsd: depthUsd(book.asks, 0.03),
    feeRate: market.feeRate,
    category: facts.category,
    endMs: facts.endMs,
    volumeUsd: facts.volumeUsd,
    ageDays: (nowMs - facts.startMs) / DAY,
    bid: held,
  };
  return {
    candidate: {
      key: candidateKey(market.conditionId),
      kind: PREMIUM,
      conditionId: market.conditionId,
      eventId: facts.event,
      grp: detail.ageDays <= 7 ? 'new' : 'up to 30 days old',
      outcome: 'NO',
      title: market.question,
      entryPrice: ask,
      midPrice: mid,
      feePerShare: market.feeRate * ask * (1 - ask),
      edgeUsd: 0,
      detail: JSON.stringify(detail),
    },
    quote: input<ShadowQuoteInput>({ ref: `${HELD_BID.policy}:${market.conditionId}`, policy: HELD_BID.policy, conditionId: market.conditionId, outcome: 'NO', side: 'BUY', ...held, eventId: facts.event }),
  };
}

export const premiumScan: Handler = async ctx => {
  const nowMs = Date.now();
  const known = new Set<string>();
  for (const c of ctx.conn.db.shadowCandidate.kind.filter(PREMIUM)) known.add(c.conditionId);
  const listed = await listCandidates(nowMs);
  const fresh = listed.filter(x => !known.has(x.market.conditionId));
  const gate = limiter(4);
  let noBook = 0;
  const found = await Promise.all(
    fresh.slice(0, config.premium.perScan).map(({ market, facts }) =>
      gate(async () => {
        try {
          const prices = new Set((await lifeHistory(facts.yesTokenId)).map(p => p.p));
          if (prices.size < PREMIUM_RULE.minPrices) return undefined;
          const hit = foundPremium(market, facts, await venueFor(market.conditionId).getBook(market, 'NO'), Date.now());
          if (!hit) noBook++;
          return hit;
        } catch (err) {
          log.warn('skipped', { market: market.conditionId.slice(0, 10), err: String(err).slice(0, 120) });
          return undefined;
        }
      })
    )
  );
  const hits = found.filter(x => x !== undefined);
  if (hits.length) {
    await ctx.conn.reducers.insertShadowCandidates({ rows: hits.map(h => h.candidate) });
    await ctx.conn.reducers.insertShadowQuotes({ quotes: hits.map(h => h.quote) });
  }
  return { result: { listed: listed.length, new: fresh.length, recorded: hits.length, unpriced: noBook } };
};

// ───────────────────────────── the held bids ─────────────────────────────

const TRADE_PAGES = 40;
/** minute prices are kept for a week; after that a missing markout stays missing */
const MARKOUT_DAYS = 6;

/** Taker trades of one market back to `sinceMs`, both tokens, in YES terms. */
async function tradesSince(market: VenueMarket, sinceMs: number, runMs: number): Promise<YesPrint[]> {
  // answers are cached 300 s by URL (measured 2026-12-21): the page size varies the URL between runs
  const limit = 1000 - (Math.floor(runMs / 1000) % 300);
  const base = `${config.polymarket.dataApiUrl}/v2/trades?condition=${market.conditionId}&limit=${limit}`;
  const out: YesPrint[] = [];
  let cursor = '';
  for (let page = 0; page < TRADE_PAGES; page++) {
    const res = await retry(
      () => fetchJson<{ data?: Raw[]; pagination?: { has_more?: boolean; next_cursor?: string | null } }>(cursor ? `${base}&cursor=${encodeURIComponent(cursor)}` : base, { timeoutMs: 30_000 }),
      { label: 'data.trades' }
    );
    const rows = res.data ?? [];
    for (const t of rows) {
      const outcome = t.token_id === market.yesTokenId ? 'YES' : t.token_id === market.noTokenId ? 'NO' : undefined;
      const tMs = Number(t.timestamp) * 1000;
      if (!outcome || !(tMs > sinceMs) || (t.side !== 'BUY' && t.side !== 'SELL')) continue;
      const { price, size, takerSide } = toYesPrint(market.conditionId, outcome, { price: Number(t.price), size: Number(t.size), side: t.side, tsMs: tMs });
      out.push({ tMs, price, size, takerSide });
    }
    cursor = res.pagination?.has_more && res.pagination.next_cursor ? String(res.pagination.next_cursor) : '';
    if (!cursor || Number(rows[rows.length - 1]?.timestamp) * 1000 <= sinceMs) return out;
  }
  // the missing trades are the oldest: the bid can only look less filled than it was
  log.warn('trade tape cut off', { market: market.conditionId.slice(0, 10), trades: out.length });
  return out;
}

/** Why a resting bid comes down now, or ''. */
export function heldBidOver(market: Pick<VenueMarket, 'active' | 'endDate' | 'bestBid' | 'bestAsk'>, placedMs: number, nowMs: number): string {
  if (!market.active) return 'market closed';
  if (nowMs - placedMs >= HELD_BID.maxDays * DAY) return `${HELD_BID.maxDays} days`;
  if (Date.parse(market.endDate) - nowMs < PREMIUM_RULE.minDaysLeft * DAY) return 'horizon';
  const mid = (market.bestBid + market.bestAsk) / 2;
  return Number.isFinite(mid) && !premiumPriced(mid) ? 'price' : '';
}

/** NO's midpoint `min` minutes after a fill, from minute prices of the YES token. */
function markoutAt(q: ShadowQuote, points: { tMs: number; p: number }[], fillMs: number, min: number): number | undefined {
  const due = fillMs + min * MIN;
  const last = points.filter(p => p.tMs <= due).pop();
  return last ? markout(q.price, 'BUY', 1 - last.p) : undefined;
}

function heldQuotes(conn: Conn): ShadowQuote[] {
  return [...conn.db.shadowQuote.iter()].filter(q => q.policy === HELD_BID.policy);
}

export async function tendHeldBids(ctx: EngineCtx, nowMs = Date.now()): Promise<{ open: number; filled: number; cancelled: number; marked: number; settled: number }> {
  const { conn } = ctx;
  const due = heldQuotes(conn).filter(q => q.status === 'open' || (q.filledAt && q.markoutThirtyMin === undefined && nowMs - msFromTs(q.filledAt) < MARKOUT_DAYS * DAY));
  const markets = new Map((due.length ? await venueFor(due[0].conditionId).getMarkets([...new Set(due.map(q => q.conditionId))]) : []).map(m => [m.conditionId, m]));
  const updates: ShadowQuoteUpdateInput[] = [];
  const scores: ShadowMarkoutInput[] = [];
  const gate = limiter(4);
  await Promise.all(
    due.map(q =>
      gate(async () => {
        const market = markets.get(q.conditionId);
        const placed = safeJson<Partial<PremiumFound>>(conn.db.shadowCandidate.key.find(candidateKey(q.conditionId))?.detail ?? '', {}).bid;
        if (!market || !placed) return;
        try {
          const placedMs = msFromTs(q.placedAt);
          // a bid that is down saw nothing after it came down
          const until = q.status === 'open' ? nowMs : msFromTs(q.updatedAt);
          const [p] = replayQuotes([{ ref: q.ref, outcome: 'NO', price: q.price, size: q.size, filledShares: 0, queueAhead: placed.queueAhead, placedMs }], await tradesSince(market, placedMs, nowMs), until);
          if (q.status === 'open') updates.push({ ref: q.ref, filledShares: p.filledShares, queueAhead: p.queueAhead, cancel: heldBidOver(market, placedMs, nowMs) !== '' });
          const fillMs = p.firstFillMs;
          // a little past the last horizon, so the minute it needs has been written
          if (fillMs === undefined || q.markoutThirtyMin !== undefined || nowMs < fillMs + 35 * MIN) return;
          const { points } = await windowHistory(market.yesTokenId, fillMs - 60 * MIN, fillMs + 31 * MIN);
          scores.push({ ref: q.ref, markoutOneMin: markoutAt(q, points, fillMs, 1), markoutFiveMin: markoutAt(q, points, fillMs, 5), markoutThirtyMin: markoutAt(q, points, fillMs, 30) });
        } catch (err) {
          log.warn('bid not replayed', { market: q.conditionId.slice(0, 10), err: String(err).slice(0, 120) });
        }
      })
    )
  );
  // fills first: a markout or a settlement of a quote without one is refused
  if (updates.length) await conn.reducers.updateShadowQuotes({ updates });
  if (scores.length) await conn.reducers.scoreShadowQuotes({ scores });
  const settlements: ShadowSettlementInput[] = [];
  for (const q of heldQuotes(conn)) {
    if (!(q.filledShares > 0) || q.settledPnlUsd !== undefined) continue;
    const payout = conn.db.shadowCandidate.key.find(candidateKey(q.conditionId))?.payout;
    if (payout !== undefined) settlements.push({ ref: q.ref, payout });
  }
  if (settlements.length) await conn.reducers.settleShadowQuotes({ settlements });
  return { open: updates.filter(u => !u.cancel).length, filled: updates.filter(u => u.filledShares > 0).length, cancelled: updates.filter(u => u.cancel).length, marked: scores.length, settled: settlements.length };
}

export const premiumBids: Handler = async ctx => ({ result: await tendHeldBids(ctx) });

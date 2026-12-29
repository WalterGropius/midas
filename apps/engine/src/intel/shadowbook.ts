// The shadow book: would quoting for liquidity rewards have made money?
//
// The structural scanner says what a quote would earn if nobody traded with
// it. This loop finds out what happens when they do. Every minute it keeps
// hypothetical two-sided quotes on the scanner's best markets, under several
// policies at once; fills them from the trades that really printed, behind the
// queue that was really there, and from offers that would have crossed them;
// samples the reward share against the real book; and marks what each fill was
// worth 1, 5 and 30 minutes later.
//
// It places no order of any kind, paper or live: it writes `shadow_quote` and
// `shadow_quote_day` and nothing else.
//
// Why it has its own stream: the hub's tape is handed to the paper executor
// and emptied by it, and covers only the markets a session watches, which are
// not the ones that pay the best rewards.
//
// Restarts: positions and day totals are rebuilt from the two tables every
// minute. What cannot be recovered is the tape while nobody listened, so
// quotes that were resting across a gap are taken down rather than guessed at,
// and the gap earns no rewards.
import {
  estimateReward,
  fastMove,
  initialQueueAhead,
  markAtBid,
  markout,
  planRewardQuotes,
  QUOTE_POLICIES,
  rebuildPosition,
  replayQuotes,
  summarizeShadow,
  type BookLevel,
  type BookMoment,
  type Outcome,
  type PolicyResult,
  type PricePoint,
  type QuotePolicy,
  type RestingQuote,
  type YesPrint,
} from '@midas/core';
import type {
  NewsItem,
  Opportunity,
  ShadowAccrualInput,
  ShadowMarkoutInput,
  ShadowQuote,
  ShadowQuoteDay,
  ShadowQuoteInput,
  ShadowQuoteUpdateInput,
} from '@midas/stdb-bindings/types';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import { logger } from '../log';
import { PrintTape, streamTokens } from '../market/tape';
import type { Conn } from '../stdb';
import { input } from '../util/inputs';
import { msFromTs } from '../util/time';
import { venueFor, type VenueMarket } from '../venues';
import { PolymarketStream } from '../venues/polymarket-stream';

const log = logger('shadow');

const MIN = 60_000;
const DAY_MIN = 1440;
/** a stream this quiet, over a dozen busy books, has lost its connection */
const SILENT_MS = 30_000;
const KEEP_MS = 40 * MIN;
const HORIZONS = [
  { min: 1, field: 'markoutOneMin' },
  { min: 5, field: 'markoutFiveMin' },
  { min: 30, field: 'markoutThirtyMin' },
] as const;
/** the horizon `shadow_quote_day.markoutUsd` adds up */
const DAY_HORIZON_MIN = 5;
/** how far the price must travel in how long for the pulling policy to stand aside, and how fast it reacts */
const FAST_WINDOW_MS = 2 * MIN;
const REACTION_MS = 1000;

const minuteOf = (ms: number) => Math.floor(ms / MIN);
const dayOf = (ms: number) => Math.floor(ms / (DAY_MIN * MIN));

export interface YesBook {
  /** best first */
  bids: BookLevel[];
  asks: BookLevel[];
}

/** Everything the book learns about the outside world, so a test can script it. */
export interface ShadowFeed {
  follow(markets: VenueMarket[]): void;
  /** since the last call: prints in YES terms, and the book each time its best prices changed */
  drain(conditionId: string): { prints: YesPrint[]; books: BookMoment[] };
  /** midpoints, oldest first */
  mids(conditionId: string): PricePoint[];
  book(conditionId: string): YesBook | undefined;
  /** since when nothing has been missed; undefined while blind */
  coveredSince(conditionId: string): number | undefined;
  close(): void;
}

/** levels kept of each side of a moment: a quote further out than this is not reached by one */
const DEPTH = 10;

/** The live feed: one socket carrying both tokens of every market in the book. */
class StreamFeed implements ShadowFeed {
  private tape = new PrintTape();
  private yesToken = new Map<string, string>();
  private prints = new Map<string, YesPrint[]>();
  private books = new Map<string, BookMoment[]>();
  private points = new Map<string, PricePoint[]>();
  private since = new Map<string, number>();
  private stream = new PolymarketStream(
    top => {
      const t = this.tape.tokenOf(top.tokenId);
      if (!t || t.outcome !== 'YES') return;
      if (!this.since.has(t.conditionId)) this.since.set(t.conditionId, top.tsMs);
      this.remember(t.conditionId, top.tsMs);
      const p = (top.bestBid + top.bestAsk) / 2;
      const list = this.points.get(t.conditionId) ?? [];
      if (!Number.isFinite(p) || list[list.length - 1]?.p === p) return;
      list.push({ tMs: top.tsMs, p });
      this.points.set(t.conditionId, list);
    },
    undefined,
    trade => {
      if (!this.tape.add(trade)) return;
      for (const { conditionId, tsMs, ...p } of this.tape.drain()) {
        const list = this.prints.get(conditionId) ?? [];
        list.push({ ...p, tMs: tsMs });
        this.prints.set(conditionId, list);
      }
    }
  );
  private remember(conditionId: string, tMs: number) {
    const now = this.book(conditionId);
    const bid = now?.bids[0]?.price;
    const ask = now?.asks[0]?.price;
    // a book that crosses itself has missed an update and would fill quotes that nobody hit
    if (!now || (bid !== undefined && ask !== undefined && bid >= ask)) return;
    const list = this.books.get(conditionId) ?? [];
    const last = list[list.length - 1];
    if (last && last.bids[0]?.price === bid && last.asks[0]?.price === ask) return;
    list.push({ tMs, bids: now.bids.slice(0, DEPTH), asks: now.asks.slice(0, DEPTH) });
    this.books.set(conditionId, list);
  }
  private watchdog = setInterval(() => {
    if (this.stream.lastMessageMs > 0 && Date.now() - this.stream.lastMessageMs > SILENT_MS) this.since.clear();
    this.stream.reconnectIfSilent(SILENT_MS);
  }, 5_000);

  follow(markets: VenueMarket[]) {
    this.tape = new PrintTape();
    for (const m of markets) this.tape.watch(m);
    this.yesToken = new Map(markets.map(m => [m.conditionId, m.yesTokenId]));
    for (const map of [this.prints, this.books, this.points, this.since]) for (const id of map.keys()) if (!this.yesToken.has(id)) map.delete(id);
    this.stream.setTokens(streamTokens(markets));
  }
  drain(conditionId: string) {
    const out = { prints: this.prints.get(conditionId) ?? [], books: this.books.get(conditionId) ?? [] };
    this.prints.delete(conditionId);
    this.books.delete(conditionId);
    return out;
  }
  mids(conditionId: string) {
    const list = this.points.get(conditionId) ?? [];
    // the last price before the cut is still the price at the cut
    while (list.length > 1 && list[1].tMs < Date.now() - KEEP_MS) list.shift();
    return list;
  }
  book(conditionId: string) {
    return this.stream.levels(this.yesToken.get(conditionId) ?? '');
  }
  coveredSince(conditionId: string) {
    return this.since.get(conditionId);
  }
  close() {
    clearInterval(this.watchdog);
    this.stream.close();
  }
}

/**
 * Markets to follow: those holding a position, those already quoted today (a
 * day row should cover a day, not whichever hour a market ranked high), then
 * the scanner's best until there are enough.
 */
export function chooseMarkets(opportunities: Pick<Opportunity, 'kind' | 'conditionId' | 'ok' | 'score'>[], days: Pick<ShadowQuoteDay, 'utcDay' | 'conditionId' | 'inventoryShares'>[], today: number, max: number): string[] {
  const latest = new Map<string, { utcDay: number; held: boolean }>();
  for (const d of days) {
    const e = latest.get(d.conditionId);
    const held = d.inventoryShares !== 0;
    if (!e || d.utcDay > e.utcDay) latest.set(d.conditionId, { utcDay: d.utcDay, held });
    else if (d.utcDay === e.utcDay) e.held ||= held;
  }
  const out = new Set<string>();
  for (const [id, e] of latest) if (e.held) out.add(id);
  for (const [id, e] of latest) if (e.utcDay === today) out.add(id);
  for (const o of [...opportunities].sort((a, b) => b.score - a.score)) if (o.kind === 'reward' && o.ok && out.size < max) out.add(o.conditionId);
  return [...out];
}

/**
 * Results so far, one line per policy. Shadow income: hypothetical, never part
 * of a track record. `events` names the event of markets the engine does not
 * otherwise track.
 */
export function shadowReport(conn: Conn, events: ReadonlyMap<string, string> = new Map()): PolicyResult[] {
  return summarizeShadow([...conn.db.shadowQuoteDay.iter()], id => events.get(id) ?? conn.db.market.conditionId.find(id)?.eventId);
}

export class ShadowBook {
  private markets = new Map<string, VenueMarket>();
  private marketsAt = 0;
  /** market → event, for the report; the tables have no column for it */
  private events = new Map<string, string>();
  private lastTickMs?: number;
  /** when a fill really printed; the table only knows when it was written down */
  private fillMs = new Map<string, number>();
  private pausedUntil = new Map<string, number>();
  private reportedHour = -1;

  constructor(
    private ctx: Pick<EngineCtx, 'conn'>,
    private feed: ShadowFeed = new StreamFeed(),
    private loadMarkets: (ids: string[]) => Promise<VenueMarket[]> = ids => venueFor(ids[0]).getMarkets(ids),
    private now: () => number = Date.now
  ) {}

  close() {
    this.feed.close();
  }

  private async refreshMarkets(now: number, today: number) {
    const db = this.ctx.conn.db;
    const ids = chooseMarkets([...db.opportunity.iter()], [...db.shadowQuoteDay.iter()], today, config.shadow.markets).filter(id => id.startsWith('0x'));
    const known = ids.every(id => this.markets.has(id)) && this.markets.size === ids.length;
    if (known && now - this.marketsAt < 10 * MIN) return;
    const rows = ids.length ? await this.loadMarkets(ids) : [];
    this.markets = new Map(rows.map(m => [m.conditionId, m]));
    this.marketsAt = now;
    for (const m of rows) this.events.set(m.conditionId, m.eventId);
    this.feed.follow(rows);
  }

  /** One minute of the book. */
  async tick() {
    const { conn } = this.ctx;
    const started = this.now();
    const today = dayOf(started);
    // from the start of the tick, which is what comes once a minute: loading markets takes time,
    // and could push a sample into a minute already counted or a day already closed
    const sampleMin = minuteOf(started);
    await this.refreshMarkets(started, today);
    const now = this.now();
    const from = this.lastTickMs;
    this.lastTickMs = now;

    const quotes = new Map<string, ShadowQuote[]>();
    for (const q of conn.db.shadowQuote.iter()) {
      if (q.status !== 'open' && q.filledShares === 0) continue;
      // held bids (intel/premium.ts) are not this book's to cancel or requote
      if (!QUOTE_POLICIES.some(p => p.id === q.policy)) continue;
      const k = `${q.policy}:${q.conditionId}`;
      quotes.set(k, [...(quotes.get(k) ?? []), q]);
    }
    const days = new Map<string, ShadowQuoteDay[]>();
    for (const d of conn.db.shadowQuoteDay.iter()) {
      const k = `${d.policy}:${d.conditionId}`;
      days.set(k, [...(days.get(k) ?? []), d]);
    }

    const scores: ShadowMarkoutInput[] = [];
    const updates: ShadowQuoteUpdateInput[] = [];
    const items: ShadowAccrualInput[] = [];
    const placed: ShadowQuoteInput[] = [];
    // two minutes before midnight everything comes down, so no quote's fills belong to two days
    const closing = sampleMin % DAY_MIN >= DAY_MIN - 2;

    // quotes on a market the book no longer follows have no tape
    for (const list of quotes.values()) for (const q of list) if (q.status === 'open' && !this.markets.has(q.conditionId)) updates.push({ ref: q.ref, filledShares: q.filledShares, queueAhead: q.queueAhead, cancel: true });

    for (const m of this.markets.values()) {
      const id = m.conditionId;
      const { prints, books } = this.feed.drain(id);
      const mids = this.feed.mids(id);
      const book = this.feed.book(id);
      const since = this.feed.coveredSince(id);
      const seen = from !== undefined && since !== undefined && since <= from;
      const bid = book?.bids[0]?.price;
      const ask = book?.asks[0]?.price;
      const mid = bid !== undefined && ask !== undefined && bid < ask ? (bid + ask) / 2 : undefined;
      const band = m.rewardsMaxSpread ?? 0;
      const pool = m.rewardsDailyRate ?? 0;
      const quotable = m.active && !closing && since !== undefined && mid !== undefined && band > 0 && pool > 0;

      const moved = from === undefined ? undefined : fastMove(mids, from, FAST_WINDOW_MS, Math.max(2 * m.tickSize, band / 3));
      if (moved !== undefined) this.pause(id, now + config.shadow.movePauseMin * MIN);
      const news = lastNews(conn.db.newsItem.iter(), id);
      if (news !== undefined) this.pause(id, news + config.shadow.newsPauseMin * MIN);
      const out = now < (this.pausedUntil.get(id) ?? 0);

      for (const policy of QUOTE_POLICIES) {
        const k = `${policy.id}:${id}`;
        const mine = quotes.get(k) ?? [];
        const rows = days.get(k) ?? [];
        const row = rows.find(d => d.utcDay === today);
        const open = mine.filter(q => q.status === 'open');

        // ── fills, from the prints since the last minute
        const until = policy.pull && moved !== undefined ? moved + REACTION_MS : Infinity;
        const progress = seen ? replayQuotes(open.map(resting), prints, until, books) : [];
        const after = new Map(progress.map(p => [p.ref, p]));
        for (const p of progress) if (p.firstFillMs !== undefined && !this.fillMs.has(p.ref)) this.fillMs.set(p.ref, p.firstFillMs);
        const filledOf = (q: ShadowQuote) => after.get(q.ref)?.filledShares ?? q.filledShares;

        // ── what earlier fills turned out to be worth
        let markoutUsd = 0;
        for (const q of mine) {
          if (q.filledShares === 0 || !q.filledAt) continue;
          const at = this.fillMs.get(q.ref) ?? msFromTs(q.filledAt);
          const score = { ref: q.ref, markoutOneMin: q.markoutOneMin, markoutFiveMin: q.markoutFiveMin, markoutThirtyMin: q.markoutThirtyMin };
          let fresh = false;
          for (const h of HORIZONS) {
            const due = at + h.min * MIN;
            if (score[h.field] !== undefined || due > now || since === undefined || since > due) continue;
            const p = priceAt(mids, due);
            if (p === undefined) continue;
            score[h.field] = markout(q.price, 'BUY', q.outcome === 'YES' ? p : 1 - p);
            fresh = true;
          }
          if (fresh) scores.push(score);
          if (score.markoutFiveMin !== undefined && dayOf(at + DAY_HORIZON_MIN * MIN) === today) markoutUsd += score.markoutFiveMin * q.filledShares;
        }

        // ── position, rebuilt from what is stored plus this minute
        const pos = rebuildPosition(
          mine.filter(q => filledOf(q) > 0).map(q => ({ utcDay: q.filledAt ? dayOf(msFromTs(q.filledAt)) : today, outcome: q.outcome as Outcome, price: q.price, shares: filledOf(q) })),
          rows,
          today
        );
        const accrue = (a: { minutes: number; rewardUsd: number; fillPnlUsd: number; inventoryShares: number; inventoryMarkUsd: number }) =>
          items.push({ ...a, policy: policy.id, conditionId: id, sampleMin, fillPnlUsd: a.fillPnlUsd - (row?.fillPnlUsd ?? 0), markoutUsd: markoutUsd - (row?.markoutUsd ?? 0) });

        if (m.resolvedYes !== undefined) {
          for (const q of open) updates.push({ ref: q.ref, filledShares: filledOf(q), queueAhead: q.queueAhead, cancel: true });
          // settled once: the row then shows no inventory, and tomorrow starts flat
          const heldBefore = row ? row.inventoryShares !== 0 : pos.net !== 0;
          if (heldBefore) {
            const payout = Math.abs(pos.net) * (pos.net > 0 ? m.resolvedYes : 1 - m.resolvedYes);
            accrue({ minutes: 0, rewardUsd: 0, fillPnlUsd: pos.realizedUsd + payout - pos.basisUsd, inventoryShares: 0, inventoryMarkUsd: 0 });
          }
          continue;
        }

        // ── this minute's reward: only quotes that rested through it, at the size that is left
        const pulled = policy.pull && out;
        const rested = seen && mid !== undefined && !pulled ? open.filter(q => q.size - filledOf(q) > 0) : [];
        const rewardUsd =
          rested.length && book && mid !== undefined
            ? estimateReward(
                rested.map(q => ({ token: q.outcome as Outcome, side: 'BUY' as const, price: q.price, size: q.size - filledOf(q) })),
                book,
                { mid, maxSpread: band, minSize: m.rewardsMinSize ?? 0, dailyPoolUsd: m.active ? pool : 0 }
              ).perMinuteUsd
            : 0;

        // ── where the quotes should be now
        const wanted = quotable && !pulled ? this.plan(policy, m, mid!, bid!, ask!, pos.net) : [];
        for (const q of open) {
          const left = q.size - filledOf(q);
          const w = wanted.find(x => x.token === q.outcome);
          // a quote that is where it should be keeps its place in the queue
          const keep = seen && w !== undefined && Math.abs(w.price - q.price) < 1e-9 && left > 0 && left >= (m.rewardsMinSize ?? 0);
          const p = after.get(q.ref);
          if (keep && !(p && (p.filledShares !== q.filledShares || p.queueAhead !== q.queueAhead))) {
            wanted.splice(wanted.indexOf(w!), 1);
            continue;
          }
          updates.push({ ref: q.ref, filledShares: filledOf(q), queueAhead: p?.queueAhead ?? q.queueAhead, cancel: !keep });
          if (keep) wanted.splice(wanted.indexOf(w!), 1);
        }
        for (const w of wanted) {
          const bids = w.token === 'YES' ? book!.bids : book!.asks.map(l => ({ price: 1 - l.price, size: l.size }));
          placed.push(input<ShadowQuoteInput>({ ref: `${policy.id}:${id}:${w.token}:${sampleMin}`, policy: policy.id, conditionId: id, outcome: w.token, side: 'BUY', price: w.price, size: w.size, queueAhead: initialQueueAhead(bids, w.price) }));
        }

        if (!rested.length && !row && pos.net === 0 && pos.realizedUsd === 0) continue;
        // no two-sided book: keep the last mark rather than invent one
        const markUsd = bid !== undefined && ask !== undefined ? markAtBid(pos, bid, ask, m.feeRate) : (row?.inventoryMarkUsd ?? 0);
        accrue({ minutes: rested.length ? 1 : 0, rewardUsd, fillPnlUsd: pos.realizedUsd, inventoryShares: pos.net, inventoryMarkUsd: markUsd });
      }
    }

    // Fills are written before the money they made: if the process dies in
    // between, the next minute finds the difference and books it.
    const r = conn.reducers;
    if (scores.length) await r.scoreShadowQuotes({ scores });
    if (updates.length) await r.updateShadowQuotes({ updates });
    if (items.length) await r.accrueShadowDays({ items });
    if (placed.length) await r.insertShadowQuotes({ quotes: placed });
    log.debug('minute', { markets: this.markets.size, updates: updates.length, placed: placed.length, scored: scores.length });
    await this.report(now);
  }

  private pause(id: string, untilMs: number) {
    this.pausedUntil.set(id, Math.max(this.pausedUntil.get(id) ?? 0, untilMs));
  }

  private plan(policy: QuotePolicy, m: VenueMarket, mid: number, bid: number, ask: number, net: number) {
    const p = planRewardQuotes({
      mid,
      tick: m.tickSize || 0.01,
      maxSpread: m.rewardsMaxSpread ?? 0,
      minSize: m.rewardsMinSize ?? 0,
      budgetPerSideUsd: config.shadow.budgetUsd,
      yesShares: Math.max(0, net),
      noShares: Math.max(0, -net),
      inventoryCapShares: Math.max(m.rewardsMinSize ?? 0, config.shadow.capUsd / Math.max(mid, 1 - mid)),
      distanceFrac: policy.distanceFrac,
      inventorySkew: policy.inventorySkew,
      bestBid: bid,
      bestAsk: ask,
    });
    return [p.yes, p.no].filter((q): q is NonNullable<typeof q> => q !== null);
  }

  private async report(now: number) {
    const hour = Math.floor(now / (60 * MIN));
    if (hour === this.reportedHour) return;
    this.reportedHour = hour;
    const { db } = this.ctx.conn;
    const unknown = [...new Set([...db.shadowQuoteDay.iter()].map(d => d.conditionId))].filter(id => !this.events.has(id) && !db.market.conditionId.find(id));
    if (unknown.length) {
      try {
        for (const m of await this.loadMarkets(unknown)) this.events.set(m.conditionId, m.eventId);
      } catch (err) {
        log.warn('events unknown; those markets count as separate', { markets: unknown.length, err: String(err) });
      }
    }
    for (const p of shadowReport(this.ctx.conn, this.events)) {
      log.info('shadow result (hypothetical)', {
        policy: p.policy,
        verdict: p.verdict,
        marketDays: p.marketDays.toFixed(2),
        markets: p.markets,
        events: p.events,
        reward: p.rewardUsd.toFixed(2),
        fills: p.fillPnlUsd.toFixed(2),
        mark: p.inventoryMarkUsd.toFixed(2),
        net: p.netUsd.toFixed(2),
        ...(p.netPerMarketDay === undefined ? {} : { perMarketDay: `${p.netPerMarketDay.toFixed(2)} [${p.low!.toFixed(2)}, ${p.high!.toFixed(2)}]` }),
      });
    }
  }
}

function resting(q: ShadowQuote): RestingQuote {
  return { ref: q.ref, outcome: q.outcome as Outcome, price: q.price, size: q.size, filledShares: q.filledShares, queueAhead: q.queueAhead, placedMs: msFromTs(q.placedAt) };
}

function priceAt(points: PricePoint[], tMs: number): number | undefined {
  let p: number | undefined;
  for (const x of points) {
    if (x.tMs > tMs) break;
    p = x.p;
  }
  return p;
}

function lastNews(items: Iterable<NewsItem>, conditionId: string): number | undefined {
  let last: number | undefined;
  for (const n of items) if (n.marketIds.includes(conditionId)) last = Math.max(last ?? 0, msFromTs(n.ingestedAt));
  return last;
}

// Order execution and bookkeeping.
//
// Paper mode walks the real order book (fresh from the venue), pays the real
// taker fee (shares × rate × p × (1 − p)) and fills resting maker orders from
// the public trade tape, behind the size that was queued ahead of them. Live
// mode records the order, sends it to the venue and books the venue's own trade
// records (trade/reconcile.ts), now or whenever they arrive; it places resting
// orders only while trade/resting.ts finds nothing against them.
// Positions, cash and PnL are kept in SpacetimeDB either way.
import { printForOutcome } from '../market/tape';
import { fillRestingBuy, initialQueueAhead, type BookLevel, type ExitReason } from '@midas/core';
import type { FillInput, Market, OrderInput, Position, Session } from '@midas/stdb-bindings/types';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import { logger } from '../log';
import { input } from '../util/inputs';
import { ref } from '../util/time';
import { polymarket, venueFor, type OrderType } from '../venues';
import { polymarketLive, type LiveAck } from '../venues/polymarket';
import { rowToVenueMarket } from '../market/hub';
import { leaseProblem } from './lease';
import { readiness } from './readiness';
import { reconcilerFor } from './reconcile';
import { reflexBlock } from './reflex-gate';
import { restingBlock } from './resting';

const log = logger('exec');

export function takerFee(market: Market, shares: number, price: number): number {
  return Math.round(shares * market.feeRate * price * (1 - price) * 1e5) / 1e5;
}

export interface ExitPlan {
  strategy: string;
  targetPrice: number;
  stopPrice: number;
  timeStopMs: number;
}

export interface OrderRequest {
  session: Session;
  market: Market;
  outcome: 'YES' | 'NO';
  side: 'BUY' | 'SELL';
  /** shares */
  size: number;
  /** worst acceptable price (BUY: max, SELL: min) */
  limitPrice: number;
  orderType: OrderType;
  postOnly: boolean;
  decisionRef: string;
  levels: BookLevel[];
  /** the outcome's own bids, so a resting BUY knows the queue it joins */
  bids?: BookLevel[];
  plan?: ExitPlan;
  /** which path decided on an entry: 'reflex' (one headline) or 'signal' */
  origin?: 'reflex' | 'signal';
  /** the price it was decided against, for the journal; default: the best level of the book it was sized on */
  refPrice?: number;
  exitReason?: ExitReason;
  note: string;
}

export function openPosition(ctx: EngineCtx, sessionId: bigint, conditionId: string, outcome: string): Position | undefined {
  for (const p of ctx.conn.db.position.sessionId.filter(sessionId)) {
    if (!p.closed && p.conditionId === conditionId && p.outcome === outcome) return p;
  }
  return undefined;
}

/**
 * Is live trading allowed for this session right now? Returns the blocking
 * reason. The gates guard new risk: a SELL only ever reduces a position that
 * already exists (execute caps it at the shares held), so it needs working
 * credentials and nothing else. Revoking approval, a readiness flip or the
 * env flag must stop buying — never strand a position without its stop.
 */
export function liveBlock(ctx: EngineCtx, s: Session, side: 'BUY' | 'SELL' = 'BUY'): string | undefined {
  if (!config.live.privateKey) return 'POLYMARKET_PRIVATE_KEY is not set';
  // proxy, safe and deposit wallets (signature types 1–3) trade from the funder address
  if (config.live.signatureType !== 0 && !config.live.funder) return `POLYMARKET_FUNDER is not set (required for signature type ${config.live.signatureType})`;
  if (side === 'SELL') return undefined;
  if (!config.live.enabled) return 'MIDAS_LIVE_TRADING is off';
  if (!s.liveApproved) return 'session not approved for live trading';
  if (s.bankrollUsd > config.live.maxSessionBankrollUsd) return `bankroll above MIDAS_LIVE_MAX_BANKROLL_USD (${config.live.maxSessionBankrollUsd})`;
  if (config.live.requireReadiness) {
    const r = readiness(ctx.conn);
    if (!r.ready) return `not ready for live: ${r.reasons.join('; ')}`;
  }
  return undefined;
}

interface FillResult {
  filled: number;
  avgPrice: number;
  fee: number;
  status: string;
  externalId: string;
  error?: string;
}

/** For the journal only; nothing is priced from it. */
const decidedAt = (req: OrderRequest) => req.refPrice ?? req.levels[0]?.price;

function paperFill(req: OrderRequest): FillResult {
  if (req.postOnly) return { filled: 0, avgPrice: 0, fee: 0, status: 'open', externalId: '' };
  if (req.side === 'BUY') {
    const capped = req.levels.filter(l => l.price <= req.limitPrice + 1e-9);
    let remaining = req.size;
    let cost = 0;
    let fee = 0;
    for (const l of capped) {
      if (remaining <= 1e-9) break;
      const take = Math.min(l.size, remaining);
      cost += take * l.price;
      fee += takerFee(req.market, take, l.price);
      remaining -= take;
    }
    const filled = req.size - remaining;
    return { filled, avgPrice: filled > 0 ? cost / filled : 0, fee, status: filled >= req.size - 1e-6 ? 'filled' : filled > 0 ? 'partial' : 'cancelled', externalId: '' };
  }
  // SELL into bids (best first)
  let remaining = req.size;
  let proceeds = 0;
  let fee = 0;
  for (const l of req.levels.filter(l => l.price >= req.limitPrice - 1e-9)) {
    if (remaining <= 1e-9) break;
    const take = Math.min(l.size, remaining);
    proceeds += take * l.price;
    fee += takerFee(req.market, take, l.price);
    remaining -= take;
  }
  const filled = req.size - remaining;
  return { filled, avgPrice: filled > 0 ? proceeds / filled : 0, fee, status: filled >= req.size - 1e-6 ? 'filled' : filled > 0 ? 'partial' : 'cancelled', externalId: '' };
}

/** Would this order stay on the book if nothing matches it now? */
const rests = (req: Pick<OrderRequest, 'postOnly' | 'orderType'>) => req.postOnly || req.orderType === 'GTC' || req.orderType === 'GTD';

/** Shares of a position that live SELL orders may already have sold, but whose fills are not booked yet. */
function sellsInFlight(ctx: EngineCtx, req: OrderRequest): number {
  let n = 0;
  for (const o of ctx.conn.db.tradeOrder.sessionId.filter(req.session.id)) {
    if (o.status === 'open' && o.mode === 'live' && o.side === 'SELL' && o.conditionId === req.market.conditionId && o.outcome === req.outcome) n += Math.max(0, o.size - o.filledSize);
  }
  return n;
}

/**
 * One order on Polymarket. The row is written before the order is sent, so a
 * crash or a lost answer leaves a trace that reconciliation can follow, and its
 * 'open' status keeps the cash reserved until the outcome is known.
 *
 * A resting order is always post-only, and carries its own end: should the
 * engine die, the venue takes it down when it would have been pulled anyway.
 */
async function executeLive(ctx: EngineCtx, req: OrderRequest): Promise<FillResult> {
  const vm = rowToVenueMarket(req.market);
  const tokenId = req.outcome === 'YES' ? vm.yesTokenId : vm.noTokenId;
  const nothing = { filled: 0, avgPrice: 0, fee: 0, externalId: '' };
  const wanted = req.side === 'BUY' ? Math.min(req.size, config.live.maxOrderUsd / Math.max(0.01, req.limitPrice)) : req.size - sellsInFlight(ctx, req);
  // the venue takes two decimals; rounding up would sell shares we do not have
  const size = Math.floor(wanted * 100 + 1e-6) / 100;
  if (!(size > 0)) return { ...nothing, status: 'rejected', error: req.side === 'SELL' ? 'nothing left to sell: earlier sells are still settling' : 'order too small' };
  const row = input<OrderInput>({
    ref: ref('ord'),
    sessionId: req.session.id,
    decisionRef: req.decisionRef,
    conditionId: req.market.conditionId,
    tokenId,
    outcome: req.outcome,
    side: req.side,
    price: req.limitPrice,
    size,
    status: 'open',
    mode: 'live',
    externalId: '',
    filledSize: 0,
    avgFillPrice: 0,
    feeUsd: 0,
    note: req.note.slice(0, 500),
    strategy: req.plan?.strategy ?? '',
    targetPrice: req.plan?.targetPrice ?? 0,
    stopPrice: req.plan?.stopPrice ?? 0,
    timeStopMicros: BigInt(Math.round(req.plan?.timeStopMs ?? 0)) * 1000n,
    queueAhead: 0,
    origin: req.origin,
    refPrice: decidedAt(req),
    exitReason: req.exitReason,
  });
  const reconciler = reconcilerFor(ctx, polymarketLive);
  await ctx.conn.reducers.upsertOrders({ orders: [row] });
  // our own bid must not catch our own exit, nor buy the position back after it;
  // the row is there first, so a second exit does not sell the same shares meanwhile
  if (req.side === 'SELL') await reconciler.pullBuys(row);
  const resting = rests(req);
  const ack: LiveAck = await polymarket.placeOrder({
    market: vm,
    outcome: req.outcome,
    tokenId,
    side: req.side,
    price: req.limitPrice,
    size,
    ...(resting ? { orderType: 'GTD', postOnly: true, expiresAtMs: Date.now() + RESTING_MAX_AGE_MIN * 60_000 } : { orderType: req.orderType, postOnly: false }),
  });
  const note = (ack.error ? `${req.note} | ${ack.error}` : req.note).slice(0, 500);
  if (!ack.ok) {
    const status = ack.unknown ? 'open' : 'rejected';
    log.warn(ack.unknown ? 'live order sent, outcome unknown' : 'live order rejected', { market: req.market.slug, err: ack.error });
    await ctx.conn.reducers.upsertOrders({ orders: [{ ...row, status, note }] });
    return { ...nothing, status, error: ack.error };
  }
  await ctx.conn.reducers.upsertOrders({ orders: [{ ...row, externalId: ack.externalId, note }] });
  // a resting order has nothing to wait for: its fills come with later passes
  const { order, booked } = await reconciler.follow(row.ref, resting ? [0] : undefined);
  return { filled: booked.shares, avgPrice: booked.shares > 0 ? booked.notional / booked.shares : 0, fee: booked.fee, status: order?.status ?? 'open', externalId: ack.externalId };
}

/** Other venues report the whole fill in their answer. */
async function liveFill(ctx: EngineCtx, req: OrderRequest): Promise<FillResult> {
  const venue = venueFor(req.market.conditionId);
  const vm = rowToVenueMarket(req.market);
  const tokenId = req.outcome === 'YES' ? vm.yesTokenId : vm.noTokenId;
  const cappedSize = req.side === 'BUY' ? Math.min(req.size, config.live.maxOrderUsd / Math.max(0.01, req.limitPrice)) : req.size;
  const ack = await venue.placeOrder({
    market: vm,
    outcome: req.outcome,
    tokenId,
    side: req.side,
    price: req.limitPrice,
    size: cappedSize,
    orderType: req.orderType,
    postOnly: req.postOnly,
  });
  if (!ack.ok) log.warn('live order rejected', { market: req.market.slug, err: ack.error });
  return {
    filled: ack.filledSize,
    avgPrice: ack.avgPrice,
    fee: ack.filledSize > 0 && !req.postOnly ? takerFee(req.market, ack.filledSize, ack.avgPrice) : 0,
    status: ack.status,
    externalId: ack.externalId,
    error: ack.error,
  };
}

/** Place (or simulate) an order and update order, position and cash. */
export async function execute(ctx: EngineCtx, req0: OrderRequest): Promise<FillResult> {
  let req = req0;
  const rejected = (error: string): FillResult => ({ filled: 0, avgPrice: 0, fee: 0, status: 'rejected', externalId: '', error });
  const live = req.session.mode === 'live';
  if (req.side === 'SELL') {
    // reduce-only: never sell more than the position holds
    const held = openPosition(ctx, req.session.id, req.market.conditionId, req.outcome)?.shares ?? 0;
    if (!(held > 0)) return rejected('no position to sell');
    if (req.size > held) req = { ...req, size: held };
  }
  if (req.side === 'BUY') {
    // the sizing behind this order is only good while no other worker can size too
    const lost = leaseProblem();
    if (lost) return rejected(lost);
  }
  if (live) {
    const block = liveBlock(ctx, req.session, req.side) ?? (req.side === 'BUY' && req.origin === 'reflex' ? reflexBlock(ctx.conn) : undefined);
    if (block) return rejected(block);
    if (rests(req)) {
      const why = restingBlock(ctx, req.market.conditionId);
      if (why) return rejected(why);
    }
    if (venueFor(req.market.conditionId).id === polymarket.id) return executeLive(ctx, req);
  }
  const fill = live ? await liveFill(ctx, req) : paperFill(req);
  const resting = fill.status === 'open';
  const orderRef = ref('ord');
  await ctx.conn.reducers.upsertOrders({
    orders: [
      input<OrderInput>({
        ref: orderRef,
        sessionId: req.session.id,
        decisionRef: req.decisionRef,
        conditionId: req.market.conditionId,
        tokenId: req.outcome === 'YES' ? req.market.yesTokenId : req.market.noTokenId,
        outcome: req.outcome,
        side: req.side,
        price: req.limitPrice,
        size: req.size,
        status: fill.status,
        mode: req.session.mode,
        externalId: fill.externalId,
        filledSize: fill.filled,
        avgFillPrice: fill.avgPrice,
        feeUsd: fill.fee,
        note: (fill.error ? `${req.note} | ${fill.error}` : req.note).slice(0, 500),
        strategy: req.plan?.strategy ?? '',
        targetPrice: req.plan?.targetPrice ?? 0,
        stopPrice: req.plan?.stopPrice ?? 0,
        timeStopMicros: BigInt(Math.round(req.plan?.timeStopMs ?? 0)) * 1000n,
        queueAhead: resting && req.side === 'BUY' ? initialQueueAhead(req.bids ?? [], req.limitPrice) : 0,
        origin: req.origin,
        refPrice: decidedAt(req),
        exitReason: req.exitReason,
      }),
    ],
  });
  if (fill.filled > 0) await book(ctx, req, fill);
  return fill;
}

/**
 * Apply a fill to position + session cash (the same ledger for paper and live).
 * The arithmetic runs inside the `bookFill` reducer so concurrent workers
 * cannot overwrite each other's cash or share counts.
 */
export async function book(ctx: EngineCtx, req: Pick<OrderRequest, 'session' | 'market' | 'outcome' | 'side' | 'plan' | 'origin'>, fill: { filled: number; avgPrice: number; fee: number }) {
  await ctx.conn.reducers.bookFill({
    fill: input<FillInput>({
      sessionId: req.session.id,
      conditionId: req.market.conditionId,
      outcome: req.outcome,
      side: req.side,
      shares: fill.filled,
      price: fill.avgPrice,
      fee: fill.fee,
      strategy: req.plan?.strategy ?? '',
      targetPrice: req.plan?.targetPrice ?? 0,
      stopPrice: req.plan?.stopPrice ?? 0,
      timeStopMicros: BigInt(Math.round(req.plan?.timeStopMs ?? 0)) * 1000n,
      origin: req.origin,
    }),
  });
}

/** How long a resting order works before it is pulled, on paper and live. */
export const RESTING_MAX_AGE_MIN = 360;

/**
 * Paper resting orders. A bid fills from the trade tape — a taker selling at
 * its price, after the size queued ahead has traded — or outright when the
 * opposite quote crosses it. Filling on the cross alone would record only the
 * fills where the market ran through the order, and none of the ordinary ones.
 */
export async function simulateRestingOrders(ctx: EngineCtx) {
  const now = Date.now();
  const tape = new Map<string, { price: number; size: number; takerSide: 'BUY' | 'SELL' }[]>();
  for (const t of ctx.hub.drainPrints()) {
    const list = tape.get(t.conditionId) ?? [];
    list.push(t);
    tape.set(t.conditionId, list);
  }
  for (const o of [...ctx.conn.db.tradeOrder.iter()]) {
    if (o.status !== 'open' || o.mode !== 'paper') continue;
    const s = ctx.conn.db.session.id.find(o.sessionId);
    const m = ctx.hub.market(o.conditionId);
    if (!s || !m) continue;
    const cancel = (why: string) => ctx.conn.reducers.upsertOrders({ orders: [{ ...o, status: 'cancelled', note: `${o.note} | ${why}`.slice(0, 500) }] });
    const ageMin = (now - Number(o.createdAt.microsSinceUnixEpoch / 1000n)) / 60_000;
    if (ageMin > RESTING_MAX_AGE_MIN || s.status !== 'running' || !m.active || m.resolved) {
      await cancel(s.status !== 'running' ? `session ${s.status}` : 'expired');
      continue;
    }
    const remaining = o.size - o.filledSize;
    let fill = 0;
    let queueAhead = o.queueAhead;
    if (o.side === 'BUY') {
      for (const t of tape.get(o.conditionId) ?? []) {
        const print = printForOutcome(o.outcome as 'YES' | 'NO', t);
        const r = fillRestingBuy({ price: o.price, remaining: remaining - fill, queueAhead }, print);
        fill += r.fill;
        queueAhead = r.queueAhead;
      }
    }
    const px = ctx.hub.fresh(o.conditionId, now) ? ctx.hub.price(o.conditionId) : undefined;
    if (px) {
      const ask = o.outcome === 'YES' ? px.ask : 1 - px.bid;
      const bid = o.outcome === 'YES' ? px.bid : 1 - px.ask;
      if (o.side === 'BUY' ? ask <= o.price + 1e-9 : bid >= o.price - 1e-9) fill = remaining;
    }
    if (fill <= 1e-9) {
      if (queueAhead !== o.queueAhead) await ctx.conn.reducers.upsertOrders({ orders: [{ ...o, queueAhead }] });
      continue;
    }
    const plan = o.strategy ? { strategy: o.strategy, targetPrice: o.targetPrice, stopPrice: o.stopPrice, timeStopMs: Number(o.timeStopMicros / 1000n) } : undefined;
    try {
      // the reducer checks cash: an order the session can no longer pay for is pulled, not filled
      await book(ctx, { session: s, market: m, outcome: o.outcome as 'YES' | 'NO', side: o.side as 'BUY' | 'SELL', plan, origin: (o.origin || undefined) as 'reflex' | 'signal' | undefined }, { filled: fill, avgPrice: o.price, fee: 0 });
    } catch (err) {
      await cancel(`fill refused: ${String(err).slice(0, 120)}`);
      continue;
    }
    const filledSize = o.filledSize + fill;
    const done = o.size - filledSize <= 1e-6;
    await ctx.conn.reducers.upsertOrders({
      orders: [{ ...o, status: done ? 'filled' : 'open', filledSize, avgFillPrice: o.price, feeUsd: 0, queueAhead }],
    });
    ctx.activity({ sessionId: s.id, level: 'info', kind: 'fill', message: `maker fill ${o.side} ${fill.toFixed(1)} ${o.outcome} @ ${o.price.toFixed(3)} — ${m.question.slice(0, 80)}`, refId: o.ref });
  }
}

// Paper fills for resting orders, driven by trade prints.
//
// Filling a resting bid only when the opposite quote crosses it records
// nothing but the fills where the market moved through us — the adverse ones.
// A real resting order also fills when a taker sells into its price level
// after the size queued ahead has traded. This model replays that from the
// public trade tape, and `markout` then says what each fill was worth a
// little later, which is the measure of adverse selection that liquidity
// rewards have to beat.
//
// Limits: cancels ahead of us are invisible on the tape, so the queue only
// shrinks by trades (a conservative fill rate), and our own order is assumed
// not to change what takers do.
import type { BookLevel } from './kelly';

const EPS = 1e-9;

/** A resting BUY of one outcome token, in that token's price space. */
export interface RestingBuy {
  price: number;
  remaining: number;
  /** shares at our price that were resting before us */
  queueAhead: number;
}

/** A trade print for the same outcome token. */
export interface TradePrint {
  price: number;
  size: number;
  takerSide: 'BUY' | 'SELL';
}

export interface MakerFill {
  /** shares filled, at the order's own price */
  fill: number;
  /** queue left ahead of the order after this print */
  queueAhead: number;
}

const amount = (x: number) => (Number.isFinite(x) && x > 0 ? x : 0);

/** Size resting at our price when the order is placed: all of it is ahead of us. */
export function initialQueueAhead(bids: BookLevel[], price: number): number {
  if (!Number.isFinite(price)) return 0;
  return bids.reduce((sum, l) => (Math.abs(l.price - price) < EPS ? sum + amount(l.size) : sum), 0);
}

export function fillRestingBuy(order: RestingBuy, print: TradePrint): MakerFill {
  const queueAhead = amount(order.queueAhead);
  const remaining = amount(order.remaining);
  const size = amount(print.size);
  const valid = Number.isFinite(order.price) && Number.isFinite(print.price);
  // a taker BUY lifts asks, and a SELL above our price trades with better bids
  if (!valid || print.takerSide !== 'SELL' || size === 0 || print.price > order.price + EPS) {
    return { fill: 0, queueAhead };
  }
  if (print.price < order.price - EPS) {
    // Price priority: a sale below our bid would have reached us first, and it
    // means everything at our level has traded.
    return { fill: Math.min(size, remaining), queueAhead: 0 };
  }
  const consumed = Math.min(queueAhead, size);
  return { fill: Math.min(size - consumed, remaining), queueAhead: queueAhead - consumed };
}

/**
 * Signed value per share of a fill, marked at the midpoint some horizon
 * later: positive when the price moved our way, negative when we were picked
 * off. Both prices are for the token that traded.
 */
export function markout(fillPrice: number, side: 'BUY' | 'SELL', midLater: number): number {
  if (!Number.isFinite(fillPrice) || !Number.isFinite(midLater)) return 0;
  return side === 'BUY' ? midLater - fillPrice : fillPrice - midLater;
}

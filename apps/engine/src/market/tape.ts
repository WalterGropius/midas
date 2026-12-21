// The trade tape in YES terms, from both tokens of a market.
//
// A Polymarket trade prints once, on the token the taker traded. Measured on
// 2026-12-21: of 155 public trades in Yes/No markets 40% (±8) printed on the NO
// token, and across all two-outcome markets 52% of 994 printed on the second
// token. A tape built from the YES token alone therefore misses about half
// the flow, and paper resting orders fill too rarely. This module takes prints
// from either token and restates them as YES prints: buying NO at q is selling
// YES at 1 − q.
//
// The venue was not seen to repeat one trade on both tokens (0 of 1,000), but
// a repeat would double a paper fill, so a print that mirrors one already
// taken from the opposite token — same market, venue time, size and YES-terms
// price and side — is dropped. Two equal prints on the same token are two trades.
import type { StreamTrade } from '../venues/polymarket-stream';

/** A trade in YES terms: the tape paper maker fills are replayed from. */
export interface Print {
  conditionId: string;
  /** YES price */
  price: number;
  size: number;
  /** what the taker did with YES */
  takerSide: 'BUY' | 'SELL';
  /** venue time of the trade */
  tsMs: number;
}

export type Outcome = 'YES' | 'NO';

/** Restate a print on one outcome token as a YES print. */
export function toYesPrint(conditionId: string, outcome: Outcome, t: Pick<StreamTrade, 'price' | 'size' | 'side' | 'tsMs'>): Print {
  if (outcome === 'YES') return { conditionId, price: t.price, size: t.size, takerSide: t.side, tsMs: t.tsMs };
  return { conditionId, price: 1 - t.price, size: t.size, takerSide: t.side === 'BUY' ? 'SELL' : 'BUY', tsMs: t.tsMs };
}

/** A YES print restated for the token a resting order is in. */
export function printForOutcome<T extends { price: number; size: number; takerSide: 'BUY' | 'SELL' }>(outcome: Outcome, t: T): { price: number; size: number; takerSide: 'BUY' | 'SELL' } {
  // the tape is in YES terms: a YES buyer is the taker who sells NO at 1 − p
  return outcome === 'YES' ? t : { price: 1 - t.price, size: t.size, takerSide: t.takerSide === 'BUY' ? 'SELL' : 'BUY' };
}

/** Both tokens of each market, for the stream subscription. */
export function streamTokens(markets: { yesTokenId: string; noTokenId: string }[]): string[] {
  const ids = new Set<string>();
  for (const m of markets) {
    if (m.yesTokenId) ids.add(m.yesTokenId);
    if (m.noTokenId) ids.add(m.noTokenId);
  }
  return [...ids];
}

const MAX_PRINTS = 5000;
const SEEN_MAX = 4000;

export class PrintTape {
  private tokens = new Map<string, { conditionId: string; outcome: Outcome }>();
  private prints: Print[] = [];
  /** mirror key → how many prints each token has shown for it */
  private seen = new Map<string, { YES: number; NO: number }>();

  watch(m: { conditionId: string; yesTokenId: string; noTokenId: string }) {
    if (m.yesTokenId) this.tokens.set(m.yesTokenId, { conditionId: m.conditionId, outcome: 'YES' });
    // venues without a second token repeat the first id: that one stays YES
    if (m.noTokenId && m.noTokenId !== m.yesTokenId) this.tokens.set(m.noTokenId, { conditionId: m.conditionId, outcome: 'NO' });
  }

  tokenOf(tokenId: string) {
    return this.tokens.get(tokenId);
  }

  /** Take one stream trade; false when it is unknown or a mirror of one already taken. */
  add(t: StreamTrade): boolean {
    const tok = this.tokens.get(t.tokenId);
    if (!tok) return false;
    const p = toYesPrint(tok.conditionId, tok.outcome, t);
    if (!(p.price > 0 && p.price < 1) || !(p.size > 0)) return false;
    const key = `${p.conditionId}|${p.tsMs}|${p.price.toFixed(6)}|${p.size}|${p.takerSide}|${t.txHash ?? ''}`;
    const n = this.seen.get(key) ?? { YES: 0, NO: 0 };
    n[tok.outcome] += 1;
    this.seen.set(key, n);
    if (this.seen.size > SEEN_MAX) for (const k of this.seen.keys()) {
      this.seen.delete(k);
      if (this.seen.size <= SEEN_MAX / 2) break;
    }
    const other = tok.outcome === 'YES' ? n.NO : n.YES;
    if (n[tok.outcome] <= other) return false;
    this.prints.push(p);
    if (this.prints.length > MAX_PRINTS) this.prints.splice(0, this.prints.length - MAX_PRINTS);
    return true;
  }

  /** Hand over the prints seen since the last call. */
  drain(): Print[] {
    return this.prints.splice(0, this.prints.length);
  }
}

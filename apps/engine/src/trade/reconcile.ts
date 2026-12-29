// Live fills, read back from the venue. The answer to "place order" is not a
// fill report: the match can come later, in pieces, or while the engine is
// down. So positions and cash move only on the venue's own trade records, each
// booked exactly once under the key `<tradeId>:<orderId>` (the reducer drops a
// key it already has). The user channel makes that fast, a polling pass makes
// it certain, and both go through the same code.
//
// Whatever cannot be explained is never guessed: the session is paused with
// the reason, which stops new risk and leaves its exits working.
//
// Every comparison is counted (reconcile_day): days without a mismatch are one
// of the conditions for live orders that rest on the book (trade/resting.ts).
// Such an order is also looked after here. It is pulled when it is too old or
// when anything that allowed it no longer holds.
import type { FillInput, TradeOrder } from '@midas/stdb-bindings/types';
import { config } from '../config';
import type { EngineCtx } from '../ctx';
import { logger } from '../log';
import { haltAll } from '../stdb';
import { every, keyedMutex, sleep, withTimeout } from '../util/async';
import { input } from '../util/inputs';
import { msFromTs } from '../util/time';
import { venueFor } from '../venues';
import { liveBlock, RESTING_MAX_AGE_MIN, takerFee } from './executor';
import { restingBlock } from './resting';

const log = logger('reconcile');

export interface LiveClientStatus {
  state: 'idle' | 'connecting' | 'ready' | 'failed';
  /** why the last start failed */
  error: string;
  failures: number;
}

export interface VenueFill {
  /** the venue's id of the order this fill belongs to */
  orderId: string;
  /** makers pay no fee */
  maker: boolean;
  /** a maker's own token and side, which need not be the taker's */
  tokenId?: string;
  side?: 'BUY' | 'SELL';
  /** a maker fill of our wallet; undefined when the source does not say */
  own?: boolean;
  legs: { shares: number; price: number }[];
}

export interface VenueTrade {
  id: string;
  /** the taker's token and side */
  tokenId: string;
  side: 'BUY' | 'SELL';
  /** will never settle on chain */
  failed: boolean;
  tMs: number;
  fills: VenueFill[];
}

export interface VenueOrderState {
  id: string;
  tokenId: string;
  side: 'BUY' | 'SELL';
  /** shares matched so far */
  matched: number;
  state: 'live' | 'matched' | 'cancelled';
}

export interface VenuePosition {
  tokenId: string;
  conditionId: string;
  shares: number;
  /** false once the market has resolved */
  open: boolean;
}

/** What reconciliation needs from a venue, beyond placing orders. */
export interface LiveVenue {
  id: string;
  configured(): boolean;
  status(): LiveClientStatus;
  /** all trades of our wallet since then; throws rather than return part of them */
  trades(afterMs: number): Promise<VenueTrade[]>;
  order(id: string): Promise<VenueOrderState | undefined>;
  openOrders(): Promise<VenueOrderState[]>;
  /** all positions of our wallet; throws rather than return part of them */
  positions(): Promise<VenuePosition[]>;
  cancel(id: string): Promise<void>;
  /** push notifications; returns a stop function */
  stream(on: { trade: (t: VenueTrade) => void; wake: () => void }): () => void;
}

const MIN = 60_000;
/** An order row without a venue id, or a matched size without trades, is given this long to explain itself. */
const GRACE_MS = 2 * MIN;
/** After this long an order the venue no longer knows is closed on the trades we have. */
const FORGOTTEN_MS = 10 * MIN;
const POSITIONS_EVERY_MS = MIN;
/** The positions service hides dust below 0.1 shares and lags the matching engine. */
const DUST_SHARES = 0.15;
/** An exit waits this long at most for our own bids to be taken down. */
const PULL_WAIT_MS = 2000;

interface Booked {
  shares: number;
  notional: number;
  fee: number;
}

export class Reconciler {
  private lock = keyedMutex();
  private warned = new Set<string>();
  /** shares of fills that failed to settle, by fill key: matched, but never to be booked */
  private failed = new Map<string, { orderRef: string; shares: number }>();
  private suspects = new Map<string, { diff: number; sinceMs: number }>();
  /** when the venue first reported more matched shares than its trades cover, by order */
  private shortSince = new Map<string, number>();
  /** open orders at the venue that no open row explains */
  private strays = new Set<string>();
  /** why we asked the venue to take an order down */
  private pulled = new Map<string, string>();
  /** comparisons not written down yet, by session */
  private tally = new Map<bigint, { checks: number; mismatches: number; venueFills: number }>();
  private positionsMs = 0;
  private firstPass = true;

  constructor(
    private ctx: EngineCtx,
    private venue: LiveVenue,
    private nowMs: () => number = Date.now
  ) {}

  private get db() {
    return this.ctx.conn.db;
  }

  private row(ref: string): TradeOrder | undefined {
    for (const o of this.db.tradeOrder.iter()) if (o.ref === ref) return o;
    return undefined;
  }

  /** The live orders of this venue, open or not. */
  private orders(): TradeOrder[] {
    return [...this.db.tradeOrder.iter()].filter(o => o.mode === 'live' && venueFor(o.conditionId).id === this.venue.id);
  }

  /** Revoking an approval stops buying; what the session still holds is still looked after. */
  private sessions() {
    return [...this.db.session.iter()].filter(
      s => s.mode === 'live' && s.status !== 'archived' && (s.liveApproved || [...this.db.position.sessionId.filter(s.id)].some(p => !p.closed))
    );
  }

  booked(o: TradeOrder): Booked {
    const sum = { shares: 0, notional: 0, fee: 0 };
    for (const f of this.db.venueFill.sessionId.filter(o.sessionId)) {
      if (f.orderRef !== o.ref) continue;
      sum.shares += f.shares;
      sum.notional += f.shares * f.price;
      sum.fee += f.fee;
    }
    return sum;
  }

  private count(sessionId: bigint, n: { checks?: number; mismatches?: number; venueFills?: number }) {
    const t = this.tally.get(sessionId) ?? { checks: 0, mismatches: 0, venueFills: 0 };
    this.tally.set(sessionId, { checks: t.checks + (n.checks ?? 0), mismatches: t.mismatches + (n.mismatches ?? 0), venueFills: t.venueFills + (n.venueFills ?? 0) });
  }

  /** Write the counts down. What cannot be written now is kept for the next time. */
  private async record() {
    const counts = [...this.tally];
    this.tally.clear();
    for (const [sessionId, n] of counts) {
      // only live sessions have a record; shares left behind by one that is not show up in the wallet comparison
      if (this.db.session.id.find(sessionId)?.mode !== 'live') continue;
      try {
        await this.ctx.conn.reducers.recordReconcileChecks({ sessionId, ...n });
      } catch (err) {
        log.warn('reconciliation counts not written; will retry', { session: sessionId.toString(), err: String(err) });
        this.count(sessionId, n);
      }
    }
  }

  /** Stop new risk in a session and say why. Only 'running' is changed: a stopped or killed session is already stricter. */
  private async pause(sessionId: bigint, key: string, reason: string) {
    this.count(sessionId, { checks: 1, mismatches: 1 });
    const s = this.db.session.id.find(sessionId);
    const running = s?.status === 'running';
    if (this.warned.has(key) && !running) return;
    this.warned.add(key);
    log.error('ledger and venue disagree', { session: sessionId.toString(), reason });
    if (running) await this.ctx.conn.reducers.setSessionStatus({ sessionId, status: 'paused', reason: `reconcile: ${reason}`.slice(0, 500) });
    this.ctx.activity({ sessionId, level: 'error', kind: 'risk', message: `reconcile: ${reason}`, refId: key.slice(0, 120) });
    await this.ctx.alerts.send('risk', `${running ? 'PAUSED: ' : ''}session "${s?.name ?? sessionId}" — ${reason}`);
  }

  /** Book whatever in these trades belongs to our orders and is not booked yet. */
  ingest(trades: VenueTrade[]): Promise<void> {
    return this.lock('book', async () => {
      if (trades.length === 0) return;
      const mine = new Map(this.orders().filter(o => o.externalId).map(o => [o.externalId, o]));
      for (const t of trades) for (const f of t.fills) {
        const o = mine.get(f.orderId);
        if (o) await this.bookOne(o, t, f);
      }
    }).finally(() => this.record());
  }

  private async bookOne(o: TradeOrder, t: VenueTrade, f: VenueFill) {
    const key = `${t.id}:${f.orderId}`;
    const shares = f.legs.reduce((sum, l) => sum + l.shares, 0);
    const known = this.db.venueFill.key.find(key);
    if (t.failed) {
      this.failed.set(key, { orderRef: o.ref, shares });
      // somebody has to decide what the position really is; once told, they may resume
      if (known && !this.warned.has(`failed:${key}`)) await this.pause(o.sessionId, `failed:${key}`, `a booked fill of ${known.shares} ${o.outcome} failed to settle at the venue (trade ${t.id})`);
      return;
    }
    if (known) return;
    const done = this.booked(o);
    // an order from before fills were keyed: its shares are in the ledger already
    if (o.filledSize > done.shares + 1e-6) return;
    if (this.db.session.id.find(o.sessionId)?.mode !== 'live') {
      return this.pause(o.sessionId, `mode:${key}`, `a live fill (trade ${t.id}) arrived after the session left live mode; not booked`);
    }
    const m = this.ctx.hub.market(o.conditionId);
    if (!m) return this.pause(o.sessionId, `market:${key}`, `a fill arrived for a market that is not in the ledger (trade ${t.id})`);
    const [tokenId, side] = f.maker ? [f.tokenId ?? o.tokenId, f.side ?? o.side] : [t.tokenId, t.side];
    if (tokenId !== o.tokenId || side !== o.side) {
      return this.pause(o.sessionId, `token:${key}`, `venue trade ${t.id} is for another token or side than its order ${o.ref}`);
    }
    // A fill cannot exceed its order. A market BUY is an amount of money, so a
    // better price legitimately buys more shares than were asked for.
    const notional = f.legs.reduce((sum, l) => sum + l.shares * l.price, 0);
    const tooBig = o.side === 'BUY' ? done.notional + notional > o.size * o.price * 1.001 + 0.02 : done.shares + shares > o.size * 1.001 + 0.01;
    if (!(shares > 0) || tooBig) {
      return this.pause(o.sessionId, `size:${key}`, `venue trade ${t.id} reports ${shares} shares ($${notional.toFixed(2)}), more than its order ${o.ref} allows; not booked`);
    }
    const fee = f.maker ? 0 : f.legs.reduce((sum, l) => sum + takerFee(m, l.shares, l.price), 0);
    try {
      await this.ctx.conn.reducers.bookVenueFill({
        key,
        orderRef: o.ref,
        tradeId: t.id,
        fill: input<FillInput>({
          sessionId: o.sessionId,
          conditionId: o.conditionId,
          outcome: o.outcome,
          side: o.side,
          shares,
          price: notional / shares,
          fee,
          strategy: o.strategy,
          targetPrice: o.targetPrice,
          stopPrice: o.stopPrice,
          timeStopMicros: o.timeStopMicros,
        }),
      });
      this.count(o.sessionId, { venueFills: 1 });
      log.info('fill booked', { order: o.ref, trade: t.id, side: o.side, shares, price: (notional / shares).toFixed(4) });
    } catch (err) {
      await this.pause(o.sessionId, `refused:${key}`, `the ledger refused venue trade ${t.id}: ${String((err as Error)?.message ?? err).slice(0, 160)}`);
    }
  }

  /** Bring one open order row to what the venue says about it. Call after `ingest`. */
  private async settle(orderRef: string) {
    const o = this.row(orderRef);
    if (!o || o.status !== 'open' || !o.externalId) return;
    const age = this.nowMs() - msFromTs(o.createdAt);
    const state = await this.venue.order(o.externalId);
    if (state?.state === 'live') await this.pullIfDue(o, age);
    const sum = this.booked(o);
    // one missing answer must not release the cash of an order that still works
    if (!state && (age < FORGOTTEN_MS || (await this.venue.openOrders()).some(x => x.id === o.externalId))) return this.write(o, 'open', sum);
    const failed = [...this.failed.values()].filter(f => f.orderRef === o.ref).reduce((x, f) => x + f.shares, 0);
    const missing = state && Number.isFinite(state.matched) ? state.matched - sum.shares - failed : 0;
    if (state && missing > Math.max(0.01, 0.001 * state.matched)) {
      const since = this.shortSince.get(o.ref) ?? this.nowMs();
      this.shortSince.set(o.ref, since);
      if (this.nowMs() - since > GRACE_MS) await this.pause(o.sessionId, `short:${o.ref}`, `the venue matched ${state.matched} shares of order ${o.ref} but its trades cover ${sum.shares}`);
      return this.write(o, 'open', sum);
    }
    this.shortSince.delete(o.ref);
    if (state?.state === 'live') return this.write(o, 'open', sum);
    // finished, and its trades add up
    if (state && Number.isFinite(state.matched)) this.count(o.sessionId, { checks: 1 });
    const all = o.side === 'BUY' ? sum.notional >= 0.98 * o.size * o.price || sum.shares >= o.size - 0.01 : sum.shares >= o.size - 0.01;
    await this.write(o, sum.shares <= 0 ? 'cancelled' : all ? 'filled' : 'partial', sum);
  }

  /**
   * Take a working order down once it may not work any longer. An entry goes at
   * once. An immediate order can be reported as working for some seconds while
   * the venue delays its match, so only one that is still there after a minute
   * is resting, and only then does the rule for resting orders apply; an exit
   * is given that minute in any case.
   */
  private async pullIfDue(o: TradeOrder, ageMs: number) {
    const s = this.db.session.id.find(o.sessionId);
    const m = this.ctx.hub.market(o.conditionId);
    const why = () => {
      // asked for once already, and it still works
      if (this.pulled.has(o.ref)) return this.pulled.get(o.ref);
      if (haltAll(this.ctx.conn)) return 'global halt';
      if (s?.status !== 'running') return `session ${s?.status ?? 'missing'}`;
      if (!m || !m.active || m.closed || m.resolved) return 'market not active';
      if (ageMs > RESTING_MAX_AGE_MIN * MIN) return 'expired';
      return (o.side === 'BUY' ? liveBlock(this.ctx, s) : undefined) ?? (ageMs > MIN ? restingBlock(this.ctx, o.conditionId, this.nowMs()) : undefined);
    };
    if (o.side === 'SELL' && ageMs <= MIN) return;
    const reason = why();
    if (reason) await this.pull(o, reason);
  }

  private async pull(o: TradeOrder, why: string) {
    if (!this.pulled.has(o.ref)) log.info('taking an order down', { order: o.ref, why });
    this.pulled.set(o.ref, why);
    await this.venue.cancel(o.externalId);
  }

  /** Take down our own bids on what is about to be sold. Never holds up the sale for long, nor stops it. */
  async pullBuys(exit: Pick<TradeOrder, 'sessionId' | 'tokenId'>) {
    const bids = [...this.db.tradeOrder.sessionId.filter(exit.sessionId)].filter(o => o.status === 'open' && o.mode === 'live' && o.side === 'BUY' && o.tokenId === exit.tokenId && o.externalId);
    if (bids.length === 0) return;
    try {
      await withTimeout(Promise.all(bids.map(o => this.pull(o, 'position is being sold'))), PULL_WAIT_MS, 'cancel');
    } catch (err) {
      log.warn('could not take our own bid down before an exit; it may still fill', { err: String((err as Error)?.message ?? err) });
    }
  }

  private async write(o: TradeOrder, status: string, sum: Booked) {
    // the venue was asked in between: somebody else may have finished this order meanwhile
    if (this.row(o.ref)?.status !== 'open') return;
    const avg = sum.shares > 0 ? sum.notional / sum.shares : 0;
    if (o.status === status && Math.abs(o.filledSize - sum.shares) < 1e-9 && Math.abs(o.avgFillPrice - avg) < 1e-9) return;
    const why = status === 'open' || status === 'filled' ? undefined : this.pulled.get(o.ref);
    if (status !== 'open') this.pulled.delete(o.ref);
    const note = why ? `${o.note} | pulled: ${why}`.slice(0, 500) : o.note;
    await this.ctx.conn.reducers.upsertOrders({ orders: [{ ...o, status, note, filledSize: sum.shares, avgFillPrice: avg, feeUsd: sum.fee }] });
  }

  /**
   * An order row is written before the order is sent, so a crash or a timeout
   * in between leaves a row without a venue id. If the venue shows exactly one
   * order of ours that nothing else explains, that is it; if it shows none, the
   * order never arrived; anything else is for a person.
   */
  private async identify(o: TradeOrder, trades: VenueTrade[], open: VenueOrderState[]) {
    const sent = msFromTs(o.createdAt);
    if (this.nowMs() - sent < GRACE_MS) return;
    const orders = this.orders();
    const known = new Set(orders.map(x => x.externalId));
    const found = new Set<string>();
    for (const t of trades) {
      if (t.tMs < sent - 5000) continue;
      for (const f of t.fills) {
        const [tokenId, side] = f.maker ? [f.tokenId, f.side] : [t.tokenId, t.side];
        // a trade also lists the makers who are not us
        if (tokenId === o.tokenId && side === o.side && (!f.maker || f.own) && !known.has(f.orderId)) found.add(f.orderId);
      }
    }
    for (const x of open) if (x.tokenId === o.tokenId && x.side === o.side && !known.has(x.id)) found.add(x.id);
    const rivals = orders.filter(x => x.status === 'open' && !x.externalId && x.tokenId === o.tokenId && x.side === o.side).length;
    if (found.size === 0) {
      await this.ctx.conn.reducers.upsertOrders({ orders: [{ ...o, status: 'rejected', note: `${o.note} | never reached the venue`.slice(0, 500) }] });
    } else if (found.size === 1 && rivals === 1) {
      const [externalId] = found;
      log.warn('order found at the venue after a lost answer', { order: o.ref, externalId });
      await this.ctx.conn.reducers.upsertOrders({ orders: [{ ...o, externalId, note: `${o.note} | recovered`.slice(0, 500) }] });
    } else {
      await this.pause(o.sessionId, `lost:${o.ref}`, `the outcome of order ${o.ref} is unknown and ${found.size} unexplained orders at the venue could be it`);
      // nobody watches an order without a row, so none of them may go on working
      await this.cancelAll(open.filter(x => found.has(x.id)).map(x => x.id));
    }
  }

  /**
   * Wait briefly for a fresh order's fills. Immediate orders match within a
   * second or two; whatever is later stays 'open', with its cash reserved,
   * until a pass books it.
   */
  async follow(orderRef: string, waitsMs = [0, 300, 700, 1500]): Promise<{ order: TradeOrder | undefined; booked: Booked }> {
    for (const wait of waitsMs) {
      await sleep(wait);
      const o = this.row(orderRef);
      if (!o || o.status !== 'open') break;
      try {
        await this.ingest(await this.venue.trades(msFromTs(o.createdAt) - MIN));
        await this.settle(orderRef);
      } catch (err) {
        log.warn('could not read fills; the next pass will', { order: orderRef, err: String((err as Error)?.message ?? err) });
        break;
      }
    }
    const order = this.row(orderRef);
    return { order, booked: order ? this.booked(order) : { shares: 0, notional: 0, fee: 0 } };
  }

  /** Is there anything live to look after? Without it no trading client is ever started. */
  active(): boolean {
    if (!this.venue.configured()) return false;
    return this.sessions().length > 0 || this.orders().some(o => o.status === 'open');
  }

  pass(): Promise<void> {
    return this.lock('pass', async () => {
      if (!this.active()) return;
      const open = this.orders().filter(o => o.status === 'open');
      // after a start look back a day; an open order always sets the window
      const since = Math.min(this.nowMs() - (this.firstPass ? 24 * 60 : 60) * MIN, ...open.map(o => msFromTs(o.createdAt) - MIN));
      const lost = open.filter(o => !o.externalId);
      // one order that cannot be read or cancelled must not keep the others at work
      let failed: unknown;
      const attempt = async (fn: () => Promise<unknown>) => {
        try {
          await fn();
        } catch (err) {
          failed ??= err;
        }
      };
      const due = this.nowMs() - this.positionsMs >= POSITIONS_EVERY_MS;
      // Before the trades: an order that fills between the two answers is then in
      // both, not in neither. Without this answer everything else still runs.
      let atVenue: VenueOrderState[] | undefined;
      if (lost.length > 0 || due || haltAll(this.ctx.conn)) await attempt(async () => (atVenue = await this.venue.openOrders()));
      const listed = atVenue;
      let trades: VenueTrade[];
      try {
        trades = await this.venue.trades(since);
      } catch (err) {
        // without trades nothing can be booked, but a halt must still reach the venue
        for (const o of open) if (o.externalId) await attempt(() => this.pullIfDue(o, this.nowMs() - msFromTs(o.createdAt)));
        if (listed) await attempt(() => this.checkOpenOrders(listed, false));
        throw err;
      }
      try {
        if (listed) {
          for (const o of lost) await attempt(() => this.identify(o, trades, listed));
          await attempt(() => this.checkOpenOrders(listed, due));
        }
        await this.ingest(trades);
        for (const o of open) await attempt(() => this.settle(o.ref));
        this.firstPass = false;
        if (due) {
          await this.checkPositions();
          this.positionsMs = this.nowMs();
        }
      } finally {
        await this.record();
      }
      if (failed) throw failed;
    });
  }

  /**
   * Orders working at the venue that the ledger does not count as open: their
   * cash is not reserved and nothing would take them down. On a halt they go at
   * once, otherwise when two looks a minute apart both show them.
   */
  private async checkOpenOrders(atVenue: VenueOrderState[], due: boolean) {
    const halted = haltAll(this.ctx.conn);
    const rows = this.orders();
    const seen = new Set<string>();
    const cancel: string[] = [];
    for (const x of atVenue) {
      const row = rows.find(o => o.externalId === x.id);
      if (row?.status === 'open') continue;
      if (halted) cancel.push(x.id);
      // perhaps the answer to an order just sent is still on its way
      if (!row && rows.some(o => o.status === 'open' && !o.externalId && o.tokenId === x.tokenId && o.side === x.side)) continue;
      if (!this.strays.has(x.id)) {
        seen.add(x.id);
        continue;
      }
      if (!due) continue;
      seen.add(x.id);
      const what = `a ${x.side} order works at the venue (${x.id.slice(0, 12)}…) that the ledger ${row ? `has as ${row.status}` : 'does not know'}`;
      for (const id of row ? [row.sessionId] : this.sessions().map(s => s.id)) await this.pause(id, `stray:${id}:${x.id}`, what);
      if (!halted) cancel.push(x.id);
    }
    if (due) this.strays = seen;
    await this.cancelAll(cancel);
  }

  /** One order that cannot be cancelled must not shield the others; the first failure is reported at the end. */
  private async cancelAll(ids: string[]) {
    const failed = (await Promise.allSettled(ids.map(id => this.venue.cancel(id)))).find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
  }

  /**
   * Compare shares per token across all live sessions with the wallet. The
   * wallet is one account, so it must hold nothing but MIDAS positions. A
   * difference counts when two looks a minute apart both show it.
   */
  private async checkPositions() {
    const live = this.sessions();
    if (live.length === 0) return;
    const held = await this.venue.positions();
    const ledger = new Map<string, { shares: number; sessions: Set<bigint>; name: string }>();
    // moving or finished: compared once it is quiet, or never
    const skip = new Set(held.filter(p => !p.open).map(p => p.tokenId));
    // a resting order moves nothing until it fills, and its fills are skipped below while they are fresh
    for (const o of this.orders()) if (o.status === 'open' && (!o.externalId || this.nowMs() - msFromTs(o.createdAt) < GRACE_MS)) skip.add(o.tokenId);
    for (const s of live) {
      for (const f of this.db.venueFill.sessionId.filter(s.id)) {
        if (this.nowMs() - msFromTs(f.bookedAt) < GRACE_MS) skip.add(this.row(f.orderRef)?.tokenId ?? '');
      }
      for (const p of this.db.position.sessionId.filter(s.id)) {
        if (p.closed || venueFor(p.conditionId).id !== this.venue.id) continue;
        const m = this.ctx.hub.market(p.conditionId);
        if (!m) continue;
        const token = p.outcome === 'YES' ? m.yesTokenId : m.noTokenId;
        if (m.resolved || m.closed) skip.add(token);
        const e = ledger.get(token) ?? { shares: 0, sessions: new Set<bigint>(), name: `${p.outcome} "${m.question.slice(0, 60)}"` };
        e.shares += p.shares;
        e.sessions.add(s.id);
        ledger.set(token, e);
      }
    }
    const wallet = new Map<string, number>();
    for (const p of held) wallet.set(p.tokenId, (wallet.get(p.tokenId) ?? 0) + p.shares);
    const still = new Map<string, { diff: number; sinceMs: number }>();
    for (const token of new Set([...ledger.keys(), ...wallet.keys()])) {
      if (skip.has(token)) continue;
      const mine = ledger.get(token);
      const have = wallet.get(token) ?? 0;
      const want = mine?.shares ?? 0;
      const diff = have - want;
      if (Math.abs(diff) <= Math.max(DUST_SHARES, 0.002 * want)) {
        for (const id of mine?.sessions ?? []) this.count(id, { checks: 1 });
        continue;
      }
      const before = this.suspects.get(token);
      still.set(token, before && Math.sign(before.diff) === Math.sign(diff) ? before : { diff, sinceMs: this.nowMs() });
      if (!before || Math.sign(before.diff) !== Math.sign(diff)) continue;
      // shares no session knows about could belong to any of them
      const sessions = mine?.sessions ?? new Set(live.map(s => s.id));
      const what = mine?.name ?? `token …${token.slice(-8)}`;
      for (const id of sessions) await this.pause(id, `position:${id}:${token}`, `the wallet holds ${have.toFixed(2)} shares of ${what}, the ledger says ${want.toFixed(2)}`);
    }
    this.suspects = still;
  }

  /** Poll, and listen in between. Returns a stop function. */
  start(everySec = config.live.reconcileSec): () => void {
    let stopStream: (() => void) | undefined;
    let wake: NodeJS.Timeout | undefined;
    let failures = 0;
    let stopped = false;
    // one pass for a burst of messages
    const soon = () => {
      if (!stopped) wake ??= setTimeout(() => ((wake = undefined), void run()), 500);
    };
    const run = async () => {
      if (this.active()) {
        stopStream ??= this.venue.stream({
          trade: t => void this.ingest([t]).catch(err => log.warn('fill not booked; the next pass will', { err: String(err) })),
          wake: soon,
        });
      } else {
        stopStream?.();
        stopStream = undefined;
      }
      try {
        await this.pass();
        failures = 0;
      } catch (err) {
        const why = String((err as Error)?.message ?? err).slice(0, 200);
        log.warn('pass failed', { failures: ++failures, err: why });
        if (failures === 10) await this.ctx.alerts.send('error', `live fills cannot be read back from ${this.venue.id}: ${why}`);
      }
    };
    // a halt or a stopped session takes resting orders down now, not at the next round
    this.db.globalFlag.onInsert(soon);
    this.db.globalFlag.onUpdate(soon);
    this.db.session.onUpdate((_c, before, after) => before.status !== after.status && soon());
    const stopLoop = every('reconcile', Math.max(5, everySec) * 1000, run);
    return () => {
      stopped = true;
      stopLoop();
      clearTimeout(wake);
      stopStream?.();
    };
  }
}

const perCtx = new WeakMap<EngineCtx, Reconciler>();

export function reconcilerFor(ctx: EngineCtx, venue: LiveVenue): Reconciler {
  let r = perCtx.get(ctx);
  if (!r) perCtx.set(ctx, (r = new Reconciler(ctx, venue)));
  return r;
}

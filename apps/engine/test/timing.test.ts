// Time in a decision: how old the book, the price and the reported event are,
// what is scheduled before the trade would close, and when a decision that was
// not final is made again. Runs the real `decide` handler on a fake context.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MACRO_TITLES } from '@midas/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decide } from '../src/trade/decide';
import { polymarket } from '../src/venues/polymarket';
import { manifold } from '../src/venues/manifold';
import { CID, decideCtx, payload } from './helpers/decide-ctx';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.UTC(2026, 11, 29, 15, 0, 0);
const stamp = (ms: number) => ({ microsSinceUnixEpoch: BigInt(ms) * 1000n });
const fixture = (name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8'));

beforeEach(() => void vi.useFakeTimers({ now: NOW, toFake: ['Date'] }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

type World = ReturnType<typeof decideCtx>;

/** A signal both playbooks would act on, books read just now, and the alerts and warnings it causes. */
function world(o: Parameters<typeof decideCtx>[0] = {}) {
  const w = decideCtx({ ...o, signal: { analogCount: 3, analogMeanDelta: 0.1, ...o.signal } });
  const alerts: string[] = [];
  const warnings: string[] = [];
  w.ctx.alerts.send = async (kind: string, text: string) => void alerts.push(`${kind}: ${text}`);
  w.ctx.activity = (a: any) => void (a.level === 'warn' && warnings.push(a.message));
  const quote = { bid: 0.495, ask: 0.505, readAgoMs: 0, venueAgoMs: undefined as number | undefined, down: false };
  w.ctx.hub.freshBook = async () => {
    if (quote.down) throw new Error('fetch failed');
    return {
      bids: [{ price: quote.bid, size: 5000 }], asks: [{ price: quote.ask, size: 5000 }], minOrderSize: 5,
      tsMs: Date.now() - quote.readAgoMs, venueTsMs: quote.venueAgoMs === undefined ? undefined : Date.now() - quote.venueAgoMs,
    };
  };
  const published = { publishedAt: stamp(NOW), eventMs: 0 };
  w.ctx.conn.db.newsItem.id = { find: () => published };
  return { ...w, quote, published, alerts, warnings };
}

const run = async (w: World, p: Record<string, unknown> = payload) => (await decide(w.ctx, { priority: 90 } as never, p)) as { result: any; followups?: any[] };

/** Runs a queued recheck at the time it asked for. */
const runNext = (w: World, followup: any) => {
  vi.setSystemTime(Number(followup.notBeforeMicros / 1000n));
  return run(w, JSON.parse(followup.payload));
};

describe('how old the book is', () => {
  it('reads the venue time of a real /book answer as the last change, not the time of the answer', async () => {
    const { book, readAtMs } = fixture('venues/polymarket-book.json');
    vi.setSystemTime(readAtMs);
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(book)));
    const b = await polymarket.getBook({ yesTokenId: book.asset_id, tickSize: 0.01, minOrderSize: 5 } as never, 'YES');
    expect(b).toMatchObject({ tsMs: readAtMs, venueTsMs: 1798576965845, tickSize: 0.01, minOrderSize: 5 });
    // answered at once, and unchanged for ten seconds
    expect(readAtMs - b.venueTsMs!).toBeGreaterThan(10_000);
    expect(b.bids[0].price).toBe(0.08);
  });

  it('takes the last trade as the last change of a Manifold pool', async () => {
    const open = { ...fixture('venues/manifold.json').open, lastBetTime: NOW - HOUR };
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(open)));
    expect(await manifold.getBook({ marketId: open.id } as never, 'YES')).toMatchObject({ tsMs: NOW, venueTsMs: NOW - HOUR });
  });

  it('trades on a book that has been quiet for an hour, and writes the age down', async () => {
    const w = world();
    w.quote.venueAgoMs = HOUR;
    await run(w);
    expect(w.decisions[0]).toMatchObject({ verdict: 'approved', bookAgeMs: HOUR });
  });

  it('blocks on a book read too long ago', async () => {
    const w = world();
    w.quote.readAgoMs = 6_000;
    await run(w);
    expect(w.decisions[0]).toMatchObject({ status: 'blocked', codes: ['stale_book'], bookAgeMs: 6_000 });
    expect(w.orders).toHaveLength(0);
  });

  it('counts the older side when one was slow', async () => {
    const w = world();
    const book = await w.ctx.hub.freshBook();
    w.ctx.hub.freshBook = async (_: string, o: string) => ({ ...book, tsMs: Date.now() - (o === 'NO' ? 9_000 : 0) });
    await run(w);
    expect(w.decisions[0].codes).toEqual(['stale_book']);
  });

  it('refuses a two-minute-old price as such', async () => {
    const w = world();
    w.quote.readAgoMs = 120_000;
    await run(w);
    expect(w.decisions[0]).toMatchObject({ status: 'blocked', codes: ['stale_book', 'stale_price'] });
  });
});

describe('news about something that happened earlier', () => {
  // the price went from 0.40 to 0.50 six hours ago, when the thing happened
  const moved = (w: World) => {
    const bars = Array.from({ length: 600 }, (_, i) => ({ tsMs: NOW - (600 - i) * MIN, close: 600 - i > 6 * 60 ? 0.4 : 0.5 }));
    w.ctx.hub.bars1m = (_: string, since = 0) => bars.filter(b => b.tsMs >= since);
  };

  it('is stale and already priced once the event time is known, and was neither before', async () => {
    const reaction = { risk: { strategy: 'reaction' } };
    const unknown = world(reaction);
    moved(unknown);
    await run(unknown);
    expect(unknown.decisions[0].status).toBe('approved');

    const known = world(reaction);
    moved(known);
    known.published.eventMs = NOW - 6 * HOUR;
    await run(known);
    expect(known.decisions[0].status).toBe('skip');
    expect(known.decisions[0].codes).toEqual(expect.arrayContaining(['already_priced', 'news_stale']));
    expect(known.decisions[0].reasons).toContain('event 6.0 h before publication');
    expect(known.orders).toHaveLength(0);
  });

  it('can only add a reason to refuse: a move since publication still counts', async () => {
    const w = world({ risk: { strategy: 'reaction' } });
    // half a dollar before the event, down to 0.42 in the hour before the article, back up on it
    const bars = Array.from({ length: 200 }, (_, i) => ({ tsMs: NOW - (200 - i) * MIN, close: 200 - i > 100 ? 0.5 : 0.42 }));
    w.ctx.hub.bars1m = (_: string, since = 0) => bars.filter(b => b.tsMs >= since);
    w.published.eventMs = NOW - 90 * MIN;
    await run(w);
    expect(w.decisions[0].codes).toContain('already_priced');
    expect(w.orders).toHaveLength(0);
  });

  it('is noted on an approved trade too', async () => {
    const w = world({ risk: { strategy: 'value' } });
    w.published.eventMs = NOW - 6 * HOUR;
    await run(w);
    expect(w.decisions[0].status).toBe('approved');
    expect(w.decisions[0].reasons).toContain('event 6.0 h before publication');
  });
});

describe('scheduled events', () => {
  // half-life 60 min: the time stop is three hours out
  const game = (startMs: number, o = {}) => ({ iter: () => [{ key: 'k', title: 'A vs. B', kind: 'sports', eventId: '', conditionIds: [CID], startsAt: stamp(startMs), ...o }] });
  const decideWith = async (risk: string, catalyst: unknown) => {
    const w = world({ risk: { strategy: risk } });
    w.ctx.conn.db.catalyst = catalyst;
    await run(w);
    return w.decisions[0];
  };

  it('refuses a reaction trade whose time stop falls after the start', async () => {
    expect(await decideWith('reaction', game(NOW + 2 * HOUR))).toMatchObject({ status: 'skip', codes: ['catalyst_in_window'] });
  });

  it('takes one that closes before it, and one on another market', async () => {
    expect((await decideWith('reaction', game(NOW + 4 * HOUR))).status).toBe('approved');
    expect((await decideWith('reaction', game(NOW + 2 * HOUR, { conditionIds: ['0xother'] }))).status).toBe('approved');
    expect((await decideWith('reaction', game(NOW + 2 * HOUR, { conditionIds: [], kind: 'macro', title: MACRO_TITLES.cpi }))).status).toBe('approved');
  });

  it('leaves value trades alone', async () => {
    expect((await decideWith('value', game(NOW + 2 * HOUR))).status).toBe('approved');
  });
});

describe('deciding again', () => {
  it('waits for a wide spread, then trades exactly once', async () => {
    const w = world();
    Object.assign(w.quote, { bid: 0.45, ask: 0.55 });
    const first = await run(w);
    expect(w.decisions[0]).toMatchObject({ status: 'wait', attempt: 0 });
    // a quarter of the half-life
    expect(first.followups).toMatchObject([{ kind: 'decide', dedupeKey: 'decide:sig1:1:w1', sessionId: 1n, priority: 90, notBeforeMicros: BigInt(NOW + 15 * MIN) * 1000n }]);

    Object.assign(w.quote, { bid: 0.495, ask: 0.505 });
    const second = await runNext(w, first.followups![0]);
    expect(second.followups ?? []).toEqual([]);
    expect(w.decisions[1]).toMatchObject({ ref: 'dec:sig1:1:w1', status: 'approved', attempt: 1 });
    expect(w.orders).toHaveLength(1);

    // every task of the chain delivered again, and one that should not exist
    const { attempt: _, ...zero } = JSON.parse(first.followups![0].payload);
    for (const p of [zero, { ...payload, attempt: 1 }, { ...payload, attempt: 2 }]) await run(w, p);
    expect(w.orders).toHaveLength(1);
    expect(w.decisions).toHaveLength(2);
  });

  it('cannot order twice when the same recheck runs twice at once', async () => {
    const w = world();
    Object.assign(w.quote, { bid: 0.45, ask: 0.55 });
    const { followups } = await run(w);
    Object.assign(w.quote, { bid: 0.495, ask: 0.505 });
    await Promise.all([runNext(w, followups![0]), runNext(w, followups![0])]);
    expect(w.orders).toHaveLength(1);
    expect(w.positions).toHaveLength(1);
  });

  it('applies every gate again: a price that ran away is not chased', async () => {
    const w = world({ risk: { strategy: 'reaction' } });
    Object.assign(w.quote, { bid: 0.45, ask: 0.55 });
    const { followups } = await run(w);
    Object.assign(w.quote, { bid: 0.565, ask: 0.575 });
    await runNext(w, followups![0]);
    expect(w.decisions[1]).toMatchObject({ status: 'skip', codes: expect.arrayContaining(['already_priced']) });
  });

  it('drops a forecast that a newer one has replaced, however good the price looks now', async () => {
    const late = { signal: { id: 2n, ref: 'sig2', layer: 'pro', confidence: 0.9, probYes: 0.2, expectedDelta: -0.1, createdAt: stamp(NOW + 5 * MIN) }, news: { id: 2n, source: 'x', title: 'zzz', publishedAt: stamp(NOW + 4 * MIN) } };
    for (const others of [[], [late]]) {
      vi.setSystemTime(NOW);
      const w = world({ risk: { strategy: 'value' }, signal: { probYes: 0.7 }, others });
      const first = await run(w);
      expect(w.decisions[0]).toMatchObject({ status: 'wait', codes: ['below_hurdle'] });
      Object.assign(w.quote, { bid: 0.395, ask: 0.405 });
      await runNext(w, first.followups![0]);
      expect(w.orders).toHaveLength(others.length ? 0 : 1);
      if (others.length) expect(w.decisions[1]).toMatchObject({ status: 'skip', codes: ['superseded'] });
    }
  });

  it('gives up after two rechecks', async () => {
    const w = world();
    Object.assign(w.quote, { bid: 0.45, ask: 0.55 });
    let next = (await run(w)).followups!;
    let runs = 1;
    while (next.length > 0) {
      next = (await runNext(w, next[0])).followups!;
      runs++;
    }
    expect(runs).toBe(3);
    expect(w.decisions.map((d: any) => d.attempt)).toEqual([0, 1, 2]);
  });

  it('never follows an approval or a skip', async () => {
    const approved = world();
    expect((await run(approved)).followups ?? []).toEqual([]);
    expect(await run(approved, { ...payload, attempt: 1 })).toMatchObject({ result: { skipped: 'nothing to recheck' } });
    expect(approved.orders).toHaveLength(1);

    const skipped = world({ session: { status: 'paused' } });
    expect((await run(skipped)).followups).toEqual([]);
    await run(skipped, { ...payload, attempt: 1 });
    expect(skipped.decisions).toHaveLength(1);
  });

  it('does not wait past the time a reaction is worth anything', async () => {
    // half-life 5 min: stale 15 min after the news
    const w = world({ risk: { strategy: 'reaction' }, signal: { halfLifeMin: 5 } });
    w.published.publishedAt = stamp(NOW - 13.5 * MIN);
    Object.assign(w.quote, { bid: 0.45, ask: 0.55 });
    expect((await run(w)).followups).toHaveLength(1);
    const late = world({ risk: { strategy: 'reaction' }, signal: { halfLifeMin: 5 } });
    late.published.publishedAt = stamp(NOW - 14.5 * MIN);
    Object.assign(late.quote, { bid: 0.45, ask: 0.55 });
    expect((await run(late)).followups).toEqual([]);
    expect(late.decisions[0].status).toBe('wait');
  });

  it('queues the recheck again when the first process died before doing so', async () => {
    const w = world();
    Object.assign(w.quote, { bid: 0.45, ask: 0.55 });
    const first = await run(w);
    expect((await run(w)).followups![0].dedupeKey).toBe(first.followups![0].dedupeKey);
    expect(w.decisions).toHaveLength(1);
  });

  it('tries a venue that is down once more, then stops, and says so once an hour', async () => {
    const w = world();
    vi.setSystemTime(NOW + 24 * HOUR); // no alert of another test within the hour
    w.published.publishedAt = stamp(Date.now());
    w.signal.createdAt = stamp(Date.now());
    w.quote.down = true;
    const first = await run(w);
    expect(w.decisions[0]).toMatchObject({ status: 'blocked', codes: ['no_book'] });
    expect(first.followups).toHaveLength(1);
    expect((await runNext(w, first.followups![0])).followups).toEqual([]);
    expect(w.decisions[1]).toMatchObject({ status: 'blocked', attempt: 1 });
    expect(w.warnings).toHaveLength(2);
    expect(w.alerts).toEqual(['error: decisions blocked on polymarket: could not fetch order book (no_book)']);
    vi.setSystemTime(Date.now() + HOUR);
    w.decisions.length = 0;
    await run(w);
    expect(w.alerts).toHaveLength(2);
  });
});

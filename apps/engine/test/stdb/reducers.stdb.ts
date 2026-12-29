// The accounting reducers, run by a real SpacetimeDB: cash, cost basis and the
// trading day are decided inside `bookFill`, `bookVenueFill` and `markToMarket`,
// so only the published module can show they are right.
//
// The day roll is tested by moving the server's clock, not by faking a row: the
// server starts one day in the past (faketime), is stopped, and starts again
// on the same data at the real time.
//
// Needs `spacetime` 2.10.x and `faketime` on the PATH.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DbConnection } from '@midas/stdb-bindings';
import { Timestamp } from 'spacetimedb';
import type { DecisionInput, FillInput, OrderInput, Position, Session, ShadowQuoteInput } from '@midas/stdb-bindings/types';
import { DEFAULT_INTEL, DEFAULT_RISK } from '@midas/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { input } from '../../src/util/inputs';
import { RECORD_TABLES } from '../../src/record-export';

const REPO = path.resolve(import.meta.dirname, '../../../..');
const PORT = Number(process.env.MIDAS_TEST_STDB_PORT ?? 3177);
const HTTP = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'midas-stdb-'));
const cli = ['--config-path', path.join(dir, 'cli.toml')];

let server: ChildProcess | undefined;
let conn: DbConnection;
let token: string | undefined;

async function startServer(clock: 'yesterday' | 'now') {
  const start = [...cli, 'start', '--data-dir', path.join(dir, 'data'), '--listen-addr', `127.0.0.1:${PORT}`];
  // its own process group: faketime and the CLI are wrappers around the server
  server = clock === 'now' ? spawn('spacetime', start, { stdio: 'ignore', detached: true }) : spawn('faketime', ['-f', '-1d', 'spacetime', ...start], { stdio: 'ignore', detached: true });
  for (let i = 0; i < 100; i++) {
    if (await fetch(`${HTTP}/v1/ping`).then(r => r.ok, () => false)) return;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('SpacetimeDB did not start');
}

async function stopServer() {
  if (!server?.pid) return;
  const gone = once(server, 'exit');
  process.kill(-server.pid, 'SIGINT');
  await gone;
  server = undefined;
  for (let i = 0; i < 50 && (await fetch(`${HTTP}/v1/ping`).then(() => true, () => false)); i++) await new Promise(r => setTimeout(r, 100));
}

const connect = () =>
  new Promise<DbConnection>((resolve, reject) => {
    DbConnection.builder()
      .withUri(`ws://127.0.0.1:${PORT}`)
      .withDatabaseName('midas-test')
      .withToken(token)
      .onConnect((c, _id, t) => {
        token = t;
        c.subscriptionBuilder().onApplied(() => resolve(c)).subscribeToAllTables();
      })
      .onConnectError((_c, err) => reject(err))
      .build();
  });

async function newSession(name: string, mode: 'paper' | 'live' = 'paper'): Promise<bigint> {
  await conn.reducers.createSession({ name, mode, bankrollUsd: 100, risk: DEFAULT_RISK, intel: DEFAULT_INTEL, thesis: '', markets: [], files: [] });
  return [...conn.db.session.iter()].find(s => s.name === name)!.id;
}
const session = (id: bigint): Session => conn.db.session.id.find(id)!;
const positions = (id: bigint): Position[] => [...conn.db.position.iter()].filter(p => p.sessionId === id);
const fill = (sessionId: bigint, o: Partial<FillInput> = {}): { fill: FillInput } => ({
  fill: input<FillInput>({ sessionId, conditionId: '0xa', outcome: 'YES', side: 'BUY', shares: 100, price: 0.4, fee: 1, strategy: 'value', targetPrice: 0.6, stopPrice: 0.3, timeStopMicros: 0n, ...o }),
});
const mark = (sessionId: bigint, marks: { positionId: bigint; markPrice: number }[] = []) => conn.reducers.markToMarket({ items: [{ sessionId, marks }] });

beforeAll(async () => {
  await startServer('yesterday');
  const pub = spawnSync('spacetime', [...cli, 'publish', 'midas-test', '--module-path', 'spacetimedb', '--server', HTTP, '--yes'], { cwd: REPO, encoding: 'utf8' });
  if (pub.status !== 0) throw new Error(`publish failed:\n${pub.stdout}\n${pub.stderr}`);
  conn = await connect();
  // the identity that published is the admin, and only an admin hands out roles
  const id = JSON.stringify(`0x${conn.identity!.toHexString()}`);
  const grant = spawnSync('spacetime', [...cli, 'call', '--server', HTTP, 'midas-test', 'grant_operator', id, '"engine"', '--yes'], { encoding: 'utf8' });
  if (grant.status !== 0) throw new Error(`grant failed:\n${grant.stderr}`);
});

afterAll(async () => {
  conn?.disconnect();
  await stopServer();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('bookFill', () => {
  it('refuses a buy the session cannot pay for, fee included, and changes nothing', async () => {
    const id = await newSession('poor');
    // 250 × 0.40 is exactly the $100 there is; the $1 fee is not covered
    await expect(conn.reducers.bookFill(fill(id, { shares: 250 }))).rejects.toThrow(/insufficient cash/);
    expect(session(id).cashUsd).toBe(100);
    expect(positions(id)).toHaveLength(0);
  });

  it('carries entry fees in the cost basis, so realized PnL is net on both sides', async () => {
    const id = await newSession('basis');
    await conn.reducers.bookFill(fill(id));
    expect(session(id).cashUsd).toBeCloseTo(59, 9);
    expect(positions(id)[0].costUsd).toBeCloseTo(41, 9);
    expect(positions(id)[0].avgPrice).toBeCloseTo(0.4, 9);
    // half out at 0.50: 25 − 0.5 fee against half of the 41 basis
    await conn.reducers.bookFill(fill(id, { side: 'SELL', shares: 50, price: 0.5, fee: 0.5 }));
    expect(positions(id)[0]).toMatchObject({ closed: false, shares: 50 });
    expect(positions(id)[0].costUsd).toBeCloseTo(20.5, 9);
    expect(session(id).realizedPnlUsd).toBeCloseTo(4, 9);
    // the rest at the entry price loses exactly the fees
    await conn.reducers.bookFill(fill(id, { side: 'SELL', shares: 50, price: 0.4, fee: 0.5 }));
    expect(positions(id)[0]).toMatchObject({ closed: true, shares: 0, costUsd: 0 });
    expect(positions(id)[0].realizedPnlUsd).toBeCloseTo(3, 9);
    expect(session(id).cashUsd).toBeCloseTo(103, 9);
    expect(session(id).feesPaidUsd).toBeCloseTo(2, 9);
  });

  it('never sells more than is held', async () => {
    const id = await newSession('oversell');
    await conn.reducers.bookFill(fill(id, { shares: 10, fee: 0 }));
    await conn.reducers.bookFill(fill(id, { side: 'SELL', shares: 999, price: 0.4, fee: 0 }));
    expect(session(id).cashUsd).toBeCloseTo(100, 9);
    expect(positions(id)[0].closed).toBe(true);
  });

  it("stamps the position with the session's mode, and an add keeps the first strategy's plan", async () => {
    const paper = await newSession('paper-stamp');
    await conn.reducers.bookFill(fill(paper, { shares: 10, fee: 0 }));
    await conn.reducers.bookFill(fill(paper, { shares: 10, fee: 0, strategy: 'reaction', stopPrice: 0.39 }));
    expect(positions(paper)).toHaveLength(1);
    expect(positions(paper)[0]).toMatchObject({ mode: 'paper', shares: 20, strategy: 'value', stopPrice: 0.3 });
    const live = await newSession('live-stamp', 'live');
    await conn.reducers.bookFill(fill(live, { shares: 10, fee: 0 }));
    expect(positions(live)[0].mode).toBe('live');
  });

  it('rejects a malformed fill', async () => {
    const id = await newSession('malformed');
    for (const bad of [{ shares: 0 }, { shares: NaN }, { price: 1.2 }, { price: NaN }, { fee: -1 }, { side: 'HOLD' }]) {
      await expect(conn.reducers.bookFill(fill(id, bad))).rejects.toThrow(/bad (fill|side)/);
    }
    expect(session(id).cashUsd).toBe(100);
  });
});

describe('bookVenueFill', () => {
  const orderOf = (ref: string) => [...conn.db.tradeOrder.iter()].find(o => o.ref === ref)!;
  const fillsOf = (id: bigint) => [...conn.db.venueFill.iter()].filter(f => f.sessionId === id);

  /** A live session with one order at the venue, `v-<ref>` there. */
  async function liveOrder(ref: string, o: Partial<OrderInput> = {}) {
    const sessionId = o.sessionId ?? (await newSession(ref, 'live'));
    await conn.reducers.upsertOrders({
      orders: [
        input<OrderInput>({
          ref, sessionId, decisionRef: '', conditionId: '0xa', tokenId: 'Y', outcome: 'YES', side: 'BUY', price: 0.4, size: 100, status: 'open', mode: 'live',
          externalId: `v-${ref}`, filledSize: 0, avgFillPrice: 0, feeUsd: 0, note: '', strategy: 'value', targetPrice: 0.6, stopPrice: 0.3, timeStopMicros: 0n, queueAhead: 0, ...o,
        }),
      ],
    });
    const book = (tradeId: string, f: Partial<FillInput> = {}, key = `${tradeId}:v-${ref}`) => conn.reducers.bookVenueFill({ key, orderRef: ref, tradeId, ...fill(sessionId, f) });
    return { sessionId, book };
  }
  /** Everything a fill can change. */
  const ledger = (id: bigint, ref: string) => ({ session: session(id), positions: positions(id), fills: fillsOf(id), order: orderOf(ref) });

  it('books money, key and order totals together, and a repeated report changes nothing', async () => {
    const { sessionId, book } = await liveOrder('once');
    await book('t1', { shares: 40, price: 0.4, fee: 0.5 });
    const first = ledger(sessionId, 'once');
    expect(first.session.cashUsd).toBeCloseTo(83.5, 9);
    expect(first.positions).toMatchObject([{ shares: 40, mode: 'live', strategy: 'value' }]);
    expect(first.fills).toMatchObject([{ key: 't1:v-once', orderRef: 'once', tradeId: 't1', shares: 40, price: 0.4, fee: 0.5 }]);

    await Promise.all([book('t1', { shares: 40, fee: 0.5 }), book('t1', { shares: 40, fee: 0.5 })]);
    await book('t1', { shares: 7, price: 0.9 }); // the key decides, not the numbers
    expect(ledger(sessionId, 'once')).toEqual(first);

    await book('t2', { shares: 60, price: 0.3, fee: 0.25 });
    expect(positions(sessionId)[0].shares).toBe(100);
    expect(session(sessionId).cashUsd).toBeCloseTo(65.25, 9);
    const o = orderOf('once');
    expect([o.filledSize, o.avgFillPrice, o.feeUsd].map(x => +x.toFixed(9))).toEqual([100, 0.34, 0.75]);
    expect(o.status).toBe('open'); // whether more will come is the reconciler's to say
  });

  it('leaves the same session behind as bookFill does', async () => {
    const plain = await newSession('plain', 'live');
    const { sessionId, book } = await liveOrder('keyed');
    const { book: sell } = await liveOrder('keyed-out', { sessionId, side: 'SELL', size: 30 });
    await conn.reducers.bookFill(fill(plain));
    await conn.reducers.bookFill(fill(plain, { side: 'SELL', shares: 30, price: 0.55, fee: 0.3 }));
    await book('t1');
    await sell('t2', { side: 'SELL', shares: 30, price: 0.55, fee: 0.3 });
    const money = (id: bigint) => {
      const { cashUsd, equityUsd, exposureUsd, realizedPnlUsd, feesPaidUsd, peakEquityUsd } = session(id);
      const [{ shares, avgPrice, costUsd, markPrice, unrealizedPnlUsd }] = positions(id);
      return { cashUsd, equityUsd, exposureUsd, realizedPnlUsd, feesPaidUsd, peakEquityUsd, shares, avgPrice, costUsd, markPrice, unrealizedPnlUsd };
    };
    expect(money(sessionId)).toEqual(money(plain));
  });

  it('books one trade against each of our orders it filled', async () => {
    const { sessionId, book } = await liveOrder('leg-a');
    const { book: other } = await liveOrder('leg-b', { sessionId });
    await book('shared', { shares: 10, fee: 0 });
    await other('shared', { shares: 20, fee: 0 });
    expect(fillsOf(sessionId).map(f => f.key).sort()).toEqual(['shared:v-leg-a', 'shared:v-leg-b']);
    expect(positions(sessionId)[0].shares).toBe(30);
  });

  it('refuses what it cannot place, changes nothing, and books the fill once the cause is gone', async () => {
    const { sessionId, book } = await liveOrder('strict');
    const before = ledger(sessionId, 'strict');
    await expect(conn.reducers.bookVenueFill({ key: 't1:v-none', orderRef: 'none', tradeId: 't1', ...fill(sessionId) })).rejects.toThrow(/unknown order/);
    for (const key of ['t1', 't1:strict', 'T1:v-strict', '']) await expect(book('t1', {}, key)).rejects.toThrow(/does not name/);
    for (const wrong of [{ outcome: 'NO' }, { side: 'SELL' }, { conditionId: '0xb' }, { sessionId: sessionId - 1n }]) await expect(book('t1', wrong)).rejects.toThrow(/does not belong/);
    await expect(book('t1', { shares: -5 })).rejects.toThrow(/bad fill/);
    await expect(book('t1', { shares: 1000 })).rejects.toThrow(/insufficient cash/);
    expect(ledger(sessionId, 'strict')).toEqual(before);
    await book('t1');
    expect(fillsOf(sessionId)).toHaveLength(1);
  });

  it('refuses a sale when nothing is held, so its proceeds are not lost behind the key', async () => {
    const { sessionId, book } = await liveOrder('short', { side: 'SELL' });
    await expect(book('t1', { side: 'SELL', shares: 10 })).rejects.toThrow(/no open position/);
    expect(fillsOf(sessionId)).toHaveLength(0);
    expect(session(sessionId).cashUsd).toBe(100);
  });

  it('keeps live fills out of the paper record', async () => {
    const { sessionId, book } = await liveOrder('left-live');
    await conn.reducers.setSessionMode({ sessionId, mode: 'paper' });
    await expect(book('t1')).rejects.toThrow(/live mode only/);
    const { book: paper } = await liveOrder('paper-order', { mode: 'paper' });
    await expect(paper('t1')).rejects.toThrow(/live mode only/);
    expect(positions(sessionId)).toHaveLength(0);
  });

  it('knows a fill it booked before the record was restored', async () => {
    const { sessionId, book } = await liveOrder('restored');
    await conn.reducers.restoreRecord({
      ...(Object.fromEntries(Object.keys(RECORD_TABLES).map(t => [t, []])) as unknown as Parameters<typeof conn.reducers.restoreRecord>[0]),
      venueFill: [{ key: 't1:v-restored', sessionId, orderRef: 'restored', tradeId: 't1', shares: 100, price: 0.4, fee: 1, bookedAt: orderOf('restored').createdAt }],
    });
    await book('t1');
    expect(session(sessionId).cashUsd).toBe(100);
    expect(positions(sessionId)).toHaveLength(0);
  });
});

describe('markToMarket', () => {
  const ids: Record<string, bigint> = {};

  it('marks positions and equity within a day without touching the day baseline or a pause', async () => {
    ids.held = await newSession('held');
    await conn.reducers.bookFill(fill(ids.held, { fee: 0 }));
    await mark(ids.held, [{ positionId: positions(ids.held)[0].id, markPrice: 0.3 }]);
    expect(session(ids.held)).toMatchObject({ dayStartEquityUsd: 100, peakEquityUsd: 100 });
    expect(session(ids.held).equityUsd).toBeCloseTo(90, 9);

    const paused = 'daily loss limit';
    ids.paper = await newSession('paused-paper');
    ids.live = await newSession('paused-live', 'live');
    ids.manual = await newSession('paused-by-hand');
    await conn.reducers.setSessionStatus({ sessionId: ids.paper, status: 'paused', reason: `${paused} hit` });
    await conn.reducers.setSessionStatus({ sessionId: ids.live, status: 'paused', reason: `${paused} hit` });
    await conn.reducers.setSessionStatus({ sessionId: ids.manual, status: 'paused', reason: 'operator' });
    await mark(ids.paper);
    expect(session(ids.paper).status).toBe('paused');
  });

  it('rolls the day off the server clock: new baseline, and only a paper daily-loss pause lifts', async () => {
    const before = session(ids.held).dayKey;
    conn.disconnect();
    await stopServer();
    await startServer('now');
    conn = await connect();

    for (const id of Object.values(ids)) await mark(id);
    expect(session(ids.held).dayKey).toBeGreaterThan(before);
    expect(session(ids.held).dayStartEquityUsd).toBeCloseTo(90, 9);
    // the peak is what the drawdown stop is measured from: a new day must not forgive it
    expect(session(ids.held).peakEquityUsd).toBe(100);
    expect(session(ids.paper)).toMatchObject({ status: 'running', statusReason: '' });
    expect(session(ids.live).status).toBe('paused');
    expect(session(ids.manual).status).toBe('paused');
  });
});

describe('evidence of wave 2 and 3', () => {
  const nowMin = () => Math.floor(Date.now() / 60_000);
  const decision = (sessionId: bigint, ref: string, o: Partial<DecisionInput> = {}) =>
    conn.reducers.recordDecision({
      decision: input<DecisionInput>({
        ref, sessionId, conditionId: '0xa', signalRef: 's', action: 'BUY_YES', strategy: 'value', fairProb: 0.6, marketPrice: 0.5, edge: 0.1, kellyFraction: 0, sizeUsd: 0,
        confirmations: 0, confidence: 0, verdict: 'rejected', reasons: ['x'], ...o,
      }),
    });
  const decisionOf = (ref: string) => [...conn.db.decision.iter()].find(d => d.ref === ref)!;

  it('fills in what a caller left out of a decision, and refuses a status that contradicts the verdict', async () => {
    const id = await newSession('decisions');
    await decision(id, 'd-old');
    expect(decisionOf('d-old')).toMatchObject({ status: '', codes: [], bookAgeMs: -1, attempt: 0, confirmedBy: [], origin: '', timeStopMicros: 0n });
    await decision(id, 'd-new', { status: 'wait', codes: ['spread_wide'], bestBid: 0.4, bestAsk: 0.5, attempt: 1 });
    expect(decisionOf('d-new')).toMatchObject({ status: 'wait', codes: ['spread_wide'], bestBid: 0.4, bestAsk: 0.5, attempt: 1 });
    await expect(decision(id, 'd-bad', { status: 'approved' })).rejects.toThrow(/contradicts/);
  });

  it('scores a decision once and files the score under its session', async () => {
    const id = await newSession('scores');
    await decision(id, 'd-score');
    const score = (returnPerUsd: number) => ({ decisionRef: 'd-score', horizon: 'time', entryPrice: 0.5, exitPrice: 0.6, feeUsdPerShare: 0, returnPerUsd, resolved: false });
    await conn.reducers.recordDecisionScores({ scores: [score(0.2)] });
    await conn.reducers.recordDecisionScores({ scores: [score(9)] });
    expect([...conn.db.decisionScore.iter()].filter(x => x.decisionRef === 'd-score')).toMatchObject([{ sessionId: id, returnPerUsd: 0.2 }]);
    await expect(conn.reducers.recordDecisionScores({ scores: [{ ...score(0), decisionRef: 'nope' }] })).rejects.toThrow(/unknown decision/);
  });

  it('marks a position both paths paid for, and stamps the event of its market', async () => {
    await conn.reducers.upsertMarkets({
      markets: [{
        conditionId: '0xev', marketId: '', question: 'Q', slug: '', description: '', category: '', endDate: '', yesTokenId: 'y', noTokenId: 'n', tickSize: 0.01, minOrderSize: 5, negRisk: false,
        eventId: 'ev1', negRiskMarketId: '', outcomeLabel: '', feeRate: 0, active: true, closed: false, bestBid: 0, bestAsk: 0, lastPrice: 0, volumeDay: 0, liquidity: 0, rewardsMinSize: 0, rewardsMaxSpread: 0, rewardsDailyRate: 0,
      }],
    });
    const id = await newSession('origins');
    const buy = (origin: string | undefined) => conn.reducers.bookFill(fill(id, { conditionId: '0xev', shares: 10, fee: 0, origin }));
    await buy('reflex');
    await buy('reflex');
    expect(positions(id)).toMatchObject([{ origin: 'reflex', eventId: 'ev1' }]);
    await buy('signal');
    expect(positions(id)[0].origin).toBe('mixed');
    await conn.reducers.addCalibrationSamples({ samples: [{ component: 'fair:resolution', version: 1, refId: 'sig-ev|0xev', prob: 0.5, answer: '', state: '', outcome: undefined }] });
    expect([...conn.db.calibrationSample.iter()].find(x => x.refId === 'sig-ev|0xev')!.eventId).toBe('ev1');
  });

  it('keeps a shadow candidate as it was found and scores it once', async () => {
    const row = { key: 'premium:0xc', kind: 'premium', conditionId: '0xc', eventId: '', grp: '', outcome: 'NO', title: 't', entryPrice: 0.6, midPrice: 0.59, feePerShare: 0.01, edgeUsd: 0, detail: '{}' };
    const get = () => [...conn.db.shadowCandidate.iter()].find(c => c.key === row.key)!;
    await conn.reducers.insertShadowCandidates({ rows: [row] });
    await conn.reducers.insertShadowCandidates({ rows: [{ ...row, entryPrice: 0.1 }] });
    await conn.reducers.sightShadowCandidates({ sightings: [{ key: row.key, edgeUsd: 3, ended: false }] });
    expect(get()).toMatchObject({ entryPrice: 0.6, seenCount: 2, edgeUsd: 3, status: 'open' });
    await conn.reducers.scoreShadowCandidates({ outcomes: [{ key: row.key, payout: 1, disputed: false }] });
    await conn.reducers.scoreShadowCandidates({ outcomes: [{ key: row.key, payout: 0, disputed: true }] });
    expect(get()).toMatchObject({ status: 'scored', payout: 1, disputed: false });
    expect(get().netPerShare).toBeCloseTo(0.39, 9);
  });

  it('settles a filled quote once, whatever filled of it', async () => {
    const q = input<ShadowQuoteInput>({ ref: 'sq1', policy: 'premium-no', conditionId: '0xc', outcome: 'NO', side: 'BUY', price: 0.6, size: 10, queueAhead: 0 });
    await conn.reducers.insertShadowQuotes({ quotes: [q] });
    const get = () => [...conn.db.shadowQuote.iter()].find(x => x.ref === 'sq1')!;
    await conn.reducers.settleShadowQuotes({ settlements: [{ ref: 'sq1', payout: 1 }] });
    expect(get().settledPnlUsd).toBeUndefined();
    await conn.reducers.updateShadowQuotes({ updates: [{ ref: 'sq1', filledShares: 5, queueAhead: 0, cancel: false }] });
    await conn.reducers.settleShadowQuotes({ settlements: [{ ref: 'sq1', payout: 1 }] });
    await conn.reducers.settleShadowQuotes({ settlements: [{ ref: 'sq1', payout: 0 }] });
    expect(get().settledPnlUsd).toBeCloseTo(2, 9);
    expect(get().status).toBe('cancelled');
  });

  it('counts reconciliation of live sessions only, by the day', async () => {
    const paper = await newSession('rec-paper');
    await expect(conn.reducers.recordReconcileChecks({ sessionId: paper, checks: 1, mismatches: 0, venueFills: 0 })).rejects.toThrow(/live/);
    const live = await newSession('rec-live', 'live');
    await conn.reducers.recordReconcileChecks({ sessionId: live, checks: 2, mismatches: 0, venueFills: 1 });
    await conn.reducers.recordReconcileChecks({ sessionId: live, checks: 1, mismatches: 1, venueFills: 0 });
    expect([...conn.db.reconcileDay.iter()].filter(r => r.sessionId === live)).toMatchObject([{ checks: 3, mismatches: 1, venueFills: 1 }]);
  });

  it('writes catalysts, weights, trials and fits under their keys', async () => {
    const cat = { key: 'fomc:1', title: 'FOMC', kind: 'macro', startsAt: Timestamp.fromDate(new Date(Date.now() + 86_400_000)), eventId: '', conditionIds: ['0xc'], source: 'fomc', sourceUrl: '' };
    await conn.reducers.upsertCatalysts({ rows: [cat] });
    await conn.reducers.upsertCatalysts({ rows: [{ ...cat, title: 'FOMC statement' }] });
    expect([...conn.db.catalyst.iter()]).toMatchObject([{ title: 'FOMC statement' }]);
    await expect(conn.reducers.upsertCatalysts({ rows: [{ ...cat, kind: 'gossip' }] })).rejects.toThrow(/bad kind/);
    const w = { name: 'swarm agreement', observations: 9, markets: 5, hitRate: 0.6, low: 0.3, high: 0.8, inUse: false, pairs: '{}' };
    await conn.reducers.upsertConfirmWeights({ rows: [w] });
    await conn.reducers.upsertConfirmWeights({ rows: [{ ...w, markets: 6 }] });
    expect([...conn.db.confirmWeight.iter()]).toMatchObject([{ markets: 6 }]);
    const trial = { id: 't1', family: 'f', variant: 'v', source: 'backtest', n: 1, clusters: 1, effect: 0.1, low: undefined, high: undefined, pValue: 0.5, passedRaw: false, passedDeflated: false, detail: '{}' };
    await conn.reducers.recordStrategyTrials({ trials: [trial] });
    await conn.reducers.recordStrategyTrials({ trials: [{ ...trial, passedRaw: true }] });
    expect([...conn.db.strategyTrial.iter()]).toMatchObject([{ passedRaw: false }]);
    await conn.reducers.upsertFittedParams({ rows: [{ key: 'k', kind: 'pool', value: '[1]', n: 1, clusters: 1, low: undefined, high: undefined, inUse: false, detail: '{}' }] });
    await expect(conn.reducers.upsertFittedParams({ rows: [{ key: 'k', kind: 'pool', value: '[1', n: 1, clusters: 1, low: undefined, high: undefined, inUse: true, detail: '{}' }] })).rejects.toThrow(/not valid JSON/);
  });

  it('leaves the adaptive width alone until one of its bands is due', async () => {
    const band = { conditionId: '0xb', madeAtMin: nowMin(), horizonMin: 30, model: 'walk-adaptive', q10: 0.4, q50: 0.5, q90: 0.6, priceAtMade: 0.5 };
    await conn.reducers.insertPathBands({ bands: [band] });
    await conn.reducers.scorePathBands({ scores: [{ key: `0xb:${band.madeAtMin}:30:walk-adaptive`, realized: 0.9 }] });
    expect([...conn.db.bandScale.iter()]).toHaveLength(0);
  });
});

// Two engine processes on one real SpacetimeDB: the session lease must let only
// one of them size at a time, and a venue fill reported to both must be booked
// once. Fakes cannot show either, because the database is what decides.
//
// Needs `spacetime` 2.10.x on the PATH; starts its own in-memory server.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_INTEL, DEFAULT_RISK, type RiskLimits } from '@midas/core';
import { DbConnection } from '@midas/stdb-bindings';
import type { OrderInput, SignalInput } from '@midas/stdb-bindings/types';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Reconciler, type LiveVenue, type VenueTrade } from '../../src/trade/reconcile';
import { sleep } from '../../src/util/async';
import { input } from '../../src/util/inputs';

const REPO = path.resolve(import.meta.dirname, '../../../..');
const PORT = Number(process.env.MIDAS_TEST_STDB_PORT ?? 3177) + 1;
const HTTP = `http://127.0.0.1:${PORT}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'midas-workers-'));
const cli = ['--config-path', path.join(dir, 'cli.toml')];
let server: ChildProcess | undefined;

function spacetime(...args: string[]) {
  const r = spawnSync('spacetime', [...cli, ...args], { cwd: REPO, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`spacetime ${args[0]} failed:\n${r.stdout}\n${r.stderr}`);
}

function connect(token?: string): Promise<{ conn: DbConnection; token: string }> {
  return new Promise((resolve, reject) => {
    DbConnection.builder()
      .withUri(`ws://127.0.0.1:${PORT}`)
      .withDatabaseName('midas-test')
      .withToken(token)
      .onConnect((conn, _id, tok) => {
        conn.subscriptionBuilder().onApplied(() => resolve({ conn, token: tok })).subscribeToAllTables();
      })
      .onConnectError((_c, err) => reject(err))
      .build();
  });
}

/** one engine process: its own modules (mutex, bound lease) and its own connection */
const engines: { conn: DbConnection; ctx: any; decide: any }[] = [];

beforeAll(async () => {
  server = spawn('spacetime', [...cli, 'start', '--in-memory', '--data-dir', path.join(dir, 'data'), '--listen-addr', `127.0.0.1:${PORT}`], { stdio: 'ignore', detached: true });
  for (let i = 0; i < 100 && !(await fetch(`${HTTP}/v1/ping`).then(r => r.ok, () => false)); i++) await sleep(200);
  spacetime('publish', 'midas-test', '--module-path', 'spacetimedb', '--server', HTTP, '--yes');
  const first = await connect();
  spacetime('call', '--server', HTTP, 'midas-test', 'grant_operator', JSON.stringify(`0x${first.conn.identity!.toHexString()}`), '"engine"', '--yes');
  for (const c of [first, await connect(first.token)]) {
    vi.resetModules();
    const { decide } = await import('../../src/trade/decide');
    const { bindSessionLeases } = await import('../../src/trade/lease');
    bindSessionLeases(c.conn);
    const book = { bids: [{ price: 0.29, size: 1e5 }], asks: [{ price: 0.31, size: 1e5 }], minOrderSize: 1 };
    const hub = {
      market: (id: string) => c.conn.db.market.conditionId.find(id),
      price: () => ({ mid: 0.3, bid: 0.29, ask: 0.31, tsMs: Date.now() }),
      observe: () => undefined,
      bars1m: () => [],
      freshBook: async (_id: string, o: string) => {
        await sleep(5 + 20 * Math.random());
        const tsMs = Date.now();
        return o === 'YES' ? { ...book, tsMs } : { ...book, tsMs, bids: [{ price: 0.69, size: 1e5 }], asks: [{ price: 0.71, size: 1e5 }] };
      },
    };
    engines.push({ conn: c.conn, decide, ctx: { conn: c.conn, hub, alerts: { send: async () => undefined }, activity: () => undefined } });
  }
});

afterAll(async () => {
  for (const e of engines) e.conn.disconnect();
  if (server?.pid) process.kill(-server.pid, 'SIGINT');
  await sleep(300);
  fs.rmSync(dir, { recursive: true, force: true });
});

const run = 'w';

const marketRow = (id: string) => ({
  conditionId: `0x${id}`, marketId: id, question: `${id}?`, slug: id, description: '', category: 'test', endDate: '2030-01-01T00:00:00Z',
  yesTokenId: `y${id}`, noTokenId: `n${id}`, tickSize: 0.01, minOrderSize: 1, negRisk: false, eventId: '', negRiskMarketId: '', outcomeLabel: '',
  feeRate: 0, active: true, closed: false, bestBid: 0.29, bestAsk: 0.31, lastPrice: 0.3, volumeDay: 0, liquidity: 0,
  rewardsMinSize: 0, rewardsMaxSpread: 0, rewardsDailyRate: 0,
});

describe('session lease across processes', () => {
  const session = async (name: string, risk: Partial<RiskLimits>) => {
    const { conn } = engines[0];
    await conn.reducers.createSession({
      name,
      mode: 'paper',
      bankrollUsd: 1000,
      risk: { ...DEFAULT_RISK, ...risk },
      intel: DEFAULT_INTEL,
      thesis: '',
      markets: [],
      files: [],
    });
    return [...conn.db.session.iter()].find(s => s.name === name)!.id;
  };

  const signal = async (id: string) => {
    const { conn } = engines[0];
    await conn.reducers.upsertMarkets({
      markets: [marketRow(id)],
    });
    await conn.reducers.insertSignal({
      signal: input<SignalInput>({
        ref: `sig:${id}`, newsId: 0n, conditionId: `0x${id}`, layer: 'reflex', expectedDelta: 0.25, deltaQ10: 0.1, deltaQ90: 0.4, halfLifeMin: 60,
        probYes: 0.55, probMarket: 0.3, confidence: 0.9, disagreement: 0, nAgents: 1, rationale: '', analogCount: 0, analogMeanDelta: 0,
      }),
      forecasts: [],
    });
    return `sig:${id}`;
  };

  it('places exactly one order when the limits allow one, every time', async () => {
    for (let round = 0; round < 8; round++) {
      const id = await session(`lease ${run} ${round}`, { maxOpenPositions: 1, strategy: 'reaction' });
      const refs = await Promise.all([0, 1, 2, 3].map(i => signal(`${run}r${round}m${i}`)));
      await vi.waitFor(() => expect(engines.every(e => refs.every(r => [...e.conn.db.signal.iter()].some(x => x.ref === r)))).toBe(true));
      const out = await Promise.all(refs.map((signalRef, i) => engines[i % 2].decide(engines[i % 2].ctx, {}, { signalRef, sessionId: id.toString(), mode: 'reflex' })));
      expect(out.filter(o => o.result.verdict === 'approved')).toHaveLength(1);
      await vi.waitFor(() => expect([...engines[0].conn.db.decision.iter()].filter(d => d.sessionId === id)).toHaveLength(4));
      expect([...engines[0].conn.db.tradeOrder.iter()].filter(o => o.sessionId === id)).toHaveLength(1);
      expect([...engines[0].conn.db.position.iter()].filter(p => p.sessionId === id)).toHaveLength(1);
    }
  }, 60_000);

  it('is not blocked past the TTL by a holder that died', async () => {
    const id = await session(`lease ${run} dead`, { maxOpenPositions: 1, strategy: 'reaction' });
    const signalRef = await signal(`${run}dead`);
    await vi.waitFor(() => expect([...engines[1].conn.db.signal.iter()].some(x => x.ref === signalRef)).toBe(true));
    await engines[0].conn.reducers.acquireSessionLease({ sessionId: id, holder: 'killed', ttlMs: 1500 });
    const t0 = Date.now();
    const out = await engines[1].decide(engines[1].ctx, {}, { signalRef, sessionId: id.toString(), mode: 'reflex' });
    expect(out.result.verdict).toBe('approved');
    expect(Date.now() - t0).toBeGreaterThan(1200);
    expect(Date.now() - t0).toBeLessThan(5000);
  }, 20_000);
});

describe('venue fills reported to two processes', () => {
  it('are booked once each', async () => {
    const [{ conn }] = engines;
    await conn.reducers.createSession({ name: 'live', mode: 'live', bankrollUsd: 1000, risk: DEFAULT_RISK, intel: DEFAULT_INTEL, thesis: '', markets: [], files: [] });
    const id = [...conn.db.session.iter()].find(s => s.name === 'live')!.id;
    await conn.reducers.upsertMarkets({ markets: [marketRow('live')] });
    const N = 10;
    await conn.reducers.upsertOrders({
      orders: Array.from({ length: N }, (_, i) => input<OrderInput>({
        ref: `live${i}`, sessionId: id, decisionRef: 'd', conditionId: '0xlive', tokenId: 'ylive', outcome: 'YES', side: 'BUY', price: 0.5, size: 20, status: 'open', mode: 'live',
        externalId: `0xo${i}`, filledSize: 0, avgFillPrice: 0, feeUsd: 0, note: '', strategy: 'value', targetPrice: 0, stopPrice: 0, timeStopMicros: 0n, queueAhead: 0,
      })),
    });
    const orders = (c: DbConnection) => [...c.db.tradeOrder.iter()].filter(o => o.sessionId === id);
    await vi.waitFor(() => expect(engines.every(e => orders(e.conn).length === N)).toBe(true));
    const trades: VenueTrade[] = Array.from({ length: 2 * N }, (_, k) => ({
      id: `t${k}`, tokenId: 'ylive', side: 'BUY', failed: false, tMs: Date.now(),
      fills: [{ orderId: `0xo${k >> 1}`, maker: false, legs: [{ shares: k % 2 ? 12 : 8, price: 0.5 }] }],
    }));
    const venue: LiveVenue = {
      id: 'polymarket',
      configured: () => true,
      status: () => ({ state: 'ready', error: '', failures: 0 }),
      trades: async () => trades,
      order: async oid => ({ id: oid, tokenId: 'ylive', side: 'BUY', matched: 20, state: 'matched' }),
      openOrders: async () => [],
      positions: async () => [{ tokenId: 'ylive', conditionId: '0xlive', shares: 20 * N, open: true }],
      cancel: async () => undefined,
      stream: () => () => undefined,
    };
    const recs = engines.map(e => new Reconciler(e.ctx, venue));
    await Promise.all(recs.flatMap(r => [r.pass(), r.ingest(trades), r.ingest([...trades].reverse())]));
    await Promise.all(recs.map(r => r.pass()));
    await vi.waitFor(() => expect(orders(conn).every(o => o.status === 'filled' && o.filledSize === 20)).toBe(true));
    expect([...conn.db.venueFill.iter()].filter(f => f.sessionId === id)).toHaveLength(2 * N);
    expect(conn.db.session.id.find(id)!.cashUsd).toBeCloseTo(1000 - 10 * N, 6);
    const held = [...conn.db.position.iter()].filter(p => p.sessionId === id);
    expect(held).toHaveLength(1);
    expect(held[0].shares).toBeCloseTo(20 * N, 6);
    // both engines leave their comparisons in the record, and found nothing wrong
    await vi.waitFor(() => expect([...conn.db.reconcileDay.iter()].filter(r => r.sessionId === id)).toMatchObject([{ mismatches: 0, checks: expect.any(Number) }]));
    // each engine writes its share when its own pass ends
    await vi.waitFor(() => expect([...conn.db.reconcileDay.iter()].find(r => r.sessionId === id)!.checks).toBeGreaterThanOrEqual(N));
  });
});

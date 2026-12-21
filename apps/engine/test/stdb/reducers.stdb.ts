// The accounting reducers, run by a real SpacetimeDB: cash, cost basis and the
// trading day are decided inside `bookFill` and `markToMarket`, so only the
// published module can show they are right.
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
import type { FillInput, Position, Session } from '@midas/stdb-bindings/types';
import { DEFAULT_INTEL, DEFAULT_RISK } from '@midas/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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
  fill: { sessionId, conditionId: '0xa', outcome: 'YES', side: 'BUY', shares: 100, price: 0.4, fee: 1, strategy: 'value', targetPrice: 0.6, stopPrice: 0.3, timeStopMicros: 0n, ...o },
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

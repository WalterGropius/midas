import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_RISK, type RiskLimits } from '@midas/core';
import { DbConnection } from '@midas/stdb-bindings';
import { leaseProblem, SessionLeases, type LeaseStore } from '../src/trade/lease';
import { sleep } from '../src/util/async';

/** The reducer pair of the module, with a clock of its own. */
class FakeTable {
  row?: { holder: string; expiresAt: number };
  skewMs = 0;
  now = () => Date.now() + this.skewMs;
  store(o: { throws?: boolean; fail?: () => boolean; delayMs?: () => number } = {}): LeaseStore {
    return {
      acquire: async (_s, holder, ttlMs) => {
        if (o.fail?.()) throw new Error('network');
        if (this.row && this.row.holder !== holder && this.row.expiresAt > this.now()) {
          if (o.throws) throw new Error(`held by ${this.row.holder}`);
          return;
        }
        this.row = { holder, expiresAt: this.now() + ttlMs };
        await sleep(o.delayMs?.() ?? 0);
      },
      release: async (_s, holder) => {
        if (this.row?.holder === holder) this.row = undefined;
      },
      holder: () => this.row?.holder,
    };
  }
}

const FAST = { ttlMs: 150, waitMs: 1500, pollMs: 5, marginMs: 20 };

describe('session lease', () => {
  for (const throws of [true, false]) {
    it(`lets one process in at a time when the reducer ${throws ? 'throws' : 'silently refuses'}`, async () => {
      const table = new FakeTable();
      const workers = [1, 2, 3].map(i => new SessionLeases(table.store({ throws }), `w${i}`, FAST));
      let inside = 0;
      let most = 0;
      await Promise.all(
        workers.map(w =>
          w.run(1n, async () => {
            most = Math.max(most, ++inside);
            await sleep(20);
            inside--;
          })
        )
      );
      expect(most).toBe(1);
      expect(table.row).toBeUndefined();
    });
  }

  it('renews while the section runs, however long that takes', async () => {
    const table = new FakeTable();
    let other = false;
    const long = new SessionLeases(table.store(), 'a', FAST).run(1n, async () => {
      await sleep(400);
      expect(other).toBe(false);
      return leaseProblem();
    });
    await sleep(10);
    const second = new SessionLeases(table.store(), 'b', FAST).run(1n, async () => void (other = true));
    expect(await long).toBeUndefined();
    await second;
    expect(other).toBe(true);
  });

  it('takes over from a dead holder after its lease, even with a skewed local clock', async () => {
    const table = new FakeTable();
    table.skewMs = -3_600_000;
    table.row = { holder: 'dead', expiresAt: table.now() + 150 };
    const t0 = performance.now();
    await new SessionLeases(table.store(), 'b', FAST).run(1n, async () => undefined);
    const took = performance.now() - t0;
    expect(took).toBeGreaterThan(100);
    expect(took).toBeLessThan(600);
  });

  it('gives up within the bound, without running the section', async () => {
    const table = new FakeTable();
    table.row = { holder: 'busy', expiresAt: Infinity };
    const fn = vi.fn();
    await expect(new SessionLeases(table.store({ throws: true }), 'b', { ...FAST, waitMs: 100 }).run(7n, fn)).rejects.toThrow(/session #7 is locked by busy/);
    expect(fn).not.toHaveBeenCalled();
    expect(table.row!.holder).toBe('busy');
  });

  it('never runs a section when the call hangs', async () => {
    const store: LeaseStore = { acquire: () => new Promise(() => undefined), release: async () => undefined, holder: () => undefined };
    const fn = vi.fn();
    await expect(new SessionLeases(store, 'b', { ...FAST, waitMs: 60 }).run(1n, fn)).rejects.toThrow(/timed out/);
    expect(fn).not.toHaveBeenCalled();
  });

  it('releases when the section throws', async () => {
    const table = new FakeTable();
    await expect(new SessionLeases(table.store(), 'a', FAST).run(1n, async () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect(table.row).toBeUndefined();
  });

  it('blocks new risk before the lease can have expired', async () => {
    const table = new FakeTable();
    let failing = false;
    await new SessionLeases(table.store({ fail: () => failing }), 'a', FAST).run(1n, async () => {
      expect(leaseProblem()).toBeUndefined();
      failing = true;
      await sleep(FAST.ttlMs);
      expect(leaseProblem()).toMatch(/lock on session #1 was lost/);
    });
    expect(leaseProblem()).toBeUndefined();
  });

  it('stays lost when the lease comes back after somebody else held it', async () => {
    const table = new FakeTable();
    await new SessionLeases(table.store(), 'a', FAST).run(1n, async () => {
      table.row = { holder: 'b', expiresAt: Infinity };
      await sleep(80);
      table.row = undefined;
      await sleep(80);
      expect(leaseProblem()).toMatch(/lost/);
    });
  });
});

// Two engine contexts against one real database. Needs a DISPOSABLE local one,
// published afresh for each run, by the login `spacetime` uses here (it is the
// admin, and grants the engine role below):
//   spacetime start --in-memory --listen-addr 127.0.0.1:3999
//   spacetime publish midas --module-path spacetimedb --server http://127.0.0.1:3999 --delete-data=always --yes
//   MIDAS_TEST_STDB_URI=http://127.0.0.1:3999 npm test -w @midas/engine
const URI = process.env.MIDAS_TEST_STDB_URI ?? '';
const DB = process.env.MIDAS_TEST_STDB_DB ?? 'midas';
const LOCAL = /^(http|ws):\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(URI);

function connect(token?: string): Promise<{ conn: DbConnection; token: string }> {
  return new Promise((resolve, reject) => {
    DbConnection.builder()
      .withUri(URI)
      .withDatabaseName(DB)
      .withToken(token)
      .onConnect((conn, _id, tok) => {
        conn.subscriptionBuilder().onApplied(() => resolve({ conn, token: tok })).subscribeToAllTables();
      })
      .onConnectError((_c, err) => reject(err))
      .build();
  });
}

describe.skipIf(!LOCAL)('session lease on a real database', () => {
  const run = Date.now().toString(36);
  const conns: DbConnection[] = [];
  /** one engine process: its own modules (mutex, bound lease) and its own connection */
  let engines: { conn: DbConnection; ctx: any; decide: any }[] = [];

  beforeAll(async () => {
    const first = await connect();
    const id = JSON.stringify(`0x${first.conn.identity!.toHexString()}`);
    execFileSync('spacetime', ['call', '--server', URI.replace(/^ws/, 'http'), DB, 'grant_operator', id, '"engine"', '--yes'], { stdio: 'pipe' });
    for (const c of [first, await connect(first.token)]) {
      conns.push(c.conn);
      vi.resetModules();
      const { decide } = await import('../src/trade/decide');
      const { bindSessionLeases } = await import('../src/trade/lease');
      bindSessionLeases(c.conn);
      const book = { bids: [{ price: 0.29, size: 1e5 }], asks: [{ price: 0.31, size: 1e5 }], tsMs: 0, minOrderSize: 1 };
      const hub = {
        market: (id: string) => c.conn.db.market.conditionId.find(id),
        price: () => ({ mid: 0.3, bid: 0.29, ask: 0.31, tsMs: Date.now() }),
        observe: () => undefined,
        bars1m: () => [],
        freshBook: async (_id: string, o: string) => {
          await sleep(5 + 20 * Math.random());
          return o === 'YES' ? book : { ...book, bids: [{ price: 0.69, size: 1e5 }], asks: [{ price: 0.71, size: 1e5 }] };
        },
      };
      engines.push({ conn: c.conn, decide, ctx: { conn: c.conn, hub, alerts: { send: async () => undefined }, activity: () => undefined } });
    }
  }, 30_000);

  afterAll(() => {
    for (const c of conns) c.disconnect();
  });

  const session = async (name: string, risk: Partial<RiskLimits>) => {
    const { conn } = engines[0];
    await conn.reducers.createSession({
      name,
      mode: 'paper',
      bankrollUsd: 1000,
      risk: { ...DEFAULT_RISK, ...risk },
      intel: { swarmSize: 1, proCallsPerHour: 0, escalateEdge: 1, escalateDisagreement: 1, dailyLlmBudgetUsd: 1 },
      thesis: '',
      markets: [],
      files: [],
    });
    return [...conn.db.session.iter()].find(s => s.name === name)!.id;
  };

  const signal = async (id: string) => {
    const { conn } = engines[0];
    await conn.reducers.upsertMarkets({
      markets: [
        {
          conditionId: `0x${id}`, marketId: id, question: `${id}?`, slug: id, description: '', category: 'test', endDate: '2030-01-01T00:00:00Z',
          yesTokenId: `y${id}`, noTokenId: `n${id}`, tickSize: 0.01, minOrderSize: 1, negRisk: false, eventId: '', negRiskMarketId: '', outcomeLabel: '',
          feeRate: 0, active: true, closed: false, bestBid: 0.29, bestAsk: 0.31, lastPrice: 0.3, volumeDay: 0, liquidity: 0,
          rewardsMinSize: 0, rewardsMaxSpread: 0, rewardsDailyRate: 0,
        },
      ],
    });
    await conn.reducers.insertSignal({
      signal: {
        ref: `sig:${id}`, newsId: 0n, conditionId: `0x${id}`, layer: 'reflex', expectedDelta: 0.25, deltaQ10: 0.1, deltaQ90: 0.4, halfLifeMin: 60,
        probYes: 0.55, probMarket: 0.3, confidence: 0.9, disagreement: 0, nAgents: 1, rationale: '', analogCount: 0, analogMeanDelta: 0,
      },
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

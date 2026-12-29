// Who may call what. The database is reachable by anyone who knows its name,
// so the module's own reducers are run here, in Node, against tables in memory:
// every reducer as every role, then the money switches one by one. Reading is
// checked against a real server by src/access-check.ts.
import { registerHooks } from 'node:module';
import { describe, expect, it } from 'vitest';
import { Identity, Timestamp } from 'spacetimedb';
import { ADAPTIVE_RULE, adaptScale } from '@midas/core';

// The module SDK is written for the database's JavaScript host: it imports
// syscalls that exist only there and uses `using`, which Node 22 cannot parse.
// Both belong to code that reducers called directly never reach.
const HOST = 'export const moduleHooks = Symbol(); export const row_iter_bsatn_close = () => {};';
registerHooks({
  resolve: (specifier, context, next) =>
    specifier.startsWith('spacetime:sys@')
      ? { url: `data:text/javascript,${HOST}`, shortCircuit: true }
      : next(specifier, context),
  load: (url, context, next) => {
    const loaded = next(url, context);
    if (!url.endsWith('/spacetimedb/dist/server/index.mjs')) return loaded;
    return { ...loaded, source: String(loaded.source).replace(/\busing (\w+) =/g, 'const $1 =') };
  },
});
const module_ = (await import('../../../spacetimedb/src/index')) as unknown as Record<string, unknown>;

type Row = Record<string, unknown>;
type Role = 'stranger' | 'member' | 'owner' | 'engine' | 'admin';

const same = (a: unknown, b: unknown) => (a instanceof Identity ? a.equals(b as Identity) : a === b);

/** Tables in memory with the accessors reducers use: insert, iter, and per column find/filter/update/delete. */
function fakeDb() {
  const tables = new Map<string, Row[]>();
  const rowsOf = (name: string) => tables.get(name) ?? tables.set(name, []).get(name)!;
  let nextId = 1n;
  const column = (rows: Row[], col: string) => ({
    find: (v: unknown) => rows.find(r => same(r[col], v)),
    filter: (v: unknown) => rows.filter(r => same(r[col], v)),
    update: (row: Row) => {
      rows[rows.findIndex(r => same(r[col], row[col]))] = row;
      return row;
    },
    delete: (v: unknown) => {
      const keep = rows.filter(r => !same(r[col], v));
      const removed = keep.length < rows.length;
      rows.splice(0, rows.length, ...keep);
      return removed;
    },
  });
  const db = new Proxy({} as Record<string, never>, {
    get: (_t, name: string) => {
      const rows = rowsOf(name);
      return new Proxy({} as Record<string, never>, {
        get: (_c, member: string) => {
          if (member === 'iter') return () => rows.values();
          if (member !== 'insert') return column(rows, member);
          return (row: Row) => {
            const stored = row.id === 0n ? { ...row, id: nextId++ } : row;
            rows.push(stored);
            return stored;
          };
        },
      });
    },
  });
  return { db, rowsOf };
}

const id = (byte: string) => Identity.fromString(byte.repeat(32));
const WHO: Record<Role, Identity> = { stranger: id('0a'), member: id('0b'), owner: id('0c'), engine: id('0d'), admin: id('0e') };
const at = new Timestamp(1_790_000_000_000_000n);

const RISK = { strategy: 'both', kellyFraction: 0.25 };

/** A published database with one session per case, called the way a client would. */
function world() {
  const { db, rowsOf } = fakeDb();
  const run = (reducer: string, sender: Identity, args?: unknown) =>
    (module_[reducer] as (ctx: unknown, args?: unknown) => void)({ db, sender, timestamp: at }, args);
  const as = (role: Role, reducer: string, args: unknown) => run(reducer, WHO[role], args);

  run('init', WHO.admin);
  as('admin', 'grantOperator', { identity: WHO.engine, role: 'engine' });
  for (const r of ['member', 'owner'] as const) as('admin', 'grantOperator', { identity: WHO[r], role: 'member' });
  const create = (role: Role, mode = 'paper') => {
    as(role, 'createSession', { name: 'test', mode, bankrollUsd: 1000, risk: RISK, intel: {}, thesis: '', markets: [{ conditionId: '0xabc', note: '' }], files: [{ path: 'raw/a.md', kind: 'raw', content: 'x' }] });
    return rowsOf('session').at(-1)!.id as bigint;
  };
  const session = (sessionId: bigint) => rowsOf('session').find(s => s.id === sessionId)!;
  const flag = () => rowsOf('globalFlag').find(f => f.key === 'halt_all')!.value;
  const mayRead = (role: Role) => rowsOf('sessionAccess').filter(a => WHO[role].equals(a.viewer as Identity)).map(a => a.sessionId);
  return { run, as, create, session, flag, mayRead, rowsOf };
}

const REFUSED = /^(admin only|engine only|not your session|this identity has no role)/;

/** What the caller was told: 'refused', or 'let in' (it may still fail later on the empty test arguments). */
function outcome(call: () => void): 'refused' | 'let in' {
  try {
    call();
  } catch (err) {
    if (REFUSED.test((err as Error).message)) return 'refused';
  }
  return 'let in';
}

const STAFF: Role[] = ['engine', 'admin'];
// The reducer × role table. 'owner' is the member who owns the session in the call.
const MAY_CALL: Record<string, Role[]> = {
  grantOperator: ['admin'],
  revokeOperator: ['admin'],
  approveLive: ['admin'],
  setReflexEnabled: ['admin'],
  setFlag: STAFF, // who may release a halt through the engine: control.test.ts
  createSession: ['member', 'owner', 'engine', 'admin'],
  updateSessionConfig: ['owner'],
  setSessionMode: ['owner'],
  deleteSeedFile: ['owner'],
  setSessionStatus: ['owner', ...STAFF],
  addSessionMarket: ['owner', ...STAFF],
  removeSessionMarket: ['owner', ...STAFF],
  upsertSeedFile: ['owner', ...STAFF],
};
for (const r of [
  'acquireSessionLease', 'releaseSessionLease', 'markToMarket', 'recordEquity', 'upsertMarkets', 'setMarketResolution', 'insertPriceBars',
  'insertNews', 'updateNewsTriage', 'insertSignal', 'scoreSignals', 'scoreAgentForecasts', 'insertPathForecast', 'recordDecision', 'upsertOrders',
  'bookFill', 'bookVenueFill', 'upsertAgents', 'recordTrial', 'upsertMemNodes', 'upsertMemEdges', 'invalidateMemEdges', 'mergeMemNodes', 'unmergeMemNode',
  'enqueueTasks', 'claimTasks', 'extendLeases', 'completeTask', 'failTask', 'cancelTasks', 'heartbeat', 'recordLlmUsage', 'logActivities',
  'addCalibrationSamples', 'resolveCalibrationSamples', 'upsertCalibrator', 'replaceOpportunities', 'upsertEquityLinks', 'insertEquitySignals',
  'scoreEquitySignals', 'upsertEquityOrders', 'insertShadowQuotes', 'updateShadowQuotes', 'scoreShadowQuotes', 'accrueShadowDays',
  'settleShadowQuotes', 'recordDecisionScores', 'upsertConfirmWeights', 'upsertCatalysts', 'insertShadowCandidates', 'sightShadowCandidates',
  'scoreShadowCandidates', 'recordStrategyTrials', 'upsertFittedParams', 'recordReconcileChecks', 'recordBacktestRun', 'insertPathBands', 'scorePathBands', 'recordFeedPolls', 'restoreRecord', 'upsertReflexes', 'recordReflexStats',
]) MAY_CALL[r] = STAFF;
// Called by the database itself; a client that tries is turned away by the host.
const HOST_ONLY = ['init', 'onConnect', 'onDisconnect', 'housekeeping'];

describe('reducer × role', () => {
  it('lists every function the module exports', () => {
    const exported = Object.keys(module_).filter(k => typeof module_[k] === 'function' && k !== 'operatorList');
    expect(exported.sort()).toEqual([...Object.keys(MAY_CALL), ...HOST_ONLY].sort());
  });

  it.each(Object.keys(MAY_CALL))('%s', reducer => {
    const got = (Object.keys(WHO) as Role[]).filter(role => {
      const w = world();
      const sessionId = w.create('owner');
      const rowId = { removeSessionMarket: 'sessionMarket', deleteSeedFile: 'seedFile' }[reducer];
      const args = {
        sessionId,
        id: rowId ? w.rowsOf(rowId)[0].id : 0n,
        identity: WHO.member,
        role: 'member',
      };
      return outcome(() => w.as(role, reducer, args)) === 'let in';
    });
    expect(got.sort()).toEqual([...MAY_CALL[reducer]].sort());
  });

  it('refuses a stranger before looking at the arguments', () => {
    for (const reducer of Object.keys(MAY_CALL)) expect([reducer, outcome(() => world().as('stranger', reducer, {}))]).toEqual([reducer, 'refused']);
  });
});

describe('roles', () => {
  it('makes the publisher the first admin, and nobody else by asking', () => {
    const w = world();
    expect(w.rowsOf('operator')[0]).toMatchObject({ identity: WHO.admin, role: 'admin' });
    for (const role of ['stranger', 'member', 'engine'] as const) {
      expect(() => w.as(role, 'grantOperator', { identity: WHO[role], role: 'admin' })).toThrow('admin only');
    }
    w.run('onConnect', WHO.stranger);
    expect(w.rowsOf('operator').some(o => WHO.stranger.equals(o.identity as Identity))).toBe(false);
  });

  it('honours an invitation of the database owner once', () => {
    const w = world();
    w.rowsOf('operatorInvite').push({ identity: WHO.stranger, role: 'admin' });
    w.run('onConnect', WHO.stranger);
    w.as('admin', 'revokeOperator', { identity: WHO.stranger });
    w.run('onConnect', WHO.stranger);
    expect(() => w.as('stranger', 'revokeOperator', { identity: WHO.admin })).toThrow('admin only');
  });

  it('keeps at least one admin', () => {
    const w = world();
    expect(() => w.as('admin', 'revokeOperator', { identity: WHO.admin })).toThrow('last admin');
    expect(() => w.as('admin', 'grantOperator', { identity: WHO.admin, role: 'member' })).toThrow('last admin');
    w.as('admin', 'grantOperator', { identity: WHO.member, role: 'admin' });
    w.as('admin', 'revokeOperator', { identity: WHO.admin });
    expect(() => w.as('admin', 'setFlag', { key: 'halt_all', value: 'false' })).toThrow('engine only');
  });

  it('takes control of their sessions away from a revoked owner', () => {
    const w = world();
    const sessionId = w.create('owner');
    w.as('admin', 'revokeOperator', { identity: WHO.owner });
    expect(() => w.as('owner', 'setSessionStatus', { sessionId, status: 'running', reason: '' })).toThrow('no role');
  });
});

describe('session access', () => {
  it('follows ownership and role', () => {
    const w = world();
    const mine = w.create('owner');
    const other = w.create('member');
    expect(w.mayRead('stranger')).toEqual([]);
    expect(w.mayRead('owner')).toEqual([0n, mine]);
    expect(w.mayRead('member')).toEqual([0n, other]);
    for (const role of STAFF) expect(w.mayRead(role)).toEqual([0n, mine, other]);
    w.as('admin', 'revokeOperator', { identity: WHO.engine });
    w.as('admin', 'revokeOperator', { identity: WHO.owner });
    expect(w.mayRead('engine')).toEqual([]);
    expect(w.mayRead('owner')).toEqual([mine]); // still theirs to read, not to run
  });

  it('is filled in on connect for a database that predates it', () => {
    const w = world();
    const sessionId = w.create('owner');
    w.rowsOf('sessionAccess').splice(0);
    w.run('onConnect', WHO.engine);
    w.run('onConnect', WHO.engine);
    expect(w.mayRead('engine')).toEqual([0n, sessionId]);
  });
});

describe('money switches', () => {
  it('halt: only the engine and an admin can pull or release it, and the log says who', () => {
    const w = world();
    const halt = (role: Role, value: string) => w.as(role, 'setFlag', { key: 'halt_all', value });
    for (const role of ['stranger', 'member', 'owner'] as const) expect(() => halt(role, 'true')).toThrow('engine only');
    expect(w.flag()).toBe('false');
    halt('engine', 'true');
    for (const role of ['stranger', 'member', 'owner'] as const) expect(() => halt(role, 'false')).toThrow('engine only');
    expect(w.flag()).toBe('true');
    halt('admin', 'false');
    expect(w.flag()).toBe('false');
    expect(w.rowsOf('activity').filter(a => a.kind === 'flag').map(a => String(a.message).replace(/ \w+…$/, ''))).toEqual(['halt_all = true by engine', 'halt_all = false by admin']);
  });

  it('live approval: only an admin, and a session cannot run live without it', () => {
    const w = world();
    const sessionId = w.create('owner', 'live');
    expect(w.session(sessionId)).toMatchObject({ mode: 'live', liveApproved: false, status: 'pending_approval' });
    for (const role of ['owner', 'engine'] as const) {
      expect(() => w.as(role, 'approveLive', { sessionId, approve: true })).toThrow('admin only');
      expect(() => w.as(role, 'setSessionStatus', { sessionId, status: 'running', reason: '' })).toThrow('not approved');
    }
    expect(w.session(sessionId)).toMatchObject({ liveApproved: false, status: 'pending_approval' });
    w.as('admin', 'approveLive', { sessionId, approve: true });
    expect(w.session(sessionId)).toMatchObject({ liveApproved: true, status: 'running' });
    w.as('admin', 'approveLive', { sessionId, approve: false });
    expect(() => w.as('owner', 'setSessionStatus', { sessionId, status: 'running', reason: '' })).toThrow('not approved');
  });

  it('mode: only the owner, and going live always waits for a new approval', () => {
    const w = world();
    const sessionId = w.create('owner');
    for (const role of ['member', 'engine', 'admin'] as const) {
      expect(() => w.as(role, 'setSessionMode', { sessionId, mode: 'live' })).toThrow('not your session');
    }
    expect(w.session(sessionId).mode).toBe('paper');
    w.as('owner', 'setSessionMode', { sessionId, mode: 'live' });
    w.as('admin', 'approveLive', { sessionId, approve: true });
    w.as('owner', 'setSessionMode', { sessionId, mode: 'paper' });
    w.as('owner', 'setSessionMode', { sessionId, mode: 'live' });
    expect(w.session(sessionId)).toMatchObject({ mode: 'live', liveApproved: false, status: 'pending_approval' });
  });
});

describe('the adaptive band width', () => {
  it('settles where bands miss at the nominal rate, and moves on its own model only', () => {
    const w = world();
    const nowMin = Number(at.microsSinceUnixEpoch / 60_000_000n);
    let n = 0;
    // a band is due when its horizon has passed: write the row as an earlier call would have left it
    const score = (model: string, missed: boolean) => {
      const key = `0x${n++}:${model}`;
      w.rowsOf('pathBand').push({ key, conditionId: '0x', madeAtMin: nowMin - 60, horizonMin: 30, model, q10: 0.4, q50: 0.5, q90: 0.6, priceAtMade: 0.5 });
      w.as('engine', 'scorePathBands', { scores: [{ key, realized: missed ? 0.9 : 0.5 }] });
      // a second score of the same band must not move the width again
      w.as('engine', 'scorePathBands', { scores: [{ key, realized: 0.9 }] });
    };
    score('logit-random-walk', true);
    expect(w.rowsOf('bandScale')).toHaveLength(0);
    for (let i = 0; i < 100; i++) score('walk-adaptive', i % 5 === 0);
    expect(w.rowsOf('bandScale')).toMatchObject([{ key: 'walk-adaptive:30', n: 100, misses: 20 }]);
    expect(w.rowsOf('bandScale')[0].scale).toBeCloseTo(1, 9);
    for (let i = 0; i < 50; i++) score('walk-adaptive', false);
    expect(w.rowsOf('bandScale')[0].scale).toBeCloseTo(Math.exp(-0.005 * 0.2 * 50), 9);
    // the offline replay and its measured numbers use the copy of this rule in core
    let scale = w.rowsOf('bandScale')[0].scale as number;
    for (const missed of [true, false, ...Array(500).fill(true)]) {
      score('walk-adaptive', missed);
      scale = adaptScale(scale, missed);
      expect(w.rowsOf('bandScale')[0].scale).toBeCloseTo(scale, 9);
    }
    expect(scale).toBe(ADAPTIVE_RULE.max);
  });
});

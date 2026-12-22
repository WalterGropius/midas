// LLM budgets come from the llm_usage ledger, so every worker and every
// restart sees the same day's spend.
import { describe, expect, it } from 'vitest';
import { UsageMeter } from '../src/llm/usage';
import { tsFromMs } from '../src/util/time';

const HOUR = 3_600_000;
const NOON = Date.parse('2026-12-21T12:10:00Z');

/** The llm_usage table and its reducer, shared by every connection opened on it. */
function usageDb(clock: { ms: number }) {
  const rows = new Map<string, any>();
  const listeners: { insert: any[]; update: any[]; del: any[] } = { insert: [], update: [], del: [] };
  const state = { fail: false, calls: 0 };
  const connect = (): any => ({
    db: {
      llmUsage: {
        iter: () => rows.values(),
        onInsert: (f: any) => listeners.insert.push(f),
        onUpdate: (f: any) => listeners.update.push(f),
        onDelete: (f: any) => listeners.del.push(f),
      },
    },
    reducers: {
      recordLlmUsage: async ({ usages }: any) => {
        state.calls++;
        if (state.fail) throw new Error('offline');
        const hourMs = Math.floor(clock.ms / HOUR) * HOUR;
        for (const u of usages) {
          const key = `${hourMs}|${u.model}|${u.route}`;
          const old = rows.get(key);
          const row = old ? { ...old, calls: old.calls + u.calls, costUsd: old.costUsd + u.costUsd } : { key, hour: tsFromMs(hourMs), ...u };
          rows.set(key, row);
          if (old) listeners.update.forEach(f => f({}, old, row));
          else listeners.insert.forEach(f => f({}, row));
        }
      },
    },
  });
  const remove = (key: string) => {
    const row = rows.get(key);
    rows.delete(key);
    listeners.del.forEach(f => f({}, row));
  };
  return { connect, rows, state, remove };
}

const call = (costUsd: number) => ({ route: 'swarm', model: 'm', tokensIn: 10, tokensOut: 1, cachedTokens: 0, costUsd });

function setup() {
  const clock = { ms: NOON };
  const db = usageDb(clock);
  const worker = () => {
    const conn = db.connect();
    const meter = new UsageMeter(() => clock.ms);
    meter.attach(conn);
    return { conn, meter };
  };
  return { clock, db, worker };
}

describe('LLM budget from the usage ledger', () => {
  it("counts another worker's spend, in total and per session", async () => {
    const { worker } = setup();
    const a = worker();
    const b = worker();
    b.meter.recordCost(call(3), 7n);
    b.meter.recordCost(call(1), 8n);
    b.meter.recordCost(call(0.5));
    expect(a.meter.spent()).toBe(0);
    await b.meter.flush(b.conn);
    expect(a.meter.spent()).toBeCloseTo(4.5, 9);
    expect(a.meter.spentForSession(7n)).toBeCloseTo(3, 9);
    expect(a.meter.spentForSession(8n)).toBeCloseTo(1, 9);
    // the same hour bucket grows by an update: only the difference is added
    b.meter.recordCost(call(2), 7n);
    await b.meter.flush(b.conn);
    expect(a.meter.spent()).toBeCloseTo(6.5, 9);
    expect(b.meter.spent()).toBeCloseTo(6.5, 9);
    expect(a.meter.spentForSession(7n)).toBeCloseTo(5, 9);
  });

  it('stops a worker that spent nothing itself once the others used the budget', async () => {
    const { worker } = setup();
    const a = worker();
    const b = worker();
    b.meter.recordCost(call(24.9));
    await b.meter.flush(b.conn);
    expect(a.meter.overGlobalBudget()).toBe(false);
    a.meter.recordCost(call(0.2)); // unwritten spend counts too
    expect(a.meter.overGlobalBudget()).toBe(true);
  });

  it("starts at the day's real total after a restart, ignoring other days", async () => {
    const { clock, worker } = setup();
    clock.ms = NOON - 24 * HOUR;
    const yesterday = worker();
    yesterday.meter.recordCost(call(9), 7n);
    await yesterday.meter.flush(yesterday.conn);
    clock.ms = NOON;
    const before = worker();
    before.meter.recordCost(call(2), 7n);
    await before.meter.flush(before.conn);
    const restarted = worker();
    expect(restarted.meter.spent()).toBeCloseTo(2, 9);
    expect(restarted.meter.spentForSession(7n)).toBeCloseTo(2, 9);
  });

  it('resets at the UTC day boundary', async () => {
    const { clock, worker } = setup();
    const a = worker();
    clock.ms = Date.parse('2026-12-21T23:59:50Z');
    a.meter.recordCost(call(5), 7n);
    await a.meter.flush(a.conn);
    expect(a.meter.spent()).toBeCloseTo(5, 9);
    clock.ms = Date.parse('2026-12-22T00:00:01Z');
    expect(a.meter.spent()).toBe(0);
    expect(a.meter.spentForSession(7n)).toBe(0);
  });

  it('follows the ledger into the new day when its own clock is behind', async () => {
    const { clock, db } = setup();
    clock.ms = Date.parse('2026-12-22T00:00:30Z');
    const slow = new UsageMeter(() => clock.ms - 60_000);
    slow.attach(db.connect());
    const other = new UsageMeter(() => clock.ms);
    other.recordCost(call(4));
    await other.flush(db.connect());
    expect(slow.spent()).toBeCloseTo(4, 9);
  });

  it('keeps counting, and later writes, spend whose flush failed', async () => {
    const { db, worker } = setup();
    const a = worker();
    a.meter.recordCost(call(3));
    db.state.fail = true;
    await expect(a.meter.flush(a.conn)).rejects.toThrow('offline');
    expect(a.meter.spent()).toBeCloseTo(3, 9);
    db.state.fail = false;
    await a.meter.flush(a.conn);
    expect(a.meter.spent()).toBeCloseTo(3, 9);
    expect(worker().meter.spent()).toBeCloseTo(3, 9);
  });

  it('writes a finished call within moments, without waiting for the periodic flush', async () => {
    const { db, worker } = setup();
    const a = worker();
    const b = worker();
    a.meter.recordCost(call(1));
    a.meter.recordCost(call(1));
    await new Promise(r => setTimeout(r, 400));
    expect(b.meter.spent()).toBeCloseTo(2, 9);
    expect(db.state.calls).toBe(1); // the burst shared one write
  });

  it('drops pruned rows from the total', async () => {
    const { db, worker } = setup();
    const a = worker();
    a.meter.recordCost(call(1));
    await a.meter.flush(a.conn);
    db.remove([...db.rows.keys()][0]);
    expect(a.meter.spent()).toBeCloseTo(0, 9);
  });
});

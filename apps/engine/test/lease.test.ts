import { execFileSync } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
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

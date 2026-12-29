// What a decision row says about itself: status, codes in the order of the
// reasons, and what was known when it was made.
import { describe, expect, it, vi } from 'vitest';
import { REASON_CLASS } from '@midas/core';
import { decide } from '../src/trade/decide';
import { decideCtx, payload, task } from './helpers/decide-ctx';

const run = async (o: Parameters<typeof decideCtx>[0], change?: (w: ReturnType<typeof decideCtx>) => void) => {
  const w = decideCtx(o);
  change?.(w);
  await decide(w.ctx, task, payload);
  return w.decisions[0];
};

describe('decision record', () => {
  it('keeps the plan and the snapshot of an approved decision', async () => {
    const d = await run({ signal: { analogCount: 3, analogMeanDelta: 0.1 } });
    expect(d).toMatchObject({ verdict: 'approved', status: 'approved', codes: [], bestBid: 0.495, bestAsk: 0.505, origin: 'signal' });
    expect(d.confirmedBy).toContain('historical analogs');
    expect(d.targetPrice).toBeGreaterThan(0);
  });

  it('calls a missing book blocked and a lone resting order something to wait for', async () => {
    const blocked = await run({}, w => (w.ctx.hub.freshBook = vi.fn(async () => undefined)));
    expect(blocked).toMatchObject({ verdict: 'rejected', status: 'blocked', codes: ['no_book'], reasons: ['could not fetch order book'] });
    const oneSided = await run({}, w => (w.ctx.hub.freshBook = vi.fn(async () => ({ bids: [], asks: [], tsMs: Date.now() }))));
    expect(oneSided).toMatchObject({ status: 'wait', codes: ['one_sided_book'] });
  });

  it('calls a hard rule a skip and lines the codes up with the reasons', async () => {
    const d = await run({ session: { status: 'paused' } });
    expect(d.status).toBe('skip');
    expect(d.codes).toContain('session_not_running');
    for (const [i, code] of d.codes.entries()) {
      expect(REASON_CLASS).toHaveProperty(code);
      if (code === 'session_not_running') expect(d.reasons[i]).toBe('session not running');
    }
  });
});

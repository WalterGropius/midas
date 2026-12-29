// Whether a live entry is sized and sent as a maker or as a taker.
import { beforeEach, expect, it, vi } from 'vitest';
import { decide } from '../src/trade/decide';
import type { OrderRequest } from '../src/trade/executor';
import { decideCtx, payload, task } from './helpers/decide-ctx';

const h = vi.hoisted(() => ({ block: undefined as string | undefined, sent: [] as unknown[] }));
vi.mock('../src/trade/resting', () => ({ restingBlock: () => h.block }));
vi.mock('../src/trade/executor', async original => ({
  ...(await original<object>()),
  liveBlock: () => undefined,
  execute: async (_ctx: unknown, req: unknown) => (h.sent.push(req), { filled: 0, avgPrice: 0, fee: 0, status: 'open', externalId: '' }),
}));
beforeEach(() => void (h.sent.length = 0));

async function valueOrder(mode: string): Promise<OrderRequest> {
  const w = decideCtx({ risk: { strategy: 'value' }, session: { mode } });
  // two ticks wide: there is room to improve the bid without crossing
  w.ctx.hub.freshBook = async () => ({ bids: [{ price: 0.49, size: 5000 }], asks: [{ price: 0.51, size: 5000 }], minOrderSize: 5, tsMs: Date.now() });
  await decide(w.ctx, task, payload);
  expect(w.decisions[0].reasons).toEqual([expect.stringMatching(/^value YES/)]);
  return h.sent[0] as OrderRequest;
}

it('bids as a maker only while live orders may rest', async () => {
  h.block = undefined;
  expect(await valueOrder('live')).toMatchObject({ postOnly: true, orderType: 'GTC', limitPrice: 0.5 });
  h.sent.length = 0;
  h.block = 'not yet';
  expect(await valueOrder('live')).toMatchObject({ postOnly: false, orderType: 'FAK', limitPrice: 0.51 });
  h.sent.length = 0;
  expect(await valueOrder('paper')).toMatchObject({ postOnly: true, orderType: 'GTC' });
});

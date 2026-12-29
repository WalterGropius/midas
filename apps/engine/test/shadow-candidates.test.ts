import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineCtx } from '../src/ctx';
import { finalPayout, resolveShadowCandidates } from '../src/intel/shadow-candidates';

const cid = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
// the shape Gamma answered on 2026-12-29, cut to the fields that matter
const raw = (n: number, o: Record<string, unknown> = {}) => ({
  conditionId: cid(n),
  clobTokenIds: '["1","2"]',
  outcomes: '["Yes", "No"]',
  outcomePrices: '["0", "1"]',
  closed: true,
  umaResolutionStatus: 'resolved',
  umaResolutionStatuses: '["proposed", "proposed", "resolved"]',
  ...o,
});
const candidate = (n: number, o: Record<string, unknown> = {}) => ({ key: `premium:${cid(n)}`, kind: 'premium', conditionId: cid(n), outcome: 'NO', status: 'open', ...o });

function setup(candidates: Record<string, unknown>[], markets: Record<string, unknown>[]) {
  const outcomes: any[] = [];
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    urls.push(url);
    const asked = new URL(url).searchParams;
    // as the venue does: closed markets come only when asked for
    const rows = asked.get('closed') === 'true' ? markets.filter(m => asked.getAll('condition_ids').includes(m.conditionId as string)) : [];
    return new Response(JSON.stringify(rows));
  });
  const ctx = {
    conn: { db: { shadowCandidate: { iter: () => candidates } }, reducers: { scoreShadowCandidates: async (a: any) => void outcomes.push(...a.outcomes) } },
  } as unknown as EngineCtx;
  return { ctx, outcomes, urls };
}
afterEach(() => vi.unstubAllGlobals());

describe('scoring shadow candidates', () => {
  it('pays the side that was recorded, for every kind', async () => {
    const f = setup(
      [candidate(1), candidate(2, { kind: 'carry', key: 'carry:2', outcome: 'YES', status: 'ended' }), candidate(3), candidate(4)],
      [raw(1), raw(2), raw(3, { outcomePrices: '["1", "0"]' }), raw(4, { outcomePrices: '["0.5", "0.5"]' })]
    );
    expect(await resolveShadowCandidates(f.ctx)).toBe(4);
    expect(f.outcomes.map(o => o.payout)).toEqual([1, 0, 0, 0.5]);
  });

  it('asks only about candidates one market can settle, twenty at a time', async () => {
    const many = Array.from({ length: 25 }, (_, i) => candidate(i + 1));
    const f = setup([...many, candidate(90, { status: 'scored' }), candidate(91, { conditionId: 'event:77', kind: 'violation' }), candidate(92, { outcome: 'basket' })], []);
    expect(await resolveShadowCandidates(f.ctx)).toBe(0);
    expect(f.urls.map(u => new URL(u).searchParams.getAll('condition_ids').length)).toEqual([20, 5]);
  });

  it('keeps a dispute on record after the ruling', () => {
    expect(finalPayout(raw(1))).toEqual({ payoutYes: 0, disputed: false });
    expect(finalPayout(raw(1, { umaResolutionStatuses: '["proposed", "disputed", "proposed", "resolved"]' }))).toEqual({ payoutYes: 0, disputed: true });
    // markets that settle themselves carry no oracle status
    expect(finalPayout(raw(1, { umaResolutionStatus: undefined, umaResolutionStatuses: '[]' }))).toEqual({ payoutYes: 0, disputed: false });
  });

  it('waits while the ruling is open, however sure the price looks', () => {
    expect(finalPayout(raw(1, { umaResolutionStatus: 'disputed' }))).toBeUndefined();
    expect(finalPayout(raw(1, { umaResolutionStatus: 'proposed' }))).toBeUndefined();
    expect(finalPayout(raw(1, { closed: false }))).toBeUndefined();
    expect(finalPayout(raw(1, { umaResolutionStatus: undefined, outcomePrices: '["0.6", "0.4"]' }))).toBeUndefined();
  });
});

// Confirmations in the real decision handler, the job that measures them, and
// the gate that keeps live reflex buys waiting for their own record.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config';
import { confirmRows, learnConfirmWeights } from '../src/learn/confirm-weights';
import { confirmSection, reflexSection } from '../src/report/confirm';
import { decide } from '../src/trade/decide';
import { execute } from '../src/trade/executor';
import { decideCtx, payload, task } from './helpers/decide-ctx';

const run = async (o: Parameters<typeof decideCtx>[0] = {}, mode: 'signal' | 'reflex' = 'signal', change?: (w: ReturnType<typeof decideCtx>) => void) => {
  const w = decideCtx(o);
  change?.(w);
  await decide(w.ctx, task, { ...payload, mode });
  return { d: w.decisions[0], w };
};
const noAnalogs = { analogCount: 0, analogMeanDelta: 0 };

describe('confirmations of a signal trade', () => {
  it('refuses Pro, the swarm and System-1 agreeing on one headline', async () => {
    const { d, w } = await run({ signal: noAnalogs }, 'signal', x => {
      x.ctx.conn.db.calibrationSample.component = { filter: () => [{ refId: 'news:1|0xm', answer: 'up' }] };
    });
    expect(d).toMatchObject({ verdict: 'rejected', status: 'skip', codes: ['no_outside_confirmation'], confirmations: 3 });
    expect(d.confirmedBy).toEqual(['pro supervisor', 'swarm agreement', 'System-1 direction']);
    expect(d.confidence).toBeCloseTo(0.6, 9);
    expect(w.orders).toHaveLength(0);
  });

  it('accepts one outside confirmation of any kind', async () => {
    expect((await run()).d).toMatchObject({ verdict: 'approved', confirmedBy: ['pro supervisor', 'swarm agreement', 'historical analogs'] });
    expect((await run({ signal: { ...noAnalogs, primarySource: true } })).d).toMatchObject({ verdict: 'approved', confirmedBy: ['pro supervisor', 'swarm agreement', 'primary source'] });
    const other = (title: string) => ({ signal: noAnalogs, others: [{ signal: { expectedDelta: 0.05 }, news: { id: 2n, source: 'cnbc', title } }] });
    expect((await run(other('Policymakers lower borrowing costs, citing weak growth'))).d).toMatchObject({ verdict: 'approved', confirmedBy: ['pro supervisor', 'swarm agreement', 'independent outlet'] });
    expect((await run(other('Central bank cuts key rate by a quarter point'))).d).toMatchObject({ verdict: 'rejected', codes: ['no_outside_confirmation'] });
  });

  it('still wants two', async () => {
    const { d } = await run({ signal: { confidence: 0.2, disagreement: 0.6 } });
    expect(d.codes).toEqual(expect.arrayContaining(['few_confirmations']));
    expect(d.codes).not.toContain('no_outside_confirmation');
  });

  it('decides with a measured weight once it is in use', async () => {
    const weight = (low: number, inUse: boolean) => (w: ReturnType<typeof decideCtx>) => {
      w.ctx.conn.db.confirmWeight.iter = () => [{ name: 'historical analogs', observations: 90, markets: 80, hitRate: 0.8, low, high: 0.9, inUse, pairs: '{"pro supervisor":0.7}' }];
    };
    // analogs go with Pro (phi 0.7), so all three count once, at the strongest
    expect((await run({}, 'signal', weight(0.7, true))).d.confidence).toBeCloseTo(0.7, 9);
    expect((await run({}, 'signal', weight(0.7, false))).d.confidence).toBeCloseTo(0.6, 9);
  });
});

describe('learning the weights', () => {
  const T = Date.UTC(2026, 11, 29, 12);
  const at = (min: number) => ({ microsSinceUnixEpoch: BigInt(T + min * 60_000) * 1000n });
  const world = (decisions: any[], signal: any = {}) => {
    const written: any[] = [];
    const conn: any = {
      db: {
        signal: { iter: () => [{ ref: 's', newsId: 1n, probMarket: 0.5, realizedMid: 0.06, expectedDelta: 0.1, ...signal }] },
        newsItem: { id: { find: () => ({ publishedAt: at(0) }) } },
        decision: { iter: () => decisions },
        confirmWeight: { iter: () => written },
      },
      reducers: { upsertConfirmWeights: async ({ rows }: any) => void written.push(...rows) },
    };
    return { ctx: { conn } as any, written };
  };
  const decision = (o: any = {}) => ({ signalRef: 's', conditionId: '0xa', action: 'BUY_YES', status: 'skip', confirmedBy: ['price momentum'], marketPrice: 0.5, createdAt: at(2), ...o });

  it('judges from the price at the decision, refused decisions included', () => {
    // the market ended at 0.56: right from 0.50, nowhere from 0.558, wrong from 0.60 and for a NO buyer
    const rows = confirmRows(world([decision(), decision({ marketPrice: 0.558 }), decision({ marketPrice: 0.6 }), decision({ action: 'BUY_NO' })]).ctx.conn);
    expect(rows.map(r => [r.predictedDir, r.realizedDir])).toEqual([[1, 1], [1, 0], [1, -1], [-1, 1]]);
  });

  it('leaves out what was never weighed, never scored, or decided after the fact', () => {
    expect(confirmRows(world([decision({ status: '' }), decision({ action: 'HOLD' }), decision({ createdAt: at(30) }), decision({ signalRef: 'x' })]).ctx.conn)).toEqual([]);
    expect(confirmRows(world([decision()], { realizedMid: undefined }).ctx.conn)).toEqual([]);
  });

  it('writes every confirmation and shows the measured ones in the report', async () => {
    const w = world(Array.from({ length: 60 }, (_, i) => decision({ conditionId: `0x${i}` })));
    expect((await learnConfirmWeights(w.ctx, task, {})).result).toEqual({ decisions: 60, inUse: ['price momentum'] });
    expect(w.written).toHaveLength(7);
    const s = confirmSection.build(w.ctx.conn, T);
    expect(s.rows.map(r => r.name)).toEqual(['price momentum']);
    expect(confirmSection.render(s)[0]).toMatch(/price momentum +100\.0% \[94\.0%, 100\.0%\] of 60 markets +weight 0\.94, measured \(was 0\.35\)/);
  });
});

describe('live reflex buys', () => {
  const live = { ...config.live };
  afterEach(() => {
    Object.assign(config.live, live);
    vi.restoreAllMocks();
  });
  const record = Array.from({ length: 60 }, (_, i) => ({
    mode: 'paper', strategy: 'reaction', origin: 'reflex', conditionId: `m${i}`, eventId: `e${i % 30}`, outcome: 'YES', closed: true, realizedPnlUsd: 1 + (i % 3), shares: 0, markPrice: 0.5, costUsd: 0, openedAt: { microsSinceUnixEpoch: BigInt(20_000 + (i % 12)) * 86_400_000_000n },
  }));
  const opened = { session: { mode: 'live', liveApproved: true, bankrollUsd: 100 }, signal: { layer: 'reflex' } };
  // every other live gate open
  const open = () => Object.assign(config.live, { enabled: true, privateKey: 'k', funder: '0xf', requireReadiness: false });

  it('are refused in the decision until the paper record is positive', async () => {
    open();
    expect((await run(opened, 'reflex')).d).toMatchObject({ verdict: 'rejected', codes: ['reflex_unproven'] });
    // a signal trade of the same session is not affected
    const { liveBlock } = await import('../src/trade/executor');
    const w = decideCtx({ ...opened, signal: {} });
    expect(liveBlock(w.ctx, w.session)).toBeUndefined();
  });

  it('are refused by execute as well, while sells and proven buys go on to the venue', async () => {
    open();
    const { polymarket } = await import('../src/venues/polymarket');
    const send = vi.spyOn(polymarket, 'placeOrder').mockResolvedValue({ ok: false, externalId: '', status: 'rejected', filledSize: 0, avgPrice: 0, error: 'venue says no' });
    const place = (positions: any[], o: any) => {
      const w = decideCtx({ ...opened, positions });
      return execute(w.ctx, { session: w.session, market: w.ctx.hub.market('0xm'), outcome: 'YES', side: 'BUY', size: 10, limitPrice: 0.5, orderType: 'FAK', postOnly: false, decisionRef: 'd', levels: [], note: '', origin: 'reflex', ...o });
    };
    expect((await place([], {})).error).toMatch(/^reflex trades are paper-only/);
    expect(send).not.toHaveBeenCalled();
    const held = { conditionId: '0xm', outcome: 'YES', shares: 10, closed: false, mode: 'live', strategy: 'reaction', origin: 'reflex' };
    expect((await place([held], { side: 'SELL' })).error).toBe('venue says no');
    expect((await place([], { origin: 'signal' })).error).toBe('venue says no');
    expect((await place(record, {})).error).toBe('venue says no');
  });

  it('leave paper reflex trades alone', async () => {
    expect((await run({ signal: { layer: 'reflex', ...noAnalogs } }, 'reflex')).d).toMatchObject({ verdict: 'approved', origin: 'reflex' });
  });

  it('show their state in the report', () => {
    const text = (positions: any[]) => reflexSection.render(reflexSection.build(decideCtx({ positions }).ctx.conn, 0)).join('\n');
    expect(text([])).toContain('0/50 closed paper reflex trades');
    expect(text(record)).toMatch(/PROVEN[\s\S]*closed 60, open 0, \$120\.00 on 30 events: \$2\.00 per position \[/);
  });
});

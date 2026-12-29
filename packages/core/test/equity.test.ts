import { describe, expect, it } from 'vitest';
import {
  DAY_MS,
  IPO_DEFAULTS,
  avgDailyDollarVolume,
  customerMomentum,
  dailyVolatility,
  equityExposure,
  equityPositions,
  evaluateEquityExit,
  evaluateIpo,
  scoreShadow,
  selectCustomerMomentum,
  simulateFill,
  sizeEquityPosition,
  sizingRisk,
  splitRatio,
  trailingReturn,
  visibleBars,
  type DailyBar,
  type EquityOrderState,
  type IpoRecord,
  type SupplyLink,
} from '../src/equity';

const T0 = Date.UTC(2026, 0, 5); // a Monday
/** n-th weekday session after T0 (0-based) */
const session = (n: number) => T0 + (Math.floor(n / 5) * 7 + (n % 5)) * DAY_MS;
const bar = (n: number, close: number, o: Partial<DailyBar> = {}): DailyBar => ({
  tMs: session(n),
  open: close,
  high: close * 1.01,
  low: close * 0.99,
  close,
  volume: 1_000_000,
  ...o,
});
const series = (closes: number[]) => closes.map((c, n) => bar(n, c));

describe('risk numbers for sizing', () => {
  const wave = (n: number) => Array.from({ length: n }, (_, i) => bar(i, i % 2 ? 103 : 100, { volume: i === 3 ? 200_000 : 1_000_000 }));
  const at = (n: number) => session(n - 1) + DAY_MS;

  it('are the usual ones once 20 returns exist', () => {
    const r = sizingRisk(wave(21), at(21))!;
    expect(r.newListing).toBe(false);
    expect(r.dailyVol).toBe(dailyVolatility(wave(21), at(21)));
    expect(r.avgDailyDollarVolume).toBe(avgDailyDollarVolume(wave(21), at(21)));
  });

  it('are pessimistic for a new listing, less so with every session', () => {
    const vol = (n: number) => sizingRisk(wave(n), at(n))!.dailyVol;
    const seen = (n: number) => dailyVolatility(wave(n), at(n), n - 1)!;
    // the 95% bound of a standard deviation: sqrt(df / chi-square 5% quantile), 0.711 at 4 and 9.390 at 18
    expect(vol(6) / seen(6)).toBeCloseTo(Math.sqrt(4 / 0.711), 1);
    expect(vol(20) / seen(20)).toBeCloseTo(Math.sqrt(18 / 9.39), 1);
    expect(vol(6)).toBeGreaterThan(vol(12));
    expect(vol(20)).toBeGreaterThan(sizingRisk(wave(21), at(21))!.dailyVol);
    // the thinnest day, not the average
    expect(sizingRisk(wave(8), at(8))).toMatchObject({ newListing: true, avgDailyDollarVolume: 103 * 200_000 });
    // listing day is not a day like the others
    expect(sizingRisk([bar(0, 100, { volume: 1 }), ...wave(8).slice(1)], at(8))!.avgDailyDollarVolume).toBe(103 * 200_000);
  });

  it('are unknown without enough sessions, volume or movement', () => {
    expect(sizingRisk(wave(5), at(5))).toBeUndefined();
    expect(sizingRisk(wave(8).map(b => ({ ...b, volume: 0 })), at(8))).toBeUndefined();
    expect(sizingRisk(Array.from({ length: 8 }, (_, i) => bar(i, 100)), at(8))).toBeUndefined();
    expect(sizingRisk([], at(8))).toBeUndefined();
  });
});

describe('bars are point-in-time', () => {
  const bars = series([100, 101, 102, 103]);
  it('hides a session until the day after its date', () => {
    expect(visibleBars(bars, session(2) + DAY_MS - 1)).toHaveLength(2);
    expect(visibleBars(bars, session(2) + DAY_MS)).toHaveLength(3);
  });
  it('drops malformed and duplicate bars and sorts ascending', () => {
    const messy = [bars[2], bars[0], { ...bars[1], close: NaN }, bars[0], { ...bars[3], low: 0 }];
    expect(visibleBars(messy, session(10)).map(b => b.close)).toEqual([100, 102]);
  });
  it('trailing return ignores bars after asOf and refuses short history', () => {
    expect(trailingReturn(bars, session(10), 3)).toBeCloseTo(0.03);
    expect(trailingReturn(bars, session(2) + DAY_MS, 2)).toBeCloseTo(0.02);
    expect(trailingReturn(bars, session(2) + DAY_MS, 3)).toBeUndefined();
  });
  it('volatility and dollar volume need full lookbacks', () => {
    const b = series([100, 102, 100, 102, 100, 102]);
    expect(dailyVolatility(b, session(20), 5)).toBeGreaterThan(0.015);
    expect(dailyVolatility(b, session(20), 6)).toBeUndefined();
    expect(avgDailyDollarVolume(b, session(20), 2)).toBeCloseTo(101e6);
    expect(avgDailyDollarVolume([...b.slice(0, 5), { ...b[5], volume: 0 }], session(20), 2)).toBeUndefined();
  });
});

describe('customer momentum', () => {
  const asOf = Date.UTC(2026, 5, 1);
  const link = (supplier: string, customer: string, revenueShare: number | undefined, ageDays = 30): SupplyLink => ({
    supplier,
    customer,
    revenueShare,
    asOfMs: asOf - ageDays * DAY_MS,
    source: 'test',
  });

  it('weights customer returns by revenue share and reports the gap', () => {
    const [row] = customerMomentum(
      [link('SUP', 'AAA', 0.6), link('SUP', 'BBB', 0.2)],
      { SUP: 0.01, AAA: 0.1, BBB: -0.02 },
      asOf
    );
    expect(row.customerReturn).toBeCloseTo((0.6 * 0.1 + 0.2 * -0.02) / 0.8);
    expect(row.ownReturn).toBe(0.01);
    expect(row.gap).toBeCloseTo(row.customerReturn! - 0.01);
    expect(row.legs.map(l => l.customer)).toEqual(['AAA', 'BBB']);
    expect(row.legs.reduce((s, l) => s + l.weight, 0)).toBeCloseTo(1);
  });

  it('falls back to equal weights when any share is unknown', () => {
    const [row] = customerMomentum([link('SUP', 'AAA', 0.6), link('SUP', 'BBB', undefined)], { SUP: 0, AAA: 0.1, BBB: 0.02 }, asOf);
    expect(row.customerReturn).toBeCloseTo(0.06);
  });

  it('ignores links published after asOf and keeps only the newest per pair', () => {
    const future: SupplyLink = { ...link('SUP', 'ZZZ', 0.9), asOfMs: asOf + 1 };
    const rows = customerMomentum(
      [link('SUP', 'AAA', 0.5, 400), link('SUP', 'AAA', 0.2, 10), link('SUP', 'BBB', 0.2, 10), future],
      { SUP: 0, AAA: 0.1, BBB: 0, ZZZ: 5 },
      asOf
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].legs.map(l => l.customer).sort()).toEqual(['AAA', 'BBB']);
    expect(rows[0].customerReturn).toBeCloseTo(0.05);
    expect(customerMomentum([future], { SUP: 0, ZZZ: 5 }, asOf)).toEqual([]);
  });

  it('drops stale links from the weights and lists customers without a return', () => {
    const [row] = customerMomentum(
      [link('SUP', 'OLD', 0.5, 600), link('SUP', 'AAA', 0.3), link('SUP', 'NOPX', 0.2)],
      { SUP: 0, AAA: 0.1, OLD: 0.9 },
      asOf
    );
    expect(row.customerReturn).toBeCloseTo(0.1);
    expect(row.missing).toEqual(['NOPX']);
  });

  it('selects the top gaps and gives every rejection a reason', () => {
    const links = [
      link('GOOD', 'C1', 0.5),
      link('BEST', 'C2', 0.5),
      link('PRICED', 'C1', 0.5),
      link('SMALL', 'C3', 0.5),
      link('DOWN', 'C4', 0.5),
      link('STALE', 'C1', 0.5, 700),
      link('NOPX', 'C5', 0.5),
      link('NOOWN', 'C1', 0.5),
    ];
    const returns = { GOOD: 0.01, BEST: -0.02, PRICED: 0.08, SMALL: 0, DOWN: -0.2, STALE: 0, NOPX: 0, C1: 0.1, C2: 0.15, C3: 0.02, C4: -0.05 };
    const cands = selectCustomerMomentum(customerMomentum(links, returns, asOf), asOf, { topN: 1 });
    const by = Object.fromEntries(cands.map(c => [c.supplier, c]));
    expect(cands[0].supplier).toBe('BEST');
    expect(by.BEST.reasons).toEqual([]);
    expect(by.BEST.rank).toBe(1);
    expect(by.GOOD.reasons).toEqual(['rank 2 > top 1']);
    expect(by.PRICED.reasons.join()).toMatch(/already priced/);
    expect(by.SMALL.reasons.join()).toMatch(/gap 2\.0% < 3\.0%/);
    expect(by.DOWN.reasons.join()).toMatch(/not positive/);
    expect(by.STALE.reasons.join()).toMatch(/stale links: newest is 700 days old/);
    expect(by.NOPX.reasons.join()).toMatch(/no return for any linked customer \(C5\)/);
    expect(by.NOOWN.reasons).toEqual(['no own return']);
    expect(cands.every(c => c.reasons.length > 0 || c.rank === 1)).toBe(true);
    expect(selectCustomerMomentum(customerMomentum(links, returns, asOf), asOf).filter(c => !c.reasons.length).map(c => c.supplier)).toEqual(['BEST', 'GOOD']);
  });
});

describe('IPO base breakout', () => {
  const ipo: IpoRecord = { ticker: 'NEWCO', listDateMs: session(0), offerPrice: 20 };
  // listing-day pop on heavy volume, then a five-session base between 23.76 and 27.27
  const base = [
    bar(0, 26, { open: 27, high: 27.27, volume: 30e6 }),
    bar(1, 25, { volume: 2e6 }),
    bar(2, 24, { volume: 2e6 }),
    bar(3, 24.5, { volume: 2e6 }),
    bar(4, 25.5, { volume: 2e6 }),
  ];
  const after = (n: number) => session(n) + DAY_MS;

  it('never buys on listing day and waits for the base', () => {
    expect(evaluateIpo(ipo, base, session(0) + 3_600_000).reasons[0]).toMatch(/never buy on listing day/);
    const d = evaluateIpo(ipo, base, after(2));
    expect(d.action).toBe('wait');
    expect(d.reasons[0]).toBe('base forming: 3 of 5 sessions');
    // a huge listing-day close cannot trigger an entry on its own
    expect(evaluateIpo(ipo, [bar(0, 60)], after(0)).action).toBe('wait');
  });

  it('waits after the base until a close clears its high', () => {
    expect(evaluateIpo(ipo, base, after(4)).action).toBe('wait');
    const d = evaluateIpo(ipo, [...base, bar(5, 27, { volume: 5e6 })], after(5));
    expect(d.action).toBe('wait');
    expect(d.baseHigh).toBe(27.27);
    expect(d.baseLow).toBeCloseTo(23.76);
  });

  it('enters on a confirmed close above the base, stop at the base low, exit before lock-up', () => {
    const bars = [...base, bar(5, 26, { volume: 2e6 }), bar(6, 28, { volume: 4e6 })];
    const d = evaluateIpo(ipo, bars, after(6));
    expect(d.action).toBe('enter');
    expect(d.reasons).toEqual([]);
    expect(d.stopPrice).toBeCloseTo(23.76);
    expect(d.timeExitMs).toBe(session(0) + (180 - 7) * DAY_MS);
    // the same bars one day earlier must not see the breakout
    expect(evaluateIpo(ipo, bars, after(6) - 1).action).toBe('wait');
  });

  it('skips a breakout on weak volume, but enters when volume is unavailable', () => {
    const weak = [...base, bar(5, 28, { volume: 2e6 })];
    const d = evaluateIpo(ipo, weak, after(5));
    expect(d.action).toBe('skip');
    expect(d.reasons[0]).toMatch(/breakout volume 1\.00× average/);
    const noVol = weak.map(b => ({ ...b, volume: undefined }));
    expect(evaluateIpo(ipo, noVol, after(5)).action).toBe('enter');
  });

  it('never enters below the offer price', () => {
    const broken: IpoRecord = { ...ipo, offerPrice: 30 };
    const d = evaluateIpo(broken, [...base, bar(5, 28, { volume: 9e6 })], after(5));
    expect(d.action).toBe('skip');
    expect(d.reasons[0]).toBe('close 28 below offer price 30');
  });

  it('skips a failed base, a stale breakout and anything near lock-up expiry', () => {
    const failed = [...base, bar(5, 23, { volume: 2e6 }), bar(6, 28, { volume: 9e6 })];
    expect(evaluateIpo(ipo, failed, after(6)).reasons[0]).toMatch(/base failed/);
    const stale = [...base, bar(5, 28, { volume: 9e6 }), bar(6, 29, { volume: 9e6 })];
    expect(evaluateIpo(ipo, stale, after(6)).reasons[0]).toMatch(/not chasing/);
    const short: IpoRecord = { ...ipo, lockupDays: 14 };
    expect(evaluateIpo(short, [...base, bar(5, 28, { volume: 9e6 })], after(5)).reasons[0]).toMatch(/lock-up/);
    expect(evaluateIpo({ ...ipo, offerPrice: NaN }, base, after(4)).action).toBe('skip');
  });

  it('manages an open position: hold, stop at the base low, time exit', () => {
    const bars = [...base, bar(5, 28, { volume: 9e6 }), bar(6, 29), bar(7, 27)];
    const position = { entryMs: session(5) };
    expect(evaluateIpo(ipo, bars, after(7), {}, position).action).toBe('hold');
    const stopped = evaluateIpo(ipo, [...bars, bar(8, 25, { low: 23.5 })], after(8), {}, position);
    expect(stopped.action).toBe('exit');
    expect(stopped.reasons[0]).toMatch(/^stop/);
    const late = evaluateIpo(ipo, bars, session(0) + 175 * DAY_MS, {}, position);
    expect(late.action).toBe('exit');
    expect(late.reasons[0]).toMatch(/^time/);
  });

  it('keeps its parameters in one object', () => {
    expect(IPO_DEFAULTS).toMatchObject({ baseDays: 5, lockupDays: 180 });
    const d = evaluateIpo(ipo, base.slice(0, 3), after(2), { baseDays: 3 });
    expect(d.reasons[0]).toMatch(/base complete/);
  });
});

describe('dollar sizing', () => {
  const ok = { equity: 100_000, price: 50, dailyVol: 0.02, avgDailyDollarVolume: 50e6, grossExposure: 0 };

  it('scales with volatility and returns whole shares', () => {
    const s = sizeEquityPosition({ ...ok, dailyVol: 0.1 });
    // 100k × 0.25% / 10% = $2,500 → 50 shares
    expect(s).toMatchObject({ shares: 50, notional: 2500, binding: 'vol-target', reasons: [] });
    expect(sizeEquityPosition({ ...ok, dailyVol: 0.2 }).shares).toBe(25);
  });

  it('applies the per-name, gross and ADV caps', () => {
    expect(sizeEquityPosition(ok)).toMatchObject({ shares: 100, binding: 'name-cap' });
    expect(sizeEquityPosition({ ...ok, grossExposure: 98_000 })).toMatchObject({ shares: 40, binding: 'gross-cap' });
    expect(sizeEquityPosition({ ...ok, avgDailyDollarVolume: 100_000 })).toMatchObject({ shares: 20, binding: 'adv-cap' });
    const full = sizeEquityPosition({ ...ok, grossExposure: 100_000 });
    expect(full.shares).toBe(0);
    expect(full.reasons[0]).toBe('gross-cap leaves no room');
    expect(sizeEquityPosition({ ...ok, price: 9_000 }).reasons[0]).toBe('name-cap allows less than one share');
  });

  it('never returns NaN or Infinity', () => {
    const bad = [NaN, 0, -1, Infinity, undefined as unknown as number];
    for (const k of ['equity', 'price', 'dailyVol', 'avgDailyDollarVolume'] as const) {
      for (const v of bad) {
        const s = sizeEquityPosition({ ...ok, [k]: v });
        expect(s.shares).toBe(0);
        expect(s.notional).toBe(0);
        expect(s.reasons).toHaveLength(1);
      }
    }
    expect(sizeEquityPosition({ ...ok, grossExposure: NaN }).shares).toBe(0);
    expect(sizeEquityPosition(ok, { maxNameFrac: NaN }).shares).toBe(0);
    expect(sizeEquityPosition({ ...ok, dailyVol: Number.MIN_VALUE, avgDailyDollarVolume: Number.MAX_VALUE }, { maxNameFrac: Number.MAX_VALUE, maxGrossFrac: Number.MAX_VALUE }).shares).toBe(0);
    expect(Number.isFinite(sizeEquityPosition({ ...ok, dailyVol: 1e-12 }).shares)).toBe(true);
  });
});

describe('shadow scoring', () => {
  const bars = [
    bar(0, 100),
    bar(1, 102, { open: 101 }),
    bar(2, 104),
    bar(3, 106, { open: 105, low: 99 }),
    bar(4, 110),
  ];
  const far = session(50);
  const long = { ticker: 'X', signalMs: session(0) + 22 * 3_600_000, direction: 'long' as const, horizonDays: 3 };

  it('enters at the next open and exits at the horizon close, net of costs', () => {
    const s = scoreShadow(long, bars, far, { costBps: 10 })!;
    expect(s.entryMs).toBe(session(1));
    expect(s.entryPrice).toBe(101);
    expect(s.exitMs).toBe(session(3));
    expect(s.exit).toBe('horizon');
    expect(s.sessions).toBe(3);
    expect(s.grossReturn).toBeCloseTo(106 / 101 - 1);
    expect(s.netReturn).toBeCloseTo(106 / 101 - 1 - 0.002);
    expect(s.benchmarkReturn).toBeUndefined();
  });

  it('never enters on the bar that carries the signal', () => {
    const s = scoreShadow({ ...long, signalMs: session(1) }, bars, far)!;
    expect(s.entryMs).toBe(session(2));
  });

  it('signs short returns', () => {
    const s = scoreShadow({ ...long, direction: 'short' }, bars, far, { costBps: 0 })!;
    expect(s.netReturn).toBeCloseTo(-(106 / 101 - 1));
  });

  it('exits at the stop, or at the open when the stop is gapped', () => {
    const s = scoreShadow({ ...long, stopPrice: 100 }, bars, far, { costBps: 0 })!;
    expect(s).toMatchObject({ exit: 'stop', exitPrice: 100, exitMs: session(3), sessions: 3 });
    const gap = [...bars.slice(0, 2), bar(2, 95, { open: 96 }), ...bars.slice(3)];
    const g = scoreShadow({ ...long, stopPrice: 100 }, gap, far, { costBps: 0 })!;
    expect(g).toMatchObject({ exit: 'stop', exitPrice: 96, exitMs: session(2) });
    const sh = scoreShadow({ ...long, direction: 'short', stopPrice: 104.5 }, bars, far, { costBps: 0 })!;
    expect(sh).toMatchObject({ exit: 'stop', exitPrice: 104.5, exitMs: session(2) });
    expect(sh.netReturn).toBeCloseTo(-(104.5 / 101 - 1));
  });

  it('reports the benchmark over the same window and the excess', () => {
    const benchmarkBars = [bar(0, 400), bar(1, 404, { open: 400 }), bar(2, 405), bar(3, 408), bar(4, 410)];
    const s = scoreShadow(long, bars, far, { costBps: 0, benchmarkBars })!;
    expect(s.benchmarkReturn).toBeCloseTo(0.02);
    expect(s.excessReturn).toBeCloseTo(106 / 101 - 1 - 0.02);
    const sh = scoreShadow({ ...long, direction: 'short' }, bars, far, { costBps: 0, benchmarkBars })!;
    expect(sh.excessReturn).toBeCloseTo(-(106 / 101 - 1) + 0.02);
    const holey = scoreShadow(long, bars, far, { benchmarkBars: benchmarkBars.slice(0, 3) })!;
    expect(holey.netReturn).toBeDefined();
    expect(holey.excessReturn).toBeUndefined();
  });

  it('refuses when bars do not cover the window', () => {
    expect(scoreShadow({ ...long, horizonDays: 5 }, bars, far)).toBeUndefined();
    expect(scoreShadow({ ...long, signalMs: session(4) }, bars, far)).toBeUndefined();
    // the horizon bar exists but was not known yet
    expect(scoreShadow(long, bars, session(3) + DAY_MS - 1)).toBeUndefined();
    expect(scoreShadow(long, bars, session(3) + DAY_MS)).toBeDefined();
    // a hole or a broken bar inside the window
    expect(scoreShadow(long, [bars[0], bars[1], bars[2], bar(8, 106)], far)).toBeUndefined();
    expect(scoreShadow(long, [bars[0], bars[1], { ...bars[2], close: NaN }, bars[3], bars[4]], far)).toBeUndefined();
    // a signal long before the first bar is not "the next bar"
    expect(scoreShadow({ ...long, signalMs: session(0) - 30 * DAY_MS }, bars, far)).toBeUndefined();
    expect(scoreShadow({ ...long, horizonDays: 0 }, bars, far)).toBeUndefined();
    expect(scoreShadow({ ...long, horizonDays: 1.5 }, bars, far)).toBeUndefined();
    expect(scoreShadow(long, [], far)).toBeUndefined();
  });
});

describe('order lifecycle', () => {
  const H = 3_600_000;
  const far = session(50);
  const order = (o: Partial<EquityOrderState> = {}): EquityOrderState => ({
    ref: 's:entry', signalRef: 's', symbol: 'X', side: 'BUY', mode: 'sim', qty: 10, status: 'filled',
    filledQty: 10, filledAvgPrice: 100, feeUsd: 0.1, exitReason: '', submittedMs: session(0) - 2 * H, ...o,
  });

  describe('simulated fills', () => {
    const bars = [bar(0, 101, { open: 100 }), bar(1, 103, { open: 102 }), bar(7, 110)];
    const at = (submittedMs: number, asOf = far, side = 'BUY') => simulateFill({ mode: 'sim', side, qty: 10, submittedMs }, bars, asOf, { slippageBps: 10, feeBps: 2 });

    it('takes the first open after the order, at a worse price on either side', () => {
      const buy = at(session(0) + 2 * H);
      expect(buy).toMatchObject({ status: 'filled', tMs: session(0) });
      expect((buy as { price: number }).price).toBeCloseTo(100.1);
      expect((buy as { feeUsd: number }).feeUsd).toBeCloseTo((10 * 100.1 * 2) / 10_000);
      expect((at(session(0) + 2 * H, far, 'SELL') as { price: number }).price).toBeCloseTo(99.9);
    });
    it('never takes an open that was already past', () => {
      expect(at(session(0) + 13.5 * H)).toMatchObject({ tMs: session(1) });
      expect(at(session(0) + 13.5 * H - 1)).toMatchObject({ tMs: session(0) });
    });
    it('waits until the session is over', () => {
      expect(at(session(0), session(0) + DAY_MS - 1)).toBeUndefined();
      expect(at(session(0), session(0) + DAY_MS)).toMatchObject({ status: 'filled' });
    });
    it('gives up on an entry with no session in reach, never on an exit', () => {
      const late = session(1) + 20 * H; // the next bar is eight days away
      expect(at(late, late + 6 * DAY_MS)).toBeUndefined();
      expect(at(late, late + 8 * DAY_MS)).toEqual({ status: 'expired' });
      expect(at(late, far)).toEqual({ status: 'expired' });
      expect(at(late, late + 7 * DAY_MS, 'SELL')).toBeUndefined();
      expect(at(late, far, 'SELL')).toMatchObject({ status: 'filled', tMs: session(7) });
    });
  });

  describe('exits', () => {
    const entry = order();
    const hold = (rest: DailyBar[], o: { stopPrice?: number; reversed?: boolean; horizonDays?: number } = {}, asOf = session(5)) =>
      evaluateEquityExit({ entry, horizonDays: 30, ...o }, rest, asOf);

    it('puts the stop before a reversal and a reversal before the horizon', () => {
      const bars = [bar(0, 100), bar(1, 95, { low: 90 })];
      expect(hold(bars, { stopPrice: 90, reversed: true, horizonDays: 2 }).reason).toBe('stop');
      expect(hold(bars, { stopPrice: 89, reversed: true, horizonDays: 2 }).reason).toBe('reversed');
      expect(hold(bars, { stopPrice: 89, horizonDays: 2 }).reason).toBe('horizon');
      expect(hold(bars, { stopPrice: 89, horizonDays: 3 }).reason).toBeUndefined();
    });
    it('judges the entry session by its close: its low may have come before the fill', () => {
      expect(hold([bar(0, 100, { low: 80 })], { stopPrice: 90 }).reason).toBeUndefined();
      expect(hold([bar(0, 89, { low: 80 })], { stopPrice: 90 }).reason).toBe('stop');
    });
    it('does not see a session before it is over, nor one from before the entry', () => {
      const bars = [bar(-1, 80), bar(0, 100), bar(1, 80)];
      expect(hold(bars, { stopPrice: 90 }, session(1) + DAY_MS - 1).reason).toBeUndefined();
      expect(hold(bars, { stopPrice: 90 }, session(1) + DAY_MS).reason).toBe('stop');
    });
    it('counts the session a broker filled in even when the order came after its open', () => {
      const during = { ...entry, mode: 'paper', submittedMs: session(0) + 15 * H };
      const bars = [bar(0, 100), bar(1, 100)];
      expect(evaluateEquityExit({ entry: during, horizonDays: 2 }, bars, session(5)).reason).toBe('horizon');
      expect(evaluateEquityExit({ entry: { ...during, mode: 'sim' }, horizonDays: 2 }, bars, session(5)).reason).toBeUndefined();
    });
    it('ends a position on the calendar when no bars arrive', () => {
      // 5 sessions take 7 days, plus 6 of grace
      expect(hold([], { horizonDays: 5 }, entry.submittedMs + 13 * DAY_MS - 1).reason).toBeUndefined();
      expect(hold([], { horizonDays: 5 }, entry.submittedMs + 13 * DAY_MS).reason).toBe('horizon');
    });
    it('moves the stop with a split', () => {
      const split = [bar(0, 10), bar(1, 9.5)];
      expect(hold(split, { stopPrice: 90 })).toEqual({ split: 10 });
      expect(hold([...split, bar(2, 8.9)], { stopPrice: 90 })).toEqual({ reason: 'stop', split: 10 });
    });
  });

  it('recognizes splits, not sessions or dividends', () => {
    expect(splitRatio(100, bar(0, 100))).toBe(1);
    expect(splitRatio(100, bar(0, 92))).toBe(1);
    expect(splitRatio(100.05, bar(0, 50))).toBe(2);
    expect(splitRatio(100.05, bar(0, 66.7))).toBe(1.5);
    expect(splitRatio(103, bar(0, 10))).toBe(10);
    expect(splitRatio(1, bar(0, 10))).toBe(0.1);
    expect(splitRatio(0, bar(0, 10))).toBe(1);
  });

  it('rebuilds round trips from order rows in any order', () => {
    const sell = (n: number, qty: number, filledQty: number, status: string) =>
      order({ ref: `s:exit${n > 1 ? `:${n}` : ''}`, side: 'SELL', qty, filledQty, filledAvgPrice: filledQty ? 110 : 0, status, submittedMs: session(n) });
    const rows = [sell(3, 4, 4, 'filled'), order(), sell(1, 10, 6, 'cancelled'), sell(2, 4, 0, 'rejected')];
    expect(equityPositions([rows[1], rows[2]])).toMatchObject([{ openQty: 4, live: true }]);
    expect(equityPositions([rows[1], rows[2], rows[3]])).toMatchObject([{ openQty: 4, live: true }]);
    const [trip] = equityPositions(rows);
    expect(trip).toMatchObject({ openQty: 0, live: false, working: undefined });
    expect(trip.exits.map(o => o.ref)).toEqual(['s:exit', 's:exit:2', 's:exit:3']);
    expect(trip.cashUsd).toBeCloseTo(10 * 110 - 10 * 100 - 0.4);
    // bought before a 10:1 split, sold after it: the money is right although the counts differ
    expect(equityPositions([order(), sell(1, 100, 100, 'filled')])).toMatchObject([{ openQty: 0, live: false }]);
    // an entry that never filled leaves nothing behind
    expect(equityPositions([order({ status: 'expired', filledQty: 0, filledAvgPrice: 0, feeUsd: 0 })])).toMatchObject([{ live: false, cashUsd: 0 }]);
    expect(equityPositions([sell(1, 10, 0, 'submitted')])).toEqual([]);
  });

  it('counts held shares at the higher of cost and market, and working entries in full', () => {
    const ps = equityPositions([
      order(),
      order({ ref: 'p:entry', signalRef: 'p', symbol: 'Y', status: 'partial', filledQty: 4, filledAvgPrice: 20 }),
      order({ ref: 'z:entry', signalRef: 'z', symbol: 'Z', status: 'rejected', filledQty: 0 }),
    ]);
    const close = (c: Record<string, number>) => (s: string) => c[s];
    expect(equityExposure(ps, close({ X: 90, Y: 25 }))).toBe(10 * 100 + 4 * 25 + 6 * 25);
    expect(equityExposure(ps, close({ X: 120, Y: 10 }))).toBe(10 * 120 + 4 * 20 + 6 * 10);
    expect(equityExposure(ps, close({ X: 120 }))).toBeNaN();
    expect(equityExposure([], close({}))).toBe(0);
  });
});

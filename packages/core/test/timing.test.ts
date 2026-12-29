// When things happened and when to look again: event times, rechecks and the
// calendar of scheduled events.
import { describe, expect, it } from 'vitest';
import { easternMs, linkCatalyst, MACRO_TITLES, nextCatalystMs, nextRecheck, parseEventTime, type RecheckInput } from '../src';

const MIN = 60_000;
const HOUR = 60 * MIN;
const PUBLISHED = Date.parse('2026-12-29T15:00:00Z');
const at = (iso: string) => parseEventTime(iso, PUBLISHED);

describe('parseEventTime', () => {
  it('reads a time with a zone, and one without as UTC', () => {
    expect(at('2026-12-29T09:00:00Z')).toBe(PUBLISHED - 6 * HOUR);
    expect(at('2026-12-29T04:00:00-05:00')).toBe(PUBLISHED - 6 * HOUR);
    expect(at('2026-12-29T09:00')).toBe(PUBLISHED - 6 * HOUR);
  });

  it('takes a bare date as the latest moment of that day the article could report', () => {
    expect(at('2026-12-29')).toBe(PUBLISHED);
    expect(at('2026-12-28')).toBe(Date.parse('2026-12-28T23:59:59.999Z'));
    expect(at('2026-12-30')).toBe(0);
  });

  it('answers 0 for nothing, nonsense, plans and background', () => {
    for (const iso of ['', 'yesterday', 'Dec 28 2026', '2026-13-40T00:00:00Z', '29']) expect(at(iso)).toBe(0);
    expect(at('2026-12-29T15:59:00Z')).toBe(PUBLISHED + 59 * MIN);
    expect(at('2026-12-29T16:01:00Z')).toBe(0);
    expect(at('2026-11-30T15:00:00Z')).toBe(PUBLISHED - 29 * 24 * HOUR);
    expect(at('2026-11-28T15:00:00Z')).toBe(0); // 31 days
    expect(parseEventTime('2026-12-29T09:00:00Z', NaN)).toBe(0);
  });
});

describe('nextRecheck', () => {
  const ask = (o: Partial<RecheckInput>) => nextRecheck({ status: 'wait', attempt: 0, nowMs: 0, deadlineMs: HOUR, maxWait: 2, maxBlocked: 1, delayMs: MIN, ...o });

  it('gives a wait two more tries and a blocked decision one', () => {
    expect([0, 1, 2].map(attempt => ask({ attempt }))).toEqual([MIN, MIN, undefined]);
    expect([0, 1].map(attempt => ask({ status: 'blocked', attempt }))).toEqual([MIN, undefined]);
  });

  it('never repeats a final decision', () => {
    expect(ask({ status: 'skip' })).toBeUndefined();
    expect(ask({ status: 'approved' })).toBeUndefined();
  });

  it('does not look again after the deadline', () => {
    expect(ask({ deadlineMs: MIN })).toBe(MIN);
    expect(ask({ deadlineMs: MIN - 1 })).toBeUndefined();
  });
});

describe('catalyst links', () => {
  const event = (topic: keyof typeof MACRO_TITLES) => ({ title: MACRO_TITLES[topic], kind: 'macro', eventId: '', conditionIds: [] });
  const market = (question: string) => ({ conditionId: '0xm', eventId: 'e', question });
  const links = (topic: keyof typeof MACRO_TITLES, question: string) => linkCatalyst(event(topic), market(question));

  // questions as listed on Polymarket on 2026-12-29, unless marked
  it('FOMC: rate and Fed markets, not another central bank', () => {
    expect(links('fomc', 'Will the Fed decrease interest rates by 25 bps after the January 2027 meeting?')).toBe(true);
    expect(links('fomc', 'Will no one dissent the March Fed decision?')).toBe(true);
    expect(links('fomc', 'Will interest rates fall below 3% in 2027?')).toBe(true); // made up
    expect(links('fomc', 'Will the Bank of Russia increase the key rate by 50+ bps at the April meeting?')).toBe(false);
    expect(links('fomc', 'Will the U.S. invade Cuba in 2026?')).toBe(false);
    expect(links('fomc', 'Will FedEx beat earnings?')).toBe(false); // made up
  });

  it('CPI: US inflation and the Fed, not inflation elsewhere', () => {
    expect(links('cpi', 'Will December 2026 CPI YoY be 3.5%?')).toBe(true);
    expect(links('cpi', 'Will no Fed rate cuts happen in 2027?')).toBe(true);
    expect(links('cpi', 'Will UK annual inflation be between 3.2% and 3.4% in December?')).toBe(false);
    expect(links('cpi', 'Will US inflation exceed UK inflation in 2027?')).toBe(true); // made up
    expect(links('cpi', 'Will the December unemployment rate be 4.5%?')).toBe(false); // made up
  });

  it('jobs report: payrolls and unemployment', () => {
    expect(links('jobs', 'Will the December unemployment rate be 4.5%?')).toBe(true); // made up
    expect(links('jobs', 'How many jobs added in January?')).toBe(true); // made up
    expect(links('jobs', 'Will Japan’s December 2026 unemployment rate be 2.5%?')).toBe(false);
    expect(links('jobs', 'Will December 2026 CPI YoY be 3.5%?')).toBe(false);
  });

  it('sports: the named market and its event, whatever the words say', () => {
    const game = { title: 'Fed vs. CPI', kind: 'sports', eventId: 'g', conditionIds: ['0xg'] };
    expect(linkCatalyst(game, { conditionId: '0xg', eventId: '', question: 'A vs. B' })).toBe(true);
    expect(linkCatalyst(game, { conditionId: '0xh', eventId: 'g', question: 'A vs. B: O/U 45' })).toBe(true);
    expect(linkCatalyst(game, market('Will the Fed cut?'))).toBe(false);
    // no event id on either side is not a shared event
    expect(linkCatalyst({ ...game, eventId: '' }, { conditionId: '0xh', eventId: '', question: 'q' })).toBe(false);
  });

  it('finds the first linked event still ahead', () => {
    const events = [{ ...event('fomc'), startMs: 50 }, { ...event('cpi'), startMs: 30 }, { ...event('jobs'), startMs: 10 }];
    expect(nextCatalystMs(events, market('Will the Fed cut?'), 10)).toBe(30);
    expect(nextCatalystMs(events, market('Will the Fed cut?'), 50)).toBeUndefined();
    expect(nextCatalystMs(events, market('Will it rain?'), 0)).toBeUndefined();
  });

  it('reads New York time in winter and in summer', () => {
    expect(easternMs('2027-01-13', '08:30')).toBe(Date.parse('2027-01-13T13:30:00Z'));
    expect(easternMs('2027-07-14', '08:30')).toBe(Date.parse('2027-07-14T12:30:00Z'));
    expect(easternMs('2027-13-14', '08:30')).toBeNaN();
  });
});

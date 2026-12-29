import { describe, expect, it } from 'vitest';
import { FAMILY_ALPHA, judgeTrial, mulberry32, ratchetAccept, trialAlpha, trialFamilies } from '../src';

const gauss = (rng: () => number) => Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());

describe('the bar rises with the count', () => {
  it('never spends more than one budget, however long the family runs', () => {
    let spent = 0;
    for (let k = 0; k < 100_000; k++) spent += trialAlpha(k);
    expect(spent).toBeLessThan(FAMILY_ALPHA);
    expect(spent).toBeGreaterThan(0.999 * FAMILY_ALPHA);
  });
  it('a batch costs what its trials would cost one by one, and is Bonferroni for a new family', () => {
    let oneByOne = 0;
    for (let k = 7; k < 12; k++) oneByOne += trialAlpha(k);
    expect(5 * trialAlpha(7, 5)).toBeCloseTo(oneByOne, 12);
    expect(trialAlpha(0, 50)).toBeCloseTo(FAMILY_ALPHA / 51, 12);
  });
  it('asks a first trial for no more than a 95% interval above zero, and a later one for more', () => {
    const e = { effect: 0.03, low: 0.006, clusters: 400 };
    expect(judgeTrial(e, 0)).toMatchObject({ passedRaw: true, passedDeflated: true });
    expect(judgeTrial(e, 9)).toMatchObject({ passedRaw: true, passedDeflated: false });
    expect(judgeTrial({ ...e, low: -0.001 }, 0)).toMatchObject({ passedRaw: false, passedDeflated: false });
    // no interval, no verdict
    expect(judgeTrial({ effect: 5, clusters: 3 }, 0)).toMatchObject({ pValue: 1, passedDeflated: false });
  });
  it('a count that is not a number lets nothing through', () => {
    expect(judgeTrial({ effect: 1, low: 0.9, clusters: 100 }, NaN).passedDeflated).toBe(false);
  });
});

describe('fifty variants without an edge', () => {
  /** Share of searches in which anything was promoted, by the rule that judges alone and by the one that counts. */
  function promoted(searches: number, resamples: number) {
    const rng = mulberry32(11);
    let raw = 0;
    let deflated = 0;
    let rawKept = 0;
    for (let s = 0; s < searches; s++) {
      const vs = Array.from({ length: 50 }, (_, k) => {
        const parent = Array.from({ length: 30 }, () => 0.1 * gauss(rng));
        return ratchetAccept(parent, parent.map(() => 0.1 * gauss(rng)), rng, { minImprovement: 0.005, confidence: 0.95, minN: 20, resamples, priorTrials: k });
      });
      if (vs.some(v => v.keepRaw)) raw++;
      if (vs.some(v => v.keep)) deflated++;
      rawKept += vs.filter(v => v.keepRaw).length;
    }
    return { raw: raw / searches, deflated: deflated / searches, rawPerSearch: rawKept / searches };
  }
  it('judged one by one, nearly every search promotes something', () => {
    const r = promoted(60, 200);
    expect(r.rawPerSearch).toBeGreaterThan(1.5);
    expect(r.raw).toBeGreaterThan(0.8);
  }, 30_000);
  it('counted, at most one search in twenty does', () => {
    // two standard errors of a 5% rate over 1000 searches
    expect(promoted(1000, 20).deflated).toBeLessThan(0.05 + 2 * Math.sqrt((0.05 * 0.95) / 1000));
  }, 30_000);
  it('still promotes a real improvement late in the search', () => {
    const rng = mulberry32(12);
    const parent = Array.from({ length: 30 }, () => 0.1 * gauss(rng));
    const v = ratchetAccept(parent, parent.map(x => x - 0.1 + 0.05 * gauss(rng)), rng, { confidence: 0.95, minN: 20, priorTrials: 49 });
    expect(v.keep).toBe(true);
  });
});

describe('ratchet over events and days', () => {
  const rng = mulberry32(5);
  // four events, three of them better: 40 cases that are 4 observations
  const improvement = Array.from({ length: 40 }, (_, i) => (i % 4 ? 0.05 : -0.02) + 0.005 * gauss(rng));
  const zero = improvement.map(() => 0);
  const child = improvement.map(x => -x);
  it('forty cases of four events do not pass as forty', () => {
    expect(ratchetAccept(zero, child, mulberry32(1), { confidence: 0.95 }).keep).toBe(true);
    const v = ratchetAccept(zero, child, mulberry32(1), { confidence: 0.95, events: improvement.map((_, i) => `e${i % 4}`) });
    expect(v).toMatchObject({ keep: false, clusters: 4 });
    const days = ratchetAccept(zero, child, mulberry32(1), { confidence: 0.95, days: improvement.map((_, i) => (i % 4 ? i % 8 : 0)) });
    expect(days.pValue).toBeGreaterThan(ratchetAccept(zero, child, mulberry32(1)).pValue);
  });
  it('one event is no evidence', () => {
    expect(ratchetAccept(zero, child, mulberry32(1), { events: improvement.map(() => 'e') }).keep).toBe(false);
  });
});

it('sums the ledger up per family', () => {
  const row = (family: string, at: number, passedRaw: boolean) => ({ family, variant: `v${at}`, effect: at, pValue: 0.01, passedRaw, passedDeflated: false, createdAt: { microsSinceUnixEpoch: BigInt(at) } });
  const [a, b] = trialFamilies([row('b', 1, false), row('a', 3, true), row('a', 9, false), row('a', 5, true)]);
  expect(a).toMatchObject({ family: 'a', trials: 3, passedRaw: 2, passedDeflated: 0, latest: { variant: 'v9' } });
  expect(a.nextThreshold).toBe(trialAlpha(3));
  expect(b.trials).toBe(1);
});
